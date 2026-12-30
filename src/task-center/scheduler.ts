/**
 * 阶段调度器 (Task Scheduler)
 *
 * 每轮 tick：
 * 1. 先核对中断的认领（其他实例留下的、或租约过期的），交给执行器判断重跑 / 接回 / 回填 / 待人处理；
 * 2. 再按项目轮转填补空闲槽位，同时受项目级、Agent 与全局并发上限约束（协作子会话受独立并发上限约束）；
 *    停下来等人的会话仍被认领，但不占这些名额，否则几个待验收会话就能挡住所有新会话；
 * 3. 每个运行中的阶段按租约 1/3 周期续租，续租失败（被接管）立即中止执行。
 */
import { isBlockedStage, isBlockedStatus, WorkItemControlError, type WorkItemControlAction, type WorkItemControlInput, type WorkItemControls } from './stage-control.js';
import type { AgentRegistry } from './agents.js';
import type { AgentConfig, AgentEngine, ProjectConfig } from './config.js';
import type { StageExecutor, StopReason } from './executor.js';
import type { StageTask, TaskStore } from './store.js';

export interface SchedulerOptions {
  /** 本核心实例 id，作为认领持有者写入数据库 */
  owner: string;
  /** Agent 池：每个阶段必须由一个具备对应能力、参与该项目且有空闲并发的 Agent 执行 */
  agents: AgentRegistry;
  /** 租约时长（毫秒），默认配置为 90 秒 */
  leaseMs: number;
  /** start() 后的轮询间隔（毫秒） */
  pollIntervalMs: number;
  /** 全局同时执行的阶段数上限，缺省 1 */
  globalConcurrency?: number;
  /** 全局协作子会话独立并发上限（至少为 1，防止父等子死锁的同时限制跨父会话总进程数），缺省 6 */
  maxDelegationConcurrency?: number;
  /** 单个阶段最多被认领几次；达到后中断不再重试，转为待人处理。缺省 3 */
  maxStageAttempts?: number;
  /** 引擎当前不可用的原因；可用时返回 undefined */
  engineUnavailable?: (engine: AgentEngine) => string | undefined;
  /** tick 内部异常回调（例如数据库错误），用于日志 */
  onError?: (error: unknown) => void;
}

/** 本核心正在执行的一个阶段 */
interface Run {
  /** 认领时的阶段快照 */
  stage: StageTask;
  projectId: string;
  /** 执行该阶段的 Agent */
  agent: AgentConfig;
  /** 中止执行器（停机、失去租约、被暂停时触发） */
  abort: AbortController;
  /** 执行结束（无论成败）时 resolve */
  done: Promise<void>;
  /** 被 pauseStage 暂停时的原因；设置后执行结果一律不提交，阶段转为「待人处理」 */
  pauseReason?: string;
  /** 被会话归档或删除中止：结果一律不写回，由调用方事务接管最终状态 */
  superseded?: boolean;
  /** 静默超时的原因；设置后阶段标记为失败 */
  silentReason?: string;
  /** run：全新执行；reattach：接回核心重启前就在运行的执行 */
  mode: 'run' | 'reattach';
  /** 本次（或接回后）开始执行的时间，用于总时长上限 */
  startedAt: number;
  /** 最后一次有输出的时间，用于静默超时 */
  lastActivity: number;
  /** 是否为驾驶舱协作子会话（受协作编排器自身的 3 只读 / 1 可写锁治理，不被空闲等待中的父会话槽位死锁） */
  isDelegationChild?: boolean;
  /** 执行器报告会话正停下来等人；期间不占常规并发名额 */
  idle?: boolean;
}

/** 项目未配置时间限制时的默认值（与配置默认值一致） */
const DEFAULT_SILENT_TIMEOUT_MS = 10 * 60_000;
const DEFAULT_MAX_DURATION_MS = 60 * 60_000;
const DEFAULT_MAX_DELEGATION_CONCURRENCY = 6;

/** 把毫秒格式化为便于阅读的时长 */
function formatDuration(ms: number): string {
  return ms >= 60_000 ? `${Math.round(ms / 60_000)} 分钟` : `${Math.round(ms / 1000)} 秒`;
}

