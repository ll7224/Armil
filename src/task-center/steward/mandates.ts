import { randomUUID } from 'node:crypto';
import type { LocalStageExecutor } from '../local-executor.js';
import { SessionFollowUpQueueStore } from '../session-followup-queue.js';
import type { StageTask, TaskStore } from '../store.js';
import { StewardBindSchema, StewardControlSchema, type StewardMandate } from './contract.js';
import { StewardError, type StewardPreferences } from './settings.js';

const projection = `SELECT m.id,m.project_id AS projectId,m.work_item_id AS workItemId,m.stage_id AS stageId,
  (SELECT action_key FROM steward_dispatches d WHERE d.work_item_id=m.work_item_id AND d.mandate_id=m.id) AS dispatchKey,
  w.title,m.epoch,m.revision,m.state,m.reason,c.original,m.updated_at AS updatedAt
  FROM steward_mandates m JOIN steward_contracts c ON c.mandate_id=m.id AND c.revision=m.revision
  JOIN work_items w ON w.id=m.work_item_id
  JOIN steward_access a ON a.generation=m.generation AND a.purpose='manage' AND a.project_id=m.project_id
  JOIN steward_access r ON r.project_id=m.project_id AND r.purpose='read'
  WHERE (SELECT enabled FROM steward_settings)=1`;

function present(raw: unknown): StewardMandate {
  const { dispatchKey, ...m } = raw as StewardMandate;
  return dispatchKey ? { ...m, dispatchKey } : m;
}

function conflict(): never { throw new StewardError(409, '会话或托管状态已变更，请查看最新状态'); }

/** No scheduler lease. Only a live binding changes epochs; never interrupt the user's process. */
export class StewardMandates {
  private readonly db;
  private readonly queue: SessionFollowUpQueueStore;
  constructor(private readonly store: TaskStore, private readonly preferences: StewardPreferences,
    private readonly executor: LocalStageExecutor, private readonly busy?: (id: string, stageId: string) => boolean) {
    this.db = store.getDatabase();
    this.queue = new SessionFollowUpQueueStore(this.db);
  }

  private current(id: string): StewardMandate {
    const row = this.db.prepare(projection + ' AND m.id=?').get(id);
    if (!row) throw new StewardError(404, '没有可见的托管记录');
    return present(row);
  }

  get(id: string): StewardMandate {
    this.preferences.reconcile();
    return this.current(id);
  }

  list(): { items: StewardMandate[] } {
    this.preferences.reconcile();
    return { items: this.db.prepare(projection + " AND m.state<>'released' ORDER BY m.updated_at DESC,m.id").all().map(present) };
  }

  private check(workItemId: string, stageId: string, attempt?: number): StageTask {
    const item = this.store.getWorkItem(workItemId);
    if (!item || item.template !== 'session' || item.parentWorkItemId || item.archivedAt || item.status === 'completed') conflict();
    const stage = this.store.listPrimaryStageTasksByWorkItemIds([workItemId]).get(workItemId);
    const notStarted = stage?.status === 'ready' && stage.attempts === 0;
    if (!stage || stage.id !== stageId || stage.status === 'completed' || (!notStarted && !stage.attempts)
      || (attempt !== undefined && stage.attempts !== attempt)) conflict();
    if (this.busy?.(workItemId, stageId)) throw new StewardError(409, '你在原会话的操作还未结束');
    if ((!notStarted && this.executor.isSessionLeaving(stage)) || this.executor.hasExternalProcessForStage(stage))
      throw new StewardError(409, '当前会话正在交接、已结束或被外部终端占用');
    return stage;
  }

  private replay(requestId: string, request: string): StewardMandate | undefined {
    const seen = this.db.prepare('SELECT * FROM steward_controls WHERE request_id=?').get(requestId);
    if (!seen) return;
    if (seen.request !== request) conflict();
    return this.current(String(seen.mandate_id));
  }

  private record(id: string, requestId: string, request: string, at: string, original?: string): StewardMandate {
    if (original) this.db.prepare(`INSERT INTO steward_contracts
      SELECT id,revision,?,? FROM steward_mandates WHERE id=?`).run(original, at, id);
    this.db.prepare('INSERT INTO steward_controls VALUES(?,?,?)').run(requestId, id, request);
    this.store.recordStewardChanged('mandates');
    return this.current(id);
  }

