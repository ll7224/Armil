/**
 * 阶段调度器 (Task Scheduler)
 *
 * 每轮 tick：
 * 1. 先核对中断的认领（其他实例留下的、或租约过期的），交给执行器判断重跑 / 回填 / 待人处理；
 * 2. 再按项目轮转填补空闲槽位，同时受项目级与全局并发上限约束；
 * 3. 每个运行中的阶段按租约 1/3 周期续租，续租失败（被接管）立即中止执行。
 */
import { isBlockedStage, isBlockedStatus, WorkItemControlError, type WorkItemControlAction, type WorkItemControlInput, type WorkItemControls } from './work-item-control.js';
import type { NewInstruction, WorkItemInstruction } from './work-item-instruction.js';
import type { AgentRegistry } from './agents.js';
import type { AgentConfig, AgentEngine, ProjectConfig } from './config.js';
import type { ModelAccess, StageExecutor, StopReason } from './executor.js';
import type { ModelAccessRegistry } from './model-proxy.js';
import type { StageTask, TaskStore } from './store.js';
import type { CliSlot, SharedCliSlots } from '../cli/shared-slots.js';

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
    /** 代理的 Gemini 入口，例如 http://127.0.0.1:7421/google；未配置时 gemini-cli 引擎无法执行 */
    googleBaseUrl?: string;
  };
  /**
   * 引擎当前不可用的原因；例如没有 Docker 时 CLI 引擎不可用，相应阶段停在就绪并展示原因，绝不退回宿主机执行。
   * 可用时返回 undefined。
   */
  engineUnavailable?: (engine: AgentEngine) => string | undefined;
  /** tick 内部异常回调（例如数据库错误），用于日志 */
  onError?: (error: unknown) => void;
  /** 远端机器（D24）：CLI 阶段优先派给有空位的远端机器，本机的全局并发上限只限制本机执行 */
  machines?: MachinePlacement;
  /** 与同机其他进程（旧飞书进程）共享的 CLI 额度（#114）：本机执行的 CLI 阶段先占额度，满了就等待 */
  cliSlots?: Pick<SharedCliSlots, 'tryAcquire' | 'describe'>;
}

/** 调度器向远端机器池要的能力 */
export interface MachinePlacement {
  /**
   * 为某项目的一个 CLI 阶段占用一台在线、有空位、允许该项目的机器；没有时返回 undefined。
   * @param machineId 任务绑定的机器（PC-04）：只考虑这一台
   */
  reserve(projectId: string, stageId: string, machineId?: string): string | undefined;
  /** 绑定的机器现在为什么接不了这个阶段（离线、满载、已吊销、不允许该项目）；能接时返回 undefined */
  bindingReason(machineId: string, projectId: string): string | undefined;
  /** 阶段执行结束后释放占用 */
  release(stageId: string): void;
  /** 是否还有机器能接这个项目的阶段（不占用） */
  canTake(projectId: string): boolean;
  /** 本机能否执行 CLI 阶段（例如本机 Docker 不可用时为 false） */
  localReady(): boolean;
}

/** 阶段在哪执行：派给远端机器，或在本机执行（本机 CLI 阶段附带占用的共享额度） */
interface Placement {
  machineId?: string;
  slot?: CliSlot;
}

