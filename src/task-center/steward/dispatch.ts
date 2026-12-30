import { createHash, randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { ProjectConfig } from '../config.js';
import type { IntakeQueueItem, IntakeQueueService, IntakeResolvedAgent } from '../intake-queue.js';
import type { MobilePushEvent } from '../push-relay.js';
import type { TaskStore, WorkItem } from '../store.js';
import { canonicalizeDirectory } from '../project-registry.js';
import { StewardDispatchRequestSchema, type StewardDispatch, type StewardDispatchOptions,
  type StewardDispatchRequest, type StewardMessage } from './contract.js';
import { isActivelyManagedWorkItem } from './attention.js';
import { checkActiveDirectiveBlock } from './directives.js';
import { StewardError, webhookDigest, type StewardPreferences } from './settings.js';

export const STEWARD_DISPATCH_KEY_PREFIX = 'steward:dispatch:';
type Draft = StewardMessage['draft'];
type Part = Draft['parts'][number];
type DispatchRow = {
  action_key: string; client_message_id: string; project_id: string;
  read_generation: number; manage_generation: number; dispatch_generation: number;
  title: string; goal: string; original: string; requested_engine: string | null; requested_agent_id: string | null;
  excluded_engines_json: string; workspace_mode: 'worktree' | 'local'; queue_item_id: string | null;
  state: StewardDispatch['state']; request_json: string | null;
};
type Refusal = {
  allow: false; queueStatus: 'cancelled' | 'failed'; dispatchState: 'cancelled' | 'blocked' | 'failed'; reason: string;
};
type Decision = Refusal | {
  allow: true; agent: IntakeResolvedAgent; allowedAgentIds: string[]; permissionMode: 'auto' | 'default';
};
type FailurePoint = 'beforeEnqueue' | 'afterEnqueue' | 'paused' | 'beforeDequeue';
interface DispatchDeps {
  store: TaskStore;
  preferences: StewardPreferences;
  queue: IntakeQueueService;
  projects: () => readonly ProjectConfig[];
  isGitRepo: (dir: string) => boolean;
  fault?: (point: FailurePoint, key: string) => void;
}
const now = () => new Date().toISOString();
const digest = (s: string) => createHash('sha256').update(s).digest('hex');
const revoked = '派发授权已撤回';
const notGit = '项目不是 Git 仓库，无法创建隔离 Worktree。未改用本地目录。';
const reject = (reason: string, cancel = false): Refusal => ({
  allow: false, queueStatus: cancel ? 'cancelled' : 'failed', dispatchState: cancel ? 'cancelled' : 'blocked', reason,
});

// Shared by the guard, startup recovery and every outbound attempt, including retries after a scope edit.
const authorized = `FROM steward_dispatches d
  JOIN steward_access r ON r.project_id=d.project_id AND r.purpose='read' AND r.generation=d.read_generation
  JOIN steward_access m ON m.project_id=d.project_id AND m.purpose='manage' AND m.generation=d.manage_generation
  JOIN steward_dispatch_access a ON a.project_id=d.project_id AND a.generation=d.dispatch_generation
  WHERE (SELECT enabled FROM steward_settings)=1 AND r.canonical_dir=a.canonical_dir AND m.canonical_dir=a.canonical_dir
    AND d.action_key=?`;

export function stewardWebhookAllowed(db: DatabaseSync, key: string, hook: { id: string; url: string }): boolean {
  const row = db.prepare(`SELECT a.allowed_webhooks_json ${authorized} AND d.state='dispatched'
    AND EXISTS (SELECT 1 FROM session_intake_queue q WHERE q.id=d.queue_item_id AND q.idempotency_key=d.action_key)`).get(key);
  if (!row) return false;
  const allowed: { id: string; urlSha256: string }[] = JSON.parse(String(row.allowed_webhooks_json));
  return allowed.some(h => h.id === hook.id && h.urlSha256 === webhookDigest(hook.url));
}

export function protectStewardPush(db: DatabaseSync, item: Pick<WorkItem,'id'|'parentWorkItemId'>,
  event?: MobilePushEvent): MobilePushEvent | undefined {
  if (event?.summary === undefined) return event;
  const managed = isActivelyManagedWorkItem(db, item.id, item.parentWorkItemId)
    || Boolean(db.prepare('SELECT 1 FROM steward_dispatches WHERE work_item_id IN (?,?)')
      .get(item.id, item.parentWorkItemId ?? item.id));
  if (!managed) return event;
  const { summary: _, ...privateEvent } = event;
  return privateEvent;
}

/** Call inside the same transaction that closes the queue row. Never rewrite a sent action. */
export function finishStewardDispatch(store: TaskStore, key: string, queueId: string | null,
  state: Refusal['dispatchState'], reason: string): void {
  const result = store.getDatabase().prepare(`UPDATE steward_dispatches SET state=?,reason=?,queue_item_id=?,updated_at=?
    WHERE action_key=? AND state IN ('pending','queued') AND (queue_item_id IS NULL OR queue_item_id=?)`)
    .run(state,reason,queueId,now(),key,queueId);
  if (result.changes) store.recordStewardChanged('dispatches');
}

// Resolve an alias at read time: the original can still be waiting for a slot when the duplicate arrives.
const summary = `SELECT d.action_key AS actionKey,d.client_message_id AS clientMessageId,d.project_id AS projectId,
  d.state,d.title,coalesce(nullif(d.reason,''),t.reason,'') AS reason,
  CASE WHEN d.state='reused' THEN t.state END AS reusedState,d.created_at AS createdAt,d.requested_engine AS requestedEngine,
  d.reused_action_key AS reusedActionKey,t.queue_item_id AS queueItemId,w.id AS workItemId,
  t.stage_id AS stageId,t.mandate_id AS mandateId,
  (q.status='completed' OR w.status='completed') AS completed
  FROM steward_dispatches d JOIN steward_access r ON r.project_id=d.project_id
    AND r.purpose='read' AND r.generation=d.read_generation
  LEFT JOIN steward_dispatches t ON t.action_key=coalesce(d.reused_action_key,d.action_key)
  LEFT JOIN session_intake_queue q ON q.id=t.queue_item_id
  LEFT JOIN work_items w ON w.id=t.work_item_id AND w.deleted_at IS NULL
  WHERE (SELECT enabled FROM steward_settings)=1`;

export function dispatchSummaries(db: DatabaseSync, messageId?: string): StewardDispatch[] {
  const rows = messageId
    ? db.prepare(summary+' AND d.client_message_id=? ORDER BY d.rowid DESC').all(messageId)
    : db.prepare(summary+' ORDER BY d.created_at DESC,d.rowid DESC LIMIT 100').all();
  return rows.map(({completed,...row}) => ({
    ...Object.fromEntries(Object.entries(row).filter(([,v]) => v != null)),
    ...(completed ? { completed:true } : {}),
  } as StewardDispatch));
}

export class StewardDispatchService {
  private readonly db;
  private readonly enqueue;
  private readonly unsubscribe;
  constructor(private readonly deps: DispatchDeps) {
    this.db = deps.store.getDatabase();
    this.enqueue = deps.queue.installStewardDispatchGuard(this);
    // Registry hide/repoint also revokes permissions. Release keep-awake only AFTER its transaction commits.
    const version = this.db.prepare('SELECT version FROM steward_settings');
    let current = version.get()!.version;
    this.unsubscribe = deps.store.onEvents(() => {
      const next = version.get()!.version;
      if (next !== current) {
        current = next;
        deps.queue.reconcileKeepAwake();
      }
    });
  }

  dispose(): void {
    this.unsubscribe();
    this.deps.queue.removeStewardDispatchGuard(this);
  }

  options(): StewardDispatchOptions {
    this.deps.preferences.reconcile();
    const { projectIds } = this.deps.preferences.read();
    return {
      projects: this.deps.projects().filter(p => projectIds.includes(p.id)).map(p => ({
        projectId:p.id, isGitRepo:this.deps.isGitRepo(p.workspaceDir),
        engines:[...new Set(this.deps.queue.listEligibleAgents(p.id).map(a => a.engine))],
      })),
      webhooks: this.db.prepare('SELECT id,label,url FROM outbound_webhooks WHERE enabled=1 ORDER BY label').all()
        .map(h => ({ id:String(h.id), label:String(h.label), host:new URL(String(h.url)).host, urlSha256:webhookDigest(String(h.url)) })),
    };
  }

  list() {
    this.deps.preferences.reconcile();
    return { items: dispatchSummaries(this.db) };
  }

  private lookup(key: string) {
    return this.db.prepare('SELECT * FROM steward_dispatches WHERE action_key=?').get(key) as DispatchRow | undefined;
  }

  /** Do not collapse similar texts, or cross a grant, deleted session, terminal attempt or revoked controller. */
  private active(projectId: string, generation: number, fingerprint: string) {
    return this.db.prepare(`SELECT d.action_key FROM steward_dispatches d
      LEFT JOIN session_intake_queue q ON q.idempotency_key=d.action_key
      LEFT JOIN work_items w ON w.id=d.work_item_id
      LEFT JOIN steward_mandates m ON m.id=d.mandate_id
      WHERE d.project_id=? AND d.dispatch_generation=? AND d.request_fingerprint=?
        AND ((d.state IN ('pending','queued') AND (q.status IS NULL OR q.status='queued'))
        OR (d.state='dispatched' AND w.id IS NOT NULL AND w.archived_at IS NULL AND w.deleted_at IS NULL
          AND w.stopped_at IS NULL AND w.status NOT IN ('completed','failed')
          AND (q.status IN ('running','queued','awaiting_human') OR (q.id IS NULL AND m.state IN ('tracking','paused')))))
      ORDER BY d.rowid DESC LIMIT 1`).get(projectId,generation,fingerprint)?.action_key;
  }

  /** Synchronous ledger write, in the message transaction. Missing authority is a result, not a latent job. */
  reserve(clientId: string, draft: Draft, part: Part, manual?: StewardDispatchRequest): string {
    const { projectId, source, requestedEngine } = part;
    const { preferences, store } = this.deps;
    const read = preferences.generation(projectId,'read');
    if (!read) throw new StewardError(403,'项目不在可读范围');
    const manage = preferences.generation(projectId,'manage');
    const grant = this.db.prepare('SELECT generation FROM steward_dispatch_access WHERE project_id=?').get(projectId);
    const generation = Number(grant?.generation ?? 0);
    const project = this.deps.projects().find(p => p.id === projectId);
    const keySource = manual ? 'manual\0'+manual.requestId : clientId;
    const key = STEWARD_DISPATCH_KEY_PREFIX + digest(keySource+'\0'+projectId).slice(0,32);
    const shared = draft.shared;
    const notes = manual ? draft.unassigned ?? [] : [];
    const agent = manual?.requestedAgentId;
    const fingerprint = digest(JSON.stringify([source,shared,notes,requestedEngine,agent,part.excludedEngines,'worktree']));
    const reuse = this.active(projectId,generation,fingerprint);
    if (reuse && manual?.forceNew) throw new StewardError(409,'原委托仍在进行，请到原会话查看');
    const projectLabel = [project?.name,projectId].find(label => label && source.toLowerCase().startsWith(label.toLowerCase()));
    const short = projectLabel ? source.slice(projectLabel.length).replace(/^(?:项目)?[\s：:]+/,'') : source;
    // A trailing comma may separate a shared constraint. Keep the original intact, not the separator in the title.
    const title = short.split(/[。！？；\n]/)[0].trim().replace(/[，,]+$/,'').replace(/\s+/g,' ').slice(0,160).trim()
      || source.trim().slice(0,160).trim();
    const goal = [
      `项目：${project?.name ?? projectId}（${projectId}） · 隔离 Worktree`,
      `用户原话：${source}`,
      ...(shared.length ? [(/^(?:共同约束|共同限制)[：:]/.test(shared[0]) ? '' : '共同约束：')+shared.join('')] : []),
      ...(notes.length ? ['确认附带的未分配原话（仅作限制，不扩大任务）：'+notes.join('')] : []),
      `执行引擎：${requestedEngine ?? '本会话指定的授权引擎'}${agent ? ' / '+agent : ''}`,
      '禁止自动提交、合并、推送或发布；遇到需要审批的操作请等待本人决定。',
      '验收标准：逐项核对原话中的目标与限制，交付成果、验证步骤、实际结果和未验证项。',
    ].join('\n');
    const directiveBlock = checkActiveDirectiveBlock(this.db, projectId, `${title}\n${source}`);
    const reason = !manage || !grant || !project ? '请在托管范围内允许此项目派发'
      : directiveBlock ? directiveBlock.reason
      : !reuse && !this.deps.isGitRepo(project.workspaceDir) ? notGit : '';
    const at = now();
    this.db.prepare(`INSERT INTO steward_dispatches
      (action_key,client_message_id,project_id,read_generation,manage_generation,dispatch_generation,
       request_fingerprint,title,original,goal,shared_json,requested_engine,requested_agent_id,excluded_engines_json,
       state,reason,reused_action_key,request_id,request_json,created_at,updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
      key,clientId,projectId,read,manage ?? 0,generation,fingerprint,title,source,goal,JSON.stringify(shared),
      requestedEngine ?? null,agent ?? null,JSON.stringify(part.excludedEngines ?? []),
      reason ? 'blocked' : reuse ? 'reused' : 'pending',reason,reuse ?? null,manual?.requestId ?? null,
      manual ? JSON.stringify(manual) : null,at,at);
    store.recordStewardChanged('dispatches');
    return key;
  }

  manual(raw: unknown): StewardDispatch {
    const input = StewardDispatchRequestSchema.safeParse(raw);
    if (!input.success) throw new StewardError(400,'请指定消息和要派发的项目');
    const p = input.data;
    this.deps.preferences.reconcile();
    let replayed = false;
    const key = this.deps.store.runInTransaction(() => {
      const existing = this.db.prepare('SELECT action_key,request_json FROM steward_dispatches WHERE request_id=?').get(p.requestId);
      if (existing) {
        if (existing.request_json !== JSON.stringify(p)) throw new StewardError(409,'派发请求已用于其他内容');
        replayed = true;
        return String(existing.action_key);
      }
      const settings = this.deps.preferences.read();
      if (!settings.enabled || !settings.dispatchProjectIds?.includes(p.projectId)) throw new StewardError(403,'项目未授权派发');
      if (p.version !== settings.version) throw new StewardError(409,'设置已变更，请核对范围');
      const row = this.db.prepare('SELECT scope,draft,state FROM steward_messages WHERE client_id=?').get(p.clientMessageId);
      if (!row || row.state === 'pending' || !(JSON.parse(String(row.scope)) as [string,number][])
        .every(([id,g]) => this.deps.preferences.generation(id,'read') === g)) throw new StewardError(409,'消息或范围已变更');
      const draft: Draft = JSON.parse(String(row.draft));
      const part = draft.parts.find(t => t.projectId === p.projectId);
      if (!part || part.kind !== 'draft' || !(part.dispatchable || part.manualDispatch))
        throw new StewardError(409,'请重新明确交代要执行的工作');
      const previous = dispatchSummaries(this.db,p.clientMessageId).find(d => d.projectId === p.projectId);
      if (p.forceNew && !previous?.completed) throw new StewardError(409,'仅已完成的工作可再派一次');
      if (!p.forceNew && previous?.completed) throw new StewardError(409,'请明确选择再派一次');
      return this.reserve(p.clientMessageId,draft,part,p);
    });
    this.flushPending([key]);
    const result = dispatchSummaries(this.db,p.clientMessageId).find(d => d.actionKey === key);
    if (!result) throw new StewardError(409,'派发范围已变更');
    const acknowledged = !replayed && (result.state === 'pending' || result.state === 'queued' || result.state === 'dispatched');
    return { ...result, acknowledged };
  }

  private access(row: DispatchRow) {
    const grant = this.db.prepare(`SELECT a.canonical_dir,a.allowed_engines_json ${authorized}`).get(row.action_key);
    const project = this.deps.projects().find(p => p.id === row.project_id);
    if (!grant || !project || canonicalizeDirectory(project.workspaceDir) !== grant.canonical_dir) return;
    return { project, engines: JSON.parse(String(grant.allowed_engines_json)) as string[] };
  }

  /** A cancelled queue row consumes this key too, including on a manual retry after a lost response. */
  private syncExisting(row: DispatchRow): boolean {
    const item = this.db.prepare('SELECT * FROM session_intake_queue WHERE idempotency_key = ?').get(row.action_key);
    if (row.queue_item_id && item?.id !== row.queue_item_id) {
      const reason = '队列幂等键与派发记录不符';
      const at = now();
      const updated = this.db.prepare(`UPDATE session_intake_queue SET status='failed',last_error=?,finished_at=?,updated_at=?
        WHERE id=? AND status IN ('queued','needs_routing') AND dispatched_at IS NULL`).run(reason,at,at,row.queue_item_id);
      finishStewardDispatch(this.deps.store,row.action_key,row.queue_item_id,updated.changes ? 'blocked' : 'cancelled',reason);
      return true;
    }
    if (!item) return false;
    const state = item.status === 'failed' ? 'failed' : item.status === 'cancelled' || item.status === 'needs_routing'
      ? 'cancelled' : item.status === 'queued' && !item.dispatched_at ? 'queued' : 'dispatched';
    if (row.state !== state || row.queue_item_id !== item.id) {
      const change = this.db.prepare(`UPDATE steward_dispatches SET state=?,queue_item_id=?,work_item_id=?,stage_id=?,reason=?,updated_at=?
        WHERE action_key=? AND state IN ('pending','queued')`)
        .run(state,item.id,item.work_item_id,item.stage_id,item.last_error ?? '',now(),row.action_key);
      if (change.changes) this.deps.store.recordStewardChanged('dispatches');
    }
    return true;
  }

  /** Recover existing rows first. Unlike external keys, even a cancelled row consumes a steward key forever. */
  reconcilePendingDispatches(): void {
    this.deps.preferences.reconcile();
    const { store, queue } = this.deps;
    const pending = store.runInTransaction(() => {
      const missing: string[] = [];
      const rows = this.db.prepare("SELECT * FROM steward_dispatches WHERE state IN ('pending','queued') ORDER BY rowid").all() as unknown as DispatchRow[];
      for (const row of rows) {
        if (this.syncExisting(row)) continue;
        if (row.state === 'pending' && this.access(row)) missing.push(row.action_key);
        else finishStewardDispatch(store,row.action_key,null,'cancelled',row.state === 'queued' ? '原队列项不存在' : revoked);
      }
      const at = now();
      const orphans = this.db.prepare(`UPDATE session_intake_queue SET status='cancelled',last_error='缺少有效派发记录',finished_at=?,updated_at=?
        WHERE status IN ('queued','needs_routing') AND dispatched_at IS NULL AND idempotency_key GLOB ?
          AND NOT EXISTS (SELECT 1 FROM steward_dispatches d WHERE d.action_key=session_intake_queue.idempotency_key
            AND d.state IN ('pending','queued'))`).run(at,at,STEWARD_DISPATCH_KEY_PREFIX+'*');
      if (orphans.changes) store.recordStewardChanged('dispatches');
      return missing;
    });
    this.flushPending(pending);
    if (this.db.prepare("SELECT 1 FROM session_intake_queue WHERE status='queued' AND idempotency_key GLOB ?")
      .get(STEWARD_DISPATCH_KEY_PREFIX+'*')) queue.dispatchAvailable();
    else queue.reconcileKeepAwake();
  }

  flushPending(keys: string[]): void {
    if (this.db.isTransaction) throw new Error('必须在消息事务提交后入队');
    const { store, queue, fault } = this.deps;
    for (const key of keys) {
      const row = this.lookup(key);
      if (!row || row.state !== 'pending') continue;
      fault?.('beforeEnqueue',key);
      if (!this.access(row)) {
        store.runInTransaction(() => finishStewardDispatch(store,key,null,'cancelled',revoked));
        continue;
      }
      let result;
      try {
        result = this.enqueue({
          idempotencyKey:key, title:row.title, goal:row.goal, projectId:row.project_id,
          agentId:row.requested_agent_id ?? undefined, workspaceMode:row.workspace_mode,
          lifecycleMode:store.getCollaborationDefault(row.project_id)?.policy.lifecycleMode ?? queue.getSettings().defaultLifecycleMode,
          deliveryAction:'ready_for_review',
        });
      } catch {
        // A post-commit listener can throw after insertion. An existing row must be reconciled, never resent.
        if (this.db.prepare('SELECT 1 FROM session_intake_queue WHERE idempotency_key=?').get(key)) throw new Error('入队回执中断，请重启对账');
        store.runInTransaction(() => finishStewardDispatch(store,key,null,'failed','入队失败，请核对项目与权限'));
        continue;
      }
      fault?.('afterEnqueue',key);
      store.runInTransaction(() => {
        if (result.deduplicated) {
          this.syncExisting(row);
          return;
        }
        const changed = this.db.prepare(`UPDATE steward_dispatches SET queue_item_id=?,state='queued',updated_at=?
          WHERE action_key=? AND state='pending'`).run(result.item.id,now(),key);
        if (changed.changes) store.recordStewardChanged('dispatches');
      });
      if (queue.getSettings().paused) fault?.('paused',key);
    }
  }

  beforeDequeue(key: string): void { this.deps.fault?.('beforeDequeue',key); }

  // An already delivered session may resume after revocation, but must never resume a different work item.
  canResume(item: IntakeQueueItem): boolean {
    return !!this.db.prepare(`SELECT 1 FROM steward_dispatches WHERE action_key=? AND state='dispatched'
      AND queue_item_id=? AND work_item_id=? AND project_id=? AND stage_id=?`)
      .get(item.idempotencyKey!,item.id,item.workItemId ?? null,item.projectId ?? null,item.stageId ?? null);
  }

  /** The queue calls this with a fresh row under BEGIN IMMEDIATE. Refusals must commit, not throw. */
  guard(item: IntakeQueueItem, key = item.idempotencyKey): Decision {
    if (!key || item.idempotencyKey !== key) return reject('队列幂等键与派发记录不符');
    const row = this.lookup(key);
    if (!row || !['pending','queued'].includes(row.state)) return reject('没有有效派发记录',true);
    if (row.project_id !== item.projectId || row.goal !== item.goal || row.workspace_mode !== item.workspaceMode
      || row.title !== item.title || row.requested_agent_id !== (item.agentId ?? null)
      || (row.queue_item_id && row.queue_item_id !== item.id) || item.workspaceBaseRef || item.model || item.effort)
      return reject('队列内容与派发记录不符');
    const access = this.access(row);
    if (!access) return reject(revoked,true);
    const directiveBlock = checkActiveDirectiveBlock(this.db, row.project_id, `${row.title}\n${row.original}`);
    if (directiveBlock) return reject(directiveBlock.reason, false);
    if (row.workspace_mode !== 'worktree' || !this.deps.isGitRepo(access.project.workspaceDir)) return reject(notGit);
    const excluded: string[] = JSON.parse(row.excluded_engines_json);
    const eligible = this.deps.queue.listEligibleAgents(row.project_id)
      .filter(a => access.engines.includes(a.engine) && !excluded.includes(a.engine));
    const agent = eligible.find(a => (!row.requested_engine || row.requested_engine === a.engine)
      && (!row.requested_agent_id || row.requested_agent_id === a.id));
    if (!agent) return reject(`${row.requested_engine ?? row.requested_agent_id ?? '项目'} 没有可用且已授权的引擎`);
    return { allow:true, agent, allowedAgentIds:eligible.map(a => a.id),
      permissionMode:agent.permissionMode === 'default' ? 'default' : 'auto' };
  }

  bind(item: IntakeQueueItem, work: WorkItem, stageId: string): void {
    const key = item.idempotencyKey!, at = now(), id = randomUUID();
    const row = this.lookup(key)!;
    const changed = this.db.prepare(`UPDATE steward_dispatches SET state='dispatched',queue_item_id=?,work_item_id=?,
      stage_id=?,mandate_id=?,updated_at=? WHERE action_key=? AND state IN ('pending','queued')`)
      .run(item.id,work.id,stageId,id,at,key);
    if (!changed.changes) throw new Error('派发记录已变化');
    this.db.prepare("INSERT INTO steward_mandates VALUES(?,?,?,?,?,1,1,'tracking','',?)")
      .run(id,work.projectId,work.id,stageId,row.manage_generation,at);
    this.db.prepare('INSERT INTO steward_contracts VALUES(?,1,?,?)').run(id,row.goal,at);
    this.db.prepare("INSERT INTO steward_actions VALUES(?,?,1,1,0,'sent')").run(key,id);
    this.deps.store.recordStewardChanged('mandates');
    this.deps.store.recordStewardChanged('dispatches');
  }

  /** ST-14：当项目纠偏阻止尚未出队的派发时，在单事务内同时中止派发记录与排队项，避免滞留队列。 */
  cancelBlockedDispatch(actionKey: string, reason: string): boolean {
    let cancelled = false;
    this.deps.store.runInTransaction(() => {
      const row = this.lookup(actionKey);
      if (!row || !['pending', 'queued'].includes(row.state)) return;
      const at = now();
      this.db.prepare(`UPDATE session_intake_queue SET status='cancelled', last_error=?, finished_at=?, updated_at=?
        WHERE dispatched_at IS NULL AND status IN ('queued','needs_routing')
          AND (idempotency_key=? OR id=?)`).run(reason, at, at, actionKey, row.queue_item_id ?? '');
      finishStewardDispatch(this.deps.store, actionKey, row.queue_item_id, 'blocked', reason);
      cancelled = true;
    });
    if (cancelled) this.deps.queue.reconcileKeepAwake();
    return cancelled;
  }

  /** ST-16：长期托管职责经由 ST-04 一层直派真实工作会话（零项目负责人中间层，完整受守卫、隔离与纠偏约束）。 */
  reserveFromCharter(input: {
    charterId: string;
    requestId: string;
    projectId: string;
    title: string;
    goal: string;
    original: string;
    requestedEngine?: string;
  }): StewardDispatch {
    this.deps.preferences.reconcile();
    const key = this.deps.store.runInTransaction(() => {
      const existing = this.db.prepare('SELECT action_key FROM steward_dispatches WHERE request_id = ?').get(input.requestId) as { action_key?: string } | undefined;
      if (existing?.action_key) return String(existing.action_key);
      const settings = this.deps.preferences.read();
      if (!settings.enabled || !settings.dispatchProjectIds?.includes(input.projectId)) {
        throw new StewardError(403, '项目未授权派发');
      }
      const read = this.deps.preferences.generation(input.projectId, 'read');
      const manage = this.deps.preferences.generation(input.projectId, 'manage');
      const grant = this.db.prepare('SELECT generation FROM steward_dispatch_access WHERE project_id=?').get(input.projectId) as { generation?: number } | undefined;
      const project = this.deps.projects().find(p => p.id === input.projectId);
      if (!read || !manage || !grant?.generation || !project) {
        throw new StewardError(403, '项目未授权长期托管直派');
      }
      const actionKey = STEWARD_DISPATCH_KEY_PREFIX + digest('charter\0' + input.requestId + '\0' + input.projectId).slice(0, 32);
      const fingerprint = digest(JSON.stringify(['charter', input.projectId, input.original, input.requestedEngine ?? null, 'worktree']));
      const reuse = this.active(input.projectId, Number(grant.generation), fingerprint);
      const directiveBlock = checkActiveDirectiveBlock(this.db, input.projectId, `${input.title}\n${input.original}`);
      const reason = directiveBlock ? directiveBlock.reason : !reuse && !this.deps.isGitRepo(project.workspaceDir) ? notGit : '';
      const at = now();
      this.db.prepare(`INSERT INTO steward_dispatches
        (action_key,client_message_id,project_id,read_generation,manage_generation,dispatch_generation,
         request_fingerprint,title,original,goal,shared_json,requested_engine,requested_agent_id,excluded_engines_json,
         state,reason,reused_action_key,request_id,request_json,created_at,updated_at)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
        actionKey,
        `charter:${input.charterId}`,
        input.projectId,
        read,
        manage,
        Number(grant.generation),
        fingerprint,
        input.title.trim().slice(0, 160),
        input.original,
        input.goal,
        '[]',
        input.requestedEngine ?? null,
        null,
        '[]',
        reason ? 'blocked' : reuse ? 'reused' : 'pending',
        reason,
        reuse ?? null,
        input.requestId,
        JSON.stringify(input),
        at,
        at,
      );
      this.deps.store.recordStewardChanged('dispatches');
      return actionKey;
    });
    this.flushPending([key]);
    const result = dispatchSummaries(this.db, `charter:${input.charterId}`).find(d => d.actionKey === key);
    if (!result) throw new StewardError(409, '长期托管派发状态不可读');
    return result;
  }
}
