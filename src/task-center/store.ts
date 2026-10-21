/**
 * 任务中心存储 (Task Store)
 *
 * 职责：
 * 1. 持久化工作项（work_items）与其阶段任务（stage_tasks），所有状态转移都在 SQLite 事务内完成；
 * 2. 认领 / 续租 / 完成都带「持有者」条件，失去认领的一方无法再写入结果；
 * 3. 每次状态变更在同一事务内追加一条事件（events），提交后通知订阅者，供 SSE 推送与断线补发。
 */
import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { STAGE_TEMPLATES, type StageTemplateId } from './templates.js';

/**
 * 工作项状态：
 * - pending：已发布，尚无阶段被认领
 * - running：至少一个阶段开始执行
 * - needs_attention：某阶段待人处理（重启无法确认结果、预算耗尽等），不会自动推进
 * - completed / failed：终态
 */
export type WorkItemStatus = 'pending' | 'running' | 'needs_attention' | 'completed' | 'failed';

/**
 * 阶段任务状态：
 * - blocked：前一阶段未完成
 * - ready：可被认领
 * - claimed：已被某核心认领、执行中（受租约保护）
 * - needs_attention：待人处理，原因见 attentionReason
 * - completed / failed：终态
 */
export type StageTaskStatus = 'blocked' | 'ready' | 'claimed' | 'needs_attention' | 'completed' | 'failed';

/** 一件要完成的事，由手动发布或 Issue 准入产生 */
export interface WorkItem {
  id: string;
  projectId: string;
  /** 套用的内置阶段模板 */
  template: StageTemplateId;
  title: string;
  goal: string;
  background?: string;
  status: WorkItemStatus;
  /** ISO 8601 时间 */
  createdAt: string;
  updatedAt: string;
}

/** 工作项中的一个阶段；同一时刻最多一个持有者 */
export interface StageTask {
  id: string;
  workItemId: string;
  /** 在模板中的顺序，从 0 开始；前一阶段完成后才解锁下一阶段 */
  seq: number;
  /** 阶段标识，例如 classify / test / report */
  stageKey: string;
  /** 执行该阶段所需的能力，用于匹配 Agent */
  capability: string;
  status: StageTaskStatus;
  /** 当前或最后一个持有者（核心实例 id） */
  owner?: string;
  /** 租约到期时间（毫秒时间戳）；过期后由调度器核对并接管 */
  leaseExpiresAt?: number;
  /** 已认领次数，每次认领 +1 */
  attempts: number;
  /** 完成时的输出 */
  result?: string;
  /** 失败时的错误信息 */
  error?: string;
  /** 转为待人处理的原因 */
  attentionReason?: string;
  createdAt: string;
  updatedAt: string;
}

/** 发布工作项的入参 */
export interface NewWorkItem {
  projectId: string;
  template: StageTemplateId;
  title: string;
  goal: string;
  background?: string;
}

/** 看板事件：每条带单调递增的 seq，payload 为变更后的完整实体，客户端直接覆盖即可 */
export type TaskEvent =
  | { seq: number; type: 'work_item.created'; createdAt: string; payload: { workItem: WorkItem; stages: StageTask[] } }
  | { seq: number; type: 'work_item.updated'; createdAt: string; payload: { workItem: WorkItem } }
  | { seq: number; type: 'stage_task.updated'; createdAt: string; payload: { stageTask: StageTask } };

export type TaskEventType = TaskEvent['type'];

/** 看板快照：workItems 反映的正是 seq 之前（含）全部事件后的状态 */
export interface Snapshot {
  /** 快照对应的最新事件序号；订阅 SSE 时以此为 Last-Event-ID */
  seq: number;
  workItems: Array<WorkItem & { stages: StageTask[] }>;
}

/** SQLite 返回的原始行 */
type Row = Record<string, unknown>;

/** 数据库行 → WorkItem；NULL 列转为缺省字段 */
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

/** 数据库行 → StageTask；NULL 列转为缺省字段 */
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

/** 可被 claimStage 认领的条件：就绪，或已认领但租约过期（需配合 :now 参数） */
const CLAIMABLE = `(status = 'ready' OR (status = 'claimed' AND lease_expires_at < :now))`;

export class TaskStore {
  /** 事件订阅者：在追加了事件的事务提交后调用 */
  private readonly listeners = new Set<() => void>();
  /** 当前事务是否追加过事件，决定提交后是否通知订阅者 */
  private appendedInTransaction = false;

  /**
   * @param db 已完成迁移的数据库连接
   * @param now 时钟，测试中可注入以模拟租约过期
   */
  constructor(
    private readonly db: DatabaseSync,
    private readonly now: () => number = Date.now,
  ) {}

  /** 创建工作项并按模板生成阶段：第一个阶段为 ready，其余 blocked */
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

  /** 按创建时间列出工作项；传 projectId 时只列该项目 */
  listWorkItems(projectId?: string): WorkItem[] {
    const rows = projectId
      ? this.db.prepare('SELECT * FROM work_items WHERE project_id = ? ORDER BY created_at, id').all(projectId)
      : this.db.prepare('SELECT * FROM work_items ORDER BY created_at, id').all();
    return (rows as Row[]).map(toWorkItem);
  }

  /** 按 seq 顺序列出某工作项的全部阶段 */
  listStageTasks(workItemId: string): StageTask[] {
    const rows = this.db.prepare('SELECT * FROM stage_tasks WHERE work_item_id = ? ORDER BY seq').all(workItemId);
    return (rows as Row[]).map(toStageTask);
  }

