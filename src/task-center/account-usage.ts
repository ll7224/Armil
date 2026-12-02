/**
 * 驾驶舱多账号 Token 消耗与官方 API 等价金额（USD）实测聚合器。
 *
 * 数据来源：本机 `dataDir/control/<stageId>-a<attempt>/local.json`、`inbox/<seq>.json`
 * 与对应阶段日志（`dataDir/logs/<stageId>/attempt-<attempt>.log[.gz]` 及 agy transcript），
 * 按 `(attemptDir, sig)` 内存缓存解析结果，增量查询接近 O(1)。
 *
 * 计价与归集边界：
 * - 优先使用 CLI 原生给出的正数美元成本（`result.total_cost_usd` / `modelUsage.*.costUSD`），
 *   否则先按 provider 过滤、再做精确模型查价后经 `costMicros` 折算；
 * - 未录入价格表的模型不猜测单价，Token 照常统计并在桶上标记 `unpricedTokens` / `costUsd: null`（费用未知）；
 * - 仅有上下文窗口占用（如 agy `usage_update.used`）而缺少请求明细时不造假 Token，记为 `unmeterableCalls`；
 * - 明确记录了 `accountId` 或 `authAccountKey` 的会话只归属对应账号，账号删除后绝不转记到本机默认账号。
 */
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import type { ModelPrice, ModelProvider } from './config.js';
import type { LocalAccountRecord } from './engine-account-registry.js';
import { costMicros, microsToUsd, MICROS_PER_USD, type NormalizedUsage } from './model-usage.js';
import type { SessionModelEngine } from './session-model.js';
import { agyTranscriptPath } from './agy-live.js';

export interface CockpitAccountUsageBucket {
  tokens: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  /** 按官方价格表折算的美元金额；本窗口仅有未定价消耗或不可计量调用时为 null（费用未知） */
  costUsd: number | null;
  /** 本窗口内模型未定价、未计入 costUsd 的 Token 数 */
  unpricedTokens?: number;
  /** 本窗口内缺少逐次用量明细（如仅有上下文占用）的调用数 */
  unmeterableCalls?: number;
}

export interface CockpitAccountUsageSummary {
  window5h: CockpitAccountUsageBucket;
  window7d: CockpitAccountUsageBucket;
  total: CockpitAccountUsageBucket;
  /** 累计缓存命中率（cacheReadTokens / 总提示 token，0～1） */
  cacheHitRate?: number;
  /** 当前正在占用该账号的常驻/运行中会话数 */
  activeSessions: number;
}

interface UsageSample {
  atMs: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  /** 已精确查价或由 CLI 原生给出的微美元；undefined 表示模型未定价（费用未知） */
  costMicros?: number;
  /** 仅有上下文占用、缺少可计量明细 */
  unmeterable?: true;
}

interface CachedAttemptUsage {
  sig: string;
  engine: SessionModelEngine;
  accountId?: string;
  accountKey?: string;
  authMode?: string;
  samples: UsageSample[];
}

const FIVE_HOURS_MS = 5 * 60 * 60 * 1000;
const SEVEN_DAYS_MS = 7 * 24 * 60 * 60 * 1000;

