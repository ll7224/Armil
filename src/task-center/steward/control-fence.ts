import type { TaskStore } from '../store.js';
import type { LocalStageExecutor } from '../local-executor.js';

/** Called before human side effects, or inside the transaction that closes a session.
 * The epoch trigger cancels only pending actions. No input, process or approval is changed here. */
export function stopTracking(store: TaskStore, workItemId: string, reason: string, release = false): void {
  const db = store.getDatabase();
  if (!db.prepare("SELECT 1 FROM steward_mandates WHERE work_item_id=? AND state<>'released'").get(workItemId)) return;
  store.runInTransaction(() => {
    const result = db.prepare(`UPDATE steward_mandates SET state=?, reason=?, epoch=epoch+1, updated_at=?
      WHERE work_item_id=? AND state<>'released'`).run(release ? 'released' : 'paused', reason, new Date().toISOString(), workItemId);
    if (result.changes) store.recordStewardChanged('mandates');
  });
}

/** A request can outlive its HTTP connection. Recovery may resume only after the actual operation has settled. */
export class UserPriority {
  private readonly applying = new Map<string, number>();
  private readonly off?: () => void;
  constructor(private readonly store: TaskStore, executor?: LocalStageExecutor) {
    if (!executor?.isSessionLeaving) return;
    const db = store.getDatabase();
    const tracked = db.prepare("SELECT work_item_id FROM steward_mandates WHERE stage_id=? AND state='tracking'");
    const check = (stageId: string) => {
      if (!tracked.get(stageId)) return;
      const stage = store.getStageTask(stageId);
      if (stage && executor.isSessionLeaving(stage, true, { excludeAccepted: true }))
        stopTracking(store,stage.workItemId,'会话已交出或正在切换');
    };
    for (const row of db.prepare("SELECT stage_id FROM steward_mandates WHERE state='tracking'").all()) check(String(row.stage_id));
    this.off = executor.subscribeAnySession?.(check);
  }

  dispose(): void { this.off?.(); }
  // A child cannot own a mandate. Human instructions to it change the parent task.
  private owner(id: string): string {
    return this.store.getWorkItem(id)?.parentWorkItemId ?? id;
  }

  busy(id: string): boolean { return this.applying.has(this.owner(id)); }

  queueChanged(stageId: string): void {
    const stage = this.store.getStageTask(stageId);
    if (stage) stopTracking(this.store, this.owner(stage.workItemId), '你修改了会话队列');
  }

  async during<T>(run: (before: (workItemId: string) => void) => Promise<T>): Promise<T> {
    let held: string | undefined;
    try {
      return await run(workItemId => {
        const id = this.owner(workItemId);
        if (held === id) return;
        this.applying.set(id, (this.applying.get(id) ?? 0) + 1);
        held = id;
        stopTracking(this.store, id, '你在原会话有新操作');
      });
    } finally {
      if (held) {
        const left = this.applying.get(held)! - 1;
        if (left) this.applying.set(held,left);
        else this.applying.delete(held);
      }
    }
  }
}