/** 构造带原因的中止信号值 */
function stop(kind: StopReason['kind'], message: string): StopReason {
  return { kind, message };
}

export class TaskScheduler {
  /** 参与调度的项目读取器（支持运行时热增删项目，顺序即轮转顺序） */
  private readonly getProjects: () => readonly ProjectConfig[];
  /** 本核心正在执行的阶段：stageId → Run */
  private readonly runs = new Map<string, Run>();
  /** 正在核对中的中断认领，防止两轮 tick 重复核对同一阶段 */
  private readonly recovering = new Set<string>();
  private readonly controls = new Set<string>();
  /** 阶段 id → 最近一次重试 / 停止时没能确认旧执行退出的原因，确认成功后清除 */
  private readonly exitUnconfirmed = new Map<string, string>();
  /** 下一轮从哪个项目开始找就绪阶段（轮转指针） */
  private nextProject = 0;
  private timer?: NodeJS.Timeout;
  /** stop() 后为 true：不再认领新阶段，被中止的执行也不写失败 */
  private stopping = false;
  private nudgePending = false;

  constructor(
    private readonly store: TaskStore,
    private readonly executor: StageExecutor,
    projects: ProjectConfig[] | (() => readonly ProjectConfig[]),
    private readonly options: SchedulerOptions,
  ) {
    this.getProjects = typeof projects === 'function' ? projects : () => projects;
  }

  /** 当前运行中的阶段及所属项目（供测试与观测） */
  get running(): ReadonlyArray<{ stageId: string; projectId: string }> {
    return [...this.runs.values()].map(run => ({ stageId: run.stage.id, projectId: run.projectId }));
  }

  /** 正占用常规并发名额的执行：不含协作子会话（另有上限）和停下来等人的会话 */
  get activeRuns(): ReadonlyArray<{ projectId: string; agentId: string }> {
    return [...this.runs.values()]
      .filter(run => !run.isDelegationChild && !run.idle)
      .map(run => ({ projectId: run.projectId, agentId: run.agent.id }));
  }

  pauseStage(stageId: string, reason: string, details?: { attempt?: number }): boolean {
    const run = this.runs.get(stageId);
    if (run && details?.attempt !== undefined && details.attempt !== run.stage.attempts) return false;
    if (!run || run.pauseReason) return Boolean(run);
    run.pauseReason = reason;
    run.abort.abort(stop('paused', reason));
    return true;
  }

  /** 核心返回可执行动作；界面不自行推断授权。 */
  workItemControls(workItemId: string): WorkItemControls | undefined {
    const item = this.store.getWorkItem(workItemId);
    const stage = this.store.listStageTasks(workItemId).find(s => s.status !== 'completed');
    if (!item || item.stoppedAt || !stage || !isBlockedStatus(item.status) || !isBlockedStage(stage)) return undefined;
    const busy = this.controls.has(workItemId) || this.runs.has(stage.id) || this.recovering.has(stage.id);
    const reason = busy ? '旧执行正在退出或核对，请稍后重试' : this.retryReason(stage);
    const unconfirmed = this.exitUnconfirmed.get(stage.id);
    const project = this.getProjects().find(p => p.id === item.projectId);
    const agents = project ? this.options.agents.eligible(stage.capability, project.id).map(agent => {
      const unavailable = this.agentRetryReason(agent);
      return {
        id: agent.id,
        role: agent.role,
        engine: agent.engine,
        provider: agent.provider,
        model: agent.model,
        ...(agent.connectionId ? { connectionId: agent.connectionId } : {}),
        ...(unavailable ? { reason: unavailable } : {}),
      };
    }) : [];
    return {
      stageId: stage.id,
      attempt: stage.attempts,
      retry: !reason,
      stop: !busy,
      agents,
      ...(reason ? { reason } : {}),
      ...(unconfirmed ? { exitUnconfirmed: unconfirmed } : {}),
    };
  }

