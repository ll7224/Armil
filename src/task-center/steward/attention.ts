/**
 * ST-11：安静不等于失联 —— 事件游标追平、先观察后判断、诚实降级、专注静默与分通道去重服务。
 *
 * 架构不变量：
 * 1. 分通道隔离（B1）：steward_attention_seen 主键为 (host_id, dedup_key, channel)；
 *    记录 'steward' 绝不压制 'push_relay'、手机端、远端桌面或旧桌面端。
 * 2. 活跃托管判定统一（B1）：isActivelyManagedWorkItem 覆盖 ST-04 直派与 ST-03 手动跟踪（tracking），
 *    已暂停/已释放及普通用户会话 100% 沿用原通知策略。
 * 3. 游标追平与缺口自愈（B3）：while 循环分批排空（>500 事件单轮追平）；检测 pruneEvents 导致的 gap
 *    与备份回滚导致的 ahead，自动执行权威全量快照对账再推进游标。
 * 4. 零自激循环（B4）：忽略 steward.* 事件，纯游标/时间戳推进绝不发 steward.changed，仅健康态或关键待办变化时发。
 * 5. 先观察、零误调模型：无领域变化时 modelCalls 恒为 0，不重派、不自动重试。
 * 6. 休眠跳变与诚实降级（H2）：基于 monotonic hrtime vs wall-clock 漂移检测休眠恢复；模型失败、额度耗尽、
 *    休眠恢复均带明确 lastCheckedAt 与一键接手路径，绝不报假正常。
 */
import type { DatabaseSync } from 'node:sqlite';
import type { ProjectConfig } from '../config.js';
import type { DelegationCoordinator } from '../delegation-coordinator.js';
import type { LocalStageExecutor } from '../local-executor.js';
import type { TaskStore } from '../store.js';
import {
  approvalDedupKey,
  delegationApprovalDedupKey,
  delegationBlockedDedupKey,
  goalAttentionDedupKey,
  isChildApprovalQuestion,
  pickHighestPriorityChildApproval,
  pickTopBlockedDelegation,
  pickTopReadonlyBreach,
  planApprovalDedupKey,
  questionDedupKey,
  readonlyBreachDedupKey,
  sessionStateDedupKey,
  type AttentionChannel,
} from './attention-key.js';
import {
  StewardAttentionFocusPatchSchema,
  StewardAttentionReconcileSchema,
  type StewardAttentionHealthStatus,
  type StewardAttentionSnapshot,
  type StewardAttentionUrgentItem,
} from './contract.js';
import { StewardError, type StewardPreferences } from './settings.js';

const BATCH_LIMIT = 500;
const MAX_SEEN_PER_CHANNEL = 1000;
const DEFAULT_SLEEP_THRESHOLD_MS = 30_000;

interface CursorRow {
  host_id: string;
  version: number;
  last_event_seq: number;
  last_checked_at: string;
  health_status: StewardAttentionHealthStatus;
  health_detail: string;
  focus_until: string | null;
  focus_reason: string;
  updated_at: string;
}

export interface StewardAttentionDeps {
  store: TaskStore;
  preferences: StewardPreferences;
  projects: () => readonly ProjectConfig[];
  executor: LocalStageExecutor;
  hostId: () => string;
  coordinator?: DelegationCoordinator;
  engineStatuses?: () => ReadonlyArray<{
    engine: string;
    quota?: { spendControlReached?: boolean };
    lastRuntimeAlert?: { code: string; summary: string };
  }>;
  onFocusEnded?: () => void;
  now?: () => number;
  hrtimeNs?: () => bigint;
  sleepThresholdMs?: number;
}

/**
 * 统一判定某个主会话或子会话是否处于管家的「活跃托管中（tracking）」。
 * 同时覆盖 ST-04 直派会话与 ST-03 手动交接跟踪会话；
 * 已暂停（paused）、已释放（released）、未托管普通会话或管家停用时一律返回 false。
 */
export function isActivelyManagedWorkItem(
  db: DatabaseSync,
  workItemId: string,
  parentWorkItemId?: string | null,
): boolean {
  const rootId = parentWorkItemId || workItemId;
  try {
    const row = db.prepare(`SELECT 1 FROM steward_mandates m
      JOIN steward_access r ON r.project_id = m.project_id AND r.purpose = 'read'
      JOIN steward_access mg ON mg.project_id = m.project_id AND mg.purpose = 'manage' AND mg.generation = m.generation
      WHERE (SELECT enabled FROM steward_settings) = 1
        AND m.state = 'tracking'
        AND m.work_item_id IN (?, ?)
      LIMIT 1`).get(workItemId, rootId);
    return Boolean(row);
  } catch {
    return false;
  }
}

