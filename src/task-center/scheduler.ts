/**
 * 阶段调度器 (Task Scheduler)
 *
 * 每轮 tick：
 * 1. 先核对中断的认领（其他实例留下的、或租约过期的），交给执行器判断重跑 / 回填 / 待人处理；
 * 2. 再按项目轮转填补空闲槽位，同时受项目级与全局并发上限约束；
 * 3. 每个运行中的阶段按租约 1/3 周期续租，续租失败（被接管）立即中止执行。
 */
import { isDeepStrictEqual } from 'node:util';
import { isBlockedStage, isBlockedStatus, WorkItemControlError, type WorkItemControlAction, type WorkItemControlInput, type WorkItemControls } from './work-item-control.js';
import type { AgentRegistry } from './agents.js';
import type { BudgetEstimate } from './budget.js';
import type { AgentConfig, AgentEngine, ModelRoute, ProjectConfig } from './config.js';
import type { ModelAccess, StageExecutor, StopReason } from './executor.js';
import type { ModelAccessRegistry } from './model-proxy.js';
import type { RecordedBudgetEstimate, RetryBudgetEstimate, StageTask, TaskStore } from './store.js';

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
  /** 其他占用同一并发额度的执行（例如产品讨论回复）。 */
  externalRuns?: () => ReadonlyArray<{ projectId: string; agentId: string }>;
  /** 单个阶段最多被认领几次；达到后中断不再重试，转为待人处理。缺省 3 */
  maxStageAttempts?: number;
  /** 测试 / CI 失败后自动退回研发的上限（按工作项累计），缺省 2 */
  maxRepairRounds?: number;
  /** 配置后，每次执行尝试都会签发专属的模型代理令牌，并通过环境变量交给 CLI */
  modelAccess?: {
    registry: ModelAccessRegistry;
    /** 代理的 Anthropic 入口，例如 http://127.0.0.1:7421/anthropic */
    anthropicBaseUrl: string;
    /** 代理的 OpenAI 入口，例如 http://127.0.0.1:7421/openai/v1 */
    openaiBaseUrl: string;
  };
  /**
   * 引擎当前不可用的原因；例如没有 Docker 时 CLI 引擎不可用，相应阶段停在就绪并展示原因，绝不退回宿主机执行。
   * 可用时返回 undefined。
   */
  engineUnavailable?: (engine: AgentEngine) => string | undefined;
  /** tick 内部异常回调（例如数据库错误），用于日志 */
  onError?: (error: unknown) => void;
  /**
   * Agent 当前能否调用模型的快速检查（厂商封禁、预算）。手动重试据此判断资格，正常调度据此优先挑可用厂商的 Agent；
   * 最终准入仍由模型代理执行。
   */
  retryBlockedReason?: (project: ProjectConfig, agent: AgentConfig, estimate?: { micros: number; approximate?: boolean }) => string | undefined;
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
  /** 本次暂停对应的预算拒绝预估，与暂停原因一同持久化 */
  pauseEstimate?: RecordedBudgetEstimate;
  /**
   * 订阅上游最近一次返回 429 的原因（D20）；之后有成功响应即清除。
   * 执行结束时仍存在，说明 CLI 重试后没有恢复：阶段转为待人处理，不自动重试。
   */
  upstreamLimitReason?: string;
  /** 静默超时的原因；设置后阶段标记为失败 */
  silentReason?: string;
  /** run：全新执行；reattach：接回核心重启前就在运行的执行 */
  mode: 'run' | 'reattach';
  /** 本次（或接回后）开始执行的时间，用于总时长上限 */
  startedAt: number;
  /** 最后一次有输出的时间，用于静默超时 */
  lastActivity: number;
}

/** 项目未配置时间限制时的默认值（与配置默认值一致） */
const DEFAULT_SILENT_TIMEOUT_MS = 10 * 60_000;
const DEFAULT_MAX_DURATION_MS = 60 * 60_000;

/** 把毫秒格式化为便于阅读的时长 */
function formatDuration(ms: number): string {
  return ms >= 60_000 ? `${Math.round(ms / 60_000)} 分钟` : `${Math.round(ms / 1000)} 秒`;
}

/** 构造带原因的中止信号值 */
function stop(kind: StopReason['kind'], message: string): StopReason {
  return { kind, message };
}

