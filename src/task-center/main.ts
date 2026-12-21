/**
 * 任务中心核心入口 (`pnpm start:center`)
 *
 * 启动顺序：读配置 → 打开并迁移数据库 → 获取单核心锁 → 准备令牌与事件清理
 * → 组装模型代理、调度器、管理 API → 开始监听与调度。收到 SIGINT / SIGTERM 时按相反顺序停止。
 * 不依赖任何飞书配置，与 src/index.ts 是两个独立进程。
 */
import 'dotenv/config';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { AgentRegistry } from './agents.js';
import { AdminTokenStore } from './auth.js';
import { UsageLedger } from './usage-ledger.js';
import { UsageAlerts } from './usage-alerts.js';
import { DirectStageExecutor } from './classifier.js';
import { DockerCli } from './docker.js';
import { dockerGitReader } from './worker-git.js';
import { CodeHostRouter, githubCodeHostFromEnv } from './code-host.js';
import { gitlabHostsFromConfig } from './gitlab-host.js';
import { GitLabTokenAlerts } from './gitlab-token-alerts.js';
import { CiCheckExecutor } from './ci-check.js';
import { DeliveryExecutor } from './delivery.js';
import { MergeGateExecutor } from './merge-gate.js';
import { ReleaseGateExecutor } from './release-gate.js';
import { DockerStageExecutor, readStageLog } from './docker-executor.js';
import { LocalStageExecutor } from './local-executor.js';
import { LocalModelCatalog, isSessionModelEngine } from './session-model.js';
import { HostKeepAwakeService } from './host-keep-awake.js';
import { HostIdentityService } from './host-identity.js';
import { extractCockpitPushCandidate, PushRelayService } from './push-relay.js';
import { LocalSkillCatalog } from './session-skills.js';
import { EngineAccountRegistry, extractLocalCommandsFromConfig } from './engine-account-registry.js';
import { CliScanner } from './cli-scanner.js';
import { CliInstallManager } from './cli-installer.js';
import { CliUpdateManager } from './cli-updater.js';
import { EngineLifecycleCoordinator } from './engine-lifecycle-coordinator.js';
import { AccountAuthManager } from './account-auth.js';
import { AccountPoolSelector } from './account-pool.js';
import { applyAccountEnvironment, prepareAccountEnvironment } from './account-isolation.js';
import { AttachmentStore } from './attachments.js';
import { MachineStore } from './machines.js';
import { SharedCliSlots } from '../cli/shared-slots.js';
import { PlacedCliExecutor, RemoteStageExecutor } from './remote-executor.js';
import { createWorkerEntryServer } from './worker-entry.js';
import { GitRepoReader, GitWorkspaces } from './git-workspace.js';
import { ManagedSources } from './repository-source.js';
import { CoordinationService } from './coordination.js';
import { PolicyEngine } from './policies.js';
import { DiscussionService } from './discussion.js';
import { maskCodeSecrets, sensitiveFileLabel } from './delivery-checks.js';
import { createEgressProxyServer } from './egress-proxy.js';
import { ensureGateway } from './gateway.js';
import { codeHostEnvironment, corePublicUrl, loadTaskCenterConfig, modelEnvironment, workerEntryUrl } from './config.js';
import { CoreLock } from './core-lock.js';
import { createCoreRuntimeInspector } from './core-runtime.js';
import { openDatabase } from './db.js';
import { ProjectRegistry } from './project-registry.js';
import { createMockExecutor, RoutingExecutor } from './executor.js';
import { createTaskCenterServer } from './http.js';
import { createModelProxyServer, ModelAccessRegistry } from './model-proxy.js';
import { IssueIntake } from './intake.js';
import { channelRouteFromConfig, Notifier } from './notifier.js';
import { FeishuChannel } from './channel.js';
import { startFeishuInbound } from './feishu-inbound.js';
import { RetentionService } from './retention.js';
import { ProductFlowExecutor } from './product.js';
import { TaskScheduler } from './scheduler.js';
import { TaskStore } from './store.js';
import { printTokenOnce, writeSecretFileAtomic, writeTokenFileAtomic } from './token-cli.js';
import { ConnectionDiagnostics } from './connection-diagnostics.js';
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

