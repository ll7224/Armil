import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { STAGE_TEMPLATES, type StageTemplateId } from './templates.js';

export type WorkItemStatus = 'pending' | 'running' | 'completed' | 'failed';
export type StageTaskStatus = 'blocked' | 'ready' | 'claimed' | 'completed' | 'failed';

export interface WorkItem {
  id: string;
  projectId: string;
  template: StageTemplateId;
  title: string;
  goal: string;
  background?: string;
  status: WorkItemStatus;
  createdAt: string;
  updatedAt: string;
}

export interface StageTask {
  id: string;
  workItemId: string;
  seq: number;
  stageKey: string;
  capability: string;
  status: StageTaskStatus;
  owner?: string;
  leaseExpiresAt?: number;
  attempts: number;
  result?: string;
  error?: string;
  createdAt: string;
  updatedAt: string;
}

export interface NewWorkItem {
  projectId: string;
  template: StageTemplateId;
  title: string;
  goal: string;
  background?: string;
}

type Row = Record<string, unknown>;

function toWorkItem(row: Row): WorkItem {
  return {
    id: row.id as string,
    projectId: row.project_id as string,
    template: row.template as StageTemplateId,
    title: row.title as string,
    goal: row.goal as string,
    ...(row.background != null ? { background: row.background as string } : {}),
    status: row.status as WorkItemStatus,
    createdAt: row.created_at as string,
    updatedAt: row.updated_at as string,
  };
}

function toStageTask(row: Row): StageTask {
  return {
    id: row.id as string,
    workItemId: row.work_item_id as string,
    seq: row.seq as number,
    stageKey: row.stage_key as string,
    capability: row.capability as string,
    status: row.status as StageTaskStatus,
    ...(row.owner != null ? { owner: row.owner as string } : {}),
    ...(row.lease_expires_at != null ? { leaseExpiresAt: row.lease_expires_at as number } : {}),
    attempts: row.attempts as number,
    ...(row.result != null ? { result: row.result as string } : {}),
    ...(row.error != null ? { error: row.error as string } : {}),
    createdAt: row.created_at as string,
    updatedAt: row.updated_at as string,
  };
}

const CLAIMABLE = `(status = 'ready' OR (status = 'claimed' AND lease_expires_at < :now))`;

export class TaskStore {
  constructor(
    private readonly db: DatabaseSync,
    private readonly now: () => number = Date.now,
  ) {}

  createWorkItem(input: NewWorkItem): WorkItem {
    const id = randomUUID();
    const at = new Date(this.now()).toISOString();
    this.transaction(() => {
      this.db.prepare(`
        INSERT INTO work_items (id, project_id, template, title, goal, background, status, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, ?)
      `).run(id, input.projectId, input.template, input.title, input.goal, input.background ?? null, at, at);
      const insertStage = this.db.prepare(`
        INSERT INTO stage_tasks (id, work_item_id, seq, stage_key, capability, status, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `);
      STAGE_TEMPLATES[input.template].stages.forEach((stage, seq) => {
        insertStage.run(randomUUID(), id, seq, stage.key, stage.capability, seq === 0 ? 'ready' : 'blocked', at, at);
      });
    });
    return this.getWorkItem(id)!;
  }

  getWorkItem(id: string): WorkItem | undefined {
    const row = this.db.prepare('SELECT * FROM work_items WHERE id = ?').get(id) as Row | undefined;
    return row ? toWorkItem(row) : undefined;
  }

  listWorkItems(projectId?: string): WorkItem[] {
    const rows = projectId
      ? this.db.prepare('SELECT * FROM work_items WHERE project_id = ? ORDER BY created_at, id').all(projectId)
      : this.db.prepare('SELECT * FROM work_items ORDER BY created_at, id').all();
    return (rows as Row[]).map(toWorkItem);
  }

  listStageTasks(workItemId: string): StageTask[] {
    const rows = this.db.prepare('SELECT * FROM stage_tasks WHERE work_item_id = ? ORDER BY seq').all(workItemId);
    return (rows as Row[]).map(toStageTask);
  }

