/**
 * Armil 控制核心入口 (`pnpm start:center`)
 *
 * 启动顺序：读配置 → 打开并迁移数据库 → 获取单核心锁 → 准备令牌与事件清理
 * → 组装本机驾驶舱项目/引擎/账号/技能/Worktree/调度器、移动端伴侣与管理 API → 开始监听与调度。
 * 收到 SIGINT / SIGTERM 时按相反顺序优雅停机，并保留本机 detached relay 供下次启动接回。
 */
import 'dotenv/config';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { AgentRegistry } from './agents.js';
import { AdminTokenStore } from './auth.js';
import { LocalStageExecutor } from './local-executor.js';
import { InteractiveIndex } from './interactive-index.js';
import { performanceEnabled } from './interactive-performance.js';
import { StageChangeCoalescer } from './session-replay-cache.js';
import { LocalModelCatalog, isSessionModelEngine } from './session-model.js';
import { HostKeepAwakeService } from './host-keep-awake.js';
import { HostIdentityService } from './host-identity.js';
import { extractCockpitPushCandidate, PushRelayService } from './push-relay.js';
import { protectStewardPush } from './steward/dispatch.js';
import { IntakeQueueService } from './intake-queue.js';
import { OutboundWebhookService } from './outbound-webhooks.js';
import { assessDelivery } from './collaboration-delivery.js';
import { normalizeCollaborationPolicy } from './delegation.js';
import { normalizePermissionMode } from './permission.js';
import { LocalSkillCatalog } from './session-skills.js';
import { LocalMcpCatalog } from './session-mcp.js';
import { EngineAccountRegistry, extractLocalCommandsFromConfig } from './engine-account-registry.js';
import { CliScanner } from './cli-scanner.js';
import { CliInstallManager } from './cli-installer.js';
import { CliUpdateManager } from './cli-updater.js';
import { EngineLifecycleCoordinator } from './engine-lifecycle-coordinator.js';
import { AccountAuthManager } from './account-auth.js';
import { AccountPoolSelector } from './account-pool.js';
import { DreamSubscriptions } from './collab-dream-subscriptions.js';
import { applyAccountEnvironment, prepareAccountEnvironment } from './account-isolation.js';
import { AttachmentStore } from './attachments.js';
import { loadTaskCenterConfig, modelEnvironment } from './config.js';
import { CoreLock } from './core-lock.js';
import { createCoreRuntimeInspector } from './core-runtime.js';
import { openDatabase } from './db.js';
import { ProjectRegistry } from './project-registry.js';
import { createMockExecutor } from './executor.js';
import { createTaskCenterServer } from './http.js';
import { RetentionService } from './retention.js';
import { TaskScheduler } from './scheduler.js';
import { readStageLog } from './stage-logs.js';
import { TaskStore } from './store.js';
import { printTokenOnce, writeSecretFileAtomic, writeTokenFileAtomic } from './token-cli.js';
import { SetupService, projectHasHistory } from './setup.js';
import { readSetupOverlay, setupRevision } from './setup-overrides.js';

/** 配置文件路径，可用环境变量 TASK_CENTER_CONFIG 覆盖 */
const sidecarManaged = process.env.ARMIL_MANAGED_BY?.trim().toLowerCase() === 'sidecar';
const sidecarReadyFile = sidecarManaged ? process.env.ARMIL_SIDECAR_READY_FILE?.trim() || undefined : undefined;
const sidecarInstanceNonce = sidecarManaged ? process.env.ARMIL_SIDECAR_INSTANCE_NONCE?.trim() || undefined : undefined;
const sidecarBootstrapFile = sidecarManaged ? process.env.ARMIL_BOOTSTRAP_TOKEN_FILE?.trim() || undefined : undefined;
// 启动入口立即从进程环境清除一次性引导变量，防止后续 CLI 扫描或第三方子进程继承敏感交接路径或实例 nonce（P1-09）
delete process.env.ARMIL_BOOTSTRAP_TOKEN_FILE;
delete process.env.ARMIL_SIDECAR_READY_FILE;
delete process.env.ARMIL_SIDECAR_INSTANCE_NONCE;

const configPath = process.env.TASK_CENTER_CONFIG ?? 'config/task-center.json';
const config = await loadTaskCenterConfig(configPath);
if (config.executor === 'docker') {
  throw new Error('Docker 执行器已移除，已拒绝启动。请核对项目及待执行任务，确认仅包含可信本机仓库后再显式设置 executor: local；仅模拟运行请使用 mock。');
}
const nativeLocal = config.executor === 'local';
const modelEnv = modelEnvironment(config);
const configAtStart = setupRevision(configPath, readSetupOverlay(config.dataDir));

