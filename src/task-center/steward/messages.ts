import type { ProjectConfig } from '../config.js';
import type { TaskStore } from '../store.js';
import { StewardPostSchema, type StewardMessage, type StewardMessages, type StewardPost } from './contract.js';
import { adviceSchema, StewardReplyError, type StewardReasoner } from './reasoner.js';
import { dispatchSummaries, type StewardDispatchService } from './dispatch.js';
import { hasInvisibleFormatChars, interpret } from './intent.js';
import { StewardError, type StewardPreferences } from './settings.js';

type Row = {
  seq: number; client_id: string; original: string; project_id: string | null; scope: string;
  mode: string; draft: string; state: StewardMessage['state']; reply: string | null; created_at: string;
};

type Request = { project: string; stamp: string; reasoner: StewardReasoner; abort: AbortController };
const today = () => new Date().toISOString().slice(0,10);

export class StewardConversation {
  private readonly inFlight = new Map<string,Request>();
  private readonly unsubscribe: (() => void)[] = [];
  private readonly db;

  constructor(private readonly store: TaskStore, private readonly preferences: StewardPreferences,
    private readonly projects: () => readonly ProjectConfig[], private readonly timeoutMs = 60_000,
    private readonly dispatch?: StewardDispatchService) {
    this.db = store.getDatabase();
    // A crashed call may have reached the provider. Keep the reservation and never retry it.
    if (this.db.prepare("SELECT 1 FROM steward_messages WHERE state='pending' LIMIT 1").get())
      store.runInTransaction(() => {
        this.db.exec("UPDATE steward_messages SET state='unknown' WHERE state='pending'");
        store.recordStewardChanged('messages');
      });
    this.unsubscribe.push(store.onEvents(() => this.invalidate(false)));
    if (preferences.routes) this.unsubscribe.push(preferences.routes.subscribe(() => this.invalidate(true)));
  }

  dispose(): void {
    for (const off of this.unsubscribe) off();
    for (const r of this.inFlight.values()) r.abort.abort('close');
    this.inFlight.clear();
  }

  private used(): number {
    return Number(this.db.prepare('SELECT count(*) n FROM steward_messages WHERE day=?').get(today())!.n);
  }

  routes() {
    this.preferences.reconcile();
    const unsupported = this.preferences.routes?.unsupported?.() ?? [];
    return {
      choices: this.preferences.routes?.choices() ?? [],
      ...(unsupported.length ? { unsupported } : {}),
      available: !!this.prepare(),
      used: this.used(),
    };
  }

  private prepare(): StewardReasoner | undefined {
    const {enabled,route,outboundProjectIds} = this.preferences.read();
    if (!enabled || !route || !outboundProjectIds?.length) return;
    try {
      const agent = this.preferences.routes?.prepare(route,outboundProjectIds);
      if (agent && agent.binding === this.db.prepare('SELECT binding FROM steward_route').get()?.binding) return agent;
    } catch { /* Failure to resolve the pinned route must not start another engine. */ }
  }

  private stamp(id: string): string {
    const mandates = this.db.prepare(`SELECT id,epoch FROM steward_mandates
      WHERE project_id=? AND state<>'released' ORDER BY id`).all(id);
    return JSON.stringify([this.preferences.generation(id,'read'),this.preferences.generation(id,'outbound'),
      this.db.prepare('SELECT consent FROM steward_route').get()?.consent,mandates]);
  }

  private invalidate(credentials: boolean) {
    for (const r of this.inFlight.values()) {
      if (r.stamp !== this.stamp(r.project) || (credentials && !this.prepare())) r.abort.abort('revoked');
    }
  }

  private visible(row: Row): boolean {
    const scope: [string,number][] = JSON.parse(row.scope);
    return scope.every(([id,generation]) => this.preferences.generation(id,'read') === generation);
  }

