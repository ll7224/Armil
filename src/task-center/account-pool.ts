/**
 * 驾驶舱多账号池调度器与限额冷却解析（AP-04）。
 *
 * 实现设计稿第 6.3 节完整选号管道：
 * 1. 过滤启用态账号；
 * 2. 应用项目级策略（blockRelays / pin / allowlist）；
 * 3. 尊重会话级锁定（accountPinned）；
 * 4. 过滤 unauthenticated / auth_expired / cooling；
 * 5. 可选预切阈值过滤（仅当池内还有更健康候选时跳过超阈值账号，不盲目拒服）；
 * 6. 按策略排序：
 *    - priority（默认）：当前主号粘性优先（保 Prompt Cache 与低风控），其次 sortOrder 顺位；
 *    - quota（可选）：agy / Codex 按 5h 剩余最高 → 7d 剩余最高 → sortOrder 排序。
 */
import type {
  EngineAccountRegistry,
  LocalAccountRecord,
  LocalEngineRecord,
} from './engine-account-registry.js';
import {
  classifyRuntimeAlert,
  type CockpitEngineAlertCode,
  type CockpitEngineQuota,
  type RuntimeFaultEvidence,
  type SessionModelEngine,
} from './session-model.js';

export interface PickAccountParams {
  engine: SessionModelEngine;
  projectId?: string;
  sessionAccountId?: string;
  sessionAccountPinned?: boolean;
  preferSessionAccount?: boolean;
  excludeAccountIds?: readonly string[];
  modelHint?: string;
  /** 用户显式发起/恢复会话且池内无就绪账号时，允许对外部管理的非 OAuth 账号（host_default / relay / api_key）做一次探测重试 */
  allowAuthExpiredRetry?: boolean;
}

export type PickAccountResult =
  | { kind: 'picked'; account: LocalAccountRecord; reason: string; preemptedFrom?: string }
  | { kind: 'none'; reason: string };

export interface RuntimeFailureResult {
  code?: CockpitEngineAlertCode;
  summary?: string;
  transitioned: 'cooling' | 'auth_expired' | 'none';
  cooldownUntil?: string;
}

const DEFAULT_COOLDOWN_MS: Record<string, number> = {
  'claude-code': 30 * 60_000,
  codex: 15 * 60_000,
  agy: 15 * 60_000,
};

/** 从厂商报错文本提取重置时间（例如 agy 的 "Resets in 2h47m37s"、retry-after 秒数或 ISO 时间），解析不到则回退默认冷却期 */
export function parseCooldownUntilFromError(
  rawError: string,
  engine: SessionModelEngine,
  nowMs = Date.now(),
): string {
  const fallback = new Date(nowMs + (DEFAULT_COOLDOWN_MS[engine] ?? 15 * 60_000)).toISOString();
  if (!rawError) return fallback;

  // 1. "Resets in 2h47m37s" / "in 1h 20m" / "in 45m" / "in 90s"
  const hms = /(?:resets?\s+in|try\s+again\s+in|retry\s+after|available\s+in)\s*(?:(\d+)\s*d(?:ays?)?)?\s*(?:(\d+)\s*h(?:ours?|r)?)?\s*(?:(\d+)\s*m(?:in(?:ute)?s?)?)?\s*(?:(\d+)\s*s(?:ec(?:ond)?s?)?)?/i.exec(rawError);
  if (hms && (hms[1] || hms[2] || hms[3] || hms[4])) {
    const days = Number(hms[1] ?? 0);
    const hours = Number(hms[2] ?? 0);
    const mins = Number(hms[3] ?? 0);
    const secs = Number(hms[4] ?? 0);
    const totalMs = (((days * 24 + hours) * 60 + mins) * 60 + secs) * 1000;
    if (totalMs > 0 && totalMs <= 14 * 86_400_000) {
      return new Date(nowMs + totalMs).toISOString();
    }
  }

  // 2. ISO timestamp in error
  const iso = /\b(20\d{2}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2}))\b/.exec(rawError);
  if (iso) {
    const parsed = Date.parse(iso[1]);
    if (Number.isFinite(parsed) && parsed > nowMs && parsed - nowMs <= 14 * 86_400_000) {
      return new Date(parsed).toISOString();
    }
  }

  return fallback;
}

