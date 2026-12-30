/**
 * 驾驶舱自主协作 v5：本机协作大脑持久化存储（SQLite v76、v78）。
 *
 * 原则：
 * - Local-First：全部数据存于本机 SQLite，零默认云端上报；
 * - 三层基因合并：Layer 0 出厂先验（只读） < Layer 1 个人全局大脑 < Layer 2 项目级基因（用户 pinned 最高）；
 * - 脱敏导入/导出：导出剥离账号 ID、本机路径、原始正文与凭据，支持项目级 `.armil/collab-playbook.json` 共享；
 * - 绝不改写不可变宪法安全红线。
 */
import { createHash, randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod/v4';
import {
  BUILTIN_SEED_RULES,
  DEFAULT_ROUTER_WEIGHTS,
  type CollabBrainRule,
  type CollabRouteStat,
  type CollabRuleActionKind,
  type CollabTaskKind,
  type CollabTier,
  type RouterWeights,
  type TurnRoutingFeatures,
} from './collab-router.js';
import type { OfflineReplayReport } from './collab-replay.js';
import type { EpisodeOutcomeLabel } from './collab-telemetry.js';
import { redactSessionSecrets } from './session.js';
import type { Route } from './collaboration-v3.js';

export type ReflectorRouteMode = 'auto_cheapest' | 'pinned';

export interface CollabBrainSettings {
  adaptiveRoutingEnabled: boolean;
  fastLoopEnabled: boolean;
  dreamEnabled: boolean;
  dreamUseSubscriptions: boolean;
  slowLoopAutoCanary: boolean;
  reflectorRouteMode: ReflectorRouteMode;
  reflectorAgentId?: string;
  reflectorAccountId?: string;
  reflectorModel?: string;
  reflectorEffort?: string;
  dailyMaxRuns: number;
  dailyTokenBudget: number;
  idleMinutes: number;
  minEpisodesPerDream: number;
  updatedAt: string;
}

export type CollabBrainSettingsPatch = Partial<
  Omit<CollabBrainSettings, 'updatedAt' | 'reflectorAgentId' | 'reflectorAccountId' | 'reflectorModel' | 'reflectorEffort'>
> & {
  reflectorAgentId?: string | null;
  reflectorAccountId?: string | null;
  reflectorModel?: string | null;
  reflectorEffort?: string | null;
};

export interface CollabEpisodeRecord {
  id: string;
  projectId: string;
  workItemId: string;
  chainId?: string;
  roundNumber: number;
  primaryEngine: string;
  taskKind: CollabTaskKind;
  features: TurnRoutingFeatures;
  routedTier: CollabTier;
  manualOverride: boolean;
  appliedRuleIds: string[];
  delegationsCount: number;
  adoptedFindingsCount: number;
  rejectedFindingsCount: number;
  cancelledOrWaivedCount: number;
  manualDispatchCount: number;
  reworkRounds: number;
  totalDelegationMs: number;
  totalDelegationTokens: number;
  correctionExcerpt?: string;
  outcomeLabel?: EpisodeOutcomeLabel;
  rewardScore?: number;
  dreamProcessedAt?: string;
  createdAt: string;
  updatedAt: string;
}

export type CollabMutationTargetKind = 'router_weights' | 'turn_directive_template' | 'child_brief_template' | 'preset_suggestion';
export type CollabMutationStatus = 'candidate' | 'pending_review' | 'canary' | 'active' | 'rolled_back' | 'rejected';

export interface CollabCanaryMetrics {
  cancelCount: number;
  manualDispatchCount: number;
  baselineCancelRate: number;
  baselineManualDispatchRate: number;
}

export interface CollabPolicyMutationRecord {
  id: string;
  version: number;
  parentVersion?: number;
  targetKind: CollabMutationTargetKind;
  scope: 'global' | 'project';
  projectId: string;
  status: CollabMutationStatus;
  rationale: string;
  patch: Record<string, unknown>;
  replayReport?: OfflineReplayReport;
  canaryBudget: number;
  canarySamples: number;
  canaryMetrics?: CollabCanaryMetrics;
  dreamRunId?: string;
  createdAt: string;
  updatedAt: string;
}

export type CollabDreamTrigger = 'idle_batch' | 'high_signal' | 'manual';
export type CollabDreamRunStatus = 'running' | 'completed' | 'skipped' | 'failed';

export interface CollabDreamRunRecord {
  id: string;
  trigger: CollabDreamTrigger;
  status: CollabDreamRunStatus;
  engine?: string;
  accountId?: string;
  model?: string;
  effort?: string;
  episodesAnalyzed: number;
  rulesAdded: number;
  rulesUpdated: number;
  rulesDeprecated: number;
  mutationsProposed: number;
  inputTokens?: number;
  outputTokens?: number;
  durationMs?: number;
  summary?: string;
  error?: string;
  startedAt: string;
  finishedAt?: string;
}

export interface CollabBrainExportPayload {
  schemaVersion: 1;
  kind: 'armil-collab-brain' | 'armil-collab-playbook';
  exportedAt: string;
  rules: Array<{
    id: string;
    scope: 'global' | 'project';
    taskKinds: readonly (CollabTaskKind | '*')[];
    pathPatterns?: readonly string[];
    actionKind: CollabRuleActionKind;
    actionPayload: Record<string, unknown>;
    summary: string;
    confidence: number;
    pinned?: boolean;
  }>;
  routerWeights?: Partial<RouterWeights>;
}

export interface CollabBrainOverview {
  /** 当前运行核心是否已接入外部反思模型（false 表示仅本地 0-Token 规则蒸馏） */
  modelReflectorAvailable: boolean;
  /** 仅当核心限定无工具反思引擎时返回（如 ['claude-code']）；缺省表示不限引擎 */
  supportedReflectorEngines?: string[];
  /** 仅本机管理员可见。空数组表示当前项目没有可接入的订阅。 */
  subscriptionRoutes?: Route[];
  selectedReflectorRouteId?: string;
  settings: CollabBrainSettings;
  todayUsage: {
    runsToday: number;
    tokensToday: number;
    dailyMaxRuns: number;
    dailyTokenBudget: number;
  };
  pendingEpisodesCount: number;
  rules: CollabBrainRule[];
  routeStats: CollabRouteStat[];
  mutations: CollabPolicyMutationRecord[];
  dreamRuns: CollabDreamRunRecord[];
  activeRouterWeights: RouterWeights;
  summary: {
    activeRulesCount: number;
    pinnedRulesCount: number;
    coolingRoutesCount: number;
    totalEpisodesCount: number;
    tpCount: number;
    fpCount: number;
    fnCount: number;
  };
}

const TASK_KIND_VALUES = ['ops_git_deploy', 'qa', 'micro_edit', 'feature', 'refactor', 'debug', 'unknown', '*'] as const;
const ACTION_KIND_VALUES = ['tier_floor', 'tier_cap', 'prefer_route', 'avoid_route', 'prompt_hint'] as const;

export const BrainImportSchema = z.object({
  schemaVersion: z.literal(1),
  kind: z.enum(['armil-collab-brain', 'armil-collab-playbook']),
  exportedAt: z.string().optional(),
  rules: z.array(z.object({
    id: z.string().trim().min(1).max(80),
    scope: z.enum(['global', 'project']).optional(),
    taskKinds: z.array(z.enum(TASK_KIND_VALUES)).min(1).max(10),
    pathPatterns: z.array(z.string().trim().min(1).max(160)).max(24).optional(),
    actionKind: z.enum(ACTION_KIND_VALUES),
    actionPayload: z.record(z.string().max(40), z.unknown()),
    summary: z.string().trim().min(1).max(160),
    confidence: z.number().min(0).max(1).optional(),
    pinned: z.boolean().optional(),
  })).max(100),
  routerWeights: z.record(z.string().max(40), z.unknown()).optional(),
}).strict();

function safeJsonParse<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback;
  try { return JSON.parse(raw) as T; } catch { return fallback; }
}

function clampInt(val: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, Math.round(val)));
}