  /** 校验发布时的指定：每个能力的 Agent 都须具备该能力并参与此项目；返回首个问题 */
  requestedAgentsReason(projectId: string, requested: Record<string, string>): string | undefined {
    for (const [capability, agentId] of Object.entries(requested)) {
      if (!this.options.agents.eligible(capability, projectId).some(agent => agent.id === agentId && agent.engine !== 'core'))
        return `Agent ${agentId} 不能执行「${capability}」阶段，或不参与项目 ${projectId}`;
    }
    return undefined;
  }

  private agentRetryReason(agent: AgentConfig): string | undefined {
    return this.options.agents.connectionUnavailable(agent) ?? this.options.engineUnavailable?.(agent.engine);
  }

  private retryReason(stage: StageTask, agentId?: string): string | undefined {
    const reason = this.store.retryBlockReason(stage);
    if (reason) return reason;
    const item = this.store.getWorkItem(stage.workItemId)!;
    const project = this.getProjects().find(p => p.id === item.projectId);
    if (!project) return '项目已不在核心配置中';
    if (agentId) {
      const agent = this.options.agents.eligible(stage.capability, project.id).find(candidate => candidate.id === agentId);
      if (!agent) return `Agent ${agentId} 不具备该阶段能力或不参与此项目`;
      return this.agentRetryReason(agent);
    }
    const pick = this.options.agents.pick(stage.capability, project.id, new Map(), this.options.engineUnavailable);
    return pick.kind === 'none' ? pick.reason : undefined;
  }

  async controlWorkItem(workItemId: string, action: WorkItemControlAction, input: WorkItemControlInput, actor: string): Promise<void> {
    if (action === 'stop' && input.agentId) throw new WorkItemControlError(400, '停止任务不能指定重试 Agent');
    if (this.stopping || this.controls.has(workItemId)) throw new WorkItemControlError(409, '正在处理该任务，请稍后刷新');
    this.controls.add(workItemId);
    let shouldFill = false;
    try {
      const stage = this.store.blockedStage(workItemId, input);
      if (this.runs.has(stage.id) || this.recovering.has(stage.id)) throw new WorkItemControlError(409, '旧执行正在退出或核对，请稍后重试');
      const item = this.store.getWorkItem(workItemId);
      if (action === 'resume' && input.agentId && input.agentId !== stage.agentId) {
        throw new WorkItemControlError(400, '接着会话只能沿用原来的 Agent');
      }
      const retryAgent = action === 'resume'
        ? stage.agentId
        : input.agentId ?? (item?.template === 'session' ? (stage.agentId ?? item.requestedAgents?.[stage.capability]) : undefined);
      if (action !== 'stop') {
        const reason = this.retryReason(stage, retryAgent);
        if (reason) throw new WorkItemControlError(409, reason);
      }
      try {
        await this.executor.ensureStopped?.(stage, stage.agentId ? this.options.agents.get(stage.agentId) : undefined);
        this.exitUnconfirmed.delete(stage.id);
      } catch (error) {
        this.exitUnconfirmed.set(stage.id, (error as Error).message);
        throw new WorkItemControlError(409, `旧执行未确认退出：${(error as Error).message}`);
      }
      if (this.stopping) throw new WorkItemControlError(409, '核心正在停止，请稍后重试');
      if (action !== 'stop') {
        const reason = this.retryReason(stage, retryAgent);
        if (reason) throw new WorkItemControlError(409, reason);
      }
      const agent = input.agentId ? this.options.agents.get(input.agentId) : undefined;
      const route = agent ? { engine: agent.engine, provider: agent.provider, model: agent.model, ...(agent.connectionId ? { connectionId: agent.connectionId } : {}) } : undefined;
      this.store.controlWorkItem(workItemId, action, input, actor, route);
      shouldFill = action === 'resume' || action === 'retry';
    } finally { this.controls.delete(workItemId); }
    // 立即补位让唤醒 / 重试不用等下一轮轮询；调度器还没 start() 时不擅自认领执行
    if (shouldFill && this.timer !== undefined && !this.stopping) this.fill();
  }

