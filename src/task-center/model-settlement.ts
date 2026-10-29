/** 模型代理与桌面探针共用结算规则，费用和无法计量的封禁语义保持一致。 */
import type { BudgetLedger, UsageRecord } from './budget.js';
import type { ModelPrice } from './config.js';
import { costMicros, microsToUsd, type NormalizedUsage } from './model-usage.js';

export const ZERO_USAGE: NormalizedUsage = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };

export function settleModelCall(ledger: BudgetLedger, input: {
  reservationId?: number; record: Omit<UsageRecord, 'usage' | 'costMicros' | 'metering'>;
  price: ModelPrice; usage?: NormalizedUsage; completed: boolean; metered: boolean;
}): { costMicros: number; metering: UsageRecord['metering']; blockReason?: string; reservationExceeded?: true } {
  const { reservationId, record, price, usage, completed, metered } = input;
  const reserved = reservationId === undefined ? 0 : ledger.reservedAmount(reservationId);
  const ok = record.statusCode >= 200 && record.statusCode < 300;
  let cost = metered && usage ? costMicros(usage, price) : 0;
  let metering: UsageRecord['metering'] = 'metered';
  let blockReason: string | undefined;
  if (completed && ok && metered && !usage) {
    cost = reserved; metering = 'unmeterable';
    blockReason = `${record.provider}/${record.model} 的成功响应中没有用量字段，无法计量费用`;
  } else if (!completed && metered) {
    cost = Math.max(cost, reserved); metering = 'estimated';
  }
  const reservationExceeded = metered && reservationId !== undefined && cost > reserved;
  if (reservationExceeded) {
    blockReason = `${record.provider}/${record.model} 的上游费用 $${microsToUsd(cost).toFixed(6)} 超出请求预留 $${microsToUsd(reserved).toFixed(6)}；已暂停后续调用，请核对上游输入、缓存用量和单价后确认解除暂停`;
  }
  ledger.settle(reservationId, { ...record, usage: usage ?? ZERO_USAGE, costMicros: cost, metering });
  if (blockReason) ledger.block(record.projectId, record.provider, blockReason);
  return { costMicros: cost, metering, ...(blockReason ? { blockReason } : {}), ...(reservationExceeded ? { reservationExceeded: true } : {}) };
}

/**
 * 订阅调用结算（D20）：金额记为未知（null），不预留、不扣美元。
 * 响应缺少用量只标记为无法计量，不封禁；连接中断时按已收到的部分用量记为预估。
 */
export function settleSubscriptionCall(ledger: BudgetLedger, input: {
  record: Omit<UsageRecord, 'usage' | 'costMicros' | 'metering' | 'billing'>; usage?: NormalizedUsage; completed: boolean; metered: boolean;
}): { metering: UsageRecord['metering'] } {
  const { record, usage, completed, metered } = input;
  const ok = record.statusCode >= 200 && record.statusCode < 300;
  const metering: UsageRecord['metering'] = !completed ? 'estimated' : ok && metered && !usage ? 'unmeterable' : 'metered';
  ledger.settle(undefined, { ...record, usage: usage ?? ZERO_USAGE, costMicros: null, metering, billing: 'subscription' });
  return { metering };
}
