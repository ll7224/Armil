/**
 * 驾驶舱运行中引导队列与轮内插队编排（MF-01）。
 *
 * 以 SQLite（v71：`session_queued_inputs` / `session_queue_state`）为单一事实来源，
 * 在不破坏不可变 `AttemptInbox` 契约的前提下，统一支撑：
 * - 运行中排队、编辑、撤回、置顶重排与逐条顺序派发；
 * - Tier 1（Codex / Claude / Pi-RPC）原生轮内引导（native-steer）；
 * - Tier 2（Antigravity / 通用 ACP）无损打断接力（interrupt-redirect + 10s 超时回滚）；
 * - 5 大自动排空安全停顿守卫（Pause Guard）与核心重启幂等恢复。
 */
import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { AttachmentMeta } from './attachments.js';
import type { EngineCapabilities, MidTurnInputCapability } from './engines/types.js';
import type { SessionInputSkill, SessionQueuedInput, SessionQueuePausedReason } from './session.js';
import type { SkillRef } from './session-skills.js';
import type { StageTask, WorkItem } from './store.js';

export type FollowUpDeliveryMode = 'auto' | 'queue' | 'steer' | 'interrupt_redirect';

export interface FollowUpQueueSnapshot {
  queuedInputs: SessionQueuedInput[];
  queuePausedReason?: SessionQueuePausedReason;
}

export interface StoredFollowUpQueueRow {
  id: string;
  workItemId: string;
  stageId: string;
  sortOrder: number;
  text: string;
  attachments: AttachmentMeta[];
  skills: SkillRef[];
  actor: string;
  clientMessageId?: string;
  status: 'queued' | 'steering' | 'dispatched' | 'cancelled';
  dispatchMode: 'queue' | 'steer' | 'interrupt_redirect';
  pauseReason?: string;
  lastError?: string;
  dispatchedAttempt?: number;
  dispatchedSeq?: number;
  createdAt: string;
  updatedAt: string;
}

export interface FollowUpQueueStateRow {
  stageId: string;
  pausedReason?: SessionQueuePausedReason;
  redirectQueueId?: string;
  redirectStartedAt?: string;
  updatedAt: string;
}

export class FollowUpQueueError extends Error {
  constructor(
    public readonly status: number,
    message: string,
    public readonly code:
      | 'QUEUE_ITEM_NOT_FOUND'
      | 'QUEUE_ITEM_ALREADY_DISPATCHED'
      | 'MID_TURN_STEER_UNSUPPORTED'
      | 'REDIRECT_ALREADY_IN_PROGRESS'
      | 'SESSION_NOT_AVAILABLE'
      | 'INVALID_QUEUE_INPUT',
  ) {
    super(message);
    this.name = 'FollowUpQueueError';
  }
}

