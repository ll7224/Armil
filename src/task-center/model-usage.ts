/**
 * 模型用量计量 (Model Usage Metering)
 *
 * 职责：
 * 1. 把 Anthropic Messages / OpenAI Responses / Gemini generateContent 三种协议的响应用量统一成 NormalizedUsage；
 * 2. 支持非流式 JSON 与流式 SSE 两种响应，流式时边转发边累积用量；
 * 3. 按官方价格表把用量换算为「微美元」(1 USD = 1_000_000 micros) 整数金额，只用于统计。
 */
import type { ModelPrice, ModelProvider, PriceRates } from './config.js';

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

/** 本次请求适用的单价：提示长度超过长上下文阈值时，整次请求改用长档单价（#93） */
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
  // 上游给出的合计小于 1 小时明细时（字段不一致），合计至少按 1 小时部分算，5 分钟部分不会变成负数
  const cacheWriteTokens = Math.max(usage.cacheWriteTokens, cacheWrite1hTokens);
  return Math.ceil(
    usage.inputTokens * rates.inputPerMTok
    + usage.outputTokens * rates.outputPerMTok
    + usage.cacheReadTokens * cacheRead
    + (cacheWriteTokens - cacheWrite1hTokens) * cacheWrite
    + cacheWrite1hTokens * cacheWrite1h,
  );
}

type Json = Record<string, unknown>;

const num = (value: unknown): number | undefined => (typeof value === 'number' && Number.isFinite(value) ? value : undefined);
const obj = (value: unknown): Json | undefined => (value && typeof value === 'object' ? (value as Json) : undefined);

/** Anthropic input_tokens 不含缓存；cache_creation 给出缓存写入总量中的 TTL 明细 */
function anthropicUsage(raw: Json): Partial<NormalizedUsage> {
  const creation = obj(raw.cache_creation);
  const cacheWrite5m = num(creation?.ephemeral_5m_input_tokens);
  const cacheWrite1h = num(creation?.ephemeral_1h_input_tokens);
  return {
    inputTokens: num(raw.input_tokens),
    outputTokens: num(raw.output_tokens),
    cacheReadTokens: num(raw.cache_read_input_tokens),
    // 没有合计时用明细推算；只给了其中一档时另一档按 0 计，避免把已用的缓存写入算成 0
    cacheWriteTokens: num(raw.cache_creation_input_tokens)
      ?? (cacheWrite5m !== undefined || cacheWrite1h !== undefined ? (cacheWrite5m ?? 0) + (cacheWrite1h ?? 0) : undefined),
    cacheWrite1hTokens: cacheWrite1h,
  };
}

/**
 * OpenAI Responses usage：input_tokens 是全部输入，含缓存读取（cached_tokens）与缓存写入（cache_write_tokens）。
 * 普通输入 = input_tokens - cached_tokens - cache_write_tokens；写入可再拆为 ttl_30m_tokens / ttl_12h_tokens，
 * 两者之和等于 cache_write_tokens。30 分钟写入按 cacheWritePerMTok、12 小时写入按 cacheWrite1hPerMTok 计价。
 * 没有写入字段的旧响应按 0 写入处理，结果与原先一致。
 */
function openaiUsage(raw: Json): Partial<NormalizedUsage> {
  const input = num(raw.input_tokens);
  const details = obj(raw.input_tokens_details);
  const cached = num(details?.cached_tokens) ?? 0;
  const ttl = obj(details?.cache_write_tokens_details);
  const write30m = num(ttl?.ttl_30m_tokens);
  const write12h = num(ttl?.ttl_12h_tokens);
  // 没有合计时用明细推算；只给了其中一档时另一档按 0 计
  const written = num(details?.cache_write_tokens)
    ?? (write30m !== undefined || write12h !== undefined ? (write30m ?? 0) + (write12h ?? 0) : 0);
  return {
    // 字段不一致（读写之和超过总输入）时普通输入按 0 计，不出现负数
    inputTokens: input === undefined ? undefined : Math.max(input - cached - written, 0),
    outputTokens: num(raw.output_tokens),
    cacheReadTokens: input === undefined ? undefined : cached,
    cacheWriteTokens: input === undefined ? undefined : written,
    ...(write12h !== undefined ? { cacheWrite1hTokens: write12h } : {}),
  };
}

/**
 * Gemini usageMetadata：promptTokenCount 是全部提示，含隐式 / 显式缓存命中（cachedContentTokenCount）；
 * 工具调用结果另计在 toolUsePromptTokenCount，同样按输入计价；思考 token（thoughtsTokenCount）按输出计价。
 * Gemini 的缓存写入不按次收费（显式缓存按存储时长另计，不在单次响应里），因此写入恒为 0。
 */
