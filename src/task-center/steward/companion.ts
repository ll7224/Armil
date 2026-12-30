/**
 * 管家 ST-17：可选的跨端成果视图（受限设备 API、对象级作用域、单次消费与桌面联动）。
 *
 * 架构不变量：
 * 1. 绝不向设备开放 `/api/v1/steward/*` 管理面；设备只能访问受限 `/api/v1/companion/results*`；
 * 2. 强对象级权限：设备必须已配对未吊销、在本机由管理员显式开启 `steward_companion_grants`、且仅可见
 *    `allowed_project_ids ∩ activeCockpitProjects ∩ steward_access(read & manage)` 交集内的成果摘要；
 * 3. 强脱敏边界：绝不返回本机绝对路径、`relPath`、预览文件原始字节或任意本地文件；
 * 4. 跨端单次消费与版本绑定：任一端（手机 / 远端桌面 / 本机管理员）处理完某个 `(resultId, artifactVersion)` 后，
 *    其余所有端立即失效（409 `RESULT_ALREADY_DECIDED`），过期版本/旧序号/旧代次一律 409 拒绝重放；
 * 5. 本仓只交付受限后端契约、桌面联动与测试；伴侣端页面由其独立仓库承接。
 */
import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { AdminTokenStore, AuthIdentity } from '../auth.js';
import type { ProjectConfig } from '../config.js';
import type { TaskStore } from '../store.js';
import {
  CompanionResultDecideSchema,
  StewardCompanionGrantPutSchema,
  type CompanionActorScope,
  type CompanionResultDecideResponse,
  type CompanionResultDecisionRecord,
  type CompanionResultsResponse,
  type CompanionResultSummary,
  type StewardCompanionGrantRecord,
  type StewardCompanionGrantsView,
  type StewardResultRecord,
} from './contract.js';
import type { StewardResultService } from './results.js';
import { StewardError, type StewardPreferences } from './settings.js';

export interface StewardCompanionDeps {
  store: TaskStore;
  tokens: AdminTokenStore;
  preferences: StewardPreferences;
  results: StewardResultService;
  hostId: () => string;
  projects: () => readonly ProjectConfig[];
  now?: () => number;
}

function parseIds(raw: unknown): string[] {
  if (typeof raw !== 'string' || !raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === 'string') : [];
  } catch {
    return [];
  }
}

