import type { DatabaseSync } from 'node:sqlite';
import { createHash, randomUUID } from 'node:crypto';
import type { OfficialTextRoutes } from './reasoner.js';
import type { TaskStore } from '../store.js';
import type { ProjectConfig } from '../config.js';
import { StewardPatchSchema, type StewardSettings } from './contract.js';

export class StewardError extends Error {
  constructor(readonly status: 400 | 403 | 404 | 409 | 429, message: string) { super(message); }
}

export const webhookDigest = (url: string) => createHash('sha256').update(url).digest('hex');

const segments = new Intl.Segmenter('zh', { granularity: 'grapheme' });

/** Inside the same transaction as the identity change, never in the post-commit listener. */
export function revokeStewardRead(db: DatabaseSync, id: string, notify: (version: number) => void): void {
  // 无条件清掉该项目的受信检查定义、派发授权、代验授权与共享背景记忆，避免「先取消勾选再隐藏项目」时早退留下残留。
  const checksRemoved = db.prepare('DELETE FROM steward_checks WHERE project_id = ?').run(id).changes;
  const dispatchRemoved = db.prepare('DELETE FROM steward_dispatch_access WHERE project_id = ?').run(id).changes;
  const acceptRemoved = db.prepare('DELETE FROM steward_accept_access WHERE project_id = ?').run(id).changes;
  const memoriesRemoved = db.prepare('DELETE FROM steward_memories WHERE project_id = ?').run(id).changes;
  const learningRemoved = db.prepare('DELETE FROM steward_learning_items WHERE project_id = ?').run(id).changes;
  db.prepare('DELETE FROM steward_learning_sources WHERE project_id = ?').run(id);
  db.prepare('DELETE FROM steward_learning_cursors WHERE project_id = ?').run(id);
  const directivesRevoked = db.prepare("UPDATE steward_directives SET status = 'revoked', updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE project_id = ? AND status IN ('active', 'paused')").run(id).changes;
  const capacityCancelled = db.prepare("UPDATE steward_capacity_queue SET state = 'cancelled', reason = '项目授权已撤回', updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE project_id = ? AND state IN ('pending', 'admitted', 'admitted_pilot', 'deferred_sample', 'deferred_wip', 'deferred_manual', 'deferred_budget', 'deferred_quota', 'deferred_paused')").run(id).changes;
  const chartersRevoked = db.prepare("UPDATE steward_charters SET state = 'revoked', updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE project_id = ? AND state IN ('active', 'paused')").run(id).changes;
  let companionTrimmed = 0;
  for (const gRow of db.prepare('SELECT device_id, allowed_project_ids_json FROM steward_companion_grants').all() as Array<{ device_id: string; allowed_project_ids_json: string }>) {
    try {
      const ids = JSON.parse(gRow.allowed_project_ids_json) as string[];
      if (ids.includes(id)) {
        const nextIds = ids.filter(pid => pid !== id);
        db.prepare("UPDATE steward_companion_grants SET allowed_project_ids_json = ?, version = version + 1, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE device_id = ?")
          .run(JSON.stringify(nextIds), gRow.device_id);
        companionTrimmed += 1;
      }
    } catch { /* ignore malformed */ }
  }
  const cfgRow = db.prepare('SELECT project_ids_json FROM steward_learning_config WHERE id = 1').get() as { project_ids_json?: string } | undefined;
  if (cfgRow?.project_ids_json) {
    try {
      const nextIds = (JSON.parse(cfgRow.project_ids_json) as string[]).filter(pid => pid !== id);
      db.prepare("UPDATE steward_learning_config SET project_ids_json = ?, version = version + 1, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id = 1")
        .run(JSON.stringify(nextIds));
    } catch { /* ignore malformed */ }
  }
  const reservedRemoved = db.prepare("DELETE FROM steward_continuation_slots WHERE project_id = ? AND state = 'reserved'").run(id).changes;
  const pendingFbCancelled = db.prepare(`UPDATE steward_result_feedback SET delivery_status = 'cancelled', error = '项目授权已撤回',
    updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE project_id = ? AND delivery_status = 'pending'`).run(id).changes;
  const accessRemoved = db.prepare('DELETE FROM steward_access WHERE project_id = ?').run(id).changes;
  if (!accessRemoved && !checksRemoved && !dispatchRemoved && !acceptRemoved && !memoriesRemoved && !learningRemoved && !directivesRevoked && !capacityCancelled && !chartersRevoked && !companionTrimmed && !reservedRemoved && !pendingFbCancelled) return;
  db.exec("DELETE FROM steward_route WHERE NOT EXISTS (SELECT 1 FROM steward_access WHERE purpose='outbound')");
  const row = db.prepare('UPDATE steward_settings SET version = version + 1 RETURNING version').get()!;
  notify(Number(row.version));
}