  /**
   * 独占执行驾驶舱会话的归档 / 删除：阻止并发认领，必要时先中止正在进行的尝试并等它退出，再执行写操作。
   */
  async runExclusiveSessionAction<T>(
    workItemId: string,
    stageId: string | undefined,
    stopActive: boolean,
    reason: string,
    work: (helpers: { stopActiveRun: (stopReason?: string) => Promise<void> }) => Promise<T> | T,
  ): Promise<T> {
    if (this.stopping || this.controls.has(workItemId)) throw new WorkItemControlError(409, '正在处理该会话，请稍后重试');
    this.controls.add(workItemId);
    try {
      if (stageId && this.recovering.has(stageId)) throw new WorkItemControlError(409, '会话正在恢复核对，请稍后重试');
      const stopActiveRun = async (stopReason = reason): Promise<void> => {
        if (!stageId) return;
        const run = this.runs.get(stageId);
        if (run) {
          run.superseded = true;
          run.abort.abort(stop('paused', stopReason));
          await run.done;
        }
      };
      if (stopActive) {
        await stopActiveRun(reason);
      }
      if (this.stopping) throw new WorkItemControlError(409, '核心正在停止，请稍后重试');
      return await work({ stopActiveRun });
    } finally {
      this.controls.delete(workItemId);
    }
  }

  /** 立即执行一轮，然后按 pollIntervalMs 周期执行 */
  start(): void {
    this.stopping = false;
    void this.tick();
    this.timer = setInterval(() => void this.tick(), this.options.pollIntervalMs);
  }

  /** 合并微任务立即唤醒一次调度，避免新建协作子会话等待 pollIntervalMs 轮询周期 */
  nudge(): void {
    if (this.stopping || this.nudgePending) return;
    this.nudgePending = true;
    queueMicrotask(() => {
      this.nudgePending = false;
      if (!this.stopping) void this.tick();
    });
  }

  /** 停止调度并中止全部执行；认领保留在数据库，由下一个核心核对 */
  async stop(): Promise<void> {
    this.stopping = true;
    clearInterval(this.timer);
    for (const run of this.runs.values()) run.abort.abort(stop('shutdown', '核心停机'));
    await Promise.all([...this.runs.values()].map(run => run.done));
  }

  /** 核对中断认领，再填补空闲槽位。只等核对完成就返回，不等阶段执行结束 */
  async tick(): Promise<void> {
    if (this.stopping) return;
    try {
      await this.recoverInterrupted();
      this.fill();
    } catch (error) {
      this.options.onError?.(error);
    }
  }

  /** 反复 tick，直到没有运行中的阶段、也没有可认领的阶段；用于测试与一次性排空 */
  async runUntilIdle(): Promise<void> {
    for (;;) {
      await this.tick();
      if (this.runs.size === 0) return;
      await Promise.race([...this.runs.values()].map(run => run.done));
    }
  }

  /** 按项目轮转填补全局空位，避免一个项目的积压占满所有槽位 */
  private fill(): void {
    while (!this.stopping) {
      if (!this.localSlotFree() && !this.hasReadyDelegationChild()) return;
      const claimed = this.claimFromNextProject();
      if (!claimed) return;
      this.launch(claimed.stage, claimed.agent, 'run');
    }
  }

  /** 当前正在执行的协作子会话总数 */
  private runningDelegationChildren(): number {
    let count = 0;
    for (const run of this.runs.values()) if (run.isDelegationChild) count++;
    return count;
  }

  private delegationConcurrencyLimit(): number {
    return Math.max(1, this.options.maxDelegationConcurrency ?? DEFAULT_MAX_DELEGATION_CONCURRENCY);
  }

  private hasReadyDelegationChild(): boolean {
    const limit = this.delegationConcurrencyLimit();
    const atCap = this.runningDelegationChildren() >= limit;
    for (const project of this.getProjects()) {
      for (const ready of this.store.listReadyStages(project.id)) {
        if (this.controls.has(ready.workItemId)) continue;
        if (this.store.getWorkItem(ready.workItemId)?.parentWorkItemId) {
          if (atCap) {
            this.store.setWaitingReason(ready.id, `等待协作子任务并发额度空闲（上限 ${limit}）`);
            continue;
          }
          return true;
        }
      }
    }
    return false;
  }