  getStageTask(id: string): StageTask | undefined {
    const row = this.db.prepare('SELECT * FROM stage_tasks WHERE id = ?').get(id) as Row | undefined;
    return row ? toStageTask(row) : undefined;
  }

  /**
   * 原子认领：仅当阶段就绪、或上一个租约已过期时成功；靠条件 UPDATE 的影响行数判断是否抢到。
   * 首次认领时把工作项从 pending 推进到 running。
   * @returns 认领后的阶段；未抢到返回 undefined
   */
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
   * 认领最早的就绪阶段，可限定项目。这里不接管租约过期的认领：
   * 那些要经过 listInterruptedClaims，由执行器先核对上一次尝试留下了什么。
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

  /**
   * 需要核对的中断认领：由其他（已死的）核心实例持有，或租约已过期。
   * 有核心锁保证单实例，因此「其他实例持有」一定是孤儿。
   */
  listInterruptedClaims(currentOwner: string): StageTask[] {
    const rows = this.db.prepare(`
      SELECT * FROM stage_tasks
      WHERE status = 'claimed' AND (owner IS NOT ? OR lease_expires_at < ?)
      ORDER BY created_at, seq
    `).all(currentOwner, this.now()) as Row[];
    return rows.map(toStageTask);
  }

  /**
   * 把中断的阶段放回队列；下一次认领记为新的一次尝试。
   * @param expectedOwner 必须仍是该持有者，防止释放别人刚接手的认领
   */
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

  /**
   * 把阶段与所属工作项转为「待人处理」，记录原因；之后不会再被自动认领。
   * @param expectedOwner 必须仍是该持有者
   */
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

  /** 续租；返回 false 表示已失去认领，调用方应立刻中止执行。续租不产生事件，避免刷屏 */
  renewLease(stageId: string, owner: string, leaseMs: number): boolean {
    const now = this.now();
    const { changes } = this.db.prepare(`
      UPDATE stage_tasks SET lease_expires_at = ?, updated_at = ?
      WHERE id = ? AND owner = ? AND status = 'claimed'
    `).run(now + leaseMs, new Date(now).toISOString(), stageId, owner);
    return changes === 1;
  }

  /** 提交阶段结果并解锁下一阶段；返回 false 表示调用方已不再持有认领，结果必须丢弃 */
  completeStage(stageId: string, owner: string, result: string): boolean {
    return this.finishStage(stageId, owner, 'completed', { result });
  }

  /** 标记阶段失败，工作项随之失败；后续阶段保持 blocked */
  failStage(stageId: string, owner: string, error: string): boolean {
    return this.finishStage(stageId, owner, 'failed', { error });
  }

  /** completeStage / failStage 的公共实现：带持有者条件写入终态，并推进或结束工作项 */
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

  /** 看板状态与其对应的事件序号；在同一读事务内读取，二者之间不会夹着别的事件 */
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

  /** 已分配过的最大事件序号（取自 AUTOINCREMENT 计数，清理旧事件后也不回退） */
  latestEventSeq(): number {
    const row = this.db.prepare("SELECT seq FROM sqlite_sequence WHERE name = 'events'").get() as { seq: number } | undefined;
    return row?.seq ?? 0;
  }

  /** 仍保留的最小事件序号；没有事件时返回 undefined */
  oldestEventSeq(): number | undefined {
    const row = this.db.prepare('SELECT MIN(seq) AS seq FROM events').get() as { seq: number | null };
    return row.seq ?? undefined;
  }

  /** 读取 seq 之后的事件（不含 seq），一次最多 limit 条，供 SSE 分批补发 */
  listEventsAfter(seq: number, limit = 500): TaskEvent[] {
    const rows = this.db.prepare('SELECT * FROM events WHERE seq > ? ORDER BY seq LIMIT ?').all(seq, limit) as Row[];
    return rows.map(row => ({
      seq: row.seq as number,
      type: row.type as TaskEventType,
      createdAt: row.created_at as string,
      payload: JSON.parse(row.payload as string),
    }) as TaskEvent);
  }

  /** 只保留最新的 keep 条事件；返回删除条数 */
  pruneEvents(keep: number): number {
    const { changes } = this.db.prepare('DELETE FROM events WHERE seq <= ?').run(this.latestEventSeq() - keep);
    return Number(changes);
  }

  /**
   * 订阅「有新事件」通知：只在追加了事件的事务提交后调用，绝不在事务内调用。
   * @returns 取消订阅函数
   */
  onEvents(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** 在当前事务内追加一条事件 */
  private appendEvent<T extends TaskEventType>(type: T, payload: Extract<TaskEvent, { type: T }>['payload'], at: string): void {
    this.db.prepare('INSERT INTO events (type, payload, created_at) VALUES (?, ?, ?)').run(type, JSON.stringify(payload), at);
    this.appendedInTransaction = true;
  }

  /** 更新工作项状态并追加事件；必须在事务内调用 */
  private setWorkItemStatus(id: string, status: WorkItemStatus, at: string): void {
    this.db.prepare('UPDATE work_items SET status = ?, updated_at = ? WHERE id = ?').run(status, at, id);
    this.appendEvent('work_item.updated', { workItem: this.getWorkItem(id)! }, at);
  }

  /**
   * 写事务包装：BEGIN IMMEDIATE 立即拿写锁，避免多连接并发时的升级死锁；
   * 提交成功且追加过事件时通知订阅者，回滚则不通知。
   */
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