export class StewardPreferences {
  private readonly db: DatabaseSync;
  constructor(private readonly store: TaskStore, private readonly projects: () => readonly ProjectConfig[],
    private readonly canonicalDir: (dir: string) => string, readonly routes?: OfficialTextRoutes) {
    this.db = store.getDatabase();
    this.reconcile();
  }

  // Static projects may have no local_projects row. Never use a name, sort order or timestamp as identity.
  private roots(ids: Set<string>): Map<string, string> {
    return new Map(this.projects().filter(p => ids.has(p.id)).map(p => [p.id, this.canonicalDir(p.workspaceDir)]));
  }

  reconcile(): void {
    const grants = this.db.prepare(`SELECT project_id, canonical_dir FROM steward_access
      UNION SELECT project_id, canonical_dir FROM steward_dispatch_access
      UNION SELECT project_id, canonical_dir FROM steward_accept_access`).all();
    if (!grants.length) return;
    const roots = this.roots(new Set(grants.map(row => String(row.project_id))));
    const stale = grants.filter(row => roots.get(String(row.project_id)) !== row.canonical_dir);
    if (stale.length) this.store.runInTransaction(() => {
      for (const row of stale) revokeStewardRead(this.db, String(row.project_id), v => this.store.recordStewardSettingsUpdated(v));
    });
  }

  read(): StewardSettings {
    const row = this.db.prepare('SELECT version, enabled, display_name AS displayName, icon_id AS iconId FROM steward_settings').get()!;
    const grants = this.db.prepare('SELECT project_id,purpose FROM steward_access ORDER BY project_id').all();
    const ids = (kind: string) => grants.filter(g => g.purpose === kind).map(g => String(g.project_id));
    const manage = ids('manage'), outbound = ids('outbound');
    const acceptIds = this.db.prepare('SELECT project_id FROM steward_accept_access ORDER BY project_id').all().map(r => String(r.project_id));
    const policies = this.db.prepare('SELECT * FROM steward_dispatch_access ORDER BY project_id').all().map(p => ({
      projectId: String(p.project_id), allowedEngines: JSON.parse(String(p.allowed_engines_json)) as string[],
      allowedWebhooks: JSON.parse(String(p.allowed_webhooks_json)) as { id: string; urlSha256: string }[],
    }));
    const route = this.db.prepare('SELECT account_id, model, daily_limit FROM steward_route').get();
    return { version: Number(row.version), enabled: Boolean(row.enabled), displayName: String(row.displayName),
      iconId: row.iconId as StewardSettings['iconId'], projectIds: ids('read'),
      ...(policies.length ? { dispatchProjectIds: policies.map(p => p.projectId), dispatchPolicies: policies } : {}),
      ...(manage.length ? { manageProjectIds: manage } : {}),
      ...(acceptIds.length ? { acceptProjectIds: acceptIds } : {}),
      ...(outbound.length ? { outboundProjectIds: outbound } : {}),
      ...(route ? { route: {accountId:String(route.account_id),model:String(route.model),dailyLimit:Number(route.daily_limit)} } : {}) };
  }

  generation(id: string, purpose: 'read' | 'manage' | 'outbound'): number | undefined {
    const row = this.db.prepare('SELECT generation FROM steward_access WHERE project_id=? AND purpose=?').get(id, purpose);
    return row ? Number(row.generation) : undefined;
  }

  acceptGeneration(id: string): number | undefined {
    const row = this.db.prepare('SELECT generation FROM steward_accept_access WHERE project_id=?').get(id);
    return row ? Number(row.generation) : undefined;
  }

  private applyAccept(current: StewardSettings, patch: Partial<StewardSettings>, manage: Set<string>, roots: Map<string, string>) {
    const wanted = new Set(patch.acceptProjectIds ?? current.acceptProjectIds?.filter(id => manage.has(id)));
    if ([...wanted].some(id => !manage.has(id))) {
      throw new StewardError(400, '只可为允许托管的项目开启管家代验');
    }
    for (const id of current.acceptProjectIds ?? []) {
      if (!wanted.has(id)) this.db.prepare('DELETE FROM steward_accept_access WHERE project_id=?').run(id);
    }
    const insert = this.db.prepare('INSERT OR IGNORE INTO steward_accept_access(project_id, canonical_dir, updated_at) VALUES(?,?,?)');
    const at = new Date().toISOString();
    for (const id of wanted) insert.run(id, roots.get(id)!, at);
  }