export class TaskScheduler {
  /** 参与调度的项目，顺序即轮转顺序 */
  private readonly projects: ProjectConfig[];
  /** 本核心正在执行的阶段：stageId → Run */
  private readonly runs = new Map<string, Run>();
  /** 正在核对中的中断认领，防止两轮 tick 重复核对同一阶段 */
  private readonly recovering = new Set<string>();
  private readonly controls = new Set<string>();
  /** 阶段 id → 最近一次重试 / 停止时没能确认旧 Worker 退出的原因，确认成功后清除 */
  private readonly exitUnconfirmed = new Map<string, string>();
  /** 下一轮从哪个项目开始找就绪阶段（轮转指针） */
  private nextProject = 0;
  private timer?: NodeJS.Timeout;
  /** stop() 后为 true：不再认领新阶段，被中止的执行也不写失败 */
  private stopping = false;

  constructor(
    private readonly store: TaskStore,
    private readonly executor: StageExecutor,
    projects: ProjectConfig[],
    private readonly options: SchedulerOptions,
  ) {
    this.projects = projects;
  }

  /** 当前运行中的阶段及所属项目（供测试与观测） */
  get running(): ReadonlyArray<{ stageId: string; projectId: string }> {
    return [...this.runs.values()].map(run => ({ stageId: run.stage.id, projectId: run.projectId }));
  }

  /** 当前阶段使用的并发槽位，供讨论回复共用。 */
  get activeRuns(): ReadonlyArray<{ projectId: string; agentId: string }> {
    return [...this.runs.values()].map(run => ({ projectId: run.projectId, agentId: run.agent.id }));
  }

  /**
   * 暂停一个正在执行的阶段（例如模型代理发现预算耗尽）：中止 CLI，阶段与工作项转为「待人处理」并记录原因。
   * @returns 该阶段是否正由本核心执行
   */
  /** 记录或清除订阅上游的 429；只影响同一次尝试，不中止执行，让 CLI 自己的重试继续 */
  noteUpstreamLimit(stageId: string, attempt: number | undefined, reason: string | undefined): void {
    const run = this.runs.get(stageId);
    if (!run || (attempt !== undefined && attempt !== run.stage.attempts)) return;
    run.upstreamLimitReason = reason;
  }

  pauseStage(stageId: string, reason: string, details?: { attempt?: number; estimate?: BudgetEstimate; connection?: ModelRoute }): boolean {
    const run = this.runs.get(stageId);
    if (run && details?.attempt !== undefined && details.attempt !== run.stage.attempts) return false;
    if (!run || run.pauseReason) return Boolean(run);
    run.pauseReason = reason;
    if (details?.estimate) run.pauseEstimate = {
      ...details.estimate, agentId: run.agent.id, agentProvider: run.agent.provider, agentModel: run.agent.model, agentEngine: run.agent.engine,
      ...(details.connection ? { agentConnection: details.connection } : {}),
    };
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
    const project = this.projects.find(p => p.id === item.projectId);
    const agents = project ? this.options.agents.eligible(stage.capability, project.id).map(agent => {
      const unavailable = this.agentRetryReason(stage, project, agent);
      return { id: agent.id, role: agent.role, engine: agent.engine, provider: agent.provider, model: agent.model,
        ...(agent.connectionId ? { connectionId: agent.connectionId } : {}), ...(unavailable ? { reason: unavailable } : {}) };
    }) : [];
    return {
      stageId: stage.id, attempt: stage.attempts, retry: !reason, stop: !busy,
      agents,
      ...(reason ? { reason } : {}), ...(unconfirmed ? { exitUnconfirmed: unconfirmed } : {}),
    };
  }

  private agentRetryReason(stage: StageTask, project: ProjectConfig, agent: AgentConfig): string | undefined {
    return this.options.agents.connectionUnavailable(agent) ?? this.options.agents.projectUnavailable(agent, project.id) ?? this.options.engineUnavailable?.(agent.engine)
      ?? this.checkFor(project, this.store.retryBudgetEstimate(stage))(agent);
  }