function sanitizeSummaryText(raw: string, maxLen = 400): string {
  return raw
    .replace(/\/(?:Users|home|var|tmp|private|etc|opt|Volumes)\/[^\s"'`<>]+/g, '[本机路径已隐藏]')
    .replace(/[A-Za-z]:\\[^\s"'`<>]+/g, '[本机路径已隐藏]')
    .replace(/(sk-[a-zA-Z0-9_-]{12,}|ghp_[a-zA-Z0-9]{16,}|Bearer\s+[a-zA-Z0-9._-]{12,})/gi, '[已脱敏]')
    .trim()
    .slice(0, maxLen);
}

function actorScopeOf(auth: AuthIdentity): CompanionActorScope {
  if (auth.kind === 'admin') return 'local_admin';
  return auth.scope === 'remote_desktop' ? 'remote_desktop' : 'mobile_cockpit';
}

function mapDecisionRow(r: Record<string, unknown>): CompanionResultDecisionRecord {
  return {
    id: String(r.id),
    resultId: String(r.result_id),
    resultSeq: Number(r.result_seq),
    artifactVersion: String(r.artifact_version),
    action: r.action === 'revise' ? 'revise' : 'keep',
    actor: String(r.actor),
    actorScope: r.actor_scope as CompanionActorScope,
    ...(typeof r.feedback_id === 'string' && r.feedback_id ? { feedbackId: r.feedback_id } : {}),
    status: r.status === 'superseded' ? 'superseded' : 'applied',
    createdAt: String(r.created_at),
  };
}

export class StewardCompanionService {
  private readonly db: DatabaseSync;
  private readonly now: () => number;

  constructor(private readonly deps: StewardCompanionDeps) {
    this.db = deps.store.getDatabase();
    this.now = deps.now ?? Date.now;
  }

  private nowIso(): string {
    return new Date(this.now()).toISOString();
  }

  /** 供 /api/v1/health 与 SSE 过滤调用：检查某已配对设备是否获准访问跨端成果视图。 */
  hasActiveDeviceGrant(deviceId: string): boolean {
    const settings = this.deps.preferences.read();
    if (!settings.enabled) return false;
    const row = this.db.prepare(`
      SELECT g.enabled, g.allowed_project_ids_json
      FROM steward_companion_grants g
      JOIN device_tokens dt ON dt.id = g.device_id AND dt.revoked_at IS NULL
      WHERE g.device_id = ? AND g.host_id = ? AND g.enabled = 1
    `).get(deviceId, this.deps.hostId()) as { enabled?: number; allowed_project_ids_json?: string } | undefined;
    if (!row || !row.enabled) return false;
    const allowed = parseIds(row.allowed_project_ids_json);
    const managed = new Set(settings.manageProjectIds ?? []);
    return allowed.some(id => managed.has(id));
  }

  /** 供 SSE 正向事件投影调用：仅对获准该项目的设备转发脱敏 `companion.result.updated`。 */
  isDeviceAllowedForProject(auth: AuthIdentity, projectId: string): boolean {
    const settings = this.deps.preferences.read();
    if (!settings.enabled) return false;
    const activeIds = new Set(this.deps.projects().map(p => p.id));
    if (!activeIds.has(projectId)) return false;
    if (!settings.manageProjectIds?.includes(projectId) || !settings.projectIds.includes(projectId)) return false;
    if (auth.kind === 'admin') return true;
    const row = this.db.prepare(`
      SELECT g.enabled, g.scope, g.allowed_project_ids_json
      FROM steward_companion_grants g
      JOIN device_tokens dt ON dt.id = g.device_id AND dt.revoked_at IS NULL
      WHERE g.device_id = ? AND g.host_id = ? AND g.enabled = 1
    `).get(auth.deviceId, this.deps.hostId()) as { enabled?: number; scope?: string; allowed_project_ids_json?: string } | undefined;
    if (!row || !row.enabled || row.scope !== auth.scope) return false;
    return parseIds(row.allowed_project_ids_json).includes(projectId);
  }

  /** 本机管理员视图：列出全部未吊销已配对设备及其跨端成果授权与最近跨端处理记录。 */
  listGrants(): StewardCompanionGrantsView {
    this.deps.preferences.reconcile();
    const hostId = this.deps.hostId();
    const devices = this.deps.tokens.listDevices().filter(d => !d.revokedAt);
    const grantRows = this.db.prepare('SELECT * FROM steward_companion_grants WHERE host_id = ?').all(hostId) as Record<string, unknown>[];
    const grantById = new Map(grantRows.map(r => [String(r.device_id), r]));
    const grants: StewardCompanionGrantRecord[] = devices.map(d => {
      const g = grantById.get(d.deviceId);
      return {
        deviceId: d.deviceId,
        deviceName: d.deviceName,
        platform: d.platform,
        scope: d.scope,
        enabled: Boolean(g?.enabled),
        allowedProjectIds: parseIds(g?.allowed_project_ids_json),
        allowDecisions: g ? Boolean(g.allow_decisions) : true,
        version: g ? Number(g.version) : 1,
        ...(typeof g?.updated_at === 'string' ? { updatedAt: g.updated_at } : {}),
      };
    });
    const recentRows = this.db.prepare(`
      SELECT * FROM steward_companion_decisions
      WHERE host_id = ?
      ORDER BY created_at DESC, rowid DESC
      LIMIT 30
    `).all(hostId) as Record<string, unknown>[];
    return {
      hostId,
      grants,
      recentDecisions: recentRows.map(mapDecisionRow),
    };
  }

  /** 本机管理员配置单个已配对设备的对象级跨端成果视图授权。 */
  upsertGrant(raw: unknown): StewardCompanionGrantRecord {
    const parsed = StewardCompanionGrantPutSchema.safeParse(raw);
    if (!parsed.success) throw new StewardError(400, parsed.error.issues[0]?.message ?? '跨端授权参数无效');
    const input = parsed.data;
    this.deps.preferences.reconcile();
    const settings = this.deps.preferences.read();
    if (!settings.enabled && input.enabled) throw new StewardError(403, '请先启用管家再开启跨端成果视图');

    const device = this.deps.tokens.listDevices().find(d => d.deviceId === input.deviceId && !d.revokedAt);
    if (!device) throw new StewardError(404, '目标设备不存在或已吊销');

    const managed = new Set(settings.manageProjectIds ?? []);
    const activeIds = new Set(this.deps.projects().map(p => p.id));
    const uniqueProjects = [...new Set(input.allowedProjectIds)];
    for (const pid of uniqueProjects) {
      if (!managed.has(pid) || !activeIds.has(pid)) {
        throw new StewardError(400, `项目 ${pid} 未开启管家托管授权，不能开放给跨端成果视图`);
      }
    }

    const hostId = this.deps.hostId();
    const updated = this.deps.store.runInTransaction(() => {
      const existing = this.db.prepare('SELECT * FROM steward_companion_grants WHERE device_id = ?')
        .get(input.deviceId) as Record<string, unknown> | undefined;
      if (existing && input.expectedVersion !== undefined && Number(existing.version) !== input.expectedVersion) {
        throw new StewardError(409, '跨端授权版本已变更，请刷新后重试');
      }
      const nextVersion = existing ? Number(existing.version) + 1 : 1;
      const at = this.nowIso();
      const allowDecisions = input.allowDecisions ?? (existing ? Boolean(existing.allow_decisions) : true);
      if (existing) {
        this.db.prepare(`
          UPDATE steward_companion_grants
          SET host_id = ?, scope = ?, enabled = ?, allowed_project_ids_json = ?,
              allow_decisions = ?, version = ?, updated_at = ?
          WHERE device_id = ?
        `).run(hostId, device.scope, input.enabled ? 1 : 0, JSON.stringify(uniqueProjects), allowDecisions ? 1 : 0, nextVersion, at, input.deviceId);
      } else {
        this.db.prepare(`
          INSERT INTO steward_companion_grants (
            device_id, host_id, scope, enabled, allowed_project_ids_json, allow_decisions, version, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, 1, ?)
        `).run(input.deviceId, hostId, device.scope, input.enabled ? 1 : 0, JSON.stringify(uniqueProjects), allowDecisions ? 1 : 0, at);
      }
      this.deps.store.recordStewardChanged('companion');
      return {
        deviceId: device.deviceId,
        deviceName: device.deviceName,
        platform: device.platform,
        scope: device.scope,
        enabled: input.enabled,
        allowedProjectIds: uniqueProjects,
        allowDecisions,
        version: nextVersion,
        updatedAt: at,
      } satisfies StewardCompanionGrantRecord;
    });
    return updated;
  }

  /** 设备被吊销或自解绑时同步清理跨端成果授权。 */
  revokeDeviceGrant(deviceId: string): void {
    this.deps.store.runInTransaction(() => {
      const res = this.db.prepare('DELETE FROM steward_companion_grants WHERE device_id = ?').run(deviceId);
      if (res.changes) this.deps.store.recordStewardChanged('companion');
    });
  }

  private resolveCallerScope(auth: AuthIdentity): {
    actorScope: CompanionActorScope;
    allowedProjectIds: string[];
    allowDecisions: boolean;
  } {
    this.deps.preferences.reconcile();
    const settings = this.deps.preferences.read();
    if (!settings.enabled) throw new StewardError(403, '管家当前未启用');
    const activeIds = new Set(this.deps.projects().map(p => p.id));
    const managed = (settings.manageProjectIds ?? []).filter(id => activeIds.has(id) && settings.projectIds.includes(id));

    if (auth.kind === 'admin') {
      return { actorScope: 'local_admin', allowedProjectIds: managed, allowDecisions: true };
    }

    const row = this.db.prepare(`
      SELECT g.enabled, g.scope, g.allowed_project_ids_json, g.allow_decisions
      FROM steward_companion_grants g
      JOIN device_tokens dt ON dt.id = g.device_id AND dt.revoked_at IS NULL
      WHERE g.device_id = ? AND g.host_id = ?
    `).get(auth.deviceId, this.deps.hostId()) as {
      enabled?: number;
      scope?: string;
      allowed_project_ids_json?: string;
      allow_decisions?: number;
    } | undefined;
    if (!row || !row.enabled || row.scope !== auth.scope) {
      throw new StewardError(403, '当前设备未获跨端成果视图授权，请在本机桌面端开启');
    }
    const managedSet = new Set(managed);
    const allowedProjectIds = parseIds(row.allowed_project_ids_json).filter(id => managedSet.has(id));
    return {
      actorScope: actorScopeOf(auth),
      allowedProjectIds,
      allowDecisions: Boolean(row.allow_decisions),
    };
  }

  private findResolution(resultId: string, artifactVersion: string): CompanionResultSummary['resolved'] {
    const comp = this.db.prepare(`
      SELECT action, actor, actor_scope, created_at FROM steward_companion_decisions
      WHERE result_id = ? AND artifact_version = ? AND status = 'applied'
      LIMIT 1
    `).get(resultId, artifactVersion) as { action: 'keep' | 'revise'; actor: string; actor_scope: CompanionActorScope; created_at: string } | undefined;
    if (comp) {
      return { action: comp.action, actor: comp.actor, actorScope: comp.actor_scope, at: comp.created_at };
    }
    // 本机桌面端经 ST-09 原生入口处理过同一版本时，跨端同样立即标为已处理失效
    const localFb = this.db.prepare(`
      SELECT action, created_at FROM steward_result_feedback
      WHERE result_id = ? AND artifact_version = ? AND delivery_status IN ('not_applicable', 'pending', 'sent', 'settled')
      ORDER BY created_at ASC LIMIT 1
    `).get(resultId, artifactVersion) as { action: 'keep' | 'revise'; created_at: string } | undefined;
    if (localFb) {
      return { action: localFb.action, actor: 'admin', actorScope: 'local_admin', at: localFb.created_at };
    }
    return undefined;
  }

  private toSummary(rec: StewardResultRecord, allowDecisions: boolean): CompanionResultSummary {
    const proj = this.deps.projects().find(p => p.id === rec.projectId);
    const resolved = this.findResolution(rec.id, rec.artifactVersion);
    const changedSet = new Set(rec.changes.map(c => c.anchorId));
    const regressionSet = new Set(rec.regressions.map(r => r.anchorId));
    return {
      id: rec.id,
      hostId: rec.hostId,
      projectId: rec.projectId,
      projectName: proj?.name ?? rec.projectId,
      workItemId: rec.workItemId,
      mandateId: rec.mandateId,
      kind: rec.kind,
      resultSeq: rec.resultSeq,
      title: sanitizeSummaryText(rec.title, 160),
      summary: sanitizeSummaryText(rec.summary, 400),
      artifactVersion: rec.artifactVersion,
      mandateEpoch: rec.mandateEpoch,
      mandateRevision: rec.mandateRevision,
      isLatest: rec.isLatest,
      actionable: Boolean(rec.isLatest && !resolved && allowDecisions),
      allowDecisions,
      ...(resolved ? { resolved } : {}),
      itemCount: rec.items.length,
      itemsPreview: rec.items.slice(0, 20).map(item => ({
        anchorId: item.anchorId,
        title: sanitizeSummaryText(item.title, 120),
        ...(item.statusLabel ? { statusLabel: sanitizeSummaryText(item.statusLabel, 48) } : {}),
        changed: changedSet.has(item.anchorId),
        regression: regressionSet.has(item.anchorId),
      })),
      changedCount: rec.changes.length,
      regressionCount: rec.regressions.length,
      hasPreview: rec.previewRefs.length > 0,
      nativeDecisionEntry: {
        decideEndpoint: `/api/v1/companion/results/${encodeURIComponent(rec.id)}/decide`,
        deepLink: `agent-os://companion/result/${encodeURIComponent(rec.id)}`,
        openPath: `/open/companion/result/${encodeURIComponent(rec.id)}`,
      },
      createdAt: rec.createdAt,
    };
  }

  /** 受限成果摘要列表：严格按对象级项目范围过滤，绝不暴露本地文件路径。 */
  listResults(auth: AuthIdentity): CompanionResultsResponse {
    const scope = this.resolveCallerScope(auth);
    const allowedSet = new Set(scope.allowedProjectIds);
    const all = this.deps.results.list();
    const filtered = all.items.filter(r => allowedSet.has(r.projectId));
    return {
      hostId: this.deps.hostId(),
      actorScope: scope.actorScope,
      allowedProjectIds: scope.allowedProjectIds,
      allowDecisions: scope.allowDecisions,
      items: filtered.map(r => this.toSummary(r, scope.allowDecisions)),
    };
  }

  /** 受限单条成果摘要：越界项目明确返回 403，绝不泄露跨项目内容或本地路径。 */
  getResult(auth: AuthIdentity, resultId: string): CompanionResultSummary {
    const scope = this.resolveCallerScope(auth);
    const rec = this.deps.results.get(resultId);
    if (!scope.allowedProjectIds.includes(rec.projectId)) {
      throw new StewardError(403, '该成果所属项目不在当前设备授权范围内');
    }
    return this.toSummary(rec, scope.allowDecisions);
  }

  /** 跨端版本绑定决策（保留这版 / 提修改意见）：一端处理后其他端立即失效，过期版本不可重放。 */
  async decide(auth: AuthIdentity, resultId: string, raw: unknown): Promise<CompanionResultDecideResponse> {
    const parsed = CompanionResultDecideSchema.safeParse(raw);
    if (!parsed.success) throw new StewardError(400, parsed.error.issues[0]?.message ?? '跨端决策参数无效');
    const p = parsed.data;
    const hostId = this.deps.hostId();
    if (p.hostId !== hostId) throw new StewardError(409, '主机标识不匹配，操作已拒绝');

    const scope = this.resolveCallerScope(auth);
    if (!scope.allowDecisions) {
      throw new StewardError(403, '当前设备仅开放只读成果摘要，未授权提交跨端决策');
    }

    const rec = this.deps.results.get(resultId);
    if (!scope.allowedProjectIds.includes(rec.projectId)) {
      throw new StewardError(403, '该成果所属项目不在当前设备授权范围内');
    }

    const requestPayload = JSON.stringify({
      resultId,
      action: p.action,
      expectedResultSeq: p.expectedResultSeq,
      expectedArtifactVersion: p.expectedArtifactVersion,
      expectedMandateEpoch: p.expectedMandateEpoch,
      expectedMandateRevision: p.expectedMandateRevision,
      anchorId: p.anchorId ?? null,
      feedbackText: p.feedbackText ?? '',
    });

    // 同主体同 requestId 幂等重放
    const existingReq = this.db.prepare('SELECT * FROM steward_companion_decisions WHERE request_id = ?')
      .get(p.requestId) as Record<string, unknown> | undefined;
    if (existingReq) {
      if (String(existingReq.actor) !== auth.actor || String(existingReq.request_json) !== requestPayload) {
        throw new StewardError(409, '请求编号已被其他内容或端使用，请使用新请求编号');
      }
      return {
        ok: true,
        replayed: true,
        decision: mapDecisionRow(existingReq),
        result: this.toSummary(this.deps.results.get(resultId), scope.allowDecisions),
      };
    }

    // 严格防过期版本重放（结果序号、成果版本、托管代次、约定版本四项必须全部匹配最新值）
    if (
      !rec.isLatest
      || rec.resultSeq !== p.expectedResultSeq
      || rec.artifactVersion !== p.expectedArtifactVersion
      || rec.mandateEpoch !== p.expectedMandateEpoch
      || rec.mandateRevision !== p.expectedMandateRevision
    ) {
      throw new StewardError(409, '成果版本或托管代次已过期，不可重放旧版决策');
    }

    // 一端处理后其他端立即失效（统一检查跨端消费表与 ST-09 原生反馈表）
    const already = this.findResolution(resultId, rec.artifactVersion);
    if (already) {
      throw new StewardError(409, `该成果版本已由 ${already.actor} 处理（${already.action}），当前端决策已失效`);
    }

    // 复用 ST-09 单一事实执行（含工作区实时防漂移与 stageId 串行锁）
    const fbRes = await this.deps.results.submitFeedback(resultId, {
      requestId: `cmp:${p.requestId}`,
      hostId,
      epoch: p.expectedMandateEpoch,
      mandateRevision: p.expectedMandateRevision,
      expectedArtifactVersion: p.expectedArtifactVersion,
      action: p.action,
      ...(p.anchorId ? { anchorId: p.anchorId } : {}),
      ...(p.feedbackText ? { feedbackText: p.feedbackText } : {}),
    });

    const decisionId = `cmd_${randomUUID().slice(0, 12)}`;
    const at = this.nowIso();
    let savedRow: Record<string, unknown>;
    try {
      savedRow = this.deps.store.runInTransaction(() => {
        this.db.prepare(`
          INSERT INTO steward_companion_decisions (
            id, host_id, result_id, result_seq, artifact_version, mandate_id,
            mandate_epoch, mandate_revision, request_id, action, actor, actor_scope,
            feedback_id, request_json, status, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'applied', ?)
        `).run(
          decisionId, hostId, resultId, rec.resultSeq, rec.artifactVersion, rec.mandateId,
          rec.mandateEpoch, rec.mandateRevision, p.requestId, p.action, auth.actor, scope.actorScope,
          fbRes.record.id, requestPayload, at,
        );
        this.deps.store.recordStewardChanged('companion');
        this.deps.store.recordCompanionResultUpdated({
          hostId,
          resultId,
          projectId: rec.projectId,
          workItemId: rec.workItemId,
          artifactVersion: rec.artifactVersion,
          resultSeq: rec.resultSeq,
          action: 'decided',
          resolvedByScope: scope.actorScope,
        });
        return this.db.prepare('SELECT * FROM steward_companion_decisions WHERE id = ?').get(decisionId) as Record<string, unknown>;
      });
    } catch (err) {
      if (err instanceof Error && /UNIQUE/i.test(err.message)) {
        throw new StewardError(409, '该成果版本已由其他端抢先处理，当前操作已失效');
      }
      throw err;
    }

    return {
      ok: true,
      replayed: false,
      decision: mapDecisionRow(savedRow),
      result: this.toSummary(this.deps.results.get(resultId), scope.allowDecisions),
    };
  }
}