/** 零配置模式内置官方 API 基准单价表（与 config/task-center.example.json 保持一致，不含未定价模型） */
const BUILTIN_FALLBACK_PRICING: readonly ModelPrice[] = [
  { provider: 'anthropic', model: 'claude-fable-5', inputPerMTok: 10, outputPerMTok: 50, cacheReadPerMTok: 1, cacheWritePerMTok: 12.5, cacheWrite1hPerMTok: 20 },
  { provider: 'anthropic', model: 'claude-fable-5-1', inputPerMTok: 10, outputPerMTok: 50, cacheReadPerMTok: 0.25, cacheWritePerMTok: 12.5, cacheWrite1hPerMTok: 20 },
  { provider: 'anthropic', model: 'claude-haiku-4-5', inputPerMTok: 1, outputPerMTok: 5, cacheReadPerMTok: 0.1, cacheWritePerMTok: 1.25, cacheWrite1hPerMTok: 2 },
  { provider: 'anthropic', model: 'claude-haiku-4-5-20251001', inputPerMTok: 1, outputPerMTok: 5, cacheReadPerMTok: 0.1, cacheWritePerMTok: 1.25, cacheWrite1hPerMTok: 2 },
  { provider: 'anthropic', model: 'claude-haiku-5-5', inputPerMTok: 0.1, outputPerMTok: 0.5, cacheReadPerMTok: 0.01, cacheWritePerMTok: 0.125, cacheWrite1hPerMTok: 0.2, longContext: { thresholdTokens: 100000, inputPerMTok: 0.5, outputPerMTok: 2.5, cacheReadPerMTok: 0.05, cacheWritePerMTok: 0.625, cacheWrite1hPerMTok: 1 } },
  { provider: 'anthropic', model: 'claude-opus-4-5', inputPerMTok: 5, outputPerMTok: 25, cacheReadPerMTok: 0.5, cacheWritePerMTok: 6.25, cacheWrite1hPerMTok: 10 },
  { provider: 'anthropic', model: 'claude-opus-4-5-20251101', inputPerMTok: 5, outputPerMTok: 25, cacheReadPerMTok: 0.5, cacheWritePerMTok: 6.25, cacheWrite1hPerMTok: 10 },
  { provider: 'anthropic', model: 'claude-opus-4-6', inputPerMTok: 5, outputPerMTok: 25, cacheReadPerMTok: 0.5, cacheWritePerMTok: 6.25, cacheWrite1hPerMTok: 10 },
  { provider: 'anthropic', model: 'claude-opus-4-7', inputPerMTok: 5, outputPerMTok: 25, cacheReadPerMTok: 0.5, cacheWritePerMTok: 6.25, cacheWrite1hPerMTok: 10 },
  { provider: 'anthropic', model: 'claude-opus-4-8', inputPerMTok: 5, outputPerMTok: 25, cacheReadPerMTok: 0.5, cacheWritePerMTok: 6.25, cacheWrite1hPerMTok: 10 },
  { provider: 'anthropic', model: 'claude-opus-5', inputPerMTok: 5, outputPerMTok: 25, cacheReadPerMTok: 0.5, cacheWritePerMTok: 6.25, cacheWrite1hPerMTok: 10 },
  { provider: 'anthropic', model: 'claude-opus-5-5', inputPerMTok: 4, outputPerMTok: 20, cacheReadPerMTok: 0.2, cacheWritePerMTok: 5, cacheWrite1hPerMTok: 8 },
  { provider: 'anthropic', model: 'claude-sonnet-4-5', inputPerMTok: 3, outputPerMTok: 15, cacheReadPerMTok: 0.3, cacheWritePerMTok: 3.75, cacheWrite1hPerMTok: 6 },
  { provider: 'anthropic', model: 'claude-sonnet-4-5-20250929', inputPerMTok: 3, outputPerMTok: 15, cacheReadPerMTok: 0.3, cacheWritePerMTok: 3.75, cacheWrite1hPerMTok: 6 },
  { provider: 'anthropic', model: 'claude-sonnet-4-6', inputPerMTok: 3, outputPerMTok: 15, cacheReadPerMTok: 0.3, cacheWritePerMTok: 3.75, cacheWrite1hPerMTok: 6 },
  { provider: 'anthropic', model: 'claude-sonnet-5', inputPerMTok: 2, outputPerMTok: 10, cacheReadPerMTok: 0.2, cacheWritePerMTok: 2.5, cacheWrite1hPerMTok: 4 },
  { provider: 'anthropic', model: 'claude-sonnet-5-5', inputPerMTok: 2, outputPerMTok: 10, cacheReadPerMTok: 0.1, cacheWritePerMTok: 2.5, cacheWrite1hPerMTok: 4 },
  { provider: 'openai', model: 'gpt-5', inputPerMTok: 1.25, outputPerMTok: 10, cacheReadPerMTok: 0.125, cacheWritePerMTok: 1.25 },
  { provider: 'openai', model: 'gpt-5-codex', inputPerMTok: 1.25, outputPerMTok: 10, cacheReadPerMTok: 0.125, cacheWritePerMTok: 1.25 },
  { provider: 'openai', model: 'gpt-6.1-sol', inputPerMTok: 2, outputPerMTok: 10, cacheReadPerMTok: 0.1, cacheWritePerMTok: 2.5, cacheWrite1hPerMTok: 5, longContext: { thresholdTokens: 272000, inputPerMTok: 4, outputPerMTok: 15, cacheReadPerMTok: 0.2, cacheWritePerMTok: 5, cacheWrite1hPerMTok: 10 } },
  { provider: 'openai', model: 'gpt-6.1-terra', inputPerMTok: 1, outputPerMTok: 5, cacheReadPerMTok: 0.05, cacheWritePerMTok: 1.25, cacheWrite1hPerMTok: 2.5, longContext: { thresholdTokens: 272000, inputPerMTok: 2, outputPerMTok: 7.5, cacheReadPerMTok: 0.1, cacheWritePerMTok: 2.5, cacheWrite1hPerMTok: 5 } },
  { provider: 'openai', model: 'gpt-6.2-sol', inputPerMTok: 2, outputPerMTok: 10, cacheReadPerMTok: 0.1, cacheWritePerMTok: 2.5, cacheWrite1hPerMTok: 5, longContext: { thresholdTokens: 272000, inputPerMTok: 4, outputPerMTok: 15, cacheReadPerMTok: 0.2, cacheWritePerMTok: 5, cacheWrite1hPerMTok: 10 } },
  { provider: 'openai', model: 'gpt-6.2-astra', inputPerMTok: 8, outputPerMTok: 40, cacheReadPerMTok: 0.4, cacheWritePerMTok: 10, cacheWrite1hPerMTok: 20, longContext: { thresholdTokens: 272000, inputPerMTok: 16, outputPerMTok: 60, cacheReadPerMTok: 0.8, cacheWritePerMTok: 20, cacheWrite1hPerMTok: 40 } },
  { provider: 'openai', model: 'codex-mini', inputPerMTok: 1.5, outputPerMTok: 6, cacheReadPerMTok: 0.375, cacheWritePerMTok: 1.5 },
  { provider: 'openai', model: 'o3', inputPerMTok: 2, outputPerMTok: 8, cacheReadPerMTok: 0.5, cacheWritePerMTok: 2 },
  { provider: 'openai', model: 'o4-mini', inputPerMTok: 1.1, outputPerMTok: 4.4, cacheReadPerMTok: 0.275, cacheWritePerMTok: 1.1 },
  { provider: 'google', model: 'gemini-4-carbon', inputPerMTok: 4, outputPerMTok: 20, cacheReadPerMTok: 0.2 },
  { provider: 'google', model: 'gemini-4-neon', inputPerMTok: 3, outputPerMTok: 15, cacheReadPerMTok: 0.15 },
  { provider: 'google', model: 'gemini-4-hydrogen', inputPerMTok: 1.5, outputPerMTok: 7.5, cacheReadPerMTok: 0.075 },
  { provider: 'google', model: 'gemini-3.1-pro-preview', inputPerMTok: 2, outputPerMTok: 12, cacheReadPerMTok: 0.2, longContext: { thresholdTokens: 200000, inputPerMTok: 4, outputPerMTok: 18, cacheReadPerMTok: 0.4 } },
  { provider: 'google', model: 'gemini-2.5-pro', inputPerMTok: 1.25, outputPerMTok: 10, cacheReadPerMTok: 0.125, longContext: { thresholdTokens: 200000, inputPerMTok: 2.5, outputPerMTok: 15, cacheReadPerMTok: 0.25 } },
  { provider: 'google', model: 'gemini-3-flash-preview', inputPerMTok: 0.5, outputPerMTok: 3, cacheReadPerMTok: 0.05 },
  { provider: 'google', model: 'gemini-2.5-flash', inputPerMTok: 0.3, outputPerMTok: 2.5, cacheReadPerMTok: 0.03 },
  { provider: 'google', model: 'gemini-3.5-flash-lite', inputPerMTok: 0.3, outputPerMTok: 2.5, cacheReadPerMTok: 0.03 },
  { provider: 'google', model: 'gemini-3.1-flash-lite', inputPerMTok: 0.25, outputPerMTok: 1.5, cacheReadPerMTok: 0.025 },
  { provider: 'google', model: 'gemini-2.5-flash-lite', inputPerMTok: 0.1, outputPerMTok: 0.4, cacheReadPerMTok: 0.01 },
];