/** 模型代理：CLI 只拿到本核心签发的临时令牌，真实 Key 从 .env 读取并由代理注入 */
/** 用量账本只统计、不限额（D21）；执行异常提醒按单次尝试的阈值记一次 */
const ledger = new UsageLedger(db);
const usageAlerts = new UsageAlerts(ledger, store, config.alerts);
const modelAccess = new ModelAccessRegistry();
const proxyOrigin = `http://${config.modelProxy.host}:${config.modelProxy.port}`;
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
/**
 * Agent 池与执行器：direct 引擎经代理直连模型 API；CLI 引擎按配置在 Docker Worker 中运行，或用模拟执行器。
 * Docker 不可用时 CLI 类阶段停在就绪并展示原因，绝不退回宿主机直接执行；每分钟重新自检一次。
 */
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
const docker = new DockerCli();
let dockerUnavailable: string | undefined;
/** 远端机器（D24）：配置了 Worker 入口且使用 Docker 执行器时启用；在下方准备好工作区后创建 */
let remote: RemoteStageExecutor | undefined;
const machines = new MachineStore(db);
const checkDocker = async () => {
  // 运行时与镜像可用后，再确保内部网络与网关就绪；任何一步不行都视为自动执行不可用
  const reason = await docker.unavailableReason(config.worker.image) ?? await ensureGateway(docker, config);
  if (reason !== dockerUnavailable) console.warn(`[task-center] ${reason ?? 'Docker Worker 已可用'}`);
  dockerUnavailable = reason;
  // 本机 Docker 不可用时 CLI 阶段仍可派给在线的远端机器（D24）
  if (remote) remote.localCliReady = !reason;
};
if (config.executor === 'docker') await checkDocker();
const dockerTimer = config.executor === 'docker' ? setInterval(() => void checkDocker(), 60_000) : undefined;
/** 交付阶段用 GitHub App 推送与开 PR；未配置 App 时交付阶段停在待人处理并说明原因 */
const github = githubCodeHostFromEnv(config.github);
if ('unavailable' in github) console.warn(`[task-center] ${github.unavailable}`);
/** 按仓库平台分派：GitHub 仓库用 GitHub App，GitLab 仓库用各项目的项目访问令牌（D23）；某个平台不可用只影响它的仓库 */
const gitlabHosts = gitlabHostsFromConfig(config.projects, codeHostEnvironment(config), config.dataDir);
const codeHost = new CodeHostRouter('host' in github ? github.host : github.unavailable, gitlabHosts);
/** GitLab 令牌到期提醒：到期前 30 天、7 天与过期后各提醒一次（D23） */
const gitlabTokenAlerts = new GitLabTokenAlerts({
  store, projects: config.projects, hostFor: gitlabHosts,
  onError: (projectId, error) => console.error(`[task-center] 项目 ${projectId} 的 GitLab 令牌到期检查失败`, (error as Error).message),
});
/** 没有本机仓库路径的项目由核心自动克隆，每次同步镜像前先从远端拉取 */
const sources = new ManagedSources(config.projects, codeHost);
for (const project of nativeLocal ? [] : sources.managed) {
  // 启动时先拉一次，尽早暴露 App 权限或分支问题；失败不影响启动，执行前会再次同步
  sources.refresh(project.id).then(
    () => console.log(`[task-center] 项目 ${project.id} 的仓库已同步到 ${project.workspaceDir}`),
    error => console.error(`[task-center] 项目 ${project.id} 的仓库同步失败：${(error as Error).message}`),
  );
}
/** 核心独占项目镜像，Worker 提交经隔离读取得到。 */
const workspaces = new GitWorkspaces(config.dataDir, projectId => sources.refresh(projectId), dockerGitReader(docker, config.worker.image));
remote = config.executor === 'docker' && config.workerEntry
  ? new RemoteStageExecutor({ dataDir: config.dataDir, worker: config.worker, workspaces, store, machines, leaseMs: config.leaseMs })
  : undefined;