function listActiveManagedIds(db: DatabaseSync): string[] {
  try {
    const rows = db.prepare(`SELECT m.work_item_id FROM steward_mandates m
      JOIN steward_access r ON r.project_id = m.project_id AND r.purpose = 'read'
      JOIN steward_access mg ON mg.project_id = m.project_id AND mg.purpose = 'manage' AND mg.generation = m.generation
      WHERE (SELECT enabled FROM steward_settings) = 1
        AND m.state = 'tracking'
      ORDER BY m.work_item_id`).all() as Array<{ work_item_id: string }>;
    return rows.map(r => String(r.work_item_id));
  } catch {
    return [];
  }
}

export class StewardAttentionService {
  private readonly db: DatabaseSync;
  private readonly now: () => number;
  private readonly hrtimeNs: () => bigint;
  private readonly sleepThresholdMs: number;
  private readonly unsubscribe: (() => void)[] = [];
  private disposed = false;
  private dirty = false;
  private lastWallMs: number;
  private lastMonoNs: bigint;
  private lastEmittedSummarySig = '';
  private cachedUrgentItems: StewardAttentionUrgentItem[] = [];
  private cachedWaitableCount = 0;
  private cachedApprovalCount = 0;
  private cachedActiveManagedIds: string[] = [];
  private manualHealthOverride?: { status: StewardAttentionHealthStatus; detail: string };

  private metrics = {
    reconcileCount: 0,
    processedEvents: 0,
    batchesDrained: 0,
    modelCalls: 0,
    gapRecoveries: 0,
    aheadRecoveries: 0,
    sleepRecoveries: 0,
  };

  constructor(private readonly deps: StewardAttentionDeps) {
    this.db = deps.store.getDatabase();
    this.now = deps.now ?? (() => Date.now());
    this.hrtimeNs = deps.hrtimeNs ?? (() => process.hrtime.bigint());
    this.sleepThresholdMs = deps.sleepThresholdMs ?? DEFAULT_SLEEP_THRESHOLD_MS;
    this.lastWallMs = this.now();
    this.lastMonoNs = this.hrtimeNs();
    this.ensureCursorRow();

    // 遵循 Armil 管家「事件只标脏、绝不在后台异步重放全部会话日志」架构不变量（与 overview.ts 一致）：
    // 仅记录脏标记，在显式读取、对账或状态变更时再增量排空游标，杜绝抢占 overview() 冷读或污染 events 序号。
    this.unsubscribe.push(
      deps.store.onEvents(() => {
        if (this.disposed) return;
        this.dirty = true;
      }),
    );
    if (deps.executor.subscribeAnySession) {
      this.unsubscribe.push(
        deps.executor.subscribeAnySession(() => {
          if (!this.disposed) this.dirty = true;
        }),
      );
    }
  }

  dispose(): void {
    this.disposed = true;
    for (const stop of this.unsubscribe) stop();
  }

  private nowIso(): string {
    return new Date(this.now()).toISOString();
  }

  private ensureCursorRow(): CursorRow {
    const hostId = this.deps.hostId();
    const existing = this.db.prepare('SELECT * FROM steward_attention_cursor WHERE id = 1').get() as unknown as CursorRow | undefined;
    if (!existing) {
      const at = this.nowIso();
      this.db.prepare(`INSERT OR IGNORE INTO steward_attention_cursor
        (id, host_id, version, last_event_seq, last_checked_at, health_status, health_detail, focus_until, focus_reason, updated_at)
        VALUES (1, ?, 1, 0, ?, 'ok', '', NULL, '', ?)`).run(hostId, at, at);
      return this.db.prepare('SELECT * FROM steward_attention_cursor WHERE id = 1').get() as unknown as CursorRow;
    }
    if (existing.host_id !== hostId) {
      const at = this.nowIso();
      this.db.prepare(`UPDATE steward_attention_cursor
        SET host_id = ?, last_event_seq = 0, last_checked_at = ?, health_status = 'ok', health_detail = '',
            focus_until = NULL, focus_reason = '', version = version + 1, updated_at = ?
        WHERE id = 1`).run(hostId, at, at);
      return this.db.prepare('SELECT * FROM steward_attention_cursor WHERE id = 1').get() as unknown as CursorRow;
    }
    return existing;
  }