const attemptCache = new Map<string, CachedAttemptUsage>();
const MAX_ATTEMPT_CACHE = 4000;

function nonNegInt(v: unknown): number {
  return typeof v === 'number' && Number.isFinite(v) && v > 0 ? Math.floor(v) : 0;
}

function cleanModelId(raw: string | undefined): string {
  if (!raw) return '';
  return raw.trim().toLowerCase().replace(/\[\d+[mk]\]$/i, '');
}

/** 剥离中转/渠道前缀（如 codex-2/gpt-6.1-sol -> gpt-6.1-sol、vm2api/claude-opus-5-5 -> claude-opus-5-5） */
function stripChannelPrefix(cleaned: string): string {
  const slashIdx = cleaned.lastIndexOf('/');
  return slashIdx >= 0 ? cleaned.slice(slashIdx + 1) : cleaned;
}

/** 根据引擎与模型 ID 确定计价 provider：claude-code 恒为 anthropic，codex 恒为 openai，agy 支持跨厂商模型 */
function providerForEngine(engine: SessionModelEngine, model: string): ModelProvider {
  if (engine === 'claude-code') return 'anthropic';
  if (engine === 'codex') return 'openai';
  if (model.startsWith('claude')) return 'anthropic';
  if (model.startsWith('gpt-') || /^o[134](?:-|$)/.test(model) || model.includes('codex')) return 'openai';
  return 'google';
}

function matchesModelInProvider(pricedModel: string, targetModel: string): boolean {
  const base = pricedModel.toLowerCase();
  if (base === targetModel) return true;
  // 仅允许同一模型的日期快照、-latest 或思考强度档位后缀（如 gemini-4-neon-high、claude-sonnet-4-6-20260514）
  if (targetModel.startsWith(`${base}-`)) {
    const suffix = targetModel.slice(base.length + 1);
    if (/^(?:(?:\d{8}|latest)(?:-(?:low|medium|high|xhigh|max))?|(?:low|medium|high|xhigh|max))$/.test(suffix)) return true;
  }
  return false;
}

/**
 * 严格按 provider + 明确模型 ID 查价；支持剥离中转渠道前缀与思考档位后缀；
 * 查不到时返回 undefined（绝不静默套用其他模型价格）。
 */
export function resolvePriceForModel(
  engine: SessionModelEngine,
  rawModel: string | undefined,
  customPricing?: readonly ModelPrice[],
): ModelPrice | undefined {
  const rawClean = cleanModelId(rawModel);
  if (!rawClean) return undefined;
  const model = stripChannelPrefix(rawClean);
  if (!model) return undefined;
  const provider = providerForEngine(engine, model);

  // 1. 优先查用户自定义价格表（同 provider 内先按原始串精确匹配，再按剥离前缀后的规范模型 ID 与快照/档位后缀匹配）
  const customScoped = (customPricing ?? []).filter(p => p.provider === provider);
  const customRawExact = customScoped.find(p => p.model.toLowerCase() === rawClean);
  if (customRawExact) return customRawExact;
  const customExact = customScoped.find(p => p.model.toLowerCase() === model);
  if (customExact) return customExact;
  const customSuffixed = customScoped.find(p => matchesModelInProvider(p.model, model));
  if (customSuffixed) return customSuffixed;

  // 2. 回退内置官方基准单价表（同样严格限定 provider 与明确模型 ID）
  const builtinScoped = BUILTIN_FALLBACK_PRICING.filter(p => p.provider === provider);
  const builtinExact = builtinScoped.find(p => p.model.toLowerCase() === model);
  if (builtinExact) return builtinExact;
  return builtinScoped.find(p => matchesModelInProvider(p.model, model));
}

function fileSig(path: string): string {
  try {
    const st = statSync(path);
    return `${st.size}:${Math.trunc(st.mtimeMs)}`;
  } catch {
    return '-';
  }
}

function readLogText(baseLogPath: string): { text: string; sig: string } {
  const plainSig = fileSig(baseLogPath);
  if (plainSig !== '-') {
    try {
      return { text: readFileSync(baseLogPath, 'utf8'), sig: `p:${plainSig}` };
    } catch { /* ignore */ }
  }
  const gzPath = `${baseLogPath}.gz`;
  const gzSig = fileSig(gzPath);
  if (gzSig !== '-') {
    try {
      return { text: gunzipSync(readFileSync(gzPath)).toString('utf8'), sig: `z:${gzSig}` };
    } catch { /* ignore */ }
  }
  return { text: '', sig: 'none' };
}

/**
 * 只读扫描真实 AttemptInbox 目录（`control/<dir>/inbox/<seq>.json`）：
 * 返回目录签名（供缓存失效）与按序号排列的轮次提示时间戳列表。
 */