if (remote) remote.localCliReady = !dockerUnavailable;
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
const skillCatalog = nativeLocal ? new LocalSkillCatalog(config.dataDir, { claudeCommand: config.local.claudeCommand, codexCommand: config.local.codexCommand, agyCommand: config.local.agyCommand }) : undefined;
const localCli = config.executor === 'docker'
  ? new DockerStageExecutor({ dataDir: config.dataDir, worker: config.worker, docker, workspaces })
  : nativeLocal ? new LocalStageExecutor({
    dataDir: config.dataDir,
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
  })
    : createMockExecutor();
const authManager = localCli instanceof LocalStageExecutor && engineAccounts ? new AccountAuthManager({
  dataDir: config.dataDir, registry: engineAccounts, isInUse: id => localCli.usesAccount(id),
}) : undefined;
if (modelCatalog && localCli instanceof LocalStageExecutor) {
  modelCatalog.setAgyAccountChangeHandler(event => {
    const count = localCli.reconcileAgyAccountChange(event);
    console.log(`[task-center] 检测到 Antigravity 账号变更${event.nextAccountLabel ? `（${event.nextAccountLabel}）` : ''}，已通知回收 ${count} 个旧账号常驻会话`);
  });
  modelCatalog.setCodexVersionChangeHandler(event => {
    const count = localCli.reconcileCodexVersionDrift(event.nextVersion);
    if (count > 0) {
      console.log(`[task-center] 检测到 Codex 版本变更（${event.previousVersion ?? '旧版'} → ${event.nextVersion}），已通知回收 ${count} 个旧版常驻会话`);
    }
  });
  modelCatalog.setCodexConfigChangeHandler(event => {
    const count = localCli.reconcileCodexConfigDrift({ changedAtMs: Date.parse(event.at) || Date.now() });
    if (count > 0) {
      console.log(`[task-center] 检测到 Codex 模型或配置变更，已通知回收 ${count} 个旧配置常驻会话`);
    }
  });
}
// 核心启动前清理不再对应活动会话的本机 relay。活动会话留给 scheduler
// 通过 inspectInterrupted 核对，避免启动阶段和接回阶段同时操作同一进程。
if (localCli instanceof LocalStageExecutor) {
  try {
    const cleaned = await localCli.reconcileOrphans(store);
    if (cleaned > 0) console.log(`[task-center] 已清理 ${cleaned} 个本机驾驶舱孤儿会话`);
  } catch (error) {
    console.error(`[task-center] 本机驾驶舱孤儿会话扫描失败：${(error as Error).message}`);
  }
}
/** CLI 阶段：调度器指派了远端机器就交给远端执行器，否则在本机的 Docker Worker 中执行 */
const cliExecutor = remote ? new PlacedCliExecutor(localCli, remote) : localCli;
/** 核心内置步骤：交付（推送与草稿 PR）、CI / 预览核对、合并门禁、发布门禁与核验 */
const coreSteps = {
  deliver: new DeliveryExecutor({ store, workspaces, codeHost }),
  ci: new CiCheckExecutor({ store, codeHost }),
  merge: new MergeGateExecutor({ store, codeHost, diffSize: (projectId, workItemId) => workspaces.diffSize(projectId, workItemId) }),
  release: new ReleaseGateExecutor({ store, codeHost }),
};
/** 产品流程包装：为各阶段补充已批准的方案等输入，并把产品阶段的输出转成方案审核或澄清 */
const executor = new ProductFlowExecutor(store, new RoutingExecutor({ direct: new DirectStageExecutor(), cli: cliExecutor, core: coreSteps }));
if (config.agents.length === 0) console.warn('[task-center] 未配置任何 Agent，所有阶段都会停在「没有合适 Agent」');

/**
 * 与同机旧飞书进程共享的 CLI 额度（#114）：只在 Docker 执行器下启用（模拟执行器不跑真实 CLI）。
 */
const cliSlots = (config.executor === 'docker' || nativeLocal) && config.concurrency.sharedCli
  ? new SharedCliSlots({ owner: 'task-center', limit: config.concurrency.sharedCli.limit, ...(config.concurrency.sharedCli.dir ? { dir: config.concurrency.sharedCli.dir } : {}) })
  : undefined;