/** 在 Worker 中运行、可以派给远端机器的引擎 */
const isCliEngine = (engine: AgentEngine) => engine !== 'core' && engine !== 'direct';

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
  /** 被运行中纠正中止（PC-02）：结果一律不写回，阶段由指令流程放回就绪 */
  instructed?: boolean;
  /** 被会话归档或删除中止：结果一律不写回，由调用方事务接管最终状态 */
  superseded?: boolean;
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
  /** 派给的远端机器；未设置时在本机执行，占本机的全局并发 */
  machineId?: string;
  /** 本机 CLI 阶段占用的共享额度，执行结束时释放 */
  slot?: CliSlot;
  /** 是否为驾驶舱协作子会话（受协作编排器自身的 3 只读 / 1 可写锁治理，不被空闲等待中的父会话槽位死锁） */
  isDelegationChild?: boolean;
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
  /** 阶段 id → 最近一次重试 / 停止时没能确认旧 Worker 退出的原因，确认成功后清除 */
  private readonly exitUnconfirmed = new Map<string, string>();
  /** 正在推进运行中纠正的工作项（中止、确认退出、应用），同一任务同时只推进一次 */
  private readonly instructing = new Map<string, Promise<void>>();
  /** 推进期间又收到新指令的工作项：本次结束后再推进一次 */
  private readonly instructAgain = new Set<string>();
  /** 下一轮从哪个项目开始找就绪阶段（轮转指针） */
  private nextProject = 0;
  private timer?: NodeJS.Timeout;
  /** stop() 后为 true：不再认领新阶段，被中止的执行也不写失败 */
  private stopping = false;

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

  /** 当前阶段使用的并发槽位，供讨论回复共用。 */
  get activeRuns(): ReadonlyArray<{ projectId: string; agentId: string }> {
    return [...this.runs.values()]
      .filter(run => !run.isDelegationChild)
      .map(run => ({ projectId: run.projectId, agentId: run.agent.id }));
  }

  /**
   * 暂停一个正在执行的阶段（例如模型代理发现缺 Key 或模型未启用）：中止 CLI，阶段与工作项转为「待人处理」并记录原因。
   * @returns 该阶段是否正由本核心执行
   */
  /** 记录或清除订阅上游的 429；只影响同一次尝试，不中止执行，让 CLI 自己的重试继续 */
  noteUpstreamLimit(stageId: string, attempt: number | undefined, reason: string | undefined): void {
    const run = this.runs.get(stageId);
    if (!run || (attempt !== undefined && attempt !== run.stage.attempts)) return;
    run.upstreamLimitReason = reason;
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
    if (!item || item.stoppedAt || item.pausedByInstruction || !stage || !isBlockedStatus(item.status) || !isBlockedStage(stage)) return undefined;
    const busy = this.controls.has(workItemId) || this.runs.has(stage.id) || this.recovering.has(stage.id);
    const reason = busy ? '旧执行正在退出或核对，请稍后重试' : this.retryReason(stage);
    const unconfirmed = this.exitUnconfirmed.get(stage.id);
    const project = this.getProjects().find(p => p.id === item.projectId);
    const agents = project ? this.options.agents.eligible(stage.capability, project.id).map(agent => {
      const unavailable = this.agentRetryReason(agent);
      return { id: agent.id, role: agent.role, engine: agent.engine, provider: agent.provider, model: agent.model,
        ...(agent.connectionId ? { connectionId: agent.connectionId } : {}), ...(unavailable ? { reason: unavailable } : {}) };
    }) : [];
    return {
      stageId: stage.id, attempt: stage.attempts, retry: !reason, stop: !busy,
      agents,
      ...(reason ? { reason } : {}), ...(unconfirmed ? { exitUnconfirmed: unconfirmed } : {}),
    };
  }

  /**
   * 发布任务时可选的执行 Agent：项目内每个可执行阶段能力的合格 Agent，附当前不可用原因（#90）。
   * 核心内置步骤（交付、CI、合并、发布）不出现在这里。
   */
  publishOptions(projectId: string): Array<{ capability: string; agents: Array<{ id: string; role: string; engine: string; provider: string; model: string; connectionId?: string; reason?: string }> }> {
    return this.options.agents.capabilities().map(capability => ({ capability, agents: this.options.agents.eligible(capability, projectId)
      .filter(agent => agent.engine !== 'core')
      .map(agent => {
        const reason = this.agentRetryReason(agent);
        return { id: agent.id, role: agent.role, engine: agent.engine, provider: agent.provider, model: agent.model,
          ...(agent.connectionId ? { connectionId: agent.connectionId } : {}), ...(reason ? { reason } : {}) };
      }) })).filter(option => option.agents.length > 0);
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
      const agent = this.options.agents.eligible(stage.capability, project.id).find(item => item.id === agentId);
      if (!agent) return `Agent ${agentId} 不具备该阶段能力或不参与此项目`;
      return this.agentRetryReason(agent);
    }
    // 检查资格而非当前并发；繁忙的合格 Agent 可以正常排队。任意一个合格 Agent 可用即可重试，都不可用时给出原因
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
      // 续接（PC-07 第五片）沿用原来的 Agent；会话记录在本机，绑定了远端机器的任务不能续接
      if (action === 'resume') {
        if (input.agentId && input.agentId !== stage.agentId) throw new WorkItemControlError(400, '接着会话只能沿用原来的 Agent');
        if (item?.machineId) throw new WorkItemControlError(409, '任务绑定了远端机器，会话记录在本机，不能接着这次会话');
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
        throw new WorkItemControlError(409, `旧执行未确认退出：${(error as Error).message}；恢复 Docker 后再操作`);
      }
      // 等待容器期间审批或配置可能变化，提交前再校验；事务内再次核对阶段/尝试。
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
    // 立即补位让唤醒 / 重试不用等下一轮轮询；调度器还没 start() 时（测试、一次性排空）不擅自认领执行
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

  /**
   * 追加执行要求（PC-02）：登记指令并建立阻挡后立即返回；中止旧尝试、确认退出与应用在后台推进，
   * 进展以指令状态与事件为准。与受阻任务的重试 / 停止是两条路径。
   */
  instructWorkItem(workItemId: string, input: NewInstruction, actor: string): WorkItemInstruction {
    if (this.stopping) throw new WorkItemControlError(409, '核心正在停止，请稍后重试');
    const { instruction } = this.store.receiveInstruction(workItemId, input, actor);
    this.advanceInstruction(workItemId);
    return this.store.getInstruction(instruction.id)!;
  }

  /** 管理员对「改变方案」的要求作决定；批准或拒绝后没有其他待处理的要求时，任务重新就绪 */
  decideInstruction(workItemId: string, instructionId: string, decision: 'approved' | 'rejected', note: string | undefined, actor: string): WorkItemInstruction {
    const instruction = this.store.decideInstruction(workItemId, instructionId, decision, note, actor);
    if (!this.stopping) this.fill();
    return instruction;
  }

  /** 等后台推进的运行中纠正告一段落（测试与停机用） */
  async instructionsIdle(): Promise<void> {
    while (this.instructing.size) await Promise.all(this.instructing.values());
  }

  private advanceInstruction(workItemId: string): void {
    if (this.stopping) return;
    if (this.instructing.has(workItemId)) { this.instructAgain.add(workItemId); return; }
    const done = this.applyInstruction(workItemId)
      .catch(error => this.options.onError?.(error))
      .finally(() => {
        this.instructing.delete(workItemId);
        if (this.instructAgain.delete(workItemId)) this.advanceInstruction(workItemId);
        else if (!this.stopping) this.fill();
      });
    this.instructing.set(workItemId, done);
  }

  /**
   * 按顺序推进一个暂停中的任务：中止本核心上的旧尝试并等它结束 → 确认旧执行已退出 → 应用指令。
   * 查询失败、远端无法回执都不算退出：记下原因，任务保持暂停，下一轮再试；核心重启后同样从这里继续。
   */
  private async applyInstruction(workItemId: string): Promise<void> {
    const item = this.store.getWorkItem(workItemId);
    if (!item?.pausedByInstruction) return;
    // 只剩待审批的「改变方案」时，旧执行已在此前确认退出
    if (!this.store.listInstructions(workItemId).some(instruction => instruction.status === 'pausing')) return;
    const stage = this.store.listStageTasks(workItemId).find(s => s.status !== 'completed');
    // 正在核对中断认领的阶段：等核对结束，下一轮再推进
    if (stage && this.recovering.has(stage.id)) return;
    const run = stage ? this.runs.get(stage.id) : undefined;
    if (run) {
      run.instructed = true;
      run.abort.abort(stop('instruction', '管理员追加了执行要求，旧尝试终止'));
      await run.done;
    }
    if (stage && stage.attempts > 0) {
      const agent = stage.agentId ? this.options.agents.get(stage.agentId) : undefined;
      try {
        await this.executor.ensureStopped?.(stage, agent, 'instruction');
        const project = this.getProjects().find(p => p.id === item.projectId);
        if (!project) throw new Error(`项目未配置: ${item.projectId}`);
        await this.executor.reconcileInstruction?.(stage, project);
      } catch (error) {
        this.store.noteInstructionExit(workItemId, (error as Error).message);
        return;
      }
    }
    if (this.stopping) return;
    this.store.settleInstructions(workItemId);
  }

  private nudgePending = false;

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
    // 停机原因让执行器「脱离」而不是终止：容器继续运行，由下一个核心接回
    for (const run of this.runs.values()) run.abort.abort(stop('shutdown', '核心停机'));
    await Promise.all([...this.runs.values()].map(run => run.done).concat([...this.instructing.values()]));
  }

  /** 核对中断认领，再填补空闲槽位。只等核对完成就返回，不等阶段执行结束 */
  async tick(): Promise<void> {
    if (this.stopping) return;
    try {
      // 暂停中的任务（含核心重启前没推进完的）先推进；中断认领的核对会跳过它们
      for (const id of this.store.pausedWorkItemIds()) this.advanceInstruction(id);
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
      // 本机与远端都没有常规空位且不存在待认领的驾驶舱协作子会话时，不必逐个项目查看就绪阶段
      if (!this.localSlotFree() && !this.hasReadyDelegationChild() && !this.getProjects().some(project => this.options.machines?.canTake(project.id))) return;
      const claimed = this.claimFromNextProject();
      if (!claimed) return;
      this.launch(claimed.stage, claimed.agent, 'run', claimed.placement);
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

  /** 本机还有没有空位：本机执行的阶段加上占用同一额度的其他执行，不超过全局并发上限 */
  private localSlotFree(): boolean {
    let local = 0;
    for (const run of this.runs.values()) if (!run.machineId && !run.isDelegationChild) local++;
    return local + (this.options.externalRuns?.().length ?? 0) < (this.options.globalConcurrency ?? 1);
  }

  /**
   * 认领前确定在哪执行：CLI 阶段优先派给远端机器（D24），其次本机；其他引擎只在本机执行。
   * @returns 'local'、机器 id（已占用该机器的一个位置），或 undefined（现在没有地方执行）
   */
  private place(projectId: string, engine: AgentEngine, stageId: string, boundMachine?: string, localOnly = false, bypassLocalConcurrency = false): Placement | undefined {
    const machines = this.options.machines;
    // 绑定了机器的任务（PC-04）：CLI 阶段只派给那台机器，接不了就等，不退回本机或别的机器
    if (boundMachine && isCliEngine(engine)) {
      const machineId = machines?.reserve(projectId, stageId, boundMachine);
      if (!machineId) this.store.setWaitingReason(stageId, machines?.bindingReason(boundMachine, projectId) ?? '核心没有开启 Worker 入口，绑定机器的任务无法执行');
      return machineId ? { machineId } : undefined;
    }
    // 接着会话（PC-07 第五片）与驾驶舱协作子会话只能在本机：会话记录与共享工作区均在本机
    if (machines && isCliEngine(engine)) {
      const machineId = localOnly ? undefined : machines.reserve(projectId, stageId);
      if (machineId) return { machineId };
      if (!machines.localReady()) return undefined;
    }
    if (bypassLocalConcurrency) return {};
    if (!this.localSlotFree()) return undefined;
    // 本机执行的 CLI 阶段还要占与飞书进程共享的额度（#114）；核心步骤与 direct 不占
    if (this.options.cliSlots && isCliEngine(engine)) {
      const slot = this.options.cliSlots.tryAcquire(`任务中心阶段 ${stageId}`);
      if (!slot) {
        this.store.setWaitingReason(stageId, this.options.cliSlots.describe());
        return undefined;
      }
      return { slot };
    }
    return {};
  }

  /** 认领失败时退回 place 占用的机器位置或共享额度 */
  private unplace(stageId: string, placement: Placement): void {
    if (placement.machineId) this.options.machines?.release(stageId);
    placement.slot?.release();
  }

  /** 现在是否还可能为该项目执行任何阶段；都不可能时不必逐个查看就绪阶段 */
  private anySlotFor(projectId: string): boolean {
    return this.localSlotFree() || Boolean(this.options.machines?.canTake(projectId));
  }

  /**
   * 从轮转指针开始逐个项目尝试认领；跳过已达项目并发上限的项目，认领成功后指针移到下一个项目。
   * 项目内按就绪顺序为每个阶段挑 Agent：
   * - 没有合格 Agent → 把原因写到阶段上（看板可见），继续看下一个阶段；
   * - 合格 Agent 都忙 → 跳过，等待空闲。
   */
  private claimFromNextProject(): { stage: StageTask; agent: AgentConfig; placement: Placement } | undefined {
    const { owner, leaseMs, agents } = this.options;
    const agentLoad = this.agentLoad();
    const projects = this.getProjects();
    if (projects.length === 0) return undefined;
    for (let offset = 0; offset < projects.length; offset++) {
      const index = (this.nextProject + offset) % projects.length;
      const project = projects[index];
      this.store.refreshDependencyWaits(project.id);
      const readyStages = this.store.listReadyStages(project.id);
      if (readyStages.length === 0) continue;
      const projectAtCapacity = this.runningIn(project.id) >= project.maxConcurrency || !this.anySlotFor(project.id);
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
        const boundMachine = readyItem?.machineId;
        const dependency = this.store.dependencyReason(ready.workItemId);
        if (dependency) { this.store.setWaitingReason(ready.id, dependency); continue; }
        // 手动指定重试优先；否则阶段第一次认领时沿用发布时按能力指定的 Agent（#90），之后恢复自动选择
        const chosenId = ready.retryAgentId
          ?? (ready.attempts === 0 ? readyItem?.requestedAgents?.[ready.capability] : undefined);
        const chosen = chosenId ? agents.eligible(ready.capability, project.id).find(agent => agent.id === chosenId) : undefined;
        if (chosenId && !chosen) { this.store.setWaitingReason(ready.id, `指定 Agent ${chosenId} 不可用或不再具备阶段资格`); continue; }
        if (chosen) {
          const reason = this.agentRetryReason(chosen);
          if (reason) { this.store.setWaitingReason(ready.id, reason); continue; }
          if (!isDelegationChild && (agentLoad.get(chosen.id) ?? 0) >= chosen.maxConcurrency) { this.store.setWaitingReason(ready.id, `等待指定 Agent ${chosen.id} 空闲`); continue; }
          const placement = this.place(project.id, chosen.engine, ready.id, boundMachine, Boolean(ready.resumeRequest) || isDelegationChild, isDelegationChild);
          if (!placement) continue;
          const stage = this.store.claimStage(ready.id, owner, leaseMs, chosen.id, { engine: chosen.engine, provider: chosen.provider, model: chosen.model, ...(chosen.connectionId ? { connectionId: chosen.connectionId } : {}) });
          if (stage) { this.nextProject = index + 1; return { stage, agent: chosen, placement }; }
          this.unplace(ready.id, placement);
          continue;
        }
        const pick = agents.pick(ready.capability, project.id, isDelegationChild ? new Map() : agentLoad, this.options.engineUnavailable);
        if (pick.kind === 'none') {
          this.store.setWaitingReason(ready.id, pick.reason);
          continue;
        }
        if (pick.kind === 'busy') continue;
        const placement = this.place(project.id, pick.agent.engine, ready.id, boundMachine, isDelegationChild, isDelegationChild);
        if (!placement) continue;
        const stage = this.store.claimStage(ready.id, owner, leaseMs, pick.agent.id);
        if (stage) {
          this.nextProject = index + 1;
          return { stage, agent: pick.agent, placement };
        }
        this.unplace(ready.id, placement);
      }
    }
    return undefined;
  }

  /** 每个 Agent 当前在本核心上执行的阶段数 */
  private agentLoad(): Map<string, number> {
    const load = new Map<string, number>();
    for (const run of this.activeRuns.concat(this.options.externalRuns?.() ?? [])) load.set(run.agentId, (load.get(run.agentId) ?? 0) + 1);
    return load;
  }

  /** 某项目在本核心上正在执行的常规阶段数（协作子会话由协作并发上限独立约束） */
  private runningIn(projectId: string): number {
    let count = 0;
    for (const run of this.runs.values()) if (run.projectId === projectId && !run.isDelegationChild) count++;
    return count + (this.options.externalRuns?.().filter(run => run.projectId === projectId).length ?? 0);
  }

  /** 登记并异步启动一次执行；结束后移出 runs 并立即尝试补位 */
  private launch(stage: StageTask, agent: AgentConfig, mode: Run['mode'], placement: Placement = {}): void {
    const workItem = this.store.getWorkItem(stage.workItemId)!;
    const isDelegationChild = Boolean(workItem.parentWorkItemId);
    const abort = new AbortController();
    const now = Date.now();
    const { machineId, slot } = placement;
    const run: Run = { stage, projectId: workItem.projectId, agent, abort, done: Promise.resolve(), mode, startedAt: now, lastActivity: now,
      ...(isDelegationChild ? { isDelegationChild: true } : {}),
      ...(machineId ? { machineId } : {}), ...(slot ? { slot } : {}) };
    this.runs.set(stage.id, run);
    run.done = this.execute(run).finally(() => {
      this.runs.delete(stage.id);
      if (machineId) this.options.machines?.release(stage.id);
      slot?.release();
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
    const project = this.getProjects().find(candidate => candidate.id === workItem.projectId);
    if (!project) {
      this.store.failStage(stage, owner, `项目未配置: ${workItem.projectId}`);
      return;
    }

    const silentTimeoutMs = project.limits?.silentTimeoutMs ?? DEFAULT_SILENT_TIMEOUT_MS;
    const maxDurationMs = project.limits?.maxDurationMs ?? DEFAULT_MAX_DURATION_MS;
    /** 续租失败（认领已被他人接管）后为 true，此后结果一律丢弃 */
    let leaseLost = false;
    let lastRenew = Date.now();
    let lastTick = lastRenew;
    // 看门狗：先判静默超时与总时长，都正常才续租——「仍有输出才续租」
    const watchdog = setInterval(() => {
      const now = Date.now();
      // 有人直接接管（PC-07）：等人说话不算卡死，接管的时长也不计入单次执行上限；续租照常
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

    // 为本次尝试签发模型代理令牌，费用记到该项目 / 工作项 / 阶段；接回时沿用该尝试原来的令牌
    const access = this.options.modelAccess;
    const accessContext = {
      projectId: project.id,
      workItemId: workItem.id,
      stageId: stage.id,
      attempt: stage.attempts,
      connection: this.options.agents.connectionFor(agent),
      label: `${agent.role}（${agent.id}）执行阶段 ${stage.stageKey} 第 ${stage.attempts} 次尝试`,
      // 派给远端机器的尝试：令牌只能经这台机器的隧道使用（D24）
      ...(run.machineId ? { machineId: run.machineId } : {}),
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
      ? { token, anthropicBaseUrl: access.anthropicBaseUrl, openaiBaseUrl: access.openaiBaseUrl,
        ...(access.googleBaseUrl ? { googleBaseUrl: access.googleBaseUrl } : {}), connection: accessContext.connection }
      : undefined;

    /** 该阶段已获批准的越界事项，带进提示词 */
    const approvals = this.store.listEscalations({ stageId: stage.id, status: 'approved' })
      .map(escalation => `${escalation.kind === 'network' ? `访问 ${escalation.subject}` : escalation.subject}${escalation.decisionNote ? `（${escalation.decisionNote}）` : ''}`);
    const execution = {
      workItem, stage, project, agent, signal: abort.signal, modelAccess, approvals,
      onActivity: () => { run.lastActivity = Date.now(); },
      ...(run.machineId ? { machineId: run.machineId } : {}),
    };
    try {
      const { output, followUp, needsAttention, rework, interrupted, switchTo } = run.mode === 'reattach'
        ? await this.executor.reattach!(execution)
        : await this.executor.run(execution);
      // 被运行中纠正或会话归档/删除中止：结果作废，由对应流程接管状态
      if (run.instructed || run.superseded) return;
      if (run.pauseReason) this.store.markNeedsAttention(stage, owner, run.pauseReason);
      else if (interrupted && !leaseLost) this.retryInterrupted(stage, owner, interrupted);
      // 本会话交接：旧进程已退出，放回就绪由目标 Agent 接着；目标已不可用时转待人处理并写明原因
      else if (switchTo && !leaseLost) {
        const reason = this.retryReason(stage, switchTo.agentId);
        if (reason) this.store.markNeedsAttention(stage, owner, `没能交接给 ${switchTo.agentId}：${reason}`);
        else this.store.switchSessionAgent(stage, owner, switchTo);
      }
      else if (needsAttention) this.store.markNeedsAttention(stage, owner, needsAttention);
      else if (run.upstreamLimitReason && !leaseLost) this.store.markNeedsAttention(stage, owner, run.upstreamLimitReason);
      else if (rework && !leaseLost) {
        // 检验未通过：退回研发；没有研发阶段（如独立测试）时，失败报告本身就是结果
        const outcome = this.store.reworkFromStage(stage, owner, rework.reason, this.options.maxRepairRounds ?? 2);
        if (outcome.kind === 'no-develop') this.store.completeStage(stage, owner, output);
      }
      else if (run.silentReason) this.store.failStage(stage, owner, run.silentReason);
      else if (!leaseLost) this.store.completeStage(stage, owner, output, followUp);
    } catch (error) {
      if (run.instructed || run.superseded) {
        // 同上：被运行中纠正或会话归档/删除中止的执行不写回
      } else if (run.pauseReason) {
        this.store.markNeedsAttention(stage, owner, run.pauseReason);
      } else if (run.upstreamLimitReason && !leaseLost && !this.stopping) {
        this.store.markNeedsAttention(stage, owner, run.upstreamLimitReason);
      } else if (run.silentReason) {
        this.store.failStage(stage, owner, run.silentReason);
      } else if (!leaseLost && !this.stopping) {
        // 停机时保留认领，由下一个核心经 recoverInterrupted 核对
        this.store.failStage(stage, owner, error instanceof Error ? error.message : String(error));
      }
    } finally {
      clearInterval(watchdog);
      if (token) access?.registry.revoke(token);
    }
  }

  /**
   * 作废的尝试（例如远端机器失联）：没超过中断的自动重试上限就放回就绪重新指派，否则转待人处理。
   * 上限与核对中断认领相同，只统计最近一次手动重试之后的尝试。
   */
  private retryInterrupted(stage: StageTask, owner: string, reason: string): void {
    const maxAttempts = this.options.maxStageAttempts ?? 3;
    const interruptions = stage.attempts - (stage.retryBase ?? 0);
    if (interruptions >= maxAttempts) {
      this.store.markNeedsAttention(stage, owner, `${reason}；已中断 ${interruptions} 次${stage.retryBase ? '（自上次手动重试起）' : ''}，超过自动重试上限 ${maxAttempts}`);
    } else {
      this.store.releaseStage(stage, owner);
    }
  }

  /**
   * 先核对中断的认领；只有需要启动新尝试时，才按最大尝试次数转待人处理。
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
          // 接管认领但不计新尝试，然后接上仍在运行的执行
          const taken = this.store.transferClaim(stage.id, previousOwner, this.options.owner, this.options.leaseMs);
          // 接回的容器已经在运行：能占到共享额度就占上；占不到也照常接回（不能为等额度而放弃仍在执行的容器）
          const slot = taken && isCliEngine(lastAgent.engine) ? this.options.cliSlots?.tryAcquire(`任务中心阶段 ${stage.id}（接回）`) : undefined;
          if (taken) this.launch(taken, lastAgent, 'reattach', slot ? { slot } : {});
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