function relevantWindowsForModel(quota: CockpitEngineQuota | undefined, engine: SessionModelEngine, modelHint?: string) {
  if (!quota?.windows.length) return [];
  if (engine === 'agy' && modelHint) {
    const isClaudeOrGpt = /claude|gpt|sonnet|opus|haiku|o3|o4/i.test(modelHint);
    const filtered = quota.windows.filter(w =>
      isClaudeOrGpt ? /claude|gpt/i.test(w.label) : /gemini/i.test(w.label),
    );
    if (filtered.length) return filtered;
  }
  return quota.windows;
}

function maxUsedPercent(quota: CockpitEngineQuota | undefined, engine: SessionModelEngine, modelHint?: string): number | undefined {
  const wins = relevantWindowsForModel(quota, engine, modelHint);
  if (!wins.length) return undefined;
  return Math.max(...wins.map(w => w.usedPercent));
}

function quotaScore(quota: CockpitEngineQuota | undefined, engine: SessionModelEngine, modelHint?: string): { hasQuota: boolean; rem5h: number; rem7d: number } {
  const wins = relevantWindowsForModel(quota, engine, modelHint);
  if (!wins.length) return { hasQuota: false, rem5h: -1, rem7d: -1 };
  const w5 = wins.find(w => w.windowMinutes === 300 || /\b5h\b/i.test(w.label)) ?? wins[0];
  const w7 = wins.find(w => w.windowMinutes === 10080 || /\b7d\b/i.test(w.label)) ?? wins.at(-1)!;
  return {
    hasQuota: true,
    rem5h: 100 - w5.usedPercent,
    rem7d: 100 - w7.usedPercent,
  };
}

export function isRelayAccount(account: LocalAccountRecord): boolean {
  if (account.kind === 'relay' || account.routeKind === 'relay') return true;
  if (account.baseUrl) {
    try {
      const host = new URL(account.baseUrl).hostname.toLowerCase();
      if (!['api.anthropic.com', 'api.openai.com', 'chatgpt.com', 'generativelanguage.googleapis.com'].includes(host)) {
        return true;
      }
    } catch { /* ignore */ }
  }
  return false;
}

export interface AccountPoolSelectorOptions {
  registry: EngineAccountRegistry;
  getQuota?: (engine: SessionModelEngine, accountId: string) => CockpitEngineQuota | undefined;
  now?: () => number;
}

export class AccountPoolSelector {
  private readonly registry: EngineAccountRegistry;
  private readonly getQuota?: (engine: SessionModelEngine, accountId: string) => CockpitEngineQuota | undefined;
  private readonly now: () => number;

  constructor(options: AccountPoolSelectorOptions) {
    this.registry = options.registry;
    this.getQuota = options.getQuota;
    this.now = options.now ?? (() => Date.now());
  }

  /** 后台任务只读现有额度快照，不触发探测，也不为未知额度伪造百分比。 */
  remainingQuota(engine: SessionModelEngine, accountId: string, modelHint?: string) {
    const quota = this.getQuota?.(engine, accountId);
    const windows = relevantWindowsForModel(quota, engine, modelHint)
      .filter(w => !w.resetsAt || !(Date.parse(w.resetsAt) <= this.now()));
    return {
      ...quotaScore({ windows }, engine),
      exhausted: quota?.ordinaryUsageAllowed === false || quota?.spendControlReached === true
        || windows.some(w => w.usedPercent >= 100),
    };
  }

  /** 判断某账号是否已达到引擎配置的预切阈值（仅对有精确额度的 agy / Codex 生效） */
  exceedsPreemptThreshold(engine: SessionModelEngine, accountId: string, modelHint?: string): boolean {
    const eng = this.registry.getEngine(engine);
    if (!eng.rotationEnabled || eng.rotationPreemptPercent === undefined) return false;
    const quota = this.getQuota?.(engine, accountId);
    const maxUsed = maxUsedPercent(quota, engine, modelHint);
    return maxUsed !== undefined && maxUsed >= eng.rotationPreemptPercent;
  }