function googleUsage(raw: Json): Partial<NormalizedUsage> {
  const prompt = num(raw.promptTokenCount);
  const cached = num(raw.cachedContentTokenCount) ?? 0;
  const toolPrompt = num(raw.toolUsePromptTokenCount) ?? 0;
  const candidates = num(raw.candidatesTokenCount);
  const thoughts = num(raw.thoughtsTokenCount) ?? 0;
  return {
    // 字段不一致（缓存命中超过提示）时普通输入按 0 计，不出现负数
    inputTokens: prompt === undefined ? undefined : Math.max(prompt - cached, 0) + toolPrompt,
    outputTokens: candidates === undefined && prompt === undefined ? undefined : (candidates ?? 0) + thoughts,
    cacheReadTokens: prompt === undefined ? undefined : cached,
    cacheWriteTokens: prompt === undefined ? undefined : 0,
  };
}

/**
 * 从一个已解析的响应 JSON 或 SSE 事件里取出用量片段。
 * Anthropic 流式：message_start 带输入与缓存用量，message_delta 带累计的输出用量（后到的覆盖先到的）。
 * OpenAI 流式：response.completed / incomplete / failed 事件的 response.usage 为最终用量。
 * Gemini 流式：每个分片都带截至当时的累计 usageMetadata，最后一片即最终用量。
 */
export function extractUsage(provider: ModelProvider, payload: Json): Partial<NormalizedUsage> | undefined {
  if (provider === 'anthropic') {
    if (payload.type === 'message_start') {
      const usage = obj(obj(payload.message)?.usage);
      return usage && anthropicUsage(usage);
    }
    const usage = obj(payload.usage);
    return usage && anthropicUsage(usage);
  }
  if (provider === 'google') {
    const usage = obj(payload.usageMetadata);
    return usage && googleUsage(usage);
  }
  const usage = obj(obj(payload.response)?.usage) ?? obj(payload.usage);
  return usage && openaiUsage(usage);
}

/**
 * 增量用量累积器：喂入响应字节，结束时给出最终用量。
 * 只关心 usage，不改动、也不缓存要转发给客户端的字节。
 */
export class UsageAccumulator {
  /** 已见到的用量字段；同名字段后到的覆盖先到的 */
  private readonly seen: Partial<NormalizedUsage> = {};
  /** 是否至少见到过一次 usage */
  private sawUsage = false;
  /** SSE 未成行的残余文本 */
  private pending = '';
  /** 非流式 JSON 的完整响应体（上限 maxJsonBytes，超过则放弃解析） */
  private json = '';
  private readonly decoder = new TextDecoder();

  constructor(
    private readonly provider: ModelProvider,
    /** 响应是否为 SSE（按 content-type 判断） */
    private readonly streaming: boolean,
    private readonly maxJsonBytes = 8 * 1024 * 1024,
  ) {}

  push(chunk: Uint8Array): void {
    const text = this.decoder.decode(chunk, { stream: true });
    if (!this.streaming) {
      if (this.json.length + text.length <= this.maxJsonBytes) this.json += text;
      return;
    }
    this.pending += text;
    let newline: number;
    while ((newline = this.pending.indexOf('\n')) >= 0) {
      const line = this.pending.slice(0, newline).replace(/\r$/, '');
      this.pending = this.pending.slice(newline + 1);
      if (line.startsWith('data:')) this.absorb(line.slice(5).trim());
    }
  }

  /** 响应结束后调用；没见到任何 usage 时返回 undefined（即「无法计量」） */
  finish(): NormalizedUsage | undefined {
    if (!this.streaming) this.absorb(this.json);
    else if (this.pending.startsWith('data:')) this.absorb(this.pending.slice(5).trim());
    return this.current();
  }

  /** 当前已累积的用量（连接中断时用于估算） */
  current(): NormalizedUsage | undefined {
    if (!this.sawUsage) return undefined;
    return {
      inputTokens: this.seen.inputTokens ?? 0,
      outputTokens: this.seen.outputTokens ?? 0,
      cacheReadTokens: this.seen.cacheReadTokens ?? 0,
      cacheWriteTokens: this.seen.cacheWriteTokens ?? 0,
      ...(this.seen.cacheWrite1hTokens !== undefined ? { cacheWrite1hTokens: this.seen.cacheWrite1hTokens } : {}),
    };
  }

  private absorb(raw: string): void {
    if (!raw || raw === '[DONE]') return;
    let payload: unknown;
    try {
      payload = JSON.parse(raw);
    } catch {
      return;
    }
    // Gemini 不带 alt=sse 的流式接口返回一个 JSON 数组，每个元素都是一个分片
    for (const item of Array.isArray(payload) ? payload : [payload]) {
      const usage = obj(item) && extractUsage(this.provider, item as Json);
      if (!usage) continue;
      for (const [key, value] of Object.entries(usage) as Array<[keyof NormalizedUsage, number | undefined]>) {
        if (value !== undefined) {
          this.seen[key] = value;
          this.sawUsage = true;
        }
      }
    }
  }
}