  /** 本机还有没有空位 */
  private localSlotFree(): boolean {
    return this.activeRuns.length < (this.options.globalConcurrency ?? 1);
  }

  private claimFromNextProject(): { stage: StageTask; agent: AgentConfig } | undefined {
    const { owner, leaseMs, agents } = this.options;
    const agentLoad = this.agentLoad();
    const projects = this.getProjects();
    if (projects.length === 0) return undefined;
    for (let offset = 0; offset < projects.length; offset++) {
      const index = (this.nextProject + offset) % projects.length;
      const project = projects[index];
      const readyStages = this.store.listReadyStages(project.id);
      if (readyStages.length === 0) continue;
      const projectAtCapacity = this.runningIn(project.id) >= project.maxConcurrency || !this.localSlotFree();
      const delegationLimit = this.delegationConcurrencyLimit();
      const delegationAtCapacity = this.runningDelegationChildren() >= delegationLimit;
      for (const ready of readyStages) {
        if (this.controls.has(ready.workItemId)) continue;
        const readyItem = this.store.getWorkItem(ready.workItemId);
        const isDelegationChild = Boolean(readyItem?.parentWorkItemId);
        if (!isDelegationChild && projectAtCapacity) continue;
        if (isDelegationChild && delegationAtCapacity) {
          this.store.setWaitingReason(ready.id, `等待协作子任务并发额度空闲（上限 ${delegationLimit}）`);
          continue;
        }
        // A released lease is not permission to change engines. Only child delegations are bounded by parent allowedAgentIds.
        const parentPolicy = readyItem?.parentWorkItemId
          ? this.store.getWorkItem(readyItem.parentWorkItemId)?.collaboration : undefined;
        const requested = readyItem?.requestedAgents?.[ready.capability];
        const parentAllowed = parentPolicy?.allowedAgentIds;
        const retry = ready.retryAgentId;
        // claimStage requires the recorded retry agent; only child sessions are bounded by parentAllowed.
        if (retry && parentAllowed && !parentAllowed.includes(retry)) {
          this.store.setWaitingReason(ready.id, '指定重试 Agent 不在允许范围内');
          continue;
        }
        const pinned = readyItem?.collaboration?.allowedAgentIds !== undefined || parentAllowed !== undefined;
        const chosenId = retry ?? (pinned || ready.attempts === 0 ? requested : undefined);
        if (parentAllowed && (!chosenId || !parentAllowed.includes(chosenId))) {
          this.store.setWaitingReason(ready.id, '指定协作 Agent 不在允许范围内');
          continue;
        }
        const chosen = chosenId ? agents.eligible(ready.capability, project.id).find(agent => agent.id === chosenId) : undefined;
        if (chosenId && !chosen) {
          this.store.setWaitingReason(ready.id, `指定 Agent ${chosenId} 不可用或不再具备阶段资格`);
          continue;
        }
        if (chosen) {
          const reason = this.agentRetryReason(chosen);
          if (reason) { this.store.setWaitingReason(ready.id, reason); continue; }
          if (!isDelegationChild && (agentLoad.get(chosen.id) ?? 0) >= chosen.maxConcurrency) {
            this.store.setWaitingReason(ready.id, `等待指定 Agent ${chosen.id} 空闲`);
            continue;
          }
          const stage = this.store.claimStage(
            ready.id,
            owner,
            leaseMs,
            chosen.id,
            { engine: chosen.engine, provider: chosen.provider, model: chosen.model, ...(chosen.connectionId ? { connectionId: chosen.connectionId } : {}) },
          );
          if (stage) { this.nextProject = index + 1; return { stage, agent: chosen }; }
          continue;
        }
        const pick = agents.pick(ready.capability, project.id, isDelegationChild ? new Map() : agentLoad, this.options.engineUnavailable);
        if (pick.kind === 'none') {
          this.store.setWaitingReason(ready.id, pick.reason);
          continue;
        }
        if (pick.kind === 'busy') continue;
        const stage = this.store.claimStage(ready.id, owner, leaseMs, pick.agent.id);
        if (stage) {
          this.nextProject = index + 1;
          return { stage, agent: pick.agent };
        }
      }
    }
    return undefined;
  }