  bind(raw: unknown): StewardMandate {
    const input = StewardBindSchema.safeParse(raw);
    if (!input.success) throw new StewardError(400, '请选择主会话并写下跟踪要求');
    const p = input.data, request = JSON.stringify(p);
    this.preferences.reconcile();
    return this.store.runInTransaction(() => {
      const replay = this.replay(p.requestId, request);
      if (replay) return { ...replay, acknowledged: false };
      const settings = this.preferences.read(), item = this.store.getWorkItem(p.workItemId);
      if (settings.version !== p.version) conflict();
      if (!item || !settings.enabled || !settings.projectIds.includes(item.projectId)
        || !settings.manageProjectIds?.includes(item.projectId)) throw new StewardError(403, '请先在托管范围里允许跟踪此项目');
      this.check(item.id, p.stageId, p.attempt);
      const id = randomUUID(), at = new Date().toISOString();
      const result = this.db.prepare(`INSERT INTO steward_mandates VALUES(?,?,?,?,?,1,1,'tracking','',?)
        ON CONFLICT(work_item_id) WHERE state <> 'released' DO NOTHING`)
        .run(id, item.projectId, item.id, p.stageId, this.preferences.generation(item.projectId, 'manage')!, at);
      if (!result.changes) conflict();
      return { ...this.record(id, p.requestId, request, at, p.original), acknowledged: true };
    });
  }

  control(id: string, raw: unknown): StewardMandate {
    const input = StewardControlSchema.safeParse(raw);
    if (!input.success) throw new StewardError(400, '请检查托管操作');
    const p = input.data, request = JSON.stringify({ id, ...p });
    this.preferences.reconcile();
    return this.store.runInTransaction(() => {
      const replay = this.replay(p.requestId, request);
      if (replay) return { ...replay, acknowledged: false };
      const old = this.current(id);
      if (old.state === 'released' || old.epoch !== p.epoch || old.revision !== p.revision) conflict();
      if (p.action === 'resume' || p.action === 'revise') this.check(old.workItemId, old.stageId);
      if ((p.action === 'resume' && old.state !== 'paused') || (p.action === 'pause' && old.state !== 'tracking')) conflict();
      const state = { release: 'released', pause: 'paused', resume: 'tracking', revise: old.state }[p.action];
      const reason = state === 'released' ? '已由你接手' : state === 'paused' ? old.reason || '你暂停了跟踪' : '';
      const at = new Date().toISOString();
      this.db.prepare(`UPDATE steward_mandates SET epoch=epoch+1,revision=revision+?,state=?,reason=?,updated_at=?
        WHERE id=?`).run(Number(p.action === 'revise'), state, reason, at, id);
      if (p.action === 'revise') {
        const nextRevision = old.revision + 1;
        const prevReqs = this.db.prepare(`SELECT sort_order,label,kind,check_id,case_id FROM steward_requirements
          WHERE mandate_id=? AND mandate_revision=? ORDER BY sort_order`).all(id, old.revision);
        const copy = this.db.prepare(`INSERT INTO steward_requirements
          (id,mandate_id,mandate_revision,sort_order,label,kind,check_id,case_id,created_at) VALUES(?,?,?,?,?,?,?,?,?)`);
        for (const r of prevReqs) {
          copy.run(randomUUID(), id, nextRevision, r.sort_order, r.label, r.kind, r.check_id, r.case_id, at);
        }
      }
      return { ...this.record(id, p.requestId, request, at, p.original), acknowledged: true };
    });
  }

  /** Check existing mandates in the same transaction as any follow-up action. */
  canConsume(id: string, epoch: number, revision: number, attempt: number): boolean {
    this.preferences.reconcile();
    try {
      const m = this.current(id);
      return m.state === 'tracking' && m.epoch === epoch && m.revision === revision
        && !this.queue.hasActiveItems(m.stageId)
        && !!this.check(m.workItemId, m.stageId, attempt);
    } catch (error) {
      if (error instanceof StewardError) return false;
      throw error;
    }
  }
}