  /** 检测系统休眠/时钟跳变（比较墙钟增量与单调时钟增量漂移，避免单纯依赖长定时误差） */
  private detectSleepDrift(): boolean {
    const curWall = this.now();
    const curMono = this.hrtimeNs();
    const wallDelta = curWall - this.lastWallMs;
    const monoDeltaMs = Number(curMono - this.lastMonoNs) / 1e6;
    this.lastWallMs = curWall;
    this.lastMonoNs = curMono;
    // 休眠期间墙钟跃升明显大于 monotonic 进程运行时间，或单次事件间隔远超阈值
    return wallDelta - monoDeltaMs >= this.sleepThresholdMs || wallDelta >= this.sleepThresholdMs * 4;
  }

  /** 仅用于健康降级探针或核心模型路由/引擎额度异常上报，绝不调用外部付费模型 */
  reportHealthDegradation(status: StewardAttentionHealthStatus | 'ok', detail = ''): void {
    if (status === 'ok') {
      this.manualHealthOverride = undefined;
    } else {
      this.manualHealthOverride = { status, detail: detail.slice(0, 300) };
    }
    this.reconcile({ reason: 'manual', force: true });
  }

  isFocusActive(nowMs = this.now()): boolean {
    if (!this.deps.preferences.read().enabled) return false;
    return this.remainingFocusQuietMs(nowMs) > 0;
  }

  remainingFocusQuietMs(nowMs = this.now()): number {
    if (!this.deps.preferences.read().enabled) return 0;
    const row = this.ensureCursorRow();
    if (!row.focus_until) return 0;
    const untilMs = Date.parse(row.focus_until);
    if (!Number.isFinite(untilMs)) return 0;
    return Math.max(0, untilMs - nowMs);
  }

  hasSeen(dedupKey: string, channel: AttentionChannel): boolean {
    const hostId = this.deps.hostId();
    return Boolean(this.db.prepare(
      'SELECT 1 FROM steward_attention_seen WHERE host_id = ? AND dedup_key = ? AND channel = ?',
    ).get(hostId, dedupKey, channel));
  }

  markSeen(dedupKey: string, channel: AttentionChannel, workItemId: string, kind: string): boolean {
    const hostId = this.deps.hostId();
    const at = this.nowIso();
    const res = this.db.prepare(`INSERT OR IGNORE INTO steward_attention_seen
      (host_id, dedup_key, channel, work_item_id, kind, notified_at) VALUES (?, ?, ?, ?, ?, ?)`)
      .run(hostId, dedupKey, channel, workItemId, kind, at);
    if (res.changes) {
      // 按通道分别裁剪上限，确保单通道高频记录不会挤掉另一通道的历史去重键
      this.db.prepare(`DELETE FROM steward_attention_seen
        WHERE host_id = ? AND channel = ? AND dedup_key NOT IN (
          SELECT dedup_key FROM steward_attention_seen
          WHERE host_id = ? AND channel = ?
          ORDER BY notified_at DESC, rowid DESC LIMIT ?
        )`).run(hostId, channel, hostId, channel, MAX_SEEN_PER_CHANNEL);
    }
    return Boolean(res.changes);
  }

  listSeenKeys(channel: AttentionChannel, limit = 200): string[] {
    const hostId = this.deps.hostId();
    const rows = this.db.prepare(`SELECT dedup_key FROM steward_attention_seen
      WHERE host_id = ? AND channel = ?
      ORDER BY notified_at DESC, rowid DESC LIMIT ?`).all(hostId, channel, limit) as Array<{ dedup_key: string }>;
    return rows.map(r => String(r.dedup_key));
  }