  private present(row: Row): StewardMessage {
    if (!this.visible(row)) throw new StewardError(409,'项目范围已变更');
    const dispatches = dispatchSummaries(this.db,row.client_id);
    const draft: StewardMessage['draft'] = JSON.parse(row.draft);
    // Historical drafts have no execution grant, including on idempotent replay.
    for (const part of draft.parts) part.dispatchable ??= false;
    return { seq:row.seq, clientMessageId:row.client_id, text:row.original, createdAt:row.created_at,
      ...(row.project_id ? {projectId:row.project_id} : {}), draft, state:row.state,
      ...(dispatches.length ? {dispatches} : {}),
      ...(row.reply ? {reply:row.reply} : {}) };
  }

  list(before?: string | null): StewardMessages {
    this.preferences.reconcile();
    if (!this.preferences.read().enabled) return {items:[]};
    const cursor = before == null ? Number.MAX_SAFE_INTEGER : Number(before);
    if (!Number.isSafeInteger(cursor) || cursor <= 0) throw new StewardError(400,'消息位置无效');
    const rows = this.db.prepare('SELECT * FROM steward_messages WHERE seq<? ORDER BY seq DESC').iterate(cursor);
    const items: StewardMessage[] = [];
    for (const raw of rows) {
      const row = raw as unknown as Row;
      if (!this.visible(row)) continue;
      if (items.length === 30) return {items:items.reverse(), before:items[0].seq};
      items.push(this.present(row));
    }
    return {items:items.reverse()};
  }

  private lookup(clientId: string): Row | undefined {
    return this.db.prepare('SELECT * FROM steward_messages WHERE client_id=?').get(clientId) as unknown as Row | undefined;
  }

  async post(raw: unknown): Promise<StewardMessage> {
    const rawHasInvisible = typeof (raw as { text?: unknown } | null)?.text === 'string'
      && hasInvisibleFormatChars((raw as { text: string }).text);
    const result = StewardPostSchema.safeParse(raw);
    if (!result.success) {
      const msg = result.error.issues.find(i => i.code === 'custom')?.message ?? '请输入 1 至 6000 字的消息';
      throw new StewardError(400, msg);
    }
    this.preferences.reconcile();
    const saved = this.store.runInTransaction(() => this.save(result.data, rawHasInvisible));
    if (saved.replayed) {
      return { ...saved.message, acknowledged: false };
    }
    if (saved.keys?.length) {
      this.dispatch!.flushPending(saved.keys);
      const presented = this.present(this.lookup(result.data.clientMessageId)!);
      const acknowledged = Boolean(presented.dispatches?.some(d => d.state === 'pending' || d.state === 'queued' || d.state === 'dispatched'));
      return { ...presented, acknowledged };
    }
    if (saved.request) {
      const answered = await this.ask(saved.message, saved.request);
      return { ...answered, acknowledged: answered.state === 'answered' };
    }
    return { ...saved.message, acknowledged: saved.message.state === 'local' };
  }

