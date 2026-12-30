/**
 * 管家 ST-14：一次纠偏，多项工作各自落地。
 *
 * 架构不变量：
 * 1. 只触及获准管理（`read` + `manage` 且目录/代次一致）的项目内工作，绝不干扰其他项目或用户手开的普通会话；
 * 2. 先确定影响集合（稳定性修复 vs 新增功能等），分别登记 `applied` / `pending` / `skipped_unaffected` / `skipped_human_owned` / `needs_human` / `failed`；
 * 3. 用户在某条线上亲自接手（`released` / `paused` / 人工忙态）后，绝不向其发送自动指令；
 * 4. 逐目标独立投递：单目标失联/失败落 `needs_human` 或 `failed`，绝不阻塞其余目标；
 * 5. 版本防倒退与幂等去重：同 `requestId` 重放直接返回原记录不重复下发，旧版本指令晚到直接标 `superseded` 不推进；
 * 6. 联动 ST-04 派发与 ST-08 代验：`checkActiveDirectiveBlock` 在派发前和代验前实时拦截被纠偏禁止的工作类型，已批准的未受影响工作照常推进。
 */
import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { ProjectConfig } from '../config.js';
import type { TaskStore } from '../store.js';
import {
  StewardDirectiveApplySchema,
  StewardDirectiveCreateSchema,
  StewardDirectivePatchSchema,
  type StewardDirectiveDeliveryStatus,
  type StewardDirectiveRecord,
  type StewardDirectiveStatus,
  type StewardDirectiveTargetRecord,
  type StewardWorkKind,
} from './contract.js';
import { StewardError, type StewardPreferences } from './settings.js';

const STABILITY_RE = /稳定性|崩溃|报错|修复|修好|修补|排障|bug|fix|crash|回归|断线|超时|卡死|故障|止损|补证|泄漏|重试|重复审批/i;
const NEW_FEATURE_RE = /新增|新功能|新建|增加.{0,12}(?:功能|页面|按钮|模块|入口|看板|面板)|开发.{0,12}功能|上线.{0,12}功能|feat|feature|扩展.{0,8}能力|做.{0,8}新/i;
const DESIGN_RE = /设计|拆分|样例|原型|排版|视觉|间距|配色|样式|ui/i;
const REFACTOR_RE = /重构|整理|迁移|清理/i;

export function classifyWorkKind(text: string): StewardWorkKind {
  const s = text.trim();
  if (!s) return 'other';
  // 同时命中「新增功能」时优先判为 new_feature（除非明确是「修复新增页面的崩溃」这类稳定性修复）
  if (STABILITY_RE.test(s) && !/(?:新增|新功能|开发新|增加新)/.test(s)) return 'stability';
  if (NEW_FEATURE_RE.test(s)) return 'new_feature';
  if (STABILITY_RE.test(s)) return 'stability';
  if (DESIGN_RE.test(s)) return 'design';
  if (REFACTOR_RE.test(s)) return 'refactor';
  return 'other';
}