  patchFocus(raw: unknown): StewardAttentionSnapshot {
    const parsed = StewardAttentionFocusPatchSchema.safeParse(raw);
    if (!parsed.success) {
      throw new StewardError(400, parsed.error.issues[0]?.message ?? '专注静默参数无效');
    }
    const p = parsed.data;
    const hostId = this.deps.hostId();
    if (p.hostId !== hostId) {
      throw new StewardError(409, '主机身份已切换，请重新核对专注状态');
    }
    if (p.focusUntil !== null) {
      const ts = Date.parse(p.focusUntil);
      if (!Number.isFinite(ts) || ts <= this.now()) {
        throw new StewardError(400, '专注结束时间必须晚于当前时间');
      }
      if (ts - this.now() > 24 * 60 * 60_000) {
        throw new StewardError(400, '单次专注静默时长不能超过 24 小时');
      }
    }
    let ended = false;
    this.deps.store.runInTransaction(() => {
      const cur = this.ensureCursorRow();
      if (cur.version !== p.version) {
        throw new StewardError(409, '专注设置已被其他操作更新，请刷新后重试');
      }
      const wasActive = Boolean(cur.focus_until && Date.parse(cur.focus_until) > this.now());
      const at = this.nowIso();
      this.db.prepare(`UPDATE steward_attention_cursor
        SET focus_until = ?, focus_reason = ?, version = version + 1, updated_at = ?
        WHERE id = 1`).run(p.focusUntil, p.focusUntil ? (p.focusReason ?? '专注静默中') : '', at);
      ended = wasActive && p.focusUntil === null;
    });
    // 单次通过 reconcile 统一刷新并按需广播一次 steward.changed('attention')，杜绝双发
    const snap = this.reconcile({ reason: 'manual', force: true });
    if (ended) this.deps.onFocusEnded?.();
    return snap;
  }

  reconcileFromRequest(raw: unknown): StewardAttentionSnapshot {
    const parsed = StewardAttentionReconcileSchema.safeParse(raw ?? {});
    if (!parsed.success) throw new StewardError(400, '核对参数无效');
    return this.reconcile({
      reason: parsed.data.reason ?? 'manual',
      force: parsed.data.force ?? true,
    });
  }

  private evaluateHealth(sleepDetected: boolean, prevStatus: StewardAttentionHealthStatus, prevDetail: string, clearSleep: boolean): { status: StewardAttentionHealthStatus; detail: string } {
    if (this.manualHealthOverride) return this.manualHealthOverride;
    const settings = this.deps.preferences.read();
    // 1. 检查模型额度耗尽：管家当日外发达到上限，或运行中模型目录报告 spendControlReached / quota_exceeded
    if (settings.enabled && settings.route) {
      const day = this.nowIso().slice(0, 10);
      const used = Number((this.db.prepare('SELECT count(*) n FROM steward_messages WHERE day = ?').get(day) as { n?: number } | undefined)?.n ?? 0);
      if (used >= settings.route.dailyLimit) {
        return {
          status: 'quota_exhausted',
          detail: `管家今日直连模型额度已用完（${used}/${settings.route.dailyLimit}），可改用本机整理或直接到原会话接手`,
        };
      }
    }
    if (this.deps.engineStatuses && settings.enabled) {
      try {
        const scopedEngines = new Set<string>();
        if (settings.route) {
          scopedEngines.add(this.deps.preferences.routes?.accountEngine?.(settings.route.accountId) ?? 'claude-code');
        }
        for (const p of settings.dispatchPolicies ?? []) {
          for (const e of p.allowedEngines) scopedEngines.add(e);
        }
        if (scopedEngines.size > 0) {
          const statuses = this.deps.engineStatuses();
          const quotaHit = statuses.find(s =>
            scopedEngines.has(s.engine)
            && (s.quota?.spendControlReached
              || s.lastRuntimeAlert?.code === 'quota_exceeded'
              || s.lastRuntimeAlert?.code === 'rate_limited'),
          );
          if (quotaHit) {
            return {
              status: 'quota_exhausted',
              detail: quotaHit.lastRuntimeAlert?.summary || `引擎 ${quotaHit.engine} 额度受限，建议直接切回原会话或改用可用引擎`,
            };
          }
        }
      } catch { /* ignore catalog read errors */ }
    }
    // 2. 检查最近一条外发模型建议是否失败/不可用/结果未知（仅在外发路线仍处于配置状态时报告，移除路线后自动解除）
    if (settings.enabled && settings.route) {
      const latestModelMsg = this.db.prepare(`SELECT state, created_at FROM steward_messages
        WHERE mode = 'model' ORDER BY seq DESC LIMIT 1`).get() as { state?: string; created_at?: string } | undefined;
      if (latestModelMsg && (latestModelMsg.state === 'unavailable' || latestModelMsg.state === 'unknown')) {
        return {
          status: 'model_failed',
          detail: latestModelMsg.state === 'unknown'
            ? '最近一次模型外发结果未知（未自动重试），已保留本机整理与原会话接手入口'
            : '最近一次模型外发不可用（未自动重试），已降级为本机整理，可直接切回原会话接手',
        };
      }
    }
    // 3. 休眠跳变恢复提示（手动重新核对后清除回 ok）
    if (sleepDetected) {
      return {
        status: 'sleep_recovered',
        detail: '检测到系统休眠或时钟跳变后已自动追平事件游标并重新核对全部活动会话',
      };
    }
    if (!clearSleep && prevStatus === 'sleep_recovered') {
      return { status: 'sleep_recovered', detail: prevDetail };
    }
    return { status: 'ok', detail: '' };
  }

