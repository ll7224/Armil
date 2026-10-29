/**
 * 模型费用预算账本 (Budget Ledger)
 *
 * 机制：
 * 1. 已发生费用持久化在 model_usage 表（微美元整数），按项目 / 全局求和；
 * 2. 在途调用的「预留额」只保存在内存：核心重启时在途调用随进程一起中断，预留自然作废；
 * 3. 发起调用前同步检查「已用 + 已预留 + 本次预留 ≤ 上限」，单线程下检查与预留是原子的；
 * 4. 成功响应无用量或实费超出预留时封禁该项目的该厂商，直到管理员确认解除。
 * 5. 订阅调用（D20）金额未知，cost_micros 为 NULL：SUM 自动跳过，不计入美元预算，单独汇总调用次数与 token。
 */
import type { DatabaseSync } from 'node:sqlite';
import type { ModelProvider, ProjectConfig, TaskCenterConfig } from './config.js';
import { microsToUsd, type NormalizedUsage, usdToMicros } from './model-usage.js';

/** 一次调用的归属：哪个项目、哪个工作项的哪个阶段 */
export interface UsageAttribution {
  projectId: string;
  workItemId?: string;
  stageId?: string;
  connectionId?: string;
  attempt?: number;
}

/** 写入账本的一条用量记录 */
export interface UsageRecord extends UsageAttribution {
  provider: ModelProvider;
  model: string;
  statusCode: number;
  usage: NormalizedUsage;
  /** 按量调用的费用（微美元）；订阅调用金额未知，为 null */
  costMicros: number | null;
  metering: 'metered' | 'estimated' | 'unmeterable';
  /** 计费方式；缺省为按量 */
  billing?: 'metered' | 'subscription';
}

/** 订阅调用的用量汇总：只有次数与 token，没有金额 */
export interface SubscriptionUsageSummary {
  calls: number;
  /** 响应缺少用量、只能标记为无法计量的调用数 */
  unmeterableCalls: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
}

/** 预留结果：成功时带回 id，用于结算时释放 */
export type ReserveResult = { ok: true; id: number } | { ok: false; reason: string };

/** 被拒绝请求的预留额：以微美元记录，避免显示文本的舍入误差。 */
export interface BudgetEstimate {
  provider: ModelProvider;
  model: string;
  micros: number;
}

/** 格式化精确的微美元，不隐藏可能影响重试资格的小数位。 */
function formatUsd(micros: number): string {
  return microsToUsd(micros).toFixed(6).replace(/\.?0+$/, '');
}

/** 项目预算概览（对外接口用美元表示） */
export interface ProjectBudgetSummary {
  projectId: string;
  /** 项目上限；null 表示未配置预算（该项目禁止模型调用） */
  limitUsd: number | null;
  spentUsd: number;
  reservedUsd: number;
  /** 剩余额度 = 上限 - 已用 - 已预留；未配置预算时为 null */
  remainingUsd: number | null;
  global: { limitUsd: number | null; spentUsd: number; reservedUsd: number; subscription: SubscriptionUsageSummary };
  /** 订阅调用的用量（金额未知，不计入 spentUsd） */
  subscription: SubscriptionUsageSummary;
  /** 因用量缺失或预留失准被封禁的厂商 */
  blocks: Array<{ provider: ModelProvider; reason: string; createdAt: string }>;
  /** 最近的调用记录（新的在前） */
  recent: Array<Omit<UsageRecord, 'usage' | 'costMicros' | 'billing'> & NormalizedUsage & { costUsd: number | null; billing: 'metered' | 'subscription'; createdAt: string }>;
}

export class BudgetLedger {
  /** 在途预留：预留 id → 项目与金额 */
  private readonly reservations = new Map<number, { projectId: string; micros: number }>();
  private nextReservation = 1;
  private readonly projects: Map<string, ProjectConfig>;
  /** 全局上限（微美元）；undefined 表示不设全局上限 */
  private readonly globalLimit?: number;

  constructor(
    private readonly db: DatabaseSync,
    config: Pick<TaskCenterConfig, 'projects' | 'budget'>,
  ) {
    this.projects = new Map(config.projects.map(project => [project.id, project]));
    this.globalLimit = config.budget.globalLimitUsd === undefined ? undefined : usdToMicros(config.budget.globalLimitUsd);
  }

