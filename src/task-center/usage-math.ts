/**
 * 模型用量与微美元费用换算工具（1 USD = 1_000_000 micros）
 */
import type { ModelPrice, PriceRates } from './config.js';

/** 统一后的用量；inputTokens 只含未命中缓存的部分，缓存读写单独计价 */
export interface NormalizedUsage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  /** 所有 TTL 的缓存写入总量，保持账本与 API 的合计口径 */
  cacheWriteTokens: number;
  /**
   * 缓存写入总量中的长时部分：Anthropic 的 1 小时写入、OpenAI 的 12 小时写入，按 cacheWrite1hPerMTok 计价；
   * 仅在上游返回 TTL 明细时提供
   */
  cacheWrite1hTokens?: number;
}

/** 1 美元对应的微美元数 */
export const MICROS_PER_USD = 1_000_000;

export function usdToMicros(usd: number): number {
  return Math.round(usd * MICROS_PER_USD);
}

export function microsToUsd(micros: number): number {
  return micros / MICROS_PER_USD;
}

/** 一次请求的输入 token 合计（普通输入 + 缓存读取 + 缓存写入），即厂商判断长上下文档位所用的提示长度 */
export function promptTokens(usage: NormalizedUsage): number {
  return usage.inputTokens + usage.cacheReadTokens + Math.max(usage.cacheWriteTokens, usage.cacheWrite1hTokens ?? 0);
}

/** 本次请求适用的单价：提示长度超过长上下文阈值时，整次请求改用长档单价 */
export function ratesFor(usage: NormalizedUsage, price: ModelPrice): PriceRates {
  return price.longContext && promptTokens(usage) > price.longContext.thresholdTokens ? price.longContext : price;
}

/**
 * 按价格表计算一次调用的费用（微美元）。
 * 单价单位是「美元 / 百万 token」，恰好等于「微美元 / token」，因此 token 数 × 单价即为微美元。
 */
export function costMicros(usage: NormalizedUsage, price: ModelPrice): number {
  const rates = ratesFor(usage, price);
  const cacheRead = rates.cacheReadPerMTok ?? rates.inputPerMTok;
  const cacheWrite = rates.cacheWritePerMTok ?? rates.inputPerMTok;
  const cacheWrite1h = rates.cacheWrite1hPerMTok ?? cacheWrite;
  const cacheWrite1hTokens = usage.cacheWrite1hTokens ?? 0;
  const cacheWriteTokens = Math.max(usage.cacheWriteTokens, cacheWrite1hTokens);
  return Math.ceil(
    usage.inputTokens * rates.inputPerMTok
    + usage.outputTokens * rates.outputPerMTok
    + usage.cacheReadTokens * cacheRead
    + (cacheWriteTokens - cacheWrite1hTokens) * cacheWrite
    + cacheWrite1hTokens * cacheWrite1h,
  );
}
