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