  /**
   * 增量拉取事件流并先观察：
   * - 循环分批消费 events 表（每批最多 500 条），彻底避免大脉冲漏消费；
   * - 检测 oldestEventSeq 裁剪缺口（gap）与 latestEventSeq 倒退（ahead），自动切换权威全量快照对账；
   * - 忽略 steward.* 事件防止自激；无变化时不调用模型、不重复派发、不发 steward.changed。
   */
  reconcile(options: { reason?: 'startup' | 'event' | 'manual' | 'sleep'; force?: boolean } = {}): StewardAttentionSnapshot {
    this.deps.preferences.reconcile();
    const cur = this.ensureCursorRow();
    const settings = this.deps.preferences.read();
    const latestSeq = this.deps.store.latestEventSeq();
    const oldestSeq = this.deps.store.oldestEventSeq();
    const sleepDetected = options.reason === 'sleep' || this.detectSleepDrift();
    if (sleepDetected) this.metrics.sleepRecoveries++;

    let cursorSeq = cur.last_event_seq;
    let fullReconcile = Boolean(options.force || options.reason === 'startup' || sleepDetected);
    if (cursorSeq > latestSeq) {
      // 备份回滚或重建库导致游标领先于当前事件序号
      cursorSeq = 0;
      fullReconcile = true;
      this.metrics.aheadRecoveries++;
    } else if ((oldestSeq !== undefined && cursorSeq < oldestSeq - 1)
      || (oldestSeq === undefined && latestSeq > 0 && cursorSeq < latestSeq)) {
      // pruneEvents 裁剪（含 pruneEvents(0) 清空事件表）导致游标缺口，必须执行权威快照全量对账
      fullReconcile = true;
      this.metrics.gapRecoveries++;
    }

    let domainChanged = false;
    let batches = 0;
    let drained = 0;
    while (true) {
      const events = this.deps.store.listEventsAfter(cursorSeq, BATCH_LIMIT);
      if (!events.length) break;
      batches++;
      drained += events.length;
      for (const ev of events) {
        cursorSeq = ev.seq;
        // B4 / P1-2：仅跳过自激的 attention 及非托管范围区域；settings.updated 与 mandates/dispatches/decisions 必须触发清单刷新
        if (ev.type === 'steward.changed') {
          const area = (ev.payload as { area?: string } | undefined)?.area;
          if (area === 'attention' || area === 'messages' || area === 'evidence' || area === 'memory' || area === 'results') {
            continue;
          }
        }
        domainChanged = true;
      }
      if (events.length < BATCH_LIMIT) break;
    }
    if (oldestSeq === undefined && cursorSeq < latestSeq) {
      cursorSeq = latestSeq;
    }
    this.metrics.reconcileCount++;
    this.metrics.batchesDrained += batches;
    this.metrics.processedEvents += drained;

    // 专注窗口自然到期，或管家已停用时自动清理并触发延迟补发检查（P1-1b）
    const nowMs = this.now();
    let focusUntil = cur.focus_until;
    let focusReason = cur.focus_reason;
    let focusExpiredNow = false;
    if (focusUntil) {
      const untilMs = Date.parse(focusUntil);
      if (!settings.enabled || !Number.isFinite(untilMs) || untilMs <= nowMs) {
        focusUntil = null;
        focusReason = '';
        focusExpiredNow = true;
        fullReconcile = true;
      }
    }
    const focusActive = Boolean(focusUntil);

    const needsInventory = fullReconcile || domainChanged || this.dirty || this.lastEmittedSummarySig === '';
    this.dirty = false;
    if (needsInventory) {
      this.rebuildInventory(settings.enabled ? settings.projectIds : [], focusActive);
    }

    const health = this.evaluateHealth(
      sleepDetected,
      cur.health_status,
      cur.health_detail,
      options.reason === 'manual' && !sleepDetected,
    );
    const checkedAt = this.nowIso();

    const summarySig = JSON.stringify([
      settings.enabled,
      health.status,
      health.detail,
      focusActive,
      focusUntil,
      this.cachedActiveManagedIds,
      this.cachedUrgentItems.map(u => [u.dedupKey, u.seenOnSteward]),
      this.cachedWaitableCount,
      this.cachedApprovalCount,
    ]);
    const summaryChanged = summarySig !== this.lastEmittedSummarySig;
    this.lastEmittedSummarySig = summarySig;

    // B4：仅当健康状态或关键待办摘要实质变化时发 steward.changed('attention')；纯游标/时间推进只写表不广播！
    const rowNeedsWrite = cursorSeq !== cur.last_event_seq
      || health.status !== cur.health_status
      || health.detail !== cur.health_detail
      || focusUntil !== cur.focus_until
      || focusReason !== cur.focus_reason
      || Boolean(options.force)
      || summaryChanged;

    if (rowNeedsWrite) {
      this.deps.store.runInTransaction(() => {
        if (summaryChanged && options.reason !== 'startup') {
          this.deps.store.recordStewardChanged('attention');
          // 同事务推进游标越过自身发出的 steward.changed，避免自我唤醒一次多余扫描
          const afterSelfSeq = this.deps.store.latestEventSeq();
          if (afterSelfSeq > cursorSeq) cursorSeq = afterSelfSeq;
        }
        this.db.prepare(`UPDATE steward_attention_cursor
          SET last_event_seq = ?, last_checked_at = ?, health_status = ?, health_detail = ?,
              focus_until = ?, focus_reason = ?, updated_at = ?
          WHERE id = 1`).run(cursorSeq, checkedAt, health.status, health.detail, focusUntil, focusReason, checkedAt);
      });
    }

    if (focusExpiredNow) {
      this.deps.onFocusEnded?.();
    }

    return this.buildSnapshot(cursorSeq, this.deps.store.latestEventSeq(), checkedAt, health.status, health.detail, focusUntil, focusReason);
  }