/** 结合引擎静态能力与 ACP 运行态探测结果，计算会话当前有效轮内引导能力。 */
export function resolveMidTurnInputCapability(
  engineCaps: Pick<EngineCapabilities, 'interrupt' | 'midTurnInput'>,
  runtime?: { supportsNativeSteer?: boolean },
): MidTurnInputCapability {
  if (runtime?.supportsNativeSteer) return 'native-steer';
  if (engineCaps.midTurnInput) return engineCaps.midTurnInput;
  return engineCaps.interrupt ? 'interrupt-redirect' : 'queue-only';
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

function toPublicSkills(skills: readonly SkillRef[]): SessionInputSkill[] | undefined {
  if (!skills.length) return undefined;
  return skills.map(s => ({
    name: s.name,
    ...(s.displayName ? { displayName: s.displayName } : {}),
    ...(s.scope ? { scope: s.scope } : {}),
  }));
}

function rowToStored(raw: Record<string, unknown>): StoredFollowUpQueueRow {
  return {
    id: String(raw.id),
    workItemId: String(raw.work_item_id),
    stageId: String(raw.stage_id),
    sortOrder: Number(raw.sort_order),
    text: String(raw.text ?? ''),
    attachments: parseJsonArray<AttachmentMeta>(raw.attachments_json),
    skills: parseJsonArray<SkillRef>(raw.skills_json),
    actor: String(raw.actor ?? 'admin'),
    ...(typeof raw.client_message_id === 'string' && raw.client_message_id ? { clientMessageId: raw.client_message_id } : {}),
    status: raw.status as StoredFollowUpQueueRow['status'],
    dispatchMode: raw.dispatch_mode as StoredFollowUpQueueRow['dispatchMode'],
    ...(typeof raw.pause_reason === 'string' && raw.pause_reason ? { pauseReason: raw.pause_reason } : {}),
    ...(typeof raw.last_error === 'string' && raw.last_error ? { lastError: raw.last_error } : {}),
    ...(typeof raw.dispatched_attempt === 'number' ? { dispatchedAttempt: raw.dispatched_attempt } : {}),
    ...(typeof raw.dispatched_seq === 'number' ? { dispatchedSeq: raw.dispatched_seq } : {}),
    createdAt: String(raw.created_at),
    updatedAt: String(raw.updated_at),
  };
}

export function toPublicQueuedInput(row: StoredFollowUpQueueRow): SessionQueuedInput {
  const skills = toPublicSkills(row.skills);
  return {
    id: row.id,
    sortOrder: row.sortOrder,
    text: row.text,
    at: row.createdAt,
    ...(row.actor && row.actor !== 'admin' ? { actor: row.actor } : {}),
    ...(row.attachments.length ? { attachments: row.attachments } : {}),
    ...(skills?.length ? { skills } : {}),
    ...(row.clientMessageId ? { clientMessageId: row.clientMessageId } : {}),
    status: row.status === 'steering' ? 'steering' : 'queued',
    dispatchMode: row.dispatchMode,
    ...(row.lastError ? { lastError: row.lastError } : {}),
  };
}

export class SessionFollowUpQueueStore {
  constructor(private readonly db: DatabaseSync) {}

  listActiveRows(stageId: string): StoredFollowUpQueueRow[] {
    const rows = this.db.prepare(`
      SELECT * FROM session_queued_inputs
      WHERE stage_id = ? AND status IN ('queued', 'steering')
      ORDER BY sort_order ASC, created_at ASC
    `).all(stageId) as Array<Record<string, unknown>>;
    return rows.map(rowToStored);
  }

  listActive(stageId: string): SessionQueuedInput[] {
    return this.listActiveRows(stageId).map(toPublicQueuedInput);
  }

  hasActiveItems(stageId: string): boolean {
    const row = this.db.prepare(`
      SELECT 1 AS ok FROM session_queued_inputs
      WHERE stage_id = ? AND status IN ('queued', 'steering')
      LIMIT 1
    `).get(stageId) as { ok?: number } | undefined;
    return Boolean(row?.ok);
  }

  getRow(stageId: string, queueId: string): StoredFollowUpQueueRow | undefined {
    const row = this.db.prepare(`
      SELECT * FROM session_queued_inputs
      WHERE stage_id = ? AND id = ?
    `).get(stageId, queueId) as Record<string, unknown> | undefined;
    return row ? rowToStored(row) : undefined;
  }

  findByClientMessageId(stageId: string, clientMessageId: string): StoredFollowUpQueueRow | undefined {
    if (!clientMessageId) return undefined;
    const row = this.db.prepare(`
      SELECT * FROM session_queued_inputs
      WHERE stage_id = ? AND client_message_id = ? AND status != 'cancelled'
      LIMIT 1
    `).get(stageId, clientMessageId) as Record<string, unknown> | undefined;
    return row ? rowToStored(row) : undefined;
  }

  getState(stageId: string): FollowUpQueueStateRow | undefined {
    const row = this.db.prepare(`
      SELECT * FROM session_queue_state WHERE stage_id = ?
    `).get(stageId) as Record<string, unknown> | undefined;
    if (!row) return undefined;
    return {
      stageId: String(row.stage_id),
      ...(typeof row.paused_reason === 'string' && row.paused_reason ? { pausedReason: row.paused_reason as SessionQueuePausedReason } : {}),
      ...(typeof row.redirect_queue_id === 'string' && row.redirect_queue_id ? { redirectQueueId: row.redirect_queue_id } : {}),
      ...(typeof row.redirect_started_at === 'string' && row.redirect_started_at ? { redirectStartedAt: row.redirect_started_at } : {}),
      updatedAt: String(row.updated_at),
    };
  }

  snapshot(stageId: string): FollowUpQueueSnapshot {
    const queuedInputs = this.listActive(stageId);
    const state = this.getState(stageId);
    return {
      queuedInputs,
      ...(queuedInputs.length > 0 && state?.pausedReason ? { queuePausedReason: state.pausedReason } : {}),
    };
  }

  enqueue(input: {
    workItemId: string;
    stageId: string;
    text: string;
    attachments?: AttachmentMeta[];
    skills?: SkillRef[];
    actor: string;
    clientMessageId?: string;
    status?: 'queued' | 'steering';
    dispatchMode?: 'queue' | 'steer' | 'interrupt_redirect';
    moveToTop?: boolean;
  }): { row: StoredFollowUpQueueRow; deduplicated: boolean } {
    if (input.clientMessageId) {
      const existing = this.findByClientMessageId(input.stageId, input.clientMessageId);
      if (existing) return { row: existing, deduplicated: true };
    }
    const now = new Date().toISOString();
    const id = randomUUID();
    const orderRow = this.db.prepare(`
      SELECT MIN(sort_order) AS min_order, MAX(sort_order) AS max_order
      FROM session_queued_inputs
      WHERE stage_id = ? AND status IN ('queued', 'steering')
    `).get(input.stageId) as { min_order?: number | null; max_order?: number | null } | undefined;
    const sortOrder = input.moveToTop
      ? (typeof orderRow?.min_order === 'number' ? orderRow.min_order - 100 : 100)
      : (typeof orderRow?.max_order === 'number' ? orderRow.max_order + 100 : 100);
    const attachments = input.attachments ?? [];
    const skills = input.skills ?? [];
    this.db.prepare(`
      INSERT INTO session_queued_inputs (
        id, work_item_id, stage_id, sort_order, text, attachments_json, skills_json,
        actor, client_message_id, status, dispatch_mode, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      id,
      input.workItemId,
      input.stageId,
      sortOrder,
      input.text,
      attachments.length ? JSON.stringify(attachments) : null,
      skills.length ? JSON.stringify(skills) : null,
      input.actor,
      input.clientMessageId ?? null,
      input.status ?? 'queued',
      input.dispatchMode ?? 'queue',
      now,
      now,
    );
    return { row: this.getRow(input.stageId, id)!, deduplicated: false };
  }

  update(
    stageId: string,
    queueId: string,
    patch: { text?: string; attachments?: AttachmentMeta[]; skills?: SkillRef[]; moveToTop?: boolean },
    beforeWrite?: (stageId: string) => void,
  ): StoredFollowUpQueueRow {
    const existing = this.getRow(stageId, queueId);
    if (!existing) throw new FollowUpQueueError(404, '排队消息不存在', 'QUEUE_ITEM_NOT_FOUND');
    if (existing.status !== 'queued') {
      throw new FollowUpQueueError(409, '该消息已在发送或已送达，无法编辑', 'QUEUE_ITEM_ALREADY_DISPATCHED');
    }
    const nextText = patch.text !== undefined ? patch.text : existing.text;
    const nextAttachments = patch.attachments !== undefined ? patch.attachments : existing.attachments;
    const nextSkills = patch.skills !== undefined ? patch.skills : existing.skills;
    if (!nextText.trim() && nextAttachments.length === 0) {
      throw new FollowUpQueueError(400, '请输入内容或附上文件', 'INVALID_QUEUE_INPUT');
    }
    beforeWrite?.(stageId);
    let nextOrder = existing.sortOrder;
    if (patch.moveToTop) {
      const minRow = this.db.prepare(`
        SELECT MIN(sort_order) AS min_order FROM session_queued_inputs
        WHERE stage_id = ? AND status IN ('queued', 'steering')
      `).get(stageId) as { min_order?: number | null } | undefined;
      if (typeof minRow?.min_order === 'number' && minRow.min_order <= existing.sortOrder) {
        nextOrder = minRow.min_order - 100;
      }
    }
    const now = new Date().toISOString();
    this.db.prepare(`
      UPDATE session_queued_inputs
      SET text = ?, attachments_json = ?, skills_json = ?, sort_order = ?, last_error = NULL, updated_at = ?
      WHERE stage_id = ? AND id = ? AND status = 'queued'
    `).run(
      nextText,
      nextAttachments.length ? JSON.stringify(nextAttachments) : null,
      nextSkills.length ? JSON.stringify(nextSkills) : null,
      nextOrder,
      now,
      stageId,
      queueId,
    );
    return this.getRow(stageId, queueId)!;
  }

  cancel(stageId: string, queueId: string, beforeWrite?: (stageId: string) => void): StoredFollowUpQueueRow {
    const existing = this.getRow(stageId, queueId);
    if (!existing) throw new FollowUpQueueError(404, '排队消息不存在', 'QUEUE_ITEM_NOT_FOUND');
    if (existing.status !== 'queued') {
      throw new FollowUpQueueError(409, '该消息已在发送或已送达，无法撤回', 'QUEUE_ITEM_ALREADY_DISPATCHED');
    }
    beforeWrite?.(stageId);
    const now = new Date().toISOString();
    const res = this.db.prepare(`
      UPDATE session_queued_inputs
      SET status = 'cancelled', updated_at = ?
      WHERE stage_id = ? AND id = ? AND status = 'queued'
    `).run(now, stageId, queueId);
    if (res.changes === 0) {
      throw new FollowUpQueueError(409, '该消息已在发送或已送达，无法撤回', 'QUEUE_ITEM_ALREADY_DISPATCHED');
    }
    if (!this.hasActiveItems(stageId)) {
      this.setPaused(stageId, null);
    }
    return this.getRow(stageId, queueId)!;
  }

  markSteering(
    stageId: string,
    queueId: string,
    mode: 'steer' | 'interrupt_redirect',
    moveToTop: boolean,
  ): StoredFollowUpQueueRow {
    const existing = this.getRow(stageId, queueId);
    if (!existing) throw new FollowUpQueueError(404, '排队消息不存在', 'QUEUE_ITEM_NOT_FOUND');
    if (existing.status !== 'queued') {
      throw new FollowUpQueueError(409, '该消息已在发送或已送达', 'QUEUE_ITEM_ALREADY_DISPATCHED');
    }
    let nextOrder = existing.sortOrder;
    if (moveToTop) {
      const minRow = this.db.prepare(`
        SELECT MIN(sort_order) AS min_order FROM session_queued_inputs
        WHERE stage_id = ? AND status IN ('queued', 'steering')
      `).get(stageId) as { min_order?: number | null } | undefined;
      if (typeof minRow?.min_order === 'number' && minRow.min_order <= existing.sortOrder) {
        nextOrder = minRow.min_order - 100;
      }
    }
    const now = new Date().toISOString();
    this.db.prepare(`
      UPDATE session_queued_inputs
      SET status = 'steering', dispatch_mode = ?, sort_order = ?, last_error = NULL, updated_at = ?
      WHERE stage_id = ? AND id = ? AND status = 'queued'
    `).run(mode, nextOrder, now, stageId, queueId);
    return this.getRow(stageId, queueId)!;
  }

  markDispatched(stageId: string, queueId: string, attempt: number, seq: number): void {
    const now = new Date().toISOString();
    this.db.prepare(`
      UPDATE session_queued_inputs
      SET status = 'dispatched', dispatched_attempt = ?, dispatched_seq = ?, last_error = NULL, updated_at = ?
      WHERE stage_id = ? AND id = ?
    `).run(attempt, seq, now, stageId, queueId);
    if (!this.hasActiveItems(stageId)) {
      this.setPaused(stageId, null);
    }
  }

  rollbackSteering(stageId: string, queueId: string, errorMessage?: string): StoredFollowUpQueueRow | undefined {
    const now = new Date().toISOString();
    this.db.prepare(`
      UPDATE session_queued_inputs
      SET status = 'queued', dispatch_mode = 'queue', last_error = ?, updated_at = ?
      WHERE stage_id = ? AND id = ? AND status = 'steering'
    `).run(errorMessage ?? null, now, stageId, queueId);
    return this.getRow(stageId, queueId);
  }

  setPaused(stageId: string, reason: SessionQueuePausedReason | null): void {
    const now = new Date().toISOString();
    const existing = this.getState(stageId);
    if (!existing) {
      if (reason === null) return;
      this.db.prepare(`
        INSERT INTO session_queue_state (stage_id, paused_reason, redirect_queue_id, redirect_started_at, updated_at)
        VALUES (?, ?, NULL, NULL, ?)
      `).run(stageId, reason, now);
      return;
    }
    this.db.prepare(`
      UPDATE session_queue_state SET paused_reason = ?, updated_at = ? WHERE stage_id = ?
    `).run(reason, now, stageId);
  }

  setRedirect(stageId: string, queueId: string | null, startedAt?: string): void {
    const now = new Date().toISOString();
    const existing = this.getState(stageId);
    if (!existing) {
      if (queueId === null) return;
      this.db.prepare(`
        INSERT INTO session_queue_state (stage_id, paused_reason, redirect_queue_id, redirect_started_at, updated_at)
        VALUES (?, NULL, ?, ?, ?)
      `).run(stageId, queueId, startedAt ?? now, now);
      return;
    }
    this.db.prepare(`
      UPDATE session_queue_state
      SET redirect_queue_id = ?, redirect_started_at = ?, updated_at = ?
      WHERE stage_id = ?
    `).run(queueId, queueId ? (startedAt ?? now) : null, now, stageId);
  }

  listPendingRedirects(): FollowUpQueueStateRow[] {
    const rows = this.db.prepare(`
      SELECT * FROM session_queue_state WHERE redirect_queue_id IS NOT NULL
    `).all() as Array<Record<string, unknown>>;
    return rows.map(row => ({
      stageId: String(row.stage_id),
      ...(typeof row.paused_reason === 'string' && row.paused_reason ? { pausedReason: row.paused_reason as SessionQueuePausedReason } : {}),
      ...(typeof row.redirect_queue_id === 'string' && row.redirect_queue_id ? { redirectQueueId: row.redirect_queue_id } : {}),
      ...(typeof row.redirect_started_at === 'string' && row.redirect_started_at ? { redirectStartedAt: row.redirect_started_at } : {}),
      updatedAt: String(row.updated_at),
    }));
  }

  clearStage(stageId: string): void {
    const now = new Date().toISOString();
    this.db.prepare(`
      UPDATE session_queued_inputs
      SET status = 'cancelled', updated_at = ?
      WHERE stage_id = ? AND status IN ('queued', 'steering')
    `).run(now, stageId);
    this.db.prepare(`DELETE FROM session_queue_state WHERE stage_id = ?`).run(stageId);
  }
}

export interface FollowUpSessionViewLike {
  state: string;
  rounds: Array<{ state: string; error?: { kind: string } }>;
  approvals: Array<{ status: string }>;
  pendingSwitch?: unknown;
  collaboration?: { pendingApprovals?: unknown[] };
}

export interface FollowUpDispatchOptions {
  midTurnSteer?: boolean;
  injectionKind?: 'native-steer' | 'interrupt-redirect';
  deliveryKey?: string;
}

export interface FollowUpCoordinatorDeps {
  beforeManualChange?: (stageId: string) => void;
  db: DatabaseSync;
  withStageInputLock: <T>(stageId: string, fn: () => Promise<T>) => Promise<T>;
  getStageAndItem: (stageId: string) => { stage: StageTask; item: WorkItem } | undefined;
  getSessionView: (item: WorkItem, stage: StageTask) => FollowUpSessionViewLike;
  getMidTurnCapability: (item: WorkItem, stage: StageTask) => MidTurnInputCapability;
  isStageLiveAvailable: (stage: StageTask) => Promise<boolean>;
  dispatchInput: (
    item: WorkItem,
    stage: StageTask,
    payload: {
      text: string;
      actor: string;
      attachments: AttachmentMeta[];
      skills: SkillRef[];
      clientMessageId?: string;
    },
    options: FollowUpDispatchOptions,
  ) => Promise<number>;
  interruptStage: (stage: StageTask, actor: string) => Promise<number>;
  notifyChange: (stageId: string) => void;
  isWaitingForDelegations?: (workItemId: string) => boolean;
  redirectTimeoutMs?: number;
}

const DEFAULT_REDIRECT_TIMEOUT_MS = 10_000;

export class SessionFollowUpCoordinator {
  readonly store: SessionFollowUpQueueStore;
  private readonly redirectTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly redirectTimeoutMs: number;
  private disposed = false;

  constructor(private readonly deps: FollowUpCoordinatorDeps) {
    this.store = new SessionFollowUpQueueStore(deps.db);
    this.redirectTimeoutMs = Math.max(100, deps.redirectTimeoutMs ?? DEFAULT_REDIRECT_TIMEOUT_MS);
    this.recoverRedirectsOnStartup();
  }

  snapshot(stageId: string): FollowUpQueueSnapshot {
    return this.store.snapshot(stageId);
  }

  hasActiveItems(stageId: string): boolean {
    return this.store.hasActiveItems(stageId);
  }

  dispose(): void {
    this.disposed = true;
    for (const timer of this.redirectTimers.values()) clearTimeout(timer);
    this.redirectTimers.clear();
  }

  private clearRedirectTimer(stageId: string): void {
    const existing = this.redirectTimers.get(stageId);
    if (existing) {
      clearTimeout(existing);
      this.redirectTimers.delete(stageId);
    }
  }

  private armRedirectWatchdog(stageId: string, queueId: string, remainingMs = this.redirectTimeoutMs): void {
    this.clearRedirectTimer(stageId);
    if (this.disposed) return;
    const timer = setTimeout(() => {
      this.redirectTimers.delete(stageId);
      void this.handleRedirectTimeout(stageId, queueId).catch(() => {});
    }, Math.max(20, remainingMs));
    timer.unref?.();
    this.redirectTimers.set(stageId, timer);
  }

  private recoverRedirectsOnStartup(): void {
    const now = Date.now();
    for (const state of this.store.listPendingRedirects()) {
      if (!state.redirectQueueId) continue;
      const startedMs = state.redirectStartedAt ? Date.parse(state.redirectStartedAt) : 0;
      const elapsed = Number.isFinite(startedMs) && startedMs > 0 ? now - startedMs : this.redirectTimeoutMs;
      const remaining = this.redirectTimeoutMs - elapsed;
      if (remaining <= 0) {
        this.store.rollbackSteering(
          state.stageId,
          state.redirectQueueId,
          '核心重启前打断接力未完成，消息已保留在队列中',
        );
        this.store.setRedirect(state.stageId, null);
      } else {
        this.armRedirectWatchdog(state.stageId, state.redirectQueueId, remaining);
      }
    }
  }

  private async handleRedirectTimeout(stageId: string, queueId: string): Promise<void> {
    if (this.disposed) return;
    await this.deps.withStageInputLock(stageId, async () => {
      const state = this.store.getState(stageId);
      if (!state || state.redirectQueueId !== queueId) return;
      const ctx = this.deps.getStageAndItem(stageId);
      if (ctx) {
        const view = this.deps.getSessionView(ctx.item, ctx.stage);
        if (view.state !== 'running') {
          // 在超时触发瞬间其实已经收尾，直接尝试完成接力派发
          await this.drainLocked(stageId);
          return;
        }
      }
      this.store.rollbackSteering(
        stageId,
        queueId,
        '当前 Agent 尚未响应打断请求，消息已保留在队列中，可重试或等待本轮结束',
      );
      this.store.setRedirect(stageId, null);
      this.deps.notifyChange(stageId);
    });
  }

  /**
   * 统一处理 POST /stages/:id/input（带可选 deliveryMode）：
   * - 返回 `{ queued }` 表示已进入上方引导队列或正在打断接力；
   * - 返回 `{ seq }` 表示已直接写入执行通道。
   */
  async submitInput(
    stageId: string,
    payload: {
      text: string;
      actor: string;
      attachments: AttachmentMeta[];
      skills: SkillRef[];
      clientMessageId?: string;
      deliveryMode: FollowUpDeliveryMode;
    },
  ): Promise<{ seq?: number; queued?: SessionQueuedInput; deliveryMode: FollowUpDeliveryMode }> {
    return this.deps.withStageInputLock(stageId, () => this.submitInputLocked(stageId, payload));
  }

  /** 调用方已持有 withStageInputLock(stageId) 时的无重入死锁版本 */
  async submitInputLocked(
    stageId: string,
    payload: {
      text: string;
      actor: string;
      attachments: AttachmentMeta[];
      skills: SkillRef[];
      clientMessageId?: string;
      deliveryMode: FollowUpDeliveryMode;
    },
  ): Promise<{ seq?: number; queued?: SessionQueuedInput; deliveryMode: FollowUpDeliveryMode }> {
      const ctx = this.deps.getStageAndItem(stageId);
      if (!ctx) throw new FollowUpQueueError(404, '阶段不存在', 'SESSION_NOT_AVAILABLE');
      const { stage, item } = ctx;

      if (payload.clientMessageId) {
        const existing = this.store.findByClientMessageId(stageId, payload.clientMessageId);
        if (existing) {
          if (existing.status === 'dispatched' && existing.dispatchedSeq !== undefined) {
            return { seq: existing.dispatchedSeq, deliveryMode: existing.dispatchMode };
          }
          return { queued: toPublicQueuedInput(existing), deliveryMode: existing.dispatchMode };
        }
      }

      const view = this.deps.getSessionView(item, stage);
      const isRunning = view.state === 'running';
      const hasQueue = this.store.hasActiveItems(stageId);
      const queueState = this.store.getState(stageId);
      const cap = this.deps.getMidTurnCapability(item, stage);

      // 1. 显式排队：运行中或队列非空/已暂停时入队；空闲且无积压时直接作为正常新一轮下发
      if (payload.deliveryMode === 'queue') {
        this.deps.beforeManualChange?.(stageId);
        if (!isRunning && !hasQueue && !queueState?.pausedReason && !this.hasBlockingPauseGuard(item, view)) {
          const seq = await this.deps.dispatchInput(item, stage, payload, { midTurnSteer: false });
          return { seq, deliveryMode: 'queue' };
        }
        const { row } = this.store.enqueue({
          workItemId: item.id,
          stageId,
          text: payload.text,
          attachments: payload.attachments,
          skills: payload.skills,
          actor: payload.actor,
          clientMessageId: payload.clientMessageId,
          status: 'queued',
          dispatchMode: 'queue',
        });
        this.deps.notifyChange(stageId);
        return { queued: toPublicQueuedInput(row), deliveryMode: 'queue' };
      }

      // 2. 显式立即引导 / 打断并引导
      if (payload.deliveryMode === 'steer' || payload.deliveryMode === 'interrupt_redirect') {
        if (cap === 'queue-only') {
          throw new FollowUpQueueError(
            409,
            '当前 Agent 不支持运行中插队引导，仅支持排队等待本轮结束',
            'MID_TURN_STEER_UNSUPPORTED',
          );
        }
        this.deps.beforeManualChange?.(stageId);
        if (!isRunning) {
          // 竞态平滑降级：请求进锁时本轮刚好已结束，直接作为新一轮下发
          const seq = await this.deps.dispatchInput(item, stage, payload, {
            midTurnSteer: false,
            ...(cap === 'interrupt-redirect' ? { injectionKind: 'interrupt-redirect' as const } : {}),
          });
          return { seq, deliveryMode: payload.deliveryMode };
        }
        if (cap === 'native-steer') {
          const seq = await this.deps.dispatchInput(item, stage, payload, {
            midTurnSteer: true,
            injectionKind: 'native-steer',
          });
          return { seq, deliveryMode: 'steer' };
        }
        // Tier 2: interrupt-redirect
        if (queueState?.redirectQueueId) {
          throw new FollowUpQueueError(409, '已有另一条引导正在等待中止并接力，请稍候', 'REDIRECT_ALREADY_IN_PROGRESS');
        }
        const { row } = this.store.enqueue({
          workItemId: item.id,
          stageId,
          text: payload.text,
          attachments: payload.attachments,
          skills: payload.skills,
          actor: payload.actor,
          clientMessageId: payload.clientMessageId,
          status: 'steering',
          dispatchMode: 'interrupt_redirect',
          moveToTop: true,
        });
        await this.startTier2RedirectLocked(stage, row.id, payload.actor);
        return { queued: toPublicQueuedInput(this.store.getRow(stageId, row.id)!), deliveryMode: 'interrupt_redirect' };
      }

      // 3. deliveryMode === 'auto'（旧客户端向后兼容）
      const seq = await this.deps.dispatchInput(item, stage, payload, {
        midTurnSteer: isRunning && cap === 'native-steer',
        ...(isRunning && cap === 'native-steer' ? { injectionKind: 'native-steer' as const } : {}),
      });
      return { seq, deliveryMode: 'auto' };
  }

  async updateItem(
    stageId: string,
    queueId: string,
    patch: { text?: string; attachments?: AttachmentMeta[]; skills?: SkillRef[]; moveToTop?: boolean },
  ): Promise<SessionQueuedInput> {
    return this.deps.withStageInputLock(stageId, async () => {
      const updated = this.store.update(stageId, queueId, patch, this.deps.beforeManualChange);
      this.deps.notifyChange(stageId);
      return toPublicQueuedInput(updated);
    });
  }

  async cancelItem(stageId: string, queueId: string): Promise<void> {
    await this.deps.withStageInputLock(stageId, async () => {
      this.store.cancel(stageId, queueId, this.deps.beforeManualChange);
      this.deps.notifyChange(stageId);
    });
  }

  async steerItem(
    stageId: string,
    queueId: string,
    actor: string,
  ): Promise<{ status: 'dispatched' | 'steering'; seq?: number; queued?: SessionQueuedInput }> {
    return this.deps.withStageInputLock(stageId, async () => {
      const ctx = this.deps.getStageAndItem(stageId);
      if (!ctx) throw new FollowUpQueueError(404, '阶段不存在', 'SESSION_NOT_AVAILABLE');
      const { stage, item } = ctx;
      const existing = this.store.getRow(stageId, queueId);
      if (!existing) throw new FollowUpQueueError(404, '排队消息不存在', 'QUEUE_ITEM_NOT_FOUND');
      if (existing.status !== 'queued') {
        throw new FollowUpQueueError(409, '该消息已在发送或已送达', 'QUEUE_ITEM_ALREADY_DISPATCHED');
      }

      const cap = this.deps.getMidTurnCapability(item, stage);
      if (cap === 'queue-only') {
        throw new FollowUpQueueError(
          409,
          '当前 Agent 不支持运行中插队引导，仅支持排队等待本轮结束',
          'MID_TURN_STEER_UNSUPPORTED',
        );
      }

      const view = this.deps.getSessionView(item, stage);
      const isRunning = view.state === 'running';

      this.deps.beforeManualChange?.(stageId);
      // 竞态平滑降级：点击立即引导时当前轮刚好已经结束，直接作为新一轮发送
      if (!isRunning) {
        if (this.hasPendingApprovals(view)) {
          this.store.setPaused(stageId, 'approval');
          this.deps.notifyChange(stageId);
          throw new FollowUpQueueError(409, '请先处理上方待审批或提问卡片', 'SESSION_NOT_AVAILABLE');
        }
        const steeringRow = this.store.markSteering(stageId, queueId, 'steer', true);
        try {
          const seq = await this.deps.dispatchInput(
            item,
            stage,
            {
              text: steeringRow.text,
              actor: steeringRow.actor || actor,
              attachments: steeringRow.attachments,
              skills: steeringRow.skills,
              clientMessageId: steeringRow.clientMessageId,
            },
            {
              midTurnSteer: false,
              deliveryKey: `followup:${steeringRow.id}`,
              ...(cap === 'interrupt-redirect' ? { injectionKind: 'interrupt-redirect' as const } : {}),
            },
          );
          this.store.markDispatched(stageId, steeringRow.id, stage.attempts, seq);
          this.store.setPaused(stageId, null);
          this.deps.notifyChange(stageId);
          return { status: 'dispatched', seq };
        } catch (error) {
          this.store.rollbackSteering(stageId, steeringRow.id, (error as Error).message);
          this.deps.notifyChange(stageId);
          throw error;
        }
      }

      // Tier 1: 原生轮内注入
      if (cap === 'native-steer') {
        const steeringRow = this.store.markSteering(stageId, queueId, 'steer', false);
        try {
          const seq = await this.deps.dispatchInput(
            item,
            stage,
            {
              text: steeringRow.text,
              actor: steeringRow.actor || actor,
              attachments: steeringRow.attachments,
              skills: steeringRow.skills,
              clientMessageId: steeringRow.clientMessageId,
            },
            {
              midTurnSteer: true,
              injectionKind: 'native-steer',
              deliveryKey: `followup:${steeringRow.id}`,
            },
          );
          this.store.markDispatched(stageId, steeringRow.id, stage.attempts, seq);
          this.deps.notifyChange(stageId);
          return { status: 'dispatched', seq };
        } catch (error) {
          this.store.rollbackSteering(stageId, steeringRow.id, (error as Error).message);
          this.deps.notifyChange(stageId);
          throw error;
        }
      }

      // Tier 2: 无损打断并接力
      const queueState = this.store.getState(stageId);
      if (queueState?.redirectQueueId && queueState.redirectQueueId !== queueId) {
        throw new FollowUpQueueError(409, '已有另一条引导正在等待中止并接力，请稍候', 'REDIRECT_ALREADY_IN_PROGRESS');
      }
      const steeringRow = this.store.markSteering(stageId, queueId, 'interrupt_redirect', true);
      await this.startTier2RedirectLocked(stage, steeringRow.id, actor);
      return {
        status: 'steering',
        queued: toPublicQueuedInput(this.store.getRow(stageId, steeringRow.id)!),
      };
    });
  }

  private async startTier2RedirectLocked(stage: StageTask, queueId: string, actor: string): Promise<void> {
    const nowIso = new Date().toISOString();
    this.store.setPaused(stage.id, null);
    this.store.setRedirect(stage.id, queueId, nowIso);
    try {
      await this.deps.interruptStage(stage, actor);
    } catch (error) {
      this.store.rollbackSteering(stage.id, queueId, (error as Error).message);
      this.store.setRedirect(stage.id, null);
      this.deps.notifyChange(stage.id);
      throw error;
    }
    this.armRedirectWatchdog(stage.id, queueId);
    this.deps.notifyChange(stage.id);
  }

  async resumeQueue(stageId: string): Promise<{ resumed: boolean; dispatchedSeq?: number }> {
    return this.deps.withStageInputLock(stageId, async () => {
      const ctx = this.deps.getStageAndItem(stageId);
      if (!ctx) return { resumed: false };
      const view = this.deps.getSessionView(ctx.item, ctx.stage);
      if (this.hasPendingApprovals(view)) {
        this.store.setPaused(stageId, 'approval');
        this.deps.notifyChange(stageId);
        throw new FollowUpQueueError(409, '请先处理上方待审批或提问卡片', 'SESSION_NOT_AVAILABLE');
      }
      this.deps.beforeManualChange?.(stageId);
      this.store.setPaused(stageId, null);
      this.deps.notifyChange(stageId);
      const dispatchedSeq = await this.drainLocked(stageId, { ignoreLastRoundGuards: true });
      return { resumed: true, ...(dispatchedSeq !== undefined ? { dispatchedSeq } : {}) };
    });
  }

  async onManualInterrupt(stageId: string): Promise<void> {
    if (!this.store.hasActiveItems(stageId)) return;
    await this.deps.withStageInputLock(stageId, async () => {
      const state = this.store.getState(stageId);
      if (state?.redirectQueueId) {
        // 用户手动再次点停止：取消进行中的打断接力并暂停队列
        this.clearRedirectTimer(stageId);
        this.store.rollbackSteering(stageId, state.redirectQueueId);
        this.store.setRedirect(stageId, null);
      }
      if (this.store.hasActiveItems(stageId)) {
        this.store.setPaused(stageId, 'interrupted');
        this.deps.notifyChange(stageId);
      }
    });
  }

  async onRoundSettled(stageId: string): Promise<void> {
    if (this.disposed || !this.store.hasActiveItems(stageId)) return;
    await this.deps.withStageInputLock(stageId, async () => {
      await this.drainLocked(stageId);
    });
  }

  private hasPendingApprovals(view: FollowUpSessionViewLike): boolean {
    return view.approvals.some(a => a.status === 'pending')
      || Boolean(view.collaboration?.pendingApprovals?.length);
  }

  private hasBlockingPauseGuard(item: WorkItem, view: FollowUpSessionViewLike): SessionQueuePausedReason | undefined {
    if (this.hasPendingApprovals(view)) return 'approval';
    if (view.pendingSwitch) return 'switch_pending';
    const lastRound = view.rounds.at(-1);
    if (lastRound?.error && lastRound.error.kind !== 'user_cancelled') return 'error';
    if (lastRound?.state === 'interrupted') return 'interrupted';
    if (item.archivedAt || view.state === 'accepted' || view.state === 'elsewhere') return 'manual';
    return undefined;
  }

  private async drainLocked(
    stageId: string,
    options: { ignoreLastRoundGuards?: boolean } = {},
  ): Promise<number | undefined> {
    if (!this.store.hasActiveItems(stageId)) return undefined;
    const ctx = this.deps.getStageAndItem(stageId);
    if (!ctx) return undefined;
    const { stage, item } = ctx;
    if (item.archivedAt) return undefined;
    const view = this.deps.getSessionView(item, stage);
    if (view.state === 'running' || view.state === 'accepted' || view.state === 'elsewhere') {
      return undefined;
    }

    const state = this.store.getState(stageId);

    // 1. 优先收口 Tier 2 无损打断接力
    if (state?.redirectQueueId) {
      const target = this.store.getRow(stageId, state.redirectQueueId);
      this.clearRedirectTimer(stageId);
      this.store.setRedirect(stageId, null);
      if (!target || target.status !== 'steering') {
        this.deps.notifyChange(stageId);
        return undefined;
      }
      if (this.hasPendingApprovals(view)) {
        this.store.rollbackSteering(stageId, target.id);
        this.store.setPaused(stageId, 'approval');
        this.deps.notifyChange(stageId);
        return undefined;
      }
      if (!(await this.deps.isStageLiveAvailable(stage))) {
        this.store.rollbackSteering(stageId, target.id, '会话进程已不可用，消息保留在队列中');
        this.store.setPaused(stageId, 'error');
        this.deps.notifyChange(stageId);
        return undefined;
      }
      try {
        const seq = await this.deps.dispatchInput(
          item,
          stage,
          {
            text: target.text,
            actor: target.actor,
            attachments: target.attachments,
            skills: target.skills,
            clientMessageId: target.clientMessageId,
          },
          {
            midTurnSteer: false,
            injectionKind: 'interrupt-redirect',
            deliveryKey: `followup:${target.id}`,
          },
        );
        this.store.markDispatched(stageId, target.id, stage.attempts, seq);
        this.deps.notifyChange(stageId);
        return seq;
      } catch (error) {
        this.store.rollbackSteering(stageId, target.id, (error as Error).message);
        this.store.setPaused(stageId, 'error');
        this.deps.notifyChange(stageId);
        return undefined;
      }
    }

    // 2. 常规轮次结束自动排空：先过 5 大 Pause Guard
    if (this.hasPendingApprovals(view)) {
      if (state?.pausedReason !== 'approval') {
        this.store.setPaused(stageId, 'approval');
        this.deps.notifyChange(stageId);
      }
      return undefined;
    }
    if (view.pendingSwitch) {
      if (state?.pausedReason !== 'switch_pending') {
        this.store.setPaused(stageId, 'switch_pending');
        this.deps.notifyChange(stageId);
      }
      return undefined;
    }
    if (!options.ignoreLastRoundGuards) {
      const lastRound = view.rounds.at(-1);
      if (lastRound?.error && lastRound.error.kind !== 'user_cancelled') {
        if (state?.pausedReason !== 'error') {
          this.store.setPaused(stageId, 'error');
          this.deps.notifyChange(stageId);
        }
        return undefined;
      }
      if (lastRound?.state === 'interrupted') {
        if (state?.pausedReason !== 'interrupted') {
          this.store.setPaused(stageId, 'interrupted');
          this.deps.notifyChange(stageId);
        }
        return undefined;
      }
      if (state?.pausedReason) {
        if (state.pausedReason === 'approval') {
          // 审批已全部处理完：自动解除 approval 暂停
          this.store.setPaused(stageId, null);
        } else {
          return undefined;
        }
      }
    }

    // 协作父会话仍在等待活跃子任务回传屏障时不抢跑
    if (this.deps.isWaitingForDelegations?.(item.id)) {
      return undefined;
    }

    if (!(await this.deps.isStageLiveAvailable(stage))) {
      return undefined;
    }

    const head = this.store.listActiveRows(stageId).find(row => row.status === 'queued');
    if (!head) return undefined;

    try {
      const seq = await this.deps.dispatchInput(
        item,
        stage,
        {
          text: head.text,
          actor: head.actor,
          attachments: head.attachments,
          skills: head.skills,
          clientMessageId: head.clientMessageId,
        },
        {
          midTurnSteer: false,
          deliveryKey: `followup:${head.id}`,
        },
      );
      this.store.markDispatched(stageId, head.id, stage.attempts, seq);
      this.deps.notifyChange(stageId);
      return seq;
    } catch (error) {
      this.store.setPaused(stageId, 'error');
      this.deps.notifyChange(stageId);
      return undefined;
    }
  }
}