function inspectInbox(controlDir: string): { sig: string; files: Array<{ seq: number; path: string }> } {
  const inboxDir = join(controlDir, 'inbox');
  if (!existsSync(inboxDir)) return { sig: 'none', files: [] };
  let names: string[];
  try { names = readdirSync(inboxDir); } catch { return { sig: 'none', files: [] }; }
  const numbered: Array<{ seq: number; path: string; fsig: string }> = [];
  for (const name of names) {
    const m = /^(\d+)\.json$/.exec(name);
    if (!m) continue;
    const p = join(inboxDir, name);
    numbered.push({ seq: Number(m[1]), path: p, fsig: fileSig(p) });
  }
  numbered.sort((a, b) => a.seq - b.seq);
  const sig = numbered.length
    ? numbered.map(item => `${item.seq}=${item.fsig}`).join(',')
    : 'empty';
  return { sig, files: numbered.map(({ seq, path }) => ({ seq, path })) };
}

function readPromptTimestamps(files: readonly { seq: number; path: string }[]): number[] {
  const out: number[] = [];
  for (const file of files) {
    try {
      const entry = JSON.parse(readFileSync(file.path, 'utf8')) as {
        kind?: unknown;
        method?: unknown;
        at?: unknown;
      };
      const isTurnPrompt = entry.method !== 'turn/steer'
        && (!entry.kind
          || entry.kind === 'prompt'
          || entry.method === 'turn/start'
          || entry.method === 'review/start');
      if (isTurnPrompt && typeof entry.at === 'string') {
        const ms = Date.parse(entry.at);
        if (Number.isFinite(ms)) out.push(ms);
      }
    } catch { /* skip malformed inbox file */ }
  }
  return out;
}

function parseIsoMs(v: unknown, fallbackMs: number): number {
  if (typeof v === 'string' && v) {
    const ms = Date.parse(v);
    if (Number.isFinite(ms)) return ms;
  }
  return fallbackMs;
}

function makeSample(
  atMs: number,
  usage: NormalizedUsage,
  engine: SessionModelEngine,
  model: string | undefined,
  customPricing?: readonly ModelPrice[],
  explicitCostUsd?: number,
): UsageSample | undefined {
  const totalTok = usage.inputTokens + usage.outputTokens + usage.cacheReadTokens + usage.cacheWriteTokens;
  if (totalTok <= 0 && (!explicitCostUsd || explicitCostUsd <= 0)) return undefined;
  let micros: number | undefined;
  if (typeof explicitCostUsd === 'number' && Number.isFinite(explicitCostUsd) && explicitCostUsd > 0) {
    micros = Math.round(explicitCostUsd * MICROS_PER_USD);
  } else {
    const price = resolvePriceForModel(engine, model, customPricing);
    if (price) micros = costMicros(usage, price);
  }
  return {
    atMs,
    inputTokens: usage.inputTokens,
    outputTokens: usage.outputTokens,
    cacheReadTokens: usage.cacheReadTokens,
    cacheWriteTokens: usage.cacheWriteTokens,
    ...(micros !== undefined ? { costMicros: micros } : {}),
  };
}

function parseClaudeLogSamples(
  log: string,
  promptTimes: readonly number[],
  defaultAtMs: number,
  defaultModel: string | undefined,
  customPricing?: readonly ModelPrice[],
): UsageSample[] {
  const samples: UsageSample[] = [];
  let turnIdx = 0;
  let currentModel = defaultModel;
  let openTurnAssistants = new Map<string, { atMs: number; model?: string; usage: NormalizedUsage }>();

  for (const line of log.split('\n')) {
    if (!line.startsWith('{')) continue;
    let obj: Record<string, unknown>;
    try { obj = JSON.parse(line) as Record<string, unknown>; } catch { continue; }
    const lineAt = parseIsoMs(obj.timestamp, promptTimes[turnIdx] ?? promptTimes[promptTimes.length - 1] ?? defaultAtMs);

    if (obj.type === 'system' && typeof obj.model === 'string') {
      currentModel = obj.model;
      continue;
    }

    if (obj.type === 'assistant' && obj.message && typeof obj.message === 'object') {
      const msg = obj.message as Record<string, unknown>;
      if (typeof msg.model === 'string') currentModel = msg.model;
      const u = msg.usage as Record<string, unknown> | undefined;
      if (u && typeof u === 'object') {
        const msgId = typeof msg.id === 'string' && msg.id ? msg.id : `anon-${openTurnAssistants.size}`;
        openTurnAssistants.set(msgId, {
          atMs: lineAt,
          model: typeof msg.model === 'string' ? msg.model : currentModel,
          usage: {
            inputTokens: nonNegInt(u.input_tokens),
            outputTokens: nonNegInt(u.output_tokens),
            cacheReadTokens: nonNegInt(u.cache_read_input_tokens),
            cacheWriteTokens: nonNegInt(u.cache_creation_input_tokens),
          },
        });
      }
      continue;
    }

    if (obj.type === 'result') {
      const turnAt = parseIsoMs(obj.timestamp, promptTimes[turnIdx] ?? defaultAtMs);
      turnIdx += 1;
      const modelUsage = obj.modelUsage as Record<string, Record<string, unknown>> | undefined;
      let emittedFromResult = false;
      if (modelUsage && typeof modelUsage === 'object') {
        const entries = Object.entries(modelUsage);
        const hasTokenBreakdown = entries.some(([, mu]) =>
          mu && typeof mu === 'object' && (
            nonNegInt(mu.inputTokens) + nonNegInt(mu.outputTokens) + nonNegInt(mu.cacheReadInputTokens) + nonNegInt(mu.cacheCreationInputTokens) > 0
          ));
        if (hasTokenBreakdown) {
          for (const [mName, mu] of entries) {
            if (!mu || typeof mu !== 'object') continue;
            const sample = makeSample(
              turnAt,
              {
                inputTokens: nonNegInt(mu.inputTokens),
                outputTokens: nonNegInt(mu.outputTokens),
                cacheReadTokens: nonNegInt(mu.cacheReadInputTokens),
                cacheWriteTokens: nonNegInt(mu.cacheCreationInputTokens),
              },
              'claude-code',
              mName,
              customPricing,
              typeof mu.costUSD === 'number' ? mu.costUSD : undefined,
            );
            if (sample) {
              samples.push(sample);
              emittedFromResult = true;
            }
          }
        }
      }

      if (!emittedFromResult && obj.usage && typeof obj.usage === 'object') {
        const u = obj.usage as Record<string, unknown>;
        const sample = makeSample(
          turnAt,
          {
            inputTokens: nonNegInt(u.input_tokens),
            outputTokens: nonNegInt(u.output_tokens),
            cacheReadTokens: nonNegInt(u.cache_read_input_tokens),
            cacheWriteTokens: nonNegInt(u.cache_creation_input_tokens),
          },
          'claude-code',
          currentModel,
          customPricing,
          typeof obj.total_cost_usd === 'number' ? obj.total_cost_usd : undefined,
        );
        if (sample) {
          samples.push(sample);
          emittedFromResult = true;
        }
      }

      if (!emittedFromResult && openTurnAssistants.size > 0) {
        for (const item of openTurnAssistants.values()) {
          const sample = makeSample(item.atMs, item.usage, 'claude-code', item.model ?? currentModel, customPricing);
          if (sample) samples.push(sample);
        }
      }
      openTurnAssistants = new Map();
    }
  }

  for (const item of openTurnAssistants.values()) {
    const sample = makeSample(item.atMs, item.usage, 'claude-code', item.model ?? currentModel, customPricing);
    if (sample) samples.push(sample);
  }
  return samples;
}