  private retryReason(stage: StageTask, agentId?: string): string | undefined {
    const reason = this.store.retryBlockReason(stage);
    if (reason) return reason;
    const item = this.store.getWorkItem(stage.workItemId)!;
    const project = this.projects.find(p => p.id === item.projectId);
    if (!project) return '项目已不在核心配置中';
    if (agentId) {
      const agent = this.options.agents.eligible(stage.capability, project.id).find(item => item.id === agentId);
      if (!agent) return `Agent ${agentId} 不具备该阶段能力或不参与此项目`;
      return this.agentRetryReason(stage, project, agent);
    }
    // 检查资格而非当前并发；繁忙的合格 Agent 可以正常排队。任意一个合格 Agent 可用即可重试，都不可用时给出挑中者的原因
    const check = this.checkFor(project, this.store.retryBudgetEstimate(stage));
    const pick = this.options.agents.pick(stage.capability, project.id, new Map(), this.options.engineUnavailable, agent => !check(agent));
    if (pick.kind === 'none') return pick.reason;
    if (pick.kind === 'picked') return check(pick.agent);
    return undefined;
  }

  /** 预估只约束产生该请求且配置未变的 Agent；旧版只有 Agent id。 */
  private checkFor(project: ProjectConfig, estimate?: RetryBudgetEstimate): (agent: AgentConfig) => string | undefined {
    const check = this.options.retryBlockedReason;
    return agent => {
      const matches = estimate && ('legacyAgentId' in estimate
        ? estimate.legacyAgentId === agent.id
        : estimate.agentId === agent.id && estimate.agentProvider === agent.provider && estimate.agentModel === agent.model && estimate.agentEngine === agent.engine
          && isDeepStrictEqual(estimate.agentConnection, this.options.agents.connectionFor(agent)));
      return check?.(project, agent, matches ? { micros: estimate.micros, approximate: 'approximate' in estimate } : undefined);
    };
  }

  async controlWorkItem(workItemId: string, action: WorkItemControlAction, input: WorkItemControlInput, actor: string): Promise<void> {
    if (action === 'stop' && input.agentId) throw new WorkItemControlError(400, '停止任务不能指定重试 Agent');
    if (this.stopping || this.controls.has(workItemId)) throw new WorkItemControlError(409, '正在处理该任务，请稍后刷新');
    this.controls.add(workItemId);
    try {
      const stage = this.store.blockedStage(workItemId, input);
      if (this.runs.has(stage.id) || this.recovering.has(stage.id)) throw new WorkItemControlError(409, '旧执行正在退出或核对，请稍后重试');
      if (action === 'retry') {
        const reason = this.retryReason(stage, input.agentId);
        if (reason) throw new WorkItemControlError(409, reason);
      }
      try {
        await this.executor.ensureStopped?.(stage, stage.agentId ? this.options.agents.get(stage.agentId) : undefined);
        this.exitUnconfirmed.delete(stage.id);
      } catch (error) {
        this.exitUnconfirmed.set(stage.id, (error as Error).message);
        throw new WorkItemControlError(409, `旧执行未确认退出：${(error as Error).message}；恢复 Docker 后再操作`);
      }
      // 等待容器期间审批或预算可能变化，提交前再校验；事务内再次核对阶段/尝试。
      if (this.stopping) throw new WorkItemControlError(409, '核心正在停止，请稍后重试');
      if (action === 'retry') {
        const reason = this.retryReason(stage, input.agentId);
        if (reason) throw new WorkItemControlError(409, reason);
      }
      const agent = input.agentId ? this.options.agents.get(input.agentId) : undefined;
      const route = agent ? { engine: agent.engine, provider: agent.provider, model: agent.model, ...(agent.connectionId ? { connectionId: agent.connectionId } : {}) } : undefined;
      this.store.controlWorkItem(workItemId, action, input, actor, route);
    } finally { this.controls.delete(workItemId); }
  }

  /** 立即执行一轮，然后按 pollIntervalMs 周期执行 */
  start(): void {
    this.stopping = false;
    void this.tick();
    this.timer = setInterval(() => void this.tick(), this.options.pollIntervalMs);
  }

  /** 停止调度并中止全部执行；认领保留在数据库，由下一个核心核对 */
  async stop(): Promise<void> {
    this.stopping = true;
    clearInterval(this.timer);
    // 停机原因让执行器「脱离」而不是终止：容器继续运行，由下一个核心接回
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
    const global = this.options.globalConcurrency ?? 1;
    while (!this.stopping && this.runs.size + (this.options.externalRuns?.().length ?? 0) < global) {
      const claimed = this.claimFromNextProject();
      if (!claimed) return;
      this.launch(claimed.stage, claimed.agent, 'run');
    }
  }