const { db, backupPath } = openDatabase(join(config.dataDir, 'task-center.db'), { leaseMs: config.leaseMs });
if (backupPath) console.log(`[task-center] 迁移前已备份数据库: ${backupPath}`);

/** 本次进程的核心实例 id；每次启动都不同，用于区分认领持有者 */
const owner = `core-${randomUUID()}`;
const lock = new CoreLock(db, owner, config.leaseMs);
const { previousOwner } = lock.acquire();
if (previousOwner) console.log(`[task-center] 接管上一个核心实例 ${previousOwner} 留下的数据库锁，将核对其未完成的阶段`);

const store = new TaskStore(db);
const tokens = new AdminTokenStore(db);
let pendingSidecarBootstrapToken: string | undefined;
if (!tokens.hasActiveToken()) {
  if (sidecarManaged) {
    // Sidecar 模式严禁在任何分支向 stdout/日志打印明文令牌（P1-09）
    if (sidecarReadyFile && sidecarInstanceNonce) {
      pendingSidecarBootstrapToken = tokens.issue();
      console.log('[task-center] 首次启动，将在监听就绪后通过 0600 握手文件向内置桌面宿主移交管理员令牌');
    } else if (sidecarBootstrapFile) {
      tokens.issue({
        onBeforeCommit: issued => {
          writeTokenFileAtomic(sidecarBootstrapFile, issued);
        },
      });
      console.log('[task-center] 首次启动，已通过 0600 引导文件向内置桌面宿主移交管理员令牌');
    } else {
      tokens.issue();
      console.log('[task-center] 内置核心已静默初始化管理员令牌（未向日志输出明文）');
    }
  } else {
    printTokenOnce(tokens.issue(), '首次启动，已生成管理员令牌');
  }
}

/** 清理超出保留数的旧事件：启动时一次，之后每小时一次 */
const pruneEvents = () => store.pruneEvents(config.eventRetention);
pruneEvents();
const pruneTimer = setInterval(pruneEvents, 60 * 60 * 1000);

/** 运行时项目注册表（LP-01）：合并静态配置与 SQLite local_projects，支持免重启热增删改排序 */
const projectRegistry = new ProjectRegistry({
  db,
  staticProjects: config.projects,
  defaultConcurrency: config.concurrency.global,
  preferredProjectId: config.local.projectId,
  store,
});
/** 运行时引擎与多账号注册表（AP-01）：零配置冷启动自动扫描与免重启热生效，仅驾驶舱本机模式启用 */
const engineAccounts = nativeLocal ? new EngineAccountRegistry({
  db,
  dataDir: config.dataDir,
  staticAgents: config.agents,
  defaultConcurrency: config.concurrency.global,
  localCommands: extractLocalCommandsFromConfig(config),
  store,
}) : undefined;
const cliScanner = nativeLocal ? new CliScanner({ catalog: engineAccounts?.catalog }) : undefined;
const cliInstaller = nativeLocal ? new CliInstallManager({ catalog: engineAccounts?.catalog }) : undefined;
const cliUpdater = nativeLocal ? new CliUpdateManager({ catalog: engineAccounts?.catalog }) : undefined;
const agents = new AgentRegistry(
  engineAccounts ? () => engineAccounts.synthesizedAgents() : config.agents,
  () => projectRegistry.allProjects(),
  config.connections,
  modelEnv,
  nativeLocal,
);
const resolveCockpitAgentProjectIds = (agentId: string): string[] =>
  projectRegistry.activeCockpitProjects()
    .map(project => project.id)
    .filter(projectId => agents.eligible('develop', projectId).some(candidate => candidate.id === agentId));

