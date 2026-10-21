import type { ProjectConfig } from './config.js';
import type { StageExecutor } from './executor.js';
import type { StageTask, TaskStore } from './store.js';

export interface SchedulerOptions {
  owner: string;
  leaseMs: number;
  pollIntervalMs: number;
  globalConcurrency?: number;
  maxStageAttempts?: number;
  onError?: (error: unknown) => void;
}

interface Run {
  stage: StageTask;
  projectId: string;
  abort: AbortController;
  done: Promise<void>;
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
    run.done = this.execute(stage, abort).finally(() => {
      this.runs.delete(stage.id);
      if (!this.stopping) this.fill();
    });
  }

  private async execute(stage: StageTask, abort: AbortController): Promise<void> {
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

    try {
      const { output } = await this.executor.run({ workItem, stage, project, signal: abort.signal });
      if (!leaseLost) this.store.completeStage(stage.id, owner, output);
    } catch (error) {
      // On shutdown the claim is left in place; the next core recovers it through recoverInterrupted.
      if (!leaseLost && !this.stopping) {
        this.store.failStage(stage.id, owner, error instanceof Error ? error.message : String(error));
      }
    } finally {
      clearInterval(renew);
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