  /**
   * 尝试为一次调用预留额度。
   * @param micros 本次调用的保守预估费用
   * @returns 失败时 reason 说明是哪一级预算不足，会原样展示给 Agent 与管理员
   */
  reserve(projectId: string, micros: number): ReserveResult {
    const limitUsd = this.projects.get(projectId)?.budget?.limitUsd;
    if (limitUsd === undefined) return { ok: false, reason: `项目 ${projectId} 未配置预算，禁止模型调用` };

    const projectUsed = this.spentMicros(projectId) + this.reservedMicros(projectId);
    if (projectUsed + micros > usdToMicros(limitUsd)) {
      return { ok: false, reason: `项目 ${projectId} 预算已用尽（上限 $${limitUsd}，已用 $${microsToUsd(projectUsed).toFixed(4)}，本次预估 $${microsToUsd(micros).toFixed(4)}）` };
    }
    if (this.globalLimit !== undefined) {
      const globalUsed = this.spentMicros() + this.reservedMicros();
      if (globalUsed + micros > this.globalLimit) {
        return { ok: false, reason: `全局预算已用尽（上限 $${microsToUsd(this.globalLimit)}，已用 $${microsToUsd(globalUsed).toFixed(4)}）` };
      }
    }
    const id = this.nextReservation++;
    this.reservations.set(id, { projectId, micros });
    return { ok: true, id };
  }

