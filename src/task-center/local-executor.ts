/** 本机可信仓库执行器：工作项与 PC-07 输入协议不变，传输改为独立 relay + 日志文件。 */
import { execFile, execFileSync, spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { appendFileSync, chmodSync, closeSync, copyFileSync, existsSync, lstatSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, realpathSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { createRequire } from 'node:module';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { gunzipSync } from 'node:zlib';
import { listDescendantPids, processAlive, processStartedAt, processStartTimes, type ProcessDescendant } from './process-identity.js';
import { stageLogPath } from './stage-logs.js';
import { AcpPreloads, replayInputs } from './acp-preload.js';
import { packSegment, ReplaySegments, segmentKey, type ReplaySegment, type SegmentKey } from './session-segments.js';
import { isShutdown, stagePrompt, type InterruptedAttempt, type SessionSwitch, type StageExecution, type StageExecutor, type StageResult } from './executor.js';
import { approvalDetail, AttemptInbox, claudeApprovalRequest, CLAUDE_EFFORT_ID_PREFIX, CLAUDE_MODEL_ID_PREFIX, CLAUDE_SERVICE_TIER_ID_PREFIX, claudeEffortLine, claudeEffortResponse, claudeFastModeStatus, claudeInitializeCommands, claudeInitializeModels, claudeInitModel, claudeInitSkillsAndCommands, claudeInterruptLine, claudeModelLine, claudeModelResponse, claudeModeLine, claudeServiceTierLine, claudeServiceTierResponse, claudeSessionExists, claudeSessionPath, claudeSessionProcesses, claudeUserLine, checkAnswers, questionsOf, type ApprovalAnswers, type ApprovalView, type InboxEntry } from './live-input.js';
import { acpSetModelLine, acpStateFileForEngine, agyAcpModeForPermission, agyApprovalLine, agyCancelLine, agyConfigOptionLine, AgyDriver, agyModeLine, agyPermissionRequest, agyPromptLine, AGY_GOAL_CANCEL_PROMPT, agyTranscriptLastStep, agyTranscriptPath, createAcpReplayParser, createAgyReplayParser, createAgyGoalBoundaryDetector, parseAgyGoalPrompt, parseAgyTranscriptContextUsage, parseAgyTranscriptRounds, parseAgyTranscriptTurnMetrics, readAcpState, replayAcpBytes, settleAgyIdleWakeupRound, UniversalAcpDriver, type AcpState, type AgyTranscriptTurnMetrics } from './agy-live.js';
import {
  DEFAULT_AGENT_CATALOG,
  PI_RPC_STATE_FILE,
  PiRpcDriver,
  applyModelPreferences,
  createPiRpcReplayParser,
  mapPermissionToAcpMode,
  piAbortLine,
  piApprovalLine,
  piPermissionRequest,
  piPromptLine,
  piSetModelLine,
  piSetThinkingLevelLine,
  readPiRpcState,
  type EngineProtocol,
  type MidTurnInputCapability,
  type PiRpcState,
} from './engines/index.js';
import { resolveMidTurnInputCapability, type FollowUpQueueSnapshot } from './session-followup-queue.js';
import {
  DEFAULT_MAIN_STREAM_STALL_AUTO_RETRIES,
  evaluateStreamStall,
  extractReconnectPrompt,
  formatStreamStallError,
  isDelegationRoundEffectsClear,
  isMeaningfulStreamEvent,
  resolveStreamStallTimeoutMs,
} from './session-stream-stall.js';
import { codexBusy, codexClearGoal, codexCompact, CodexDriver, codexApprovalLine, codexEndedRequests, codexNeedsServiceTierSync, codexPauseGoal, codexResumeGoal, codexSetGoal, isCodexRolloutFile, readCodexPrompt, codexHandshake, codexInterrupt, codexSendText, codexServerRequest, codexSessionFiles, codexStartReview, codexTurnSettings, readCodexState, saveCodexPrompt, type CodexSkillInput, type CodexWakeupGoalAction } from './codex-live.js';
import { readCodexBinaryVersion, resolveCodexBinary, resolveCodexCommand } from './codex-bin.js';
import { buildRuntimeEnvForBinary } from './probe-env.js';
import {
  DEFAULT_AUTO_RETIRE_OUTDATED_CODEX,
  DEFAULT_DELEGATION_LONG_RUN_REMIND_MINUTES,
  DEFAULT_GOAL_LONG_RUN_REMIND_MINUTES,
  DEFAULT_MAX_IDLE_HOT_PROCESSES,
  DEFAULT_PROCESS_IDLE_TIMEOUT_MS,
  processPrefsPath,
  resolveProcessSettings,
  writeProcessPrefs,
  type ProcessPolicySettings,
} from './local-processes.js';
import {
  capDelegationPermission,
  type DelegationExecution,
  type DelegationMode,
  type SessionCollaborationState,
} from './delegation.js';
import { isRelayAccount } from './account-pool.js';
import type { Route } from './collaboration-v3.js';
import { childExecution, childTurnOutcome, publicExecutionLabel, type ChildTurnSettlement } from './delegation-outcome.js';
import { hasAgyCollabMcpConflict, receiveApproval, resolvePendingApprovals, type ApprovalContext, type ChildAuthority, type ProtocolApproval } from './delegation-approvals.js';
import { buildAcpCollabMcpServerSpec, ensureCollabMcpScript } from './collab-mcp-server.js';
import { createCodexReplayParser, parseCodexRollout, parseCodexRolloutContextUsage, selectCodexRolloutRounds, type CodexReplayParser } from './codex-session.js';
import {
  CODEX_EXTERNAL_LOCK_REASON,
  codexLockMtimeIso,
  codexThreadLockPath,
  findExternalCodexLockHolderPids,
  readCodexLockHolderPidsAsync,
  readCodexLockHolderPidsSync,
  resolveCodexExternalRolloutWindow,
} from './codex-external.js';
import {
  ATTEMPT_REPLAY_CACHE_DEFAULT_MAX_BYTES,
  cloneReplayStep,
  CodexRolloutParseCache,
  estimateAttemptReplayCacheBytes,
  replayStageKey,
  SessionReplayCache,
  setStepOutput,
  type StageChangeOptions,
} from './session-replay-cache.js';
import { AgyNativeSubagentTracker, ClaudeNativeSubagentTracker, extractAgyNativeSubagents, extractCodexNativeSubagents, type AgyNativeSubagentsResult } from './native-subagents.js';
import { withSystemProxyEnv } from './system-proxy.js';
import { buildRoundError, buildSessionSystemEventsState, classifyProviderFault, classifySessionFault, claudeResultText, cloneSessionGoalState, CODEX_THREAD_STATUS_PROMPT, createClaudeReplayParser, isClaudeGoalBoundary, goalCapabilitiesForEngine, inputActor, inputAttachments, inputClientId, inputSkills, isSessionIdle, mergeSessionContextUsage, parseClaudeProjectContextUsage, parseClaudeProjectRounds, publicSessionError, redactSessionSecrets, rpcErrorText, roundHasSideEffects, selectSingleRequestMetric, SESSION_STATUS_PROMPT, syncRoundInputDelivery, type IncrementalReplayParser, type NativeSubagentRecord, type SessionContextUsage, type SessionFault, type SessionGoalState, type SessionInput, type SessionQueuedInput, type SessionQueuePausedReason, type SessionRound, type SessionRoundError, type SessionRoundHandoff, type SessionRoundRetrySource, type SessionState, type SessionSystemEvent, type SingleRequestMetric } from './session.js';
import { coerceStoredPermissionMode, defaultPermissionModeForEngine, normalizePermissionMode, type AgyPermissionMode, type CockpitPermissionMode, type UnifiedCockpitPermissionMode } from './permission.js';
import { adaptEffortForModel, adaptServiceTierForModel, classifyRuntimeAlert, codexConfigFingerprint, codexConfigWatchFiles, isSessionModelEngine, normalizeEffortLevels, normalizeRequestedEffort, normalizeRequestedModel, normalizeRequestedServiceTier, readCodexConfiguredDefault, readCodexConfiguredEffort, validateSessionEffort, validateSessionModel, validateSessionServiceTier, type LocalModelCatalog, type SessionModelEngine, type SessionModelOption, type SessionServiceTierOption } from './session-model.js';
import type { EngineAccountRegistry, LocalAccountRecord, LocalEngineRecord, ProjectAccountPolicy } from './engine-account-registry.js';
import type { AccountPoolSelector } from './account-pool.js';
import { applyAccountEnvironment, prepareAccountEnvironment } from './account-isolation.js';
import { captureFsSnapshot, diffFsSnapshotsStrict, formatFsSnapshotStat, hasGitAncestor, isFsSnapshotRef } from './fs-snapshot.js';
import type { LocalSkillCatalog, RuntimeCommandInfo, SkillRef, SkillScope } from './session-skills.js';
import type { AgentConfig, AgentEngine, ProjectConfig } from './config.js';
import type { SessionHandoffSource, StageTask, TakeoverSnapshot, TaskStore, WorkItem } from './store.js';
import { briefingWithSummarizer, buildHandoffBriefing, handoffStateLabel, type BriefingInput, type HandoffSummarizer } from './handoff-briefing.js';
import { SidebarProjects } from './sidebar-projects.js';
import type { RoutingPreview, RoutingSeed } from './delegation-coordinator.js';
import { performanceEnabled } from './interactive-performance.js';
import { AttachmentStore, inlineImages, publicAttachment, withAttachmentNote, type AttachmentMeta, type DeliveredAttachment } from './attachments.js';
import { readGitTreeFile, readGitTreeImage, readGitTreeRecursive, readWorktreeFile, readWorktreeImage, readWorktreeTree, WorktreeFileError, writeWorktreeFile, type ReadWorktreeTreeOptions, type WorktreeFile, type WorktreeFileReadOnlyReason, type WorktreeTreeResponse, type WriteWorktreeFileInput, type WriteWorktreeFileResult } from './session-files.js';
import {
  LocalWorktreeManager,
  type ApplyWorktreeResult,
  type ArchivedSnapshotDeleteInfo,
  type CreateBranchResult,
  type DiscardSnapshotResult,
  type LocalWorkspaceRecord,
  type ProjectGitInfo,
  type RefGcReport,
  type RefGcScan,
  type RefGcTargetInfo,
  type RehydrateWorktreeResult,
  type SessionWorkspaceMode,
  type UnloadWorktreeResult,
  type WorktreeChangeStatus,
  type WorktreeCleanupResult,
  type WorktreeCleanupTarget,
  type WorktreeDeleteInfo,
  type WorktreeInventoryItem,
  type WorktreeInventorySessionHint,
  type WorktreeLifecycleState,
  type WorktreeUnloadReason,
} from './local-worktrees.js';
import {
  activeAgyProbeHomeNames,
  AGY_ISOLATED_HOME_OWNER_FILE,
  cleanupAgyIsolatedHome,
  cleanupOrphanAgyProbeHomes,
  createDefaultAgyAuthAdapter,
  detectAgyUsesApiKey,
  prepareAgyIsolatedHome,
  type AgyAccountChangeEvent,
  type AgyAuthAdapter,
} from './agy-auth.js';

export type LocalParkReason = 'idle' | 'account_changed' | 'manual' | 'lru' | 'version_changed' | 'config_changed';

interface PendingWakeupPayload {
  /** 不可变唤醒/重启输入标识，跨 pending -> archived 归档保持一致，并用于按请求 ID 撤销 */
  id?: string;
  /** 写入该唤醒/重启时对应的 stage.attempts，防止并发请求把同 attempt 在途唤醒误当旧文件归档 */
  queuedForAttempt?: number;
  /** 客户端生成的幂等消息 ID，用于回包丢失去重与 SSE 对账 */
  clientMessageId?: string;
  rotationAccountId?: string;
  automatic?: boolean;
  /** 失败消息重试沿用原指令链，不能重置故障记忆、额度或点名。 */
  replay?: boolean;
  /** 上游响应流静默断连自动重连触发的唤醒输入（不走账号自动轮换开关） */
  streamReconnect?: boolean;
  /** 首轮尚未建立原生会话时，由用户新发消息触发的透明重启提示词 */
  restartPrompt?: boolean;
  kind: 'prompt' | 'command' | 'goal';
  actor: string;
  at: string;
  label: string;
  promptText: string;
  attachments?: DeliveredAttachment[];
  publicAttachments?: AttachmentMeta[];
  skills?: Array<{ name: string; displayName?: string; scope?: string }>;
  /** Codex 唤醒时按原生 UserInput.skill 送达的 Skill（含路径，只留在控制目录） */
  codexSkills?: CodexSkillInput[];
  commandName?: string;
  commandArgs?: string;
  isMaintenanceCommand?: boolean;
  goalAction?: CodexWakeupGoalAction;
  /** 幂等投递去重键（如协作回传批次键） */
  deliveryKey?: string;
  /** 归档到 failed-restarts.json 时保留当次失败原因（已脱敏），避免后续新轮次成功或报错覆盖历史原因 */
  failedError?: string;
}

interface PendingGoalActionFile {
  action: 'clear';
  actor: string;
  requestedAt: string;
}

export interface LocalGoalActionResult {
  ok: boolean;
  pending?: boolean;
  requiresConfirmation?: boolean;
  message?: string;
  seq?: number;
  goal?: SessionGoalState;
  wakeupId?: string;
}

interface RetireRequestPayload {
  reason: LocalParkReason;
  message: string;
  nextAccountKey?: string;
  requestedAt: string;
}

interface LocalRecord {
  engine: AgentEngine;
  /** 本次尝试对应的底层协议内核（MA-02 持久化，保障重启重放与 relay 与自定义引擎解耦） */
  protocol?: EngineProtocol;
  sessionId?: string;
  /** Pi / OMP 原生会话文件路径（用于 switch_session 休眠续接） */
  piSessionFile?: string;
  workspaceMode?: SessionWorkspaceMode;
  isGitRepo?: boolean;
  projectWorkspaceDir?: string;
  worktree: string;
  sessionCwd?: string;
  relativeSubdir?: string;
  branch?: string;
  userBranch?: string;
  legacyAutoBranch?: boolean;
  base?: string;
  worktreeState?: WorktreeLifecycleState;
  unloadedAt?: string;
  unloadReason?: WorktreeUnloadReason;
  archiveRef?: string;
  archiveHead?: string;
  archiveTree?: string;
  archiveDirty?: boolean;
  archiveDirtyFiles?: number;
  archiveUnmergedCommits?: number;
  appliedAt?: string;
  appliedToHead?: string;
  appliedTree?: string;
  rehydratedAt?: string;
  hookError?: string;
  startedAt: string;
  controlDir: string;
  relayPid?: number;
  relayIdentity?: string;
  cliPid?: number;
  cliIdentity?: string;
  resumedFrom?: number;
  acceptedAt?: string;
  acceptedBy?: 'steward' | 'human' | 'external';
  acceptedActionKey?: string;
  lastResultOffset?: number;
  lastTurnEndedAt?: string;
  permissionMode?: CockpitPermissionMode;
  requestedModel?: string;
  runtimeModel?: string;
  runtimeModelSource?: 'claude' | 'codex' | 'acp' | 'pi-rpc';
  runtimeModelOptions?: SessionModelOption[];
  modelError?: string;
  modelSettledSeq?: number;
  requestedEffort?: string;
  runtimeEffort?: string;
  effortError?: string;
  effortSettledSeq?: number;
  requestedServiceTier?: string;
  runtimeServiceTier?: string;
  serviceTierState?: 'on' | 'off' | 'cooldown';
  serviceTierDisabledReason?: string;
  serviceTierError?: string;
  serviceTierSettledSeq?: number;
  /** 交接接回原会话且显式恢复默认模型/强度时，记住该引擎原始默认模型/强度供驱动层重置旧会话配置 */
  defaultModelHint?: string;
  defaultEffortHint?: string;
  defaultEffortModel?: string;
  resetEffortToDefault?: boolean;
  /** agy 切模型在途时的延迟同步屏障：等 modelSettledSeq >= 此值后按新 configOptions 自动对齐 thought_level */
  pendingEffortAfterModelSeq?: number;
  handedOffAt?: string;
  handoffTranscriptStep?: number;
  resumedTranscriptStep?: number;
  handedOffBy?: string;
  handoffMode?: 'now' | 'wait' | 'interrupt';
  handoffCommand?: string;
  parkedAt?: string;
  parkedReason?: LocalParkReason;
  parkedMessage?: string;
  /**
   * Codex：状态约定（SESSION_STATUS_PROMPT）已在开线程时作为 developerInstructions 写进原生线程，之后每轮不再拼在消息末尾。
   * 探针（scripts/probes/cockpit/codex-instructions.mjs，0.172.0）核实它只在 thread/start 生效，resume / 压缩 / 终端接续都保留；
   * 升级前开的旧线程 resume 时补带无效，所以按线程记、续接时沿用，没有的照旧每轮拼。
   */
  statusInThread?: boolean;
  authMode?: 'oauth' | 'api-key';
  authAccountKey?: string;
  authAccountLabel?: string;
  /** 驾驶舱托管账号 ID 与展示元信息（AP-04） */
  accountId?: string;
  accountName?: string;
  accountRouteLabel?: string;
  accountPinned?: boolean;
  /** 限额自动轮换切号信息（用于前端提示与有副作用暂停确认） */
  rotationNotice?: { fromAccount?: string; toAccount?: string; targetAccountId?: string; reason: string; hadSideEffects: boolean };
  credentialIsolated?: boolean;
  /** 启动该尝试时的 CLI 二进制路径与版本（用于检测 Codex 升级后自动回收旧版常驻进程） */
  cliBinaryPath?: string;
  cliVersion?: string;
  replayedRotation?: boolean;
  /** 连续因上游流静默断连触发的自动重连次数（正常落定一轮后清零，防死循环） */
  streamStallReconnects?: number;
  failedInputSeq?: number;
  crossAccountResume?: boolean;
  resumeInput?: PendingWakeupPayload;
  retireAfterTurn?: boolean;
  retireReason?: LocalParkReason;
  /** 执行这次尝试的 Agent；本会话交接交回时按它找回各 Agent 自己的原生会话 */
  agentId?: string;
  /** 本会话交接：跟随循环已停掉进程、等调度器换人的时刻（请求本身在控制目录 switch-request.json） */
  switchedAt?: string;
  /** 这次尝试由本会话交接开始；nativeAttempt 为接回的是哪次尝试的原生会话（2A） */
  switchedFrom?: SessionRoundHandoff & { requestId: string; nativeAttempt?: number };
  /** 本次尝试持久化记录的原生目标模式状态（供休眠恢复、长时提醒与限流暂停保留） */
  goal?: SessionGoalState;
  /** 本次尝试明确解除了继承自前次尝试的目标 */
  goalCleared?: boolean;
  /** Codex 在途目标控制 RPC 的 inbox 序号（在 codexState.goalSettledSeq 追平前优先展示乐观状态，避免旧状态回弹） */
  goalPendingSeq?: number;
  /** 驾驶舱三引擎自主协作（CD-03） */
  collaborationEnabled?: boolean;
  collabDir?: string;
  collabNonce?: string;
  collabHintInjected?: boolean;
  collabPolicySignature?: string;
  /** 进程退出或失败时的脱敏错误原因（跨尝试、跨重启保留故障分类） */
  exitError?: string;
  exitAt?: string;
  managedDelegation?: boolean;
  isDelegationChild?: boolean;
  /** 同一子会话续接时保留用户显式收紧的上限；CLI 的旧档位本身不是上限。 */
  childPermissionLimit?: UnifiedCockpitPermissionMode;
  delegationMode?: DelegationMode;
  delegationParentWorkItemId?: string;
}

function roundAccountMeta(record: LocalRecord): Pick<SessionRoundError, 'accountId' | 'accountLabel'> {
  if (!record.accountId) return {};
  const label = record.accountName ?? record.authAccountLabel;
  return { accountId: record.accountId, accountLabel: record.isDelegationChild ? publicExecutionLabel(label) : label ?? record.accountId };
}

export interface LocalFollowUpHooks {
  snapshot(stageId: string): FollowUpQueueSnapshot;
  hasActiveItems(stageId: string): boolean;
  onRoundSettled(stageId: string): void;
}

export interface LocalDelegationHooks {
  childAuthority?(stageId: string): ChildAuthority | undefined;
  validateChild?(stageId: string, agentId: string): void;
  resolveChildWorkspace(childWorkItem: WorkItem): {
    managed?: boolean;
    worktree: string;
    sessionCwd?: string;
    relativeSubdir?: string;
    branch?: string;
    base?: string;
    isGitRepo: boolean;
    workspaceMode: SessionWorkspaceMode;
    mode: DelegationMode;
  } | undefined;
  attachParentSession(parentWorkItemId: string, parentStageId: string, attempt: number, previousNonce?: string): {
    collabDir: string;
    nonce: string;
    stageId: string;
    hintText: string;
    policySignature?: string;
  };
  detachParentSession?(parentStageId: string, attempt?: number): void;
  onParentPromptQueued?(parentWorkItemId: string, text: string, attempt: number, roundNumber: number, initial: boolean, seed?: RoutingSeed): void;
  prepareTurnCollaborationDirective?(
    parentWorkItemId: string,
    ctx: { attempt: number; roundNumber: number; lastSignature?: string; alreadyInjectedHint?: boolean; promptText?: string; preview?: RoutingPreview },
  ): {
    policySignature: string;
    enabled: boolean;
    directive?: string;
  };
  buildTurnCollaborationDirective?(parentWorkItemId: string, lastSignature?: string): {
    policySignature: string;
    directive?: string;
  };
  onChildApprovalChanged(childStageId: string, hasPending: boolean): void;
  onChildRateLimited(childStageId: string, detail: string): void;
  onChildExecution?(childStageId: string, execution: DelegationExecution): void;
  onChildRoundSettled(childStageId: string, outcome: ChildTurnSettlement): void;
  onParentRoundSettled(parentWorkItemId: string): void;
  isWaitingForDelegations?(parentWorkItemId: string): boolean;
  formatDelegationHandoffSections?(parentWorkItemId: string): Array<{ title: string; body: string }>;
  onDispose?(): void;
}

export interface LocalExecutorOptions {
  dataDir: string;
  worktreeDir: string;
  command?: string[];
  codexCommand?: string[];
  agyCommand?: string[];
  /** 按 EngineId 覆盖默认 CLI 启动命令（供多 Agent 测试或显式配置使用） */
  engineCommands?: Record<string, string[]>;
  modelCatalog?: LocalModelCatalog;
  skillCatalog?: LocalSkillCatalog;
  /** agy ACP 空闲休眠超时覆盖（毫秒）；未指定时沿用统一 idleTimeoutMs */
  agyIdleTimeoutMs?: number;
  /** 三引擎统一空闲休眠超时（毫秒）；缺省 30 分钟，0 表示关闭定时休眠 */
  idleTimeoutMs?: number;
  /** 运行中上游响应流静默断连判定超时（毫秒）；缺省 6 分钟，0 表示关闭 */
  streamStallTimeoutMs?: number;
  /** 全局空闲热进程保留上限（三引擎合并计数，LRU 优雅休眠）；缺省 3，0 表示不限 */
  maxIdleHotProcesses?: number;
  /** 检测到本机 Codex 升级后是否自动回收旧版常驻进程；缺省 true */
  autoRetireOutdatedCodex?: boolean;
  /** 目标模式长时运行软提醒阈值（分钟，0 关闭）；缺省 60 */
  goalLongRunRemindMinutes?: number;
  /** 后台进程治理巡检间隔（毫秒，Codex 版本漂移与 LRU 兜底）；缺省 60_000 */
  processGovernanceIntervalMs?: number;
  /** 存在活跃常驻 Codex 进程时的轻量配置/模型目录 stat 巡检间隔（毫秒，零子进程、零钥匙串）；缺省 3_000，0 关闭 */
  codexConfigWatchIntervalMs?: number;
  /** 交接摘要方式 B 的开关（local.handoffSummary）；关闭或没有 handoffSummarizer 时一律用方式 A */
  handoffSummary?: { enabled: boolean; timeoutMs?: number };
  /** 交接摘要方式 B 的实现（预留接口，见 handoff-briefing.ts）；超时、失败或空文字时回退方式 A */
  handoffSummarizer?: HandoffSummarizer;
  /** 是否为 agy ACP 启用独立运行时 HOME + 文件令牌隔离（缺省 true） */
  agyCredentialIsolation?: boolean;
  /** agy 凭据识别适配器（供测试注入及未来驾驶舱内多账号切换复用） */
  agyAuth?: AgyAuthAdapter;
  /** 驾驶舱引擎与多账号注册表（AP-01 / AP-04） */
  engineAccounts?: EngineAccountRegistry;
  /** 多账号池选号与冷却调度器（AP-04） */
  accountPool?: AccountPoolSelector;
  /** 只读会话视图里 resume 状态检查的缓存有效期（毫秒）；缺省 5 秒，避免 1.5s 轮询反复同步跑 lsof 阻塞事件循环 */
  resumeViewCacheTtlMs?: number;
  /** Worktree 生命周期钩子超时覆写（毫秒，供测试缩短超时等待） */
  worktreeSetupTimeoutMs?: number;
  worktreeCleanupTimeoutMs?: number;
  /** 回放缓存条数上限（不含运行中的活跃 attempt）；缺省 48 */
  attemptReplayCacheMaxEntries?: number;
  /** 回放缓存总字节上限（含工具输入、输出与解析器估值，运行中 attempt 受保护）；缺省 32 MiB */
  attemptReplayCacheMaxBytes?: number;
  /** ST-10：普通会话首轮只读共享背景薄钩子（严禁在 local-executor 内直连管家数据库） */
  stewardMemoryHook?: {
    buildInjectionBlock(ctx: {
      workItem: WorkItem;
      stage: StageTask;
      project: ProjectConfig;
      engine: string;
      isRestartWakeup: boolean;
    }): string;
  };
  /** 只有核心显式配置时才落盘派生段。只读巡检、诊断和未启用的调用方不写缓存。 */
  replayCacheDir?: string;
  /** 探针/测试可以替换为假 CLI 的环境；正式入口沿用用户环境。 */
  env?: NodeJS.ProcessEnv;
}
export type LocalEscapeMode = 'now' | 'wait' | 'interrupt';
export interface LocalEscapeResult { accepted: boolean; pending: boolean; mode: LocalEscapeMode; command: string; worktree: string; sessionId: string }
export type LocalDeleteWorktreeInfo = WorktreeDeleteInfo;
export interface LocalDeleteInspection {
  workspaceMode?: SessionWorkspaceMode;
  running: boolean;
  liveProcess: boolean;
  elsewhere: boolean;
  externalProcess: boolean;
  worktree?: LocalDeleteWorktreeInfo;
  archivedSnapshot?: ArchivedSnapshotDeleteInfo;
}
type ProcessState = 'alive' | 'dead' | 'unknown' | 'starting';
const writeJson = (file: string, data: unknown) => {
  const tmp = `${file}.${randomUUID()}.tmp`;
  try {
    writeFileSync(tmp, JSON.stringify(data), { mode: 0o600, flag: 'wx' });
    renameSync(tmp, file);
  } catch (error) {
    try { unlinkSync(tmp); } catch { /* ignore */ }
    throw error;
  }
};
const readJson = <T>(file: string): T | undefined => {
  try { return JSON.parse(readFileSync(file, 'utf8')) as T; }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined; throw error; }
};
const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
/** 检查交接前 worktree 时，跟随循环在一轮结束后最多每隔这么久重新核对一次（等人处理没做完的 git 操作） */
const SWITCH_WORKTREE_RECHECK_MS = 2_000;
/**
 * worktree 里没做完的 git 操作（rebase / merge / cherry-pick / revert / bisect）。
 * 这些标记都在每个 worktree 自己的 git 目录里；rebase 期间 HEAD 是游离的，`branch --show-current` 为空。
 * @returns 操作名与收尾办法；没有时为 undefined
 */
function unfinishedGitOperation(worktree: string): { name: string; how: string } | undefined {
  const gitDir = git(worktree, 'rev-parse', '--absolute-git-dir');
  const has = (name: string) => existsSync(join(gitDir, name));
  const steps = (op: string) => `完成（git ${op} --continue）或放弃（git ${op} --abort）`;
  if (has('rebase-merge') || has('rebase-apply')) return { name: 'rebase', how: steps('rebase') };
  if (has('MERGE_HEAD')) return { name: 'merge', how: steps('merge') };
  if (has('CHERRY_PICK_HEAD')) return { name: 'cherry-pick', how: steps('cherry-pick') };
  if (has('REVERT_HEAD')) return { name: 'revert', how: steps('revert') };
  if (has('BISECT_LOG')) return { name: 'bisect', how: '结束（git bisect reset）' };
  return undefined;
}
function fileVersion(path: string): string | undefined {
  try {
    const stat = statSync(path, { bigint: true, throwIfNoEntry: false });
    if (!stat) return;
    return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return undefined;
    throw error;
  }
}

/** Retention removes the plain log only after writing its gzip archive. */
function readAttemptBytes(path: string, background = false): Buffer {
  try { return readFileSync(path); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  try {
    const bytes = readFileSync(`${path}.gz`);
    // 只用 gzip 尾部的 ISIZE 建议一次输出块，避免解压后再拼整份大日志。
    // 多成员或长度回绕仍由 zlib 完整解码、校验；不依赖提示决定何时结束。
    const hint = bytes.length >= 18 ? bytes.readUInt32LE(bytes.length - 4) : 0;
    const chunkSize = hint >= 256 * 1024 && hint <= Math.min(64 * 1024 * 1024, bytes.length * 1024)
      ? hint + 1 : bytes.length >= 16 * 1024 ? 256 * 1024 : undefined;
    return gunzipSync(bytes, {
      ...(background ? { maxOutputLength: 96 * 1024 * 1024 } : {}),
      ...(chunkSize && performanceEnabled('replay') ? { chunkSize } : {}),
    });
  }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; return Buffer.alloc(0); }
}

function readAttemptLog(path: string, background = false): string {
  return readAttemptBytes(path, background).toString('utf8');
}

const MAX_DIFF_CHARS = 2_000_000;
const EXIT_RECEIPT_GRACE_MS = 2_000;
const DEFAULT_HANDOFF_SUMMARY_TIMEOUT_MS = 20_000;
const GRACEFUL_PARK_WAIT_MS = 2_000;
const DEFAULT_RESUME_VIEW_CACHE_TTL_MS = 5_000;
const DEFAULT_PROCESS_GOVERNANCE_INTERVAL_MS = 60_000;
const DEFAULT_CODEX_CONFIG_WATCH_INTERVAL_MS = 3_000;

/** 按最新轮次优先收集转交附件（含未送达队列与初始目标附件），并恢复时间顺序 */
function collectHandoffAttachments(
  store: AttachmentStore,
  rounds: readonly SessionRound[],
  pendingInputs: readonly SessionInput[],
  goalAttachments?: readonly AttachmentMeta[],
): AttachmentMeta[] {
  const chronological: AttachmentMeta[] = [
    ...(goalAttachments ?? []),
    ...rounds.flatMap(round => round.inputs.flatMap(input => input.attachments ?? [])),
    ...pendingInputs.flatMap(input => input.attachments ?? []),
  ];
  if (!chronological.length) return [];
  const order = new Map<string, number>();
  for (const item of chronological) if (!order.has(item.id)) order.set(item.id, order.size);
  const newestFirst: AttachmentMeta[] = [
    ...[...pendingInputs].reverse().flatMap(input => [...(input.attachments ?? [])].reverse()),
    ...[...rounds].reverse().flatMap(round => [...round.inputs].reverse().flatMap(input => [...(input.attachments ?? [])].reverse())),
    ...[...(goalAttachments ?? [])].reverse(),
  ];
  return store.resolveAvailable(newestFirst).sort((a, b) => (order.get(a.id) ?? 0) - (order.get(b.id) ?? 0));
}

/**
 * 交接说明里的累计改动：相对基线的文件清单与 diff（读不出或超过 20,000 字符时 patch 为 undefined）。
 * 是否内嵌由 handoff-briefing.ts 按行数决定。
 */
function handoffChanges(worktree: string, base: string, tree: string): { files: LocalDiffFile[]; patch?: string } {
  const files = snapshots.diffFiles(worktree, base, tree);
  const maxPatch = 20_000;
  let patch: string | undefined;
  try {
    const text = execFileSync('git', ['-C', worktree, '--literal-pathspecs', 'diff', '--no-color', '--no-ext-diff', '--no-textconv', '--no-renames', base, tree, '--'],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: maxPatch + 65536 });
    if (text.length <= maxPatch) patch = text;
  } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOBUFS') throw error; }
  return { files, ...(patch === undefined ? {} : { patch }) };
}

/** 本会话交接第一条输入里，你没写交接要求时会话页显示的文字 */
const SWITCH_DEFAULT_LABEL = '接着上面的对话继续';

export interface LocalDiffFile { status: string; path: string; additions: number; deletions: number; binary?: boolean; }
interface RoundSnapshot { key: string; offset: number; at: string; base?: string; tree?: string; head?: string; files: LocalDiffFile[]; totalFiles?: LocalDiffFile[]; error?: string }
interface SnapshotLedger { version: number; initialTree: string; latestTotalFiles?: LocalDiffFile[]; rounds: RoundSnapshot[] }
type RelayRequestMetric = { engine: string; roundIndex?: number; turnId?: string; promptId?: number; reqIndex?: number; startMs?: number; endMs?: number; outputTokens?: number; durationMs: number; at?: number };
interface RelayRequestMetricsIndex {
  version: string;
  ino: number;
  byteOffset: number;
  entries: RelayRequestMetric[];
  claudeByRound: Map<number, SingleRequestMetric[]>;
  codexByTurn: Map<string, SingleRequestMetric[]>;
  codexTurnOrder: string[];
  codexTurnSet: Set<string>;
  agyByPrompt: Map<number, RelayRequestMetric[]>;
}
const EMPTY_RELAY_METRICS_INDEX: RelayRequestMetricsIndex = {
  version: '',
  ino: 0,
  byteOffset: 0,
  entries: [],
  claudeByRound: new Map(),
  codexByTurn: new Map(),
  codexTurnOrder: [],
  codexTurnSet: new Set(),
  agyByPrompt: new Map(),
};
const MAX_SESSION_CHAIN_DEPTH = 10_000;
const ATTEMPT_REPLAY_CACHE_DEFAULT_MAX_ENTRIES = 48;

function lastExecutedRound(rounds: readonly SessionRound[]): SessionRound | undefined {
  for (let i = rounds.length - 1; i >= 0; i--) {
    if (!rounds[i].undeliveredOnly) return rounds[i];
  }
  return undefined;
}

interface AttemptReplayCache {
  stageId: string;
  engine: AgentEngine;
  archiveVersion?: string;
  segmentVersion?: string;
  hasOpenWakeup?: boolean;
  inode: string;
  size: number;
  mtimeMs?: number;
  estimatedBytes: number;
  tailOffset: number;
  parsedOffset: number;
  stableRounds: SessionRound[];
  tailRounds: SessionRound[];
  snapshotKeys?: Array<string | undefined>;
  pendingInputs?: SessionInput[];
  contextUsage?: SessionContextUsage;
  goal?: SessionGoalState;
  goalCleared?: boolean;
  headSample: string;
  boundarySample: string;
  parser?: IncrementalReplayParser;
  codexParser?: CodexReplayParser;
  /** 从派生段恢复、没有解析器时，沿用段内记录的本次轮次 ID */
  codexTurnIds?: string[];
  claudeSubagents?: ClaudeNativeSubagentTracker;
  seenEntries?: InboxEntry[];
}
export interface LocalSessionWorkspace {
  mode: SessionWorkspaceMode;
  isGitRepo: boolean;
  state?: WorktreeLifecycleState;
  branch?: string;
  userBranch?: string;
  baseRef?: string;
  pinned?: boolean;
  unloadedAt?: string;
  unloadReason?: WorktreeUnloadReason;
  hasArchivedSnapshot?: boolean;
  archiveDirty?: boolean;
  archiveUnmergedCommits?: number;
  appliedAt?: string;
  appliedToHead?: string;
  changeStatus?: WorktreeChangeStatus;
  hookError?: string;
}
/** 记录中的目录已由 LocalWorktreeManager 解析。这里只投影相对路径，打开前由本机再做 realpath 校验。 */
function sessionDirectories({ worktree, sessionCwd }: LocalRecord): { worktree: string; cwdRelativeToWorktree?: string } {
  if (!sessionCwd || !worktree || !isAbsolute(worktree) || !isAbsolute(sessionCwd)
    || worktree.includes('\0') || sessionCwd.includes('\0')) return { worktree };
  const subdir = relative(worktree, sessionCwd);
  if (!subdir || subdir === '..' || subdir.startsWith(`..${sep}`) || isAbsolute(subdir)) return { worktree };
  return { worktree, cwdRelativeToWorktree: subdir.split(sep).join('/') };
}

export interface LocalCockpitSession {
  stageId: string;
  attempt: number;
  state: SessionState;
  rounds: SessionRound[];
  systemEvents?: SessionSystemEvent[];
  pendingInputs: SessionInput[];
  queuedInputs?: SessionQueuedInput[];
  queuePausedReason?: SessionQueuePausedReason;
  midTurnInputCapability?: MidTurnInputCapability;
  contextUsage?: SessionContextUsage;
  goal?: SessionGoalState;
  handoffReady: { available: boolean; round?: number; reason?: string };
  sessionId?: string;
  worktree?: string;
  cwdRelativeToWorktree?: string;
  branch?: string;
  workspace?: LocalSessionWorkspace;
  resumedFrom?: number;
  handoff?: { at: string; mode: LocalEscapeMode; command: string; source?: 'escape' | 'external' };
  permissionMode: CockpitPermissionMode;
  model?: {
    requested?: string;
    value?: string;
    source?: 'claude' | 'codex' | 'acp' | 'pi-rpc';
    options?: SessionModelOption[];
    switchable: boolean;
    pending?: boolean;
    appliesNextTurn?: boolean;
    error?: string;
  };
  effort?: {
    requested: string;
    value?: string;
    supported?: string[];
    defaultEffort?: string;
    switchable: boolean;
    pending?: boolean;
    appliesNextTurn?: boolean;
    error?: string;
  };
  serviceTier?: {
    requested: string;
    value?: string;
    supported?: SessionServiceTierOption[];
    defaultServiceTier?: string;
    state?: 'on' | 'off' | 'cooldown';
    disabledReason?: string;
    switchable: boolean;
    pending?: boolean;
    appliesNextTurn?: boolean;
    error?: string;
  };
  waitingSince?: string;
  lastActivityAt?: string;
  changes?: { files: number; additions: number; deletions: number };
  canAccept: boolean;
  resume?: { available: boolean; reason?: string };
  restart?: { available: boolean; reason?: string; kind?: 'start' | 'switch' };
  hibernated?: { at: string; reason: LocalParkReason; message?: string };
  retireAfterTurn?: boolean;
  retireReason?: LocalParkReason;
  /** 当前会话使用的驾驶舱账号快照（AP-04） */
  account?: { id: string; label: string; accountLabel?: string; routeLabel?: string; pinned?: boolean };
  /** 本轮触发自动轮换后的提示（含是否因已有工具副作用暂停等确认） */
  rotationNotice?: { fromAccount?: string; toAccount?: string; targetAccountId?: string; reason: string; hadSideEffects: boolean };
  /** 已登记、还没执行的本会话交接：这一轮结束后交给 agentId；blocked 为这一轮已结束、但 worktree 状态不允许交接（如 rebase 做到一半）的原因，处理好后自动交接 */
  pendingSwitch?: { requestId: string; agentId: string; fromAgentId?: string; model?: string; effort?: string; note?: string; requestedAt: string; blocked?: string; fresh?: boolean };
  /** 本会话尝试链上各参与过且保留原生会话的 Agent 最近一次记录（含上次使用的模型与推理强度） */
  nativeAgents?: Record<string, { attempt: number; engine?: string; lastRound?: number; model?: string; effort?: string }>;
  /** 当前会话结构化故障（断网 / 账号认证 / 限额等可恢复故障不弹接回会话，输入框保持开放） */
  fault?: SessionFault;
  /** 本会话由引擎原生发起的子智能体（agy invoke_subagent / Claude Agent / Codex collab） */
  nativeSubagents?: NativeSubagentRecord[];
  collaboration?: SessionCollaborationState;
  approvals: ApprovalView[];
  /** true 表示当前对象为侧栏轻量摘要（未加载轮次正文、工具输出与详细介入记录），点开会话后按需拉取完整详情 */
  summaryOnly?: boolean;
}

export interface SessionWorkspaceViewMeta {
  mode?: SessionWorkspaceMode;
  baseRef?: string;
  pinned?: boolean;
  projectWorkspaceDir?: string;
  projectBaseRef?: string;
  includeChangeStatus?: boolean;
  initialPrompt?: {
    text: string;
    at?: string;
    attachments?: AttachmentMeta[];
    skills?: Array<{ name: string; displayName?: string; scope?: string }>;
  };
}

export interface ProcessInventoryItem {
  workItemId: string;
  stageId: string;
  attempt: number;
  title: string;
  projectId: string;
  projectName: string;
  agentId?: string;
  engine: AgentEngine;
  kind: 'managed' | 'elsewhere';
  state: 'running' | 'idle' | 'retiring' | 'elsewhere';
  relayPid?: number;
  cliPid?: number;
  cliVersion?: string;
  latestVersion?: string;
  outdated?: boolean;
  startedAt?: string;
  lastActivityAt?: string;
  idleMs?: number;
  canPark: boolean;
  parkBlockReason?: string;
  retireAfterTurn?: boolean;
  retireReason?: LocalParkReason;
}

export interface ProcessInventorySummary {
  totalLive: number;
  running: number;
  idle: number;
  outdated: number;
  elsewhere: number;
  hibernated: number;
  byEngine: { codex: number; 'claude-code': number; agy: number };
}

export interface ProcessInventoryResponse {
  settings: ProcessPolicySettings;
  summary: ProcessInventorySummary;
  items: ProcessInventoryItem[];
}

export interface SessionParkResult {
  parked: boolean;
  pending: boolean;
  alreadyParked?: boolean;
  reason?: string;
}

export interface ParkIdleProcessesResult {
  parked: Array<{ workItemId: string; stageId: string; title: string; engine: AgentEngine }>;
  skipped: Array<{ workItemId: string; stageId: string; title: string; engine: AgentEngine; reason: string }>;
}

interface ActiveLocalRun {
  stage: StageTask;
  workItemId: string;
  stageId: string;
  attempt: number;
  engine: AgentEngine;
  dir: string;
  startedAtMs: number;
  getLastActivityAt: () => number;
  cliVersion?: string;
  cliBinaryPath?: string;
  initialCodexConfigFp?: string;
  wake: () => void;
  retireRequested?: RetireRequestPayload;
  waitParked: Promise<void>;
  resolveParked: () => void;
}
export interface LocalRoundDiffSummary { attempt: number; round: number; base: string; head: string; tree?: string; files: LocalDiffFile[]; recordedAt: string; error?: string }
export interface LocalRoundDiff extends LocalRoundDiffSummary { scope: 'total' | 'round'; stat: string; patch: string; truncated?: boolean; selectedFile?: string; fromArchive?: boolean }
const snapshots = createRequire(import.meta.url)('../../scripts/cockpit/local-snapshots.cjs') as {
  captureTree(worktree: string, dir: string, ref?: string): { tree: string; head: string };
  captureTree(worktree: string, dir: string, ref: undefined, onlyTree: boolean, hints?: RoutingSeed['hints']): { tree: string };
  previewTree(worktree: string, dir: string): Promise<Pick<RoutingPreview, 'tree' | 'hints'>>;
  diffFiles(worktree: string, base: string, tree: string): LocalDiffFile[];
  refreshLastRound(dir: string, worktree: string, offset: number): boolean;
};

const AGY_TRANSCRIPT_TAIL_INITIAL_BYTES = 512 * 1024;
const AGY_TRANSCRIPT_TAIL_MAX_BYTES = 2 * 1024 * 1024;

/** 从 agy transcript_full.jsonl 尾部按有界窗口读取最新一轮文本，避免多十 MB 长会话阻塞事件循环 */
function readBoundedTranscriptTailSync(filePath: string): { text: string } | undefined {
  let stat;
  try { stat = statSync(filePath); } catch { return undefined; }
  if (stat.size <= AGY_TRANSCRIPT_TAIL_INITIAL_BYTES) {
    try { return { text: readFileSync(filePath, 'utf8') }; } catch { return undefined; }
  }
  const fd = openSync(filePath, 'r');
  try {
    let windowBytes = AGY_TRANSCRIPT_TAIL_INITIAL_BYTES;
    while (true) {
      const bytesToRead = Math.min(stat.size, windowBytes);
      const startOffset = stat.size - bytesToRead;
      const buf = Buffer.alloc(bytesToRead);
      const bytesRead = readSync(fd, buf, 0, bytesToRead, startOffset);
      let text = buf.subarray(0, bytesRead).toString('utf8');
      if (startOffset > 0) {
        const firstNewline = text.indexOf('\n');
        text = firstNewline >= 0 ? text.slice(firstNewline + 1) : '';
      }
      if (startOffset === 0 || text.includes('"USER_INPUT"') || windowBytes >= AGY_TRANSCRIPT_TAIL_MAX_BYTES) {
        return { text };
      }
      windowBytes = Math.min(AGY_TRANSCRIPT_TAIL_MAX_BYTES, windowBytes * 2);
    }
  } finally {
    closeSync(fd);
  }
}

/** 已结束尝试中不再有活跃进程：将未落定的 running 轮次与步骤收敛为终态副本（不修改缓存原对象） */
function sanitizeEndedAttemptRound(round: SessionRound): SessionRound {
  if (round.state !== 'running' && !round.steps.some(step => step.status === 'running')) return round;
  const state = round.state === 'running' ? 'interrupted' : round.state;
  return {
    ...round,
    state,
    steps: round.steps.map(step => {
      if (step.status !== 'running') return step;
      const settled = cloneReplayStep(step);
      if (state === 'interrupted') settled.status = 'failed';
      else delete settled.status;
      setStepOutput(settled);
      return settled;
    }),
  };
}

/** 汇总运行中会话最近一次真实活动时间（日志、回执、transcript/rollout 与输入时间的最大值） */
function computeRunningLastActivityAt(params: {
  logPath: string;
  ackPath: string;
  agyTranscriptPath?: string;
  codexRolloutPath?: string;
  startedAt: string;
  lastTurnEndedAt?: string;
  inboxEntries: readonly InboxEntry[];
  lastRoundInputs?: readonly SessionInput[];
  extraActivityMs?: number;
}): string | undefined {
  const mtimeMs = (file?: string): number => {
    if (!file) return 0;
    try { return statSync(file).mtimeMs; } catch { return 0; }
  };
  const candidates = [
    mtimeMs(params.logPath),
    mtimeMs(params.ackPath),
    mtimeMs(params.agyTranscriptPath),
    mtimeMs(params.codexRolloutPath),
    params.extraActivityMs ?? 0,
    Date.parse(params.startedAt),
    Date.parse(params.lastTurnEndedAt ?? ''),
    ...params.inboxEntries.map(entry => Date.parse(entry.at)),
    ...(params.lastRoundInputs ?? []).map(input => Date.parse(input.at)),
  ].filter(ms => Number.isFinite(ms) && ms > 0);
  if (!candidates.length) return undefined;
  return new Date(Math.min(Date.now(), Math.max(...candidates))).toISOString();
}

export class LocalStageExecutor implements StageExecutor {
  private readonly sessionCache = new SessionReplayCache<ReturnType<LocalStageExecutor['sessionUncached']>, LocalCockpitSession>();
  private readonly rolloutParseCache = new CodexRolloutParseCache(path => parseCodexRollout(readFileSync(path, 'utf8')));
  /** Read-only view cache for `session().resume` so 1.5s cockpit polls never block the event loop on synchronous lsof/ps/git checks. */
  private readonly resumeViewCache = new Map<string, {
    key: string;
    value: { available: boolean; reason?: string };
    checkedAt: number;
    refreshing?: boolean;
  }>();
  /** Read-only view cache for `<CODEX_HOME>/thread-writer-locks/<threadId>.lock` so polls never block on synchronous `lsof`. */
  private readonly codexExternalLockCache = new Map<string, {
    lockPath: string;
    lockSig: string;
    held: boolean;
    lockMtimeIso?: string;
    checkedAt: number;
    refreshing?: boolean;
  }>();
  /** Parsed prefix plus the currently open round for append-only relay logs (entry + byte bounded LRU). */
  private readonly attemptReplayCache = new Map<string, AttemptReplayCache>();
  private readonly acpPreloads = new AcpPreloads(fileVersion);
  readonly replaySegments?: ReplaySegments;
  /** 关闭回放加速也要随源记录清理此前生成的缓存。 */
  readonly replayRetention?: ReplaySegments;
  private attemptReplayCacheBytes = 0;
  /** Bounded tail cache for large agy transcript_full.jsonl files keyed by file path + version. */
  private readonly agyTranscriptTailCache = new Map<string, {
    version: string;
    text: string;
    turnMetrics?: AgyTranscriptTurnMetrics[];
    contextUsage?: SessionContextUsage | null;
  }>();
  /** Incremental byte-offset tracker for agy parent transcripts so earlier-round native subagents never vanish past the 512KB tail window. */
  private readonly agySubagentTrackerCache = new Map<string, {
    ino: number;
    offset: number;
    checkedSize: number;
    checkedMtimeMs: number;
    eofLineFed?: string;
    tracker: AgyNativeSubagentTracker;
  }>();
  /** Incremental byte-offset + indexed cache for per-request millisecond timing metrics recorded by agent-os-relay. */
  private readonly relayRequestMetricsCache = new Map<string, RelayRequestMetricsIndex>();
  /** Settled/versioned cache for per-attempt maintenance system events (/compact, /clear) to avoid full multi-MB log rereads. */
  private readonly systemEventsCache = new Map<string, { sig: string; logVersion?: string; settled: boolean; events: SessionSystemEvent[] }>();
  /** File-version cache for historical terminal handoff transcripts; closed `[after, before)` windows seal once computed. */
  private readonly terminalDataCache = new Map<string, { sig: string; sealedKey?: string; rounds: SessionRound[]; contextUsage?: SessionContextUsage }>();
  /** Short-TTL cache for verified PID start-time identities so hot follow() loops avoid spawning `ps` every 50ms. */
  private readonly verifiedProcessIdentity = new Map<number, { identity: string; verifiedAt: number }>();
  /** Lightweight version+TTL cache for Worktree four-state change status so 1.5s cockpit polls avoid git churn. */
  private readonly changeStatusCache = new Map<string, {
    key: string;
    value: WorktreeChangeStatus | undefined;
    checkedAt: number;
  }>();
  /** Lightweight TTL cache for per-project legacy worktree/branch cleanup count shown on the Project `…` badge. */
  private readonly legacyCountCache = new Map<string, { count: number; checkedAt: number }>();
  /** Lightweight version+TTL cache for inspectProjectGit so 1.5s cockpit polls avoid spawning git repeatedly. */
  private readonly sidebarProjects = new SidebarProjects();
  private readonly projectGitCache = new Map<string, { key: string; value: ProjectGitInfo; checkedAt: number }>();

  /** 会话附件：开会话与发消息时复制进工作项的附件目录，再按引擎交给 CLI */
  private readonly attachments: AttachmentStore;
  readonly worktrees: LocalWorktreeManager;
  private readonly agyAuth: AgyAuthAdapter;
  private readonly activeRuns = new Map<string, ActiveLocalRun>();
  private readonly activeSubagentLogPaths = new Map<string, string[]>();
  private readonly activeAgyHomeStarts = new Set<string>();
  private readonly pendingRetireKeys = new Set<string>();
  private processPrefsCache?: { version: string | undefined; value: ProcessPolicySettings; hasIdleOverride: boolean };
  private processGovernanceTimer?: ReturnType<typeof setInterval>;
  private codexConfigWatchTimer?: ReturnType<typeof setInterval>;
  private delegationHooks?: LocalDelegationHooks;
  private followUpHooks?: LocalFollowUpHooks;

  setDelegationHooks(hooks: LocalDelegationHooks | undefined): void {
    this.delegationHooks = hooks;
  }

  setFollowUpHooks(hooks: LocalFollowUpHooks | undefined): void {
    this.followUpHooks = hooks;
  }

  /** 解析该阶段当前引擎的运行中引导能力分层（支持 ACP 动态探测扩展升级） */
  midTurnInputCapabilityForStage(stage: StageTask, fallbackEngine?: string): MidTurnInputCapability {
    const record = this.record(stage);
    const engine = record?.engine ?? fallbackEngine ?? 'claude-code';
    const caps = this.engineCatalog().capabilitiesFor(engine);
    return resolveMidTurnInputCapability(caps);
  }

  /** 使用本轮输入对应的请求行，而非运行时模型选择器上的“下一轮”设置。 */
  private childRoundExecution(stage: StageTask, round: SessionRound | undefined, entries: readonly InboxEntry[]): DelegationExecution | undefined {
    const first = round?.inputs[0];
    if (!first?.delivered || (first.attempt !== undefined && first.attempt !== stage.attempts)) return undefined;
    const input = entries.find(e => e.seq === first.seq);
    const record = this.record(stage);
    return record && input ? childExecution(stage.attempts, record, input, round) : undefined;
  }

  /** 抓取当前子会话最新一轮已产生的执行回执（含已累计的 token 与耗时，供取消/断连前保留实证） */
  captureChildExecution(stage: StageTask): DelegationExecution | undefined {
    if (stage.attempts < 1) return undefined;
    const inbox = this.inbox(stage);
    const entries = inbox.entries();
    const view = this.sessionSnapshotForRuntime(stage);
    const lastRound = view.rounds.at(-1);
    const base = this.childRoundExecution(stage, lastRound, entries);
    if (!base) return undefined;
    if (base.durationMs !== undefined) return base;
    const startedAt = this.record(stage)?.startedAt;
    const startedMs = startedAt ? Date.parse(startedAt) : NaN;
    const elapsedMs = Number.isFinite(startedMs) ? Math.max(1, Date.now() - startedMs) : undefined;
    return elapsedMs ? { ...base, durationMs: elapsedMs } : base;
  }

  delegationSettlement(stage: StageTask, view: LocalCockpitSession, exitError?: string): ChildTurnSettlement {
    const inbox = this.inbox(stage);
    const entries = inbox.entries();
    const record = this.record(stage);
    const lastRound = view.rounds.at(-1);
    const baseExecution = this.childRoundExecution(stage, lastRound, entries);
    const startedMs = record?.startedAt ? Date.parse(record.startedAt) : NaN;
    const execution = baseExecution && baseExecution.durationMs === undefined && Number.isFinite(startedMs)
      ? { ...baseExecution, durationMs: Math.max(1, Date.now() - startedMs) }
      : baseExecution;
    return {
      ...childTurnOutcome(view, entries, inbox.acked(), exitError),
      effectsClear: isDelegationRoundEffectsClear(record, lastRound, view.pendingInputs.length),
      pendingApproval: view.approvals.some(a => a.status === 'pending'),
      execution,
    };
  }

  /** 仅在重启核对待停任务时使用。空闲、IPC 断开和 PID 无法核实都不是停止证明。 */
  delegationStopConfirmed(stage: StageTask): boolean {
    const record = this.record(stage);
    if (!record) return false;
    const states = this.processStates(record, this.dir(stage));
    return states.relay === 'dead' && states.cli === 'dead';
  }

  /** 确保 <dataDir>/local-bin/yanshi-collab 可执行脚本就绪，供开启协作的父会话调用 */
  private ensureCollabBinDir(): string {
    return ensureCollabBinDir(this.options.dataDir);
  }

  private fsSnapshotStoreDir(): string {
    return join(this.options.dataDir, 'local-control', '_fs-snaps');
  }

  private stewardFsSnapshotStoreDir(): string {
    return join(this.options.dataDir, 'local-control', '_steward-fs-snaps');
  }

  private readonly lruExemptions = new Set<(workItemId: string) => boolean>();

  /** 注册临时 LRU 卸载豁免（例如 ST-06 运行受信检查期间防止工作区被后台淘汰） */
  registerLruExemption(predicate: (workItemId: string) => boolean): () => void {
    this.lruExemptions.add(predicate);
    return () => { this.lruExemptions.delete(predicate); };
  }

  /** 解析指定目录所属的 Git 仓库根目录（非 Git 目录返回 undefined） */
  resolveGitRepoRoot(dir: string): string | undefined {
    try {
      if (!existsSync(dir)) return undefined;
      const inGit = hasGitAncestor(dir) || (() => {
        try { return hasGitAncestor(realpathSync(dir)); } catch { return true; }
      })();
      if (!inGit) return undefined;
      const root = execFileSync('git', ['-C', dir, 'rev-parse', '--show-toplevel'], {
        encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 5000,
      }).trim();
      return root || undefined;
    } catch {
      return undefined;
    }
  }

  /**
   * 异步采集 ST-06 成果工作区树快照：
   * - Git 仓库一律从仓库根采集（捕获子目录项目兄弟包变更），不阻塞事件循环；
   * - 非 Git 目录使用独立 `_steward-fs-snaps` 仓储，不挤占协作快照 LRU 上限；
   * - 可选 `anchorRef`（仅正式落盘证据时传入）挂入 `refs/agent-os/snapshots/...` 防 GC。
   */
  async captureStewardTreeAsync(
    dir: string,
    options: { anchorRef?: string } = {},
  ): Promise<{ tree: string; isGit: boolean; repoRoot: string; snapshotRef?: string; nestedRepos: string[] } | undefined> {
    if (!existsSync(dir)) return undefined;
    const inGit = hasGitAncestor(dir) || (() => {
      try { return hasGitAncestor(realpathSync(dir)); } catch { return true; }
    })();
    if (!inGit) {
      const tree = captureFsSnapshot(dir, this.stewardFsSnapshotStoreDir());
      return tree ? { tree, isGit: false, repoRoot: realpathSync(dir), nestedRepos: [] } : undefined;
    }
    const gitEnvStrip = [
      'GIT_DIR', 'GIT_WORK_TREE', 'GIT_COMMON_DIR', 'GIT_INDEX_FILE',
      'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_NAMESPACE', 'GIT_PREFIX', 'GIT_SUPER_PREFIX',
    ];
    const runGit = (cwd: string, args: string[], extraEnv: Record<string, string> = {}, input?: string): Promise<string> =>
      new Promise((resolvePromise, rejectPromise) => {
        const env: NodeJS.ProcessEnv = { ...process.env };
        for (const k of gitEnvStrip) delete env[k];
        const child = execFile('git', ['-C', cwd, '--literal-pathspecs', ...args], {
          encoding: 'utf8',
          env: { ...env, GIT_OPTIONAL_LOCKS: '0', ...extraEnv },
          maxBuffer: 32 * 1024 * 1024,
          timeout: 15_000,
        }, (err, stdout) => {
          if (err) rejectPromise(err);
          else resolvePromise(stdout);
        });
        if (input !== undefined && child.stdin) child.stdin.end(input);
      });
    try {
      const repoRoot = (await runGit(dir, ['rev-parse', '--show-toplevel'])).trim();
      if (!repoRoot) return undefined;
      const scratch = join(this.options.dataDir, 'local-control', '_steward-snap');
      mkdirSync(scratch, { recursive: true, mode: 0o700 });
      const index = join(scratch, `idx-${randomUUID()}`);
      const env = { GIT_INDEX_FILE: index, GIT_OPTIONAL_LOCKS: '0' };
      try {
        await runGit(repoRoot, ['read-tree', 'HEAD'], env);
        await runGit(repoRoot, ['add', '-A', '--', '.'], env);
        const ignoredRaw = await runGit(repoRoot, ['ls-files', '--cached', '--ignored', '--exclude-standard', '-z']);
        const ignoredTracked = ignoredRaw.split('\0').filter(name => {
          if (!name) return false;
          try { lstatSync(join(repoRoot, name)); return true; } catch { return false; }
        });
        if (ignoredTracked.length) {
          await runGit(repoRoot, ['add', '-f', '--pathspec-from-file=-', '--pathspec-file-nul'], env, `${ignoredTracked.join('\0')}\0`);
        }
        const tree = (await runGit(repoRoot, ['write-tree'], env)).trim();
        if (!tree) return undefined;
        // 识别子模块或嵌套 Git 仓库（160000 gitlink 与含独立 .git 的未跟踪目录），防止其内部未提交改动成为盲区。
        const nestedSet = new Set<string>();
        try {
          const treeEntries = await runGit(repoRoot, ['ls-tree', '-r', '-z', tree]);
          for (const entry of treeEntries.split('\0')) {
            const m = /^160000\s+commit\s+[0-9a-f]+\t(.+)$/.exec(entry);
            if (m?.[1]) nestedSet.add(m[1]);
          }
          const untrackedDirs = await runGit(repoRoot, ['ls-files', '--others', '--exclude-standard', '--directory', '-z']);
          for (const rawEntry of untrackedDirs.split('\0')) {
            if (!rawEntry || !rawEntry.endsWith('/')) continue;
            const clean = rawEntry.replace(/\/+$/, '');
            if (clean && existsSync(join(repoRoot, clean, '.git'))) nestedSet.add(clean);
          }
        } catch { /* ignore */ }
        let snapshotRef: string | undefined;
        if (options.anchorRef) {
          await runGit(repoRoot, ['update-ref', options.anchorRef, tree]);
          snapshotRef = options.anchorRef;
        }
        return { tree, isGit: true, repoRoot, ...(snapshotRef ? { snapshotRef } : {}), nestedRepos: [...nestedSet].sort() };
      } finally {
        try { rmSync(index, { force: true }); } catch { /* ignore */ }
        try { rmSync(`${index}.lock`, { force: true }); } catch { /* ignore */ }
      }
    } catch {
      return undefined;
    }
  }

  /** 采集指定工作区当前的版本快照：Git 目录使用 Git tree OID，纯非 Git 目录使用内容摘要 `fs:<sha256>`（受损 Git 或超限时失败关闭返回 undefined） */
  captureWorktreeTree(worktree: string, routingOnly = false, hints?: RoutingSeed['hints']): string | undefined {
    try {
      if (!existsSync(worktree)) return undefined;
      const inGit = hasGitAncestor(worktree) || (() => {
        try { return hasGitAncestor(realpathSync(worktree)); } catch { return true; }
      })();
      if (inGit) {
        const scratch = join(this.options.dataDir, 'local-control', '_collab-snap');
        mkdirSync(scratch, { recursive: true, mode: 0o700 });
        if (routingOnly && hints) {
          try { return snapshots.captureTree(worktree, scratch, undefined, true, hints).tree; }
          catch { /* 工作树变动或旧 Git 不支持单树恢复时重建临时索引 */ }
        }
        return snapshots.captureTree(worktree, scratch, undefined, routingOnly).tree;
      }
      return captureFsSnapshot(worktree, this.fsSnapshotStoreDir());
    } catch {
      return undefined;
    }
  }

  /** 在投递锁内、交付附件前预览。版本漂移则放弃；绝不把结果作为入箱后的基线或授权依据。 */
  async previewRoutingTree(stage: StageTask, policy: string): Promise<RoutingPreview | undefined> {
    const record = this.record(stage);
    if (!record?.collaborationEnabled || !record.collabHintInjected || record.isDelegationChild || !record.isGitRepo) return;
    const file = join(this.dir(stage), 'local.json');
    const version = fileVersion(file);
    const worktree = record.worktree;
    const scratch = join(this.options.dataDir, 'local-control', '_collab-snap');
    try {
      mkdirSync(scratch, { recursive: true, mode: 0o700 });
      const sampled = await snapshots.previewTree(worktree, scratch);
      if (version && fileVersion(file) === version) return { ...sampled, worktree, stageId: stage.id, attempt: stage.attempts, policy };
    } catch { /* 预览失败回到同步采集，与非 Git 路径一致 */ }
  }

  /** 计算指定工作区两棵 tree 之间的文件改动摘要（失败返回空数组，供展示降级） */
  diffWorktreeTrees(worktree: string, fromRef: string, toTree: string): LocalDiffFile[] {
    return this.diffWorktreeTreesStrict(worktree, fromRef, toTree) ?? [];
  }

  /** 严格版 tree diff：快照缺失、跨类型混用或 diff 异常时返回 undefined，避免把失败静默当作零改动 */
  diffWorktreeTreesStrict(worktree: string, fromRef: string, toTree: string): LocalDiffFile[] | undefined {
    try {
      if (!fromRef || !toTree) return undefined;
      if (isFsSnapshotRef(fromRef) || isFsSnapshotRef(toTree)) {
        const fsDiff = diffFsSnapshotsStrict(this.fsSnapshotStoreDir(), fromRef, toTree);
        return fsDiff?.map(f => ({ status: f.status, path: f.path, additions: f.additions, deletions: f.deletions }));
      }
      if (!existsSync(worktree)) return undefined;
      if (fromRef === toTree) return [];
      return snapshots.diffFiles(worktree, fromRef, toTree);
    } catch {
      return undefined;
    }
  }

  /** 为协作子任务提供 beforeTree..afterTree 的精确 Diff 响应（供右侧分屏 Diff Tab 直接消费） */
  delegationDiff(worktree: string, fromRef: string, toTree: string, selectedFile?: string): { rounds: LocalRoundDiffSummary[]; current?: LocalRoundDiff; reason?: string } {
    if (!existsSync(worktree)) return { rounds: [], reason: '工作区目录已不存在' };
    if (!fromRef || !toTree) return { rounds: [], reason: '该子任务没有可比对的快照' };
    if (isFsSnapshotRef(fromRef) || isFsSnapshotRef(toTree)) {
      const fsDiff = diffFsSnapshotsStrict(this.fsSnapshotStoreDir(), fromRef, toTree);
      if (!fsDiff) return { rounds: [], reason: '非 Git 目录快照清单已过期或不可用，无法比对' };
      const files: LocalDiffFile[] = fsDiff.map(f => ({ status: f.status, path: f.path, additions: f.additions, deletions: f.deletions }));
      const shown = selectedFile ? fsDiff.filter(f => f.path === selectedFile) : fsDiff;
      const stat = formatFsSnapshotStat(shown);
      const patch = fsDiff.length === 0
        ? '非 Git 目录内容摘要比对：本次快照区间内无文件变动。'
        : selectedFile && shown.length === 0
          ? `非 Git 目录内容摘要比对：文件 ${selectedFile} 在此快照区间内无变动。`
          : `非 Git 目录内容摘要比对（按内容哈希记录文件级变更，不含逐行补丁）：\n\n${stat}`;
      const summary: LocalRoundDiffSummary = {
        attempt: 1,
        round: 1,
        base: fromRef,
        head: toTree,
        tree: toTree,
        files,
        recordedAt: new Date().toISOString(),
      };
      return {
        rounds: [summary],
        current: {
          ...summary,
          scope: 'round',
          stat,
          patch,
          ...(selectedFile ? { selectedFile } : {}),
        },
      };
    }
    const files = this.diffWorktreeTrees(worktree, fromRef, toTree);
    const args = selectedFile
      ? ['-C', worktree, '--literal-pathspecs', 'diff', '--no-ext-diff', '--no-textconv', '--binary', fromRef, toTree, '--', selectedFile]
      : ['-C', worktree, '--literal-pathspecs', 'diff', '--no-ext-diff', '--no-textconv', fromRef, toTree];
    let patch = '';
    let truncated = false;
    try {
      const raw = execFileSync('git', args, { encoding: 'utf8', maxBuffer: 4 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] });
      if (raw.length > 250_000) {
        patch = raw.slice(0, 250_000);
        truncated = true;
      } else {
        patch = raw;
      }
    } catch {
      patch = '';
    }
    const stat = files.map(f => `${f.status} ${f.path} (+${f.additions} -${f.deletions})`).join('\n');
    const summary: LocalRoundDiffSummary = {
      attempt: 1,
      round: 1,
      base: fromRef,
      head: toTree,
      tree: toTree,
      files,
      recordedAt: new Date().toISOString(),
    };
    return {
      rounds: [summary],
      current: {
        ...summary,
        scope: 'round',
        stat,
        patch,
        ...(truncated ? { truncated: true } : {}),
        ...(selectedFile ? { selectedFile } : {}),
      },
    };
  }

  /** 运行期挂载 ST-10 只读共享背景钩子（由核心 HTTP 装配，不改动普通会话控制权与权限）。 */
  setStewardMemoryHook(hook?: LocalExecutorOptions['stewardMemoryHook']): void {
    this.options.stewardMemoryHook = hook;
  }

  /** 判断某活跃父会话是否已在运行中且未注入协作环境（开启协作时给用户轻提示，空闲时可无缝休眠重建） */
  hasLiveCollaborationEnv(stage: StageTask, options: { allowCachedProcess?: boolean } = {}): { live: boolean; hasEnv: boolean; idle: boolean } {
    const record = this.record(stage);
    if (!record) return { live: false, hasEnv: false, idle: true };
    const states = this.processStates(record, this.dir(stage), options.allowCachedProcess ? { allowCached: true } : {});
    const live = states.relay === 'alive' || states.cli === 'alive';
    const hasEnv = Boolean(record.collaborationEnabled && record.collabDir);
    if (!live || hasEnv) {
      return { live, hasEnv, idle: !live };
    }
    const view = this.sessionSnapshotForRuntime(stage);
    const idle = view.state !== 'running' && !view.pendingInputs.length && !view.approvals.some(a => a.status === 'pending');
    return { live, hasEnv, idle };
  }

  /** 获取某工作项最新尝试记录中的工作区上下文（供 DelegationCoordinator 为子会话共享工作区） */
  workspaceContextForWorkItem(stage: StageTask): {
    worktree: string;
    sessionCwd?: string;
    relativeSubdir?: string;
    branch?: string;
    base?: string;
    isGitRepo: boolean;
    workspaceMode: SessionWorkspaceMode;
  } | undefined {
    const latest = this.latestAttemptRecord(stage)?.record;
    if (!latest?.worktree) return undefined;
    return {
      worktree: latest.worktree,
      ...(latest.sessionCwd ? { sessionCwd: latest.sessionCwd } : {}),
      ...(latest.relativeSubdir ? { relativeSubdir: latest.relativeSubdir } : {}),
      ...(latest.branch ? { branch: latest.branch } : {}),
      ...(latest.base ? { base: latest.base } : {}),
      isGitRepo: latest.isGitRepo !== false,
      workspaceMode: latest.workspaceMode ?? 'local',
    };
  }
  private readonly sessionListeners = new Map<string, Set<() => void>>();
  /** 正在执行 parkRun 休眠停机的阶段集合（防空闲休眠无 retire-request.json 时与验收并发竞态） */
  private readonly parkingStages = new Set<string>();
  /** 遍历 sessions 目录找到的 Codex rollout 路径（按线程 id），见 codexRolloutPath */
  private readonly codexRolloutCache = new Map<string, { path?: string; checkedAt: number }>();

  /** 订阅指定阶段会话的实时日志与状态变化（供激活会话 SSE 增量流毫秒级推送）；返回取消订阅函数 */
  private readonly anySessionListeners = new Set<(stageId: string, options?: StageChangeOptions) => void>();

  subscribeSession(stageId: string, listener: () => void): () => void {
    let bucket = this.sessionListeners.get(stageId);
    if (!bucket) {
      bucket = new Set();
      this.sessionListeners.set(stageId, bucket);
    }
    bucket.add(listener);
    return () => {
      bucket!.delete(listener);
      if (bucket!.size === 0) this.sessionListeners.delete(stageId);
    };
  }

  /** 订阅任意阶段会话的实时变化（供 Push Relay 等后端观察者消费）；返回取消订阅函数 */
  subscribeAnySession(listener: (stageId: string, options?: StageChangeOptions) => void): () => void {
    this.anySessionListeners.add(listener);
    return () => {
      this.anySessionListeners.delete(listener);
    };
  }

  /** 通知指定阶段会话的实时流订阅者检查最新状态 */
  notifySessionChange(stageId: string, options?: StageChangeOptions): void {
    const bucket = this.sessionListeners.get(stageId);
    if (bucket?.size) {
      for (const listener of [...bucket]) {
        try { listener(); } catch { /* 订阅方异常不得影响执行主循环 */ }
      }
    }
    if (this.anySessionListeners.size) {
      for (const listener of [...this.anySessionListeners]) {
        try { listener(stageId, options); } catch { /* 订阅方异常不得影响执行主循环 */ }
      }
    }
  }

  get dataDir(): string { return this.options.dataDir; }
  get worktreeDir(): string { return this.options.worktreeDir; }

  constructor(private readonly options: LocalExecutorOptions) {
    if (options.replayCacheDir) {
      this.replayRetention = new ReplaySegments(options.replayCacheDir);
      if (performanceEnabled('replay')) this.replaySegments = this.replayRetention;
    }
    this.attachments = new AttachmentStore(options.dataDir);
    this.worktrees = new LocalWorktreeManager(options.worktreeDir, {
      ...(options.worktreeSetupTimeoutMs !== undefined ? { setupHookTimeoutMs: options.worktreeSetupTimeoutMs } : {}),
      ...(options.worktreeCleanupTimeoutMs !== undefined ? { cleanupHookTimeoutMs: options.worktreeCleanupTimeoutMs } : {}),
    });
    this.agyAuth = options.agyAuth ?? createDefaultAgyAuthAdapter();
  }

  private projectGitVersion(workspaceDir: string): string {
    let dir: string;
    try { dir = realpathSync(workspaceDir); } catch { return 'missing'; }
    // 项目允许指向仓库的子目录；切换分支不一定改变该子目录自身的 mtime。
    while (!existsSync(join(dir, '.git')) && dir !== dirname(dir)) dir = dirname(dir);
    const meta = this.resolveGitMetaDir(dir);
    return meta
      ? `${dir}|${this.gitHeadVersion(meta)}|${fileVersion(join(meta.commonDir, 'refs', 'heads')) ?? '-'}|${fileVersion(join(meta.commonDir, 'config')) ?? '-'}`
      : `non-git:${fileVersion(workspaceDir) ?? '-'}`;
  }

  sidebarProjectViews(store: TaskStore, projects: readonly ProjectConfig[], visible: readonly ProjectConfig[]) {
    return this.sidebarProjects.read(store, projects, visible, this.options.worktreeDir,
      this.worktrees, dir => this.projectGitVersion(dir), stage => this.record(stage));
  }

  inspectProjectGit(workspaceDir: string): ProjectGitInfo {
    if (!workspaceDir || !existsSync(workspaceDir)) {
      return { pathExists: false, isGitRepo: false, branches: [] };
    }
    const key = this.projectGitVersion(workspaceDir);
    const now = Date.now();
    const cached = this.projectGitCache.get(workspaceDir);
    if (cached && cached.key === key && now - cached.checkedAt < 30_000) {
      return cached.value;
    }
    const value = this.worktrees.inspectProjectGit(workspaceDir);
    this.projectGitCache.delete(workspaceDir);
    this.projectGitCache.set(workspaceDir, { key, value, checkedAt: now });
    if (this.projectGitCache.size > 50) {
      this.projectGitCache.delete(this.projectGitCache.keys().next().value!);
    }
    return value;
  }

  /** 清除项目 Git 概要缓存（重定位/热增删项目时立刻生效） */
  invalidateProjectGitCache(workspaceDir?: string): void {
    this.sidebarProjects.invalidate();
    if (workspaceDir) this.projectGitCache.delete(workspaceDir);
    else this.projectGitCache.clear();
  }

  validateBaseRef(workspaceDir: string, baseRef: string): string {
    return this.worktrees.validateBaseRef(workspaceDir, baseRef);
  }

  /**
   * 宿主默认 agy 凭证隔离目录按 stage 固定为 `<dataDir>/control/agy-home-<stageId>`：
   * 休眠/退出时仍会彻底清除令牌与软链，但在后续 attempt 唤醒重建时保持同一 `$HOME` 绝对路径，
   * 避免 agy 写入会话记录的历史上传图片路径（`$HOME/.gemini/antigravity-cli/brain/.../.user_uploaded/...`）
   * 因旧 `-a<N>/agy-home` 软链失效而持续触发 `dropping media`。
   */
  private agyStageHome(stageId: string): string {
    if (!stageId || /[\\/]/.test(stageId) || stageId === '.' || stageId === '..') {
      throw new Error(`非法 agy 阶段隔离目录标识：${stageId}`);
    }
    return join(this.options.dataDir, 'control', `agy-home-${stageId}`);
  }

  private stageIdFromControlDir(controlDir: string): string | undefined {
    const match = /^(.+)-a\d+$/.exec(basename(controlDir));
    return match?.[1];
  }

  private readStageAgyHomeOwner(stageId: string): { stageId: string; attempt: number } | undefined {
    try {
      const stageHome = this.agyStageHome(stageId);
      const homeStat = lstatSync(stageHome);
      if (homeStat.isSymbolicLink() || !homeStat.isDirectory()) return undefined;
      const ownerPath = join(stageHome, AGY_ISOLATED_HOME_OWNER_FILE);
      const ownerStat = lstatSync(ownerPath);
      if (ownerStat.isSymbolicLink() || !ownerStat.isFile()) return undefined;
      const parsed = JSON.parse(readFileSync(ownerPath, 'utf8')) as { stageId?: unknown; attempt?: unknown };
      if (typeof parsed.stageId === 'string' && typeof parsed.attempt === 'number' && Number.isSafeInteger(parsed.attempt)) {
        return { stageId: parsed.stageId, attempt: parsed.attempt };
      }
    } catch { /* absent or unreadable */ }
    return undefined;
  }

  private writeStageAgyHomeOwner(stageId: string, attempt: number): void {
    const ownerPath = join(this.agyStageHome(stageId), AGY_ISOLATED_HOME_OWNER_FILE);
    // 排他创建（wx）：绝不跟随任何同名软链或覆写外部文件
    writeFileSync(ownerPath, JSON.stringify({ stageId, attempt, createdAt: new Date().toISOString() }), { mode: 0o600, flag: 'wx' });
  }

  private cleanupLegacyAttemptAgyHome(controlDir: string): void {
    try {
      cleanupAgyIsolatedHome(join(controlDir, 'agy-home'), controlDir);
    } catch { /* best-effort legacy attempt-scoped isolated home cleanup */ }
  }

  private cleanupStageAgyHome(stageId: string, expectedAttempt?: number): void {
    try {
      if (expectedAttempt !== undefined) {
        const owner = this.readStageAgyHomeOwner(stageId);
        // 按 attempt 回收时必须明确匹配属主标记；缺失、损坏或不匹配一律拒绝误删
        if (!owner || owner.stageId !== stageId || owner.attempt !== expectedAttempt) return;
      }
      const controlRoot = join(this.options.dataDir, 'control');
      cleanupAgyIsolatedHome(this.agyStageHome(stageId), controlRoot);
    } catch { /* best-effort stage-scoped isolated home cleanup */ }
  }

  private cleanupAgyHome(controlDir: string, stageId?: string, expectedAttempt?: number): void {
    this.cleanupLegacyAttemptAgyHome(controlDir);
    if (stageId) this.cleanupStageAgyHome(stageId, expectedAttempt);
  }

  private isParkedRecord(stage: StageTask, record?: LocalRecord): boolean {
    return stage.status === 'needs_attention' && Boolean(record?.parkedAt) && !record?.handedOffAt && !record?.acceptedAt;
  }

  /** 判断会话阶段是否处于「空闲或切号已休眠」状态（下次发消息可透明唤醒） */
  isParked(stage: StageTask): boolean {
    return this.isParkedRecord(stage, this.record(stage));
  }

  /** 判断未归档会话阶段是否可通过发消息透明续接（含已休眠或意外中断但原生会话完整可续接的阶段） */
  canWakeResume(stage: StageTask): boolean {
    if (stage.status !== 'needs_attention' && stage.status !== 'failed') return false;
    const effective = this.effectiveAttempt(stage);
    const record = effective?.record;
    if (!record || record.handedOffAt || record.acceptedAt || record.switchedAt) return false;
    return this.resumeStateSync(stage).available;
  }

  /** 判断首轮尚未建立原生会话就失败的会话，是否可通过发消息或重试透明重启（不再锁死输入框） */
  canRestartWithInput(stage: StageTask): boolean {
    if (stage.status !== 'needs_attention' && stage.status !== 'failed') return false;
    const resume = this.resumeStateSync(stage);
    if (resume.available) return false;
    const restart = this.restartStateCoreSync(stage, resume);
    return restart.available && restart.kind === 'start';
  }

  /** 释放后台进程治理定时器（核心关闭或测试结束时调用） */
  dispose(): void {
    this.acpPreloads.clear();
    this.replaySegments?.cancelPreloads();
    this.sidebarProjects.invalidate();
    if (this.processGovernanceTimer) {
      clearInterval(this.processGovernanceTimer);
      this.processGovernanceTimer = undefined;
    }
    if (this.codexConfigWatchTimer) {
      clearInterval(this.codexConfigWatchTimer);
      this.codexConfigWatchTimer = undefined;
    }
    const hooks = this.delegationHooks;
    this.delegationHooks = undefined;
    hooks?.onDispose?.();
  }

  private codexWatchEnv(): NodeJS.ProcessEnv {
    const baseEnv = this.options.env ? { ...process.env, ...this.options.env } : process.env;
    const customEnv = this.options.engineAccounts?.runtimeEngineEnv('codex');
    return customEnv ? { ...baseEnv, ...customEnv } : baseEnv;
  }

  private ensureProcessGovernanceTimer(): void {
    if (!this.processGovernanceTimer) {
      const intervalMs = this.options.processGovernanceIntervalMs ?? DEFAULT_PROCESS_GOVERNANCE_INTERVAL_MS;
      if (intervalMs > 0) {
        this.processGovernanceTimer = setInterval(() => {
          if (this.activeRuns.size === 0) return;
          this.reconcileCodexVersionDrift();
          this.reconcileCodexConfigDrift();
          this.enforceHotProcessLru();
        }, intervalMs);
        this.processGovernanceTimer.unref?.();
      }
    }
    if (!this.codexConfigWatchTimer) {
      const codexWatchMs = this.options.codexConfigWatchIntervalMs ?? DEFAULT_CODEX_CONFIG_WATCH_INTERVAL_MS;
      if (codexWatchMs > 0) {
        this.codexConfigWatchTimer = setInterval(() => {
          let hasCodex = false;
          for (const run of this.activeRuns.values()) {
            if (run.engine === 'codex') { hasCodex = true; break; }
          }
          if (!hasCodex) return;
          this.reconcileCodexVersionDrift();
          this.reconcileCodexConfigDrift();
        }, codexWatchMs);
        this.codexConfigWatchTimer.unref?.();
      }
    }
  }

  private processPolicyDefaults(): ProcessPolicySettings {
    return {
      idleTimeoutMs: this.options.idleTimeoutMs ?? DEFAULT_PROCESS_IDLE_TIMEOUT_MS,
      maxIdleHotProcesses: this.options.maxIdleHotProcesses ?? DEFAULT_MAX_IDLE_HOT_PROCESSES,
      autoRetireOutdatedCodex: this.options.autoRetireOutdatedCodex ?? DEFAULT_AUTO_RETIRE_OUTDATED_CODEX,
      goalLongRunRemindMinutes: this.options.goalLongRunRemindMinutes ?? DEFAULT_GOAL_LONG_RUN_REMIND_MINUTES,
      delegationLongRunRemindMinutes: DEFAULT_DELEGATION_LONG_RUN_REMIND_MINUTES,
    };
  }

  /** 读取当前生效的进程治理策略（按 cockpit-process-prefs.json 文件版本轻量缓存，修改即生效） */
  processSettings(): ProcessPolicySettings {
    const prefsFile = processPrefsPath(this.options.dataDir);
    const version = fileVersion(prefsFile);
    if (this.processPrefsCache && this.processPrefsCache.version === version) {
      return this.processPrefsCache.value;
    }
    const defaults = this.processPolicyDefaults();
    const resolved = resolveProcessSettings(this.options.dataDir, defaults);
    let hasIdleOverride = false;
    if (version !== undefined) {
      try {
        const raw = readJson<{ idleTimeoutMs?: unknown }>(prefsFile);
        hasIdleOverride = typeof raw?.idleTimeoutMs === 'number';
      } catch {
        hasIdleOverride = false;
      }
    }
    this.processPrefsCache = { version, value: resolved, hasIdleOverride };
    return resolved;
  }

  private idleTimeoutForEngine(engine: AgentEngine): number {
    const settings = this.processSettings();
    if (engine === 'agy' && !this.processPrefsCache?.hasIdleOverride && this.options.agyIdleTimeoutMs !== undefined) {
      return this.options.agyIdleTimeoutMs;
    }
    return settings.idleTimeoutMs;
  }

  /** 更新进程治理策略并原子持久化到 cockpit-process-prefs.json；立即按新策略触发一次版本检查与 LRU 休眠 */
  async updateProcessSettings(patch: Partial<ProcessPolicySettings>): Promise<ProcessPolicySettings & { evicted: string[]; retiredOutdated: number }> {
    const next = writeProcessPrefs(this.options.dataDir, patch, this.processPolicyDefaults());
    this.processPrefsCache = undefined;
    // 立即唤醒全部运行中的跟随循环以感知最新空闲时限
    for (const run of this.activeRuns.values()) run.wake();
    const retiredOutdated = next.autoRetireOutdatedCodex
      ? this.reconcileCodexVersionDrift() + this.reconcileCodexConfigDrift()
      : 0;
    const evicted = await this.enforceHotProcessLru({ wait: true });
    return { ...next, evicted, retiredOutdated };
  }

  private detectInstalledCodexVersion(): { version?: string; binaryPath?: string } {
    const resolveEnv = this.options.env ? { ...process.env, ...this.options.env } : process.env;
    const resolvedCmd = resolveCodexCommand(this.options.codexCommand, resolveEnv);
    const isScriptRunner = resolvedCmd.length > 1 && /(?:^|[/\\])node(?:\.exe)?$/i.test(resolvedCmd[0] ?? '');
    const candidateBin = isScriptRunner
      ? undefined
      : resolvedCmd[0] === 'codex' ? resolveCodexBinary(resolveEnv) : resolvedCmd[0];
    const staticVersion = candidateBin ? readCodexBinaryVersion(candidateBin, { allowSpawn: false }) : undefined;
    const catalogVersion = this.options.modelCatalog?.engineStatus('codex')?.version;
    const version = staticVersion ?? catalogVersion;
    return {
      ...(candidateBin ? { binaryPath: candidateBin } : {}),
      ...(version ? { version } : {}),
    };
  }

  private requestRetireRun(entry: ActiveLocalRun, req: RetireRequestPayload): boolean {
    const record = readJson<LocalRecord>(join(entry.dir, 'local.json'));
    if (!record || record.acceptedAt || record.handedOffAt || record.parkedAt || record.switchedAt) return false;
    try {
      writeJson(join(entry.dir, 'retire-request.json'), req);
      entry.retireRequested = req;
      entry.wake();
      return true;
    } catch {
      return false;
    }
  }

  /** 仅在显式开启 agy 自动轮换且依赖额度判定（剩余额度优先或配置预切阈值）时，才在轮后静默探测 /usage */
  private shouldAutoRefreshAgyQuota(): boolean {
    const eng = this.options.engineAccounts?.getEngine('agy');
    if (!eng?.rotationEnabled) return false;
    return eng.rotationStrategy === 'quota' || typeof eng.rotationPreemptPercent === 'number';
  }

  /**
   * 检测到 agy 激活账号变化后，立刻通知所有旧账号常驻 agy acp 回收：
   * 空闲中的会话立即优雅停机休眠；正在跑的轮次标记 retireAfterTurn，待本轮 end_turn 后立刻回收。
   */
  reconcileAgyAccountChange(event: AgyAccountChangeEvent): number {
    if (event.source === 'error') return 0;
    let signaled = 0;
    for (const [runKey, entry] of this.activeRuns.entries()) {
      if (entry.engine !== 'agy') continue;
      const record = readJson<LocalRecord>(join(entry.dir, 'local.json'));
      if (!record || record.engine !== 'agy' || record.acceptedAt || record.handedOffAt || record.parkedAt) continue;
      if (record.authMode === 'api-key' || record.accountPinned || (record.accountId && record.accountId !== 'host-agy')) continue;
      if (record.authAccountKey && event.nextAccountKey && record.authAccountKey === event.nextAccountKey) continue;
      if (!record.authAccountKey && !event.previousAccountKey && !event.nextAccountKey) continue;
      const message = event.nextAccountLabel
        ? `检测到 Antigravity 已切换账号（${event.nextAccountLabel}），旧账号进程已回收；下次发消息将按新账号自动恢复`
        : '检测到 Antigravity 账号已变更，旧账号进程已回收；下次发消息将自动恢复';
      const req: RetireRequestPayload = {
        reason: 'account_changed',
        message,
        ...(event.nextAccountKey ? { nextAccountKey: event.nextAccountKey } : {}),
        requestedAt: event.at,
      };
      if (this.requestRetireRun(entry, req)) {
        this.pendingRetireKeys.add(runKey);
        signaled++;
      }
    }
    return signaled;
  }

  /**
   * 三家统一账号切换回收（AP-04）：
   * 用户在账号界面切换引擎激活主号后，回收该引擎下所有未锁定且仍在使用旧账号的常驻 CLI 子进程；
   * 空闲会话立即休眠，运行中轮次待 end_turn 后回收；下一条消息在原对话内用新账号原生续接。
   */
  usesAccount(id: string): boolean {
    return [...this.activeRuns.values()].some(r => readJson<LocalRecord>(join(r.dir, 'local.json'))?.accountId === id);
  }

  usesEngine(engine: SessionModelEngine): boolean {
    return [...this.activeRuns.values()].some(r => r.engine === engine || readJson<LocalRecord>(join(r.dir, 'local.json'))?.engine === engine);
  }

  /** 统计各账号当前常驻或运行中的会话数量（供账号管理页小方块展示活跃占用） */
  countActiveSessionsByAccount(): Map<string, number> {
    const counts = new Map<string, number>();
    for (const run of this.activeRuns.values()) {
      const rec = readJson<LocalRecord>(join(run.dir, 'local.json'));
      if (!rec) continue;
      const key = rec.accountId ?? (rec.authMode !== 'api-key' ? `host_default:${rec.engine ?? 'claude-code'}` : undefined);
      if (key) counts.set(key, (counts.get(key) ?? 0) + 1);
    }
    return counts;
  }

  sessionEngine(stage: StageTask): SessionModelEngine | undefined {
    const engine = this.effectiveAttempt(stage)?.record.engine;
    return engine && isSessionModelEngine(engine) ? engine : undefined;
  }

  reconcileAccountChange(engine: SessionModelEngine, nextAccountId: string | undefined, nextAccountLabel?: string): number {
    let signaled = 0;
    const at = new Date().toISOString();
    for (const [runKey, entry] of this.activeRuns.entries()) {
      if (entry.engine !== engine) continue;
      const record = readJson<LocalRecord>(join(entry.dir, 'local.json'));
      if (!record || record.engine !== engine || record.acceptedAt || record.handedOffAt || record.parkedAt) continue;
      if (record.accountPinned) continue;
      if (nextAccountId && record.accountId === nextAccountId) continue;
      const message = nextAccountLabel
        ? `已切换账号为「${nextAccountLabel}」，旧账号进程已回收；在原对话继续发消息将自动以新账号续接`
        : '账号已切换，旧账号进程已回收；在原对话继续发消息将自动以新账号续接';
      const req: RetireRequestPayload = {
        reason: 'account_changed',
        message,
        ...(nextAccountId ? { nextAccountKey: nextAccountId } : {}),
        requestedAt: at,
      };
      if (this.requestRetireRun(entry, req)) {
        this.pendingRetireKeys.add(runKey);
        signaled++;
      }
    }
    return signaled;
  }

  /** 对单个活跃会话触发原对话切号回收（AP-04：会话顶部下拉手动切号）；仅切换锁定态时不中断同账号进程 */
  retireSessionForAccountSwitch(stage: StageTask, nextAccountId: string, nextAccountLabel: string, pinToSession?: boolean): boolean {
    const runKey = `${stage.id}:${stage.attempts}`;
    const entry = this.activeRuns.get(runKey);
    if (!entry) return false;
    const record = readJson<LocalRecord>(join(entry.dir, 'local.json'));
    if (!record || record.acceptedAt || record.handedOffAt || record.parkedAt) return false;
    if (record.accountId === nextAccountId) {
      if (pinToSession !== undefined && Boolean(record.accountPinned) !== pinToSession) {
        try {
          const updated: LocalRecord = { ...record };
          if (pinToSession) updated.accountPinned = true;
          else delete updated.accountPinned;
          writeJson(join(entry.dir, 'local.json'), updated);
        } catch { /* controlDir may already be removed */ }
      }
      return false;
    }
    const req: RetireRequestPayload = {
      reason: 'account_changed',
      message: `已切换本会话账号为「${nextAccountLabel}」；在原对话发送消息将自动以新账号原生续接`,
      nextAccountKey: nextAccountId,
      requestedAt: new Date().toISOString(),
    };
    if (this.requestRetireRun(entry, req)) {
      this.pendingRetireKeys.add(runKey);
      return true;
    }
    return false;
  }

  /**
   * 检测到本机 Codex 二进制升级后，自动回收旧版本的常驻 codex app-server 进程：
   * 空闲会话立即优雅休眠，运行中会话标记 retireAfterTurn 并在本轮结束后立刻回收，避免跨版本长期驻留。
   */
  reconcileCodexVersionDrift(nextVersion?: string): number {
    const settings = this.processSettings();
    if (!settings.autoRetireOutdatedCodex) return 0;
    const latestVersion = nextVersion?.trim() || this.detectInstalledCodexVersion().version;
    if (!latestVersion) return 0;
    let signaled = 0;
    const nowIso = new Date().toISOString();
    for (const [runKey, entry] of this.activeRuns.entries()) {
      if (entry.engine !== 'codex') continue;
      const record = readJson<LocalRecord>(join(entry.dir, 'local.json'));
      if (!record || record.engine !== 'codex' || record.acceptedAt || record.handedOffAt || record.parkedAt) continue;
      const runningVersion = record.cliVersion ?? entry.cliVersion;
      if (!runningVersion || runningVersion === latestVersion) continue;
      if (entry.retireRequested?.reason === 'version_changed') continue;
      const req: RetireRequestPayload = {
        reason: 'version_changed',
        message: `检测到 Codex 已更新（v${runningVersion} → v${latestVersion}），已自动休眠旧版进程；发消息将以新版自动恢复`,
        requestedAt: nowIso,
      };
      if (this.requestRetireRun(entry, req)) {
        this.pendingRetireKeys.add(runKey);
        signaled++;
      }
    }
    return signaled;
  }

  /**
   * 任意内置引擎在应用内升级完成后，回收该引擎的旧版常驻进程：
   * 空闲进程立即优雅休眠，运行中会话标记 retireAfterTurn 并在本轮结束后回收，下一轮透明以新版续接。
   */
  reconcileEngineVersionChange(engine: SessionModelEngine, nextVersion?: string): number {
    const latestVersion = nextVersion?.trim() || undefined;
    if (!latestVersion) return 0;
    let signaled = 0;
    const nowIso = new Date().toISOString();
    for (const [runKey, entry] of this.activeRuns.entries()) {
      if (entry.engine !== engine) continue;
      const record = readJson<LocalRecord>(join(entry.dir, 'local.json'));
      if (!record || record.engine !== engine || record.acceptedAt || record.handedOffAt || record.parkedAt) continue;
      const runningVersion = record.cliVersion ?? entry.cliVersion;
      if (latestVersion && runningVersion && runningVersion === latestVersion) continue;
      if (entry.retireRequested?.reason === 'version_changed') continue;
      const verHint = runningVersion && latestVersion
        ? `（v${runningVersion} → v${latestVersion}）`
        : latestVersion
          ? `（v${latestVersion}）`
          : '';
      const req: RetireRequestPayload = {
        reason: 'version_changed',
        message: `检测到 ${engine} CLI 已升级${verHint}，已自动休眠旧版进程；发消息将以新版自动恢复`,
        requestedAt: nowIso,
      };
      if (this.requestRetireRun(entry, req)) {
        this.pendingRetireKeys.add(runKey);
        signaled++;
      }
    }
    return signaled;
  }

  /**
   * 检测到本机 Codex 配置文件或外部模型目录（如 Magpie model_catalog_json / magpie-desktop-models.json）更新后，
   * 自动回收启动时间早于配置更新时刻的常驻 codex app-server 进程：
   * 空闲会话立即优雅休眠，运行中会话标记 retireAfterTurn 并在本轮结束后回收，避免继续持有旧模型列表。
   */
  reconcileCodexConfigDrift(options?: { changedAtMs?: number }): number {
    const settings = this.processSettings();
    if (!settings.autoRetireOutdatedCodex) return 0;
    const resolveEnv = this.codexWatchEnv();
    const currentConfigFp = codexConfigFingerprint(resolveEnv);
    let latestConfigMtimeMs = 0;
    for (const file of codexConfigWatchFiles(resolveEnv)) {
      try {
        const mtimeMs = statSync(file).mtimeMs;
        if (mtimeMs > latestConfigMtimeMs) latestConfigMtimeMs = mtimeMs;
      } catch { /* absent file */ }
    }
    const explicitChangedMs = options?.changedAtMs;
    let signaled = 0;
    const nowIso = new Date().toISOString();
    for (const [runKey, entry] of this.activeRuns.entries()) {
      if (entry.engine !== 'codex') continue;
      const record = readJson<LocalRecord>(join(entry.dir, 'local.json'));
      if (!record || record.engine !== 'codex' || record.acceptedAt || record.handedOffAt || record.parkedAt || record.switchedAt) continue;
      if (record.credentialIsolated || (record.accountId && record.accountId !== 'host-codex')) continue;
      if (
        entry.retireRequested?.reason === 'config_changed'
        || entry.retireRequested?.reason === 'version_changed'
        || entry.retireRequested?.reason === 'account_changed'
      ) continue;
      const startedAtMs = Date.parse(record.startedAt) || entry.startedAtMs;
      const isStaleByEvent = explicitChangedMs !== undefined && startedAtMs <= explicitChangedMs;
      const isStaleByMtime = latestConfigMtimeMs > startedAtMs + 1_000;
      const isStaleByFp = entry.initialCodexConfigFp !== undefined && currentConfigFp !== entry.initialCodexConfigFp;
      if (!isStaleByEvent && !isStaleByMtime && !isStaleByFp) continue;
      const req: RetireRequestPayload = {
        reason: 'config_changed',
        message: '检测到 Codex 模型或配置已更新，已自动休眠旧进程；发消息将以最新列表自动恢复',
        requestedAt: nowIso,
      };
      if (this.requestRetireRun(entry, req)) {
        this.pendingRetireKeys.add(runKey);
        signaled++;
      }
    }
    return signaled;
  }

  /**
   * 执行全局空闲热进程 LRU 上限治理（三引擎合并计数）：
   * 仅淘汰当前可安全休眠的空闲会话（最久未活跃优先），运行中、待审批、待输入或存在活跃后台命令的会话严格豁免。
   */
  async enforceHotProcessLru(options?: { wait?: boolean }): Promise<string[]> {
    const settings = this.processSettings();
    // 每轮落定都会触发；进程总数都没超限时，无需逐个读取会话和队列。
    if (settings.maxIdleHotProcesses <= 0 || this.activeRuns.size <= settings.maxIdleHotProcesses) return [];
    const idleCandidates: Array<{ entry: ActiveLocalRun; lastActivityAt: number; isChild: boolean }> = [];
    for (const entry of [...this.activeRuns.values()]) {
      if (entry.retireRequested) continue;
      const rawRecord = readJson<LocalRecord>(join(entry.dir, 'local.json'));
      if (!rawRecord || rawRecord.acceptedAt || rawRecord.handedOffAt || rawRecord.parkedAt || rawRecord.switchedAt) continue;
      if (!rawRecord.isDelegationChild && this.delegationHooks?.isWaitingForDelegations?.(entry.workItemId)) continue;
      if (existsSync(join(entry.dir, 'switch-request.json')) || existsSync(join(entry.dir, 'handoff-request.json'))) continue;
      const { record, blockReason } = options?.wait
        ? await this.resolveParkBlockReason(entry, entry.stage)
        : { record: rawRecord, blockReason: this.parkBlockReason(rawRecord, this.session(entry.stage), entry.dir) };
      if (!record || blockReason !== undefined) continue;
      idleCandidates.push({ entry, lastActivityAt: entry.getLastActivityAt(), isChild: Boolean(record.isDelegationChild) });
    }
    const excess = idleCandidates.length - settings.maxIdleHotProcesses;
    if (excess <= 0) return [];
    idleCandidates.sort((a, b) =>
      Number(b.isChild) - Number(a.isChild)
      || a.lastActivityAt - b.lastActivityAt
      || a.entry.startedAtMs - b.entry.startedAtMs,
    );
    const victims = idleCandidates.slice(0, excess);
    const nowIso = new Date().toISOString();
    const evicted: string[] = [];
    const waits: Promise<void>[] = [];
    for (const { entry } of victims) {
      const ok = this.requestRetireRun(entry, {
        reason: 'lru',
        message: '空闲常驻进程超过上限，已自动休眠释放；下次发消息将自动恢复',
        requestedAt: nowIso,
      });
      if (ok) {
        evicted.push(entry.workItemId);
        if (options?.wait) waits.push(entry.waitParked);
      }
    }
    if (options?.wait && waits.length) {
      await Promise.race([Promise.all(waits), delay(GRACEFUL_PARK_WAIT_MS + 1_500)]);
    }
    return evicted;
  }

  /** 返回当前会话不能立即休眠的原因（undefined 表示可安全立即休眠） */
  private parkBlockReason(record: LocalRecord, view: LocalCockpitSession, dir: string): string | undefined {
    if (record.acceptedAt) return '会话已验收';
    if (record.handedOffAt) return '会话在外部终端继续中';
    if (record.parkedAt) return '会话已休眠';
    if (existsSync(join(dir, 'switch-request.json'))) return '正在等待本会话交接';
    if (existsSync(join(dir, 'handoff-request.json'))) return '正在交出到外部终端';
    if (view.goal && (view.goal.status === 'active' || view.goal.status === 'cancelling')) return '目标模式执行中';
    if (view.approvals.some(approval => approval.status === 'pending')) return '有工具调用等待审批';
    if (view.pendingInputs.length > 0 || (view.queuedInputs?.length ?? 0) > 0 || this.followUpHooks?.hasActiveItems(view.stageId)) return '有待送达的用户消息';
    if (view.systemEvents?.some(event => event.status === 'running')) return '原生维护命令执行中';
    const lastRound = view.rounds.at(-1);
    if (view.state === 'running' || lastRound?.steps.some(step => step.status === 'running' && step.input?.IsDaemon !== true)) {
      return '当前轮次运行中';
    }
    const parkProto = this.protocolFor(record.engine, record.protocol);
    if (parkProto === 'acp') {
      const acpState = this.acpState(dir, record.engine);
      if (!acpState?.ready || !(record.sessionId ?? acpState.sessionId)) return `${record.engine} 会话尚未完成初始化`;
      if (record.engine !== 'agy' && this.engineCatalog().capabilitiesFor(record.engine).nativeResume !== 'native') {
        return `${record.engine} 暂不支持原生休眠续接`;
      }
    } else if (parkProto === 'pi-rpc') {
      const piState = this.piState(dir);
      if (!piState?.ready || !(record.piSessionFile ?? piState.sessionFile)) return `${record.engine} 尚未落盘可续接会话文件`;
    } else if (parkProto === 'codex-rpc') {
      const codexState = readCodexState(dir);
      if (!codexState.threadId) return 'Codex 线程尚未建立';
      if (codexBusy(new AttemptInbox(dir, { readOnly: true }), codexState)) return '当前轮次运行中';
      if (!this.hasNativeSessionRecord({ ...record, sessionId: record.sessionId ?? codexState.threadId })) return 'Codex 原生会话记录尚未落盘';
      if (this.attemptReplayCache.get(dir)?.codexParser?.openProcessIds().some(pid => processAlive(pid))) {
        return '存在仍在运行的后台命令';
      }
    } else {
      if (!record.sessionId || !this.hasNativeSessionRecord(record)) return 'Claude 原生会话记录尚未落盘';
      if (view.rounds.some(round => round.steps.some(step => step.input?.run_in_background === true))) {
        return '使用过后台 Bash，休眠会中止后台服务';
      }
    }
    if (!['review', 'question', 'waiting', 'interrupted'].includes(view.state)) return '会话尚未进入空闲态';
    try {
      this.assertWorktree(record, { purpose: 'resume' });
    } catch (error) {
      return (error as Error).message;
    }
    return undefined;
  }

  /**
   * 判定会话的休眠阻断原因；若日志已显示本轮结束但 follow 循环尚未同步 codex.json / local.json，
   * 先唤醒 follow 刷新后再复检一次，避免本轮刚结束瞬间点击「休眠」误报「当前轮次运行中」。
   */
  private async resolveParkBlockReason(entry: ActiveLocalRun, stage: StageTask): Promise<{ record?: LocalRecord; blockReason?: string }> {
    let record = this.record(stage);
    if (!record) return {};
    let view = this.session(stage);
    let blockReason = this.parkBlockReason(record, view, entry.dir);
    if (blockReason === '当前轮次运行中' && view.state !== 'running') {
      entry.wake();
      for (let i = 0; i < 20; i++) {
        await delay(25);
        record = this.record(stage);
        if (!record) return {};
        view = this.session(stage);
        blockReason = this.parkBlockReason(record, view, entry.dir);
        if (blockReason !== '当前轮次运行中') break;
      }
    }
    return { record, blockReason };
  }

  /** 手动休眠单个本机会话：空闲时立即优雅休眠并等待退出；运行中则登记本轮结束后自动休眠 */
  async parkSession(
    stage: StageTask,
    options?: { reason?: LocalParkReason; message?: string; deferIfBusy?: boolean },
  ): Promise<SessionParkResult> {
    const initialRecord = this.record(stage);
    if (!initialRecord) throw new Error('本机会话尚未创建');
    if (initialRecord.acceptedAt) throw new Error('会话已验收结束');
    if (initialRecord.handedOffAt) throw new Error('会话正在外部终端运行，无法由驾驶舱休眠');
    if (this.isParkedRecord(stage, initialRecord)) {
      return { parked: true, pending: false, alreadyParked: true };
    }
    const runKey = `${stage.id}:${stage.attempts}`;
    const entry = this.activeRuns.get(runKey);
    if (!entry) {
      throw new Error('会话当前没有活跃的本机进程');
    }
    const { record, blockReason } = await this.resolveParkBlockReason(entry, stage);
    if (!record) throw new Error('本机会话尚未创建');
    if (this.isParkedRecord(stage, record)) {
      return { parked: true, pending: false, alreadyParked: true };
    }
    const reason = options?.reason ?? 'manual';
    const message = options?.message ?? '已手动休眠释放进程，下次发消息将自动恢复';
    const req: RetireRequestPayload = { reason, message, requestedAt: new Date().toISOString() };
    if (blockReason) {
      const deferrable = blockReason === '当前轮次运行中' || blockReason === '原生维护命令执行中' || blockReason === '有待送达的用户消息';
      if (options?.deferIfBusy && deferrable) {
        this.requestRetireRun(entry, req);
        return { parked: false, pending: true, reason: `${blockReason}，将在本轮结束后自动休眠释放` };
      }
      throw new Error(`当前不能休眠：${blockReason}`);
    }
    this.requestRetireRun(entry, req);
    await Promise.race([entry.waitParked, delay(GRACEFUL_PARK_WAIT_MS + 1_500)]);
    const after = this.record(stage);
    return { parked: Boolean(after?.parkedAt), pending: !after?.parkedAt };
  }

  /** 一键休眠当前所有可安全休眠的空闲本机进程（三引擎统一） */
  async parkAllIdle(store: TaskStore): Promise<ParkIdleProcessesResult> {
    const parked: ParkIdleProcessesResult['parked'] = [];
    const skipped: ParkIdleProcessesResult['skipped'] = [];
    const waits: Promise<void>[] = [];
    const nowIso = new Date().toISOString();
    for (const entry of [...this.activeRuns.values()]) {
      const item = store.getWorkItem(entry.workItemId);
      const title = item?.title ?? entry.workItemId;
      const { record, blockReason } = await this.resolveParkBlockReason(entry, entry.stage);
      if (!record) continue;
      if (blockReason) {
        skipped.push({ workItemId: entry.workItemId, stageId: entry.stageId, title, engine: entry.engine, reason: blockReason });
        continue;
      }
      const ok = this.requestRetireRun(entry, {
        reason: 'manual',
        message: '已手动释放空闲进程，下次发消息将自动恢复',
        requestedAt: nowIso,
      });
      if (ok) {
        parked.push({ workItemId: entry.workItemId, stageId: entry.stageId, title, engine: entry.engine });
        waits.push(entry.waitParked);
      }
    }
    if (waits.length) {
      await Promise.race([Promise.all(waits), delay(GRACEFUL_PARK_WAIT_MS + 2_000)]);
    }
    return { parked, skipped };
  }

  /** 盘点当前所有存活本机会话进程与外部终端占用，供驾驶舱与设置页进程治理面板实时展示 */
  inventoryProcesses(store: TaskStore, projects: readonly ProjectConfig[]): ProcessInventoryResponse {
    const settings = this.processSettings();
    const projectNameById = new Map(projects.map(project => [project.id, project.name || project.id]));
    const latestCodexVersion = this.detectInstalledCodexVersion().version;
    const now = Date.now();
    const items: ProcessInventoryItem[] = [];
    const seenWorkItems = new Set<string>();
    const byEngine = { codex: 0, 'claude-code': 0, agy: 0 };
    let runningCount = 0;
    let idleCount = 0;
    let outdatedCount = 0;
    let elsewhereCount = 0;
    let hibernatedCount = 0;

    // 1. 活跃受管本机进程（activeRuns，排除隐藏协作子会话）
    for (const entry of this.activeRuns.values()) {
      const workItem = store.getWorkItem(entry.workItemId);
      if (!workItem || workItem.parentWorkItemId) continue;
      seenWorkItems.add(workItem.id);
      const record = readJson<LocalRecord>(join(entry.dir, 'local.json'));
      if (!record) continue;
      const view = this.session(entry.stage);
      const receipt = readJson<{ pid?: number }>(join(entry.dir, 'receipts', 'state.json'));
      const blockReason = this.parkBlockReason(record, view, entry.dir);
      const canPark = !blockReason;
      const isRunning = view.state === 'running' || view.pendingInputs.length > 0 || Boolean(view.systemEvents?.some(e => e.status === 'running'));
      const retiring = Boolean(record.retireAfterTurn || entry.retireRequested);
      const state: ProcessInventoryItem['state'] = retiring ? 'retiring' : isRunning ? 'running' : 'idle';
      const cliVersion = record.cliVersion ?? entry.cliVersion;
      const latestVersion = entry.engine === 'codex' ? latestCodexVersion : undefined;
      const outdated = Boolean(entry.engine === 'codex' && cliVersion && latestVersion && cliVersion !== latestVersion);
      const lastActMs = entry.getLastActivityAt();
      const idleMs = isRunning ? 0 : Math.max(0, now - lastActMs);
      if (isRunning) runningCount++;
      else idleCount++;
      if (outdated) outdatedCount++;
      if (entry.engine === 'codex') byEngine.codex++;
      else if (entry.engine === 'claude-code') byEngine['claude-code']++;
      else if (entry.engine === 'agy') byEngine.agy++;
      items.push({
        workItemId: workItem.id,
        stageId: entry.stageId,
        attempt: entry.attempt,
        title: workItem.title,
        projectId: workItem.projectId,
        projectName: projectNameById.get(workItem.projectId) ?? workItem.projectId,
        ...(record.agentId ?? entry.stage.agentId ? { agentId: record.agentId ?? entry.stage.agentId } : {}),
        engine: entry.engine,
        kind: 'managed',
        state,
        ...(record.relayPid ? { relayPid: record.relayPid } : {}),
        ...(record.cliPid ?? receipt?.pid ? { cliPid: record.cliPid ?? receipt?.pid } : {}),
        ...(cliVersion ? { cliVersion } : {}),
        ...(latestVersion ? { latestVersion } : {}),
        ...(outdated ? { outdated: true } : {}),
        startedAt: record.startedAt,
        lastActivityAt: new Date(lastActMs).toISOString(),
        idleMs,
        canPark,
        ...(blockReason ? { parkBlockReason: blockReason } : {}),
        ...(record.retireAfterTurn ? { retireAfterTurn: true } : {}),
        ...(record.retireReason ?? entry.retireRequested?.reason ? { retireReason: record.retireReason ?? entry.retireRequested?.reason } : {}),
      });
    }

    // 2. 扫描未归档会话里的外部终端占用（elsewhere）与已休眠计数
    for (const workItem of store.listWorkItems()) {
      if (workItem.template !== 'session' || workItem.archivedAt || seenWorkItems.has(workItem.id)) continue;
      const stage = store.listStageTasks(workItem.id)[0];
      if (!stage || stage.attempts <= 0 || stage.status === 'completed') continue;
      const record = this.effectiveAttempt(stage)?.record;
      if (!record || record.acceptedAt) continue;
      const extCodex = !record.handedOffAt && record.engine === 'codex'
        ? this.codexExternalLockStateForView(stage, record)
        : { held: false };
      if (record.handedOffAt || extCodex.held) {
        elsewhereCount++;
        items.push({
          workItemId: workItem.id,
          stageId: stage.id,
          attempt: stage.attempts,
          title: workItem.title,
          projectId: workItem.projectId,
          projectName: projectNameById.get(workItem.projectId) ?? workItem.projectId,
          ...(record.agentId ?? stage.agentId ? { agentId: record.agentId ?? stage.agentId } : {}),
          engine: record.engine,
          kind: 'elsewhere',
          state: 'elsewhere',
          ...(record.cliVersion ? { cliVersion: record.cliVersion } : {}),
          startedAt: record.startedAt,
          ...((record.handedOffAt ?? extCodex.lockMtimeIso) ? { lastActivityAt: record.handedOffAt ?? extCodex.lockMtimeIso } : {}),
          canPark: false,
          parkBlockReason: record.handedOffAt ? '已交出到外部终端运行' : '正在外部 Codex 中运行',
        });
        continue;
      }
      if (this.isParkedRecord(stage, record)) {
        hibernatedCount++;
        continue;
      }
    }

    // 排序：受管旧版/运行中/空闲按空闲时长降序在前，外部终端在后
    items.sort((a, b) => {
      if (a.kind !== b.kind) return a.kind === 'managed' ? -1 : 1;
      if (Boolean(a.outdated) !== Boolean(b.outdated)) return a.outdated ? -1 : 1;
      if (a.state !== b.state) {
        const rank = (s: ProcessInventoryItem['state']) => (s === 'running' ? 0 : s === 'retiring' ? 1 : s === 'idle' ? 2 : 3);
        return rank(a.state) - rank(b.state);
      }
      return (b.idleMs ?? 0) - (a.idleMs ?? 0) || a.title.localeCompare(b.title);
    });

    return {
      settings,
      summary: {
        totalLive: runningCount + idleCount,
        running: runningCount,
        idle: idleCount,
        outdated: outdatedCount,
        elsewhere: elsewhereCount,
        hibernated: hibernatedCount,
        byEngine,
      },
      items,
    };
  }

  private readonly localRecordCache = new Map<string, { sig: string; value: LocalRecord | undefined }>();
  private readLocalRecordCached(filePath: string): LocalRecord | undefined {
    const sig = fileVersion(filePath) ?? '-';
    const hit = this.localRecordCache.get(filePath);
    if (hit && hit.sig === sig) return hit.value;
    const raw = sig === '-' ? undefined : readJson<LocalRecord>(filePath);
    const value = raw ? { ...raw, engine: raw.engine ?? 'claude-code' } : undefined;
    if (this.localRecordCache.size >= 512) {
      const oldest = this.localRecordCache.keys().next().value;
      if (oldest !== undefined) this.localRecordCache.delete(oldest);
    }
    this.localRecordCache.set(filePath, { sig, value });
    return value;
  }

  private dir(stage: StageTask): string { return join(this.options.dataDir, 'control', `${stage.id}-a${stage.attempts}`); }
  private record(stage: StageTask): LocalRecord | undefined {
    return this.readLocalRecordCached(join(this.dir(stage), 'local.json'));
  }
  private readonly ledgerCache = new Map<string, { sig: string; value: SnapshotLedger | undefined }>();
  private ledger(dir: string): SnapshotLedger | undefined {
    const filePath = join(dir, 'round-snapshots.json');
    const sig = fileVersion(filePath) ?? '-';
    const hit = this.ledgerCache.get(dir);
    if (hit && hit.sig === sig) return hit.value;
    const value = sig === '-' ? undefined : readJson<SnapshotLedger>(filePath);
    if (this.ledgerCache.size >= 256) {
      const oldest = this.ledgerCache.keys().next().value;
      if (oldest !== undefined) this.ledgerCache.delete(oldest);
    }
    this.ledgerCache.set(dir, { sig, value });
    return value;
  }
  private inbox(stage: StageTask): AttemptInbox { return new AttemptInbox(this.dir(stage)); }

  private readLogRange(path: string, offset: number, length?: number): string {
    let fd: number | undefined;
    try {
      const size = statSync(path).size;
      const start = Math.max(0, Math.min(offset, size));
      const count = Math.max(0, Math.min(length ?? size - start, size - start));
      if (!count) return '';
      fd = openSync(path, 'r');
      const bytes = Buffer.allocUnsafe(count);
      const read = readSync(fd, bytes, 0, count, start);
      return bytes.subarray(0, read).toString('utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return '';
      throw error;
    } finally {
      if (fd !== undefined) closeSync(fd);
    }
  }

  private readFdRange(fd: number, size: number, offset: number, length?: number): string {
    const start = Math.max(0, Math.min(offset, size));
    const count = Math.max(0, Math.min(length ?? size - start, size - start));
    if (!count) return '';
    const bytes = Buffer.allocUnsafe(count);
    const read = readSync(fd, bytes, 0, count, start);
    return bytes.subarray(0, read).toString('utf8');
  }

  private logSamples(path: string, size: number): { head: string; boundary: string } {
    if (size === 0) return { head: '', boundary: '' };
    const width = Math.min(256, size);
    if (this.readLogRange !== LocalStageExecutor.prototype.readLogRange) {
      return { head: this.readLogRange(path, 0, width), boundary: this.readLogRange(path, Math.max(0, size - width), width) };
    }
    let fd: number | undefined;
    try {
      fd = openSync(path, 'r');
      const head = this.readFdRange(fd, size, 0, width);
      const boundary = size <= width ? head : this.readFdRange(fd, size, size - width, width);
      return { head, boundary };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { head: '', boundary: '' };
      throw error;
    } finally {
      if (fd !== undefined) closeSync(fd);
    }
  }

  private entriesAreAppendOnly(
    previous: InboxEntry[] | undefined,
    next: InboxEntry[],
    parsedOffset?: number,
    usedKeys?: ReadonlySet<string>,
  ): boolean {
    if (!previous || next.length < previous.length) return false;
    for (let i = 0; i < previous.length; i += 1) {
      const a = previous[i];
      const b = next[i];
      if (a.seq !== b.seq || a.kind !== b.kind || a.method !== b.method || a.text !== b.text || a.line !== b.line) return false;
      if (a.logOffset !== b.logOffset) {
        // relay 刚送达一条尚未消费的 prompt 时会从 undefined 写上 logOffset：只要解析器还没越过该偏移且未使用该 seq，就无需整份重放日志
        const safeOffsetFill = a.logOffset === undefined
          && typeof b.logOffset === 'number'
          && parsedOffset !== undefined
          && b.logOffset >= parsedOffset
          && !usedKeys?.has(String(a.seq));
        if (!safeOffsetFill) return false;
      }
    }
    return true;
  }

  private splitCommittedLines(chunk: string): { committedLines: string[]; committedBytes: number; trailing: string } {
    const lastNl = chunk.lastIndexOf('\n');
    if (lastNl < 0) return { committedLines: [], committedBytes: 0, trailing: chunk };
    return {
      committedLines: chunk.slice(0, lastNl).split('\n'),
      committedBytes: Buffer.byteLength(chunk.slice(0, lastNl + 1)),
      trailing: chunk.slice(lastNl + 1),
    };
  }

  private replayTailWithTrailing(
    parser: IncrementalReplayParser,
    trailing: string,
    entries: InboxEntry[],
    acked: number,
  ): { rounds: SessionRound[]; contextUsage?: SessionContextUsage; goal?: SessionGoalState; goalCleared?: boolean } {
    if (!trailing.trim()) {
      return {
        rounds: parser.tailRounds(entries, acked),
        ...(parser.contextUsage ? { contextUsage: parser.contextUsage } : {}),
        ...(parser.goalState ? { goal: parser.goalState } : {}),
        ...(parser.goalCleared ? { goalCleared: true } : {}),
      };
    }
    const preview = parser.clone();
    preview.feedLines([trailing], entries, acked);
    const extraStable = syncRoundInputDelivery(preview.stableRounds.slice(parser.stableRounds.length), entries, acked);
    const usage = preview.contextUsage ?? parser.contextUsage;
    const goal = preview.goalCleared ? undefined : (preview.goalState ?? parser.goalState);
    const goalCleared = Boolean(preview.goalCleared || (!goal && parser.goalCleared));
    return {
      rounds: [...extraStable, ...preview.tailRounds(entries, acked)],
      ...(usage ? { contextUsage: usage } : {}),
      ...(goal ? { goal } : {}),
      ...(goalCleared ? { goalCleared: true } : {}),
    };
  }

  private inputEntries(entries: InboxEntry[]): InboxEntry[] {
    return entries.filter(entry => entry.kind === 'prompt' || !entry.kind);
  }

  /**
   * 按需把 rollout 里才有的内容（被策略拒绝的工具调用等）并进这次尝试的轮次；同线程的尝试共享一份解析结果。
   * @param ended 这次尝试的进程已退出（后面有了新尝试，或阶段已不在执行）。同一线程的后续尝试会继续写同一个 rollout：
   *   必须等全部落定轮次的 task_complete 落盘才能封存，不能把读过一次当成已对账。
   */
  private maybeReconcileCodexRollout(parser: CodexReplayParser, rolloutPath: string | undefined, ended: boolean): void {
    if (!rolloutPath || (ended && parser.finalReconciled)) return;
    const version = fileVersion(rolloutPath);
    if (!version) return;
    const settledCount = parser.settledTurnCount();
    const hasRunning = parser.hasRunningTurn();
    const newlySettled = settledCount > parser.reconciledSettledCount;
    const versionChanged = version !== parser.reconciledRolloutVersion;
    // 活跃轮中段不读全文件。进程退出后可能留下未闭合的最后一轮，
    // 不能让它阻止前面已落定轮次在 rollout 迟到时补全。
    const shouldReconcile = newlySettled
      || (versionChanged && (ended || (!hasRunning && (settledCount > 0 || !parser.contextUsage))));
    try {
      const allSettledMatched = shouldReconcile
        ? parser.reconcileRollout(this.rolloutParseCache.get(rolloutPath, version), version)
        : !versionChanged && parser.allSettledMatched;
      if (ended && allSettledMatched) parser.markFinalReconciled();
    } catch { /* rollout may be rotated or absent */ }
  }

  private replayCodexWithTrailing(
    parser: CodexReplayParser,
    trailing: string,
    entries: InboxEntry[],
    acked: number,
  ): { rounds: SessionRound[]; snapshotKeys: Array<string | undefined>; pendingInputs: SessionInput[]; contextUsage?: SessionContextUsage; goal?: SessionGoalState; goalCleared?: boolean } {
    if (!trailing.trim()) {
      const snap = parser.snapshot(entries, acked);
      return { ...snap, ...(parser.goalCleared ? { goalCleared: true } : {}) };
    }
    const preview = parser.clone();
    preview.feedLines([trailing], entries, acked);
    const snap = preview.snapshot(entries, acked);
    return { ...snap, ...(preview.goalCleared ? { goalCleared: true } : {}) };
  }

  /** 首次交互读取独立分片；增量、已缓存、开发者覆盖的读取实现仍用原逻辑。 */
  preloadSession(stage: StageTask, interested: () => boolean): Promise<void> | undefined {
    if (stage.attempts < 1 || this.readLogRange !== LocalStageExecutor.prototype.readLogRange || !performanceEnabled('replay')) return;
    const segments = this.replaySegments;
    const finished = ['completed', 'failed', 'needs_attention'].includes(stage.status);
    if (segments && (stage.attempts > 1 || finished) && !this.sessionCache.peek(stage)) {
      const missing = this.sessionChain(stage).filter(({ attempt, dir, record }) =>
        (attempt < stage.attempts || finished) && (record.engine === 'agy' || record.engine === 'codex')
        && !this.attemptReplayCache.has(dir) && segments.missing(stage.id + '-a' + attempt + '.replay.gz')
        && existsSync(stageLogPath(this.options.dataDir, stage.id, attempt) + '.gz'));
      const opening = segments.preload(stage.id, interested, missing, async (item, live) => {
        const { dir, record } = item;
        const path = stageLogPath(this.options.dataDir, stage.id, item.attempt);
        const eligible = () => live() && !this.attemptReplayCache.has(dir) && !this.isControlDirActive(dir)
          && this.readLocalRecordCached(join(dir, 'local.json')) === record && !existsSync(path) && existsSync(path + '.gz');
        if (!eligible()) return;
        if (record.engine === 'agy' && this.protocolFor(record.engine, record.protocol) === 'acp') {
          await this.acpPreloads.prepare(path + '.gz', record.engine, dir, live);
          if (!eligible()) return;
        }
        const { entries, acked } = replayInputs(dir);
        const rollout = record.engine === 'codex' ? this.codexRolloutPath(record) : undefined;
        this.replayAttempt(item, stage, entries, acked, rollout, true);
      });
      if (opening) return opening.then(valid => valid && interested() ? this.preloadActive(stage, interested) : undefined);
    }
    return this.preloadActive(stage, interested);
  }

  private preloadActive(stage: StageTask, interested: () => boolean): Promise<void> | undefined {
    const dir = this.dir(stage);
    if (this.attemptReplayCache.has(dir)) return;
    const record = this.record(stage);
    if (!record || record.engine === 'codex' || this.protocolFor(record.engine, record.protocol) !== 'acp') return;
    return this.acpPreloads.prepare(stageLogPath(this.options.dataDir, stage.id, stage.attempts), record.engine, dir,
      () => interested() && !this.attemptReplayCache.has(dir));
  }

  /** 后台只读入口。只读取已压缩的历史，不启动引擎，不创建控制目录，不触发全会话投影。 */
  prepareSealedReplay(stage: Pick<StageTask, 'id' | 'attempts' | 'status'>, attempt: number): Uint8Array | undefined {
    if (!/^[a-zA-Z0-9_-]+$/.test(stage.id) || !Number.isSafeInteger(attempt) || attempt < 1 || attempt > stage.attempts) return;
    const dir = join(this.options.dataDir, 'control', stage.id + '-a' + attempt);
    const record = this.readLocalRecordCached(join(dir, 'local.json'));
    if (!record || (record.engine !== 'agy' && record.engine !== 'codex') || record.controlDir !== dir) return;
    const { entries, acked } = replayInputs(dir);
    let packed: Uint8Array | undefined;
    const rollout = record.engine === 'codex' ? this.codexRolloutPath(record) : undefined;
    try {
      this.replayAttempt({ attempt, dir, record }, stage, entries, acked, rollout, true,
        (key, value) => { packed = packSegment(key, value); });
      return packed;
    } finally { this.deleteAttemptReplayCacheKey(dir); }
  }

  private replayAttempt(
    item: { attempt: number; dir: string; record: LocalRecord },
    stage: Pick<StageTask, 'id' | 'attempts' | 'status'>,
    entries: InboxEntry[],
    acked: number,
    codexRolloutPath?: string,
    /** 这次尝试的进程已退出（见 maybeReconcileCodexRollout） */
    ended = false,
    prepare?: (key: SegmentKey, value: ReplaySegment) => void,
  ): { rounds: SessionRound[]; snapshotKeys?: Array<string | undefined>; pendingInputs: SessionInput[]; contextUsage?: SessionContextUsage; goal?: SessionGoalState; goalCleared?: boolean; hasOpenWakeup?: boolean; claudeSubagents?: ClaudeNativeSubagentTracker; codexTurnIds?: ReadonlySet<string> } {
    const engine = item.record.engine;
    const path = stageLogPath(this.options.dataDir, stage.id, item.attempt);
    const key = item.dir;
    const stat = (() => { try { return statSync(path); } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined; throw error; } })();
    const archiveVersion = stat ? undefined : fileVersion(`${path}.gz`);
    const size = stat?.size ?? 0;
    const mtimeMs = stat?.mtimeMs;
    let cache = this.attemptReplayCache.get(key);
    const activeParser = engine === 'codex' ? cache?.codexParser : cache?.parser;
    const unchangedStat = Boolean(activeParser) && Boolean(stat) && cache!.engine === engine
      && String(stat!.ino) === cache!.inode && size === cache!.size && mtimeMs === cache!.mtimeMs;
    let samples: { head: string; boundary: string };
    let preloadedDelta: string | undefined;
    let appendOnly = false;
    if (unchangedStat) {
      samples = { head: cache!.headSample, boundary: cache!.boundarySample };
      appendOnly = this.entriesAreAppendOnly(cache!.seenEntries, entries, cache!.parsedOffset, activeParser!.usedKeys())
        && !(entries.length > (cache!.seenEntries?.length ?? 0) && activeParser!.needsFullReparse(entries));
    } else if (Boolean(activeParser) && Boolean(stat) && cache!.engine === engine && String(stat!.ino) === cache!.inode && size >= cache!.size) {
      const entriesOk = this.entriesAreAppendOnly(cache!.seenEntries, entries, cache!.parsedOffset, activeParser!.usedKeys())
        && !(entries.length > (cache!.seenEntries?.length ?? 0) && activeParser!.needsFullReparse(entries));
      if (entriesOk && this.readLogRange === LocalStageExecutor.prototype.readLogRange) {
        // 单次 openSync 完成前缀校验、新尾样本与增量块读取，将 5 次 open/close 压为 1 次
        let fd: number | undefined;
        try {
          fd = openSync(path, 'r');
          const prevW = Math.min(256, cache!.size);
          const headPrev = this.readFdRange(fd, size, 0, prevW);
          const boundaryPrev = cache!.size <= prevW ? headPrev : this.readFdRange(fd, size, cache!.size - prevW, prevW);
          if (headPrev === cache!.headSample && boundaryPrev === cache!.boundarySample) {
            appendOnly = true;
            const curW = Math.min(256, size);
            const curHead = curW === prevW ? headPrev : this.readFdRange(fd, size, 0, curW);
            const curBoundary = size === cache!.size ? boundaryPrev : (size <= curW ? curHead : this.readFdRange(fd, size, size - curW, curW));
            samples = { head: curHead, boundary: curBoundary };
            if (size > cache!.size || cache!.parsedOffset < size) {
              preloadedDelta = this.readFdRange(fd, size, cache!.parsedOffset);
            }
          } else {
            samples = this.logSamples(path, size);
          }
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'ENOENT') samples = { head: '', boundary: '' };
          else throw error;
        } finally {
          if (fd !== undefined) closeSync(fd);
        }
      } else {
        samples = this.logSamples(path, size);
        appendOnly = entriesOk
          && this.readLogRange(path, 0, Math.min(256, cache!.size)) === cache!.headSample
          && this.readLogRange(path, Math.max(0, cache!.size - Math.min(256, cache!.size)), Math.min(256, cache!.size)) === cache!.boundarySample;
      }
    } else {
      samples = stat ? this.logSamples(path, size) : { head: '', boundary: '' };
    }
    // 仅已压缩封存、已结束的历史。即使出现 .gz，活跃/待唤醒的本轮也必须保留协议解析器与进程跟踪。
    const sealed = item.attempt < stage.attempts || ['completed', 'failed', 'needs_attention'].includes(stage.status);
    const source = archiveVersion && ended && sealed && (this.replaySegments || prepare) && !this.isControlDirActive(item.dir)
      ? { stageId: stage.id, attempt: item.attempt, engine, protocol: this.protocolFor(engine, item.record.protocol),
        dir: item.dir, log: path, entries, acked, rollout: codexRolloutPath }
      : undefined;
    const segment = source && segmentKey(source, fileVersion);
    if (prepare && !segment) return { rounds: [], pendingInputs: [] };
    const sameArchive = archiveVersion !== undefined && cache?.archiveVersion === archiveVersion && cache.engine === engine
      && cache.segmentVersion === segment?.version && cache.seenEntries?.length === entries.length
      && this.entriesAreAppendOnly(cache.seenEntries, entries);
    const buildFull = (): AttemptReplayCache => {
      const proto = this.protocolFor(engine, item.record.protocol);
      const decoded = engine !== 'codex' && proto === 'acp' && (archiveVersion || size >= 1024 * 1024)
        && this.readLogRange === LocalStageExecutor.prototype.readLogRange && performanceEnabled('replay')
        ? this.acpPreloads.take(archiveVersion ? path + '.gz' : path, engine, entries, acked)
          ?? replayAcpBytes(engine, readAttemptBytes(path, Boolean(prepare)), !stat, entries, acked) : undefined;
      const fullLog = decoded ? '' : stat ? this.readLogRange(path, 0) : readAttemptLog(path, Boolean(prepare));
      if (engine === 'codex') {
        const codexParser = createCodexReplayParser();
        let parsedOffset = 0;
        let trailing = '';
        if (stat) {
          const split = this.splitCommittedLines(fullLog);
          if (split.committedLines.length) codexParser.feedFullLines(split.committedLines, entries, acked);
          parsedOffset = split.committedBytes;
          trailing = split.trailing;
        } else if (fullLog) {
          codexParser.feedFullLines(fullLog.split('\n'), entries, acked);
        }
        this.maybeReconcileCodexRollout(codexParser, codexRolloutPath, ended);
        const snap = this.replayCodexWithTrailing(codexParser, trailing, entries, acked);
        return {
          stageId: stage.id,
          engine, archiveVersion, inode: stat ? String(stat.ino) : '-', size, mtimeMs, estimatedBytes: 0,
          tailOffset: codexParser.stableOffset, parsedOffset,
          stableRounds: [],
          tailRounds: snap.rounds,
          snapshotKeys: snap.snapshotKeys,
          pendingInputs: snap.pendingInputs,
          ...(snap.contextUsage ? { contextUsage: snap.contextUsage } : {}),
          ...(snap.goal ? { goal: snap.goal } : {}),
          ...(snap.goalCleared ? { goalCleared: true } : {}),
          headSample: samples.head, boundarySample: samples.boundary,
          codexParser, seenEntries: entries.map(entry => ({ ...entry })),
        };
      }
      const parser: IncrementalReplayParser = decoded?.parser ?? (proto === 'acp'
        ? (engine === 'agy' ? createAgyReplayParser() : createAcpReplayParser(engine))
        : proto === 'pi-rpc'
          ? createPiRpcReplayParser()
          : createClaudeReplayParser());
      const claudeSubagents = proto === 'claude-stream' ? new ClaudeNativeSubagentTracker() : undefined;
      let parsedOffset = 0;
      let trailing = '';
      if (decoded) {
        parsedOffset = decoded.parsedOffset;
        trailing = decoded.trailing;
      } else if (stat) {
        const split = this.splitCommittedLines(fullLog);
        if (split.committedLines.length) {
          parser.feedLines(split.committedLines, entries, acked);
          claudeSubagents?.feedLines(split.committedLines);
        }
        parsedOffset = split.committedBytes;
        trailing = split.trailing;
      } else if (fullLog) {
        const allLines = fullLog.split('\n');
        parser.feedLines(allLines, entries, acked);
        claudeSubagents?.feedLines(allLines);
      }
      parser.applyEntries?.(entries, acked);
      const tail = this.replayTailWithTrailing(parser, trailing, entries, acked);
      const snapshotKeys = parser.stableSnapshotKeys
        ? [...parser.stableSnapshotKeys, ...tail.rounds.map(() => undefined)]
        : undefined;
      return {
        stageId: stage.id,
        engine, archiveVersion, inode: stat ? String(stat.ino) : '-', size, mtimeMs, estimatedBytes: 0,
        tailOffset: parser.stableOffset, parsedOffset,
        stableRounds: [...syncRoundInputDelivery(parser.stableRounds, entries, acked)],
        tailRounds: tail.rounds,
        ...(snapshotKeys ? { snapshotKeys } : {}),
        ...(tail.contextUsage ? { contextUsage: tail.contextUsage } : {}),
        ...(tail.goal ? { goal: tail.goal } : {}),
        ...(tail.goalCleared ? { goalCleared: true } : {}),
        headSample: samples.head, boundarySample: samples.boundary,
        parser,
        ...(claudeSubagents ? { claudeSubagents } : {}),
        seenEntries: entries.map(entry => ({ ...entry })),
      };
    };

    if (!cache || (!appendOnly && !sameArchive)) {
      const stored = segment && this.replaySegments?.read(segment);
      if (stored) {
        cache = { ...stored, stageId: stage.id, engine, archiveVersion, segmentVersion: segment!.version,
          inode: '-', size: 0, estimatedBytes: 0, tailOffset: 0, parsedOffset: 0, headSample: '', boundarySample: '',
          seenEntries: entries.map(entry => ({ ...entry })) };
      } else {
        cache = buildFull();
        cache.segmentVersion = segment?.version;
        if (segment && source && !cache.claudeSubagents && !cache.codexParser?.openProcessIds().length
          && (!source.rollout || !cache.codexParser || cache.codexParser.finalReconciled)
          && segmentKey(source, fileVersion)?.version === segment.version) {
          const { stableRounds, tailRounds, snapshotKeys, pendingInputs, contextUsage, goal, goalCleared } = cache;
          const value = { stableRounds, tailRounds, snapshotKeys, pendingInputs,
            contextUsage, goal, goalCleared, hasOpenWakeup: cache.parser?.hasOpenWakeup,
            ...(cache.codexParser ? { codexTurnIds: [...cache.codexParser.knownTurnIds()] } : {}) };
          if (prepare) prepare(segment, value);
          else this.replaySegments?.save(segment, value);
        }
      }
    } else if (appendOnly && engine === 'codex' && cache.codexParser) {
      let trailing = '';
      if (size > cache.size || cache.parsedOffset < size) {
        const chunk = preloadedDelta !== undefined ? preloadedDelta : this.readLogRange(path, cache.parsedOffset);
        const split = this.splitCommittedLines(chunk);
        if (split.committedLines.length) cache.codexParser.feedLines(split.committedLines, entries, acked);
        cache.parsedOffset += split.committedBytes;
        trailing = split.trailing;
      }
      if (cache.codexParser.needsFullReparse(entries)) {
        cache = buildFull();
      } else {
        this.maybeReconcileCodexRollout(cache.codexParser, codexRolloutPath, ended);
        const snap = this.replayCodexWithTrailing(cache.codexParser, trailing, entries, acked);
        cache.tailOffset = cache.codexParser.stableOffset;
        cache.tailRounds = snap.rounds;
        cache.snapshotKeys = snap.snapshotKeys;
        cache.pendingInputs = snap.pendingInputs;
        cache.contextUsage = snap.contextUsage;
        cache.goal = snap.goal;
        cache.goalCleared = snap.goalCleared;
        cache.size = size;
        cache.mtimeMs = mtimeMs;
        cache.headSample = samples.head;
        cache.boundarySample = samples.boundary;
        cache.seenEntries = entries.map(entry => ({ ...entry }));
      }
    } else if (appendOnly && cache.parser) {
      let trailing = '';
      if (size > cache.size || cache.parsedOffset < size) {
        const chunk = preloadedDelta !== undefined ? preloadedDelta : this.readLogRange(path, cache.parsedOffset);
        const split = this.splitCommittedLines(chunk);
        if (split.committedLines.length) {
          cache.parser.feedLines(split.committedLines, entries, acked);
          cache.claudeSubagents?.feedLines(split.committedLines);
        }
        cache.parsedOffset += split.committedBytes;
        trailing = split.trailing;
      }
      // 日志没有新行时也要处理新送达的打断：agy 空闲时对 session/cancel 没有任何输出
      cache.parser.applyEntries?.(entries, acked);
      if (cache.parser.needsFullReparse(entries)) {
        cache = buildFull();
      } else {
        const tail = this.replayTailWithTrailing(cache.parser, trailing, entries, acked);
        cache.stableRounds = [...syncRoundInputDelivery(cache.parser.stableRounds, entries, acked)];
        cache.tailOffset = cache.parser.stableOffset;
        cache.tailRounds = tail.rounds;
        cache.snapshotKeys = cache.parser.stableSnapshotKeys
          ? [...cache.parser.stableSnapshotKeys, ...tail.rounds.map(() => undefined)]
          : undefined;
        cache.contextUsage = tail.contextUsage;
        cache.goal = tail.goal;
        cache.goalCleared = tail.goalCleared;
        cache.size = size;
        cache.mtimeMs = mtimeMs;
        cache.headSample = samples.head;
        cache.boundarySample = samples.boundary;
        cache.seenEntries = entries.map(entry => ({ ...entry }));
      }
    } else if (sameArchive) {
      if (engine === 'codex' && cache.codexParser) {
        this.maybeReconcileCodexRollout(cache.codexParser, codexRolloutPath, ended);
        const snap = cache.codexParser.snapshot(entries, acked);
        cache.tailRounds = snap.rounds;
        cache.snapshotKeys = snap.snapshotKeys;
        cache.pendingInputs = snap.pendingInputs;
        cache.contextUsage = snap.contextUsage;
        cache.goal = snap.goal;
        cache.goalCleared = cache.codexParser.goalCleared;
        cache.seenEntries = entries.map(entry => ({ ...entry }));
      } else {
        cache.stableRounds = [...syncRoundInputDelivery(cache.stableRounds, entries, acked)];
        cache.tailRounds = syncRoundInputDelivery(cache.tailRounds, entries, acked);
        cache.seenEntries = entries.map(entry => ({ ...entry }));
      }
    }
    this.setAttemptReplayCache(key, cache);
    const rounds = [...cache.stableRounds, ...cache.tailRounds];
    const used = new Set(rounds.flatMap(round => round.inputs.map(input => input.seq)));
    const pendingInputs = engine === 'codex' && cache.pendingInputs !== undefined
      ? cache.pendingInputs
      : this.inputEntries(entries).filter(entry => !used.has(entry.seq)).map(entry => ({
          seq: entry.seq, text: entry.text ?? '', at: entry.at, delivered: (entry as InboxEntry & { delivered?: boolean }).delivered ?? entry.seq <= acked, ...inputAttachments(entry), ...inputSkills(entry), ...inputActor(entry), ...inputClientId(entry),
        }));
    const hasOpenWakeup = Boolean(cache.parser?.hasOpenWakeup ?? cache.hasOpenWakeup);
    const codexTurnIds = cache.codexParser?.knownTurnIds() ?? (cache.codexTurnIds && new Set(cache.codexTurnIds));
    return {
      rounds,
      ...(cache.snapshotKeys ? { snapshotKeys: cache.snapshotKeys } : {}),
      pendingInputs,
      ...(cache.contextUsage ? { contextUsage: cache.contextUsage } : {}),
      ...(cache.goal ? { goal: cloneSessionGoalState(cache.goal) } : {}),
      ...(cache.goalCleared ? { goalCleared: true } : {}),
      ...(hasOpenWakeup ? { hasOpenWakeup: true } : {}),
      ...(cache.claudeSubagents ? { claudeSubagents: cache.claudeSubagents } : {}),
      ...(codexTurnIds ? { codexTurnIds } : {}),
    };
  }

  private isControlDirActive(controlDir: string): boolean {
    for (const run of this.activeRuns.values()) {
      if (run.dir === controlDir) return true;
    }
    return false;
  }

  private isReplayCachePinned(controlDir: string, cache: AttemptReplayCache): boolean {
    if (this.isControlDirActive(controlDir)) return true;
    if (cache.codexParser && cache.codexParser.openProcessIds().some(pid => processAlive(pid))) return true;
    return false;
  }

  private deleteAttemptReplayCacheKey(key: string): void {
    const existing = this.attemptReplayCache.get(key);
    if (!existing) return;
    this.attemptReplayCacheBytes = Math.max(0, this.attemptReplayCacheBytes - existing.estimatedBytes);
    this.attemptReplayCache.delete(key);
  }

  private setAttemptReplayCache(key: string, cache: AttemptReplayCache): void {
    this.deleteAttemptReplayCacheKey(key);
    cache.estimatedBytes = estimateAttemptReplayCacheBytes(cache);
    const maxEntries = this.options.attemptReplayCacheMaxEntries ?? ATTEMPT_REPLAY_CACHE_DEFAULT_MAX_ENTRIES;
    const maxBytes = this.options.attemptReplayCacheMaxBytes ?? ATTEMPT_REPLAY_CACHE_DEFAULT_MAX_BYTES;
    if (cache.estimatedBytes > maxBytes && !this.isReplayCachePinned(key, cache)) {
      this.evictAttemptReplayCache();
      return;
    }
    this.attemptReplayCache.set(key, cache);
    this.attemptReplayCacheBytes += cache.estimatedBytes;
    this.evictAttemptReplayCache(key);
  }

  private evictAttemptReplayCache(keepKey?: string): void {
    const maxEntries = this.options.attemptReplayCacheMaxEntries ?? ATTEMPT_REPLAY_CACHE_DEFAULT_MAX_ENTRIES;
    const maxBytes = this.options.attemptReplayCacheMaxBytes ?? ATTEMPT_REPLAY_CACHE_DEFAULT_MAX_BYTES;
    while (this.attemptReplayCache.size > maxEntries || this.attemptReplayCacheBytes > maxBytes) {
      let evicted = false;
      for (const [candidateKey, candidate] of this.attemptReplayCache) {
        if (candidateKey === keepKey) continue;
        if (this.isReplayCachePinned(candidateKey, candidate)) continue;
        this.deleteAttemptReplayCacheKey(candidateKey);
        evicted = true;
        break;
      }
      if (!evicted) break;
    }
  }

  private evictAttemptReplayCacheForStage(stageId: string): void {
    const attemptDirPrefix = join(this.options.dataDir, 'control', `${stageId}-a`);
    for (const [key, entry] of [...this.attemptReplayCache.entries()]) {
      if (entry.stageId === stageId || key.startsWith(attemptDirPrefix) || key.startsWith(`${stageId}:`)) {
        if (this.isReplayCachePinned(key, entry)) continue;
        this.deleteAttemptReplayCacheKey(key);
      }
    }
  }

  /** 供诊断与回归测试查询回放缓存当前驻留条数与估算字节数 */
  getAttemptReplayCacheStats(): { entries: number; bytes: number } {
    return { entries: this.attemptReplayCache.size, bytes: this.attemptReplayCacheBytes };
  }
  private processState(pid: number | undefined, identity: string | undefined, options: { allowCached?: boolean } = {}): ProcessState {
    if (!pid || !processAlive(pid)) {
      if (pid) this.verifiedProcessIdentity.delete(pid);
      return 'dead';
    }
    if (options.allowCached && identity) {
      const cached = this.verifiedProcessIdentity.get(pid);
      if (cached && cached.identity === identity && Date.now() - cached.verifiedAt < 2_000) return 'alive';
    }
    const current = processStartedAt(pid);
    if (!current) {
      this.verifiedProcessIdentity.delete(pid);
      return processAlive(pid) ? 'unknown' : 'dead';
    }
    if (!identity) return 'unknown';
    if (current === identity) {
      this.verifiedProcessIdentity.set(pid, { identity, verifiedAt: Date.now() });
      if (this.verifiedProcessIdentity.size > 128) {
        this.verifiedProcessIdentity.delete(this.verifiedProcessIdentity.keys().next().value!);
      }
      return 'alive';
    }
    this.verifiedProcessIdentity.delete(pid);
    return 'dead';
  }

  private processStates(record: LocalRecord, dir: string, options: { allowCached?: boolean } = {}): { relay: ProcessState; cli: ProcessState } {
    const relay = this.processState(record.relayPid, record.relayIdentity, options);
    const receipt = readJson<{ pid?: number; pidIdentity?: string; exitedAt?: string; neverSpawned?: boolean }>(join(dir, 'receipts', 'state.json'));
    const cliPid = record.cliPid ?? receipt?.pid;
    const cliIdentity = record.cliIdentity ?? receipt?.pidIdentity;
    const cli: ProcessState = cliPid
      ? this.processState(cliPid, cliIdentity, options)
      : receipt?.neverSpawned && receipt?.exitedAt
        ? 'dead'
        : relay === 'alive' ? 'starting' : 'unknown';
    return { relay, cli };
  }

  /**
   * A relay writes its final receipt from the child exit callback immediately
   * before it exits. PID inspection can observe the relay as dead during that
   * small window, so give the receipt a bounded chance to arrive before
   * classifying the attempt as unsafe or interrupted.
   */
  private async waitForExitReceipt(dir: string): Promise<boolean> {
    const receipt = join(dir, 'receipts', 'state.json');
    const deadline = Date.now() + EXIT_RECEIPT_GRACE_MS;
    do {
      if (readJson<{ exitedAt?: string }>(receipt)?.exitedAt) return true;
      await delay(25);
    } while (Date.now() < deadline);
    return Boolean(readJson<{ exitedAt?: string }>(receipt)?.exitedAt);
  }

  private claudeHome(): string {
    return this.options.env?.CLAUDE_CONFIG_DIR ?? process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), '.claude');
  }

  /**
   * 续接 / 交接前核对工作目录仍是这次会话的：Local 模式核对项目主目录，Worktree 模式核对托管目录与分支。
   * 交接（switch）另要求没有做到一半的 git 操作，否则新 Agent 会在冲突状态里接手；
   * 续接时 rebase 等操作中 HEAD 游离、分支检查不过，也报出具体操作而不是笼统的「分支已变化」。
   * @param options.purpose 'resume' 续接同一个 Agent（默认）；'switch' 交给另一个 Agent
   * @param options.projectWorkspaceDir 项目主目录，Local 模式据此核对目录未被换掉
   */
  private assertWorktree(record: LocalRecord, options: { purpose?: 'resume' | 'switch'; projectWorkspaceDir?: string } = {}): void {
    const purpose = options.purpose ?? 'resume';
    if (record.isGitRepo !== false && existsSync(record.worktree)) {
      // 读不出 git 信息（非 Git 目录等）时按没有进行中的操作处理，目录本身的检查交给 assertMountedWorktree
      const quiet = <T>(read: () => T): T | undefined => { try { return read(); } catch { return undefined; } };
      const offBranch = (record.workspaceMode ?? 'worktree') === 'worktree' && Boolean(record.branch)
        && (quiet(() => git(record.worktree, 'branch', '--show-current')) ?? '') !== record.branch;
      const operation = purpose === 'switch' || offBranch ? quiet(() => unfinishedGitOperation(record.worktree)) : undefined;
      if (operation) throw new Error(`worktree 里有没做完的 git ${operation.name}，请先${operation.how}再${purpose === 'switch' ? '交接' : '续接'}`);
    }
    this.worktrees.assertMountedWorktree(record, options.projectWorkspaceDir);
  }

  /**
   * 快照 relay / CLI 当前所有脱离主进程组的后代进程（如另起独立 PGID 的 codex-code-mode-host），
   * 须在发出退出信号或关闭 stdin 之前采集，防止父进程先退出后子孙被 reparent 到 PID 1。
   */
  private captureEscapedDescendants(record: LocalRecord, dir: string): ProcessDescendant[] {
    const receiptPid = readJson<{ pid?: number }>(join(dir, 'receipts', 'state.json'))?.pid;
    const cliPid = record.cliPid ?? receiptPid;
    const trackedRoots = [record.relayPid, cliPid].filter((pid): pid is number => typeof pid === 'number' && pid > 0);
    const knownPgids = new Set(trackedRoots);
    return listDescendantPids(trackedRoots, { includeIdentity: true })
      .filter(desc => desc.identity && !knownPgids.has(desc.pgid));
  }

  private async cleanupEscapedDescendants(escapedDescendants: readonly ProcessDescendant[], forceSignal: NodeJS.Signals): Promise<void> {
    if (!escapedDescendants.length) return;
    const aliveEscaped = escapedDescendants.filter(desc => processAlive(desc.pid) && processStartedAt(desc.pid) === desc.identity);
    for (const desc of aliveEscaped) {
      try { process.kill(desc.pid, forceSignal); } catch { /* already exited */ }
    }
    if (forceSignal === 'SIGTERM' && aliveEscaped.length) {
      for (let i = 0; i < 15; i++) {
        await delay(100);
        if (aliveEscaped.every(desc => !processAlive(desc.pid) || processStartedAt(desc.pid) !== desc.identity)) return;
      }
      for (const desc of aliveEscaped) {
        if (processAlive(desc.pid) && processStartedAt(desc.pid) === desc.identity) {
          try { process.kill(desc.pid, 'SIGKILL'); } catch { /* already exited */ }
        }
      }
    }
  }

  private async stopRecord(record: LocalRecord, dir: string): Promise<void> {
    const refresh = () => {
      const state = readJson<{ pid?: number; pidIdentity?: string }>(join(dir, 'receipts', 'state.json'));
      if (state?.pid && state.pidIdentity) {
        // The log follower can have learned a session id or a permission change
        // since its caller captured this record. Updating PIDs must retain it.
        Object.assign(record, readJson<LocalRecord>(join(dir, 'local.json')) ?? {});
        record.cliPid = state.pid; record.cliIdentity = state.pidIdentity;
        writeJson(join(dir, 'local.json'), record);
      }
      return this.processStates(record, dir);
    };
    let processes = refresh();
    // relay 刚启动尚未完成初始化/写 state.json 时短等片刻，确保其装好信号处理或记下 CLI PID 再发 SIGTERM
    for (let wait = 0; wait < 20 && processes.relay === 'alive' && processes.cli === 'starting'; wait++) {
      await delay(50);
      processes = refresh();
    }
    if (processes.relay === 'unknown' || processes.cli === 'unknown')
      throw new Error('无法核实 relay / Agent 进程身份；为避免误杀或双写，请先检查该会话进程');
    const escapedDescendants = this.captureEscapedDescendants(record, dir);
    if (processes.relay === 'alive') {
      // relay 收到 TERM 后关闭 CLI 进程组、写回退出状态，再退出自身。
      process.kill(record.relayPid!, 'SIGTERM');
    } else if (processes.cli === 'alive') {
      process.kill(-record.cliPid!, 'SIGTERM');
    }
    for (let n = 0; n < 50; n++) {
      await delay(100);
      processes = refresh();
      if (processes.relay === 'dead' && processes.cli === 'dead') {
        await this.cleanupEscapedDescendants(escapedDescendants, 'SIGTERM');
        return;
      }
      if (processes.relay === 'unknown' || processes.cli === 'unknown') break;
    }
    if (processes.relay === 'alive') process.kill(record.relayPid!, 'SIGKILL');
    if (processes.cli === 'alive') process.kill(-record.cliPid!, 'SIGKILL');
    await this.cleanupEscapedDescendants(escapedDescendants, 'SIGKILL');
    for (let n = 0; n < 20; n++) {
      await delay(100);
      processes = refresh();
      if (processes.relay === 'dead' && processes.cli === 'dead') return;
    }
    throw new Error('relay 或 Agent 进程尚未退出，保持原会话，不能启动第二个写入方');
  }

  async run(execution: StageExecution): Promise<StageResult> {
    const { workItem, stage, project, agent } = execution;
    if (workItem.template !== 'session' || !isSessionModelEngine(agent.engine)) {
      throw new Error(`本机执行器仅支持驾驶舱会话模板与已注册 CLI 引擎（收到 template=${workItem.template}, engine=${agent.engine}）`);
    }
    const resuming = stage.resumedFrom !== undefined;
    // 被续接的那次可能在写下 local.json 之前就失败了（如交接时 worktree 检查不过），它没有启动过任何进程，
    // 就沿尝试链退回最近一次有记录的尝试接着做，与 sessionChain / resumeState 看到的一致
    const resumeSource = resuming ? this.latestAttemptRecord(stage, stage.resumedFrom) : undefined;
    const previousDir = resumeSource?.dir;
    const resumePrevious = resumeSource?.record;
    // 未建立原生会话时重启（POST /retry）：沿用上一次失败尝试的 worktree、基线与用户修改过的模型/思考强度/权限；
    // 若失败的是本会话交接（目标 Agent 尚未建立原生会话），则沿原交接请求重试，保留交接前的完整对话链。
    const priorRestart = !resuming && stage.attempts > 1 ? this.latestAttemptRecord(stage, stage.attempts - 1)?.record : undefined;
    const retrySwitchMeta = priorRestart?.switchedFrom && !priorRestart.switchedFrom.resumedNative ? priorRestart.switchedFrom : undefined;
    const retrySwitchDir = retrySwitchMeta ? join(this.options.dataDir, 'control', `${stage.id}-a${retrySwitchMeta.fromAttempt}`) : undefined;
    const retrySwitchSourceRaw = retrySwitchDir ? readJson<LocalRecord>(join(retrySwitchDir, 'local.json')) : undefined;
    const retrySwitchSource = retrySwitchSourceRaw ? { ...retrySwitchSourceRaw, engine: retrySwitchSourceRaw.engine ?? 'claude-code' } : undefined;
    const retrySwitchRequest = retrySwitchSource?.switchedAt && retrySwitchDir ? readJson<SessionSwitch>(join(retrySwitchDir, 'switch-request.json')) : undefined;
    if (retrySwitchMeta && (!retrySwitchSource || !retrySwitchRequest || retrySwitchRequest.requestId !== retrySwitchMeta.requestId || retrySwitchRequest.agentId !== agent.id)) {
      throw new Error('原交接请求记录已变化或目标 Agent 不匹配，无法安全重试本会话交接');
    }
    const retryingSwitch = Boolean(retrySwitchMeta && retrySwitchSource && retrySwitchRequest);
    const restarting = Boolean(!resuming && !retryingSwitch && priorRestart);
    const effectiveResumedFrom = resuming ? resumeSource?.attempt ?? stage.resumedFrom : retryingSwitch ? retrySwitchMeta!.fromAttempt : undefined;
    const previous = resuming ? resumePrevious : retryingSwitch ? retrySwitchSource : priorRestart;
    // 本会话交接：上一次尝试已登记交给这个 Agent。worktree / 分支 / 基线 / 权限沿用上一次；
    // 原生会话改用这个 Agent 自己在尝试链上最近的一次（2A），没有时开新会话。
    const resumeSwitchRequest = resumePrevious?.switchedAt && previousDir ? readJson<SessionSwitch>(join(previousDir, 'switch-request.json')) : undefined;
    const switchRequest = retryingSwitch ? retrySwitchRequest : resumeSwitchRequest;
    const switching = retryingSwitch || (resuming && switchRequest?.agentId === agent.id);
    /** 带摘要新开会话：同一个 Agent 开新的原生会话，模型与推理强度沿用上一次 */
    const freshContext = switching && Boolean(switchRequest?.fresh);
    const skipNativeResume = freshContext || Boolean(switchRequest?.skipNativeResume);
    const native = switching && !retryingSwitch && !skipNativeResume ? this.nativeSessionOf(stage, agent, effectiveResumedFrom!) : undefined;
    /** 要接回原生会话的那次尝试：普通续接是上一次，交接时是目标 Agent 自己的那次（可能没有）；重启从新会话开始 */
    const origin = restarting ? undefined : switching ? native?.record : resumePrevious;
    const originProtocol = origin ? this.protocolFor(origin.engine, origin.protocol) : undefined;
    const previousAgyState = origin && originProtocol === 'acp' ? this.acpState(origin.controlDir, origin.engine) : undefined;
    const previousPiState = origin && originProtocol === 'pi-rpc' ? this.piState(origin.controlDir) : undefined;
    const previousPiSessionFile = origin && originProtocol === 'pi-rpc' ? (origin.piSessionFile ?? previousPiState?.sessionFile) : undefined;
    const previousSessionId = origin?.sessionId
      ?? previousAgyState?.sessionId
      ?? previousPiState?.sessionId
      ?? (origin?.engine === 'codex' ? readCodexState(origin.controlDir).threadId : undefined);
    if (resuming && (!resumePrevious || (origin?.engine === 'claude-code' && (!previousSessionId || !this.sessionFileExists(previousSessionId)))
      || (originProtocol === 'acp' && !previousSessionId)
      || (originProtocol === 'pi-rpc' && !previousPiSessionFile))) throw new Error(`原 ${origin?.engine === 'agy' ? 'agy ACP' : origin?.engine ?? 'Claude'} 会话记录已不存在，不能安全续接`);
    if (origin?.engine === 'codex' && (!previousSessionId || !codexSessionFiles(this.codexHome(), previousSessionId).length)) throw new Error('原 Codex 会话记录已不存在，不能安全续接');
    if (origin?.engine === 'claude-code') this.assertNoExternalSessionProcess({ ...origin, sessionId: previousSessionId! });
    if (origin?.engine === 'agy') this.assertNoExternalAgySessionProcess({ ...origin, sessionId: previousSessionId! });
    if (origin?.engine === 'codex') this.assertNoExternalCodexSessionProcess({ ...origin, sessionId: previousSessionId! });
    /** Codex 新线程把状态约定写进 developerInstructions；接回旧线程时沿用它开线程时的做法 */
    const codexStatusInThread = agent.engine === 'codex' && (previousSessionId ? origin?.engine === 'codex' && Boolean(origin.statusInThread) : true);
    const resumedTranscriptStep = origin?.engine === 'agy' && !switching ? this.transcriptStep({ ...origin, sessionId: previousSessionId }) : undefined;
    // 先按续接 / 交接核对仍挂载的目录，没做完的 git 操作报出具体操作；已卸载的会在 prepareForRun 里原样复水
    const isDelegationChild = Boolean(workItem.parentWorkItemId);
    const childSharedWorkspace = isDelegationChild ? this.delegationHooks?.resolveChildWorkspace(workItem) : undefined;
    if (isDelegationChild && !childSharedWorkspace) throw new Error('协作任务已换线或共享工作区不可用');
    const delegationMode: DelegationMode | undefined = childSharedWorkspace?.mode;
    if (previous && !isDelegationChild && existsSync(previous.worktree)) this.assertWorktree(previous, { purpose: switching ? 'switch' : 'resume', projectWorkspaceDir: project.workspaceDir });
    const previousWorkspaceDir = previous?.controlDir ?? previousDir;
    const preparedWorkspace = childSharedWorkspace
      ? {
          worktree: childSharedWorkspace.worktree,
          sessionCwd: childSharedWorkspace.sessionCwd,
          relativeSubdir: childSharedWorkspace.relativeSubdir,
          branch: childSharedWorkspace.branch,
          base: childSharedWorkspace.base,
          workspaceMode: childSharedWorkspace.workspaceMode,
          isGitRepo: childSharedWorkspace.isGitRepo,
          userBranch: undefined,
          legacyAutoBranch: undefined,
          worktreeState: undefined,
          created: false,
          rehydrated: false,
          rehydratedRecord: undefined,
        }
      : this.worktrees.prepareForRun({ workItem, project, previous, controlDir: previousWorkspaceDir });
    const { worktree, sessionCwd, relativeSubdir, branch, base, workspaceMode, isGitRepo, userBranch, legacyAutoBranch, worktreeState } = preparedWorkspace;
    const execCwd = sessionCwd ?? worktree;
    const projectWorkspaceDir = existsSync(project.workspaceDir) ? realpathSync(project.workspaceDir) : project.workspaceDir;
    let hookError: string | undefined = previous?.hookError;
    if (workspaceMode === 'worktree' && (preparedWorkspace.created || preparedWorkspace.rehydrated)) {
      this.invalidateLegacyCounts();
      const setupHook = await this.worktrees.runLifecycleHook({
        kind: 'setup',
        command: project.worktree?.setupCommand,
        worktree,
        sessionCwd: execCwd,
        projectDir: projectWorkspaceDir,
        workItemId: workItem.id,
        env: this.options.env,
        signal: execution.signal,
      });
      hookError = setupHook.ok ? undefined : setupHook.error;
    }
    if (preparedWorkspace.rehydrated && preparedWorkspace.rehydratedRecord && previous && previousWorkspaceDir) {
      const nextPreviousRecord: LocalWorkspaceRecord = { ...preparedWorkspace.rehydratedRecord };
      if (hookError) nextPreviousRecord.hookError = hookError;
      else delete nextPreviousRecord.hookError;
      writeJson(join(previousWorkspaceDir, 'local.json'), this.mergeWorkspaceIntoRecord(previous, nextPreviousRecord));
    }
    const dir = this.dir(stage);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const inbox = this.inbox(stage);
    inbox.markTakenOver('admin');
    const settingsSource = retryingSwitch || restarting ? priorRestart : previous;
    const sameEngineSettings = settingsSource?.engine === agent.engine;
    const priorSwitchModel = normalizeRequestedModel(freshContext ? previous?.requestedModel : native?.record.requestedModel);
    const requestedModel = normalizeRequestedModel(
      retryingSwitch
        ? (sameEngineSettings ? priorRestart?.requestedModel : undefined) ?? switchRequest?.model ?? agent.model
        : switching
          ? switchRequest?.model ?? (freshContext ? previous?.requestedModel : native?.record.requestedModel) ?? agent.model
          : (sameEngineSettings ? settingsSource?.requestedModel : undefined) ?? workItem.model ?? agent.model,
    );
    const switchModelChanged = Boolean(switching && switchRequest?.model !== undefined && requestedModel !== priorSwitchModel);
    const requestedEffort = normalizeRequestedEffort(
      retryingSwitch
        ? (sameEngineSettings ? priorRestart?.requestedEffort : undefined) ?? switchRequest?.effort
        : switching
          ? switchRequest?.effort ?? (switchModelChanged ? 'default' : (freshContext ? previous?.requestedEffort : native?.record.requestedEffort))
          : (sameEngineSettings ? settingsSource?.requestedEffort : undefined) ?? workItem.effort,
    );
    const engineProtocol = this.protocolFor(agent.engine);
    const engineSpec = this.engineCatalog().get(agent.engine);
    const requestedServiceTier = (agent.engine === 'claude-code' || agent.engine === 'codex')
      ? normalizeRequestedServiceTier(
        retryingSwitch
          ? (sameEngineSettings ? priorRestart?.requestedServiceTier : undefined)
          : switching
            ? (freshContext ? previous?.requestedServiceTier : native?.record.requestedServiceTier)
            : (sameEngineSettings ? settingsSource?.requestedServiceTier : undefined) ?? workItem.serviceTier,
      )
      : 'default';
    const resolveEnv = this.options.env ? { ...process.env, ...this.options.env } : process.env;
    const explicitResetModel = Boolean(switching && previousSessionId && switchRequest?.model === 'default');
    const explicitResetEffort = Boolean(
      switching
      && previousSessionId
      && (switchRequest?.effort === 'default' || (switchModelChanged && switchRequest?.effort === undefined)),
    );
    const originCodexState = origin?.engine === 'codex' ? readCodexState(origin.controlDir) : undefined;
    const agentCatalog = this.options.modelCatalog?.catalogForAgent({ engine: agent.engine, model: agent.model, models: agent.models });
    const defaultModelHint = engineProtocol === 'acp'
      ? (origin?.defaultModelHint
        ?? previousAgyState?.defaultModelHint
        ?? (!previousAgyState?.resumeSessionId ? previousAgyState?.initialModel : undefined)
        ?? (agent.model && agent.model !== 'default' ? agent.model : undefined)
        ?? agentCatalog?.resolvedDefaultModel
        ?? agentCatalog?.options.find(opt => opt.value !== 'default')?.value)
      : engineProtocol === 'pi-rpc'
        ? (origin?.defaultModelHint
          ?? previousPiState?.defaultModelHint
          ?? (!previousPiState?.resumeSessionFile ? previousPiState?.initialModel : undefined)
          ?? (agent.model && agent.model !== 'default' ? agent.model : undefined)
          ?? agentCatalog?.resolvedDefaultModel)
      : agent.engine === 'codex'
        ? (origin?.defaultModelHint
          ?? (origin && normalizeRequestedModel(origin.requestedModel) === 'default' ? originCodexState?.initialModel : undefined)
          ?? (agent.model && agent.model !== 'default' ? agent.model : undefined)
          ?? agentCatalog?.resolvedDefaultModel
          ?? readCodexConfiguredDefault(resolveEnv))
        : undefined;
    const effectiveTargetModelForDefaultEffort = requestedModel !== 'default' ? requestedModel : (defaultModelHint ?? 'default');
    const targetCatalogOpt = effectiveTargetModelForDefaultEffort === 'default'
      ? agentCatalog?.options.find(opt => opt.value === 'default')
      : agentCatalog?.options.find(opt => opt.value === effectiveTargetModelForDefaultEffort);
    const agyKnownTargetModel = effectiveTargetModelForDefaultEffort !== 'default' ? effectiveTargetModelForDefaultEffort : undefined;
    const defaultEffortHint = agent.engine === 'agy'
      ? (targetCatalogOpt?.defaultEffort
        ?? (agyKnownTargetModel && origin?.defaultEffortHint && origin.defaultEffortModel === agyKnownTargetModel
          ? origin.defaultEffortHint
          : undefined)
        ?? (agyKnownTargetModel && previousAgyState?.defaultEffortHint && previousAgyState.defaultEffortModel === agyKnownTargetModel
          ? previousAgyState.defaultEffortHint
          : undefined)
        ?? (agyKnownTargetModel && !previousAgyState?.resumeSessionId && previousAgyState?.initialModel === agyKnownTargetModel
          ? previousAgyState.initialEffort
          : undefined))
      : targetCatalogOpt?.defaultEffort;
    const defaultEffortModel = defaultEffortHint && agyKnownTargetModel ? agyKnownTargetModel : undefined;
    const sessionId = previousSessionId ?? (agent.engine === 'claude-code' ? randomUUID() : undefined);
    const prevAttemptDir = stage.attempts > 1 ? join(this.options.dataDir, 'control', `${stage.id}-a${stage.attempts - 1}`) : undefined;
    const stageRestartPath = !resuming && !switching && stage.attempts > 1 ? this.restartInputFilePath(stage.id) : undefined;
    const stageRestartPayload = stageRestartPath ? readJson<PendingWakeupPayload>(stageRestartPath) : undefined;
    const wakeupSearchDir = resuming && !switching ? previousDir : (!resuming && !switching && stage.attempts > 1 ? (previousDir ?? prevAttemptDir) : undefined);
    const pendingWakeupPath = stageRestartPayload ? stageRestartPath : (wakeupSearchDir ? join(wakeupSearchDir, 'pending-wakeup.json') : undefined);
    const rawPendingWakeup = stageRestartPayload ?? (pendingWakeupPath ? readJson<PendingWakeupPayload>(pendingWakeupPath) : undefined);
    const pendingWakeup = rawPendingWakeup && (resuming || rawPendingWakeup.restartPrompt) ? rawPendingWakeup : undefined;
    const restartWakeupPrompt = Boolean(!resuming && !switching && pendingWakeup?.restartPrompt && pendingWakeup.kind === 'prompt');
    const engineKey = isSessionModelEngine(agent.engine) ? agent.engine : undefined;
    const registryCommand = engineKey ? this.options.engineAccounts?.effectiveCommand(engineKey) : undefined;
    const command = this.resolveLaunchCommand(agent.engine, registryCommand, resolveEnv);

    // AP-04：从多账号池选号并准备隔离环境（若配置了 engineAccounts + accountPool）
    let pickedAccount: import('./engine-account-registry.js').LocalAccountRecord | undefined;
    let accountMergedEnv: NodeJS.ProcessEnv = resolveEnv;
    let accountIsolated = false;
    if (engineKey && this.options.engineAccounts?.hasEngine(engineKey)) {
      if (pendingWakeup?.automatic && !this.options.engineAccounts.getEngine(engineKey).rotationEnabled) throw new Error('自动轮换已关闭，请手动选择账号后继续');
      const exactTarget = pendingWakeup?.rotationAccountId ?? switchRequest?.accountContinuation
        ?? (workItem.accountId && workItem.accountId !== previous?.accountId ? workItem.accountId : undefined);
      if (exactTarget && workItem.accountPinned && workItem.accountId !== exactTarget) throw new Error('会话已锁定其他账号，请手动继续');
      const poolPick = this.options.accountPool
        ? this.options.accountPool.pickAccount({
          engine: engineKey,
          projectId: project.id,
          sessionAccountId: exactTarget ?? workItem.accountId ?? (sameEngineSettings ? previous?.accountId : undefined),
          sessionAccountPinned: Boolean(exactTarget || workItem.accountPinned),
          preferSessionAccount: Boolean(workItem.accountId),
          modelHint: requestedModel !== 'default' ? requestedModel : undefined,
          allowAuthExpiredRetry: workItem.template === 'session' && !childSharedWorkspace?.managed,
        })
        : undefined;
      if (poolPick?.kind === 'picked') {
        pickedAccount = poolPick.account;
      } else if (poolPick?.kind === 'none' && (exactTarget || workItem.accountId || this.options.engineAccounts.getProjectPolicy(project.id, engineKey).mode !== 'inherit' || this.options.engineAccounts.getProjectPolicy(project.id, engineKey).blockRelays || this.options.engineAccounts.listAccounts(engineKey).length > 0)) {
        throw new Error(poolPick.reason);
      } else {
        pickedAccount = this.options.engineAccounts.getActiveAccount(engineKey);
      }
      if (pickedAccount) {
        const customEnv = this.options.engineAccounts.runtimeEngineEnv(engineKey);
        const preparedAcct = prepareAccountEnvironment({
          dataDir: this.options.dataDir,
          account: pickedAccount,
          secret: this.options.engineAccounts.readAccountSecret(pickedAccount.id),
          mode: 'runtime',
          hostEnv: resolveEnv,
        });
        accountMergedEnv = applyAccountEnvironment(resolveEnv, preparedAcct, customEnv);
        accountIsolated = preparedAcct.isolated;
        this.options.engineAccounts.markAccountUsed(pickedAccount.id);
      } else {
        const customEnv = this.options.engineAccounts.runtimeEngineEnv(engineKey);
        accountMergedEnv = { ...resolveEnv, ...customEnv };
      }
    }

    const agyUsesApiKey = agent.engine === 'agy' ? detectAgyUsesApiKey(command, accountMergedEnv) : false;
    const authMethod = agyUsesApiKey ? 'gemini-api-key' : 'oauth-personal';
    const agyIsolationEnabled = this.options.agyCredentialIsolation ?? true;
    // 若已由多账号池构造持久化隔离目录，直接使用该隔离目录；否则对宿主默认 agy 使用按 stage 固定路径的隔离 HOME 防反写钥匙串并保持跨 attempt 附件路径稳定
    const agyAuthSnap = agent.engine === 'agy' && !agyUsesApiKey && !accountIsolated
      ? await this.agyAuth.readActiveAuth({ env: accountMergedEnv, includeRawToken: agyIsolationEnabled })
      : undefined;
    let isolatedAgyEnv: Record<string, string> | undefined;
    let preparedStageAgyHome = false;
    let agyStartTracked = false;
    if (agent.engine === 'agy' && agyIsolationEnabled && !agyUsesApiKey && !accountIsolated && agyAuthSnap?.rawTokenJson) {
      this.activeAgyHomeStarts.add(stage.id);
      agyStartTracked = true;
      try {
        const controlRoot = join(this.options.dataDir, 'control');
        mkdirSync(controlRoot, { recursive: true, mode: 0o700 });
        const prepared = prepareAgyIsolatedHome({
          realHome: accountMergedEnv.HOME || homedir(),
          targetHome: this.agyStageHome(stage.id),
          allowedParentDir: controlRoot,
          rawTokenJson: agyAuthSnap.rawTokenJson,
        });
        this.writeStageAgyHomeOwner(stage.id, stage.attempts);
        preparedStageAgyHome = true;
        isolatedAgyEnv = prepared.envOverrides;
      } catch (error) {
        // 属主标记尚未写入前本 attempt 刚建好的半成品目录可直接无条件回收
        this.cleanupStageAgyHome(stage.id);
        this.cleanupLegacyAttemptAgyHome(dir);
        this.activeAgyHomeStarts.delete(stage.id);
        throw error;
      }
    }
    let record: LocalRecord | undefined;
    let stdout: number | undefined;
    let stderr: number | undefined;
    try {
    const carriedWorkspace = preparedWorkspace.rehydratedRecord ?? previous;
    const codexBinaryInfo = agent.engine === 'codex' ? this.detectInstalledCodexVersion() : undefined;
    const cliBinaryPath = agent.engine === 'codex'
      ? (codexBinaryInfo?.binaryPath ?? command[0])
      : command[0];
    const cliVersion = agent.engine === 'codex'
      ? codexBinaryInfo?.version
      : this.options.modelCatalog?.engineStatus(agent.engine as 'claude-code' | 'codex' | 'agy')?.version;
    const initialGoalMode = !resuming && !switching && !restartWakeupPrompt && !isDelegationChild && workItem.goalMode?.enabled ? workItem.goalMode : undefined;
    const restartGoalAction = restartWakeupPrompt && !isDelegationChild && pendingWakeup?.goalAction?.kind === 'set' ? pendingWakeup.goalAction : undefined;
    const resumeGoalSet = resuming && !switching && !isDelegationChild && pendingWakeup?.goalAction?.kind === 'set' ? pendingWakeup.goalAction : undefined;
    const parentCollabEnabled = !isDelegationChild && Boolean(workItem.collaboration?.enabled);
    const parentCollabAttachment = parentCollabEnabled
      ? this.delegationHooks?.attachParentSession(workItem.id, stage.id, stage.attempts)
      : undefined;
    const initialGoalObjective = initialGoalMode
      ? (initialGoalMode.objective?.trim() || workItem.goal).trim()
      : restartGoalAction
        ? (restartGoalAction.objective?.trim() || pendingWakeup?.label?.trim() || workItem.goal).trim()
        : undefined;
    const wakeupIsGoalPrompt = Boolean(
      pendingWakeup?.goalAction?.kind === 'set'
      || (typeof pendingWakeup?.promptText === 'string' && /^\s*\/goal(?=$|\s)/i.test(pendingWakeup.promptText)),
    );
    const initialGoalBypassesAgyCollabPrefix = agent.engine === 'agy'
      && !resuming
      && !switching
      && Boolean((initialGoalMode || restartGoalAction) && initialGoalObjective);
    const needsResumeCollabHint = Boolean(
      parentCollabAttachment
      && !previous?.collabHintInjected
      && ((agent.engine === 'codex' && Boolean(previousSessionId)) || ((engineProtocol === 'acp' || engineProtocol === 'pi-rpc') && resuming && !switching)),
    );
    // agy 目标模式唤醒必须保证 `/goal` 位于行首（parseAgyGoalPrompt 严格校验行首），绝不拼接协作提示前缀，也不提前标记 collabHintInjected
    const wakeupInjectsCollabHint = needsResumeCollabHint
      && Boolean(pendingWakeup && pendingWakeup.kind === 'prompt')
      && !(agent.engine === 'agy' && wakeupIsGoalPrompt);
    // 这里只准备提示。直到用户输入成功写入收件箱后，才绑定单轮策略。
    const wakeupRoundNumber = Math.max(1, (this.session(stage).rounds.at(-1)?.number ?? 0) + 1);
    const wakeupCollabTurn = Boolean(
      parentCollabAttachment
      && resuming
      && !switching
      && pendingWakeup
      && pendingWakeup.kind === 'prompt'
      && pendingWakeup.actor !== 'core'
      && !wakeupIsGoalPrompt,
    )
      ? this.delegationHooks?.prepareTurnCollaborationDirective?.(workItem.id, {
        attempt: stage.attempts,
        roundNumber: wakeupRoundNumber,
        lastSignature: previous?.collabPolicySignature,
        alreadyInjectedHint: Boolean(previous?.collabHintInjected && !needsResumeCollabHint),
        promptText: pendingWakeup?.label ?? pendingWakeup?.promptText,
      })
      : undefined;
    const effectiveWakeupCollabPrefix = wakeupCollabTurn?.directive
      ? `${wakeupCollabTurn.directive}\n\n`
      : (wakeupInjectsCollabHint && parentCollabAttachment ? `${parentCollabAttachment.hintText}\n\n` : '');
    const effectiveCollabPolicySignature = wakeupCollabTurn?.policySignature ?? parentCollabAttachment?.policySignature;
    const collabHintInjected = parentCollabAttachment
      ? (agent.engine === 'claude-code'
        || Boolean(previous?.collabHintInjected)
        || (!needsResumeCollabHint && !initialGoalBypassesAgyCollabPrefix)
        || wakeupInjectsCollabHint
        || Boolean(wakeupCollabTurn?.directive))
      : undefined;
    const effectiveGoalBudget = initialGoalMode ? initialGoalMode.tokenBudget : restartGoalAction?.tokenBudget;
    const nowIso = new Date().toISOString();
    const initialRecordGoal: SessionGoalState | undefined = (initialGoalMode || restartGoalAction) && initialGoalObjective
      ? {
          objective: initialGoalObjective,
          status: 'active',
          ...(agent.engine === 'codex' && effectiveGoalBudget !== undefined ? { tokenBudget: effectiveGoalBudget } : {}),
          startedAt: nowIso,
          updatedAt: nowIso,
          source: 'user',
          capabilities: goalCapabilitiesForEngine(agent.engine),
        }
      : resumeGoalSet
        ? {
            objective: (resumeGoalSet.objective?.trim() || pendingWakeup?.label?.trim() || workItem.goal).trim(),
            status: 'active',
            ...(agent.engine === 'codex' && resumeGoalSet.tokenBudget !== undefined ? { tokenBudget: resumeGoalSet.tokenBudget } : {}),
            startedAt: nowIso,
            updatedAt: nowIso,
            source: 'user',
            capabilities: goalCapabilitiesForEngine(agent.engine),
          }
        : resuming && !switching && previous?.goal && !previous.goalCleared
          ? (pendingWakeup?.goalAction?.kind === 'clear' || pendingWakeup?.commandName === 'goal-cancel'
              ? { ...cloneSessionGoalState(previous.goal)!, status: 'cancelling', pendingAction: 'clear', updatedAt: nowIso }
              : cloneSessionGoalState(previous.goal))
          : undefined;
    // 账号准备可能异步等待；在落盘和启动前按当前尝试复核，不沿用调度时的旧权限。
    if (isDelegationChild) this.delegationHooks?.validateChild?.(stage.id, agent.id);
    const childPermissionLimit = isDelegationChild ? previous?.childPermissionLimit : undefined;
    const authority = isDelegationChild ? this.delegationHooks?.childAuthority?.(stage.id) : undefined;
    const rawPermissionMode = isDelegationChild
      ? (authority ? capDelegationPermission(childPermissionLimit, authority.permission)
        : workItem.permissionMode ?? settingsSource?.permissionMode ?? previous?.permissionMode ?? agent.permissionMode ?? defaultPermissionModeForEngine(agent.engine))
      : (settingsSource?.permissionMode ?? previous?.permissionMode ?? workItem.permissionMode ?? agent.permissionMode ?? defaultPermissionModeForEngine(agent.engine));
    const permissionMode = settingsSource?.permissionMode && sameEngineSettings && (!switching || retryingSwitch)
      ? coerceStoredPermissionMode(rawPermissionMode)
      : normalizePermissionMode(agent.engine, rawPermissionMode);
    record = {
      engine: agent.engine,
      protocol: engineProtocol,
      ...(sessionId ? { sessionId } : {}),
      ...(previousPiSessionFile ? { piSessionFile: previousPiSessionFile } : {}),
      workspaceMode,
      isGitRepo,
      projectWorkspaceDir,
      worktree,
      ...(sessionCwd && sessionCwd !== worktree ? { sessionCwd } : {}),
      ...(relativeSubdir ? { relativeSubdir } : {}),
      ...(branch ? { branch } : {}),
      ...(userBranch ? { userBranch } : {}),
      ...(legacyAutoBranch ? { legacyAutoBranch: true } : {}),
      ...(base ? { base } : {}),
      ...(worktreeState ? { worktreeState } : {}),
      ...(carriedWorkspace?.appliedAt ? { appliedAt: carriedWorkspace.appliedAt } : {}),
      ...(carriedWorkspace?.appliedToHead ? { appliedToHead: carriedWorkspace.appliedToHead } : {}),
      ...(carriedWorkspace?.appliedTree ? { appliedTree: carriedWorkspace.appliedTree } : {}),
      ...(carriedWorkspace?.rehydratedAt ? { rehydratedAt: carriedWorkspace.rehydratedAt } : {}),
      ...(carriedWorkspace?.archiveRef ? { archiveRef: carriedWorkspace.archiveRef } : {}),
      ...(carriedWorkspace?.archiveHead ? { archiveHead: carriedWorkspace.archiveHead } : {}),
      ...(carriedWorkspace?.archiveTree ? { archiveTree: carriedWorkspace.archiveTree } : {}),
      ...(carriedWorkspace?.archiveDirty !== undefined ? { archiveDirty: carriedWorkspace.archiveDirty } : {}),
      ...(carriedWorkspace?.archiveDirtyFiles !== undefined ? { archiveDirtyFiles: carriedWorkspace.archiveDirtyFiles } : {}),
      ...(carriedWorkspace?.archiveUnmergedCommits !== undefined ? { archiveUnmergedCommits: carriedWorkspace.archiveUnmergedCommits } : {}),
      ...(hookError ? { hookError } : {}),
      permissionMode, requestedModel, requestedEffort, requestedServiceTier, ...(codexStatusInThread ? { statusInThread: true } : {}),
      ...(defaultModelHint ? { defaultModelHint } : {}),
      ...(defaultEffortHint ? { defaultEffortHint } : {}),
      ...(defaultEffortModel ? { defaultEffortModel } : {}),
      ...(explicitResetEffort ? { resetEffortToDefault: true } : {}),
      startedAt: nowIso, controlDir: dir, agentId: agent.id, ...(effectiveResumedFrom !== undefined ? { resumedFrom: effectiveResumedFrom } : {}),
      ...(switching ? { switchedFrom: { requestId: switchRequest!.requestId, toAgentId: agent.id, fromAttempt: effectiveResumedFrom!, at: switchRequest!.requestedAt,
        ...(switchRequest!.fromAgentId ? { fromAgentId: switchRequest!.fromAgentId } : {}),
        ...(switchRequest!.model && switchRequest!.model !== 'default' ? { model: switchRequest!.model } : {}),
        ...(switchRequest!.effort && switchRequest!.effort !== 'default' ? { effort: switchRequest!.effort } : {}),
        ...(switchRequest!.note ? { note: switchRequest!.note } : {}),
        ...(native ? { resumedNative: true, nativeAttempt: native.attempt } : {}), ...(freshContext ? { fresh: true } : {}) } } : {}),
      ...(resumedTranscriptStep === undefined ? {} : { resumedTranscriptStep }),
      ...(agent.engine === 'agy' ? { authMode: agyUsesApiKey ? 'api-key' : 'oauth' } : {}),
      ...((pickedAccount?.accountKey ?? agyAuthSnap?.accountKey) ? { authAccountKey: pickedAccount?.accountKey ?? agyAuthSnap?.accountKey } : {}),
      ...((pickedAccount?.accountLabel ?? agyAuthSnap?.accountLabel) ? { authAccountLabel: pickedAccount?.accountLabel ?? agyAuthSnap?.accountLabel } : {}),
      ...(pickedAccount ? {
        accountId: pickedAccount.id,
        accountName: pickedAccount.label,
        ...(pickedAccount.routeLabel ? { accountRouteLabel: pickedAccount.routeLabel } : {}),
      } : {}),
      ...(workItem.accountPinned ? { accountPinned: true } : {}),
      ...(pendingWakeup?.rotationAccountId || switchRequest?.accountContinuation ? { replayedRotation: true } : {}),
      ...(pendingWakeup?.streamReconnect && previous?.streamStallReconnects ? { streamStallReconnects: previous.streamStallReconnects } : {}),
      ...(previousSessionId && previous?.accountId && pickedAccount && previous.accountId !== pickedAccount.id && !switching
        ? { crossAccountResume: true, resumeInput: pendingWakeup } : {}),
      ...(isolatedAgyEnv || accountIsolated ? { credentialIsolated: true } : {}),
      ...(cliBinaryPath ? { cliBinaryPath } : {}),
      ...(cliVersion ? { cliVersion } : {}),
      ...(initialRecordGoal ? { goal: initialRecordGoal } : {}),
      ...(parentCollabAttachment ? {
        collaborationEnabled: true,
        collabDir: parentCollabAttachment.collabDir,
        collabNonce: parentCollabAttachment.nonce,
        ...(collabHintInjected ? { collabHintInjected: true } : {}),
        ...(collabHintInjected && effectiveCollabPolicySignature ? { collabPolicySignature: effectiveCollabPolicySignature } : {}),
      } : {}),
      ...(isDelegationChild ? {
        isDelegationChild: true, managedDelegation: childSharedWorkspace?.managed,
        ...(childPermissionLimit ? { childPermissionLimit } : {}),
        ...(delegationMode ? { delegationMode } : {}),
        ...(workItem.parentWorkItemId ? { delegationParentWorkItemId: workItem.parentWorkItemId } : {}),
      } : {}),
    };
    writeJson(join(dir, 'local.json'), record);
      // 开会话时带的附件与显式引用 Skill：接着会话时不再发提示词，也就不再送达
      // 交接时送达的是交接请求带的附件
      const delivered = switching ? this.attachments.deliver(workItem.id, switchRequest!.attachments ?? [])
        : restartWakeupPrompt ? (pendingWakeup!.attachments ?? [])
        : resuming ? [] : this.attachments.deliver(workItem.id, workItem.attachments ?? []);
      const initialSkills: CodexSkillInput[] = restartWakeupPrompt
        ? (pendingWakeup!.codexSkills ?? [])
        : !resuming && !switching && workItem.skills?.length ? workItem.skills : [];
      const shownSkills = restartWakeupPrompt && pendingWakeup!.skills?.length
        ? { skills: pendingWakeup!.skills }
        : initialSkills.length
          ? { skills: initialSkills.map(s => ({ name: s.name, ...(s.displayName ? { displayName: s.displayName } : {}), ...(s.scope ? { scope: s.scope } : {}) })) }
          : {};
      const shown = { ...(delivered.length ? { attachments: delivered.map(publicAttachment) } : {}), ...shownSkills };
      const childRequest = isDelegationChild ? { requestedModel, requestedEffort } : {};
      const switchStage = switching ? { ...stage, resumedFrom: effectiveResumedFrom } : stage;
      const agyCollabPrefix = (engineProtocol === 'acp' || engineProtocol === 'pi-rpc') && parentCollabAttachment && !resuming && !switching
        ? `${parentCollabAttachment.hintText}\n\n`
        : '';
      const rawTaskPrompt = restartWakeupPrompt
        ? pendingWakeup!.promptText
        : withAttachmentNote(switching ? await this.switchBriefing(switchStage, workItem, switchRequest!, native?.attempt, previous!) : stagePrompt(workItem, stage, agent, execution.approvals, execution.briefing), delivered);
      /** 交接时总要发一条交接说明；普通续接不发提示词 */
      const sendsPrompt = !resuming || switching;
      // ST-10：仅在全新普通会话首次尝试（attempt === 1，非子会话、非 goalMode、非续接/交接/唤醒）于全部 await 后同步构建只读背景围栏
      // 绝不写入 developerInstructions / --append-system-prompt / work_items.background，并保持 SESSION_STATUS_PROMPT 死守最末尾与 promptLabel 原样展示
      const stewardBgBlock = !isDelegationChild
        && sendsPrompt
        && !restartWakeupPrompt
        && !switching
        && stage.attempts === 1
        && !(initialGoalMode || restartGoalAction)
        ? (() => {
            try {
              return this.options.stewardMemoryHook?.buildInjectionBlock({
                workItem,
                stage,
                project: execution.project,
                engine: agent.engine,
                isRestartWakeup: Boolean(restartWakeupPrompt),
              }) ?? '';
            } catch {
              return '';
            }
          })()
        : '';
      const basePrompt = restartWakeupPrompt
        ? `${agyCollabPrefix}${rawTaskPrompt}${stewardBgBlock ? `\n\n${stewardBgBlock}` : ''}`
        : `${agyCollabPrefix}${rawTaskPrompt}${stewardBgBlock ? `\n\n${stewardBgBlock}` : ''}${codexStatusInThread ? '' : `\n\n${SESSION_STATUS_PROMPT}`}`;
      // Claude Code / agy 新建目标会话或重试原目标必须以行首 `/goal <目标>` 启动且不拼接破坏停止钩子的状态行后缀
      const goalWirePrompt = (initialGoalMode || restartGoalAction) && initialGoalObjective
        ? withAttachmentNote(`/goal ${initialGoalObjective}`, delivered)
        : undefined;
      const prompt = (agent.engine === 'claude-code' || agent.engine === 'agy') && goalWirePrompt
        ? goalWirePrompt
        : basePrompt;
      /** 会话页上这条输入显示的文字：交接时是你写的交接要求 */
      const promptLabel = switching ? switchRequest!.note?.trim() || SWITCH_DEFAULT_LABEL : restartWakeupPrompt ? pendingWakeup!.label : workItem.goal;
      if (sendsPrompt && agent.engine === 'claude-code') {
        inbox.send(claudeUserLine(prompt, inlineImages(delivered)), {
          kind: 'prompt',
          actor: 'admin',
          text: promptLabel,
          ...childRequest,
          ...(restartWakeupPrompt && pendingWakeup?.clientMessageId ? { clientMessageId: pendingWakeup.clientMessageId } : {}),
          ...shown,
        });
      } else if (resuming && !switching && pendingWakeup && agent.engine === 'claude-code') {
        const wakeAttachments = pendingWakeup.attachments ?? [];
        const wakeShown = {
          ...(pendingWakeup.publicAttachments?.length ? { attachments: pendingWakeup.publicAttachments } : {}),
          ...(pendingWakeup.skills?.length ? { skills: pendingWakeup.skills } : {}),
          ...(pendingWakeup.clientMessageId ? { clientMessageId: pendingWakeup.clientMessageId } : {}),
        };
        const claudeWakePromptText = effectiveWakeupCollabPrefix
          ? `${effectiveWakeupCollabPrefix}${pendingWakeup.promptText}`
          : pendingWakeup.promptText;
        inbox.send(claudeUserLine(claudeWakePromptText, inlineImages(wakeAttachments)), {
          ...childRequest,
          kind: pendingWakeup.kind === 'command' && pendingWakeup.isMaintenanceCommand ? 'command' : 'prompt',
          ...(pendingWakeup.commandName && pendingWakeup.isMaintenanceCommand ? { commandName: pendingWakeup.commandName } : {}),
          actor: pendingWakeup.actor,
          text: pendingWakeup.label,
          ...(pendingWakeup.deliveryKey ? { deliveryKey: pendingWakeup.deliveryKey } : {}),
          ...wakeShown,
        });
      }
      if (agent.engine === 'codex') {
        const restartClientId = restartWakeupPrompt ? pendingWakeup?.clientMessageId : undefined;
        const restartInputId = restartWakeupPrompt ? pendingWakeup?.id : undefined;
        if (sendsPrompt) {
          if ((initialGoalMode || restartGoalAction) && initialGoalObjective) {
            const hasRichInput = delivered.length > 0 || initialSkills.length > 0;
            saveCodexPrompt(dir, basePrompt, promptLabel, delivered, initialSkills, 'admin', undefined, {
              kind: 'set',
              objective: initialGoalObjective,
              ...(effectiveGoalBudget !== undefined ? { tokenBudget: effectiveGoalBudget } : {}),
              ...(hasRichInput || restartGoalAction?.withInitialPrompt ? { withInitialPrompt: true } : {}),
            }, restartClientId, restartInputId);
          } else {
            saveCodexPrompt(dir, basePrompt, promptLabel, delivered, initialSkills, undefined, undefined, undefined, restartClientId, restartInputId);
          }
        } else if (resuming && !switching && pendingWakeup && pendingWakeup.kind === 'prompt') {
          const codexWakePromptText = effectiveWakeupCollabPrefix
            ? `${effectiveWakeupCollabPrefix}${pendingWakeup.promptText}`
            : pendingWakeup.promptText;
          saveCodexPrompt(dir, codexWakePromptText, pendingWakeup.label, pendingWakeup.attachments ?? [], pendingWakeup.codexSkills ?? [], pendingWakeup.actor, undefined, pendingWakeup.goalAction, pendingWakeup.clientMessageId, pendingWakeup.id);
        } else if (resuming && !switching && pendingWakeup && pendingWakeup.kind === 'goal' && pendingWakeup.goalAction) {
          saveCodexPrompt(dir, pendingWakeup.promptText, pendingWakeup.label, pendingWakeup.attachments ?? [], pendingWakeup.codexSkills ?? [], pendingWakeup.actor, undefined, pendingWakeup.goalAction, pendingWakeup.clientMessageId, pendingWakeup.id);
        } else if (resuming && !switching && pendingWakeup && pendingWakeup.kind === 'command'
          && (pendingWakeup.commandName === 'compact' || pendingWakeup.commandName === 'review')) {
          saveCodexPrompt(
            dir,
            pendingWakeup.promptText,
            pendingWakeup.label,
            [],
            [],
            pendingWakeup.actor,
            { name: pendingWakeup.commandName, ...(pendingWakeup.commandArgs ? { args: pendingWakeup.commandArgs } : {}) },
          );
        }
        const codexStart = codexTurnSettings(permissionMode, {
          readonly: delegationMode === 'readonly',
          extraWritableRoots: parentCollabAttachment ? [parentCollabAttachment.collabDir] : undefined,
          forceApprovalOnRequest: isDelegationChild,
        });
        const codexDevInstructions = codexStatusInThread
          ? (parentCollabAttachment ? `${CODEX_THREAD_STATUS_PROMPT}\n\n${parentCollabAttachment.hintText}` : CODEX_THREAD_STATUS_PROMPT)
          : parentCollabAttachment?.hintText;
        const codexHandshakeModel = requestedModel !== 'default'
          ? requestedModel
          : (explicitResetModel ? defaultModelHint : undefined);
        codexHandshake(inbox, { cwd: execCwd, sandbox: codexStart.sandbox, approvalPolicy: codexStart.approvalPolicy,
          ...(codexHandshakeModel ? { model: codexHandshakeModel } : {}),
          ...(requestedServiceTier !== 'default' || previousSessionId ? { serviceTier: requestedServiceTier } : {}),
          ...(previousSessionId ? { resume: previousSessionId } : codexDevInstructions ? { developerInstructions: codexDevInstructions } : {}) });
      }
      const acpMcpServers = engineProtocol === 'acp' && parentCollabAttachment && !isDelegationChild
        ? [buildAcpCollabMcpServerSpec(this.options.dataDir, parentCollabAttachment)]
        : undefined;
      const agyDriver = engineProtocol === 'acp' ? new UniversalAcpDriver(inbox, dir, {
        engine: agent.engine,
        protocolVersion: agent.engine === 'agy' ? 'v1' : (engineSpec?.quirks?.acpProtocolVersion ?? 'auto'),
        ...(engineSpec?.quirks?.permissionModeMap ? { permissionModeMap: engineSpec.quirks.permissionModeMap } : {}),
        ...(acpMcpServers?.length ? { mcpServers: acpMcpServers } : {}),
        ...(isDelegationChild ? { isDelegationChild: true } : {}),
        cwd: execCwd,
        permissionMode: permissionMode as AgyPermissionMode,
        ...(requestedModel !== 'default' ? { requestedModel } : {}),
        ...(requestedEffort !== 'default' ? { requestedEffort } : {}),
        ...(defaultModelHint ? { defaultModelHint } : {}),
        ...(defaultEffortHint ? { defaultEffortHint } : {}),
        ...(defaultEffortModel ? { defaultEffortModel } : {}),
        ...(explicitResetModel ? { resetModelToDefault: true } : {}),
        ...(explicitResetEffort ? { resetEffortToDefault: true } : {}),
        ...(agent.engine === 'agy' ? { authMethod } : {}),
        ...(previousSessionId ? { resumeSessionId: previousSessionId } : {}),
        ...(sendsPrompt && !previousSessionId ? {
          promptText: prompt, promptLabel,
          ...(restartWakeupPrompt && pendingWakeup?.id ? { promptInputId: pendingWakeup.id } : {}),
          ...(restartWakeupPrompt && pendingWakeup?.clientMessageId ? { promptClientMessageId: pendingWakeup.clientMessageId } : {}),
          ...(delivered.length ? { promptAttachments: delivered } : {}),
          ...(shownSkills.skills ? { promptSkills: shownSkills.skills } : {}),
        } : {}),
        // 交接接回原 ACP 会话时，交接说明按「唤醒后的第一条输入」在 session/load 之后发出
        ...(switching && previousSessionId ? {
          wakeupPromptText: prompt, wakeupPromptLabel: promptLabel,
          ...(delivered.length ? { wakeupPromptAttachments: delivered } : {}),
        } : {}),
        ...(resuming && pendingWakeup ? {
          wakeupPromptText: effectiveWakeupCollabPrefix
            ? `${effectiveWakeupCollabPrefix}${pendingWakeup.promptText}`
            : pendingWakeup.promptText,
          wakeupPromptLabel: pendingWakeup.label,
          ...(pendingWakeup.id ? { wakeupPromptInputId: pendingWakeup.id } : {}),
          ...(pendingWakeup.clientMessageId ? { wakeupPromptClientMessageId: pendingWakeup.clientMessageId } : {}),
          wakeupPromptActor: pendingWakeup.actor,
          wakeupPromptKind: pendingWakeup.kind === 'command' ? 'command' : 'prompt',
          ...(pendingWakeup.commandName ? { wakeupPromptCommandName: pendingWakeup.commandName } : {}),
          ...(pendingWakeup.attachments?.length ? { wakeupPromptAttachments: pendingWakeup.attachments } : {}),
          ...(pendingWakeup.skills?.length ? { wakeupPromptSkills: pendingWakeup.skills } : {}),
        } : {}),
      }) : undefined;
      agyDriver?.start();
      const piDriver = engineProtocol === 'pi-rpc' ? new PiRpcDriver(inbox, dir, {
        engine: agent.engine,
        ...(isDelegationChild ? { isDelegationChild: true } : {}),
        cwd: execCwd,
        permissionMode: permissionMode as UnifiedCockpitPermissionMode,
        ...(requestedModel !== 'default' ? { requestedModel } : {}),
        ...(requestedEffort !== 'default' ? { requestedEffort } : {}),
        ...(defaultModelHint ? { defaultModelHint } : {}),
        ...(defaultEffortHint ? { defaultEffortHint } : {}),
        ...(explicitResetModel ? { resetModelToDefault: true } : {}),
        ...(explicitResetEffort ? { resetEffortToDefault: true } : {}),
        ...(previousPiSessionFile ? { resumeSessionFile: previousPiSessionFile } : {}),
        ...(sendsPrompt && !previousPiSessionFile ? {
          promptText: prompt, promptLabel,
          ...(restartWakeupPrompt && pendingWakeup?.id ? { promptInputId: pendingWakeup.id } : {}),
          ...(restartWakeupPrompt && pendingWakeup?.clientMessageId ? { promptClientMessageId: pendingWakeup.clientMessageId } : {}),
          ...(delivered.length ? { promptAttachments: delivered } : {}),
          ...(shownSkills.skills ? { promptSkills: shownSkills.skills } : {}),
        } : {}),
        ...(switching && previousPiSessionFile ? {
          wakeupPromptText: prompt, wakeupPromptLabel: promptLabel,
          ...(delivered.length ? { wakeupPromptAttachments: delivered } : {}),
        } : {}),
        ...(resuming && pendingWakeup ? {
          wakeupPromptText: effectiveWakeupCollabPrefix
            ? `${effectiveWakeupCollabPrefix}${pendingWakeup.promptText}`
            : pendingWakeup.promptText,
          wakeupPromptLabel: pendingWakeup.label,
          ...(pendingWakeup.id ? { wakeupPromptInputId: pendingWakeup.id } : {}),
          ...(pendingWakeup.clientMessageId ? { wakeupPromptClientMessageId: pendingWakeup.clientMessageId } : {}),
          wakeupPromptActor: pendingWakeup.actor,
          wakeupPromptKind: pendingWakeup.kind === 'command' ? 'command' : 'prompt',
          ...(pendingWakeup.commandName ? { wakeupPromptCommandName: pendingWakeup.commandName } : {}),
          ...(pendingWakeup.attachments?.length ? { wakeupPromptAttachments: pendingWakeup.attachments } : {}),
          ...(pendingWakeup.skills?.length ? { wakeupPromptSkills: pendingWakeup.skills } : {}),
        } : {}),
      }) : undefined;
      piDriver?.start();
      // 各驱动已持久化首条输入，relay 尚未启动。先落地约束，避免首次 CLI 委派抢先到达。
      if (parentCollabAttachment && !switching && !pendingWakeup?.automatic && !pendingWakeup?.replay) {
        if (sendsPrompt && !restartWakeupPrompt) {
          this.delegationHooks?.onParentPromptQueued?.(workItem.id, workItem.goal, stage.attempts, 1, true);
        } else if (pendingWakeup?.kind === 'prompt' && pendingWakeup.actor !== 'core' && !wakeupIsGoalPrompt) {
          this.delegationHooks?.onParentPromptQueued?.(workItem.id, pendingWakeup.label, stage.attempts, wakeupRoundNumber, false);
        }
      }
      if (pendingWakeupPath && pendingWakeup) {
        try { unlinkSync(pendingWakeupPath); } catch { /* already consumed */ }
      }
      // 使用仓库同一份 relay，按本次尝试留存 .cjs 副本，脱离 ESM 包规则和之后的代码升级。
      const relay = join(dir, 'relay.cjs');
      copyFileSync(fileURLToPath(new URL('../../scripts/cockpit/agent-os-relay', import.meta.url)), relay);
      copyFileSync(fileURLToPath(new URL('../../scripts/cockpit/local-snapshots.cjs', import.meta.url)), join(dir, 'local-snapshots.cjs'));
      const logPath = stageLogPath(this.options.dataDir, stage.id, stage.attempts);
      mkdirSync(dirname(logPath), { recursive: true, mode: 0o700 });
      stdout = openSync(logPath, 'a', 0o600);
      stderr = openSync(join(dirname(logPath), `attempt-${stage.attempts}.stderr.log`), 'a', 0o600);
      const runtimeBaseEnv = buildRuntimeEnvForBinary(command[0], { ...accountMergedEnv, ...(isolatedAgyEnv ?? {}) });
      const env: NodeJS.ProcessEnv = withSystemProxyEnv(runtimeBaseEnv);
      delete env.CLAUDECODE; delete env.CLAUDE_CODE_ENTRYPOINT;
      // 机械级深度=1 守卫：子会话清除所有 YANSHI_COLLAB_* 环境变量并剥离 local-bin；仅开启协作的父会话注入轻 CLI、MCP 脚本路径与 File-Box 凭据
      delete env.YANSHI_COLLAB_DIR;
      delete env.YANSHI_COLLAB_NONCE;
      delete env.YANSHI_COLLAB_STAGE_ID;
      delete env.YANSHI_COLLAB_TIMEOUT_MS;
      delete env.YANSHI_COLLAB_MCP_SCRIPT;
      const localCollabBin = join(this.options.dataDir, 'local-bin');
      const basePathEntries = (env.PATH ?? process.env.PATH ?? '')
        .split(':')
        .filter(entry => entry && entry !== localCollabBin);
      if (parentCollabAttachment) {
        const collabBinDir = this.ensureCollabBinDir();
        const collabMcpScript = ensureCollabMcpScript(this.options.dataDir);
        env.PATH = [collabBinDir, ...basePathEntries].join(':');
        env.YANSHI_COLLAB_DIR = parentCollabAttachment.collabDir;
        env.YANSHI_COLLAB_NONCE = parentCollabAttachment.nonce;
        env.YANSHI_COLLAB_STAGE_ID = parentCollabAttachment.stageId;
        env.YANSHI_COLLAB_MCP_SCRIPT = collabMcpScript;
      } else {
        env.PATH = basePathEntries.join(':');
      }
      if (agent.engine === 'agy') {
        env.AGENT_OS_GEMINI_MODEL = requestedModel !== 'default' ? requestedModel : agent.model;
        env.AGENT_OS_GEMINI_SMALL_MODEL = agent.smallModel ?? (requestedModel !== 'default' ? requestedModel : agent.model);
      }
      const claudeDisabledSkills = agent.engine === 'claude-code' ? (this.options.skillCatalog?.claudeDisabledSkills() ?? []) : [];
      const claudeDisallowed = [
        ...claudeDisabledSkills.map(name => `Skill(${name})`),
        ...(delegationMode === 'readonly' ? ['Edit', 'Write', 'NotebookEdit'] : []),
      ];
      const claudeSystemPrompt = parentCollabAttachment
        ? `${SESSION_STATUS_PROMPT}\n\n${parentCollabAttachment.hintText}`
        : SESSION_STATUS_PROMPT;
      const claudeCliPermissionMode = isDelegationChild && permissionMode === 'bypassPermissions'
        ? 'default'
        : permissionMode;
      const cliCommand = agent.engine === 'claude-code'
        ? [...command, '-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose', '--replay-user-messages',
          '--allow-dangerously-skip-permissions', '--permission-mode', claudeCliPermissionMode, '--permission-prompt-tool', 'stdio',
          ...(previousSessionId ? ['--resume', record.sessionId!] : ['--session-id', record.sessionId!]),
          // 放开这个工作项（以及协作父工作项）的附件目录：读附件不用每次审批（Codex 的 workspace-write 本来就能读工作区外的文件）
          '--add-dir', this.attachments.workItemDir(workItem.id),
          ...(workItem.parentWorkItemId ? ['--add-dir', this.attachments.workItemDir(workItem.parentWorkItemId)] : []),
          ...(claudeDisallowed.length ? ['--disallowedTools', claudeDisallowed.join(',')] : []),
          ...(parentCollabAttachment ? ['--allowedTools', 'Bash(yanshi-collab *)'] : []),
          ...(requestedModel === 'default' ? [] : ['--model', requestedModel]),
          ...(requestedEffort === 'default' ? [] : ['--effort', requestedEffort]),
          ...(requestedServiceTier === 'default' ? [] : ['--fast-mode', 'on']), '--append-system-prompt', claudeSystemPrompt]
        : agent.engine === 'codex'
          ? [...command, ...(requestedModel !== 'default' ? ['-c', `model=${JSON.stringify(requestedModel)}`] : (explicitResetModel && defaultModelHint ? ['-c', `model=${JSON.stringify(defaultModelHint)}`] : []))]
          : command;
      writeJson(join(dir, 'relay-command.json'), { command: cliCommand });
      const relayProcess = spawn(process.execPath, [relay, dir, '--local'],
      { cwd: execCwd, env, detached: true, stdio: ['ignore', stdout, stderr] });
      await new Promise<void>((resolve, reject) => { relayProcess.once('spawn', resolve); relayProcess.once('error', reject); });
      record.relayPid = relayProcess.pid;
      record.relayIdentity = processStartedAt(relayProcess.pid!);
      if (!record.relayIdentity) {
        if (relayProcess.pid) {
          try { process.kill(-relayProcess.pid, 'SIGTERM'); } catch { try { relayProcess.kill('SIGTERM'); } catch {} }
        }
        relayProcess.unref();
        throw new Error('无法核实新 relay 的进程启动标识，已拒绝进入不可安全接回的会话');
      }
      writeJson(join(dir, 'local.json'), record);
      relayProcess.unref();
    } catch (error) {
      let safeToCleanHome = true;
      if (record?.relayPid) {
        try {
          await this.stopRecord(record, dir);
        } catch {
          safeToCleanHome = false;
        }
      }
      if (safeToCleanHome) {
        if (preparedStageAgyHome) this.cleanupAgyHome(dir, stage.id, stage.attempts);
        else this.cleanupLegacyAttemptAgyHome(dir);
      }
      const receiptPath = join(dir, 'receipts', 'state.json');
      if (record && !record.relayPid && !existsSync(receiptPath)) {
        mkdirSync(join(dir, 'receipts'), { recursive: true, mode: 0o700 });
        writeJson(receiptPath, {
          command: command[0],
          startedAt: record.startedAt,
          acked: 0,
          exitedAt: new Date().toISOString(),
          exitCode: 1,
          error: (error as Error).message,
          neverSpawned: true,
        });
      }
      throw error;
    } finally {
      if (agyStartTracked) this.activeAgyHomeStarts.delete(stage.id);
      if (stdout !== undefined) closeSync(stdout);
      if (stderr !== undefined) closeSync(stderr);
    }
    return this.follow(execution);
  }

  /**
   * 这一刻停掉进程是否不丢东西：这一轮已结束、没有待送达输入 / 待审批 / 进行中的系统命令，且原生会话能接回。
   * Claude Code 用过后台 Bash（run_in_background）的会话不休眠：退出会连带停掉开发服务器一类后台进程。
   * Codex 还有留在后台、仍在运行的命令时也不休眠（见 CodexReplayParser.openProcessIds）。
   */
  private isSafeToPark(record: LocalRecord, view: LocalCockpitSession, dir: string): boolean {
    return this.parkBlockReason(record, view, dir) === undefined;
  }

  /** 关闭输入让 CLI 正常退出（超时再强停），记下休眠；会话 id 补进记录，唤醒时按它接回 */
  private async parkRun(
    stage: StageTask,
    record: LocalRecord,
    dir: string,
    inbox: AttemptInbox,
    reason: LocalParkReason,
    message: string,
  ): Promise<StageResult> {
    this.parkingStages.add(stage.id);
    try {
      const parkProto = this.protocolFor(record.engine, record.protocol);
      const nativeSessionId = parkProto === 'acp'
        ? this.acpState(dir, record.engine)?.sessionId
        : parkProto === 'pi-rpc'
          ? this.piState(dir)?.sessionId
          : parkProto === 'codex-rpc'
            ? readCodexState(dir).threadId
            : undefined;
      const escapedDescendants = this.captureEscapedDescendants(record, dir);
      if (!inbox.closed()) inbox.close();
      const deadline = Date.now() + GRACEFUL_PARK_WAIT_MS;
      let stoppedGracefully = false;
      while (Date.now() < deadline) {
        const receipt = readJson<{ exitedAt?: string }>(join(dir, 'receipts', 'state.json'));
        const processes = this.processStates(record, dir);
        if (receipt?.exitedAt && processes.relay === 'dead' && processes.cli === 'dead') {
          stoppedGracefully = true;
          break;
        }
        await delay(50);
      }
      if (stoppedGracefully) {
        await this.cleanupEscapedDescendants(escapedDescendants, 'SIGTERM');
      } else {
        try {
          await this.stopRecord(record, dir);
        } catch (error) {
          this.sessionCache.delete(stage.id);
          return {
            output: this.session(stage).rounds.at(-1)?.conclusion ?? '',
            needsAttention: `休眠停机未确认退出：${(error as Error).message}`,
          };
        }
      }
      this.cleanupAgyHome(dir, stage.id, stage.attempts);
      const latest = this.record(stage) ?? record;
      if (latest.acceptedAt) {
        this.sessionCache.delete(stage.id);
        const receipt = readJson<{ exitedAt?: string; exitCode?: number }>(join(dir, 'receipts', 'state.json'));
        // P1-2 严格 fail-closed：仅当收到明确 exitedAt 且 exitCode === 0 才视作验收正常退出
        if (!(receipt?.exitedAt && receipt.exitCode === 0)) {
          return {
            output: this.session(stage).rounds.at(-1)?.conclusion ?? '',
            needsAttention: receipt?.exitedAt
              ? `验收退出码异常（${receipt.exitCode ?? '未知'}）`
              : '验收关闭后未收到正常退出回执',
          };
        }
        return { output: this.session(stage).rounds.at(-1)?.conclusion ?? '' };
      }
      if (latest.handedOffAt) {
        this.sessionCache.delete(stage.id);
        return { output: this.session(stage).rounds.at(-1)?.conclusion ?? '', needsAttention: '已交出会话，可在原 worktree 接着继续' };
      }
      const parked: LocalRecord = {
        ...latest,
        ...(nativeSessionId && !latest.sessionId ? { sessionId: nativeSessionId } : {}),
        parkedAt: new Date().toISOString(),
        parkedReason: reason,
        parkedMessage: message,
      };
      delete parked.retireAfterTurn;
      delete parked.retireReason;
      writeJson(join(dir, 'local.json'), parked);
      try { unlinkSync(join(dir, 'retire-request.json')); } catch { /* ignore */ }
      this.sessionCache.delete(stage.id);
      this.resumeViewCache.delete(stage.id);
      const view = this.session(stage);
      return { output: view.rounds.at(-1)?.conclusion ?? '', needsAttention: message };
    } finally {
      this.parkingStages.delete(stage.id);
    }
  }

  /** 检查并执行三引擎统一的回收请求（切号 / 版本升级 / LRU / 手动休眠）或空闲定时休眠 */
  private async maybeParkIdle(
    stage: StageTask,
    record: LocalRecord,
    inbox: AttemptInbox,
    lastActivityAt: number,
    activeRun?: ActiveLocalRun,
  ): Promise<{ result?: StageResult; lastActivityAt: number }> {
    const idleTimeoutMs = this.idleTimeoutForEngine(record.engine);
    const idle = idleTimeoutMs > 0 && Date.now() - lastActivityAt >= idleTimeoutMs;
    const runKey = `${stage.id}:${stage.attempts}`;
    const hasPendingRetire = Boolean(activeRun?.retireRequested) || this.pendingRetireKeys.has(runKey);
    // 跟随循环每 50～100ms 调一次：既无待回收信号又未到空闲时限时零磁盘读
    if (!hasPendingRetire && !idle) return { lastActivityAt };
    const latestRecord = this.record(stage) ?? record;
    if (latestRecord.parkedAt || latestRecord.handedOffAt || latestRecord.acceptedAt) {
      return { lastActivityAt };
    }
    const dir = this.dir(stage);
    const retireRequest = activeRun?.retireRequested ?? (hasPendingRetire ? readJson<RetireRequestPayload>(join(dir, 'retire-request.json')) : undefined);
    if (retireRequest) {
      const view = this.session(stage);
      if (this.isSafeToPark(latestRecord, view, dir)) {
        return {
          result: await this.parkRun(stage, latestRecord, dir, inbox, retireRequest.reason, retireRequest.message),
          lastActivityAt,
        };
      }
      if (!latestRecord.retireAfterTurn || latestRecord.retireReason !== retireRequest.reason) {
        writeJson(join(dir, 'local.json'), { ...latestRecord, retireAfterTurn: true, retireReason: retireRequest.reason });
        this.sessionCache.delete(stage.id);
        this.notifySessionChange(stage.id);
      }
      return { lastActivityAt };
    }
    if (idle) {
      const view = this.session(stage);
      if (this.isSafeToPark(latestRecord, view, dir)) {
        return {
          result: await this.parkRun(stage, latestRecord, dir, inbox, 'idle', '会话空闲已休眠，下次发消息将自动恢复'),
          lastActivityAt,
        };
      }
      return { lastActivityAt: Date.now() };
    }
    return { lastActivityAt };
  }

  private nativeLoadRefused(record: LocalRecord, inbox: AttemptInbox, codex?: CodexDriver, agy?: AgyDriver, logPath?: string, stage?: StageTask): boolean {
    if (record.engine === 'codex' && (!codex?.fatal()?.includes('没能接上会话') || readCodexState(record.controlDir).threadId)) return false;
    if (record.engine === 'agy' && (!agy?.fatal()?.startsWith('session/load 失败') || inbox.entries().some(e => e.method === 'session/prompt'))) return false;
    if (record.engine === 'claude-code') {
      if (!stage || !logPath) return false;
      const lines = (readBoundedTranscriptTailSync(logPath)?.text ?? '').split('\n').flatMap(line => {
        try { return [JSON.parse(line)]; } catch { return []; }
      });
      if (lines.some(e => e.type === 'assistant' || (e.type === 'system' && e.subtype === 'init') || (e.type === 'result' && !e.is_error))) return false;
      const reason = lines.filter(e => e.type === 'result' && e.is_error).map(e => e.result).concat(readBoundedTranscriptTailSync(join(dirname(logPath), `attempt-${stage.attempts}.stderr.log`))?.text ?? '').join('\n');
      return /No conversation found with session ID|Session ID.*not found/i.test(reason);
    }
    return /not found|does not exist|incompatible|cannot decrypt|permission denied|unauthorized|forbidden/i.test(codex?.fatal() ?? agy?.fatal() ?? '');
  }

  private safeRotationInput(stage: StageTask, round?: SessionRound): InboxEntry | undefined {
    if (!round || round.inputs.length !== 1 || round.diff?.files || round.diff?.error || round.steps.some(s => !['text', 'reasoning', 'read', 'search'].includes(s.kind))) return undefined;
    const entry = this.inbox(stage).entries().filter(e => !e.kind || e.kind === 'prompt').at(-1);
    return entry?.text && entry.line && entry.text === round.inputs[0].text && entry.seq === round.inputs[0].seq && round.inputs[0].delivered ? entry : undefined;
  }

  private afterRotationStop(stage: StageTask, execution: StageExecution, record: LocalRecord, stopped: StageResult): StageResult {
    const notice = record.rotationNotice!;
    const target = notice.targetAccountId;
    if (!target || !isSessionModelEngine(record.engine) || !this.options.engineAccounts?.getEngine(record.engine).rotationEnabled) return stopped;
    const entry = !notice.hadSideEffects && this.safeRotationInput(stage, this.session(stage).rounds.at(-1));
    if (!entry || !entry.line || entry.seq !== record.failedInputSeq) {
      writeJson(join(this.dir(stage), 'local.json'), { ...record, rotationNotice: { ...notice, hadSideEffects: true } });
      return { output: stopped.output, needsAttention: `请核对已执行的操作，再以「${notice.toAccount}」继续` };
    }
    const wire = JSON.parse(entry.line);
    const blocks = wire.message?.content ?? wire.params?.input ?? wire.params?.prompt;
    const text = Array.isArray(blocks) ? blocks.filter(b => b?.type === 'text').map(b => b.text).join('\n') : undefined;
    if (!text) return { ...stopped, needsAttention: '无法安全重建原消息，请在原对话中手动继续' };
    const request: SessionSwitch = { requestId: randomUUID(), agentId: execution.agent.id, actor: 'core', requestedAt: new Date().toISOString(), accountContinuation: target };
    this.writePendingWakeupAtomic(stage, { automatic: true, rotationAccountId: target, kind: 'prompt', at: request.requestedAt, actor: entry.actor ?? 'admin', label: entry.text!,
      promptText: text, attachments: this.attachments.deliver(stage.workItemId, entry.attachments ?? []), publicAttachments: entry.attachments, skills: entry.skills,
      codexSkills: Array.isArray(blocks) ? blocks.filter(b => b.type === 'skill' && b.name && b.path) : undefined }, record.controlDir);
    return { output: stopped.output, switchTo: request };
  }

  queueRotationConfirmation(stage: StageTask, item: WorkItem, attempt: number): string {
    const notice = this.record(stage)?.rotationNotice;
    const engine = this.sessionEngine(stage);
    if (!engine || !notice?.hadSideEffects || !notice.targetAccountId || stage.attempts !== attempt || !['needs_attention', 'failed'].includes(stage.status)) throw new Error('没有待确认的账号轮换');
    const pick = this.options.accountPool?.pickAccount({ engine, projectId: item.projectId, sessionAccountId: notice.targetAccountId, sessionAccountPinned: true });
    if (pick?.kind !== 'picked' || (item.accountPinned && item.accountId !== notice.targetAccountId)) throw new Error(pick?.kind === 'none' ? pick.reason : '会话账号锁定已变化');
    const text = '请先核对上一轮已执行的操作与当前改动，只继续未完成的部分，不要重做已完成的操作。';
    return this.writePendingWakeupAtomic(stage, { kind: 'prompt', actor: 'admin', at: new Date().toISOString(), label: text, promptText: text, rotationAccountId: pick.account.id });
  }

  private async follow(execution: StageExecution): Promise<StageResult> {
    const { stage, signal } = execution;
    const inbox = this.inbox(stage);
    const record = this.record(stage)!;
    // 核心重启后经 reattach() 接回时，若原尝试已开启协作则用持久化 nonce 自动重新挂载 File-Box 监听
    if (record.collaborationEnabled && !record.isDelegationChild && record.collabNonce) {
      this.delegationHooks?.attachParentSession(stage.workItemId, stage.id, stage.attempts, record.collabNonce);
    }
    const logPath = stageLogPath(this.options.dataDir, stage.id, stage.attempts);
    const decoder = new StringDecoder('utf8');
    let offset = 0;
    let processedOffset = 0;
    let buffer = '';
    let initialReplayDone = false;
    let lastInboxCount = inbox.entries().length;
    let lastAcked = inbox.acked();
    let lastActivityAt = Math.max(Date.parse(record.lastTurnEndedAt ?? '') || 0, Date.parse(record.startedAt) || 0) || Date.now();
    const initialLogMtimeMs = (() => {
      try { const st = statSync(logPath); return st.size > 0 ? st.mtimeMs : 0; } catch { return 0; }
    })();
    let replayedMeaningfulEventAt = 0;
    let lastStreamProgressAt = Math.max(initialLogMtimeMs, Date.parse(record.lastTurnEndedAt ?? '') || 0, Date.parse(record.startedAt) || 0) || Date.now();
    let lastStreamStallCheckedAt = 0;
    let prevHasPendingApproval = false;
    let prevSessionState: SessionState | undefined;
    const runKey = `${stage.id}:${stage.attempts}`;
    let wakePending: (() => void) | undefined;
    const wake = () => {
      const fn = wakePending;
      wakePending = undefined;
      fn?.();
    };
    const waitTick = (ms: number) => new Promise<void>(resolve => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        if (wakePending === finish) wakePending = undefined;
        resolve();
      };
      const timer = setTimeout(finish, ms);
      wakePending = finish;
    });
    signal.addEventListener('abort', wake, { once: true });
    let resolveParked!: () => void;
    const waitParked = new Promise<void>(resolve => { resolveParked = resolve; });
    const existingRetire = readJson<RetireRequestPayload>(join(this.dir(stage), 'retire-request.json'));
    const activeRun: ActiveLocalRun = {
      stage,
      workItemId: execution.workItem?.id ?? stage.workItemId,
      stageId: stage.id,
      attempt: stage.attempts,
      engine: record.engine,
      dir: this.dir(stage),
      startedAtMs: Date.parse(record.startedAt) || Date.now(),
      getLastActivityAt: () => lastActivityAt,
      ...(record.cliVersion ? { cliVersion: record.cliVersion } : {}),
      ...(record.cliBinaryPath ? { cliBinaryPath: record.cliBinaryPath } : {}),
      ...(record.engine === 'codex' ? { initialCodexConfigFp: codexConfigFingerprint(this.codexWatchEnv()) } : {}),
      wake,
      ...(existingRetire ? { retireRequested: existingRetire } : {}),
      waitParked,
      resolveParked,
    };
    this.activeRuns.set(runKey, activeRun);
    if (existingRetire) this.pendingRetireKeys.add(runKey);
    this.ensureProcessGovernanceTimer();
    if (record.engine === 'agy') {
      if (record.authMode !== 'api-key' && record.authAccountKey && !record.accountId) {
        const resolveEnv = this.options.env ? { ...process.env, ...this.options.env } : process.env;
        void this.agyAuth.readActiveAuth({ env: resolveEnv, includeRawToken: false }).then(snap => {
          if (snap.source === 'error') return;
          if (snap.accountKey !== record.authAccountKey) {
            this.reconcileAgyAccountChange({
              previousAccountKey: record.authAccountKey,
              ...(snap.accountKey ? { nextAccountKey: snap.accountKey } : {}),
              ...(record.authAccountLabel ? { previousAccountLabel: record.authAccountLabel } : {}),
              ...(snap.accountLabel ? { nextAccountLabel: snap.accountLabel } : {}),
              source: snap.source,
              at: new Date().toISOString(),
            });
          }
        }).catch(() => {});
      }
    } else if (record.engine === 'codex') {
      if (record.cliVersion) this.reconcileCodexVersionDrift();
      this.reconcileCodexConfigDrift();
    }
    const followProto = this.protocolFor(record.engine, record.protocol);
    const followSpec = this.engineCatalog().get(record.engine);
    const followMcpServers = followProto === 'acp' && record.collaborationEnabled && !record.isDelegationChild && record.collabDir && record.collabNonce
      ? [buildAcpCollabMcpServerSpec(this.options.dataDir, { collabDir: record.collabDir, nonce: record.collabNonce, stageId: stage.id })]
      : undefined;
    const agyDriver = followProto === 'acp' ? new UniversalAcpDriver(inbox, this.dir(stage), {
      engine: record.engine,
      protocolVersion: record.engine === 'agy' ? 'v1' : (followSpec?.quirks?.acpProtocolVersion ?? 'auto'),
      ...(followSpec?.quirks?.permissionModeMap ? { permissionModeMap: followSpec.quirks.permissionModeMap } : {}),
      ...(followMcpServers?.length ? { mcpServers: followMcpServers } : {}),
      ...(record.isDelegationChild ? { isDelegationChild: true } : {}),
      cwd: record.sessionCwd ?? record.worktree, permissionMode: coerceStoredPermissionMode(record.permissionMode) as AgyPermissionMode,
      ...(record.requestedModel && record.requestedModel !== 'default' ? { requestedModel: record.requestedModel } : {}),
      ...(record.requestedEffort && record.requestedEffort !== 'default' ? { requestedEffort: record.requestedEffort } : {}),
      ...(record.sessionId ? { resumeSessionId: record.sessionId } : {}),
    }) : undefined;
    const piDriver = followProto === 'pi-rpc' ? new PiRpcDriver(inbox, this.dir(stage), {
      engine: record.engine,
      ...(record.isDelegationChild ? { isDelegationChild: true } : {}),
      cwd: record.sessionCwd ?? record.worktree,
      permissionMode: coerceStoredPermissionMode(record.permissionMode),
      ...(record.requestedModel && record.requestedModel !== 'default' ? { requestedModel: record.requestedModel } : {}),
      ...(record.requestedEffort && record.requestedEffort !== 'default' ? { requestedEffort: record.requestedEffort } : {}),
      ...(record.piSessionFile ? { resumeSessionFile: record.piSessionFile } : {}),
    }) : undefined;
    const codexDriver = record.engine === 'codex' ? new CodexDriver(inbox, this.dir(stage), {
      approvalPolicy: () => {
        const r = this.record(stage);
        return codexTurnSettings(coerceStoredPermissionMode(r?.permissionMode), {
          readonly: r?.delegationMode === 'readonly',
          extraWritableRoots: r?.collabDir ? [r.collabDir] : undefined,
          forceApprovalOnRequest: Boolean(r?.isDelegationChild),
        }).approvalPolicy;
      },
      sandboxPolicy: () => {
        const r = this.record(stage);
        return codexTurnSettings(coerceStoredPermissionMode(r?.permissionMode), {
          readonly: r?.delegationMode === 'readonly',
          extraWritableRoots: r?.collabDir ? [r.collabDir] : undefined,
          forceApprovalOnRequest: Boolean(r?.isDelegationChild),
        }).sandboxPolicy;
      },
      model: () => this.record(stage)?.requestedModel,
      effort: () => this.record(stage)?.requestedEffort,
      serviceTier: () => this.record(stage)?.requestedServiceTier,
      defaultModel: () => this.codexTurnDefaults(this.record(stage)).defaultModel,
      defaultEffort: () => this.codexTurnDefaults(this.record(stage)).defaultEffort,
      onSkillsChanged: () => { void this.options.skillCatalog?.refresh(['codex'], record.worktree).catch(() => {}); },
      syncGoalOnResume: true,
    }) : undefined;
    let syncedClaudeCatalogKey = '';
    let syncedAgyCatalogKey = '';
    let syncedAgyEffortKey = '';
    let syncedAgyCommandsKey = '';
    let lastWakeupCheckedOffset = 0;
    /** 交接因 worktree 状态暂缓时，上次核对 worktree 的时刻（限频，见 SWITCH_WORKTREE_RECHECK_MS） */
    let switchWorktreeCheckedAt = 0;
    let lastWakeupCheckedTranscript: string | undefined;
    let lastLongRunCheckedAt = 0;
    let lastSubagentCheckAt = 0;
    let lastSubagentSig = '';
    // 空闲会话不占调度名额。只在已有事件和断流检查处顺带重判，不为此新增轮询
    let reportedIdle = false;
    const reportIdle = (view: LocalCockpitSession) => {
      if (!execution.onIdleChange) return;
      let idle = isSessionIdle(view);
      if (idle && this.followUpHooks) {
        // 排队消息马上会开新一轮；队列已暂停时才真的在等人
        const queue = this.followUpHooks.snapshot(stage.id);
        idle = !queue.queuedInputs.length || Boolean(queue.queuePausedReason);
      }
      if (idle === reportedIdle) return;
      reportedIdle = idle;
      execution.onIdleChange(idle);
    };
    // relay 确认实际交付后，主卡才从「拟用」变为「请求」。每次输入仅发布一次。
    let publishedInputSeq = 0;
    const publishChildRequest = (acked: number) => {
      if (!record.isDelegationChild || !this.delegationHooks?.onChildExecution || acked <= publishedInputSeq) return;
      const input = inbox.entries().reverse().find(e => e.seq <= acked && e.seq > publishedInputSeq
        && (e.kind === 'prompt' || !e.kind) && (record.engine !== 'codex' || e.method === 'turn/start'));
      if (!input) return;
      publishedInputSeq = input.seq;
      const matchingRound = this.sessionSnapshotForRuntime(stage).rounds.find(r => r.inputs.some(i => i.seq === input.seq && (i.attempt === undefined || i.attempt === stage.attempts)));
      this.delegationHooks.onChildExecution(stage.id, childExecution(stage.attempts, this.record(stage) ?? record, input, matchingRound));
    };
    const handleAccountFailure = (engine: SessionModelEngine, errText: string, isFreshLine = true, evidence?: SessionRoundError) => {
      if (!isFreshLine || !record.accountId || !this.options.accountPool || !this.options.engineAccounts) return;
      const outcome = this.options.accountPool.recordRuntimeFailure(engine, record.accountId, errText, evidence);
      // v3 账号池只更新健康事实；恢复预算、停机和重放由协调器独占。
      if (record.isDelegationChild && record.managedDelegation) return;
      if (outcome.transitioned !== 'cooling' && outcome.transitioned !== 'auth_expired') return;
      const isAuthFailure = outcome.transitioned === 'auth_expired';
      // 目标模式执行期间遇到限额/认证异常：保守暂停并提示，绝不跨账号自动轮换（GM-02）
      const activeView = this.sessionSnapshotForRuntime(stage);
      if (activeView.goal?.status === 'active') {
        const latest = this.record(stage) ?? record;
        if (engine === 'codex' && !inbox.closed()) {
          try { codexPauseGoal(inbox, this.dir(stage), 'core'); } catch { /* best-effort stop further autonomous turns */ }
        }
        const pausedGoal: SessionGoalState = {
          ...activeView.goal,
          status: 'usageLimited',
          statusDetail: `${outcome.summary ?? (isAuthFailure ? '账号认证失效' : '触发限额')}（目标模式已保守暂停，未自动跨号轮换）`,
          updatedAt: new Date().toISOString(),
        };
        writeJson(join(this.dir(stage), 'local.json'), { ...latest, goal: pausedGoal, goalCleared: false });
        this.sessionCache.delete(stage.id);
        this.notifySessionChange(stage.id, { immediate: true });
        return;
      }
      const eng = this.options.engineAccounts.getEngine(engine);
      if (!eng.rotationEnabled || record.accountPinned || this.record(stage)?.rotationNotice) return;
      if (record.replayedRotation && !inbox.entries().some(entry => !entry.kind && entry.text && entry.seq <= inbox.acked())) return;
      const nextPick = this.options.accountPool.pickAccount({
        engine,
        projectId: execution.project.id,
        excludeAccountIds: [record.accountId],
        modelHint: record.requestedModel !== 'default' ? record.requestedModel : undefined,
      });
      if (nextPick.kind !== 'picked') {
        if (record.isDelegationChild && !isAuthFailure) {
          this.delegationHooks?.onChildRateLimited(stage.id, outcome.summary ?? errText);
        }
        return;
      }
      const view = this.sessionSnapshotForRuntime(stage);
      const lastRound = view.rounds.at(-1);
      const safeInput = this.safeRotationInput(stage, lastRound);
      const hadSideEffects = !safeInput;
      // 账号认证失效（401/403）仅在本轮无副作用时才自动切号重试；已有工具副作用则留在原会话给用户手动确认/切号
      if (isAuthFailure && hadSideEffects) return;
      const latest = this.record(stage) ?? record;
      const reasonLabel = isAuthFailure ? '认证失效' : '触发限额';
      const notice = {
        fromAccount: latest.accountName ?? latest.authAccountLabel ?? latest.accountId,
        toAccount: nextPick.account.label, targetAccountId: nextPick.account.id,
        reason: outcome.summary ?? reasonLabel,
        hadSideEffects,
      };
      writeJson(join(this.dir(stage), 'local.json'), { ...latest, failedInputSeq: safeInput?.seq, rotationNotice: notice });
      writeJson(join(this.dir(stage), 'retire-request.json'), {
        reason: 'account_changed',
        message: hadSideEffects
          ? `账号「${notice.fromAccount}」${reasonLabel}，已准备切换至「${notice.toAccount}」；因本轮已执行工具操作，请核对改动后继续`
          : `账号「${notice.fromAccount}」${reasonLabel}，准备以「${notice.toAccount}」重试本轮`,
        nextAccountKey: nextPick.account.id,
        requestedAt: new Date().toISOString(),
      } satisfies RetireRequestPayload);
      this.pendingRetireKeys.add(runKey);
      wake();
    };
    const FOLLOW_LOG_CHUNK_BYTES = 256 * 1024;
    const resolveReplayedApprovals = (): boolean => {
      if (!initialReplayDone && record.isDelegationChild) return this.resolvePending(stage, this.record(stage) ?? record, 'core');
      return false;
    };
    const agyGoalBoundary = record.engine === 'agy' ? createAgyGoalBoundaryDetector() : undefined;
    const readOutput = async () => {
      const totalSize = statSync(logPath).size;
      if (totalSize <= offset) {
        if (resolveReplayedApprovals()) this.notifySessionChange(stage.id, { immediate: true });
        return;
      }
      let linesProcessed = 0;
      // 离线日志里请求和撤回可能跨读取块。首次追平后再回答仍有效的请求，避免发出过期决定。
      const replay = !initialReplayDone && followProto === 'codex-rpc' ? new Map<string, ProtocolApproval>() : undefined;
      const handleRequest = (request: ProtocolApproval) => {
        const alreadyHandled = inbox.approvals().some(candidate => candidate.id === request.id)
          || inbox.entries().some(entry => (entry.kind === 'approval' || entry.kind === 'approval_auto') && entry.requestId === request.id);
        if (!alreadyHandled) boundaryChangedInBatch = true;
        const ctx = this.approvalContext(stage, this.record(stage) ?? record);
        if (receiveApproval(inbox, request, ctx) && ctx.child) this.delegationHooks?.onChildApprovalChanged(stage.id, true);
      };
      let turnSettledInBatch = false;
      let boundaryChangedInBatch = false;
      let modelReceiptInBatch = false;
      let usageReceiptInBatch = false;
      let meaningfulProgressInBatch = false;
      let cachedInboxEntries: InboxEntry[] | undefined;
      const fd = openSync(logPath, 'r');
      const chunkBuf = Buffer.allocUnsafe(Math.min(FOLLOW_LOG_CHUNK_BYTES, totalSize - offset));
      try {
        while (offset < totalSize) {
          const toRead = Math.min(chunkBuf.length, totalSize - offset);
          const read = readSync(fd, chunkBuf, 0, toRead, offset);
          if (read <= 0) break;
          offset += read;
          buffer += decoder.write(chunkBuf.subarray(0, read));
          execution.onActivity?.();
          if (initialReplayDone) lastActivityAt = Date.now();
          let newline;
          while ((newline = buffer.indexOf('\n')) >= 0) {
            const line = buffer.slice(0, newline); buffer = buffer.slice(newline + 1);
            processedOffset += Buffer.byteLength(`${line}\n`);
            linesProcessed++;
            const request = followProto === 'acp'
              ? agyPermissionRequest(line)
              : followProto === 'pi-rpc'
                ? piPermissionRequest(line)
                : followProto === 'codex-rpc'
                  ? codexServerRequest(line, codexDriver?.fileChanges)
                  : claudeApprovalRequest(line);
        if (request) {
          if (replay) replay.set(request.id, request);
          else handleRequest(request);
        }
        // Codex 撤回请求或这一轮结束（含被打断）：还没回答的审批 / 提问随之作废，卡片消失，不再挡住验收与休眠
        const endedRequests = followProto === 'codex-rpc' ? codexEndedRequests(line) : undefined;
        if (replay && endedRequests) {
          if (endedRequests.requestId) replay.delete(endedRequests.requestId);
          if (endedRequests.turnId) for (const [id, r] of replay) if (r.turnId === endedRequests.turnId) replay.delete(id);
        }
        if (endedRequests && inbox.cancelRequests(endedRequests, endedRequests.reason)) {
          boundaryChangedInBatch = true;
          this.sessionCache.delete(stage.id);
          if (record.isDelegationChild) {
            this.delegationHooks?.onChildApprovalChanged(stage.id, inbox.approvals().some(a => a.status === 'pending'));
          }
        }
        agyDriver?.line(line);
        piDriver?.line(line);
        codexDriver?.line(line);
        if (record.engine === 'claude-code') {
          const initCmds = claudeInitializeCommands(line);
          if (initCmds?.length) {
            this.options.skillCatalog?.recordRuntimeCommands('claude-code', initCmds);
          }
          const sysCmds = claudeInitSkillsAndCommands(line);
          if (sysCmds) {
            this.options.skillCatalog?.recordClaudeSystemInit(sysCmds.slashCommands, sysCmds.skills);
          }
          const initModels = claudeInitializeModels(line);
          if (initModels) {
            const nextOptions: SessionModelOption[] = initModels.options.map(item => ({
              value: item.value, label: item.label, source: 'cli',
              ...(item.supportedEfforts?.length ? { supportedEfforts: item.supportedEfforts, ...(item.defaultEffort ? { defaultEffort: item.defaultEffort } : {}) } : {}),
              ...(item.serviceTiers?.length ? { serviceTiers: item.serviceTiers } : {}),
              ...(item.defaultServiceTier ? { defaultServiceTier: item.defaultServiceTier } : {}),
            }));
            const latest = this.record(stage);
            if (latest && nextOptions.length && JSON.stringify(latest.runtimeModelOptions ?? []) !== JSON.stringify(nextOptions)) {
              writeJson(join(this.dir(stage), 'local.json'), { ...latest, runtimeModelOptions: nextOptions });
            }
            const catalogKey = JSON.stringify([initModels.detectedDefault, initModels.defaultServiceTiers ?? null, initModels.options]);
            if (catalogKey !== syncedClaudeCatalogKey) {
              syncedClaudeCatalogKey = catalogKey;
              this.options.modelCatalog?.recordRuntimeOptions('claude-code', initModels.options, initModels.detectedDefault, initModels.defaultServiceTiers);
            }
          }
          const initModel = claudeInitModel(line);
          if (initModel) {
            const latest = this.record(stage);
            if (latest && (latest.runtimeModel !== initModel || latest.runtimeModelSource !== 'claude')) {
              writeJson(join(this.dir(stage), 'local.json'), { ...latest, runtimeModel: initModel, runtimeModelSource: 'claude' });
            }
          }
          const modelResp = claudeModelResponse(line);
          if (modelResp) {
            const match = inbox.entries().find(entry => entry.kind === 'model' && `${CLAUDE_MODEL_ID_PREFIX}${entry.seq}` === modelResp.requestId);
            const latest = this.record(stage);
            if (match && latest && match.seq > (latest.modelSettledSeq ?? -1)) {
              if (modelResp.ok) {
                const resolved = modelResp.model ?? match.text ?? latest.runtimeModel;
                const next: LocalRecord = {
                  ...latest,
                  ...(resolved ? { runtimeModel: resolved, runtimeModelSource: 'claude' as const } : {}),
                  modelSettledSeq: match.seq,
                };
                delete next.modelError;
                writeJson(join(this.dir(stage), 'local.json'), next);
              } else {
                const next: LocalRecord = {
                  ...latest,
                  requestedModel: latest.runtimeModel ?? 'default',
                  modelError: modelResp.error ? redactSessionSecrets(modelResp.error) : modelResp.error,
                  modelSettledSeq: match.seq,
                };
                writeJson(join(this.dir(stage), 'local.json'), next);
              }
            }
          }
          const effortResp = claudeEffortResponse(line);
          if (effortResp) {
            const match = inbox.entries().find(entry => entry.kind === 'effort' && `${CLAUDE_EFFORT_ID_PREFIX}${entry.seq}` === effortResp.requestId);
            const latest = this.record(stage);
            if (match && latest && match.seq > (latest.effortSettledSeq ?? -1)) {
              if (effortResp.ok) {
                const target = normalizeRequestedEffort(match.text);
                const next: LocalRecord = { ...latest, effortSettledSeq: match.seq };
                if (target === 'default') delete next.runtimeEffort;
                else next.runtimeEffort = target;
                delete next.effortError;
                writeJson(join(this.dir(stage), 'local.json'), next);
              } else {
                const next: LocalRecord = {
                  ...latest,
                  requestedEffort: latest.runtimeEffort ?? 'default',
                  effortError: effortResp.error ? redactSessionSecrets(effortResp.error) : effortResp.error,
                  effortSettledSeq: match.seq,
                };
                writeJson(join(this.dir(stage), 'local.json'), next);
              }
            }
          }
          const serviceTierResp = claudeServiceTierResponse(line);
          if (serviceTierResp) {
            const tierEntries = inbox.entries().filter(entry => entry.kind === 'service_tier');
            const match = tierEntries.find(entry => `${CLAUDE_SERVICE_TIER_ID_PREFIX}${entry.seq}` === serviceTierResp.requestId);
            const latestTierSeq = tierEntries.at(-1)?.seq ?? -1;
            const isLatestTierReq = Boolean(match && match.seq >= latestTierSeq);
            const latest = this.record(stage);
            if (match && latest && match.seq > (latest.serviceTierSettledSeq ?? -1)) {
              if (serviceTierResp.ok) {
                const target = normalizeRequestedServiceTier(match.text);
                const next: LocalRecord = { ...latest, serviceTierSettledSeq: match.seq };
                if (target === 'default') {
                  delete next.runtimeServiceTier;
                  next.serviceTierState = 'off';
                  delete next.serviceTierDisabledReason;
                } else {
                  next.runtimeServiceTier = target;
                  next.serviceTierState = 'on';
                  delete next.serviceTierDisabledReason;
                }
                if (isLatestTierReq) delete next.serviceTierError;
                writeJson(join(this.dir(stage), 'local.json'), next);
              } else {
                const next: LocalRecord = {
                  ...latest,
                  serviceTierSettledSeq: match.seq,
                  ...(isLatestTierReq ? {
                    requestedServiceTier: latest.runtimeServiceTier ?? 'default',
                    serviceTierError: serviceTierResp.error ? redactSessionSecrets(serviceTierResp.error) : serviceTierResp.error,
                  } : {}),
                };
                writeJson(join(this.dir(stage), 'local.json'), next);
              }
            }
          }
          const fastStatus = claudeFastModeStatus(line);
          if (fastStatus) {
            const latest = this.record(stage);
            if (latest) {
              const nextState = fastStatus.state ?? latest.serviceTierState;
              const nextReason = fastStatus.disabledReason;
              const nextRuntime = nextState === 'on' || nextState === 'cooldown' ? 'fast' : nextState === 'off' ? undefined : latest.runtimeServiceTier;
              if (
                latest.serviceTierState !== nextState
                || latest.serviceTierDisabledReason !== nextReason
                || latest.runtimeServiceTier !== nextRuntime
              ) {
                const next: LocalRecord = { ...latest };
                if (nextState) next.serviceTierState = nextState;
                else delete next.serviceTierState;
                if (nextReason) next.serviceTierDisabledReason = nextReason;
                else delete next.serviceTierDisabledReason;
                if (nextRuntime) next.runtimeServiceTier = nextRuntime;
                else delete next.runtimeServiceTier;
                writeJson(join(this.dir(stage), 'local.json'), next);
              }
            }
          }
        }
        let event;
        try { event = JSON.parse(line); } catch { continue; }
        if (agyGoalBoundary?.(event) || (record.engine === 'claude-code' && isClaudeGoalBoundary(event))) boundaryChangedInBatch = true;
        const codexPrimaryThreadId = record.engine === 'codex'
          ? (codexDriver?.threadId() ?? record.sessionId)
          : undefined;
        const codexEventThreadId = record.engine === 'codex' && event?.params && typeof event.params === 'object'
          ? (typeof (event.params as { threadId?: unknown }).threadId === 'string' && (event.params as { threadId?: string }).threadId
            ? (event.params as { threadId: string }).threadId
            : typeof (event.params as { thread?: { id?: unknown } }).thread?.id === 'string'
              ? String((event.params as { thread?: { id?: unknown } }).thread!.id)
              : undefined)
          : undefined;
        const isForeignCodexEvent = Boolean(
          record.engine === 'codex'
          && event?.method
          && codexPrimaryThreadId
          && codexEventThreadId
          && codexEventThreadId !== codexPrimaryThreadId,
        );
        if (record.isDelegationChild && (
          (!isForeignCodexEvent && (event.method === 'model/rerouted' || (event.method === 'turn/started' && event.params?.turn?.model)))
          || ((event.type === 'assistant' || event.type === 'message_end') && event.message?.model)
        )) {
          modelReceiptInBatch = true;
        }
        if (record.isDelegationChild && (
          (!isForeignCodexEvent && (event.method === 'thread/tokenUsage/updated' || event.method === 'turn/completed'))
          || event.type === 'assistant'
          || event.type === 'result'
          || event.type === 'message_end'
        )) {
          usageReceiptInBatch = true;
        }
        if (cachedInboxEntries === undefined) cachedInboxEntries = inbox.entries();
        if (isMeaningfulStreamEvent(record.engine, followProto, event as Record<string, unknown>, { isForeignCodexEvent, entries: cachedInboxEntries })) {
          if (initialReplayDone) {
            meaningfulProgressInBatch = true;
          } else {
            const emittedAt = typeof event.emittedAtMs === 'number' && Number.isFinite(event.emittedAtMs)
              ? event.emittedAtMs
              : typeof event.timestamp === 'string'
                ? Date.parse(event.timestamp)
                : NaN;
            if (Number.isFinite(emittedAt) && emittedAt > replayedMeaningfulEventAt) {
              replayedMeaningfulEventAt = emittedAt;
            }
          }
        }
        const rejectedStart = followProto === 'codex-rpc' && event.error && !event.method && event.id !== undefined
          ? inbox.entries().find(e => e.seq === Number(event.id) && e.method === 'turn/start') : undefined;
        if (record.engine === 'codex' && event.method === 'account/rateLimits/updated' && event.params) {
          this.options.modelCatalog?.recordCodexRateLimits(event.params, record.accountId);
        }
        if (record.engine === 'claude-code') {
          if (event.type === 'result') {
            const isFreshLine = processedOffset > (this.record(stage)?.lastResultOffset ?? 0);
            if (event.is_error) {
              const errText = claudeResultText(event) || rpcErrorText(event.error);
              this.options.modelCatalog?.recordRuntimeAlert('claude-code', errText);
              handleAccountFailure('claude-code', errText, isFreshLine);
            } else {
              this.options.modelCatalog?.recordRuntimeHealthy('claude-code');
              if (isFreshLine && record.accountId) this.options.engineAccounts?.markAccountReady(record.accountId);
            }
          } else if (event.type === 'assistant' && event.error) {
            const errText = rpcErrorText(event.error);
            this.options.modelCatalog?.recordRuntimeAlert('claude-code', errText);
          }
        } else if (record.engine === 'codex') {
          if (event.id !== undefined && !event.method && typeof event.result?.userAgent === 'string') {
            const verMatch = /\/(\d+\.\d+\.\d+[^\s)]*)/.exec(event.result.userAgent);
            if (verMatch?.[1] && activeRun.cliVersion !== verMatch[1]) {
              activeRun.cliVersion = verMatch[1];
              const latest = this.record(stage);
              if (latest && latest.cliVersion !== verMatch[1]) {
                writeJson(join(this.dir(stage), 'local.json'), { ...latest, cliVersion: verMatch[1] });
              }
            }
          }
          if (event.method === 'turn/completed' && !isForeignCodexEvent) {
            const isFreshLine = processedOffset > (this.record(stage)?.lastResultOffset ?? 0);
            const turn = event.params?.turn as { status?: unknown; error?: { message?: unknown } } | undefined;
            if (turn?.error) {
              const errText = rpcErrorText(turn.error);
              this.options.modelCatalog?.recordRuntimeAlert('codex', errText);
              handleAccountFailure('codex', errText, isFreshLine);
            } else if (turn?.status === 'completed') {
              this.options.modelCatalog?.recordRuntimeHealthy('codex');
              if (isFreshLine && record.accountId) this.options.engineAccounts?.markAccountReady(record.accountId);
            }
          } else if (event.error) {
            const errText = rpcErrorText(event.error);
            this.options.modelCatalog?.recordRuntimeAlert('codex', errText);
            if (rejectedStart) handleAccountFailure('codex', errText, processedOffset > (this.record(stage)?.lastResultOffset ?? 0));
          }
        } else if (followProto === 'acp') {
          if (event.id !== undefined && !event.method && event.result && Object.hasOwn(event.result, 'stopReason')) {
            const isFreshLine = processedOffset > (this.record(stage)?.lastResultOffset ?? 0);
            // ACP 的 end_turn 也可能带有终态告警；只用回放器识别出的结构化故障，不能扫描回答正文。
            const terminal = isFreshLine ? this.sessionSnapshotForRuntime(stage).rounds.at(-1) : undefined;
            if (terminal?.error && terminal.inputs.some(i => i.seq === Number(event.id))) {
              const errText = terminal.error.detail ?? terminal.error.summary;
              this.options.modelCatalog?.recordRuntimeAlert(record.engine, errText, terminal.error);
              handleAccountFailure(record.engine, errText, true, terminal.error);
            } else if (isFreshLine && event.result.stopReason !== 'cancelled') {
              this.options.modelCatalog?.recordRuntimeHealthy(record.engine);
              if (record.accountId) this.options.engineAccounts?.markAccountReady(record.accountId);
            }
            if (record.engine === 'agy' && isFreshLine && this.shouldAutoRefreshAgyQuota()) {
              void this.options.modelCatalog?.scheduleAgyQuotaRefresh({ accountId: record.accountId });
            }
          } else if (event.error) {
            const isFreshLine = processedOffset > (this.record(stage)?.lastResultOffset ?? 0);
            const errText = rpcErrorText(event.error);
            this.options.modelCatalog?.recordRuntimeAlert(record.engine, errText);
            if (inbox.entries().some(e => e.seq === Number(event.id) && e.method === 'session/prompt')) handleAccountFailure(record.engine, errText, isFreshLine);
            const classified = classifyRuntimeAlert(errText);
            if (record.engine === 'agy' && isFreshLine && (classified?.code === 'quota_exceeded' || classified?.code === 'rate_limited')) {
              void this.options.modelCatalog?.scheduleAgyQuotaRefresh({ force: true, accountId: record.accountId });
            }
          }
        } else if (followProto === 'pi-rpc') {
          if (event.type === 'agent_end') {
            const isFreshLine = processedOffset > (this.record(stage)?.lastResultOffset ?? 0);
            const msgs = Array.isArray(event.messages) ? event.messages : [];
            const lastAssistant = [...msgs].reverse().find(
              (m: unknown) => m && typeof m === 'object' && (m as Record<string, unknown>).role === 'assistant',
            ) as Record<string, unknown> | undefined;
            const errMsg = typeof lastAssistant?.errorMessage === 'string' && lastAssistant.errorMessage.trim()
              ? lastAssistant.errorMessage.trim()
              : undefined;
            if (errMsg || lastAssistant?.stopReason === 'error') {
              const errText = errMsg ?? `${record.engine} 本轮执行报错`;
              this.options.modelCatalog?.recordRuntimeAlert(record.engine, errText);
              handleAccountFailure(record.engine, errText, isFreshLine);
            } else if (lastAssistant && lastAssistant.stopReason !== 'aborted' && lastAssistant.stopReason !== 'cancelled') {
              this.options.modelCatalog?.recordRuntimeHealthy(record.engine);
              if (isFreshLine && record.accountId) this.options.engineAccounts?.markAccountReady(record.accountId);
            }
          } else if (event.type === 'response' && event.command === 'prompt' && event.success === false) {
            const isFreshLine = processedOffset > (this.record(stage)?.lastResultOffset ?? 0);
            const errText = rpcErrorText(event.error, `${record.engine} 提示词执行失败`);
            this.options.modelCatalog?.recordRuntimeAlert(record.engine, errText);
            handleAccountFailure(record.engine, errText, isFreshLine);
          }
        }
        const turnEnded = followProto === 'acp'
          ? Boolean(event.id !== undefined && !event.method && (
            (event.result && Object.hasOwn(event.result, 'stopReason'))
            || (event.error && inbox.entries().some(e => e.seq === Number(event.id) && e.method === 'session/prompt'))
          ))
          : followProto === 'pi-rpc'
            ? Boolean(event.type === 'agent_end' || (event.type === 'response' && event.command === 'prompt' && event.success === false))
          : record.engine === 'codex' ? (event.method === 'turn/completed' && !isForeignCodexEvent) || Boolean(rejectedStart && (
            rejectedStart.kind === 'prompt' || rejectedStart.kind === 'retry' || classifyProviderFault(rpcErrorText(event.error))
          )) : event.type === 'result';
        // 仅在真正正常落定轮次时写 lastTurnEndedAt；首轮报错早退（is_error / RPC error）只推进 lastResultOffset，
        // 避免无原生会话的零副作用失败轮被误判为“已有历史对话”而锁死透明重启
        const turnSettledCleanly = followProto === 'acp'
          ? Boolean(event.id !== undefined && !event.method && event.result && Object.hasOwn(event.result, 'stopReason'))
          : followProto === 'pi-rpc'
            ? Boolean(event.type === 'agent_end')
          : record.engine === 'codex'
            ? Boolean(event.method === 'turn/completed' && !isForeignCodexEvent && !(event.params?.turn as { error?: unknown } | undefined)?.error)
            : Boolean(event.type === 'result' && !event.is_error);
        if (turnEnded) {
          const latest = this.record(stage)!;
          if (processedOffset > (latest.lastResultOffset ?? 0)) {
            const acpSessionId = followProto === 'acp' ? this.acpState(this.dir(stage), record.engine)?.sessionId : undefined;
            const piSnap = followProto === 'pi-rpc' ? this.piState(this.dir(stage)) : undefined;
            const nextRecord: LocalRecord = {
              ...latest,
              ...(acpSessionId ? { sessionId: acpSessionId } : {}),
              ...(piSnap?.sessionId ? { sessionId: piSnap.sessionId } : {}),
              ...(piSnap?.sessionFile ? { piSessionFile: piSnap.sessionFile } : {}),
              lastResultOffset: processedOffset,
              ...(turnSettledCleanly ? { lastTurnEndedAt: new Date().toISOString() } : {}),
            };
            if (turnSettledCleanly && nextRecord.streamStallReconnects) {
              delete nextRecord.streamStallReconnects;
            }
            writeJson(join(this.dir(stage), 'local.json'), nextRecord);
            lastActivityAt = Date.now();
            turnSettledInBatch = true;
          }
        }
      }
      // 每批读完后统一同步一次驱动状态到 local.json 与目录，避免 300 行突发时每行重读 local.json 与重复序列化模型列表
      if (linesProcessed > 0) {
        if (codexDriver) {
          const state = readCodexState(this.dir(stage));
          const latest = this.record(stage);
          const pendingGoalSettled = !latest?.goalPendingSeq || (state.goalSettledSeq ?? 0) >= latest.goalPendingSeq;
          const goalChanged = latest && pendingGoalSettled
            && (JSON.stringify(latest.goal ?? null) !== JSON.stringify(state.goal ?? null)
              || Boolean(latest.goalCleared) !== (!state.goal && Boolean(state.goalSettledSeq))
              || latest.goalPendingSeq !== undefined);
          if (goalChanged) boundaryChangedInBatch = true;
          const rawCodexRuntimeTier = typeof state.serviceTier === 'string' ? state.serviceTier.trim().toLowerCase() : '';
          const codexRuntimeTier = rawCodexRuntimeTier && rawCodexRuntimeTier !== 'default' && rawCodexRuntimeTier !== 'standard'
            ? rawCodexRuntimeTier
            : undefined;
          const codexTierSynced = state.serviceTier !== undefined && latest?.runtimeServiceTier !== codexRuntimeTier;
          if (latest && ((state.threadId && latest.sessionId !== state.threadId)
            || (state.model && (latest.runtimeModel !== state.model || latest.runtimeModelSource !== 'codex'))
            || latest.runtimeEffort !== state.effort
            || codexTierSynced
            || goalChanged)) {
            const next: LocalRecord = {
              ...latest,
              ...(state.threadId ? { sessionId: state.threadId } : {}),
              ...(state.model ? { runtimeModel: state.model, runtimeModelSource: 'codex' as const } : {}),
            };
            if (state.effort) next.runtimeEffort = state.effort;
            else delete next.runtimeEffort;
            if (state.serviceTier !== undefined) {
              if (codexRuntimeTier) next.runtimeServiceTier = codexRuntimeTier;
              else delete next.runtimeServiceTier;
            }
            if (pendingGoalSettled) {
              delete next.goalPendingSeq;
              if (state.goal) {
                const syncedGoal = cloneSessionGoalState(state.goal)!;
                if (
                  latest.goal?.status === 'usageLimited'
                  && (syncedGoal.status === 'paused' || syncedGoal.status === 'active')
                  && latest.goal.objective === syncedGoal.objective
                ) {
                  syncedGoal.status = 'usageLimited';
                  if (latest.goal.statusDetail) syncedGoal.statusDetail = latest.goal.statusDetail;
                }
                next.goal = syncedGoal;
                delete next.goalCleared;
              } else if (state.goalSettledSeq) {
                delete next.goal;
                next.goalCleared = true;
              }
            }
            writeJson(join(this.dir(stage), 'local.json'), next);
          }
        }
        if (agyDriver) {
          const agyState = agyDriver.snapshot();
          const latest = this.record(stage);
          if (agyState.modelOptions?.length) {
            const agyKey = JSON.stringify([agyState.initialModel, agyState.modelOptions]);
            if (agyKey !== syncedAgyCatalogKey) {
              syncedAgyCatalogKey = agyKey;
              this.options.modelCatalog?.recordRuntimeOptions(record.engine, agyState.modelOptions.map(opt => ({ value: opt.value, label: opt.name ?? opt.value })), agyState.initialModel);
            }
          }
          if (agyState.model && agyState.effortOptionsModel === agyState.model) {
            const effortKey = JSON.stringify([agyState.model, agyState.effortOptions ?? [], agyState.effort ?? null]);
            if (effortKey !== syncedAgyEffortKey) {
              syncedAgyEffortKey = effortKey;
              this.options.modelCatalog?.recordModelEfforts(record.engine, agyState.model, agyState.effortOptions ?? [], agyState.effort);
            }
          }
          if (agyState.availableCommands?.length) {
            const cmdKey = JSON.stringify(agyState.availableCommands);
            if (cmdKey !== syncedAgyCommandsKey) {
              syncedAgyCommandsKey = cmdKey;
              if (record.engine === 'agy') {
                this.options.skillCatalog?.recordRuntimeCommands('agy', agyState.availableCommands);
              }
            }
          }
          if (latest) {
            const nextOptions = agyState.modelOptions?.length
              ? this.enrichRuntimeModelOptions(record.engine, agyState.modelOptions.map(opt => ({ value: opt.value, label: opt.name?.trim() || opt.value, source: 'cli' as const })))
              : undefined;
            const hasNewError = agyState.modelErrorSeq !== undefined && agyState.modelErrorSeq > (latest.modelSettledSeq ?? -1);
            const hasNewSettle = agyState.modelSettledSeq !== undefined && agyState.modelSettledSeq > (latest.modelSettledSeq ?? -1);
            const hasNewEffortError = agyState.effortErrorSeq !== undefined && agyState.effortErrorSeq > (latest.effortSettledSeq ?? -1);
            const hasNewEffortSettle = agyState.effortSettledSeq !== undefined && agyState.effortSettledSeq > (latest.effortSettledSeq ?? -1);
            const next: LocalRecord = { ...latest };
            let dirty = false;
            if (agyState.sessionId && next.sessionId !== agyState.sessionId) { next.sessionId = agyState.sessionId; dirty = true; }
            if (agyState.model && (next.runtimeModel !== agyState.model || next.runtimeModelSource !== 'acp')) {
              next.runtimeModel = agyState.model; next.runtimeModelSource = 'acp'; dirty = true;
            }
            if (agyState.effort && next.runtimeEffort !== agyState.effort) {
              next.runtimeEffort = agyState.effort; dirty = true;
            } else if (!agyState.effort && next.runtimeEffort && agyState.model && agyState.effortOptionsModel === agyState.model) {
              delete next.runtimeEffort; dirty = true;
            }
            if (nextOptions && JSON.stringify(next.runtimeModelOptions ?? []) !== JSON.stringify(nextOptions)) {
              next.runtimeModelOptions = nextOptions; dirty = true;
            }
            if (hasNewError && agyState.modelError) {
              next.modelError = agyState.modelError;
              next.requestedModel = agyState.requestedModel ?? agyState.model ?? next.requestedModel;
              next.modelSettledSeq = agyState.modelErrorSeq;
              delete next.pendingEffortAfterModelSeq;
              dirty = true;
            } else if (hasNewSettle) {
              delete next.modelError;
              next.modelSettledSeq = agyState.modelSettledSeq;
              dirty = true;
            }
            if (hasNewEffortError && agyState.effortError) {
              next.effortError = agyState.effortError;
              next.requestedEffort = agyState.requestedEffort ?? agyState.effort ?? next.requestedEffort;
              next.effortSettledSeq = agyState.effortErrorSeq;
              dirty = true;
            } else if (hasNewEffortSettle) {
              delete next.effortError;
              next.effortSettledSeq = agyState.effortSettledSeq;
              dirty = true;
            }
            // 模型切换回执落定后，按新模型真实的 ACP thought_level 档位自动对齐或补发 thought_level，消除切模型后强度不同步与竞态 409
            const settledModelSeq = Math.max(next.modelSettledSeq ?? -1, agyState.modelSettledSeq ?? -1);
            const pendingAfter = next.pendingEffortAfterModelSeq;
            const readyToReconcileEffort = !hasNewError && (
              (pendingAfter !== undefined && settledModelSeq >= pendingAfter)
              || (hasNewSettle && pendingAfter === undefined)
            );
            if (readyToReconcileEffort) {
              if (pendingAfter !== undefined) {
                delete next.pendingEffortAfterModelSeq;
                dirty = true;
              }
              const liveEfforts = agyState.effortOptions ?? [];
              if (!agyState.effortConfigId || !liveEfforts.length) {
                if (next.requestedEffort && next.requestedEffort !== 'default') {
                  next.requestedEffort = 'default';
                  delete next.effortError;
                  dirty = true;
                }
                if (next.runtimeEffort) {
                  delete next.runtimeEffort;
                  dirty = true;
                }
              } else if (next.requestedEffort && next.requestedEffort !== 'default') {
                const adapted = adaptEffortForModel(next.requestedEffort, liveEfforts, agyState.effort);
                if (adapted.requested !== next.requestedEffort) {
                  next.requestedEffort = adapted.requested;
                  delete next.effortError;
                  dirty = true;
                }
                if (adapted.requested !== 'default' && adapted.requested !== agyState.effort && next.sessionId) {
                  inbox.send(nextSeq => agyConfigOptionLine(nextSeq, next.sessionId!, agyState.effortConfigId!, adapted.requested), {
                    kind: 'effort', actor: 'core', method: 'session/set_config_option', text: adapted.requested,
                  });
                  delete next.effortError;
                  dirty = true;
                }
              }
            }
            if (dirty) writeJson(join(this.dir(stage), 'local.json'), next);
          }
        }
        if (piDriver) {
          const piState = piDriver.snapshot();
          const latest = this.record(stage);
          if (piState.modelOptions?.length) {
            const piKey = JSON.stringify([piState.initialModel, piState.modelOptions]);
            if (piKey !== syncedAgyCatalogKey) {
              syncedAgyCatalogKey = piKey;
              this.options.modelCatalog?.recordRuntimeOptions(
                record.engine,
                piState.modelOptions.map(opt => ({ value: opt.value, label: opt.name ?? opt.value })),
                piState.initialModel,
              );
            }
          }
          if (latest) {
            const nextOptions = piState.modelOptions?.length
              ? this.enrichRuntimeModelOptions(record.engine, piState.modelOptions.map(opt => ({
                value: opt.value,
                label: opt.name?.trim() || opt.value,
                source: 'cli' as const,
                ...(opt.reasoning !== false && piState.effortOptions?.length ? { supportedEfforts: [...piState.effortOptions] } : {}),
              })))
              : undefined;
            const hasNewError = piState.modelErrorSeq !== undefined && piState.modelErrorSeq > (latest.modelSettledSeq ?? -1);
            const hasNewSettle = piState.modelSettledSeq !== undefined && piState.modelSettledSeq > (latest.modelSettledSeq ?? -1);
            const hasNewEffortError = piState.effortErrorSeq !== undefined && piState.effortErrorSeq > (latest.effortSettledSeq ?? -1);
            const hasNewEffortSettle = piState.effortSettledSeq !== undefined && piState.effortSettledSeq > (latest.effortSettledSeq ?? -1);
            const next: LocalRecord = { ...latest };
            let dirty = false;
            if (piState.sessionId && next.sessionId !== piState.sessionId) { next.sessionId = piState.sessionId; dirty = true; }
            if (piState.sessionFile && next.piSessionFile !== piState.sessionFile) { next.piSessionFile = piState.sessionFile; dirty = true; }
            if (piState.model && (next.runtimeModel !== piState.model || next.runtimeModelSource !== 'pi-rpc')) {
              next.runtimeModel = piState.model; next.runtimeModelSource = 'pi-rpc'; dirty = true;
            }
            if (piState.effort && next.runtimeEffort !== piState.effort) {
              next.runtimeEffort = piState.effort; dirty = true;
            }
            if (nextOptions && JSON.stringify(next.runtimeModelOptions ?? []) !== JSON.stringify(nextOptions)) {
              next.runtimeModelOptions = nextOptions; dirty = true;
            }
            if (hasNewError && piState.modelError) {
              next.modelError = piState.modelError;
              next.requestedModel = piState.requestedModel ?? piState.model ?? next.requestedModel;
              next.modelSettledSeq = piState.modelErrorSeq;
              dirty = true;
            } else if (hasNewSettle) {
              delete next.modelError;
              next.modelSettledSeq = piState.modelSettledSeq;
              dirty = true;
            }
            if (hasNewEffortError && piState.effortError) {
              next.effortError = piState.effortError;
              next.requestedEffort = piState.requestedEffort ?? piState.effort ?? next.requestedEffort;
              next.effortSettledSeq = piState.effortErrorSeq;
              dirty = true;
            } else if (hasNewEffortSettle) {
              delete next.effortError;
              next.effortSettledSeq = piState.effortSettledSeq;
              dirty = true;
            }
            if (dirty) writeJson(join(this.dir(stage), 'local.json'), next);
          }
        }
      }
          if (offset < totalSize) {
            await new Promise<void>(resolve => setImmediate(resolve));
          }
        }
      } finally { closeSync(fd); }
      if (replay) for (const request of replay.values()) handleRequest(request);
      // 先处理重放中的撤回/停轮，再重评仍待决的子会话请求，最后发布状态。
      if (resolveReplayedApprovals()) boundaryChangedInBatch = true;
      if (meaningfulProgressInBatch) {
        lastStreamProgressAt = Date.now();
      }
      this.notifySessionChange(stage.id, turnSettledInBatch || boundaryChangedInBatch ? { immediate: true } : undefined);
      // 首次回放由下方 initView 统一上报，避免历史轮次的落定造成误报
      if (initialReplayDone && (turnSettledInBatch || (reportedIdle && meaningfulProgressInBatch))) {
        reportIdle(this.sessionSnapshotForRuntime(stage));
      }
      if (turnSettledInBatch) {
        void this.enforceHotProcessLru().catch(() => {});
        notifyDelegationTurnSettled();
        this.followUpHooks?.onRoundSettled(stage.id);
      } else if (modelReceiptInBatch || usageReceiptInBatch) {
        const lastRound = this.sessionSnapshotForRuntime(stage).rounds.at(-1);
        if (lastRound?.state === 'running' && (lastRound.reportedModel || lastRound.inputTokens || lastRound.outputTokens)) {
          const execution = this.childRoundExecution(stage, lastRound, inbox.entries());
          if (execution) this.delegationHooks?.onChildExecution?.(stage.id, execution);
        }
      }
    };
    const notifyDelegationTurnSettled = () => {
      if (record.isDelegationChild) {
        const rotation = this.record(stage)?.rotationNotice;
        if (rotation && !rotation.hadSideEffects) return;
        const settledView = this.sessionSnapshotForRuntime(stage);
        if (settledView.rounds.at(-1)?.state === 'running') return;
        this.delegationHooks?.onChildRoundSettled(stage.id, this.delegationSettlement(stage, settledView));
      } else if (record.collaborationEnabled || this.delegationHooks?.isWaitingForDelegations?.(stage.workItemId)) {
        this.delegationHooks?.onParentRoundSettled(stage.workItemId);
      }
    };
    const finishRotation = (latest: LocalRecord, stopped: StageResult) => {
      const result = this.afterRotationStop(stage, execution, latest, stopped);
      // 仅在原消息确实会重发时延后回传；轮换开关关闭或原消息不可安全重建时仍需结算。
      if (record.isDelegationChild && !result.switchTo) {
        this.delegationHooks?.onChildRoundSettled(stage.id, this.delegationSettlement(stage, this.sessionSnapshotForRuntime(stage), result.needsAttention));
      }
      return result;
    };
    try {
      let lastInboxDirSig = '';
      let lastAckFileSig = '';
      let lastInboxFallbackAt = 0;
      for (;;) {
        if (signal.aborted) {
          if (!isShutdown(signal)) {
            await this.ensureStopped(stage);
            this.cleanupAgyHome(this.dir(stage), stage.id, stage.attempts);
          }
          throw signal.reason ?? new Error('本机会话已中断');
        }
        await readOutput();
        if (!initialReplayDone) {
          initialReplayDone = true;
          // 离线时切档：撤回与停轮已重放完毕，再追平存活子进程和下一轮启动所用的镜像。
          if (record.isDelegationChild && !inbox.closed() && !inbox.exited()) {
            const current = this.record(stage) ?? record;
            const authority = this.delegationHooks?.childAuthority?.(stage.id);
            if (authority?.active && capDelegationPermission(current.childPermissionLimit, authority.permission) !== current.permissionMode) {
              await this.syncChildPermissionMode(stage, authority.permission, 'core');
            }
          }
          if (replayedMeaningfulEventAt > 0) {
            lastStreamProgressAt = replayedMeaningfulEventAt;
          }
          lastInboxDirSig = inbox.inboxDirSig();
          lastAckFileSig = inbox.ackFileSig();
          lastInboxFallbackAt = Date.now();
          lastInboxCount = inbox.countEntries();
          lastAcked = inbox.acked();
          publishChildRequest(lastAcked);
          const initView = this.sessionSnapshotForRuntime(stage);
          prevHasPendingApproval = initView.approvals.some(a => a.status === 'pending');
          prevSessionState = initView.state;
          reportIdle(initView);
        } else {
          const nowMs = Date.now();
          const curInboxDirSig = inbox.inboxDirSig();
          const curAckFileSig = inbox.ackFileSig();
          const fallbackDue = nowMs - lastInboxFallbackAt >= 1_000;
          let inboxChanged = false;
          if (curInboxDirSig !== lastInboxDirSig || fallbackDue) {
            lastInboxDirSig = curInboxDirSig;
            const curInboxCount = inbox.countEntries();
            if (curInboxCount !== lastInboxCount) {
              const prevCount = lastInboxCount;
              lastInboxCount = curInboxCount;
              lastActivityAt = nowMs;
              inboxChanged = true;
              // 仅在新增非 turn/steer 实质输入（如新开轮次 prompt 或回答审批）时重置流静默时钟；
              // 在卡死流上发 turn/steer 催促消息不能把静默计时归零。
              const addedEntries = inbox.entries().slice(prevCount);
              if (addedEntries.some(e => e.method !== 'turn/steer' && e.kind !== 'interrupt')) {
                lastStreamProgressAt = nowMs;
              }
            }
          }
          if (curAckFileSig !== lastAckFileSig || fallbackDue) {
            lastAckFileSig = curAckFileSig;
            const curAcked = inbox.acked();
            if (curAcked !== lastAcked) {
              lastAcked = curAcked;
              publishChildRequest(curAcked);
              inboxChanged = true;
            }
          }
          if (fallbackDue) lastInboxFallbackAt = nowMs;
          if (inboxChanged) {
            this.notifySessionChange(stage.id);
            // 新输入让空闲会话立刻计回名额；忙碌时的输入不会让它变空闲，不必重算快照
            if (reportedIdle) reportIdle(this.sessionSnapshotForRuntime(stage));
          }
        }
        // 上游响应流静默/断连看门狗：运行中且无本机工具在跑、无待审批时，超时自动断开僵死连接并触发重连/重试
        const stallTimeoutMs = resolveStreamStallTimeoutMs(this.options.streamStallTimeoutMs);
        const stallCheckIntervalMs = stallTimeoutMs > 0 ? Math.min(1_000, Math.max(50, Math.floor(stallTimeoutMs / 4))) : 1_000;
        if (initialReplayDone && !record.switchedAt && stallTimeoutMs > 0 && Date.now() - lastStreamStallCheckedAt >= stallCheckIntervalMs) {
          const nowMs = Date.now();
          lastStreamStallCheckedAt = nowMs;
          const curView = this.sessionSnapshotForRuntime(stage);
          const hasPendingApproval = curView.approvals.some(a => a.status === 'pending');
          if ((prevHasPendingApproval && !hasPendingApproval) || (prevSessionState && prevSessionState !== 'running' && curView.state === 'running')) {
            lastStreamProgressAt = nowMs;
          }
          prevHasPendingApproval = hasPendingApproval;
          prevSessionState = curView.state;
          reportIdle(curView);
          const stall = evaluateStreamStall({
            state: curView.state,
            lastRound: curView.rounds.at(-1),
            hasPendingApproval,
            lastProgressAtMs: lastStreamProgressAt,
            nowMs,
            timeoutMs: stallTimeoutMs,
          });
          if (stall.stalled) {
            const latest = this.record(stage) ?? record;
            await this.stopRecord(latest, this.dir(stage));
            this.cleanupAgyHome(this.dir(stage), stage.id, stage.attempts);
            const postStop = this.record(stage) ?? latest;
            const settledView = this.sessionSnapshotForRuntime(stage);
            const at = new Date().toISOString();
            if (postStop.isDelegationChild) {
              const stallError = formatStreamStallError(stall.silenceMs, { isDelegationChild: true });
              const nextRec: LocalRecord = { ...postStop, exitError: stallError, exitAt: at };
              delete nextRec.retireAfterTurn; delete nextRec.retireReason;
              writeJson(join(this.dir(stage), 'local.json'), nextRec);
              this.sessionCache.delete(stage.id);
              const baseSettlement = this.delegationSettlement(stage, settledView, stallError);
              this.delegationHooks?.onChildRoundSettled(stage.id, {
                ...baseSettlement,
                sessionState: 'failed',
                faultKind: 'network',
                error: stallError,
              });
              return { output: settledView.rounds.at(-1)?.conclusion ?? '', needsAttention: stallError };
            }
            const lastRound = settledView.rounds.at(-1);
            const priorReconnects = postStop.streamStallReconnects ?? 0;
            const safeEntry = priorReconnects < DEFAULT_MAIN_STREAM_STALL_AUTO_RETRIES
              ? this.safeRotationInput(stage, lastRound)
              : undefined;
            const reconnectPrompt = safeEntry ? extractReconnectPrompt(safeEntry) : undefined;
            const postSid = postStop.sessionId
              ?? (postStop.engine === 'codex' ? readCodexState(this.dir(stage)).threadId : undefined)
              ?? (followProto === 'acp' ? this.acpState(this.dir(stage), postStop.engine)?.sessionId : undefined)
              ?? (followProto === 'pi-rpc' ? this.piState(this.dir(stage))?.sessionId : undefined);
            const canResumeNative = Boolean(
              postStop.engine === 'codex' ? (postSid && codexSessionFiles(this.codexHome(), postSid).length)
                : postStop.engine === 'claude-code' ? (postSid && this.sessionFileExists(postSid))
                : followProto === 'acp' ? postSid
                : followProto === 'pi-rpc' ? (postStop.piSessionFile && existsSync(postStop.piSessionFile))
                : false,
            );
            if (safeEntry && reconnectPrompt) {
              const stallError = formatStreamStallError(stall.silenceMs, { willAutoReconnect: true });
              const nextRec: LocalRecord = {
                ...postStop,
                ...(postSid ? { sessionId: postSid } : {}),
                streamStallReconnects: priorReconnects + 1,
                exitError: stallError,
                exitAt: at,
              };
              delete nextRec.retireAfterTurn; delete nextRec.retireReason;
              writeJson(join(this.dir(stage), 'local.json'), nextRec);
              this.writePendingWakeupAtomic(stage, {
                streamReconnect: true,
                ...(canResumeNative ? {} : { restartPrompt: true }),
                kind: 'prompt',
                at,
                actor: safeEntry.actor ?? 'admin',
                label: safeEntry.text!,
                promptText: reconnectPrompt.text,
                attachments: this.attachments.deliver(stage.workItemId, safeEntry.attachments ?? []),
                publicAttachments: safeEntry.attachments,
                skills: safeEntry.skills,
                ...(reconnectPrompt.codexSkills ? { codexSkills: reconnectPrompt.codexSkills } : {}),
              }, postStop.controlDir);
              this.sessionCache.delete(stage.id);
              if (canResumeNative) {
                return {
                  output: '',
                  switchTo: {
                    requestId: randomUUID(),
                    agentId: execution.agent.id,
                    actor: 'core',
                    requestedAt: at,
                    streamReconnect: true,
                  },
                };
              }
              return { output: '', interrupted: stallError };
            }
            const stallError = formatStreamStallError(stall.silenceMs, { willAutoReconnect: false });
            const nextRec: LocalRecord = { ...postStop, exitError: stallError, exitAt: at };
            delete nextRec.retireAfterTurn; delete nextRec.retireReason;
            writeJson(join(this.dir(stage), 'local.json'), nextRec);
            this.sessionCache.delete(stage.id);
            return { output: settledView.rounds.at(-1)?.conclusion ?? '', needsAttention: stallError };
          }
        }
        // Claude / agy 待落定的温柔解除动作：等当前轮完全落定后自动送出 /goal clear 或 agy 取消标记指令
        const pendingGoalPath = join(this.dir(stage), 'pending-goal-action.json');
        const pendingGoalAction = initialReplayDone && !inbox.closed()
          ? readJson<PendingGoalActionFile>(pendingGoalPath)
          : undefined;
        if (pendingGoalAction?.action === 'clear') {
          const curView = this.sessionSnapshotForRuntime(stage);
          const curRecord = this.record(stage) ?? record;
          const idleForGoal = curView.state !== 'running'
            && !curView.pendingInputs.length
            && !curView.approvals.some(approval => approval.status === 'pending');
          if (idleForGoal) {
            try { unlinkSync(pendingGoalPath); } catch { /* already consumed */ }
            if (curRecord.engine === 'claude-code') {
              inbox.send(claudeUserLine('/goal clear'), {
                actor: pendingGoalAction.actor,
                kind: 'command',
                commandName: 'goal',
                text: '/goal clear',
              });
              this.sessionCache.delete(stage.id);
              this.notifySessionChange(stage.id, { immediate: true });
            } else if (curRecord.engine === 'agy') {
              const agySid = curRecord.sessionId ?? this.agyState(this.dir(stage))?.sessionId;
              if (agySid) {
                inbox.send(nextSeq => agyPromptLine(nextSeq, agySid, AGY_GOAL_CANCEL_PROMPT), {
                  actor: pendingGoalAction.actor,
                  kind: 'command',
                  commandName: 'goal-cancel',
                  method: 'session/prompt',
                  text: AGY_GOAL_CANCEL_PROMPT,
                });
                this.sessionCache.delete(stage.id);
                this.notifySessionChange(stage.id, { immediate: true });
              }
            }
          }
        }
        // Claude / agy 长时运行温和提醒（单次提醒不中断，0 分钟表示关闭）
        if (initialReplayDone && (record.engine === 'claude-code' || record.engine === 'agy') && Date.now() - lastLongRunCheckedAt >= 5_000) {
          lastLongRunCheckedAt = Date.now();
          const remindMins = this.processSettings().goalLongRunRemindMinutes;
          if (remindMins > 0) {
            const curView = this.sessionSnapshotForRuntime(stage);
            if (curView.goal?.status === 'active' && !curView.goal.longRunRemindedAt) {
              const startedMs = Date.parse(curView.goal.startedAt);
              if (Number.isFinite(startedMs) && Date.now() - startedMs >= remindMins * 60_000) {
                const latest = this.record(stage) ?? record;
                const remindedAt = new Date().toISOString();
                writeJson(join(this.dir(stage), 'local.json'), {
                  ...latest,
                  goal: { ...curView.goal, longRunRemindedAt: remindedAt },
                  goalCleared: false,
                });
                this.sessionCache.delete(stage.id);
                this.notifySessionChange(stage.id, { immediate: true });
              }
            }
          }
        }
        const handoffRequest = readJson<{ mode: LocalEscapeMode; actor: string }>(join(this.dir(stage), 'handoff-request.json'));
        if (handoffRequest && !this.record(stage)?.handedOffAt) {
          const view = this.sessionSnapshotForRuntime(stage);
          const ready = ['question', 'review', 'waiting', 'interrupted'].includes(view.state) && !view.pendingInputs.length
            && !view.approvals.some(approval => approval.status === 'pending');
          if (ready) {
            // Do not publish "elsewhere" until both relay and CLI have been verified dead.
            // A terminal resume must never race a still-running cockpit writer.
            await this.stopRecord(record, this.dir(stage));
            this.cleanupAgyHome(this.dir(stage), stage.id, stage.attempts);
            const stopped = this.record(stage) ?? record;
            const handedOff = { ...stopped, handoffTranscriptStep: this.transcriptStep(stopped), handedOffAt: new Date().toISOString(), handedOffBy: handoffRequest.actor, handoffMode: handoffRequest.mode };
            delete handedOff.parkedAt; delete handedOff.parkedReason; delete handedOff.parkedMessage; delete handedOff.retireAfterTurn; delete handedOff.retireReason;
            writeJson(join(this.dir(stage), 'local.json'), handedOff);
            return { output: view.rounds.at(-1)?.conclusion ?? '', needsAttention: '已交出到终端，可在原 worktree 接着这次会话' };
          }
        }
        // 本会话交接：和交出到终端一样等这一轮结束，确认进程退出后才交给调度器换人，避免两个 CLI 同时写 worktree
        const switchPath = join(this.dir(stage), 'switch-request.json');
        const switchFile = readJson<SessionSwitch & { blocked?: string }>(switchPath);
        const { blocked: switchBlocked, ...switchRequest } = switchFile ?? {} as SessionSwitch & { blocked?: string };
        // switchedAt 只在确认进程退出后写下：停掉进程后、调度器换人前核心重启时，直接按登记的交接换人
        if (switchFile && this.record(stage)?.switchedAt) return { output: this.sessionSnapshotForRuntime(stage).rounds.at(-1)?.conclusion ?? '', switchTo: switchRequest };
        if (switchFile && !this.record(stage)?.handedOffAt && !this.record(stage)?.acceptedAt) {
          const view = this.sessionSnapshotForRuntime(stage);
          let ready = ['question', 'review', 'waiting', 'interrupted'].includes(view.state) && !view.pendingInputs.length
            && !view.approvals.some(approval => approval.status === 'pending');
          // 停进程前再核对 worktree：这一轮里 Agent 可能开始了 rebase 等操作。核对不过就不交接、保留当前 Agent，
          // 把原因写进登记让界面显示；人处理好 worktree 后下一次核对通过即照常交接，也可以取消
          if (ready && switchBlocked && Date.now() - switchWorktreeCheckedAt < SWITCH_WORKTREE_RECHECK_MS) ready = false;
          if (ready) {
            switchWorktreeCheckedAt = Date.now();
            let problem: string | undefined;
            try { this.assertWorktree(record, { purpose: 'switch' }); }
            catch (error) { problem = (error as Error).message; }
            // 取消交接会删掉登记文件，写之前再确认它还是同一条，免得把取消掉的交接写回来
            if (problem !== switchBlocked && readJson<SessionSwitch>(switchPath)?.requestId === switchRequest.requestId) {
              writeJson(switchPath, problem ? { ...switchRequest, blocked: problem } : switchRequest);
              this.sessionCache.delete(stage.id);
              this.notifySessionChange(stage.id, { immediate: true });
            }
            if (problem) ready = false;
          }
          if (ready) {
            await this.stopRecord(record, this.dir(stage));
            this.cleanupAgyHome(this.dir(stage), stage.id, stage.attempts);
            const stopped = this.record(stage) ?? record;
            const switched: LocalRecord = { ...stopped, ...(stopped.agentId ?? stage.agentId ? { agentId: stopped.agentId ?? stage.agentId } : {}), switchedAt: new Date().toISOString() };
            delete switched.parkedAt; delete switched.parkedReason; delete switched.parkedMessage; delete switched.retireAfterTurn; delete switched.retireReason;
            writeJson(join(this.dir(stage), 'local.json'), switched);
            this.sessionCache.delete(stage.id);
            return { output: view.rounds.at(-1)?.conclusion ?? '', switchTo: switchRequest };
          }
        }
        if (record.engine === 'agy') {
          const latestForWakeup = this.record(stage);
          if (initialReplayDone && latestForWakeup && (latestForWakeup.lastResultOffset ?? 0) > 0 && processedOffset > (latestForWakeup.lastResultOffset ?? 0)) {
            const agySid = latestForWakeup.sessionId ?? this.agyState(this.dir(stage))?.sessionId;
            const transcriptVersion = agySid ? fileVersion(agyTranscriptPath(this.agyHome(), agySid)) : undefined;
            if (processedOffset !== lastWakeupCheckedOffset || transcriptVersion !== lastWakeupCheckedTranscript) {
              lastWakeupCheckedOffset = processedOffset;
              lastWakeupCheckedTranscript = transcriptVersion;
              // 仅在真正重开了 post-end_turn 唤醒轮次时检查落定与刷新快照，避免 /compact、usage_update 或重试提示篡改历史快照
              if (this.hasOpenAgyWakeup(stage, latestForWakeup)) {
                const view = this.sessionSnapshotForRuntime(stage);
                if (['review', 'question', 'waiting', 'interrupted'].includes(view.state) && !view.pendingInputs.length) {
                  if (existsSync(latestForWakeup.worktree) && this.ledger(this.dir(stage))?.rounds.length) {
                    try { snapshots.refreshLastRound(this.dir(stage), latestForWakeup.worktree, processedOffset); } catch { /* best-effort wakeup snapshot refresh */ }
                  }
                  const freshRecord = this.record(stage) ?? latestForWakeup;
                  const agySessionId = this.agyState(this.dir(stage))?.sessionId;
                  writeJson(join(this.dir(stage), 'local.json'), {
                    ...freshRecord,
                    ...(agySessionId ? { sessionId: agySessionId } : {}),
                    lastResultOffset: processedOffset,
                    lastTurnEndedAt: new Date().toISOString(),
                  });
                  this.sessionCache.delete(stage.id);
                  lastActivityAt = Date.now();
                  this.notifySessionChange(stage.id, { immediate: true });
                  notifyDelegationTurnSettled();
                  this.followUpHooks?.onRoundSettled(stage.id);
                }
              }
            }
          }
        }
        const idleCheck = await this.maybeParkIdle(stage, record, inbox, lastActivityAt, activeRun);
        lastActivityAt = idleCheck.lastActivityAt;
        if (idleCheck.result) {
          const parked = this.record(stage);
          if (parked?.acceptedAt && !idleCheck.result.needsAttention) {
            await this.unloadAfterAccept(execution.workItem, stage, execution.project);
          }
          if (parked?.parkedAt && parked.rotationNotice) return finishRotation(parked, idleCheck.result);
          return idleCheck.result;
        }
        // P0-3 防崩溃挂死：若重启前已落盘 acceptedAt 但处于 400ms clearSeq 窗口内未写 inbox/close，超过 500ms 后自动补发关闭
        const latestRecForClose = this.record(stage);
        if (latestRecForClose?.acceptedAt && !inbox.closed()) {
          const acceptedMs = Date.parse(latestRecForClose.acceptedAt);
          if (!Number.isFinite(acceptedMs) || Date.now() - acceptedMs >= 500) {
            try { inbox.close(); } catch { /* ignore */ }
          }
        }
        const state = readJson<{ exitedAt?: string; exitCode?: number; error?: string }>(join(this.dir(stage), 'receipts', 'state.json'));
        if (state?.exitedAt) {
          await readOutput();
          this.cleanupAgyHome(this.dir(stage), stage.id, stage.attempts);
          const view = this.sessionSnapshotForRuntime(stage);
          if (this.record(stage)?.acceptedAt && state.exitCode === 0) {
            const output = view.rounds.at(-1)?.conclusion ?? '';
            await this.unloadAfterAccept(execution.workItem, stage, execution.project);
            return { output };
          }
          if (this.record(stage)?.handedOffAt) return { output: view.rounds.at(-1)?.conclusion ?? '', needsAttention: '已交出会话，可在原 worktree 接着继续' };
          const exitReason = state.error ?? codexDriver?.fatal() ?? agyDriver?.fatal() ?? piDriver?.fatal() ?? `本机会话已中断（退出码 ${state.exitCode ?? '未知'}）`;
          const latest = this.record(stage) ?? record;
          if (latest.crossAccountResume && !latest.switchedAt && this.nativeLoadRefused(latest, inbox, codexDriver, agyDriver, logPath, stage)) {
            await this.stopRecord(latest, this.dir(stage));
            const request: SessionSwitch = { requestId: randomUUID(), requestedAt: new Date().toISOString(), agentId: execution.agent.id,
              actor: 'core', fresh: true, accountContinuation: latest.accountId,
              note: latest.resumeInput?.label ?? '请根据原对话摘要继续，先核对已有工作。', attachments: latest.resumeInput?.publicAttachments };
            writeJson(join(this.dir(stage), 'switch-request.json'), request);
            writeJson(join(this.dir(stage), 'local.json'), { ...latest, switchedAt: request.requestedAt });
            return { output: '', switchTo: request };
          }
          const safeExitError = publicSessionError(exitReason);
          if (latest.rotationNotice) {
            await this.stopRecord(latest, this.dir(stage));
            return finishRotation(latest, { output: '', needsAttention: safeExitError });
          }
          // 已收到本轮具体的拒绝回执时，后续的泛化退出文案不能再次修改账号状态。
          const terminalFault = view.rounds.at(-1)?.error;
          if (isSessionModelEngine(record.engine) && (!terminalFault || terminalFault.kind === 'process_fatal')) {
            this.options.modelCatalog?.recordRuntimeAlert(record.engine, exitReason);
            if (latest.accountId) {
              this.options.accountPool?.recordRuntimeFailure(record.engine, latest.accountId, exitReason);
            }
          }
          if (latest.exitError !== safeExitError) {
            writeJson(join(this.dir(stage), 'local.json'), { ...latest, exitError: safeExitError, exitAt: new Date().toISOString() });
            this.sessionCache.delete(stage.id);
          }
          if (record.isDelegationChild) {
            this.delegationHooks?.onChildRoundSettled(stage.id, this.delegationSettlement(stage, view, exitReason));
          }
          return { output: view.rounds.at(-1)?.conclusion ?? '', needsAttention: safeExitError };
        }
        const processes = this.processStates(record, this.dir(stage), { allowCached: true });
        const receiptPath = join(this.dir(stage), 'receipts', 'state.json');
        // When relay or CLI is mid-exit (e.g. exiting between kill(0) and ps, or
        // relay finishing cli.on('close') before publishing state.json), wait for
        // the authoritative exit receipt or retry ps before failing the run.
        if (processes.relay === 'unknown' || processes.cli === 'unknown') {
          if (readJson<{ exitedAt?: string }>(receiptPath)?.exitedAt) continue;
          if (await this.waitForExitReceipt(this.dir(stage))) continue;
          const retried = this.processStates(record, this.dir(stage));
          if (retried.relay !== 'unknown' && retried.cli !== 'unknown') continue;
          const unknownMsg = '无法核实 relay / Agent 进程身份；请先检查运行状态，避免同一会话双写';
          if (record.isDelegationChild) {
            this.delegationHooks?.onChildRoundSettled(stage.id, { sessionState: 'failed', error: unknownMsg });
          }
          return { output: this.sessionSnapshotForRuntime(stage).rounds.at(-1)?.conclusion ?? '', needsAttention: unknownMsg };
        }
        if (processes.relay === 'dead' || processes.cli === 'dead') {
          // PID inspection can take long enough for the relay to publish its final
          // receipt after the read above. Recheck before classifying a clean exit
          // as interruption (and again after stopping a surviving process).
          if (readJson<{ exitedAt?: string }>(receiptPath)?.exitedAt) continue;
          if (processes.relay === 'alive' || processes.cli === 'alive' || processes.cli === 'starting') await this.stopRecord(record, this.dir(stage));
          if (readJson<{ exitedAt?: string }>(receiptPath)?.exitedAt) continue;
          if (await this.waitForExitReceipt(this.dir(stage))) continue;
          this.cleanupAgyHome(this.dir(stage), stage.id, stage.attempts);
          const deadMsg = '本机会话进程已中断，原 worktree 与会话记录已保留';
          if (record.isDelegationChild) {
            this.delegationHooks?.onChildRoundSettled(stage.id, { sessionState: 'failed', error: deadMsg });
          }
          return { output: this.sessionSnapshotForRuntime(stage).rounds.at(-1)?.conclusion ?? '', needsAttention: deadMsg };
        }
        if (record.engine === 'agy' && Date.now() - lastSubagentCheckAt >= 1_000) {
          lastSubagentCheckAt = Date.now();
          const trackedPaths = this.activeSubagentLogPaths.get(stage.id);
          if (trackedPaths?.length) {
            const sig = trackedPaths.map(p => `${p}:${fileVersion(p) ?? '-'}`).join('|');
            if (sig !== lastSubagentSig) {
              lastSubagentSig = sig;
              lastActivityAt = Date.now();
              execution.onActivity?.();
              this.notifySessionChange(stage.id);
            }
          }
        }
        await waitTick(this.sessionListeners.has(stage.id) ? 50 : 100);
      }
    } finally {
      this.delegationHooks?.detachParentSession?.(stage.id, stage.attempts);
      this.notifySessionChange(stage.id, { immediate: true });
      signal.removeEventListener('abort', wake);
      this.activeRuns.delete(runKey);
      this.pendingRetireKeys.delete(runKey);
      resolveParked();
    }
  }

  /**
   * 侧栏轻量摘要视图：不回放日志、不读工具输出、不触发 git status，仅读取缓存命中或 local.json 元数据。
   * 供驾驶舱首页未选中会话、已归档分页列表及项目计数使用，避免首页成本随历史会话总量线性增长。
   */
  sessionSidebarSummary(
    stage: StageTask,
    initialPermissionMode: CockpitPermissionMode = 'auto',
    initialModel = 'default',
    initialEffort = 'default',
    workspaceMeta?: { mode?: SessionWorkspaceMode; baseRef?: string; pinned?: boolean; projectWorkspaceDir?: string; projectBaseRef?: string },
    initialServiceTier = 'default',
  ): LocalCockpitSession {
    const normalizedInitialModel = normalizeRequestedModel(initialModel);
    const normalizedInitialEffort = normalizeRequestedEffort(initialEffort);
    const normalizedInitialServiceTier = normalizeRequestedServiceTier(initialServiceTier);
    if (!stage.attempts) {
      const mode: SessionWorkspaceMode = workspaceMeta?.mode ?? 'worktree';
      return {
        stageId: stage.id,
        attempt: 0,
        state: 'running',
        rounds: [],
        pendingInputs: [],
        workspace: {
          mode,
          isGitRepo: true,
          ...(mode === 'worktree' ? { state: 'mounted' as const } : {}),
          ...(workspaceMeta?.baseRef ? { baseRef: workspaceMeta.baseRef } : {}),
          ...(workspaceMeta?.pinned ? { pinned: true } : {}),
        },
        permissionMode: coerceStoredPermissionMode(initialPermissionMode),
        model: { requested: normalizedInitialModel, switchable: false },
        effort: { requested: normalizedInitialEffort, switchable: false },
        serviceTier: { requested: normalizedInitialServiceTier, switchable: false },
        canAccept: false,
        approvals: [],
        handoffReady: { available: false, reason: '尚无可转交的完成轮次' },
        summaryOnly: true,
      };
    }

    // 只验影响状态的阶段字段；续租无需读文件，切换参数也只重算轻量投影，并补齐零 I/O 的实时排队信息。
    const cached = this.sessionCache.peek(stage);
    if (cached) {
      const queue = this.followUpHooks?.snapshot(stage.id);
      return {
        ...this.sessionProjection(stage, cached, initialPermissionMode, initialModel, initialEffort, workspaceMeta, initialServiceTier, true),
        ...(queue?.queuedInputs.length ? { queuedInputs: queue.queuedInputs } : {}),
        ...(queue?.queuePausedReason ? { queuePausedReason: queue.queuePausedReason } : {}),
        rounds: [],
        systemEvents: undefined,
        summaryOnly: true,
      };
    }

    const record = this.record(stage);
    const handedOff = Boolean(record?.handedOffAt);
    const externalCodex = !handedOff && !record?.acceptedAt && stage.status !== 'completed' && record?.engine === 'codex'
      ? this.codexExternalLockStateForView(stage, record)
      : { held: false };
    const externallyHeld = externalCodex.held;
    const elsewhere = handedOff || externallyHeld;
    const parked = !externallyHeld && this.isParkedRecord(stage, record);
    const waking = stage.status === 'ready' && (Boolean(stage.resumeRequest) || stage.attempts > 0);
    const dir = record?.controlDir ?? this.dir(stage);
    let approvals: ApprovalView[] = [];
    if (stage.status === 'claimed' && !record?.acceptedAt && !elsewhere && existsSync(join(dir, 'approvals'))) {
      try {
        approvals = this.approvals(new AttemptInbox(dir, { readOnly: true }));
      } catch { approvals = []; }
    }
    const hasPendingApproval = approvals.some(a => a.status === 'pending');
    const isGitRepo = record?.isGitRepo !== false;
    const effectiveMode: SessionWorkspaceMode = record?.workspaceMode ?? workspaceMeta?.mode ?? 'worktree';
    const worktreeState: WorktreeLifecycleState | undefined = effectiveMode === 'worktree'
      ? (record?.worktreeState ?? (record?.worktree && !existsSync(record.worktree) ? 'unloaded' : 'mounted'))
      : undefined;
    const workspace: LocalSessionWorkspace = {
      mode: effectiveMode,
      isGitRepo,
      ...(worktreeState ? { state: worktreeState } : {}),
      ...(record?.branch ? { branch: record.branch } : {}),
      ...(record?.userBranch ? { userBranch: record.userBranch } : {}),
      ...(workspaceMeta?.baseRef ? { baseRef: workspaceMeta.baseRef } : {}),
      ...(workspaceMeta?.pinned ? { pinned: true } : {}),
      ...(worktreeState === 'unloaded' && record?.unloadedAt ? { unloadedAt: record.unloadedAt } : {}),
      ...(worktreeState === 'unloaded' && record?.unloadReason ? { unloadReason: record.unloadReason } : {}),
      ...(record?.archiveRef ? { hasArchivedSnapshot: true } : {}),
      ...(record?.archiveDirty !== undefined ? { archiveDirty: record.archiveDirty } : {}),
      ...(record?.archiveUnmergedCommits !== undefined ? { archiveUnmergedCommits: record.archiveUnmergedCommits } : {}),
      ...(record?.appliedAt ? { appliedAt: record.appliedAt } : {}),
      ...(record?.appliedToHead ? { appliedToHead: record.appliedToHead } : {}),
      ...(record?.hookError ? { hookError: record.hookError } : {}),
    };
    const state: SessionState = stage.status === 'completed' || record?.acceptedAt
      ? 'accepted'
      : elsewhere
        ? 'elsewhere'
        : waking
          ? 'running'
          : parked
            ? 'waiting'
            : stage.status === 'needs_attention' || stage.status === 'failed'
              ? 'interrupted'
              : hasPendingApproval
                ? 'question'
                : record?.lastTurnEndedAt && !this.isControlDirActive(dir)
                  ? 'waiting'
                  : 'running';
    const goal = record && !record.goalCleared && record.goal ? cloneSessionGoalState(record.goal) : undefined;
    return {
      stageId: stage.id,
      attempt: stage.attempts,
      state,
      rounds: [],
      pendingInputs: [],
      ...(goal ? { goal } : {}),
      ...(record?.sessionId ? { sessionId: record.sessionId } : {}),
      ...(record?.worktree ? sessionDirectories(record) : {}),
      ...(record?.branch ? { branch: record.branch } : {}),
      workspace,
      ...(record?.resumedFrom !== undefined ? { resumedFrom: record.resumedFrom } : {}),
      ...(handedOff && record
        ? { handoff: { at: record.handedOffAt!, mode: record.handoffMode ?? 'now', command: record.handoffCommand ?? '', source: 'escape' as const } }
        : externallyHeld && record
          ? { handoff: { at: externalCodex.lockMtimeIso ?? record.parkedAt ?? record.lastTurnEndedAt ?? record.startedAt, mode: 'now' as const, command: this.handoffCommand(record), source: 'external' as const } }
          : {}),
      permissionMode: coerceStoredPermissionMode(record?.permissionMode ?? initialPermissionMode),
      model: {
        requested: normalizeRequestedModel(record?.requestedModel ?? normalizedInitialModel),
        ...(record?.runtimeModel ? { value: record.runtimeModel } : {}),
        switchable: false,
      },
      effort: {
        requested: normalizeRequestedEffort(record?.requestedEffort ?? normalizedInitialEffort),
        ...(record?.runtimeEffort ? { value: record.runtimeEffort } : {}),
        switchable: false,
      },
      serviceTier: {
        requested: normalizeRequestedServiceTier(record?.requestedServiceTier ?? normalizedInitialServiceTier),
        ...(record?.runtimeServiceTier ? { value: record.runtimeServiceTier } : {}),
        switchable: false,
      },
      ...(record?.lastTurnEndedAt ? { waitingSince: record.lastTurnEndedAt } : {}),
      ...(parked && record?.parkedAt ? { hibernated: { at: record.parkedAt, reason: record.parkedReason ?? 'idle', ...(record.parkedMessage ? { message: record.parkedMessage } : {}) } } : {}),
      ...(record?.retireAfterTurn ? { retireAfterTurn: true, ...(record.retireReason ? { retireReason: record.retireReason } : {}) } : {}),
      canAccept: false,
      approvals,
      handoffReady: { available: false, reason: '打开会话后加载完整快照状态' },
      summaryOnly: true,
    };
  }

  private sessionBase(stage: StageTask, retain = true) {
    const chain = this.sessionChain(stage);
    const baseSignature = this.sessionBaseSignature(stage, chain);
    return this.sessionCache.resolve(stage, baseSignature, () => this.sessionUncached(stage, chain), retain);
  }

  /** 内部只读轮次、状态、审批与目标。复用不含队列/Git 覆盖层的投影，不能把 HTTP 首轮占位当成真实执行。 */
  sessionSnapshotForRuntime(stage: StageTask, options?: { retain?: boolean }): LocalCockpitSession {
    if (!stage.attempts) return this.session(stage);
    const entry = this.sessionBase(stage, options?.retain);
    if (entry.latest && !entry.base.initialSource && !entry.latest.fault) return entry.latest;
    return this.sessionProjection(stage, entry, 'auto', 'default', 'default', undefined, 'default', true);
  }

  session(
    stage: StageTask,
    initialPermissionMode: CockpitPermissionMode = 'auto',
    initialModel = 'default',
    initialEffort = 'default',
    workspaceMeta?: SessionWorkspaceViewMeta,
    initialServiceTier = 'default',
  ): LocalCockpitSession {
    if (!stage.attempts) {
      const { summaryOnly: _summary, ...empty } = this.sessionSidebarSummary(stage, initialPermissionMode, initialModel, initialEffort, workspaceMeta, initialServiceTier);
      return empty;
    }
    const entry = this.sessionBase(stage);
    const view = this.sessionProjection(stage, entry, initialPermissionMode, initialModel, initialEffort, workspaceMeta, initialServiceTier);
    return this.attachLiveOverlays(stage, entry.base.record, workspaceMeta, view);
  }

  private attachLiveOverlays(stage: StageTask, record: LocalRecord | undefined, workspaceMeta: SessionWorkspaceViewMeta | undefined, view: LocalCockpitSession): LocalCockpitSession {
    const queue = this.followUpHooks?.snapshot(stage.id);
    const changeStatus = workspaceMeta?.includeChangeStatus ? this.cachedWorktreeChangeStatus(stage, record, workspaceMeta) : undefined;
    if (!queue?.queuedInputs.length && !queue?.queuePausedReason && !changeStatus) return view;
    return {
      ...view,
      ...(queue?.queuedInputs.length ? { queuedInputs: queue.queuedInputs } : {}),
      ...(queue?.queuePausedReason ? { queuePausedReason: queue.queuePausedReason } : {}),
      ...(changeStatus && view.workspace ? { workspace: { ...view.workspace, changeStatus } } : {}),
    };
  }

  private resolveGitMetaDir(dir: string): { gitDir: string; commonDir: string } | undefined {
    const dotGit = join(dir, '.git');
    try {
      const info = statSync(dotGit);
      let gitDir: string | undefined;
      if (info.isDirectory()) {
        gitDir = dotGit;
      } else if (info.isFile()) {
        const text = readFileSync(dotGit, 'utf8').trim();
        const match = /^gitdir:\s*(.+)$/i.exec(text);
        if (match?.[1]) {
          const target = match[1].trim();
          gitDir = isAbsolute(target) ? target : resolve(dir, target);
        }
      }
      if (!gitDir) return undefined;
      let commonDir = gitDir;
      try {
        const commondirText = readFileSync(join(gitDir, 'commondir'), 'utf8').trim();
        if (commondirText) {
          commonDir = isAbsolute(commondirText) ? commondirText : resolve(gitDir, commondirText);
        }
      } catch { /* normal repo without commondir file */ }
      return { gitDir, commonDir };
    } catch { /* ignore */ }
    return undefined;
  }

  private gitHeadVersion(meta: { gitDir: string; commonDir: string } | undefined, archiveRef?: string, userBranch?: string): string {
    if (!meta) return '-';
    const { gitDir, commonDir } = meta;
    const headPath = join(gitDir, 'HEAD');
    let symRef = '';
    try {
      const headText = readFileSync(headPath, 'utf8').trim();
      const match = /^ref:\s*(.+)$/.exec(headText);
      if (match?.[1]) symRef = match[1].trim();
    } catch { /* ignore */ }
    return [
      fileVersion(headPath) ?? '-',
      symRef ? `${symRef}:${fileVersion(join(commonDir, symRef)) ?? fileVersion(join(gitDir, symRef)) ?? '-'}` : '-',
      fileVersion(join(commonDir, 'packed-refs')) ?? '-',
      archiveRef ? (fileVersion(join(commonDir, archiveRef)) ?? '-') : '-',
      userBranch ? (fileVersion(join(commonDir, 'refs', 'heads', userBranch)) ?? '-') : '-',
    ].join('|');
  }

  private cachedWorktreeChangeStatus(
    stage: StageTask,
    record: LocalRecord | undefined,
    workspaceMeta?: { mode?: SessionWorkspaceMode; baseRef?: string; pinned?: boolean; projectWorkspaceDir?: string; projectBaseRef?: string; includeChangeStatus?: boolean },
  ): WorktreeChangeStatus | undefined {
    if (!record || !workspaceMeta?.includeChangeStatus) return undefined;
    const effectiveMode: SessionWorkspaceMode = record.workspaceMode ?? workspaceMeta?.mode ?? 'worktree';
    if (effectiveMode !== 'worktree' || record.isGitRepo === false) return undefined;
    const projectWorkspaceDir = workspaceMeta?.projectWorkspaceDir ?? record.projectWorkspaceDir;
    if (!projectWorkspaceDir || !existsSync(projectWorkspaceDir)) return undefined;

    const mounted = Boolean(record.worktree && record.worktreeState !== 'unloaded' && existsSync(record.worktree));
    const mainGitMeta = this.resolveGitMetaDir(projectWorkspaceDir);
    const wtGitMeta = mounted ? this.resolveGitMetaDir(record.worktree) : undefined;
    const archiveRef = record.archiveRef ?? this.worktrees.archiveRefName(stage.workItemId);
    const versionKey = [
      stage.attempts,
      mounted ? '1' : '0',
      fileVersion(join(record.controlDir, 'local.json')) ?? '-',
      this.gitHeadVersion(mainGitMeta, archiveRef, record.userBranch),
      mounted && wtGitMeta ? `${fileVersion(join(wtGitMeta.gitDir, 'HEAD')) ?? '-'}|${fileVersion(join(wtGitMeta.gitDir, 'index')) ?? '-'}` : '-',
      workspaceMeta?.projectBaseRef ?? '',
    ].join('#');

    const now = Date.now();
    const cached = this.changeStatusCache.get(stage.id);
    const ttlMs = mounted ? 10_000 : 60_000;
    if (cached && cached.key === versionKey && now - cached.checkedAt < ttlMs) {
      // 刷新 LRU 顺序，避免热点会话被提前驱逐
      this.changeStatusCache.delete(stage.id);
      this.changeStatusCache.set(stage.id, cached);
      return cached.value;
    }

    let value: WorktreeChangeStatus | undefined;
    try {
      value = this.worktrees.inspectChangeStatus({
        workItem: { id: stage.workItemId, workspaceMode: effectiveMode },
        project: { workspaceDir: projectWorkspaceDir, baseRef: workspaceMeta?.projectBaseRef ?? 'HEAD' },
        record,
        controlDir: record.controlDir,
      });
    } catch {
      value = undefined;
    }
    this.changeStatusCache.delete(stage.id);
    this.changeStatusCache.set(stage.id, { key: versionKey, value, checkedAt: now });
    if (this.changeStatusCache.size > 200) {
      this.changeStatusCache.delete(this.changeStatusCache.keys().next().value!);
    }
    return value;
  }

  /** 把运行态探测到的模型选项与 modelCatalog 合并，确保 supportedEfforts / defaultEffort / serviceTiers 不被剥离 */
  private enrichRuntimeModelOptions(engine: string, options?: readonly SessionModelOption[]): SessionModelOption[] | undefined {
    if (!options?.length) return undefined;
    const catalogOptions = this.options.modelCatalog?.catalogForAgent({ engine })?.options ?? [];
    if (!catalogOptions.length) return [...options];
    const byValue = new Map(catalogOptions.map(opt => [opt.value, opt]));
    return options.map(opt => {
      const meta = byValue.get(opt.value);
      if (!meta) return opt;
      const supportedEfforts = opt.supportedEfforts?.length ? opt.supportedEfforts : meta.supportedEfforts;
      const defaultEffort = opt.defaultEffort ?? meta.defaultEffort;
      const serviceTiers = opt.serviceTiers?.length ? opt.serviceTiers : meta.serviceTiers;
      const defaultServiceTier = opt.defaultServiceTier ?? meta.defaultServiceTier;
      if (
        supportedEfforts === opt.supportedEfforts
        && defaultEffort === opt.defaultEffort
        && serviceTiers === opt.serviceTiers
        && defaultServiceTier === opt.defaultServiceTier
      ) {
        return opt;
      }
      return {
        ...opt,
        ...(supportedEfforts?.length ? { supportedEfforts, ...(defaultEffort ? { defaultEffort } : {}) } : {}),
        ...(serviceTiers?.length ? { serviceTiers } : {}),
        ...(defaultServiceTier ? { defaultServiceTier } : {}),
      };
    });
  }

  private resolveServiceTierMeta(
    engine: string,
    effectiveModel: string | undefined,
    runtimeOptions?: readonly SessionModelOption[],
  ): { supported?: SessionServiceTierOption[]; defaultServiceTier?: string; knownModel: boolean } {
    if (engine === 'agy') return { knownModel: true };
    const target = normalizeRequestedModel(effectiveModel);
    const catalogOptions = this.options.modelCatalog?.catalogForAgent({ engine })?.options ?? [];
    const matchOption = (list?: readonly SessionModelOption[]) => {
      if (!list?.length) return undefined;
      return list.find(opt => opt.value === target)
        ?? (target === 'default' ? list.find(opt => opt.value === 'default') : undefined);
    };
    const fromRuntime = matchOption(runtimeOptions);
    const fromCatalog = matchOption(catalogOptions);
    const knownModel = Boolean(fromRuntime || fromCatalog);
    const supported = fromRuntime?.serviceTiers?.length
      ? fromRuntime.serviceTiers
      : fromCatalog?.serviceTiers?.length
        ? fromCatalog.serviceTiers
        : undefined;
    const defaultServiceTier = fromRuntime?.defaultServiceTier ?? fromCatalog?.defaultServiceTier;
    return {
      ...(supported?.length ? { supported } : {}),
      ...(defaultServiceTier ? { defaultServiceTier } : {}),
      knownModel,
    };
  }

  private resolveEffortMeta(
    engine: string,
    effectiveModel: string | undefined,
    runtimeOptions?: readonly SessionModelOption[],
    agyEfforts?: readonly string[],
    opts?: { agyEffortsModel?: string; modelPending?: boolean },
  ): { supported?: string[]; defaultEffort?: string } {
    const target = normalizeRequestedModel(effectiveModel);
    const catalogOptions = this.options.modelCatalog?.catalogForAgent({ engine })?.options ?? [];
    const matchOption = (list?: readonly SessionModelOption[]) => {
      if (!list?.length) return undefined;
      return list.find(opt => opt.value === target)
        ?? (target === 'default' ? list.find(opt => opt.value === 'default') : undefined);
    };
    const fromRuntime = matchOption(runtimeOptions);
    const fromCatalog = matchOption(catalogOptions);
    let supported = fromRuntime?.supportedEfforts?.length
      ? fromRuntime.supportedEfforts
      : fromCatalog?.supportedEfforts?.length
        ? fromCatalog.supportedEfforts
        : undefined;
    const effortProto = this.protocolFor(engine);
    const agyMatchesTarget = (effortProto === 'acp' || effortProto === 'pi-rpc')
      && !opts?.modelPending
      && (!opts?.agyEffortsModel || target === 'default' || opts.agyEffortsModel === target);
    if (agyMatchesTarget) {
      if (agyEfforts?.length) {
        supported = [...agyEfforts];
      } else if (opts?.agyEffortsModel && target !== 'default' && opts.agyEffortsModel === target) {
        // ACP 已确认当前目标模型不含 thought_level（固定推理），不再回落旧目录档位
        supported = undefined;
      }
    }
    const defaultEffort = fromRuntime?.defaultEffort
      ?? fromCatalog?.defaultEffort
      ?? (supported?.includes('high') ? 'high' : supported?.includes('medium') ? 'medium' : supported?.[0]);
    return {
      ...(supported?.length ? { supported } : {}),
      ...(defaultEffort ? { defaultEffort } : {}),
    };
  }

  private readAgyTranscriptEntry(sessionId?: string): {
    version: string;
    text: string;
    turnMetrics?: AgyTranscriptTurnMetrics[];
    contextUsage?: SessionContextUsage | null;
  } | undefined {
    if (!sessionId) return undefined;
    const filePath = agyTranscriptPath(this.agyHome(), sessionId);
    const version = fileVersion(filePath);
    if (!version) return undefined;
    const cached = this.agyTranscriptTailCache.get(filePath);
    if (cached?.version === version) {
      this.agyTranscriptTailCache.delete(filePath);
      this.agyTranscriptTailCache.set(filePath, cached);
      return cached;
    }
    const loaded = readBoundedTranscriptTailSync(filePath);
    if (!loaded) return undefined;
    const entry: { version: string; text: string; turnMetrics?: AgyTranscriptTurnMetrics[]; contextUsage?: SessionContextUsage | null } = {
      version,
      text: loaded.text,
    };
    if (fileVersion(filePath) !== version) return entry; // 读取时文件变化，下次必须重取
    this.agyTranscriptTailCache.delete(filePath);
    this.agyTranscriptTailCache.set(filePath, entry);
    if (this.agyTranscriptTailCache.size > 40) {
      this.agyTranscriptTailCache.delete(this.agyTranscriptTailCache.keys().next().value!);
    }
    return entry;
  }

  private resolveAgyTranscriptFile(sessionId: string | undefined, record: LocalRecord): string | undefined {
    if (!sessionId) return undefined;
    const primary = agyTranscriptPath(this.agyHome(), sessionId);
    if (existsSync(primary)) return primary;
    for (const root of this.agyAllowedBrainRoots(record)) {
      const full = join(root, sessionId, '.system_generated', 'logs', 'transcript_full.jsonl');
      if (existsSync(full)) return full;
      const compact = join(root, sessionId, '.system_generated', 'logs', 'transcript.jsonl');
      if (existsSync(compact)) return compact;
    }
    return undefined;
  }

  private readAgyNativeSubagents(
    sessionId: string | undefined,
    record: LocalRecord,
    rounds: readonly SessionRound[],
    sessionRunning: boolean,
  ): AgyNativeSubagentsResult {
    const allowedBrainRoots = this.agyAllowedBrainRoots(record);
    const filePath = this.resolveAgyTranscriptFile(sessionId, record);
    if (!filePath) {
      return extractAgyNativeSubagents({ rounds, allowedBrainRoots, sessionRunning });
    }
    let stat;
    try {
      stat = statSync(filePath);
    } catch {
      return extractAgyNativeSubagents({ rounds, allowedBrainRoots, sessionRunning });
    }
    if (!stat.isFile()) {
      return extractAgyNativeSubagents({ rounds, allowedBrainRoots, sessionRunning });
    }
    let entry = this.agySubagentTrackerCache.get(filePath);
    if (!entry || entry.ino !== stat.ino || stat.size < entry.offset) {
      entry = {
        ino: stat.ino,
        offset: 0,
        checkedSize: -1,
        checkedMtimeMs: -1,
        tracker: new AgyNativeSubagentTracker(),
      };
    }
    this.agySubagentTrackerCache.delete(filePath);
    this.agySubagentTrackerCache.set(filePath, entry);
    if (this.agySubagentTrackerCache.size > 40) {
      this.agySubagentTrackerCache.delete(this.agySubagentTrackerCache.keys().next().value!);
    }

    if (stat.size !== entry.checkedSize || stat.mtimeMs !== entry.checkedMtimeMs) {
      const CHUNK_BYTES = 256 * 1024;
      const MAX_SINGLE_LINE_BYTES = 8 * 1024 * 1024;
      const fd = openSync(filePath, 'r');
      try {
        let cursor = entry.offset;
        let pendingChunks: Buffer[] = [];
        let pendingBytes = 0;
        while (cursor < stat.size) {
          const toRead = Math.min(CHUNK_BYTES, stat.size - cursor);
          const buf = Buffer.alloc(toRead);
          const bytesRead = readSync(fd, buf, 0, toRead, cursor);
          if (bytesRead <= 0) break;
          const slice = bytesRead === toRead ? buf : buf.subarray(0, bytesRead);
          const lastNl = slice.lastIndexOf(0x0a);
          if (lastNl >= 0) {
            const committedPart = slice.subarray(0, lastNl + 1);
            const combined = pendingChunks.length ? Buffer.concat([...pendingChunks, committedPart]) : committedPart;
            pendingChunks = [];
            pendingBytes = 0;
            const lines = combined.toString('utf8').split('\n');
            if (lines.length && lines[lines.length - 1] === '') lines.pop();
            if (entry.eofLineFed !== undefined && lines.length && lines[0] === entry.eofLineFed) {
              lines.shift();
              entry.eofLineFed = undefined;
            }
            if (lines.length) entry.tracker.feedLines(lines);
            entry.offset = cursor + lastNl + 1;
            const tailPart = slice.subarray(lastNl + 1);
            if (tailPart.length) {
              pendingChunks.push(Buffer.from(tailPart));
              pendingBytes = tailPart.length;
            }
          } else {
            pendingBytes += slice.length;
            if (pendingBytes <= MAX_SINGLE_LINE_BYTES) {
              pendingChunks.push(Buffer.from(slice));
            } else {
              // 极长单行超过上限时丢弃缓冲，避免 OOM，等待下一个换行恢复
              pendingChunks = [];
            }
          }
          cursor += bytesRead;
        }
        // 文件末尾未以 \n 结尾但已是完整 JSON 行时（常见于单测或末行尚未换行），仅喂入一次不重复
        if (pendingChunks.length && pendingBytes <= MAX_SINGLE_LINE_BYTES) {
          const rawTail = Buffer.concat(pendingChunks).toString('utf8');
          const trimmed = rawTail.trim();
          if (trimmed.startsWith('{') && trimmed.endsWith('}') && rawTail !== entry.eofLineFed) {
            try {
              JSON.parse(trimmed);
              entry.tracker.feedLines([rawTail]);
              entry.eofLineFed = rawTail;
            } catch { /* partial line still being written */ }
          }
        }
      } finally {
        closeSync(fd);
      }
      entry.checkedSize = stat.size;
      entry.checkedMtimeMs = stat.mtimeMs;
    }

    return entry.tracker.snapshot({ rounds, allowedBrainRoots, sessionRunning });
  }

  private readAgyTranscriptTurnMetrics(sessionId?: string): { text?: string; turnMetrics: AgyTranscriptTurnMetrics[] } {
    const entry = this.readAgyTranscriptEntry(sessionId);
    if (!entry) return { turnMetrics: [] };
    if (entry.turnMetrics === undefined) {
      entry.turnMetrics = parseAgyTranscriptTurnMetrics(entry.text);
    }
    return { text: entry.text, turnMetrics: entry.turnMetrics };
  }

  private readAgyTranscriptContextUsage(sessionId?: string): SessionContextUsage | undefined {
    const entry = this.readAgyTranscriptEntry(sessionId);
    if (!entry) return undefined;
    if (entry.contextUsage === undefined) {
      entry.contextUsage = parseAgyTranscriptContextUsage(entry.text) ?? null;
    }
    return entry.contextUsage ?? undefined;
  }

  private readRelayRequestMetrics(dir: string): RelayRequestMetricsIndex {
    const filePath = join(dir, 'receipts', 'request-metrics.jsonl');
    let info: ReturnType<typeof statSync>;
    try {
      info = statSync(filePath);
    } catch {
      return EMPTY_RELAY_METRICS_INDEX;
    }
    const version = `${info.size}:${info.mtimeMs}`;
    const cached = this.relayRequestMetricsCache.get(filePath);
    if (cached?.version === version && cached.ino === info.ino) {
      this.relayRequestMetricsCache.delete(filePath);
      this.relayRequestMetricsCache.set(filePath, cached);
      return cached;
    }
    const appendEntry = (index: RelayRequestMetricsIndex, parsed: Record<string, unknown>) => {
      const durationMs = Number(parsed.durationMs);
      if (!Number.isFinite(durationMs) || durationMs <= 0) return;
      const outputTokens = typeof parsed.outputTokens === 'number' && Number.isFinite(parsed.outputTokens) && parsed.outputTokens > 0
        ? Math.round(parsed.outputTokens)
        : undefined;
      const entry: RelayRequestMetric = {
        engine: String(parsed.engine ?? ''),
        ...(typeof parsed.roundIndex === 'number' ? { roundIndex: parsed.roundIndex } : {}),
        ...(typeof parsed.turnId === 'string' && parsed.turnId ? { turnId: parsed.turnId } : {}),
        ...(typeof parsed.promptId === 'number' ? { promptId: parsed.promptId } : {}),
        ...(typeof parsed.reqIndex === 'number' ? { reqIndex: parsed.reqIndex } : {}),
        ...(typeof parsed.startMs === 'number' ? { startMs: parsed.startMs } : {}),
        ...(typeof parsed.endMs === 'number' ? { endMs: parsed.endMs } : {}),
        ...(outputTokens !== undefined ? { outputTokens } : {}),
        durationMs,
        ...(typeof parsed.at === 'number' ? { at: parsed.at } : {}),
      };
      index.entries.push(entry);
      if (entry.engine === 'claude-code' && entry.roundIndex !== undefined && entry.outputTokens !== undefined) {
        let list = index.claudeByRound.get(entry.roundIndex);
        if (!list) { list = []; index.claudeByRound.set(entry.roundIndex, list); }
        list.push({ outputTokens: entry.outputTokens, durationMs: entry.durationMs });
      } else if (entry.engine === 'codex' && entry.turnId) {
        if (!index.codexTurnSet.has(entry.turnId)) {
          index.codexTurnSet.add(entry.turnId);
          index.codexTurnOrder.push(entry.turnId);
        }
        if (entry.outputTokens !== undefined) {
          let list = index.codexByTurn.get(entry.turnId);
          if (!list) { list = []; index.codexByTurn.set(entry.turnId, list); }
          list.push({ outputTokens: entry.outputTokens, durationMs: entry.durationMs });
        }
      } else if (entry.engine === 'agy' && entry.promptId !== undefined) {
        let list = index.agyByPrompt.get(entry.promptId);
        if (!list) { list = []; index.agyByPrompt.set(entry.promptId, list); }
        list.push(entry);
      }
    };
    const incremental = Boolean(cached && cached.ino === info.ino && info.size >= cached.byteOffset);
    const index: RelayRequestMetricsIndex = incremental
      ? cached!
      : {
          version,
          ino: info.ino,
          byteOffset: 0,
          entries: [],
          claudeByRound: new Map(),
          codexByTurn: new Map(),
          codexTurnOrder: [],
          codexTurnSet: new Set(),
          agyByPrompt: new Map(),
        };
    const deltaBytes = info.size - index.byteOffset;
    if (deltaBytes > 0) {
      let fd: number | undefined;
      try {
        fd = openSync(filePath, 'r');
        const buf = Buffer.allocUnsafe(deltaBytes);
        const bytesRead = readSync(fd, buf, 0, deltaBytes, index.byteOffset);
        const slice = buf.subarray(0, bytesRead);
        const lastNewline = slice.lastIndexOf(0x0a);
        const completeEnd = lastNewline >= 0 ? lastNewline + 1 : 0;
        if (completeEnd > 0) {
          const text = slice.subarray(0, completeEnd).toString('utf8');
          for (const line of text.split('\n')) {
            if (!line.startsWith('{')) continue;
            try {
              appendEntry(index, JSON.parse(line) as Record<string, unknown>);
            } catch { /* ignore malformed line */ }
          }
          index.byteOffset += completeEnd;
        }
        if (completeEnd < bytesRead) {
          const tail = slice.subarray(completeEnd).toString('utf8').trim();
          if (tail.startsWith('{')) {
            try {
              appendEntry(index, JSON.parse(tail) as Record<string, unknown>);
              index.byteOffset += bytesRead - completeEnd;
            } catch { /* partial line mid-write; leave byteOffset at last newline for next read */ }
          } else if (!tail) {
            index.byteOffset += bytesRead - completeEnd;
          }
        }
      } catch { /* ignore read error */ } finally {
        if (fd !== undefined) { try { closeSync(fd); } catch { /* ignore */ } }
      }
    }
    index.version = version;
    index.ino = info.ino;
    this.relayRequestMetricsCache.delete(filePath);
    this.relayRequestMetricsCache.set(filePath, index);
    if (this.relayRequestMetricsCache.size > 80) {
      this.relayRequestMetricsCache.delete(this.relayRequestMetricsCache.keys().next().value!);
    }
    return index;
  }

  private cachedSystemEvents(
    dir: string,
    engine: string,
    logPath: string,
    attemptEntries: InboxEntry[],
    attemptAcked: number,
    rounds: SessionRound[],
    attemptEnded: boolean,
  ): SessionSystemEvent[] {
    const cmdEntries = attemptEntries.filter(e => e.kind === 'command');
    if (!cmdEntries.length) return [];
    const maxCmdSeq = cmdEntries.reduce((max, e) => Math.max(max, e.seq), 0);
    const priorRoundsSig = rounds.flatMap(round => {
      const maxSeq = round.inputs.reduce((m, i) => Math.max(m, i.seq), 0);
      return maxSeq > 0 && maxSeq < maxCmdSeq ? [[round.number, maxSeq]] : [];
    });
    const priorPromptsSig = attemptEntries
      .filter(e => e.kind !== 'command' && e.seq < maxCmdSeq && (e.kind === 'prompt' || !e.kind || e.method === 'session/prompt'))
      .map(e => [e.seq, e.logOffset]);
    const sig = JSON.stringify([
      engine,
      attemptEnded,
      cmdEntries.map(e => [e.seq, e.commandName, e.text, e.logOffset]),
      priorRoundsSig,
      priorPromptsSig,
    ]);
    const logVersion = fileVersion(logPath) ?? fileVersion(`${logPath}.gz`);
    const cached = this.systemEventsCache.get(dir);
    if (cached && cached.sig === sig && (cached.settled || cached.logVersion === logVersion)) {
      this.systemEventsCache.delete(dir);
      this.systemEventsCache.set(dir, cached);
      return cached.events;
    }
    const rawLog = readAttemptLog(logPath);
    const { events, settled } = buildSessionSystemEventsState(engine, rawLog, attemptEntries, attemptAcked, rounds, attemptEnded);
    this.systemEventsCache.delete(dir);
    this.systemEventsCache.set(dir, { sig, logVersion, settled, events });
    if (this.systemEventsCache.size > 100) {
      this.systemEventsCache.delete(this.systemEventsCache.keys().next().value!);
    }
    return events;
  }

  private hasOpenAgyWakeup(stage: StageTask, record: LocalRecord): boolean {
    if (record.engine !== 'agy') return false;
    const attemptInbox = new AttemptInbox(record.controlDir, { readOnly: true });
    const attemptAcked = attemptInbox.acked();
    const attemptOffsets = attemptInbox.promptOffsets();
    const attemptEntries = attemptInbox.entries().map(entry => ({
      ...entry,
      delivered: entry.seq <= attemptAcked,
      ...(attemptOffsets[entry.seq] !== undefined ? { logOffset: attemptOffsets[entry.seq] } : {}),
    }));
    return Boolean(this.replayAttempt({ attempt: stage.attempts, dir: record.controlDir, record }, stage, attemptEntries, attemptAcked).hasOpenWakeup);
  }

  private retriedFilePath(stageId: string): string {
    return join(this.options.dataDir, 'control', `${stageId}-retried.json`);
  }

  private restartInputFilePath(stageId: string): string {
    return join(this.options.dataDir, 'control', `${stageId}-restart-input.json`);
  }

  private failedRestartsFilePath(stageId: string): string {
    return join(this.options.dataDir, 'control', `${stageId}-failed-restarts.json`);
  }

  private clientInputsFilePath(stageId: string): string {
    return join(this.options.dataDir, 'control', `${stageId}-client-inputs.json`);
  }

  /**
   * 查询已受理的客户端幂等消息 ID，区分“已提交调度/投递”与“已写输入文件但核心在调度前崩溃”。
   * 若仅落盘了未调度的 pending-wakeup.json / restart-input.json 且阶段仍停在失败/待处理态，返回 pendingDispatch 供上层按原文件补完一次调度。
   */
  lookupClientInput(
    stageId: string,
    clientMessageId: string,
    stage?: StageTask,
  ): { seq: number; at: string; pendingDispatch?: { mode: 'resume' | 'retry'; wakeupId?: string; attempt: number } } | undefined {
    if (!clientMessageId) return undefined;
    const raw = readJson<{ entries?: Array<{ id: string; seq: number; at: string }> }>(this.clientInputsFilePath(stageId));
    if (Array.isArray(raw?.entries)) {
      const found = raw.entries.find(e => e && e.id === clientMessageId);
      if (found) return { seq: found.seq, at: found.at };
    }
    const stageBlocked = Boolean(stage && (stage.status === 'needs_attention' || stage.status === 'failed'));
    const stageRestart = readJson<PendingWakeupPayload>(this.restartInputFilePath(stageId));
    if (stageRestart?.clientMessageId === clientMessageId) {
      const needsDispatch = Boolean(
        stageBlocked
        && stage
        && (stageRestart.queuedForAttempt === undefined
          ? !this.isProvablyStaleWakeup(stageRestart, stage)
          : stageRestart.queuedForAttempt === stage.attempts),
      );
      return {
        seq: 0,
        at: stageRestart.at,
        ...(needsDispatch ? { pendingDispatch: { mode: 'retry' as const, wakeupId: stageRestart.id, attempt: stage!.attempts } } : {}),
      };
    }
    const failedRestarts = readJson<PendingWakeupPayload[]>(this.failedRestartsFilePath(stageId));
    if (Array.isArray(failedRestarts)) {
      const foundRestart = failedRestarts.find(wk => wk?.clientMessageId === clientMessageId);
      if (foundRestart) return { seq: 0, at: foundRestart.at };
    }
    const candidateDirs = new Set<string>();
    const effectiveDir = stage ? this.effectiveAttempt(stage)?.dir : undefined;
    if (stage) {
      if (effectiveDir) candidateDirs.add(effectiveDir);
      for (let attempt = stage.attempts; attempt >= Math.max(1, stage.attempts - 5); attempt--) {
        candidateDirs.add(join(this.options.dataDir, 'control', `${stageId}-a${attempt}`));
      }
    } else {
      const controlRoot = join(this.options.dataDir, 'control');
      if (existsSync(controlRoot)) {
        const prefix = `${stageId}-a`;
        const attempts = readdirSync(controlRoot)
          .filter(name => name.startsWith(prefix))
          .map(name => Number(name.slice(prefix.length)))
          .filter(n => Number.isInteger(n) && n > 0)
          .sort((a, b) => b - a)
          .slice(0, 6);
        for (const attempt of attempts) {
          candidateDirs.add(join(controlRoot, `${stageId}-a${attempt}`));
        }
      }
    }
    for (const dir of candidateDirs) {
      if (!existsSync(dir)) continue;
      const pendingWakeup = readJson<PendingWakeupPayload>(join(dir, 'pending-wakeup.json'));
      if (pendingWakeup?.clientMessageId === clientMessageId) {
        const needsDispatch = Boolean(
          stageBlocked
          && stage
          && (!effectiveDir || dir === effectiveDir)
          && (pendingWakeup.queuedForAttempt === undefined
            ? !this.isProvablyStaleWakeup(pendingWakeup, stage, dir)
            : pendingWakeup.queuedForAttempt === stage.attempts),
        );
        return {
          seq: 0,
          at: pendingWakeup.at,
          ...(needsDispatch ? { pendingDispatch: { mode: 'resume' as const, wakeupId: pendingWakeup.id, attempt: stage!.attempts } } : {}),
        };
      }
      const failedWakeups = readJson<PendingWakeupPayload[]>(join(dir, 'failed-wakeups.json'));
      if (Array.isArray(failedWakeups)) {
        const foundWakeup = failedWakeups.find(wk => wk?.clientMessageId === clientMessageId);
        if (foundWakeup) return { seq: 0, at: foundWakeup.at };
      }
      const codexPrompt = readCodexPrompt(dir);
      if (codexPrompt?.clientMessageId === clientMessageId) {
        const rec = readJson<LocalRecord>(join(dir, 'local.json'));
        return { seq: 0, at: rec?.startedAt ?? new Date().toISOString() };
      }
      const agy = this.agyState(dir);
      if (agy?.wakeupPromptClientMessageId === clientMessageId || agy?.promptClientMessageId === clientMessageId) {
        const rec = readJson<LocalRecord>(join(dir, 'local.json'));
        return { seq: 0, at: rec?.startedAt ?? new Date().toISOString() };
      }
      const inbox = new AttemptInbox(dir, { readOnly: true });
      const inboxEntry = inbox.entries().find(e => e.clientMessageId === clientMessageId);
      if (inboxEntry) {
        return { seq: inboxEntry.seq, at: inboxEntry.at };
      }
    }
    return undefined;
  }

  /** 持久化已受理的客户端幂等消息 ID（保留最近 64 条） */
  recordClientInput(stageId: string, clientMessageId: string | undefined, seq: number): void {
    if (!clientMessageId) return;
    const file = this.clientInputsFilePath(stageId);
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    const raw = readJson<{ entries?: Array<{ id: string; seq: number; at: string }> }>(file);
    const list = Array.isArray(raw?.entries) ? raw.entries.filter(e => e && e.id !== clientMessageId) : [];
    list.push({ id: clientMessageId, seq, at: new Date().toISOString() });
    writeJson(file, { entries: list.slice(-64) });
  }

  private retrySourceKey(source: SessionRoundRetrySource): string {
    return source.inputId ? `id:${source.inputId}` : `${source.attempt}:${source.kind}:${source.seq}`;
  }

  private readRetriedKeys(stageId: string): Set<string> {
    const raw = readJson<{ keys?: string[] }>(this.retriedFilePath(stageId));
    return new Set(Array.isArray(raw?.keys) ? raw.keys.filter((k): k is string => typeof k === 'string') : []);
  }

  isInputRetried(stageId: string, source: SessionRoundRetrySource): boolean {
    const keys = this.readRetriedKeys(stageId);
    return keys.has(this.retrySourceKey(source));
  }

  /** 原地重试成功后登记旧的零副作用失败条目，避免时间线重复显示两条相同用户消息 */
  markInputRetried(stage: StageTask, source: SessionRoundRetrySource): void {
    const file = this.retriedFilePath(stage.id);
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    const keys = this.readRetriedKeys(stage.id);
    const key = this.retrySourceKey(source);
    if (keys.has(key)) return;
    keys.add(key);
    writeJson(file, { keys: [...keys] });
    this.sessionCache.delete(stage.id);
    this.notifySessionChange(stage.id);
  }

  /** 推导当前 agy 执行允许读取的 brain 根目录列表（严禁放开整个宿主 HOME） */
  private agyAllowedBrainRoots(record: LocalRecord): string[] {
    const roots = new Set<string>();
    roots.add(join(this.agyHome(), '.gemini', 'antigravity-cli', 'brain'));
    roots.add(join(record.controlDir, 'agy-home', '.gemini', 'antigravity-cli', 'brain'));
    const stageId = this.stageIdFromControlDir(record.controlDir);
    if (stageId) {
      roots.add(join(this.agyStageHome(stageId), '.gemini', 'antigravity-cli', 'brain'));
    }
    if (record.accountId && this.options.engineAccounts) {
      const acctEnv = this.options.engineAccounts.runtimeEngineEnv('agy');
      if (acctEnv?.HOME) roots.add(join(acctEnv.HOME, '.gemini', 'antigravity-cli', 'brain'));
    }
    return [...roots];
  }

  /** 只回放与阶段语义、文件版本相关的事实；不应用调用参数或实时覆盖层。 */
  private sessionUncached(
    stage: StageTask,
    chain: Array<{ attempt: number; dir: string; record: LocalRecord }>,
  ) {
    const latestChainItem = chain.at(-1);
    const record = latestChainItem?.record;
    const latestProto = record ? this.protocolFor(record.engine, record.protocol) : undefined;
    const agyState = record && latestProto === 'acp' ? this.acpState(record.controlDir, record.engine) : undefined;
    const piState = record && latestProto === 'pi-rpc' ? this.piState(record.controlDir) : undefined;
    const codexState = record?.engine === 'codex' ? readCodexState(record.controlDir) : undefined;
    const inbox = new AttemptInbox(latestChainItem?.dir ?? this.dir(stage), { readOnly: true });
    const orderedRounds: SessionRound[] = [];
    const currentAttemptRounds: SessionRound[] = [];
    const orderedSystemEvents: SessionSystemEvent[] = [];
    const claudeNativeSubagents: NativeSubagentRecord[] = [];
    const retriedKeys = this.readRetriedKeys(stage.id);
    const wakingNow = stage.status === 'ready' && (Boolean(stage.resumeRequest) || stage.attempts > 0);
    let pendingInputs: SessionInput[] = [];
    let contextUsage: SessionContextUsage | undefined;
    let goalState: SessionGoalState | undefined;
    let latestReplayGoalCleared = false;
    let currentRolloutPath: string | undefined;
    let latestAttemptEntries: InboxEntry[] | undefined;
    const knownCodexTurnIdsByThread = new Map<string, Set<string>>();
    const latestEngine = record?.engine;
    let prevChainEngine: string | undefined;
    for (const item of chain) {
      const sameEngineAsLatest = item.record.engine === latestEngine;
      if (prevChainEngine !== undefined && prevChainEngine !== item.record.engine) {
        // 切引擎后绝不把旧引擎的进行中/已暂停目标继承到新引擎
        goalState = undefined;
      }
      prevChainEngine = item.record.engine;
      if (sameEngineAsLatest) {
        if (item.record.goalCleared) goalState = undefined;
        else if (item.record.goal) goalState = cloneSessionGoalState(item.record.goal);
      }
      const { entries: attemptEntries, acked: attemptAcked } = replayInputs(item.dir);
      if (item === latestChainItem) latestAttemptEntries = attemptEntries;
      const path = stageLogPath(this.options.dataDir, stage.id, item.attempt);
      const rolloutPath = item.record.engine === 'codex' ? this.codexRolloutPath(item.record) : undefined;
      if (item === latestChainItem) currentRolloutPath = rolloutPath;
      const isParkedCurrent = item.attempt === stage.attempts && this.isParkedRecord(stage, item.record);
      const attemptEnded = item.attempt < stage.attempts || isParkedCurrent || stage.status === 'needs_attention' || stage.status === 'failed' || stage.status === 'completed';
      const replay = this.replayAttempt(item, stage, attemptEntries, attemptAcked, rolloutPath, attemptEnded);
      const itemCodexThreadId = item.record.engine === 'codex'
        ? (item.record.sessionId ?? readCodexState(item.dir).threadId)
        : undefined;
      if (itemCodexThreadId && replay.codexTurnIds?.size) {
        let seenTurns = knownCodexTurnIdsByThread.get(itemCodexThreadId);
        if (!seenTurns) {
          seenTurns = new Set();
          knownCodexTurnIdsByThread.set(itemCodexThreadId, seenTurns);
        }
        for (const tid of replay.codexTurnIds) seenTurns.add(tid);
      }
      contextUsage = mergeSessionContextUsage(contextUsage, replay.contextUsage);
      if (sameEngineAsLatest) {
        if (replay.goalCleared) {
          goalState = undefined;
          if (item === latestChainItem) latestReplayGoalCleared = true;
        } else if (replay.goal) {
          const prevReminded = goalState && goalState.objective === replay.goal.objective ? goalState.longRunRemindedAt : undefined;
          const prevUsageLimited = item.record.goal?.status === 'usageLimited' && item.record.goal.objective === replay.goal.objective && replay.goal.status === 'active'
            ? item.record.goal : undefined;
          goalState = cloneSessionGoalState(prevUsageLimited ?? replay.goal);
          if (goalState && prevReminded && !goalState.longRunRemindedAt) goalState.longRunRemindedAt = prevReminded;
          if (item === latestChainItem) latestReplayGoalCleared = false;
        }
      }
      const roundBase = orderedRounds.length;
      const saved = this.ledger(item.dir)?.rounds;
      const savedByKey = new Map<string, { index: number; snapshot: NonNullable<typeof saved>[number] }>();
      saved?.forEach((entry, idx) => {
        if (entry.key) savedByKey.set(entry.key, { index: idx + 1, snapshot: entry });
      });
      let index = 0;
      const lastReplayRound = replay.rounds.at(-1);
      const itemAgySessionId = item.record.engine === 'agy'
        ? (item.record.sessionId ?? (item === latestChainItem ? agyState?.sessionId : this.agyState(item.dir)?.sessionId))
        : undefined;
      const agyTranscriptData = item.record.engine === 'agy' ? this.readAgyTranscriptTurnMetrics(itemAgySessionId) : { turnMetrics: [] };
      const itemAgyTranscript = agyTranscriptData.text;
      const agyTurnMetrics: AgyTranscriptTurnMetrics[] = agyTranscriptData.turnMetrics;
      const relayMetrics = this.readRelayRequestMetrics(item.dir);
      const codexRelayTurnOrder = relayMetrics.codexTurnOrder;
      let agyMetricsCursor = 0;
      const matchAgyTurnMetrics = (roundStartMs: number, nextRoundStartMs: number): AgyTranscriptTurnMetrics | undefined => {
        if (!agyTurnMetrics.length || !Number.isFinite(roundStartMs)) return undefined;
        let bestIdx = -1;
        let bestDiff = Number.POSITIVE_INFINITY;
        for (let i = agyMetricsCursor; i < agyTurnMetrics.length; i++) {
          const turn = agyTurnMetrics[i];
          if (turn.inputAtMs < roundStartMs - 5_000) continue;
          if (Number.isFinite(nextRoundStartMs) && turn.inputAtMs >= nextRoundStartMs - 500) break;
          const diff = Math.abs(turn.inputAtMs - roundStartMs);
          if (diff < bestDiff) {
            bestDiff = diff;
            bestIdx = i;
          }
          if (turn.inputAtMs >= roundStartMs - 2_500 && turn.inputAtMs <= roundStartMs + 5_000) break;
        }
        if (bestIdx < 0) return undefined;
        agyMetricsCursor = bestIdx + 1;
        return agyTurnMetrics[bestIdx];
      };
      for (let roundIdx = 0; roundIdx < replay.rounds.length; roundIdx++) {
        const rawRound = replay.rounds[roundIdx];
        let round = rawRound;
        let settledFromTranscript = false;
        if (item.record.engine === 'agy' && replay.hasOpenWakeup && rawRound === lastReplayRound && rawRound.state === 'running') {
          if (itemAgyTranscript) {
            const settled = settleAgyIdleWakeupRound(rawRound, itemAgyTranscript);
            if (settled) {
              round = settled;
              settledFromTranscript = true;
            }
          }
        }
        const hadProtocolSettlement = rawRound.state !== 'running' || settledFromTranscript;
        if (attemptEnded) round = sanitizeEndedAttemptRound(round);
        let snapshot: NonNullable<typeof saved>[number] | undefined;
        let snapshotIndex = 0;
        if (hadProtocolSettlement && round.state !== 'running') {
          if (replay.snapshotKeys) {
            const snapKey = replay.snapshotKeys[roundIdx];
            if (snapKey) {
              const matched = savedByKey.get(snapKey);
              if (matched) {
                snapshot = matched.snapshot;
                snapshotIndex = matched.index;
                index = Math.max(index, matched.index);
              } else if (saved?.[index] && !saved[index].key) {
                snapshot = saved[index++];
                snapshotIndex = index;
              }
            }
          } else {
            snapshot = saved?.[index++];
            snapshotIndex = index;
          }
        }
        const roundStartMs = round.inputs[0]?.at ? Date.parse(round.inputs[0].at) : NaN;
        const snapshotEndMs = snapshot?.at ? Date.parse(snapshot.at) : NaN;
        const derivedDuration = round.durationMs === undefined && Number.isFinite(roundStartMs) && Number.isFinite(snapshotEndMs)
          ? Math.max(0, snapshotEndMs - roundStartMs)
          : undefined;
        const effectiveDuration = round.durationMs ?? derivedDuration;
        let agyOutTokens = round.outputTokens;
        let agyOutDurationMs = round.outputDurationMs;
        let lastReqOut = round.lastRequestOutputTokens;
        let lastReqMs = round.lastRequestDurationMs;
        if (item.record.engine === 'claude-code' && relayMetrics.claudeByRound.size) {
          const roundReqSamples = relayMetrics.claudeByRound.get(roundIdx + 1) ?? [];
          const bestReq = selectSingleRequestMetric(roundReqSamples);
          if (bestReq) {
            lastReqOut = bestReq.outputTokens;
            lastReqMs = bestReq.durationMs;
          }
        } else if (item.record.engine === 'codex' && relayMetrics.codexByTurn.size) {
          const snapKey = replay.snapshotKeys?.[roundIdx];
          const turnId = snapKey?.startsWith('codex:') ? snapKey.slice('codex:'.length) : codexRelayTurnOrder[roundIdx];
          if (turnId) {
            const roundReqSamples = relayMetrics.codexByTurn.get(turnId) ?? [];
            const bestReq = selectSingleRequestMetric(roundReqSamples);
            if (bestReq) {
              lastReqOut = bestReq.outputTokens;
              lastReqMs = bestReq.durationMs;
            }
          }
        } else if (item.record.engine === 'agy') {
          const promptSeq = round.inputs[0]?.seq;
          const agyRelayReqs = promptSeq !== undefined
            ? (relayMetrics.agyByPrompt.get(promptSeq) ?? [])
            : [];
          const matchedMetrics = agyTurnMetrics.length && Number.isFinite(roundStartMs)
            ? matchAgyTurnMetrics(roundStartMs, replay.rounds[roundIdx + 1]?.inputs[0]?.at ? Date.parse(replay.rounds[roundIdx + 1].inputs[0].at) : Number.POSITIVE_INFINITY)
            : undefined;
          const agySamples: SingleRequestMetric[] = [];
          if (matchedMetrics?.requests.length) {
            for (let reqI = 0; reqI < matchedMetrics.requests.length; reqI++) {
              const req = matchedMetrics.requests[reqI];
              if (req.outputTokens <= 0) continue;
              const relayEntry = agyRelayReqs.find(r => r.reqIndex === reqI) ?? agyRelayReqs[reqI];
              let dur: number | undefined;
              if (relayEntry && relayEntry.durationMs > 0) {
                dur = relayEntry.durationMs;
              } else if (req.endMs !== undefined && req.endMs > req.startMs) {
                dur = req.endMs - req.startMs;
              } else if (round.state !== 'running' && Number.isFinite(snapshotEndMs) && snapshotEndMs > req.startMs) {
                dur = snapshotEndMs - req.startMs;
              }
              if (dur !== undefined && dur > 0) {
                agySamples.push({ outputTokens: req.outputTokens, durationMs: dur });
              }
            }
          } else if (agyRelayReqs.length) {
            for (const r of agyRelayReqs) {
              const outTok = r.outputTokens ?? (agyRelayReqs.length === 1 ? round.outputTokens : undefined);
              if (outTok && outTok > 0 && r.durationMs > 0) {
                agySamples.push({ outputTokens: outTok, durationMs: r.durationMs });
              }
            }
          }
          const bestReq = selectSingleRequestMetric(agySamples);
          if (bestReq) {
            lastReqOut = bestReq.outputTokens;
            lastReqMs = bestReq.durationMs;
          }
          if (matchedMetrics && matchedMetrics.outputTokens > 0) {
            if (agyOutTokens === undefined) agyOutTokens = matchedMetrics.outputTokens;
            if (agyOutDurationMs === undefined) {
              if (round.state === 'running') {
                if (matchedMetrics.completedPlannerMs > 0) agyOutDurationMs = matchedMetrics.completedPlannerMs;
              } else if (matchedMetrics.plannerCount === 1 && effectiveDuration !== undefined && effectiveDuration > 0) {
                agyOutDurationMs = effectiveDuration;
              } else {
                const tailMs = matchedMetrics.lastOpenPlannerStartMs !== undefined && Number.isFinite(snapshotEndMs)
                  ? Math.max(0, snapshotEndMs - matchedMetrics.lastOpenPlannerStartMs)
                  : 0;
                const totalModelMs = matchedMetrics.completedPlannerMs + tailMs;
                if (totalModelMs > 0) {
                  agyOutDurationMs = effectiveDuration !== undefined && effectiveDuration > 0
                    ? Math.min(effectiveDuration, totalModelMs)
                    : totalModelMs;
                }
              }
            }
          }
        }
        const metricsPatch = {
          ...(derivedDuration !== undefined ? { durationMs: derivedDuration } : {}),
          ...(agyOutTokens !== undefined && agyOutTokens !== round.outputTokens ? { outputTokens: agyOutTokens } : {}),
          ...(agyOutDurationMs !== undefined && agyOutDurationMs !== round.outputDurationMs ? { outputDurationMs: agyOutDurationMs } : {}),
          ...(lastReqOut !== undefined && lastReqOut !== round.lastRequestOutputTokens ? { lastRequestOutputTokens: lastReqOut } : {}),
          ...(lastReqMs !== undefined && lastReqMs !== round.lastRequestDurationMs ? { lastRequestDurationMs: lastReqMs } : {}),
        };
        const enrichedRound = Object.keys(metricsPatch).length ? { ...round, ...metricsPatch } : round;
        const isGitSnapshot = Boolean(snapshot && item.record.isGitRepo !== false && (snapshot.tree || snapshot.error));
        let finalRound: SessionRound = isGitSnapshot && snapshot
          ? { ...enrichedRound, diff: { attempt: item.attempt, index: snapshotIndex, files: snapshot.files.length,
              additions: snapshot.files.reduce((sum, file) => sum + file.additions, 0), deletions: snapshot.files.reduce((sum, file) => sum + file.deletions, 0),
              ...(snapshot.files.length ? { fileList: snapshot.files.slice(0, 50) } : {}),
              ...(snapshot.error ? { error: snapshot.error } : {}) } }
          : enrichedRound;
        const abortedByProcessExit = attemptEnded && !hadProtocolSettlement && finalRound.state === 'interrupted';
        if (finalRound.error || abortedByProcessExit) {
          const itemReceipt = readJson<{ error?: string }>(join(item.dir, 'receipts', 'state.json'));
          const attemptErrText = item.record.exitError
            ?? itemReceipt?.error
            ?? (item === latestChainItem ? (stage.attentionReason ?? stage.error) : undefined);
          const hadSideEffects = roundHasSideEffects(finalRound);
          const multiInput = finalRound.inputs.length > 1;
          const retryable = !hadSideEffects && !multiInput;
          const firstInput = finalRound.inputs[0];
          const retrySource: SessionRoundRetrySource | undefined = firstInput
            ? { attempt: item.attempt, seq: firstInput.seq, kind: 'inbox' }
            : undefined;
          const acctMeta = roundAccountMeta(item.record);
          if (finalRound.error && finalRound.error.kind !== 'user_cancelled') {
            const baseErr: SessionRoundError = {
              ...finalRound.error,
              hadSideEffects,
              retryable,
              ...(retrySource && !finalRound.error.retrySource ? { retrySource } : {}),
              ...acctMeta,
            };
            finalRound = { ...finalRound, error: baseErr };
            if (baseErr.retryable && baseErr.retrySource && retriedKeys.has(this.retrySourceKey(baseErr.retrySource))) {
              continue;
            }
          } else if (!finalRound.error && abortedByProcessExit) {
            const baseErr: SessionRoundError = {
              ...buildRoundError(finalRound, attemptErrText),
              hadSideEffects,
              retryable,
              ...(retrySource ? { retrySource } : {}),
              ...acctMeta,
            };
            finalRound = { ...finalRound, error: baseErr };
            if (baseErr.retryable && baseErr.retrySource && retriedKeys.has(this.retrySourceKey(baseErr.retrySource))) {
              continue;
            }
          }
        }
        orderedRounds.push(finalRound);
      }
      if (attemptEnded) {
        // 保留已结束尝试中尚未进入轮次的全部用户输入（断网 / 账号报错 / 握手失败时绝不丢消息）
        const itemReceipt = readJson<{ error?: string }>(join(item.dir, 'receipts', 'state.json'));
        const attemptErrText = item.record.exitError
          ?? itemReceipt?.error
          ?? (item === latestChainItem ? (stage.attentionReason ?? stage.error) : undefined);
        const acctMeta = roundAccountMeta(item.record);
        const orphans: Array<{ input: SessionInput; source: SessionRoundRetrySource }> = [];
        for (const p of replay.pendingInputs) {
          orphans.push({ input: p, source: { attempt: item.attempt, seq: p.seq, kind: 'inbox' } });
        }
        if (item.record.engine === 'codex'
          && !orphans.length
          && !item.record.switchedFrom
          && !attemptEntries.some(entry =>
            entry.kind === 'prompt'
            || entry.method === 'thread/compact/start'
            || entry.method === 'review/start'
            || entry.method === 'thread/goal/set'
            || entry.method === 'thread/goal/clear')) {
          const codexPrompt = readCodexPrompt(item.dir);
          if (codexPrompt && !codexPrompt.command && (!codexPrompt.goalAction || codexPrompt.goalAction.kind === 'set')) {
            orphans.push({
              input: {
                seq: 0,
                text: codexPrompt.label ?? codexPrompt.text,
                at: item.record.startedAt,
                delivered: false,
                ...(codexPrompt.attachments?.length ? { attachments: codexPrompt.attachments.map(publicAttachment) } : {}),
                ...(codexPrompt.skills?.length ? { skills: codexPrompt.skills.map(s => ({ name: s.name, ...(s.displayName ? { displayName: s.displayName } : {}), ...(s.scope ? { scope: s.scope } : {}) })) } : {}),
                ...(codexPrompt.clientMessageId ? { clientMessageId: codexPrompt.clientMessageId } : {}),
              },
              source: { attempt: item.attempt, seq: 0, kind: 'wakeup', inputId: codexPrompt.inputId ?? `codex-prompt:a${item.attempt}` },
            });
          }
        }
        if (item.record.engine === 'agy'
          && !orphans.length
          && !attemptEntries.some(entry => entry.method === 'session/prompt')) {
          const itemAgy = item === latestChainItem ? agyState : this.agyState(item.dir);
          if (itemAgy?.wakeupPromptText && itemAgy.wakeupPromptKind !== 'command' && !item.record.switchedFrom) {
            orphans.push({
              input: {
                seq: 0,
                text: itemAgy.wakeupPromptLabel ?? itemAgy.wakeupPromptText,
                at: item.record.startedAt,
                delivered: false,
                ...(itemAgy.wakeupPromptAttachments?.length ? { attachments: itemAgy.wakeupPromptAttachments.map(publicAttachment) } : {}),
                ...(itemAgy.wakeupPromptSkills?.length ? { skills: itemAgy.wakeupPromptSkills } : {}),
                ...(itemAgy.wakeupPromptClientMessageId ? { clientMessageId: itemAgy.wakeupPromptClientMessageId } : {}),
              },
              source: { attempt: item.attempt, seq: 0, kind: 'wakeup', inputId: itemAgy.wakeupPromptInputId ?? `agy-wakeup:a${item.attempt}` },
            });
          } else if (itemAgy?.promptText && !item.record.switchedFrom) {
            orphans.push({
              input: {
                seq: 0,
                text: itemAgy.promptLabel ?? itemAgy.promptText,
                at: item.record.startedAt,
                delivered: false,
                ...(itemAgy.promptAttachments?.length ? { attachments: itemAgy.promptAttachments.map(publicAttachment) } : {}),
                ...(itemAgy.promptSkills?.length ? { skills: itemAgy.promptSkills } : {}),
                ...(itemAgy.promptClientMessageId ? { clientMessageId: itemAgy.promptClientMessageId } : {}),
              },
              source: { attempt: item.attempt, seq: 0, kind: 'wakeup', inputId: itemAgy.promptInputId ?? `agy-prompt:a${item.attempt}` },
            });
          }
        }
        if (!wakingNow && !isParkedCurrent) {
          const archivedWakeups = readJson<PendingWakeupPayload[]>(join(item.dir, 'failed-wakeups.json'));
          if (Array.isArray(archivedWakeups)) {
            archivedWakeups.forEach((wk, idx) => {
              if (wk && wk.kind === 'prompt') {
                orphans.push({
                  input: {
                    seq: -(idx + 1),
                    text: wk.label,
                    at: wk.at,
                    delivered: false,
                    ...(wk.publicAttachments?.length ? { attachments: wk.publicAttachments } : {}),
                    ...(wk.skills?.length ? { skills: wk.skills } : {}),
                    ...(wk.clientMessageId ? { clientMessageId: wk.clientMessageId } : {}),
                  },
                  source: { attempt: item.attempt, seq: -(idx + 1), kind: 'wakeup', ...(wk.id ? { inputId: wk.id } : {}) },
                });
              }
            });
          }
          const itemWakeup = readJson<PendingWakeupPayload>(join(item.dir, 'pending-wakeup.json'));
          if (itemWakeup && itemWakeup.kind === 'prompt') {
            const dup = itemWakeup.id
              ? orphans.some(o => o.source.inputId === itemWakeup.id)
              : orphans.some(o => !o.source.inputId && o.source.seq === 0 && o.input.text === itemWakeup.label);
            if (!dup) {
              orphans.push({
                input: {
                  seq: 0,
                  text: itemWakeup.label,
                  at: itemWakeup.at,
                  delivered: false,
                  ...(itemWakeup.publicAttachments?.length ? { attachments: itemWakeup.publicAttachments } : {}),
                  ...(itemWakeup.skills?.length ? { skills: itemWakeup.skills } : {}),
                  ...(itemWakeup.clientMessageId ? { clientMessageId: itemWakeup.clientMessageId } : {}),
                },
                source: { attempt: item.attempt, seq: 0, kind: 'wakeup', ...(itemWakeup.id ? { inputId: itemWakeup.id } : {}) },
              });
            }
          }
        }
        for (const orphan of orphans) {
          if (retriedKeys.has(this.retrySourceKey(orphan.source))) continue;
          const errInfo: SessionRoundError = {
            ...buildRoundError({ steps: [] }, attemptErrText, { fallbackSummary: '消息未能送达' }),
            retryable: true,
            hadSideEffects: false,
            retrySource: orphan.source,
            ...acctMeta,
          };
          orderedRounds.push({
            number: 0,
            undeliveredOnly: true,
            inputs: [orphan.input],
            steps: [],
            state: 'interrupted',
            error: errInfo,
          });
        }
      }
      if (attemptEntries.some(e => e.kind === 'command')) {
        // 旧尝试或已中断的当前尝试不会再执行排队的命令
        const events = this.cachedSystemEvents(item.dir, item.record.engine, path, attemptEntries, attemptAcked, replay.rounds, attemptEnded)
          .map(ev => ({ ...ev, id: `a${item.attempt}-${ev.id}`, afterRound: ev.afterRound + roundBase }));
        orderedSystemEvents.push(...events);
      }
      const terminal = this.terminalData(chain, item.attempt, {
        attemptEnded,
        stageCompletedAt: stage.status === 'completed' ? (item.record.acceptedAt ?? stage.updatedAt) : undefined,
        excludeCodexTurnIds: itemCodexThreadId ? knownCodexTurnIdsByThread.get(itemCodexThreadId) : undefined,
      });
      orderedRounds.push(...terminal.rounds);
      if (item.record.engine === 'claude-code' && replay.claudeSubagents) {
        claudeNativeSubagents.push(...replay.claudeSubagents.snapshot(roundBase, attemptEnded));
      }
      // 本会话交接后同一会话里有多个 Agent：每轮标出说话的 Agent、交接分隔信息；多 attempt 会话为每条输入打上真实 attempt（复制，不改缓存里的解析结果）
      const { agentId, switchedFrom } = item.record;
      const stampAttempt = stage.attempts > 1;
      if (agentId || switchedFrom || stampAttempt) {
        const handoff = switchedFrom ? (({ requestId: _requestId, nativeAttempt: _nativeAttempt, ...shown }) => shown)(switchedFrom) : undefined;
        for (let i = roundBase; i < orderedRounds.length; i++) {
          const stampedInputs = stampAttempt
            ? orderedRounds[i].inputs.map(inp => (inp.attempt === item.attempt ? inp : { ...inp, attempt: item.attempt }))
            : orderedRounds[i].inputs;
          orderedRounds[i] = {
            ...orderedRounds[i],
            ...(stampAttempt ? { inputs: stampedInputs } : {}),
            ...(agentId ? { agent: { id: agentId, engine: item.record.engine ?? 'claude-code' } } : {}),
            ...(handoff && i === roundBase ? { handoff } : {}),
          };
        }
      }
      contextUsage = mergeSessionContextUsage(contextUsage, terminal.contextUsage);
      if (item === latestChainItem) currentAttemptRounds.push(...orderedRounds.slice(roundBase));
      if (item.attempt === stage.attempts && !attemptEnded) pendingInputs = replay.pendingInputs;
    }
    // 1. 阶段级已归档失败重启历史（failed-restarts.json）：无论后续新消息是否进入 ready / claimed / completed，均按输入 ID 与时间顺序持久回放，绝不蒸发
    const seenInputIds = new Set<string>();
    for (const r of orderedRounds) {
      if (r.error?.retrySource?.inputId) seenInputIds.add(r.error.retrySource.inputId);
    }
    const insertRoundChronologically = (round: SessionRound, atIso: string) => {
      const targetMs = Date.parse(atIso);
      if (Number.isFinite(targetMs)) {
        const idx = orderedRounds.findIndex(existing => {
          const existingMs = Date.parse(existing.inputs[0]?.at ?? '');
          return Number.isFinite(existingMs) && existingMs > targetMs;
        });
        if (idx >= 0) {
          orderedRounds.splice(idx, 0, round);
          return;
        }
      }
      orderedRounds.push(round);
    };
    const failedRestarts = readJson<PendingWakeupPayload[]>(this.failedRestartsFilePath(stage.id));
    if (Array.isArray(failedRestarts)) {
      const canRetryHistorical = stage.status !== 'completed' && !record?.acceptedAt;
      failedRestarts.forEach((wk, idx) => {
        if (!wk || wk.kind !== 'prompt') return;
        if (wk.id && seenInputIds.has(wk.id)) return;
        const source: SessionRoundRetrySource = { attempt: wk.queuedForAttempt ?? stage.attempts, seq: -(idx + 1), kind: 'wakeup', ...(wk.id ? { inputId: wk.id } : {}) };
        if (retriedKeys.has(this.retrySourceKey(source))) return;
        if (wk.id) seenInputIds.add(wk.id);
        const errInfo: SessionRoundError = {
          ...buildRoundError({ steps: [] }, wk.failedError ?? stage.attentionReason ?? stage.error, { fallbackSummary: '会话启动失败' }),
          retryable: canRetryHistorical,
          hadSideEffects: false,
          retrySource: source,
        };
        insertRoundChronologically({
          number: 0,
          inputs: [{
            seq: -(idx + 1),
            text: wk.label,
            at: wk.at,
            delivered: false,
            attempt: wk.queuedForAttempt ?? stage.attempts,
            ...(wk.publicAttachments?.length ? { attachments: wk.publicAttachments } : {}),
            ...(wk.skills?.length ? { skills: wk.skills } : {}),
            ...(wk.clientMessageId ? { clientMessageId: wk.clientMessageId } : {}),
          }],
          steps: [],
          state: 'interrupted',
          error: errInfo,
        }, wk.at);
      });
    }
    // 2. 当前失败/待处理且非唤醒中时，将尚未消费的阶段级重启输入（restart-input.json）或首轮兜底展示为可重试失败轮
    if (!wakingNow && (stage.status === 'failed' || stage.status === 'needs_attention')) {
      const preRecordDir = this.dir(stage);
      const stageRestart = readJson<PendingWakeupPayload>(this.restartInputFilePath(stage.id));
      const preWakeup = stageRestart ?? (!record ? readJson<PendingWakeupPayload>(join(preRecordDir, 'pending-wakeup.json')) : undefined);
      if (preWakeup && preWakeup.kind === 'prompt') {
        const source: SessionRoundRetrySource = { attempt: preWakeup.queuedForAttempt ?? stage.attempts, seq: 0, kind: 'wakeup', ...(preWakeup.id ? { inputId: preWakeup.id } : {}) };
        if ((!preWakeup.id || !seenInputIds.has(preWakeup.id)) && !retriedKeys.has(this.retrySourceKey(source))) {
          if (preWakeup.id) seenInputIds.add(preWakeup.id);
          const errInfo: SessionRoundError = {
            ...buildRoundError({ steps: [] }, stage.attentionReason ?? stage.error, { fallbackSummary: '会话启动失败' }),
            retryable: true,
            hadSideEffects: false,
            retrySource: source,
          };
          insertRoundChronologically({
            number: 0,
            inputs: [{
              seq: 0,
              text: preWakeup.label,
              at: preWakeup.at,
              delivered: false,
              attempt: preWakeup.queuedForAttempt ?? stage.attempts,
              ...(preWakeup.publicAttachments?.length ? { attachments: preWakeup.publicAttachments } : {}),
              ...(preWakeup.skills?.length ? { skills: preWakeup.skills } : {}),
              ...(preWakeup.clientMessageId ? { clientMessageId: preWakeup.clientMessageId } : {}),
            }],
            steps: [],
            state: 'interrupted',
            error: errInfo,
          }, preWakeup.at);
        }
      }
    }
    const initial: SessionRoundRetrySource = { attempt: stage.attempts, seq: 0, kind: 'initial' };
    const initialSource = !orderedRounds.length && (stage.status === 'failed' || stage.status === 'needs_attention')
      && !retriedKeys.has(this.retrySourceKey(initial)) ? initial : undefined;
    if (latestProto === 'acp') {
      if (!contextUsage && agyState?.contextUsage) {
        contextUsage = mergeSessionContextUsage(contextUsage, agyState.contextUsage);
      }
      if (record?.engine === 'agy' && !contextUsage) {
        const transcriptUsage = this.readAgyTranscriptContextUsage(record.sessionId ?? agyState?.sessionId);
        if (transcriptUsage) {
          contextUsage = mergeSessionContextUsage(contextUsage, transcriptUsage);
        }
      }
    } else if (latestProto === 'pi-rpc' && !contextUsage && piState?.contextUsage) {
      contextUsage = mergeSessionContextUsage(contextUsage, piState.contextUsage);
    }
    const rounds = orderedRounds.map((round, index) => ({ ...round, number: index + 1 }));
    const beforeWakeupEvents = orderedSystemEvents.length;
    const currentEntries = latestAttemptEntries ?? inbox.entries();
    const pendingWakeup = readJson<PendingWakeupPayload>(join(record?.controlDir ?? this.dir(stage), 'pending-wakeup.json'))
      ?? ((wakingNow || !record) ? readJson<PendingWakeupPayload>(this.restartInputFilePath(stage.id)) : undefined)
      ?? (!record && stage.attempts > 1 ? readJson<PendingWakeupPayload>(join(this.options.dataDir, 'control', `${stage.id}-a${stage.attempts - 1}`, 'pending-wakeup.json')) : undefined);
    const keepActivePending = stage.status === 'claimed' || wakingNow || Boolean(record?.parkedAt && pendingWakeup);
    const hasAgyInboxPrompt = latestProto === 'acp' && currentEntries.some(entry => entry.method === 'session/prompt');
    const hasPiInboxPrompt = latestProto === 'pi-rpc' && currentEntries.some(entry => entry.method === 'prompt');
    if (stage.status !== 'completed' && latestProto === 'acp' && agyState?.wakeupPromptText && !hasAgyInboxPrompt) {
      if (agyState.wakeupPromptKind === 'command') {
        const running = stage.status === 'claimed' || stage.status === 'ready';
        orderedSystemEvents.push({
          id: `a${stage.attempts}-wakeup-cmd`,
          seq: 0,
          at: record!.startedAt,
          afterRound: rounds.length,
          command: agyState.wakeupPromptCommandName ?? 'command',
          status: running ? 'running' : 'failed',
          summary: running ? '正在唤醒会话并执行命令…' : '唤醒执行命令未完成',
        });
      } else if (keepActivePending && !pendingInputs.length) {
        pendingInputs = [{
          seq: 0,
          text: agyState.wakeupPromptLabel ?? agyState.wakeupPromptText,
          at: record!.startedAt,
          delivered: false,
          ...(agyState.wakeupPromptAttachments?.length ? { attachments: agyState.wakeupPromptAttachments.map(publicAttachment) } : {}),
          ...(agyState.wakeupPromptSkills?.length ? { skills: agyState.wakeupPromptSkills } : {}),
          ...(agyState.wakeupPromptClientMessageId ? { clientMessageId: agyState.wakeupPromptClientMessageId } : {}),
        }];
      }
    } else if (stage.status !== 'completed' && latestProto === 'acp' && agyState?.promptText && !hasAgyInboxPrompt && keepActivePending && !pendingInputs.length && (agyState.promptClientMessageId || agyState.promptInputId)) {
      pendingInputs = [{
        seq: 0,
        text: agyState.promptLabel ?? agyState.promptText,
        at: record!.startedAt,
        delivered: false,
        ...(agyState.promptAttachments?.length ? { attachments: agyState.promptAttachments.map(publicAttachment) } : {}),
        ...(agyState.promptSkills?.length ? { skills: agyState.promptSkills } : {}),
        ...(agyState.promptClientMessageId ? { clientMessageId: agyState.promptClientMessageId } : {}),
      }];
    } else if (stage.status !== 'completed' && latestProto === 'pi-rpc' && piState?.wakeupPromptText && !hasPiInboxPrompt && keepActivePending && !pendingInputs.length) {
      pendingInputs = [{
        seq: 0,
        text: piState.wakeupPromptLabel ?? piState.wakeupPromptText,
        at: record!.startedAt,
        delivered: false,
        ...(piState.wakeupPromptAttachments?.length ? { attachments: piState.wakeupPromptAttachments.map(publicAttachment) } : {}),
        ...(piState.wakeupPromptSkills?.length ? { skills: piState.wakeupPromptSkills } : {}),
        ...(piState.wakeupPromptClientMessageId ? { clientMessageId: piState.wakeupPromptClientMessageId } : {}),
      }];
    } else if (stage.status !== 'completed' && latestProto === 'pi-rpc' && piState?.promptText && !hasPiInboxPrompt && keepActivePending && !pendingInputs.length && (piState.promptClientMessageId || piState.promptInputId)) {
      pendingInputs = [{
        seq: 0,
        text: piState.promptLabel ?? piState.promptText,
        at: record!.startedAt,
        delivered: false,
        ...(piState.promptAttachments?.length ? { attachments: piState.promptAttachments.map(publicAttachment) } : {}),
        ...(piState.promptSkills?.length ? { skills: piState.promptSkills } : {}),
        ...(piState.promptClientMessageId ? { clientMessageId: piState.promptClientMessageId } : {}),
      }];
    } else if (pendingWakeup) {
      if (pendingWakeup.kind === 'command' && pendingWakeup.isMaintenanceCommand) {
        const cmd = pendingWakeup.commandName ?? 'command';
        const summary = cmd === 'goal' || cmd === 'goal-cancel'
          ? '正在唤醒会话并解除目标…'
          : cmd === 'clear'
            ? '正在唤醒会话并清空上下文…'
            : cmd === 'context'
              ? '正在唤醒会话并读取上下文占用…'
              : cmd === 'cost'
                ? '正在唤醒会话并读取费用统计…'
                : '正在唤醒会话并压缩上下文…';
        orderedSystemEvents.push({
          id: `a${stage.attempts}-wakeup-cmd`,
          seq: 0,
          at: pendingWakeup.at,
          afterRound: rounds.length,
          command: cmd,
          status: 'running',
          summary,
        });
      } else if (pendingWakeup.kind === 'goal' && (pendingWakeup.goalAction?.kind === 'clear' || pendingWakeup.goalAction?.kind === 'resume')) {
        orderedSystemEvents.push({
          id: `a${stage.attempts}-wakeup-goal`,
          seq: 0,
          at: pendingWakeup.at,
          afterRound: rounds.length,
          command: 'goal',
          status: 'running',
          summary: pendingWakeup.goalAction.kind === 'clear' ? '正在唤醒会话并解除目标…' : '正在唤醒会话并恢复目标…',
        });
      } else if (keepActivePending && !pendingInputs.length) {
        pendingInputs = [{
          seq: 0,
          text: pendingWakeup.label,
          at: pendingWakeup.at,
          delivered: false,
          ...(pendingWakeup.publicAttachments?.length ? { attachments: pendingWakeup.publicAttachments } : {}),
          ...(pendingWakeup.skills?.length ? { skills: pendingWakeup.skills } : {}),
          ...(pendingWakeup.clientMessageId ? { clientMessageId: pendingWakeup.clientMessageId } : {}),
        }];
      }
    } else if (stage.status !== 'completed' && record?.engine === 'codex' && !pendingInputs.length
      && !currentEntries.some(entry =>
        entry.kind === 'prompt'
        || entry.method === 'thread/compact/start'
        || entry.method === 'review/start'
        || entry.method === 'thread/goal/set'
        || entry.method === 'thread/goal/clear')) {
      // 接回来的 Codex（休眠唤醒或交接）或透明重启带 clientMessageId：第一条输入要等握手成功后才发，先存在 prompt.json
      const prompt = readCodexPrompt(record.controlDir);
      if (record.resumedFrom !== undefined || Boolean(prompt?.clientMessageId || prompt?.inputId)) {
        if (prompt?.command?.name === 'compact') {
          const running = stage.status === 'claimed' || stage.status === 'ready';
          orderedSystemEvents.push({
            id: `a${stage.attempts}-wakeup-cmd`,
            seq: 0,
            at: record.startedAt,
            afterRound: rounds.length,
            command: 'compact',
            status: running ? 'running' : 'failed',
            summary: running ? '正在唤醒会话并压缩上下文…' : '唤醒压缩上下文未完成',
          });
        } else if (prompt?.goalAction?.kind === 'clear' || prompt?.goalAction?.kind === 'resume') {
          const running = stage.status === 'claimed' || stage.status === 'ready';
          orderedSystemEvents.push({
            id: `a${stage.attempts}-wakeup-goal`,
            seq: 0,
            at: record.startedAt,
            afterRound: rounds.length,
            command: 'goal',
            status: running ? 'running' : 'failed',
            summary: prompt.goalAction.kind === 'clear'
              ? (running ? '正在唤醒会话并解除目标…' : '唤醒解除目标未完成')
              : (running ? '正在唤醒会话并恢复目标…' : '唤醒恢复目标未完成'),
          });
        } else if (prompt && keepActivePending) {
          pendingInputs = [{
            seq: 0,
            text: prompt.label ?? prompt.text,
            at: record.startedAt,
            delivered: false,
            ...(prompt.attachments?.length ? { attachments: prompt.attachments.map(publicAttachment) } : {}),
            ...(prompt.skills?.length ? { skills: prompt.skills.map(s => ({ name: s.name, ...(s.displayName ? { displayName: s.displayName } : {}), ...(s.scope ? { scope: s.scope } : {}) })) } : {}),
            ...(prompt.clientMessageId ? { clientMessageId: prompt.clientMessageId } : {}),
          }];
        }
      }
    }
    if (pendingInputs.length && stage.attempts > 1) {
      pendingInputs = pendingInputs.map(inp => (inp.attempt !== undefined ? inp : { ...inp, attempt: stage.attempts }));
    }
    const last = rounds.at(-1);
    const handedOff = Boolean(record?.handedOffAt);
    const parked = this.isParkedRecord(stage, record);
    const waking = stage.status === 'ready' && (Boolean(stage.resumeRequest) || stage.attempts > 0);
    const blocked = stage.status === 'needs_attention' || stage.status === 'failed';
    const state: SessionState = stage.status === 'completed'
      ? 'accepted'
      : handedOff
        ? 'elsewhere'
        : waking
          ? 'running'
          : parked
            ? (pendingInputs.length ? 'running' : (last?.state ?? 'waiting'))
            : stage.status === 'needs_attention' || stage.status === 'failed'
              ? 'interrupted'
              : pendingInputs.length
                ? 'running'
                : last?.state ?? 'running';
    // 汇总三引擎原生子智能体，并把活跃子代理的实时落盘时间并入 lastActivityAt，彻底消除子代理运行期误报长时无输出
    const nativeSubagents: NativeSubagentRecord[] = [...claudeNativeSubagents];
    let subagentActiveMtimeMs: number | undefined;
    if (record?.engine === 'agy') {
      const agySid = record.sessionId ?? agyState?.sessionId;
      const agySubs = this.readAgyNativeSubagents(
        agySid,
        record,
        rounds,
        state === 'running' && stage.status === 'claimed',
      );
      nativeSubagents.push(...agySubs.subagents);
      subagentActiveMtimeMs = agySubs.latestActiveMtimeMs;
      if (agySubs.activeLogPaths.length) this.activeSubagentLogPaths.set(stage.id, agySubs.activeLogPaths);
      else this.activeSubagentLogPaths.delete(stage.id);
    } else {
      this.activeSubagentLogPaths.delete(stage.id);
      if (record?.engine === 'codex') {
        nativeSubagents.push(...extractCodexNativeSubagents(rounds, state === 'running' && stage.status === 'claimed'));
      }
    }
    for (const sub of nativeSubagents) {
      if (sub.status === 'running' && sub.lastActivityAt) {
        const ms = Date.parse(sub.lastActivityAt);
        if (Number.isFinite(ms) && (subagentActiveMtimeMs === undefined || ms > subagentActiveMtimeMs)) {
          subagentActiveMtimeMs = ms;
        }
      }
    }
    const approvals = this.approvals(inbox, currentEntries);
    const waitingSince = approvals.find(approval => approval.status === 'pending')?.at ?? (record && this.ledger(record.controlDir)?.rounds.at(-1)?.at) ?? record?.lastTurnEndedAt;
    const lastActivityAt = state === 'running' && stage.status === 'claimed' && record
      ? computeRunningLastActivityAt({
          logPath: stageLogPath(this.options.dataDir, stage.id, stage.attempts),
          ackPath: join(record.controlDir, 'receipts', 'ack.json'),
          agyTranscriptPath: record.engine === 'agy' && (record.sessionId ?? agyState?.sessionId)
            ? agyTranscriptPath(this.agyHome(), (record.sessionId ?? agyState?.sessionId)!) : undefined,
          codexRolloutPath: record.engine === 'codex' ? currentRolloutPath : undefined,
          startedAt: record.startedAt,
          lastTurnEndedAt: record.lastTurnEndedAt,
          inboxEntries: currentEntries,
          lastRoundInputs: last?.inputs,
          extraActivityMs: subagentActiveMtimeMs,
        })
      : undefined;
    const isGitRepo = record?.isGitRepo !== false;
    const latestLedger = isGitRepo && record ? this.ledger(record.controlDir) : undefined;
    const totalFiles = latestLedger?.rounds.at(-1)?.totalFiles ?? latestLedger?.latestTotalFiles;
    const worktreeState: WorktreeLifecycleState = record?.worktreeState
      ?? (record?.workspaceMode !== 'local' && record?.worktree && !existsSync(record.worktree) ? 'unloaded' : 'mounted');
    // 失败重放把未送达输入显示成可重试轮次，只跨过这些占位轮，绝不跳过执行过但缺快照的轮次。
    const snapshotRound = lastExecutedRound(rounds);
    const handoffReason = !isGitRepo ? '非 Git 目录暂不支持带快照转交'
      : handedOff ? '会话在别处继续，请先接回来'
      : state === 'running' || (state !== 'interrupted' && pendingInputs.length) || approvals.some(item => item.status === 'pending')
        ? '请等当前轮结束并处理完待定输入或审批' : !snapshotRound?.diff || snapshotRound.diff.error ? snapshotRound?.diff?.error ?? '最新轮次没有完整快照，无法安全转交' : undefined;
    // 合并最新尝试上的 Codex 实时目标状态、待落定解除动作与长时提醒时间戳
    const codexGoalOptimisticPending = Boolean(
      record?.engine === 'codex'
      && record.goalPendingSeq !== undefined
      && (codexState?.goalSettledSeq ?? 0) < record.goalPendingSeq,
    );
    if (codexGoalOptimisticPending && record) {
      goalState = record.goalCleared ? undefined : cloneSessionGoalState(record.goal);
    } else if (record?.engine === 'codex' && codexState && !latestReplayGoalCleared) {
      if (codexState.goal && !(record.goalCleared && codexState.goal.status === 'complete')) {
        const prevIters = goalState?.iterations;
        const merged = cloneSessionGoalState(codexState.goal)!;
        if (prevIters !== undefined) merged.iterations = Math.max(merged.iterations ?? 0, prevIters);
        if (codexState.goalError) merged.error = redactSessionSecrets(codexState.goalError);
        goalState = merged;
      } else if (codexState.goalSettledSeq && !record.goal) {
        goalState = undefined;
      }
    }
    if (record && !record.acceptedAt) {
      if (
        goalState
        && record.goal?.status === 'usageLimited'
        && record.goal.objective === goalState.objective
        && (goalState.status === 'paused' || (goalState.status === 'active' && Date.parse(record.goal.updatedAt) >= Date.parse(goalState.updatedAt)))
      ) {
        goalState = {
          ...goalState,
          status: 'usageLimited',
          ...(record.goal.statusDetail ? { statusDetail: record.goal.statusDetail } : {}),
          updatedAt: record.goal.updatedAt,
        };
      }
      const pendingGoalAction = readJson<PendingGoalActionFile>(join(record.controlDir, 'pending-goal-action.json'));
      if (pendingGoalAction?.action === 'clear' && goalState) {
        goalState = {
          ...goalState,
          pendingAction: 'clear',
          status: goalState.status === 'active' ? 'cancelling' : goalState.status,
        };
      }
      if (goalState && record.goal?.longRunRemindedAt && record.goal.objective === goalState.objective && !goalState.longRunRemindedAt) {
        goalState = { ...goalState, longRunRemindedAt: record.goal.longRunRemindedAt };
      }
    } else if (record?.acceptedAt) {
      goalState = undefined;
    }
    const goalBlocksAccept = goalState?.status === 'active' || goalState?.status === 'cancelling';
    const blockedErrText = blocked && !parked && !handedOff
      ? (record?.exitError
          ?? readJson<{ error?: string }>(join(record?.controlDir ?? this.dir(stage), 'receipts', 'state.json'))?.error
          ?? stage.attentionReason
          ?? stage.error)
      : undefined;
    const value: Omit<LocalCockpitSession, 'permissionMode'> = {
        stageId: stage.id, attempt: stage.attempts, state, rounds,
        ...(orderedSystemEvents.length ? { systemEvents: orderedSystemEvents } : {}),
        pendingInputs,
        ...(contextUsage ? { contextUsage } : {}),
        ...(goalState ? { goal: goalState } : {}),
        ...(nativeSubagents.length ? { nativeSubagents } : {}),
        handoffReady: handoffReason ? { available: false, reason: handoffReason } : { available: true, round: snapshotRound!.number },
        ...(totalFiles ? { changes: { files: totalFiles.length, additions: totalFiles.reduce((sum, file) => sum + file.additions, 0), deletions: totalFiles.reduce((sum, file) => sum + file.deletions, 0) } } : {}),
        ...(record ? {
          ...((record.sessionId ?? agyState?.sessionId ?? piState?.sessionId) ? { sessionId: record.sessionId ?? agyState?.sessionId ?? piState?.sessionId } : {}),
          ...sessionDirectories(record),
          ...(record.branch ? { branch: record.branch } : {}),
        } : {}),
        ...(stage.resumedFrom ? { resumedFrom: stage.resumedFrom } : {}),
        ...(handedOff && record ? { handoff: { at: record.handedOffAt!, mode: record.handoffMode!, command: record.handoffCommand ?? this.handoffCommand(record), source: 'escape' as const } } : {}),
        ...(parked && record?.parkedAt ? {
          hibernated: {
            at: record.parkedAt,
            reason: record.parkedReason ?? 'idle',
            ...(record.parkedMessage ? { message: record.parkedMessage } : {}),
          },
        } : {}),
        ...(stage.status === 'claimed' && record?.retireAfterTurn ? {
          retireAfterTurn: true,
          ...(record.retireReason ? { retireReason: record.retireReason } : {}),
        } : {}),
        ...(record?.accountId ? {
          account: {
            id: record.accountId,
            label: record.isDelegationChild ? publicExecutionLabel(record.accountName ?? record.authAccountLabel) ?? '账号未确认'
              : record.accountName ?? record.authAccountLabel ?? record.accountId,
            ...(record.authAccountLabel ? { accountLabel: record.isDelegationChild ? publicExecutionLabel(record.authAccountLabel) : record.authAccountLabel } : {}),
            ...(record.accountRouteLabel ? { routeLabel: record.isDelegationChild ? publicExecutionLabel(record.accountRouteLabel) : record.accountRouteLabel } : {}),
            ...(record.accountPinned ? { pinned: true } : {}),
          },
        } : {}),
        ...(record?.rotationNotice ? { rotationNotice: record.rotationNotice } : {}),
        ...(() => {
          const pending = stage.status === 'claimed' && record && !record.switchedAt ? readJson<SessionSwitch & { blocked?: string }>(join(record.controlDir, 'switch-request.json')) : undefined;
          return pending ? { pendingSwitch: { requestId: pending.requestId, agentId: pending.agentId, requestedAt: pending.requestedAt, ...(pending.fresh ? { fresh: true } : {}),
            ...(pending.fromAgentId ? { fromAgentId: pending.fromAgentId } : {}),
            ...(pending.model && pending.model !== 'default' ? { model: pending.model } : {}),
            ...(pending.effort && pending.effort !== 'default' ? { effort: pending.effort } : {}),
            ...(pending.note ? { note: pending.note } : {}),
            ...(pending.blocked ? { blocked: pending.blocked } : {}) } } : {};
        })(),
        ...(() => {
          const lastRoundByAgent = new Map<string, number>();
          for (let i = rounds.length - 1; i >= 0; i--) {
            const r = rounds[i];
            const rid = r.agent?.id;
            if (!rid || lastRoundByAgent.has(rid)) continue;
            if (r.state !== 'running' || r.steps.length || r.conclusion) {
              lastRoundByAgent.set(rid, r.number);
            }
          }
          const seenAgents = new Set<string>();
          const nativeAgents: Record<string, { attempt: number; engine?: string; lastRound?: number; model?: string; effort?: string }> = {};
          for (let i = chain.length - 1; i >= 0; i--) {
            const entry = chain[i];
            const rec = entry.record;
            const aid = rec.agentId;
            if (!aid || seenAgents.has(aid)) continue;
            // 与 nativeSessionOf 保持完全一致：仅认每个 Agent 最新一次尝试，若最新尝试无原生会话记录则不回退旧尝试
            seenAgents.add(aid);
            const recEngine = rec.engine ?? 'claude-code';
            const recProto = this.protocolFor(recEngine, rec.protocol);
            const recAgy = recProto === 'acp' ? this.acpState(rec.controlDir, recEngine) : undefined;
            const recPi = recProto === 'pi-rpc' ? this.piState(rec.controlDir) : undefined;
            const recCodex = recEngine === 'codex' ? readCodexState(rec.controlDir) : undefined;
            const sid = rec.sessionId ?? recAgy?.sessionId ?? recPi?.sessionId ?? recCodex?.threadId;
            if (!sid) continue;
            const exists = recEngine === 'claude-code'
              ? this.sessionFileExists(sid)
              : recEngine === 'codex'
                ? codexSessionFiles(this.codexHome(), sid).length > 0
                : recProto === 'pi-rpc'
                  ? Boolean(rec.piSessionFile ?? recPi?.sessionFile)
                  : true;
            if (!exists) continue;
            const reqModel = rec.requestedModel ? normalizeRequestedModel(rec.requestedModel) : 'default';
            const runtimeModel = rec.runtimeModel ?? recAgy?.model ?? recPi?.model ?? recCodex?.model;
            const effectiveModel = reqModel !== 'default' ? reqModel : (runtimeModel ? normalizeRequestedModel(runtimeModel) : 'default');
            const reqEffort = rec.requestedEffort ? normalizeRequestedEffort(rec.requestedEffort) : 'default';
            const runtimeEffort = rec.runtimeEffort ?? recAgy?.effort ?? recPi?.effort ?? recCodex?.effort;
            const effectiveEffort = reqEffort !== 'default' ? reqEffort : (runtimeEffort ? normalizeRequestedEffort(runtimeEffort) : 'default');
            const lastRound = lastRoundByAgent.get(aid);
            nativeAgents[aid] = {
              attempt: entry.attempt,
              engine: recEngine,
              ...(lastRound !== undefined ? { lastRound } : {}),
              ...(effectiveModel !== 'default' ? { model: effectiveModel } : {}),
              ...(effectiveEffort !== 'default' ? { effort: effectiveEffort } : {}),
            };
          }
          return Object.keys(nativeAgents).length ? { nativeAgents } : {};
        })(),
        ...(waitingSince ? { waitingSince } : {}),
        ...(lastActivityAt ? { lastActivityAt } : {}),
        canAccept: (stage.status === 'claimed' || parked) && state === 'review' && !record?.acceptedAt && !pendingInputs.length && !approvals.some(item => item.status === 'pending') && !goalBlocksAccept,
        approvals,
    };
    return {
      value, currentAttemptRounds, record, agyState, piState, codexState, initialSource, beforeWakeupEvents,
      worktreeState, isGitRepo, blockedErrText,
      latestModelSeq: currentEntries.filter(entry => entry.kind === 'model').at(-1)?.seq,
      latestEffortSeq: currentEntries.filter(entry => entry.kind === 'effort').at(-1)?.seq,
      latestServiceTierSeq: currentEntries.filter(entry => entry.kind === 'service_tier').at(-1)?.seq,
    };
  }

  /** 参数、失败首轮占位与恢复能力只影响投影；外部 worktree 变化仍会重新校验 restart。 */
  private sessionProjection(
    stage: StageTask,
    entry: ReturnType<LocalStageExecutor['sessionBase']>,
    initialPermissionMode: CockpitPermissionMode,
    initialModel: string,
    initialEffort: string,
    workspaceMeta: SessionWorkspaceViewMeta | undefined,
    initialServiceTier: string,
    reuseRecovery = false,
  ): LocalCockpitSession {
    const { base } = entry;
    const { value: shared, record, currentAttemptRounds, initialSource, blockedErrText } = base;
    const blocked = stage.status === 'needs_attention' || stage.status === 'failed';
    const externalCodex = !shared.handoff && !record?.acceptedAt && stage.status !== 'completed' && record?.engine === 'codex'
      ? this.codexExternalLockStateForView(stage, record)
      : { held: false };
    const externallyHeld = externalCodex.held;
    const prior = reuseRecovery ? entry.latest : undefined;
    const resume = externallyHeld
      ? { available: false, reason: CODEX_EXTERNAL_LOCK_REASON }
      : (prior?.resume ?? (blocked ? this.resumeStateForView(stage) : { available: false, reason: '会话仍在运行或尚无可续接记录' }));
    const restart = blocked && !resume.available && !externallyHeld
      ? prior?.restart ?? this.publicRestartState(this.restartStateCoreSync(stage, resume, currentAttemptRounds))
      : undefined;
    const initialPrompt = initialSource ? workspaceMeta?.initialPrompt : undefined;
    const lastRound = shared.rounds.at(-1);
    const fallbackAt = (initialPrompt && !initialPrompt.at)
      || (blocked && !record?.exitAt && (blockedErrText || lastRound?.error || initialPrompt))
      || (!blocked && lastRound?.error && !lastRound.inputs.at(-1)?.at) ? stage.updatedAt : undefined;
    const midTurnInputCapability = record ? resolveMidTurnInputCapability(this.engineCatalog().capabilitiesFor(record.engine)) : undefined;
    const normalizedInitialModel = normalizeRequestedModel(initialModel);
    const normalizedInitialEffort = normalizeRequestedEffort(initialEffort);
    const normalizedInitialServiceTier = normalizeRequestedServiceTier(initialServiceTier);
    const faultAcctId = lastRound?.error?.accountId ?? record?.accountId;
    const faultAcctRec = faultAcctId ? this.options.engineAccounts?.getAccount(faultAcctId) : undefined;
    const engineForCatalog = record?.engine ?? 'claude-code';
    const catalogOptions = this.options.modelCatalog?.catalogForAgent({ engine: engineForCatalog })?.options;
    const catalogSignature = catalogOptions?.length
      ? catalogOptions.map(opt => `${opt.value}:${opt.defaultEffort ?? ''}:${opt.supportedEfforts?.join(',') ?? ''}:${opt.defaultServiceTier ?? ''}:${opt.serviceTiers?.map(t => `${t.id}:${t.name}:${t.description ?? ''}`).join(',') ?? ''}`).join('|')
      : '';
    const signature = JSON.stringify([
      initialPermissionMode, normalizedInitialModel, normalizedInitialEffort, normalizedInitialServiceTier,
      workspaceMeta?.mode, workspaceMeta?.baseRef, Boolean(workspaceMeta?.pinned), initialPrompt,
      fallbackAt, resume, restart, midTurnInputCapability,
      faultAcctRec?.label ?? '', faultAcctRec?.kind ?? '', catalogSignature,
      externallyHeld, externalCodex.lockMtimeIso ?? '',
    ]);
    return entry.project(signature, () => {
      const { agyState, piState, codexState, isGitRepo, latestModelSeq, latestEffortSeq, latestServiceTierSeq } = base;
      const goalState = shared.goal;
      let { rounds, state, systemEvents } = shared;
      if (externallyHeld && state !== 'accepted') {
        state = 'elsewhere';
      }
      if (initialSource && initialPrompt?.text) {
        rounds = [{
          number: 1, state: 'interrupted', steps: [],
          inputs: [{
            seq: 0, text: initialPrompt.text, at: initialPrompt.at ?? stage.updatedAt, delivered: false, attempt: stage.attempts,
            ...(initialPrompt.attachments?.length ? { attachments: initialPrompt.attachments } : {}),
            ...(initialPrompt.skills?.length ? { skills: initialPrompt.skills } : {}),
          }],
          error: {
            ...buildRoundError({ steps: [] }, stage.attentionReason ?? stage.error, { fallbackSummary: '会话启动失败' }),
            retryable: true, hadSideEffects: false, retrySource: initialSource,
          },
        }];
        if (shared.hibernated && !shared.pendingInputs.length && !shared.handoff) state = 'interrupted';
        systemEvents = systemEvents?.map((event, index) => index < base.beforeWakeupEvents ? event : { ...event, afterRound: 1 });
      }
      const last = rounds.at(-1);
      const effectiveMode: SessionWorkspaceMode = record?.workspaceMode ?? workspaceMeta?.mode ?? 'worktree';
      const worktreeState = effectiveMode === 'worktree' ? base.worktreeState : undefined;
      const workspace: LocalSessionWorkspace = {
        mode: effectiveMode,
        isGitRepo,
        ...(worktreeState ? { state: worktreeState } : {}),
        ...(record?.branch ? { branch: record.branch } : {}),
        ...(record?.userBranch ? { userBranch: record.userBranch } : {}),
        ...(workspaceMeta?.baseRef ? { baseRef: workspaceMeta.baseRef } : {}),
        ...(workspaceMeta?.pinned ? { pinned: true } : {}),
        ...(worktreeState === 'unloaded' && record?.unloadedAt ? { unloadedAt: record.unloadedAt } : {}),
        ...(worktreeState === 'unloaded' && record?.unloadReason ? { unloadReason: record.unloadReason } : {}),
        ...(record?.archiveRef ? { hasArchivedSnapshot: true } : {}),
        ...(record?.archiveDirty !== undefined ? { archiveDirty: record.archiveDirty } : {}),
        ...(record?.archiveUnmergedCommits !== undefined ? { archiveUnmergedCommits: record.archiveUnmergedCommits } : {}),
        ...(record?.appliedAt ? { appliedAt: record.appliedAt } : {}),
        ...(record?.appliedToHead ? { appliedToHead: record.appliedToHead } : {}),
        ...(record?.hookError ? { hookError: record.hookError } : {}),
      };
      let fault: SessionFault | undefined;
      if (stage.status !== 'completed' && !shared.handoff && !shared.hibernated && !externallyHeld && stage.status !== 'ready') {
        const liveRoundErr = stage.status === 'claimed' && state !== 'running' && last?.error && last.error.kind !== 'user_cancelled'
          ? last.error
          : undefined;
        const blockedClassified = blockedErrText ? classifySessionFault(blockedErrText) : undefined;
        const blockedRoundErr = blocked && last?.error && last.error.kind !== 'user_cancelled'
          ? last.error
          : undefined;
        const picked = liveRoundErr ?? (blockedRoundErr && blockedRoundErr.kind !== 'process_fatal'
          ? blockedRoundErr : blockedClassified ?? blockedRoundErr);
        if (picked) {
          const recoveryMode: SessionFault['recoveryMode'] = stage.status === 'claimed'
            ? 'live'
            : resume.available
              ? 'resume'
              : restart?.available && restart.kind === 'start'
                ? 'restart'
                : 'none';
          const recoverable = picked.kind !== 'process_fatal' && picked.kind !== 'user_cancelled' && recoveryMode !== 'none';
          const acctId = liveRoundErr?.accountId ?? blockedRoundErr?.accountId ?? record?.accountId;
          const acctRec = acctId ? this.options.engineAccounts?.getAccount(acctId) : undefined;
          const acctLabel = record?.isDelegationChild ? publicExecutionLabel(record.accountName ?? record.authAccountLabel)
            : acctRec?.label ?? record?.accountName ?? record?.authAccountLabel;
          fault = {
            kind: picked.kind,
            summary: picked.summary,
            ...(picked.detail ? { detail: picked.detail } : {}),
            at: (liveRoundErr ? last?.inputs.at(-1)?.at : record?.exitAt) ?? stage.updatedAt,
            recoverable,
            recoveryMode,
            ...(acctId ? { accountId: acctId } : {}),
            ...(acctLabel ? { accountLabel: acctLabel } : {}),
            ...(acctRec?.kind ? { accountKind: acctRec.kind } : {}),
          };
        }
      }
      const modelFields = () => {
        const engine = record?.engine ?? 'claude-code';
        const viewProto = this.protocolFor(engine, record?.protocol);
        const settledSeq = viewProto === 'acp'
          ? Math.max(record?.modelSettledSeq ?? -1, agyState?.modelSettledSeq ?? -1)
          : viewProto === 'pi-rpc'
            ? Math.max(record?.modelSettledSeq ?? -1, piState?.modelSettledSeq ?? -1)
            : (record?.modelSettledSeq ?? -1);
        const inFlightPending = viewProto !== 'codex-rpc' && Boolean(latestModelSeq !== undefined && latestModelSeq > settledSeq);
        const agyErrorCurrent = viewProto === 'acp' && !inFlightPending && Boolean(
          agyState?.modelError && (agyState.modelErrorSeq === 0 || (latestModelSeq !== undefined && agyState.modelErrorSeq === latestModelSeq)),
        );
        const piErrorCurrent = viewProto === 'pi-rpc' && !inFlightPending && Boolean(
          piState?.modelError && (piState.modelErrorSeq === 0 || (latestModelSeq !== undefined && piState.modelErrorSeq === latestModelSeq)),
        );
        const requested = normalizeRequestedModel(
          (agyErrorCurrent && agyState?.requestedModel ? agyState.requestedModel : undefined)
          ?? (piErrorCurrent && piState?.requestedModel ? piState.requestedModel : undefined)
          ?? record?.requestedModel
          ?? normalizedInitialModel,
        );
        const value = record?.runtimeModel ?? (viewProto === 'acp' ? agyState?.model : viewProto === 'pi-rpc' ? piState?.model : viewProto === 'codex-rpc' ? codexState?.model : undefined);
        const source = value ? (record?.runtimeModelSource ?? (viewProto === 'acp' ? 'acp' as const : viewProto === 'pi-rpc' ? 'pi-rpc' as const : viewProto === 'codex-rpc' ? 'codex' as const : 'claude' as const)) : undefined;
        const rawOptions = record?.runtimeModelOptions
          ?? (viewProto === 'acp'
            ? agyState?.modelOptions?.map(opt => ({ value: opt.value, label: opt.name?.trim() || opt.value, source: 'cli' as const }))
            : viewProto === 'pi-rpc'
              ? piState?.modelOptions?.map(opt => ({
                value: opt.value,
                label: opt.name?.trim() || opt.value,
                source: 'cli' as const,
                ...(opt.reasoning !== false && piState.effortOptions?.length ? { supportedEfforts: [...piState.effortOptions] } : {}),
              }))
              : undefined);
        const options = this.enrichRuntimeModelOptions(engine, rawOptions);
        const interruptedEditable = this.isInterruptedEditable(stage, record, { resume, restart });
        const acpSwitchable = Boolean(
          ((agyState?.modelConfigId || agyState?.modelSwitchMethod === 'set_model') && (agyState?.modelOptions?.length || record?.runtimeModelOptions?.length))
          || interruptedEditable,
        );
        const piSwitchable = Boolean(
          piState?.ready || interruptedEditable,
        );
        const elsewhereNow = Boolean(record?.handedOffAt) || externallyHeld;
        const switchable = (stage.status === 'claimed' || interruptedEditable) && !elsewhereNow && !record?.acceptedAt
          && (viewProto === 'acp' ? acpSwitchable : viewProto === 'pi-rpc' ? piSwitchable : true);
        const modelError = record?.modelError ?? (agyErrorCurrent ? agyState?.modelError : piErrorCurrent ? piState?.modelError : undefined);
        const pending = viewProto === 'codex-rpc'
          ? Boolean(value && (requested === 'default' ? (codexState?.initialModel && value !== codexState.initialModel) : value !== requested))
          : inFlightPending;

        // 思考强度（按当前有效模型动态计算支持档位与默认档；切模型在途时不混入旧模型 runtimeEffort / effortOptions）
        const effortSettledSeq = viewProto === 'acp'
          ? Math.max(record?.effortSettledSeq ?? -1, agyState?.effortSettledSeq ?? -1)
          : viewProto === 'pi-rpc'
            ? Math.max(record?.effortSettledSeq ?? -1, piState?.effortSettledSeq ?? -1)
            : (record?.effortSettledSeq ?? -1);
        const pendingEffortSync = viewProto === 'acp' && record?.pendingEffortAfterModelSeq !== undefined && settledSeq < record.pendingEffortAfterModelSeq;
        const effortInFlightPending = viewProto !== 'codex-rpc' && (Boolean(latestEffortSeq !== undefined && latestEffortSeq > effortSettledSeq) || pendingEffortSync);
        const agyEffortErrorCurrent = viewProto === 'acp' && !effortInFlightPending && Boolean(
          agyState?.effortError && (agyState.effortErrorSeq === 0 || (latestEffortSeq !== undefined && agyState.effortErrorSeq === latestEffortSeq)),
        );
        const piEffortErrorCurrent = viewProto === 'pi-rpc' && !effortInFlightPending && Boolean(
          piState?.effortError && (piState.effortErrorSeq === 0 || (latestEffortSeq !== undefined && piState.effortErrorSeq === latestEffortSeq)),
        );
        const effortRequested = normalizeRequestedEffort(
          (agyEffortErrorCurrent && agyState?.requestedEffort ? agyState.requestedEffort : undefined)
          ?? (piEffortErrorCurrent && piState?.requestedEffort ? piState.requestedEffort : undefined)
          ?? record?.requestedEffort
          ?? normalizedInitialEffort,
        );
        const effectiveModelForEffort = requested !== 'default' ? requested : (typeof value === 'string' && value.trim() ? value.trim() : 'default');
        const effortMeta = this.resolveEffortMeta(engine, effectiveModelForEffort, options, viewProto === 'acp' ? agyState?.effortOptions : viewProto === 'pi-rpc' ? piState?.effortOptions : undefined, {
          agyEffortsModel: viewProto === 'acp' ? agyState?.effortOptionsModel : undefined,
          modelPending: inFlightPending,
        });
        const rawEffortValue = inFlightPending
          ? undefined
          : (record?.runtimeEffort ?? (viewProto === 'acp' ? (agyState?.effortOptionsModel === effectiveModelForEffort || requested === 'default' ? agyState?.effort : undefined) : viewProto === 'pi-rpc' ? piState?.effort : viewProto === 'codex-rpc' ? codexState?.effort : undefined));
        const effortValue = typeof rawEffortValue === 'string' && rawEffortValue.trim()
          && (!effortMeta.supported?.length || effortMeta.supported.includes(rawEffortValue.trim().toLowerCase()))
          ? rawEffortValue.trim().toLowerCase()
          : undefined;
        const acpEffortSwitchable = Boolean((agyState?.effortConfigId || interruptedEditable || inFlightPending) && (effortMeta.supported?.length ?? 0) > 1);
        const piEffortSwitchable = Boolean((piState?.ready || interruptedEditable) && (effortMeta.supported?.length ?? 0) > 1);
        const effortSwitchable = (stage.status === 'claimed' || interruptedEditable) && !elsewhereNow && !record?.acceptedAt
          && (viewProto === 'acp' ? acpEffortSwitchable : viewProto === 'pi-rpc' ? piEffortSwitchable : true)
          && (effortMeta.supported ? effortMeta.supported.length > 1 : (viewProto !== 'acp' && viewProto !== 'pi-rpc'));
        const effortError = record?.effortError ?? (agyEffortErrorCurrent ? agyState?.effortError : piEffortErrorCurrent ? piState?.effortError : undefined);
        const effortPending = viewProto === 'codex-rpc'
          ? (effortRequested === 'default'
            ? Boolean(effortValue && (!effortMeta.defaultEffort || effortValue !== effortMeta.defaultEffort))
            : effortValue !== effortRequested)
          : effortInFlightPending;

        // 速度档位（Fast / Ultrafast；仅 Claude Code / Codex 支持）
        const supportsTierEngine = engine === 'claude-code' || engine === 'codex';
        const serviceTierSettledSeq = record?.serviceTierSettledSeq ?? -1;
        const serviceTierInFlightPending = engine === 'claude-code' && Boolean(latestServiceTierSeq !== undefined && latestServiceTierSeq > serviceTierSettledSeq);
        const serviceTierRequested = !supportsTierEngine
          ? 'default'
          : normalizeRequestedServiceTier(record?.requestedServiceTier ?? normalizedInitialServiceTier);
        const serviceTierMeta = this.resolveServiceTierMeta(engine, effectiveModelForEffort, options);
        const rawServiceTierValue = inFlightPending
          ? undefined
          : (record?.runtimeServiceTier ?? (engine === 'codex' && typeof codexState?.serviceTier === 'string' ? codexState.serviceTier : undefined));
        const cleanedServiceTierValue = typeof rawServiceTierValue === 'string' ? rawServiceTierValue.trim().toLowerCase() : '';
        const serviceTierValue = cleanedServiceTierValue && cleanedServiceTierValue !== 'default' && cleanedServiceTierValue !== 'standard'
          ? cleanedServiceTierValue
          : undefined;
        const codexGoalActive = engine === 'codex' && stage.status === 'claimed' && goalState?.status === 'active';
        const serviceTierSwitchable = (stage.status === 'claimed' || interruptedEditable)
          && !elsewhereNow
          && !record?.acceptedAt
          && supportsTierEngine
          && !codexGoalActive
          && Boolean(serviceTierMeta.supported?.length);
        const serviceTierDisabledReason = codexGoalActive
          ? '目标自主续轮中暂不可切换速度档位，暂停或结束后可切换'
          : (engine === 'claude-code' ? record?.serviceTierDisabledReason : undefined);
        const serviceTierError = record?.serviceTierError;
        const serviceTierPending = engine === 'codex'
          ? (serviceTierRequested === 'default'
            ? Boolean(serviceTierValue && serviceTierValue !== serviceTierMeta.defaultServiceTier)
            : serviceTierValue !== serviceTierRequested)
          : serviceTierInFlightPending;

        return {
          model: {
            requested,
            ...(typeof value === 'string' && value.trim() ? { value: value.trim(), ...(source ? { source } : {}) } : {}),
            ...(options?.length ? { options } : {}),
            switchable,
            ...(pending ? { pending: true } : {}),
            ...(engine === 'codex' ? { appliesNextTurn: true } : {}),
            ...(modelError ? { error: modelError } : {}),
          },
          effort: {
            requested: effortRequested,
            ...(typeof effortValue === 'string' && effortValue.trim() ? { value: effortValue.trim() } : {}),
            ...(effortMeta.supported?.length ? { supported: effortMeta.supported } : {}),
            ...(effortMeta.defaultEffort ? { defaultEffort: effortMeta.defaultEffort } : {}),
            switchable: effortSwitchable,
            ...(effortPending ? { pending: true } : {}),
            ...(engine === 'codex' ? { appliesNextTurn: true } : {}),
            ...(effortError ? { error: effortError } : {}),
          },
          serviceTier: {
            requested: serviceTierRequested,
            ...(serviceTierValue ? { value: serviceTierValue } : {}),
            ...(serviceTierMeta.supported?.length ? { supported: serviceTierMeta.supported } : {}),
            ...(serviceTierMeta.defaultServiceTier ? { defaultServiceTier: serviceTierMeta.defaultServiceTier } : {}),
            ...(engine === 'claude-code' && record?.serviceTierState ? { state: record.serviceTierState } : {}),
            ...(serviceTierDisabledReason ? { disabledReason: serviceTierDisabledReason } : {}),
            switchable: serviceTierSwitchable,
            ...(serviceTierPending ? { pending: true } : {}),
            ...(engine === 'codex' ? { appliesNextTurn: true } : {}),
            ...(serviceTierError ? { error: serviceTierError } : {}),
          },
        };
      };
      const { hibernated: sharedHibernated, ...sharedWithoutHibernated } = shared;
      return {
        ...sharedWithoutHibernated,
        ...(!externallyHeld && sharedHibernated ? { hibernated: sharedHibernated } : {}),
        ...(externallyHeld && record ? {
          handoff: {
            at: externalCodex.lockMtimeIso ?? record.parkedAt ?? record.lastTurnEndedAt ?? record.startedAt,
            mode: 'now' as const,
            command: this.handoffCommand(record),
            source: 'external' as const,
          },
          canAccept: false,
          handoffReady: { available: false, reason: '会话正在外部 Codex 中继续，请先退出后再操作' },
        } : {}),
        state, rounds, workspace, resume,
        ...(systemEvents ? { systemEvents } : {}),
        ...(restart ? { restart } : {}),
        ...(fault ? { fault } : {}),
        ...(midTurnInputCapability ? { midTurnInputCapability } : {}),
        permissionMode: coerceStoredPermissionMode(record?.permissionMode ?? agyState?.permissionMode ?? initialPermissionMode),
        ...modelFields(),
      };
    });
  }

  private sessionChain(stage: StageTask): Array<{ attempt: number; dir: string; record: LocalRecord }> {
    const chain: Array<{ attempt: number; dir: string; record: LocalRecord }> = [];
    const seen = new Set<number>();
    let attempt = this.effectiveAttempt(stage)?.attempt ?? stage.attempts;
    while (attempt > 0 && !seen.has(attempt) && chain.length < MAX_SESSION_CHAIN_DEPTH) {
      seen.add(attempt);
      const dir = join(this.options.dataDir, 'control', `${stage.id}-a${attempt}`);
      const record = this.readLocalRecordCached(join(dir, 'local.json'));
      if (!record) break;
      chain.unshift({ attempt, dir, record });
      if (!record.resumedFrom) break;
      attempt = record.resumedFrom;
    }
    return chain;
  }

  private sessionFileExists(sessionId: string): boolean {
    return claudeSessionExists(this.claudeHome(), sessionId);
  }

  /** 只读取已接入账号与已知目录，不做网络探测，不将连接配置交给桌面。 */
  collaborationRoutes(agent: AgentConfig, projectId: string): Route[] {
    return this.collaborationRoutesForAgents([agent], projectId);
  }

  /** 批量生成多个 Agent 的可用协作组合：一次预取引擎/账号/项目策略，消除 N×6 次重复 SQLite 查询与 O(M²) 模型扫描。 */
  collaborationRoutesForAgents(agents: readonly AgentConfig[], projectId: string): Route[] {
    if (!agents.length) return [];
    const registry = this.options.engineAccounts;
    const enginesByKey = new Map<string, LocalEngineRecord>();
    const accountsByEngine = new Map<string, LocalAccountRecord[]>();
    let policiesByEngine: Record<string, ProjectAccountPolicy> | undefined;
    if (registry) {
      const allEngines = registry.listEngines();
      for (const e of allEngines) enginesByKey.set(e.engine, e);
      for (const acct of registry.listAccounts()) {
        let list = accountsByEngine.get(acct.engine);
        if (!list) { list = []; accountsByEngine.set(acct.engine, list); }
        list.push(acct);
      }
      policiesByEngine = registry.listProjectPolicies(projectId, allEngines);
    }
    const routes: Route[] = [];
    for (const agent of agents) {
      const { engine } = agent;
      const capabilities = this.engineCatalog().get(engine)?.capabilities;
      if (!isSessionModelEngine(engine) || !capabilities?.collaboration.asChild) continue;
      const tier = capabilities.collaboration.safetyTier === 'L1-sandbox' ? 1 : capabilities.collaboration.safetyTier === 'L2-host-gate' ? 2 : 3;
      const eng = enginesByKey.get(engine);
      if (eng && !eng.enabled) continue;
      const accounts = eng ? (accountsByEngine.get(engine) ?? []) : [];
      const policy = eng ? policiesByEngine?.[engine] : undefined;
      const catalog = this.options.modelCatalog?.catalogForAgent({ engine, model: agent.model, models: agent.models, modelPrefs: eng?.modelPrefs });
      const catalogOptByModel = new Map((catalog?.options ?? []).map(o => [o.value, o]));
      const order = this.options.accountPool && eng
        ? this.options.accountPool.failoverOrder(engine, agent.model, { engineRecord: eng, accounts })
        : [];
      const accountById = new Map(accounts.map(a => [a.id, a]));
      const pool: Array<LocalAccountRecord | undefined> = [...new Set([...order.map(a => a.id), ...accounts.map(a => a.id)])]
        .map(id => accountById.get(id));
      if (!accounts.length && (!policy || (!policy.blockRelays && policy.mode === 'inherit'))) pool.push(undefined);
      const relayGroupByBaseUrl = new Map<string, string>();
      for (const b of accounts) {
        if (!b.baseUrl) continue;
        const norm = b.baseUrl.replace(/\/+$/, '');
        const prev = relayGroupByBaseUrl.get(norm);
        if (!prev || b.id < prev) relayGroupByBaseUrl.set(norm, b.id);
      }
      const displayName = engine === 'agy' && agent.role.trim().toLowerCase() === 'agy' ? 'Antigravity' : (agent.role || agent.id);
      for (const a of pool) {
        if (a && (!a.enabled || (policy && policy.mode !== 'inherit' && !policy.allowedAccountIds.includes(a.id))
          || (policy?.blockRelays && isRelayAccount(a)))) continue;
        const acct = a && this.options.modelCatalog?.accountCatalog(engine, a.id);
        const acctOptByModel = acct?.options.length ? new Map(acct.options.map(o => [o.value, o])) : undefined;
        const acctOptions = acct?.options.length
          ? applyModelPreferences(acct.options, eng?.modelPrefs, modelId => ({ value: modelId, label: modelId })).options
          : undefined;
        const explicit = a?.config?.models?.length ? a.config.models : acctOptions?.map(o => o.value);
        const configured = a?.config?.defaultModel ?? eng?.modelPrefs?.defaultModel ?? acct?.detectedDefault;
        const preferred = configured ?? (agent.model && agent.model !== 'default' ? agent.model : catalog?.resolvedDefaultModel);
        const models = explicit?.length ? [...explicit] : a && isRelayAccount(a) ? [configured ?? 'default']
          : [...(catalog?.options.map(o => o.value) ?? agent.models ?? [])];
        if (preferred && (!explicit?.length && (!a || !isRelayAccount(a) || configured) || models.includes(preferred))) models.unshift(preferred);
        const known = [...new Set(models.filter(m => m && m !== 'default'))];
        const routeLabel = publicExecutionLabel(a?.routeLabel ?? acct?.routeLabel) ?? (a && isRelayAccount(a) ? '中转渠道' : a ? '官方渠道' : '本机配置');
        const accountLabel = publicExecutionLabel(a?.label) ?? '本机默认';
        const group = a?.baseUrl ? relayGroupByBaseUrl.get(a.baseUrl.replace(/\/+$/, '')) : undefined;
        const channel = a && isRelayAccount(a) ? `relay:${group ?? routeLabel}` : 'native';
        const unavailable = a && a.status !== 'ready' ? (a.status === 'cooling' ? `冷却中${a.cooldownUntil ? ` · ${a.cooldownUntil}` : ''}`
          : a.status === 'auth_expired' ? '认证失效' : '未登录') : undefined;
        const unverified = !acct?.probedAt || !!acct?.error;
        const cannotPinModel = capabilities.modelSwitch === 'none';
        const fixedAccount = !!eng && !eng.rotationEnabled;
        for (const model of cannotPinModel || !known.length ? ['default'] : known) {
          const opt = acctOptByModel?.get(model) ?? catalogOptByModel.get(model);
          const supported = capabilities.effort
            ? normalizeEffortLevels([
              ...(opt?.supportedEfforts ?? []),
              ...(opt?.defaultEffort ? [opt.defaultEffort] : []),
            ])
            : undefined;
          const efforts: Array<string | undefined> = supported?.length ? supported : [undefined];
          const defaultEffort = supported?.length
            ? (opt?.defaultEffort && supported.includes(opt.defaultEffort) ? opt.defaultEffort
              : supported.includes('high') ? 'high' : supported.includes('medium') ? 'medium' : supported[0])
            : undefined;
          for (const effort of efforts) {
            const id = [agent.id, engine, model, effort ?? '', a?.id ?? '', channel].map(encodeURIComponent).join('|');
            routes.push({ id, agentId: agent.id, name: displayName, engine, tier, model, effort,
              ...(defaultEffort && effort === defaultEffort ? { defaultEffort: true } : {}),
              accountId: a?.id, accountLabel, channel, routeLabel, unavailable, unverified,
              ...(cannotPinModel ? { cannotPinModel: true } : {}),
              fixedAccount });
          }
        }
      }
    }
    return routes;
  }

  private engineCatalog() {
    return this.options.engineAccounts?.catalog ?? DEFAULT_AGENT_CATALOG;
  }

  private protocolFor(engine: string, recordProtocol?: EngineProtocol): EngineProtocol {
    if (recordProtocol) return recordProtocol;
    if (engine === 'claude-code') return 'claude-stream';
    if (engine === 'codex') return 'codex-rpc';
    return this.engineCatalog().get(engine)?.protocol ?? 'acp';
  }

  private resolveLaunchCommand(engine: string, registryCommand: string[] | undefined, resolveEnv: NodeJS.ProcessEnv): string[] {
    if (registryCommand?.length) {
      return engine === 'codex' ? resolveCodexCommand(registryCommand, resolveEnv) : registryCommand;
    }
    const override = this.options.engineCommands?.[engine];
    if (override?.length) {
      return engine === 'codex' ? resolveCodexCommand(override, resolveEnv) : override;
    }
    if (engine === 'agy') return this.options.agyCommand ?? ['agy', 'acp'];
    if (engine === 'codex') return resolveCodexCommand(this.options.codexCommand, resolveEnv);
    if (engine === 'claude-code') return this.options.command ?? ['claude'];
    const spec = this.engineCatalog().get(engine);
    if (spec?.detect.binaries[0]) {
      return [spec.detect.binaries[0], ...spec.launch.defaultArgs];
    }
    return [engine];
  }

  private acpState(controlDir: string, engine?: string): AcpState | undefined {
    return readAcpState(controlDir, engine);
  }

  private piState(controlDir: string): PiRpcState | undefined {
    return readPiRpcState(controlDir);
  }

  private agyState(controlDir: string): AcpState | undefined {
    return readAcpState(controlDir, 'agy');
  }

  /** 返回活跃或历史会话的 worktree 路径（供 / 菜单合并当前 worktree 项目级 Skill） */
  sessionWorktree(stage: StageTask): string | undefined {
    return this.effectiveAttempt(stage)?.record.worktree;
  }

  /** 返回 agy 活跃会话通过 ACP available_commands_update 上报的运行时命令列表 */
  sessionRuntimeCommands(stage: StageTask): RuntimeCommandInfo[] | undefined {
    const record = this.effectiveAttempt(stage)?.record;
    if (record?.engine !== 'agy') return undefined;
    return this.agyState(record.controlDir)?.availableCommands;
  }

  private agyHome(): string {
    return this.options.env?.HOME ?? process.env.HOME ?? homedir();
  }

  /** 只核对当前尝试，不读正文、不构建整条链。采集失败时交给详情读取处理。 */
  sessionProgressVersion(stageId: string, attempt: number): string | undefined {
    if (attempt < 1) return;
    const dir = join(this.options.dataDir, 'control', stageId + '-a' + attempt);
    try {
      return [stageLogPath(this.options.dataDir, stageId, attempt), join(dir, 'receipts', 'ack.json'),
        join(dir, 'inbox'), join(dir, 'approvals'), join(dir, 'receipts', 'state.json')].map(fileVersion).join('|');
    } catch { return; }
  }

  private sessionBaseSignature(
    stage: StageTask,
    chain: Array<{ attempt: number; dir: string; record: LocalRecord }>,
  ): string {
    const attempts = chain.map(({ attempt, dir, record }) => {
      const log = stageLogPath(this.options.dataDir, stage.id, attempt);
      const logVer = fileVersion(log);
      const paths = [
        join(dir, 'local.json'),
        join(dir, 'round-snapshots.json'),
        join(dir, 'receipts', 'state.json'),
        join(dir, 'receipts', 'ack.json'),
        join(dir, 'receipts', 'request-metrics.jsonl'),
        join(dir, 'inbox'),
        join(dir, 'approvals'),
        join(dir, 'handoff-request.json'),
        join(dir, 'pending-wakeup.json'),
        join(dir, 'failed-wakeups.json'),
        join(dir, 'pending-goal-action.json'),
        join(dir, 'retire-request.json'),
        join(dir, 'switch-request.json'),
      ];
      if (!logVer) paths.push(`${log}.gz`);
      const sigProto = this.protocolFor(record.engine, record.protocol);
      if (sigProto === 'acp') paths.push(join(dir, acpStateFileForEngine(record.engine)));
      else if (sigProto === 'pi-rpc') paths.push(join(dir, PI_RPC_STATE_FILE));
      else if (record.engine === 'codex') paths.push(join(dir, 'codex.json'));
      const rollout = record.engine === 'codex' ? this.codexRolloutPath(record) : undefined;
      if (rollout) paths.push(rollout);
      if (record.engine === 'agy') {
        const agySessionId = record.sessionId ?? this.agyState(dir)?.sessionId;
        if (agySessionId) paths.push(this.resolveAgyTranscriptFile(agySessionId, record) ?? agyTranscriptPath(this.agyHome(), agySessionId));
      }
      if (record.handedOffAt && record.sessionId) {
        const transcript = record.engine === 'agy' ? agyTranscriptPath(this.agyHome(), record.sessionId)
          : record.engine === 'codex' ? rollout : claudeSessionPath(this.claudeHome(), record.sessionId);
        if (transcript) paths.push(transcript);
      }
      return [attempt, `${log}:${logVer ?? '-'}`, ...paths.map(path => `${path}:${fileVersion(path) ?? '-'}`)];
    });
    const retriedVer = fileVersion(this.retriedFilePath(stage.id)) ?? '-';
    const restartInputVer = `${fileVersion(this.restartInputFilePath(stage.id)) ?? '-'}:${fileVersion(this.failedRestartsFilePath(stage.id)) ?? '-'}`;
    const preWakeupVer = !chain.length ? (fileVersion(join(this.dir(stage), 'pending-wakeup.json')) ?? '-') : '-';
    const subLogPaths = this.activeSubagentLogPaths.get(stage.id) ?? [];
    const subVers = subLogPaths.length ? subLogPaths.map(p => `${p}:${fileVersion(p) ?? '-'}`) : null;
    return JSON.stringify([replayStageKey(stage),
      retriedVer, restartInputVer, preWakeupVer, subVers, attempts]);
  }

  private codexHome(): string {
    return this.options.env?.CODEX_HOME ?? process.env.CODEX_HOME ?? join(this.options.env?.HOME ?? process.env.HOME ?? homedir(), '.codex');
  }

  /**
   * 这次尝试的 Codex rollout 文件。会话签名每次刷新都会对链上每个 Codex 尝试调一次，
   * 所以先用已知位置（交出时记下的 / codex.json 里 Codex 报告的 sessionPath），都不可用时才遍历整个 sessions 目录
   * （本机 133 个目录约 6～20ms 一次，会话流每秒最多推 20 次）。遍历结果按线程缓存 10 秒，找不到也缓存
   * （rollout 被 Codex 归档移走后会一直找不到）；新线程靠 codex.json 的 sessionPath 立即命中，不受缓存影响。
   */
  private codexRolloutPath(record: LocalRecord, preferred?: string): string | undefined {
    const state = readCodexState(record.controlDir);
    const threadId = record.sessionId ?? state.threadId;
    if (!threadId) return undefined;
    const home = this.codexHome();
    if (preferred && isCodexRolloutFile(home, threadId, preferred)) return preferred;
    if (state.sessionPath && isCodexRolloutFile(home, threadId, state.sessionPath)) return state.sessionPath;
    const cached = this.codexRolloutCache.get(threadId);
    if (cached && Date.now() - cached.checkedAt < 10_000 && (!cached.path || existsSync(cached.path))) return cached.path;
    // 文件可能在遍历与 stat 之间被 Codex 归档移走：stat 失败的按最旧处理，不抛出
    const mtime = (path: string) => { try { return statSync(path).mtimeMs; } catch { return 0; } };
    const path = codexSessionFiles(home, threadId).sort((a, b) => mtime(b) - mtime(a))[0];
    this.codexRolloutCache.delete(threadId);
    this.codexRolloutCache.set(threadId, { ...(path ? { path } : {}), checkedAt: Date.now() });
    if (this.codexRolloutCache.size > 200) this.codexRolloutCache.delete(this.codexRolloutCache.keys().next().value!);
    return path;
  }

  private ownCodexLockHolderOptions(record: LocalRecord): { relayPid?: number; cliPid?: number; isOwned: (pid: number) => boolean } {
    const receipt = readJson<{ pid?: number; pidIdentity?: string }>(join(record.controlDir, 'receipts', 'state.json'));
    const ownCliPid = record.cliPid ?? receipt?.pid;
    const ownCliIdentity = record.cliIdentity ?? receipt?.pidIdentity;
    const { relay, cli } = this.processStates(record, record.controlDir);
    const liveRelayPid = relay === 'alive' ? record.relayPid : undefined;
    const liveCliPid = ownCliPid !== undefined
      && (cli === 'alive' || (cli === 'starting' && this.processState(ownCliPid, ownCliIdentity) === 'alive'))
      ? ownCliPid
      : undefined;
    return {
      relayPid: liveRelayPid,
      cliPid: liveCliPid,
      isOwned: pid => this.isOwnedByCockpit(pid, liveRelayPid, liveCliPid),
    };
  }

  private storeCodexExternalLockCache(
    stageId: string,
    entry: { lockPath: string; lockSig: string; held: boolean; lockMtimeIso?: string },
  ): void {
    const prev = this.codexExternalLockCache.get(stageId);
    const changed = !prev || prev.held !== entry.held || prev.lockPath !== entry.lockPath;
    this.codexExternalLockCache.set(stageId, { ...entry, checkedAt: Date.now() });
    if (this.codexExternalLockCache.size > 200) {
      this.codexExternalLockCache.delete(this.codexExternalLockCache.keys().next().value!);
    }
    if (changed) {
      this.sessionCache.delete(stageId);
      this.resumeViewCache.delete(stageId);
      this.notifySessionChange(stageId, { immediate: true });
    }
  }

  private async refreshCodexExternalLockAsync(
    stage: StageTask,
    record: LocalRecord,
    lockPath: string,
    lockSig: string,
  ): Promise<boolean> {
    try {
      const pids = await readCodexLockHolderPidsAsync(lockPath);
      const holders = findExternalCodexLockHolderPids(pids, this.ownCodexLockHolderOptions(record));
      const held = holders.length > 0;
      const currentSig = fileVersion(lockPath);
      if (!currentSig) {
        const prev = this.codexExternalLockCache.get(stage.id);
        this.codexExternalLockCache.delete(stage.id);
        if (prev?.held) {
          this.sessionCache.delete(stage.id);
          this.resumeViewCache.delete(stage.id);
          this.notifySessionChange(stage.id, { immediate: true });
        }
        return false;
      }
      this.storeCodexExternalLockCache(stage.id, {
        lockPath,
        lockSig: currentSig,
        held,
        ...(held ? { lockMtimeIso: codexLockMtimeIso(lockPath) } : {}),
      });
      return held;
    } catch {
      const latest = this.codexExternalLockCache.get(stage.id);
      if (latest && latest.lockPath === lockPath) {
        latest.refreshing = false;
        latest.checkedAt = Date.now();
      }
      return latest?.held ?? false;
    }
  }

  private codexExternalLockStateForView(
    stage: StageTask,
    record: LocalRecord | undefined,
  ): { held: boolean; lockMtimeIso?: string } {
    if (!record || record.engine !== 'codex' || record.acceptedAt || stage.status === 'completed' || stage.status === 'claimed') {
      return { held: false };
    }
    const sessionId = record.sessionId ?? readCodexState(record.controlDir).threadId;
    if (!sessionId) return { held: false };
    const lockPath = codexThreadLockPath(this.codexHome(), sessionId);
    const lockSig = fileVersion(lockPath);
    if (!lockSig) {
      const prev = this.codexExternalLockCache.get(stage.id);
      if (prev) {
        this.codexExternalLockCache.delete(stage.id);
        if (prev.held) {
          this.sessionCache.delete(stage.id);
          this.resumeViewCache.delete(stage.id);
          this.notifySessionChange(stage.id, { immediate: true });
        }
      }
      return { held: false };
    }
    const ttl = Math.min(this.options.resumeViewCacheTtlMs ?? DEFAULT_RESUME_VIEW_CACHE_TTL_MS, 3_000);
    const cached = this.codexExternalLockCache.get(stage.id);
    if (cached && cached.lockPath === lockPath && cached.lockSig === lockSig && Date.now() - cached.checkedAt < ttl) {
      return { held: cached.held, lockMtimeIso: cached.lockMtimeIso };
    }
    if (!cached?.refreshing) {
      const placeholder = {
        lockPath,
        lockSig,
        held: cached?.lockPath === lockPath ? cached.held : false,
        ...(cached?.lockPath === lockPath && cached.lockMtimeIso ? { lockMtimeIso: cached.lockMtimeIso } : {}),
        checkedAt: cached?.checkedAt ?? 0,
        refreshing: true,
      };
      this.codexExternalLockCache.set(stage.id, placeholder);
      void this.refreshCodexExternalLockAsync(stage, record, lockPath, lockSig);
    }
    return cached?.lockPath === lockPath
      ? { held: cached.held, lockMtimeIso: cached.lockMtimeIso }
      : { held: false };
  }

  /** 主动异步刷新单会话 Codex 外部写入锁状态（无 `.lock` 文件时零子进程、立即返回 false）。 */
  async refreshExternalCodexLock(stage: StageTask): Promise<boolean> {
    if (stage.status === 'completed' || stage.status === 'claimed') return false;
    const record = this.effectiveAttempt(stage)?.record;
    if (!record || record.engine !== 'codex' || record.acceptedAt) return false;
    const sessionId = record.sessionId ?? readCodexState(record.controlDir).threadId;
    if (!sessionId) return false;
    const lockPath = codexThreadLockPath(this.codexHome(), sessionId);
    const lockSig = fileVersion(lockPath);
    if (!lockSig) {
      const prev = this.codexExternalLockCache.get(stage.id);
      if (prev) {
        this.codexExternalLockCache.delete(stage.id);
        if (prev.held) {
          this.sessionCache.delete(stage.id);
          this.resumeViewCache.delete(stage.id);
          this.notifySessionChange(stage.id, { immediate: true });
        }
      }
      return false;
    }
    return this.refreshCodexExternalLockAsync(stage, record, lockPath, lockSig);
  }

  /** 供激活会话 SSE 低频巡检非 `claimed` 会话的外部 rollout / transcript / 锁状态变化（零阻塞）。 */
  externalSessionVersion(stage: StageTask): string | undefined {
    if (stage.status === 'completed' || stage.status === 'claimed') return undefined;
    const record = this.effectiveAttempt(stage)?.record;
    if (!record || record.acceptedAt) return undefined;
    if (record.engine === 'codex') {
      const lock = this.codexExternalLockStateForView(stage, record);
      const rollout = this.codexRolloutPath(record);
      const rolloutVer = rollout ? (fileVersion(rollout) ?? '-') : '-';
      return `codex:${rolloutVer}:${lock.held ? 1 : 0}`;
    }
    if (record.handedOffAt && record.sessionId) {
      const transcript = record.engine === 'agy'
        ? agyTranscriptPath(this.agyHome(), record.sessionId)
        : claudeSessionPath(this.claudeHome(), record.sessionId);
      const ver = transcript ? (fileVersion(transcript) ?? '-') : '-';
      return `${record.engine}:${ver}`;
    }
    return undefined;
  }

  /** 同时检查 CLI `codex resume <id>` 进程与 `<CODEX_HOME>/thread-writer-locks/<id>.lock` 活跃写入句柄（覆盖 Codex 桌面端 app-server）。 */
  private assertNoExternalCodexSessionProcess(record: LocalRecord, options?: { skipLockCheck?: boolean }): void {
    if (!record.sessionId) throw new Error('Codex 会话还没有 thread id，不能续接');
    let lines: string;
    try { lines = execFileSync('ps', ['-axo', 'pid=,command='], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }); }
    catch { throw new Error('无法检查其他 Codex 终端会话进程，请确认终端已退出'); }
    const own = this.ownCodexLockHolderOptions(record);
    for (const line of lines.split('\n')) {
      const match = /^\s*(\d+)\s+(.+)$/.exec(line);
      if (!match) continue;
      const pid = Number(match[1]);
      if (pid === process.pid || pid === record.relayPid || pid === record.cliPid || own.isOwned(pid)) continue;
      if (match[2].includes(record.sessionId) && /\bcodex\b/i.test(match[2]) && /\bresume\b/.test(match[2]) && processAlive(pid))
        throw new Error('Codex 会话仍在终端中运行，退出后再接回来');
    }
    if (options?.skipLockCheck) return;
    const lockPath = codexThreadLockPath(this.codexHome(), record.sessionId);
    const pids = readCodexLockHolderPidsSync(lockPath);
    if (findExternalCodexLockHolderPids(pids, own).length > 0) {
      throw new Error(CODEX_EXTERNAL_LOCK_REASON);
    }
  }

  private transcriptStep(record: LocalRecord): number | undefined {
    if (record.engine !== 'agy' || !record.sessionId) return undefined;
    try { return agyTranscriptLastStep(readFileSync(agyTranscriptPath(this.agyHome(), record.sessionId), 'utf8')); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return -1; throw error; }
  }

  private agyConversationDbFiles(sessionId: string): string[] {
    if (process.platform !== 'darwin') return [];
    const conversationRoot = join(this.agyHome(), '.gemini', 'antigravity-cli', 'conversations');
    return [join(conversationRoot, `${sessionId}.db`), join(conversationRoot, `${sessionId}.db-wal`), join(conversationRoot, `${sessionId}.db-shm`)]
      .filter(path => existsSync(path));
  }

  /**
   * 解析 `lsof -F pa` 的输出，只返回以可写方式打开数据库的进程。
   * Antigravity 桌面 App 的 hub language_server 会以只读方式（访问方式 r）打开全部会话数据库，它不会写入这次会话；
   * w / u 以及读不出访问方式的打开一律算作写入方，保持防双写的保守口径。
   */
  private parseLsofWriterPids(output: string): Set<number> {
    const pids = new Set<number>();
    let pid: number | undefined;
    let mode: string | undefined;
    const flush = () => { if (pid !== undefined && mode !== undefined && mode !== 'r') pids.add(pid); mode = undefined; };
    for (const line of output.split('\n')) {
      if (line.startsWith('p')) {
        flush();
        const value = Number(line.slice(1));
        pid = Number.isInteger(value) && value > 0 ? value : undefined;
      } else if (line.startsWith('f')) {
        flush();
        mode = '';
      } else if (line.startsWith('a') && mode !== undefined) {
        mode = line.slice(1).trim();
      }
    }
    flush();
    return pids;
  }

  private assertNoExternalAgyDbHolderPids(record: LocalRecord, pids: ReadonlySet<number>): void {
    for (const pid of pids) {
      if (pid === process.pid || pid === record.relayPid || pid === record.cliPid || !processAlive(pid)) continue;
      if (!processStartedAt(pid)) throw new Error('发现打开 agy 会话数据库的进程，但无法核实其启动身份；为避免双写，请先退出该会话');
      throw new Error('agy 会话数据库仍被其他进程打开，退出后再接回来');
    }
  }

  /**
   * macOS `lsof -nP -F pa -- f1 f2 f3` checks all SQLite sidecar files in a single call.
   * When some listed files are open and others are not, macOS `lsof` still writes matching
   * PIDs to stdout while exiting with status 1 — so status 1 must still parse stdout.
   */
  private readAgyDbHolderPidsSync(databaseFiles: readonly string[]): Set<number> {
    if (!databaseFiles.length) return new Set();
    let output = '';
    try {
      output = execFileSync('/usr/sbin/lsof', ['-nP', '-F', 'pa', '--', ...databaseFiles], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (error) {
      const err = error as { status?: number; stdout?: string | Buffer; stderr?: string | Buffer };
      if (err.status !== 1) {
        throw new Error('无法检查 agy 会话数据库的外部写入方；为避免双写，请确认其他 agy 会话已退出');
      }
      output = typeof err.stdout === 'string' ? err.stdout : Buffer.isBuffer(err.stdout) ? err.stdout.toString('utf8') : '';
      const stderr = (typeof err.stderr === 'string' ? err.stderr : Buffer.isBuffer(err.stderr) ? err.stderr.toString('utf8') : '').trim();
      if (!output.trim() && stderr && !/No such file or directory/i.test(stderr)) {
        throw new Error('无法检查 agy 会话数据库的外部写入方；为避免双写，请确认其他 agy 会话已退出');
      }
    }
    return this.parseLsofWriterPids(output);
  }

  private readAgyDbHolderPidsAsync(databaseFiles: readonly string[]): Promise<Set<number>> {
    if (!databaseFiles.length) return Promise.resolve(new Set());
    return new Promise((resolve, reject) => {
      execFile('/usr/sbin/lsof', ['-nP', '-F', 'pa', '--', ...databaseFiles], { encoding: 'utf8' }, (error, stdout, stderr) => {
        if (!error) {
          resolve(this.parseLsofWriterPids(stdout));
          return;
        }
        const code = (error as { code?: number | string }).code;
        if (code === 1) {
          const out = stdout ?? '';
          const errText = (stderr ?? '').trim();
          if (!out.trim() && errText && !/No such file or directory/i.test(errText)) {
            reject(new Error('无法检查 agy 会话数据库的外部写入方；为避免双写，请确认其他 agy 会话已退出'));
            return;
          }
          resolve(this.parseLsofWriterPids(out));
          return;
        }
        reject(new Error('无法检查 agy 会话数据库的外部写入方；为避免双写，请确认其他 agy 会话已退出'));
      });
    });
  }

  /** agy does not expose Claude's per-process registry; the relay identity is the cockpit writer guard. */
  private assertNoExternalAgySessionProcess(record: LocalRecord, options?: { skipDbCheck?: boolean }): void {
    const { relay, cli } = this.processStates(record, record.controlDir);
    if (relay === 'alive' || cli === 'alive' || cli === 'starting') throw new Error('agy ACP 会话仍在驾驶舱或其他进程中运行，退出后再接回来');
    if (!record.sessionId) throw new Error('agy ACP 会话还没有 session id，不能续接');
    let lines: string;
    try { lines = execFileSync('ps', ['-axo', 'pid=,command='], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }); }
    catch { throw new Error('无法检查其他 agy 会话进程；为避免双写，请确认终端会话已退出'); }
    for (const line of lines.split('\n')) {
      const match = /^\s*(\d+)\s+(.+)$/.exec(line);
      if (!match) continue;
      const pid = Number(match[1]); const command = match[2];
      if (pid === process.pid || pid === record.relayPid || pid === record.cliPid) continue;
      if (!command.includes(record.sessionId) || !command.includes('--conversation') || !/\b(?:agy|magpie)\b/i.test(command)) continue;
      if (!processAlive(pid)) continue;
      if (!processStartedAt(pid)) throw new Error('发现 agy 会话进程，但无法核实其启动身份；为避免双写，请先在终端退出该会话');
      throw new Error('agy 会话仍在终端或其他进程中运行，退出后再接回来');
    }
    if (options?.skipDbCheck) return;
    // ACP omits the session id from argv and does not reliably publish a
    // presence lock. On macOS its SQLite conversation database is the stable
    // writer handle; block any live external holder that opened it for writing.
    const databaseFiles = this.agyConversationDbFiles(record.sessionId);
    if (!databaseFiles.length) return;
    const pids = this.readAgyDbHolderPidsSync(databaseFiles);
    this.assertNoExternalAgyDbHolderPids(record, pids);
  }

  private assertNoExternalSessionProcess(record: LocalRecord): void {
    if (!record.sessionId) throw new Error('Claude 会话还没有 session id，不能续接');
    for (const candidate of claudeSessionProcesses(this.claudeHome(), record.sessionId, record.sessionCwd ?? record.worktree)) {
      if (!processAlive(candidate.pid)) continue;
      const current = processStartedAt(candidate.pid);
      if (!candidate.procStart || !current || current === candidate.procStart) throw new Error('Claude 会话仍在终端或其他进程中运行，退出后再接回来');
      // Native Claude records ps lstart in UTC. Existing core records use local
      // time, so compare both formats before treating a live PID as reused.
      const utc = processStartedAt(candidate.pid, 'UTC');
      if (!utc || utc === candidate.procStart) throw new Error('Claude 会话仍在终端或其他进程中运行，退出后再接回来');
    }
  }

  private handoffCommand(record: LocalRecord): string {
    const command = record.engine === 'agy' ? `agy --conversation ${record.sessionId ?? ''}` : record.engine === 'codex'
      ? `codex resume ${record.sessionId ?? ''}` : `claude --resume ${record.sessionId ?? ''}`;
    const cwd = record.sessionCwd ?? record.worktree;
    return `cd '${cwd.replaceAll("'", "'\\''")}' && ${command}`;
  }

  private terminalData(
    chain: Array<{ attempt: number; dir: string; record: LocalRecord }>,
    onlyAttempt?: number,
    options?: { attemptEnded?: boolean; stageCompletedAt?: string; excludeCodexTurnIds?: ReadonlySet<string> },
  ): { rounds: SessionRound[]; contextUsage?: SessionContextUsage } {
    const seen = new Set<string>();
    const rounds: SessionRound[] = [];
    let contextUsage: SessionContextUsage | undefined;
    for (let idx = 0; idx < chain.length; idx++) {
      const { attempt, dir, record } = chain[idx];
      if (onlyAttempt !== undefined && onlyAttempt !== attempt) continue;
      if (record.engine === 'codex') {
        const codexState = readCodexState(dir);
        const sessionId = record.sessionId ?? codexState.threadId;
        if (!sessionId) continue;
        const nextItem = chain.slice(idx + 1).find(item =>
          item.record.engine !== 'codex' || readCodexState(item.dir).threadId === sessionId);
        const next = nextItem?.record;
        const nextCodexState = nextItem?.record.engine === 'codex' ? readCodexState(nextItem.dir) : undefined;
        const receipt = readJson<{ exitedAt?: string }>(join(dir, 'receipts', 'state.json'));
        const window = resolveCodexExternalRolloutWindow({
          handedOffAt: record.handedOffAt,
          attemptEnded: options?.attemptEnded ?? (idx < chain.length - 1 || Boolean(record.handedOffAt || record.parkedAt || record.acceptedAt || receipt?.exitedAt)),
          ownedThread: this.protocolFor(record.engine, record.protocol) === 'codex-rpc' ? codexState.threadId === sessionId : Boolean(record.sessionId),
          startedAt: record.startedAt,
          acquiredAt: codexState.acquiredAt,
          lastTurnEndedAt: record.lastTurnEndedAt,
          parkedAt: record.parkedAt,
          exitedAt: receipt?.exitedAt,
          acceptedAt: record.acceptedAt,
          stageCompletedAt: options?.stageCompletedAt,
          nextBoundaryAt: nextCodexState?.acquiredAt ?? next?.startedAt,
        });
        if (!window) continue;
        const preferred = nextCodexState?.sessionPath;
        const codexPath = this.codexRolloutPath({ ...record, sessionId }, preferred);
        if (!codexPath) continue;
        const version = fileVersion(codexPath);
        if (!version) continue;
        const excludeKey = options?.excludeCodexTurnIds?.size
          ? [...options.excludeCodexTurnIds].sort().join(',')
          : '';
        const cacheKey = `${record.controlDir}:${codexPath}`;
        const sealedKey = window.before !== undefined
          ? `codex|${window.after ?? ''}|${window.before}|${excludeKey}`
          : undefined;
        const sig = `codex|${version}|${window.after ?? ''}|${window.before ?? ''}|${excludeKey}`;
        let cached = this.terminalDataCache.get(cacheKey);
        const sealedHit = Boolean(sealedKey && cached?.sealedKey === sealedKey);
        if (!cached || (!sealedHit && cached.sig !== sig)) {
          let parsedRollout;
          try {
            parsedRollout = this.rolloutParseCache.get(codexPath, version);
          } catch { continue; }
          const parsed = selectCodexRolloutRounds(parsedRollout, {
            after: window.after,
            before: window.before,
            excludeTurnIds: options?.excludeCodexTurnIds,
          });
          let terminalUsage: SessionContextUsage | undefined;
          if (parsed.length > 0) {
            if (window.before === undefined && parsedRollout.contextUsage) {
              terminalUsage = parsedRollout.contextUsage;
            } else {
              try {
                terminalUsage = parseCodexRolloutContextUsage(readFileSync(codexPath, 'utf8'), window.after, window.before);
              } catch { /* ignore */ }
            }
          }
          cached = {
            sig,
            ...(sealedKey ? { sealedKey } : {}),
            rounds: parsed,
            ...(terminalUsage ? { contextUsage: terminalUsage } : {}),
          };
          this.terminalDataCache.delete(cacheKey);
          this.terminalDataCache.set(cacheKey, cached);
          if (this.terminalDataCache.size > 50) {
            this.terminalDataCache.delete(this.terminalDataCache.keys().next().value!);
          }
        } else {
          this.terminalDataCache.delete(cacheKey);
          this.terminalDataCache.set(cacheKey, cached);
        }
        contextUsage = mergeSessionContextUsage(contextUsage, cached.contextUsage);
        for (let rIdx = 0; rIdx < cached.rounds.length; rIdx++) {
          const round = cached.rounds[rIdx];
          const input = round.inputs[0];
          const key = input?.seq !== undefined ? `${sessionId}:${input.seq}` : `${sessionId}:anon:${round.number}:${rIdx}`;
          if (seen.has(key)) continue;
          seen.add(key);
          rounds.push(round);
        }
        continue;
      }
      if (!record.handedOffAt || !record.sessionId) continue;
      // A writer-refused attempt has a local record but never owns the thread.
      // Only a successful acquisition closes the preceding terminal window.
      const next = chain.slice(idx + 1)[0]?.record;
      const path = record.engine === 'agy' ? agyTranscriptPath(this.agyHome(), record.sessionId) : claudeSessionPath(this.claudeHome(), record.sessionId);
      if (!path) continue;
      const version = fileVersion(path);
      if (!version) continue;
      const cacheKey = `${record.controlDir}:${path}`;
      const sig = `${version}|${record.handedOffAt}|${next?.startedAt ?? ''}|${record.handoffTranscriptStep ?? ''}|${next?.resumedTranscriptStep ?? ''}|`;
      let cached = this.terminalDataCache.get(cacheKey);
      if (!cached || cached.sig !== sig) {
        let log: string;
        try { log = readFileSync(path, 'utf8'); } catch { continue; }
        const agyRange = { after: record.handedOffAt, before: next?.startedAt, afterStep: record.handoffTranscriptStep, throughStep: next?.resumedTranscriptStep };
        const parsed = record.engine === 'agy'
          ? parseAgyTranscriptRounds(log, agyRange)
          : parseClaudeProjectRounds(log, record.sessionId, record.handedOffAt, next?.startedAt);
        const terminalUsage = record.engine === 'agy'
          ? parseAgyTranscriptContextUsage(log, agyRange)
          : parseClaudeProjectContextUsage(log, record.sessionId, record.handedOffAt, next?.startedAt);
        cached = { sig, rounds: parsed, ...(terminalUsage ? { contextUsage: terminalUsage } : {}) };
        this.terminalDataCache.delete(cacheKey);
        this.terminalDataCache.set(cacheKey, cached);
        if (this.terminalDataCache.size > 50) {
          this.terminalDataCache.delete(this.terminalDataCache.keys().next().value!);
        }
      } else {
        this.terminalDataCache.delete(cacheKey);
        this.terminalDataCache.set(cacheKey, cached);
      }
      contextUsage = mergeSessionContextUsage(contextUsage, cached.contextUsage);
      for (let rIdx = 0; rIdx < cached.rounds.length; rIdx++) {
        const round = cached.rounds[rIdx];
        const input = round.inputs[0];
        const key = record.engine === 'agy'
          ? (input?.seq !== undefined ? `${record.sessionId}:${input.seq}` : `${record.sessionId}:anon:${round.number}:${rIdx}`)
          : `${input?.at ?? ''}\n${input?.text ?? ''}`;
        if (seen.has(key)) continue;
        seen.add(key); rounds.push(round);
      }
    }
    return { rounds, ...(contextUsage ? { contextUsage } : {}) };
  }

  private diffPatch(worktree: string, current: LocalRoundDiffSummary, scope: 'total' | 'round', file?: string): LocalRoundDiff {
    const selectedFile = file ?? current.files[0]?.path;
    if (file !== undefined && !current.files.some(item => item.path === file)) throw new Error('所选文件不在这次改动中');
    const args = ['-C', worktree, '--literal-pathspecs', 'diff', '--no-color', '--no-ext-diff', '--no-textconv', '--no-renames', current.base, current.tree!, '--', ...(selectedFile === undefined ? [] : [selectedFile])];
    let patch: string; let truncated = false;
    try { patch = execFileSync('git', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: MAX_DIFF_CHARS + 65536 }); }
    catch (error) {
      const failed = error as NodeJS.ErrnoException & { stdout?: Buffer | string };
      if (failed.code !== 'ENOBUFS' || failed.stdout === undefined) throw error;
      patch = String(failed.stdout); truncated = true;
    }
    truncated ||= patch.length > MAX_DIFF_CHARS;
    const stat = execFileSync('git', ['-C', worktree, '--literal-pathspecs', 'diff', '--stat', '--no-ext-diff', '--no-textconv', current.base, current.tree!, '--'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 8 * 1024 * 1024 }).trim();
    return { ...current, scope, stat, patch: patch.slice(0, MAX_DIFF_CHARS), ...(truncated ? { truncated: true } : {}), ...(selectedFile === undefined ? {} : { selectedFile }) };
  }

  private gitObjectType(repoDir: string, objectId: string): string | undefined {
    try { return git(repoDir, 'cat-file', '-t', objectId); }
    catch { return undefined; }
  }

  private resolveGitRepoDir(record: LocalRecord, projectWorkspaceDir?: string): string | undefined {
    if (record.worktree && existsSync(record.worktree)) return record.worktree;
    if (projectWorkspaceDir && existsSync(projectWorkspaceDir)) return projectWorkspaceDir;
    if (record.projectWorkspaceDir && existsSync(record.projectWorkspaceDir)) return record.projectWorkspaceDir;
    return undefined;
  }

  private resolveReadOnlySnapshotTree(stage: StageTask, record: LocalRecord, gitDir: string): string | undefined {
    if (record.archiveTree && this.gitObjectType(gitDir, record.archiveTree) === 'tree') return record.archiveTree;
    const view = this.session(stage);
    for (let i = view.rounds.length - 1; i >= 0; i--) {
      const round = view.rounds[i];
      if (!round.diff) continue;
      const dir = join(this.options.dataDir, 'control', `${stage.id}-a${round.diff.attempt}`);
      const snapshot = this.ledger(dir)?.rounds[round.diff.index - 1];
      if (snapshot?.tree && !snapshot.error && this.gitObjectType(gitDir, snapshot.tree) === 'tree') return snapshot.tree;
    }
    if (record.archiveHead && this.gitObjectType(gitDir, record.archiveHead) === 'commit') {
      try { return git(gitDir, 'rev-parse', `${record.archiveHead}^{tree}`); } catch { /* ignore */ }
    }
    if (record.base && this.gitObjectType(gitDir, record.base) === 'commit') {
      try { return git(gitDir, 'rev-parse', `${record.base}^{tree}`); } catch { /* ignore */ }
    }
    return undefined;
  }

  /** Reads never append historical rounds. Live totals use an unreferenced temporary tree; unloaded worktrees read directly from the main repo Git object store. */
  diff(stage: StageTask, round?: number, file?: string, projectWorkspaceDir?: string): { rounds: LocalRoundDiffSummary[]; current?: LocalRoundDiff; reason?: string } {
    const record = this.record(stage);
    if (!record) return { rounds: [], reason: '会话工作区尚未创建' };
    if (record.isGitRepo === false) return { rounds: [], reason: '当前项目目录不是 Git 仓库，无改动视图' };
    const mounted = existsSync(record.worktree);
    const gitDir = this.resolveGitRepoDir(record, projectWorkspaceDir);
    if (!gitDir) return { rounds: [], reason: '会话 worktree 尚未创建或已移除' };
    const rounds: LocalRoundDiffSummary[] = this.session(stage).rounds.flatMap(item => {
      if (!item.diff) return [];
      const dir = join(this.options.dataDir, 'control', `${stage.id}-a${item.diff.attempt}`);
      const snapshot = this.ledger(dir)?.rounds[item.diff.index - 1];
      return snapshot ? [{ attempt: item.diff.attempt, round: item.number, base: snapshot.base ?? '', head: snapshot.head ?? '',
        ...(snapshot.tree ? { tree: snapshot.tree } : {}), files: snapshot.files, recordedAt: snapshot.at, ...(snapshot.error ? { error: snapshot.error } : {}) }] : [];
    });
    if (round !== undefined) {
      const current = rounds.find(item => item.round === round);
      if (!current?.tree || current.error) return { rounds, reason: current?.error ?? '这一轮没有保存完整快照，无法重建当时的改动' };
      return { rounds, current: { ...this.diffPatch(gitDir, current, 'round', file), ...(!mounted ? { fromArchive: true } : {}) } };
    }
    if (!record.base) return { rounds, reason: '当前仓库尚无提交基线，无法计算改动' };
    if (mounted) {
      const currentTree = snapshots.captureTree(record.worktree, this.dir(stage));
      const current: LocalRoundDiffSummary = { attempt: stage.attempts, round: 0, base: record.base, ...currentTree,
        files: snapshots.diffFiles(record.worktree, record.base, currentTree.tree), recordedAt: new Date().toISOString() };
      return { rounds, current: this.diffPatch(record.worktree, current, 'total', file) };
    }
    // Worktree 已卸载：直接以主仓库对象库读取归档快照或末轮快照计算只读累计 Diff
    const targetTree = this.resolveReadOnlySnapshotTree(stage, record, gitDir);
    if (!targetTree) return { rounds, reason: '工作区已卸载，且未找到可用的只读快照' };
    const targetHead = record.archiveHead ?? rounds.filter(r => r.head && !r.error).at(-1)?.head ?? record.base;
    const files = snapshots.diffFiles(gitDir, record.base, targetTree);
    const current: LocalRoundDiffSummary = {
      attempt: stage.attempts,
      round: 0,
      base: record.base,
      head: targetHead,
      tree: targetTree,
      files,
      recordedAt: record.unloadedAt ?? new Date().toISOString(),
    };
    return { rounds, current: { ...this.diffPatch(gitDir, current, 'total', file), fromArchive: true } };
  }

  /** 判定会话当前是否允许在线编辑写回工作区文件；返回只读原因，undefined 表示可写 */
  private fileWriteBlockReason(stage: StageTask, record: LocalRecord, archived?: boolean): WorktreeFileReadOnlyReason | undefined {
    if (archived) return 'archived';
    if (record.acceptedAt || stage.status === 'completed') return 'accepted';
    if (record.handedOffAt || (record.engine === 'codex' && this.codexExternalLockStateForView(stage, record).held)) return 'elsewhere';
    if (!existsSync(record.worktree)) return 'unloaded';
    const view = this.session(stage);
    if (view.state === 'running' || view.pendingInputs.length > 0) return 'running';
    return undefined;
  }

  /** 浏览会话 worktree 里的文件 / 目录 / 图片（附 etag、mtimeMs 与可写状态）；已卸载时回退从主仓库 Git 快照树只读返回 */
  file(stage: StageTask, path: string, projectWorkspaceDir?: string, options?: { archived?: boolean }): WorktreeFile {
    const record = this.record(stage);
    if (!record) throw new WorktreeFileError(404, '会话 worktree 尚未创建或已移除');
    if (existsSync(record.worktree)) {
      const file = readWorktreeFile(record.worktree, path);
      if (file.kind === 'text' && file.writable) {
        const blocked = this.fileWriteBlockReason(stage, record, options?.archived);
        if (blocked) return { ...file, writable: false, readOnlyReason: blocked };
      }
      return file;
    }
    const gitDir = this.resolveGitRepoDir(record, projectWorkspaceDir);
    const treeSha = gitDir ? this.resolveReadOnlySnapshotTree(stage, record, gitDir) : undefined;
    if (!gitDir || !treeSha) throw new WorktreeFileError(404, '会话 worktree 已卸载且没有可读快照');
    return readGitTreeFile(gitDir, treeSha, record.worktree, path);
  }

  /** 乐观锁安全写回会话 worktree 里的已有文本文件（运行中、归档、验收、在别处或已卸载一律 409 拒绝） */
  writeFile(
    stage: StageTask,
    input: WriteWorktreeFileInput,
    _projectWorkspaceDir?: string,
    options?: { archived?: boolean },
  ): WriteWorktreeFileResult {
    const record = this.record(stage);
    if (!record) throw new WorktreeFileError(404, '会话 worktree 尚未创建或已移除');
    const blocked = this.fileWriteBlockReason(stage, record, options?.archived);
    if (blocked === 'unloaded') throw new WorktreeFileError(409, '工作区已卸载，当前为只读快照；请先恢复工作区后再保存');
    if (blocked === 'archived') throw new WorktreeFileError(409, '会话已归档，文件处于只读状态');
    if (blocked === 'accepted') throw new WorktreeFileError(409, '会话已验收结束，文件处于只读状态');
    if (blocked === 'elsewhere') throw new WorktreeFileError(409, '会话已在外部终端继续，文件处于只读状态；请先接回后再编辑');
    if (blocked === 'running') throw new WorktreeFileError(409, 'Agent 正在运行当前轮次，文件暂为只读；请等本轮结束后再保存');
    const result = writeWorktreeFile(record.worktree, input);
    if (result.ok) {
      this.changeStatusCache.delete(stage.id);
      this.notifySessionChange(stage.id);
    }
    return result;
  }

  /** 递归读取会话 worktree 的可筛选文件树并叠加 Git 变更状态；已卸载时从快照树只读返回 */
  fileTree(
    stage: StageTask,
    options?: Omit<ReadWorktreeTreeOptions, 'isGitRepo' | 'base'>,
    projectWorkspaceDir?: string,
  ): WorktreeTreeResponse {
    const record = this.record(stage);
    if (!record) throw new WorktreeFileError(404, '会话 worktree 尚未创建或已移除');
    if (existsSync(record.worktree)) {
      return readWorktreeTree(record.worktree, {
        ...options,
        isGitRepo: record.isGitRepo !== false,
        base: record.base,
      });
    }
    const gitDir = this.resolveGitRepoDir(record, projectWorkspaceDir);
    const treeSha = gitDir ? this.resolveReadOnlySnapshotTree(stage, record, gitDir) : undefined;
    if (!gitDir || !treeSha) throw new WorktreeFileError(404, '会话 worktree 已卸载且没有可读快照');
    return readGitTreeRecursive(gitDir, treeSha, { ...options, base: record.base });
  }

  /** 会话 worktree 里一张图片的原始字节，供偃师生成预览；已卸载时回退从主仓库 Git 快照树读取 */
  fileImage(stage: StageTask, path: string, projectWorkspaceDir?: string): { path: string; mediaType: string; bytes: Buffer } {
    const record = this.record(stage);
    if (!record) throw new WorktreeFileError(404, '会话 worktree 尚未创建或已移除');
    if (existsSync(record.worktree)) return readWorktreeImage(record.worktree, path);
    const gitDir = this.resolveGitRepoDir(record, projectWorkspaceDir);
    const treeSha = gitDir ? this.resolveReadOnlySnapshotTree(stage, record, gitDir) : undefined;
    if (!gitDir || !treeSha) throw new WorktreeFileError(404, '会话 worktree 已卸载且没有可读快照');
    return readGitTreeImage(gitDir, treeSha, record.worktree, path);
  }

  /** Freeze a completed round (or live Local repo state when handing off Local → Worktree) as a private commit; the source branch, index and files stay untouched. */
  prepareSessionHandoff(
    item: WorkItem,
    stage: StageTask,
    project: ProjectConfig,
    round: number,
    requestId: string,
    targetAgentId: string,
    instruction: string,
    options?: {
      sourceAgent?: Pick<AgentConfig, 'id' | 'role' | 'engine' | 'prompt'>;
      workspaceMode?: 'worktree';
      includeLocalDirty?: boolean;
      model?: string;
      effort?: string;
    },
  ): { source: SessionHandoffSource; goal: string; permissionMode: CockpitPermissionMode; attachments: AttachmentMeta[] } {
    if (!/^[0-9a-f-]{36}$/i.test(requestId)) throw new Error('转交请求标识无效');
    if (item.template !== 'session' || item.projectId !== project.id || item.pausedByInstruction || (stage.controlVersion ?? 1) !== item.controlVersion)
      throw new Error('来源会话正在应用新的执行要求，请刷新后重试');
    const record = this.record(stage);
    if (!record) throw new Error('来源会话尚未启动，无法转交');
    const effectiveMode = this.worktrees.resolveEffectiveMode(item, record);
    const isLocalToWorktree = effectiveMode === 'local' && options?.workspaceMode === 'worktree';
    const includeLocalDirty = Boolean(isLocalToWorktree && options?.includeLocalDirty);
    const view = this.session(stage);
    if (isLocalToWorktree) {
      if (record.isGitRepo === false || !this.worktrees.isGitRepository(project.workspaceDir)) {
        throw new Error('非 Git 目录不支持转出到独立 Worktree');
      }
      if (record.handedOffAt) throw new Error('会话在别处继续，请先接回来');
      if (view.state === 'running' || (view.state !== 'interrupted' && view.pendingInputs.length) || view.approvals.some(a => a.status === 'pending')) {
        throw new Error('请等当前轮结束并处理完待定输入或审批');
      }
      if (!view.rounds.length) throw new Error('尚无可转出的完成轮次');
    } else if (!view.handoffReady.available) {
      throw new Error(view.handoffReady.reason ?? '当前会话不能转交');
    }
    const last = isLocalToWorktree ? view.rounds.at(-1) : lastExecutedRound(view.rounds);
    if (!last || last.number !== round) throw new Error('来源已经有新一轮结果，请先查看最新结果再转交');
    const history = view.rounds.slice(0, last.number);
    const pendingInputs = [...view.rounds.slice(last.number).flatMap(r => r.inputs), ...view.pendingInputs];
    if (record.isGitRepo === false || (!isLocalToWorktree && !record.base)) throw new Error('非 Git 目录或尚无提交基线，无法创建快照转交');
    this.assertWorktree(record, { projectWorkspaceDir: project.workspaceDir });
    const commonDir = (cwd: string) => { const dir = git(cwd, 'rev-parse', '--git-common-dir'); return realpathSync(isAbsolute(dir) ? dir : join(cwd, dir)); };
    if (commonDir(record.worktree) !== commonDir(realpathSync(project.workspaceDir))) throw new Error('来源 worktree 已不属于这个项目');

    const objectId = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i;
    let snapshotTree: string;
    let snapshotHead: string;
    if (isLocalToWorktree) {
      if (includeLocalDirty) {
        const captured = snapshots.captureTree(record.worktree, this.dir(stage));
        snapshotTree = captured.tree;
        snapshotHead = captured.head;
      } else {
        snapshotHead = git(record.worktree, 'rev-parse', '--verify', '--quiet', 'HEAD^{commit}');
        snapshotTree = git(record.worktree, 'rev-parse', `${snapshotHead}^{tree}`);
      }
      if (!objectId.test(snapshotTree) || !objectId.test(snapshotHead)) {
        throw new Error('项目仓库尚无有效提交基线，无法转出到独立 Worktree');
      }
    } else {
      const saved = this.ledger(join(this.options.dataDir, 'control', `${stage.id}-a${last.diff!.attempt}`))?.rounds[last.diff!.index - 1];
      if (!saved?.tree || !saved.head || saved.error || !objectId.test(saved.tree) || !objectId.test(saved.head)) throw new Error('最新轮次的完整快照不可用');
      snapshotTree = saved.tree;
      snapshotHead = saved.head;
    }

    const ref = `refs/agent-os/handoffs/${requestId}`;
    // This digest binds a prepared Git operation to its exact request across a
    // later DB rollback; raw user instructions do not belong in Git history.
    const requestDigest = createHash('sha256').update(JSON.stringify({
      workItemId: item.id, stageId: stage.id, attempt: stage.attempts, round,
      controlVersion: item.controlVersion, tree: snapshotTree, head: snapshotHead, targetAgentId, instruction,
      ...(isLocalToWorktree ? { workspaceMode: 'worktree', includeLocalDirty } : {}),
      ...(options?.model !== undefined ? { model: options.model } : {}),
      ...(options?.effort !== undefined ? { effort: options.effort } : {}),
    })).digest('hex');
    const message = `Agent OS handoff snapshot\n\nSource: ${stage.id} attempt ${stage.attempts} round ${round}\nTree: ${snapshotTree}\nRequest: ${requestId}\nPayload: ${requestDigest}`;
    let commit: string | undefined;
    try { commit = git(record.worktree, 'rev-parse', '--verify', '--quiet', ref); }
    catch (error) { if ((error as { status?: number }).status !== 1) throw error; }
    if (commit) {
      if (git(record.worktree, 'rev-parse', `${ref}^{tree}`) !== snapshotTree || git(record.worktree, 'show', '-s', '--format=%P', ref) !== snapshotHead || git(record.worktree, 'show', '-s', '--format=%B', ref) !== message)
        throw new Error('转交请求对应的快照已变化，请核对来源后重新发起');
    } else {
      const at = new Date().toISOString();
      commit = execFileSync('git', ['-C', record.worktree, 'commit-tree', '--no-gpg-sign', snapshotTree, '-p', snapshotHead], { input: `${message}\n`, encoding: 'utf8',
        env: { ...process.env, GIT_AUTHOR_NAME: 'Agent OS snapshot', GIT_AUTHOR_EMAIL: 'snapshot@agent-os.invalid', GIT_COMMITTER_NAME: 'Agent OS snapshot', GIT_COMMITTER_EMAIL: 'snapshot@agent-os.invalid', GIT_AUTHOR_DATE: at, GIT_COMMITTER_DATE: at },
        stdio: ['pipe', 'pipe', 'pipe'] }).trim();
      git(record.worktree, 'update-ref', ref, commit, '');
    }
    const diffBase = isLocalToWorktree ? snapshotHead : record.base!;
    const { files, patch } = handoffChanges(record.worktree, diffBase, snapshotTree);
    const sourceState = handoffStateLabel(last.state);
    const sourceRole = options?.sourceAgent?.role ?? stage.agentId ?? item.requestedAgents?.develop ?? '源 Agent';
    const sourceRoleLine = `${sourceRole}${options?.sourceAgent?.engine ? `（${options.sourceAgent.engine}）` : ''}`;
    const attachments = collectHandoffAttachments(this.attachments, history, pendingInputs, item.attachments);
    const defaultInstruction = isLocalToWorktree
      ? '在独立 Worktree 中基于源本地会话的讨论结论继续实现并验证。'
      : last.state === 'review'
        ? '独立复核源会话的结论与改动；需要改进时继续修复并验证。'
        : '接着源会话的目标继续处理；先检查当前问题和改动，需要用户补充的信息请明确问出。';
    const snapshotIntro = isLocalToWorktree
      ? includeLocalDirty
        ? '此会话从同项目本地会话转出到独立 Worktree，已将主仓库当时的未提交改动一并冻结带入新工作区；主仓库本身保持不变。'
        : '此会话从同项目本地会话转出到独立 Worktree，基于主仓库干净 HEAD 创建（未带入主仓库未提交改动）；主仓库本身保持不变。'
      : '以下是固定版本的来源资料。新 worktree 已包含完整快照，来源会话保持独立。';
    // NX-05 方式 A：分层提纯并限总长度；一键转交在 HTTP 事务里同步准备，不走方式 B
    const goal = buildHandoffBriefing({
      intro: [
        `来自 #${item.id.slice(0, 6).toUpperCase()} 的结论与改动（第 ${round} 轮）`,
        `本轮要求：${instruction || defaultInstruction}`,
        snapshotIntro,
        `源任务：${item.title}\n源工作项：${item.id}\n源执行角色：${sourceRoleLine}\n源轮次状态：${sourceState}\n快照提交：${commit}`,
      ],
      goal: item.goal, goalTitle: '源目标',
      extraSections: [
        ...(options?.sourceAgent?.prompt?.trim() ? [{ title: '源角色设定', body: options.sourceAgent.prompt.trim() }] : []),
        ...this.formatGoalHandoffSections(view.goal),
        ...(this.delegationHooks?.formatDelegationHandoffSections?.(item.id) ?? []),
      ],
      rounds: history, pendingInputs,
      speaker: () => sourceRole,
      handedOffIds: new Set(attachments.map(att => att.id)),
      conversationTitle: '最近对话记录',
      conclusion: last.conclusion || '该轮没有文字结论，请结合快照、对话记录与源目标继续核实。', conclusionTitle: '源结论',
      changes: { label: isLocalToWorktree ? '相对主仓库 HEAD' : `相对会话起点 ${diffBase.slice(0, 12)}`, files, ...(patch !== undefined ? { patch } : {}), diffCommand: `git diff ${diffBase} ${commit}` },
    });
    return {
      source: {
        requestId, workItemId: item.id, stageId: stage.id, attempt: stage.attempts, round, controlVersion: item.controlVersion,
        ...(stage.agentId ? { agentId: stage.agentId } : {}),
        tree: snapshotTree,
        commit,
        instruction,
        ...(isLocalToWorktree ? { workspaceMode: 'worktree' as const, includeLocalDirty } : {}),
      },
      goal,
      permissionMode: view.permissionMode,
      attachments,
    };
  }

  /**
   * 登记本会话交接（S1）：只写控制目录的 switch-request.json，由跟随循环在这一轮结束、
   * 没有待送达输入与待审批时停掉当前进程并交给调度器换人——停进程只发生在跟随循环一处，核心重启后照样接着处理。
   * 同一 requestId 重复提交返回原登记；已有另一条未完成的交接时拒绝。
   * @returns pending 为 true 表示这一轮还在跑，结束后才交接
   */
  requestSwitch(stage: StageTask, request: SessionSwitch): { pending: boolean } {
    const record = this.record(stage);
    if (!record) throw new Error('本机会话尚未创建，不能交接');
    if (record.acceptedAt) throw new Error('会话已验收，不能再交接');
    if (record.handedOffAt) throw new Error('会话在别处继续，请先接回来再交接');
    if (record.parkedAt) throw new Error('会话正在休眠，请先唤醒再交接');
    const sameAgent = (record.agentId ?? stage.agentId) === request.agentId;
    if (request.fresh && !sameAgent) throw new Error('带摘要新开会话只能由当前 Agent 接着做');
    if (!request.fresh && sameAgent) throw new Error('请选择另一个 Agent');
    const path = join(this.dir(stage), 'switch-request.json');
    const existing = readJson<SessionSwitch>(path);
    if (existing) {
      if (existing.requestId !== request.requestId) throw new Error('已有一条交接在等这一轮结束，请先取消');
      if (!this.sameSwitchRequest(existing, request)) {
        throw new Error('交接请求标识已用于另一项操作，请刷新后重试');
      }
      return { pending: true };
    }
    const view = this.session(stage);
    if (view.goal && (view.goal.status === 'active' || view.goal.status === 'cancelling')) {
      throw new Error('当前会话正处于活跃目标模式，请先暂停或解除目标后再交接');
    }
    if (view.approvals.some(approval => approval.status === 'pending')) throw new Error('有工具调用在等你审批，请先处理再交接');
    // 先核对 worktree：等停掉当前 Agent 后才发现接不上，会话就只剩一次失败的尝试（#2BC685）
    this.assertWorktree(record, { purpose: 'switch' });
    writeJson(path, { ...request, ...(record.agentId ?? stage.agentId ? { fromAgentId: record.agentId ?? stage.agentId } : {}) });
    this.sessionCache.delete(stage.id);
    this.notifySessionChange(stage.id);
    return { pending: view.state === 'running' || view.pendingInputs.length > 0 };
  }

  /**
   * 为已休眠会话直接准备本会话交接或带摘要新开会话（无需先唤醒再停掉旧进程）：
   * 校验 worktree 与权限后写 switch-request.json 并标 switchedAt，由调用方原子提交到数据库。
   */
  prepareParkedSwitch(stage: StageTask, request: SessionSwitch): { alreadySwitched: boolean; request: SessionSwitch } {
    const record = this.record(stage);
    if (!record) throw new Error('本机会话尚未创建，不能交接');
    if (record.acceptedAt) throw new Error('会话已验收，不能再交接');
    if (record.handedOffAt) throw new Error('会话在别处继续，请先接回来再交接');
    if (!this.isParkedRecord(stage, record)) throw new Error('会话当前不处于休眠态');
    const parkedView = this.session(stage);
    if (parkedView.goal && (parkedView.goal.status === 'active' || parkedView.goal.status === 'cancelling')) {
      throw new Error('当前会话正处于活跃目标模式，请先暂停或解除目标后再交接');
    }
    const sameAgent = (record.agentId ?? stage.agentId) === request.agentId;
    if (request.fresh && !sameAgent) throw new Error('带摘要新开会话只能由当前 Agent 接着做');
    if (!request.fresh && sameAgent) throw new Error('请选择另一个 Agent');
    const path = join(this.dir(stage), 'switch-request.json');
    const existing = readJson<SessionSwitch>(path);
    if (existing) {
      if (existing.requestId !== request.requestId) throw new Error('已有另一条未完成的交接请求，请刷新后重试');
      if (!this.sameSwitchRequest(existing, request)) {
        throw new Error('交接请求标识已用于另一项操作，请刷新后重试');
      }
      return { alreadySwitched: Boolean(record.switchedAt), request: existing };
    }
    if ((record.workspaceMode ?? 'worktree') === 'worktree' && record.worktreeState === 'unloaded' && !existsSync(record.worktree)) {
      const check = this.worktrees.canRehydrate(record);
      if (!check.available) throw new Error(check.reason ?? '工作区快照无法恢复，暂时不能交接');
    } else {
      this.assertWorktree(record, { purpose: 'switch' });
    }
    const enriched: SessionSwitch = {
      ...request,
      ...(record.agentId ?? stage.agentId ? { fromAgentId: record.agentId ?? stage.agentId } : {}),
    };
    writeJson(path, enriched);
    const switched: LocalRecord = {
      ...record,
      ...(record.agentId ?? stage.agentId ? { agentId: record.agentId ?? stage.agentId } : {}),
      switchedAt: new Date().toISOString(),
    };
    delete switched.parkedAt;
    delete switched.parkedReason;
    delete switched.parkedMessage;
    delete switched.retireAfterTurn;
    delete switched.retireReason;
    writeJson(join(this.dir(stage), 'local.json'), switched);
    this.sessionCache.delete(stage.id);
    this.resumeViewCache.delete(stage.id);
    return { alreadySwitched: false, request: enriched };
  }

  /**
   * 取消还没执行的本会话交接（S2）：跟随循环已经停进程（记了 switchedAt）后不能再取消。
   * @returns 是否取消了一条登记；本来就没有时为 false
   */
  cancelSwitch(stage: StageTask, requestId?: string): boolean {
    const record = this.record(stage);
    if (record?.switchedAt) throw new Error('已经在交接，不能取消');
    const path = join(this.dir(stage), 'switch-request.json');
    const pending = readJson<SessionSwitch>(path);
    if (!pending) return false;
    if (requestId && pending.requestId !== requestId) throw new Error('交接请求已变化，请刷新后重试');
    unlinkSync(path);
    this.sessionCache.delete(stage.id);
    this.notifySessionChange(stage.id);
    return true;
  }

  /** 统一计算 Codex 当前有效目标模型的默认模型与默认强度（供首轮 prompt、普通输入与重发共用，改模后动态生效） */
  private codexTurnDefaults(record: LocalRecord | undefined): { defaultModel?: string; defaultEffort?: string } {
    if (!record || record.engine !== 'codex') return {};
    const defaultModel = record.defaultModelHint;
    let defaultEffort: string | undefined;
    if (record.resetEffortToDefault && normalizeRequestedEffort(record.requestedEffort) === 'default') {
      const effectiveModel = normalizeRequestedModel(record.requestedModel) !== 'default'
        ? normalizeRequestedModel(record.requestedModel)
        : (defaultModel ?? 'default');
      const resolveEnv = this.options.env ? { ...process.env, ...this.options.env } : process.env;
      defaultEffort = this.resolveEffortMeta('codex', effectiveModel).defaultEffort
        ?? (effectiveModel === defaultModel || effectiveModel === 'default' ? readCodexConfiguredEffort(resolveEnv) : undefined);
    }
    return {
      ...(defaultModel ? { defaultModel } : {}),
      ...(defaultEffort ? { defaultEffort } : {}),
    };
  }

  /** 幂等请求一致性比较（覆盖目标 Agent、模型、思考强度、说明、fresh/skipNativeResume 标记与附件序列） */
  private sameSwitchRequest(a: SessionSwitch, b: SessionSwitch): boolean {
    const aAtts = (a.attachments ?? []).map(item => item.id);
    const bAtts = (b.attachments ?? []).map(item => item.id);
    return a.agentId === b.agentId
      && a.model === b.model
      && a.effort === b.effort
      && a.note === b.note
      && Boolean(a.fresh) === Boolean(b.fresh)
      && Boolean(a.skipNativeResume) === Boolean(b.skipNativeResume)
      && aAtts.length === bAtts.length
      && aAtts.every((id, idx) => id === bAtts[idx]);
  }

  /** 返回目标 Agent 在当前尝试链上可接回原生会话的 requestedModel（与 run() 使用同一解析口径） */
  nativeSessionModelFor(stage: StageTask, agent: AgentConfig): string | undefined {
    return this.nativeSessionOf(stage, agent, stage.attempts)?.record.requestedModel;
  }

  /** 沿尝试链往前找某个 Agent 最近一次的原生会话（会话记录还在才算），交回以前做过的 Agent 时接回它（2A） */
  private nativeSessionOf(stage: StageTask, agent: AgentConfig, fromAttempt: number): { attempt: number; record: LocalRecord } | undefined {
    for (const item of this.sessionChain({ ...stage, attempts: fromAttempt }).reverse()) {
      const record = { ...item.record, engine: item.record.engine ?? 'claude-code' };
      if (record.agentId !== agent.id || record.engine !== agent.engine) continue;
      const recProto = this.protocolFor(record.engine, record.protocol);
      const sessionId = record.sessionId ?? (recProto === 'acp' ? this.acpState(record.controlDir, record.engine)?.sessionId
        : recProto === 'pi-rpc' ? this.piState(record.controlDir)?.sessionId
        : record.engine === 'codex' ? readCodexState(record.controlDir).threadId : undefined);
      if (!sessionId) return undefined;
      const exists = record.engine === 'claude-code' ? this.sessionFileExists(sessionId)
        : record.engine === 'codex' ? codexSessionFiles(this.codexHome(), sessionId).length > 0
        : recProto === 'pi-rpc' ? Boolean(record.piSessionFile ?? this.piState(record.controlDir)?.sessionFile)
        : true;
      return exists ? { attempt: item.attempt, record: { ...record, sessionId } } : undefined;
    }
    return undefined;
  }

  /**
   * 本会话交接的第一条输入：在同一个 worktree 上直接接着做，不附快照提交。
   * 接回目标 Agent 自己的原会话时只补它离开之后的轮次，否则带最近的完整对话（沿用 CK-09 的长度上限）。
   */
  /**
   * 本会话交接与带摘要新开会话的第一条输入（NX-05）：按 handoff-briefing.ts 的方式 A 分层提纯、限总长度；
   * 配了方式 B（handoffSummarizer）时先试模型摘要，超时或失败回退方式 A。
   */
  private async switchBriefing(stage: StageTask, item: WorkItem, request: SessionSwitch, nativeAttempt: number | undefined, source: LocalRecord): Promise<string> {
    const fromAttempt = stage.resumedFrom!;
    const chainOf = (attempts: number) => this.sessionChain({ ...stage, attempts });
    const view = this.sessionUncached({ ...stage, attempts: fromAttempt }, chainOf(fromAttempt)).value;
    const known = nativeAttempt === undefined ? 0 : this.sessionUncached({ ...stage, attempts: nativeAttempt }, chainOf(nativeAttempt)).value.rounds.length;
    const rounds = view.rounds.slice(known);
    const last = view.rounds.at(-1);
    const from = request.fromAgentId ?? '上一位 Agent';
    const hasGitDiff = source.isGitRepo !== false && Boolean(source.base);
    const diffInfo = hasGitDiff
      ? (() => {
          const { tree } = snapshots.captureTree(source.worktree, source.controlDir);
          return handoffChanges(source.worktree, source.base!, tree);
        })()
      : undefined;
    const attachments = collectHandoffAttachments(this.attachments, rounds, view.pendingInputs, nativeAttempt === undefined ? item.attachments : []);
    const defaultInstruction = last?.state === 'review' ? '先核对上面的结论与改动，需要时继续修复并验证。' : '接着上面的目标继续处理；需要用户补充的信息请明确问出。';
    const dirLabel = source.workspaceMode === 'local' ? '本地目录' : 'worktree';
    const refLabel = source.isGitRepo === false ? '非 Git 目录' : source.branch ? `分支 ${source.branch}` : '分离 HEAD';
    const intro = request.fresh
      ? [
          `## 换一个干净的上下文接着做`,
          `这是 #${item.id.slice(0, 6).toUpperCase()}「${item.title}」这个会话的延续：${request.accountContinuation ? '新账号无法加载原生会话，按本地记录续接。' : '上一段上下文接近上限，用户让你在新的上下文里接着做。'}下面是之前 ${last?.number ?? 0} 轮的摘要，同一个 ${dirLabel} 上的文件就是最新状态。`,
        ]
      : [
          `## 本会话交接`,
          `你现在接手 #${item.id.slice(0, 6).toUpperCase()}「${item.title}」这个会话，在同一个 ${dirLabel} 上直接接着做。之前由 ${from} 做到第 ${last?.number ?? 0} 轮，它已经停下，现在只有你在写这个目录。`,
        ];
    const input: BriefingInput = {
      intro: [
        ...intro,
        `- ${dirLabel}：${source.worktree}（${refLabel}），文件就是最新状态，不需要切换分支或拉取快照。`,
        ...(nativeAttempt === undefined ? [] : ['- 你之前在这个会话里做过，之后由别的 Agent 接手；下面只列出你离开之后的对话与改动。']),
        '- 下面是提纯后的摘要：更早的轮次每轮只保留一句话，细节以文件与 git 历史为准，需要时自己查看。',
        `本轮要求：${request.note?.trim() || defaultInstruction}`,
      ],
      goal: item.goal,
      extraSections: [
        ...this.formatGoalHandoffSections(view.goal),
        ...(this.delegationHooks?.formatDelegationHandoffSections?.(item.id) ?? []),
      ],
      rounds, pendingInputs: view.pendingInputs,
      speaker: round => round.agent?.id ?? from,
      handedOffIds: new Set(attachments.map(att => att.id)),
      conversationTitle: nativeAttempt === undefined ? '最近对话记录' : '你离开期间的对话',
      emptyConversation: '（你离开之后还没有新的对话）',
      conclusion: last?.conclusion || '上一轮没有文字结论，请结合对话记录与改动继续核实。',
      ...(diffInfo ? { changes: { label: `相对会话起点 ${source.base!.slice(0, 12)}`, files: diffInfo.files, ...(diffInfo.patch !== undefined ? { patch: diffInfo.patch } : {}), diffCommand: `git diff ${source.base}` } } : {}),
    };
    const summarizer = this.options.handoffSummary?.enabled ? this.options.handoffSummarizer : undefined;
    const result = await briefingWithSummarizer(input, summarizer, this.options.handoffSummary?.timeoutMs ?? DEFAULT_HANDOFF_SUMMARY_TIMEOUT_MS);
    return result.text;
  }

  async escape(
    stage: StageTask,
    mode: LocalEscapeMode,
    actor: string,
    context?: { workItem?: WorkItem; project?: ProjectConfig },
  ): Promise<LocalEscapeResult> {
    let record = this.record(stage);
    if (!record) throw new Error('本机会话尚未创建，不能交出');
    const sessionId = record.sessionId;
    if (!sessionId) throw new Error('本机会话尚未取得会话 id，暂时不能交出');
    if ((record.workspaceMode ?? 'worktree') === 'worktree' && (record.worktreeState === 'unloaded' || !existsSync(record.worktree))) {
      if (!context?.workItem || !context?.project) throw new Error('工作区目录已卸载，请先恢复工作区再在别处打开');
      await this.rehydrateSessionWorktree(context.workItem, stage, context.project);
      record = this.record(stage)!;
    }
    if (record.handedOffAt) return { accepted: true, pending: false, mode: record.handoffMode ?? mode,
      command: record.handoffCommand ?? this.handoffCommand(record), worktree: record.worktree, sessionId: record.sessionId ?? sessionId };
    const view = this.session(stage);
    const turnRunning = view.state === 'running' || view.pendingInputs.length > 0 || view.approvals.some(approval => approval.status === 'pending');
    if (mode === 'now' && turnRunning) throw new Error('当前轮还在运行；请选择等这一轮结束，或打断后交出');
    if (mode === 'interrupt' && turnRunning) {
      for (const approval of view.approvals.filter(request => request.status === 'pending')) await this.decide(stage, approval.id, false, actor, '交出到终端前拒绝了这次工具调用');
      await this.interrupt(stage, actor);
    }
    const command = this.handoffCommand(record);
    if (!turnRunning) {
      await this.stopRecord(record, this.dir(stage));
      this.cleanupAgyHome(this.dir(stage), stage.id, stage.attempts);
      const stopped = this.record(stage) ?? record;
      const handedOff: LocalRecord = { ...stopped, handoffTranscriptStep: this.transcriptStep(stopped), handedOffAt: new Date().toISOString(), handedOffBy: actor, handoffMode: mode, handoffCommand: command };
      delete handedOff.parkedAt; delete handedOff.parkedReason; delete handedOff.parkedMessage; delete handedOff.retireAfterTurn; delete handedOff.retireReason;
      writeJson(join(this.dir(stage), 'local.json'), handedOff);
      this.sessionCache.delete(stage.id);
      return { accepted: true, pending: false, mode, command, worktree: record.worktree, sessionId: record.sessionId ?? sessionId };
    }
    writeJson(join(this.dir(stage), 'handoff-request.json'), { mode, actor, requestedAt: new Date().toISOString() });
    writeJson(join(this.dir(stage), 'local.json'), { ...record, handoffMode: mode, handoffCommand: command });
    return { accepted: true, pending: true, mode, command, worktree: record.worktree, sessionId: record.sessionId ?? sessionId };
  }

  private resumeViewKey(stage: StageTask): string {
    // 这次尝试没写下记录时，续接看的是回退到的那次（effectiveAttempt），缓存也要跟着它的文件变化
    const dir = this.effectiveAttempt(stage)?.dir ?? this.dir(stage);
    return `${stage.attempts}:${stage.status}:${fileVersion(join(dir, 'local.json')) ?? '-'}:${fileVersion(join(dir, 'receipts', 'state.json')) ?? '-'}`;
  }

  private resumeStateCoreSync(
    stage: StageTask,
    options: { checkAgyDbSync: boolean },
  ): {
    result: { available: boolean; reason?: string };
    agyDbCheck?: { record: LocalRecord; databaseFiles: string[] };
    codexLockCheck?: { record: LocalRecord; lockPath: string; lockSig: string };
  } {
    if (stage.status !== 'needs_attention' && stage.status !== 'failed') return { result: { available: false, reason: '只有已中断的会话可以续接' } };
    const chain = this.sessionChain(stage);
    const record = chain.at(-1)?.record;
    if (!record) return { result: { available: false, reason: '没有本机会话记录' } };
    const { relay, cli } = this.processStates(record, record.controlDir);
    if (relay === 'unknown' || cli === 'unknown') return { result: { available: false, reason: '无法核实旧进程身份；先检查该会话进程，避免双写' } };
    if (relay === 'alive' || cli === 'alive') return { result: { available: false, reason: '旧 relay 或 Agent 进程仍在运行，待核心确认退出后再续接' } };
    // 停在交接上的会话（旧 Agent 已停、目标尝试没能起来）：续接就是重新执行这次交接，
    // 所以按交接核对 worktree，并核对目标 Agent 要接回的原生会话没有开在别处，免得续接后又在同一处失败
    const pendingSwitch = record.switchedAt ? readJson<SessionSwitch>(join(record.controlDir, 'switch-request.json')) : undefined;
    try {
      if ((record.workspaceMode ?? 'worktree') === 'worktree' && record.worktreeState === 'unloaded' && !existsSync(record.worktree)) {
        const check = this.worktrees.canRehydrate(record);
        if (!check.available) return { result: check };
      } else this.assertWorktree(record, { purpose: pendingSwitch ? 'switch' : 'resume' });
      const target = pendingSwitch ? [...chain].reverse().find(item => item.record.agentId === pendingSwitch.agentId)?.record : undefined;
      if (target) this.assertNativeSessionFree({ ...target, engine: target.engine ?? 'claude-code' });
    }
    catch (error) { return { result: { available: false, reason: (error as Error).message } }; }
    if (record.engine === 'claude-code') {
      if (!record.sessionId || !this.sessionFileExists(record.sessionId)) return { result: { available: false, reason: 'Claude 会话记录已不存在' } };
      try { this.assertNoExternalSessionProcess(record); }
      catch (error) { return { result: { available: false, reason: (error as Error).message } }; }
    } else if (record.engine === 'codex') {
      const sessionId = record.sessionId ?? readCodexState(record.controlDir).threadId;
      if (!sessionId || !codexSessionFiles(this.codexHome(), sessionId).length) return { result: { available: false, reason: 'Codex 会话记录已不存在' } };
      const withId = { ...record, sessionId };
      try { this.assertNoExternalCodexSessionProcess(withId, { skipLockCheck: !options.checkAgyDbSync }); }
      catch (error) { return { result: { available: false, reason: (error as Error).message } }; }
      if (!options.checkAgyDbSync) {
        const lockPath = codexThreadLockPath(this.codexHome(), sessionId);
        const lockSig = fileVersion(lockPath);
        if (lockSig) {
          const cachedLock = this.codexExternalLockCache.get(stage.id);
          if (cachedLock && cachedLock.lockPath === lockPath && cachedLock.lockSig === lockSig && cachedLock.held) {
            return { result: { available: false, reason: CODEX_EXTERNAL_LOCK_REASON }, codexLockCheck: { record: withId, lockPath, lockSig } };
          }
          return { result: { available: true }, codexLockCheck: { record: withId, lockPath, lockSig } };
        }
      }
    } else if (!record.sessionId && !this.agyState(record.controlDir)?.sessionId) {
      return { result: { available: false, reason: 'agy ACP 会话没有保存 session id' } };
    } else {
      const sessionId = record.sessionId ?? this.agyState(record.controlDir)?.sessionId!;
      const withId = { ...record, sessionId };
      try { this.assertNoExternalAgySessionProcess(withId, { skipDbCheck: !options.checkAgyDbSync }); }
      catch (error) { return { result: { available: false, reason: (error as Error).message } }; }
      if (!options.checkAgyDbSync) {
        const databaseFiles = this.agyConversationDbFiles(sessionId);
        if (databaseFiles.length) return { result: { available: true }, agyDbCheck: { record: withId, databaseFiles } };
      }
    }
    return { result: { available: true } };
  }

  /** 某次尝试的原生会话（还在的话）没有被终端或其他进程打开；agy 只查进程，数据库占用留给接回时的完整检查 */
  private assertNativeSessionFree(record: LocalRecord): void {
    if (record.engine === 'claude-code') {
      if (record.sessionId && this.sessionFileExists(record.sessionId)) this.assertNoExternalSessionProcess(record);
    } else if (record.engine === 'codex') {
      const sessionId = record.sessionId ?? readCodexState(record.controlDir).threadId;
      if (sessionId && codexSessionFiles(this.codexHome(), sessionId).length) this.assertNoExternalCodexSessionProcess({ ...record, sessionId }, { skipLockCheck: true });
    } else {
      const sessionId = record.sessionId ?? this.agyState(record.controlDir)?.sessionId;
      if (sessionId) this.assertNoExternalAgySessionProcess({ ...record, sessionId }, { skipDbCheck: true });
    }
  }

  private storeResumeViewCache(stage: StageTask, key: string, value: { available: boolean; reason?: string }): void {
    const prev = this.resumeViewCache.get(stage.id);
    const changed = !prev || prev.value.available !== value.available || prev.value.reason !== value.reason;
    this.resumeViewCache.set(stage.id, { key, value, checkedAt: Date.now() });
    if (this.resumeViewCache.size > 200) this.resumeViewCache.delete(this.resumeViewCache.keys().next().value!);
    if (changed) this.sessionCache.delete(stage.id);
  }

  private scheduleResumeViewRefresh(
    stage: StageTask,
    expectedKey: string,
    pending?: {
      agyDbCheck?: { record: LocalRecord; databaseFiles: string[] };
      codexLockCheck?: { record: LocalRecord; lockPath: string; lockSig: string };
    },
  ): void {
    const entry = this.resumeViewCache.get(stage.id);
    if (!entry || entry.key !== expectedKey || entry.refreshing) return;
    entry.refreshing = true;
    void (async () => {
      try {
        let nextResult: { available: boolean; reason?: string };
        let dbCheck = pending?.agyDbCheck;
        let codexCheck = pending?.codexLockCheck;
        if (!dbCheck && !codexCheck) {
          const core = this.resumeStateCoreSync(stage, { checkAgyDbSync: false });
          nextResult = core.result;
          dbCheck = core.agyDbCheck;
          codexCheck = core.codexLockCheck;
        } else {
          nextResult = { available: true };
        }
        if (nextResult.available && dbCheck) {
          try {
            const pids = await this.readAgyDbHolderPidsAsync(dbCheck.databaseFiles);
            this.assertNoExternalAgyDbHolderPids(dbCheck.record, pids);
          } catch (error) {
            nextResult = { available: false, reason: (error as Error).message };
          }
        }
        if (codexCheck) {
          try {
            const held = await this.refreshCodexExternalLockAsync(stage, codexCheck.record, codexCheck.lockPath, codexCheck.lockSig);
            if (held) nextResult = { available: false, reason: CODEX_EXTERNAL_LOCK_REASON };
          } catch (error) {
            nextResult = { available: false, reason: (error as Error).message };
          }
        }
        const latest = this.resumeViewCache.get(stage.id);
        if (!latest || latest.key !== expectedKey) return;
        this.storeResumeViewCache(stage, expectedKey, nextResult);
      } catch {
        const latest = this.resumeViewCache.get(stage.id);
        if (latest && latest.key === expectedKey) latest.refreshing = false;
      }
    })();
  }

  /**
   * Read-only view helper for `session()`: uses a short TTL cache + non-blocking async
   * `lsof` refresh so 1.5s cockpit polls never stall the Node event loop.
   * Actual resume/wakeup actions always run fresh checks via `resumeState()` / `resumeStateSync()`.
   */
  private resumeStateForView(stage: StageTask): { available: boolean; reason?: string } {
    const key = this.resumeViewKey(stage);
    const ttl = this.options.resumeViewCacheTtlMs ?? DEFAULT_RESUME_VIEW_CACHE_TTL_MS;
    const cached = this.resumeViewCache.get(stage.id);
    if (cached && cached.key === key) {
      if (Date.now() - cached.checkedAt >= ttl && !cached.refreshing) {
        this.scheduleResumeViewRefresh(stage, key);
      }
      return cached.value;
    }
    const { result, agyDbCheck, codexLockCheck } = this.resumeStateCoreSync(stage, { checkAgyDbSync: false });
    this.resumeViewCache.set(stage.id, { key, value: result, checkedAt: Date.now() });
    if (this.resumeViewCache.size > 200) this.resumeViewCache.delete(this.resumeViewCache.keys().next().value!);
    if (agyDbCheck || codexLockCheck) this.scheduleResumeViewRefresh(stage, key, { agyDbCheck, codexLockCheck });
    return result;
  }

  private latestAttemptRecord(stage: StageTask, maxAttempt = stage.attempts): { attempt: number; dir: string; record: LocalRecord } | undefined {
    for (let attempt = maxAttempt; attempt >= 1; attempt--) {
      const dir = join(this.options.dataDir, 'control', `${stage.id}-a${attempt}`);
      const raw = readJson<LocalRecord>(join(dir, 'local.json'));
      if (raw) return { attempt, dir, record: { ...raw, engine: raw.engine ?? 'claude-code' } };
    }
    return undefined;
  }

  /**
   * 当前 attempt 的记录；若这次尝试在写入 local.json 前失败（重启，或续接 / 交接时 worktree 检查不过），
   * 一致回退到上一次有效尝试，免得整条会话的历史、worktree 与续接入口都看不到（#2BC685）
   */
  private effectiveAttempt(stage: StageTask): { attempt: number; dir: string; record: LocalRecord } | undefined {
    if (stage.attempts <= 0) return undefined;
    const current = this.record(stage);
    if (current) return { attempt: stage.attempts, dir: current.controlDir, record: current };
    if (stage.attempts > 1) return this.latestAttemptRecord(stage, stage.attempts - 1);
    return undefined;
  }

  private hasNativeSessionRecord(record: LocalRecord): boolean {
    if (record.engine === 'claude-code') return Boolean(record.sessionId && this.sessionFileExists(record.sessionId));
    if (record.engine === 'codex') {
      const sessionId = record.sessionId ?? readCodexState(record.controlDir).threadId;
      return Boolean(sessionId && this.codexRolloutPath({ ...record, sessionId }));
    }
    const proto = this.protocolFor(record.engine, record.protocol);
    if (proto === 'pi-rpc') return Boolean(record.piSessionFile ?? this.piState(record.controlDir)?.sessionFile);
    return Boolean(record.sessionId || this.acpState(record.controlDir, record.engine)?.sessionId);
  }

  private attemptRoundsFor(stage: StageTask, attempt: number, record: LocalRecord): SessionRound[] {
    const dir = record.controlDir;
    const attemptInbox = new AttemptInbox(dir);
    const attemptAcked = attemptInbox.acked();
    const attemptOffsets = attemptInbox.promptOffsets();
    const attemptEntries = attemptInbox.entries().map(entry => ({
      ...entry,
      delivered: entry.seq <= attemptAcked,
      ...(attemptOffsets[entry.seq] !== undefined ? { logOffset: attemptOffsets[entry.seq] } : {}),
    }));
    const rolloutPath = record.engine === 'codex' ? this.codexRolloutPath(record) : undefined;
    const ended = attempt < stage.attempts || stage.status !== 'claimed';
    const replay = this.replayAttempt({ attempt, dir, record }, stage, attemptEntries, attemptAcked, rolloutPath, ended);
    return replay.rounds;
  }

  private hasSettledRound(record: LocalRecord, attemptRounds: readonly SessionRound[]): boolean {
    if (attemptRounds.some(round => round.state === 'review' || round.state === 'question' || round.state === 'waiting' || round.state === 'accepted')) {
      return true;
    }
    if (attemptRounds.some(round => round.state === 'interrupted' && roundHasSideEffects(round))) {
      return true;
    }
    // 仅当日志尚未落盘（attemptRounds 为空）且记录了正常落定轮次的 lastTurnEndedAt 时保守阻断重启；
    // 全为零副作用失败轮（例如首轮 401/断网早退）不应锁死透明重启
    return attemptRounds.length === 0 && Boolean(record.lastTurnEndedAt);
  }

  private publicRestartState(state: { available: boolean; reason?: string; kind?: 'start' | 'switch'; targetAgentId?: string }): { available: boolean; reason?: string; kind?: 'start' | 'switch' } {
    return {
      available: state.available,
      ...(state.reason !== undefined ? { reason: state.reason } : {}),
      ...(state.kind !== undefined ? { kind: state.kind } : {}),
    };
  }

  private restartStateCoreSync(
    stage: StageTask,
    resumeResult: { available: boolean; reason?: string },
    providedAttemptRounds?: readonly SessionRound[],
  ): { available: boolean; reason?: string; kind?: 'start' | 'switch'; targetAgentId?: string } {
    if (stage.status !== 'needs_attention' && stage.status !== 'failed') {
      return { available: false, reason: '只有已中断的会话可以重新开始' };
    }
    if (resumeResult.available) {
      return { available: false, reason: '原会话记录完整，请点击「接着这次会话」恢复' };
    }
    if (stage.attempts <= 0) {
      return { available: false, reason: '会话尚未开始执行' };
    }
    const effective = this.effectiveAttempt(stage);
    const record = effective?.record;
    if (!record || !effective) {
      if (stage.resumedFrom !== undefined) {
        return { available: false, reason: resumeResult.reason ?? '缺少可安全重启的会话记录' };
      }
      return { available: true, kind: 'start' };
    }
    if (record.acceptedAt) return { available: false, reason: '会话已验收结束' };
    if (record.handedOffAt) return { available: false, reason: '会话在别处继续，请先接回来' };
    const { relay, cli } = this.processStates(record, record.controlDir);
    if (relay === 'unknown' || cli === 'unknown') {
      return { available: false, reason: '无法核实旧进程身份；先检查该会话进程，避免双写' };
    }
    if (relay === 'alive' || cli === 'alive' || cli === 'starting') {
      return { available: false, reason: '旧 relay 或 Agent 进程仍在运行，待核心确认退出后再操作' };
    }
    try {
      this.assertWorktree(record);
    } catch (error) {
      return { available: false, reason: (error as Error).message };
    }
    if (this.hasNativeSessionRecord(record)) {
      return { available: false, reason: resumeResult.reason ?? '原原生会话记录仍存在，请先解除冲突后再续接' };
    }
    const attemptRounds = providedAttemptRounds ?? this.attemptRoundsFor(stage, effective.attempt, record);
    if (record.switchedFrom && !record.switchedFrom.resumedNative) {
      if (this.hasSettledRound(record, attemptRounds)) {
        return { available: false, reason: '交接后的目标会话已有历史对话，但原生会话记录已丢失，无法无损重启' };
      }
      const fromAttempt = record.switchedFrom.fromAttempt;
      const sourceDir = join(this.options.dataDir, 'control', `${stage.id}-a${fromAttempt}`);
      const sourceRecord = readJson<LocalRecord>(join(sourceDir, 'local.json'));
      const switchReq = sourceRecord?.switchedAt ? readJson<SessionSwitch>(join(sourceDir, 'switch-request.json')) : undefined;
      if (!sourceRecord || !switchReq || switchReq.requestId !== record.switchedFrom.requestId || switchReq.agentId !== record.switchedFrom.toAgentId) {
        return { available: false, reason: '原交接请求记录不完整，无法重试交接' };
      }
      return { available: true, kind: 'switch', targetAgentId: record.switchedFrom.toAgentId };
    }
    if (record.resumedFrom) {
      return { available: false, reason: '原会话已有历史对话，但原生会话记录已丢失，无法无损重启' };
    }
    if (this.hasSettledRound(record, attemptRounds)) {
      return { available: false, reason: '原会话已有历史对话，但原生会话记录已丢失，无法无损重启' };
    }
    return { available: true, kind: 'start' };
  }

  private resumeStateSync(stage: StageTask): { available: boolean; reason?: string } {
    const key = this.resumeViewKey(stage);
    const { result } = this.resumeStateCoreSync(stage, { checkAgyDbSync: true });
    this.storeResumeViewCache(stage, key, result);
    return result;
  }

  private formatGoalHandoffSections(goal?: SessionGoalState): Array<{ title: string; body: string }> {
    if (!goal) return [];
    const statusText: Record<SessionGoalState['status'], string> = {
      active: '进行中',
      paused: '已暂停',
      blocked: '已受阻',
      usageLimited: '额度受限暂停',
      budgetLimited: '预算已用尽',
      complete: '已完成',
      cancelling: '解除中',
    };
    return [{
      title: '原会话目标（未自动延续）',
      body: [
        `原目标：${goal.objective}`,
        `交接时状态：${statusText[goal.status]}${goal.statusDetail ? `（${goal.statusDetail}）` : ''}`,
        '说明：交接不会在新引擎中自动启用目标模式；若需要继续自动循环，请由用户在新会话重新开启目标模式。',
      ].join('\n'),
    }];
  }

  accept(stage: StageTask, meta?: { acceptedBy?: 'steward' | 'human' | 'external'; acceptedActionKey?: string; onAcceptedRecorded?: () => void }): void {
    const view = this.session(stage);
    if (!view.canAccept) throw new Error('当前没有可验收的完成轮次，请看最新状态');
    const record = this.record(stage)!;
    const parked = this.isParkedRecord(stage, record);
    let clearSeq: number | undefined;
    if (!parked && view.goal && (view.goal.status !== 'complete' || view.goal.needsCancelMarker)) {
      try {
        const inbox = this.inbox(stage);
        if (!inbox.closed()) {
          if (record.engine === 'codex') {
            clearSeq = codexClearGoal(inbox, this.dir(stage), 'core');
          } else if (record.engine === 'claude-code') {
            clearSeq = inbox.send(claudeUserLine('/goal clear'), { actor: 'core', kind: 'command', commandName: 'goal', text: '/goal clear' });
          } else if (record.engine === 'agy' && view.goal.needsCancelMarker) {
            const agySid = record.sessionId ?? this.agyState(this.dir(stage))?.sessionId;
            if (agySid) {
              clearSeq = inbox.send(nextSeq => agyPromptLine(nextSeq, agySid, AGY_GOAL_CANCEL_PROMPT), {
                actor: 'core',
                kind: 'command',
                commandName: 'goal-cancel',
                method: 'session/prompt',
                text: AGY_GOAL_CANCEL_PROMPT,
              });
            }
          }
        }
      } catch { /* best-effort clear lingering goal before accept */ }
    }
    this.writeAcceptedRecord(stage, record, meta);
    // P1-3：紧贴落盘 acceptedAt 后、关闭 inbox（通知 CLI 退出）前同步执行回调将 DB 置为 accepted，杜绝 finishStage 抢跑触发器误取消
    meta?.onAcceptedRecorded?.();
    if (!parked) {
      const inbox = this.inbox(stage);
      if (clearSeq !== undefined && !inbox.closed() && inbox.acked() < clearSeq) {
        const deadline = Date.now() + 400;
        const flushAndClose = () => {
          if (inbox.closed()) return;
          if (inbox.acked() >= clearSeq! || Date.now() >= deadline) {
            try { inbox.close(); } catch { /* ignore */ }
            return;
          }
          const timer = setTimeout(flushAndClose, 25);
          timer.unref?.();
        };
        const timer = setTimeout(flushAndClose, 25);
        timer.unref?.();
      } else {
        inbox.close();
      }
    }
  }

  /** 在数据库已原子提交休眠验收之后再落盘 acceptedAt，防止 DB/磁盘状态撕裂 */
  markParkedAccepted(stage: StageTask, meta?: { acceptedBy?: 'steward' | 'human' | 'external'; acceptedActionKey?: string }): void {
    const record = this.record(stage);
    if (!record) return;
    this.writeAcceptedRecord(stage, record, meta);
  }

  /** 只读读取阶段磁盘上的验收与工作区元信息，供 ST-08 对账区分操作者与工作区挂载状态。 */
  acceptedRecordMeta(stage: StageTask): {
    acceptedAt?: string;
    acceptedBy?: 'steward' | 'human' | 'external';
    acceptedActionKey?: string;
    worktreeState?: 'mounted' | 'unloaded';
    worktree?: string;
    workspaceMode?: SessionWorkspaceMode;
    exitCode?: number;
    exitedAt?: string;
  } | undefined {
    const record = this.record(stage);
    if (!record) return undefined;
    const receipt = readJson<{ exitedAt?: string; exitCode?: number }>(join(this.dir(stage), 'receipts', 'state.json'));
    return {
      ...(record.acceptedAt ? { acceptedAt: record.acceptedAt } : {}),
      ...(record.acceptedBy ? { acceptedBy: record.acceptedBy } : {}),
      ...(record.acceptedActionKey ? { acceptedActionKey: record.acceptedActionKey } : {}),
      ...(record.worktreeState ? { worktreeState: record.worktreeState } : {}),
      ...(record.worktree ? { worktree: record.worktree } : {}),
      ...(record.workspaceMode ? { workspaceMode: record.workspaceMode } : {}),
      ...(receipt?.exitedAt ? { exitedAt: receipt.exitedAt } : {}),
      ...(typeof receipt?.exitCode === 'number' ? { exitCode: receipt.exitCode } : {}),
    };
  }

  /** 检测是否存在进行中的休眠/回收请求（含空闲超时休眠执行期），防止与验收或返工竞态。 */
  hasRetireRequest(stage: StageTask): boolean {
    if (stage.attempts <= 0) return false;
    if (this.parkingStages.has(stage.id)) return true;
    const run = this.activeRuns.get(stage.id);
    if (run?.retireRequested) return true;
    const record = this.record(stage);
    if (record?.retireAfterTurn) return true;
    return existsSync(join(this.dir(stage), 'retire-request.json'));
  }

  private writeAcceptedRecord(
    stage: StageTask,
    record: LocalRecord,
    meta?: { acceptedBy?: 'steward' | 'human' | 'external'; acceptedActionKey?: string },
  ): void {
    const next: LocalRecord = {
      ...record,
      acceptedAt: new Date().toISOString(),
      ...(meta?.acceptedBy ? { acceptedBy: meta.acceptedBy } : {}),
      ...(meta?.acceptedActionKey ? { acceptedActionKey: meta.acceptedActionKey } : {}),
      goalCleared: true,
    };
    delete next.parkedAt; delete next.parkedReason; delete next.parkedMessage; delete next.retireAfterTurn; delete next.retireReason; delete next.goal;
    try { unlinkSync(join(this.dir(stage), 'pending-goal-action.json')); } catch { /* ignore */ }
    writeJson(join(this.dir(stage), 'local.json'), next);
    this.sessionCache.delete(stage.id);
    this.resumeViewCache.delete(stage.id);
    this.changeStatusCache.delete(stage.id);
    this.evictAttemptReplayCacheForStage(stage.id);
  }

  private isProvablyStaleWakeup(existing: PendingWakeupPayload, stage: StageTask, targetDir?: string): boolean {
    if (existing.queuedForAttempt !== undefined) {
      return stage.attempts > existing.queuedForAttempt;
    }
    // 兼容升级前无 queuedForAttempt 的旧文件：绝不单凭旧目录号判过期（attempt 2 选号前失败时有效目录仍是 a1），
    // 必须具备可核对的已结束 attempt 时间线证据（严格晚于 existing.at），否则保留原文件并拒绝覆盖
    const existingMs = Date.parse(existing.at);
    if (!Number.isFinite(existingMs)) return false;
    if (stage.status === 'needs_attention' || stage.status === 'failed') {
      const stageUpdatedMs = Date.parse(stage.updatedAt);
      if (Number.isFinite(stageUpdatedMs) && stageUpdatedMs > existingMs) return true;
    }
    const latestDir = this.dir(stage);
    const latestRecord = readJson<LocalRecord>(join(latestDir, 'local.json'));
    const latestExitMs = latestRecord?.exitAt ? Date.parse(latestRecord.exitAt) : NaN;
    if (Number.isFinite(latestExitMs) && latestExitMs > existingMs) return true;
    if (targetDir && latestDir !== targetDir && latestRecord?.startedAt) {
      const latestStartedMs = Date.parse(latestRecord.startedAt);
      if (Number.isFinite(latestStartedMs) && latestStartedMs > existingMs) return true;
    }
    const latestReceipt = readJson<{ exitedAt?: string; finishedAt?: string; updatedAt?: string }>(join(latestDir, 'receipts', 'state.json'));
    const receiptMs = Date.parse(latestReceipt?.exitedAt ?? latestReceipt?.finishedAt ?? latestReceipt?.updatedAt ?? '');
    if (Number.isFinite(receiptMs) && receiptMs > existingMs) return true;
    return false;
  }

  private archiveStaleWakeup(targetDir: string, stage: StageTask): void {
    const file = join(targetDir, 'pending-wakeup.json');
    const existing = readJson<PendingWakeupPayload>(file);
    if (!existing) return;
    if (!this.isProvablyStaleWakeup(existing, stage, targetDir)) return;
    if (existing.kind === 'prompt') {
      const archivePath = join(targetDir, 'failed-wakeups.json');
      const prev = readJson<PendingWakeupPayload[]>(archivePath);
      const list = Array.isArray(prev) ? prev : [];
      list.push(existing);
      writeJson(archivePath, list);
    }
    try { unlinkSync(file); } catch { /* ignore */ }
  }

  private writePendingWakeupAtomic(stage: StageTask, payload: PendingWakeupPayload, controlDir?: string): string {
    const targetDir = controlDir ?? this.effectiveAttempt(stage)?.dir ?? this.dir(stage);
    mkdirSync(targetDir, { recursive: true, mode: 0o700 });
    if (stage.status === 'needs_attention' || stage.status === 'failed') {
      this.archiveStaleWakeup(targetDir, stage);
    }
    const id = payload.id ?? randomUUID();
    const stamped: PendingWakeupPayload = {
      ...payload,
      id,
      queuedForAttempt: payload.queuedForAttempt ?? stage.attempts,
    };
    const file = join(targetDir, 'pending-wakeup.json');
    try {
      writeFileSync(file, JSON.stringify(stamped), { flag: 'wx', mode: 0o600 });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
        if (payload.deliveryKey) {
          const existing = readJson<PendingWakeupPayload>(file);
          if (existing?.deliveryKey === payload.deliveryKey) return existing.id ?? id;
        }
        throw new Error('会话正在唤醒中，请稍候');
      }
      throw error;
    }
    this.sessionCache.delete(stage.id);
    this.resumeViewCache.delete(stage.id);
    this.changeStatusCache.delete(stage.id);
    return id;
  }

  /** 检查给定幂等投递键是否已写入该阶段当前/最近一次尝试的 inbox 或待唤醒文件中 */
  hasDeliveryKey(stage: StageTask, deliveryKey: string): boolean {
    if (!deliveryKey || stage.attempts < 1) return false;
    const dirs = new Set<string>([this.dir(stage)]);
    const effective = this.effectiveAttempt(stage);
    if (effective?.dir) dirs.add(effective.dir);
    for (const dir of dirs) {
      const pending = readJson<PendingWakeupPayload>(join(dir, 'pending-wakeup.json'));
      if (pending?.deliveryKey === deliveryKey) return true;
      try {
        if (existsSync(join(dir, 'inbox')) && new AttemptInbox(dir).findByDeliveryKey(deliveryKey)) return true;
      } catch { /* ignore unreadable inbox dir */ }
    }
    return false;
  }

  /** 为首轮失败且尚无原生会话的阶段排队重启新消息（阶段级持久化，连续多次选号失败亦不丢失） */
  queueRestartInput(
    stage: StageTask,
    text: string,
    actor: string,
    engine: AgentEngine,
    attachments: AttachmentMeta[] = [],
    skills: SkillRef[] = [],
    clientMessageId?: string,
    goalAction?: CodexWakeupGoalAction,
    replay = false,
  ): string {
    if (!this.canRestartWithInput(stage)) throw new Error('会话当前不可通过发消息自动重启');
    const file = this.restartInputFilePath(stage.id);
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    const existing = readJson<PendingWakeupPayload>(file);
    if (existing) {
      if (!this.isProvablyStaleWakeup(existing, stage)) {
        throw new Error('会话正在重启中，请稍候');
      }
      if (existing.kind === 'prompt') {
        const archivePath = this.failedRestartsFilePath(stage.id);
        const prev = readJson<PendingWakeupPayload[]>(archivePath);
        const list = Array.isArray(prev) ? prev : [];
        const safeErr = redactSessionSecrets(stage.attentionReason ?? stage.error ?? '').trim();
        list.push({ ...existing, ...(safeErr && !existing.failedError ? { failedError: safeErr } : {}) });
        writeJson(archivePath, list);
      }
      try { unlinkSync(file); } catch { /* ignore */ }
    }
    const delivered = this.attachments.deliver(stage.workItemId, attachments);
    const body = withAttachmentNote(text, delivered);
    const publicSkills = skills.map(s => ({ name: s.name, ...(s.displayName ? { displayName: s.displayName } : {}), ...(s.scope ? { scope: s.scope } : {}) }));
    const codexSkills: CodexSkillInput[] = engine === 'codex'
      ? skills.filter(s => s.name && s.path).map(s => ({ name: s.name, path: s.path, ...(s.displayName ? { displayName: s.displayName } : {}), ...(s.scope ? { scope: s.scope } : {}) }))
      : [];
    const promptText = engine === 'claude-code' || engine === 'codex' ? body : `${body}\n\n${SESSION_STATUS_PROMPT}`;
    const id = randomUUID();
    const payload: PendingWakeupPayload = {
      id,
      queuedForAttempt: stage.attempts,
      ...(clientMessageId ? { clientMessageId } : {}),
      restartPrompt: true,
      ...(replay ? { replay } : {}),
      kind: 'prompt',
      actor,
      at: new Date().toISOString(),
      label: text,
      promptText,
      ...(delivered.length ? { attachments: delivered, publicAttachments: delivered.map(publicAttachment) } : {}),
      ...(publicSkills.length ? { skills: publicSkills } : {}),
      ...(codexSkills.length ? { codexSkills } : {}),
      ...(goalAction ? { goalAction } : {}),
    };
    try {
      writeFileSync(file, JSON.stringify(payload), { flag: 'wx', mode: 0o600 });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw new Error('会话正在重启中，请稍候');
      throw error;
    }
    this.sessionCache.delete(stage.id);
    this.resumeViewCache.delete(stage.id);
    this.changeStatusCache.delete(stage.id);
    return id;
  }

  /** 按重试来源精确还原原用户输入正文、附件、显式 Skill 与目标模式动作（不存在则报错，绝不猜测或回退无关文本） */
  resolveRetryPayload(
    stage: StageTask,
    workItem: WorkItem,
    source: SessionRoundRetrySource,
  ): { text: string; attachments: AttachmentMeta[]; skills: SkillRef[]; goalAction?: CodexWakeupGoalAction } {
    const toSkillScope = (raw?: string): SkillScope | undefined =>
      raw === 'project' || raw === 'user' || raw === 'plugin' || raw === 'builtin' ? raw : undefined;
    const toSkillRefs = (list?: ReadonlyArray<{ name: string; path?: string; displayName?: string; scope?: string }>): SkillRef[] =>
      (list ?? []).map(s => {
        const scope = toSkillScope(s.scope);
        return {
          name: s.name,
          path: typeof s.path === 'string' ? s.path : '',
          ...(s.displayName ? { displayName: s.displayName } : {}),
          ...(scope ? { scope } : {}),
        };
      });
    const payloadFromWakeup = (wk: PendingWakeupPayload) => ({
      text: wk.label,
      attachments: (wk.publicAttachments ?? []).map(att => this.attachments.get(att.id) ?? att),
      skills: toSkillRefs(wk.codexSkills ?? wk.skills),
      ...(wk.goalAction ? { goalAction: wk.goalAction } : {}),
    });
    const attemptDir = join(this.options.dataDir, 'control', `${stage.id}-a${source.attempt}`);
    const attemptRecord = readJson<LocalRecord>(join(attemptDir, 'local.json'));
    const initialGoalActionFromRecord = (): CodexWakeupGoalAction | undefined => {
      if (attemptRecord?.resumedFrom || attemptRecord?.switchedFrom) return undefined;
      if (attemptRecord?.goal?.objective) {
        return {
          kind: 'set',
          objective: attemptRecord.goal.objective,
          ...(attemptRecord.goal.tokenBudget !== undefined ? { tokenBudget: attemptRecord.goal.tokenBudget } : {}),
        };
      }
      if (workItem.goalMode?.enabled) {
        const objective = workItem.goalMode.objective?.trim() || workItem.goal;
        if (objective) {
          return {
            kind: 'set',
            objective,
            ...(workItem.goalMode.tokenBudget !== undefined ? { tokenBudget: workItem.goalMode.tokenBudget } : {}),
          };
        }
      }
      return undefined;
    };
    if (source.kind === 'initial') {
      const goalAction = workItem.goalMode?.enabled
        ? {
            kind: 'set' as const,
            objective: workItem.goalMode.objective?.trim() || workItem.goal,
            ...(workItem.goalMode.tokenBudget !== undefined ? { tokenBudget: workItem.goalMode.tokenBudget } : {}),
          }
        : undefined;
      return {
        text: workItem.goal,
        attachments: workItem.attachments ?? [],
        skills: toSkillRefs(workItem.skills),
        ...(goalAction ? { goalAction } : {}),
      };
    }
    if (source.kind === 'inbox') {
      const attemptInbox = new AttemptInbox(attemptDir);
      const entries = attemptInbox.entries();
      const entry = entries.find(e => e.seq === source.seq && (!e.kind || e.kind === 'prompt' || e.method === 'thread/goal/set'));
      if (entry) {
        const text = entry.text ?? '';
        const attachments = (entry.attachments ?? []).map(att => this.attachments.get(att.id) ?? att);
        const skills = toSkillRefs(entry.skills);
        const firstPromptSeq = entries.find(e => !e.kind || e.kind === 'prompt' || e.method === 'thread/goal/set')?.seq;
        let goalAction: CodexWakeupGoalAction | undefined;
        if (entry.method === 'thread/goal/set') {
          try {
            const rpc = JSON.parse(entry.line ?? '{}') as { params?: { objective?: unknown; tokenBudget?: unknown } };
            const obj = typeof rpc.params?.objective === 'string' && rpc.params.objective.trim()
              ? rpc.params.objective.trim()
              : text.replace(/^\s*\/goal\s+/i, '').trim();
            const budget = rpc.params?.tokenBudget === null || (typeof rpc.params?.tokenBudget === 'number' && Number.isFinite(rpc.params.tokenBudget))
              ? rpc.params.tokenBudget
              : undefined;
            if (obj) goalAction = { kind: 'set', objective: obj, ...(budget !== undefined ? { tokenBudget: budget } : {}) };
          } catch { /* fallback below */ }
        }
        if (!goalAction && /^\s*\/goal\s+/i.test(text)) {
          const obj = text.trimStart().slice('/goal '.length).trim();
          if (obj) goalAction = { kind: 'set', objective: obj };
        }
        if (!goalAction && entry.seq === firstPromptSeq) {
          if (attemptRecord?.engine === 'codex') {
            const savedCodex = readCodexPrompt(attemptDir);
            if (savedCodex?.goalAction?.kind === 'set') goalAction = savedCodex.goalAction;
          }
          if (!goalAction && text === workItem.goal) {
            goalAction = initialGoalActionFromRecord();
          }
        }
        if (goalAction?.kind === 'set' && (attachments.length > 0 || skills.length > 0)) {
          goalAction = { ...goalAction, withInitialPrompt: true };
        }
        if (text || attachments.length) return { text, attachments, skills, ...(goalAction ? { goalAction } : {}) };
      }
      throw new Error('找不到要重试的原始消息记录');
    }
    if (source.kind === 'wakeup') {
      const stageRestart = readJson<PendingWakeupPayload>(this.restartInputFilePath(stage.id));
      const failedRestarts = readJson<PendingWakeupPayload[]>(this.failedRestartsFilePath(stage.id));
      const failedWakeups = readJson<PendingWakeupPayload[]>(join(attemptDir, 'failed-wakeups.json'));
      const pendingWakeup = readJson<PendingWakeupPayload>(join(attemptDir, 'pending-wakeup.json'));
      const payloadFromAgyPrompt = (agy: NonNullable<ReturnType<LocalStageExecutor['agyState']>>) => {
        const rawText = agy.promptText ?? '';
        const goalPrefix = rawText.trimStart().startsWith('/goal ')
          ? rawText.trimStart().slice('/goal '.length).trim()
          : undefined;
        const goalAction = goalPrefix
          ? {
              kind: 'set' as const,
              objective: attemptRecord?.goal?.objective ?? goalPrefix,
              ...(attemptRecord?.goal?.tokenBudget !== undefined
                ? { tokenBudget: attemptRecord.goal.tokenBudget }
                : workItem.goalMode?.tokenBudget !== undefined
                  ? { tokenBudget: workItem.goalMode.tokenBudget }
                  : {}),
            }
          : (agy.promptLabel === workItem.goal ? initialGoalActionFromRecord() : undefined);
        return {
          text: agy.promptLabel ?? rawText,
          attachments: (agy.promptAttachments ?? []).map(att => this.attachments.get(att.id) ?? publicAttachment(att)),
          skills: toSkillRefs(agy.promptSkills),
          ...(goalAction ? { goalAction } : {}),
        };
      };
      const payloadFromCodexPrompt = (codexPrompt: NonNullable<ReturnType<typeof readCodexPrompt>>) => ({
        text: codexPrompt.label ?? codexPrompt.text,
        attachments: (codexPrompt.attachments ?? []).map(att => this.attachments.get(att.id) ?? publicAttachment(att)),
        skills: toSkillRefs(codexPrompt.skills),
        ...(codexPrompt.goalAction ? { goalAction: codexPrompt.goalAction } : {}),
      });
      if (source.inputId) {
        if (stageRestart?.id === source.inputId) return payloadFromWakeup(stageRestart);
        const matchedRestart = Array.isArray(failedRestarts) ? failedRestarts.find(wk => wk?.id === source.inputId) : undefined;
        if (matchedRestart) return payloadFromWakeup(matchedRestart);
        if (pendingWakeup?.id === source.inputId) return payloadFromWakeup(pendingWakeup);
        const matchedFailed = Array.isArray(failedWakeups) ? failedWakeups.find(wk => wk?.id === source.inputId) : undefined;
        if (matchedFailed) return payloadFromWakeup(matchedFailed);
        const agy = this.agyState(attemptDir);
        if (agy?.wakeupPromptText && (source.inputId === agy.wakeupPromptInputId || source.inputId === `agy-wakeup:a${source.attempt}`)) {
          const wakeGoal = agy.wakeupPromptText.trimStart().startsWith('/goal ')
            ? { kind: 'set' as const, objective: agy.wakeupPromptText.trimStart().slice('/goal '.length).trim() }
            : undefined;
          return {
            text: agy.wakeupPromptLabel ?? agy.wakeupPromptText,
            attachments: (agy.wakeupPromptAttachments ?? []).map(att => this.attachments.get(att.id) ?? publicAttachment(att)),
            skills: toSkillRefs(agy.wakeupPromptSkills),
            ...(wakeGoal ? { goalAction: wakeGoal } : {}),
          };
        }
        if (agy?.promptText && (source.inputId === agy.promptInputId || source.inputId === `agy-prompt:a${source.attempt}`)) {
          return payloadFromAgyPrompt(agy);
        }
        const codexPrompt = readCodexPrompt(attemptDir);
        if (codexPrompt && (source.inputId === codexPrompt.inputId || source.inputId === `codex-prompt:a${source.attempt}`)) {
          return payloadFromCodexPrompt(codexPrompt);
        }
        throw new Error('找不到要重试的原始消息记录');
      }
      if (source.seq < 0 && Array.isArray(failedWakeups)) {
        const archived = failedWakeups[Math.abs(source.seq) - 1];
        if (archived) return payloadFromWakeup(archived);
      }
      if (source.seq < 0 && Array.isArray(failedRestarts)) {
        const archived = failedRestarts[Math.abs(source.seq) - 1];
        if (archived) return payloadFromWakeup(archived);
      }
      if (stageRestart && source.seq === 0) return payloadFromWakeup(stageRestart);
      if (pendingWakeup && source.seq === 0) return payloadFromWakeup(pendingWakeup);
      const agy = this.agyState(attemptDir);
      if (agy?.wakeupPromptText && source.seq === 0) {
        const wakeGoal = agy.wakeupPromptText.trimStart().startsWith('/goal ')
          ? { kind: 'set' as const, objective: agy.wakeupPromptText.trimStart().slice('/goal '.length).trim() }
          : undefined;
        return {
          text: agy.wakeupPromptLabel ?? agy.wakeupPromptText,
          attachments: (agy.wakeupPromptAttachments ?? []).map(att => this.attachments.get(att.id) ?? publicAttachment(att)),
          skills: toSkillRefs(agy.wakeupPromptSkills),
          ...(wakeGoal ? { goalAction: wakeGoal } : {}),
        };
      }
      if (agy?.promptText && source.seq === 0) {
        return payloadFromAgyPrompt(agy);
      }
      const codexPrompt = readCodexPrompt(attemptDir);
      if (codexPrompt && source.seq === 0) {
        return payloadFromCodexPrompt(codexPrompt);
      }
    }
    throw new Error('找不到要重试的原始消息记录');
  }

  /** 为已休眠或可续接的未归档会话排队唤醒消息（支持同时携带附件、显式 Skill、目标模式动作与幂等投递键）；使用 wx 原子建文件防止并发重复唤醒 */
  queueWakeupInput(
    stage: StageTask,
    text: string,
    actor: string,
    attachments: AttachmentMeta[] = [],
    skills: SkillRef[] = [],
    clientMessageId?: string,
    goalAction?: CodexWakeupGoalAction,
    deliveryKey?: string,
    replay = false,
  ): string {
    if (deliveryKey && this.hasDeliveryKey(stage, deliveryKey)) {
      const effective = this.effectiveAttempt(stage);
      const pending = effective ? readJson<PendingWakeupPayload>(join(effective.dir, 'pending-wakeup.json')) : undefined;
      return pending?.id ?? '';
    }
    const effective = this.effectiveAttempt(stage);
    const record = effective?.record;
    const resumableState = stage.status === 'needs_attention' || stage.status === 'failed';
    if (!resumableState || !record || !effective || record.handedOffAt || record.acceptedAt || record.switchedAt) {
      throw new Error('会话当前不可通过发消息自动续接');
    }
    const resume = this.resumeStateSync(stage);
    if (!resume.available) throw new Error(resume.reason ?? '会话当前无法自动恢复');
    const delivered = this.attachments.deliver(stage.workItemId, attachments);
    const body = withAttachmentNote(text, delivered);
    const publicSkills = skills.map(s => ({ name: s.name, ...(s.displayName ? { displayName: s.displayName } : {}), ...(s.scope ? { scope: s.scope } : {}) }));
    const codexSkills: CodexSkillInput[] = record.engine === 'codex'
      ? skills.filter(s => s.name && s.path).map(s => ({ name: s.name, path: s.path, ...(s.displayName ? { displayName: s.displayName } : {}), ...(s.scope ? { scope: s.scope } : {}) }))
      : [];
    const hasGoalSet = Boolean(goalAction?.kind === 'set' && (goalAction.objective?.trim() || text.trim()));
    const goalObjective = goalAction?.objective?.trim() || text.trim();
    const effectiveGoalAction: CodexWakeupGoalAction | undefined = hasGoalSet && goalAction
      ? {
          kind: 'set',
          objective: goalObjective,
          ...(goalAction.tokenBudget !== undefined ? { tokenBudget: goalAction.tokenBudget } : {}),
          ...(record.engine === 'codex' && (delivered.length > 0 || codexSkills.length > 0 || goalAction.withInitialPrompt)
            ? { withInitialPrompt: true }
            : {}),
        }
      : goalAction;
    // Claude Code / agy 续接目标模式时以行首 `/goal <目标>` 投递且不拼接破坏停止钩子的状态行；
    // Claude Code 的普通状态约定在 --append-system-prompt 里、新开的 Codex 线程在 developerInstructions 里，消息本身不再拼
    const promptText = hasGoalSet && (record.engine === 'claude-code' || record.engine === 'agy')
      ? (/^\s*\/goal\s+/i.test(text) ? body : withAttachmentNote(`/goal ${goalObjective}`, delivered))
      : record.engine === 'claude-code' || record.statusInThread
        ? body
        : `${body}\n\n${SESSION_STATUS_PROMPT}`;
    return this.writePendingWakeupAtomic(stage, {
      ...(replay ? { replay } : {}),
      ...(clientMessageId ? { clientMessageId } : {}),
      kind: 'prompt',
      actor,
      at: new Date().toISOString(),
      label: text,
      promptText,
      ...(delivered.length ? { attachments: delivered, publicAttachments: delivered.map(publicAttachment) } : {}),
      ...(publicSkills.length ? { skills: publicSkills } : {}),
      ...(codexSkills.length ? { codexSkills } : {}),
      ...(deliveryKey ? { deliveryKey } : {}),
      ...(effectiveGoalAction ? { goalAction: effectiveGoalAction } : {}),
    }, effective.dir);
  }

  /** 为已休眠或可续接的三引擎会话排队唤醒原生命令（Codex: /compact /review；Claude: /compact /clear /context /cost /review；agy: /compact /plan） */
  queueWakeupCommand(stage: StageTask, rawName: string, rawArgs: string | undefined, actor: string): { isMaintenanceCommand: boolean; event?: SessionSystemEvent; wakeupId: string } {
    const effective = this.effectiveAttempt(stage);
    const record = effective?.record;
    const resumableState = stage.status === 'needs_attention' || stage.status === 'failed';
    if (!resumableState || !record || !effective || record.handedOffAt || record.acceptedAt || record.switchedAt) {
      throw new Error('会话当前不可通过命令自动续接');
    }
    const name = rawName.trim().replace(/^\//, '').toLowerCase();
    const args = rawArgs?.trim() || undefined;
    let isMaintenanceCommand = false;
    let runningSummary = '';
    if (record.engine === 'codex') {
      if (name === 'compact') {
        isMaintenanceCommand = true;
        runningSummary = '正在唤醒会话并压缩上下文…';
      } else if (name === 'review') {
        isMaintenanceCommand = false;
      } else {
        throw new Error(`Codex 暂不支持原生命令 /${name}`);
      }
    } else if (record.engine === 'agy') {
      if (name === 'compact') {
        isMaintenanceCommand = true;
        runningSummary = '正在唤醒会话并压缩上下文…';
      } else if (name === 'plan') {
        isMaintenanceCommand = false;
      } else {
        throw new Error(`agy 暂不支持原生命令 /${name}`);
      }
    } else {
      // claude-code
      if (name === 'compact' || name === 'clear' || name === 'context' || name === 'cost') {
        isMaintenanceCommand = true;
        runningSummary = name === 'compact' ? '正在唤醒会话并压缩上下文…'
          : name === 'clear' ? '正在唤醒会话并清空上下文…'
          : name === 'context' ? '正在唤醒会话并读取上下文占用…'
          : '正在唤醒会话并读取费用统计…';
      } else if (name === 'review') {
        isMaintenanceCommand = false;
      } else {
        throw new Error(`Claude Code 暂不支持原生命令 /${name}`);
      }
    }
    const resume = this.resumeStateSync(stage);
    if (!resume.available) throw new Error(resume.reason ?? '休眠会话当前无法自动恢复');
    const cmdText = args ? `/${name} ${args}` : `/${name}`;
    const at = new Date().toISOString();
    const view = this.session(stage);
    const promptText = isMaintenanceCommand || record.engine === 'claude-code' || record.engine === 'codex'
      ? cmdText
      : `${cmdText}\n\n${SESSION_STATUS_PROMPT}`;
    const wakeupId = this.writePendingWakeupAtomic(stage, {
      kind: 'command',
      actor,
      at,
      label: cmdText,
      promptText,
      commandName: name,
      ...(args ? { commandArgs: args } : {}),
      isMaintenanceCommand,
    }, effective.dir);
    return {
      isMaintenanceCommand,
      wakeupId,
      ...(isMaintenanceCommand ? {
        event: {
          id: `a${stage.attempts}-wakeup-cmd`,
          seq: 0,
          at,
          afterRound: view.rounds.length,
          command: name,
          status: 'running',
          summary: runningSummary,
        },
      } : {}),
    };
  }

  /** 唤醒调度失败时按请求 ID 撤销尚未消费的唤醒/重启文件，缺少 ID 时拒绝无条件删除，绝不误删并发获胜请求的 pending 文件 */
  cancelWakeup(stage: StageTask, expectedId: string): void {
    if (!expectedId) return;
    const unlinkIfMatch = (file: string) => {
      const cur = readJson<PendingWakeupPayload>(file);
      if (!cur || cur.id !== expectedId) return;
      try { unlinkSync(file); } catch { /* ignore */ }
    };
    unlinkIfMatch(this.restartInputFilePath(stage.id));
    const targetDir = this.effectiveAttempt(stage)?.dir ?? this.dir(stage);
    unlinkIfMatch(join(targetDir, 'pending-wakeup.json'));
    if (targetDir !== this.dir(stage)) {
      unlinkIfMatch(join(this.dir(stage), 'pending-wakeup.json'));
    }
    this.sessionCache.delete(stage.id);
    this.resumeViewCache.delete(stage.id);
    this.changeStatusCache.delete(stage.id);
  }

  /** 只读脱敏投影：仅暴露管家审批/提问所需白名单元数据（绝不回传原始 input 密钥或历史密钥答案）。 */
  pendingApprovalDetails(stage: StageTask): Array<{
    id: string;
    tool: string;
    detail: string;
    at: string;
    method?: string;
    unsupported?: boolean;
    scope?: 'turn';
    hasAllowOnce: boolean;
    declaredWorkdir?: string;
    questions?: ReturnType<typeof questionsOf>;
    safetyHits?: ApprovalView['safetyHits'];
    protocol: EngineProtocol;
    engine: string;
    worktree?: string;
    workspaceMode?: SessionWorkspaceMode;
  }> {
    if (!stage.attempts) return [];
    const rec = this.record(stage);
    const engine = rec?.engine ?? 'claude-code';
    const protocol = this.protocolFor(engine, rec?.protocol);
    const inbox = new AttemptInbox(this.dir(stage), { readOnly: true });
    const out: Array<{
      id: string; tool: string; detail: string; at: string; method?: string; unsupported?: boolean;
      scope?: 'turn'; hasAllowOnce: boolean; declaredWorkdir?: string;
      questions?: ReturnType<typeof questionsOf>; safetyHits?: ApprovalView['safetyHits'];
      protocol: EngineProtocol; engine: string; worktree?: string; workspaceMode?: SessionWorkspaceMode;
    }> = [];
    for (const request of inbox.approvals()) {
      if (request.status !== 'pending') continue;
      const questions = questionsOf(request);
      const rawInput = request.input && typeof request.input === 'object' ? request.input : {};
      const declared = typeof rawInput.cwd === 'string' && rawInput.cwd.trim()
        ? rawInput.cwd.trim()
        : typeof rawInput.workdir === 'string' && rawInput.workdir.trim()
          ? rawInput.workdir.trim()
          : undefined;
      const opts = Array.isArray(request.options) ? request.options as Array<Record<string, unknown>> : [];
      const hasAllowOnce = opts.some(c => c?.kind === 'allow_once' && typeof c.optionId === 'string');
      out.push({
        id: request.id,
        tool: request.tool,
        detail: approvalDetail(request),
        at: request.at,
        ...(request.method ? { method: request.method } : {}),
        ...(request.unsupported ? { unsupported: true } : {}),
        ...(request.method === 'item/permissions/requestApproval' ? { scope: 'turn' as const } : {}),
        hasAllowOnce,
        ...(declared ? { declaredWorkdir: declared } : {}),
        ...(questions.length ? { questions } : {}),
        ...(request.safetyHits?.length ? { safetyHits: request.safetyHits } : {}),
        protocol,
        engine,
        ...(rec?.worktree ? { worktree: rec.worktree } : {}),
        ...(rec?.workspaceMode ? { workspaceMode: rec.workspaceMode } : {}),
      });
    }
    return out;
  }

  private approvals(inbox: AttemptInbox, preloadedEntries?: readonly InboxEntry[]): ApprovalView[] {
    return inbox.approvals(preloadedEntries).map(request => {
      const questions = questionsOf(request);
      return { id: request.id, tool: request.tool, detail: approvalDetail(request), at: request.at,
        ...(request.method === 'item/permissions/requestApproval' ? { scope: 'turn' as const } : {}),
        status: request.status, ...(request.by ? { by: request.by, decidedAt: request.decidedAt } : {}),
        ...(questions.length ? { questions } : {}), ...(request.answers ? { answers: request.answers } : {}),
        ...(request.safetyHits?.length ? { safetyHits: request.safetyHits } : {}) };
    });
  }

  async liveState(stage: StageTask) {
    const inbox = this.inbox(stage);
    const record = this.record(stage);
    const proto = record ? this.protocolFor(record.engine, record.protocol) : undefined;
    const acpState = record && proto === 'acp' ? this.acpState(record.controlDir, record.engine) : undefined;
    const piState = record && proto === 'pi-rpc' ? this.piState(record.controlDir) : undefined;
    const acpReady = proto !== 'acp' || Boolean(acpState?.ready && (record?.sessionId ?? acpState?.sessionId));
    const piReady = proto !== 'pi-rpc' || Boolean(piState?.ready && (record?.sessionId ?? piState?.sessionId));
    const codexReady = record?.engine !== 'codex' || Boolean(readCodexState(this.dir(stage)).threadId);
    const available = stage.status === 'claimed' && !!record && !record.acceptedAt && !record.handedOffAt && acpReady && piReady && codexReady && !inbox.closed() && !inbox.exited();
    const reason = record?.acceptedAt ? '会话已验收，不能再操作'
      : record?.handedOffAt ? '会话在别处继续，请先接回来'
      : proto === 'acp' && !acpReady ? `${record!.engine === 'agy' ? 'agy ACP' : `${record!.engine} ACP`} 正在建立会话，请稍后再操作`
      : proto === 'pi-rpc' && !piReady ? `${record!.engine} RPC 正在建立会话，请稍后再操作`
      : '本机会话尚未开始或已经结束输入';
    return { available, ...(!available ? { reason: !codexReady ? 'Codex 正在建立会话，请稍后再操作' : reason } : {}), inputs: inbox.inputs(), approvals: this.approvals(inbox) };
  }
  /**
   * 给会话发一条消息。
   * @param text 人写的正文（可以为空，此时只有附件）；回放显示它，CLI 收到的是正文 + 附件说明
   * @param attachments 已核对存在的附件：复制进工作项的附件目录，图片另按引擎的原生格式随消息送达
   * @param skills 已核对合法的显式调用 Skill：Codex 走原生 UserInput.skill，所有引擎记入公开摘要供回放徽标显示
   */
  /** 按指定尝试号检查 AttemptInbox 中是否已有指定 deliveryKey 的输入（供重启崩溃对账使用，不依赖当前 stage.attempts）。 */
  findInputByDeliveryKeyForAttempt(stageId: string, attempt: number, deliveryKey: string): { seq: number; at: string } | undefined {
    if (!deliveryKey || attempt <= 0) return undefined;
    const dir = join(this.options.dataDir, 'control', `${stageId}-a${attempt}`);
    if (!existsSync(dir)) return undefined;
    const found = new AttemptInbox(dir).findByDeliveryKey(deliveryKey);
    return found ? { seq: found.seq, at: found.at } : undefined;
  }

  async sendInput(
    stage: StageTask,
    text: string,
    actor: string,
    attachments: AttachmentMeta[] = [],
    skills: SkillRef[] = [],
    clientMessageId?: string,
    goalAction?: CodexWakeupGoalAction,
    deliveryKey?: string,
    replay = false,
    steerOptions?: {
      midTurnSteer?: boolean;
      injectionKind?: 'native-steer' | 'interrupt-redirect';
      assertBeforeWrite?: () => void;
      preview?: RoutingPreview;
    },
  ): Promise<number> {
    if (deliveryKey) {
      const existing = this.inbox(stage).findByDeliveryKey(deliveryKey);
      if (existing) return existing.seq;
    }
    if (!(await this.liveState(stage)).available) throw new Error('本机会话当前不能接收输入');
    let record = this.record(stage);
    const delivered = this.attachments.deliver(stage.workItemId, attachments);
    const hasGoalSet = Boolean(goalAction?.kind === 'set' && (goalAction.objective?.trim() || text.trim()));
    const goalObjective = goalAction?.objective?.trim() || text.trim();
    let body = hasGoalSet && record?.engine !== 'codex' && !/^\s*\/goal\s+/i.test(text)
      ? withAttachmentNote(`/goal ${goalObjective}`, delivered)
      : withAttachmentNote(text, delivered);
    // 在第一条 inbox 指令落盘前读取一次；写入会使文件签名失效，写后再读会冗余回放。
    const goalCommand = /^\s*\/goal(?=$|\s)/i.test(text);
    const preSession = record && !goalCommand ? this.sessionSnapshotForRuntime(stage) : undefined;
    const preGoal = preSession?.goal;
    let goalChanged = hasGoalSet || goalCommand;
    let queuedCollabRound: number | undefined;
    if (record?.collaborationEnabled && !record.isDelegationChild && actor !== 'core' && actor !== 'steward' && !hasGoalSet && !replay) {
      const currentSession = preSession ?? this.sessionSnapshotForRuntime(stage);
      const lastRound = currentSession.rounds.at(-1);
      const nextRoundNumber = lastRound
        ? (lastRound.state === 'running' ? lastRound.number : lastRound.number + 1)
        : 1;
      if (this.delegationHooks?.prepareTurnCollaborationDirective) {
        if (!record.collabHintInjected) {
          this.delegationHooks.attachParentSession(stage.workItemId, stage.id, stage.attempts, record.collabNonce);
        }
        const turnInfo = this.delegationHooks.prepareTurnCollaborationDirective(stage.workItemId, {
          attempt: stage.attempts,
          roundNumber: nextRoundNumber,
          lastSignature: record.collabPolicySignature,
          alreadyInjectedHint: Boolean(record.collabHintInjected),
          promptText: text,
          preview: steerOptions?.preview,
        });
        if (turnInfo.enabled) queuedCollabRound = nextRoundNumber;
        if (turnInfo.directive) {
          body = `${turnInfo.directive}\n\n${body}`;
        }
        const nextInjected = Boolean(record.collabHintInjected) || (turnInfo.enabled && Boolean(turnInfo.directive));
        if (
          nextInjected !== Boolean(record.collabHintInjected)
          || (turnInfo.policySignature && turnInfo.policySignature !== record.collabPolicySignature)
        ) {
          record = {
            ...record,
            ...(nextInjected ? { collabHintInjected: true } : {}),
            ...(turnInfo.policySignature ? { collabPolicySignature: turnInfo.policySignature } : {}),
          };
          writeJson(join(this.dir(stage), 'local.json'), record);
        }
      } else if (!record.collabHintInjected) {
        const attached = this.delegationHooks?.attachParentSession(stage.workItemId, stage.id, stage.attempts, record.collabNonce);
        if (attached?.hintText) {
          body = `${attached.hintText}\n\n${body}`;
        }
        record = {
          ...record,
          collabHintInjected: true,
          ...(attached?.policySignature ? { collabPolicySignature: attached.policySignature } : {}),
        };
        writeJson(join(this.dir(stage), 'local.json'), record);
      } else if (this.delegationHooks?.buildTurnCollaborationDirective) {
        const turnInfo = this.delegationHooks.buildTurnCollaborationDirective(stage.workItemId, record.collabPolicySignature);
        if (turnInfo.directive) {
          body = `${turnInfo.directive}\n\n${body}`;
        }
        if (turnInfo.policySignature && turnInfo.policySignature !== record.collabPolicySignature) {
          record = { ...record, collabPolicySignature: turnInfo.policySignature };
          writeJson(join(this.dir(stage), 'local.json'), record);
        }
      }
    }
    const publicSkills = skills.length
      ? { skills: skills.map(s => ({ name: s.name, ...(s.displayName ? { displayName: s.displayName } : {}), ...(s.scope ? { scope: s.scope } : {}) })) }
      : {};
    const shown = {
      ...(delivered.length ? { attachments: delivered.map(publicAttachment) } : {}),
      ...(record?.isDelegationChild && record.engine !== 'codex' ? {
        requestedModel: record.requestedModel, requestedEffort: record.requestedEffort,
      } : {}),
      ...publicSkills,
      ...(clientMessageId ? { clientMessageId } : {}),
      ...(deliveryKey ? { deliveryKey } : {}),
      ...(steerOptions?.midTurnSteer ? { midTurnSteer: true } : {}),
      ...(steerOptions?.injectionKind ? { injectionKind: steerOptions.injectionKind } : {}),
    };
    // 在最后一次 await（liveState）之后、落盘写入 AttemptInbox 前执行同步终检，杜绝控制权撤销/休眠 TOCTOU
    steerOptions?.assertBeforeWrite?.();
    let seq: number;
    let goalPendingSeq: number | undefined;
    let dismissedCompletedGoalSeq: number | undefined;
    const sendProto = record ? this.protocolFor(record.engine, record.protocol) : 'claude-stream';
    if (record?.engine === 'codex') {
      const codexTurn = codexTurnSettings(coerceStoredPermissionMode(record.permissionMode), {
        readonly: record.delegationMode === 'readonly',
        extraWritableRoots: record.collabDir ? [record.collabDir] : undefined,
        forceApprovalOnRequest: Boolean(record.isDelegationChild),
      });
      if (hasGoalSet && goalAction) {
        const codexState = readCodexState(this.dir(stage));
        const idleForGoalSync = !codexState.turnId || (preSession ?? this.sessionSnapshotForRuntime(stage)).state !== 'running';
        const needsTierSync = idleForGoalSync && codexNeedsServiceTierSync(record.requestedServiceTier, codexState);
        const hasRichInput = delivered.length > 0 || skills.length > 0 || Boolean(goalAction.withInitialPrompt) || needsTierSync;
        if (!hasRichInput) {
          seq = codexSetGoal(this.inbox(stage), this.dir(stage), actor, {
            objective: goalObjective,
            status: 'active',
            ...(goalAction.tokenBudget !== undefined ? { tokenBudget: goalAction.tokenBudget } : {}),
            label: text || `/goal ${goalObjective}`,
            kind: 'prompt',
            ...(clientMessageId ? { clientMessageId } : {}),
          });
          goalPendingSeq = seq;
        } else {
          seq = codexSendText(this.inbox(stage), this.dir(stage), record.statusInThread ? body : `${body}\n\n${SESSION_STATUS_PROMPT}`, actor, codexTurn.approvalPolicy, text, codexTurn.sandboxPolicy, record.requestedModel, delivered, record.requestedEffort, skills, clientMessageId, deliveryKey, record.requestedServiceTier, needsTierSync, this.codexTurnDefaults(record));
          goalPendingSeq = codexSetGoal(this.inbox(stage), this.dir(stage), actor, {
            objective: goalObjective,
            status: 'active',
            ...(goalAction.tokenBudget !== undefined ? { tokenBudget: goalAction.tokenBudget } : {}),
            label: text || `/goal ${goalObjective}`,
          });
        }
      } else {
        if (!goalCommand) {
          const curGoal = preGoal ?? record.goal ?? readCodexState(this.dir(stage)).goal;
          if (curGoal?.status === 'complete' && !curGoal.needsCancelMarker) {
            // 同步清除 Codex 线程上已完成的旧目标，避免休眠/重连 thread/goal/get 复活旧目标
            try {
              dismissedCompletedGoalSeq = codexClearGoal(this.inbox(stage), this.dir(stage), actor);
            } catch { /* best-effort clear before normal turn */ }
          }
        }
        const forceNewTurn = steerOptions?.midTurnSteer === false;
        seq = codexSendText(this.inbox(stage), this.dir(stage), record.statusInThread ? body : `${body}\n\n${SESSION_STATUS_PROMPT}`, actor, codexTurn.approvalPolicy, text, codexTurn.sandboxPolicy, record.requestedModel, delivered, record.requestedEffort, skills, clientMessageId, deliveryKey, record.requestedServiceTier, forceNewTurn, this.codexTurnDefaults(record));
      }
    } else if (sendProto === 'acp') {
      const sid = record?.sessionId ?? (record ? this.acpState(record.controlDir, record.engine)?.sessionId : undefined);
      if (!sid) throw new Error(`${record?.engine === 'agy' ? 'agy ACP' : `${record?.engine ?? 'ACP'} ACP`} 会话尚未建立`);
      const agyBody = record?.engine === 'agy' && (hasGoalSet || parseAgyGoalPrompt(text)) ? body : `${body}\n\n${SESSION_STATUS_PROMPT}`;
      const images = record && this.engineCatalog().capabilitiesFor(record.engine).images === 'native' ? inlineImages(delivered) : [];
      seq = this.inbox(stage).send(nextSeq => agyPromptLine(nextSeq, sid, agyBody, images), { text, actor, method: 'session/prompt', ...shown });
    } else if (sendProto === 'pi-rpc') {
      const piBody = `${body}\n\n${SESSION_STATUS_PROMPT}`;
      const piBehavior = steerOptions?.midTurnSteer ? 'steer' : undefined;
      seq = this.inbox(stage).send(nextSeq => piPromptLine(nextSeq, piBody, inlineImages(delivered), piBehavior), { text, actor, method: 'prompt', ...shown });
    } else {
      seq = this.inbox(stage).send(claudeUserLine(body, inlineImages(delivered)), { text, actor, ...shown });
    }
    if (queuedCollabRound !== undefined) {
      // 此处不可 await：IPC 已可见入箱输入，必须同步绑定新链；只交给 Git 路径 stat 提示，不传入箱前的树。
      const preview = steerOptions?.preview;
      this.delegationHooks?.onParentPromptQueued?.(stage.workItemId, text, stage.attempts, queuedCollabRound, false,
        preview?.hints ? { stageId: preview.stageId, attempt: preview.attempt, worktree: preview.worktree,
          policy: preview.policy, hints: preview.hints } : undefined);
    }
    if (record && hasGoalSet && goalAction) {
      const nowIso = new Date().toISOString();
      const caps = goalCapabilitiesForEngine(record.engine);
      const optimisticGoal: SessionGoalState = {
        objective: goalObjective,
        status: 'active',
        ...(record.engine === 'codex' && goalAction.tokenBudget !== undefined ? { tokenBudget: goalAction.tokenBudget } : {}),
        startedAt: nowIso,
        updatedAt: nowIso,
        source: 'user',
        capabilities: caps,
      };
      writeJson(join(this.dir(stage), 'local.json'), {
        ...record,
        goal: optimisticGoal,
        goalCleared: false,
        ...(goalPendingSeq !== undefined ? { goalPendingSeq } : {}),
      });
      this.sessionCache.delete(stage.id);
    } else if (record && !goalCommand) {
      // 规格 §4.2：目标已完成（complete）后，用户发送下一条普通指令时自动收起目标条
      const curGoal = preGoal ?? record.goal;
      if (dismissedCompletedGoalSeq !== undefined || (curGoal?.status === 'complete' && !curGoal.needsCancelMarker)) {
        const nextRecord: LocalRecord = {
          ...record,
          goalCleared: true,
          ...(dismissedCompletedGoalSeq !== undefined ? { goalPendingSeq: dismissedCompletedGoalSeq } : {}),
        };
        goalChanged = true;
        delete nextRecord.goal;
        writeJson(join(this.dir(stage), 'local.json'), nextRecord);
        this.sessionCache.delete(stage.id);
      }
    }
    this.notifySessionChange(stage.id, goalChanged ? { immediate: true } : undefined);
    return seq;
  }

  /**
   * 执行经无头实测准入的引擎原生命令（如 /compact、/review、/clear、/context、/cost、/plan）。
   * 维护类命令标记 kind: 'command'，不追加状态行提示、不计入介入、渲染为紧凑系统事件条。
   */
  async runCommand(stage: StageTask, rawName: string, rawArgs: string | undefined, actor: string): Promise<{
    accepted: true;
    seq: number;
    isMaintenanceCommand: boolean;
    event?: SessionSystemEvent;
  }> {
    if (!(await this.liveState(stage)).available) throw new Error('本机会话当前不能执行命令');
    const record = this.record(stage);
    if (!record) throw new Error('本机会话记录不存在');
    const name = rawName.trim().replace(/^\//, '').toLowerCase();
    const args = rawArgs?.trim() || undefined;
    const view = this.session(stage);
    // 还在执行的命令（如 12 分钟的 /compact）也算忙，避免重复发送同一条命令。
    const busy = view.state === 'running' || view.pendingInputs.length > 0 || Boolean(view.systemEvents?.some(event => event.status === 'running'));
    const cmdText = args ? `/${name} ${args}` : `/${name}`;

    if (record.engine === 'codex') {
      if (name === 'compact') {
        if (busy) throw new Error('当前轮次仍在运行，请等待当前轮结束后再压缩上下文');
        const seq = codexCompact(this.inbox(stage), this.dir(stage), actor);
        this.notifySessionChange(stage.id);
        return {
          accepted: true, seq, isMaintenanceCommand: true,
          event: { id: `a${stage.attempts}-cmd-${seq}`, seq, at: new Date().toISOString(), afterRound: view.rounds.length, command: 'compact', status: 'running', summary: '正在压缩上下文…' },
        };
      }
      if (name === 'review') {
        if (busy) throw new Error('当前轮次仍在运行，请等待当前轮结束后再发起评审');
        const seq = codexStartReview(this.inbox(stage), this.dir(stage), actor, args);
        this.notifySessionChange(stage.id);
        return { accepted: true, seq, isMaintenanceCommand: false };
      }
      throw new Error(`Codex 暂不支持原生命令 /${name}`);
    }

    if (record.engine === 'agy') {
      if (!record.sessionId) throw new Error('agy ACP 会话尚未建立');
      if (name === 'compact') {
        if (busy) throw new Error('当前轮次仍在运行，请等待当前轮结束后再压缩上下文');
        const seq = this.inbox(stage).send(nextSeq => agyPromptLine(nextSeq, record.sessionId!, cmdText), {
          actor, kind: 'command', commandName: 'compact', method: 'session/prompt', text: cmdText,
        });
        this.notifySessionChange(stage.id);
        return {
          accepted: true, seq, isMaintenanceCommand: true,
          event: { id: `a${stage.attempts}-cmd-${seq}`, seq, at: new Date().toISOString(), afterRound: view.rounds.length, command: 'compact', status: 'running', summary: '正在压缩上下文…' },
        };
      }
      if (name === 'plan') {
        const seq = this.inbox(stage).send(nextSeq => agyPromptLine(nextSeq, record.sessionId!, `${cmdText}\n\n${SESSION_STATUS_PROMPT}`), {
          actor, method: 'session/prompt', text: cmdText,
        });
        this.notifySessionChange(stage.id);
        return { accepted: true, seq, isMaintenanceCommand: false };
      }
      throw new Error(`agy 暂不支持原生命令 /${name}`);
    }

    // claude-code
    if (name === 'compact' || name === 'clear' || name === 'context' || name === 'cost') {
      if (busy) throw new Error(`当前轮次仍在运行，请等待当前轮结束后再执行 /${name}`);
      const seq = this.inbox(stage).send(claudeUserLine(cmdText), {
        actor, kind: 'command', commandName: name, text: cmdText,
      });
      this.notifySessionChange(stage.id);
      const summary = name === 'compact' ? '正在压缩上下文…'
        : name === 'clear' ? '正在清空上下文…'
        : name === 'context' ? '正在读取上下文占用…'
        : '正在读取费用统计…';
      return {
        accepted: true, seq, isMaintenanceCommand: true,
        event: { id: `a${stage.attempts}-cmd-${seq}`, seq, at: new Date().toISOString(), afterRound: view.rounds.length, command: name, status: 'running', summary },
      };
    }
    if (name === 'review') {
      if (busy) throw new Error('当前轮次仍在运行，请等待当前轮结束后再发起评审');
      const seq = this.inbox(stage).send(claudeUserLine(cmdText), { actor, text: cmdText });
      this.notifySessionChange(stage.id);
      return { accepted: true, seq, isMaintenanceCommand: false };
    }
    throw new Error(`Claude Code 暂不支持原生命令 /${name}`);
  }

  /** 设置或更新本机会话的原生目标（三引擎统一：Codex 走 thread/goal/set，Claude/agy 走原生 /goal）。 */
  async setGoal(
    stage: StageTask,
    params: { objective: string; tokenBudget?: number | null },
    actor: string,
  ): Promise<LocalGoalActionResult> {
    const objective = params.objective.trim();
    if (!objective) throw new Error('目标描述不能为空');
    if (!(await this.liveState(stage)).available) throw new Error('本机会话当前不能设置目标');
    const record = this.record(stage);
    if (!record) throw new Error('本机会话记录不存在');
    const caps = goalCapabilitiesForEngine(record.engine);
    if (!caps.supported) throw new Error(caps.unsupportedReason ?? '当前引擎不支持原生目标模式');
    if (params.tokenBudget !== undefined && params.tokenBudget !== null && !caps.supportsTokenBudget) {
      throw new Error(`引擎 ${record.engine} 不支持设置 token 预算上限`);
    }
    const view = this.session(stage);
    const busy = view.state === 'running' || view.pendingInputs.length > 0 || Boolean(view.systemEvents?.some(event => event.status === 'running'));
    const nowIso = new Date().toISOString();

    if (record.engine === 'codex') {
      const codexState = readCodexState(this.dir(stage));
      let syncedTierWithTurn = false;
      if (!busy && codexNeedsServiceTierSync(record.requestedServiceTier, codexState)) {
        const codexTurn = codexTurnSettings(coerceStoredPermissionMode(record.permissionMode), {
          readonly: record.delegationMode === 'readonly',
          extraWritableRoots: record.collabDir ? [record.collabDir] : undefined,
          forceApprovalOnRequest: Boolean(record.isDelegationChild),
        });
        codexSendText(
          this.inbox(stage), this.dir(stage),
          record.statusInThread ? objective : `${objective}\n\n${SESSION_STATUS_PROMPT}`,
          actor, codexTurn.approvalPolicy, `/goal ${objective}`, codexTurn.sandboxPolicy,
          record.requestedModel, [], record.requestedEffort, [], undefined, undefined, record.requestedServiceTier, true,
        );
        syncedTierWithTurn = true;
      }
      const seq = codexSetGoal(this.inbox(stage), this.dir(stage), actor, {
        objective,
        status: 'active',
        ...(params.tokenBudget !== undefined ? { tokenBudget: params.tokenBudget } : {}),
        label: `/goal ${objective}`,
      });
      const optimisticGoal: SessionGoalState = {
        ...(view.goal ?? { startedAt: nowIso, source: 'user' as const, capabilities: caps }),
        objective,
        status: 'active',
        ...(params.tokenBudget !== undefined ? { tokenBudget: params.tokenBudget } : {}),
        updatedAt: nowIso,
        source: 'user',
        capabilities: caps,
      };
      delete optimisticGoal.statusDetail;
      delete optimisticGoal.error;
      delete optimisticGoal.pendingAction;
      writeJson(join(this.dir(stage), 'local.json'), { ...record, goal: optimisticGoal, goalCleared: false, goalPendingSeq: seq });
      this.sessionCache.delete(stage.id);
      this.notifySessionChange(stage.id, { immediate: true });
      return { ok: true, seq, goal: optimisticGoal };
    }

    if (busy) throw new Error('当前轮次仍在运行，请等待当前轮结束后再设置目标');
    try { unlinkSync(join(this.dir(stage), 'pending-goal-action.json')); } catch { /* ignore */ }
    const cmdText = `/goal ${objective}`;
    let seq: number;
    if (record.engine === 'agy') {
      const agySid = record.sessionId ?? this.agyState(this.dir(stage))?.sessionId;
      if (!agySid) throw new Error('agy ACP 会话尚未建立');
      if (view.goal && !caps.canEdit && (view.goal.status === 'active' || view.goal.needsCancelMarker)) {
        throw new Error('agy 暂不支持直接覆盖进行中或未解除的目标，请先解除当前目标后再开启新目标');
      }
      seq = this.inbox(stage).send(nextSeq => agyPromptLine(nextSeq, agySid, cmdText), {
        actor, kind: 'prompt', method: 'session/prompt', text: cmdText,
      });
    } else {
      // claude-code
      seq = this.inbox(stage).send(claudeUserLine(cmdText), {
        actor, kind: 'prompt', text: cmdText,
      });
    }
    const optimisticGoal: SessionGoalState = {
      objective,
      status: 'active',
      startedAt: nowIso,
      updatedAt: nowIso,
      source: 'user',
      capabilities: caps,
    };
    writeJson(join(this.dir(stage), 'local.json'), { ...record, goal: optimisticGoal, goalCleared: false });
    this.sessionCache.delete(stage.id);
    this.notifySessionChange(stage.id, { immediate: true });
    return { ok: true, seq, goal: optimisticGoal };
  }

  /** 暂停活跃目标（仅 Codex 原生支持优雅暂停：本轮自然完成，不再自主续跑）。 */
  async pauseGoal(stage: StageTask, actor: string): Promise<LocalGoalActionResult> {
    if (!(await this.liveState(stage)).available) throw new Error('本机会话当前不能暂停目标');
    const record = this.record(stage);
    if (!record) throw new Error('本机会话记录不存在');
    const caps = goalCapabilitiesForEngine(record.engine);
    if (!caps.canPauseResume) throw new Error('当前引擎不支持暂停目标，请使用解除目标');
    const view = this.session(stage);
    if (!view.goal) throw new Error('当前会话没有设置目标');
    const seq = codexPauseGoal(this.inbox(stage), this.dir(stage), actor);
    const updatedGoal: SessionGoalState = {
      ...view.goal,
      status: 'paused',
      updatedAt: new Date().toISOString(),
    };
    delete updatedGoal.pendingAction;
    writeJson(join(this.dir(stage), 'local.json'), { ...record, goal: updatedGoal, goalCleared: false, goalPendingSeq: seq });
    this.sessionCache.delete(stage.id);
    this.notifySessionChange(stage.id, { immediate: true });
    return { ok: true, seq, goal: updatedGoal };
  }

  /** 恢复已暂停/受阻/预算用尽的目标（仅 Codex 原生支持；支持顺带提高 tokenBudget）。 */
  async resumeGoal(
    stage: StageTask,
    params: { tokenBudget?: number | null },
    actor: string,
  ): Promise<LocalGoalActionResult> {
    if (!(await this.liveState(stage)).available) throw new Error('本机会话当前不能恢复目标');
    const record = this.record(stage);
    if (!record) throw new Error('本机会话记录不存在');
    const caps = goalCapabilitiesForEngine(record.engine);
    if (!caps.canPauseResume) throw new Error('当前引擎不支持恢复目标，请重新设置目标');
    const view = this.session(stage);
    if (!view.goal) throw new Error('当前会话没有可恢复的目标');
    if (record.engine === 'codex') {
      const codexState = readCodexState(this.dir(stage));
      const busy = view.state === 'running' || view.pendingInputs.length > 0 || Boolean(view.systemEvents?.some(event => event.status === 'running'));
      if (!busy && codexNeedsServiceTierSync(record.requestedServiceTier, codexState)) {
        const codexTurn = codexTurnSettings(coerceStoredPermissionMode(record.permissionMode), {
          readonly: record.delegationMode === 'readonly',
          extraWritableRoots: record.collabDir ? [record.collabDir] : undefined,
          forceApprovalOnRequest: Boolean(record.isDelegationChild),
        });
        codexSendText(
          this.inbox(stage), this.dir(stage),
          `继续执行目标：${view.goal.objective}`,
          actor, codexTurn.approvalPolicy, '/goal resume', codexTurn.sandboxPolicy,
          record.requestedModel, [], record.requestedEffort, [], undefined, undefined, record.requestedServiceTier, true,
        );
      }
    }
    const seq = codexResumeGoal(this.inbox(stage), this.dir(stage), actor, params.tokenBudget);
    const updatedGoal: SessionGoalState = {
      ...view.goal,
      status: 'active',
      ...(params.tokenBudget !== undefined ? { tokenBudget: params.tokenBudget } : {}),
      updatedAt: new Date().toISOString(),
    };
    delete updatedGoal.statusDetail;
    delete updatedGoal.error;
    delete updatedGoal.pendingAction;
    writeJson(join(this.dir(stage), 'local.json'), { ...record, goal: updatedGoal, goalCleared: false, goalPendingSeq: seq });
    this.sessionCache.delete(stage.id);
    this.notifySessionChange(stage.id, { immediate: true });
    return { ok: true, seq, goal: updatedGoal };
  }

  /**
   * 解除当前目标：
   * - Codex：立即发 thread/goal/clear(origin: "user")，在途轮次自然完成、不中断；
   * - Claude Code：空闲时立即发 /goal clear；运行中登记 pending-goal-action.json，本轮结束后自动解除；
   * - agy：运行中须前端二次确认（confirmInterrupt: true）后先 session/cancel 再自动发送 <!-- GOAL_CANCELLED --> 清理轨迹；空闲时直接发送清理指令。
   */
  async clearGoal(
    stage: StageTask,
    params: { confirmInterrupt?: boolean },
    actor: string,
  ): Promise<LocalGoalActionResult> {
    if (!(await this.liveState(stage)).available) throw new Error('本机会话当前不能解除目标');
    const record = this.record(stage);
    if (!record) throw new Error('本机会话记录不存在');
    const view = this.session(stage);
    if (!view.goal) return { ok: true };
    // 目标已完成且无残余钩子（Claude / agy Stop Hook 已自动清除）：直接收起本地展示态，避免浪费模型调用
    if (view.goal.status === 'complete' && !view.goal.needsCancelMarker && record.engine !== 'codex') {
      const nextRecord: LocalRecord = { ...record, goalCleared: true };
      delete nextRecord.goal;
      writeJson(join(this.dir(stage), 'local.json'), nextRecord);
      this.sessionCache.delete(stage.id);
      this.notifySessionChange(stage.id, { immediate: true });
      return { ok: true };
    }
    const busy = view.state === 'running' || view.pendingInputs.length > 0 || Boolean(view.systemEvents?.some(event => event.status === 'running'));
    const nowIso = new Date().toISOString();

    if (record.engine === 'codex') {
      const seq = codexClearGoal(this.inbox(stage), this.dir(stage), actor);
      const nextRecord: LocalRecord = { ...record, goalCleared: true, goalPendingSeq: seq };
      delete nextRecord.goal;
      writeJson(join(this.dir(stage), 'local.json'), nextRecord);
      this.sessionCache.delete(stage.id);
      this.notifySessionChange(stage.id, { immediate: true });
      return { ok: true, seq };
    }

    if (record.engine === 'claude-code') {
      if (busy) {
        const pendingPath = join(this.dir(stage), 'pending-goal-action.json');
        writeJson(pendingPath, { action: 'clear', actor, requestedAt: nowIso } satisfies PendingGoalActionFile);
        const cancellingGoal: SessionGoalState = {
          ...view.goal,
          status: 'cancelling',
          pendingAction: 'clear',
          updatedAt: nowIso,
        };
        writeJson(join(this.dir(stage), 'local.json'), { ...record, goal: cancellingGoal, goalCleared: false });
        this.sessionCache.delete(stage.id);
        this.notifySessionChange(stage.id, { immediate: true });
        return {
          ok: true,
          pending: true,
          message: '将在本轮结束后自动解除目标',
          goal: cancellingGoal,
        };
      }
      const seq = this.inbox(stage).send(claudeUserLine('/goal clear'), {
        actor, kind: 'command', commandName: 'goal', text: '/goal clear',
      });
      const nextRecord: LocalRecord = { ...record, goalCleared: true };
      delete nextRecord.goal;
      writeJson(join(this.dir(stage), 'local.json'), nextRecord);
      this.sessionCache.delete(stage.id);
      this.notifySessionChange(stage.id, { immediate: true });
      return { ok: true, seq };
    }

    // agy
    const agySid = record.sessionId ?? this.agyState(this.dir(stage))?.sessionId;
    if (!agySid) throw new Error('agy ACP 会话尚未建立');
    if (busy && !params.confirmInterrupt) {
      return {
        ok: false,
        requiresConfirmation: true,
        message: '解除 agy 目标会先打断当前正在运行的轮次，并发送结束标记以彻底清空目标钩子。确认继续？',
        goal: view.goal,
      };
    }
    if (busy) {
      writeJson(join(this.dir(stage), 'pending-goal-action.json'), { action: 'clear', actor, requestedAt: nowIso } satisfies PendingGoalActionFile);
      const cancellingGoal: SessionGoalState = {
        ...view.goal,
        status: 'cancelling',
        pendingAction: 'clear',
        updatedAt: nowIso,
      };
      writeJson(join(this.dir(stage), 'local.json'), { ...record, goal: cancellingGoal, goalCleared: false });
      const seq = this.inbox(stage).send(agyCancelLine(agySid), {
        actor, kind: 'interrupt', method: 'session/cancel', text: '解除目标前打断当前轮次',
      });
      this.sessionCache.delete(stage.id);
      this.notifySessionChange(stage.id, { immediate: true });
      return {
        ok: true,
        pending: true,
        seq,
        message: '已打断当前轮次，将在停止后自动清空 agy 目标状态',
        goal: cancellingGoal,
      };
    }
    const seq = this.inbox(stage).send(nextSeq => agyPromptLine(nextSeq, agySid, AGY_GOAL_CANCEL_PROMPT), {
      actor, kind: 'command', commandName: 'goal-cancel', method: 'session/prompt', text: AGY_GOAL_CANCEL_PROMPT,
    });
    const cancellingGoal: SessionGoalState = {
      ...view.goal,
      status: 'cancelling',
      pendingAction: 'clear',
      updatedAt: nowIso,
    };
    writeJson(join(this.dir(stage), 'local.json'), { ...record, goal: cancellingGoal, goalCleared: false });
    this.sessionCache.delete(stage.id);
    this.notifySessionChange(stage.id, { immediate: true });
    return { ok: true, pending: true, seq, goal: cancellingGoal };
  }

  /** 若休眠/可续接会话已无活跃目标或仅剩已完成展示态，本地直接收起而无需唤醒 CLI 进程。 */
  tryClearParkedGoalLocally(stage: StageTask): boolean {
    const effective = this.effectiveAttempt(stage);
    const record = effective?.record;
    if (!record || !effective) return false;
    const view = this.session(stage);
    if (!view.goal || (view.goal.status === 'complete' && !view.goal.needsCancelMarker)) {
      const nextRecord: LocalRecord = { ...record, goalCleared: true };
      delete nextRecord.goal;
      writeJson(join(effective.dir, 'local.json'), nextRecord);
      this.sessionCache.delete(stage.id);
      this.notifySessionChange(stage.id, { immediate: true });
      return true;
    }
    return false;
  }

  /** 为已休眠或可续接会话排队唤醒目标动作（set / resume / clear）。 */
  queueWakeupGoal(
    stage: StageTask,
    action: { kind: 'set' | 'resume' | 'clear'; objective?: string; tokenBudget?: number | null },
    actor: string,
  ): LocalGoalActionResult {
    const effective = this.effectiveAttempt(stage);
    const record = effective?.record;
    const resumableState = stage.status === 'needs_attention' || stage.status === 'failed';
    if (!resumableState || !record || !effective || record.handedOffAt || record.acceptedAt || record.switchedAt) {
      throw new Error('会话当前不可通过目标指令自动续接');
    }
    const caps = goalCapabilitiesForEngine(record.engine);
    if (!caps.supported) throw new Error(caps.unsupportedReason ?? '当前引擎不支持原生目标模式');
    if (action.kind === 'resume' && !caps.canPauseResume) {
      throw new Error('当前引擎不支持恢复目标，请重新设置目标');
    }
    if (action.kind === 'resume' && !this.session(stage).goal) {
      throw new Error('当前会话没有可恢复的目标');
    }
    if (action.tokenBudget !== undefined && action.tokenBudget !== null && !caps.supportsTokenBudget) {
      throw new Error(`引擎 ${record.engine} 不支持设置 token 预算上限`);
    }
    const resume = this.resumeStateSync(stage);
    if (!resume.available) throw new Error(resume.reason ?? '休眠会话当前无法自动恢复');
    const at = new Date().toISOString();
    const objective = action.objective?.trim();
    if (action.kind === 'set' && !objective) throw new Error('目标描述不能为空');

    if (record.engine === 'codex') {
      const label = action.kind === 'set' ? `/goal ${objective}` : action.kind === 'resume' ? '/goal resume' : '/goal clear';
      const wakeupId = this.writePendingWakeupAtomic(stage, {
        kind: 'goal',
        actor,
        at,
        label,
        promptText: label,
        goalAction: {
          kind: action.kind,
          ...(objective ? { objective } : {}),
          ...(action.tokenBudget !== undefined ? { tokenBudget: action.tokenBudget } : {}),
        },
      }, effective.dir);
      return { ok: true, pending: true, wakeupId };
    }

    if (action.kind === 'clear') {
      if (record.engine === 'agy') {
        const wakeupId = this.writePendingWakeupAtomic(stage, {
          kind: 'command',
          actor,
          at,
          label: '/goal clear',
          promptText: AGY_GOAL_CANCEL_PROMPT,
          commandName: 'goal-cancel',
          isMaintenanceCommand: true,
        }, effective.dir);
        return { ok: true, pending: true, wakeupId };
      }
      const wakeupId = this.writePendingWakeupAtomic(stage, {
        kind: 'command',
        actor,
        at,
        label: '/goal clear',
        promptText: '/goal clear',
        commandName: 'goal',
        isMaintenanceCommand: true,
      }, effective.dir);
      return { ok: true, pending: true, wakeupId };
    }

    // Claude / agy set goal on wakeup
    const cmdText = `/goal ${objective}`;
    const wakeupId = this.writePendingWakeupAtomic(stage, {
      kind: 'prompt',
      actor,
      at,
      label: cmdText,
      promptText: cmdText,
    }, effective.dir);
    return { ok: true, pending: true, wakeupId };
  }
  private isInterruptedEditable(
    stage: StageTask,
    record?: LocalRecord,
    recovery?: { resume?: { available: boolean }; restart?: { available: boolean } },
  ): boolean {
    if ((stage.status !== 'needs_attention' && stage.status !== 'failed') || !record || record.handedOffAt || record.acceptedAt) {
      return false;
    }
    if (recovery) {
      if (record.parkedAt) return Boolean(recovery.resume?.available);
      return Boolean(recovery.resume?.available || recovery.restart?.available);
    }
    const resume = this.resumeStateSync(stage);
    if (resume.available) return true;
    if (record.parkedAt) return false;
    return this.restartStateCoreSync(stage, resume).available;
  }
  sessionPermissionMode(stage: StageTask): UnifiedCockpitPermissionMode | undefined {
    const record = this.effectiveAttempt(stage)?.record;
    return record && coerceStoredPermissionMode(record.permissionMode);
  }
  private approvalContext(stage: StageTask, record: LocalRecord): ApprovalContext {
    const authority = record.isDelegationChild ? this.delegationHooks?.childAuthority?.(stage.id) : undefined;
    const permission = authority
      ? capDelegationPermission(record.childPermissionLimit, authority.permission)
      : coerceStoredPermissionMode(record.permissionMode);
    const collabMcpServerConflict = !record.isDelegationChild && record.engine === 'agy' && record.collaborationEnabled
      ? hasAgyCollabMcpConflict(
          record.worktree,
          record.accountId
            ? [homedir(), join(this.options.dataDir, 'accounts', 'agy', record.accountId)]
            : undefined,
        )
      : undefined;
    const allowedReadonlyDirs = record.isDelegationChild
      ? [...new Set([
          this.attachments.workItemDir(stage.workItemId),
          ...(record.delegationParentWorkItemId ? [this.attachments.workItemDir(record.delegationParentWorkItemId)] : []),
        ])]
      : undefined;
    return {
      engine: record.engine, protocol: this.protocolFor(record.engine, record.protocol), worktree: record.worktree, cwd: record.sessionCwd,
      permission, collaborationEnabled: record.collaborationEnabled,
      expectedCollabBinPath: join(this.options.dataDir, 'local-bin', 'yanshi-collab'),
      protectedDirs: [this.options.dataDir],
      ...(allowedReadonlyDirs ? { allowedReadonlyDirs } : {}),
      ...(collabMcpServerConflict !== undefined ? { collabMcpServerConflict } : {}),
      child: record.isDelegationChild ? {
        mode: record.delegationMode ?? 'readonly',
        ...(authority ?? { permission, active: !record.managedDelegation, takenOver: false }),
      } : undefined,
    };
  }
  private resolvePending(stage: StageTask, record: LocalRecord, actor: string): boolean {
    if (!record.isDelegationChild && record.permissionMode !== 'bypassPermissions') return false;
    const inbox = this.inbox(stage);
    if (!resolvePendingApprovals(inbox, this.approvalContext(stage, record), actor)) return false;
    this.sessionCache.delete(stage.id);
    if (record.isDelegationChild) this.delegationHooks?.onChildApprovalChanged(stage.id, inbox.approvals().some(a => a.status === 'pending'));
    return true;
  }
  async setPermissionMode(stage: StageTask, mode: CockpitPermissionMode, actor: string): Promise<{ from: CockpitPermissionMode; seq?: number }> {
    const interrupted = this.isInterruptedEditable(stage, this.effectiveAttempt(stage)?.record);
    if (!interrupted && !(await this.liveState(stage)).available) throw new Error('本机会话当前不能切换权限模式');
    const effective = this.effectiveAttempt(stage);
    if (!effective) throw new Error('本机会话记录不存在');
    const record = effective.record;
    let normalized = normalizePermissionMode(record.engine, mode);
    const from = coerceStoredPermissionMode(record.permissionMode ?? defaultPermissionModeForEngine(record.engine));
    let childPermissionLimit = record.childPermissionLimit;
    if (record.isDelegationChild) {
      const authority = this.delegationHooks?.childAuthority?.(stage.id);
      if (actor === 'core' && authority && authority.permission !== normalized) return { from };
      if (actor === 'core') normalized = capDelegationPermission(childPermissionLimit, normalized);
      if (actor !== 'core' && authority) {
        if (capDelegationPermission(normalized, authority.permission) !== normalized) throw new Error('子会话权限不能高于主会话当前授权');
        childPermissionLimit = normalized === authority.permission ? undefined : normalized;
      }
    }
    const updated = { ...record, permissionMode: normalized, childPermissionLimit };
    if (from === normalized) {
      if (childPermissionLimit !== record.childPermissionLimit) writeJson(join(effective.dir, 'local.json'), updated);
      if (record.isDelegationChild && !interrupted && this.resolvePending(stage, updated, actor)) {
        this.notifySessionChange(stage.id, { immediate: true });
      }
      return { from };
    }
    if (interrupted) {
      writeJson(join(effective.dir, 'local.json'), updated);
      this.sessionCache.delete(stage.id);
      this.notifySessionChange(stage.id, { immediate: true });
      return { from };
    }
    if (!record.sessionId) throw new Error(`${record.engine} 会话尚未建立，不能切换权限模式`);
    const permProto = this.protocolFor(record.engine, record.protocol);
    let seq: number | undefined;
    if (permProto === 'codex-rpc' || permProto === 'pi-rpc') {
      // Codex applies policy + sandboxPolicy on next turn/start; Pi-RPC enforces permissions at the host approval gateway.
    } else if (permProto === 'acp') {
      const quirks = this.engineCatalog().get(record.engine)?.quirks;
      // 协作子会话不得向非 agy 通用 ACP 引擎下发原生 bypassPermissions，降为 default 由宿主门禁检查 L2 红线后自动放行
      const wireFrom = record.isDelegationChild && record.engine !== 'agy' && from === 'bypassPermissions' ? 'default' : from;
      const wireNext = record.isDelegationChild && record.engine !== 'agy' && normalized === 'bypassPermissions' ? 'default' : normalized;
      const fromModeId = record.engine === 'agy' ? agyAcpModeForPermission(wireFrom) : mapPermissionToAcpMode(wireFrom, quirks);
      const nextModeId = record.engine === 'agy' ? agyAcpModeForPermission(wireNext) : mapPermissionToAcpMode(wireNext, quirks);
      if (fromModeId !== nextModeId) {
        seq = this.inbox(stage).send(
          nextSeq => record.engine === 'agy'
            ? agyModeLine(nextSeq, record.sessionId!, wireNext)
            : JSON.stringify({ jsonrpc: '2.0', id: nextSeq, method: 'session/set_mode', params: { sessionId: record.sessionId!, modeId: nextModeId } }),
          { kind: 'permission_mode', actor, text: normalized },
        );
      }
    } else {
      const claudeTargetMode = record.isDelegationChild && normalized === 'bypassPermissions' ? 'default' : normalized;
      seq = this.inbox(stage).send(nextSeq => claudeModeLine(nextSeq, claudeTargetMode), { kind: 'permission_mode', actor, text: normalized });
    }
    writeJson(join(this.dir(stage), 'local.json'), updated);
    this.sessionCache.delete(stage.id);
    this.resolvePending(stage, updated, actor);
    this.notifySessionChange(stage.id, { immediate: true });
    return { from, ...(seq !== undefined ? { seq } : {}) };
  }
  /** 将协作子会话的运行时与磁盘记录权限模式同步为主会话当前权限（兼容运行中、初始化中与已休眠子会话）。 */
  async syncChildPermissionMode(stage: StageTask, mode: UnifiedCockpitPermissionMode, actor: string): Promise<void> {
    if (!stage.attempts) return;
    const live = await this.liveState(stage);
    const effective = this.effectiveAttempt(stage);
    const record = effective?.record;
    if (!effective || !record) return;
    const requested = normalizePermissionMode(record.engine, mode);
    const authority = this.delegationHooks?.childAuthority?.(stage.id);
    if (authority && authority.permission !== requested) return;
    if (live.available && record.sessionId) {
      await this.setPermissionMode(stage, requested, actor);
      return;
    }
    const normalized = capDelegationPermission(record.childPermissionLimit, requested);
    const from = coerceStoredPermissionMode(record.permissionMode ?? defaultPermissionModeForEngine(record.engine));
    if (from !== normalized) {
      writeJson(join(effective.dir, 'local.json'), { ...record, permissionMode: normalized });
      this.sessionCache.delete(stage.id);
    }
    const clearedAny = live.available ? this.resolvePending(stage, { ...record, permissionMode: normalized }, actor) : false;
    if (from !== normalized || clearedAny) this.notifySessionChange(stage.id, { immediate: true });
  }
  async setModel(stage: StageTask, model: string, actor: string, effortOverride?: string, serviceTierOverride?: string): Promise<{ from: string; to: string; seq?: number; appliesNextTurn?: boolean; effortFrom?: string; effortTo?: string; serviceTierFrom?: string; serviceTierTo?: string }> {
    const effective = this.effectiveAttempt(stage);
    const record = effective?.record;
    const interrupted = this.isInterruptedEditable(stage, record);
    if (!interrupted && !(await this.liveState(stage)).available) throw new Error('本机会话当前不能切换模型');
    if (!record || !effective) throw new Error('本机会话记录不存在');
    const modelProto = this.protocolFor(record.engine, record.protocol);
    const agyState = modelProto === 'acp' ? this.acpState(effective.dir, record.engine) : undefined;
    const piState = modelProto === 'pi-rpc' ? this.piState(effective.dir) : undefined;
    const knownAgy = record.runtimeModelOptions?.map(opt => opt.value)
      ?? agyState?.modelOptions?.map(opt => opt.value)
      ?? (record.engine === 'agy' ? this.options.modelCatalog?.knownAgyModelValues() : undefined);
    const target = validateSessionModel(record.engine, model, knownAgy);
    const from = normalizeRequestedModel(record.requestedModel);
    const effortFrom = normalizeRequestedEffort(record.requestedEffort);
    const serviceTierFrom = normalizeRequestedServiceTier(record.requestedServiceTier);
    const sameModel = from === target;
    const enrichedOptions = this.enrichRuntimeModelOptions(record.engine, record.runtimeModelOptions);
    const nextMeta = this.resolveEffortMeta(
      record.engine,
      target,
      enrichedOptions,
      modelProto === 'acp' ? agyState?.effortOptions : modelProto === 'pi-rpc' ? piState?.effortOptions : undefined,
      { agyEffortsModel: modelProto === 'acp' ? agyState?.effortOptionsModel : undefined, modelPending: !sameModel },
    );
    const nextServiceTierMeta = this.resolveServiceTierMeta(record.engine, target, enrichedOptions);
    const explicitEffort = effortOverride !== undefined
      ? validateSessionEffort(effortOverride, nextMeta.supported)
      : undefined;
    const explicitServiceTier = serviceTierOverride !== undefined
      ? validateSessionServiceTier(serviceTierOverride, nextServiceTierMeta.supported, { engine: record.engine, knownModel: nextServiceTierMeta.knownModel })
      : undefined;
    if (
      sameModel
      && !record.modelError
      && (explicitEffort === undefined || explicitEffort === effortFrom)
      && (explicitServiceTier === undefined || explicitServiceTier === serviceTierFrom)
    ) {
      return { from, to: target, ...(record.engine === 'codex' || interrupted ? { appliesNextTurn: true } : {}) };
    }
    const computeNextEffort = (curEffort: string): { nextEffort: string; changed: boolean } => {
      if (explicitEffort !== undefined) return { nextEffort: explicitEffort, changed: explicitEffort !== curEffort };
      if (curEffort !== 'default' && nextMeta.supported?.length && !nextMeta.supported.includes(curEffort)) {
        return { nextEffort: 'default', changed: true };
      }
      return { nextEffort: curEffort, changed: false };
    };
    const effortPlan = computeNextEffort(effortFrom);
    const computeNextServiceTier = (curTier: string): { nextServiceTier: string; changed: boolean } => {
      if (record.engine !== 'claude-code' && record.engine !== 'codex') return { nextServiceTier: 'default', changed: curTier !== 'default' };
      if (explicitServiceTier !== undefined) return { nextServiceTier: explicitServiceTier, changed: explicitServiceTier !== curTier };
      if (curTier === 'default') return { nextServiceTier: 'default', changed: false };
      if (!nextServiceTierMeta.knownModel && !nextServiceTierMeta.supported?.length) {
        return { nextServiceTier: curTier, changed: false };
      }
      const adapted = adaptServiceTierForModel(curTier, nextServiceTierMeta.supported);
      return { nextServiceTier: adapted.requested, changed: adapted.requested !== curTier };
    };
    const serviceTierPlan = computeNextServiceTier(serviceTierFrom);

    if (interrupted) {
      const next: LocalRecord = {
        ...record,
        requestedModel: target,
        requestedEffort: effortPlan.nextEffort,
        requestedServiceTier: serviceTierPlan.nextServiceTier,
      };
      delete next.modelError;
      if (effortPlan.changed || !sameModel) {
        delete next.effortError;
        delete next.runtimeEffort;
      }
      if (serviceTierPlan.changed || !sameModel) {
        delete next.serviceTierError;
        delete next.runtimeServiceTier;
      }
      writeJson(join(effective.dir, 'local.json'), next);
      this.sessionCache.delete(stage.id);
      return {
        from, to: target, appliesNextTurn: true,
        ...(effortPlan.changed ? { effortFrom, effortTo: effortPlan.nextEffort } : {}),
        ...(serviceTierPlan.changed ? { serviceTierFrom, serviceTierTo: serviceTierPlan.nextServiceTier } : {}),
      };
    }
    if (!record.sessionId) throw new Error(`${record.engine} 会话尚未建立，不能切换模型`);

    if (record.engine === 'codex') {
      const codexState = readCodexState(this.dir(stage));
      const next: LocalRecord = {
        ...record,
        requestedModel: target,
        requestedEffort: effortPlan.nextEffort,
        requestedServiceTier: serviceTierPlan.nextServiceTier,
      };
      delete next.modelError;
      delete next.defaultEffortHint;
      delete next.defaultEffortModel;
      if (effortPlan.nextEffort !== 'default') {
        delete next.resetEffortToDefault;
      } else if (!sameModel || codexState.effort) {
        next.resetEffortToDefault = Boolean(codexState.effort || record.resetEffortToDefault);
      }
      if (effortPlan.changed || !sameModel) {
        delete next.effortError;
        delete next.runtimeEffort;
      }
      if (serviceTierPlan.changed) {
        delete next.serviceTierError;
      }
      writeJson(join(this.dir(stage), 'local.json'), next);
      this.notifySessionChange(stage.id);
      return {
        from, to: target, appliesNextTurn: true,
        ...(effortPlan.changed ? { effortFrom, effortTo: effortPlan.nextEffort } : {}),
        ...(serviceTierPlan.changed ? { serviceTierFrom, serviceTierTo: serviceTierPlan.nextServiceTier } : {}),
      };
    }

    let seq: number | undefined;
    if (!sameModel || record.modelError) {
      if (modelProto === 'acp') {
        const label = record.engine === 'agy' ? 'agy ACP' : `${record.engine} ACP`;
        if (!agyState?.modelConfigId && agyState?.modelSwitchMethod !== 'set_model') {
          throw new Error(`${label} 当前会话未公布模型配置项，暂时不能切换模型`);
        }
        const resolved = target === 'default' ? (record.defaultModelHint ?? agyState.defaultModelHint ?? agyState.initialModel ?? agyState.model) : target;
        if (!resolved) throw new Error(`${label} 当前会话尚无默认模型，暂时不能切回默认`);
        const liveOptions = agyState.modelOptions?.map(opt => opt.value) ?? [];
        if (liveOptions.length && !liveOptions.includes(resolved) && !this.engineCatalog().capabilitiesFor(record.engine).allowCustomModel) {
          throw new Error(`${label} 当前不支持模型 ${resolved}（可选：${liveOptions.join('、')}）`);
        }
        if (agyState.modelConfigId) {
          seq = this.inbox(stage).send(nextSeq => agyConfigOptionLine(nextSeq, record.sessionId!, agyState.modelConfigId!, resolved), {
            kind: 'model', actor, method: 'session/set_config_option', text: resolved,
          });
        } else {
          seq = this.inbox(stage).send(nextSeq => acpSetModelLine(nextSeq, record.sessionId!, resolved), {
            kind: 'model', actor, method: 'session/set_model', text: resolved,
          });
        }
      } else if (modelProto === 'pi-rpc') {
        const resolved = target === 'default' ? (record.defaultModelHint ?? piState?.defaultModelHint ?? piState?.initialModel ?? piState?.model) : target;
        if (!resolved) throw new Error(`${record.engine} 当前会话尚无默认模型，暂时不能切回默认`);
        seq = this.inbox(stage).send(nextSeq => piSetModelLine(nextSeq, resolved, piState?.modelOptions), {
          kind: 'model', actor, method: 'set_model', text: resolved,
        });
      } else {
        seq = this.inbox(stage).send(nextSeq => claudeModelLine(nextSeq, target), { kind: 'model', actor, text: target });
      }
    }
    const next: LocalRecord = {
      ...record,
      requestedModel: target,
      requestedEffort: effortPlan.nextEffort,
      requestedServiceTier: serviceTierPlan.nextServiceTier,
    };
    delete next.modelError;
    if (!sameModel) {
      delete next.runtimeEffort;
      delete next.defaultEffortHint;
      delete next.defaultEffortModel;
    }
    if (effortPlan.changed || explicitEffort !== undefined) {
      delete next.effortError;
    }
    if (serviceTierPlan.changed || explicitServiceTier !== undefined) {
      delete next.serviceTierError;
    }
    if (modelProto === 'acp') {
      if (seq !== undefined) {
        // 等新模型 configOptions 回执落定后，由 ACP 回执循环按真实档位自动对齐 thought_level
        next.pendingEffortAfterModelSeq = seq;
      } else if (explicitEffort !== undefined && effortPlan.changed) {
        if (agyState?.effortConfigId) {
          const resolvedEff = explicitEffort === 'default' ? (nextMeta.defaultEffort ?? agyState.initialEffort ?? agyState.effort) : explicitEffort;
          if (resolvedEff) {
            this.inbox(stage).send(nextSeq => agyConfigOptionLine(nextSeq, record.sessionId!, agyState.effortConfigId!, resolvedEff), {
              kind: 'effort', actor, method: 'session/set_config_option', text: resolvedEff,
            });
          }
        }
      }
    } else if (modelProto === 'pi-rpc') {
      if (effortPlan.changed) {
        const resolvedEff = effortPlan.nextEffort === 'default' ? (piState?.initialEffort ?? 'medium') : effortPlan.nextEffort;
        this.inbox(stage).send(nextSeq => piSetThinkingLevelLine(nextSeq, resolvedEff), {
          kind: 'effort', actor, method: 'set_thinking_level', text: resolvedEff,
        });
      }
    } else {
      if (effortPlan.changed) {
        this.inbox(stage).send(nextSeq => claudeEffortLine(nextSeq, effortPlan.nextEffort === 'default' ? null : effortPlan.nextEffort), {
          kind: 'effort', actor, text: effortPlan.nextEffort,
        });
      }
      if (serviceTierPlan.changed) {
        this.inbox(stage).send(nextSeq => claudeServiceTierLine(nextSeq, serviceTierPlan.nextServiceTier !== 'default'), {
          kind: 'service_tier', actor, text: serviceTierPlan.nextServiceTier,
        });
      }
    }
    writeJson(join(this.dir(stage), 'local.json'), next);
    this.notifySessionChange(stage.id);
    return {
      from, to: target, ...(seq !== undefined ? { seq } : {}),
      ...(effortPlan.changed ? { effortFrom, effortTo: effortPlan.nextEffort } : {}),
      ...(serviceTierPlan.changed ? { serviceTierFrom, serviceTierTo: serviceTierPlan.nextServiceTier } : {}),
    };
  }
  async setEffort(stage: StageTask, effort: string, actor: string): Promise<{ from: string; to: string; seq?: number; appliesNextTurn?: boolean }> {
    const effective = this.effectiveAttempt(stage);
    const record = effective?.record;
    const interrupted = this.isInterruptedEditable(stage, record);
    if (!interrupted && !(await this.liveState(stage)).available) throw new Error('本机会话当前不能切换思考强度');
    if (!record || !effective) throw new Error('本机会话记录不存在');
    const effProto = this.protocolFor(record.engine, record.protocol);
    const agyState = effProto === 'acp' ? this.acpState(effective.dir, record.engine) : undefined;
    const piState = effProto === 'pi-rpc' ? this.piState(effective.dir) : undefined;
    const inbox = !interrupted ? this.inbox(stage) : undefined;
    const latestModelEntry = inbox ? inbox.entries().filter(entry => entry.kind === 'model').at(-1) : undefined;
    const settledModelSeq = effProto === 'acp'
      ? Math.max(record.modelSettledSeq ?? -1, agyState?.modelSettledSeq ?? -1)
      : effProto === 'pi-rpc'
        ? Math.max(record.modelSettledSeq ?? -1, piState?.modelSettledSeq ?? -1)
        : (record.modelSettledSeq ?? -1);
    const modelInFlight = effProto === 'acp' && Boolean(latestModelEntry && latestModelEntry.seq > settledModelSeq);
    const effectiveModel = record.requestedModel && record.requestedModel !== 'default' ? record.requestedModel : record.runtimeModel ?? 'default';
    const meta = this.resolveEffortMeta(
      record.engine,
      effectiveModel,
      this.enrichRuntimeModelOptions(record.engine, record.runtimeModelOptions),
      effProto === 'acp' ? agyState?.effortOptions : effProto === 'pi-rpc' ? piState?.effortOptions : undefined,
      { agyEffortsModel: effProto === 'acp' ? agyState?.effortOptionsModel : undefined, modelPending: modelInFlight },
    );
    const target = validateSessionEffort(effort, meta.supported);
    const from = normalizeRequestedEffort(record.requestedEffort);
    if (from === target && !record.effortError) return { from, to: target, ...(record.engine === 'codex' || interrupted ? { appliesNextTurn: true } : {}) };
    if (interrupted) {
      const next: LocalRecord = { ...record, requestedEffort: target };
      delete next.effortError;
      writeJson(join(effective.dir, 'local.json'), next);
      this.sessionCache.delete(stage.id);
      return { from, to: target, appliesNextTurn: true };
    }
    if (!record.sessionId) throw new Error(`${record.engine} 会话尚未建立，不能切换思考强度`);

    if (record.engine === 'codex') {
      const codexState = readCodexState(this.dir(stage));
      const next: LocalRecord = { ...record, requestedEffort: target };
      delete next.effortError;
      delete next.defaultEffortHint;
      delete next.defaultEffortModel;
      if (target === 'default') {
        if (codexState.effort || record.resetEffortToDefault) next.resetEffortToDefault = true;
      } else {
        delete next.resetEffortToDefault;
      }
      writeJson(join(this.dir(stage), 'local.json'), next);
      this.notifySessionChange(stage.id);
      return { from, to: target, appliesNextTurn: true };
    }

    if (effProto === 'acp' && modelInFlight && latestModelEntry) {
      // ACP 切模型尚未回执：先登记目标强度与屏障序号，等新模型 configOptions 回来后自动串行补发，杜绝 409 与竞态
      const next: LocalRecord = { ...record, requestedEffort: target, pendingEffortAfterModelSeq: latestModelEntry.seq };
      delete next.effortError;
      delete next.runtimeEffort;
      writeJson(join(this.dir(stage), 'local.json'), next);
      this.notifySessionChange(stage.id);
      return { from, to: target };
    }

    let seq: number;
    if (effProto === 'acp') {
      const label = record.engine === 'agy' ? 'agy ACP' : `${record.engine} ACP`;
      if (!agyState?.effortConfigId) throw new Error(`${label} 当前会话未公布思考强度配置项，暂时不能切换`);
      const resolved = target === 'default' ? (meta.defaultEffort ?? agyState.initialEffort ?? agyState.effort) : target;
      if (!resolved) throw new Error(`${label} 当前会话尚无默认思考强度，暂时不能切回默认`);
      const liveOptions = agyState.effortOptions ?? [];
      if (liveOptions.length && !liveOptions.includes(resolved)) {
        throw new Error(`当前模型不支持思考强度 ${resolved}（可选：${liveOptions.join(' / ')}）`);
      }
      seq = inbox!.send(nextSeq => agyConfigOptionLine(nextSeq, record.sessionId!, agyState.effortConfigId!, resolved), {
        kind: 'effort', actor, method: 'session/set_config_option', text: resolved,
      });
    } else if (effProto === 'pi-rpc') {
      const resolved = target === 'default' ? (piState?.initialEffort ?? 'medium') : target;
      seq = inbox!.send(nextSeq => piSetThinkingLevelLine(nextSeq, resolved), {
        kind: 'effort', actor, method: 'set_thinking_level', text: resolved,
      });
    } else {
      seq = inbox!.send(nextSeq => claudeEffortLine(nextSeq, target === 'default' ? null : target), {
        kind: 'effort', actor, text: target,
      });
    }
    const next: LocalRecord = { ...record, requestedEffort: target };
    delete next.effortError;
    delete next.pendingEffortAfterModelSeq;
    writeJson(join(this.dir(stage), 'local.json'), next);
    this.notifySessionChange(stage.id);
    return { from, to: target, seq };
  }
  async setServiceTier(stage: StageTask, serviceTier: string, actor: string): Promise<{ from: string; to: string; seq?: number; appliesNextTurn?: boolean }> {
    const effective = this.effectiveAttempt(stage);
    const record = effective?.record;
    const interrupted = this.isInterruptedEditable(stage, record);
    if (!interrupted && !(await this.liveState(stage)).available) throw new Error('本机会话当前不能切换速度档位');
    if (!record || !effective) throw new Error('本机会话记录不存在');
    if (record.engine !== 'claude-code' && record.engine !== 'codex') {
      throw new Error(`${record.engine === 'agy' ? 'Antigravity' : record.engine} 暂不支持速度档位`);
    }
    const effectiveModel = record.requestedModel && record.requestedModel !== 'default' ? record.requestedModel : record.runtimeModel ?? 'default';
    const meta = this.resolveServiceTierMeta(
      record.engine,
      effectiveModel,
      this.enrichRuntimeModelOptions(record.engine, record.runtimeModelOptions),
    );
    const target = validateSessionServiceTier(serviceTier, meta.supported, { engine: record.engine, knownModel: meta.knownModel });
    const from = normalizeRequestedServiceTier(record.requestedServiceTier);
    if (from === target && !record.serviceTierError) {
      return { from, to: target, ...(record.engine === 'codex' || interrupted ? { appliesNextTurn: true } : {}) };
    }
    if (interrupted) {
      const next: LocalRecord = { ...record, requestedServiceTier: target };
      delete next.serviceTierError;
      writeJson(join(effective.dir, 'local.json'), next);
      this.sessionCache.delete(stage.id);
      return { from, to: target, appliesNextTurn: true };
    }
    if (!record.sessionId) throw new Error(`${record.engine} 会话尚未建立，不能切换速度档位`);

    if (record.engine === 'codex') {
      if (this.session(stage).goal?.status === 'active') {
        throw new Error('目标自主续轮中暂不可切换速度档位，暂停或结束后可切换');
      }
      const next: LocalRecord = { ...record, requestedServiceTier: target };
      delete next.serviceTierError;
      writeJson(join(this.dir(stage), 'local.json'), next);
      this.notifySessionChange(stage.id);
      return { from, to: target, appliesNextTurn: true };
    }

    const seq = this.inbox(stage).send(nextSeq => claudeServiceTierLine(nextSeq, target !== 'default'), {
      kind: 'service_tier', actor, text: target,
    });
    const next: LocalRecord = { ...record, requestedServiceTier: target };
    delete next.serviceTierError;
    writeJson(join(this.dir(stage), 'local.json'), next);
    this.notifySessionChange(stage.id);
    return { from, to: target, seq };
  }
  async takeOver(): Promise<void> { /* 会话阶段从认领开始就由管理员接管。 */ }
  async interrupt(stage: StageTask, actor: string): Promise<number> {
    if (!(await this.liveState(stage)).available) throw new Error('本机会话当前不能打断');
    const record = this.record(stage);
    const proto = record ? this.protocolFor(record.engine, record.protocol) : 'claude-stream';
    const seq = proto === 'codex-rpc'
      ? (() => {
          const codexState = readCodexState(this.dir(stage));
          const curGoal = this.session(stage).goal ?? record?.goal ?? codexState.goal;
          const shouldClearGoal = Boolean(
            curGoal && (curGoal.status === 'active' || curGoal.status === 'cancelling'),
          );
          let clearSeq: number | undefined;
          if (shouldClearGoal && codexState.threadId) {
            // Codex 0.177.3 实测：仅发 turn/interrupt 后目标仍为 active，下一条普通对话会重新触发自主续跑；打断时一并解除目标
            clearSeq = codexClearGoal(this.inbox(stage), this.dir(stage), actor);
            if (record) {
              const nextRecord: LocalRecord = { ...record, goalCleared: true, goalPendingSeq: clearSeq };
              delete nextRecord.goal;
              writeJson(join(this.dir(stage), 'local.json'), nextRecord);
              this.sessionCache.delete(stage.id);
            }
          }
          if (codexState.turnId) {
            return codexInterrupt(this.inbox(stage), this.dir(stage), actor);
          }
          if (clearSeq !== undefined) return clearSeq;
          return codexInterrupt(this.inbox(stage), this.dir(stage), actor);
        })()
      : proto === 'acp'
        ? (() => {
            const sid = record?.sessionId ?? (record ? this.acpState(record.controlDir, record.engine)?.sessionId : undefined);
            if (!sid) throw new Error(`${record?.engine === 'agy' ? 'agy ACP' : `${record?.engine ?? 'ACP'} ACP`} 会话尚未建立`);
            // ACP 没有在跑的 prompt 时（只剩轮次结束后的唤醒）对 session/cancel 不作任何回应；
            // 记下发出时日志写到了哪里，回放据此把在这之前就已开始的唤醒轮收为已打断
            const logOffset = (() => { try { return statSync(stageLogPath(this.options.dataDir, stage.id, stage.attempts)).size; } catch { return undefined; } })();
            return this.inbox(stage).send(agyCancelLine(sid), { kind: 'interrupt', actor, method: 'session/cancel', ...(logOffset !== undefined ? { logOffset } : {}) });
          })()
      : proto === 'pi-rpc'
        ? this.inbox(stage).send(nextSeq => piAbortLine(nextSeq), { kind: 'interrupt', actor, method: 'abort' })
        : this.inbox(stage).send(claudeInterruptLine, { kind: 'interrupt', actor });
    this.notifySessionChange(stage.id, { immediate: true });
    return seq;
  }
  /**
   * 回答一次审批或结构化提问。
   * @param answers 结构化提问的回答：只收问到的题；有选项且不允许自己填写的题，回答须是其中一项
   */
  async decide(
    stage: StageTask,
    requestId: string,
    allow: boolean,
    actor: string,
    message?: string,
    answers?: ApprovalAnswers,
    options?: { allowOnceOnly?: boolean },
  ): Promise<{ seq: number; request: ApprovalView }> {
    if (!(await this.liveState(stage)).available) throw new Error('本机会话当前不能审批');
    const inbox = this.inbox(stage);
    const request = inbox.approvals().find(candidate => candidate.id === requestId);
    if (!request) throw new Error('没有这个审批请求');
    const questions = questionsOf(request);
    if (answers && !questions.length) throw new Error('这个请求不是提问，不能带回答');
    const checked = allow && questions.length ? checkAnswers(questions, answers ?? {}) : undefined;
    const rec = this.record(stage);
    const proto = rec ? this.protocolFor(rec.engine, rec.protocol) : 'claude-stream';
    const responder = proto === 'acp'
      ? (req: Parameters<typeof agyApprovalLine>[0], ok: boolean, msg: string) => agyApprovalLine(req, ok, msg, undefined, options)
      : proto === 'pi-rpc' ? piApprovalLine : proto === 'codex-rpc' ? codexApprovalLine : undefined;
    const seq = inbox.answer(requestId, allow, actor, message?.trim() || (questions.length ? '管理员跳过了这次提问' : '管理员拒绝了这次工具调用'), responder,
      checked);
    if (this.record(stage)?.isDelegationChild) {
      this.delegationHooks?.onChildApprovalChanged(stage.id, inbox.approvals().some(a => a.status === 'pending'));
    }
    this.notifySessionChange(stage.id, { immediate: true });
    return { seq, request: this.approvals(inbox).find(request => request.id === requestId)! };
  }
  async handBack(): Promise<TakeoverSnapshot> { throw new Error('驾驶舱会话使用“验收通过”结束，不交还总管'); }
  async ensureStopped(stage: StageTask): Promise<void> {
    const record = this.record(stage);
    if (!record) return;
    await this.stopRecord(record, this.dir(stage));
    this.cleanupAgyHome(this.dir(stage), stage.id, stage.attempts);
  }

  private mergeWorkspaceIntoRecord(latest: LocalRecord, ws: LocalWorkspaceRecord): LocalRecord {
    const next: LocalRecord = {
      ...latest,
      worktree: ws.worktree,
      ...(ws.workspaceMode ? { workspaceMode: ws.workspaceMode } : {}),
      ...(ws.isGitRepo !== undefined ? { isGitRepo: ws.isGitRepo } : {}),
    };
    const optionalKeys = [
      'sessionCwd', 'relativeSubdir',
      'branch', 'userBranch', 'legacyAutoBranch', 'base', 'worktreeState',
      'unloadedAt', 'unloadReason', 'archiveRef', 'archiveHead', 'archiveTree',
      'archiveDirty', 'archiveDirtyFiles', 'archiveUnmergedCommits',
      'appliedAt', 'appliedToHead', 'appliedTree', 'rehydratedAt', 'hookError',
    ] as const;
    for (const key of optionalKeys) {
      if (ws[key] !== undefined) {
        (next as unknown as Record<string, unknown>)[key] = ws[key];
      } else {
        delete (next as unknown as Record<string, unknown>)[key];
      }
    }
    return next;
  }

  /** 交出申请可能要等当前轮结束；这段时间也不能接入新的托管。 */
  isSessionLeaving(stage: StageTask, allowStarting = false, options?: { excludeAccepted?: boolean }): boolean {
    const record = this.record(stage);
    return (!record && !allowStarting)
      || (!options?.excludeAccepted && !!record?.acceptedAt)
      || !!record?.handedOffAt
      || existsSync(join(this.dir(stage), 'handoff-request.json'))
      || existsSync(join(this.dir(stage), 'switch-request.json'));
  }

  /** 在不中断活跃进程前，只读核验指定阶段是否存在外部终端或 elsewhere 占用 */
  hasExternalProcessForStage(stage: StageTask): boolean {
    if (stage.attempts <= 0) return false;
    const record = this.record(stage);
    if (!record) return false;
    const processes = this.processStates(record, this.dir(stage));
    return Boolean(record.handedOffAt) || this.hasExternalProcess(record, processes);
  }

  /**
   * 冻结快照并卸载 Worktree 目录（WT-02）：供归档、验收、手动卸载与 LRU 淘汰共用。
   * 调用方须已在阶段独占锁下停掉驾驶舱自有进程；如检测到外部终端占用或处于 elsewhere，自动触发将安全跳过，手动触发返回错误。
   */
  async unloadSessionWorktree(
    workItem: WorkItem,
    stage: StageTask,
    project: ProjectConfig,
    reason: WorktreeUnloadReason,
    options?: { strictExternal?: boolean },
  ): Promise<UnloadWorktreeResult> {
    if (workItem.parentWorkItemId) {
      return { unloaded: false, skippedReason: '协作子会话共享父工作区，不独立卸载', snapshotSaved: false, branchRemoved: false, nextRecord: { worktree: '' } };
    }
    if (stage.attempts <= 0) {
      return { unloaded: false, skippedReason: '会话工作区尚未创建', snapshotSaved: false, branchRemoved: false, nextRecord: { worktree: '' } };
    }
    const dir = this.dir(stage);
    const record = this.record(stage);
    if (!record) {
      return { unloaded: false, skippedReason: '会话工作区记录不存在', snapshotSaved: false, branchRemoved: false, nextRecord: { worktree: '' } };
    }
    const processes = this.processStates(record, dir);
    const externalProcess = Boolean(record.handedOffAt) || this.hasExternalProcess(record, processes);
    const effectiveMode = this.worktrees.resolveEffectiveMode(workItem, record);
    let cleanupHookError: string | undefined;
    if (
      effectiveMode === 'worktree'
      && !externalProcess
      && record.worktree
      && existsSync(record.worktree)
      && this.worktrees.isInsideManagedRoot(record.worktree)
    ) {
      const cleanupHook = await this.worktrees.runLifecycleHook({
        kind: 'cleanup',
        command: project.worktree?.cleanupCommand,
        worktree: record.worktree,
        sessionCwd: record.sessionCwd,
        projectDir: project.workspaceDir,
        workItemId: workItem.id,
        env: this.options.env,
      });
      if (!cleanupHook.ok) cleanupHookError = cleanupHook.error;
    }
    const result = this.worktrees.unloadWorktree({
      workItem,
      project,
      record,
      controlDir: dir,
      reason,
      externalProcess,
      strictExternal: options?.strictExternal,
    });
    if (result.unloaded) {
      const nextRecord: LocalWorkspaceRecord = { ...result.nextRecord };
      if (cleanupHookError) nextRecord.hookError = cleanupHookError;
      else delete nextRecord.hookError;
      const latest = this.record(stage) ?? record;
      writeJson(join(dir, 'local.json'), this.mergeWorkspaceIntoRecord(latest, nextRecord));
      this.sessionCache.delete(stage.id);
      this.resumeViewCache.delete(stage.id);
      this.changeStatusCache.delete(stage.id);
      this.invalidateLegacyCounts();
      return { ...result, nextRecord, ...(cleanupHookError ? { hookError: cleanupHookError } : {}) };
    }
    return result;
  }

  /** 在原确定性路径无损复水已卸载的 Worktree（含未提交文件还原与可选 setupCommand），并同步刷新 local.json */
  async rehydrateSessionWorktree(
    workItem: WorkItem,
    stage: StageTask,
    project: ProjectConfig,
  ): Promise<RehydrateWorktreeResult> {
    if (stage.attempts <= 0) throw new Error('会话工作区尚未创建');
    const dir = this.dir(stage);
    const record = this.record(stage);
    if (!record) throw new Error('会话工作区记录不存在');
    const result = this.worktrees.rehydrateWorktree({
      workItem,
      project,
      record,
      controlDir: dir,
    });
    let setupHookError: string | undefined;
    const nextRecord: LocalWorkspaceRecord = { ...result.nextRecord };
    if (result.rehydrated) {
      const setupHook = await this.worktrees.runLifecycleHook({
        kind: 'setup',
        command: project.worktree?.setupCommand,
        worktree: result.worktree,
        sessionCwd: result.nextRecord.sessionCwd,
        projectDir: project.workspaceDir,
        workItemId: workItem.id,
        env: this.options.env,
      });
      if (!setupHook.ok) {
        setupHookError = setupHook.error;
        nextRecord.hookError = setupHookError;
      } else {
        delete nextRecord.hookError;
      }
    }
    const latest = this.record(stage) ?? record;
    writeJson(join(dir, 'local.json'), this.mergeWorkspaceIntoRecord(latest, nextRecord));
    this.delegationHooks?.detachParentSession?.(stage.id);
    this.sessionCache.delete(stage.id);
    this.resumeViewCache.delete(stage.id);
    this.changeStatusCache.delete(stage.id);
    this.invalidateLegacyCounts();
    return { ...result, nextRecord, ...(setupHookError ? { hookError: setupHookError } : {}) };
  }

  /** 安全将 Worktree（挂载中或已卸载归档快照）的改动应用回主仓库工作区（WT-03） */
  applySessionWorktree(
    workItem: WorkItem,
    stage: StageTask,
    project: ProjectConfig,
  ): ApplyWorktreeResult {
    if (stage.attempts <= 0) throw new Error('会话工作区尚未创建');
    const dir = this.dir(stage);
    const record = this.record(stage);
    if (!record) throw new Error('会话工作区记录不存在');
    const result = this.worktrees.applyToLocal({
      workItem,
      project,
      record,
      controlDir: dir,
    });
    if (result.applied) {
      const latest = this.record(stage) ?? record;
      writeJson(join(dir, 'local.json'), this.mergeWorkspaceIntoRecord(latest, result.nextRecord));
      this.sessionCache.delete(stage.id);
      this.changeStatusCache.delete(stage.id);
    }
    return result;
  }

  /** 为 Worktree 会话创建具名本地分支（支持挂载中与已卸载快照自动封 WIP 提交，WT-03） */
  createSessionWorktreeBranch(
    workItem: WorkItem,
    stage: StageTask,
    project: ProjectConfig,
    branchName: string,
  ): CreateBranchResult {
    if (stage.attempts <= 0) throw new Error('会话工作区尚未创建');
    const dir = this.dir(stage);
    const record = this.record(stage);
    if (!record) throw new Error('会话工作区记录不存在');
    const result = this.worktrees.createBranch({
      workItem,
      project,
      record,
      branchName,
    });
    const latest = this.record(stage) ?? record;
    writeJson(join(dir, 'local.json'), this.mergeWorkspaceIntoRecord(latest, result.nextRecord));
    this.delegationHooks?.detachParentSession?.(stage.id);
    this.sessionCache.delete(stage.id);
    this.resumeViewCache.delete(stage.id);
    this.changeStatusCache.delete(stage.id);
    this.invalidateLegacyCounts();
    return result;
  }

  /** 显式丢弃已卸载 Worktree 的未合入归档快照（WT-03） */
  discardSessionArchivedSnapshot(
    workItem: WorkItem,
    stage: StageTask,
    project: ProjectConfig,
  ): DiscardSnapshotResult {
    if (stage.attempts <= 0) throw new Error('会话工作区尚未创建');
    const dir = this.dir(stage);
    const record = this.record(stage);
    if (!record) throw new Error('会话工作区记录不存在');
    const result = this.worktrees.discardArchivedSnapshot({
      workItem,
      project,
      record,
    });
    const latest = this.record(stage) ?? record;
    writeJson(join(dir, 'local.json'), this.mergeWorkspaceIntoRecord(latest, result.nextRecord));
    this.sessionCache.delete(stage.id);
    this.resumeViewCache.delete(stage.id);
    this.changeStatusCache.delete(stage.id);
    return result;
  }

  private collectMountedWorktrees(
    store: TaskStore,
    projects: readonly ProjectConfig[],
  ): Array<{
    workItem: WorkItem;
    stage: StageTask;
    project: ProjectConfig;
    record: LocalRecord;
    activityAtMs: number;
  }> {
    const projectsById = new Map(projects.map(project => [project.id, project]));
    const mounted: Array<{
      workItem: WorkItem;
      stage: StageTask;
      project: ProjectConfig;
      record: LocalRecord;
      activityAtMs: number;
    }> = [];
    for (const workItem of store.listWorkItems()) {
      if (workItem.template !== 'session' || workItem.parentWorkItemId) continue;
      const project = projectsById.get(workItem.projectId);
      if (!project?.workspaceDir) continue;
      const stage = store.listStageTasks(workItem.id)[0];
      if (!stage || stage.attempts <= 0) continue;
      const record = this.record(stage);
      if (!record?.worktree) continue;
      if (this.worktrees.resolveEffectiveMode(workItem, record) !== 'worktree') continue;
      if (record.worktreeState === 'unloaded') continue;
      if (!existsSync(record.worktree) || !this.worktrees.isInsideManagedRoot(record.worktree)) continue;
      const rehydratedAtMs = record.rehydratedAt ? Date.parse(record.rehydratedAt) : 0;
      const stageAtMs = Date.parse(stage.updatedAt) || 0;
      const itemAtMs = Date.parse(workItem.updatedAt) || Date.parse(workItem.createdAt) || 0;
      const activityAtMs = Math.max(Number.isNaN(rehydratedAtMs) ? 0 : rehydratedAtMs, stageAtMs, itemAtMs);
      mounted.push({ workItem, stage, project, record, activityAtMs });
    }
    return mounted;
  }

  /** 统计跨项目处于磁盘挂载状态的托管 Worktree 数量 */
  countMountedWorktrees(store: TaskStore, projects: readonly ProjectConfig[]): number {
    return this.collectMountedWorktrees(store, projects).length;
  }

  private buildInventorySessionHint(store: TaskStore, workItem: WorkItem): WorktreeInventorySessionHint {
    const stage = store.listStageTasks(workItem.id)[0];
    const record = stage && stage.attempts > 0 ? this.record(stage) : undefined;
    const processes = record ? this.processStates(record, record.controlDir) : { relay: 'dead' as ProcessState, cli: 'dead' as ProcessState };
    const liveProcess = Boolean(
      this.delegationHooks?.isWaitingForDelegations?.(workItem.id)
      || (
        stage && (
          stage.status === 'claimed'
          || stage.status === 'ready'
          || processes.relay === 'alive'
          || processes.cli === 'alive'
          || processes.cli === 'starting'
          || (stage.attempts > 0 && this.inbox(stage).approvals().some(a => a.status === 'pending'))
        )
      ),
    );
    const externalProcess = Boolean(record?.handedOffAt || this.hasExternalProcess(record, processes));
    return {
      workItem,
      ...(stage ? { stageId: stage.id } : {}),
      ...(record?.controlDir ? { controlDir: record.controlDir } : {}),
      ...(record ? { record } : {}),
      liveProcess,
      externalProcess,
    };
  }

  private collectInventorySessionHints(store: TaskStore): WorktreeInventorySessionHint[] {
    const hints: WorktreeInventorySessionHint[] = [];
    for (const workItem of store.listWorkItems()) {
      if (workItem.template !== 'session' || workItem.parentWorkItemId) continue;
      hints.push(this.buildInventorySessionHint(store, workItem));
    }
    return hints;
  }

  /** 盘点跨项目或指定项目的四类 Worktree 与遗留分支清单（异步限并发计算体积，不阻塞主轮询，WT-06） */
  async inventoryWorktrees(
    store: TaskStore,
    projects: readonly ProjectConfig[],
    projectId?: string,
  ): Promise<WorktreeInventoryItem[]> {
    const sessions = this.collectInventorySessionHints(store);
    return this.worktrees.inventoryWorktrees({ projects, sessions, ...(projectId ? { projectId } : {}), includeSizes: true });
  }

  private invalidateLegacyCounts(): void {
    this.legacyCountCache.clear();
    this.sidebarProjects.invalidate();
  }

  /** 轻量估算某项目存在的可安全清理遗留 Worktree / 孤儿 / 历史分支数量（15s TTL 缓存，供 Project 行 `…` 徽标使用，不计算磁盘体积） */
  cachedProjectLegacyCleanupCount(store: TaskStore, projects: readonly ProjectConfig[], projectId: string): number {
    const now = Date.now();
    const cached = this.legacyCountCache.get(projectId);
    if (cached && now - cached.checkedAt < 15_000) return cached.count;
    // 同步快速统计：历史平铺目录 + 该项目分层孤儿目录 + 历史 agent-os/<uuid> 分支
    const project = projects.find(p => p.id === projectId);
    if (!project) return 0;
    const knownIds = new Set(store.listWorkItems().filter(i => i.template === 'session').map(i => i.id));
    const userBranches = new Set<string>();
    const knownLegacyBranches = new Set<string>();
    for (const item of store.listWorkItems(projectId)) {
      if (item.template !== 'session') continue;
      const stage = store.listStageTasks(item.id)[0];
      const rec = stage && stage.attempts > 0 ? this.record(stage) : undefined;
      if (rec?.userBranch) userBranches.add(rec.userBranch);
      if (rec?.branch && rec.branch.startsWith('agent-os/') && !rec.userBranch) knownLegacyBranches.add(rec.branch);
    }
    let count = 0;
    if (existsSync(this.options.worktreeDir)) {
      const root = realpathSync(this.options.worktreeDir);
      const projectDir = join(root, projectId);
      if (existsSync(projectDir)) {
        try {
          for (const child of readdirSync(projectDir, { withFileTypes: true })) {
            if (child.isDirectory() && !knownIds.has(child.name)) count++;
          }
        } catch { /* ignore */ }
      }
      // 检查历史平铺目录属于当前项目的数量
      if (project.workspaceDir && existsSync(project.workspaceDir) && this.worktrees.isGitRepository(project.workspaceDir)) {
        try {
          const projectCommon = (() => {
            const raw = execFileSync('git', ['-C', project.workspaceDir, 'rev-parse', '--git-common-dir'], { encoding: 'utf8', env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' }, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
            return realpathSync(isAbsolute(raw) ? raw : join(project.workspaceDir, raw));
          })();
          for (const entry of readdirSync(root, { withFileTypes: true })) {
            if (!entry.isDirectory() || projects.some(p => p.id === entry.name)) continue;
            const entryPath = join(root, entry.name);
            if (!existsSync(join(entryPath, '.git'))) continue;
            try {
              const raw = execFileSync('git', ['-C', entryPath, 'rev-parse', '--git-common-dir'], { encoding: 'utf8', env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' }, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
              const common = realpathSync(isAbsolute(raw) ? raw : join(entryPath, raw));
              if (common === projectCommon) count++;
            } catch { /* ignore */ }
          }
        } catch { /* ignore */ }
      }
    }
    if (project.workspaceDir && existsSync(project.workspaceDir) && this.worktrees.isGitRepository(project.workspaceDir)) {
      try {
        const currentBranch = execFileSync('git', ['-C', project.workspaceDir, 'branch', '--show-current'], { encoding: 'utf8', env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' }, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
        const rawRefs = execFileSync('git', ['-C', project.workspaceDir, 'for-each-ref', '--format=%(refname:short)', 'refs/heads/agent-os'], { encoding: 'utf8', env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' }, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
        for (const line of rawRefs.split('\n')) {
          const branch = line.trim();
          if (!branch || branch === currentBranch) continue;
          if (this.worktrees.isManagedLegacyBranch(branch, userBranches, knownLegacyBranches)) count++;
        }
      } catch { /* ignore */ }
    }
    this.legacyCountCache.set(projectId, { count, checkedAt: now });
    return count;
  }

  /** 批量安全清理勾选的存量 worktree、孤儿目录与遗留 `agent-os/*` 分支（WT-06） */
  async cleanupWorktrees(params: {
    store: TaskStore;
    projects: readonly ProjectConfig[];
    targets: readonly WorktreeCleanupTarget[];
    forceDirty?: boolean;
    runExclusive?: <T>(
      workItemId: string,
      stageId: string | undefined,
      stopActive: boolean,
      reason: string,
      work: () => Promise<T> | T,
    ) => Promise<T>;
  }): Promise<WorktreeCleanupResult> {
    const { store, projects, targets, forceDirty = false, runExclusive } = params;
    const sessions = this.collectInventorySessionHints(store);
    const result = await this.worktrees.cleanupWorktrees({
      targets,
      forceDirty,
      projects,
      sessions,
      ...(runExclusive ? { runExclusive } : {}),
      refreshSession: workItemId => {
        const latestItem = store.getWorkItem(workItemId);
        if (!latestItem || latestItem.template !== 'session') return undefined;
        return this.buildInventorySessionHint(store, latestItem);
      },
      runCleanupHook: async (project, worktreePath, workItemId) => {
        await this.worktrees.runLifecycleHook({
          kind: 'cleanup',
          command: project.worktree?.cleanupCommand,
          worktree: worktreePath,
          projectDir: project.workspaceDir,
          workItemId,
          env: this.options.env,
        });
      },
      onSessionDirectoryRemoved: ({ workItemId, removedPath, branchRemoved, headSha, hadDirtyOrUnmerged, forceDirty: wasForced }) => {
        const workItem = store.getWorkItem(workItemId);
        const stage = store.listStageTasks(workItemId)[0];
        if (!workItem || !stage || stage.attempts <= 0) return;
        const dir = this.dir(stage);
        const latest = this.record(stage);
        if (!latest) return;
        const effectiveMode = this.worktrees.resolveEffectiveMode(workItem, latest);
        if (effectiveMode !== 'worktree' || !latest.worktree) return;
        const latestPath = existsSync(latest.worktree) ? realpathSync(latest.worktree) : resolve(latest.worktree);
        const normRemoved = resolve(removedPath);
        if (latestPath !== normRemoved && latest.worktree !== removedPath && `/private${latestPath}` !== normRemoved && latestPath !== `/private${normRemoved}`) {
          return;
        }
        const next: LocalRecord = {
          ...latest,
          workspaceMode: 'worktree',
          worktreeState: 'unloaded',
          unloadedAt: new Date().toISOString(),
          unloadReason: 'manual',
        };
        if (wasForced && hadDirtyOrUnmerged) {
          delete next.archiveRef;
          delete next.archiveHead;
          delete next.archiveTree;
          delete next.archiveDirty;
          delete next.archiveDirtyFiles;
          delete next.archiveUnmergedCommits;
        } else if (!hadDirtyOrUnmerged && headSha && latest.base && headSha !== latest.base) {
          next.archiveHead = headSha;
        }
        if (branchRemoved) {
          delete next.branch;
          delete next.legacyAutoBranch;
        }
        writeJson(join(dir, 'local.json'), next);
        this.sessionCache.delete(stage.id);
        this.resumeViewCache.delete(stage.id);
        this.changeStatusCache.delete(stage.id);
      },
    });
    this.invalidateLegacyCounts();
    return result;
  }

  private isWorktreeLruExempt(workItem: WorkItem, stage: StageTask, record: LocalRecord): boolean {
    if (workItem.parentWorkItemId) return true;
    if (workItem.worktreePinned) return true;
    for (const exempt of this.lruExemptions) if (exempt(workItem.id)) return true;
    if (this.delegationHooks?.isWaitingForDelegations?.(workItem.id)) return true;
    if (stage.status === 'claimed' || stage.status === 'ready') return true;
    const processes = this.processStates(record, record.controlDir);
    if (processes.relay === 'alive' || processes.cli === 'alive' || processes.cli === 'starting') return true;
    if (this.inbox(stage).approvals().some(approval => approval.status === 'pending')) return true;
    if (record.handedOffAt || this.hasExternalProcess(record, processes)) return true;
    return false;
  }

  /**
   * 跨项目全局 Worktree LRU 上限淘汰（WT-04）：
   * - 按 `stage.updatedAt`（最近活跃时间）倒序保留最近 `maxRetained` 个；
   * - 超限时从最旧项起依次快照卸载，严格跳过三类豁免：
   *   ① `claimed` / `ready` / 进程存活或存在待处理审批；
   *   ② `elsewhere` 或外部终端进程占用；
   *   ③ `worktreePinned === true`；
   * - Local 模式永不计入、永不触碰；关闭 `autoCleanup` 或 `maxRetained <= 0` 时不淘汰。
   */
  async enforceWorktreeLru(params: {
    store: TaskStore;
    projects: readonly ProjectConfig[];
    autoCleanup: boolean;
    maxRetained: number;
    runExclusive?: <T>(
      workItemId: string,
      stageId: string | undefined,
      stopActive: boolean,
      reason: string,
      work: () => Promise<T> | T,
    ) => Promise<T>;
  }): Promise<{ mountedCount: number; evicted: string[]; skippedExempt: number }> {
    const { store, projects, autoCleanup, maxRetained, runExclusive } = params;
    const mounted = this.collectMountedWorktrees(store, projects);
    if (!autoCleanup || maxRetained <= 0 || mounted.length <= maxRetained) {
      return { mountedCount: mounted.length, evicted: [], skippedExempt: 0 };
    }

    // 最旧的排在前面，超限时按最久未活跃顺序逐个尝试卸载，直到挂载总数降至上限以下或无可淘汰项
    const oldestFirst = [...mounted].sort((a, b) =>
      a.activityAtMs - b.activityAtMs
      || a.workItem.updatedAt.localeCompare(b.workItem.updatedAt)
      || a.workItem.createdAt.localeCompare(b.workItem.createdAt)
      || a.workItem.id.localeCompare(b.workItem.id),
    );

    let remaining = mounted.length;
    let skippedExempt = 0;
    const evicted: string[] = [];

    for (const candidate of oldestFirst) {
      if (remaining <= maxRetained) break;
      if (this.isWorktreeLruExempt(candidate.workItem, candidate.stage, candidate.record)) {
        skippedExempt++;
        continue;
      }
      const attemptUnload = async () => {
        const latestWorkItem = store.getWorkItem(candidate.workItem.id);
        const latestStage = store.getStageTask(candidate.stage.id);
        if (!latestWorkItem || !latestStage) return { unloaded: false as const, alreadyGone: true, exempt: false };
        const latestRecord = this.record(latestStage);
        if (!latestRecord?.worktree || latestRecord.worktreeState === 'unloaded' || !existsSync(latestRecord.worktree)) {
          return { unloaded: false as const, alreadyGone: true, exempt: false };
        }
        if (this.isWorktreeLruExempt(latestWorkItem, latestStage, latestRecord)) {
          return { unloaded: false as const, alreadyGone: false, exempt: true };
        }
        const res = await this.unloadSessionWorktree(latestWorkItem, latestStage, candidate.project, 'lru', { strictExternal: false });
        return { unloaded: res.unloaded, alreadyGone: Boolean(res.alreadyUnloaded), exempt: Boolean(!res.unloaded && !res.alreadyUnloaded && res.skippedReason) };
      };
      try {
        const outcome = runExclusive
          ? await runExclusive(candidate.workItem.id, candidate.stage.id, false, '工作区超限自动释放', attemptUnload)
          : await attemptUnload();
        if (outcome.unloaded) {
          evicted.push(candidate.workItem.id);
          remaining--;
        } else if (outcome.alreadyGone) {
          remaining--;
        } else if (outcome.exempt) {
          skippedExempt++;
        }
      } catch {
        // 正在处理该会话（独占锁冲突）或单条失败时不阻塞其余候选
        skippedExempt++;
      }
    }

    if (evicted.length) this.invalidateLegacyCounts();
    return { mountedCount: remaining, evicted, skippedExempt };
  }

  /**
   * 跨项目分级清理主仓库内的 `refs/agent-os/snapshots/*` 与 `refs/agent-os/handoffs/*`（WT-04）。
   * 绝对不按天数删除未合入的 `refs/agent-os/archived/<workItemId>`。
   */
  pruneSessionGitRefs(params: {
    store: TaskStore;
    scan?: RefGcScan;
    projects: readonly ProjectConfig[];
    nowMs: number;
    logDays: number;
  }): RefGcReport {
    const { store, projects, nowMs, logDays } = params;
    const lifecycleOfRow = (row: {
      id: string;
      status: string;
      archivedAt?: string;
      endedAt?: string;
      deletedAt?: string;
      updatedAt: string;
    } | undefined): RefGcTargetInfo => {
      if (!row) return { exists: false };
      if (row.deletedAt) return { exists: true, deleted: true };
      const stages = store.listStageTasks(row.id);
      const activeStage = stages.some(stage => stage.status === 'claimed');
      const closed = Boolean(row.archivedAt) || row.status === 'completed' || row.status === 'failed';
      let closedAtMs: number | undefined;
      if (closed) {
        const candidates = [row.archivedAt, row.endedAt]
          .filter((v): v is string => Boolean(v))
          .map(v => Date.parse(v))
          .filter(v => !Number.isNaN(v));
        closedAtMs = candidates.length ? Math.min(...candidates) : Date.parse(row.updatedAt);
        if (Number.isNaN(closedAtMs)) closedAtMs = undefined;
      }
      return {
        exists: true,
        deleted: false,
        closed,
        ...(closedAtMs !== undefined ? { closedAtMs } : {}),
        activeStage,
      };
    };

    const lifecycleOfWorkItem = (workItemId: string): RefGcTargetInfo =>
      lifecycleOfRow(store.getWorkItemLifecycle(workItemId));

    const seenRepos = new Set<string>();
    let snapshotRefsRemoved = 0;
    let handoffRefsRemoved = 0;

    for (const project of projects) {
      if (!project.workspaceDir || !existsSync(project.workspaceDir)) continue;
      try {
        if (!params.scan && !this.worktrees.isGitRepository(project.workspaceDir)) continue;
        const repoRoot = realpathSync(project.workspaceDir);
        if (seenRepos.has(repoRoot)) continue;
        seenRepos.add(repoRoot);

        const report = this.worktrees.pruneGitRefs({
          projectWorkspaceDir: repoRoot,
          scan: params.scan,
          nowMs,
          logDays,
          resolveStage: stageId => {
            const stage = store.getStageTask(stageId);
            if (!stage) return { exists: false };
            return lifecycleOfWorkItem(stage.workItemId);
          },
          resolveHandoff: (requestId, sourceStageIdFromCommit) => {
            const targets = store.listHandoffTargetsByRequest(requestId);
            const sourceWorkItemId = targets.find(t => t.sourceWorkItemId)?.sourceWorkItemId
              ?? (sourceStageIdFromCommit ? store.getStageTask(sourceStageIdFromCommit)?.workItemId : undefined);
            return {
              ...(sourceWorkItemId ? { source: lifecycleOfWorkItem(sourceWorkItemId) } : {}),
              downstreams: targets.map(target => lifecycleOfRow(target)),
            };
          },
        });
        snapshotRefsRemoved += report.snapshotRefsRemoved;
        handoffRefsRemoved += report.handoffRefsRemoved;
      } catch {
        // 单项目仓库异常不阻断其他项目的引用回收
      }
    }

    return { snapshotRefsRemoved, handoffRefsRemoved };
  }

  /** 验收完成后短等 relay/CLI 彻底退出，再静默快照卸载 Worktree（失败不阻断工作项完成） */
  private async unloadAfterAccept(workItem: WorkItem | undefined, stage: StageTask, project: ProjectConfig | undefined): Promise<void> {
    if (!workItem || !project?.workspaceDir) return;
    const initial = this.record(stage);
    if (!initial || !initial.worktree) return;
    if (this.worktrees.resolveEffectiveMode(workItem, initial) === 'local') return;
    if (initial.worktreeState === 'unloaded' && !existsSync(initial.worktree)) return;
    const dir = this.dir(stage);
    const deadline = Date.now() + 1_500;
    while (Date.now() < deadline) {
      const rec = this.record(stage);
      if (!rec) return;
      const processes = this.processStates(rec, dir);
      if (processes.relay === 'dead' && processes.cli === 'dead') break;
      await delay(25);
    }
    try {
      await this.unloadSessionWorktree(workItem, stage, project, 'accept', { strictExternal: false });
    } catch {
      /* best-effort on accept so stage completion is never lost */
    }
  }

  /** 归档活跃驾驶舱会话前停掉本机 relay/CLI 进程并清除休眠标记；已交出到终端且非认领中的会话不触碰外部终端。 */
  async stopForArchive(stage: StageTask): Promise<void> {
    if (stage.attempts > 0) {
      const record = this.record(stage);
      if (record && (!record.handedOffAt || stage.status === 'claimed')) {
        await this.stopRecord(record, this.dir(stage));
      }
      if (record && (record.parkedAt || record.retireAfterTurn)) {
        const next: LocalRecord = { ...record };
        delete next.parkedAt; delete next.parkedReason; delete next.parkedMessage; delete next.retireAfterTurn; delete next.retireReason;
        writeJson(join(this.dir(stage), 'local.json'), next);
      }
      try { unlinkSync(this.restartInputFilePath(stage.id)); } catch { /* ignore */ }
      try { unlinkSync(join(this.dir(stage), 'pending-wakeup.json')); } catch { /* ignore */ }
      const effectiveDir = this.effectiveAttempt(stage)?.dir;
      if (effectiveDir && effectiveDir !== this.dir(stage)) {
        try { unlinkSync(join(effectiveDir, 'pending-wakeup.json')); } catch { /* ignore */ }
      }
      this.cleanupAgyHome(this.dir(stage), stage.id, stage.attempts);
    }
    this.delegationHooks?.detachParentSession?.(stage.id);
    this.sessionCache.delete(stage.id);
    this.resumeViewCache.delete(stage.id);
    this.changeStatusCache.delete(stage.id);
    this.evictAttemptReplayCacheForStage(stage.id);
  }

  /** 判断给定 PID 是否属于驾驶舱当前仍在运行的 relay 或 CLI 进程组，避免把自有后台进程误判为外部终端，也避免忽略已复用 PID。 */
  private isOwnedByCockpit(pid: number, liveRelayPid?: number, liveCliPid?: number): boolean {
    if (pid === process.pid) return true;
    if (liveRelayPid !== undefined && pid === liveRelayPid) return true;
    if (liveCliPid !== undefined && pid === liveCliPid) return true;
    if (liveRelayPid === undefined && liveCliPid === undefined) return false;
    try {
      const line = execFileSync('ps', ['-o', 'ppid=,pgid=', '-p', String(pid)], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 2000 }).trim();
      const match = /^(\d+)\s+(\d+)$/.exec(line);
      if (!match) return false;
      const ppid = Number(match[1]);
      const pgid = Number(match[2]);
      if (liveRelayPid !== undefined && ppid === liveRelayPid) return true;
      if (liveCliPid !== undefined && (ppid === liveCliPid || pgid === liveCliPid)) return true;
    } catch { /* process may have exited */ }
    return false;
  }

  private hasExternalProcess(record: LocalRecord | undefined, processes: { relay: ProcessState; cli: ProcessState }): boolean {
    if (!record) return false;
    const sessionId = record.sessionId
      ?? (record.engine === 'agy' ? this.agyState(record.controlDir)?.sessionId : record.engine === 'codex' ? readCodexState(record.controlDir).threadId : undefined);
    if (!sessionId) return false;
    const receipt = readJson<{ pid?: number; pidIdentity?: string }>(join(record.controlDir, 'receipts', 'state.json'));
    const ownCliPid = record.cliPid ?? receipt?.pid;
    const ownCliIdentity = record.cliIdentity ?? receipt?.pidIdentity;
    const liveRelayPid = processes.relay === 'alive' ? record.relayPid : undefined;
    const liveCliPid = ownCliPid !== undefined
      && (processes.cli === 'alive' || (processes.cli === 'starting' && this.processState(ownCliPid, ownCliIdentity) === 'alive'))
      ? ownCliPid
      : undefined;
    const withId: LocalRecord = {
      ...record,
      sessionId,
      relayPid: liveRelayPid,
      cliPid: liveCliPid,
      ...(liveCliPid !== undefined && ownCliIdentity ? { cliIdentity: ownCliIdentity } : {}),
    };
    if (record.engine === 'claude-code') {
      for (const candidate of claudeSessionProcesses(this.claudeHome(), sessionId, record.worktree)) {
        if (this.isOwnedByCockpit(candidate.pid, liveRelayPid, liveCliPid)) continue;
        if (!processAlive(candidate.pid)) continue;
        const current = processStartedAt(candidate.pid);
        if (!candidate.procStart || !current || current === candidate.procStart) return true;
        const utc = processStartedAt(candidate.pid, 'UTC');
        if (!utc || utc === candidate.procStart) return true;
      }
      return false;
    }
    if (record.engine === 'codex') {
      try { this.assertNoExternalCodexSessionProcess(withId); return false; }
      catch { return true; }
    }
    // agy：若驾驶舱自有进程已停止则完整核验（含数据库句柄）；否则只检查独立 --conversation 终端进程
    if (processes.relay !== 'alive' && processes.cli !== 'alive' && processes.cli !== 'starting') {
      try { this.assertNoExternalAgySessionProcess(withId); return false; }
      catch { return true; }
    }
    try {
      const lines = execFileSync('ps', ['-axo', 'pid=,command='], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
      for (const line of lines.split('\n')) {
        const match = /^\s*(\d+)\s+(.+)$/.exec(line);
        if (!match) continue;
        const pid = Number(match[1]);
        if (this.isOwnedByCockpit(pid, liveRelayPid, liveCliPid)) continue;
        if (match[2].includes(sessionId) && match[2].includes('--conversation') && /\b(?:agy|magpie)\b/i.test(match[2]) && processAlive(pid)) return true;
      }
    } catch { /* ignore ps failures during preview while cockpit owns the process */ }
    return false;
  }

  /** 删除前检查会话运行状态、外部终端、worktree 脏改动与未合并提交，用于弹窗安全提示与默认勾选判断。 */
  inspectSessionDelete(workItem: WorkItem, stage: StageTask, project: ProjectConfig): LocalDeleteInspection {
    const view = this.session(stage, workItem.permissionMode, workItem.model, workItem.effort, {
      mode: workItem.workspaceMode,
      baseRef: workItem.workspaceBaseRef,
      pinned: workItem.worktreePinned,
    });
    const chain = stage.attempts > 0 ? this.sessionChain(stage) : [];
    const record = chain.at(-1)?.record;
    const processes = record ? this.processStates(record, record.controlDir) : { relay: 'dead' as ProcessState, cli: 'dead' as ProcessState };
    const running = stage.status === 'claimed' && view.state === 'running';
    const liveProcess = stage.status === 'claimed' || processes.relay === 'alive' || processes.cli === 'alive' || processes.cli === 'starting';
    const elsewhere = view.state === 'elsewhere';
    const externalProcess = this.hasExternalProcess(record, processes);
    const workspaceMode = this.worktrees.resolveEffectiveMode(workItem, record);
    const worktree = this.worktrees.inspectDeleteWorktree(workItem, project, record, externalProcess);
    const archivedSnapshot = !worktree ? this.worktrees.inspectArchivedSnapshot(workItem, project, record) : undefined;
    return {
      workspaceMode,
      running, liveProcess, elsewhere, externalProcess,
      ...(worktree ? { worktree } : {}),
      ...(archivedSnapshot ? { archivedSnapshot } : {}),
    };
  }

  /**
   * 删除驾驶舱会话时的本机资源清理：停掉驾驶舱进程、按需清理 worktree 与旧版 agent-os/* 分支，并删除控制目录、日志与附件副本。
   * Local 模式硬禁止触碰项目主目录；绝不触碰用户家目录中的 ~/.claude / ~/.codex / agy 原始会话历史。
   */
  async cleanupSession(workItem: WorkItem, stage: StageTask, project: ProjectConfig, options: { removeWorktree: boolean }): Promise<{ worktreeRemoved: boolean; branchRemoved: boolean }> {
    const chain = stage.attempts > 0 ? this.sessionChain(stage) : [];
    const latest = chain.at(-1)?.record;
    const effectiveMode = this.worktrees.resolveEffectiveMode(workItem, latest);
    const shouldRemoveWorktree = options.removeWorktree && !workItem.parentWorkItemId && !latest?.isDelegationChild && effectiveMode === 'worktree';
    const latestProcesses = latest ? this.processStates(latest, latest.controlDir) : { relay: 'dead' as ProcessState, cli: 'dead' as ProcessState };
    if (shouldRemoveWorktree && this.hasExternalProcess(latest, latestProcesses)) {
      throw new Error('检测到外部终端仍在运行该会话进程，请先关闭终端后再清理 worktree');
    }
    // 停止该阶段所有尝试可能残留的驾驶舱 relay / CLI 进程
    for (const attempt of chain) {
      const processes = this.processStates(attempt.record, attempt.dir);
      if (stage.status === 'claimed' || processes.relay !== 'dead' || processes.cli !== 'dead') {
        await this.stopRecord(attempt.record, attempt.dir);
      }
    }
    if (shouldRemoveWorktree) {
      const afterProcesses = latest ? this.processStates(latest, latest.controlDir) : { relay: 'dead' as ProcessState, cli: 'dead' as ProcessState };
      if (this.hasExternalProcess(latest, afterProcesses)) {
        throw new Error('检测到外部终端仍在运行该会话进程，请先关闭终端后再清理 worktree');
      }
    }

    if (shouldRemoveWorktree && latest?.worktree && existsSync(latest.worktree) && this.worktrees.isInsideManagedRoot(latest.worktree)) {
      await this.worktrees.runLifecycleHook({
        kind: 'cleanup',
        command: project.worktree?.cleanupCommand,
        worktree: latest.worktree,
        projectDir: project.workspaceDir,
        workItemId: workItem.id,
        env: this.options.env,
      });
    }

    const { worktreeRemoved, branchRemoved } = shouldRemoveWorktree
      ? this.worktrees.removeWorktree(workItem, project, latest)
      : { worktreeRemoved: false, branchRemoved: false };

    // 删除会话时同步清理内部归档快照引用与该阶段全部逐轮快照引用（不触碰用户分支或项目工作目录）
    try {
      this.worktrees.cleanupSessionRefs(project.workspaceDir, workItem.id, stage.id);
    } catch { /* best-effort ref cleanup */ }

    // 清理驾驶舱自有的控制目录、日志目录与工作项附件副本
    const controlRoot = join(this.options.dataDir, 'control');
    if (existsSync(controlRoot)) {
      const prefix = `${stage.id}-a`;
      for (const name of readdirSync(controlRoot)) {
        if (name.startsWith(prefix) && /^\d+$/.test(name.slice(prefix.length))) {
          const attemptDir = join(controlRoot, name);
          this.cleanupLegacyAttemptAgyHome(attemptDir);
          rmSync(attemptDir, { recursive: true, force: true });
        }
      }
      this.cleanupStageAgyHome(stage.id);
    }
    rmSync(join(this.options.dataDir, 'logs', stage.id), { recursive: true, force: true });
    this.replayRetention?.remove(stage.id);
    rmSync(this.attachments.workItemDir(workItem.id), { recursive: true, force: true });
    this.delegationHooks?.detachParentSession?.(stage.id);
    this.sessionCache.delete(stage.id);
    this.resumeViewCache.delete(stage.id);
    this.changeStatusCache.delete(stage.id);
    this.invalidateLegacyCounts();
    this.evictAttemptReplayCacheForStage(stage.id);
    return { worktreeRemoved, branchRemoved };
  }
  async inspectInterrupted(stage: StageTask, _project: ProjectConfig): Promise<InterruptedAttempt> {
    const record = this.record(stage);
    if (!record) return { kind: 'unknown', reason: '本机会话记录不完整，原 worktree 可能仍保留' };
    const { relay, cli } = this.processStates(record, record.controlDir);
    if (relay === 'alive' && (cli === 'alive' || cli === 'starting')) {
      // P0-3：若重启前已落盘 acceptedAt 但因 400ms 延迟未关闭 inbox，立即补发 close 避免重启后永久挂死
      if (record.acceptedAt) {
        try {
          const inbox = this.inbox(stage);
          if (!inbox.closed()) inbox.close();
        } catch { /* ignore */ }
      }
      return { kind: 'reattach' };
    }
    if (relay === 'unknown' || cli === 'unknown') return { kind: 'unknown', reason: '无法核实 relay / Agent 进程身份，避免误接回或双写' };
    // 本会话交接已停掉进程、调度器还没换人时核心重启：接回跟随循环，由它按登记的交接换人
    if (record.switchedAt && relay === 'dead' && cli === 'dead' && existsSync(join(record.controlDir, 'switch-request.json'))) return { kind: 'reattach' };
    // relay 已退出但 CLI 进程还活着时，CLI 已经失去输入转发方，继续运行只会留下
    // 一个可能写入用户会话或 worktree 的孤儿。先按身份安全停止，再把阶段交给人续接。
    if (relay === 'dead' && cli === 'alive' || relay === 'alive' && cli === 'dead') {
      try {
        await this.stopRecord(record, record.controlDir);
      } catch (error) {
        return { kind: 'unknown', reason: `本机会话的 relay 或 Agent 进程已中断，但残留进程未能安全停止：${(error as Error).message}` };
      }
    }
    // Read after process inspection / orphan cleanup: a relay may publish its
    // final receipt while those operations are in progress, or while core is down.
    this.cleanupAgyHome(record.controlDir, stage.id, stage.attempts);
    const receipt = readJson<{ exitedAt?: string; exitCode?: number }>(join(record.controlDir, 'receipts', 'state.json'));
    if (this.record(stage)?.acceptedAt && receipt?.exitedAt && receipt.exitCode === 0) {
      const output = this.session(stage).rounds.at(-1)?.conclusion ?? '';
      await this.unloadAfterAccept(
        { id: stage.workItemId, projectId: _project.id, template: 'session', workspaceMode: record.workspaceMode } as WorkItem,
        stage,
        _project,
      );
      return { kind: 'completed', output };
    }
    if (relay === 'dead' && cli === 'alive' || relay === 'alive' && cli === 'dead')
      return { kind: 'unknown', reason: '本机会话的 relay 或 Agent 进程已中断，残留进程已停止；核对会话记录后可续接' };
    return { kind: 'unknown', reason: '本机会话进程已中断；核对会话记录后可续接' };
  }
  async reattach(execution: StageExecution): Promise<StageResult> { return this.follow(execution); }

  async resumeState(stage: StageTask): Promise<{ available: boolean; reason?: string }> {
    const key = this.resumeViewKey(stage);
    const { result, agyDbCheck, codexLockCheck } = this.resumeStateCoreSync(stage, { checkAgyDbSync: false });
    let finalResult = result;
    if (finalResult.available && agyDbCheck) {
      try {
        const pids = await this.readAgyDbHolderPidsAsync(agyDbCheck.databaseFiles);
        this.assertNoExternalAgyDbHolderPids(agyDbCheck.record, pids);
      } catch (error) {
        finalResult = { available: false, reason: (error as Error).message };
      }
    }
    if (codexLockCheck) {
      try {
        const held = await this.refreshCodexExternalLockAsync(stage, codexLockCheck.record, codexLockCheck.lockPath, codexLockCheck.lockSig);
        finalResult = held ? { available: false, reason: CODEX_EXTERNAL_LOCK_REASON } : { available: true };
      } catch (error) {
        finalResult = { available: false, reason: (error as Error).message };
      }
    }
    this.storeResumeViewCache(stage, key, finalResult);
    return finalResult;
  }

  async restartState(stage: StageTask): Promise<{ available: boolean; reason?: string; kind?: 'start' | 'switch'; targetAgentId?: string }> {
    const resume = await this.resumeState(stage);
    return this.restartStateCoreSync(stage, resume);
  }

  /** 清理不再对应任何认领中的本机会话的 relay / CLI 与残留隔离 HOME（含异常崩溃残留的探测目录），并把每个孤儿写进可追溯事件日志。 */
  async reconcileOrphans(store: TaskStore): Promise<number> {
    cleanupOrphanAgyProbeHomes(this.options.dataDir, activeAgyProbeHomeNames());
    const root = join(this.options.dataDir, 'control');
    if (!existsSync(root)) return 0;
    const claimedStages = store.listWorkItems({ includeChildren: true }).flatMap(item => item.template === 'session'
      ? store.listStageTasks(item.id).filter(stage => stage.status === 'claimed') : []);
    const active = new Set(claimedStages.map(stage => `${stage.id}-a${stage.attempts}`));
    const survivingStages = new Set<string>();
    let cleaned = 0;
    // 重启电脑后旧 pid 大多已被别的进程复用。先读完全部记录再取一次进程表，据此排除，不必为每条历史启动 ps
    const attempts = readdirSync(root).filter(name => /-a\d+$/.test(name) && !active.has(name)).map(name => {
      const dir = join(root, name);
      const record = readJson<LocalRecord>(join(dir, 'local.json'));
      const receipt = record ? readJson<{ pid?: number; pidIdentity?: string }>(join(dir, 'receipts', 'state.json')) : undefined;
      return { name, dir, record, cliPid: record?.cliPid ?? receipt?.pid, cliIdentity: record?.cliIdentity ?? receipt?.pidIdentity };
    });
    const startTimes = processStartTimes();
    const gone = (pid: number | undefined, identity: string | undefined): boolean => {
      if (!pid) return false;
      if (!processAlive(pid)) return true;
      const started = startTimes?.get(pid);
      return Boolean(identity && started && started !== identity);
    };
    for (const { name, dir, record, cliPid, cliIdentity } of attempts) {
      if (!record || (gone(record.relayPid, record.relayIdentity) && gone(cliPid, cliIdentity))) {
        this.cleanupLegacyAttemptAgyHome(dir);
        continue;
      }
      const processes = this.processStates(record, dir);
      if (processes.relay === 'dead' && processes.cli === 'dead') {
        this.cleanupLegacyAttemptAgyHome(dir);
        continue;
      }
      const event = { at: new Date().toISOString(), attempt: name, relayPid: record.relayPid, relay: processes.relay,
        cliPid: record.cliPid, cli: processes.cli, outcome: 'detected' as string };
      try {
        await this.stopRecord(record, dir);
        this.cleanupLegacyAttemptAgyHome(dir);
        event.outcome = 'stopped';
      } catch (error) {
        const orphanStageId = this.stageIdFromControlDir(dir);
        if (orphanStageId) survivingStages.add(orphanStageId);
        event.outcome = `not stopped: ${(error as Error).message}`;
      }
      appendFileSync(join(this.options.dataDir, 'local-orphans.jsonl'), `${JSON.stringify(event)}\n`, { mode: 0o600 });
      console.warn(`[task-center] 本机会话孤儿 ${name}：${event.outcome}`);
      cleaned++;
    }
    // 经过异步 stopRecord 后重新查询认领状态与目录，并核对 agy-home 归属 attempt 与启动中标记，防止误删刚被唤醒的新 attempt 令牌目录
    const freshActiveStages = new Set(store.listWorkItems({ includeChildren: true }).flatMap(item => item.template === 'session'
      ? store.listStageTasks(item.id).filter(stage => stage.status === 'claimed').map(stage => stage.id) : []));
    for (const name of readdirSync(root)) {
      if (!name.startsWith('agy-home-')) continue;
      const stageId = name.slice('agy-home-'.length);
      if (!stageId || freshActiveStages.has(stageId) || survivingStages.has(stageId) || this.activeAgyHomeStarts.has(stageId)) continue;
      const owner = this.readStageAgyHomeOwner(stageId);
      const currentStage = (() => {
        try { return store.getStageTask(stageId); } catch { return undefined; }
      })();
      if (currentStage?.status === 'claimed') continue;
      this.cleanupStageAgyHome(stageId, owner?.attempt);
    }
    return cleaned;
  }
}

/**
 * 原子准备 `<dataDir>/local-bin/yanshi-collab` 与同级 `package.json`（`{"type":"commonjs"}`）：
 * - 避免 `dataDir` 位于 `"type": "module"` 仓库树下时无扩展名脚本被 Node 误判为 ESM 导致 `require is not defined`；
 * - 使用临时文件 + `renameSync` 原子替换，避免并发启动时读到半写文件。
 */
export function ensureCollabBinDir(dataDir: string): string {
  const binDir = join(dataDir, 'local-bin');
  mkdirSync(binDir, { recursive: true, mode: 0o700 });
  const suffix = `.tmp-${process.pid}-${randomUUID().slice(0, 8)}`;

  const pkgTarget = join(binDir, 'package.json');
  const pkgContent = '{"type":"commonjs"}\n';
  let needPkg = true;
  try {
    if (readFileSync(pkgTarget, 'utf8') === pkgContent) needPkg = false;
  } catch { /* missing */ }
  if (needPkg) {
    const pkgTmp = join(binDir, `package.json${suffix}`);
    writeFileSync(pkgTmp, pkgContent, { mode: 0o644 });
    renameSync(pkgTmp, pkgTarget);
  }

  const target = join(binDir, 'yanshi-collab');
  const source = fileURLToPath(new URL('../../scripts/cockpit/yanshi-collab.cjs', import.meta.url));
  const scriptTmp = join(binDir, `yanshi-collab${suffix}`);
  copyFileSync(source, scriptTmp);
  chmodSync(scriptTmp, 0o755);
  renameSync(scriptTmp, target);
  return binDir;
}
