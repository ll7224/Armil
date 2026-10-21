import type { ProjectConfig } from './config.js';
import type { StageExecutor } from './executor.js';
import type { StageTask, TaskStore } from './store.js';

export interface SchedulerOptions {
  owner: string;
  leaseMs: number;
  pollIntervalMs: number;
  onError?: (error: unknown) => void;
}

export class TaskScheduler {
  private readonly projects: Map<string, ProjectConfig>;
  private timer?: NodeJS.Timeout;
  private current?: { stage: StageTask; abort: AbortController; done: Promise<void> };
  private stopping = false;

  constructor(
    private readonly store: TaskStore,
    private readonly executor: StageExecutor,
    projects: ProjectConfig[],
    private readonly options: SchedulerOptions,
  ) {
    this.projects = new Map(projects.map(project => [project.id, project]));
  }

  start(): void {
    this.stopping = false;
    this.timer = setInterval(() => {
      if (!this.current) void this.runOnce().catch(error => this.options.onError?.(error));
    }, this.options.pollIntervalMs);
  }

  async stop(): Promise<void> {
    this.stopping = true;
    clearInterval(this.timer);
    this.current?.abort.abort();
    await this.current?.done;
  }

  /** Claims and runs at most one stage; resolves true when a stage was run. */
  async runOnce(): Promise<boolean> {
    if (this.current || this.stopping) return false;
    const stage = this.store.claimNext(this.options.owner, this.options.leaseMs);
    if (!stage) return false;
    const abort = new AbortController();
    const done = this.execute(stage, abort);
    this.current = { stage, abort, done };
    try {
      await done;
    } finally {
      this.current = undefined;
    }
    return true;
  }

  private async execute(stage: StageTask, abort: AbortController): Promise<void> {
    const { owner, leaseMs } = this.options;
    const workItem = this.store.getWorkItem(stage.workItemId)!;
    const project = this.projects.get(workItem.projectId);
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
      // On shutdown the claim is left in place so the lease expires and the next core picks it up.
      if (!leaseLost && !this.stopping) {
        this.store.failStage(stage.id, owner, error instanceof Error ? error.message : String(error));
      }
    } finally {
      clearInterval(renew);
    }
  }
}