function parseCodexBreakdown(raw: unknown): NormalizedUsage | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const b = raw as Record<string, unknown>;
  const rawInput = nonNegInt(b.inputTokens ?? b.input_tokens);
  const cacheRead = nonNegInt(b.cachedInputTokens ?? b.cached_input_tokens);
  const cacheWrite = nonNegInt(b.cacheWriteInputTokens ?? b.cache_write_input_tokens);
  const output = nonNegInt(b.outputTokens ?? b.output_tokens);
  const uncachedInput = Math.max(0, rawInput - cacheRead - cacheWrite);
  if (uncachedInput + cacheRead + cacheWrite + output <= 0) return undefined;
  return {
    inputTokens: uncachedInput,
    outputTokens: output,
    cacheReadTokens: cacheRead,
    cacheWriteTokens: cacheWrite,
  };
}

function parseCodexLogSamples(
  log: string,
  promptTimes: readonly number[],
  defaultAtMs: number,
  defaultModel: string | undefined,
  customPricing?: readonly ModelPrice[],
): UsageSample[] {
  const samples: UsageSample[] = [];
  let currentModel = defaultModel;
  let turnIdx = 0;
  let prevTotal: { rawInput: number; cacheRead: number; cacheWrite: number; output: number } | undefined;

  for (const line of log.split('\n')) {
    if (!line.startsWith('{')) continue;
    let obj: Record<string, unknown>;
    try { obj = JSON.parse(line) as Record<string, unknown>; } catch { continue; }
    const method = typeof obj.method === 'string' ? obj.method : '';
    const params = obj.params && typeof obj.params === 'object' ? obj.params as Record<string, unknown> : undefined;

    if (method === 'turn/started') {
      turnIdx += 1;
      continue;
    }
    if (params && typeof params.model === 'string') {
      currentModel = params.model;
    }
    if (method === 'thread/tokenUsage/updated' && params) {
      const atMs = parseIsoMs(obj.timestamp ?? params.updatedAt, promptTimes[Math.max(0, turnIdx - 1)] ?? defaultAtMs);
      const tu = params.tokenUsage && typeof params.tokenUsage === 'object'
        ? params.tokenUsage as Record<string, unknown>
        : undefined;
      if (!tu) continue;
      const totalObj = (tu.total ?? tu.total_token_usage) as Record<string, unknown> | undefined;
      const lastObj = tu.last ?? tu.last_token_usage;

      if (totalObj && typeof totalObj === 'object') {
        const nextTotal = {
          rawInput: nonNegInt(totalObj.inputTokens ?? totalObj.input_tokens),
          cacheRead: nonNegInt(totalObj.cachedInputTokens ?? totalObj.cached_input_tokens),
          cacheWrite: nonNegInt(totalObj.cacheWriteInputTokens ?? totalObj.cache_write_input_tokens),
          output: nonNegInt(totalObj.outputTokens ?? totalObj.output_tokens),
        };
        if (!prevTotal) {
          prevTotal = nextTotal;
          // 首条事件优先取 last，避免跨号续接时把旧 attempt 的累计 total 重复计入新账号
          const firstUsage = parseCodexBreakdown(lastObj) ?? parseCodexBreakdown(totalObj);
          if (firstUsage) {
            const sample = makeSample(atMs, firstUsage, 'codex', currentModel, customPricing);
            if (sample) samples.push(sample);
          }
        } else {
          const dRawIn = Math.max(0, nextTotal.rawInput - prevTotal.rawInput);
          const dRead = Math.max(0, nextTotal.cacheRead - prevTotal.cacheRead);
          const dWrite = Math.max(0, nextTotal.cacheWrite - prevTotal.cacheWrite);
          const dOut = Math.max(0, nextTotal.output - prevTotal.output);
          if (dRawIn + dRead + dWrite + dOut > 0) {
            prevTotal = nextTotal;
            const deltaUsage: NormalizedUsage = {
              inputTokens: Math.max(0, dRawIn - dRead - dWrite),
              outputTokens: dOut,
              cacheReadTokens: dRead,
              cacheWriteTokens: dWrite,
            };
            const sample = makeSample(atMs, deltaUsage, 'codex', currentModel, customPricing);
            if (sample) samples.push(sample);
          }
        }
      } else {
        const lastUsage = parseCodexBreakdown(lastObj);
        if (lastUsage) {
          const sample = makeSample(atMs, lastUsage, 'codex', currentModel, customPricing);
          if (sample) samples.push(sample);
        }
      }
    }
  }
  return samples;
}

