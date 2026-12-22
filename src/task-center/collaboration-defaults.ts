/**
 * 自主协作全局 / 项目默认策略（SQLite 持久化 + 纯清洗规则）。
 *
 * 原则：
 * 1. 默认策略一律按 V3 语义归一化，缺省 `version` 不得丢失 `allowedAgentIds: []`、`excludedAgentIds` 或 `confirmation`；
 * 2. 缺省 `strategyScope` 按 `turn` 处理，绝不把单轮临时交付复核污染进长期默认；
 * 3. 当来源会话处于单轮临时复核（`strategyScope === 'turn'`）时，若其 `returnAfterTurn` 含长期复核（`strategyScope === 'session'`），
 *    或调用方传入已有默认复核基线，则保留长期复核，避免单轮临时操作抹掉既有长期复核；
 * 4. 读取按 `project:<projectId>` → `global` 级联回退，确保跨项目、跨端（桌面 / 移动端）与快照转交一致生效。
 */
import type { DatabaseSync } from 'node:sqlite';
import {
  normalizeCollaborationPolicy,
  type SessionCollaborationPolicy,
} from './delegation.js';

export type CollaborationDefaultScope = 'global' | 'project';

export type CollaborationDefaultPolicyInput = Omit<
  SessionCollaborationPolicy,
  'maxDepth' | 'revision' | 'turnBinding' | 'returnAfterTurn' | 'strategyActivatedAt'
>;

export interface StoredCollaborationDefault {
  policy: SessionCollaborationPolicy;
  scope: CollaborationDefaultScope;
}

export function collaborationDefaultScopeKey(scope: CollaborationDefaultScope = 'global', projectId?: string): string {
  if (scope === 'project') {
    const clean = projectId?.trim();
    if (!clean) throw new Error('项目级默认策略必须指定 projectId');
    return `project:${clean}`;
  }
  return 'global';
}