const modelCatalog = nativeLocal ? new LocalModelCatalog(config.dataDir, {
  claudeCommand: config.local.claudeCommand,
  codexCommand: config.local.codexCommand,
  agyCommand: config.local.agyCommand,
  agyCredentialIsolation: config.local.agyCredentialIsolation,
  ...(engineAccounts ? {
    activeAccountId: engine => engineAccounts.getActiveAccount(engine)?.id,
    resolveAccountContext: (engine, accountId) => {
      const customEnv = engineAccounts.runtimeEngineEnv(engine);
      const acct = accountId ? engineAccounts.getAccount(accountId) : engineAccounts.getActiveAccount(engine);
      const command = engineAccounts.effectiveCommand(engine);
      if (accountId && acct?.engine !== engine) return undefined;
      if (!acct) {
        return { ...(command ? { command } : {}), env: { ...process.env, ...customEnv } };
      }
      const prepared = prepareAccountEnvironment({
        dataDir: config.dataDir,
        account: acct,
        secret: engineAccounts.readAccountSecret(acct.id),
        mode: 'runtime',
        hostEnv: process.env,
      });
      return {
        ...(command ? { command } : {}),
        env: applyAccountEnvironment(process.env, prepared, customEnv),
        accountId: acct.id,
        isolated: prepared.isolated,
      };
    },
  } : {}),
}) : undefined;
const accountPool = nativeLocal && engineAccounts ? new AccountPoolSelector({
  registry: engineAccounts,
  getQuota: (engine, accountId) => modelCatalog?.accountQuota(engine, accountId),
}) : undefined;
const skillCatalog = nativeLocal ? new LocalSkillCatalog(config.dataDir, {
  claudeCommand: config.local.claudeCommand,
  codexCommand: config.local.codexCommand,
  agyCommand: config.local.agyCommand,
}) : undefined;
const mcpCatalog = nativeLocal ? new LocalMcpCatalog() : undefined;

const executor = nativeLocal
  ? new LocalStageExecutor({
    dataDir: config.dataDir,
    replayCacheDir: join(config.dataDir, 'session-replay'),
    worktreeDir: config.local.worktreeDir,
    command: config.local.claudeCommand,
    agyCommand: config.local.agyCommand,
    codexCommand: config.local.codexCommand,
    agyIdleTimeoutMs: config.local.agyIdleTimeoutMs,
    idleTimeoutMs: config.local.idleTimeoutMs,
    streamStallTimeoutMs: config.local.streamStallTimeoutMs,
    maxIdleHotProcesses: config.local.maxIdleHotProcesses,
    autoRetireOutdatedCodex: config.local.autoRetireOutdatedCodex,
    handoffSummary: config.local.handoffSummary,
    agyCredentialIsolation: config.local.agyCredentialIsolation,
    ...(engineAccounts ? { engineAccounts } : {}),
    ...(accountPool ? { accountPool } : {}),
    ...(modelCatalog ? { modelCatalog } : {}),
    ...(skillCatalog ? { skillCatalog } : {}),
    ...(mcpCatalog ? { mcpCatalog } : {}),
  })
  : createMockExecutor();

const authManager = executor instanceof LocalStageExecutor && engineAccounts ? new AccountAuthManager({
  dataDir: config.dataDir, registry: engineAccounts, isInUse: id => executor.usesAccount(id),
}) : undefined;
if (modelCatalog && executor instanceof LocalStageExecutor) {
  modelCatalog.setAgyAccountChangeHandler(event => {
    const count = executor.reconcileAgyAccountChange(event);
    console.log(`[task-center] 检测到 Antigravity 账号变更${event.nextAccountLabel ? `（${event.nextAccountLabel}）` : ''}，已通知回收 ${count} 个旧账号常驻会话`);
  });
  modelCatalog.setCodexVersionChangeHandler(event => {
    const count = executor.reconcileCodexVersionDrift(event.nextVersion);
    if (count > 0) {
      console.log(`[task-center] 检测到 Codex 版本变更（${event.previousVersion ?? '旧版'} → ${event.nextVersion}），已通知回收 ${count} 个旧版常驻会话`);
    }
  });
  modelCatalog.setCodexConfigChangeHandler(event => {
    const count = executor.reconcileCodexConfigDrift({ changedAtMs: Date.parse(event.at) || Date.now() });
    if (count > 0) {
      console.log(`[task-center] 检测到 Codex 模型或配置变更，已通知回收 ${count} 个旧配置常驻会话`);
    }
  });
}
const scheduler = new TaskScheduler(store, executor, () => projectRegistry.allProjects(), {
  owner,
  agents,
  engineUnavailable: engine => nativeLocal
    ? (engine === 'claude-code' || engine === 'agy' || engine === 'codex' || engineAccounts?.catalog.has(engine)
      ? undefined
      : `本机驾驶舱尚未注册引擎：${engine}`)
    : undefined,
  leaseMs: config.leaseMs,
  pollIntervalMs: config.pollIntervalMs,
  globalConcurrency: config.concurrency.global,
  maxStageAttempts: config.maxStageAttempts,
  onError: error => console.error('[task-center] 调度失败', error),
});

// tsx 开发态没有编译后的 worker 入口，保留原本同步读取契约。
const interactiveIndex = executor instanceof LocalStageExecutor && import.meta.url.endsWith('.js')
  && (performanceEnabled('sidebar') || executor.replaySegments)
  ? new InteractiveIndex(config.dataDir, executor.replaySegments) : undefined;