function parseAgySamples(
  log: string,
  transcriptText: string | undefined,
  startedAtMs: number,
  endedBeforeMs: number,
  promptTimes: readonly number[],
  defaultModel: string | undefined,
  customPricing?: readonly ModelPrice[],
): UsageSample[] {
  // 1. 优先解析 transcript_full.jsonl 中的逐次 PLANNER_RESPONSE，严格按半开区间 [startedAtMs, endedBeforeMs) 归属，防止相邻 attempt 重叠双计
  if (transcriptText) {
    const samples: UsageSample[] = [];
    for (const line of transcriptText.split('\n')) {
      if (!line.startsWith('{')) continue;
      let rec: Record<string, unknown>;
      try { rec = JSON.parse(line) as Record<string, unknown>; } catch { continue; }
      if (rec.type !== 'PLANNER_RESPONSE') continue;
      const atMs = parseIsoMs(rec.created_at, NaN);
      if (!Number.isFinite(atMs) || atMs < startedAtMs || atMs >= endedBeforeMs) continue;
      const inputTokens = nonNegInt(rec.input_tokens);
      const cacheReadTokens = nonNegInt(rec.cache_read_tokens);
      const cacheWriteTokens = nonNegInt(rec.cache_write_tokens);
      const outputTokens = nonNegInt(rec.output_tokens);
      const model = typeof rec.model === 'string' ? rec.model : defaultModel;
      const sample = makeSample(
        atMs,
        { inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens },
        'agy',
        model,
        customPricing,
      );
      if (sample) samples.push(sample);
    }
    if (samples.length > 0) return samples;
  }

  // 2. 回退解析 ACP 日志：仅当包含明确请求用量明细时才计量；仅有上下文窗口占用（used/size）记为不可计量，不伪造输入 Token 或费用
  const samples: UsageSample[] = [];
  let turnIdx = 0;
  let currentModel = defaultModel;
  let pendingUsage: { atMs: number; usage?: NormalizedUsage; unmeterable?: true } | undefined;

  const flushPending = () => {
    if (!pendingUsage) return;
    if (pendingUsage.usage) {
      const s = makeSample(pendingUsage.atMs, pendingUsage.usage, 'agy', currentModel, customPricing);
      if (s) samples.push(s);
    } else if (pendingUsage.unmeterable) {
      samples.push({
        atMs: pendingUsage.atMs,
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        unmeterable: true,
      });
    }
    pendingUsage = undefined;
  };

  for (const line of log.split('\n')) {
    if (!line.startsWith('{')) continue;
    let obj: Record<string, unknown>;
    try { obj = JSON.parse(line) as Record<string, unknown>; } catch { continue; }
    const method = typeof obj.method === 'string' ? obj.method : '';
    const params = obj.params && typeof obj.params === 'object' ? obj.params as Record<string, unknown> : undefined;

    if (method === 'session/prompt') {
      flushPending();
      turnIdx += 1;
      continue;
    }

    if (method === 'session/update' && params?.update && typeof params.update === 'object') {
      const upd = params.update as Record<string, unknown>;
      if (upd.sessionUpdate === 'config_option_update' && (upd.configId === 'model' || upd.category === 'model') && typeof upd.value === 'string') {
        currentModel = upd.value;
      } else if (upd.sessionUpdate === 'usage_update') {
        const input = nonNegInt(upd.inputTokens ?? upd.input_tokens);
        const cacheRead = nonNegInt(upd.cachedReadTokens ?? upd.cached_read_tokens ?? upd.cacheReadTokens ?? upd.cache_read_tokens);
        const cacheWrite = nonNegInt(upd.cachedWriteTokens ?? upd.cached_write_tokens ?? upd.cacheWriteTokens ?? upd.cache_write_tokens);
        const output = nonNegInt(upd.outputTokens ?? upd.output_tokens);
        const atMs = promptTimes[Math.max(0, turnIdx - 1)] ?? startedAtMs;
        if (input + cacheRead + cacheWrite + output > 0) {
          pendingUsage = {
            atMs,
            usage: { inputTokens: input, outputTokens: output, cacheReadTokens: cacheRead, cacheWriteTokens: cacheWrite },
          };
        } else if (nonNegInt(upd.used ?? upd.usedTokens) > 0 && !pendingUsage?.usage) {
          pendingUsage = { atMs, unmeterable: true };
        }
      }
      continue;
    }

    if (obj.result && typeof obj.result === 'object') {
      const res = obj.result as Record<string, unknown>;
      if (res.usage && typeof res.usage === 'object') {
        const u = res.usage as Record<string, unknown>;
        const usage: NormalizedUsage = {
          inputTokens: nonNegInt(u.inputTokens ?? u.input_tokens),
          outputTokens: nonNegInt(u.outputTokens ?? u.output_tokens),
          cacheReadTokens: nonNegInt(u.cachedReadTokens ?? u.cached_read_tokens ?? u.cacheReadTokens ?? u.cache_read_tokens),
          cacheWriteTokens: nonNegInt(u.cachedWriteTokens ?? u.cached_write_tokens ?? u.cacheWriteTokens ?? u.cache_write_tokens),
        };
        const s = makeSample(promptTimes[Math.max(0, turnIdx - 1)] ?? startedAtMs, usage, 'agy', currentModel, customPricing);
        if (s) {
          samples.push(s);
          pendingUsage = undefined;
        }
      } else if (res.stopReason) {
        flushPending();
      }
    }
  }

  flushPending();
  return samples;
}

function emptyBucket(): CockpitAccountUsageBucket {
  return { tokens: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 0 };
}