  /**
   * 按与 `pickAccount` 完全一致的就绪过滤、预切阈值分区与策略排序，计算该引擎当前真实的自动接力顺序。
   * 仅包含 `enabled && status === 'ready'` 的可调度账号，与重复调用 `pickAccount(excludeAccountIds)` 保持 1:1 一致。
   */
  failoverOrder(
    engine: SessionModelEngine,
    modelHint?: string,
    preloaded?: { engineRecord?: LocalEngineRecord; accounts?: readonly LocalAccountRecord[] },
  ): LocalAccountRecord[] {
    const eng = preloaded?.engineRecord ?? this.registry.getEngine(engine);
    if (!eng.enabled) return [];
    const enabled = (preloaded?.accounts ?? this.registry.listAccounts(engine)).filter(a => a.enabled);
    if (enabled.length === 0) return [];
    if (!eng.rotationEnabled) {
      const chosen = enabled.find(a => a.id === eng.activeAccountId) ?? enabled[0];
      return chosen && chosen.status === 'ready' ? [chosen] : [];
    }
    const healthy = enabled.filter(a => a.status === 'ready');
    if (healthy.length === 0) return [];

    const sortPartition = (items: LocalAccountRecord[]): LocalAccountRecord[] => {
      if (eng.rotationEnabled && eng.rotationStrategy === 'quota') {
        return items
          .map(account => ({
            account,
            score: quotaScore(this.getQuota?.(engine, account.id), engine, modelHint),
          }))
          .sort((a, b) => {
            if (a.score.hasQuota && b.score.hasQuota) {
              if (b.score.rem5h !== a.score.rem5h) return b.score.rem5h - a.score.rem5h;
              if (b.score.rem7d !== a.score.rem7d) return b.score.rem7d - a.score.rem7d;
            } else if (a.score.hasQuota !== b.score.hasQuota) {
              return a.score.hasQuota ? -1 : 1;
            }
            return a.account.sortOrder - b.account.sortOrder;
          })
          .map(item => item.account);
      }
      const ordered = [...items].sort((a, b) => a.sortOrder - b.sortOrder);
      if (eng.activeAccountId) {
        const idx = ordered.findIndex(a => a.id === eng.activeAccountId);
        if (idx > 0) {
          const [lead] = ordered.splice(idx, 1);
          ordered.unshift(lead);
        }
      }
      return ordered;
    };

    if (eng.rotationEnabled && eng.rotationPreemptPercent !== undefined) {
      const below: LocalAccountRecord[] = [];
      const above: LocalAccountRecord[] = [];
      for (const acct of healthy) {
        if (this.exceedsPreemptThreshold(engine, acct.id, modelHint)) above.push(acct);
        else below.push(acct);
      }
      return [...sortPartition(below), ...sortPartition(above)];
    }
    return sortPartition(healthy);
  }