  private rebuildInventory(readableProjectIds: readonly string[], focusActive: boolean): void {
    this.cachedActiveManagedIds = listActiveManagedIds(this.db);
    if (!readableProjectIds.length) {
      this.cachedUrgentItems = [];
      this.cachedWaitableCount = 0;
      this.cachedApprovalCount = 0;
      return;
    }
    const allowed = new Set(readableProjectIds);
    const projectMap = new Map(this.deps.projects().filter(p => allowed.has(p.id)).map(p => [p.id, p.name]));
    const items = this.deps.store.listSessionWorkItemsPaged([...projectMap.keys()], { archived: false });
    const stages = this.deps.store.listPrimaryStageTasksByWorkItemIds(items.map(i => i.id));
    const collabSummaries = this.deps.coordinator?.buildCollaborationSummariesBatch(items, { retainSessionCache: false });

    const urgent: StewardAttentionUrgentItem[] = [];
    let waitableCount = 0;
    let approvalCount = 0;

    for (const item of items) {
      const stage = stages.get(item.id);
      if (!stage || stage.status === 'completed') continue;
      let session;
      try {
        session = this.deps.executor.sessionSnapshotForRuntime(stage, { retain: false });
      } catch {
        continue;
      }
      if (session.state === 'accepted' || session.state === 'elsewhere') continue;
      const projectName = projectMap.get(item.projectId) ?? item.projectId;
      const collab = collabSummaries?.get(item.id);

      // 1. 原生工具审批（不限制 session.state，与修复后的 notifications.ts 保持一致）
      const pendingTool = session.approvals.find(req => req.status === 'pending' && !req.questions?.length);
      if (pendingTool) {
        approvalCount++;
        const dedupKey = approvalDedupKey(item.id, stage.attempts, pendingTool.id);
        const already = this.hasSeen(dedupKey, 'steward');
        if (!focusActive && !already) this.markSeen(dedupKey, 'steward', item.id, 'approval');
        urgent.push({
          dedupKey,
          workItemId: item.id,
          stageId: stage.id,
          projectId: item.projectId,
          projectName,
          title: item.title,
          kind: 'approval',
          summary: pendingTool.detail ? `${pendingTool.tool}：${pendingTool.detail}` : pendingTool.tool,
          seenOnSteward: already || !focusActive,
          takeoverWorkItemId: item.id,
        });
        continue;
      }

      // 2. 方案待批
      if (collab?.lifecycle?.phase === 'awaiting_plan_approval' && collab.lifecycle.plan) {
        approvalCount++;
        const plan = collab.lifecycle.plan;
        const dedupKey = planApprovalDedupKey(item.id, collab.lifecycle.chainId, plan.version);
        const already = this.hasSeen(dedupKey, 'steward');
        if (!focusActive && !already) this.markSeen(dedupKey, 'steward', item.id, 'plan');
        urgent.push({
          dedupKey,
          workItemId: item.id,
          stageId: stage.id,
          projectId: item.projectId,
          projectName,
          title: item.title,
          kind: 'plan',
          summary: `方案 v${plan.version} 等待审批：${plan.goalSummary}`,
          seenOnSteward: already || !focusActive,
          takeoverWorkItemId: item.id,
        });
        continue;
      }

      // 3. 子任务审批（仅非提问紧急审批在此命中；普通子任务提问延后到全部紧急项检查之后，杜绝遮蔽只读越界/中断/目标受阻）
      const childApp = pickHighestPriorityChildApproval(collab?.pendingApprovals);
      if (childApp && !isChildApprovalQuestion(childApp)) {
        approvalCount++;
        const dedupKey = delegationApprovalDedupKey(item.id, childApp.delegationId, childApp.approvalId);
        const already = this.hasSeen(dedupKey, 'steward');
        if (!focusActive && !already) this.markSeen(dedupKey, 'steward', item.id, 'delegation_approval');
        urgent.push({
          dedupKey,
          workItemId: item.id,
          stageId: stage.id,
          projectId: item.projectId,
          projectName,
          title: item.title,
          kind: 'delegation_approval',
          summary: childApp.detail ? `${childApp.title} · ${childApp.detail}` : childApp.title,
          seenOnSteward: already || !focusActive,
          takeoverWorkItemId: item.id,
        });
        continue;
      }

      // 4. 只读子任务修改工作区越界 / 协作阻断（使用与桌面端共享的排序函数，确保 dedupKey 严格一致）
      const breach = pickTopReadonlyBreach(collab?.delegations);
      if (breach) {
        const dedupKey = readonlyBreachDedupKey(item.id, breach.id, breach.continuedFromRun, breach.finishedAt);
        const already = this.hasSeen(dedupKey, 'steward');
        if (!focusActive && !already) this.markSeen(dedupKey, 'steward', item.id, 'readonly_breach');
        urgent.push({
          dedupKey,
          workItemId: item.id,
          stageId: stage.id,
          projectId: item.projectId,
          projectName,
          title: item.title,
          kind: 'delegation_attention',
          summary: `只读子任务「${breach.title}」修改了工作区`,
          seenOnSteward: already || !focusActive,
          takeoverWorkItemId: item.id,
        });
        continue;
      }
      if (collab?.blockedReason) {
        const targetDel = pickTopBlockedDelegation(collab.delegations, collab.blockedReason);
        const dedupKey = delegationBlockedDedupKey(item.id, collab.activeChainId, collab.blockedReason, collab.activeChainUsed, targetDel?.id);
        const already = this.hasSeen(dedupKey, 'steward');
        if (!focusActive && !already) this.markSeen(dedupKey, 'steward', item.id, 'delegation_blocked');
        urgent.push({
          dedupKey,
          workItemId: item.id,
          stageId: stage.id,
          projectId: item.projectId,
          projectName,
          title: item.title,
          kind: 'delegation_attention',
          summary: collab.blockedDetail || `协作链受阻（${collab.blockedReason}）`,
          seenOnSteward: already || !focusActive,
          takeoverWorkItemId: item.id,
        });
        continue;
      }

      // 5. 目标受阻或会话中断（紧急项，全部高于可等待提问）
      if (session.goal && (session.goal.status === 'blocked' || session.goal.status === 'usageLimited' || session.goal.status === 'budgetLimited')) {
        const dedupKey = goalAttentionDedupKey(item.id, stage.attempts, session.goal.status, session.goal.updatedAt);
        const already = this.hasSeen(dedupKey, 'steward');
        if (!focusActive && !already) this.markSeen(dedupKey, 'steward', item.id, 'goal_attention');
        urgent.push({
          dedupKey,
          workItemId: item.id,
          stageId: stage.id,
          projectId: item.projectId,
          projectName,
          title: item.title,
          kind: 'goal_attention',
          summary: session.goal.statusDetail || session.goal.objective,
          seenOnSteward: already || !focusActive,
          takeoverWorkItemId: item.id,
        });
        continue;
      }
      if (session.state === 'interrupted') {
        const round = session.rounds.at(-1);
        const dedupKey = sessionStateDedupKey(item.id, stage.attempts, round?.number, 'interrupted', round?.conclusion);
        const already = this.hasSeen(dedupKey, 'steward');
        if (!focusActive && !already) this.markSeen(dedupKey, 'steward', item.id, 'interrupted');
        urgent.push({
          dedupKey,
          workItemId: item.id,
          stageId: stage.id,
          projectId: item.projectId,
          projectName,
          title: item.title,
          kind: 'interrupted',
          summary: stage.attentionReason || stage.error || '会话已中断，请到原会话检查并恢复',
          seenOnSteward: already || !focusActive,
          takeoverWorkItemId: item.id,
        });
        continue;
      }

      // 6. 可等待决定（子任务普通提问 / 普通提问 / 待验收 / 等待继续）——只计入入口文字，不逐条弹窗
      if (childApp && isChildApprovalQuestion(childApp)) {
        waitableCount++;
        continue;
      }
      const pendingQ = session.approvals.find(req => req.status === 'pending' && Boolean(req.questions?.length));
      if (pendingQ || session.state === 'question') {
        // 统一计算 questionDedupKey 以备后续对齐，但不作为紧急项打扰
        void questionDedupKey(item.id, stage.attempts, pendingQ?.id ?? (session.rounds.at(-1)?.number ?? 0));
        waitableCount++;
      } else if (session.state === 'review' || session.state === 'waiting') {
        waitableCount++;
      }
    }

    this.cachedUrgentItems = urgent;
    this.cachedWaitableCount = waitableCount;
    this.cachedApprovalCount = approvalCount;
  }