  private applyDispatch(current: StewardSettings, patch: Partial<StewardSettings>, manage: Set<string>, roots: Map<string,string>) {
    const wanted = new Set(patch.dispatchProjectIds ?? current.dispatchProjectIds?.filter(id => manage.has(id)));
    const policies = new Map(patch.dispatchPolicies?.map(p => [p.projectId, p]));
    if ([...wanted].some(id => !manage.has(id)) || [...policies.keys()].some(id => !wanted.has(id))
      || policies.size !== (patch.dispatchPolicies?.length ?? 0))
      throw new StewardError(400, '只可为允许托管的项目设置派发范围');
    for (const id of current.dispatchProjectIds ?? []) {
      if (!wanted.has(id)) {
        this.db.prepare('DELETE FROM steward_dispatch_access WHERE project_id=?').run(id);
        this.db.prepare("UPDATE steward_charters SET state = 'revoked', updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE project_id = ? AND state IN ('active', 'paused')").run(id);
      }
    }
    for (const id of wanted) {
      const policy = policies.get(id);
      const existing = current.dispatchPolicies?.find(p => p.projectId === id);
      if (!policy && existing) continue;
      if (!policy) throw new StewardError(400, '请指定允许派发的引擎');
      const hooks = (policy.allowedWebhooks ?? []).map(binding => {
        const row = this.db.prepare('SELECT url FROM outbound_webhooks WHERE enabled=1 AND id=?').get(binding.id);
        const urlSha256 = row && webhookDigest(String(row.url));
        if (urlSha256 !== binding.urlSha256)
          throw new StewardError(409, 'Webhook 地址或状态已变化，请重新核对');
        return { id: binding.id, urlSha256 };
      });
      const args = [JSON.stringify([...new Set(policy.allowedEngines)]), JSON.stringify(hooks), new Date().toISOString(), id];
      // Editing the policy is not a revoke/regrant. In particular, do not REPLACE this row.
      if (existing) this.db.prepare(`UPDATE steward_dispatch_access SET allowed_engines_json=?,
        allowed_webhooks_json=?,updated_at=? WHERE project_id=?`).run(...args);
      else this.db.prepare(`INSERT INTO steward_dispatch_access
        (allowed_engines_json,allowed_webhooks_json,updated_at,project_id,canonical_dir) VALUES(?,?,?,?,?)`).run(...args,roots.get(id)!);
    }
  }