  /** 选出本次运行应使用的账号 */
  pickAccount(params: PickAccountParams): PickAccountResult {
    const eng = this.registry.getEngine(params.engine);
    if (!eng.enabled) {
      return { kind: 'none', reason: `引擎 ${eng.displayName} 已停用` };
    }

    const allEnabled = this.registry.listAccounts(params.engine).filter(a => a.enabled);
    if (allEnabled.length === 0) {
      return { kind: 'none', reason: `${eng.displayName} 暂无可用账号，请在「引擎与账号管理」中登录或添加` };
    }

    const exclude = new Set(params.excludeAccountIds ?? []);

    // 1. 项目级账号策略过滤
    let pool = [...allEnabled];
    if (params.projectId) {
      const policy = this.registry.getProjectPolicy(params.projectId, params.engine);
      if (policy.blockRelays) {
        pool = pool.filter(a => !isRelayAccount(a));
        if (pool.length === 0) {
          return { kind: 'none', reason: `该项目已禁止使用外部中转，且 ${eng.displayName} 下没有可用的官方账号` };
        }
      }
      if (policy.mode === 'pin' || policy.mode === 'allowlist') {
        const allowed = new Set(policy.allowedAccountIds);
        pool = pool.filter(a => allowed.has(a.id));
        if (pool.length === 0) {
          return { kind: 'none', reason: `该项目为 ${eng.displayName} 限定的账号均已停用或不存在，请检查项目账号策略` };
        }
      }
    }

    if (!eng.rotationEnabled && !params.sessionAccountPinned) {
      // 项目规则优先；在获准候选中只使用明确选择的账号，不因健康状态悄悄换号。
      const chosen = (params.preferSessionAccount && pool.find(a => a.id === params.sessionAccountId)) || pool.find(a => a.id === eng.activeAccountId) || pool.find(a => a.id === params.sessionAccountId) || pool[0];
      pool = [chosen];
    }
    // 2. 会话级锁定优先
    if (params.sessionAccountPinned && params.sessionAccountId) {
      const pinned = pool.find(a => a.id === params.sessionAccountId);
      if (!pinned) {
        return { kind: 'none', reason: '本会话锁定的账号不可用或不符合该项目账号策略，请在会话顶部解除锁定或切换账号' };
      }
      if (exclude.has(pinned.id)) {
        return { kind: 'none', reason: `本会话已锁定使用账号「${pinned.label}」，不自动轮换` };
      }
      if (pinned.status === 'cooling') return { kind: 'none', reason: `账号「${pinned.label}」正在冷却，请稍后重试或手动切换账号` };
      if (pinned.status === 'auth_expired' && pinned.kind !== 'oauth' && params.allowAuthExpiredRetry) {
        return { kind: 'picked', account: pinned, reason: '会话已锁定此账号（重试探测外部凭据/额度恢复）' };
      }
      if (pinned.status === 'auth_expired' || pinned.status === 'unauthenticated') {
        return { kind: 'none', reason: `本会话锁定的账号「${pinned.label}」未登录或凭据已失效，请重新登录或切换账号` };
      }
      return { kind: 'picked', account: pinned, reason: '会话已锁定此账号' };
    }

    // 3. 健康状态与排除项过滤
    const healthy = pool.filter(a => a.status === 'ready' && !exclude.has(a.id));
    if (healthy.length === 0) {
      const cooling = pool.filter(a => a.status === 'cooling' && !exclude.has(a.id));
      if (cooling.length > 0) {
        const soonest = cooling
          .filter(a => a.cooldownUntil)
          .sort((a, b) => Date.parse(a.cooldownUntil!) - Date.parse(b.cooldownUntil!))[0];
        return {
          kind: 'none',
          reason: soonest?.cooldownUntil
            ? `${eng.displayName} 池内账号均处于限额冷却中（最早恢复：${soonest.cooldownUntil}）`
            : `${eng.displayName} 池内账号均处于限额冷却中，可在账号管理页手动解除冷却`,
        };
      }
      if (params.allowAuthExpiredRetry) {
        const retryable = pool.filter(a => a.status === 'auth_expired' && a.kind !== 'oauth' && !exclude.has(a.id));
        if (retryable.length > 0) {
          const stickyIds = (params.preferSessionAccount ? [params.sessionAccountId, eng.activeAccountId] : [eng.activeAccountId, params.sessionAccountId]).filter((id): id is string => Boolean(id));
          const picked = stickyIds.map(id => retryable.find(a => a.id === id)).find(Boolean)
            ?? [...retryable].sort((a, b) => a.sortOrder - b.sortOrder)[0];
          return { kind: 'picked', account: picked, reason: '凭据异常状态重试探测（外部额度或密钥可能已恢复）' };
        }
      }
      const authExpiredExternal = pool.some(a => a.status === 'auth_expired' && a.kind !== 'oauth' && !exclude.has(a.id));
      if (authExpiredExternal) {
        return { kind: 'none', reason: `${eng.displayName} 中转/本机账号凭据或额度曾报错，确认恢复后可在「引擎与账号管理」点击「恢复就绪」` };
      }
      return { kind: 'none', reason: `${eng.displayName} 没有处于就绪状态的账号，请先完成登录或重新认证` };
    }

    // 4. 预切阈值过滤（仅在开启轮换且池内还有低于阈值的健康候选时生效）
    let candidates = healthy;
    let preemptedFrom: string | undefined;
    if (eng.rotationEnabled && eng.rotationPreemptPercent !== undefined) {
      const belowThreshold = healthy.filter(a => !this.exceedsPreemptThreshold(params.engine, a.id, params.modelHint));
      if (belowThreshold.length > 0 && belowThreshold.length < healthy.length) {
        const preferredId = params.sessionAccountId ?? eng.activeAccountId;
        if (preferredId && healthy.some(a => a.id === preferredId) && !belowThreshold.some(a => a.id === preferredId)) {
          preemptedFrom = preferredId;
        }
        candidates = belowThreshold;
      }
    }

    // 5. 策略排序
    if (eng.rotationEnabled && eng.rotationStrategy === 'quota') {
      const scored = candidates.map(account => ({
        account,
        score: quotaScore(this.getQuota?.(params.engine, account.id), params.engine, params.modelHint),
      }));
      scored.sort((a, b) => {
        if (a.score.hasQuota && b.score.hasQuota) {
          if (b.score.rem5h !== a.score.rem5h) return b.score.rem5h - a.score.rem5h;
          if (b.score.rem7d !== a.score.rem7d) return b.score.rem7d - a.score.rem7d;
        } else if (a.score.hasQuota !== b.score.hasQuota) {
          return a.score.hasQuota ? -1 : 1;
        }
        return a.account.sortOrder - b.account.sortOrder;
      });
      return {
        kind: 'picked',
        account: scored[0].account,
        reason: '按剩余额度优先选中',
        ...(preemptedFrom ? { preemptedFrom } : {}),
      };
    }

    // 默认 priority 顺位粘性：优先沿用当前引擎主号或会话原号（若在候选集中），否则按 sortOrder 第一顺位
    const stickyIds = (params.preferSessionAccount ? [params.sessionAccountId, eng.activeAccountId] : [eng.activeAccountId, params.sessionAccountId]).filter((id): id is string => Boolean(id));
    for (const id of stickyIds) {
      const found = candidates.find(a => a.id === id);
      if (found) {
        return {
          kind: 'picked',
          account: found,
          reason: id === eng.activeAccountId ? '沿用当前主账号（顺位粘性）' : '沿用原会话账号',
          ...(preemptedFrom ? { preemptedFrom } : {}),
        };
      }
    }

    candidates.sort((a, b) => a.sortOrder - b.sortOrder);
    return {
      kind: 'picked',
      account: candidates[0],
      reason: preemptedFrom ? '主账号达到预切阈值，顺位切换下一可用账号' : '按顺位故障转移选中',
      ...(preemptedFrom ? { preemptedFrom } : {}),
    };
  }

  /** 将运行时错误分类并回写账号状态（cooling / auth_expired） */
  recordRuntimeFailure(engine: SessionModelEngine, accountId: string, rawError: string, evidence?: RuntimeFaultEvidence): RuntimeFailureResult {
    const classified = classifyRuntimeAlert(rawError, evidence);
    if (!classified) return { transitioned: 'none' };
    if (classified.code === 'auth_expired') {
      this.registry.markAccountAuthExpired(accountId, classified.summary);
      return { code: classified.code, summary: classified.summary, transitioned: 'auth_expired' };
    }
    if (classified.code === 'quota_exceeded' || classified.code === 'rate_limited') {
      const cooldownUntil = parseCooldownUntilFromError(rawError, engine, this.now());
      this.registry.markAccountCooling(accountId, cooldownUntil, classified.summary);
      return { code: classified.code, summary: classified.summary, transitioned: 'cooling', cooldownUntil };
    }
    return { code: classified.code, summary: classified.summary, transitioned: 'none' };
  }
}
