/** 模型代理与供应商诊断共用的结算规则：按官方价折算费用并记账，只统计、不封禁（D21）。 */
import type { UsageLedger, UsageRecord } from './usage-ledger.js';
import type { ModelPrice } from './config.js';
import { costMicros, type NormalizedUsage } from './model-usage.js';

export const ZERO_USAGE: NormalizedUsage = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };

/**
 * 记录一次调用。
 * @param price 官方价格；缺省表示模型不在官方价格表中，费用记为 null（不是 $0）
 * @param usage 响应用量；缺省表示无法计量，费用同样记为 null
 * @param completed 响应是否完整读完；中断时按已收到的部分用量记为 estimated
 */
export function settleModelCall(ledger: UsageLedger, input: {
  record: Omit<UsageRecord, 'usage' | 'costMicros' | 'metering'>; price?: ModelPrice; usage?: NormalizedUsage; completed: boolean;
}): { costMicros: number | null; metering: UsageRecord['metering'] } {
  const { record, price, usage, completed } = input;
  const ok = record.statusCode >= 200 && record.statusCode < 300;
  const metering: UsageRecord['metering'] = !completed ? 'estimated' : ok && !usage ? 'unmeterable' : 'metered';
  // 成功响应缺用量、或连接在收到用量前中断，都算不出费用，记为未知而不是 $0；上游明确返回错误且没有用量时按 $0 计
  const cost = !price ? null : usage ? costMicros(usage, price) : completed && !ok ? 0 : null;
  ledger.record({ ...record, usage: usage ?? ZERO_USAGE, costMicros: cost, metering });
  return { costMicros: cost, metering };
}