  /** 每个 Agent 当前在本核心上占用的并发名额 */
  private agentLoad(): Map<string, number> {
    const load = new Map<string, number>();
    for (const run of this.activeRuns) load.set(run.agentId, (load.get(run.agentId) ?? 0) + 1);
    return load;
  }

  /** 某项目在本核心上占用的常规并发名额 */
  private runningIn(projectId: string): number {
    return this.activeRuns.filter(run => run.projectId === projectId).length;
  }

  /** 会话停下来等人时让出名额并立即补位；重新开始干活时直接计回，不排队，因此可能短暂超过上限 */
  private setIdle(run: Run, idle: boolean): void {
    if (Boolean(run.idle) === idle) return;
    run.idle = idle;
    if (idle && !run.isDelegationChild && this.timer !== undefined) this.nudge();
  }

  /** 登记并异步启动一次执行；结束后移出 runs 并立即尝试补位 */
  private launch(stage: StageTask, agent: AgentConfig, mode: Run['mode']): void {
    const workItem = this.store.getWorkItem(stage.workItemId)!;
    const isDelegationChild = Boolean(workItem.parentWorkItemId);
    const abort = new AbortController();
    const now = Date.now();
    const run: Run = {
      stage,
      projectId: workItem.projectId,
      agent,
      abort,
      done: Promise.resolve(),
      mode,
      startedAt: now,
      lastActivity: now,
      ...(isDelegationChild ? { isDelegationChild: true } : {}),
    };
    this.runs.set(stage.id, run);
    run.done = this.execute(run).finally(() => {
      this.runs.delete(stage.id);
      if (!this.stopping) this.fill();
    });
  }

  private async execute(run: Run): Promise<void> {
    const { stage, abort, agent } = run;
    const { owner, leaseMs } = this.options;
    const workItem = this.store.getWorkItem(stage.workItemId)!;
    const project = this.getProjects().find(candidate => candidate.id === workItem.projectId);
    if (!project) {
      this.store.failStage(stage, owner, `项目未配置: ${workItem.projectId}`);
      return;
    }

    const silentTimeoutMs = project.limits?.silentTimeoutMs ?? DEFAULT_SILENT_TIMEOUT_MS;
    const maxDurationMs = project.limits?.maxDurationMs ?? DEFAULT_MAX_DURATION_MS;
    let leaseLost = false;
    let lastRenew = Date.now();
    let lastTick = lastRenew;
    const watchdog = setInterval(() => {
      const now = Date.now();
      if (this.store.getStageTask(stage.id)?.takeover) {
        run.lastActivity = now;
        run.startedAt += now - lastTick;
      }
      lastTick = now;
      if (now - run.lastActivity > silentTimeoutMs) {
        run.silentReason = `静默超时：连续 ${formatDuration(silentTimeoutMs)} 没有任何输出，已中止`;
        abort.abort(stop('silent', run.silentReason));
        return;
      }
      if (now - run.startedAt > maxDurationMs) {
        this.pauseStage(stage.id, `达到单次执行时长上限 ${formatDuration(maxDurationMs)}，已暂停`);
        return;
      }
      if (now - lastRenew < leaseMs / 3) return;
      lastRenew = now;
      if (!this.store.renewLease(stage.id, owner, leaseMs)) {
        leaseLost = true;
        abort.abort(stop('lease-lost', '认领已被其他核心接管'));
      }
    }, Math.max(1, Math.floor(Math.min(leaseMs / 3, silentTimeoutMs / 4, maxDurationMs / 4))));

    const execution = {
      workItem,
      stage,
      project,
      agent,
      signal: abort.signal,
      onActivity: () => { run.lastActivity = Date.now(); },
      onIdleChange: (idle: boolean) => this.setIdle(run, idle),
    };
    try {
      const { output, needsAttention, interrupted, switchTo } = run.mode === 'reattach'
        ? await this.executor.reattach!(execution)
        : await this.executor.run(execution);
      if (run.superseded) return;
      if (run.pauseReason) this.store.markNeedsAttention(stage, owner, run.pauseReason);
      else if (interrupted && !leaseLost) this.retryInterrupted(stage, owner, interrupted);
      else if (switchTo && !leaseLost) {
        const reason = this.retryReason(stage, switchTo.agentId);
        if (reason) this.store.markNeedsAttention(stage, owner, `没能交接给 ${switchTo.agentId}：${reason}`);
        else this.store.switchSessionAgent(stage, owner, switchTo);
      } else if (needsAttention) this.store.markNeedsAttention(stage, owner, needsAttention);
      else if (run.silentReason) this.store.failStage(stage, owner, run.silentReason);
      else if (!leaseLost) this.store.completeStage(stage, owner, output);
    } catch (error) {
      if (run.superseded) {
        // 会话归档或删除已接管最终状态
      } else if (run.pauseReason) {
        this.store.markNeedsAttention(stage, owner, run.pauseReason);
      } else if (run.silentReason) {
        this.store.failStage(stage, owner, run.silentReason);
      } else if (!leaseLost && !this.stopping) {
        this.store.failStage(stage, owner, error instanceof Error ? error.message : String(error));
      }
    } finally {
      clearInterval(watchdog);
    }
  }