/** 剥离会话运行时态与单轮临时复核，生成可安全作为新会话起点的 V3 持久默认策略 */
export function sanitizeCollaborationDefaultPolicy(
  raw?: Partial<SessionCollaborationPolicy> | null,
  options: { preserveReviewFrom?: Partial<SessionCollaborationPolicy> | null } = {},
): SessionCollaborationPolicy {
  const normalized = normalizeCollaborationPolicy(
    {
      ...(raw ?? { enabled: false, processEnabled: false }),
      version: 3,
    },
    { defaultStrategyScope: 'turn' },
  );
  const processEnabled = normalized.processEnabled ?? (normalized.enabled && normalized.strategy === 'auto');
  const isTurnReview = normalized.strategy !== 'auto' && normalized.strategyScope !== 'session';
  const persistentReview = normalized.strategy !== 'auto' && normalized.strategyScope === 'session';

  let strategy = persistentReview ? normalized.strategy : ('auto' as const);
  let reviewers = persistentReview ? normalized.reviewers : undefined;

  if (isTurnReview) {
    // 必须在归一化前检查原始 returnAfterTurn.strategyScope === 'session'，防止嵌套 turn/缺省范围被误升级为长期复核
    const rawRet = raw?.returnAfterTurn;
    const rawRetIsPersistent = Boolean(rawRet && rawRet.strategy !== 'auto' && rawRet.strategyScope === 'session');
    const ret = rawRetIsPersistent ? normalized.returnAfterTurn : undefined;
    if (ret && ret.strategy !== 'auto' && ret.strategyScope === 'session') {
      strategy = ret.strategy;
      reviewers = ret.reviewers;
    } else if (options.preserveReviewFrom) {
      const base = normalizeCollaborationPolicy(
        { ...options.preserveReviewFrom, version: 3 },
        { defaultStrategyScope: 'turn' },
      );
      if (base.strategy !== 'auto' && base.strategyScope === 'session') {
        strategy = base.strategy;
        reviewers = base.reviewers;
      }
    }
  }

  const isTurnLifecycle = normalized.lifecycleMode === 'full_cycle' && normalized.lifecycleScope !== 'session';
  const persistentLifecycle = normalized.lifecycleMode === 'full_cycle' && normalized.lifecycleScope === 'session';
  let lifecycleMode = persistentLifecycle ? ('full_cycle' as const) : (normalized.lifecycleMode === 'standard' ? ('standard' as const) : undefined);
  if (isTurnLifecycle) {
    const rawRet = raw?.returnAfterTurn;
    if (rawRet?.lifecycleMode === 'full_cycle' && rawRet.lifecycleScope === 'session') {
      lifecycleMode = 'full_cycle';
    } else if (options.preserveReviewFrom?.lifecycleMode === 'full_cycle' && options.preserveReviewFrom.lifecycleScope === 'session') {
      lifecycleMode = 'full_cycle';
    } else {
      lifecycleMode = 'standard';
    }
  }

  const effectiveProcess = lifecycleMode === 'full_cycle' ? true : processEnabled;
  const enabled = effectiveProcess || strategy !== 'auto' || lifecycleMode === 'full_cycle';
  return normalizeCollaborationPolicy(
    {
      version: 3,
      revision: 1,
      enabled,
      processEnabled: effectiveProcess,
      strategy,
      ...(strategy !== 'auto'
        ? {
            strategyScope: 'session' as const,
            ...(reviewers ? { reviewers } : {}),
          }
        : {}),
      ...(lifecycleMode ? { lifecycleMode } : {}),
      ...(lifecycleMode === 'full_cycle' ? { lifecycleScope: 'session' as const } : {}),
      ...(normalized.planApprovalPolicy ? { planApprovalPolicy: normalized.planApprovalPolicy } : {}),
      ...(normalized.planChallengeRequired !== undefined ? { planChallengeRequired: normalized.planChallengeRequired } : {}),
      ...(normalized.highRiskTriggers !== undefined ? { highRiskTriggers: normalized.highRiskTriggers } : {}),
      ...(normalized.deliveryAction ? { deliveryAction: normalized.deliveryAction } : {}),
      ...(normalized.allowPlanWriteDelegation !== undefined ? { allowPlanWriteDelegation: normalized.allowPlanWriteDelegation } : {}),
      ...(normalized.allowedAgentIds !== undefined ? { allowedAgentIds: normalized.allowedAgentIds } : {}),
      excludedAgentIds: normalized.excludedAgentIds ?? [],
      allowedRoutes: normalized.allowedRoutes ?? {},
      preferredRoutes: normalized.preferredRoutes ?? {},
      confirmation: normalized.confirmation ?? 'never',
      confirmModels: normalized.confirmModels ?? [],
      relayLimit: normalized.relayLimit ?? 4,
      maxRecoveries: normalized.maxRecoveries ?? 2,
      maxDelegationsPerChain: normalized.maxDelegationsPerChain,
      maxParallelReadonly: normalized.maxParallelReadonly,
      longRunRemindMinutes: normalized.longRunRemindMinutes,
    },
    { defaultStrategyScope: 'turn' },
  );
}

/** 转为严格满足 SessionCollaborationPolicyInputSchema 的创建输入体 */
export function toCollaborationDefaultInput(
  raw?: Partial<SessionCollaborationPolicy> | null,
): CollaborationDefaultPolicyInput {
  const clean = sanitizeCollaborationDefaultPolicy(raw);
  return {
    version: 3,
    enabled: clean.enabled,
    processEnabled: clean.processEnabled,
    strategy: clean.strategy,
    ...(clean.strategy !== 'auto'
      ? {
          strategyScope: clean.strategyScope ?? 'session',
          ...(clean.reviewers ? { reviewers: clean.reviewers } : {}),
        }
      : {}),
    ...(clean.lifecycleMode ? { lifecycleMode: clean.lifecycleMode } : {}),
    ...(clean.lifecycleMode === 'full_cycle' ? { lifecycleScope: clean.lifecycleScope ?? 'session' } : {}),
    ...(clean.planApprovalPolicy ? { planApprovalPolicy: clean.planApprovalPolicy } : {}),
    ...(clean.planChallengeRequired !== undefined ? { planChallengeRequired: clean.planChallengeRequired } : {}),
    ...(clean.highRiskTriggers !== undefined ? { highRiskTriggers: clean.highRiskTriggers } : {}),
    ...(clean.deliveryAction ? { deliveryAction: clean.deliveryAction } : {}),
    ...(clean.allowPlanWriteDelegation !== undefined ? { allowPlanWriteDelegation: clean.allowPlanWriteDelegation } : {}),
    ...(clean.allowedAgentIds !== undefined ? { allowedAgentIds: clean.allowedAgentIds } : {}),
    ...(clean.excludedAgentIds !== undefined ? { excludedAgentIds: clean.excludedAgentIds } : {}),
    ...(clean.allowedRoutes !== undefined ? { allowedRoutes: clean.allowedRoutes } : {}),
    ...(clean.preferredRoutes !== undefined ? { preferredRoutes: clean.preferredRoutes } : {}),
    ...(clean.confirmation !== undefined ? { confirmation: clean.confirmation } : {}),
    ...(clean.confirmModels !== undefined ? { confirmModels: clean.confirmModels } : {}),
    ...(clean.relayLimit !== undefined ? { relayLimit: clean.relayLimit } : {}),
    ...(clean.maxRecoveries !== undefined ? { maxRecoveries: clean.maxRecoveries } : {}),
    maxDelegationsPerChain: clean.maxDelegationsPerChain,
    maxParallelReadonly: clean.maxParallelReadonly,
    longRunRemindMinutes: clean.longRunRemindMinutes,
  };
}

