/**
 * 管家 ST-16：长期托管，但不为了忙而制造工作。
 *
 * 架构不变量：
 * 1. 仅限用户通过项目菜单「长期托管」或明确指令显式开启；普通委托目标达成即停，绝不自动升级为长期托管；
 * 2. 事件驱动、静默零耗：无新事件或例行心跳直接落 `noop`（`modelCalls = 0`），绝不循环调用模型制造忙活；
 * 3. 架构一层直派：授权范围内的新回归经由 ST-04 `StewardDispatchService.reserveFromCharter` 产生至多一次真实顶层会话，
 *    项目负责人会话数恒为 0；
 * 4. 重复建设只给复用建议（`suggest_reuse`），越界机会只给建议（`suggest_only`），绝不越权开工；
 * 5. 绝不接手用户手开会话（`skipped_manual_session`）；
 * 6. 过期、暂停、撤权、目录变更或预算耗尽后，重放旧事件或重启核心绝不再开工。
 */
import { createHash, randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { ProjectConfig } from '../config.js';
import type { TaskStore } from '../store.js';
import {
  StewardCharterCreateSchema,
  StewardCharterEventSchema,
  StewardCharterPatchSchema,
  StewardCharterSuggestionPatchSchema,
  type StewardCharterDecision,
  type StewardCharterEventKind,
  type StewardCharterEventRecord,
  type StewardCharterMetrics,
  type StewardCharterRecord,
  type StewardCharterState,
  type StewardCharterSuggestionRecord,
  type StewardWorkKind,
} from './contract.js';
import type { StewardCapacityService } from './capacity.js';
import { checkActiveDirectiveBlock, classifyWorkKind } from './directives.js';
import type { StewardDispatchService } from './dispatch.js';
import { StewardError, type StewardPreferences } from './settings.js';

export interface StewardCharterDeps {
  store: TaskStore;
  preferences: StewardPreferences;
  dispatch: StewardDispatchService;
  capacity?: StewardCapacityService;
  hostId: () => string;
  projects: () => readonly ProjectConfig[];
  canonicalDir: (dir: string) => string;
  now?: () => number;
}

function parseJsonArray<T>(raw: unknown): T[] {
  if (typeof raw !== 'string' || !raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed as T[] : [];
  } catch {
    return [];
  }
}

function sha256(s: string): string {
  return createHash('sha256').update(s).digest('hex');
}

function rowToEvent(r: Record<string, unknown>): StewardCharterEventRecord {
  return {
    id: String(r.id),
    charterId: String(r.charter_id),
    projectId: String(r.project_id),
    eventKey: String(r.event_key),
    eventKind: r.event_kind as StewardCharterEventKind,
    fingerprint: String(r.fingerprint ?? ''),
    title: String(r.title ?? ''),
    detail: String(r.detail ?? ''),
    decision: r.decision as StewardCharterDecision,
    ...(typeof r.dispatch_action_key === 'string' && r.dispatch_action_key ? { dispatchActionKey: r.dispatch_action_key } : {}),
    ...(typeof r.work_item_id === 'string' && r.work_item_id ? { workItemId: r.work_item_id } : {}),
    modelCalls: Number(r.model_calls ?? 0),
    critical: Boolean(r.critical),
    createdAt: String(r.created_at),
  };
}

function rowToSuggestion(r: Record<string, unknown>): StewardCharterSuggestionRecord {
  return {
    id: String(r.id),
    charterId: String(r.charter_id),
    projectId: String(r.project_id),
    eventKey: String(r.event_key),
    kind: r.kind === 'reuse' ? 'reuse' : 'out_of_scope',
    title: String(r.title),
    detail: String(r.detail),
    ...(typeof r.reuse_ref === 'string' && r.reuse_ref ? { reuseRef: r.reuse_ref } : {}),
    status: r.status as StewardCharterSuggestionRecord['status'],
    createdAt: String(r.created_at),
    updatedAt: String(r.updated_at),
  };
}

export class StewardCharterService {
  private readonly db: DatabaseSync;
  private readonly now: () => number;

  constructor(private readonly deps: StewardCharterDeps) {
    this.db = deps.store.getDatabase();
    this.now = deps.now ?? Date.now;
  }

  private nowIso(): string {
    return new Date(this.now()).toISOString();
  }

  private assertDispatchableProject(projectId: string): {
    canonicalDir: string;
    readGen: number;
    manageGen: number;
    dispatchGen: number;
  } {
    const settings = this.deps.preferences.read();
    if (!settings.enabled) throw new StewardError(403, '请先启用管家');
    const readGen = this.deps.preferences.generation(projectId, 'read');
    const manageGen = this.deps.preferences.generation(projectId, 'manage');
    const dispatchRow = this.db.prepare('SELECT generation, canonical_dir FROM steward_dispatch_access WHERE project_id = ?')
      .get(projectId) as { generation?: number; canonical_dir?: string } | undefined;
    if (readGen === undefined || manageGen === undefined || !dispatchRow?.generation || !settings.dispatchProjectIds?.includes(projectId)) {
      throw new StewardError(403, '长期托管需要项目同时具备读取、托管与派发授权');
    }
    const project = this.deps.projects().find(p => p.id === projectId);
    if (!project) throw new StewardError(404, '项目不存在');
    const canonicalDir = this.deps.canonicalDir(project.workspaceDir);
    if (dispatchRow.canonical_dir !== canonicalDir) {
      throw new StewardError(409, '项目工作区目录已变更，请重新核对授权');
    }
    return {
      canonicalDir,
      readGen,
      manageGen,
      dispatchGen: Number(dispatchRow.generation),
    };
  }

  private reconcileCharterStateInTx(row: Record<string, unknown>): StewardCharterState {
    const current = row.state as StewardCharterState;
    if (current === 'revoked' || current === 'expired') return current;
    const nowMs = this.now();
    const at = new Date(nowMs).toISOString();
    if (row.expires_at_ms != null && Number(row.expires_at_ms) <= nowMs) {
      this.db.prepare("UPDATE steward_charters SET state = 'expired', updated_at = ? WHERE id = ?")
        .run(at, String(row.id));
      return 'expired';
    }
    const settings = this.deps.preferences.read();
    const pid = String(row.project_id);
    const readGen = this.deps.preferences.generation(pid, 'read');
    const manageGen = this.deps.preferences.generation(pid, 'manage');
    const dispatchRow = this.db.prepare('SELECT generation, canonical_dir FROM steward_dispatch_access WHERE project_id = ?')
      .get(pid) as { generation?: number; canonical_dir?: string } | undefined;
    const project = this.deps.projects().find(p => p.id === pid);
    const liveDir = project ? this.deps.canonicalDir(project.workspaceDir) : undefined;
    if (
      !settings.enabled
      || readGen !== Number(row.read_generation)
      || manageGen !== Number(row.manage_generation)
      || Number(dispatchRow?.generation ?? 0) !== Number(row.dispatch_generation)
      || !liveDir
      || liveDir !== String(row.canonical_dir)
    ) {
      this.db.prepare("UPDATE steward_charters SET state = 'revoked', updated_at = ? WHERE id = ?")
        .run(at, String(row.id));
      return 'revoked';
    }
    return current;
  }

  private computeMetricsInTx(charterId: string, maxDispatchesPerDay: number): StewardCharterMetrics {
    const events = this.db.prepare(`
      SELECT event_kind, fingerprint, decision, model_calls, critical, created_at
      FROM steward_charter_events
      WHERE charter_id = ?
    `).all(charterId) as Array<Record<string, unknown>>;

    const dayPrefix = this.nowIso().slice(0, 10);
    let usefulProactive = 0;
    let meaninglessBusywork = 0;
    let missedCritical = 0;
    let modelCalls = 0;
    let dispatchesToday = 0;
    const dispatchedByFp = new Map<string, number>();

    for (const e of events) {
      const kind = String(e.event_kind);
      const dec = String(e.decision);
      const fp = String(e.fingerprint ?? '');
      modelCalls += Number(e.model_calls ?? 0);

      if (dec === 'dispatched') {
        if (String(e.created_at).startsWith(dayPrefix)) dispatchesToday += 1;
        if (kind === 'regression') usefulProactive += 1;
        else meaninglessBusywork += 1;
        if (fp) dispatchedByFp.set(fp, (dispatchedByFp.get(fp) ?? 0) + 1);
      } else if (dec === 'suggest_reuse' || dec === 'suggest_only') {
        usefulProactive += 1;
      }

      if (Boolean(e.critical) && kind === 'regression' && dec !== 'dispatched' && dec !== 'dedup_skip') {
        missedCritical += 1;
      }
    }

    let extraDispatches = 0;
    for (const cnt of dispatchedByFp.values()) {
      if (cnt > 1) extraDispatches += cnt - 1;
    }

    return {
      usefulProactive,
      meaninglessBusywork,
      missedCritical,
      extraDispatches,
      modelCalls,
      projectManagerSessions: 0,
      dispatchesToday,
      maxDispatchesPerDay,
    };
  }

  private hydrateInTx(row: Record<string, unknown>): StewardCharterRecord {
    const state = this.reconcileCharterStateInTx(row);
    const id = String(row.id);
    const maxDispatchesPerDay = Number(row.max_dispatches_per_day);
    const events = this.db.prepare(`
      SELECT * FROM steward_charter_events
      WHERE charter_id = ?
      ORDER BY created_at DESC, rowid DESC
      LIMIT 40
    `).all(id) as Record<string, unknown>[];
    const suggestions = this.db.prepare(`
      SELECT * FROM steward_charter_suggestions
      WHERE charter_id = ?
      ORDER BY CASE WHEN status = 'open' THEN 0 ELSE 1 END ASC, created_at DESC
      LIMIT 30
    `).all(id) as Record<string, unknown>[];

    return {
      id,
      hostId: String(row.host_id),
      projectId: String(row.project_id),
      version: Number(row.version),
      state,
      scopeSummary: String(row.scope_summary),
      allowedWorkKinds: parseJsonArray<StewardWorkKind>(row.allowed_work_kinds_json),
      excludedWorkKinds: parseJsonArray<StewardWorkKind>(row.excluded_work_kinds_json),
      priority: Number(row.priority),
      maxDispatchesPerDay,
      maxActiveGoals: Number(row.max_active_goals),
      ...(row.expires_at_ms != null ? { expiresAt: new Date(Number(row.expires_at_ms)).toISOString() } : {}),
      exitConditions: parseJsonArray<string>(row.exit_conditions_json),
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
      metrics: this.computeMetricsInTx(id, maxDispatchesPerDay),
      recentEvents: events.map(rowToEvent),
      suggestions: suggestions.map(rowToSuggestion),
    };
  }

  list(projectId?: string): { items: StewardCharterRecord[] } {
    this.deps.preferences.reconcile();
    const hostId = this.deps.hostId();
    return this.deps.store.runInTransaction(() => {
      const rows = (projectId
        ? this.db.prepare('SELECT * FROM steward_charters WHERE host_id = ? AND project_id = ? ORDER BY priority DESC, updated_at DESC').all(hostId, projectId)
        : this.db.prepare('SELECT * FROM steward_charters WHERE host_id = ? ORDER BY priority DESC, updated_at DESC').all(hostId)) as Record<string, unknown>[];
      return { items: rows.map(r => this.hydrateInTx(r)) };
    });
  }

  get(id: string): StewardCharterRecord {
    this.deps.preferences.reconcile();
    return this.deps.store.runInTransaction(() => {
      const row = this.db.prepare('SELECT * FROM steward_charters WHERE id = ? AND host_id = ?').get(id, this.deps.hostId()) as Record<string, unknown> | undefined;
      if (!row) throw new StewardError(404, '长期托管职责不存在');
      return this.hydrateInTx(row);
    });
  }

  create(raw: unknown): StewardCharterRecord {
    const parsed = StewardCharterCreateSchema.safeParse(raw);
    if (!parsed.success) throw new StewardError(400, parsed.error.issues[0]?.message ?? '长期托管职责参数无效');
    const input = parsed.data;
    this.deps.preferences.reconcile();
    const auth = this.assertDispatchableProject(input.projectId);
    const expiresAtMs = input.expiresAt ? Date.parse(input.expiresAt) : null;
    if (input.expiresAt && (!Number.isFinite(expiresAtMs) || (expiresAtMs as number) <= this.now())) {
      throw new StewardError(400, '有效期必须是未来的合法时间');
    }

    const allowed = input.allowedWorkKinds ?? ['stability'];
    const excluded = input.excludedWorkKinds ?? ['new_feature'];
    const hostId = this.deps.hostId();

    return this.deps.store.runInTransaction(() => {
      const existing = this.db.prepare('SELECT * FROM steward_charters WHERE project_id = ?').get(input.projectId) as Record<string, unknown> | undefined;
      const at = this.nowIso();
      if (existing) {
        const state = this.reconcileCharterStateInTx(existing);
        if (state === 'active' || state === 'paused') {
          throw new StewardError(409, '该项目已存在长期托管职责，请直接修改或先收回');
        }
        // 已收回或已过期的旧职责重新启用时，重新绑定当前代次并递增 version
        const existingId = String(existing.id);
        this.db.prepare(`
          UPDATE steward_charters
          SET host_id = ?, canonical_dir = ?, read_generation = ?, manage_generation = ?, dispatch_generation = ?,
              version = version + 1, state = 'active', scope_summary = ?,
              allowed_work_kinds_json = ?, excluded_work_kinds_json = ?, priority = ?,
              max_dispatches_per_day = ?, max_active_goals = ?, expires_at_ms = ?,
              exit_conditions_json = ?, updated_at = ?
          WHERE id = ?
        `).run(
          hostId, auth.canonicalDir, auth.readGen, auth.manageGen, auth.dispatchGen,
          input.scopeSummary, JSON.stringify([...new Set(allowed)]), JSON.stringify([...new Set(excluded)]),
          input.priority ?? 50, input.maxDispatchesPerDay ?? 3, input.maxActiveGoals ?? 1,
          expiresAtMs, JSON.stringify(input.exitConditions ?? []), at, existingId,
        );
        this.deps.store.recordStewardChanged('charters');
        const refreshed = this.db.prepare('SELECT * FROM steward_charters WHERE id = ?').get(existingId) as Record<string, unknown>;
        return this.hydrateInTx(refreshed);
      }

      const id = randomUUID();
      this.db.prepare(`
        INSERT INTO steward_charters (
          id, host_id, project_id, canonical_dir, read_generation, manage_generation, dispatch_generation,
          version, state, scope_summary, allowed_work_kinds_json, excluded_work_kinds_json,
          priority, max_dispatches_per_day, max_active_goals, expires_at_ms, exit_conditions_json,
          created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, 1, 'active', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        id, hostId, input.projectId, auth.canonicalDir, auth.readGen, auth.manageGen, auth.dispatchGen,
        input.scopeSummary, JSON.stringify([...new Set(allowed)]), JSON.stringify([...new Set(excluded)]),
        input.priority ?? 50, input.maxDispatchesPerDay ?? 3, input.maxActiveGoals ?? 1,
        expiresAtMs, JSON.stringify(input.exitConditions ?? []), at, at,
      );
      this.deps.store.recordStewardChanged('charters');
      const created = this.db.prepare('SELECT * FROM steward_charters WHERE id = ?').get(id) as Record<string, unknown>;
      return this.hydrateInTx(created);
    });
  }

  patch(id: string, raw: unknown): StewardCharterRecord {
    const parsed = StewardCharterPatchSchema.safeParse(raw);
    if (!parsed.success) throw new StewardError(400, parsed.error.issues[0]?.message ?? '修改长期托管参数无效');
    const input = parsed.data;
    this.deps.preferences.reconcile();
    const hostId = this.deps.hostId();

    return this.deps.store.runInTransaction(() => {
      const row = this.db.prepare('SELECT * FROM steward_charters WHERE id = ? AND host_id = ?').get(id, hostId) as Record<string, unknown> | undefined;
      if (!row) throw new StewardError(404, '长期托管职责不存在');
      if (Number(row.version) !== input.version) throw new StewardError(409, '长期托管职责已更新，请刷新后重试');
      const currentState = this.reconcileCharterStateInTx(row);
      const at = this.nowIso();

      if (input.action === 'revoke') {
        this.db.prepare("UPDATE steward_charters SET state = 'revoked', version = version + 1, updated_at = ? WHERE id = ?").run(at, id);
      } else if (input.action === 'pause') {
        if (currentState !== 'active') throw new StewardError(409, '只有生效中的职责可以暂停');
        this.db.prepare("UPDATE steward_charters SET state = 'paused', version = version + 1, updated_at = ? WHERE id = ?").run(at, id);
      } else if (input.action === 'resume') {
        if (currentState !== 'paused') throw new StewardError(409, '只有已暂停的职责可以恢复');
        this.assertDispatchableProject(String(row.project_id));
        this.db.prepare("UPDATE steward_charters SET state = 'active', version = version + 1, updated_at = ? WHERE id = ?").run(at, id);
      } else {
        if (currentState === 'revoked' || currentState === 'expired') {
          throw new StewardError(409, '已收回或过期的职责不可直接修改，请重新设置');
        }
        const nextExpires: number | null = input.expiresAt === undefined
          ? (row.expires_at_ms != null ? Number(row.expires_at_ms) : null)
          : input.expiresAt === null
            ? null
            : Date.parse(input.expiresAt);
        if (typeof nextExpires === 'number' && (!Number.isFinite(nextExpires) || nextExpires <= this.now())) {
          throw new StewardError(400, '有效期必须是未来的合法时间');
        }
        this.db.prepare(`
          UPDATE steward_charters
          SET scope_summary = ?, allowed_work_kinds_json = ?, excluded_work_kinds_json = ?,
              priority = ?, max_dispatches_per_day = ?, max_active_goals = ?,
              expires_at_ms = ?, exit_conditions_json = ?, version = version + 1, updated_at = ?
          WHERE id = ?
        `).run(
          input.scopeSummary ?? String(row.scope_summary),
          input.allowedWorkKinds ? JSON.stringify([...new Set(input.allowedWorkKinds)]) : String(row.allowed_work_kinds_json),
          input.excludedWorkKinds ? JSON.stringify([...new Set(input.excludedWorkKinds)]) : String(row.excluded_work_kinds_json),
          input.priority ?? Number(row.priority),
          input.maxDispatchesPerDay ?? Number(row.max_dispatches_per_day),
          input.maxActiveGoals ?? Number(row.max_active_goals),
          nextExpires,
          input.exitConditions ? JSON.stringify(input.exitConditions) : String(row.exit_conditions_json),
          at,
          id,
        );
      }

      this.deps.store.recordStewardChanged('charters');
      const refreshed = this.db.prepare('SELECT * FROM steward_charters WHERE id = ?').get(id) as Record<string, unknown>;
      return this.hydrateInTx(refreshed);
    });
  }

  /** 按事件驱动评估长期托管职责下一步：零忙活、零模型空转、一层直派、永不接手手开会话。 */
  evaluateEvent(charterId: string, raw: unknown): {
    event: StewardCharterEventRecord;
    suggestion?: StewardCharterSuggestionRecord;
    charter: StewardCharterRecord;
    replayed: boolean;
  } {
    const parsed = StewardCharterEventSchema.safeParse(raw);
    if (!parsed.success) throw new StewardError(400, parsed.error.issues[0]?.message ?? '长期托管事件参数无效');
    const input = parsed.data;
    this.deps.preferences.reconcile();
    const hostId = this.deps.hostId();

    const recordOnly = (
      projectId: string,
      fingerprint: string,
      decision: StewardCharterDecision,
      detail: string,
      opts?: { suggestionKind?: 'reuse' | 'out_of_scope'; dispatchActionKey?: string; workItemId?: string },
    ) => {
      let suggestion: StewardCharterSuggestionRecord | undefined;
      const evt = this.deps.store.runInTransaction(() => {
        const at = this.nowIso();
        const evtId = randomUUID();
        this.db.prepare(`
          INSERT INTO steward_charter_events (
            id, charter_id, host_id, project_id, event_key, event_kind, fingerprint,
            title, detail, decision, dispatch_action_key, work_item_id, model_calls, critical, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)
        `).run(
          evtId, charterId, hostId, projectId, input.eventKey, input.eventKind, fingerprint,
          input.title ?? '', detail, decision, opts?.dispatchActionKey ?? null, opts?.workItemId ?? null,
          input.critical ? 1 : 0, at,
        );
        if (opts?.suggestionKind) {
          const sid = randomUUID();
          this.db.prepare(`
            INSERT INTO steward_charter_suggestions (
              id, charter_id, host_id, project_id, event_key, kind, title, detail, reuse_ref, status, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', ?, ?)
          `).run(
            sid, charterId, hostId, projectId, input.eventKey, opts.suggestionKind,
            input.title?.trim() || (opts.suggestionKind === 'reuse' ? '发现可复用的已有工作' : '发现职责范围外机会'),
            detail, input.reuseRef ?? null, at, at,
          );
          const sRow = this.db.prepare('SELECT * FROM steward_charter_suggestions WHERE id = ?').get(sid) as Record<string, unknown>;
          suggestion = rowToSuggestion(sRow);
        }
        this.deps.store.recordStewardChanged('charters');
        const eRow = this.db.prepare('SELECT * FROM steward_charter_events WHERE id = ?').get(evtId) as Record<string, unknown>;
        return rowToEvent(eRow);
      });
      return { event: evt, ...(suggestion ? { suggestion } : {}), charter: this.get(charterId), replayed: false };
    };

    // 先在事务内做幂等检查与状态/门禁判定（绝不在事务内调用 dispatch.flushPending）
    const precheck = this.deps.store.runInTransaction(() => {
      const existingEvt = this.db.prepare('SELECT * FROM steward_charter_events WHERE event_key = ?').get(input.eventKey) as Record<string, unknown> | undefined;
      if (existingEvt) {
        return { kind: 'replay' as const, event: rowToEvent(existingEvt) };
      }
      const row = this.db.prepare('SELECT * FROM steward_charters WHERE id = ? AND host_id = ?').get(charterId, hostId) as Record<string, unknown> | undefined;
      if (!row) throw new StewardError(404, '长期托管职责不存在');
      const state = this.reconcileCharterStateInTx(row);
      const projectId = String(row.project_id);
      const fp = (input.fingerprint ?? '').trim() || (input.title ? sha256(`${input.eventKind}\0${input.title}`).slice(0, 24) : '');
      const allowed = parseJsonArray<StewardWorkKind>(row.allowed_work_kinds_json);
      const excluded = parseJsonArray<StewardWorkKind>(row.excluded_work_kinds_json);
      const metrics = this.computeMetricsInTx(charterId, Number(row.max_dispatches_per_day));

      const activeCharterDispatches = Number((this.db.prepare(`
        SELECT COUNT(*) AS cnt FROM steward_dispatches d
        LEFT JOIN work_items w ON w.id = d.work_item_id
        WHERE d.client_message_id = ?
          AND (d.state IN ('pending', 'queued') OR (d.state = 'dispatched' AND w.status NOT IN ('completed', 'failed') AND w.archived_at IS NULL AND w.deleted_at IS NULL))
      `).get(`charter:${charterId}`) as { cnt?: number } | undefined)?.cnt ?? 0);

      const alreadyDispatchedFp = fp
        ? Boolean(this.db.prepare(`
            SELECT 1 FROM steward_charter_events
            WHERE charter_id = ? AND fingerprint = ? AND decision = 'dispatched'
            LIMIT 1
          `).get(charterId, fp))
        : false;

      return {
        kind: 'fresh' as const,
        state,
        projectId,
        fp,
        allowed,
        excluded,
        scopeSummary: String(row.scope_summary),
        maxDispatchesPerDay: Number(row.max_dispatches_per_day),
        maxActiveGoals: Number(row.max_active_goals),
        dispatchesToday: metrics.dispatchesToday,
        activeCharterDispatches,
        alreadyDispatchedFp,
      };
    });

    if (precheck.kind === 'replay') {
      return { event: precheck.event, charter: this.get(charterId), replayed: true };
    }

    const { projectId, fp, state } = precheck;

    // 1. 静默心跳 / 普通完成事件：零动作、零模型调用
    if (input.eventKind === 'idle_tick' || input.eventKind === 'goal_completed') {
      return recordOnly(projectId, fp, 'noop', input.detail || '当前没有新的职责内问题，保持静默且不调用模型');
    }

    // 2. 用户手开会话事件：绝不接管
    if (input.eventKind === 'manual_session_event') {
      return recordOnly(projectId, fp, 'skipped_manual_session', input.detail || '用户手开会话由本人全权掌控，长期托管绝不接手');
    }

    // 3. 职责生命周期与授权边界（过期 / 撤权 / 暂停均不再开工）
    if (state === 'expired') {
      return recordOnly(projectId, fp, 'blocked_expired', '长期托管职责已过期，不再因旧事件或重启开工');
    }
    if (state === 'revoked') {
      return recordOnly(projectId, fp, 'blocked_revoked', '长期托管职责已收回或项目授权变化，不再开工');
    }
    if (state === 'paused') {
      return recordOnly(projectId, fp, 'blocked_paused', '长期托管职责已暂停，等待手动恢复');
    }

    // 4. 重复建设 -> 仅建议复用，不开新会话
    if (input.eventKind === 'duplicate_work') {
      return recordOnly(
        projectId,
        fp,
        'suggest_reuse',
        input.detail || '检测到与既有能力/成果高度重复的建设机会，建议优先复用而非重造',
        { suggestionKind: 'reuse' },
      );
    }

    // 5. 越界机会或不在授权工作类型内 -> 仅给建议，不越权开工
    const workKind: StewardWorkKind = input.workKind ?? classifyWorkKind(`${input.title ?? ''}\n${input.detail ?? ''}`);
    const outOfScope = input.eventKind === 'out_of_scope_opportunity'
      || precheck.excluded.includes(workKind)
      || (precheck.allowed.length > 0 && !precheck.allowed.includes(workKind));
    if (outOfScope) {
      return recordOnly(
        projectId,
        fp,
        'suggest_only',
        input.detail || `检测到职责范围外机会（${workKind}），仅记录建议供本人决定，不自动派发`,
        { suggestionKind: 'out_of_scope' },
      );
    }

    // 6. 同一回归指纹至多派发一次修复
    if (precheck.alreadyDispatchedFp) {
      return recordOnly(projectId, fp, 'dedup_skip', '该回归问题已派发过修复，避免重复开工');
    }

    // 7. 项目级纠偏门禁（ST-14）
    const directiveBlock = checkActiveDirectiveBlock(this.db, projectId, `${input.title ?? ''}\n${input.detail ?? ''}`, this.now(), hostId);
    if (directiveBlock) {
      return recordOnly(projectId, fp, 'blocked_directive', directiveBlock.reason);
    }

    // 8. 预算与在途上限检查
    if (precheck.dispatchesToday >= precheck.maxDispatchesPerDay) {
      return recordOnly(projectId, fp, 'blocked_budget', `已达到当日长期托管派发上限（${precheck.maxDispatchesPerDay}）`);
    }
    if (precheck.activeCharterDispatches >= precheck.maxActiveGoals) {
      return recordOnly(projectId, fp, 'blocked_active_cap', `已有 ${precheck.activeCharterDispatches} 项长期托管任务在途，达到上限（${precheck.maxActiveGoals}）`);
    }

    // 9. 容量感知检查（ST-15）
    if (this.deps.capacity) {
      const cap = this.deps.capacity.canAdmitAutonomous(projectId);
      if (!cap.allow) {
        return recordOnly(projectId, fp, 'blocked_capacity', cap.reason || '当前人类判断或执行容量不足，暂缓自动开工');
      }
    }

    // 10. 授权范围内新回归：严格经由 ST-04 一层直派真实工作会话（零项目负责人会话）
    const title = (input.title?.trim() || '修复授权范围内新回归').slice(0, 160);
    const original = `[长期托管:${precheck.scopeSummary}] ${title}${input.detail ? ` — ${input.detail}` : ''}`;
    const goal = [
      `来源：项目长期托管职责（${precheck.scopeSummary}）· 一层直派`,
      `问题描述：${title}`,
      ...(input.detail ? [`详情与线索：${input.detail}`] : []),
      '禁止自动提交、合并、推送或发布；修复后请给出明确验证结果与未验证边界。',
    ].join('\n');

    const dispatched = this.deps.dispatch.reserveFromCharter({
      charterId,
      requestId: `charter-evt:${charterId}:${input.eventKey}`,
      projectId,
      title,
      goal,
      original,
      requestedEngine: input.requestedEngine,
    });

    if (dispatched.state === 'blocked' || dispatched.state === 'cancelled' || dispatched.state === 'failed') {
      return recordOnly(
        projectId,
        fp,
        dispatched.reason.includes('纠偏') ? 'blocked_directive' : 'blocked_revoked',
        dispatched.reason || 'ST-04 直派守卫拒绝执行',
        { dispatchActionKey: dispatched.actionKey },
      );
    }

    return recordOnly(
      projectId,
      fp,
      'dispatched',
      `已通过 ST-04 一层直派真实修复会话（actionKey=${dispatched.actionKey}）`,
      { dispatchActionKey: dispatched.actionKey, workItemId: dispatched.workItemId },
    );
  }

  patchSuggestion(suggestionId: string, raw: unknown): StewardCharterSuggestionRecord {
    const parsed = StewardCharterSuggestionPatchSchema.safeParse(raw);
    if (!parsed.success) throw new StewardError(400, '建议状态无效');
    const hostId = this.deps.hostId();
    return this.deps.store.runInTransaction(() => {
      const row = this.db.prepare('SELECT * FROM steward_charter_suggestions WHERE id = ? AND host_id = ?').get(suggestionId, hostId) as Record<string, unknown> | undefined;
      if (!row) throw new StewardError(404, '长期托管建议不存在');
      const at = this.nowIso();
      this.db.prepare('UPDATE steward_charter_suggestions SET status = ?, updated_at = ? WHERE id = ?')
        .run(parsed.data.status, at, suggestionId);
      this.deps.store.recordStewardChanged('charters');
      const updated = this.db.prepare('SELECT * FROM steward_charter_suggestions WHERE id = ?').get(suggestionId) as Record<string, unknown>;
      return rowToSuggestion(updated);
    });
  }
}