  private retryInterrupted(stage: StageTask, owner: string, reason: string): void {
    const maxAttempts = this.options.maxStageAttempts ?? 3;
    const interruptions = stage.attempts - (stage.retryBase ?? 0);
    if (interruptions >= maxAttempts) {
      this.store.markNeedsAttention(stage, owner, `${reason}；已中断 ${interruptions} 次${stage.retryBase ? '（自上次手动重试起）' : ''}，超过自动重试上限 ${maxAttempts}`);
    } else {
      this.store.releaseStage(stage, owner);
    }
  }

  private async recoverInterrupted(): Promise<void> {
    const maxAttempts = this.options.maxStageAttempts ?? 3;
    const interrupted = this.store.listInterruptedClaims(this.options.owner)
      .filter(stage => !this.runs.has(stage.id) && !this.recovering.has(stage.id));

    for (const stage of interrupted) {
      const previousOwner = stage.owner!;
      this.recovering.add(stage.id);
      try {
        const interruptions = stage.attempts - (stage.retryBase ?? 0);
        const workItem = this.store.getWorkItem(stage.workItemId)!;
        const project = this.getProjects().find(candidate => candidate.id === workItem.projectId);
        if (!project) {
          this.store.markNeedsAttention(stage, previousOwner, `项目未配置: ${workItem.projectId}`);
          continue;
        }
        const lastAgent = stage.agentId ? this.options.agents.get(stage.agentId) : undefined;
        const verdict = await this.executor.inspectInterrupted(stage, project, lastAgent);
        if (verdict.kind === 'restart') {
          if (interruptions >= maxAttempts) {
            const since = stage.retryBase ? '（自上次手动重试起）' : '';
            this.store.markNeedsAttention(stage, previousOwner, `已中断 ${interruptions} 次${since}，超过自动重试上限 ${maxAttempts}`);
            continue;
          }
          this.store.releaseStage(stage, previousOwner);
        } else if (verdict.kind === 'reattach') {
          if (!lastAgent || !this.executor.reattach) {
            this.store.markNeedsAttention(stage, previousOwner, '执行仍在进行，但无法接回（Agent 已从配置移除或执行器不支持接回）');
            continue;
          }
          const taken = this.store.transferClaim(stage.id, previousOwner, this.options.owner, this.options.leaseMs);
          if (taken) this.launch(taken, lastAgent, 'reattach');
        } else if (verdict.kind === 'completed') {
          this.store.completeStage(stage, previousOwner, verdict.output);
        } else if (verdict.kind === 'failed') {
          this.store.failStage(stage, previousOwner, verdict.error);
        } else {
          this.store.markNeedsAttention(stage, previousOwner, verdict.reason);
        }
      } finally {
        this.recovering.delete(stage.id);
      }
    }
  }
}