interface RawAttemptMeta {
  stageId: string;
  attempt: number;
  controlDir: string;
  engine: SessionModelEngine;
  sessionId?: string;
  accountId?: string;
  authAccountKey?: string;
  authMode?: string;
  model?: string;
  startedAtMs: number;
  lastTurnEndedAtMs?: number;
}

interface RawWindowAccum {
  inTok: number;
  outTok: number;
  readTok: number;
  writeTok: number;
  micros: number;
  pricedSamples: number;
  unpricedTokens: number;
  unmeterableCalls: number;
}

function emptyAccum(): RawWindowAccum {
  return { inTok: 0, outTok: 0, readTok: 0, writeTok: 0, micros: 0, pricedSamples: 0, unpricedTokens: 0, unmeterableCalls: 0 };
}

function addSampleToAccum(acc: RawWindowAccum, s: UsageSample): void {
  if (s.unmeterable) {
    acc.unmeterableCalls += 1;
    return;
  }
  const tok = s.inputTokens + s.outputTokens + s.cacheReadTokens + s.cacheWriteTokens;
  acc.inTok += s.inputTokens;
  acc.outTok += s.outputTokens;
  acc.readTok += s.cacheReadTokens;
  acc.writeTok += s.cacheWriteTokens;
  if (s.costMicros !== undefined) {
    acc.micros += s.costMicros;
    acc.pricedSamples += 1;
  } else {
    acc.unpricedTokens += tok;
  }
}

function serializePricingSig(pricing?: readonly ModelPrice[]): string {
  if (!pricing?.length) return 'builtin';
  return pricing
    .map(p => `${p.provider}:${p.model}:${p.inputPerMTok}:${p.outputPerMTok}:${p.cacheReadPerMTok ?? ''}:${p.cacheWritePerMTok ?? ''}:${p.cacheWrite1hPerMTok ?? ''}:${p.longContext?.thresholdTokens ?? ''}`)
    .join('|');
}