export function sanitizeFreeTextForShare(raw: string, maxLen = 160): string {
  return redactSessionSecrets(raw)
    .replace(/(?:https?:\/\/|file:\/\/)[^\s，。；"')]+/gi, '[链接已隐藏]')
    .replace(/(?:~|[A-Za-z]:)?(?:\/|\\)(?:Users|home|private|var|tmp|etc|Volumes|opt)[^\s，。；"')]+/gi, '[路径已隐藏]')
    .replace(/[^\s，。；@"'()]{1,128}@[^\s，。；@"'()]+/g, '[邮箱已隐藏]')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLen);
}

function sanitizeRelativePathPatterns(raw: readonly string[] | undefined): string[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .map(p => p.trim().replaceAll('\\', '/'))
    .filter(p => Boolean(p) && p.length <= 160 && !p.startsWith('/') && !p.startsWith('~') && !/^[A-Za-z]:/.test(p) && !p.split('/').includes('..'))
    .slice(0, 24);
}

export function sanitizeActionPayloadForExport(
  actionKind: CollabRuleActionKind,
  payload: Record<string, unknown>,
): Record<string, unknown> {
  if (actionKind === 'tier_floor' || actionKind === 'tier_cap') {
    return typeof payload.tier === 'string' ? { tier: payload.tier } : {};
  }
  if (actionKind === 'prompt_hint') {
    return typeof payload.hint === 'string' ? { hint: sanitizeFreeTextForShare(payload.hint, 160) } : {};
  }
  // prefer_route / avoid_route：剥离 accountId / routeId，仅保留脱敏后的 engine/model
  const out: Record<string, unknown> = {};
  if (typeof payload.engine === 'string' && payload.engine.trim()) out.engine = payload.engine.trim();
  if (typeof payload.model === 'string' && payload.model.trim()) out.model = payload.model.trim();
  return out;
}

function sanitizeRouterWeightsPatch(raw: Record<string, unknown> | undefined): Partial<RouterWeights> {
  if (!raw || typeof raw !== 'object') return {};
  const out: Partial<RouterWeights> = {};
  if (typeof raw.l2FileThreshold === 'number' && Number.isFinite(raw.l2FileThreshold)) {
    out.l2FileThreshold = clampInt(raw.l2FileThreshold, 2, 30);
  }
  if (typeof raw.l3FileThreshold === 'number' && Number.isFinite(raw.l3FileThreshold)) {
    out.l3FileThreshold = clampInt(raw.l3FileThreshold, 6, 80);
  }
  if (typeof raw.l2ModuleThreshold === 'number' && Number.isFinite(raw.l2ModuleThreshold)) {
    out.l2ModuleThreshold = clampInt(raw.l2ModuleThreshold, 1, 12);
  }
  if (typeof raw.l3ModuleThreshold === 'number' && Number.isFinite(raw.l3ModuleThreshold)) {
    out.l3ModuleThreshold = clampInt(raw.l3ModuleThreshold, 2, 20);
  }
  if (typeof raw.reworkThreshold === 'number' && Number.isFinite(raw.reworkThreshold)) {
    out.reworkThreshold = clampInt(raw.reworkThreshold, 1, 6);
  }
  if (typeof raw.ruleConfidenceFloor === 'number' && Number.isFinite(raw.ruleConfidenceFloor)) {
    out.ruleConfidenceFloor = Math.max(0.3, Math.min(0.95, raw.ruleConfidenceFloor));
  }
  if (Array.isArray(raw.highRiskPathPatterns)) {
    out.highRiskPathPatterns = sanitizeRelativePathPatterns(
      raw.highRiskPathPatterns.filter((p): p is string => typeof p === 'string'),
    );
  }
  return out;
}

export class CollabBrainStore {
  private brainEpoch = 0;

  constructor(
    private readonly db: DatabaseSync,
    private readonly now: () => number = Date.now,
  ) {}

  getBrainEpoch(): number {
    return this.brainEpoch;
  }

  private bumpEpoch(): void {
    this.brainEpoch += 1;
  }

  private runInTx<T>(fn: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const res = fn();
      this.db.exec('COMMIT');
      return res;
    } catch (error) {
      try { this.db.exec('ROLLBACK'); } catch { /* ignore */ }
      throw error;
    }
  }

  private nowIso(): string {
    return new Date(this.now()).toISOString();
  }

  getSettings(): CollabBrainSettings {
    const row = this.db.prepare('SELECT * FROM collab_brain_settings WHERE id = 1').get() as Record<string, unknown> | undefined;
    if (!row) {
      return {
        adaptiveRoutingEnabled: true,
        fastLoopEnabled: true,
        dreamEnabled: false,
        dreamUseSubscriptions: true,
        slowLoopAutoCanary: true,
        reflectorRouteMode: 'auto_cheapest',
        dailyMaxRuns: 3,
        dailyTokenBudget: 60_000,
        idleMinutes: 10,
        minEpisodesPerDream: 8,
        updatedAt: this.nowIso(),
      };
    }
    return {
      adaptiveRoutingEnabled: Boolean(row.adaptive_routing_enabled),
      fastLoopEnabled: Boolean(row.fast_loop_enabled),
      dreamEnabled: Boolean(row.dream_enabled),
      dreamUseSubscriptions: Boolean(row.dream_use_subscriptions),
      slowLoopAutoCanary: Boolean(row.slow_loop_auto_canary),
      reflectorRouteMode: row.reflector_route_mode === 'pinned' ? 'pinned' : 'auto_cheapest',
      ...(typeof row.reflector_agent_id === 'string' && row.reflector_agent_id ? { reflectorAgentId: row.reflector_agent_id } : {}),
      ...(typeof row.reflector_account_id === 'string' && row.reflector_account_id ? { reflectorAccountId: row.reflector_account_id } : {}),
      ...(typeof row.reflector_model === 'string' && row.reflector_model ? { reflectorModel: row.reflector_model } : {}),
      ...(typeof row.reflector_effort === 'string' && row.reflector_effort ? { reflectorEffort: row.reflector_effort } : {}),
      dailyMaxRuns: Number(row.daily_max_runs ?? 3),
      dailyTokenBudget: Number(row.daily_token_budget ?? 60_000),
      idleMinutes: Number(row.idle_minutes ?? 10),
      minEpisodesPerDream: Number(row.min_episodes_per_dream ?? 8),
      updatedAt: String(row.updated_at ?? this.nowIso()),
    };
  }

  updateSettings(patch: CollabBrainSettingsPatch): CollabBrainSettings {
    const cur = this.getSettings();
    const next: CollabBrainSettings = {
      adaptiveRoutingEnabled: patch.adaptiveRoutingEnabled ?? cur.adaptiveRoutingEnabled,
      fastLoopEnabled: patch.fastLoopEnabled ?? cur.fastLoopEnabled,
      dreamEnabled: patch.dreamEnabled ?? cur.dreamEnabled,
      dreamUseSubscriptions: patch.dreamUseSubscriptions ?? cur.dreamUseSubscriptions,
      slowLoopAutoCanary: patch.slowLoopAutoCanary ?? cur.slowLoopAutoCanary,
      reflectorRouteMode: patch.reflectorRouteMode === 'pinned' ? 'pinned'
        : patch.reflectorRouteMode === 'auto_cheapest' ? 'auto_cheapest' : cur.reflectorRouteMode,
      reflectorAgentId: patch.reflectorAgentId === null ? undefined : (patch.reflectorAgentId?.trim() || cur.reflectorAgentId),
      reflectorAccountId: patch.reflectorAccountId === null ? undefined : (patch.reflectorAccountId?.trim() || cur.reflectorAccountId),
      reflectorModel: patch.reflectorModel === null ? undefined : (patch.reflectorModel?.trim() || cur.reflectorModel),
      reflectorEffort: patch.reflectorEffort === null ? undefined : (patch.reflectorEffort?.trim() || cur.reflectorEffort),
      dailyMaxRuns: patch.dailyMaxRuns !== undefined ? clampInt(patch.dailyMaxRuns, 1, 20) : cur.dailyMaxRuns,
      dailyTokenBudget: patch.dailyTokenBudget !== undefined ? clampInt(patch.dailyTokenBudget, 5_000, 1_000_000) : cur.dailyTokenBudget,
      idleMinutes: patch.idleMinutes !== undefined ? clampInt(patch.idleMinutes, 1, 240) : cur.idleMinutes,
      minEpisodesPerDream: patch.minEpisodesPerDream !== undefined ? clampInt(patch.minEpisodesPerDream, 1, 100) : cur.minEpisodesPerDream,
      updatedAt: this.nowIso(),
    };
    this.db.prepare(`
      INSERT INTO collab_brain_settings (
        id, adaptive_routing_enabled, fast_loop_enabled, dream_enabled, slow_loop_auto_canary,
        dream_use_subscriptions, reflector_route_mode, reflector_agent_id, reflector_account_id, reflector_model, reflector_effort,
        daily_max_runs, daily_token_budget, idle_minutes, min_episodes_per_dream, updated_at
      ) VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        adaptive_routing_enabled = excluded.adaptive_routing_enabled,
        fast_loop_enabled = excluded.fast_loop_enabled,
        dream_enabled = excluded.dream_enabled,
        dream_use_subscriptions = excluded.dream_use_subscriptions,
        slow_loop_auto_canary = excluded.slow_loop_auto_canary,
        reflector_route_mode = excluded.reflector_route_mode,
        reflector_agent_id = excluded.reflector_agent_id,
        reflector_account_id = excluded.reflector_account_id,
        reflector_model = excluded.reflector_model,
        reflector_effort = excluded.reflector_effort,
        daily_max_runs = excluded.daily_max_runs,
        daily_token_budget = excluded.daily_token_budget,
        idle_minutes = excluded.idle_minutes,
        min_episodes_per_dream = excluded.min_episodes_per_dream,
        updated_at = excluded.updated_at
    `).run(
      next.adaptiveRoutingEnabled ? 1 : 0,
      next.fastLoopEnabled ? 1 : 0,
      next.dreamEnabled ? 1 : 0,
      next.slowLoopAutoCanary ? 1 : 0,
      next.dreamUseSubscriptions ? 1 : 0,
      next.reflectorRouteMode,
      next.reflectorAgentId ?? null,
      next.reflectorAccountId ?? null,
      next.reflectorModel ?? null,
      next.reflectorEffort ?? null,
      next.dailyMaxRuns,
      next.dailyTokenBudget,
      next.idleMinutes,
      next.minEpisodesPerDream,
      next.updatedAt,
    );
    if (cur.dreamEnabled && (!next.dreamEnabled || (cur.dreamUseSubscriptions && !next.dreamUseSubscriptions))) {
      this.bumpEpoch();
    }
    return next;
  }

  private rowToEpisode(row: Record<string, unknown>): CollabEpisodeRecord {
    return {
      id: String(row.id),
      projectId: String(row.project_id),
      workItemId: String(row.work_item_id),
      ...(typeof row.chain_id === 'string' && row.chain_id ? { chainId: row.chain_id } : {}),
      roundNumber: Number(row.round_number ?? 1),
      primaryEngine: String(row.primary_engine ?? ''),
      taskKind: String(row.task_kind ?? 'unknown') as CollabTaskKind,
      features: safeJsonParse<TurnRoutingFeatures>(row.features_json as string, {
        taskKind: 'unknown', isExplicitOpsCommand: false, isPureQuestion: false, isMicroEdit: false,
        textLength: 0, changedFilesCount: 0, moduleCount: 0, touchedHighRiskAreas: [],
        crossModule: false, largeScope: false, reworkCount: 0, explicitNamedAgent: false,
        hasActiveUnfinishedLifecycle: false,
      }),
      routedTier: String(row.routed_tier ?? 'L1') as CollabTier,
      manualOverride: Boolean(row.manual_override),
      appliedRuleIds: safeJsonParse<string[]>(row.applied_rule_ids_json as string, []),
      delegationsCount: Number(row.delegations_count ?? 0),
      adoptedFindingsCount: Number(row.adopted_findings_count ?? 0),
      rejectedFindingsCount: Number(row.rejected_findings_count ?? 0),
      cancelledOrWaivedCount: Number(row.cancelled_or_waived_count ?? 0),
      manualDispatchCount: Number(row.manual_dispatch_count ?? 0),
      reworkRounds: Number(row.rework_rounds ?? 0),
      totalDelegationMs: Number(row.total_delegation_ms ?? 0),
      totalDelegationTokens: Number(row.total_delegation_tokens ?? 0),
      ...(typeof row.correction_excerpt === 'string' && row.correction_excerpt ? { correctionExcerpt: row.correction_excerpt } : {}),
      ...(typeof row.outcome_label === 'string' && row.outcome_label ? { outcomeLabel: row.outcome_label as EpisodeOutcomeLabel } : {}),
      ...(typeof row.reward_score === 'number' && Number.isFinite(row.reward_score) ? { rewardScore: row.reward_score } : {}),
      ...(typeof row.dream_processed_at === 'string' && row.dream_processed_at ? { dreamProcessedAt: row.dream_processed_at } : {}),
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
    };
  }

  recordEpisode(input: {
    id?: string;
    projectId: string;
    workItemId: string;
    chainId?: string;
    roundNumber: number;
    primaryEngine: string;
    taskKind: CollabTaskKind;
    features: TurnRoutingFeatures;
    routedTier: CollabTier;
    manualOverride?: boolean;
    appliedRuleIds?: readonly string[];
  }): CollabEpisodeRecord {
    const id = input.id ?? `ep_${Date.now().toString(36)}_${randomUUID().slice(0, 6)}`;
    const nowIso = this.nowIso();
    this.db.prepare(`
      INSERT INTO collab_episodes (
        id, project_id, work_item_id, chain_id, round_number, primary_engine, task_kind,
        features_json, routed_tier, manual_override, applied_rule_ids_json, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      id,
      input.projectId,
      input.workItemId,
      input.chainId ?? null,
      Math.max(1, Math.trunc(input.roundNumber)),
      input.primaryEngine,
      input.taskKind,
      JSON.stringify(input.features),
      input.routedTier,
      input.manualOverride ? 1 : 0,
      JSON.stringify(input.appliedRuleIds ?? []),
      nowIso,
      nowIso,
    );
    return this.getEpisode(id)!;
  }

  getEpisode(id: string): CollabEpisodeRecord | undefined {
    const row = this.db.prepare('SELECT * FROM collab_episodes WHERE id = ?').get(id) as Record<string, unknown> | undefined;
    return row ? this.rowToEpisode(row) : undefined;
  }

  getLatestEpisodeForChain(chainId: string): CollabEpisodeRecord | undefined {
    const row = this.db.prepare(
      'SELECT * FROM collab_episodes WHERE chain_id = ? ORDER BY created_at DESC LIMIT 1',
    ).get(chainId) as Record<string, unknown> | undefined;
    return row ? this.rowToEpisode(row) : undefined;
  }

  getLatestEpisodeForWorkItem(workItemId: string): CollabEpisodeRecord | undefined {
    const row = this.db.prepare(
      'SELECT * FROM collab_episodes WHERE work_item_id = ? ORDER BY created_at DESC LIMIT 1',
    ).get(workItemId) as Record<string, unknown> | undefined;
    return row ? this.rowToEpisode(row) : undefined;
  }

  updateEpisode(
    id: string,
    patch: Partial<Pick<
      CollabEpisodeRecord,
      'delegationsCount' | 'adoptedFindingsCount' | 'rejectedFindingsCount' | 'cancelledOrWaivedCount'
      | 'manualDispatchCount' | 'reworkRounds' | 'totalDelegationMs' | 'totalDelegationTokens'
      | 'correctionExcerpt' | 'outcomeLabel' | 'rewardScore' | 'dreamProcessedAt'
    >>,
  ): CollabEpisodeRecord | undefined {
    const cur = this.getEpisode(id);
    if (!cur) return undefined;
    const nowIso = this.nowIso();
    this.db.prepare(`
      UPDATE collab_episodes SET
        delegations_count = ?,
        adopted_findings_count = ?,
        rejected_findings_count = ?,
        cancelled_or_waived_count = ?,
        manual_dispatch_count = ?,
        rework_rounds = ?,
        total_delegation_ms = ?,
        total_delegation_tokens = ?,
        correction_excerpt = ?,
        outcome_label = ?,
        reward_score = ?,
        dream_processed_at = ?,
        updated_at = ?
      WHERE id = ?
    `).run(
      patch.delegationsCount ?? cur.delegationsCount,
      patch.adoptedFindingsCount ?? cur.adoptedFindingsCount,
      patch.rejectedFindingsCount ?? cur.rejectedFindingsCount,
      patch.cancelledOrWaivedCount ?? cur.cancelledOrWaivedCount,
      patch.manualDispatchCount ?? cur.manualDispatchCount,
      patch.reworkRounds ?? cur.reworkRounds,
      patch.totalDelegationMs ?? cur.totalDelegationMs,
      patch.totalDelegationTokens ?? cur.totalDelegationTokens,
      patch.correctionExcerpt !== undefined ? patch.correctionExcerpt : (cur.correctionExcerpt ?? null),
      patch.outcomeLabel !== undefined ? patch.outcomeLabel : (cur.outcomeLabel ?? null),
      patch.rewardScore !== undefined ? patch.rewardScore : (cur.rewardScore ?? null),
      patch.dreamProcessedAt !== undefined ? patch.dreamProcessedAt : (cur.dreamProcessedAt ?? null),
      nowIso,
      id,
    );
    return this.getEpisode(id);
  }

  listRecentEpisodes(opts: { projectId?: string; limit?: number } = {}): CollabEpisodeRecord[] {
    const limit = clampInt(opts.limit ?? 50, 1, 500);
    const rows = opts.projectId
      ? this.db.prepare('SELECT * FROM collab_episodes WHERE project_id = ? ORDER BY created_at DESC LIMIT ?').all(opts.projectId, limit)
      : this.db.prepare('SELECT * FROM collab_episodes ORDER BY created_at DESC LIMIT ?').all(limit);
    return (rows as Record<string, unknown>[]).map(r => this.rowToEpisode(r));
  }

  countPendingDreamEpisodes(projectId?: string, settledOnly = false): { total: number; hasHighSignal: boolean } {
    const where: string[] = ['dream_processed_at IS NULL'];
    const params: string[] = [];
    if (projectId) {
      where.push('project_id = ?');
      params.push(projectId);
    }
    if (settledOnly) {
      where.push('outcome_label IS NOT NULL');
    }
    const row = this.db.prepare(`
      SELECT
        COUNT(*) AS total,
        SUM(CASE WHEN cancelled_or_waived_count > 0 OR manual_dispatch_count > 0 OR correction_excerpt IS NOT NULL THEN 1 ELSE 0 END) AS high_sig
      FROM collab_episodes WHERE ${where.join(' AND ')}
    `).get(...params) as { total?: number; high_sig?: number } | undefined;
    return { total: Number(row?.total ?? 0), hasHighSignal: Number(row?.high_sig ?? 0) > 0 };
  }

  listPendingDreamEpisodes(limit = 40, opts: { projectId?: string; settledOnly?: boolean } = {}): CollabEpisodeRecord[] {
    const where: string[] = ['dream_processed_at IS NULL'];
    const params: (string | number)[] = [];
    if (opts.projectId) {
      where.push('project_id = ?');
      params.push(opts.projectId);
    }
    if (opts.settledOnly) {
      where.push('outcome_label IS NOT NULL');
    }
    params.push(clampInt(limit, 1, 200));
    const rows = this.db.prepare(
      `SELECT * FROM collab_episodes WHERE ${where.join(' AND ')} ORDER BY created_at ASC LIMIT ?`,
    ).all(...params) as Record<string, unknown>[];
    return rows.map(r => this.rowToEpisode(r));
  }

  markEpisodesDreamProcessed(ids: readonly string[], processedAt = this.nowIso()): void {
    if (!ids.length) return;
    const stmt = this.db.prepare('UPDATE collab_episodes SET dream_processed_at = ?, updated_at = ? WHERE id = ?');
    for (const id of ids) stmt.run(processedAt, processedAt, id);
  }

  private rowToRouteStat(row: Record<string, unknown>): CollabRouteStat {
    return {
      statKey: String(row.stat_key),
      scope: row.scope === 'project' ? 'project' : 'global',
      ...(typeof row.project_id === 'string' && row.project_id ? { projectId: row.project_id } : {}),
      taskKind: (String(row.task_kind || '*') as CollabTaskKind | '*'),
      engine: String(row.engine),
      model: String(row.model),
      ...(typeof row.account_id === 'string' && row.account_id ? { accountId: row.account_id } : {}),
      sampleCount: Number(row.sample_count ?? 0),
      ewmaHitRate: Number(row.ewma_hit_rate ?? 0.5),
      ewmaReliability: Number(row.ewma_reliability ?? 1),
      ewmaLatencyMs: Number(row.ewma_latency_ms ?? 0),
      authBlockStreak: Number(row.auth_block_streak ?? 0),
      ...(typeof row.cooldown_until === 'string' && row.cooldown_until ? { cooldownUntil: row.cooldown_until } : {}),
      updatedAt: String(row.updated_at),
    };
  }

  getRouteStat(statKey: string): CollabRouteStat | undefined {
    const row = this.db.prepare('SELECT * FROM collab_route_stats WHERE stat_key = ?').get(statKey) as Record<string, unknown> | undefined;
    return row ? this.rowToRouteStat(row) : undefined;
  }

  upsertRouteStat(stat: CollabRouteStat): CollabRouteStat {
    this.db.prepare(`
      INSERT INTO collab_route_stats (
        stat_key, scope, project_id, task_kind, engine, model, account_id,
        sample_count, ewma_hit_rate, ewma_reliability, ewma_latency_ms,
        auth_block_streak, cooldown_until, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(stat_key) DO UPDATE SET
        sample_count = excluded.sample_count,
        ewma_hit_rate = excluded.ewma_hit_rate,
        ewma_reliability = excluded.ewma_reliability,
        ewma_latency_ms = excluded.ewma_latency_ms,
        auth_block_streak = excluded.auth_block_streak,
        cooldown_until = excluded.cooldown_until,
        updated_at = excluded.updated_at
    `).run(
      stat.statKey,
      stat.scope,
      stat.scope === 'project' ? (stat.projectId ?? '') : '',
      stat.taskKind,
      stat.engine,
      stat.model,
      stat.accountId ?? '',
      stat.sampleCount,
      stat.ewmaHitRate,
      stat.ewmaReliability,
      stat.ewmaLatencyMs,
      stat.authBlockStreak,
      stat.cooldownUntil ?? null,
      stat.updatedAt,
    );
    return stat;
  }

  listRouteStats(projectId?: string): CollabRouteStat[] {
    const rows = projectId
      ? this.db.prepare(
          "SELECT * FROM collab_route_stats WHERE scope = 'global' OR (scope = 'project' AND project_id = ?) ORDER BY sample_count DESC, updated_at DESC",
        ).all(projectId)
      : this.db.prepare('SELECT * FROM collab_route_stats ORDER BY sample_count DESC, updated_at DESC').all();
    return (rows as Record<string, unknown>[]).map(r => this.rowToRouteStat(r));
  }

  clearRouteCooldown(engine: string, accountId?: string): number {
    const nowIso = this.nowIso();
    const res = accountId
      ? this.db.prepare('UPDATE collab_route_stats SET cooldown_until = NULL, auth_block_streak = 0, updated_at = ? WHERE engine = ? AND account_id = ?').run(nowIso, engine, accountId)
      : this.db.prepare('UPDATE collab_route_stats SET cooldown_until = NULL, auth_block_streak = 0, updated_at = ? WHERE engine = ?').run(nowIso, engine);
    return Number(res.changes ?? 0);
  }

  private rowToRule(row: Record<string, unknown>): CollabBrainRule {
    const pathPatterns = safeJsonParse<string[] | undefined>(row.path_patterns_json as string | null, undefined);
    return {
      id: String(row.id),
      scope: row.scope === 'project' ? 'project' : 'global',
      ...(typeof row.project_id === 'string' && row.project_id ? { projectId: row.project_id } : {}),
      source: String(row.source) as CollabBrainRule['source'],
      status: String(row.status) as CollabBrainRule['status'],
      taskKinds: safeJsonParse<(CollabTaskKind | '*')[]>(row.task_kinds_json as string, ['*']),
      ...(pathPatterns?.length ? { pathPatterns } : {}),
      actionKind: String(row.action_kind) as CollabRuleActionKind,
      actionPayload: safeJsonParse<Record<string, unknown>>(row.action_payload_json as string, {}),
      summary: String(row.summary),
      confidence: Number(row.confidence ?? 0.6),
      evidenceEpisodeIds: safeJsonParse<string[]>(row.evidence_episode_ids_json as string, []),
      hitCount: Number(row.hit_count ?? 0),
      positiveHits: Number(row.positive_hits ?? 0),
      negativeHits: Number(row.negative_hits ?? 0),
      ...(typeof row.last_hit_at === 'string' && row.last_hit_at ? { lastHitAt: row.last_hit_at } : {}),
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
    };
  }

  listRules(opts: { projectId?: string; includeSeeds?: boolean; includeDeleted?: boolean } = {}): CollabBrainRule[] {
    const rows = opts.projectId
      ? this.db.prepare(
          "SELECT * FROM collab_brain_rules WHERE scope = 'global' OR (scope = 'project' AND project_id = ?) ORDER BY updated_at DESC",
        ).all(opts.projectId)
      : this.db.prepare('SELECT * FROM collab_brain_rules ORDER BY updated_at DESC').all();
    const stored = (rows as Record<string, unknown>[]).map(r => this.rowToRule(r));
    const storedIds = new Set(stored.map(r => r.id));
    const merged: CollabBrainRule[] = [...stored];
    if (opts.includeSeeds !== false) {
      for (const seed of BUILTIN_SEED_RULES) {
        if (!storedIds.has(seed.id)) merged.push({ ...seed, taskKinds: [...seed.taskKinds], ...(seed.pathPatterns ? { pathPatterns: [...seed.pathPatterns] } : {}), actionPayload: { ...seed.actionPayload } });
      }
    }
    return opts.includeDeleted ? merged : merged.filter(r => r.status !== 'deleted');
  }

  getRule(id: string): CollabBrainRule | undefined {
    const row = this.db.prepare('SELECT * FROM collab_brain_rules WHERE id = ?').get(id) as Record<string, unknown> | undefined;
    if (row) return this.rowToRule(row);
    const seed = BUILTIN_SEED_RULES.find(s => s.id === id);
    return seed ? { ...seed, taskKinds: [...seed.taskKinds], ...(seed.pathPatterns ? { pathPatterns: [...seed.pathPatterns] } : {}), actionPayload: { ...seed.actionPayload } } : undefined;
  }

  upsertRule(input: {
    id?: string;
    scope: 'global' | 'project';
    projectId?: string;
    source: CollabBrainRule['source'];
    status?: CollabBrainRule['status'];
    taskKinds: readonly (CollabTaskKind | '*')[];
    pathPatterns?: readonly string[];
    actionKind: CollabRuleActionKind;
    actionPayload: Record<string, unknown>;
    summary: string;
    confidence?: number;
    evidenceEpisodeIds?: readonly string[];
  }, opts: { allowOverwritePinned?: boolean } = {}): CollabBrainRule | undefined {
    const id = input.id?.trim() || `rule_${Date.now().toString(36)}_${randomUUID().slice(0, 6)}`;
    const existing = this.getRule(id);
    if (existing?.status === 'pinned' && !opts.allowOverwritePinned && input.source !== 'user') {
      return existing;
    }
    const nowIso = this.nowIso();
    const projectId = input.scope === 'project' ? (input.projectId?.trim() ?? '') : '';
    const status = input.status ?? (existing?.status === 'pinned' ? 'pinned' : 'active');
    const confidence = Math.max(0, Math.min(1, input.confidence ?? existing?.confidence ?? 0.65));
    const mergedEvidence = [...new Set([...(existing?.evidenceEpisodeIds ?? []), ...(input.evidenceEpisodeIds ?? [])])].slice(-20);
    const summary = input.summary.replace(/\s+/g, ' ').trim().slice(0, 160);
    if (!summary) return undefined;
    this.db.prepare(`
      INSERT INTO collab_brain_rules (
        id, scope, project_id, source, status, task_kinds_json, path_patterns_json,
        action_kind, action_payload_json, summary, confidence, evidence_episode_ids_json,
        hit_count, positive_hits, negative_hits, last_hit_at, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        scope = excluded.scope,
        project_id = excluded.project_id,
        source = excluded.source,
        status = excluded.status,
        task_kinds_json = excluded.task_kinds_json,
        path_patterns_json = excluded.path_patterns_json,
        action_kind = excluded.action_kind,
        action_payload_json = excluded.action_payload_json,
        summary = excluded.summary,
        confidence = excluded.confidence,
        evidence_episode_ids_json = excluded.evidence_episode_ids_json,
        updated_at = excluded.updated_at
    `).run(
      id,
      input.scope,
      projectId,
      input.source,
      status,
      JSON.stringify(input.taskKinds.length ? input.taskKinds : ['*']),
      input.pathPatterns?.length ? JSON.stringify(input.pathPatterns) : null,
      input.actionKind,
      JSON.stringify(input.actionPayload ?? {}),
      summary,
      confidence,
      JSON.stringify(mergedEvidence),
      existing?.hitCount ?? 0,
      existing?.positiveHits ?? 0,
      existing?.negativeHits ?? 0,
      existing?.lastHitAt ?? null,
      existing?.createdAt ?? nowIso,
      nowIso,
    );
    return this.getRule(id);
  }

  setRuleStatus(id: string, status: CollabBrainRule['status'], opts: { actorIsUser?: boolean } = {}): CollabBrainRule | undefined {
    const existing = this.getRule(id);
    if (!existing) return undefined;
    if (existing.status === 'pinned' && !opts.actorIsUser && status !== 'pinned') {
      return existing;
    }
    // 支持对出厂先验规则写入影子覆写（锁定或软删除）
    return this.upsertRule({
      id: existing.id,
      scope: existing.scope,
      projectId: existing.projectId,
      source: existing.source,
      status,
      taskKinds: existing.taskKinds,
      pathPatterns: existing.pathPatterns,
      actionKind: existing.actionKind,
      actionPayload: existing.actionPayload,
      summary: existing.summary,
      confidence: existing.confidence,
      evidenceEpisodeIds: existing.evidenceEpisodeIds,
    }, { allowOverwritePinned: Boolean(opts.actorIsUser) });
  }

  adjustRuleConfidence(id: string, delta: number, evidenceEpisodeIds?: readonly string[]): CollabBrainRule | undefined {
    const existing = this.getRule(id);
    if (!existing || existing.status === 'pinned' || existing.status === 'deleted') return existing;
    const nextConf = Math.max(0.05, Math.min(1, existing.confidence + delta));
    const nextStatus = nextConf < 0.35 ? 'deprecated' : existing.status;
    return this.upsertRule({
      ...existing,
      confidence: nextConf,
      status: nextStatus,
      evidenceEpisodeIds: [...(existing.evidenceEpisodeIds ?? []), ...(evidenceEpisodeIds ?? [])],
    });
  }

  recordRuleHits(ruleIds: readonly string[], feedback?: 'positive' | 'negative'): void {
    if (!ruleIds.length) return;
    const nowIso = this.nowIso();
    for (const id of ruleIds) {
      const row = this.db.prepare('SELECT id FROM collab_brain_rules WHERE id = ?').get(id);
      if (!row) continue;
      this.db.prepare(`
        UPDATE collab_brain_rules SET
          hit_count = hit_count + 1,
          positive_hits = positive_hits + ?,
          negative_hits = negative_hits + ?,
          last_hit_at = ?,
          updated_at = ?
        WHERE id = ?
      `).run(feedback === 'positive' ? 1 : 0, feedback === 'negative' ? 1 : 0, nowIso, nowIso, id);
    }
  }

  private rowToMutation(row: Record<string, unknown>): CollabPolicyMutationRecord {
    return {
      id: String(row.id),
      version: Number(row.version),
      ...(typeof row.parent_version === 'number' ? { parentVersion: row.parent_version } : {}),
      targetKind: String(row.target_kind) as CollabMutationTargetKind,
      scope: row.scope === 'project' ? 'project' : 'global',
      projectId: String(row.project_id ?? ''),
      status: String(row.status) as CollabMutationStatus,
      rationale: String(row.rationale ?? ''),
      patch: safeJsonParse<Record<string, unknown>>(row.patch_json as string, {}),
      replayReport: safeJsonParse<OfflineReplayReport | undefined>(row.replay_report_json as string | null, undefined),
      canaryBudget: Number(row.canary_budget ?? 10),
      canarySamples: Number(row.canary_samples ?? 0),
      canaryMetrics: safeJsonParse<CollabCanaryMetrics | undefined>(row.canary_metrics_json as string | null, undefined),
      ...(typeof row.dream_run_id === 'string' && row.dream_run_id ? { dreamRunId: row.dream_run_id } : {}),
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
    };
  }

  listMutations(opts: { projectId?: string; targetKind?: CollabMutationTargetKind; limit?: number } = {}): CollabPolicyMutationRecord[] {
    const limit = clampInt(opts.limit ?? 30, 1, 100);
    let sql = 'SELECT * FROM collab_policy_mutations WHERE 1=1';
    const params: (string | number)[] = [];
    if (opts.projectId) {
      sql += " AND (scope = 'global' OR (scope = 'project' AND project_id = ?))";
      params.push(opts.projectId);
    }
    if (opts.targetKind) {
      sql += ' AND target_kind = ?';
      params.push(opts.targetKind);
    }
    sql += ' ORDER BY version DESC, created_at DESC LIMIT ?';
    params.push(limit);
    const rows = this.db.prepare(sql).all(...params) as Record<string, unknown>[];
    return rows.map(r => this.rowToMutation(r));
  }

  getMutation(id: string): CollabPolicyMutationRecord | undefined {
    const row = this.db.prepare('SELECT * FROM collab_policy_mutations WHERE id = ?').get(id) as Record<string, unknown> | undefined;
    return row ? this.rowToMutation(row) : undefined;
  }

  createMutation(input: {
    targetKind: CollabMutationTargetKind;
    scope: 'global' | 'project';
    projectId?: string;
    status: CollabMutationStatus;
    rationale: string;
    patch: Record<string, unknown>;
    replayReport?: OfflineReplayReport;
    canaryBudget?: number;
    canaryMetrics?: CollabCanaryMetrics;
    dreamRunId?: string;
  }): CollabPolicyMutationRecord {
    return this.runInTx(() => {
      const projectId = input.scope === 'project' ? (input.projectId?.trim() ?? '') : '';
      const maxRow = this.db.prepare(
        'SELECT MAX(version) AS v FROM collab_policy_mutations WHERE target_kind = ? AND scope = ? AND project_id = ?',
      ).get(input.targetKind, input.scope, projectId) as { v: number | null } | undefined;
      const activeRow = this.db.prepare(
        "SELECT version FROM collab_policy_mutations WHERE target_kind = ? AND scope = ? AND project_id = ? AND status = 'active' ORDER BY version DESC LIMIT 1",
      ).get(input.targetKind, input.scope, projectId) as { version?: number } | undefined;
      const nowIso = this.nowIso();
      // 同作用域同时只允许存在一个在途 Canary，避免多重灰测回滚时恢复到过期灰测版本
      if (input.status === 'canary') {
        this.db.prepare(
          "UPDATE collab_policy_mutations SET status = 'rolled_back', updated_at = ? WHERE target_kind = ? AND scope = ? AND project_id = ? AND status = 'canary'",
        ).run(nowIso, input.targetKind, input.scope, projectId);
      }
      const version = (maxRow?.v ?? 0) + 1;
      const id = `mut_${Date.now().toString(36)}_${randomUUID().slice(0, 6)}`;
      this.db.prepare(`
        INSERT INTO collab_policy_mutations (
          id, version, parent_version, target_kind, scope, project_id, status,
          rationale, patch_json, replay_report_json, canary_budget, canary_samples,
          canary_metrics_json, dream_run_id, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?)
      `).run(
        id,
        version,
        activeRow?.version ?? null,
        input.targetKind,
        input.scope,
        projectId,
        input.status,
        input.rationale.slice(0, 500),
        JSON.stringify(input.patch),
        input.replayReport ? JSON.stringify(input.replayReport) : null,
        clampInt(input.canaryBudget ?? 10, 3, 50),
        input.canaryMetrics ? JSON.stringify(input.canaryMetrics) : null,
        input.dreamRunId ?? null,
        nowIso,
        nowIso,
      );
      return this.getMutation(id)!;
    });
  }

  updateMutation(
    id: string,
    patch: Partial<Pick<CollabPolicyMutationRecord, 'status' | 'canarySamples' | 'canaryMetrics' | 'rationale'>>,
  ): CollabPolicyMutationRecord | undefined {
    const cur = this.getMutation(id);
    if (!cur) return undefined;
    const nowIso = this.nowIso();
    this.db.prepare(`
      UPDATE collab_policy_mutations SET
        status = ?, canary_samples = ?, canary_metrics_json = ?, rationale = ?, updated_at = ?
      WHERE id = ?
    `).run(
      patch.status ?? cur.status,
      patch.canarySamples ?? cur.canarySamples,
      patch.canaryMetrics !== undefined ? JSON.stringify(patch.canaryMetrics) : (cur.canaryMetrics ? JSON.stringify(cur.canaryMetrics) : null),
      patch.rationale ?? cur.rationale,
      nowIso,
      id,
    );
    return this.getMutation(id);
  }

  activateMutation(id: string): CollabPolicyMutationRecord | undefined {
    const target = this.getMutation(id);
    if (!target) return undefined;
    if (target.status === 'rejected' || target.replayReport?.passed === false) {
      throw new Error('未通过离线回放门禁或已拒绝的策略版本禁止启用');
    }
    return this.runInTx(() => {
      const nowIso = this.nowIso();
      this.db.prepare(`
        UPDATE collab_policy_mutations
        SET status = 'rolled_back', updated_at = ?
        WHERE target_kind = ? AND scope = ? AND project_id = ? AND status IN ('active', 'canary') AND id != ?
      `).run(nowIso, target.targetKind, target.scope, target.projectId, id);
      return this.updateMutation(id, { status: 'active' });
    });
  }

  rollbackMutation(id: string, reason?: string): CollabPolicyMutationRecord | undefined {
    const target = this.getMutation(id);
    if (!target) return undefined;
    return this.runInTx(() => {
      const updated = this.updateMutation(id, {
        status: 'rolled_back',
        ...(reason ? { rationale: `${target.rationale}（已回滚：${reason}）`.slice(0, 500) } : {}),
      });
      if (target.parentVersion) {
        const parent = this.db.prepare(
          'SELECT id, status FROM collab_policy_mutations WHERE target_kind = ? AND scope = ? AND project_id = ? AND version = ? LIMIT 1',
        ).get(target.targetKind, target.scope, target.projectId, target.parentVersion) as { id?: string; status?: string } | undefined;
        if (parent?.id && parent.status !== 'rejected') {
          this.updateMutation(parent.id, { status: 'active' });
        }
      }
      return updated;
    });
  }

  getScopeRouterWeights(scope: 'global' | 'project', projectId?: string): Partial<RouterWeights> {
    const row = scope === 'project'
      ? (projectId
        ? this.db.prepare(
            "SELECT patch_json FROM collab_policy_mutations WHERE target_kind = 'router_weights' AND scope = 'project' AND project_id = ? AND status IN ('canary', 'active') ORDER BY CASE status WHEN 'canary' THEN 0 ELSE 1 END, version DESC LIMIT 1",
          ).get(projectId) as { patch_json?: string } | undefined
        : undefined)
      : this.db.prepare(
          "SELECT patch_json FROM collab_policy_mutations WHERE target_kind = 'router_weights' AND scope = 'global' AND status IN ('canary', 'active') ORDER BY CASE status WHEN 'canary' THEN 0 ELSE 1 END, version DESC LIMIT 1",
        ).get() as { patch_json?: string } | undefined;
    return sanitizeRouterWeightsPatch(safeJsonParse<Record<string, unknown>>(row?.patch_json, {}));
  }

  getActiveRouterWeights(projectId?: string): RouterWeights {
    return {
      ...DEFAULT_ROUTER_WEIGHTS,
      ...this.getScopeRouterWeights('global'),
      ...(projectId ? this.getScopeRouterWeights('project', projectId) : {}),
    };
  }

  getActiveCanaryMutation(targetKind: CollabMutationTargetKind, projectId?: string): CollabPolicyMutationRecord | undefined {
    const row = projectId
      ? this.db.prepare(
          "SELECT * FROM collab_policy_mutations WHERE target_kind = ? AND status = 'canary' AND (scope = 'global' OR project_id = ?) ORDER BY CASE scope WHEN 'project' THEN 0 ELSE 1 END, version DESC LIMIT 1",
        ).get(targetKind, projectId)
      : this.db.prepare(
          "SELECT * FROM collab_policy_mutations WHERE target_kind = ? AND status = 'canary' AND scope = 'global' ORDER BY version DESC LIMIT 1",
        ).get(targetKind);
    return row ? this.rowToMutation(row as Record<string, unknown>) : undefined;
  }

  private rowToDreamRun(row: Record<string, unknown>): CollabDreamRunRecord {
    return {
      id: String(row.id),
      trigger: String(row.trigger) as CollabDreamTrigger,
      status: String(row.status) as CollabDreamRunStatus,
      ...(typeof row.engine === 'string' && row.engine ? { engine: row.engine } : {}),
      ...(typeof row.account_id === 'string' && row.account_id ? { accountId: row.account_id } : {}),
      ...(typeof row.model === 'string' && row.model ? { model: row.model } : {}),
      ...(typeof row.effort === 'string' && row.effort ? { effort: row.effort } : {}),
      episodesAnalyzed: Number(row.episodes_analyzed ?? 0),
      rulesAdded: Number(row.rules_added ?? 0),
      rulesUpdated: Number(row.rules_updated ?? 0),
      rulesDeprecated: Number(row.rules_deprecated ?? 0),
      mutationsProposed: Number(row.mutations_proposed ?? 0),
      ...(typeof row.input_tokens === 'number' ? { inputTokens: row.input_tokens } : {}),
      ...(typeof row.output_tokens === 'number' ? { outputTokens: row.output_tokens } : {}),
      ...(typeof row.duration_ms === 'number' ? { durationMs: row.duration_ms } : {}),
      ...(typeof row.summary === 'string' && row.summary ? { summary: row.summary } : {}),
      ...(typeof row.error === 'string' && row.error ? { error: row.error } : {}),
      startedAt: String(row.started_at),
      ...(typeof row.finished_at === 'string' && row.finished_at ? { finishedAt: row.finished_at } : {}),
    };
  }

  createDreamRun(input: {
    trigger: CollabDreamTrigger;
    engine?: string;
    model?: string;
    effort?: string;
  }): CollabDreamRunRecord {
    const id = `drm_${Date.now().toString(36)}_${randomUUID().slice(0, 6)}`;
    const nowIso = this.nowIso();
    this.db.prepare(`
      INSERT INTO collab_dream_runs (id, trigger, status, engine, model, effort, started_at)
      VALUES (?, ?, 'running', ?, ?, ?, ?)
    `).run(id, input.trigger, input.engine ?? null, input.model ?? null, input.effort ?? null, nowIso);
    return this.getDreamRun(id)!;
  }

  getDreamRun(id: string): CollabDreamRunRecord | undefined {
    const row = this.db.prepare('SELECT * FROM collab_dream_runs WHERE id = ?').get(id) as Record<string, unknown> | undefined;
    return row ? this.rowToDreamRun(row) : undefined;
  }

  updateDreamRun(
    id: string,
    patch: Partial<Omit<CollabDreamRunRecord, 'id' | 'trigger' | 'startedAt'>>,
  ): CollabDreamRunRecord | undefined {
    const cur = this.getDreamRun(id);
    if (!cur) return undefined;
    this.db.prepare(`
      UPDATE collab_dream_runs SET
        status = ?, engine = ?, account_id = ?, model = ?, effort = ?,
        episodes_analyzed = ?, rules_added = ?, rules_updated = ?, rules_deprecated = ?,
        mutations_proposed = ?, input_tokens = ?, output_tokens = ?, duration_ms = ?,
        summary = ?, error = ?, finished_at = ?
      WHERE id = ?
    `).run(
      patch.status ?? cur.status,
      patch.engine ?? cur.engine ?? null,
      patch.accountId ?? cur.accountId ?? null,
      patch.model ?? cur.model ?? null,
      patch.effort ?? cur.effort ?? null,
      patch.episodesAnalyzed ?? cur.episodesAnalyzed,
      patch.rulesAdded ?? cur.rulesAdded,
      patch.rulesUpdated ?? cur.rulesUpdated,
      patch.rulesDeprecated ?? cur.rulesDeprecated,
      patch.mutationsProposed ?? cur.mutationsProposed,
      patch.inputTokens ?? cur.inputTokens ?? null,
      patch.outputTokens ?? cur.outputTokens ?? null,
      patch.durationMs ?? cur.durationMs ?? null,
      patch.summary ?? cur.summary ?? null,
      patch.error ?? cur.error ?? null,
      patch.finishedAt ?? cur.finishedAt ?? null,
      id,
    );
    return this.getDreamRun(id);
  }

  listDreamRuns(limit = 20): CollabDreamRunRecord[] {
    const rows = this.db.prepare(
      'SELECT * FROM collab_dream_runs ORDER BY started_at DESC LIMIT ?',
    ).all(clampInt(limit, 1, 100)) as Record<string, unknown>[];
    return rows.map(r => this.rowToDreamRun(r));
  }

  getTodayDreamUsage(nowMs = this.now()): { runsToday: number; tokensToday: number } {
    const dayPrefix = new Date(nowMs).toISOString().slice(0, 10);
    // 统计今日所有实际发起的模型反思（含失败但已调用模型/消耗 Token 的记录），防失败重试绕过每日上限
    const row = this.db.prepare(`
      SELECT
        COUNT(*) AS runs,
        COALESCE(SUM(COALESCE(input_tokens, 0) + COALESCE(output_tokens, 0)), 0) AS tokens
      FROM collab_dream_runs
      WHERE substr(started_at, 1, 10) = ?
        AND (status IN ('running', 'completed') OR engine IS NOT NULL OR COALESCE(input_tokens, 0) + COALESCE(output_tokens, 0) > 0)
    `).get(dayPrefix) as { runs?: number; tokens?: number } | undefined;
    return {
      runsToday: Number(row?.runs ?? 0),
      tokensToday: Number(row?.tokens ?? 0),
    };
  }

  exportBrainSnapshot(opts: { projectId?: string; playbookOnly?: boolean } = {}): CollabBrainExportPayload {
    const playbookOnly = Boolean(opts.playbookOnly);
    const cleanProjectId = opts.projectId?.trim() || undefined;
    if (playbookOnly && !cleanProjectId) {
      throw new Error('导出项目协作规范（playbook）必须指定有效的 projectId');
    }
    const rules = this.listRules({ projectId: cleanProjectId, includeSeeds: false, includeDeleted: false })
      .filter(r => r.status === 'active' || r.status === 'pinned')
      .filter(r => !playbookOnly || (r.scope === 'project' && r.projectId === cleanProjectId))
      .map(r => {
        const cleanPaths = sanitizeRelativePathPatterns(r.pathPatterns);
        return {
          id: r.id,
          scope: playbookOnly ? 'project' as const : r.scope,
          taskKinds: [...r.taskKinds],
          ...(cleanPaths.length ? { pathPatterns: cleanPaths } : {}),
          actionKind: r.actionKind,
          actionPayload: sanitizeActionPayloadForExport(r.actionKind, r.actionPayload),
          summary: sanitizeFreeTextForShare(r.summary, 160),
          confidence: Number(r.confidence.toFixed(3)),
          ...(r.status === 'pinned' ? { pinned: true } : {}),
        };
      })
      .filter(r => Boolean(r.summary));
    const weights = playbookOnly
      ? this.getScopeRouterWeights('project', cleanProjectId)
      : this.getActiveRouterWeights(cleanProjectId);
    const cleanRiskPatterns = sanitizeRelativePathPatterns(weights.highRiskPathPatterns);
    const routerWeights: Partial<RouterWeights> = {
      ...(weights.l2FileThreshold !== undefined ? { l2FileThreshold: weights.l2FileThreshold } : {}),
      ...(weights.l3FileThreshold !== undefined ? { l3FileThreshold: weights.l3FileThreshold } : {}),
      ...(weights.l2ModuleThreshold !== undefined ? { l2ModuleThreshold: weights.l2ModuleThreshold } : {}),
      ...(weights.l3ModuleThreshold !== undefined ? { l3ModuleThreshold: weights.l3ModuleThreshold } : {}),
      ...(weights.reworkThreshold !== undefined ? { reworkThreshold: weights.reworkThreshold } : {}),
      ...(cleanRiskPatterns.length ? { highRiskPathPatterns: cleanRiskPatterns } : {}),
    };
    return {
      schemaVersion: 1,
      kind: playbookOnly ? 'armil-collab-playbook' : 'armil-collab-brain',
      exportedAt: this.nowIso(),
      rules,
      ...(Object.keys(routerWeights).length ? { routerWeights } : {}),
    };
  }

  importBrainSnapshot(raw: unknown, opts: { projectId?: string } = {}): { importedRules: number; skippedPinned: number } {
    const parsed = BrainImportSchema.parse(raw);
    const cleanProjectId = opts.projectId?.trim() || undefined;
    if (parsed.kind === 'armil-collab-playbook' && !cleanProjectId) {
      throw new Error('导入项目协作规范（playbook）必须指定目标项目');
    }
    let importedRules = 0;
    let skippedPinned = 0;
    for (const rule of parsed.rules) {
      const scope: 'global' | 'project' = parsed.kind === 'armil-collab-playbook'
        ? 'project'
        : (rule.scope ?? (cleanProjectId ? 'project' : 'global'));
      if (scope === 'project' && !cleanProjectId) continue;
      const targetProjectId = scope === 'project' ? cleanProjectId! : '';
      const existingByRaw = this.getRule(rule.id);
      const crossScopeCollision = Boolean(
        existingByRaw && (existingByRaw.scope !== scope || (existingByRaw.projectId ?? '') !== targetProjectId),
      );
      const nsPrefix = scope === 'project'
        ? `p_${createHash('sha256').update(targetProjectId).digest('hex').slice(0, 8)}:`
        : 'g:';
      const targetId = crossScopeCollision ? `${nsPrefix}${rule.id}`.slice(0, 80) : rule.id;
      const existing = this.getRule(targetId);
      if (existing?.status === 'pinned') {
        skippedPinned++;
        continue;
      }
      const cleanSummary = sanitizeFreeTextForShare(rule.summary, 160);
      if (!cleanSummary) continue;
      const cleanPaths = sanitizeRelativePathPatterns(rule.pathPatterns);
      // 外部导入绝不自动获得用户 pinned 锁定权限，统一以 active 进入待观测态
      const saved = this.upsertRule({
        id: targetId,
        scope,
        projectId: scope === 'project' ? cleanProjectId : undefined,
        source: 'imported',
        status: 'active',
        taskKinds: rule.taskKinds,
        ...(cleanPaths.length ? { pathPatterns: cleanPaths } : {}),
        actionKind: rule.actionKind,
        actionPayload: sanitizeActionPayloadForExport(rule.actionKind, rule.actionPayload),
        summary: cleanSummary,
        confidence: rule.confidence ?? 0.65,
      });
      if (saved) importedRules++;
    }
    if (parsed.routerWeights) {
      const cleanWeights = sanitizeRouterWeightsPatch(parsed.routerWeights);
      if (Object.keys(cleanWeights).length > 0) {
        const scope = parsed.kind === 'armil-collab-playbook' ? 'project' : 'global';
        // 导入的权重保持 pending_review，不绕过离线回放门禁直接激活
        this.createMutation({
          targetKind: 'router_weights',
          scope,
          projectId: scope === 'project' ? cleanProjectId : undefined,
          status: 'pending_review',
          rationale: `来自${parsed.kind === 'armil-collab-playbook' ? '项目协作规范' : '协作大脑快照'}导入的路由权重提案（需审阅后启用）`,
          patch: cleanWeights as Record<string, unknown>,
        });
      }
    }
    return { importedRules, skippedPinned };
  }

  resetBrain(opts: { scope: 'all' } | { scope: 'project'; projectId: string }): { cleared: true } {
    if (!opts || (opts.scope !== 'all' && opts.scope !== 'project')) {
      throw new Error('重置范围无效，必须显式指定 scope: "all" 或 scope: "project"');
    }
    if (opts.scope === 'project') {
      const cleanProjectId = typeof opts.projectId === 'string' ? opts.projectId.trim() : '';
      if (!cleanProjectId) {
        throw new Error('按项目重置协作大脑必须提供非空的 projectId');
      }
      return this.runInTx(() => {
        this.db.prepare("DELETE FROM collab_brain_rules WHERE scope = 'project' AND project_id = ?").run(cleanProjectId);
        this.db.prepare("DELETE FROM collab_route_stats WHERE scope = 'project' AND project_id = ?").run(cleanProjectId);
        this.db.prepare("DELETE FROM collab_policy_mutations WHERE scope = 'project' AND project_id = ?").run(cleanProjectId);
        this.db.prepare('DELETE FROM collab_episodes WHERE project_id = ?').run(cleanProjectId);
        this.bumpEpoch();
        return { cleared: true as const };
      });
    }
    return this.runInTx(() => {
      this.db.prepare('DELETE FROM collab_brain_rules').run();
      this.db.prepare('DELETE FROM collab_route_stats').run();
      this.db.prepare('DELETE FROM collab_policy_mutations').run();
      this.db.prepare('DELETE FROM collab_episodes').run();
      this.db.prepare('DELETE FROM collab_dream_runs').run();
      this.bumpEpoch();
      return { cleared: true as const };
    });
  }

  /** 启动对账：将上次核心异常退出遗留的 running 反思记录标记为 failed，避免 UI 永久卡在运行中 */
  failStaleRunningDreamRuns(reason = '核心重启，上次反思未完成'): number {
    const finishedAt = new Date(this.now()).toISOString();
    const res = this.db.prepare(`
      UPDATE collab_dream_runs
      SET status = 'failed', error = ?, finished_at = ?
      WHERE status = 'running'
    `).run(reason.slice(0, 400), finishedAt);
    return Number(res.changes ?? 0);
  }

  buildOverview(
    projectId?: string,
    opts: { forDevice?: boolean; modelReflectorAvailable?: boolean; supportedReflectorEngines?: readonly string[] } = {},
  ): CollabBrainOverview {
    const forDevice = Boolean(opts.forDevice);
    const settings = this.getSettings();
    const today = this.getTodayDreamUsage();
    const rawRules = this.listRules({ projectId, includeSeeds: true, includeDeleted: false });
    const rules = forDevice
      ? rawRules.map(r => ({
          ...r,
          summary: sanitizeFreeTextForShare(r.summary, 160),
          actionPayload: sanitizeActionPayloadForExport(r.actionKind, r.actionPayload),
        }))
      : rawRules;
    const rawRouteStats = this.listRouteStats(projectId);
    const routeStats = forDevice
      ? rawRouteStats.map(s => ({
          ...s,
          statKey: [s.scope, s.projectId ?? '', s.taskKind, s.engine, s.model].map(encodeURIComponent).join('|'),
          accountId: undefined,
        }))
      : rawRouteStats;
    const mutations = this.listMutations({ projectId, limit: 20 });
    const dreamRuns = this.listDreamRuns(15);
    if (forDevice) {
      delete settings.reflectorAccountId;
      for (const run of dreamRuns) delete run.accountId;
    }
    const nowMs = this.now();
    const pendingRow = this.db.prepare('SELECT COUNT(*) AS cnt FROM collab_episodes WHERE dream_processed_at IS NULL').get() as { cnt?: number } | undefined;
    const epStats = projectId
      ? this.db.prepare(`
          SELECT
            COUNT(*) AS total,
            SUM(CASE WHEN outcome_label = 'tp' THEN 1 ELSE 0 END) AS tp,
            SUM(CASE WHEN outcome_label = 'fp' THEN 1 ELSE 0 END) AS fp,
            SUM(CASE WHEN outcome_label = 'fn' THEN 1 ELSE 0 END) AS fn
          FROM collab_episodes WHERE project_id = ?
        `).get(projectId) as Record<string, number | null> | undefined
      : this.db.prepare(`
          SELECT
            COUNT(*) AS total,
            SUM(CASE WHEN outcome_label = 'tp' THEN 1 ELSE 0 END) AS tp,
            SUM(CASE WHEN outcome_label = 'fp' THEN 1 ELSE 0 END) AS fp,
            SUM(CASE WHEN outcome_label = 'fn' THEN 1 ELSE 0 END) AS fn
          FROM collab_episodes
        `).get() as Record<string, number | null> | undefined;
    return {
      modelReflectorAvailable: Boolean(opts.modelReflectorAvailable),
      ...(opts.supportedReflectorEngines ? { supportedReflectorEngines: [...opts.supportedReflectorEngines] } : {}),
      settings,
      todayUsage: {
        runsToday: today.runsToday,
        tokensToday: today.tokensToday,
        dailyMaxRuns: settings.dailyMaxRuns,
        dailyTokenBudget: settings.dailyTokenBudget,
      },
      pendingEpisodesCount: Number(pendingRow?.cnt ?? 0),
      rules,
      routeStats,
      mutations,
      dreamRuns,
      activeRouterWeights: this.getActiveRouterWeights(projectId),
      summary: {
        activeRulesCount: rules.filter(r => r.status === 'active').length,
        pinnedRulesCount: rules.filter(r => r.status === 'pinned').length,
        coolingRoutesCount: routeStats.filter(s => s.cooldownUntil && Date.parse(s.cooldownUntil) > nowMs).length,
        totalEpisodesCount: Number(epStats?.total ?? 0),
        tpCount: Number(epStats?.tp ?? 0),
        fpCount: Number(epStats?.fp ?? 0),
        fnCount: Number(epStats?.fn ?? 0),
      },
    };
  }
}
