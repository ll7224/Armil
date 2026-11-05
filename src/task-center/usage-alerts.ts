/**
 * 执行异常提醒 (Usage Alerts, D21)
 *
 * 目的不是控制费用，而是提示「Agent 这次执行可能有问题」（例如卡在循环里反复调用模型）：
 * - 单次执行尝试按官方价折算的费用超过 attemptCostUsd 时提醒；
 * - 尝试中有模型不在官方价格表、费用无法折算时，改看 token 总量是否超过 attemptTokens；
 * 每个阶段的每次尝试最多提醒一次，只发通知、记在时间线上，不中止执行。
 */
import type { TaskCenterConfig } from './config.js';
import type { ModelAccessContext } from './model-proxy.js';
import { microsToUsd, usdToMicros } from './model-usage.js';
import type { TaskStore } from './store.js';
import type { UsageLedger } from './usage-ledger.js';

export class UsageAlerts {
  constructor(
    private readonly ledger: UsageLedger,
    private readonly store: Pick<TaskStore, 'recordUsageAlert'>,
    private readonly thresholds: TaskCenterConfig['alerts'],
  ) {}

  /** 一次调用记账后检查所属尝试；没有阶段归属的调用（评分、讨论、诊断）不检查 */
  check(context: Pick<ModelAccessContext, 'projectId' | 'workItemId' | 'stageId' | 'attempt'>): boolean {
    if (!context.projectId || !context.stageId || context.attempt === undefined) return false;
    const totals = this.ledger.attemptTotals(context.stageId, context.attempt);
    const costUsd = microsToUsd(totals.costMicros);
    const reason = totals.costMicros > usdToMicros(this.thresholds.attemptCostUsd)
      ? `本次执行按官方价折算费用 $${costUsd.toFixed(2)}，超过提醒阈值 $${this.thresholds.attemptCostUsd}`
      : totals.unpricedCalls > 0 && totals.tokens > this.thresholds.attemptTokens
        ? `本次执行有 ${totals.unpricedCalls} 次调用无法按官方价折算费用，token 合计 ${totals.tokens.toLocaleString('en-US')}，超过提醒阈值 ${this.thresholds.attemptTokens.toLocaleString('en-US')}`
        : undefined;
    if (!reason) return false;
    return this.store.recordUsageAlert({
      projectId: context.projectId, ...(context.workItemId ? { workItemId: context.workItemId } : {}),
      stageId: context.stageId, attempt: context.attempt, costUsd, tokens: totals.tokens, unpricedCalls: totals.unpricedCalls, reason,
    });
  }
}