export function collectAccountUsageSummaries(params: {
  dataDir: string;
  accounts: readonly LocalAccountRecord[];
  activeSessionsByAccount?: ReadonlyMap<string, number>;
  pricing?: readonly ModelPrice[];
  nowMs?: number;
}): Map<string, CockpitAccountUsageSummary> {
  const nowMs = params.nowMs ?? Date.now();
  const cutoff5h = nowMs - FIVE_HOURS_MS;
  const cutoff7d = nowMs - SEVEN_DAYS_MS;

  const accById = new Map<string, { w5h: RawWindowAccum; w7d: RawWindowAccum; tot: RawWindowAccum }>();
  const hostDefaultByEngine = new Map<SessionModelEngine, string>();
  const accountByEngineAndKey = new Map<string, string>();
  const validAccountIds = new Set<string>();

  for (const acct of params.accounts) {
    validAccountIds.add(acct.id);
    accById.set(acct.id, { w5h: emptyAccum(), w7d: emptyAccum(), tot: emptyAccum() });
    if (acct.kind === 'host_default' && !hostDefaultByEngine.has(acct.engine)) {
      hostDefaultByEngine.set(acct.engine, acct.id);
    }
    if (acct.accountKey) {
      accountByEngineAndKey.set(`${acct.engine}:${acct.accountKey}`, acct.id);
    }
  }

  const controlRoot = join(params.dataDir, 'control');
  if (existsSync(controlRoot)) {
    let entries: string[] = [];
    try { entries = readdirSync(controlRoot); } catch { entries = []; }

    const attemptsByStage = new Map<string, RawAttemptMeta[]>();
    for (const dirName of entries) {
      const m = /^(.+)-a(\d+)$/.exec(dirName);
      if (!m) continue;
      const stageId = m[1];
      const attempt = Number(m[2]);
      const controlDir = join(controlRoot, dirName);
      const localJsonPath = join(controlDir, 'local.json');
      if (!existsSync(localJsonPath)) continue;
      let rec: Record<string, unknown>;
      try { rec = JSON.parse(readFileSync(localJsonPath, 'utf8')) as Record<string, unknown>; } catch { continue; }
      const rawEngine = typeof rec.engine === 'string' ? rec.engine : 'claude-code';
      if (rawEngine !== 'claude-code' && rawEngine !== 'codex' && rawEngine !== 'agy') continue;
      const startedAtMs = parseIsoMs(rec.startedAt, nowMs);
      const lastTurnEndedAtMs = typeof rec.lastTurnEndedAt === 'string' ? parseIsoMs(rec.lastTurnEndedAt, startedAtMs) : undefined;
      let sessionId = typeof rec.sessionId === 'string' ? rec.sessionId : undefined;
      if (!sessionId && rawEngine === 'agy') {
        try {
          const agyState = JSON.parse(readFileSync(join(controlDir, 'agy-state.json'), 'utf8')) as { sessionId?: string };
          if (typeof agyState.sessionId === 'string') sessionId = agyState.sessionId;
        } catch { /* ignore */ }
      }
      const list = attemptsByStage.get(stageId) ?? [];
      list.push({
        stageId,
        attempt,
        controlDir,
        engine: rawEngine,
        sessionId,
        accountId: typeof rec.accountId === 'string' && rec.accountId ? rec.accountId : undefined,
        authAccountKey: typeof rec.authAccountKey === 'string' && rec.authAccountKey ? rec.authAccountKey : undefined,
        authMode: typeof rec.authMode === 'string' ? rec.authMode : undefined,
        model: typeof rec.runtimeModel === 'string' ? rec.runtimeModel : typeof rec.requestedModel === 'string' ? rec.requestedModel : undefined,
        startedAtMs,
        lastTurnEndedAtMs,
      });
      attemptsByStage.set(stageId, list);
    }

    const pricingSig = serializePricingSig(params.pricing);

    for (const list of attemptsByStage.values()) {
      list.sort((a, b) => a.attempt - b.attempt);
      for (let i = 0; i < list.length; i += 1) {
        const meta = list[i];
        const nextMeta = list[i + 1];
        const endedBeforeMs = nextMeta ? nextMeta.startedAtMs : Number.POSITIVE_INFINITY;

        // 严格归属规则：已声明 accountId / authAccountKey 的会话只归属原账号，删除后绝不转记到本机默认账号
        let resolvedAcctId: string | undefined;
        if (meta.accountId) {
          if (validAccountIds.has(meta.accountId)) resolvedAcctId = meta.accountId;
        } else if (meta.authAccountKey) {
          resolvedAcctId = accountByEngineAndKey.get(`${meta.engine}:${meta.authAccountKey}`);
        } else if (meta.authMode !== 'api-key') {
          resolvedAcctId = hostDefaultByEngine.get(meta.engine);
        }
        if (!resolvedAcctId) continue;
        const bucket = accById.get(resolvedAcctId);
        if (!bucket) continue;

        const baseLogPath = join(params.dataDir, 'logs', meta.stageId, `attempt-${meta.attempt}.log`);
        const plainSig = fileSig(baseLogPath);
        const gzSig = plainSig === '-' ? fileSig(`${baseLogPath}.gz`) : '-';
        const inbox = inspectInbox(meta.controlDir);

        let transcriptPath: string | undefined;
        let transcriptSig = '-';
        if (meta.engine === 'agy' && meta.sessionId) {
          const candidates = [
            ...(meta.accountId ? [agyTranscriptPath(join(params.dataDir, 'accounts', 'agy', meta.accountId), meta.sessionId)] : []),
            agyTranscriptPath(join(meta.controlDir, 'agy-home'), meta.sessionId),
            agyTranscriptPath(homedir(), meta.sessionId),
          ];
          for (const cand of candidates) {
            const s = fileSig(cand);
            if (s !== '-') {
              transcriptPath = cand;
              transcriptSig = s;
              break;
            }
          }
        }

        const cacheKey = `${params.dataDir}::${meta.stageId}-a${meta.attempt}`;
        const sig = `${meta.engine}|${meta.model ?? ''}|${plainSig}|${gzSig}|${inbox.sig}|${transcriptSig}|${meta.startedAtMs}|${endedBeforeMs}|${pricingSig}`;
        let cached = attemptCache.get(cacheKey);
        if (!cached || cached.sig !== sig) {
          const { text: logText } = readLogText(baseLogPath);
          const promptTimes = readPromptTimestamps(inbox.files);
          const defaultAtMs = meta.lastTurnEndedAtMs ?? meta.startedAtMs;
          let samples: UsageSample[] = [];
          if (meta.engine === 'claude-code') {
            samples = parseClaudeLogSamples(logText, promptTimes, defaultAtMs, meta.model, params.pricing);
          } else if (meta.engine === 'codex') {
            samples = parseCodexLogSamples(logText, promptTimes, defaultAtMs, meta.model, params.pricing);
          } else if (meta.engine === 'agy') {
            let transcriptText: string | undefined;
            if (transcriptPath) {
              try { transcriptText = readFileSync(transcriptPath, 'utf8'); } catch { /* ignore */ }
            }
            samples = parseAgySamples(logText, transcriptText, meta.startedAtMs, endedBeforeMs, promptTimes, meta.model, params.pricing);
          }
          cached = {
            sig,
            engine: meta.engine,
            accountId: meta.accountId,
            accountKey: meta.authAccountKey,
            authMode: meta.authMode,
            samples,
          };
          if (attemptCache.size >= MAX_ATTEMPT_CACHE) {
            const oldest = attemptCache.keys().next().value;
            if (oldest !== undefined) attemptCache.delete(oldest);
          }
          attemptCache.set(cacheKey, cached);
        }

        for (const s of cached.samples) {
          addSampleToAccum(bucket.tot, s);
          if (s.atMs >= cutoff7d) addSampleToAccum(bucket.w7d, s);
          if (s.atMs >= cutoff5h) addSampleToAccum(bucket.w5h, s);
        }
      }
    }
  }

  const result = new Map<string, CockpitAccountUsageSummary>();
  for (const acct of params.accounts) {
    const raw = accById.get(acct.id);
    const toBucket = (b?: RawWindowAccum): CockpitAccountUsageBucket => {
      if (!b) return emptyBucket();
      const tokens = b.inTok + b.outTok + b.readTok + b.writeTok;
      const costUnknown = b.pricedSamples === 0 && (b.unpricedTokens > 0 || b.unmeterableCalls > 0);
      return {
        tokens,
        inputTokens: b.inTok,
        outputTokens: b.outTok,
        cacheReadTokens: b.readTok,
        cacheWriteTokens: b.writeTok,
        costUsd: costUnknown ? null : Math.round(microsToUsd(b.micros) * 100) / 100,
        ...(b.unpricedTokens > 0 ? { unpricedTokens: b.unpricedTokens } : {}),
        ...(b.unmeterableCalls > 0 ? { unmeterableCalls: b.unmeterableCalls } : {}),
      };
    };
    const total = toBucket(raw?.tot);
    const promptTotal = total.inputTokens + total.cacheReadTokens + total.cacheWriteTokens;
    const cacheHitRate = promptTotal > 0 ? Math.round((total.cacheReadTokens / promptTotal) * 1000) / 1000 : undefined;
    const activeSessions = params.activeSessionsByAccount?.get(acct.id)
      ?? (acct.kind === 'host_default' ? (params.activeSessionsByAccount?.get(`host_default:${acct.engine}`) ?? 0) : 0);

    result.set(acct.id, {
      window5h: toBucket(raw?.w5h),
      window7d: toBucket(raw?.w7d),
      total,
      ...(cacheHitRate !== undefined ? { cacheHitRate } : {}),
      activeSessions,
    });
  }
  return result;
}