  /**
   * 从轮转指针开始逐个项目尝试认领；跳过已达项目并发上限的项目，认领成功后指针移到下一个项目。
   * 项目内按就绪顺序为每个阶段挑 Agent：
   * - 没有合格 Agent → 把原因写到阶段上（看板可见），继续看下一个阶段；
   * - 合格 Agent 都忙 → 跳过，等待空闲。
   */
  private claimFromNextProject(): { stage: StageTask; agent: AgentConfig } | undefined {
    const { owner, leaseMs, agents } = this.options;
    const agentLoad = this.agentLoad();
    for (let offset = 0; offset < this.projects.length; offset++) {
      const index = (this.nextProject + offset) % this.projects.length;
      const project = this.projects[index];
      this.store.refreshDependencyWaits(project.id);
      if (this.runningIn(project.id) >= project.maxConcurrency) continue;
      for (const ready of this.store.listReadyStages(project.id)) {
        if (this.controls.has(ready.workItemId)) continue;
        const dependency = this.store.dependencyReason(ready.workItemId);
        if (dependency) { this.store.setWaitingReason(ready.id, dependency); continue; }
        const estimate = this.store.retryBudgetEstimate(ready);
        const check = this.checkFor(project, estimate);
        const chosen = ready.retryAgentId ? agents.eligible(ready.capability, project.id).find(agent => agent.id === ready.retryAgentId) : undefined;
        if (ready.retryAgentId && !chosen) { this.store.setWaitingReason(ready.id, `指定 Agent ${ready.retryAgentId} 不可用或不再具备阶段资格`); continue; }
        if (chosen) {
          const reason = this.agentRetryReason(ready, project, chosen);
          if (reason) { this.store.setWaitingReason(ready.id, reason); continue; }
          if ((agentLoad.get(chosen.id) ?? 0) >= chosen.maxConcurrency) { this.store.setWaitingReason(ready.id, `等待指定 Agent ${chosen.id} 空闲`); continue; }
          const stage = this.store.claimStage(ready.id, owner, leaseMs, chosen.id, { engine: chosen.engine, provider: chosen.provider, model: chosen.model, ...(chosen.connectionId ? { connectionId: chosen.connectionId } : {}) });
          if (stage) { this.nextProject = index + 1; return { stage, agent: chosen }; }
          continue;
        }
        const pick = agents.pick(ready.capability, project.id, agentLoad, this.options.engineUnavailable, agent => !check(agent));
        if (pick.kind === 'none') {
          this.store.setWaitingReason(ready.id, pick.reason);
          continue;
        }
        if (pick.kind === 'busy') continue;
        // 手动重试获准后预算仍可能变化；若所有候选都不再可用，等待而不是回退到必然受阻的 Agent。
        const reason = estimate && check(pick.agent);
        if (reason) {
          this.store.setWaitingReason(ready.id, reason);
          continue;
        }
        const stage = this.store.claimStage(ready.id, owner, leaseMs, pick.agent.id);
        if (stage) {
          this.nextProject = index + 1;
          return { stage, agent: pick.agent };
        }
      }
    }
    return undefined;
  }

  /** 新尝试的连接快照；订阅连接在认领时已通过项目开关检查，记下准入项目随尝试保存 */
  private admittedRoute(agent: AgentConfig, projectId: string): ModelRoute | undefined {
    const route = this.options.agents.connectionFor(agent);
    return route?.billing === 'subscription' && !this.options.agents.projectUnavailable(agent, projectId) ? { ...route, subscriptionAdmitted: projectId } : route;
  }

  /** 每个 Agent 当前在本核心上执行的阶段数 */
  private agentLoad(): Map<string, number> {
    const load = new Map<string, number>();
    for (const run of this.activeRuns.concat(this.options.externalRuns?.() ?? [])) load.set(run.agentId, (load.get(run.agentId) ?? 0) + 1);
    return load;
  }