export function inferDirectiveWorkKinds(
  rawText: string,
  explicitAllowed?: readonly StewardWorkKind[],
  explicitBlocked?: readonly StewardWorkKind[],
): { allowedWorkKinds: StewardWorkKind[]; blockedWorkKinds: StewardWorkKind[]; scopeSummary: string } {
  if (explicitAllowed?.length || explicitBlocked?.length) {
    const allowed = [...new Set(explicitAllowed ?? [])];
    const blocked = [...new Set(explicitBlocked ?? [])];
    return {
      allowedWorkKinds: allowed,
      blockedWorkKinds: blocked,
      scopeSummary: rawText.trim().slice(0, 160),
    };
  }
  const s = rawText.trim();
  if (/只(?:修|做|处理|关注).{0,8}(?:稳定性|bug|故障|回归|缺陷)|仅(?:修|做).{0,8}(?:稳定性|bug|故障)|暂停.{0,8}(?:新功能|新增)/i.test(s)) {
    return {
      allowedWorkKinds: ['stability'],
      blockedWorkKinds: ['new_feature'],
      scopeSummary: s.slice(0, 160),
    };
  }
  if (/只(?:做|看).{0,8}(?:设计|原型|样例)|暂不(?:开发|实现|改代码)/i.test(s)) {
    return {
      allowedWorkKinds: ['design'],
      blockedWorkKinds: ['new_feature', 'refactor'],
      scopeSummary: s.slice(0, 160),
    };
  }
  return {
    allowedWorkKinds: [],
    blockedWorkKinds: [],
    scopeSummary: s.slice(0, 160),
  };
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

export interface ActiveDirectiveBlock {
  directiveId: string;
  directiveVersion: number;
  workKind: StewardWorkKind;
  scopeSummary: string;
  reason: string;
}

/** 供 ST-04 派发与 ST-08 自主验收调用：检查该项目是否存在生效中的纠偏禁止该类工作继续派发或验收。 */
export function checkActiveDirectiveBlock(
  db: DatabaseSync,
  projectId: string,
  text: string,
  nowMs = Date.now(),
  hostId?: string,
): ActiveDirectiveBlock | undefined {
  const rows = (hostId
    ? db.prepare(`
        SELECT d.id, d.version, d.scope_summary, d.allowed_work_kinds_json, d.blocked_work_kinds_json, d.expires_at_ms
        FROM steward_directives d
        JOIN steward_access m ON m.project_id = d.project_id AND m.purpose = 'manage' AND m.generation = d.manage_generation
        WHERE d.host_id = ? AND d.project_id = ? AND d.status = 'active' AND (SELECT enabled FROM steward_settings) = 1
        ORDER BY d.updated_at DESC
      `).all(hostId, projectId)
    : db.prepare(`
        SELECT d.id, d.version, d.scope_summary, d.allowed_work_kinds_json, d.blocked_work_kinds_json, d.expires_at_ms
        FROM steward_directives d
        JOIN steward_access m ON m.project_id = d.project_id AND m.purpose = 'manage' AND m.generation = d.manage_generation
        WHERE d.project_id = ? AND d.status = 'active' AND (SELECT enabled FROM steward_settings) = 1
        ORDER BY d.updated_at DESC
      `).all(projectId)) as Array<Record<string, unknown>>;

  if (!rows.length) return undefined;
  const workKind = classifyWorkKind(text);

  for (const row of rows) {
    if (row.expires_at_ms != null && Number(row.expires_at_ms) <= nowMs) continue;
    const allowed = parseJsonArray<StewardWorkKind>(row.allowed_work_kinds_json);
    const blocked = parseJsonArray<StewardWorkKind>(row.blocked_work_kinds_json);
    const isBlocked = blocked.includes(workKind) || (allowed.length > 0 && !allowed.includes(workKind));
    if (isBlocked) {
      const summary = String(row.scope_summary);
      return {
        directiveId: String(row.id),
        directiveVersion: Number(row.version),
        workKind,
        scopeSummary: summary,
        reason: `受项目纠偏「${summary}」限制，当前禁止 ${workKind} 类工作继续派发或自动验收`,
      };
    }
  }
  return undefined;
}

export interface DirectiveTargetDeliverer {
  (target: {
    directiveId: string;
    directiveVersion: number;
    projectId: string;
    mandateId: string;
    workItemId: string;
    stageId: string;
    mandateEpoch: number;
    clientMessageId: string;
    text: string;
  }, assertBeforeWrite: () => void): Promise<{ ok: true; detail?: string } | { ok: false; needsHuman?: boolean; reason: string }>;
}

export interface StewardDirectiveDeps {
  store: TaskStore;
  preferences: StewardPreferences;
  hostId: () => string;
  projects: () => readonly ProjectConfig[];
  canonicalDir: (dir: string) => string;
  userBusy?: (workItemId: string) => boolean;
  deliverToMandate?: DirectiveTargetDeliverer;
  cancelBlockedDispatch?: (actionKey: string, reason: string) => void;
  now?: () => number;
}

function rowToTarget(r: Record<string, unknown>): StewardDirectiveTargetRecord {
  return {
    id: String(r.id),
    directiveId: String(r.directive_id),
    directiveVersion: Number(r.directive_version),
    projectId: String(r.project_id),
    targetKind: r.target_kind === 'dispatch' ? 'dispatch' : 'mandate',
    targetId: String(r.target_id),
    ...(typeof r.work_item_id === 'string' && r.work_item_id ? { workItemId: r.work_item_id } : {}),
    ...(typeof r.stage_id === 'string' && r.stage_id ? { stageId: r.stage_id } : {}),
    ...(r.mandate_epoch != null ? { mandateEpoch: Number(r.mandate_epoch) } : {}),
    workKind: r.work_kind as StewardWorkKind,
    impact: r.impact as StewardDirectiveTargetRecord['impact'],
    deliveryStatus: r.delivery_status as StewardDirectiveDeliveryStatus,
    clientMessageId: String(r.client_message_id),
    detail: String(r.detail ?? ''),
    updatedAt: String(r.updated_at),
  };
}

export class StewardDirectiveService {
  private readonly db: DatabaseSync;
  private readonly now: () => number;

  constructor(private readonly deps: StewardDirectiveDeps) {
    this.db = deps.store.getDatabase();
    this.now = deps.now ?? Date.now;
  }

  private nowIso(): string {
    return new Date(this.now()).toISOString();
  }

  private assertManageableProject(projectId: string): { canonicalDir: string; manageGen: number } {
    const settings = this.deps.preferences.read();
    if (!settings.enabled) throw new StewardError(403, '请先启用管家');
    const manageGen = this.deps.preferences.generation(projectId, 'manage');
    if (manageGen === undefined || !settings.manageProjectIds?.includes(projectId)) {
      throw new StewardError(403, '项目未开启托管授权，无法下发项目级纠偏');
    }
    const project = this.deps.projects().find(p => p.id === projectId);
    if (!project) throw new StewardError(404, '项目不存在');
    const canonicalDir = this.deps.canonicalDir(project.workspaceDir);
    const row = this.db.prepare("SELECT canonical_dir FROM steward_access WHERE project_id = ? AND purpose = 'manage'").get(projectId) as { canonical_dir?: string } | undefined;
    if (!row || row.canonical_dir !== canonicalDir) {
      throw new StewardError(409, '项目工作区目录已变更，请重新核对授权');
    }
    return { canonicalDir, manageGen };
  }

  private hydrate(row: Record<string, unknown>): StewardDirectiveRecord {
    const id = String(row.id);
    const ver = Number(row.version);
    const targetRows = this.db.prepare(`
      SELECT * FROM steward_directive_targets
      WHERE directive_id = ? AND directive_version = ?
      ORDER BY target_kind, target_id
    `).all(id, ver) as Record<string, unknown>[];
    const targets = targetRows.map(rowToTarget);
    const counts = {
      applied: targets.filter(t => t.deliveryStatus === 'applied' || t.deliveryStatus === 'blocked_target').length,
      pending: targets.filter(t => t.deliveryStatus === 'pending').length,
      needsHuman: targets.filter(t => t.deliveryStatus === 'needs_human').length,
      skippedUnaffected: targets.filter(t => t.deliveryStatus === 'skipped_unaffected').length,
      skippedHumanOwned: targets.filter(t => t.deliveryStatus === 'skipped_human_owned').length,
      failed: targets.filter(t => t.deliveryStatus === 'failed').length,
    };
    return {
      id,
      hostId: String(row.host_id),
      projectId: String(row.project_id),
      requestId: String(row.request_id),
      version: ver,
      status: row.status as StewardDirectiveStatus,
      rawText: String(row.raw_text),
      scopeSummary: String(row.scope_summary),
      allowedWorkKinds: parseJsonArray<StewardWorkKind>(row.allowed_work_kinds_json),
      blockedWorkKinds: parseJsonArray<StewardWorkKind>(row.blocked_work_kinds_json),
      ...(row.expires_at_ms != null ? { expiresAt: new Date(Number(row.expires_at_ms)).toISOString() } : {}),
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
      targets,
      counts,
    };
  }

  private expireOverdueInTx(): void {
    this.db.prepare(`
      UPDATE steward_directives SET status = 'expired', updated_at = ?
      WHERE status = 'active' AND expires_at_ms IS NOT NULL AND expires_at_ms <= ?
    `).run(this.nowIso(), this.now());
  }

  list(projectId?: string): { items: StewardDirectiveRecord[] } {
    this.deps.preferences.reconcile();
    const hostId = this.deps.hostId();
    this.deps.store.runInTransaction(() => this.expireOverdueInTx());
    const rows = (projectId
      ? this.db.prepare('SELECT * FROM steward_directives WHERE host_id = ? AND project_id = ? ORDER BY updated_at DESC LIMIT 50').all(hostId, projectId)
      : this.db.prepare('SELECT * FROM steward_directives WHERE host_id = ? ORDER BY updated_at DESC LIMIT 50').all(hostId)) as Record<string, unknown>[];
    const settings = this.deps.preferences.read();
    const allowedProjects = new Set(settings.enabled ? (settings.projectIds ?? []) : []);
    return {
      items: rows
        .filter(r => allowedProjects.has(String(r.project_id)))
        .map(r => this.hydrate(r)),
    };
  }

  /** 为某版本纠偏构建影响集合（严格限于当前项目获准托管的委托与待派发任务，不触及普通用户会话及其他项目）。 */
  private planTargetsInTx(directive: {
    id: string;
    version: number;
    projectId: string;
    allowedWorkKinds: StewardWorkKind[];
    blockedWorkKinds: StewardWorkKind[];
    scopeSummary: string;
  }): Array<{
    targetId: string;
    targetKind: 'mandate' | 'dispatch';
    workItemId?: string;
    stageId?: string;
    mandateEpoch?: number;
    impact: 'affected_block' | 'affected_notify' | 'unaffected';
    deliveryStatus: StewardDirectiveDeliveryStatus;
    clientMessageId: string;
  }> {
    const at = this.nowIso();
    const isBlockedKind = (k: StewardWorkKind) =>
      directive.blockedWorkKinds.includes(k) || (directive.allowedWorkKinds.length > 0 && !directive.allowedWorkKinds.includes(k));
    const isNotifyOnly = directive.blockedWorkKinds.length === 0 && directive.allowedWorkKinds.length === 0;

    const planned: Array<{
      targetId: string;
      targetKind: 'mandate' | 'dispatch';
      workItemId?: string;
      stageId?: string;
      mandateEpoch?: number;
      impact: 'affected_block' | 'affected_notify' | 'unaffected';
      deliveryStatus: StewardDirectiveDeliveryStatus;
      clientMessageId: string;
    }> = [];

    // 1) 当前项目下所有管家托管项（含 tracking/paused/released 以如实区分人工接手跳过）
    const mandates = this.db.prepare(`
      SELECT m.id, m.work_item_id, m.stage_id, m.epoch, m.state,
             w.title, w.goal, w.status AS work_status,
             (SELECT c.original FROM steward_contracts c WHERE c.mandate_id = m.id ORDER BY c.revision DESC LIMIT 1) AS original
      FROM steward_mandates m
      JOIN work_items w ON w.id = m.work_item_id AND w.deleted_at IS NULL AND w.archived_at IS NULL
      WHERE m.project_id = ?
      ORDER BY m.updated_at DESC
    `).all(directive.projectId) as Array<Record<string, unknown>>;

    for (const m of mandates) {
      const targetId = String(m.id);
      const workItemId = String(m.work_item_id);
      const stageId = String(m.stage_id);
      const epoch = Number(m.epoch);
      const mState = String(m.state);
      const workStatus = String(m.work_status);
      if (workStatus === 'completed' || workStatus === 'cancelled') continue;

      const text = `${String(m.title ?? '')}\n${String(m.original ?? m.goal ?? '')}`;
      const workKind = classifyWorkKind(text);
      const affected = isNotifyOnly || isBlockedKind(workKind);
      const impact: 'affected_block' | 'affected_notify' | 'unaffected' = !affected
        ? 'unaffected'
        : isBlockedKind(workKind) ? 'affected_block' : 'affected_notify';

      let deliveryStatus: StewardDirectiveDeliveryStatus;
      let detail: string;
      if (mState === 'released' || mState === 'paused' || this.deps.userBusy?.(workItemId)) {
        deliveryStatus = 'skipped_human_owned';
        detail = mState === 'released' ? '用户已收回亲自接手，不再发送自动纠偏指令' : '当前由人工接管或已暂停，跳过自动发送';
      } else if (impact === 'unaffected') {
        deliveryStatus = 'skipped_unaffected';
        detail = `属于允许继续的 ${workKind} 类工作，不受本次纠偏阻断`;
      } else {
        deliveryStatus = 'pending';
        detail = '待投递项目级纠偏通知';
      }

      const clientMessageId = `steward:directive:${directive.id}:v${directive.version}:mandate:${targetId}`;
      this.db.prepare(`
        INSERT OR IGNORE INTO steward_directive_targets (
          id, directive_id, directive_version, project_id, target_kind, target_id,
          work_item_id, stage_id, mandate_epoch, work_kind, impact, delivery_status, client_message_id, detail, updated_at
        ) VALUES (?, ?, ?, ?, 'mandate', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        `dt_${randomUUID().slice(0, 12)}`, directive.id, directive.version, directive.projectId, targetId,
        workItemId, stageId, epoch, workKind, impact, deliveryStatus, clientMessageId, detail, at,
      );
      planned.push({ targetId, targetKind: 'mandate', workItemId, stageId, mandateEpoch: epoch, impact, deliveryStatus, clientMessageId });
    }

    // 2) 当前项目下尚未出队的管家派发项（pending/queued）
    const dispatches = this.db.prepare(`
      SELECT action_key, title, goal, original, state
      FROM steward_dispatches
      WHERE project_id = ? AND state IN ('pending', 'queued')
      ORDER BY created_at DESC
    `).all(directive.projectId) as Array<Record<string, unknown>>;

    for (const d of dispatches) {
      const actionKey = String(d.action_key);
      const text = `${String(d.title ?? '')}\n${String(d.original ?? d.goal ?? '')}`;
      const workKind = classifyWorkKind(text);
      const blocked = isBlockedKind(workKind);
      const impact = blocked ? 'affected_block' : 'unaffected';
      const deliveryStatus: StewardDirectiveDeliveryStatus = blocked ? 'pending' : 'skipped_unaffected';
      const detail = blocked ? '命中项目纠偏限制，待阻止继续派发' : `属于允许的 ${workKind} 类工作，照常排队`;
      const clientMessageId = `steward:directive:${directive.id}:v${directive.version}:dispatch:${actionKey}`;

      this.db.prepare(`
        INSERT OR IGNORE INTO steward_directive_targets (
          id, directive_id, directive_version, project_id, target_kind, target_id,
          work_item_id, stage_id, mandate_epoch, work_kind, impact, delivery_status, client_message_id, detail, updated_at
        ) VALUES (?, ?, ?, ?, 'dispatch', ?, NULL, NULL, NULL, ?, ?, ?, ?, ?, ?)
      `).run(
        `dt_${randomUUID().slice(0, 12)}`, directive.id, directive.version, directive.projectId, actionKey,
        workKind, impact, deliveryStatus, clientMessageId, detail, at,
      );
      planned.push({ targetId: actionKey, targetKind: 'dispatch', impact, deliveryStatus, clientMessageId });
    }

    return planned;
  }

  /** 创建项目级纠偏并独立向影响集合投递；相同 `requestId` 幂等重放不重复下发。 */
  async create(raw: unknown): Promise<{ directive: StewardDirectiveRecord; replayed: boolean }> {
    const parsed = StewardDirectiveCreateSchema.safeParse(raw);
    if (!parsed.success) {
      throw new StewardError(400, parsed.error.issues[0]?.message ?? '项目纠偏参数无效');
    }
    this.deps.preferences.reconcile();
    const input = parsed.data;
    const hostId = this.deps.hostId();

    const existing = this.db.prepare('SELECT * FROM steward_directives WHERE request_id = ?').get(input.requestId) as Record<string, unknown> | undefined;
    if (existing) {
      if (String(existing.project_id) !== input.projectId || String(existing.raw_text) !== input.rawText) {
        throw new StewardError(409, '相同 requestId 不能替换项目或纠偏原文');
      }
      return { directive: this.hydrate(existing), replayed: true };
    }

    const { canonicalDir, manageGen } = this.assertManageableProject(input.projectId);
    const inferred = inferDirectiveWorkKinds(input.rawText, input.allowedWorkKinds, input.blockedWorkKinds);
    const scopeSummary = input.scopeSummary ?? inferred.scopeSummary;
    const expiresAtMs = input.expiresAt ? Date.parse(input.expiresAt) : null;
    if (input.expiresAt && !Number.isFinite(expiresAtMs)) {
      throw new StewardError(400, '过期时间格式无效');
    }

    const id = `dir_${randomUUID().slice(0, 12)}`;
    const at = this.nowIso();

    this.deps.store.runInTransaction(() => {
      this.db.prepare(`
        INSERT INTO steward_directives (
          id, host_id, project_id, canonical_dir, manage_generation, request_id, version, status,
          raw_text, scope_summary, allowed_work_kinds_json, blocked_work_kinds_json, expires_at_ms, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, 1, 'active', ?, ?, ?, ?, ?, ?, ?)
      `).run(
        id, hostId, input.projectId, canonicalDir, manageGen, input.requestId,
        input.rawText, scopeSummary, JSON.stringify(inferred.allowedWorkKinds), JSON.stringify(inferred.blockedWorkKinds),
        expiresAtMs, at, at,
      );
      this.planTargetsInTx({
        id,
        version: 1,
        projectId: input.projectId,
        allowedWorkKinds: inferred.allowedWorkKinds,
        blockedWorkKinds: inferred.blockedWorkKinds,
        scopeSummary,
      });
      this.deps.store.recordStewardChanged('directives');
    });

    const directive = await this.deliverPendingTargets(id, 1);
    return { directive, replayed: false };
  }

  /** 对单个版本下的 pending/failed 目标逐一独立投递；单目标失联绝不阻塞其余目标，旧版晚到直接拒推。 */
  async deliverPendingTargets(directiveId: string, expectedVersion?: number): Promise<StewardDirectiveRecord> {
    this.deps.preferences.reconcile();
    const hostId = this.deps.hostId();
    const row = this.db.prepare('SELECT * FROM steward_directives WHERE id = ? AND host_id = ?').get(directiveId, hostId) as Record<string, unknown> | undefined;
    if (!row) throw new StewardError(404, '项目纠偏不存在');

    const currentVersion = Number(row.version);
    if (expectedVersion !== undefined && expectedVersion < currentVersion) {
      // 旧版晚到不得推进目标，直接将旧版剩余 pending 标为 superseded
      this.deps.store.runInTransaction(() => {
        this.db.prepare(`
          UPDATE steward_directive_targets SET delivery_status = 'superseded', detail = '已有新版纠偏，旧版不再推进', updated_at = ?
          WHERE directive_id = ? AND directive_version = ? AND delivery_status IN ('pending', 'failed')
        `).run(this.nowIso(), directiveId, expectedVersion);
      });
      throw new StewardError(409, '项目纠偏已升版，旧版本请求已作废');
    }
    if (String(row.status) !== 'active') {
      return this.hydrate(row);
    }

    const targets = this.db.prepare(`
      SELECT * FROM steward_directive_targets
      WHERE directive_id = ? AND directive_version = ? AND delivery_status IN ('pending', 'failed')
      ORDER BY target_kind, target_id
    `).all(directiveId, currentVersion) as Record<string, unknown>[];

    const scopeSummary = String(row.scope_summary);
    const rawText = String(row.raw_text);

    for (const t of targets) {
      // 每次投递前重查指令仍是当前活跃版本
      const freshDir = this.db.prepare('SELECT version, status FROM steward_directives WHERE id = ?').get(directiveId) as { version: number; status: string } | undefined;
      if (!freshDir || freshDir.version !== currentVersion || freshDir.status !== 'active') {
        this.deps.store.runInTransaction(() => {
          this.db.prepare(`
            UPDATE steward_directive_targets SET delivery_status = 'superseded', detail = '投递前纠偏已变更或停用，已停止推进', updated_at = ?
            WHERE id = ? AND delivery_status IN ('pending', 'failed')
          `).run(this.nowIso(), String(t.id));
        });
        break;
      }

      const targetId = String(t.target_id);
      const targetKind = String(t.target_kind);

      if (targetKind === 'dispatch') {
        const reason = `受项目纠偏「${scopeSummary}」限制，已阻止继续派发`;
        try {
          this.deps.cancelBlockedDispatch?.(targetId, reason);
          this.deps.store.runInTransaction(() => {
            this.db.prepare(`
              UPDATE steward_directive_targets SET delivery_status = 'blocked_target', detail = ?, updated_at = ?
              WHERE id = ?
            `).run(reason, this.nowIso(), String(t.id));
            this.deps.store.recordStewardChanged('directives');
          });
        } catch (err) {
          this.deps.store.runInTransaction(() => {
            this.db.prepare(`
              UPDATE steward_directive_targets SET delivery_status = 'needs_human', detail = ?, updated_at = ?
              WHERE id = ?
            `).run(`阻止派发失败，请人工核对：${err instanceof Error ? err.message : String(err)}`.slice(0, 240), this.nowIso(), String(t.id));
            this.deps.store.recordStewardChanged('directives');
          });
        }
        continue;
      }

      // targetKind === 'mandate'：投递前再次核查用户是否已亲自接手或收回（人工优先）
      const workItemId = String(t.work_item_id), stageId = String(t.stage_id), mandateEpoch = Number(t.mandate_epoch);
      const tracked = this.db.prepare(`SELECT 1 FROM steward_mandates WHERE id=? AND work_item_id=? AND stage_id=?
        AND state='tracking' AND epoch=?`);
      const stillManaged = () => !this.deps.userBusy?.(workItemId) && !!tracked.get(targetId, workItemId, stageId, mandateEpoch);
      if (!stillManaged()) {
        this.deps.store.runInTransaction(() => {
          this.db.prepare(`
            UPDATE steward_directive_targets SET delivery_status = 'skipped_human_owned', detail = '用户已接手或控制代次变更，不再发送自动指令', updated_at = ?
            WHERE id = ?
          `).run(this.nowIso(), String(t.id));
          this.deps.store.recordStewardChanged('directives');
        });
        continue;
      }

      const noticeText = `【项目级纠偏 v${currentVersion}】${rawText}\n（本条仅作用于已获托管授权的当前工作；如当前工作属于受限范围，请暂停扩展并等待人工决定。）`;
      // 入队时人工输入可能仍在预览路由；取锁和 liveState 返回后都不能沿用入队时的授权。
      const assertBeforeWrite = () => {
        this.deps.preferences.reconcile();
        if (!stillManaged()) throw new StewardError(409, '用户已接手或控制代次变更，不再发送自动指令');
        if (!this.db.prepare("SELECT 1 FROM steward_directives WHERE id=? AND version=? AND status='active'").get(directiveId, currentVersion))
          throw new StewardError(409, '纠偏已变更或停用，不再发送旧版本');
      };
      try {
        const res = this.deps.deliverToMandate
          ? await this.deps.deliverToMandate({
            directiveId,
            directiveVersion: currentVersion,
            projectId: String(t.project_id),
            mandateId: targetId,
            workItemId, stageId, mandateEpoch,
            clientMessageId: String(t.client_message_id),
            text: noticeText,
          }, assertBeforeWrite)
          : { ok: true as const, detail: '已登记纠偏并生效' };

        // 投递返回后再次核对指令版本与托管代次，防慢请求迟到
        const postDir = this.db.prepare('SELECT version, status FROM steward_directives WHERE id = ?').get(directiveId) as { version: number; status: string } | undefined;
        const nextStatus: StewardDirectiveDeliveryStatus = !postDir || postDir.version !== currentVersion || postDir.status !== 'active'
          ? 'superseded'
          : res.ok
            ? 'applied'
            : !stillManaged() ? 'skipped_human_owned' : res.needsHuman ? 'needs_human' : 'failed';
        const detail = nextStatus === 'superseded'
          ? '投递返回时纠偏已升版'
          : res.ok ? (res.detail ?? '已送达并生效') : res.reason;
        this.deps.store.runInTransaction(() => {
          this.db.prepare('UPDATE steward_directive_targets SET delivery_status = ?, detail = ?, updated_at = ? WHERE id = ?')
            .run(nextStatus, detail.slice(0, 240), this.nowIso(), String(t.id));
          this.deps.store.recordStewardChanged('directives');
        });
      } catch (err) {
        // 单目标异常绝不抛出中断其余目标
        this.deps.store.runInTransaction(() => {
          this.db.prepare("UPDATE steward_directive_targets SET delivery_status = 'needs_human', detail = ?, updated_at = ? WHERE id = ?")
            .run(`目标失联或投递失败，请人工处理：${err instanceof Error ? err.message : String(err)}`.slice(0, 240), this.nowIso(), String(t.id));
          this.deps.store.recordStewardChanged('directives');
        });
      }
    }

    const updated = this.db.prepare('SELECT * FROM steward_directives WHERE id = ?').get(directiveId) as Record<string, unknown>;
    return this.hydrate(updated);
  }

  async apply(directiveId: string, raw: unknown = {}): Promise<StewardDirectiveRecord> {
    const parsed = StewardDirectiveApplySchema.safeParse(raw ?? {});
    if (!parsed.success) throw new StewardError(400, parsed.error.issues[0]?.message ?? '重投参数无效');
    return this.deliverPendingTargets(directiveId, parsed.data.expectedVersion);
  }

  async patch(directiveId: string, raw: unknown): Promise<StewardDirectiveRecord> {
    const parsed = StewardDirectivePatchSchema.safeParse(raw);
    if (!parsed.success) throw new StewardError(400, parsed.error.issues[0]?.message ?? '更新纠偏参数无效');
    this.deps.preferences.reconcile();
    const hostId = this.deps.hostId();
    const input = parsed.data;

    let nextVersion: number | undefined;
    this.deps.store.runInTransaction(() => {
      const row = this.db.prepare('SELECT * FROM steward_directives WHERE id = ? AND host_id = ?').get(directiveId, hostId) as Record<string, unknown> | undefined;
      if (!row) throw new StewardError(404, '项目纠偏不存在');
      const curVer = Number(row.version);
      if (curVer !== input.version) throw new StewardError(409, '项目纠偏版本已变更，请刷新后重试');
      const projectId = String(row.project_id);
      if (input.action !== 'revoke' && input.action !== 'pause') {
        this.assertManageableProject(projectId);
      }

      const at = this.nowIso();
      if (input.action === 'pause' || input.action === 'revoke') {
        const nextStatus = input.action === 'pause' ? 'paused' : 'revoked';
        this.db.prepare('UPDATE steward_directives SET status = ?, version = version + 1, updated_at = ? WHERE id = ?')
          .run(nextStatus, at, directiveId);
        this.db.prepare(`
          UPDATE steward_directive_targets SET delivery_status = 'superseded', detail = ?, updated_at = ?
          WHERE directive_id = ? AND delivery_status IN ('pending', 'failed')
        `).run(input.action === 'pause' ? '纠偏已暂停' : '纠偏已撤销', at, directiveId);
        this.deps.store.recordStewardChanged('directives');
        return;
      }

      const nextRaw = input.rawText ?? String(row.raw_text);
      const inferred = inferDirectiveWorkKinds(
        nextRaw,
        input.allowedWorkKinds ?? parseJsonArray<StewardWorkKind>(row.allowed_work_kinds_json),
        input.blockedWorkKinds ?? parseJsonArray<StewardWorkKind>(row.blocked_work_kinds_json),
      );
      const nextSummary = input.scopeSummary ?? inferred.scopeSummary;
      const nextExpires = input.expiresAt !== undefined
        ? (input.expiresAt ? Date.parse(input.expiresAt) : null)
        : (row.expires_at_ms != null ? Number(row.expires_at_ms) : null);
      if (input.expiresAt && !Number.isFinite(nextExpires)) {
        throw new StewardError(400, '过期时间格式无效');
      }
      nextVersion = curVer + 1;
      this.db.prepare(`
        UPDATE steward_directive_targets SET delivery_status = 'superseded', detail = '已被新版纠偏替代', updated_at = ?
        WHERE directive_id = ? AND directive_version = ? AND delivery_status IN ('pending', 'failed')
      `).run(at, directiveId, curVer);

      this.db.prepare(`
        UPDATE steward_directives
        SET status = 'active', version = ?, raw_text = ?, scope_summary = ?,
            allowed_work_kinds_json = ?, blocked_work_kinds_json = ?, expires_at_ms = ?, updated_at = ?
        WHERE id = ?
      `).run(
        nextVersion, nextRaw, nextSummary,
        JSON.stringify(inferred.allowedWorkKinds), JSON.stringify(inferred.blockedWorkKinds),
        nextExpires, at, directiveId,
      );

      this.planTargetsInTx({
        id: directiveId,
        version: nextVersion,
        projectId,
        allowedWorkKinds: inferred.allowedWorkKinds,
        blockedWorkKinds: inferred.blockedWorkKinds,
        scopeSummary: nextSummary,
      });
      this.deps.store.recordStewardChanged('directives');
    });

    if (nextVersion !== undefined) {
      return this.deliverPendingTargets(directiveId, nextVersion);
    }
    const fresh = this.db.prepare('SELECT * FROM steward_directives WHERE id = ?').get(directiveId) as Record<string, unknown>;
    return this.hydrate(fresh);
  }
}