  private save(p: StewardPost, rawHasInvisible = false): {message: StewardMessage; request?: Request; keys?: string[]; replayed?: boolean} {
    const settings = this.preferences.read();
    if (!settings.enabled) throw new StewardError(403,'请先启用管家');
    const mode = p.askModel ? 'model' : p.directDispatch ? 'dispatch' : 'local';
    const previous = this.lookup(p.clientMessageId);
    if (previous) {
      if (previous.original !== p.text || previous.mode !== mode || previous.project_id !== (p.projectId ?? null))
        throw new StewardError(409,'同一条消息不能替换内容或范围');
      return {message:this.present(previous), replayed:true};
    }
    if (settings.version !== p.version) throw new StewardError(409,'设置已变更，请核对范围');
    if (p.projectId && !settings.projectIds.includes(p.projectId)) throw new StewardError(403,'项目不在可读范围');
    // Recognition includes offline engines. Availability and permission are checked independently at dequeue.
    const engineIds = this.db.prepare('SELECT engine FROM local_engines').all().map(row => String(row.engine));
    for (const policy of settings.dispatchPolicies ?? []) engineIds.push(...policy.allowedEngines);
    const parsed = interpret(p.text, this.projects(), settings.projectIds, p.projectId, engineIds,
      { directDispatch: p.directDispatch, rawHasInvisible });
    const scope = parsed.scope.map(id=>[id,this.preferences.generation(id,'read')]);
    let request: Request | undefined;
    if (p.askModel) {
      const project = p.projectId;
      if (!project || parsed.foreign || !settings.outboundProjectIds?.includes(project) || !settings.route)
        throw new StewardError(403,'外发只限明确授权的单个项目，请将不同项目分开发送');
      if (this.used() >= settings.route.dailyLimit) throw new StewardError(429,'今日模型次数已用完，可改为本机整理');
      const reasoner = this.prepare();
      if (!reasoner) throw new StewardError(409,'直连账号或项目策略已变化，请重新核对外发范围');
      request = {project,reasoner,stamp:this.stamp(project),abort:new AbortController()};
    }
    this.db.prepare(`INSERT INTO steward_messages(client_id,original,project_id,scope,mode,draft,state,day,created_at)
      VALUES(?,?,?,?,?,?,?,?,?)`).run(p.clientMessageId,p.text,p.projectId ?? null,JSON.stringify(scope),mode,
        JSON.stringify(parsed.draft),request ? 'pending' : 'local',request ? today() : null,new Date().toISOString());
    this.store.recordStewardChanged('messages');
    const keys = !request && this.dispatch
      ? parsed.draft.parts.filter(part => part.dispatchable).map(part => this.dispatch!.reserve(p.clientMessageId,parsed.draft,part))
      : [];
    return {message:this.present(this.lookup(p.clientMessageId)!),request,keys};
  }

  private async ask(message: StewardMessage, r: Request): Promise<StewardMessage> {
    const id = message.clientMessageId;
    this.inFlight.set(id,r);
    const timer = setTimeout(() => r.abort.abort('timeout'),this.timeoutMs);
    let state: Row['state'] = 'unknown', reply: string | undefined, replyRejected = false;
    let afterSettle: (() => void) | undefined;
    try {
      this.preferences.reconcile();
      this.invalidate(true);
      const signal = r.abort.signal;
      signal.throwIfAborted();
      const stopped = new Promise<never>((_,reject) => signal.addEventListener('abort', () => reject(new Error()), {once:true}));
      const result = await Promise.race([r.reasoner.suggest(message.text, signal),stopped]);
      const advice = adviceSchema.safeParse(result);
      if (advice.success) {
        reply = advice.data.text;
        state = 'answered';
      } else state = 'unavailable';
    } catch (error) {
      if (error instanceof StewardReplyError) {
        state = 'unavailable';
        replyRejected = true;
        afterSettle = error.afterSettle;
      }
      // No automatic retries, no remote error details, and no refund when delivery is uncertain.
    } finally {
      clearTimeout(timer);
      this.inFlight.delete(id);
    }
    if (r.abort.signal.reason === 'close') throw new StewardError(409,'核心已断开，结果未知');
    this.preferences.reconcile();
    const row = this.store.runInTransaction(() => {
      const revokedByChange = !replyRejected && (r.abort.signal.reason === 'revoked' || this.stamp(r.project) !== r.stamp);
      if (revokedByChange || (state === 'answered' && !this.prepare())) state = 'revoked';
      const updated = this.db.prepare(`UPDATE steward_messages SET state=?,reply=?
        WHERE client_id=? AND state='pending'`).run(state,state === 'answered' ? reply! : null,id);
      if (updated.changes) this.store.recordStewardChanged('messages');
      return this.lookup(id)!;
    });
    try { afterSettle?.(); } catch { /* ignore pool update errors */ }
    if (!this.preferences.read().enabled) throw new StewardError(409,'已停用管家');
    return this.present(row);
  }
}
