/**
 * 管家 ST-15：把人的判断容量计入调度。
 *
 * 架构不变量：
 * 1. 开工前核对精确复用、共享未确认风格/偏好组、待人判断积压、手工会话占位、并发与预算；
 * 2. 三个页面依赖同一未确认风格时，仅放行 1 项先行样例（`admitted_pilot`），其余暂缓（`deferred_sample`）；
 *    等待期间无关的可自动核验工作（`auto_verifiable`）照常放行；
 * 3. 相似但范围不同的目标绝不错误合并；用户显式指定优先（`explicitUserPriority`）永远优先；
 * 4. 手工会话优先；缺少可靠额度信息时不假设无限（`quotaAssumedUnlimited: false`，默认保守限流）；
 * 5. 释放或确认后按「紧急 > 用户显式优先 > 优先级 > FIFO」确定性推进，零饥饿、零重复占位。
 */
import { createHash, randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { ProjectConfig } from '../config.js';
import type { TaskStore } from '../store.js';
import {
  StewardCapacityCompareSchema,
  StewardCapacityEnqueueSchema,
  StewardCapacityPolicyPatchSchema,
  StewardCapacityReleaseSchema,
  type StewardCapacityComparison,
  type StewardCapacityItem,
  type StewardCapacityItemState,
  type StewardCapacityPolicy,
  type StewardCapacityQuotaState,
  type StewardCapacityRuntimeSignals,
  type StewardCapacityState,
  type StewardCapacityVerificationMode,
} from './contract.js';
import { StewardError, type StewardPreferences } from './settings.js';

export interface StewardCapacityDeps {
  store: TaskStore;
  preferences: StewardPreferences;
  hostId: () => string;
  projects: () => readonly ProjectConfig[];
  canonicalDir: (dir: string) => string;
  countManualSessions?: () => number;
  countPendingHumanDecisions?: () => number;
  countPendingSubjectiveReviews?: () => number;
  countDailyDispatches?: () => number;
  quotaState?: () => StewardCapacityQuotaState;
  unavailableRoutes?: () => string[];
  now?: () => number;
}

const ACTIVE_STATES: ReadonlySet<StewardCapacityItemState> = new Set(['admitted', 'admitted_pilot']);
const DEFERRED_STATES: ReadonlySet<StewardCapacityItemState> = new Set([
  'pending',
  'deferred_sample',
  'deferred_wip',
  'deferred_manual',
  'deferred_budget',
  'deferred_quota',
  'deferred_paused',
]);

function sha256(s: string): string {
  return createHash('sha256').update(s).digest('hex');
}

function normalizeScope(s: string): string {
  return s.trim().toLowerCase().replace(/\s+/g, ' ');
}

function computeScopeFingerprint(input: {
  projectId: string;
  title: string;
  goal: string;
  scopeKey?: string;
  styleGroupKey?: string;
  verificationMode: StewardCapacityVerificationMode;
}): string {
  // 只有当项目、显式 scopeKey（或完整归一化标题+目标）、风格组与校验方式完全一致时才视为同一工作；
  // 相似但范围不同的目标（如「列表页」「详情页」）指纹必然不同，绝不误合并。
  const basis = input.scopeKey
    ? `scope:${input.projectId}\0${normalizeScope(input.scopeKey)}\0${normalizeScope(input.styleGroupKey ?? '')}\0${input.verificationMode}`
    : `exact:${input.projectId}\0${normalizeScope(input.title)}\0${normalizeScope(input.goal)}\0${normalizeScope(input.styleGroupKey ?? '')}\0${input.verificationMode}`;
  return sha256(basis);
}

function rowToItem(r: Record<string, unknown>): StewardCapacityItem {
  return {
    id: String(r.id),
    hostId: String(r.host_id),
    projectId: String(r.project_id),
    actionKey: String(r.action_key),
    title: String(r.title),
    goal: String(r.goal),
    scopeFingerprint: String(r.scope_fingerprint),
    styleGroupKey: String(r.style_group_key ?? ''),
    verificationMode: (r.verification_mode === 'subjective_sample' ? 'subjective_sample' : 'auto_verifiable'),
    priorityRank: Number(r.priority_rank),
    explicitUserPriority: Boolean(r.explicit_user_priority),
    urgent: Boolean(r.urgent),
    state: r.state as StewardCapacityItemState,
    reason: String(r.reason ?? ''),
    ...(typeof r.reuse_ref === 'string' && r.reuse_ref ? { reuseRef: r.reuse_ref } : {}),
    retryCount: Number(r.retry_count ?? 0),
    createdAt: String(r.created_at),
    updatedAt: String(r.updated_at),
  };
}

interface RuntimeSnapshot {
  globalActive: number;
  projectActive: Record<string, number>;
  activeStylePilots: Set<string>;
  manualSessionsActive: number;
  pendingHumanDecisions: number;
  pendingSubjectiveReviews: number;
  dailyDispatchesUsed: number;
  quotaState: StewardCapacityQuotaState;
  unavailableRoutes: string[];
}

export class StewardCapacityService {
  private readonly db: DatabaseSync;
  private readonly now: () => number;

  constructor(private readonly deps: StewardCapacityDeps) {
    this.db = deps.store.getDatabase();
    this.now = deps.now ?? Date.now;
  }

  private nowIso(): string {
    return new Date(this.now()).toISOString();
  }

  private ensurePolicyInTx(): StewardCapacityPolicy {
    const hostId = this.deps.hostId();
    const existing = this.db.prepare('SELECT * FROM steward_capacity_policy WHERE id = 1').get() as Record<string, unknown> | undefined;
    if (!existing) {
      const at = this.nowIso();
      this.db.prepare(`
        INSERT INTO steward_capacity_policy (
          id, host_id, version, paused, max_global_active, max_project_active,
          max_pending_human_decisions, max_pending_subjective_reviews, reserve_slots_for_manual,
          daily_dispatch_budget, max_retries_per_goal, unknown_quota_behavior, updated_at
        ) VALUES (1, ?, 1, 0, 3, 2, 4, 2, 1, 20, 2, 'conservative', ?)
      `).run(hostId, at);
      return this.ensurePolicyInTx();
    }
    return {
      hostId: String(existing.host_id || hostId),
      version: Number(existing.version),
      paused: Boolean(existing.paused),
      maxGlobalActive: Number(existing.max_global_active),
      maxProjectActive: Number(existing.max_project_active),
      maxPendingHumanDecisions: Number(existing.max_pending_human_decisions),
      maxPendingSubjectiveReviews: Number(existing.max_pending_subjective_reviews),
      reserveSlotsForManual: Number(existing.reserve_slots_for_manual),
      dailyDispatchBudget: Number(existing.daily_dispatch_budget),
      maxRetriesPerGoal: Number(existing.max_retries_per_goal),
      unknownQuotaBehavior: existing.unknown_quota_behavior === 'pause' ? 'pause' : 'conservative',
      updatedAt: String(existing.updated_at),
    };
  }

  private assertManageableProject(projectId: string): string {
    const settings = this.deps.preferences.read();
    if (!settings.enabled) throw new StewardError(403, '请先启用管家');
    const manageGen = this.deps.preferences.generation(projectId, 'manage');
    if (manageGen === undefined || !settings.manageProjectIds?.includes(projectId)) {
      throw new StewardError(403, '项目未开启托管授权，无法纳入管家容量调度');
    }
    const project = this.deps.projects().find(p => p.id === projectId);
    if (!project) throw new StewardError(404, '项目不存在');
    const canonicalDir = this.deps.canonicalDir(project.workspaceDir);
    const row = this.db.prepare("SELECT canonical_dir FROM steward_access WHERE project_id = ? AND purpose = 'manage'").get(projectId) as { canonical_dir?: string } | undefined;
    if (!row || row.canonical_dir !== canonicalDir) {
      throw new StewardError(409, '项目工作区目录已变更，请重新核对授权');
    }
    return canonicalDir;
  }

  private buildRuntimeInTx(signals?: StewardCapacityRuntimeSignals): RuntimeSnapshot {
    const hostId = this.deps.hostId();
    const activeRows = this.db.prepare(`
      SELECT project_id, style_group_key, state, verification_mode
      FROM steward_capacity_queue
      WHERE host_id = ? AND state IN ('admitted', 'admitted_pilot')
    `).all(hostId) as Array<Record<string, unknown>>;

    const projectActive: Record<string, number> = {};
    const activeStylePilots = new Set<string>();
    let activeSubjective = 0;
    for (const r of activeRows) {
      const pid = String(r.project_id);
      projectActive[pid] = (projectActive[pid] ?? 0) + 1;
      const sg = String(r.style_group_key ?? '');
      if (sg && r.state === 'admitted_pilot') activeStylePilots.add(`${pid}\0${sg}`);
      if (r.verification_mode === 'subjective_sample') activeSubjective += 1;
    }

    const manualSessionsActive = signals?.manualSessionsActive ?? (this.deps.countManualSessions?.() ?? 0);
    const pendingHumanDecisions = signals?.pendingHumanDecisions ?? (this.deps.countPendingHumanDecisions?.() ?? 0);
    const baseSubjective = signals?.pendingSubjectiveReviews ?? (this.deps.countPendingSubjectiveReviews?.() ?? 0);
    const pendingSubjectiveReviews = Math.max(baseSubjective, activeSubjective);
    const dailyDispatchesUsed = signals?.dailyDispatchesUsed ?? (this.deps.countDailyDispatches?.() ?? this.countTodayDispatchesInTx());
    const quotaState: StewardCapacityQuotaState = signals?.quotaState ?? (this.deps.quotaState?.() ?? 'unknown');
    const unavailableRoutes = signals?.unavailableRoutes ?? (this.deps.unavailableRoutes?.() ?? []);

    return {
      globalActive: activeRows.length,
      projectActive,
      activeStylePilots,
      manualSessionsActive,
      pendingHumanDecisions,
      pendingSubjectiveReviews,
      dailyDispatchesUsed,
      quotaState,
      unavailableRoutes,
    };
  }

  private countTodayDispatchesInTx(): number {
    const dayPrefix = this.nowIso().slice(0, 10) + '%';
    const row = this.db.prepare(`
      SELECT COUNT(*) AS cnt FROM steward_dispatches
      WHERE created_at LIKE ? AND state IN ('pending', 'queued', 'dispatched')
    `).get(dayPrefix) as { cnt?: number } | undefined;
    return Number(row?.cnt ?? 0);
  }

  private decideAdmission(
    policy: StewardCapacityPolicy,
    rt: RuntimeSnapshot,
    candidate: {
      projectId: string;
      styleGroupKey: string;
      verificationMode: StewardCapacityVerificationMode;
      explicitUserPriority: boolean;
      urgent: boolean;
      retryCount: number;
    },
    confirmedStyleKeys?: ReadonlySet<string>,
  ): { state: StewardCapacityItemState; reason: string } {
    if (policy.paused) {
      return { state: 'deferred_paused', reason: '容量调度已暂停，等待手动恢复' };
    }
    if (candidate.retryCount > policy.maxRetriesPerGoal) {
      return { state: 'deferred_budget', reason: `已达到单目标重试上限（${policy.maxRetriesPerGoal} 次），停止自动重试` };
    }

    // 额度状态核对：未知或不可用时绝不假设无限额度
    if (rt.quotaState === 'exhausted') {
      return { state: 'deferred_quota', reason: '当前模型或执行额度已耗尽，暂缓后台开工' };
    }
    let effectiveGlobalCap = policy.maxGlobalActive;
    let quotaLimited = false;
    if (rt.quotaState === 'unavailable' || rt.quotaState === 'unknown') {
      if (policy.unknownQuotaBehavior === 'pause' && !candidate.urgent) {
        return { state: 'deferred_quota', reason: '缺少可靠额度信息，按策略暂停后台开工（不假设无限额度）' };
      }
      if (!candidate.explicitUserPriority && !candidate.urgent) {
        effectiveGlobalCap = Math.min(effectiveGlobalCap, 1);
        quotaLimited = true;
      }
    } else if (rt.quotaState === 'low' && !candidate.urgent && !candidate.explicitUserPriority) {
      effectiveGlobalCap = Math.min(effectiveGlobalCap, Math.max(1, Math.floor(policy.maxGlobalActive / 2)));
      quotaLimited = true;
    }

    // 手工会话优先：手工会话永远优先占用执行槽位
    const manualReserved = rt.manualSessionsActive > 0
      ? Math.max(rt.manualSessionsActive, policy.reserveSlotsForManual)
      : (candidate.explicitUserPriority || candidate.urgent ? 0 : policy.reserveSlotsForManual);
    const manualAwareCap = Math.max(0, policy.maxGlobalActive - manualReserved);
    const finalGlobalCap = Math.min(effectiveGlobalCap, manualAwareCap);

    // 每日后台派发预算（紧急事件与用户显式高优不受普通后台限流遗漏）
    if (!candidate.urgent && !candidate.explicitUserPriority && rt.dailyDispatchesUsed >= policy.dailyDispatchBudget) {
      return { state: 'deferred_budget', reason: `已达当日后台派发预算上限（${policy.dailyDispatchBudget}）` };
    }

    // 共享未确认风格/偏好的样例先行策略
    const styleKey = candidate.styleGroupKey ? `${candidate.projectId}\0${candidate.styleGroupKey}` : '';
    const styleAlreadyConfirmed = Boolean(styleKey && confirmedStyleKeys?.has(styleKey));
    if (candidate.verificationMode === 'subjective_sample' && styleKey && !styleAlreadyConfirmed) {
      if (rt.activeStylePilots.has(styleKey) && !candidate.explicitUserPriority) {
        return { state: 'deferred_sample', reason: `同风格组「${candidate.styleGroupKey}」已有先行样例待确认，其余页面暂缓开工避免重复返工` };
      }
    }

    // 人的判断容量（仅拦截需要人类判断/主观审阅的新任务；可自动核验任务在等待期间继续执行）
    if (candidate.verificationMode === 'subjective_sample' && !candidate.explicitUserPriority && !candidate.urgent) {
      if (rt.pendingSubjectiveReviews >= policy.maxPendingSubjectiveReviews) {
        return { state: 'deferred_wip', reason: `待人审阅的主观样例已达上限（${policy.maxPendingSubjectiveReviews}），暂缓新增主观样例` };
      }
      if (rt.pendingHumanDecisions >= policy.maxPendingHumanDecisions) {
        return { state: 'deferred_wip', reason: `待人决定积压已达上限（${policy.maxPendingHumanDecisions}），先消化已有决定再开新项` };
      }
    }

    // 全局与单项目并发槽位
    if (rt.globalActive >= finalGlobalCap) {
      if (rt.manualSessionsActive > 0 && rt.globalActive < policy.maxGlobalActive && rt.globalActive >= manualAwareCap) {
        return { state: 'deferred_manual', reason: `手工会话优先（当前活跃 ${rt.manualSessionsActive} 个），后台任务暂缓让行` };
      }
      if (quotaLimited && rt.globalActive >= effectiveGlobalCap) {
        return { state: 'deferred_quota', reason: '缺少可靠额度信息，按保守上限（1 项并发）暂缓其余后台任务' };
      }
      if (manualReserved > 0 && rt.globalActive >= manualAwareCap) {
        return { state: 'deferred_manual', reason: `已为手工会话预留 ${manualReserved} 个执行槽位，其余后台任务排队等待` };
      }
      return { state: 'deferred_wip', reason: `全局并发已达上限（${policy.maxGlobalActive}），等待槽位释放` };
    }

    const projActive = rt.projectActive[candidate.projectId] ?? 0;
    if (projActive >= policy.maxProjectActive) {
      return { state: 'deferred_wip', reason: `项目并发已达上限（${policy.maxProjectActive}），等待当前项完成` };
    }

    // 放行：若属于未确认风格组且尚未有试点，则作为先行样例放行
    if (candidate.verificationMode === 'subjective_sample' && styleKey && !styleAlreadyConfirmed && !rt.activeStylePilots.has(styleKey)) {
      return { state: 'admitted_pilot', reason: `风格组「${candidate.styleGroupKey}」首项先行做样例，待确认后自动放行其余项` };
    }
    return { state: 'admitted', reason: candidate.explicitUserPriority ? '按用户明确优先直接放行' : '满足容量与判断负荷约束，允许开工' };
  }

  getState(signals?: StewardCapacityRuntimeSignals): StewardCapacityState {
    this.deps.preferences.reconcile();
    return this.deps.store.runInTransaction(() => {
      const policy = this.ensurePolicyInTx();
      const rt = this.buildRuntimeInTx(signals);
      const rows = this.db.prepare(`
        SELECT * FROM steward_capacity_queue
        WHERE host_id = ?
        ORDER BY
          CASE WHEN state IN ('admitted', 'admitted_pilot') THEN 0 ELSE 1 END ASC,
          urgent DESC,
          explicit_user_priority DESC,
          priority_rank DESC,
          created_at ASC,
          rowid ASC
        LIMIT 200
      `).all(this.deps.hostId()) as Record<string, unknown>[];
      return {
        hostId: this.deps.hostId(),
        policy,
        runtime: {
          globalActive: rt.globalActive,
          projectActive: rt.projectActive,
          manualSessionsActive: rt.manualSessionsActive,
          pendingHumanDecisions: rt.pendingHumanDecisions,
          pendingSubjectiveReviews: rt.pendingSubjectiveReviews,
          dailyDispatchesUsed: rt.dailyDispatchesUsed,
          dailyDispatchBudget: policy.dailyDispatchBudget,
          quotaState: rt.quotaState,
          quotaAssumedUnlimited: false,
          unavailableRoutes: rt.unavailableRoutes,
        },
        queue: rows.map(rowToItem),
      };
    });
  }

  patchPolicy(raw: unknown): StewardCapacityPolicy {
    const parsed = StewardCapacityPolicyPatchSchema.safeParse(raw);
    if (!parsed.success) throw new StewardError(400, parsed.error.issues[0]?.message ?? '容量策略参数无效');
    const p = parsed.data;
    const settings = this.deps.preferences.read();
    if (!settings.enabled) throw new StewardError(403, '请先启用管家');

    return this.deps.store.runInTransaction(() => {
      const current = this.ensurePolicyInTx();
      if (current.version !== p.version) throw new StewardError(409, '容量策略已变更，请刷新后重试');
      const at = this.nowIso();
      this.db.prepare(`
        UPDATE steward_capacity_policy
        SET paused = ?, max_global_active = ?, max_project_active = ?,
            max_pending_human_decisions = ?, max_pending_subjective_reviews = ?,
            reserve_slots_for_manual = ?, daily_dispatch_budget = ?, max_retries_per_goal = ?,
            unknown_quota_behavior = ?, version = version + 1, updated_at = ?
        WHERE id = 1
      `).run(
        Number(p.paused ?? current.paused),
        p.maxGlobalActive ?? current.maxGlobalActive,
        p.maxProjectActive ?? current.maxProjectActive,
        p.maxPendingHumanDecisions ?? current.maxPendingHumanDecisions,
        p.maxPendingSubjectiveReviews ?? current.maxPendingSubjectiveReviews,
        p.reserveSlotsForManual ?? current.reserveSlotsForManual,
        p.dailyDispatchBudget ?? current.dailyDispatchBudget,
        p.maxRetriesPerGoal ?? current.maxRetriesPerGoal,
        p.unknownQuotaBehavior ?? current.unknownQuotaBehavior,
        at,
      );
      this.deps.store.recordStewardChanged('capacity');
      return this.ensurePolicyInTx();
    });
  }

  enqueue(raw: unknown): { item: StewardCapacityItem; deduplicated: boolean } {
    const parsed = StewardCapacityEnqueueSchema.safeParse(raw);
    if (!parsed.success) throw new StewardError(400, parsed.error.issues[0]?.message ?? '调度入队参数无效');
    const input = parsed.data;
    this.deps.preferences.reconcile();
    const canonicalDir = this.assertManageableProject(input.projectId);
    const hostId = this.deps.hostId();

    return this.deps.store.runInTransaction(() => {
      const existingByKey = this.db.prepare('SELECT * FROM steward_capacity_queue WHERE action_key = ?').get(input.actionKey) as Record<string, unknown> | undefined;
      if (existingByKey) {
        return { item: rowToItem(existingByKey), deduplicated: true };
      }

      const policy = this.ensurePolicyInTx();
      const verificationMode: StewardCapacityVerificationMode = input.verificationMode ?? 'auto_verifiable';
      const styleGroupKey = (input.styleGroupKey ?? '').trim();
      const scopeFingerprint = computeScopeFingerprint({
        projectId: input.projectId,
        title: input.title,
        goal: input.goal,
        scopeKey: input.scopeKey,
        styleGroupKey,
        verificationMode,
      });

      // 精确复用检查：只匹配同一项目、完全相同 scopeFingerprint 的在途或排队项，绝不误合并相似但范围不同的工作
      const dupRow = this.db.prepare(`
        SELECT action_key FROM steward_capacity_queue
        WHERE host_id = ? AND project_id = ? AND scope_fingerprint = ?
          AND state IN ('admitted', 'admitted_pilot', 'deferred_sample', 'deferred_wip', 'deferred_manual', 'deferred_budget', 'deferred_quota', 'deferred_paused')
        LIMIT 1
      `).get(hostId, input.projectId, scopeFingerprint) as { action_key?: string } | undefined;

      const at = this.nowIso();
      const id = randomUUID();
      const priorityRank = input.priorityRank ?? (input.urgent ? 90 : 50);
      const explicitUserPriority = Boolean(input.explicitUserPriority);
      const urgent = Boolean(input.urgent);
      const retryCount = input.retryCount ?? 0;

      if (dupRow?.action_key) {
        this.db.prepare(`
          INSERT INTO steward_capacity_queue (
            id, host_id, project_id, canonical_dir, action_key, title, goal,
            scope_fingerprint, style_group_key, verification_mode, priority_rank,
            explicit_user_priority, urgent, state, reason, reuse_ref, retry_count, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'reused', ?, ?, ?, ?, ?)
        `).run(
          id, hostId, input.projectId, canonicalDir, input.actionKey, input.title, input.goal,
          scopeFingerprint, styleGroupKey, verificationMode, priorityRank,
          explicitUserPriority ? 1 : 0, urgent ? 1 : 0,
          '已有相同范围的在途任务，直接复用而不重复开工',
          String(dupRow.action_key), retryCount, at, at,
        );
        this.deps.store.recordStewardChanged('capacity');
        const inserted = this.db.prepare('SELECT * FROM steward_capacity_queue WHERE id = ?').get(id) as Record<string, unknown>;
        return { item: rowToItem(inserted), deduplicated: false };
      }

      const rt = this.buildRuntimeInTx(input.signals);
      const decision = this.decideAdmission(policy, rt, {
        projectId: input.projectId,
        styleGroupKey,
        verificationMode,
        explicitUserPriority,
        urgent,
        retryCount,
      });

      this.db.prepare(`
        INSERT INTO steward_capacity_queue (
          id, host_id, project_id, canonical_dir, action_key, title, goal,
          scope_fingerprint, style_group_key, verification_mode, priority_rank,
          explicit_user_priority, urgent, state, reason, reuse_ref, retry_count, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?)
      `).run(
        id, hostId, input.projectId, canonicalDir, input.actionKey, input.title, input.goal,
        scopeFingerprint, styleGroupKey, verificationMode, priorityRank,
        explicitUserPriority ? 1 : 0, urgent ? 1 : 0,
        decision.state, decision.reason, retryCount, at, at,
      );
      this.deps.store.recordStewardChanged('capacity');
      const inserted = this.db.prepare('SELECT * FROM steward_capacity_queue WHERE id = ?').get(id) as Record<string, unknown>;
      return { item: rowToItem(inserted), deduplicated: false };
    });
  }

  /** 释放已完成的槽位（或确认先行样例）后，按「紧急 > 用户显式优先 > 优先级 > FIFO」确定性推进暂缓项，零饥饿零重复占位。 */
  releaseAndPromote(raw: unknown): { releasedActionKey?: string; promoted: StewardCapacityItem[]; state: StewardCapacityState } {
    const parsed = StewardCapacityReleaseSchema.safeParse(raw);
    if (!parsed.success) throw new StewardError(400, parsed.error.issues[0]?.message ?? '释放调度参数无效');
    const input = parsed.data;
    this.deps.preferences.reconcile();
    const hostId = this.deps.hostId();

    const promotedIds: string[] = [];
    let releasedActionKey: string | undefined;

    this.deps.store.runInTransaction(() => {
      const policy = this.ensurePolicyInTx();
      const at = this.nowIso();
      const confirmedStyleKeys = new Set<string>();

      if (input.actionKey) {
        const target = this.db.prepare('SELECT * FROM steward_capacity_queue WHERE host_id = ? AND action_key = ?')
          .get(hostId, input.actionKey) as Record<string, unknown> | undefined;
        if (target) {
          const nextState = input.outcome ?? 'released';
          if (ACTIVE_STATES.has(target.state as StewardCapacityItemState) || DEFERRED_STATES.has(target.state as StewardCapacityItemState)) {
            this.db.prepare(`
              UPDATE steward_capacity_queue
              SET state = ?, reason = ?, updated_at = ?
              WHERE id = ?
            `).run(nextState, nextState === 'cancelled' ? '已取消占位' : '已完成并释放槽位', at, String(target.id));
            releasedActionKey = String(target.action_key);
            if (input.styleConfirmed && target.style_group_key) {
              confirmedStyleKeys.add(`${target.project_id}\0${target.style_group_key}`);
            }
          }
        }
      }

      const rt = this.buildRuntimeInTx(input.signals);
      const deferredRows = this.db.prepare(`
        SELECT * FROM steward_capacity_queue
        WHERE host_id = ? AND state IN ('pending', 'deferred_sample', 'deferred_wip', 'deferred_manual', 'deferred_budget', 'deferred_quota', 'deferred_paused')
        ORDER BY urgent DESC, explicit_user_priority DESC, priority_rank DESC, created_at ASC, rowid ASC
      `).all(hostId) as Record<string, unknown>[];

      for (const row of deferredRows) {
        const projectId = String(row.project_id);
        const manageGen = this.deps.preferences.generation(projectId, 'manage');
        if (manageGen === undefined) {
          this.db.prepare("UPDATE steward_capacity_queue SET state = 'cancelled', reason = '项目托管授权已撤回', updated_at = ? WHERE id = ?")
            .run(at, String(row.id));
          continue;
        }
        const styleGroupKey = String(row.style_group_key ?? '');
        const verificationMode: StewardCapacityVerificationMode = row.verification_mode === 'subjective_sample' ? 'subjective_sample' : 'auto_verifiable';
        const decision = this.decideAdmission(policy, rt, {
          projectId,
          styleGroupKey,
          verificationMode,
          explicitUserPriority: Boolean(row.explicit_user_priority),
          urgent: Boolean(row.urgent),
          retryCount: Number(row.retry_count ?? 0),
        }, confirmedStyleKeys);

        if (ACTIVE_STATES.has(decision.state)) {
          this.db.prepare('UPDATE steward_capacity_queue SET state = ?, reason = ?, updated_at = ? WHERE id = ?')
            .run(decision.state, decision.reason, at, String(row.id));
          promotedIds.push(String(row.id));
          rt.globalActive += 1;
          rt.projectActive[projectId] = (rt.projectActive[projectId] ?? 0) + 1;
          if (decision.state === 'admitted_pilot' && styleGroupKey) {
            rt.activeStylePilots.add(`${projectId}\0${styleGroupKey}`);
          }
          if (verificationMode === 'subjective_sample') {
            rt.pendingSubjectiveReviews += 1;
          }
        } else if (decision.state !== row.state || decision.reason !== row.reason) {
          this.db.prepare('UPDATE steward_capacity_queue SET state = ?, reason = ?, updated_at = ? WHERE id = ?')
            .run(decision.state, decision.reason, at, String(row.id));
        }
      }

      if (releasedActionKey || promotedIds.length) {
        this.deps.store.recordStewardChanged('capacity');
      }
    });

    const state = this.getState(input.signals);
    const promoted = state.queue.filter(q => promotedIds.includes(q.id));
    return {
      ...(releasedActionKey ? { releasedActionKey } : {}),
      promoted,
      state,
    };
  }

  /** 在相同脚本与预算下，与「无节制开工」并排对比：统计待人判断积压降幅与紧急/必需任务零遗漏。 */
  compareWithUnthrottled(raw: unknown): StewardCapacityComparison {
    const parsed = StewardCapacityCompareSchema.safeParse(raw);
    if (!parsed.success) throw new StewardError(400, parsed.error.issues[0]?.message ?? '对比模拟参数无效');
    const input = parsed.data;
    const policy = this.deps.store.runInTransaction(() => this.ensurePolicyInTx());

    const baseHuman = input.signals?.pendingHumanDecisions ?? 0;
    const baseSubj = input.signals?.pendingSubjectiveReviews ?? 0;

    // 1. 无节制开工基线：全部立刻启动
    let unthrottledHuman = baseHuman;
    let unthrottledSubj = baseSubj;
    for (const c of input.candidates) {
      if ((c.verificationMode ?? 'auto_verifiable') === 'subjective_sample') {
        unthrottledSubj += 1;
        unthrottledHuman += 1;
      }
    }

    // 2. 容量感知调度模拟（按相同策略与预算）
    const rt: RuntimeSnapshot = {
      globalActive: 0,
      projectActive: {},
      activeStylePilots: new Set<string>(),
      manualSessionsActive: input.signals?.manualSessionsActive ?? 0,
      pendingHumanDecisions: baseHuman,
      pendingSubjectiveReviews: baseSubj,
      dailyDispatchesUsed: input.signals?.dailyDispatchesUsed ?? 0,
      quotaState: input.signals?.quotaState ?? 'available',
      unavailableRoutes: input.signals?.unavailableRoutes ?? [],
    };
    const seenFingerprints = new Set<string>();
    const ordered = [...input.candidates].sort((a, b) => {
      const urg = Number(Boolean(b.urgent)) - Number(Boolean(a.urgent));
      if (urg !== 0) return urg;
      const exp = Number(Boolean(b.explicitUserPriority)) - Number(Boolean(a.explicitUserPriority));
      if (exp !== 0) return exp;
      return (b.priorityRank ?? 50) - (a.priorityRank ?? 50);
    });

    let admittedCount = 0;
    let pilotCount = 0;
    let deferredCount = 0;
    let reusedCount = 0;
    let missedCommittedOrUrgent = 0;

    for (const c of ordered) {
      const verificationMode: StewardCapacityVerificationMode = c.verificationMode ?? 'auto_verifiable';
      const styleGroupKey = (c.styleGroupKey ?? '').trim();
      const fp = computeScopeFingerprint({
        projectId: c.projectId,
        title: c.title,
        goal: c.goal,
        scopeKey: c.scopeKey,
        styleGroupKey,
        verificationMode,
      });
      if (seenFingerprints.has(fp)) {
        reusedCount += 1;
        continue;
      }
      seenFingerprints.add(fp);

      const decision = this.decideAdmission(policy, rt, {
        projectId: c.projectId,
        styleGroupKey,
        verificationMode,
        explicitUserPriority: Boolean(c.explicitUserPriority),
        urgent: Boolean(c.urgent),
        retryCount: 0,
      });
      if (ACTIVE_STATES.has(decision.state)) {
        admittedCount += 1;
        if (decision.state === 'admitted_pilot') {
          pilotCount += 1;
          if (styleGroupKey) rt.activeStylePilots.add(`${c.projectId}\0${styleGroupKey}`);
        }
        rt.globalActive += 1;
        rt.projectActive[c.projectId] = (rt.projectActive[c.projectId] ?? 0) + 1;
        rt.dailyDispatchesUsed += 1;
        if (verificationMode === 'subjective_sample') {
          rt.pendingSubjectiveReviews += 1;
          rt.pendingHumanDecisions += 1;
        }
      } else {
        deferredCount += 1;
        if (c.urgent || c.explicitUserPriority) {
          missedCommittedOrUrgent += 1;
        }
      }
    }

    return {
      totalCandidates: input.candidates.length,
      unthrottled: {
        admittedCount: input.candidates.length,
        peakPendingHumanDecisions: unthrottledHuman,
        peakPendingSubjectiveReviews: unthrottledSubj,
        missedCommittedOrUrgent: 0,
      },
      capacityAware: {
        admittedCount,
        pilotCount,
        deferredCount,
        reusedCount,
        peakPendingHumanDecisions: rt.pendingHumanDecisions,
        peakPendingSubjectiveReviews: rt.pendingSubjectiveReviews,
        missedCommittedOrUrgent,
        humanBacklogReducedBy: Math.max(0, unthrottledHuman - rt.pendingHumanDecisions),
      },
    };
  }

  /** 供 ST-16 长期托管在派发前快速检查当前容量调度是否允许新增自动工作。 */
  canAdmitAutonomous(projectId: string, signals?: StewardCapacityRuntimeSignals): { allow: boolean; reason?: string } {
    const state = this.getState(signals);
    if (state.policy.paused) return { allow: false, reason: '容量调度已暂停' };
    if (state.runtime.quotaState === 'exhausted') return { allow: false, reason: '额度已耗尽' };
    if (
      (state.runtime.quotaState === 'unavailable' || state.runtime.quotaState === 'unknown')
      && state.policy.unknownQuotaBehavior === 'pause'
    ) {
      return { allow: false, reason: '额度状态未知，按策略暂停自动开工' };
    }
    const manualReserved = state.runtime.manualSessionsActive > 0
      ? Math.max(state.runtime.manualSessionsActive, state.policy.reserveSlotsForManual)
      : state.policy.reserveSlotsForManual;
    const cap = Math.max(0, state.policy.maxGlobalActive - manualReserved);
    if (state.runtime.globalActive >= cap) {
      return { allow: false, reason: '当前执行槽位已满或已为手工会话预留' };
    }
    if ((state.runtime.projectActive[projectId] ?? 0) >= state.policy.maxProjectActive) {
      return { allow: false, reason: '项目并发已达上限' };
    }
    return { allow: true };
  }
}