if (cliSlots) console.log(`[task-center] 与飞书进程共享 CLI 并发额度：上限 ${cliSlots.limit}，目录 ${cliSlots.dir}`);

let discussion: DiscussionService | undefined;
const scheduler = new TaskScheduler(store, executor, () => projectRegistry.allProjects(), {
  owner,
  agents,
  // 只有在 Worker 中运行的 CLI 引擎依赖 Docker；direct 与核心内置步骤不受影响
  // 有在线的远端机器时，本机 Docker 不可用也不妨碍 CLI 阶段（会派给远端）
  engineUnavailable: engine => nativeLocal
    ? (engine === 'core' || engine === 'claude-code' || engine === 'agy' || engine === 'codex' || engineAccounts?.catalog.has(engine)
      ? undefined
      : `本机驾驶舱尚未注册引擎：${engine}`)
    : (engine === 'direct' || engine === 'core' || remote?.anyOnline() ? undefined : dockerUnavailable),
  ...(remote ? { machines: remote } : {}),
  ...(cliSlots ? { cliSlots } : {}),
  leaseMs: config.leaseMs,
  pollIntervalMs: config.pollIntervalMs,
  globalConcurrency: config.concurrency.global,
  externalRuns: () => discussion?.activeRuns ?? [],
  maxStageAttempts: config.maxStageAttempts,
  maxRepairRounds: config.maxRepairRounds,
  ...(!nativeLocal ? { modelAccess: {
    registry: modelAccess,
    anthropicBaseUrl: `${proxyOrigin}/anthropic`,
    openaiBaseUrl: `${proxyOrigin}/openai/v1`,
    googleBaseUrl: `${proxyOrigin}/google`,
  } } : {}),
  onError: error => console.error('[task-center] 调度失败', error),
});
/** Issue 收录：增量同步、经模型代理评分、按来源授权与阈值准入；与阶段调度互不占用并发 */
const intake = new IssueIntake({
  store, codeHost, projects: config.projects, agents,
  modelAccess: { registry: modelAccess, anthropicBaseUrl: `${proxyOrigin}/anthropic`, openaiBaseUrl: `${proxyOrigin}/openai/v1` },
  onError: (projectId, error) => console.error(`[task-center] 项目 ${projectId} 的 Issue 收录失败`, error),
});
/** 清理与保留：关闭停止任务的 PR、按期删除分支与 worktree、压缩日志、每日数据库快照、驾驶舱 Worktree LRU 与 Ref 分级回收 */
const retention = new RetentionService({
  store, workspaces, codeHost, projects: () => projectRegistry.allProjectsIncludingHidden(), retention: config.retention, dataDir: config.dataDir,
  ...(localCli instanceof LocalStageExecutor ? {
    cockpitWorktrees: {
      executor: localCli,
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
/**
 * 工作项讨论区：产品经理直连模型即时回复，只读查看目标分支已提交的代码。
 * 上次停机时还在回复中的消息已随进程中断，先标为失败，由管理员重试。
 */
const interrupted = store.failPendingDiscussionReplies('核心重启，回复已中断；请重试');
if (interrupted > 0) console.warn(`[task-center] ${interrupted} 条讨论回复因上次停机中断，已标为失败`);
discussion = new DiscussionService({
  store, agents, projects: config.projects,
  stageRuns: () => scheduler.activeRuns, globalConcurrency: config.concurrency.global,
  modelAccess: { registry: modelAccess, anthropicBaseUrl: `${proxyOrigin}/anthropic`, openaiBaseUrl: `${proxyOrigin}/openai/v1` },
  openRepo: project => GitRepoReader.open(workspaces, project.id, project.workspaceDir, project.baseRef ?? 'HEAD', maskCodeSecrets, sensitiveFileLabel),
});
/** 审批规则（大厅 L7）：按项目打开的总管代办；受阻重试经调度器确认旧执行已退出 */
const policies = new PolicyEngine({ db, store, projects: config.projects, control: (id, action, input, actor) => scheduler.controlWorkItem(id, action, input, actor) });
const coordination = new CoordinationService({ db, store, agents, projects: config.projects, policies, discussion,
  modelAccess: { registry: modelAccess, anthropicBaseUrl: `${proxyOrigin}/anthropic`, openaiBaseUrl: `${proxyOrigin}/openai/v1` },
});
/** 出站通知：需要我决定、执行失败、执行用量异常、发布完成；未配置通道时不启用 */
const channel = channelRouteFromConfig(config);
if ('unavailable' in channel) console.warn(`[task-center] ${channel.unavailable}`);
const notifier = 'route' in channel ? new Notifier({
  store, route: channel.route, projects: config.projects,
  onError: error => console.error('[task-center] 通知失败', error),
}) : undefined;
const setup = new SetupService(configPath, config, codeHost, process.env, configAtStart, projectId => projectHasHistory(store, projectId), projectRegistry);
const connectionDiagnostics = new ConnectionDiagnostics({ setup, ledger, config });
const hostIdentity = new HostIdentityService({ db });
hostIdentity.ensure();
const hostKeepAwake = new HostKeepAwakeService({ db });
hostKeepAwake.restore();
const buildLivePushCandidate = (stageId: string) => {
  if (!(localCli instanceof LocalStageExecutor && nativeLocal)) return undefined;
  const stage = store.getStageTask(stageId);
  if (!stage) return undefined;
  const item = store.getWorkItem(stage.workItemId);
  if (!item || item.template !== 'session' || item.archivedAt) return undefined;
  const session = localCli.sessionSnapshotForRuntime(stage);
  const pendingApp = session.approvals.find(req => req.status === 'pending' && !req.questions?.length);
  const pendingQ = session.approvals.find(req => req.status === 'pending' && Boolean(req.questions?.length));
  const activeDelegations = !item.parentWorkItemId ? store.listActiveDelegations(item.id) : [];
  const waitingForDelegations = activeDelegations.some(d => !store.getDelegationChain(d.chainId)?.autoResumePaused);
  return extractCockpitPushCandidate({
    workItemId: item.parentWorkItemId ?? item.id,
    stageId: stage.id,
    archived: Boolean(item.archivedAt),
    attempt: stage.attempts,
    sessionState: session.state,
    waitingForDelegations,
    ...(pendingApp && !item.parentWorkItemId ? { pendingApproval: { id: pendingApp.id, tool: pendingApp.tool, detail: pendingApp.detail } } : {}),
    ...(pendingApp && item.parentWorkItemId ? {
      pendingDelegationApproval: {
        delegationId: item.id,
        approvalId: pendingApp.id,
        title: item.title,
        tool: pendingApp.tool,
        detail: pendingApp.detail,
      },
    } : {}),
    ...(pendingQ ? { pendingQuestion: { id: pendingQ.id, prompt: pendingQ.questions?.[0]?.question ?? pendingQ.detail } } : {}),
    ...(session.goal ? {
      goal: {
        status: session.goal.status,
        objective: session.goal.objective,
        statusDetail: session.goal.statusDetail,
        updatedAt: session.goal.updatedAt,
      },
    } : {}),
    roundNumber: session.rounds.at(-1)?.number,
  });
};
const pushRelay = new PushRelayService({
  db,
  hostIdentity,
  isStillActionable: event => {
    const targetStageId = event.stageId ?? store.listStageTasks(event.workItemId)[0]?.id;
    if (!targetStageId) return false;
    const latest = buildLivePushCandidate(targetStageId);
    return Boolean(latest && latest.key === event.key);
  },
});
const stopPushSubscription = localCli instanceof LocalStageExecutor && nativeLocal
  ? localCli.subscribeAnySession(stageId => {
    const candidate = buildLivePushCandidate(stageId);
    if (candidate) {
      void pushRelay.dispatchEvent(candidate).catch(() => {});
    }
  })
  : undefined;
const coreRuntime = createCoreRuntimeInspector({
  isConfigRestartRequired: () => setup.view().restartRequired,
});
const engineCoordinator = nativeLocal && engineAccounts && cliScanner && cliUpdater && localCli instanceof LocalStageExecutor
  ? new EngineLifecycleCoordinator({
    engineAccounts,
    cliScanner,
    cliUpdater,
    cliInstaller,
    modelCatalog,
    executor: localCli,
    store,
  })
  : undefined;
const server = createTaskCenterServer({
  store, tokens, projects: config.projects, projectRegistry, ledger,
  setup,
  coreRuntime,
  requestCoreRestart: reason => { void shutdown(reason); },
  connectionDiagnostics,
  controls: scheduler,
  releaseRecovery: coreSteps.release,
  discussion, coordination, policies,
  mobile: { hostIdentity, keepAwake: hostKeepAwake, pushRelay, listenPort: config.listen.port },
  syncIssues: projectId => intake.syncProject(projectId),
  corsOrigins: config.listen.corsOrigins,
  readLog: (stage, attempt) => readStageLog(config.dataDir, stage, attempt),
  engineOf: agentId => agents.get(agentId)?.engine,
  ...(localCli instanceof DockerStageExecutor || localCli instanceof LocalStageExecutor ? { liveInput: localCli } : {}),
  ...(localCli instanceof LocalStageExecutor ? { attachments: new AttachmentStore(config.dataDir) } : {}),
  ...(localCli instanceof LocalStageExecutor && nativeLocal ? { cockpit: {
    executor: localCli,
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
    ...(engineAccounts ? { engineAccounts } : {}),
    ...(cliScanner ? { cliScanner } : {}),
    ...(cliInstaller ? { cliInstaller } : {}),
    ...(cliUpdater ? { cliUpdater } : {}),
    ...(engineCoordinator ? { engineCoordinator } : {}),
    ...(authManager ? { authManager } : {}),
    ...(accountPool ? { accountPool } : {}),
    ...(config.pricing.length ? { pricing: config.pricing } : {}),
  } } : {}),
  ...(remote ? { machines: { store: machines, remote, entryUrl: workerEntryUrl(config.workerEntry!), onRevoke: id => workerEntry?.dropMachine(id) } } : {}),
}, config.listen.tls);
/** Worker 入口：远端机器的守护进程只连这个端口（D24） */
const workerEntry = remote && config.workerEntry ? createWorkerEntryServer({
  machines, remote, access: modelAccess, modelProxy: config.modelProxy, egressProxy: config.egressProxy, leaseMs: config.leaseMs,
  onError: error => console.error('[worker-entry] 请求处理失败', error),
}, config.workerEntry.tls) : undefined;
if (config.workerEntry && !remote) console.warn('[task-center] 已配置 Worker 入口，但执行器不是 docker，不接受远端机器');
const proxy = nativeLocal ? undefined : createModelProxyServer({
  config,
  ledger,
  access: modelAccess,
  env: modelEnv,
  onPause: (context, reason) => {
    console.warn(`[model-proxy] 暂停 ${context.label ?? context.stageId ?? context.projectId}：${reason}`);
    if (context.stageId) scheduler.pauseStage(context.stageId, reason, { attempt: context.attempt });
  },
  onRecorded: context => { if (usageAlerts.check(context)) console.warn(`[model-proxy] 执行用量异常：${context.label ?? context.stageId}`); },
  onUpstreamLimit: (context, reason) => {
    if (reason) console.warn(`[model-proxy] ${context.label ?? context.stageId ?? context.projectId}：${reason}`);
    if (context.stageId) scheduler.noteUpstreamLimit(context.stageId, context.attempt, reason);
  },
});
/** 依赖代理：Worker 的唯一出站通道，拒绝白名单外的域名并产生越界请求 */
const egress = nativeLocal ? undefined : createEgressProxyServer({
  store,
  access: modelAccess,
  projects: config.projects,
  onPause: (context, reason) => {
    console.warn(`[egress-proxy] 暂停 ${context.label ?? context.stageId}：${reason}`);
    if (context.stageId) scheduler.pauseStage(context.stageId, reason);
  },
});
egress?.listen(config.egressProxy.port, config.egressProxy.host, () => {
  console.log(`[task-center] 依赖代理已启动 http://${config.egressProxy.host}:${config.egressProxy.port}`);
});
proxy?.listen(config.modelProxy.port, config.modelProxy.host, () => {
  console.log(`[task-center] 模型代理已启动 ${proxyOrigin}（价格表 ${config.pricing.length} 项）`);
});

if (workerEntry && config.workerEntry) {
  workerEntry.listen(config.workerEntry.port, config.workerEntry.host, () => {
    console.log(`[task-center] Worker 入口已启动 ${workerEntryUrl(config.workerEntry!)}（机器 ${machines.list().filter(m => !m.revokedAt).length} 台）`);
  });
}
server.listen(config.listen.port, config.listen.host, () => {
  const scheme = config.listen.tls ? 'https' : 'http';
  console.log(`[task-center] 已启动 ${scheme}://${config.listen.host}:${config.listen.port}（项目 ${config.projects.length} 个，Agent ${config.agents.length} 个，全局并发 ${config.concurrency.global}，执行器 ${config.executor}）`);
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
});
if (!nativeLocal) coordination.start();
if (!nativeLocal) policies.start();
scheduler.start();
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
if (!nativeLocal) intake.start();
retention.start();
notifier?.start();
if (config.projects.some(project => project.repository?.platform === 'gitlab')) gitlabTokenAlerts.start();
/**
 * 飞书入站（D22）：开启且通知通道可用时，用专用应用的长连接接收卡片回调与群消息。
 * 只执行白名单内的人在通知群（含项目专属接收群）里的操作；名单为空时全部拒绝。连接失败不影响核心其他功能。
 */
let stopInbound: (() => void) | undefined;
const feishu = config.channels.feishu;
if (feishu?.inbound.enabled && 'route' in channel && channel.route.channel instanceof FeishuChannel) {
  const outbound = channel.route.channel;
  const chatIds = new Set(feishu.receiveIdType === 'chat_id'
    ? [feishu.receiveId, ...config.projects.flatMap(project => project.notifications?.feishuReceiveId ? [project.notifications.feishuReceiveId] : [])]
    : []);
  if (chatIds.size === 0) console.warn('[task-center] 飞书入站只接受通知群里的操作，但通知接收方不是群（receiveIdType 不是 chat_id），入站未启用');
  else {
    startFeishuInbound({
      store, appId: process.env[feishu.appIdEnv]!, appSecret: process.env[feishu.appSecretEnv]!, baseUrl: feishu.baseUrl,
      operators: feishu.inbound.operators, chatIds, cardTtlMs: feishu.inbound.cardTtlDays * 24 * 3_600_000,
      reply: (messageId, text) => outbound.replyText(messageId, text),
      // 发布任务（#105）：可选的项目与回复里「在偃师中查看」的跳转地址
      projects: config.projects.map(({ id, name }) => ({ id, name })),
      openBaseUrl: corePublicUrl(config.listen),
      log: line => console.log(line),
    }).then(stop => {
      stopInbound = stop;
      console.log(feishu.inbound.operators.length > 0
        ? `[task-center] 飞书入站已启用（操作人 ${feishu.inbound.operators.length} 个，通知群 ${chatIds.size} 个）`
        : '[task-center] 飞书入站已连接，但操作人名单为空：所有操作都会被拒绝，日志会记下发送者的 open_id');
    }, error => console.error('[task-center] 飞书入站启动失败', (error as Error).message));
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
  clearInterval(dockerTimer);
  intake.stop();
  engineCoordinator?.stop();
  authManager?.stop();
  modelCatalog?.stop();
  skillCatalog?.stop();
  await retention.stop();
  notifier?.stop();
  stopPushSubscription?.();
  pushRelay.stop();
  hostKeepAwake.stop();
  gitlabTokenAlerts.stop();
  stopInbound?.();
  server.close();
  await policies.stop();
  await coordination.stop();
  await discussion?.stop();
  await connectionDiagnostics.stop();
  server.closeAllConnections();
  proxy?.close();
  proxy?.closeAllConnections();
  egress?.close();
  egress?.closeAllConnections();
  workerEntry?.close();
  workerEntry?.closeAllConnections();
  await scheduler.stop();
  if (localCli instanceof LocalStageExecutor) localCli.dispose();
  lock.release();
  db.close();
  process.exit(0);
}
process.on('SIGINT', () => void shutdown('SIGINT'));
process.on('SIGTERM', () => void shutdown('SIGTERM'));