/** 清理与保留：压缩日志、每日数据库快照、驾驶舱进程治理、Worktree LRU 与 Ref 分级回收 */
const retention = new RetentionService({
  store,
  interactiveIndex,
  projects: () => projectRegistry.allProjectsIncludingHidden(),
  retention: config.retention,
  dataDir: config.dataDir,
  ...(executor instanceof LocalStageExecutor ? {
    cockpitWorktrees: {
      executor,
      defaults: {
        autoCleanup: config.local.worktreeAutoCleanup,
        maxRetained: config.local.worktreeMaxRetained,
      },
      runExclusive: (workItemId, stageId, stopActive, reason, work) =>
        scheduler.runExclusiveSessionAction(workItemId, stageId, stopActive, reason, work),
    },
  } : {}),
  onError: error => console.error('[task-center] 清理失败', error),
});

const setup = new SetupService(configPath, config, undefined, process.env, configAtStart, projectId => projectHasHistory(store, projectId), projectRegistry);
const hostIdentity = new HostIdentityService({ db });
hostIdentity.ensure();
const hostKeepAwake = new HostKeepAwakeService({ db });
hostKeepAwake.restore();
const buildLivePushCandidate = (stageId: string) => {
  if (!(executor instanceof LocalStageExecutor && nativeLocal)) return undefined;
  const stage = store.getStageTask(stageId);
  if (!stage) return undefined;
  const item = store.getWorkItem(stage.workItemId);
  if (!item || item.template !== 'session' || item.archivedAt) return undefined;
  const session = executor.sessionSnapshotForRuntime(stage);
  const pendingApp = session.approvals.find(req => req.status === 'pending' && !req.questions?.length);
  const pendingQ = session.approvals.find(req => req.status === 'pending' && Boolean(req.questions?.length));
  const child = item.parentWorkItemId && session.state === 'question' ? store.getDelegationByChildStage(stage.id) : undefined;
  const activeDelegations = !item.parentWorkItemId ? store.listActiveDelegations(item.id) : [];
  const waitingForDelegations = activeDelegations.some(d => !store.getDelegationChain(d.chainId)?.autoResumePaused);
  const latestLifecycle = !item.parentWorkItemId ? store.getLatestCollaborationLifecycle(item.id) : undefined;
  const pendingPlanApproval = latestLifecycle?.phase === 'awaiting_plan_approval' && latestLifecycle.plan
    ? {
        chainId: latestLifecycle.chainId,
        planVersion: latestLifecycle.plan.version,
        goalSummary: latestLifecycle.plan.goalSummary,
        riskLevel: latestLifecycle.plan.riskLevel,
        escalationReasons: latestLifecycle.plan.escalationReasons,
      }
    : undefined;
  return protectStewardPush(db, item, extractCockpitPushCandidate({
    workItemId: item.parentWorkItemId ?? item.id,
    stageId: stage.id,
    archived: Boolean(item.archivedAt),
    attempt: stage.attempts,
    sessionState: session.state,
    childDelegation: child,
    waitingForDelegations,
    ...(pendingPlanApproval ? { pendingPlanApproval } : {}),
    ...(pendingApp && !item.parentWorkItemId ? { pendingApproval: { id: pendingApp.id, tool: pendingApp.tool, detail: pendingApp.detail } } : {}),
    ...((pendingApp || pendingQ) && item.parentWorkItemId ? {
      pendingDelegationApproval: {
        delegationId: item.id,
        approvalId: (pendingApp ?? pendingQ)!.id,
        title: item.title,
        tool: (pendingApp ?? pendingQ)!.tool,
        detail: (pendingApp ?? pendingQ)!.questions?.[0]?.question ?? (pendingApp ?? pendingQ)!.detail,
      },
    } : {}),
    ...(pendingQ && !item.parentWorkItemId ? { pendingQuestion: { id: pendingQ.id, prompt: pendingQ.questions?.[0]?.question ?? pendingQ.detail } } : {}),
    ...(session.goal ? {
      goal: {
        status: session.goal.status,
        objective: session.goal.objective,
        statusDetail: session.goal.statusDetail,
        updatedAt: session.goal.updatedAt,
      },
    } : {}),
    roundNumber: session.rounds.at(-1)?.number,
  }));
};
const pushRelay = new PushRelayService({
  db,
  hostIdentity,
  recheckBeforeDispatch: true,
  isStillActionable: event => {
    const targetStageId = event.stageId ?? store.listStageTasks(event.workItemId)[0]?.id;
    if (!targetStageId) return false;
    const latest = buildLivePushCandidate(targetStageId);
    return Boolean(latest && latest.key === event.key);
  },
});
const outboundWebhooks = new OutboundWebhookService({ db });
const intakeQueue = new IntakeQueueService({
  db,
  store,
  listProjects: () => projectRegistry.activeCockpitProjects(),
  listEligibleAgents: projectId => {
    const eligible = new Set(agents.eligible('develop', projectId)
      .filter(a => !agents.connectionUnavailable(a)).map(a => a.id));
    return engineAccounts?.cockpitAgents().filter(a => eligible.has(a.id))
      .map(({ id, engine, permissionMode }) => ({ id, engine, permissionMode })) ?? [];
  },
  listAgentIds: projectId => engineAccounts
    ? engineAccounts.cockpitAgents().filter(a => resolveCockpitAgentProjectIds(a.id).includes(projectId)).map(a => a.id)
    : [],
  resolveAgent: (projectId, preferredAgentId) => {
    if (!engineAccounts) return undefined;
    const eligible = engineAccounts.cockpitAgents().filter(a => resolveCockpitAgentProjectIds(a.id).includes(projectId));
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
  nudgeScheduler: () => scheduler.nudge(),
  webhooks: outboundWebhooks,
  hostIdentity,
  keepAwake: hostKeepAwake,
});

const buildIntakeSnapshotForWorkItem = (workItemId: string) => {
  if (!(executor instanceof LocalStageExecutor && nativeLocal)) return undefined;
  const item = store.getWorkItem(workItemId);
  if (!item) return 'deleted' as const;
  if (item.archivedAt) return 'archived' as const;
  if (item.template !== 'session' || item.parentWorkItemId) return undefined;
  const stage = store.listStageTasks(item.id)[0];
  if (!stage) return 'missing' as const;
  const session = executor.sessionSnapshotForRuntime(stage);
  const latestChain = store.getLatestDelegationChain(item.id);
  const lifecycle = latestChain ? store.getCollaborationLifecycle(latestChain.chainId) : undefined;
  const delegations = store.listDelegationsForParent(item.id);
  const activeDelegations = store.listActiveDelegations(item.id);
  const waitingForDelegations = activeDelegations.some(d => !store.getDelegationChain(d.chainId)?.autoResumePaused);
  const policy = normalizeCollaborationPolicy(item.collaboration);
  const deliveryAssessment = assessDelivery(policy, latestChain, delegations, lifecycle ? { lifecycle } : undefined);
  const pendingApp = session.approvals.find(req => req.status === 'pending' && !req.questions?.length);
  const pendingQ = session.approvals.find(req => req.status === 'pending' && Boolean(req.questions?.length));
  return {
    workItem: item,
    stageId: stage.id,
    stageStatus: stage.status,
    ...(stage.error ? { stageError: stage.error } : {}),
    sessionState: session.state,
    hibernated: Boolean(session.hibernated),
    hasPendingApproval: Boolean(pendingApp),
    ...(pendingApp ? { pendingApprovalId: pendingApp.id } : {}),
    ...(pendingQ ? { pendingQuestionId: pendingQ.id } : {}),
    roundNumber: session.rounds.at(-1)?.number,
    activeGoal: session.goal?.status === 'active',
    waitingForDelegations,
    ...(deliveryAssessment.gap ? { deliveryGap: deliveryAssessment.gap } : {}),
    ...(lifecycle ? { lifecycle } : {}),
    ...(latestChain?.directive?.routing?.fastPathExempt ? { fastPathExempt: true } : {}),
    lastConclusion: session.rounds.at(-1)?.conclusion,
  };
};

const syncIntakeSession = (stageId: string) => {
  if (!(executor instanceof LocalStageExecutor && nativeLocal)) return;
  const stage = store.getStageTask(stageId);
  if (!stage) return;
  const hasSlot = intakeQueue.hasContinuationSlot(stage.workItemId);
  if (!intakeQueue.getItemByWorkItemId(stage.workItemId) && !hasSlot) return;
  const outcome = buildIntakeSnapshotForWorkItem(stage.workItemId);
  if (!outcome) return;
  if (outcome === 'missing' || outcome === 'deleted') {
    intakeQueue.handleWorkItemClosed(stage.workItemId, 'deleted');
    return;
  }
  if (outcome === 'archived') {
    intakeQueue.handleWorkItemClosed(stage.workItemId, 'archived');
    return;
  }
  if (hasSlot && outcome.sessionState !== 'running') {
    intakeQueue.releaseContinuationSlot(stage.workItemId, { onlyActive: true });
  }
  intakeQueue.syncSessionState(outcome);
};

const reportStageChangeError = (error: unknown, stageId: string) => {
  console.error('[task-center] 会话推送或入队状态同步失败', stageId, error);
};
const coalescer = new StageChangeCoalescer(stageId => {
  try {
    const candidate = buildLivePushCandidate(stageId);
    if (candidate) void pushRelay.dispatchEvent(candidate).catch(error => reportStageChangeError(error, stageId));
  } finally {
    syncIntakeSession(stageId);
  }
}, { onError: reportStageChangeError });
const stopPushSubscription = executor instanceof LocalStageExecutor && nativeLocal
  ? executor.subscribeAnySession((stageId, options) => coalescer.notify(stageId, options))
  : undefined;

// P1-02 / P1-07 / ST-11：按事件序号循环分批追平受影响的 workItemId，杜绝单批 500 截断与裁剪缺口漏同步
let lastIntakeEventSeq = store.latestEventSeq();
const stopIntakeStoreSub = store.onEvents(() => {
  const latest = store.latestEventSeq();
  const oldest = store.oldestEventSeq();
  if (lastIntakeEventSeq > latest) {
    lastIntakeEventSeq = 0;
  }
  const hasGap = oldest !== undefined && lastIntakeEventSeq < oldest - 1;
  const affectedWorkItemIds = new Set<string>();
  const closedWorkItems = new Map<string, 'deleted' | 'archived'>();
  while (true) {
    const events = store.listEventsAfter(lastIntakeEventSeq, 500);
    if (events.length === 0) break;
    lastIntakeEventSeq = events.at(-1)!.seq;
    for (const evt of events) {
      if (evt.type.startsWith('steward.')) continue;
      const p = evt.payload as Record<string, unknown>;
      const wid = typeof p.workItemId === 'string'
        ? p.workItemId
        : (p.workItem && typeof (p.workItem as { id?: unknown }).id === 'string'
          ? (p.workItem as { id: string }).id
          : (p.stageTask && typeof (p.stageTask as { workItemId?: unknown }).workItemId === 'string'
            ? (p.stageTask as { workItemId: string }).workItemId
            : undefined));
      if (!wid) continue;
      if (evt.type === 'work_item.deleted') {
        closedWorkItems.set(wid, 'deleted');
      } else if (evt.type === 'work_item.archived' && (p as { archived?: boolean }).archived !== false) {
        closedWorkItems.set(wid, 'archived');
      } else {
        affectedWorkItemIds.add(wid);
      }
    }
    if (events.length < 500) break;
  }
  if (hasGap) {
    intakeQueue.reconcileActiveItems(item => {
      if (!item.workItemId) return 'missing';
      return buildIntakeSnapshotForWorkItem(item.workItemId);
    });
  }
  for (const [wid, kind] of closedWorkItems.entries()) {
    if (intakeQueue.getItemByWorkItemId(wid) || intakeQueue.hasContinuationSlot(wid)) {
      intakeQueue.handleWorkItemClosed(wid, kind);
    }
  }
  for (const wid of affectedWorkItemIds) {
    if (closedWorkItems.has(wid)) continue;
    const queued = intakeQueue.getItemByWorkItemId(wid);
    const hasSlot = intakeQueue.hasContinuationSlot(wid);
    if (!queued && !hasSlot) continue;
    const stageId = queued?.stageId ?? store.listStageTasks(wid)[0]?.id;
    if (stageId) syncIntakeSession(stageId);
  }
});

const coreRuntime = createCoreRuntimeInspector({
  isConfigRestartRequired: () => setup.isRestartRequired(),
});
const engineCoordinator = nativeLocal && engineAccounts && cliScanner && cliUpdater && executor instanceof LocalStageExecutor
  ? new EngineLifecycleCoordinator({
    engineAccounts,
    cliScanner,
    cliUpdater,
    cliInstaller,
    modelCatalog,
    executor,
    store,
  })
  : undefined;

const server = createTaskCenterServer({
  store,
  tokens,
  projects: config.projects,
  projectRegistry,
  setup,
  coreRuntime,
  requestCoreRestart: reason => { void shutdown(reason); },
  controls: scheduler,
  mobile: { hostIdentity, keepAwake: hostKeepAwake, pushRelay, listenPort: config.listen.port },
  intake: { queue: intakeQueue, webhooks: outboundWebhooks },
  corsOrigins: config.listen.corsOrigins,
  readLog: (stage, attempt) => readStageLog(config.dataDir, stage, attempt),
  engineOf: agentId => agents.get(agentId)?.engine,
  ...(executor instanceof LocalStageExecutor ? { liveInput: executor, attachments: new AttachmentStore(config.dataDir) } : {}),
  ...(executor instanceof LocalStageExecutor && nativeLocal ? { cockpit: {
    executor,
    interactiveIndex,
    projectId: projectRegistry.defaultCockpitProjectId(),
    get agents() { return engineAccounts ? engineAccounts.cockpitAgents() : []; },
    resolveAgentProjectIds: resolveCockpitAgentProjectIds,
    dataDir: config.dataDir,
    worktreeDefaults: {
      autoCleanup: config.local.worktreeAutoCleanup,
      maxRetained: config.local.worktreeMaxRetained,
    },
    ...(modelCatalog ? { modelCatalog } : {}),
    ...(skillCatalog ? { skillCatalog } : {}),
    ...(mcpCatalog ? { mcpCatalog } : {}),
    ...(engineAccounts ? { engineAccounts } : {}),
    ...(cliScanner ? { cliScanner } : {}),
    ...(cliInstaller ? { cliInstaller } : {}),
    ...(cliUpdater ? { cliUpdater } : {}),
    ...(engineCoordinator ? { engineCoordinator } : {}),
    ...(authManager ? { authManager } : {}),
    ...(accountPool ? { accountPool } : {}),
    ...(engineAccounts && accountPool ? { dreamSubscriptions: new DreamSubscriptions({
      registry: engineAccounts, pool: accountPool, catalog: modelCatalog, dataDir: config.dataDir,
    }) } : {}),
    ...(config.pricing.length ? { pricing: config.pricing } : {}),
  } } : {}),
}, config.listen.tls);

server.listen(config.listen.port, config.listen.host, () => {
  const scheme = config.listen.tls ? 'https' : 'http';
  console.log(`[task-center] 已启动 ${scheme}://${config.listen.host}:${config.listen.port}（项目 ${projectRegistry.allProjects().length} 个，全局并发 ${config.concurrency.global}，执行器 ${nativeLocal ? 'local' : 'mock'}）`);
  if (sidecarManaged && sidecarReadyFile && sidecarInstanceNonce) {
    const rt = coreRuntime.inspect();
    const id = hostIdentity.getIdentity();
    const handshake = {
      nonce: sidecarInstanceNonce,
      pid: process.pid,
      port: config.listen.port,
      dataDir: config.dataDir,
      hostId: id.hostId,
      hostName: id.hostName,
      coreVersion: rt.coreVersion,
      schemaVersion: rt.schemaVersion,
      ...(pendingSidecarBootstrapToken ? { bootstrapToken: pendingSidecarBootstrapToken } : {}),
    };
    try {
      // 新握手协议与旧引导文件严格互斥：绝不同时写入两份包含明文凭据的交接文件（P1-09）
      writeSecretFileAtomic(sidecarReadyFile, `${JSON.stringify(handshake)}\n`);
    } finally {
      pendingSidecarBootstrapToken = undefined;
    }
  }
  if (!sidecarManaged) return beginBackgroundWork();
  // 桌面端接下来核验 /health 与 whoami，whoami 要读到连接关闭才算收完、单次只等 3 秒，超时会杀掉核心。
  // 所以身份核验通过后再留出收尾时间；401 时桌面端会换令牌重验，不能算通过。一直没等到就到点开始
  backgroundTimer = setTimeout(beginBackgroundWork, HOST_VERIFY_TIMEOUT_MS);
  server.on('request', (req, res) => {
    if (backgroundStarted || !req.url?.startsWith('/api/v1/auth/whoami')) return;
    res.once('finish', () => {
      if (backgroundStarted || res.statusCode !== 200) return;
      clearTimeout(backgroundTimer);
      backgroundTimer = setTimeout(beginBackgroundWork, HOST_VERIFY_SETTLE_MS);
    });
  });
});

/** 内置核心等桌面端完成身份核验的上限；自动拉起时桌面端可能不再核验 */
const HOST_VERIFY_TIMEOUT_MS = 15_000;
/** 身份核验通过后，留给连接关闭和桌面端收尾的时间 */
const HOST_VERIFY_SETTLE_MS = 500;
/** 首轮维护推迟到就绪之后，避开桌面端核验健康与加载首屏的时段 */
const FIRST_SWEEP_DELAY_MS = 30_000;
let backgroundTimer: NodeJS.Timeout | undefined;
let firstSweepTimer: NodeJS.Timeout | undefined;
let backgroundStarted = false;

function beginBackgroundWork(): void {
  if (backgroundStarted || shuttingDown) return;
  backgroundStarted = true;
  clearTimeout(backgroundTimer);
  void startBackgroundWork().catch(error => console.error('[task-center] 启动后台任务失败', error));
}

/**
 * 监听成功并交出就绪握手后才开始的工作。
 * 旧会话核对、接回和 Git 引用清理的耗时随历史增长；放在就绪之前会让桌面端等满 40 秒后杀掉核心，之后每次启动都重演。
 */
async function startBackgroundWork(): Promise<void> {
  // 先清理不再对应活动会话的本机 relay，再启动调度。活动会话留给 scheduler
  // 通过 inspectInterrupted 核对，避免清理和接回同时操作同一进程。
  if (executor instanceof LocalStageExecutor) {
    try {
      const cleaned = await executor.reconcileOrphans(store);
      if (cleaned > 0) console.log(`[task-center] 已清理 ${cleaned} 个本机驾驶舱孤儿会话`);
    } catch (error) {
      console.error(`[task-center] 本机驾驶舱孤儿会话扫描失败：${(error as Error).message}`);
    }
  }
  if (shuttingDown) return;
  scheduler.start();
  firstSweepTimer = setTimeout(() => retention.start(), FIRST_SWEEP_DELAY_MS);
  // P1-02：启动时先全量对账历史非终态队列项（收口已删除/归档/失效会话），再派发新任务
  try {
    intakeQueue.reconcileActiveItems(item => {
      if (!item.workItemId) return 'missing';
      return buildIntakeSnapshotForWorkItem(item.workItemId);
    });
  } catch (error) {
    console.error('[task-center] 异步任务队列启动对账失败', error);
  }
  if (modelCatalog || skillCatalog) {
    const startWarm = (activeEngines: ReturnType<EngineAccountRegistry['enabledEngines']>) => {
      if (modelCatalog) {
        modelCatalog.startMonitoring(activeEngines);
        void modelCatalog.warm(activeEngines).catch(() => {});
      }
      if (skillCatalog) {
        // 实时监视全部活跃本机项目的技能目录；0 项目时不预热，热增删项目时同步刷新监听列表（LP-01）
        const activeLocalProjects = projectRegistry.activeCockpitProjects();
        skillCatalog.startMonitoring(activeEngines, activeLocalProjects);
        projectRegistry.subscribe(() => {
          skillCatalog.updateMonitoredProjects(projectRegistry.activeCockpitProjects());
        });
        if (activeLocalProjects[0]) {
          void skillCatalog.warm(activeEngines, activeLocalProjects[0].workspaceDir).catch(() => {});
        }
      }
    };
    if (engineCoordinator && engineAccounts) {
      // 驾驶舱零配置冷启动自动 Preflight 扫描 + 异步远端版本缓存预热（禁用引擎默认跳过，零 SSE 噪声）
      void engineCoordinator.start({ autoToggleIfUnconfigured: config.agents.length === 0 })
        .catch(() => {})
        .finally(() => {
          startWarm(engineAccounts.enabledEngines());
        });
    } else {
      const configuredEngines = [...new Set(config.agents.map(agent => agent.engine).filter(isSessionModelEngine))];
      startWarm(configuredEngines);
    }
  }
}

/** 锁心跳：与续租同频；发现锁被接管则立即停机，避免两个核心同时调度 */
const lockHeartbeat = setInterval(() => {
  if (lock.heartbeat()) return;
  console.error('[task-center] 数据库锁已被其他核心接管，停止调度');
  void shutdown('LOCK_LOST');
}, Math.max(Math.floor(config.leaseMs / 3), 1_000));

/** 防止重复触发停机 */
let shuttingDown = false;
/** 停止监听与调度，释放锁并关闭数据库；运行中阶段的认领保留，由下一个核心核对 */
async function shutdown(signal: string): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`[task-center] 收到 ${signal}，正在停止`);
  clearInterval(pruneTimer);
  clearInterval(lockHeartbeat);
  clearTimeout(backgroundTimer);
  clearTimeout(firstSweepTimer);
  engineCoordinator?.stop();
  authManager?.stop();
  modelCatalog?.stop();
  skillCatalog?.stop();
  await retention.stop();
  await interactiveIndex?.stop();
  stopPushSubscription?.();
  coalescer.dispose();
  stopIntakeStoreSub();
  pushRelay.stop();
  hostKeepAwake.stop();
  server.close();
  server.closeAllConnections();
  await scheduler.stop();
  if (executor instanceof LocalStageExecutor) executor.dispose();
  lock.release();
  db.close();
  process.exit(0);
}
process.on('SIGINT', () => void shutdown('SIGINT'));
process.on('SIGTERM', () => void shutdown('SIGTERM'));
