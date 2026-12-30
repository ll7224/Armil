/**
 * 管家 ST-07：缺项定向补证与有上限自动返工。
 *
 * 架构不变量：
 * 1. 复用原会话原生输入（`sendInput`）与 `steward_actions` 账本，不另造调度器，不篡改 `session_intake_queue` 历史；
 * 2. 手工会话与已完成队列项经 `steward_continuation_slots` 遵守同一暂停/全局/单项目并发规则，
 *    且拆分为 `reserved`（未写 inbox，撤权/暂停触发器可删）与 `active`（已写 inbox，仅随运行态落定/停机/重启对账释放）；
 * 3. `isParked` / 休眠会话绝不静默唤醒（fail-closed）；`midTurnSteer: false` 防 Codex 误插队；
 *    `assertBeforeWrite` 紧贴 `inbox.send` 前同步终检，杜绝 TOCTOU；
 * 4. 仅针对当前成果版本上的客观失败（`fix`）或漏测/跳过/缺产物（`supplement_evidence`）发定向返工，保留已认可约束；
 * 5. 同一失败无新证据立即止损；不同但仍不达标的自动返工每约定版本默认最多 2 次；`actor = 'steward'` 不写 `interventions`。
 */
import { createHash, randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { ProjectConfig } from '../config.js';
import type { DelegationCoordinator } from '../delegation-coordinator.js';
import type { IntakeQueueService } from '../intake-queue.js';
import type { LocalStageExecutor } from '../local-executor.js';
import { SessionFollowUpQueueStore } from '../session-followup-queue.js';
import type { StageTask, TaskStore, WorkItem } from '../store.js';
import {
  StewardReworkFollowUpSchema,
  StewardReworkTriggerSchema,
  type StewardEvidenceReport,
  type StewardMandate,
  type StewardReworkAttemptRecord,
  type StewardReworkBlockedReason,
  type StewardReworkState,
  type StewardReworkSummary,
  type StewardReworkTriggerResult,
  type StewardReworkView,
} from './contract.js';
import type { StewardConversation } from './messages.js';
import type { StewardEvidenceService } from './evidence.js';
import type { StewardMandates } from './mandates.js';
import { StewardError, type StewardPreferences } from './settings.js';

export const DEFAULT_MAX_AUTO_REWORKS = 2;

export interface StewardReworkDeps {
  store: TaskStore;
  preferences: StewardPreferences;
  mandates: StewardMandates;
  evidence: StewardEvidenceService;
  intakeQueue: IntakeQueueService;
  executor: LocalStageExecutor;
  projects: () => readonly ProjectConfig[];
  withStageInputLock: <T>(stageId: string, fn: () => Promise<T>) => Promise<T>;
  userBusy: (workItemId: string) => boolean;
  coordinator?: DelegationCoordinator;
  conversation?: StewardConversation;
}

interface ActionableGap {
  kind: 'case_failed' | 'suite_failed' | 'missing_proof' | 'missing_artifact' | 'collab_gap';
  key: string;
  label: string;
  detail: string;
  file?: string;
  casePath?: string[];
  checkId?: string;
  checkName?: string;
}

interface ReworkDiagnosis {
  outcome: 'ready_for_accept' | 'needs_verification' | 'blocked' | 'actionable';
  blockedReason?: StewardReworkBlockedReason;
  mode?: 'supplement_evidence' | 'fix';
  gaps: string[];
  actionable: ActionableGap[];
  preservedLabels: string[];
  failureFingerprint: string;
  evidenceFingerprint: string;
  artifactVersion: string;
  perCheckVersions: Record<string, string>;
  evidenceIds: string[];
  recommendation: string;
}

const digest = (s: string) => createHash('sha256').update(s).digest('hex');
const nowIso = () => new Date().toISOString();

function parseStringArray(raw: unknown): string[] {
  if (typeof raw !== 'string' || !raw) return [];
  try {
    const v = JSON.parse(raw);
    return Array.isArray(v) ? v.map(String) : [];
  } catch {
    return [];
  }
}

function normalizeErrorHead(err?: string): string {
  if (!err) return '';
  return err.split('\n')[0]!.replace(/\s+/g, ' ').trim().slice(0, 180);
}

function rowToAttempt(raw: Record<string, unknown>): StewardReworkAttemptRecord {
  return {
    id: String(raw.id),
    mandateId: String(raw.mandate_id),
    mandateRevision: Number(raw.mandate_revision),
    epoch: Number(raw.epoch),
    attempt: Number(raw.attempt),
    roundNumber: Number(raw.round_number),
    attemptIndex: Number(raw.attempt_index),
    maxAttempts: Number(raw.max_attempts),
    actionKey: String(raw.action_key),
    clientMessageId: String(raw.client_message_id),
    mode: raw.mode as 'supplement_evidence' | 'fix',
    targetSummary: String(raw.target_summary),
    targetRequirements: parseStringArray(raw.target_requirements_json),
    preservedConstraints: parseStringArray(raw.preserved_constraints_json),
    failureFingerprint: String(raw.failure_fingerprint),
    evidenceFingerprint: String(raw.evidence_fingerprint ?? ''),
    artifactVersion: String(raw.artifact_version),
    state: raw.state as StewardReworkAttemptRecord['state'],
    ...(raw.input_seq != null ? { inputSeq: Number(raw.input_seq) } : {}),
    ...(raw.settled_round_number != null ? { settledRoundNumber: Number(raw.settled_round_number) } : {}),
    ...(typeof raw.settled_artifact_version === 'string' && raw.settled_artifact_version ? { settledArtifactVersion: raw.settled_artifact_version } : {}),
    ...(typeof raw.error === 'string' && raw.error ? { error: raw.error } : {}),
    createdAt: String(raw.created_at),
    updatedAt: String(raw.updated_at),
  };
}

const BLOCKING_GOAL_STATUSES = new Set(['active', 'cancelling', 'paused', 'budgetLimited', 'usageLimited', 'blocked']);

export class StewardReworkService {
  private readonly db: DatabaseSync;
  private readonly followUpQueue: SessionFollowUpQueueStore;
  private readonly unsubscribe: (() => void)[];
  private readonly inFlightActionKeys = new Set<string>();
  private disposed = false;
  private reconcileTimer?: ReturnType<typeof setTimeout>;

  constructor(private readonly deps: StewardReworkDeps) {
    this.db = deps.store.getDatabase();
    this.followUpQueue = new SessionFollowUpQueueStore(this.db);
    let eventSeq = deps.store.latestEventSeq();
    this.unsubscribe = [
      deps.executor.registerLruExemption?.(workItemId => !this.disposed && deps.intakeQueue.hasContinuationSlot(workItemId)) ?? (() => {}),
      deps.store.onEvents(() => {
        if (this.disposed) return;
        let needReconcile = false;
        while (true) {
          const events = deps.store.listEventsAfter(eventSeq, 200);
          if (!events.length) break;
          for (const evt of events) {
            eventSeq = evt.seq;
            if (evt.type.startsWith('steward.')) continue;
            if (
              evt.type === 'work_item.archived'
              || evt.type === 'work_item.deleted'
              || evt.type === 'work_item.updated'
              || evt.type === 'stage_task.updated'
            ) {
              needReconcile = true;
            }
          }
          if (events.length < 200) break;
        }
        if (needReconcile) this.scheduleSlotReconcile();
      }),
      deps.executor.subscribeAnySession?.(() => {
        if (!this.disposed) this.scheduleSlotReconcile();
      }) ?? (() => {}),
    ];
  }

  dispose(): void {
    this.disposed = true;
    if (this.reconcileTimer) clearTimeout(this.reconcileTimer);
    this.reconcileTimer = undefined;
    for (const stop of this.unsubscribe) {
      try { stop(); } catch { /* ignore */ }
    }
  }

  private scheduleSlotReconcile(): void {
    if (this.disposed || this.reconcileTimer) return;
    const hasOpen = this.db.prepare("SELECT 1 FROM steward_continuation_slots WHERE owner_kind = 'rework' LIMIT 1").get()
      || this.db.prepare(`SELECT 1 FROM steward_reworks WHERE state = 'sent' LIMIT 1`).get();
    if (!hasOpen) return;
    this.reconcileTimer = setTimeout(() => {
      this.reconcileTimer = undefined;
      if (!this.disposed) this.reconcileSlots();
    }, 25);
  }

  private isSessionActivelyRunning(item: WorkItem | undefined, stage: StageTask | undefined, expectedAttempt?: number): { running: boolean; roundNumber: number } {
    if (!item || item.archivedAt || item.status === 'completed') return { running: false, roundNumber: 0 };
    if (!stage || stage.status !== 'claimed' || (expectedAttempt !== undefined && stage.attempts !== expectedAttempt)) {
      return { running: false, roundNumber: 0 };
    }
    if (this.deps.executor.isParked(stage) || this.deps.executor.isSessionLeaving(stage) || this.deps.executor.hasExternalProcessForStage(stage)) {
      return { running: false, roundNumber: 0 };
    }
    try {
      const snap = this.deps.executor.sessionSnapshotForRuntime(stage, { retain: false });
      const roundNumber = snap.rounds.at(-1)?.number ?? 0;
      if (snap.state === 'accepted') return { running: false, roundNumber };
      const busy = snap.state === 'running'
        || snap.pendingInputs.length > 0
        || Boolean(snap.systemEvents?.some(e => e.status === 'running'));
      return { running: busy, roundNumber };
    } catch {
      return { running: false, roundNumber: 0 };
    }
  }

  /**
   * 启动对账与崩溃恢复（绝不跳过守卫盲目重发）：
   * 1. 对 `state='pending'` 的返工按记录的 `attempt` 核查 `AttemptInbox.findByDeliveryKey`：
   *    - 命中说明崩溃前已写入 inbox：回填 `sent` + `input_seq`（若回合已落定则直接标 `settled`），补记 `stage_task.input`；
   *    - 未命中说明崩溃发生在写 inbox 之前：标 `cancelled`，释放 `reserved` 占位或回滚 `queue_promoted` 队列行；
   * 2. 启动期清理全部孤立 `reserved` 占位（运行期 HTTP 对账必须跳过 `inFlightActionKeys` 防误杀），再按运行态对账全部 `active` 占位与 `sent` 返工。
   */
  reconcileOnStartup(): { backfilled: number; cancelled: number; slotsReleased: number } {
    return this.reconcilePendingAndSlots(true);
  }

  /** 运行期显式对账接口（供 HTTP `/steward/rework/reconcile` 调用）：安全跳过本进程正在发送中的 `inFlightActionKeys`。 */
  reconcileRuntime(): { backfilled: number; cancelled: number; slotsReleased: number } {
    return this.reconcilePendingAndSlots(false);
  }

  private reconcilePendingAndSlots(isStartup: boolean): { backfilled: number; cancelled: number; slotsReleased: number } {
    let backfilled = 0;
    let cancelled = 0;
    let slotsReleased = 0;
    const at = nowIso();
    const pendings = this.db.prepare("SELECT * FROM steward_reworks WHERE state = 'pending'").all() as Array<Record<string, unknown>>;
    for (const row of pendings) {
      const id = String(row.id);
      const stageId = String(row.stage_id);
      const workItemId = String(row.work_item_id);
      const attempt = Number(row.attempt);
      const actionKey = String(row.action_key);
      if (!isStartup && this.inFlightActionKeys.has(actionKey)) continue;
      const deliveryKey = String(row.client_message_id);
      const slotSource = String(row.slot_source ?? 'continuation_slot');
      const queueItemId = typeof row.queue_item_id === 'string' && row.queue_item_id ? row.queue_item_id : undefined;
      const promptText = String(row.prompt_text ?? '');
      const found = this.deps.executor.findInputByDeliveryKeyForAttempt(stageId, attempt, deliveryKey);
      if (found) {
        const item = this.deps.store.getWorkItem(workItemId);
        const stage = this.deps.store.getStageTask(stageId);
        const live = this.isSessionActivelyRunning(item, stage, attempt);
        this.deps.store.runInTransaction(() => {
          this.db.prepare("UPDATE steward_actions SET state = 'sent' WHERE action_key = ?").run(actionKey);
          this.db.prepare(`UPDATE steward_reworks SET state = ?, input_seq = ?, settled_round_number = ?, updated_at = ?
            WHERE id = ?`).run(live.running ? 'sent' : 'settled', found.seq, live.running ? null : live.roundNumber, at, id);
          if (live.running) {
            this.db.prepare(`UPDATE steward_continuation_slots SET state = 'active', activated_at = COALESCE(activated_at, ?)
              WHERE work_item_id = ? AND action_key = ?`).run(at, workItemId, actionKey);
          } else {
            this.db.prepare('DELETE FROM steward_continuation_slots WHERE work_item_id = ? AND action_key = ?').run(workItemId, actionKey);
            this.db.prepare(`UPDATE steward_rework_status SET status = 'needs_verification', blocked_reason = '',
              recommendation = '本轮返工已落定，请重新核对受信检查结果', updated_at = ?
              WHERE mandate_id = ? AND mandate_revision = ? AND access_generation = ? AND status = 'reworking'`)
              .run(at, String(row.mandate_id), Number(row.mandate_revision), Number(row.access_generation));
          }
        });
        if (stage) {
          this.deps.executor.recordClientInput?.(stage.id, deliveryKey, found.seq);
          this.deps.store.recordStageInput(stage, found.seq, promptText, 'steward', undefined);
        }
        backfilled++;
      } else {
        this.deps.store.runInTransaction(() => {
          this.db.prepare("UPDATE steward_actions SET state = 'cancelled' WHERE action_key = ? AND state = 'pending'").run(actionKey);
          this.db.prepare(`UPDATE steward_reworks SET state = 'cancelled', error = ?, updated_at = ?
            WHERE id = ? AND state = 'pending'`).run(isStartup ? 'core_restarted_before_send' : 'reconciled_unsent_pending', at, id);
          this.db.prepare("DELETE FROM steward_continuation_slots WHERE work_item_id = ? AND action_key = ? AND state = 'reserved'")
            .run(workItemId, actionKey);
        });
        if (slotSource === 'queue_promoted') {
          if (this.deps.intakeQueue.releaseContinuationSlot(workItemId, { rollbackQueueFromWaiting: true, queueItemId })) {
            slotsReleased++;
          }
        }
        cancelled++;
      }
    }
    // 清理属于返工的孤立 reserved 占位（严禁误杀 result_feedback 占位与在途发送）
    const reservedRows = this.db.prepare("SELECT work_item_id, action_key FROM steward_continuation_slots WHERE state = 'reserved' AND owner_kind = 'rework'")
      .all() as Array<{ work_item_id: string; action_key: string }>;
    for (const r of reservedRows) {
      if (!isStartup && this.inFlightActionKeys.has(r.action_key)) continue;
      if (this.deps.intakeQueue.releaseContinuationSlot(r.work_item_id, { actionKey: r.action_key })) slotsReleased++;
    }
    slotsReleased += this.reconcileSlots();
    if (backfilled > 0 || cancelled > 0 || slotsReleased > 0) {
      this.deps.intakeQueue.dispatchAvailable();
      this.deps.intakeQueue.reconcileKeepAwake();
    }
    return { backfilled, cancelled, slotsReleased };
  }

  /** 对账全部活跃续办占位与已发返工：回合落定、停止、验收、归档或删除后先同事务落定状态，再释放占位并唤醒排队任务。 */
  reconcileSlots(onlyWorkItemId?: string): number {
    let released = 0;
    let changed = false;
    const at = nowIso();
    const toRelease: Array<{ workItemId: string; actionKey: string }> = [];

    const slots = this.deps.intakeQueue.listContinuationSlots('rework').filter(s => !onlyWorkItemId || s.workItemId === onlyWorkItemId);
    for (const slot of slots) {
      if (slot.state === 'reserved') continue;
      const item = this.deps.store.getWorkItem(slot.workItemId);
      const stage = this.deps.store.getStageTask(slot.stageId);
      const live = this.isSessionActivelyRunning(item, stage, slot.attempt);
      if (!live.running) {
        this.deps.store.runInTransaction(() => {
          this.db.prepare(`UPDATE steward_reworks SET state = 'settled', settled_round_number = COALESCE(settled_round_number, ?), updated_at = ?
            WHERE action_key = ? AND state = 'sent'`).run(live.roundNumber, at, slot.actionKey);
          this.db.prepare(`UPDATE steward_rework_status SET status = 'needs_verification', blocked_reason = '',
            recommendation = '本轮返工已落定，请重新核对受信检查结果', updated_at = ?
            WHERE mandate_id = ? AND mandate_revision = ? AND status = 'reworking'`).run(at, slot.mandateId, slot.revision);
        });
        toRelease.push({ workItemId: slot.workItemId, actionKey: slot.actionKey });
      }
    }

    const sentRows = (onlyWorkItemId
      ? this.db.prepare("SELECT id, mandate_id, mandate_revision, access_generation, work_item_id, stage_id, attempt, action_key FROM steward_reworks WHERE state = 'sent' AND work_item_id = ?").all(onlyWorkItemId)
      : this.db.prepare("SELECT id, mandate_id, mandate_revision, access_generation, work_item_id, stage_id, attempt, action_key FROM steward_reworks WHERE state = 'sent'").all()
    ) as Array<{ id: string; mandate_id: string; mandate_revision: number; access_generation: number; work_item_id: string; stage_id: string; attempt: number; action_key: string }>;
    for (const row of sentRows) {
      const item = this.deps.store.getWorkItem(row.work_item_id);
      const stage = this.deps.store.getStageTask(row.stage_id);
      const live = this.isSessionActivelyRunning(item, stage, row.attempt);
      if (!live.running) {
        this.deps.store.runInTransaction(() => {
          this.db.prepare(`UPDATE steward_reworks SET state = 'settled', settled_round_number = COALESCE(settled_round_number, ?), updated_at = ?
            WHERE id = ? AND state = 'sent'`).run(live.roundNumber, at, row.id);
          this.db.prepare(`UPDATE steward_rework_status SET status = 'needs_verification', blocked_reason = '',
            recommendation = '本轮返工已落定，请重新核对受信检查结果', updated_at = ?
            WHERE mandate_id = ? AND mandate_revision = ? AND access_generation = ? AND status = 'reworking'`)
            .run(at, row.mandate_id, row.mandate_revision, row.access_generation);
        });
        toRelease.push({ workItemId: row.work_item_id, actionKey: row.action_key });
        changed = true;
      }
    }

    for (const rel of toRelease) {
      if (this.deps.intakeQueue.releaseContinuationSlot(rel.workItemId, { actionKey: rel.actionKey })) {
        released++;
        changed = true;
      }
    }
    if (changed) this.deps.store.recordStewardChanged('rework');
    return released;
  }

  /** 返回当前托管项列表的缓存返工摘要（按当前 access_generation 隔离可见性）。 */
  cachedSummaries(mandateIds: readonly string[]): Map<string, StewardReworkSummary> {
    const out = new Map<string, StewardReworkSummary>();
    if (!mandateIds.length) return out;
    const stmt = this.db.prepare(`SELECT s.*
      FROM steward_rework_status s
      JOIN steward_mandates m ON m.id = s.mandate_id AND m.revision = s.mandate_revision AND m.generation = s.access_generation
      JOIN steward_access mg ON mg.project_id = s.project_id AND mg.purpose = 'manage' AND mg.generation = s.access_generation
      JOIN steward_access r ON r.project_id = s.project_id AND r.purpose = 'read' AND r.generation = s.read_generation
      WHERE (SELECT enabled FROM steward_settings) = 1 AND s.mandate_id = ?`);
    for (const id of mandateIds) {
      const row = stmt.get(id) as Record<string, unknown> | undefined;
      if (!row) continue;
      out.set(id, {
        status: row.status as StewardReworkState,
        ...(typeof row.blocked_reason === 'string' && row.blocked_reason ? { blockedReason: row.blocked_reason as StewardReworkBlockedReason } : {}),
        usedAttempts: Number(row.rework_count_used),
        maxAttempts: Number(row.max_reworks),
        remainingGaps: parseStringArray(row.remaining_gaps_json),
        recommendation: String(row.recommendation ?? ''),
        updatedAt: String(row.updated_at),
      });
    }
    return out;
  }

  private listAttemptsForMandate(mandateId: string, mandateRevision: number, accessGen: number, readGen: number): StewardReworkAttemptRecord[] {
    const rows = this.db.prepare(`SELECT * FROM steward_reworks
      WHERE mandate_id = ? AND mandate_revision = ? AND access_generation = ? AND read_generation = ?
      ORDER BY attempt_index ASC, created_at ASC, id ASC`).all(mandateId, mandateRevision, accessGen, readGen) as Array<Record<string, unknown>>;
    return rows.map(rowToAttempt);
  }

  private diagnose(report: StewardEvidenceReport): ReworkDiagnosis {
    const artifactVersion = report.delivery.artifactVersion ?? '';
    const perCheckVersions = report.delivery.perCheckArtifactVersions ?? {};
    const validEvidences = report.history.filter(h => h.currentStatus === 'valid');
    const evidenceIds = validEvidences.map(h => h.id).sort();
    const preservedLabels = report.requirements.filter(r => r.status === 'verified').map(r => r.label);
    const makeProgressFingerprint = (items: readonly ActionableGap[]) => digest(JSON.stringify({
      verified: [...preservedLabels].sort(),
      actionableKeys: items.map(a => a.key).sort(),
    }));
    const evidenceFingerprint = makeProgressFingerprint([]);

    if (report.verdict === 'running') {
      return {
        outcome: 'blocked', blockedReason: 'verification_running',
        gaps: report.gaps, actionable: [], preservedLabels,
        failureFingerprint: '', evidenceFingerprint, artifactVersion, perCheckVersions, evidenceIds,
        recommendation: '受信检查正在运行中，请等待本次实测结果落定后再决定是否返工',
      };
    }
    if (report.verdict === 'verified') {
      return {
        outcome: 'ready_for_accept',
        gaps: [], actionable: [], preservedLabels,
        failureFingerprint: '', evidenceFingerprint, artifactVersion, perCheckVersions, evidenceIds,
        recommendation: '当前版本的全部必需受信检查均已实测通过，无需返工',
      };
    }
    if (report.verdict === 'check_changed') {
      return {
        outcome: 'blocked', blockedReason: 'check_changed',
        gaps: report.gaps, actionable: [], preservedLabels,
        failureFingerprint: '', evidenceFingerprint, artifactVersion, perCheckVersions, evidenceIds,
        recommendation: '受信检查文件相对基线已变化，请先人工核对检查差异并重新固定基线，不自动返工',
      };
    }
    if (report.delivery.nestedRepos?.length) {
      return {
        outcome: 'blocked', blockedReason: 'nested_repo',
        gaps: report.gaps, actionable: [], preservedLabels,
        failureFingerprint: '', evidenceFingerprint, artifactVersion, perCheckVersions, evidenceIds,
        recommendation: '工作区包含嵌套 Git 仓库或子模块，无法保证完整快照覆盖，请人工核对',
      };
    }
    if (report.delivery.artifactErrors?.length) {
      return {
        outcome: 'blocked', blockedReason: 'artifact_error',
        gaps: report.gaps, actionable: [], preservedLabels,
        failureFingerprint: '', evidenceFingerprint, artifactVersion, perCheckVersions, evidenceIds,
        recommendation: '声明的构建产物存在异常（如软链接或超限），请人工检查产物目录',
      };
    }
    if (!report.checks.length) {
      return {
        outcome: 'blocked', blockedReason: 'no_check',
        gaps: report.gaps, actionable: [], preservedLabels,
        failureFingerprint: '', evidenceFingerprint, artifactVersion, perCheckVersions, evidenceIds,
        recommendation: '当前项目尚未固定受信检查定义，请先添加受信检查再核验',
      };
    }
    if (report.verdict === 'passed_in_process') {
      return {
        outcome: 'blocked', blockedReason: 'in_process',
        gaps: report.gaps, actionable: [], preservedLabels,
        failureFingerprint: '', evidenceFingerprint, artifactVersion, perCheckVersions, evidenceIds,
        recommendation: '所有受信检查均已在当前版本通过（同进程检查不可自动代验），无需返工，请人工核对后验收',
      };
    }

    const checkMap = new Map(report.checks.map(c => [c.check.id, c]));
    const actionable: ActionableGap[] = [];

    for (const req of report.requirements) {
      if (req.kind === 'subjective') continue;
      if (req.status === 'failed') {
        const cv = req.checkId ? checkMap.get(req.checkId) : undefined;
        const latest = cv?.latest;
        const isSuiteFailure = Boolean(latest && latest.recordedVerdict === 'failed' && latest.failedCount === 0);
        const errHead = normalizeErrorHead(req.caseResult?.error ?? req.detail);
        actionable.push({
          kind: isSuiteFailure ? 'suite_failed' : 'case_failed',
          key: `${isSuiteFailure ? 'suite' : 'failed'}:${req.checkId ?? ''}:${req.caseId ?? req.id}:${errHead}`,
          label: req.label,
          detail: req.caseResult?.error ? normalizeErrorHead(req.caseResult.error) : req.detail,
          ...(req.caseResult?.file ? { file: req.caseResult.file } : {}),
          ...(req.caseResult?.casePath?.length ? { casePath: req.caseResult.casePath } : {}),
          ...(req.checkId ? { checkId: req.checkId } : {}),
          ...(req.checkName ? { checkName: req.checkName } : {}),
        });
        continue;
      }
      if (req.status === 'unverified' && req.checkId && req.caseId) {
        const cv = checkMap.get(req.checkId);
        // 仅当该检查已在当前版本实际跑过（valid），而本条用例缺失/跳过/todo/expectFailure 时，才属于「缺这项证据」可定向补证
        if (cv?.latest?.currentStatus === 'valid') {
          const reasonTag = req.caseResult?.status ?? 'missing';
          actionable.push({
            kind: 'missing_proof',
            key: `missing:${req.checkId}:${req.caseId}:${reasonTag}`,
            label: req.label,
            detail: req.detail,
            ...(req.caseResult?.file ? { file: req.caseResult.file } : {}),
            ...(req.caseResult?.casePath?.length ? { casePath: req.caseResult.casePath } : {}),
            ...(req.checkId ? { checkId: req.checkId } : {}),
            ...(req.checkName ? { checkName: req.checkName } : {}),
          });
        }
      }
    }

    // 整份检查在当前版本失败（例如非绑定用例或 after 钩子失败），按 check.id 去重纳入
    for (const cv of report.checks) {
      if (cv.latest?.currentStatus === 'valid' && cv.latest.recordedVerdict === 'failed') {
        const alreadyCovered = actionable.some(a => a.checkId === cv.check.id && (a.kind === 'case_failed' || a.kind === 'suite_failed'));
        if (!alreadyCovered) {
          actionable.push({
            kind: 'suite_failed',
            key: `check_failed:${cv.check.id}:${normalizeErrorHead(cv.latest.summary)}`,
            label: `检查「${cv.check.name}」整份回执失败`,
            detail: cv.latest.summary,
            checkId: cv.check.id,
            checkName: cv.check.name,
          });
        }
      }
    }

    for (const missingPath of report.delivery.missingArtifacts ?? []) {
      actionable.push({
        kind: 'missing_artifact',
        key: `artifact:${missingPath}`,
        label: `补齐构建产物 ${missingPath}`,
        detail: `声明的产物路径「${missingPath}」当前缺失`,
      });
    }

    if (report.delivery.collaboration.deliveryGap) {
      actionable.push({
        kind: 'collab_gap',
        key: `collab:${normalizeErrorHead(report.delivery.collaboration.deliveryGap)}`,
        label: '补齐协作交付缺口',
        detail: report.delivery.collaboration.deliveryGap,
      });
    }

    if (!actionable.length) {
      // 检查是否仍有未在当前版本运行过的受信检查（stale 或从未运行）
      const needsFreshCheck = report.checks.some(c =>
        c.liveIntegrity === 'intact' && (!c.latest || c.latest.currentStatus === 'stale'),
      );
      if (needsFreshCheck) {
        return {
          outcome: 'needs_verification',
          gaps: report.gaps, actionable: [], preservedLabels,
          failureFingerprint: '', evidenceFingerprint, artifactVersion, perCheckVersions, evidenceIds,
          recommendation: '当前成果版本尚未取得最新受信检查回执，请先运行受信检查确认实际缺口后再决定是否返工',
        };
      }
      if (report.requirements.some(r => r.kind === 'subjective')) {
        return {
          outcome: 'blocked', blockedReason: 'subjective',
          gaps: report.gaps, actionable: [], preservedLabels,
          failureFingerprint: '', evidenceFingerprint, artifactVersion, perCheckVersions, evidenceIds,
          recommendation: '客观检查已满足，仅剩需由你亲自判断的主观要求，请直接体验后决定',
        };
      }
      return {
        outcome: 'blocked', blockedReason: 'unverified_gap',
        gaps: report.gaps, actionable: [], preservedLabels,
        failureFingerprint: '', evidenceFingerprint, artifactVersion, perCheckVersions, evidenceIds,
        recommendation: report.gaps[0] ? `存在无法自动补证的缺口：${report.gaps[0]}，建议回到原会话核对` : '存在未满足条件，请回到原会话核对',
      };
    }

    const mode: 'supplement_evidence' | 'fix' = actionable.some(a =>
      a.kind === 'case_failed' || a.kind === 'suite_failed' || a.kind === 'collab_gap',
    ) ? 'fix' : 'supplement_evidence';
    const failureFingerprint = digest(actionable.map(a => a.key).sort().join('\n'));
    const progressFingerprint = makeProgressFingerprint(actionable);
    const gaps = actionable.map(a => `${a.label}：${a.detail}`);
    const recommendation = mode === 'supplement_evidence'
      ? `仅缺失 ${actionable.length} 项验证证据，可定向退回原会话补齐缺失项（保留已通过要求）`
      : `当前版本有 ${actionable.length} 项实测失败或交付缺口，可定向退回原会话修复（保留已认可约束）`;

    return {
      outcome: 'actionable',
      mode,
      gaps,
      actionable,
      preservedLabels,
      failureFingerprint,
      evidenceFingerprint: progressFingerprint,
      artifactVersion,
      perCheckVersions,
      evidenceIds,
      recommendation,
    };
  }

  private buildTargetedPrompt(mandate: StewardMandate, diag: ReworkDiagnosis, attemptIndex: number, maxAttempts: number): string {
    const isFix = diag.mode === 'fix';
    const lines: string[] = [
      isFix
        ? `【管家定向修复（第 ${attemptIndex}/${maxAttempts} 次）】请只针对当前版本未通过的客观问题进行修复，不要扩大范围或改动无关代码。`
        : `【管家定向补证（第 ${attemptIndex}/${maxAttempts} 次）】当前仅缺失以下验证证据，请只补齐这些缺失验证，不要改动已通过的实现。`,
      '',
      isFix ? '需要修复的具体项：' : '需要补齐的具体验证项：',
    ];
    for (const item of diag.actionable) {
      const loc = item.file ? `（检查文件 ${item.file}${item.casePath?.length ? ` · 用例「${item.casePath.join(' > ')}」` : ''}）` : '';
      lines.push(`- ${item.label}${loc}：${item.detail}`);
    }
    if (diag.preservedLabels.length) {
      lines.push('', '已实测通过的要求（必须继续保持，切勿破坏）：');
      for (const label of diag.preservedLabels) lines.push(`- ${label}`);
    }
    const contractSnippet = mandate.original.trim().slice(0, 800);
    if (contractSnippet) {
      lines.push('', `已认可的交付约定与限制（原文节选）：\n${contractSnippet}`);
    }
    lines.push('', '要求：完成后请确保所有必检项在新版本均实际运行并通过；严禁跳过、注释或削弱检查用例。');
    return lines.join('\n');
  }

  /** 检查所有实时运行守卫（不含容量占位，容量占位最后一步原子申请）。 */
  private checkRuntimeGuards(
    mandate: StewardMandate,
    item: WorkItem | undefined,
    stage: StageTask | undefined,
    liveAvailable: boolean,
  ): { ok: true; item: WorkItem; stage: StageTask; roundNumber: number }
    | { ok: false; reason: StewardReworkBlockedReason; detail: string } {
    if (mandate.state !== 'tracking') {
      return { ok: false, reason: 'mandate_inactive', detail: mandate.state === 'paused' ? '托管已暂停，不自动发送返工' : '托管已收回，停止自动返工' };
    }
    if (this.deps.userBusy(mandate.workItemId)) {
      return { ok: false, reason: 'user_busy', detail: '你在原会话的操作尚未结束，用户操作优先' };
    }
    if (!item || item.template !== 'session' || item.parentWorkItemId || item.archivedAt || item.status === 'completed') {
      return { ok: false, reason: 'already_closed', detail: '原工作已结案、归档或不可用，不强开新会话' };
    }
    if (!stage || stage.id !== mandate.stageId || stage.status === 'completed') {
      return { ok: false, reason: 'already_closed', detail: '原会话阶段已结案，不强开新会话' };
    }
    if (stage.status !== 'claimed' || !stage.attempts) {
      return { ok: false, reason: 'session_busy', detail: '原会话当前未处于活跃认领态，等待原调度完成' };
    }
    if (this.deps.executor.isSessionLeaving(stage) || this.deps.executor.hasExternalProcessForStage(stage)) {
      return { ok: false, reason: 'session_leaving', detail: '原会话正在交接、已结束或被外部终端占用' };
    }
    // Q2 硬边界：休眠会话绝不绕过休眠控制静默唤醒（非 Claude 唤醒路径会丢失 deliveryKey）
    if (
      this.deps.executor.isParked(stage)
      || Boolean(this.deps.executor.canWakeResume?.(stage))
      || Boolean(this.deps.executor.canRestartWithInput?.(stage))
      || !liveAvailable
    ) {
      return { ok: false, reason: 'session_parked', detail: '原会话已休眠或进程不可用，不绕过休眠唤醒控制自动返工' };
    }
    if (this.followUpQueue.hasActiveItems(stage.id)) {
      return { ok: false, reason: 'followup_queue_pending', detail: '原会话存在待发用户输入队列，不插队覆盖用户输入' };
    }
    const qState = this.followUpQueue.getState(stage.id);
    if (qState?.redirectQueueId || qState?.pausedReason) {
      return { ok: false, reason: 'followup_queue_pending', detail: '原会话跟进队列正处于重定向或安全停顿态，等待人工处理' };
    }
    if (this.deps.store.listActiveDelegations(item.id).length > 0) {
      return { ok: false, reason: 'active_delegations', detail: '原会话仍有活跃协作子任务在执行，等待子任务收口' };
    }
    if (this.deps.store.listPendingDelegationDeliveries(item.id).length > 0) {
      return { ok: false, reason: 'pending_delegation_delivery', detail: '原会话存在待投递的协作子任务回传批次' };
    }
    const latestChain = this.deps.store.getLatestDelegationChain(item.id);
    const lifecycle = latestChain ? this.deps.store.getCollaborationLifecycle(latestChain.chainId) : undefined;
    if (lifecycle?.phase === 'awaiting_plan_approval') {
      return { ok: false, reason: 'plan_approval', detail: '原会话正在等待执行方案审批' };
    }
    const snap = this.deps.executor.sessionSnapshotForRuntime(stage, { retain: false });
    if (snap.state === 'accepted') {
      return { ok: false, reason: 'already_closed', detail: '原会话已验收结案，不强开新会话；如需基于原成果修正请显式发起新授权' };
    }
    if (snap.state === 'running' || snap.pendingInputs.length > 0 || Boolean(snap.systemEvents?.some(e => e.status === 'running'))) {
      return { ok: false, reason: 'session_busy', detail: '原会话正忙（运行中、有未确认输入或系统命令执行中）' };
    }
    if (snap.goal && BLOCKING_GOAL_STATUSES.has(snap.goal.status)) {
      return { ok: false, reason: 'goal_active', detail: `原会话目标模式当前为 ${snap.goal.status}，不绕过 Goal 控制插话` };
    }
    if (snap.state === 'question' || snap.approvals.some(a => a.status === 'pending')) {
      return { ok: false, reason: 'pending_decision', detail: '原会话存在待你处理的审批或提问' };
    }
    const collab = this.deps.coordinator?.buildCollaborationSummary(item.id);
    if (collab?.pendingApprovals?.length) {
      return { ok: false, reason: 'pending_decision', detail: '原会话存在待处理的协作子任务审批或提问' };
    }
    return { ok: true, item, stage, roundNumber: snap.rounds.at(-1)?.number ?? 0 };
  }

  private saveStatus(params: {
    mandate: StewardMandate;
    readGen: number;
    accessGen: number;
    attempt: number;
    roundNumber: number;
    artifactVersion: string;
    perCheckVersions: Record<string, string>;
    evidenceIds: string[];
    usedAttempts: number;
    maxAttempts: number;
    status: StewardReworkState;
    blockedReason?: StewardReworkBlockedReason;
    remainingGaps: string[];
    attemptedActions: StewardReworkAttemptRecord[];
    failureFingerprint: string;
    recommendation: string;
  }): void {
    const at = nowIso();
    const attemptedSummary = params.attemptedActions.map(a =>
      `第 ${a.attemptIndex} 次（${a.mode === 'fix' ? '修复' : '补证'}）：${a.targetSummary}`,
    );
    this.db.prepare(`INSERT INTO steward_rework_status (
      mandate_id, project_id, read_generation, access_generation, mandate_revision, mandate_epoch,
      attempt, round_number, artifact_version, per_check_versions_json, evidence_ids_json,
      rework_count_used, max_reworks, status, blocked_reason, remaining_gaps_json,
      attempted_summary_json, failure_fingerprint, recommendation, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(mandate_id) DO UPDATE SET
      project_id = excluded.project_id,
      read_generation = excluded.read_generation,
      access_generation = excluded.access_generation,
      mandate_revision = excluded.mandate_revision,
      mandate_epoch = excluded.mandate_epoch,
      attempt = excluded.attempt,
      round_number = excluded.round_number,
      artifact_version = excluded.artifact_version,
      per_check_versions_json = excluded.per_check_versions_json,
      evidence_ids_json = excluded.evidence_ids_json,
      rework_count_used = excluded.rework_count_used,
      max_reworks = excluded.max_reworks,
      status = excluded.status,
      blocked_reason = excluded.blocked_reason,
      remaining_gaps_json = excluded.remaining_gaps_json,
      attempted_summary_json = excluded.attempted_summary_json,
      failure_fingerprint = excluded.failure_fingerprint,
      recommendation = excluded.recommendation,
      updated_at = excluded.updated_at`).run(
      params.mandate.id, params.mandate.projectId, params.readGen, params.accessGen,
      params.mandate.revision, params.mandate.epoch, params.attempt, params.roundNumber,
      params.artifactVersion, JSON.stringify(params.perCheckVersions), JSON.stringify(params.evidenceIds),
      params.usedAttempts, params.maxAttempts, params.status, params.blockedReason ?? '',
      JSON.stringify(params.remainingGaps), JSON.stringify(attemptedSummary),
      params.failureFingerprint, params.recommendation, at,
    );
  }

  /** 只读查询当前托管的返工诊断、历史尝试、止损建议与活动续办占位（异步采集后强制复检代次与版本，杜绝撤权/改版覆写）。 */
  async getView(mandateId: string, requestedMaxAttempts?: number): Promise<StewardReworkView> {
    this.reconcileSlots();
    this.deps.preferences.reconcile();
    const mandate = this.deps.mandates.get(mandateId);
    const readGen = this.deps.preferences.generation(mandate.projectId, 'read');
    const accessGen = this.deps.preferences.generation(mandate.projectId, 'manage');
    if (!readGen || !accessGen) throw new StewardError(403, '该项目缺少读取或托管授权');

    const storedStatusRow = this.db.prepare(`SELECT max_reworks FROM steward_rework_status
      WHERE mandate_id = ? AND mandate_revision = ? AND access_generation = ? AND read_generation = ?`)
      .get(mandate.id, mandate.revision, accessGen, readGen) as { max_reworks?: number } | undefined;
    const attemptsBefore = this.listAttemptsForMandate(mandate.id, mandate.revision, accessGen, readGen);
    const maxAttempts = requestedMaxAttempts ?? attemptsBefore.at(-1)?.maxAttempts ?? storedStatusRow?.max_reworks ?? DEFAULT_MAX_AUTO_REWORKS;

    const report = await this.deps.evidence.getEvidence(mandateId, { fresh: true });
    const stage0 = this.deps.store.getStageTask(mandate.stageId);
    const live = stage0 ? await this.deps.executor.liveState(stage0).catch(() => ({ available: false })) : { available: false };

    // 异步 await 后强制复检授权代次与托管版本，绝不把过期/已撤权快照回写库或返回给调用方
    this.deps.preferences.reconcile();
    if (!this.deps.preferences.read().enabled) throw new StewardError(403, '管家已停用');
    if (this.deps.preferences.generation(mandate.projectId, 'read') !== readGen
      || this.deps.preferences.generation(mandate.projectId, 'manage') !== accessGen) {
      throw new StewardError(403, '项目读取或托管授权已变更');
    }
    const freshMandate = this.deps.mandates.get(mandateId);
    if (freshMandate.epoch !== mandate.epoch || freshMandate.revision !== mandate.revision) {
      throw new StewardError(409, '托管控制代次或约定版本已变更，请刷新');
    }

    const attempts = this.listAttemptsForMandate(freshMandate.id, freshMandate.revision, accessGen, readGen);
    const counted = attempts.filter(a => a.state === 'sent' || a.state === 'settled');
    const usedAttempts = counted.length;
    const inFlight = attempts.find(a => a.state === 'sent' || a.state === 'pending');
    const slot = this.deps.intakeQueue.listContinuationSlots().find(s => s.workItemId === freshMandate.workItemId);
    const diag = this.diagnose(report);

    let status: StewardReworkState;
    let blockedReason: StewardReworkBlockedReason | undefined;
    let recommendation = diag.recommendation;
    let remainingGaps = diag.gaps;
    let canTrigger = false;
    const prevSettled = counted.at(-1);
    const noArtifactProgressAfterRework = Boolean(
      diag.outcome === 'needs_verification'
      && prevSettled?.state === 'settled'
      && prevSettled.artifactVersion
      && diag.artifactVersion
      && prevSettled.artifactVersion === diag.artifactVersion,
    );

    const item = this.deps.store.getWorkItem(freshMandate.workItemId);
    const stage = this.deps.store.getStageTask(freshMandate.stageId);
    const guard = this.checkRuntimeGuards(freshMandate, item, stage, live.available);

    if (inFlight) {
      status = 'reworking';
      recommendation = `第 ${inFlight.attemptIndex}/${maxAttempts} 次定向${inFlight.mode === 'fix' ? '修复' : '补证'}进行中，等待原会话回合落定`;
    } else if (!guard.ok && (guard.reason === 'already_closed' || guard.reason === 'mandate_inactive' || guard.reason === 'session_busy')) {
      status = 'blocked';
      blockedReason = guard.reason;
      recommendation = guard.detail;
    } else if (diag.outcome === 'ready_for_accept') {
      status = 'ready_for_accept';
    } else if (noArtifactProgressAfterRework && prevSettled) {
      status = 'stopped_same_failure';
      remainingGaps = prevSettled.targetRequirements.length ? prevSettled.targetRequirements : diag.gaps;
      recommendation = `上一轮返工结束后成果版本无变化且无新证据，已立即止损。最后缺口：${remainingGaps.join('；')}。建议回到原会话人工排查（如外部条件已变可重新运行受信检查）。`;
    } else if (diag.outcome === 'needs_verification') {
      status = 'needs_verification';
    } else if (diag.outcome === 'blocked') {
      status = 'blocked';
      blockedReason = diag.blockedReason;
    } else {
      const sameFailureNoNewEvidence = Boolean(
        prevSettled
        && prevSettled.failureFingerprint === diag.failureFingerprint
        && (
          prevSettled.artifactVersion === diag.artifactVersion
          || prevSettled.evidenceFingerprint === diag.evidenceFingerprint
        ),
      );
      if (sameFailureNoNewEvidence) {
        status = 'stopped_same_failure';
        recommendation = `连续两次出现相同失败且无新证据，已立即止损。剩余缺口：${diag.gaps.join('；')}。建议回到原会话人工排查。`;
      } else if (usedAttempts >= maxAttempts) {
        status = 'stopped_max_attempts';
        recommendation = `已达到自动返工上限（${usedAttempts}/${maxAttempts} 次），已停止继续自动返工。最后缺口：${diag.gaps.join('；')}。建议回到原会话人工核对。`;
      } else if (!guard.ok) {
        status = 'blocked';
        blockedReason = guard.reason;
        recommendation = guard.detail;
      } else {
        const settings = this.deps.intakeQueue.getSettings();
        if (settings.paused) {
          status = 'blocked';
          blockedReason = 'queue_paused';
          recommendation = '值守队列当前已全局暂停，不绕过暂停控制自动返工';
        } else {
          status = 'idle';
          canTrigger = true;
        }
      }
    }

    const updatedAt = nowIso();
    // 同步刷新缓存摘要表（仅在已有记录或状态有实质进展时写入），确保管家主区与右侧抽屉结论实时一致
    if (usedAttempts > 0 || status !== 'idle') {
      this.saveStatus({
        mandate, readGen, accessGen,
        attempt: report.delivery.attempt, roundNumber: report.delivery.roundNumber,
        artifactVersion: diag.artifactVersion, perCheckVersions: diag.perCheckVersions,
        evidenceIds: diag.evidenceIds, usedAttempts, maxAttempts,
        status, blockedReason, remainingGaps, attemptedActions: attempts,
        failureFingerprint: diag.failureFingerprint, recommendation,
      });
    }
    return {
      mandateId: mandate.id,
      mandateRevision: mandate.revision,
      mandateEpoch: mandate.epoch,
      status,
      ...(blockedReason ? { blockedReason } : {}),
      usedAttempts,
      maxAttempts,
      canTrigger,
      ...(diag.mode ? { nextMode: diag.mode } : {}),
      remainingGaps,
      attemptedActions: attempts,
      recommendation,
      ...(slot ? {
        activeSlot: {
          workItemId: slot.workItemId,
          state: slot.state,
          actionKey: slot.actionKey,
          acquiredAt: slot.acquiredAt,
          ...(slot.activatedAt ? { activatedAt: slot.activatedAt } : {}),
        },
      } : {}),
      ...(diag.artifactVersion ? { artifactVersion: diag.artifactVersion } : {}),
      updatedAt,
    };
  }

  /**
   * 尝试针对当前成果版本的未满足客观项执行一次定向补证/修复返工：
   * - 幂等：同 `requestId` 重放返回原返工记录，绝不重复发送；
   * - 严格校验 `epoch`、`revision`、16 重运行守卫、共享容量占位、止损上限与 `assertBeforeWrite` 同步终检。
   */
  async triggerRework(mandateId: string, raw: unknown): Promise<StewardReworkTriggerResult> {
    const parsed = StewardReworkTriggerSchema.safeParse(raw);
    if (!parsed.success) throw new StewardError(400, parsed.error.issues[0]?.message ?? '返工请求参数无效');
    const p = parsed.data;
    const maxAttempts = p.maxAttempts ?? DEFAULT_MAX_AUTO_REWORKS;

    this.deps.preferences.reconcile();
    const mandate = this.deps.mandates.get(mandateId);
    const readGen = this.deps.preferences.generation(mandate.projectId, 'read');
    const accessGen = this.deps.preferences.generation(mandate.projectId, 'manage');
    if (!readGen || !accessGen) throw new StewardError(403, '该项目缺少读取或托管授权');

    // requestId 幂等重放（先于 epoch 递增校验，避免重放误报 409 或重发）
    const existingByReq = this.db.prepare(`SELECT * FROM steward_reworks
      WHERE request_id = ? AND mandate_id = ? AND access_generation = ? AND read_generation = ? LIMIT 1`)
      .get(p.requestId, mandate.id, accessGen, readGen) as Record<string, unknown> | undefined;
    if (existingByReq) {
      const rec = rowToAttempt(existingByReq);
      if (rec.mandateRevision !== p.revision) throw new StewardError(409, '请求 ID 已用于其他约定版本');
      return { dispatched: rec.state === 'sent' || rec.state === 'settled', replayed: true, view: await this.getView(mandateId, maxAttempts), rework: rec };
    }

    if (mandate.epoch !== p.epoch || mandate.revision !== p.revision) {
      throw new StewardError(409, '托管控制代次或约定版本已变更，请刷新后再操作');
    }

    this.reconcileSlots(mandate.workItemId);

    return this.deps.withStageInputLock(mandate.stageId, async (): Promise<StewardReworkTriggerResult> => {
      this.deps.preferences.reconcile();
      const liveMandate = this.deps.mandates.get(mandateId);
      if (liveMandate.epoch !== p.epoch || liveMandate.revision !== p.revision) {
        throw new StewardError(409, '托管控制代次或约定版本已变更');
      }
      const curReadGen = this.deps.preferences.generation(liveMandate.projectId, 'read');
      const curAccessGen = this.deps.preferences.generation(liveMandate.projectId, 'manage');
      if (!curReadGen || !curAccessGen || curReadGen !== readGen || curAccessGen !== accessGen) {
        throw new StewardError(403, '项目读取或托管授权已变更');
      }

      const report = await this.deps.evidence.getEvidence(mandateId, { fresh: true });
      const diag = this.diagnose(report);
      const attempts = this.listAttemptsForMandate(liveMandate.id, liveMandate.revision, curAccessGen, curReadGen);
      const counted = attempts.filter(a => a.state === 'sent' || a.state === 'settled');
      const usedAttempts = counted.length;
      const inFlight = attempts.find(a => a.state === 'sent' || a.state === 'pending');

      const finishWithoutSend = (
        status: StewardReworkState,
        blockedReason: StewardReworkBlockedReason | undefined,
        recommendation: string,
        gapsOverride?: string[],
      ): StewardReworkTriggerResult => {
        const finalGaps = gapsOverride ?? diag.gaps;
        this.saveStatus({
          mandate: liveMandate, readGen: curReadGen, accessGen: curAccessGen,
          attempt: report.delivery.attempt, roundNumber: report.delivery.roundNumber,
          artifactVersion: diag.artifactVersion, perCheckVersions: diag.perCheckVersions,
          evidenceIds: diag.evidenceIds, usedAttempts, maxAttempts,
          status, blockedReason, remainingGaps: finalGaps, attemptedActions: attempts,
          failureFingerprint: diag.failureFingerprint, recommendation,
        });
        this.deps.store.recordStewardChanged('rework');
        return {
          dispatched: false,
          view: {
            mandateId: liveMandate.id,
            mandateRevision: liveMandate.revision,
            mandateEpoch: liveMandate.epoch,
            status,
            ...(blockedReason ? { blockedReason } : {}),
            usedAttempts,
            maxAttempts,
            canTrigger: false,
            ...(diag.mode ? { nextMode: diag.mode } : {}),
            remainingGaps: finalGaps,
            attemptedActions: attempts,
            recommendation,
            ...(diag.artifactVersion ? { artifactVersion: diag.artifactVersion } : {}),
            updatedAt: nowIso(),
          },
        };
      };

      const prev = counted.at(-1);
      // 先完成 liveState 与实时控制权守卫检测，确保会话运行中/已结案/托管失效优先于 needs_verification，且后续零 await
      const item = this.deps.store.getWorkItem(liveMandate.workItemId);
      const stage = this.deps.store.getStageTask(liveMandate.stageId);
      const live = stage ? await this.deps.executor.liveState(stage).catch(() => ({ available: false })) : { available: false };
      const guard = this.checkRuntimeGuards(liveMandate, item, stage, live.available);

      if (inFlight) {
        return finishWithoutSend('reworking', undefined, `第 ${inFlight.attemptIndex}/${maxAttempts} 次定向返工已发出，等待原会话完成本轮`);
      }
      if (!guard.ok && (guard.reason === 'already_closed' || guard.reason === 'mandate_inactive' || guard.reason === 'session_busy')) {
        return finishWithoutSend('blocked', guard.reason, guard.detail);
      }
      if (diag.outcome === 'ready_for_accept') {
        return finishWithoutSend('ready_for_accept', undefined, diag.recommendation);
      }
      if (
        diag.outcome === 'needs_verification'
        && prev?.state === 'settled'
        && prev.artifactVersion
        && diag.artifactVersion
        && prev.artifactVersion === diag.artifactVersion
      ) {
        const lastGaps = prev.targetRequirements.length ? prev.targetRequirements : diag.gaps;
        const recMsg = `上一轮返工结束后成果版本无变化且无新证据，已立即止损。最后缺口：${lastGaps.join('；')}。已尝试：${counted.map(a => `第 ${a.attemptIndex} 次${a.mode === 'fix' ? '修复' : '补证'}`).join('、')}。建议回到原会话人工排查。`;
        return finishWithoutSend('stopped_same_failure', undefined, recMsg, lastGaps);
      }
      if (diag.outcome === 'needs_verification') {
        return finishWithoutSend('needs_verification', undefined, diag.recommendation);
      }
      if (diag.outcome === 'blocked') {
        return finishWithoutSend('blocked', diag.blockedReason, diag.recommendation);
      }

      // 止损 1：同一失败无新证据立即止损（绝不浪费第 2 次返工）
      if (
        prev
        && prev.failureFingerprint === diag.failureFingerprint
        && (
          prev.artifactVersion === diag.artifactVersion
          || prev.evidenceFingerprint === diag.evidenceFingerprint
        )
      ) {
        const recMsg = `连续两次出现相同失败且无新证据，已立即止损。最后缺口：${diag.gaps.join('；')}。已尝试：${counted.map(a => `第 ${a.attemptIndex} 次${a.mode === 'fix' ? '修复' : '补证'}`).join('、')}。建议回到原会话人工排查。`;
        return finishWithoutSend('stopped_same_failure', undefined, recMsg);
      }

      // 止损 2：不同但仍不达标的自动返工最多 maxAttempts（默认 2）次
      if (usedAttempts >= maxAttempts) {
        const recMsg = `已达自动返工上限（${usedAttempts}/${maxAttempts} 次），已停止继续自动返工。最后缺口：${diag.gaps.join('；')}。已尝试：${counted.map(a => `第 ${a.attemptIndex} 次${a.mode === 'fix' ? '修复' : '补证'}（${a.targetSummary}）`).join('；')}。建议人工介入处理。`;
        return finishWithoutSend('stopped_max_attempts', undefined, recMsg);
      }

      if (!guard.ok) {
        return finishWithoutSend('blocked', guard.reason, guard.detail);
      }

      const attemptIndex = usedAttempts + 1;
      const mode = diag.mode!;
      const reworkId = randomUUID();
      // 每次新建返工批次使用独立 actionKey（避免预写取消永久锁死同缺口）；
      // 请求级幂等由 request_id 保证，同 (mandate_id, mandate_revision, attempt_index) 防并发双发由部分唯一索引保证。
      const actionKey = `steward:rework:${liveMandate.id}:r${liveMandate.revision}:a${attemptIndex}:${reworkId.slice(0, 8)}`;
      const clientMessageId = actionKey;

      // 共享容量占位申请（holdSending=true 贯穿到 sendInput 结束，杜绝 queue_promoted 被 syncSessionState 翻回致并发超限）
      const slotAcquired = this.deps.intakeQueue.acquireContinuationSlot({
        workItemId: guard.item.id,
        mandateId: liveMandate.id,
        projectId: liveMandate.projectId,
        stageId: guard.stage.id,
        attempt: guard.stage.attempts,
        actionKey,
        epoch: liveMandate.epoch,
        revision: liveMandate.revision,
        holdSending: true,
      });
      if (!slotAcquired.ok) {
        const br: StewardReworkBlockedReason = slotAcquired.code === 'QUEUE_PAUSED' ? 'queue_paused' : 'no_slot';
        return finishWithoutSend('blocked', br, slotAcquired.reason);
      }

      const rollbackSlot = () => {
        this.deps.intakeQueue.releaseContinuationSlot(guard.item.id, {
          actionKey,
          rollbackQueueFromWaiting: slotAcquired.source === 'queue_promoted',
          queueItemId: slotAcquired.queueItemId,
        });
      };

      const promptText = this.buildTargetedPrompt(liveMandate, diag, attemptIndex, maxAttempts);
      const targetSummary = diag.actionable.map(a => a.label).join('、').slice(0, 240);
      const targetRequirements = diag.actionable.map(a => `${a.label}：${a.detail}`);
      const at = nowIso();

      this.inFlightActionKeys.add(actionKey);
      try {
        // 在短事务内同步预记 steward_actions 与 steward_reworks（绝不 INSERT OR REPLACE，防撤权复活）
        let reservedOk = false;
        try {
          this.deps.store.runInTransaction(() => {
            const act = this.db.prepare(`INSERT OR IGNORE INTO steward_actions
              (action_key, mandate_id, epoch, revision, attempt, state) VALUES (?, ?, ?, ?, ?, 'pending')`)
              .run(actionKey, liveMandate.id, liveMandate.epoch, liveMandate.revision, guard.stage.attempts);
            if (!act.changes) return;
            this.db.prepare(`INSERT INTO steward_reworks (
              id, mandate_id, project_id, read_generation, access_generation, work_item_id, stage_id,
              attempt, round_number, epoch, mandate_revision, attempt_index, max_attempts,
              action_key, client_message_id, request_id, mode, slot_source, queue_item_id, target_summary,
              target_requirements_json, preserved_constraints_json, failure_fingerprint, evidence_fingerprint,
              artifact_version, per_check_versions_json, triggered_evidence_ids_json, prompt_text,
              state, error, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', '', ?, ?)`)
              .run(
                reworkId, liveMandate.id, liveMandate.projectId, curReadGen, curAccessGen, guard.item.id, guard.stage.id,
                guard.stage.attempts, guard.roundNumber, liveMandate.epoch, liveMandate.revision, attemptIndex, maxAttempts,
                actionKey, clientMessageId, p.requestId, mode, slotAcquired.source, slotAcquired.queueItemId ?? null, targetSummary,
                JSON.stringify(targetRequirements), JSON.stringify(diag.preservedLabels), diag.failureFingerprint, diag.evidenceFingerprint,
                diag.artifactVersion, JSON.stringify(diag.perCheckVersions), JSON.stringify(diag.evidenceIds), promptText,
                at, at,
              );
            reservedOk = true;
          });
        } catch (err) {
          rollbackSlot();
          throw err;
        }

        if (!reservedOk) {
          rollbackSlot();
          throw new StewardError(409, '该返工动作已被消费或已作废，请刷新后重试');
        }

        // 紧贴 inbox.send 前的同步终检：杜绝 sendInput 内部 await liveState 期间发生暂停/收回/撤权/休眠/队列回退 TOCTOU
        const assertBeforeWrite = () => {
          this.deps.preferences.reconcile();
          const stSettings = this.deps.preferences.read();
          if (!stSettings.enabled) throw new StewardError(409, '管家已停用，已中止发送返工');
          if (this.deps.intakeQueue.getSettings().paused) {
            throw new StewardError(409, '值守队列当前已全局暂停，已中止发送返工');
          }
          if (this.deps.preferences.generation(liveMandate.projectId, 'read') !== curReadGen
            || this.deps.preferences.generation(liveMandate.projectId, 'manage') !== curAccessGen) {
            throw new StewardError(409, '项目授权已变更，已中止发送返工');
          }
          const mRow = this.db.prepare('SELECT state, epoch, revision FROM steward_mandates WHERE id = ?')
            .get(liveMandate.id) as { state?: string; epoch?: number; revision?: number } | undefined;
          if (!mRow || mRow.state !== 'tracking' || Number(mRow.epoch) !== liveMandate.epoch || Number(mRow.revision) !== liveMandate.revision) {
            throw new StewardError(409, '托管已暂停、收回或约定已更新，已中止发送返工');
          }
          const actRow = this.db.prepare('SELECT state FROM steward_actions WHERE action_key = ?').get(actionKey) as { state?: string } | undefined;
          if (!actRow || actRow.state !== 'pending') {
            throw new StewardError(409, '返工动作已被封锁取消');
          }
          const freshItem = this.deps.store.getWorkItem(guard.item.id);
          const freshStage = this.deps.store.getStageTask(guard.stage.id);
          const recheck = this.checkRuntimeGuards(liveMandate, freshItem, freshStage, true);
          if (!recheck.ok) throw new StewardError(409, recheck.detail);
          if (slotAcquired.source === 'continuation_slot') {
            const promoted = this.deps.intakeQueue.activateContinuationSlot(guard.item.id, actionKey);
            if (!promoted) throw new StewardError(409, '续办占位已被释放或取消，已中止发送返工');
          } else if (slotAcquired.queueItemId && !this.deps.intakeQueue.isQueueItemRunning(slotAcquired.queueItemId, guard.item.id)) {
            throw new StewardError(409, '队列执行槽状态已变化，已中止发送返工');
          }
        };

        let seq: number;
        try {
          seq = await this.deps.executor.sendInput(
            guard.stage,
            promptText,
            'steward',
            [],
            [],
            clientMessageId,
            undefined,
            clientMessageId,
            false,
            { midTurnSteer: false, assertBeforeWrite },
          );
        } catch (err) {
          // 核实是否已实际写入 inbox，防极端写后异常误标取消
          const written = this.deps.executor.findInputByDeliveryKeyForAttempt(guard.stage.id, guard.stage.attempts, clientMessageId);
          if (written) {
            seq = written.seq;
          } else {
            const msg = err instanceof Error ? err.message : '发送返工指令失败';
            this.deps.store.runInTransaction(() => {
              this.db.prepare("UPDATE steward_actions SET state = 'cancelled' WHERE action_key = ? AND state = 'pending'").run(actionKey);
              this.db.prepare("UPDATE steward_reworks SET state = 'cancelled', error = ?, updated_at = ? WHERE id = ? AND state = 'pending'")
                .run(msg.slice(0, 400), nowIso(), reworkId);
            });
            rollbackSlot();
            if (err instanceof StewardError) throw err;
            throw new StewardError(409, msg);
          }
        }

        const sentAt = nowIso();
        this.deps.executor.recordClientInput?.(guard.stage.id, clientMessageId, seq);
        // 严禁伪造人工介入：intervention 明确为 undefined
        this.deps.store.recordStageInput(guard.stage, seq, promptText, 'steward', undefined);
        this.deps.store.runInTransaction(() => {
          this.db.prepare("UPDATE steward_actions SET state = 'sent' WHERE action_key = ?").run(actionKey);
          this.db.prepare("UPDATE steward_reworks SET state = 'sent', input_seq = ?, updated_at = ? WHERE id = ?")
            .run(seq, sentAt, reworkId);
        });
        const updatedAttempts = this.listAttemptsForMandate(liveMandate.id, liveMandate.revision, curAccessGen, curReadGen);
        const sentRecord = updatedAttempts.find(a => a.id === reworkId)!;
        this.saveStatus({
          mandate: liveMandate, readGen: curReadGen, accessGen: curAccessGen,
          attempt: guard.stage.attempts, roundNumber: guard.roundNumber,
          artifactVersion: diag.artifactVersion, perCheckVersions: diag.perCheckVersions,
          evidenceIds: diag.evidenceIds, usedAttempts: attemptIndex, maxAttempts,
          status: 'reworking', blockedReason: undefined, remainingGaps: diag.gaps,
          attemptedActions: updatedAttempts, failureFingerprint: diag.failureFingerprint,
          recommendation: `已发出第 ${attemptIndex}/${maxAttempts} 次定向${mode === 'fix' ? '修复' : '补证'}，等待原会话完成本轮并重新核验`,
        });
        this.deps.store.recordStewardChanged('rework');

        const slot = this.deps.intakeQueue.listContinuationSlots().find(s => s.workItemId === guard.item.id);
        return {
          dispatched: true,
          rework: sentRecord,
          view: {
            mandateId: liveMandate.id,
            mandateRevision: liveMandate.revision,
            mandateEpoch: liveMandate.epoch,
            status: 'reworking',
            usedAttempts: attemptIndex,
            maxAttempts,
            canTrigger: false,
            nextMode: mode,
            remainingGaps: diag.gaps,
            attemptedActions: updatedAttempts,
            recommendation: `已发出第 ${attemptIndex}/${maxAttempts} 次定向${mode === 'fix' ? '修复' : '补证'}，等待原会话完成本轮并重新核验`,
            ...(slot ? {
              activeSlot: {
                workItemId: slot.workItemId,
                state: slot.state,
                actionKey: slot.actionKey,
                acquiredAt: slot.acquiredAt,
                ...(slot.activatedAt ? { activatedAt: slot.activatedAt } : {}),
              },
            } : {}),
            ...(diag.artifactVersion ? { artifactVersion: diag.artifactVersion } : {}),
            updatedAt: sentAt,
          },
        };
      } finally {
        this.inFlightActionKeys.delete(actionKey);
        if (slotAcquired.holdingSending) this.deps.intakeQueue.releaseSendingHold(guard.item.id);
      }
    });
  }

  /**
   * 对已结案工作的新授权修正：绝不强开原会话，先验读/派发授权（防跨项目状态泄露），再经 ST-02/ST-04 管道真实派发并关联原成果。
   */
  async followUpClosedWork(raw: unknown): Promise<{ ok: true; sourceWorkItemId: string; message: unknown }> {
    const parsed = StewardReworkFollowUpSchema.safeParse(raw);
    if (!parsed.success) throw new StewardError(400, parsed.error.issues[0]?.message ?? '请检查基于原成果的新修正请求');
    if (!this.deps.conversation) throw new StewardError(409, '当前核心未启用管家对话与派发能力');
    const p = parsed.data;
    this.deps.preferences.reconcile();
    const settings = this.deps.preferences.read();
    if (!settings.enabled) throw new StewardError(409, '管家当前已停用');
    if (settings.version !== p.version) throw new StewardError(409, '管家设置已变更，请刷新后再操作');
    const source = this.deps.store.getWorkItem(p.sourceWorkItemId);
    if (!source || source.template !== 'session' || source.parentWorkItemId) {
      throw new StewardError(404, '原会话不存在');
    }
    // 授权校验必须在暴露是否结案之前完成，避免泄露未授权项目的存在或结案状态
    if (!settings.projectIds.includes(source.projectId)) {
      throw new StewardError(403, '该项目未在管家可见范围内');
    }
    if (!settings.dispatchProjectIds?.includes(source.projectId)) {
      throw new StewardError(403, '该项目未开启管家派发授权，不能基于原成果新开修正任务');
    }
    const stage = this.deps.store.listPrimaryStageTasksByWorkItemIds([source.id]).get(source.id);
    const snap = stage && stage.attempts > 0 ? this.deps.executor.sessionSnapshotForRuntime(stage, { retain: false }) : undefined;
    const isClosed = Boolean(source.archivedAt) || source.status === 'completed' || stage?.status === 'completed' || snap?.state === 'accepted';
    if (!isClosed) {
      throw new StewardError(409, '原工作尚未结案，请在原会话或托管返工中继续处理，无须另开新会话');
    }
    const projName = this.deps.projects().find(pr => pr.id === source.projectId)?.name ?? source.projectId;
    // 避免拼接引号/括号触发 intent.ts 的 inline annotation 降级，确保直派真实入队，同时严格控制总长度 <= 5800 字
    const safeInstruction = p.instruction.trim().slice(0, 5200);
    const linkedText = `派发：${projName} 修复原工作项 ${source.id} 遗留问题，${safeInstruction}`;
    const message = await this.deps.conversation.post({
      clientMessageId: p.requestId,
      version: p.version,
      projectId: source.projectId,
      text: linkedText,
      directDispatch: true,
    });
    return { ok: true, sourceWorkItemId: source.id, message };
  }
}
