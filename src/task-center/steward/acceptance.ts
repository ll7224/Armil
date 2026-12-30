/**
 * 管家 ST-08：授权内自主验收，结论和操作者都是真的。
 *
 * 架构不变量：
 * 1. 复用共享领域服务 `executeSessionAccept`（绝不另造一套验收状态机），硬禁 `allowStopActiveDelegations`，
 *    不调 `userFirst`，不写 `interventions`，不自动归档/提交/合并/推送/发布；
 * 2. 必须同时满足：项目开启 `read`+`manage`+`accept`（含独立 `accept_generation`）、托管处于 `tracking`、
 *    全量运行态安全守卫、`canAccept`、`deliveryGap`（复用同一验证树快照）、以及 ST-06 `verdict === 'verified'`
 *    （黑盒隔离 + 非空要求 + 零主观项 + 零嵌套仓库/产物异常/缺失产物 + 尝试与轮次一致）；
 * 3. 在调用 `accept` / 卸载 worktree **之前**将有界成果与证据摘要写入 `preserved_summary_json`；
 * 4. 活跃会话 `202` 仅落 `outcome = 'accepted'`，仅当 `finishStage` 收到 0 退出完成时升级为 `completed`；
 *    休眠会话经 `runExclusiveSessionAction` + `acceptParkedSession` 提交后落为 `completed`；
 *    人工已结案一律如实记为 `human_accepted`，绝不追写「管家验证通过」；
 * 5. 自动动作单独计数，仅统计当前授权范围内真实完成的自动动作。
 */
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import type { DatabaseSync } from 'node:sqlite';
import type { ProjectConfig } from '../config.js';
import type { DelegationCoordinator } from '../delegation-coordinator.js';
import type { IntakeQueueService } from '../intake-queue.js';
import type { LocalCockpitSession, LocalStageExecutor } from '../local-executor.js';
import { executeSessionAccept, SessionAcceptError, type SessionAcceptDeps } from '../session-accept.js';
import { SessionFollowUpQueueStore } from '../session-followup-queue.js';
import type { StageTask, TaskStore, WorkItem } from '../store.js';
import {
  StewardAcceptTriggerSchema,
  type StewardAcceptBlockedReason,
  type StewardAcceptanceRecord,
  type StewardAcceptanceTriggerResult,
  type StewardAcceptanceView,
  type StewardAutoActionStats,
  type StewardEvidenceReport,
  type StewardMandate,
  type StewardPreservedSummary,
} from './contract.js';
import { checkActiveDirectiveBlock } from './directives.js';
import type { StewardEvidenceService } from './evidence.js';
import type { StewardMandates } from './mandates.js';
import { StewardError, type StewardPreferences } from './settings.js';

const BLOCKING_GOAL_STATUSES = new Set(['active', 'cancelling', 'paused', 'budgetLimited', 'usageLimited', 'blocked']);
const MAX_PRESERVED_FILES = 120;
const MAX_PRESERVED_BYTES = 48 * 1024;
const nowIso = () => new Date().toISOString();

export interface StewardAcceptDeps {
  store: TaskStore;
  preferences: StewardPreferences;
  mandates: StewardMandates;
  evidence: StewardEvidenceService;
  intakeQueue: IntakeQueueService;
  executor: LocalStageExecutor;
  sessionAcceptDeps: SessionAcceptDeps;
  projects: () => readonly ProjectConfig[];
  userBusy: (workItemId: string) => boolean;
  coordinator?: DelegationCoordinator;
}