  getStageTask(id: string): StageTask | undefined {
    const row = this.db.prepare('SELECT * FROM stage_tasks WHERE id = ?').get(id) as Row | undefined;
    return row ? toStageTask(row) : undefined;
  }

  /** Atomic claim: succeeds only if the stage is ready or its previous lease has expired. */
  claimStage(stageId: string, owner: string, leaseMs: number): StageTask | undefined {
    const now = this.now();
    let claimed = false;
    this.transaction(() => {
      const { changes } = this.db.prepare(`
        UPDATE stage_tasks
        SET status = 'claimed', owner = :owner, lease_expires_at = :expires,
            attempts = attempts + 1, updated_at = :at
        WHERE id = :id AND ${CLAIMABLE}
      `).run({ id: stageId, owner, expires: now + leaseMs, now, at: new Date(now).toISOString() });
      claimed = changes === 1;
      if (claimed) {
        this.db.prepare(`
          UPDATE work_items SET status = 'running', updated_at = ?
          WHERE id = (SELECT work_item_id FROM stage_tasks WHERE id = ?) AND status = 'pending'
        `).run(new Date(now).toISOString(), stageId);
      }
    });
    return claimed ? this.getStageTask(stageId) : undefined;
  }

  claimNext(owner: string, leaseMs: number): StageTask | undefined {
    const candidates = this.db.prepare(`
      SELECT id FROM stage_tasks WHERE ${CLAIMABLE} ORDER BY created_at, seq LIMIT 10
    `).all({ now: this.now() }) as Array<{ id: string }>;
    for (const { id } of candidates) {
      const claimed = this.claimStage(id, owner, leaseMs);
      if (claimed) return claimed;
    }
    return undefined;
  }

  renewLease(stageId: string, owner: string, leaseMs: number): boolean {
    const now = this.now();
    const { changes } = this.db.prepare(`
      UPDATE stage_tasks SET lease_expires_at = ?, updated_at = ?
      WHERE id = ? AND owner = ? AND status = 'claimed'
    `).run(now + leaseMs, new Date(now).toISOString(), stageId, owner);
    return changes === 1;
  }

  /** Returns false when the caller no longer holds the claim, so its result must be discarded. */
  completeStage(stageId: string, owner: string, result: string): boolean {
    return this.finishStage(stageId, owner, 'completed', { result });
  }

  failStage(stageId: string, owner: string, error: string): boolean {
    return this.finishStage(stageId, owner, 'failed', { error });
  }

  private finishStage(
    stageId: string,
    owner: string,
    status: 'completed' | 'failed',
    outcome: { result?: string; error?: string },
  ): boolean {
    const at = new Date(this.now()).toISOString();
    let finished = false;
    this.transaction(() => {
      const { changes } = this.db.prepare(`
        UPDATE stage_tasks
        SET status = ?, result = ?, error = ?, lease_expires_at = NULL, updated_at = ?
        WHERE id = ? AND owner = ? AND status = 'claimed'
      `).run(status, outcome.result ?? null, outcome.error ?? null, at, stageId, owner);
      finished = changes === 1;
      if (!finished) return;

      const stage = this.getStageTask(stageId)!;
      if (status === 'failed') {
        this.setWorkItemStatus(stage.workItemId, 'failed', at);
        return;
      }
      const { changes: unblocked } = this.db.prepare(`
        UPDATE stage_tasks SET status = 'ready', updated_at = ?
        WHERE work_item_id = ? AND seq = ? AND status = 'blocked'
      `).run(at, stage.workItemId, stage.seq + 1);
      if (unblocked === 0) this.setWorkItemStatus(stage.workItemId, 'completed', at);
    });
    return finished;
  }

  private setWorkItemStatus(id: string, status: WorkItemStatus, at: string): void {
    this.db.prepare('UPDATE work_items SET status = ?, updated_at = ? WHERE id = ?').run(status, at, id);
  }

  private transaction(fn: () => void): void {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      fn();
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }
}