export function readCollaborationDefaultFromDb(
  db: DatabaseSync,
  projectId?: string,
): StoredCollaborationDefault | undefined {
  const keys: Array<{ key: string; scope: CollaborationDefaultScope }> = [];
  if (projectId?.trim()) keys.push({ key: `project:${projectId.trim()}`, scope: 'project' });
  keys.push({ key: 'global', scope: 'global' });
  const stmt = db.prepare('SELECT policy_json FROM collaboration_defaults WHERE scope = ?');
  for (const { key, scope } of keys) {
    const row = stmt.get(key) as { policy_json?: string } | undefined;
    if (!row?.policy_json) continue;
    try {
      const parsed = JSON.parse(row.policy_json) as Partial<SessionCollaborationPolicy>;
      return { policy: sanitizeCollaborationDefaultPolicy(parsed), scope };
    } catch {
      continue;
    }
  }
  return undefined;
}

export function listProjectCollaborationDefaultsFromDb(
  db: DatabaseSync,
  projectIds: readonly string[],
): Record<string, SessionCollaborationPolicy> {
  const out: Record<string, SessionCollaborationPolicy> = {};
  const stmt = db.prepare('SELECT policy_json FROM collaboration_defaults WHERE scope = ?');
  for (const id of projectIds) {
    const clean = id.trim();
    if (!clean) continue;
    const row = stmt.get(`project:${clean}`) as { policy_json?: string } | undefined;
    if (!row?.policy_json) continue;
    try {
      const parsed = JSON.parse(row.policy_json) as Partial<SessionCollaborationPolicy>;
      out[clean] = sanitizeCollaborationDefaultPolicy(parsed);
    } catch {
      continue;
    }
  }
  return out;
}

export function writeCollaborationDefaultToDb(
  db: DatabaseSync,
  raw: Partial<SessionCollaborationPolicy>,
  options: { scope?: CollaborationDefaultScope; projectId?: string; updatedAt: string },
): SessionCollaborationPolicy {
  const scopeKey = collaborationDefaultScopeKey(options.scope ?? 'global', options.projectId);
  const existingRow = db.prepare('SELECT policy_json FROM collaboration_defaults WHERE scope = ?').get(scopeKey) as { policy_json?: string } | undefined;
  let existingPolicy: Partial<SessionCollaborationPolicy> | undefined;
  if (existingRow?.policy_json) {
    try { existingPolicy = JSON.parse(existingRow.policy_json) as Partial<SessionCollaborationPolicy>; } catch { /* ignore */ }
  }
  const policy = sanitizeCollaborationDefaultPolicy(raw, { preserveReviewFrom: existingPolicy });
  db.prepare(`
    INSERT INTO collaboration_defaults (scope, policy_json, updated_at)
    VALUES (?, ?, ?)
    ON CONFLICT(scope) DO UPDATE SET
      policy_json = excluded.policy_json,
      updated_at = excluded.updated_at
  `).run(scopeKey, JSON.stringify(policy), options.updatedAt);
  return policy;
}