function parseJson<T>(raw: unknown, fallback: T): T {
  if (typeof raw !== 'string' || !raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function rowToRecord(raw: Record<string, unknown>): StewardAcceptanceRecord {
  const summaryRaw = parseJson<StewardPreservedSummary | Record<string, never>>(raw.preserved_summary_json, {});
  const preservedSummary = summaryRaw && 'preservedAt' in summaryRaw ? summaryRaw as StewardPreservedSummary : undefined;
  return {
    id: String(raw.id),
    mandateId: String(raw.mandate_id),
    projectId: String(raw.project_id),
    workItemId: String(raw.work_item_id),
    stageId: String(raw.stage_id),
    attempt: Number(raw.attempt),
    roundNumber: Number(raw.round_number),
    mandateEpoch: Number(raw.mandate_epoch),
    mandateRevision: Number(raw.mandate_revision),
    actionKey: String(raw.action_key),
    actor: raw.actor as StewardAcceptanceRecord['actor'],
    outcome: raw.outcome as StewardAcceptanceRecord['outcome'],
    artifactVersion: String(raw.artifact_version ?? ''),
    evidenceIds: parseJson<string[]>(raw.evidence_ids_json, []),
    ...(preservedSummary ? { preservedSummary } : {}),
    ...(typeof raw.blocked_reason === 'string' && raw.blocked_reason ? { blockedReason: raw.blocked_reason } : {}),
    ...(typeof raw.error === 'string' && raw.error ? { error: raw.error } : {}),
    createdAt: String(raw.created_at),
    updatedAt: String(raw.updated_at),
    ...(typeof raw.completed_at === 'string' && raw.completed_at ? { completedAt: raw.completed_at } : {}),
  };
}

function redactSummaryText(text: string): string {
  return text
    .replace(/\b(?:sk-(?:ant-|proj-)?[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|xox[baprs]-[A-Za-z0-9-]{16,}|AIza[0-9A-Za-z_-]{20,}|AKIA[0-9A-Z]{16})\b/g, '[已脱敏凭证]')
    .replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]{16,}/gi, '$1[已脱敏令牌]')
    .replace(/([A-Z0-9_]*(?:TOKEN|SECRET|API_KEY|PASSWORD|PASSWD|PRIVATE_KEY)\s*[=:]\s*)([^\s'"`]{8,})/gi, '$1[已脱敏]');
}

export class StewardAcceptService {
  private readonly db: DatabaseSync;
  private readonly followUpQueue: SessionFollowUpQueueStore;
  private readonly inFlightActionKeys = new Set<string>();
  private readonly inFlightWorkItemCounts = new Map<string, number>();
  private readonly unsubscribe: (() => void)[];
  private disposed = false;

  constructor(private readonly deps: StewardAcceptDeps) {
    this.db = deps.store.getDatabase();
    this.followUpQueue = new SessionFollowUpQueueStore(this.db);
    this.unsubscribe = [
      // P0-7 + P2-1：代验核查与执行期间按引用计数豁免 Worktree LRU，并发退出不提前撤销其他在途代验的保护
      deps.executor.registerLruExemption?.(workItemId => !this.disposed && (this.inFlightWorkItemCounts.get(workItemId) ?? 0) > 0) ?? (() => {}),
    ];
  }

  dispose(): void {
    this.disposed = true;
    for (const stop of this.unsubscribe) {
      try { stop(); } catch { /* ignore */ }
    }
  }

  /** 启动全量对账：核对未落定 pending/accepted 记录与磁盘 acceptedActionKey/interventions/stage 状态。 */
  reconcileOnStartup(): { completed: number; backfilled: number; humanAccepted: number; failed: number; cancelled: number } {
    return this.reconcileInternal(true);
  }

  /** 运行期对账（HTTP `/steward/acceptance/reconcile`）：跳过本进程正在执行中的 `inFlightActionKeys`。 */
  reconcileRuntime(): { completed: number; backfilled: number; humanAccepted: number; failed: number; cancelled: number } {
    return this.reconcileInternal(false);
  }

  private reconcileInternal(isStartup: boolean): { completed: number; backfilled: number; humanAccepted: number; failed: number; cancelled: number } {
    let completed = 0;
    let backfilled = 0;
    let humanAccepted = 0;
    let failed = 0;
    let cancelled = 0;
    const at = nowIso();
    let changed = false;

    const openRows = this.db.prepare(`SELECT * FROM steward_acceptances
      WHERE outcome IN ('pending', 'accepted')
         OR (outcome = 'cancelled' AND actor = 'steward' AND completed_at IS NULL)
      ORDER BY created_at ASC`)
      .all() as Array<Record<string, unknown>>;

    for (const row of openRows) {
      const id = String(row.id);
      const actionKey = String(row.action_key);
      if (!isStartup && this.inFlightActionKeys.has(actionKey)) continue;
      const stageId = String(row.stage_id);
      const workItemId = String(row.work_item_id);
      const attempt = Number(row.attempt);
      const outcome = String(row.outcome);
      const stage = this.deps.store.getStageTask(stageId);
      const item = this.deps.store.getWorkItem(workItemId);
      const meta = stage && stage.attempts === attempt ? this.deps.executor.acceptedRecordMeta(stage) : undefined;
      const hasHuman = this.deps.store.hasHumanAcceptanceIntervention(stageId, attempt);

      // P1-3 兜底：若崩溃恰好落在写盘 acceptedAt 后、触发器先将 pending 标 cancelled，磁盘 actionKey 严格匹配时照实回填
      if (outcome === 'cancelled') {
        if (meta?.acceptedActionKey !== actionKey) continue;
        const done = stage?.status === 'completed' && stage.attempts === attempt;
        const alive = stage?.status === 'claimed' && stage.attempts === attempt && !item?.archivedAt && !(meta.exitedAt && meta.exitCode !== 0);
        const nextOutcome = done ? 'completed' : alive ? 'accepted' : 'failed';
        this.deps.store.runInTransaction(() => {
          this.db.prepare("UPDATE steward_actions SET state = 'sent' WHERE action_key = ?").run(actionKey);
          this.db.prepare("UPDATE steward_acceptances SET outcome = ?, error = ?, completed_at = ?, updated_at = ? WHERE id = ?")
            .run(nextOutcome, nextOutcome === 'failed' ? '验收关闭后会话未正常完成' : '', done ? at : null, at, id);
        });
        if (done) completed++;
        if (nextOutcome === 'failed') failed++;
        backfilled++;
        changed = true;
        continue;
      }

      if (outcome === 'pending') {
        // 严格按 P0-4 优先级核查操作者归属
        if (meta?.acceptedActionKey === actionKey) {
          if (stage?.status === 'completed' && stage.attempts === attempt) {
            this.deps.store.runInTransaction(() => {
              this.db.prepare("UPDATE steward_actions SET state = 'sent' WHERE action_key = ?").run(actionKey);
              this.db.prepare("UPDATE steward_acceptances SET outcome = 'completed', completed_at = ?, updated_at = ? WHERE id = ?")
                .run(at, at, id);
            });
            completed++;
            backfilled++;
            changed = true;
          } else if (stage?.status === 'claimed' && stage.attempts === attempt && !item?.archivedAt && !(meta.exitedAt && meta.exitCode !== 0)) {
            this.deps.store.runInTransaction(() => {
              this.db.prepare("UPDATE steward_actions SET state = 'sent' WHERE action_key = ?").run(actionKey);
              this.db.prepare("UPDATE steward_acceptances SET outcome = 'accepted', updated_at = ? WHERE id = ?").run(at, id);
            });
            backfilled++;
            changed = true;
          } else {
            const errMsg = meta.exitedAt && meta.exitCode !== 0
              ? `验收退出码异常（${meta.exitCode}）`
              : '验收关闭后会话未正常完成';
            this.deps.store.runInTransaction(() => {
              this.db.prepare("UPDATE steward_actions SET state = 'sent' WHERE action_key = ?").run(actionKey);
              this.db.prepare("UPDATE steward_acceptances SET outcome = 'failed', error = ?, updated_at = ? WHERE id = ?")
                .run(errMsg, at, id);
            });
            failed++;
            changed = true;
          }
          continue;
        }
        if (hasHuman || meta?.acceptedBy === 'human' || (stage?.status === 'completed' && stage.attempts === attempt)) {
          this.deps.store.runInTransaction(() => {
            this.db.prepare("UPDATE steward_actions SET state = 'cancelled' WHERE action_key = ? AND state = 'pending'").run(actionKey);
            this.db.prepare(`UPDATE steward_acceptances SET actor = 'human', outcome = 'human_accepted',
              error = '已由人工验收结案', completed_at = ?, updated_at = ? WHERE id = ?`).run(at, at, id);
          });
          humanAccepted++;
          changed = true;
          continue;
        }
        // 未落盘 acceptedAt -> 安全取消 pending
        this.deps.store.runInTransaction(() => {
          this.db.prepare("UPDATE steward_actions SET state = 'cancelled' WHERE action_key = ? AND state = 'pending'").run(actionKey);
          this.db.prepare(`UPDATE steward_acceptances SET outcome = 'cancelled', error = ?, updated_at = ? WHERE id = ? AND outcome = 'pending'`)
            .run(isStartup ? 'core_restarted_before_accept' : 'reconciled_uncommitted_accept', at, id);
        });
        cancelled++;
        changed = true;
        continue;
      }

      // outcome === 'accepted'：核查活跃会话是否已 0 退出完成或异常终止
      if (stage?.status === 'completed' && stage.attempts === attempt) {
        this.db.prepare("UPDATE steward_acceptances SET outcome = 'completed', completed_at = ?, updated_at = ? WHERE id = ? AND outcome = 'accepted'")
          .run(at, at, id);
        completed++;
        changed = true;
      } else if (
        !stage
        || stage.attempts !== attempt
        || stage.status === 'needs_attention'
        || stage.status === 'failed'
        || Boolean(item?.archivedAt)
        || (meta?.exitedAt && meta.exitCode !== 0)
      ) {
        const errMsg = meta?.exitedAt && meta.exitCode !== 0
          ? `验收退出码异常（${meta.exitCode}）`
          : item?.archivedAt
            ? '会话在验收落定前已归档'
            : stage && stage.attempts !== attempt
              ? '会话已进入新尝试，旧验收未落定'
              : '验收关闭后会话未收到 0 退出完成回执';
        this.db.prepare("UPDATE steward_acceptances SET outcome = 'failed', error = ?, updated_at = ? WHERE id = ? AND outcome = 'accepted'")
          .run(errMsg, at, id);
        failed++;
        changed = true;
      }
    }

    if (changed) this.deps.store.recordStewardChanged('acceptance');
    return { completed, backfilled, humanAccepted, failed, cancelled };
  }

  /** 统计当前授权范围内管家真实完成的自动动作数（严禁混入 interventions，严禁将进行中 accepted 计为已验收）。 */
  autoActionStats(): StewardAutoActionStats {
    this.deps.preferences.reconcile();
    const enabled = this.deps.preferences.read().enabled;
    if (!enabled) {
      return { autoAnswered: 0, autoReworked: 0, autoAccepted: 0, acceptingInFlight: 0, scopeNote: '管家当前已停用' };
    }
    const autoAnswered = Number((this.db.prepare(`SELECT COUNT(*) AS n
      FROM steward_decision_deliveries d
      JOIN steward_access r ON r.project_id = d.project_id AND r.purpose = 'read' AND r.generation = d.read_generation
      JOIN steward_access mg ON mg.project_id = d.project_id AND mg.purpose = 'manage' AND mg.generation = d.manage_generation
      WHERE d.mode = 'auto_settled' AND d.status = 'delivered'`).get() as { n?: number } | undefined)?.n ?? 0);

    const autoReworked = Number((this.db.prepare(`SELECT COUNT(*) AS n
      FROM steward_reworks rw
      JOIN steward_access r ON r.project_id = rw.project_id AND r.purpose = 'read' AND r.generation = rw.read_generation
      JOIN steward_access mg ON mg.project_id = rw.project_id AND mg.purpose = 'manage' AND mg.generation = rw.access_generation
      WHERE rw.state IN ('sent', 'settled')`).get() as { n?: number } | undefined)?.n ?? 0);

    const autoAccepted = Number((this.db.prepare(`SELECT COUNT(*) AS n
      FROM steward_acceptances acc
      JOIN steward_access r ON r.project_id = acc.project_id AND r.purpose = 'read' AND r.generation = acc.read_generation
      JOIN steward_access mg ON mg.project_id = acc.project_id AND mg.purpose = 'manage' AND mg.generation = acc.manage_generation
      WHERE acc.actor = 'steward' AND acc.outcome = 'completed'`).get() as { n?: number } | undefined)?.n ?? 0);

    const acceptingInFlight = Number((this.db.prepare(`SELECT COUNT(*) AS n
      FROM steward_acceptances acc
      JOIN steward_access r ON r.project_id = acc.project_id AND r.purpose = 'read' AND r.generation = acc.read_generation
      JOIN steward_access mg ON mg.project_id = acc.project_id AND mg.purpose = 'manage' AND mg.generation = acc.manage_generation
      WHERE acc.actor = 'steward' AND acc.outcome = 'accepted'`).get() as { n?: number } | undefined)?.n ?? 0);

    return {
      autoAnswered,
      autoReworked,
      autoAccepted,
      acceptingInFlight,
      scopeNote: '仅统计当前授权范围内管家真实完成的自动动作，不计入人工介入',
    };
  }

  /** 只读列出当前授权范围内的验收记录（含已结案且 worktree 已卸载的保全依据；撤权读/管或停用后不可见、重授不复活）。 */
  listAcceptances(limit = 50): { items: StewardAcceptanceRecord[]; stats: StewardAutoActionStats } {
    this.reconcileRuntime();
    this.deps.preferences.reconcile();
    if (!this.deps.preferences.read().enabled) {
      return { items: [], stats: this.autoActionStats() };
    }
    const rows = this.db.prepare(`SELECT acc.*
      FROM steward_acceptances acc
      JOIN steward_access r ON r.project_id = acc.project_id AND r.purpose = 'read' AND r.generation = acc.read_generation
      JOIN steward_access mg ON mg.project_id = acc.project_id AND mg.purpose = 'manage' AND mg.generation = acc.manage_generation
      ORDER BY acc.created_at DESC, acc.id DESC LIMIT ?`).all(Math.max(1, Math.min(200, limit))) as Array<Record<string, unknown>>;
    return { items: rows.map(rowToRecord), stats: this.autoActionStats() };
  }

  private listRecordsForMandate(mandateId: string, readGen: number, manageGen: number): StewardAcceptanceRecord[] {
    const rows = this.db.prepare(`SELECT * FROM steward_acceptances
      WHERE mandate_id = ? AND read_generation = ? AND manage_generation = ?
      ORDER BY created_at DESC, id DESC LIMIT 20`).all(mandateId, readGen, manageGen) as Array<Record<string, unknown>>;
    return rows.map(rowToRecord);
  }

  /** 校验当前托管项是否满足全部 ST-08 实时运行守卫 + 证据门禁（同步部分，适合在锁内 `beforeCommit` 复用）。 */
  private checkSyncGuards(params: {
    mandate: StewardMandate;
    item: WorkItem | undefined;
    stage: StageTask | undefined;
    session: LocalCockpitSession | undefined;
    report?: StewardEvidenceReport;
    acceptGen: number | undefined;
    requireAcceptAuth: boolean;
  }): { ok: true; item: WorkItem; stage: StageTask; session: LocalCockpitSession }
    | { ok: false; reason: StewardAcceptBlockedReason; detail: string } {
    const { mandate, item, stage, session, report, acceptGen, requireAcceptAuth } = params;
    if (requireAcceptAuth && !acceptGen) {
      return { ok: false, reason: 'accept_not_authorized', detail: '该项目未在托管范围开启「代验」授权，需由你亲自验收' };
    }
    if (mandate.state !== 'tracking') {
      return { ok: false, reason: 'mandate_inactive', detail: mandate.state === 'paused' ? '托管已暂停，停止自动验收' : '托管已收回，停止自动验收' };
    }
    if (this.deps.userBusy(mandate.workItemId)) {
      return { ok: false, reason: 'user_busy', detail: '你在原会话的操作尚未结束，用户操作优先' };
    }
    if (!item || item.template !== 'session' || item.parentWorkItemId || item.archivedAt) {
      return { ok: false, reason: 'already_closed', detail: '原会话不存在、为子会话或已归档，不能代验' };
    }
    if (!stage || stage.id !== mandate.stageId || stage.attempts <= 0) {
      return { ok: false, reason: 'already_closed', detail: '原会话阶段不可用或尚未启动' };
    }
    const meta = this.deps.executor.acceptedRecordMeta(stage);
    const hasHuman = this.deps.store.hasHumanAcceptanceIntervention(stage.id, stage.attempts);
    if (hasHuman || meta?.acceptedBy === 'human') {
      return { ok: false, reason: 'human_accepted', detail: '该会话已由人工验收结案，管家不追写验证通过' };
    }
    if (item.status === 'completed' || stage.status === 'completed' || meta?.acceptedAt) {
      return { ok: false, reason: 'already_closed', detail: '该会话已验收或已结案，不能重复验收' };
    }
    if (this.deps.executor.isSessionLeaving(stage, false) || this.deps.executor.hasExternalProcessForStage(stage)) {
      return { ok: false, reason: 'session_leaving', detail: '原会话正在交接、已交出或被外部终端占用' };
    }
    if (this.deps.executor.hasRetireRequest(stage)) {
      return { ok: false, reason: 'retire_pending', detail: '原会话存在进行中的休眠或回收请求，暂不代验' };
    }
    if (meta?.worktreeState === 'unloaded' || (meta?.worktree && !existsSync(meta.worktree))) {
      return { ok: false, reason: 'worktree_unloaded', detail: '会话的工作区已卸载或目录不可达，无法核验最新成果，请先恢复工作区或人工验收' };
    }
    const parked = this.deps.executor.isParked(stage);
    if (!parked && stage.status !== 'claimed') {
      return { ok: false, reason: 'cannot_accept_yet', detail: '原会话既非活跃认领态也非可验收休眠态，请先确认最新状态' };
    }
    if (parked && stage.status !== 'needs_attention') {
      return { ok: false, reason: 'cannot_accept_yet', detail: '休眠会话状态已变化，当前不可验收' };
    }
    // 正在返工、存在在途成果修改意见或持有续办占位时不得验收
    const openRework = this.db.prepare("SELECT 1 FROM steward_reworks WHERE mandate_id = ? AND state IN ('pending', 'sent') LIMIT 1").get(mandate.id);
    const openResultFeedback = this.db.prepare("SELECT 1 FROM steward_result_feedback WHERE mandate_id = ? AND delivery_status IN ('pending', 'sent') LIMIT 1").get(mandate.id);
    if (openRework || openResultFeedback || this.deps.intakeQueue.hasContinuationSlot(item.id)) {
      return { ok: false, reason: 'rework_in_flight', detail: openResultFeedback ? '当前仍有在途成果修改意见未落定，等待修改完成并重验' : '当前仍有在途定向返工未落定，等待返工完成并重验' };
    }
    if (this.followUpQueue.hasActiveItems(stage.id)) {
      return { ok: false, reason: 'followup_queue_pending', detail: '原会话存在待发用户输入队列，不绕过用户输入自动验收' };
    }
    const qState = this.followUpQueue.getState(stage.id);
    if (qState?.redirectQueueId || qState?.pausedReason) {
      return { ok: false, reason: 'followup_queue_pending', detail: '原会话跟进队列正处于重定向或安全停顿态，需人工处理' };
    }
    if (this.deps.store.listActiveDelegations(item.id).length > 0) {
      return { ok: false, reason: 'active_delegations', detail: '仍有活跃协作子任务未结束，管家绝不强杀子任务代验' };
    }
    if (this.deps.store.listPendingDelegationDeliveries(item.id).length > 0) {
      return { ok: false, reason: 'pending_delegation_delivery', detail: '原会话存在待送达的协作子任务回传批次' };
    }
    const latestChain = this.deps.store.getLatestDelegationChain(item.id);
    const lifecycle = latestChain ? this.deps.store.getCollaborationLifecycle(latestChain.chainId) : undefined;
    if (lifecycle?.phase === 'awaiting_plan_approval') {
      return { ok: false, reason: 'plan_approval', detail: '原会话正在等待执行方案审批' };
    }
    if (!session) {
      return { ok: false, reason: 'cannot_accept_yet', detail: '无法读取会话当前快照' };
    }
    if (session.state === 'accepted') {
      return { ok: false, reason: 'already_closed', detail: '原会话已验收结案' };
    }
    if (session.state === 'running' || session.pendingInputs.length > 0 || Boolean(session.systemEvents?.some(e => e.status === 'running'))) {
      return { ok: false, reason: 'session_busy', detail: '原会话仍在运行、存在未确认输入或系统命令执行中' };
    }
    if (session.goal && BLOCKING_GOAL_STATUSES.has(session.goal.status)) {
      return { ok: false, reason: 'goal_active', detail: `原会话目标模式当前为 ${session.goal.status}，不能自动验收` };
    }
    if (session.state === 'question' || session.approvals.some(a => a.status === 'pending')) {
      return { ok: false, reason: 'pending_decision', detail: '原会话存在待处理的权限审批或提问' };
    }
    const collab = this.deps.coordinator?.buildCollaborationSummary(item.id);
    if (collab?.pendingApprovals?.length) {
      return { ok: false, reason: 'pending_decision', detail: '原会话存在待处理的协作子任务审批或提问' };
    }
    if (!session.canAccept) {
      return { ok: false, reason: 'cannot_accept_yet', detail: '当前没有可验收的完成轮次，请先等待会话正常交卷' };
    }
    const directiveBlock = checkActiveDirectiveBlock(this.db, item.projectId, `${item.title}\n${mandate.original}`);
    if (directiveBlock) {
      return { ok: false, reason: 'directive_blocked', detail: directiveBlock.reason };
    }

    if (report) {
      const roundNumber = session.rounds.at(-1)?.number ?? 0;
      if (report.delivery.attempt !== stage.attempts || report.delivery.roundNumber !== roundNumber) {
        return { ok: false, reason: 'version_drift', detail: '会话尝试或轮次已发生变化，请重新核对最新成果后再验收' };
      }
      if (!report.checks.length) {
        return { ok: false, reason: 'no_check', detail: '当前项目未固定受信检查定义，不能自动验收' };
      }
      if (report.verdict === 'check_changed') {
        return { ok: false, reason: 'check_changed', detail: '受信检查文件相对基线已变化，请先人工核对检查差异' };
      }
      if (report.delivery.nestedRepos?.length) {
        return { ok: false, reason: 'nested_repo', detail: '工作区包含嵌套 Git 仓库或子模块，不能自动验收' };
      }
      if (report.delivery.artifactErrors?.length) {
        return { ok: false, reason: 'artifact_error', detail: '声明的构建产物存在异常（如软链接或超限），不能自动验收' };
      }
      if (report.delivery.missingArtifacts?.length) {
        return { ok: false, reason: 'missing_artifact', detail: `缺少声明的构建产物：${report.delivery.missingArtifacts.join('、')}` };
      }
      if (report.requirements.some(r => r.kind === 'subjective')) {
        return { ok: false, reason: 'subjective_requires_human', detail: '存在需由你亲自判断的主观要求，等待你对当前版本确认，不自动验收' };
      }
      if (report.verdict === 'passed_in_process') {
        return { ok: false, reason: 'in_process_only', detail: '同进程检查可能受被测代码影响，仅可人工核对验收，不能自动代验' };
      }
      if (
        report.verdict !== 'verified'
        || report.cannotAutoAccept
        || !report.requirements.length
        || !report.requirements.every(r => r.kind === 'objective' && r.status === 'verified')
      ) {
        return { ok: false, reason: 'not_verified', detail: report.oneLineSummary || '当前成果版本尚未全部通过黑盒受信检查，不能自动验收' };
      }
      // P1-1：复用同一已验证树快照核查协作交付缺口（同时严格要求无未完成独立复核/阻塞发现）
      if (this.deps.coordinator) {
        const delivery = this.deps.coordinator.assessDeliveryWithSnapshot(item.id, report.delivery.workspaceTree);
        if (delivery.gap) {
          return { ok: false, reason: 'delivery_gap', detail: delivery.gap };
        }
      }
    }

    return { ok: true, item, stage, session };
  }

  /** 在调用 accept / unloadSessionWorktree 前构造有界的不可变成果与证据摘要（不含 patch 正文与敏感内容）。 */
  private buildPreservedSummary(
    mandate: StewardMandate,
    item: WorkItem,
    stage: StageTask,
    session: LocalCockpitSession,
    report: StewardEvidenceReport,
  ): StewardPreservedSummary {
    const project = this.deps.projects().find(p => p.id === item.projectId);
    let files: Array<{ status: string; path: string; additions: number; deletions: number }> = [];
    let stat = '';
    let truncated = false;
    try {
      const diff = this.deps.executor.diff(stage, undefined, undefined, project?.workspaceDir);
      // P1-1：若生成摘要时的工作区树快照已偏离已验证树，立即中止防保存错配摘要
      if (diff.current?.tree && report.delivery.workspaceTree && diff.current.tree !== report.delivery.workspaceTree) {
        throw new StewardError(409, '工作区在生成保全摘要前已发生变化，请重新运行受信检查');
      }
      const rawFiles = diff.current?.files ?? diff.rounds.at(-1)?.files ?? [];
      if (rawFiles.length > MAX_PRESERVED_FILES) {
        truncated = true;
        files = rawFiles.slice(0, MAX_PRESERVED_FILES).map(f => ({
          status: f.status, path: f.path, additions: f.additions, deletions: f.deletions,
        }));
      } else {
        files = rawFiles.map(f => ({ status: f.status, path: f.path, additions: f.additions, deletions: f.deletions }));
      }
      stat = redactSummaryText((diff.current?.stat ?? '').slice(0, 4000));
      if ((diff.current?.stat?.length ?? 0) > 4000) truncated = true;
    } catch (err) {
      if (err instanceof StewardError) throw err;
      /* non-git or unavailable diff keeps empty files */
    }

    const validHistory = report.history.filter(h => h.currentStatus === 'valid');
    const evidenceIds = validHistory.map(h => h.id);
    const evidenceHashes: Record<string, string> = {};
    for (const h of validHistory) evidenceHashes[h.id] = h.receiptSha256;

    const conclusion = redactSummaryText((session.rounds.at(-1)?.conclusion ?? '').slice(0, 2000));
    const summary: StewardPreservedSummary = {
      workItemId: item.id,
      stageId: stage.id,
      title: item.title,
      projectId: item.projectId,
      projectName: project?.name ?? item.projectId,
      attempt: stage.attempts,
      roundNumber: session.rounds.at(-1)?.number ?? 0,
      mandateRevision: mandate.revision,
      mandateEpoch: mandate.epoch,
      worktreeLabel: report.delivery.worktreeLabel,
      workspaceMode: item.workspaceMode ?? 'local',
      artifactVersion: report.delivery.artifactVersion ?? '',
      workspaceTree: report.delivery.workspaceTree ?? '',
      conclusion,
      files,
      stat,
      truncated,
      requirements: report.requirements.map(r => ({
        label: redactSummaryText(r.label.slice(0, 200)),
        kind: r.kind,
        status: r.status,
        detail: redactSummaryText(r.detail.slice(0, 300)),
      })),
      evidenceIds,
      evidenceHashes,
      preservedAt: nowIso(),
    };

    // P2-2：多阶段严格压紧至 <= MAX_PRESERVED_BYTES，绝不超限
    const trimSteps: Array<() => void> = [
      () => { summary.files = summary.files.slice(0, 40); summary.stat = summary.stat.slice(0, 1000); summary.conclusion = summary.conclusion.slice(0, 600); },
      () => { summary.requirements = summary.requirements.map(r => ({ ...r, label: r.label.slice(0, 80), detail: r.detail.slice(0, 100) })); summary.files = summary.files.slice(0, 15); summary.stat = ''; },
      () => { summary.requirements = summary.requirements.slice(0, 20); summary.conclusion = summary.conclusion.slice(0, 200); summary.files = []; },
    ];
    for (const step of trimSteps) {
      if (Buffer.byteLength(JSON.stringify(summary), 'utf8') <= MAX_PRESERVED_BYTES) break;
      step();
      summary.truncated = true;
    }
    return summary;
  }

  /** 查询指定托管项（含已结案 released 的历史回查）的验收门禁、当前状态与已保全依据。 */
  async getView(mandateId: string): Promise<StewardAcceptanceView> {
    this.reconcileRuntime();
    this.deps.preferences.reconcile();
    if (!this.deps.preferences.read().enabled) throw new StewardError(404, '管家当前已停用');
    const mandate = this.deps.mandates.get(mandateId);
    const readGen = this.deps.preferences.generation(mandate.projectId, 'read');
    const manageGen = this.deps.preferences.generation(mandate.projectId, 'manage');
    if (!readGen || !manageGen) throw new StewardError(404, '没有可见的托管记录');
    const acceptGen = this.deps.preferences.acceptGeneration(mandate.projectId);
    const history = this.listRecordsForMandate(mandate.id, readGen, manageGen);
    const latest = history[0];
    const stats = this.autoActionStats();
    const checkedAt = nowIso();

    const item = this.deps.store.getWorkItem(mandate.workItemId);
    const stage = this.deps.store.getStageTask(mandate.stageId);
    const meta = stage && stage.attempts > 0 ? this.deps.executor.acceptedRecordMeta(stage) : undefined;
    const hasHuman = stage && stage.attempts > 0 ? this.deps.store.hasHumanAcceptanceIntervention(stage.id, stage.attempts) : false;

    // 已有管家完成/在途验收或人工结案记录时，直接如实呈现（即使 mandate 已 released 且 worktree 已卸载仍可完整回查保全依据）
    if (latest?.outcome === 'completed' && latest.actor === 'steward') {
      return {
        mandateId: mandate.id, mandateRevision: mandate.revision, mandateEpoch: mandate.epoch,
        mandateState: mandate.state, projectAuthorized: Boolean(acceptGen), canAccept: false,
        status: 'completed', detail: '已由管家在授权内验证并验收结案（成果摘要与证据已保全）',
        latest, history, stats, checkedAt,
      };
    }
    if (latest?.outcome === 'accepted' && latest.actor === 'steward') {
      return {
        mandateId: mandate.id, mandateRevision: mandate.revision, mandateEpoch: mandate.epoch,
        mandateState: mandate.state, projectAuthorized: Boolean(acceptGen), canAccept: false,
        status: 'accepting', detail: '管家已发出验收关闭请求，正等待原会话进程正常退出落定（尚未最终完成）',
        latest, history, stats, checkedAt,
      };
    }
    if (
      latest?.outcome === 'human_accepted'
      || hasHuman
      || meta?.acceptedBy === 'human'
      || ((item?.status === 'completed' || stage?.status === 'completed') && (!latest || latest.actor !== 'steward'))
    ) {
      return {
        mandateId: mandate.id, mandateRevision: mandate.revision, mandateEpoch: mandate.epoch,
        mandateState: mandate.state, projectAuthorized: Boolean(acceptGen), canAccept: false,
        status: 'human_accepted', blockedReason: 'human_accepted',
        detail: '该会话已由人工自行验收结案，管家未参与代验，不追写验证通过',
        ...(latest ? { latest } : {}), history, stats, checkedAt,
      };
    }

    if (mandate.state !== 'tracking') {
      return {
        mandateId: mandate.id, mandateRevision: mandate.revision, mandateEpoch: mandate.epoch,
        mandateState: mandate.state, projectAuthorized: Boolean(acceptGen), canAccept: false,
        status: latest?.outcome === 'failed' ? 'failed' : 'blocked',
        blockedReason: 'mandate_inactive',
        detail: latest?.outcome === 'failed' ? (latest.error || '上次管家验收未正常落定') : (mandate.state === 'paused' ? '托管已暂停' : '托管已收回'),
        ...(latest ? { latest } : {}), history, stats, checkedAt,
      };
    }

    // 实时核验（仅在 tracking 且未结案时采集最新证据）
    const report = await this.deps.evidence.getEvidence(mandateId, { fresh: true });
    // 异步 await 后强制复检授权代次与托管版本（防 P1-4 竞态越权）
    this.deps.preferences.reconcile();
    if (!this.deps.preferences.read().enabled) throw new StewardError(403, '管家已停用');
    if (this.deps.preferences.generation(mandate.projectId, 'read') !== readGen
      || this.deps.preferences.generation(mandate.projectId, 'manage') !== manageGen) {
      throw new StewardError(403, '项目读取或托管授权已变更');
    }
    const freshMandate = this.deps.mandates.get(mandateId);
    if (freshMandate.epoch !== mandate.epoch || freshMandate.revision !== mandate.revision) {
      throw new StewardError(409, '托管控制代次或约定版本已变更，请刷新');
    }
    const freshAcceptGen = this.deps.preferences.acceptGeneration(freshMandate.projectId);
    const freshItem = this.deps.store.getWorkItem(freshMandate.workItemId);
    const freshStage = this.deps.store.getStageTask(freshMandate.stageId);
    const session = freshItem && freshStage ? this.deps.sessionAcceptDeps.sessionForWorkItem(freshItem, freshStage) : undefined;
    const guard = this.checkSyncGuards({
      mandate: freshMandate,
      item: freshItem,
      stage: freshStage,
      session,
      report,
      acceptGen: freshAcceptGen,
      requireAcceptAuth: true,
    });
    if (!guard.ok) {
      return {
        mandateId: freshMandate.id, mandateRevision: freshMandate.revision, mandateEpoch: freshMandate.epoch,
        mandateState: freshMandate.state, projectAuthorized: Boolean(freshAcceptGen), canAccept: false,
        status: guard.reason === 'human_accepted' ? 'human_accepted' : 'blocked',
        blockedReason: guard.reason, detail: guard.detail,
        ...(latest ? { latest } : {}), history, stats: this.autoActionStats(), checkedAt: nowIso(),
      };
    }

    return {
      mandateId: freshMandate.id, mandateRevision: freshMandate.revision, mandateEpoch: freshMandate.epoch,
      mandateState: freshMandate.state, projectAuthorized: true, canAccept: true,
      status: 'eligible', detail: '项目代验授权、黑盒受信检查与会话门槛均已满足，可由管家在授权内保全依据并验收结案',
      ...(latest ? { latest } : {}), history, stats: this.autoActionStats(), checkedAt: nowIso(),
    };
  }

  /**
   * 尝试在授权内由管家自主验收：
   * - 幂等：同 `requestId` 重放核对参数一致后返回原记录；
   * - 全程持有 LRU 豁免，先保全成果与证据摘要，再经共享 `executeSessionAccept` + `beforeCommit` 同步终检提交；
   * - 活跃会话落 `accepted`（等待 0 退出升级 `completed`），休眠会话提交后直接 `completed`。
   */
  async acceptMandate(mandateId: string, raw: unknown): Promise<StewardAcceptanceTriggerResult> {
    const parsed = StewardAcceptTriggerSchema.safeParse(raw);
    if (!parsed.success) throw new StewardError(400, parsed.error.issues[0]?.message ?? '验收请求参数无效');
    const p = parsed.data;

    this.reconcileRuntime();
    this.deps.preferences.reconcile();
    if (!this.deps.preferences.read().enabled) throw new StewardError(409, '管家当前已停用');
    const mandate = this.deps.mandates.get(mandateId);
    const readGen = this.deps.preferences.generation(mandate.projectId, 'read');
    const manageGen = this.deps.preferences.generation(mandate.projectId, 'manage');
    const acceptGen = this.deps.preferences.acceptGeneration(mandate.projectId);
    if (!readGen || !manageGen) throw new StewardError(403, '该项目缺少读取或托管授权');

    // requestId 幂等重放（先于 epoch 变更判断，防止重放误报 409）
    const existingByReq = this.db.prepare(`SELECT * FROM steward_acceptances
      WHERE request_id = ? AND read_generation = ? AND manage_generation = ? LIMIT 1`)
      .get(p.requestId, readGen, manageGen) as Record<string, unknown> | undefined;
    if (existingByReq) {
      const rec = rowToRecord(existingByReq);
      if (rec.mandateId !== mandate.id || rec.mandateRevision !== p.revision || rec.mandateEpoch !== p.epoch) {
        throw new StewardError(409, '请求 ID 已用于其他托管项或版本');
      }
      return {
        accepted: rec.outcome === 'accepted' || rec.outcome === 'completed',
        completed: rec.outcome === 'completed',
        replayed: true,
        record: rec,
        view: await this.getView(mandateId),
      };
    }

    if (!acceptGen) throw new StewardError(403, '该项目未开启管家代验授权，不能自动验收');
    if (mandate.state !== 'tracking' || mandate.epoch !== p.epoch || mandate.revision !== p.revision) {
      throw new StewardError(409, '托管状态、控制代次或约定版本已变更，请刷新后再试');
    }

    // 若该尝试已由人工验收或已结案，诚实返回 human_accepted 而不写任何 steward 验收记录
    const preItem = this.deps.store.getWorkItem(mandate.workItemId);
    const preStage = this.deps.store.getStageTask(mandate.stageId);
    if (preStage && preStage.attempts > 0) {
      const preMeta = this.deps.executor.acceptedRecordMeta(preStage);
      const hasHuman = this.deps.store.hasHumanAcceptanceIntervention(preStage.id, preStage.attempts);
      if (hasHuman || preMeta?.acceptedBy === 'human' || (preStage.status === 'completed' && !this.db.prepare("SELECT 1 FROM steward_acceptances WHERE stage_id = ? AND attempt = ? AND actor = 'steward' AND outcome IN ('accepted','completed') LIMIT 1").get(preStage.id, preStage.attempts))) {
        return { accepted: false, completed: false, view: await this.getView(mandateId) };
      }
    }

    const workItemId = mandate.workItemId;
    this.inFlightWorkItemCounts.set(workItemId, (this.inFlightWorkItemCounts.get(workItemId) ?? 0) + 1);
    const acceptanceId = randomUUID();
    const actionKey = `steward:accept:${mandate.id}:r${mandate.revision}:e${mandate.epoch}:${acceptanceId.slice(0, 8)}`;
    this.inFlightActionKeys.add(actionKey);

    try {
      const report = await this.deps.evidence.getEvidence(mandateId, { fresh: true });
      this.deps.preferences.reconcile();
      if (!this.deps.preferences.read().enabled) throw new StewardError(409, '管家已停用，已中止验收');
      if (
        this.deps.preferences.generation(mandate.projectId, 'read') !== readGen
        || this.deps.preferences.generation(mandate.projectId, 'manage') !== manageGen
        || this.deps.preferences.acceptGeneration(mandate.projectId) !== acceptGen
      ) {
        throw new StewardError(403, '项目读取、托管或代验授权已变更，已中止验收');
      }
      const liveMandate = this.deps.mandates.get(mandateId);
      if (liveMandate.state !== 'tracking' || liveMandate.epoch !== p.epoch || liveMandate.revision !== p.revision) {
        throw new StewardError(409, '托管状态、控制代次或约定版本已变更，已中止验收');
      }

      const item = this.deps.store.getWorkItem(liveMandate.workItemId);
      const stage = this.deps.store.getStageTask(liveMandate.stageId);
      const session = item && stage ? this.deps.sessionAcceptDeps.sessionForWorkItem(item, stage) : undefined;
      const guard = this.checkSyncGuards({
        mandate: liveMandate, item, stage, session, report, acceptGen, requireAcceptAuth: true,
      });
      if (!guard.ok) {
        return { accepted: false, completed: false, view: await this.getView(mandateId) };
      }

      // 在调用 accept / unloadSessionWorktree 之前先保全有界成果与证据摘要
      const preserved = this.buildPreservedSummary(liveMandate, guard.item, guard.stage, guard.session, report);
      const at = nowIso();
      let inserted = false;
      try {
        this.deps.store.runInTransaction(() => {
          const act = this.db.prepare(`INSERT OR IGNORE INTO steward_actions
            (action_key, mandate_id, epoch, revision, attempt, state) VALUES (?, ?, ?, ?, ?, 'pending')`)
            .run(actionKey, liveMandate.id, liveMandate.epoch, liveMandate.revision, guard.stage.attempts);
          if (!act.changes) return;
          this.db.prepare(`INSERT INTO steward_acceptances (
            id, mandate_id, project_id, read_generation, manage_generation, accept_generation,
            work_item_id, stage_id, attempt, round_number, mandate_epoch, mandate_revision,
            action_key, request_id, actor, outcome, artifact_version, per_check_versions_json,
            evidence_ids_json, preserved_summary_json, blocked_reason, error, created_at, updated_at, completed_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'steward', 'pending', ?, ?, ?, ?, '', '', ?, ?, NULL)`)
            .run(
              acceptanceId, liveMandate.id, liveMandate.projectId, readGen, manageGen, acceptGen,
              guard.item.id, guard.stage.id, guard.stage.attempts, preserved.roundNumber,
              liveMandate.epoch, liveMandate.revision, actionKey, p.requestId,
              preserved.artifactVersion, JSON.stringify(report.delivery.perCheckArtifactVersions ?? {}),
              JSON.stringify(preserved.evidenceIds), JSON.stringify(preserved), at, at,
            );
          inserted = true;
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : '';
        if (/UNIQUE constraint failed/i.test(msg)) {
          throw new StewardError(409, '该会话当前已有在途或已完成的验收记录，不能重复结案');
        }
        throw err;
      }
      if (!inserted) throw new StewardError(409, '验收动作已被消费或取消，请刷新后重试');

      // 经共享 executeSessionAccept 执行（锁内异步复采新鲜工作区树与产物完整性 + 落盘后即刻标 accepted，彻底杜绝 TOCTOU 与触发器竞态）
      let result;
      try {
        result = await executeSessionAccept(this.deps.sessionAcceptDeps, {
          stageId: guard.stage.id,
          expectedAttempt: guard.stage.attempts,
          actor: 'steward',
          acceptedBy: 'steward',
          acceptedActionKey: actionKey,
          allowStopActiveDelegations: false,
          recordHumanIntervention: false,
          skipDeliveryGap: true,
          beforeCommit: async ({ item: lockedItem, stage: lockedStage, session: lockedSession }) => {
            // P1-1：在锁内重采新鲜工作区树、产物哈希、检查基线与交付缺口，严禁拿锁外旧 report 落盘
            const freshReport = await this.deps.evidence.getEvidence(liveMandate.id, { fresh: true });
            if (
              freshReport.verdict !== 'verified'
              || freshReport.delivery.workspaceTree !== report.delivery.workspaceTree
              || freshReport.delivery.artifactVersion !== report.delivery.artifactVersion
            ) {
              throw new SessionAcceptError(409, '工作区、产物或检查文件在验收前已发生变化，请重新核验');
            }
            this.deps.preferences.reconcile();
            if (!this.deps.preferences.read().enabled) throw new SessionAcceptError(409, '管家已停用，已中止验收');
            if (
              this.deps.preferences.generation(liveMandate.projectId, 'read') !== readGen
              || this.deps.preferences.generation(liveMandate.projectId, 'manage') !== manageGen
              || this.deps.preferences.acceptGeneration(liveMandate.projectId) !== acceptGen
            ) {
              throw new SessionAcceptError(409, '项目授权已变更，已中止验收');
            }
            const mRow = this.db.prepare('SELECT state, epoch, revision FROM steward_mandates WHERE id = ?')
              .get(liveMandate.id) as { state?: string; epoch?: number; revision?: number } | undefined;
            if (!mRow || mRow.state !== 'tracking' || Number(mRow.epoch) !== liveMandate.epoch || Number(mRow.revision) !== liveMandate.revision) {
              throw new SessionAcceptError(409, '托管已暂停、收回或约定已更新，已中止验收');
            }
            const actRow = this.db.prepare('SELECT state FROM steward_actions WHERE action_key = ?')
              .get(actionKey) as { state?: string } | undefined;
            if (!actRow || actRow.state !== 'pending') {
              throw new SessionAcceptError(409, '验收动作已被封锁取消');
            }
            const recheck = this.checkSyncGuards({
              mandate: liveMandate,
              item: lockedItem,
              stage: lockedStage,
              session: lockedSession,
              report: freshReport,
              acceptGen,
              requireAcceptAuth: true,
            });
            if (!recheck.ok) throw new SessionAcceptError(409, recheck.detail);
          },
          // P1-3：紧贴落盘 acceptedAt 后、关闭 inbox 前同步将 DB 置为 accepted，避免 CLI 提前退出触发 finishStage 导致触发器误取消
          onAcceptedRecorded: () => {
            const markAt = nowIso();
            this.deps.store.runInTransaction(() => {
              this.db.prepare("UPDATE steward_actions SET state = 'sent' WHERE action_key = ?").run(actionKey);
              this.db.prepare("UPDATE steward_acceptances SET outcome = 'accepted', updated_at = ? WHERE id = ? AND outcome = 'pending'")
                .run(markAt, acceptanceId);
            });
          },
        });
      } catch (err) {
        // 极端写后异常核实：若磁盘已落盘当前 actionKey，绝不误标取消
        const afterStage = this.deps.store.getStageTask(guard.stage.id);
        const afterMeta = afterStage ? this.deps.executor.acceptedRecordMeta(afterStage) : undefined;
        if (afterMeta?.acceptedActionKey === actionKey) {
          const done = afterStage?.status === 'completed';
          const finAt = nowIso();
          this.deps.store.runInTransaction(() => {
            this.db.prepare("UPDATE steward_actions SET state = 'sent' WHERE action_key = ?").run(actionKey);
            this.db.prepare(`UPDATE steward_acceptances SET outcome = ?, completed_at = ?, updated_at = ? WHERE id = ?`)
              .run(done ? 'completed' : 'accepted', done ? finAt : null, finAt, acceptanceId);
          });
          this.deps.store.recordStewardChanged('acceptance');
          const row = this.db.prepare('SELECT * FROM steward_acceptances WHERE id = ?').get(acceptanceId) as Record<string, unknown>;
          return { accepted: true, completed: done, record: rowToRecord(row), view: await this.getView(mandateId) };
        }
        const msg = err instanceof Error ? err.message : '管家验收未满足条件';
        const isHuman = Boolean(afterStage && (this.deps.store.hasHumanAcceptanceIntervention(afterStage.id, afterStage.attempts) || afterMeta?.acceptedBy === 'human'));
        this.deps.store.runInTransaction(() => {
          this.db.prepare("UPDATE steward_actions SET state = 'cancelled' WHERE action_key = ? AND state = 'pending'").run(actionKey);
          this.db.prepare(`UPDATE steward_acceptances SET actor = ?, outcome = ?, error = ?, completed_at = ?, updated_at = ?
            WHERE id = ? AND outcome = 'pending'`)
            .run(isHuman ? 'human' : 'steward', isHuman ? 'human_accepted' : 'cancelled', msg.slice(0, 400), isHuman ? nowIso() : null, nowIso(), acceptanceId);
        });
        this.deps.store.recordStewardChanged('acceptance');
        if (err instanceof SessionAcceptError) throw new StewardError(err.status, err.message);
        if (err instanceof StewardError) throw err;
        throw new StewardError(409, msg);
      }

      const settledAt = nowIso();
      // 休眠会话经 acceptParkedSession 已同步提交 completed；活跃会话仅受理关闭（202）落为 accepted，等待 0 退出升级 completed
      const isCompletedNow = result.mode === 'parked' || this.deps.store.getStageTask(guard.stage.id)?.status === 'completed';
      this.deps.store.runInTransaction(() => {
        this.db.prepare("UPDATE steward_actions SET state = 'sent' WHERE action_key = ?").run(actionKey);
        this.db.prepare(`UPDATE steward_acceptances SET outcome = ?, completed_at = COALESCE(completed_at, ?), updated_at = ?
          WHERE id = ? AND action_key = ? AND actor = 'steward' AND outcome IN ('pending', 'accepted', 'cancelled')`)
          .run(isCompletedNow ? 'completed' : 'accepted', isCompletedNow ? settledAt : null, settledAt, acceptanceId, actionKey);
      });
      this.deps.store.recordStewardChanged('acceptance');
      const recRow = this.db.prepare('SELECT * FROM steward_acceptances WHERE id = ?').get(acceptanceId) as Record<string, unknown>;
      const record = rowToRecord(recRow);
      return {
        accepted: true,
        completed: record.outcome === 'completed',
        record,
        view: await this.getView(mandateId),
      };
    } finally {
      this.inFlightActionKeys.delete(actionKey);
      const left = (this.inFlightWorkItemCounts.get(workItemId) ?? 1) - 1;
      if (left > 0) this.inFlightWorkItemCounts.set(workItemId, left);
      else this.inFlightWorkItemCounts.delete(workItemId);
    }
  }
}
