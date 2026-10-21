/**
 * 阶段调度器 (Task Scheduler)
 *
 * 每轮 tick：
 * 1. 先核对中断的认领（其他实例留下的、或租约过期的），交给执行器判断重跑 / 回填 / 待人处理；
 * 2. 再按项目轮转填补空闲槽位，同时受项目级与全局并发上限约束；
 * 3. 每个运行中的阶段按租约 1/3 周期续租，续租失败（被接管）立即中止执行。
 */
import type { AgentRegistry } from './agents.js';
import type { AgentConfig, ProjectConfig } from './config.js';
import type { ModelAccess, StageExecutor } from './executor.js';
import type { ModelAccessRegistry } from './model-proxy.js';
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
  /** 单个阶段最多被认领几次；达到后中断不再重试，转为待人处理。缺省 3 */
  maxStageAttempts?: number;
  /** 配置后，每次执行尝试都会签发专属的模型代理令牌，并通过环境变量交给 CLI */
  modelAccess?: {
    registry: ModelAccessRegistry;
    /** 代理的 Anthropic 入口，例如 http://127.0.0.1:7421/anthropic */
    anthropicBaseUrl: string;
    /** 代理的 OpenAI 入口，例如 http://127.0.0.1:7421/openai/v1 */
    openaiBaseUrl: string;
  };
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
}

export class TaskScheduler {
  /** 参与调度的项目，顺序即轮转顺序 */
  private readonly projects: ProjectConfig[];
  /** 本核心正在执行的阶段：stageId → Run */
  private readonly runs = new Map<string, Run>();
  /** 正在核对中的中断认领，防止两轮 tick 重复核对同一阶段 */
  private readonly recovering = new Set<string>();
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

  /**
   * 暂停一个正在执行的阶段（例如模型代理发现预算耗尽）：中止 CLI，阶段与工作项转为「待人处理」并记录原因。
   * @returns 该阶段是否正由本核心执行
   */
  pauseStage(stageId: string, reason: string): boolean {
    const run = this.runs.get(stageId);
    if (!run || run.pauseReason) return Boolean(run);
    run.pauseReason = reason;
    run.abort.abort();
    return true;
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
    for (const run of this.runs.values()) run.abort.abort();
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
    while (!this.stopping && this.runs.size < global) {
      const claimed = this.claimFromNextProject();
      if (!claimed) return;
      this.launch(claimed.stage, claimed.agent);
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
      if (this.runningIn(project.id) >= project.maxConcurrency) continue;
      for (const ready of this.store.listReadyStages(project.id)) {
        const pick = agents.pick(ready.capability, project.id, agentLoad);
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

  /** 每个 Agent 当前在本核心上执行的阶段数 */
  private agentLoad(): Map<string, number> {
    const load = new Map<string, number>();
    for (const run of this.runs.values()) load.set(run.agent.id, (load.get(run.agent.id) ?? 0) + 1);
    return load;
  }

  /** 某项目在本核心上正在执行的阶段数 */
  private runningIn(projectId: string): number {
    let count = 0;
    for (const run of this.runs.values()) if (run.projectId === projectId) count++;
    return count;
  }

  /** 登记并异步启动一次执行；结束后移出 runs 并立即尝试补位 */
  private launch(stage: StageTask, agent: AgentConfig): void {
    const workItem = this.store.getWorkItem(stage.workItemId)!;
    const abort = new AbortController();
    const run: Run = { stage, projectId: workItem.projectId, agent, abort, done: Promise.resolve() };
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

    /** 续租失败（认领已被他人接管）后为 true，此后结果一律丢弃 */
    let leaseLost = false;
    const renew = setInterval(() => {
      if (!this.store.renewLease(stage.id, owner, leaseMs)) {
        leaseLost = true;
        abort.abort();
      }
    }, Math.max(Math.floor(leaseMs / 3), 1));

    // 为本次尝试签发模型代理令牌，费用记到该项目 / 工作项 / 阶段
    const access = this.options.modelAccess;
    const token = access?.registry.issue({
      projectId: project.id,
      workItemId: workItem.id,
      stageId: stage.id,
      label: `${agent.role}（${agent.id}）执行阶段 ${stage.stageKey} 第 ${stage.attempts} 次尝试`,
    });
    const modelAccess: ModelAccess | undefined = access && token
      ? { token, anthropicBaseUrl: access.anthropicBaseUrl, openaiBaseUrl: access.openaiBaseUrl }
      : undefined;

    try {
      const { output, followUp } = await this.executor.run({ workItem, stage, project, agent, signal: abort.signal, modelAccess });
      if (run.pauseReason) this.store.markNeedsAttention(stage.id, owner, run.pauseReason);
      else if (!leaseLost) this.store.completeStage(stage.id, owner, output, followUp);
    } catch (error) {
      if (run.pauseReason) {
        this.store.markNeedsAttention(stage.id, owner, run.pauseReason);
      } else if (!leaseLost && !this.stopping) {
        // 停机时保留认领，由下一个核心经 recoverInterrupted 核对
        this.store.failStage(stage.id, owner, error instanceof Error ? error.message : String(error));
      }
    } finally {
      clearInterval(renew);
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
        if (stage.attempts >= maxAttempts) {
          this.store.markNeedsAttention(stage.id, previousOwner, `已中断 ${stage.attempts} 次，超过自动重试上限 ${maxAttempts}`);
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
        if (verdict.kind === 'restart') this.store.releaseStage(stage.id, previousOwner);
        else if (verdict.kind === 'completed') this.store.completeStage(stage.id, previousOwner, verdict.output);
        else this.store.markNeedsAttention(stage.id, previousOwner, verdict.reason);
      } finally {
        this.recovering.delete(stage.id);
      }
    }
  }
}