  private buildSnapshot(
    cursorSeq: number,
    latestSeq: number,
    checkedAt: string,
    healthStatus: StewardAttentionHealthStatus,
    healthDetail: string,
    focusUntil: string | null,
    focusReason: string,
  ): StewardAttentionSnapshot {
    const cur = this.ensureCursorRow();
    const settings = this.deps.preferences.read();
    const firstUrgent = this.cachedUrgentItems[0];
    const takeoverPath: StewardAttentionSnapshot['takeoverPath'] =
      healthStatus === 'model_failed' || healthStatus === 'quota_exhausted'
        ? { label: '切回原会话或改用本机整理', action: 'local_only' }
        : healthStatus === 'sleep_recovered'
          ? { label: '立即重新核对', action: 'reconcile' }
          : firstUrgent
            ? { label: '前往原会话接手', action: 'open_session', workItemId: firstUrgent.takeoverWorkItemId }
            : { label: '返回原会话列表', action: 'open_sessions' };

    return {
      hostId: this.deps.hostId(),
      version: cur.version,
      enabled: settings.enabled,
      lastEventSeq: cursorSeq,
      latestEventSeq: latestSeq,
      lastCheckedAt: checkedAt,
      healthStatus,
      healthDetail,
      takeoverPath,
      focus: {
        active: Boolean(focusUntil && Date.parse(focusUntil) > this.now()),
        until: focusUntil,
        reason: focusReason,
      },
      activeManagedWorkItemIds: [...this.cachedActiveManagedIds],
      urgentItems: [...this.cachedUrgentItems],
      waitableCount: this.cachedWaitableCount,
      approvalCount: this.cachedApprovalCount,
      stewardSeenKeys: this.listSeenKeys('steward', 200),
      metrics: { ...this.metrics },
    };
  }

  getSnapshot(): StewardAttentionSnapshot {
    return this.reconcile({ reason: 'event' });
  }
}