  // Only a deliberate route selection grants outbound access, never an old read checkbox.
  private applyAccess(current: StewardSettings, patch: Partial<StewardSettings>): void {
    const enabled = patch.enabled ?? current.enabled;
    const read = new Set(patch.projectIds ?? current.projectIds);
    const scoped = (explicit: string[] | undefined, existing: string[] = []) => {
      if (explicit?.some(id => !enabled || !read.has(id))) throw new StewardError(400,'只能授权已启用的可读项目');
      return new Set(enabled ? explicit ?? existing.filter(id => read.has(id)) : []);
    };
    const manage = scoped(patch.manageProjectIds, current.manageProjectIds);
    const outbound = scoped(patch.outboundProjectIds, current.outboundProjectIds);
    const roots = this.roots(read);
    if ([...read].some(id => !roots.has(id))) throw new StewardError(409, '项目列表已变更，请重新选择');
    if (patch.route && !outbound.size) throw new StewardError(400,'请选择允许发送文字的项目');
    if (!outbound.size) this.db.exec('DELETE FROM steward_route');
    else if (patch.route !== undefined || [...outbound].some(id => !current.outboundProjectIds?.includes(id))) {
      const route = patch.route;
      const prepared = route && this.routes?.prepare(route, [...outbound]);
      if (!route || !prepared) throw new StewardError(409,'请明确选择符合项目策略的官方直连账号和模型');
      this.db.prepare('INSERT OR REPLACE INTO steward_route VALUES(1,?,?,?,?,?)')
        .run(route.accountId,route.model,route.dailyLimit,prepared.binding,randomUUID());
    }
    const remove = this.db.prepare('DELETE FROM steward_access WHERE purpose=? AND project_id=?');
    const insert = this.db.prepare('INSERT OR IGNORE INTO steward_access(purpose,project_id,canonical_dir) VALUES(?,?,?)');
    for (const [purpose, ids] of Object.entries({read, manage, outbound})) {
      for (const row of this.db.prepare('SELECT project_id FROM steward_access WHERE purpose=?').all(purpose)) {
        if (!ids.has(String(row.project_id))) {
          remove.run(purpose,row.project_id);
          const removedId = String(row.project_id);
          if (purpose === 'read') {
            this.db.prepare('DELETE FROM steward_learning_items WHERE project_id = ?').run(removedId);
            this.db.prepare('DELETE FROM steward_learning_sources WHERE project_id = ?').run(removedId);
            this.db.prepare('DELETE FROM steward_learning_cursors WHERE project_id = ?').run(removedId);
          }
          if (purpose === 'manage') {
            this.db.prepare("UPDATE steward_directives SET status = 'revoked', updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE project_id = ? AND status IN ('active', 'paused')").run(removedId);
            this.db.prepare("UPDATE steward_capacity_queue SET state = 'cancelled', reason = '项目托管授权已撤回', updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE project_id = ? AND state IN ('pending', 'admitted', 'admitted_pilot', 'deferred_sample', 'deferred_wip', 'deferred_manual', 'deferred_budget', 'deferred_quota', 'deferred_paused')").run(removedId);
            this.db.prepare("UPDATE steward_charters SET state = 'revoked', updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE project_id = ? AND state IN ('active', 'paused')").run(removedId);
            for (const gRow of this.db.prepare('SELECT device_id, allowed_project_ids_json FROM steward_companion_grants').all() as Array<{ device_id: string; allowed_project_ids_json: string }>) {
              try {
                const list = JSON.parse(gRow.allowed_project_ids_json) as string[];
                if (list.includes(removedId)) {
                  this.db.prepare("UPDATE steward_companion_grants SET allowed_project_ids_json = ?, version = version + 1, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE device_id = ?")
                    .run(JSON.stringify(list.filter(pid => pid !== removedId)), gRow.device_id);
                }
              } catch { /* ignore */ }
            }
          }
        }
      }
      for (const id of ids) insert.run(purpose,id,roots.get(id)!);
    }
    if (!enabled) {
      if (patch.acceptProjectIds?.length) throw new StewardError(400, '只能授权已启用的可读项目');
      this.db.exec('DELETE FROM steward_dispatch_access');
      this.db.exec('DELETE FROM steward_accept_access');
      // ST-10/ST-13: 停用管家时清除项目/事项共享记忆与派生历史学习索引，并将个人偏好暂停共享
      if (current.enabled) {
        this.db.exec('DELETE FROM steward_memories WHERE project_id IS NOT NULL');
        this.db.exec("UPDATE steward_memories SET shared_enabled = 0 WHERE scope = 'personal' AND shared_enabled = 1");
        this.db.exec('DELETE FROM steward_learning_items');
        this.db.exec('DELETE FROM steward_learning_sources');
        this.db.exec('DELETE FROM steward_learning_cursors');
        this.db.exec("UPDATE steward_learning_config SET enabled = 0, project_ids_json = '[]', version = version + 1, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id = 1");
        this.db.exec("UPDATE steward_directives SET status = 'revoked', updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE status IN ('active', 'paused')");
        this.db.exec("UPDATE steward_capacity_queue SET state = 'cancelled', reason = '管家已停用', updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE state IN ('pending', 'admitted', 'admitted_pilot', 'deferred_sample', 'deferred_wip', 'deferred_manual', 'deferred_budget', 'deferred_quota', 'deferred_paused')");
        this.db.exec("UPDATE steward_charters SET state = 'revoked', updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE state IN ('active', 'paused')");
        this.db.exec("UPDATE steward_companion_grants SET enabled = 0, allowed_project_ids_json = '[]', version = version + 1, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')");
      }
    } else {
      this.applyDispatch(current, patch, manage, roots);
      this.applyAccept(current, patch, manage, roots);
    }
  }

  patch(raw: unknown): StewardSettings {
    const result = StewardPatchSchema.safeParse(raw);
    if (!result.success) throw new StewardError(400, '请检查名称、图标和读取范围');
    const patch = result.data;
    if (patch.displayName !== undefined && (!/[^\s\p{C}\p{M}]/u.test(patch.displayName)
      || /[\p{Cc}\p{Bidi_Control}]/u.test(patch.displayName) || Array.from(segments.segment(patch.displayName)).length > 16)) {
      throw new StewardError(400, '请输入 1 至 16 个可见字符');
    }
    this.reconcile();
    return this.store.runInTransaction(() => {
      const current = this.read();
      if (current.version !== patch.version) throw new StewardError(409, '设置已变更，请重新核对');
      if (patch.enabled !== undefined || patch.projectIds || patch.manageProjectIds || patch.acceptProjectIds !== undefined || patch.dispatchProjectIds || patch.dispatchPolicies || patch.outboundProjectIds || patch.route !== undefined)
        this.applyAccess(current, patch);
      this.db.prepare(`UPDATE steward_settings SET enabled = ?, display_name = ?, icon_id = ?, version = version + 1
        WHERE id = 1`).run(Number(patch.enabled ?? current.enabled), patch.displayName ?? current.displayName, patch.iconId ?? current.iconId);
      const updated = this.read();
      this.store.recordStewardSettingsUpdated(updated.version);
      return updated;
    });
  }
}