  /** 释放预留并写入实际费用；reservationId 为 undefined 表示调用未经预留（如免费接口） */
  settle(reservationId: number | undefined, record: UsageRecord): void {
    if (reservationId !== undefined) this.reservations.delete(reservationId);
    this.db.prepare(`
      INSERT INTO model_usage (project_id, work_item_id, stage_id, connection_id, attempt, provider, model, status_code,
        input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, cost_micros, metering, billing, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      record.projectId, record.workItemId ?? null, record.stageId ?? null, record.connectionId ?? null, record.attempt ?? null, record.provider, record.model, record.statusCode,
      record.usage.inputTokens, record.usage.outputTokens, record.usage.cacheReadTokens, record.usage.cacheWriteTokens,
      record.costMicros, record.metering, record.billing ?? 'metered', new Date().toISOString(),
    );
  }

  /** 手动重试的快速检查；实际请求仍按输入和最大输出重新预留额度。 */
  retryBlockReason(projectId: string, provider: ModelProvider, estimate?: { micros: number; approximate?: boolean }): string | undefined {
    const block = this.blockReason(projectId, provider);
    if (block) return `模型调用仍被封禁：${block}；请先确认计量并解除封禁`;
    const limitUsd = this.projects.get(projectId)?.budget?.limitUsd;
    if (limitUsd === undefined) return '项目未配置预算，请先配置预算并重启核心';
    const projectRemaining = usdToMicros(limitUsd) - this.spentMicros(projectId) - this.reservedMicros(projectId);
    // 旧版金额四舍五入到 $0.0001；仅当余额低于该数可能的下界时，才能判断确实不足。
    const required = estimate && (estimate.approximate ? Math.max(estimate.micros - 50, 0) : estimate.micros);
    const insufficient = (remaining: number) => estimate?.approximate && remaining <= 0
      ? true : required !== undefined ? remaining < required : remaining <= 0;
    const reason = (scope: string, remaining: number) => estimate
      ? `${scope}预算不足：上次预估${estimate.approximate ? '约' : ''}需 $${formatUsd(estimate.micros)}，当前剩余 $${formatUsd(Math.max(remaining, 0))}；请调整预算并重启核心`
      : `${scope}预算不足，请先调整预算并重启核心`;
    if (insufficient(projectRemaining)) return reason('项目', projectRemaining);
    if (this.globalLimit !== undefined) {
      const globalRemaining = this.globalLimit - this.spentMicros() - this.reservedMicros();
      if (insufficient(globalRemaining)) return reason('全局', globalRemaining);
    }
    return undefined;
  }

  /** 预留额（未结算时的估算费用），用于结算「无法计量」或中断的调用 */
  reservedAmount(reservationId: number): number {
    return this.reservations.get(reservationId)?.micros ?? 0;
  }

  /**
   * 使用已有账本恢复输入预留下限，旧记录无需迁移。缓存读写也是输入，不能只看 input_tokens。
   * 历史账本没有连接身份，因此在同项目/厂商/模型间共用最高值，不假定可归属某个上游。
   * 估算和无法计量的记录不作为实测；价格仍用本次连接的配置，不复用旧费用。
   */
  observedInputTokens(projectId: string, provider: ModelProvider, model: string): number {
    const row = this.db.prepare(`
      SELECT COALESCE(MAX(input_tokens + cache_read_tokens + cache_write_tokens), 0) AS tokens
      FROM model_usage WHERE project_id = ? AND provider = ? AND model = ? AND metering = 'metered' AND billing = 'metered'
    `).get(projectId, provider, model) as { tokens: number };
    return row.tokens;
  }

  /** 封禁某项目的某厂商（用量缺失或预留失准时调用） */
  block(projectId: string, provider: ModelProvider, reason: string): void {
    this.db.prepare(`
      INSERT INTO model_blocks (project_id, provider, reason, created_at) VALUES (?, ?, ?, ?)
      ON CONFLICT (project_id, provider) DO NOTHING
    `).run(projectId, provider, reason, new Date().toISOString());
  }

  /** 返回封禁原因；未封禁返回 undefined */
  blockReason(projectId: string, provider: ModelProvider): string | undefined {
    const row = this.db.prepare('SELECT reason FROM model_blocks WHERE project_id = ? AND provider = ?')
      .get(projectId, provider) as { reason: string } | undefined;
    return row?.reason;
  }

  /** 管理员确认后解除封禁；返回是否确实解除了一条 */
  unblock(projectId: string, provider: ModelProvider): boolean {
    const { changes } = this.db.prepare('DELETE FROM model_blocks WHERE project_id = ? AND provider = ?').run(projectId, provider);
    return changes === 1;
  }

  summary(projectId: string, recentLimit = 20): ProjectBudgetSummary {
    const limitUsd = this.projects.get(projectId)?.budget?.limitUsd ?? null;
    const spent = this.spentMicros(projectId);
    const reserved = this.reservedMicros(projectId);
    const blocks = (this.db.prepare('SELECT provider, reason, created_at FROM model_blocks WHERE project_id = ? ORDER BY provider')
      .all(projectId) as Array<{ provider: ModelProvider; reason: string; created_at: string }>)
      .map(row => ({ provider: row.provider, reason: row.reason, createdAt: row.created_at }));
    const recent = (this.db.prepare('SELECT * FROM model_usage WHERE project_id = ? ORDER BY id DESC LIMIT ?')
      .all(projectId, recentLimit) as Array<Record<string, unknown>>)
      .map(row => ({
        projectId: row.project_id as string,
        ...(row.work_item_id != null ? { workItemId: row.work_item_id as string } : {}),
        ...(row.stage_id != null ? { stageId: row.stage_id as string } : {}),
        ...(row.connection_id != null ? { connectionId: row.connection_id as string } : {}),
        ...(row.attempt != null ? { attempt: row.attempt as number } : {}),
        provider: row.provider as ModelProvider,
        model: row.model as string,
        statusCode: row.status_code as number,
        inputTokens: row.input_tokens as number,
        outputTokens: row.output_tokens as number,
        cacheReadTokens: row.cache_read_tokens as number,
        cacheWriteTokens: row.cache_write_tokens as number,
        costUsd: row.cost_micros === null ? null : microsToUsd(row.cost_micros as number),
        metering: row.metering as UsageRecord['metering'],
        billing: row.billing as 'metered' | 'subscription',
        createdAt: row.created_at as string,
      }));
    return {
      projectId,
      limitUsd,
      spentUsd: microsToUsd(spent),
      reservedUsd: microsToUsd(reserved),
      remainingUsd: limitUsd === null ? null : microsToUsd(Math.max(usdToMicros(limitUsd) - spent - reserved, 0)),
      global: {
        limitUsd: this.globalLimit === undefined ? null : microsToUsd(this.globalLimit),
        spentUsd: microsToUsd(this.spentMicros()),
        reservedUsd: microsToUsd(this.reservedMicros()),
        subscription: this.subscriptionUsage(),
      },
      subscription: this.subscriptionUsage(projectId),
      blocks,
      recent,
    };
  }

  /** 订阅调用的次数与 token；不传 projectId 时为全局合计 */
  private subscriptionUsage(projectId?: string): SubscriptionUsageSummary {
    const sql = `SELECT COUNT(*) AS calls, COALESCE(SUM(metering = 'unmeterable'), 0) AS unmeterable,
      COALESCE(SUM(input_tokens), 0) AS input, COALESCE(SUM(output_tokens), 0) AS output,
      COALESCE(SUM(cache_read_tokens), 0) AS cacheRead, COALESCE(SUM(cache_write_tokens), 0) AS cacheWrite
      FROM model_usage WHERE billing = 'subscription'${projectId ? ' AND project_id = ?' : ''}`;
    const row = (projectId ? this.db.prepare(sql).get(projectId) : this.db.prepare(sql).get()) as Record<string, number>;
    return { calls: row.calls, unmeterableCalls: row.unmeterable, inputTokens: row.input, outputTokens: row.output,
      cacheReadTokens: row.cacheRead, cacheWriteTokens: row.cacheWrite };
  }

  /** 已发生费用（微美元）；不传 projectId 时为全局合计。订阅调用金额为 NULL，SUM 自动跳过 */
  private spentMicros(projectId?: string): number {
    const row = (projectId
      ? this.db.prepare('SELECT COALESCE(SUM(cost_micros), 0) AS total FROM model_usage WHERE project_id = ?').get(projectId)
      : this.db.prepare('SELECT COALESCE(SUM(cost_micros), 0) AS total FROM model_usage').get()) as { total: number };
    return row.total;
  }

  /** 在途预留合计（微美元）；不传 projectId 时为全局合计 */
  private reservedMicros(projectId?: string): number {
    let total = 0;
    for (const reservation of this.reservations.values()) {
      if (!projectId || reservation.projectId === projectId) total += reservation.micros;
    }
    return total;
  }
}