  /** 某项目在本核心上正在执行的阶段数 */
  private runningIn(projectId: string): number {
    let count = 0;
    for (const run of this.runs.values()) if (run.projectId === projectId) count++;
    return count + (this.options.externalRuns?.().filter(run => run.projectId === projectId).length ?? 0);
  }

  /** 登记并异步启动一次执行；结束后移出 runs 并立即尝试补位 */
  private launch(stage: StageTask, agent: AgentConfig, mode: Run['mode']): void {
    const workItem = this.store.getWorkItem(stage.workItemId)!;
    const abort = new AbortController();
    const now = Date.now();
    const run: Run = { stage, projectId: workItem.projectId, agent, abort, done: Promise.resolve(), mode, startedAt: now, lastActivity: now };
    this.runs.set(stage.id, run);
    run.done = this.execute(run).finally(() => {
      this.runs.delete(stage.id);
      if (!this.stopping) this.fill();
    });
  }

  /**
   * 执行一个已认领的阶段：续租、签发模型令牌、调用执行器、按结果写回。
   * 写回优先级：被暂停 → 待人处理；失去租约 → 丢弃结果；否则完成或失败。
   */
  private async execute(run: Run): Promise<void> {
    const { stage, abort, agent } = run;
    const { owner, leaseMs } = this.options;
    const workItem = this.store.getWorkItem(stage.workItemId)!;
    const project = this.projects.find(candidate => candidate.id === workItem.projectId);
    if (!project) {
      this.store.failStage(stage.id, owner, `项目未配置: ${workItem.projectId}`);
      return;
    }

    const silentTimeoutMs = project.limits?.silentTimeoutMs ?? DEFAULT_SILENT_TIMEOUT_MS;
    const maxDurationMs = project.limits?.maxDurationMs ?? DEFAULT_MAX_DURATION_MS;
    /** 续租失败（认领已被他人接管）后为 true，此后结果一律丢弃 */
    let leaseLost = false;
    let lastRenew = Date.now();
    // 看门狗：先判静默超时与总时长，都正常才续租——「仍有输出才续租」
    const watchdog = setInterval(() => {
      const now = Date.now();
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

    // 为本次尝试签发模型代理令牌，费用记到该项目 / 工作项 / 阶段；接回时沿用该尝试原来的令牌
    const access = this.options.modelAccess;
    const accessContext = {
      projectId: project.id,
      workItemId: workItem.id,
      stageId: stage.id,
      attempt: stage.attempts,
      connection: this.admittedRoute(agent, project.id),
      label: `${agent.role}（${agent.id}）执行阶段 ${stage.stageKey} 第 ${stage.attempts} 次尝试`,
    };
    let token: string | undefined;
    // 核心内置步骤不调用模型，不签发代理令牌
    const needsModel = agent.engine !== 'core';
    if (access && needsModel && run.mode === 'reattach') {
      const previous = await this.executor.previousModelAccess?.(stage, agent);
      token = previous?.token ?? await this.executor.previousAccessToken?.(stage, agent);
      if (token) {
        // 接回旧令牌时沿用其连接快照；旧执行器 / 旧记录没有快照时使用原项目上游，不能套用重启后的新连接。
        // 取不到旧令牌则下面重新签发，仍按 Agent 当前连接路由。
        accessContext.connection = previous?.connection;
        access.registry.adopt(token, accessContext);
      }
    }
    if (access && needsModel && !token) token = access.registry.issue(accessContext);
    const modelAccess: ModelAccess | undefined = access && token
      ? { token, anthropicBaseUrl: access.anthropicBaseUrl, openaiBaseUrl: access.openaiBaseUrl, connection: accessContext.connection }
      : undefined;

    /** 该阶段已获批准的越界事项，带进提示词 */
    const approvals = this.store.listEscalations({ stageId: stage.id, status: 'approved' })
      .map(escalation => `${escalation.kind === 'network' ? `访问 ${escalation.subject}` : escalation.subject}${escalation.decisionNote ? `（${escalation.decisionNote}）` : ''}`);
    const execution = {
      workItem, stage, project, agent, signal: abort.signal, modelAccess, approvals,
      onActivity: () => { run.lastActivity = Date.now(); },
    };
    try {
      const { output, followUp, needsAttention, rework } = run.mode === 'reattach'
        ? await this.executor.reattach!(execution)
        : await this.executor.run(execution);
      if (run.pauseReason) this.store.markNeedsAttention(stage.id, owner, run.pauseReason, run.pauseEstimate);
      else if (needsAttention) this.store.markNeedsAttention(stage.id, owner, needsAttention);
      else if (run.upstreamLimitReason && !leaseLost) this.store.markNeedsAttention(stage.id, owner, run.upstreamLimitReason);
      else if (rework && !leaseLost) {
        // 检验未通过：退回研发；没有研发阶段（如独立测试）时，失败报告本身就是结果
        const outcome = this.store.reworkFromStage(stage.id, owner, rework.reason, this.options.maxRepairRounds ?? 2);
        if (outcome.kind === 'no-develop') this.store.completeStage(stage.id, owner, output);
      }
      else if (run.silentReason) this.store.failStage(stage.id, owner, run.silentReason);
      else if (!leaseLost) this.store.completeStage(stage.id, owner, output, followUp);
    } catch (error) {
      if (run.pauseReason) {
        this.store.markNeedsAttention(stage.id, owner, run.pauseReason, run.pauseEstimate);
      } else if (run.upstreamLimitReason && !leaseLost && !this.stopping) {
        this.store.markNeedsAttention(stage.id, owner, run.upstreamLimitReason);
      } else if (run.silentReason) {
        this.store.failStage(stage.id, owner, run.silentReason);
      } else if (!leaseLost && !this.stopping) {
        // 停机时保留认领，由下一个核心经 recoverInterrupted 核对
        this.store.failStage(stage.id, owner, error instanceof Error ? error.message : String(error));
      }
    } finally {
      clearInterval(watchdog);
      if (token) access?.registry.revoke(token);
    }
  }

  /**
   * 核对中断的认领：超过最大尝试次数直接待人处理，否则问执行器上一次尝试的结果。
   * 所有写回都带「原持有者」条件，与其他写入竞争时只有一方成功。
   */
  private async recoverInterrupted(): Promise<void> {
    const maxAttempts = this.options.maxStageAttempts ?? 3;
    const interrupted = this.store.listInterruptedClaims(this.options.owner)
      .filter(stage => !this.runs.has(stage.id) && !this.recovering.has(stage.id));

    for (const stage of interrupted) {
      const previousOwner = stage.owner!;
      this.recovering.add(stage.id);
      try {
        // 手动重试相当于管理员重新授权：上限只统计最近一次手动重试之后的尝试
        const interruptions = stage.attempts - (stage.retryBase ?? 0);
        if (interruptions >= maxAttempts) {
          const since = stage.retryBase ? '（自上次手动重试起）' : '';
          this.store.markNeedsAttention(stage.id, previousOwner, `已中断 ${interruptions} 次${since}，超过自动重试上限 ${maxAttempts}`);
          continue;
        }
        const workItem = this.store.getWorkItem(stage.workItemId)!;
        const project = this.projects.find(candidate => candidate.id === workItem.projectId);
        if (!project) {
          this.store.markNeedsAttention(stage.id, previousOwner, `项目未配置: ${workItem.projectId}`);
          continue;
        }
        const lastAgent = stage.agentId ? this.options.agents.get(stage.agentId) : undefined;
        const verdict = await this.executor.inspectInterrupted(stage, project, lastAgent);
        if (verdict.kind === 'restart') {
          this.store.releaseStage(stage.id, previousOwner);
        } else if (verdict.kind === 'reattach') {
          if (!lastAgent || !this.executor.reattach) {
            this.store.markNeedsAttention(stage.id, previousOwner, '执行仍在进行，但无法接回（Agent 已从配置移除或执行器不支持接回）');
            continue;
          }
          // 接管认领但不计新尝试，然后接上仍在运行的执行
          const taken = this.store.transferClaim(stage.id, previousOwner, this.options.owner, this.options.leaseMs);
          if (taken) this.launch(taken, lastAgent, 'reattach');
        } else if (verdict.kind === 'completed') {
          this.store.completeStage(stage.id, previousOwner, verdict.output);
        } else if (verdict.kind === 'failed') {
          this.store.failStage(stage.id, previousOwner, verdict.error);
        } else {
          this.store.markNeedsAttention(stage.id, previousOwner, verdict.reason);
        }
      } finally {
        this.recovering.delete(stage.id);
      }
    }
  }
}
