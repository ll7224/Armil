import type { ProjectConfig } from './config.js';
import type { ModelAccess, StageExecutor } from './executor.js';
import type { ModelAccessRegistry } from './model-proxy.js';
import type { StageTask, TaskStore } from './store.js';

export interface SchedulerOptions {
  owner: string;
  leaseMs: number;
  pollIntervalMs: number;
  globalConcurrency?: number;
  maxStageAttempts?: number;
  /** 配置后，每次执行尝试都会签发专属的模型代理令牌，并通过环境变量交给 CLI */
  modelAccess?: {
    registry: ModelAccessRegistry;
    /** 代理的 Anthropic 入口，例如 http://127.0.0.1:7421/anthropic */
    anthropicBaseUrl: string;
    /** 代理的 OpenAI 入口，例如 http://127.0.0.1:7421/openai/v1 */
    openaiBaseUrl: string;
  };
  onError?: (error: unknown) => void;
}

/** 本核心正在执行的一个阶段 */
interface Run {
  stage: StageTask;
  projectId: string;
  abort: AbortController;
  done: Promise<void>;
  /** 被 pauseStage 暂停时的原因；设置后执行结果一律不提交，阶段转为「待人处理」 */
  pauseReason?: string;
}

export class TaskScheduler {
  private readonly projects: ProjectConfig[];
  private readonly runs = new Map<string, Run>();
  private readonly recovering = new Set<string>();
  private nextProject = 0;
  private timer?: NodeJS.Timeout;
  private stopping = false;

  constructor(
    private readonly store: TaskStore,
    private readonly executor: StageExecutor,
    projects: ProjectConfig[],
    private readonly options: SchedulerOptions,
  ) {
    this.projects = projects;
  }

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

  start(): void {
    this.stopping = false;
    void this.tick();
    this.timer = setInterval(() => void this.tick(), this.options.pollIntervalMs);
  }

  async stop(): Promise<void> {
    this.stopping = true;
    clearInterval(this.timer);
    for (const run of this.runs.values()) run.abort.abort();
    await Promise.all([...this.runs.values()].map(run => run.done));
  }

  /** Recovers interrupted claims, then fills free slots. Resolves once recovery is done, not when runs finish. */
  async tick(): Promise<void> {
    if (this.stopping) return;
    try {
      await this.recoverInterrupted();
      this.fill();
    } catch (error) {
      this.options.onError?.(error);
    }
  }

  /** Runs ticks until nothing is running and nothing is claimable. Intended for tests and one-shot drains. */
  async runUntilIdle(): Promise<void> {
    for (;;) {
      await this.tick();
      if (this.runs.size === 0) return;
      await Promise.race([...this.runs.values()].map(run => run.done));
    }
  }

  /** Round-robin over projects so one project's backlog cannot occupy every global slot. */
  private fill(): void {
    const global = this.options.globalConcurrency ?? 1;
    while (!this.stopping && this.runs.size < global) {
      const stage = this.claimFromNextProject();
      if (!stage) return;
      this.launch(stage);
    }
  }

  private claimFromNextProject(): StageTask | undefined {
    const { owner, leaseMs } = this.options;
    for (let offset = 0; offset < this.projects.length; offset++) {
      const index = (this.nextProject + offset) % this.projects.length;
      const project = this.projects[index];
      if (this.runningIn(project.id) >= project.maxConcurrency) continue;
      const stage = this.store.claimNext(owner, leaseMs, project.id);
      if (stage) {
        this.nextProject = index + 1;
        return stage;
      }
    }
    return undefined;
  }

  private runningIn(projectId: string): number {
    let count = 0;
    for (const run of this.runs.values()) if (run.projectId === projectId) count++;
    return count;
  }

  private launch(stage: StageTask): void {
    const workItem = this.store.getWorkItem(stage.workItemId)!;
    const abort = new AbortController();
    const run: Run = { stage, projectId: workItem.projectId, abort, done: Promise.resolve() };
    this.runs.set(stage.id, run);
    run.done = this.execute(run).finally(() => {
      this.runs.delete(stage.id);
      if (!this.stopping) this.fill();
    });
  }

  private async execute(run: Run): Promise<void> {
    const { stage, abort } = run;
    const { owner, leaseMs } = this.options;
    const workItem = this.store.getWorkItem(stage.workItemId)!;
    const project = this.projects.find(candidate => candidate.id === workItem.projectId);
    if (!project) {
      this.store.failStage(stage.id, owner, `项目未配置: ${workItem.projectId}`);
      return;
    }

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
      label: `阶段 ${stage.stageKey} 第 ${stage.attempts} 次尝试`,
    });
    const modelAccess: ModelAccess | undefined = access && token
      ? { token, anthropicBaseUrl: access.anthropicBaseUrl, openaiBaseUrl: access.openaiBaseUrl }
      : undefined;

    try {
      const { output } = await this.executor.run({ workItem, stage, project, signal: abort.signal, modelAccess });
      if (run.pauseReason) this.store.markNeedsAttention(stage.id, owner, run.pauseReason);
      else if (!leaseLost) this.store.completeStage(stage.id, owner, output);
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
        const verdict = await this.executor.inspectInterrupted(stage, project);
        if (verdict.kind === 'restart') this.store.releaseStage(stage.id, previousOwner);
        else if (verdict.kind === 'completed') this.store.completeStage(stage.id, previousOwner, verdict.output);
        else this.store.markNeedsAttention(stage.id, previousOwner, verdict.reason);
      } finally {
        this.recovering.delete(stage.id);
      }
    }
  }
}
