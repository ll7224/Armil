import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { STAGE_TEMPLATES, type StageTemplateId } from './templates.js';

export type WorkItemStatus = 'pending' | 'running' | 'needs_attention' | 'completed' | 'failed';
export type StageTaskStatus = 'blocked' | 'ready' | 'claimed' | 'needs_attention' | 'completed' | 'failed';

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
  attentionReason?: string;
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

export type TaskEvent =
  | { seq: number; type: 'work_item.created'; createdAt: string; payload: { workItem: WorkItem; stages: StageTask[] } }
  | { seq: number; type: 'work_item.updated'; createdAt: string; payload: { workItem: WorkItem } }
  | { seq: number; type: 'stage_task.updated'; createdAt: string; payload: { stageTask: StageTask } };

export type TaskEventType = TaskEvent['type'];

export interface Snapshot {
  seq: number;
  workItems: Array<WorkItem & { stages: StageTask[] }>;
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
    ...(row.attention_reason != null ? { attentionReason: row.attention_reason as string } : {}),
    createdAt: row.created_at as string,
    updatedAt: row.updated_at as string,
  };
}

const CLAIMABLE = `(status = 'ready' OR (status = 'claimed' AND lease_expires_at < :now))`;

export class TaskStore {
  private readonly listeners = new Set<() => void>();
  private appendedInTransaction = false;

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
      this.appendEvent('work_item.created', { workItem: this.getWorkItem(id)!, stages: this.listStageTasks(id) }, at);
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
      if (!claimed) return;
      const at = new Date(now).toISOString();
      const stage = this.getStageTask(stageId)!;
      this.appendEvent('stage_task.updated', { stageTask: stage }, at);
      const { changes: started } = this.db.prepare(`
        UPDATE work_items SET status = 'running', updated_at = ? WHERE id = ? AND status = 'pending'
      `).run(at, stage.workItemId);
      if (started === 1) this.appendEvent('work_item.updated', { workItem: this.getWorkItem(stage.workItemId)! }, at);
    });
    return claimed ? this.getStageTask(stageId) : undefined;
  }

  /**
   * Claims the oldest ready stage, optionally within one project. Expired claims are not taken here:
   * they go through `listInterruptedClaims` so the executor can inspect what the old attempt left behind.
   */
  claimNext(owner: string, leaseMs: number, projectId?: string): StageTask | undefined {
    const candidates = this.db.prepare(`
      SELECT s.id FROM stage_tasks s JOIN work_items w ON w.id = s.work_item_id
      WHERE s.status = 'ready' AND (:project IS NULL OR w.project_id = :project)
      ORDER BY s.created_at, s.seq LIMIT 10
    `).all({ project: projectId ?? null }) as Array<{ id: string }>;
    for (const { id } of candidates) {
      const claimed = this.claimStage(id, owner, leaseMs);
      if (claimed) return claimed;
    }
    return undefined;
  }

  /** Claims held by another (dead) core instance, or whose lease lapsed without this core noticing. */
  listInterruptedClaims(currentOwner: string): StageTask[] {
    const rows = this.db.prepare(`
      SELECT * FROM stage_tasks
      WHERE status = 'claimed' AND (owner IS NOT ? OR lease_expires_at < ?)
      ORDER BY created_at, seq
    `).all(currentOwner, this.now()) as Row[];
    return rows.map(toStageTask);
  }

  /** Puts an interrupted stage back in the queue; the next claim counts as a new attempt. */
  releaseStage(stageId: string, expectedOwner: string): boolean {
    const at = new Date(this.now()).toISOString();
    let released = false;
    this.transaction(() => {
      const { changes } = this.db.prepare(`
        UPDATE stage_tasks SET status = 'ready', owner = NULL, lease_expires_at = NULL, updated_at = ?
        WHERE id = ? AND owner = ? AND status = 'claimed'
      `).run(at, stageId, expectedOwner);
      released = changes === 1;
      if (released) this.appendEvent('stage_task.updated', { stageTask: this.getStageTask(stageId)! }, at);
    });
    return released;
  }

  markNeedsAttention(stageId: string, expectedOwner: string, reason: string): boolean {
    const at = new Date(this.now()).toISOString();
    let marked = false;
    this.transaction(() => {
      const { changes } = this.db.prepare(`
        UPDATE stage_tasks SET status = 'needs_attention', attention_reason = ?, lease_expires_at = NULL, updated_at = ?
        WHERE id = ? AND owner = ? AND status = 'claimed'
      `).run(reason, at, stageId, expectedOwner);
      marked = changes === 1;
      if (!marked) return;
      const stage = this.getStageTask(stageId)!;
      this.appendEvent('stage_task.updated', { stageTask: stage }, at);
      this.setWorkItemStatus(stage.workItemId, 'needs_attention', at);
    });
    return marked;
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
      this.appendEvent('stage_task.updated', { stageTask: stage }, at);
      if (status === 'failed') {
        this.setWorkItemStatus(stage.workItemId, 'failed', at);
        return;
      }
      const next = this.db.prepare(`
        SELECT id FROM stage_tasks WHERE work_item_id = ? AND seq = ? AND status = 'blocked'
      `).get(stage.workItemId, stage.seq + 1) as { id: string } | undefined;
      if (!next) {
        this.setWorkItemStatus(stage.workItemId, 'completed', at);
        return;
      }
      this.db.prepare(`UPDATE stage_tasks SET status = 'ready', updated_at = ? WHERE id = ?`).run(at, next.id);
      this.appendEvent('stage_task.updated', { stageTask: this.getStageTask(next.id)! }, at);
    });
    return finished;
  }

  /** Board state and the event seq it reflects, read in one transaction so no event falls between them. */
  snapshot(): Snapshot {
    this.db.exec('BEGIN');
    try {
      const seq = this.latestEventSeq();
      const workItems = this.listWorkItems().map(item => ({ ...item, stages: this.listStageTasks(item.id) }));
      return { seq, workItems };
    } finally {
      this.db.exec('COMMIT');
    }
  }

  latestEventSeq(): number {
    const row = this.db.prepare("SELECT seq FROM sqlite_sequence WHERE name = 'events'").get() as { seq: number } | undefined;
    return row?.seq ?? 0;
  }

  oldestEventSeq(): number | undefined {
    const row = this.db.prepare('SELECT MIN(seq) AS seq FROM events').get() as { seq: number | null };
    return row.seq ?? undefined;
  }

  listEventsAfter(seq: number, limit = 500): TaskEvent[] {
    const rows = this.db.prepare('SELECT * FROM events WHERE seq > ? ORDER BY seq LIMIT ?').all(seq, limit) as Row[];
    return rows.map(row => ({
      seq: row.seq as number,
      type: row.type as TaskEventType,
      createdAt: row.created_at as string,
      payload: JSON.parse(row.payload as string),
    }) as TaskEvent);
  }

  /** Keeps the newest `keep` events; returns how many were deleted. */
  pruneEvents(keep: number): number {
    const { changes } = this.db.prepare('DELETE FROM events WHERE seq <= ?').run(this.latestEventSeq() - keep);
    return Number(changes);
  }

  /** Called after each commit that appended events; never inside the transaction. */
  onEvents(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private appendEvent<T extends TaskEventType>(type: T, payload: Extract<TaskEvent, { type: T }>['payload'], at: string): void {
    this.db.prepare('INSERT INTO events (type, payload, created_at) VALUES (?, ?, ?)').run(type, JSON.stringify(payload), at);
    this.appendedInTransaction = true;
  }

  private setWorkItemStatus(id: string, status: WorkItemStatus, at: string): void {
    this.db.prepare('UPDATE work_items SET status = ?, updated_at = ? WHERE id = ?').run(status, at, id);
    this.appendEvent('work_item.updated', { workItem: this.getWorkItem(id)! }, at);
  }

  private transaction(fn: () => void): void {
    this.appendedInTransaction = false;
    this.db.exec('BEGIN IMMEDIATE');
    try {
      fn();
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      this.appendedInTransaction = false;
      throw error;
    }
    if (this.appendedInTransaction) {
      this.appendedInTransaction = false;
      for (const listener of this.listeners) listener();
    }
  }
}
