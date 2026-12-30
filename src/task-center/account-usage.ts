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
import { closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { homedir } from 'node:os';
import { gunzipSync } from 'node:zlib';
import type { ModelPrice, ModelProvider } from './config.js';
import type { LocalAccountRecord } from './engine-account-registry.js';
import { costMicros, microsToUsd, MICROS_PER_USD, type NormalizedUsage } from './usage-math.js';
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

interface ClaudeIncrementalState {
  turnIdx: number;
  currentModel?: string;
  openTurnAssistants: Array<[string, { atMs: number; model?: string; usage: NormalizedUsage }]>;
}

interface CodexIncrementalState {
  turnIdx: number;
  currentModel?: string;
  prevTotal?: { rawInput: number; cacheRead: number; cacheWrite: number; output: number };
}

interface AgyAcpIncrementalState {
  turnIdx: number;
  currentModel?: string;
  pendingUsage?: { atMs: number; usage?: NormalizedUsage; unmeterable?: true };
}

interface PersistedAttemptUsage {
  engine: SessionModelEngine;
  accountId?: string;
  authAccountKey?: string;
  authMode?: string;
  model?: string;
  startedAtMs: number;
  endedBeforeMs?: number;
  sourceKind?: 'plain' | 'gz' | 'transcript';
  inode?: string;
  offset: number;
  gzSig?: string;
  inboxFileSigs?: Record<string, string>;
  transcriptPath?: string;
  transcriptInode?: string;
  transcriptOffset?: number;
  /** 扫描游标与计价来源独立：尚无有效样本时仍保留 ACP 兜底及其独立字节偏移。 */
  transcriptScan?: { sig: string; size: number; scope: string; empty: boolean };
  committedTotal: RawWindowAccum;
  recentSamples: UsageSample[];
  claudeState?: ClaudeIncrementalState;
  codexState?: CodexIncrementalState;
  agyAcpState?: AgyAcpIncrementalState;
}

interface PersistedUsageLedger {
  version: 1;
  pricingSig: string;
  attempts: Record<string, PersistedAttemptUsage>;
}

interface LoadedLedgerCache {
  fileSig: string;
  ledger: PersistedUsageLedger;
  memoryOnly?: boolean;
}

interface LocalMetaCacheEntry {
  sig: string;
  needsAgyState: boolean;
  meta: Omit<RawAttemptMeta, 'stageId' | 'attempt' | 'controlDir'> | null;
}

interface ControlDirListCacheEntry {
  dirSig: string;
  items: Array<{ stageId: string; attempt: number; controlDir: string }>;
}

interface SettledAttemptCacheEntry {
  pricingSig: string;
  controlDirSig: string;
  localSig: string;
  stateSig: string;
  plainSig: string;
  inboxDirSig: string;
  offset: number;
  exited: boolean;
}

const USAGE_LEDGER_FILENAME = 'account-usage-ledger.json';
const ledgerCache = new Map<string, LoadedLedgerCache>();
const localMetaCache = new Map<string, LocalMetaCacheEntry>();
const controlDirListCache = new Map<string, ControlDirListCacheEntry>();
const settledAttemptCache = new Map<string, SettledAttemptCacheEntry>();
const MAX_LOCAL_META_CACHE = 4000;
let lastCollectLogBytesRead = 0;

/** 供诊断与回归测试核查最近一次 collectAccountUsageSummaries 实际读取的日志字节数 */
export function getLastAccountUsageLogBytesRead(): number {
  return lastCollectLogBytesRead;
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
function inspectInbox(controlDir: string): { sig: string; files: Array<{ seq: number; path: string; fsig: string }> } {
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
  return { sig, files: numbered };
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

function fileStatInfo(path: string, precise = false): { size: number; inode: string; sig: string } | undefined {
  try {
    if (precise) {
      const st = statSync(path, { bigint: true });
      return { size: Number(st.size), inode: String(st.ino), sig: `${st.dev}:${st.ino}:${st.size}:${st.mtimeNs}:${st.ctimeNs}` };
    }
    const st = statSync(path);
    return { size: st.size, inode: String(st.ino), sig: `${st.size}:${Math.trunc(st.mtimeMs)}:${st.ino}` };
  } catch {
    return undefined;
  }
}

/**
 * 仅从指定字节偏移增量读取日志新增内容，避免对增长中的大日志全量重读。
 * 末尾无换行符时仅当尾片段本身是合法 JSON 才消费，防止截断尚未刷盘的半行 JSONL。
 */
function readLogChunkFromOffset(path: string, offset: number, fileSize: number): { lines: string[]; nextOffset: number; bytesRead: number } {
  if (fileSize <= offset) return { lines: [], nextOffset: offset, bytesRead: 0 };
  const toRead = fileSize - offset;
  const buf = Buffer.allocUnsafe(toRead);
  let bytesRead = 0;
  let fd: number | undefined;
  try {
    fd = openSync(path, 'r');
    while (bytesRead < toRead) {
      const n = readSync(fd, buf, bytesRead, toRead - bytesRead, offset + bytesRead);
      if (n <= 0) break;
      bytesRead += n;
    }
  } catch {
    return { lines: [], nextOffset: offset, bytesRead: 0 };
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd); } catch { /* ignore */ }
    }
  }
  if (bytesRead <= 0) return { lines: [], nextOffset: offset, bytesRead: 0 };
  lastCollectLogBytesRead += bytesRead;
  const slice = bytesRead < toRead ? buf.subarray(0, bytesRead) : buf;
  const lastNl = slice.lastIndexOf(0x0a);
  if (lastNl === slice.length - 1) {
    const text = slice.toString('utf8', 0, lastNl);
    return { lines: text ? text.split('\n') : [], nextOffset: offset + bytesRead, bytesRead };
  }
  const trailingBuf = lastNl >= 0 ? slice.subarray(lastNl + 1) : slice;
  const trailingText = trailingBuf.toString('utf8').trim();
  let trailingComplete = false;
  if (trailingText.startsWith('{')) {
    try { JSON.parse(trailingText); trailingComplete = true; } catch { trailingComplete = false; }
  } else if (!trailingText) {
    trailingComplete = true;
  }
  if (trailingComplete) {
    const fullText = slice.toString('utf8');
    return { lines: fullText ? fullText.split('\n') : [], nextOffset: offset + bytesRead, bytesRead };
  }
  if (lastNl < 0) {
    return { lines: [], nextOffset: offset, bytesRead };
  }
  const committed = slice.toString('utf8', 0, lastNl);
  return { lines: committed ? committed.split('\n') : [], nextOffset: offset + lastNl + 1, bytesRead };
}

function readGzipLogLines(gzPath: string): string[] {
  try {
    const raw = readFileSync(gzPath);
    lastCollectLogBytesRead += raw.length;
    const text = gunzipSync(raw).toString('utf8');
    return text ? text.split('\n') : [];
  } catch {
    return [];
  }
}

function loadUsageLedger(dataDir: string, pricingSig: string): PersistedUsageLedger {
  const filePath = join(dataDir, USAGE_LEDGER_FILENAME);
  const st = fileStatInfo(filePath);
  const sig = st?.sig ?? '-';
  const cached = ledgerCache.get(dataDir);
  if (cached && cached.fileSig === sig) {
    return cached.ledger;
  }
  let ledger: PersistedUsageLedger | undefined;
  if (st) {
    try {
      const parsed = JSON.parse(readFileSync(filePath, 'utf8')) as Partial<PersistedUsageLedger>;
      if (parsed && parsed.version === 1 && parsed.attempts && typeof parsed.attempts === 'object') {
        ledger = {
          version: 1,
          pricingSig: typeof parsed.pricingSig === 'string' ? parsed.pricingSig : pricingSig,
          attempts: parsed.attempts as Record<string, PersistedAttemptUsage>,
        };
      }
    } catch { /* corrupt ledger falls back to fresh */ }
  }
  if (!ledger) {
    ledger = { version: 1, pricingSig, attempts: {} };
  }
  if (ledgerCache.size >= 64) {
    const oldest = ledgerCache.keys().next().value;
    if (oldest !== undefined) ledgerCache.delete(oldest);
  }
  ledgerCache.set(dataDir, { fileSig: sig, ledger });
  return ledger;
}

let publication = 0;

function saveUsageLedger(dataDir: string, ledger: PersistedUsageLedger): void {
  publication++;
  const filePath = join(dataDir, USAGE_LEDGER_FILENAME);
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  let created = false;
  try {
    mkdirSync(dirname(filePath), { recursive: true });
    writeFileSync(tmpPath, JSON.stringify(ledger), { mode: 0o600, flag: 'wx' });
    created = true;
    renameSync(tmpPath, filePath);
    const st = fileStatInfo(filePath);
    ledgerCache.set(dataDir, { fileSig: st?.sig ?? '-', ledger });
  } catch {
    if (created) try { rmSync(tmpPath, { force: true }); } catch { /* 只读盘 */ }
    // 只读或临时目录不可写时保留内存账本，不影响本次汇总返回
    ledgerCache.set(dataDir, { fileSig: fileStatInfo(filePath)?.sig ?? '-', ledger, memoryOnly: true });
  }
}

function mergeAccumInto(target: RawWindowAccum, src: RawWindowAccum): void {
  target.inTok += src.inTok;
  target.outTok += src.outTok;
  target.readTok += src.readTok;
  target.writeTok += src.writeTok;
  target.micros += src.micros;
  target.pricedSamples += src.pricedSamples;
  target.unpricedTokens += src.unpricedTokens;
  target.unmeterableCalls += src.unmeterableCalls;
}

function feedClaudeLines(
  lines: readonly string[],
  state: ClaudeIncrementalState,
  promptTimes: readonly number[],
  defaultAtMs: number,
  customPricing?: readonly ModelPrice[],
): UsageSample[] {
  const committed: UsageSample[] = [];
  const openTurnAssistants = new Map(state.openTurnAssistants);

  for (const line of lines) {
    if (!line.startsWith('{')) continue;
    let obj: Record<string, unknown>;
    try { obj = JSON.parse(line) as Record<string, unknown>; } catch { continue; }
    const lineAt = parseIsoMs(obj.timestamp, promptTimes[state.turnIdx] ?? promptTimes[promptTimes.length - 1] ?? defaultAtMs);

    if (obj.type === 'system' && typeof obj.model === 'string') {
      state.currentModel = obj.model;
      continue;
    }

    if (obj.type === 'assistant' && obj.message && typeof obj.message === 'object') {
      const msg = obj.message as Record<string, unknown>;
      if (typeof msg.model === 'string') state.currentModel = msg.model;
      const u = msg.usage as Record<string, unknown> | undefined;
      if (u && typeof u === 'object') {
        const msgId = typeof msg.id === 'string' && msg.id ? msg.id : `anon-${openTurnAssistants.size}`;
        openTurnAssistants.set(msgId, {
          atMs: lineAt,
          model: typeof msg.model === 'string' ? msg.model : state.currentModel,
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
      const turnAt = parseIsoMs(obj.timestamp, promptTimes[state.turnIdx] ?? defaultAtMs);
      state.turnIdx += 1;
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
              committed.push(sample);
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
          state.currentModel,
          customPricing,
          typeof obj.total_cost_usd === 'number' ? obj.total_cost_usd : undefined,
        );
        if (sample) {
          committed.push(sample);
          emittedFromResult = true;
        }
      }

      if (!emittedFromResult && openTurnAssistants.size > 0) {
        for (const item of openTurnAssistants.values()) {
          const sample = makeSample(item.atMs, item.usage, 'claude-code', item.model ?? state.currentModel, customPricing);
          if (sample) committed.push(sample);
        }
      }
      openTurnAssistants.clear();
    }
  }

  state.openTurnAssistants = [...openTurnAssistants.entries()];
  return committed;
}

function claudeOpenTurnSamples(state: ClaudeIncrementalState | undefined, customPricing?: readonly ModelPrice[]): UsageSample[] {
  if (!state?.openTurnAssistants.length) return [];
  const out: UsageSample[] = [];
  for (const [, item] of state.openTurnAssistants) {
    const sample = makeSample(item.atMs, item.usage, 'claude-code', item.model ?? state.currentModel, customPricing);
    if (sample) out.push(sample);
  }
  return out;
}

function feedCodexLines(
  lines: readonly string[],
  state: CodexIncrementalState,
  promptTimes: readonly number[],
  defaultAtMs: number,
  customPricing?: readonly ModelPrice[],
): UsageSample[] {
  const samples: UsageSample[] = [];
  for (const line of lines) {
    if (!line.startsWith('{')) continue;
    let obj: Record<string, unknown>;
    try { obj = JSON.parse(line) as Record<string, unknown>; } catch { continue; }
    const method = typeof obj.method === 'string' ? obj.method : '';
    const params = obj.params && typeof obj.params === 'object' ? obj.params as Record<string, unknown> : undefined;

    if (method === 'turn/started') {
      state.turnIdx += 1;
      continue;
    }
    if (params && typeof params.model === 'string') {
      state.currentModel = params.model;
    }
    if (method === 'thread/tokenUsage/updated' && params) {
      const atMs = parseIsoMs(obj.timestamp ?? params.updatedAt, promptTimes[Math.max(0, state.turnIdx - 1)] ?? defaultAtMs);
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
        if (!state.prevTotal) {
          state.prevTotal = nextTotal;
          const firstUsage = parseCodexBreakdown(lastObj) ?? parseCodexBreakdown(totalObj);
          if (firstUsage) {
            const sample = makeSample(atMs, firstUsage, 'codex', state.currentModel, customPricing);
            if (sample) samples.push(sample);
          }
        } else {
          const dRawIn = Math.max(0, nextTotal.rawInput - state.prevTotal.rawInput);
          const dRead = Math.max(0, nextTotal.cacheRead - state.prevTotal.cacheRead);
          const dWrite = Math.max(0, nextTotal.cacheWrite - state.prevTotal.cacheWrite);
          const dOut = Math.max(0, nextTotal.output - state.prevTotal.output);
          if (dRawIn + dRead + dWrite + dOut > 0) {
            state.prevTotal = nextTotal;
            const deltaUsage: NormalizedUsage = {
              inputTokens: Math.max(0, dRawIn - dRead - dWrite),
              outputTokens: dOut,
              cacheReadTokens: dRead,
              cacheWriteTokens: dWrite,
            };
            const sample = makeSample(atMs, deltaUsage, 'codex', state.currentModel, customPricing);
            if (sample) samples.push(sample);
          }
        }
      } else {
        const lastUsage = parseCodexBreakdown(lastObj);
        if (lastUsage) {
          const sample = makeSample(atMs, lastUsage, 'codex', state.currentModel, customPricing);
          if (sample) samples.push(sample);
        }
      }
    }
  }
  return samples;
}

function feedAgyTranscriptLines(
  lines: readonly string[],
  startedAtMs: number,
  endedBeforeMs: number,
  defaultModel: string | undefined,
  customPricing?: readonly ModelPrice[],
): UsageSample[] {
  const samples: UsageSample[] = [];
  for (const line of lines) {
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
  return samples;
}

function feedAgyAcpLines(
  lines: readonly string[],
  state: AgyAcpIncrementalState,
  startedAtMs: number,
  promptTimes: readonly number[],
  customPricing?: readonly ModelPrice[],
): UsageSample[] {
  const committed: UsageSample[] = [];
  const flushPending = () => {
    if (!state.pendingUsage) return;
    if (state.pendingUsage.usage) {
      const s = makeSample(state.pendingUsage.atMs, state.pendingUsage.usage, 'agy', state.currentModel, customPricing);
      if (s) committed.push(s);
    } else if (state.pendingUsage.unmeterable) {
      committed.push({
        atMs: state.pendingUsage.atMs,
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        unmeterable: true,
      });
    }
    state.pendingUsage = undefined;
  };

  for (const line of lines) {
    if (!line.startsWith('{')) continue;
    let obj: Record<string, unknown>;
    try { obj = JSON.parse(line) as Record<string, unknown>; } catch { continue; }
    const method = typeof obj.method === 'string' ? obj.method : '';
    const params = obj.params && typeof obj.params === 'object' ? obj.params as Record<string, unknown> : undefined;

    if (method === 'session/prompt') {
      flushPending();
      state.turnIdx += 1;
      continue;
    }

    if (method === 'session/update' && params?.update && typeof params.update === 'object') {
      const upd = params.update as Record<string, unknown>;
      if (upd.sessionUpdate === 'config_option_update' && (upd.configId === 'model' || upd.category === 'model') && typeof upd.value === 'string') {
        state.currentModel = upd.value;
      } else if (upd.sessionUpdate === 'usage_update') {
        const input = nonNegInt(upd.inputTokens ?? upd.input_tokens);
        const cacheRead = nonNegInt(upd.cachedReadTokens ?? upd.cached_read_tokens ?? upd.cacheReadTokens ?? upd.cache_read_tokens);
        const cacheWrite = nonNegInt(upd.cachedWriteTokens ?? upd.cached_write_tokens ?? upd.cacheWriteTokens ?? upd.cache_write_tokens);
        const output = nonNegInt(upd.outputTokens ?? upd.output_tokens);
        const atMs = promptTimes[Math.max(0, state.turnIdx - 1)] ?? startedAtMs;
        if (input + cacheRead + cacheWrite + output > 0) {
          state.pendingUsage = {
            atMs,
            usage: { inputTokens: input, outputTokens: output, cacheReadTokens: cacheRead, cacheWriteTokens: cacheWrite },
          };
        } else if (nonNegInt(upd.used ?? upd.usedTokens) > 0 && !state.pendingUsage?.usage) {
          state.pendingUsage = { atMs, unmeterable: true };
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
        const s = makeSample(promptTimes[Math.max(0, state.turnIdx - 1)] ?? startedAtMs, usage, 'agy', state.currentModel, customPricing);
        if (s) {
          committed.push(s);
          state.pendingUsage = undefined;
        }
      } else if (res.stopReason) {
        flushPending();
      }
    }
  }
  return committed;
}

function agyPendingSample(state: AgyAcpIncrementalState | undefined, customPricing?: readonly ModelPrice[]): UsageSample | undefined {
  if (!state?.pendingUsage) return undefined;
  if (state.pendingUsage.usage) {
    return makeSample(state.pendingUsage.atMs, state.pendingUsage.usage, 'agy', state.currentModel, customPricing);
  }
  if (state.pendingUsage.unmeterable) {
    return {
      atMs: state.pendingUsage.atMs,
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      unmeterable: true,
    };
  }
  return undefined;
}

function readLocalAttemptMetaCached(controlDir: string, nowMs: number): Omit<RawAttemptMeta, 'stageId' | 'attempt' | 'controlDir'> | null {
  const localJsonPath = join(controlDir, 'local.json');
  const localStat = fileStatInfo(localJsonPath);
  if (!localStat) return null;
  const hit = localMetaCache.get(controlDir);
  if (hit) {
    if (!hit.needsAgyState && hit.sig === localStat.sig) return hit.meta;
    if (hit.needsAgyState) {
      const agyStat = fileStatInfo(join(controlDir, 'agy-state.json'));
      if (hit.sig === `${localStat.sig}|${agyStat?.sig ?? '-'}`) return hit.meta;
    }
  }
  let meta: Omit<RawAttemptMeta, 'stageId' | 'attempt' | 'controlDir'> | null = null;
  let needsAgyState = false;
  let agySig = '-';
  try {
    const rec = JSON.parse(readFileSync(localJsonPath, 'utf8')) as Record<string, unknown>;
    const rawEngine = typeof rec.engine === 'string' ? rec.engine : 'claude-code';
    if (rawEngine === 'claude-code' || rawEngine === 'codex' || rawEngine === 'agy') {
      const startedAtMs = parseIsoMs(rec.startedAt, nowMs);
      const lastTurnEndedAtMs = typeof rec.lastTurnEndedAt === 'string' ? parseIsoMs(rec.lastTurnEndedAt, startedAtMs) : undefined;
      let sessionId = typeof rec.sessionId === 'string' ? rec.sessionId : undefined;
      if (!sessionId && rawEngine === 'agy') {
        needsAgyState = true;
        const agyStatePath = join(controlDir, 'agy-state.json');
        const agyStat = fileStatInfo(agyStatePath);
        agySig = agyStat?.sig ?? '-';
        if (agyStat) {
          try {
            const agyState = JSON.parse(readFileSync(agyStatePath, 'utf8')) as { sessionId?: string };
            if (typeof agyState.sessionId === 'string') sessionId = agyState.sessionId;
          } catch { /* ignore */ }
        }
      }
      meta = {
        engine: rawEngine,
        sessionId,
        accountId: typeof rec.accountId === 'string' && rec.accountId ? rec.accountId : undefined,
        authAccountKey: typeof rec.authAccountKey === 'string' && rec.authAccountKey ? rec.authAccountKey : undefined,
        authMode: typeof rec.authMode === 'string' ? rec.authMode : undefined,
        model: typeof rec.runtimeModel === 'string' ? rec.runtimeModel : typeof rec.requestedModel === 'string' ? rec.requestedModel : undefined,
        startedAtMs,
        lastTurnEndedAtMs,
      };
    }
  } catch {
    meta = null;
  }
  if (localMetaCache.size >= MAX_LOCAL_META_CACHE) {
    const oldest = localMetaCache.keys().next().value;
    if (oldest !== undefined) localMetaCache.delete(oldest);
  }
  const sig = needsAgyState ? `${localStat.sig}|${agySig}` : localStat.sig;
  localMetaCache.set(controlDir, { sig, needsAgyState, meta });
  return meta;
}

function listControlAttemptDirsCached(controlRoot: string): Array<{ stageId: string; attempt: number; controlDir: string }> {
  const dirStat = fileStatInfo(controlRoot);
  if (!dirStat) return [];
  const cached = controlDirListCache.get(controlRoot);
  if (cached && cached.dirSig === dirStat.sig) return cached.items;
  let entries: string[] = [];
  try { entries = readdirSync(controlRoot); } catch { entries = []; }
  const items: Array<{ stageId: string; attempt: number; controlDir: string }> = [];
  for (const dirName of entries) {
    const m = /^(.+)-a(\d+)$/.exec(dirName);
    if (!m) continue;
    items.push({ stageId: m[1], attempt: Number(m[2]), controlDir: join(controlRoot, dirName) });
  }
  if (controlDirListCache.size >= 64) {
    const oldest = controlDirListCache.keys().next().value;
    if (oldest !== undefined) controlDirListCache.delete(oldest);
  }
  controlDirListCache.set(controlRoot, { dirSig: dirStat.sig, items });
  return items;
}

function readAttemptExitedFlag(statePath: string): boolean {
  try {
    const parsed = JSON.parse(readFileSync(statePath, 'utf8')) as { exitedAt?: unknown };
    return typeof parsed.exitedAt === 'string' && parsed.exitedAt.length > 0;
  } catch {
    return false;
  }
}

export interface UsageQuery {
  dataDir: string;
  accounts: readonly Pick<LocalAccountRecord, 'id' | 'kind' | 'engine' | 'accountKey'>[];
  activeSessionsByAccount?: ReadonlyMap<string, number>;
  pricing?: readonly ModelPrice[];
  nowMs?: number;
}

/** 同步详情/计价读取仍是写者。异步结果不能覆盖扫描期间已发布的账本（含只读盘的内存态）。 */
export function usagePublication(dataDir: string): string {
  return publication + ':' + (fileStatInfo(join(dataDir, USAGE_LEDGER_FILENAME), true)?.sig ?? '-');
}

/** 上次写入失败时只有主线程持有最新累计值，不能让只读线程从旧磁盘账本起算。 */
export function hasMemoryOnlyUsage(dataDir: string): boolean {
  return ledgerCache.get(dataDir)?.memoryOnly === true;
}

export function publishUsage(dataDir: string, expected: string, next?: string): boolean {
  if (usagePublication(dataDir) !== expected || hasMemoryOnlyUsage(dataDir)) return false;
  if (next) saveUsageLedger(dataDir, JSON.parse(next) as PersistedUsageLedger);
  return true;
}

/** 仅用于后台线程。扫描只读，原子写入由主线程核验代次后完成。 */
export function scanUsage(params: UsageQuery) {
  let next: string | undefined;
  try {
    const summaries = collectAccountUsageSummaries(params, (_, ledger) => { next = JSON.stringify(ledger); });
    return { summaries, next };
  } finally {
    // 延迟发布或被丢弃的那一代不能成为后续扫描的起点。
    ledgerCache.delete(params.dataDir);
  }
}

export function collectAccountUsageSummaries(params: UsageQuery,
  persist: typeof saveUsageLedger = saveUsageLedger,
): Map<string, CockpitAccountUsageSummary> {
  lastCollectLogBytesRead = 0;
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

  const resolveAccountId = (meta: { engine: SessionModelEngine; accountId?: string; authAccountKey?: string; authMode?: string }): string | undefined => {
    if (meta.accountId) {
      return validAccountIds.has(meta.accountId) ? meta.accountId : undefined;
    }
    if (meta.authAccountKey) {
      return accountByEngineAndKey.get(`${meta.engine}:${meta.authAccountKey}`);
    }
    if (meta.authMode !== 'api-key') {
      return hostDefaultByEngine.get(meta.engine);
    }
    return undefined;
  };

  const pricingSig = serializePricingSig(params.pricing);
  const ledger = loadUsageLedger(params.dataDir, pricingSig);
  const pricingChanged = ledger.pricingSig !== pricingSig;
  let ledgerDirty = pricingChanged;
  if (pricingChanged) ledger.pricingSig = pricingSig;

  const seenAttemptKeys = new Set<string>();
  const controlRoot = join(params.dataDir, 'control');

  const controlDirs = listControlAttemptDirsCached(controlRoot);
  if (controlDirs.length > 0) {
    const attemptsByStage = new Map<string, RawAttemptMeta[]>();
    for (const dirEntry of controlDirs) {
      const parsedMeta = readLocalAttemptMetaCached(dirEntry.controlDir, nowMs);
      if (!parsedMeta) continue;
      let list = attemptsByStage.get(dirEntry.stageId);
      if (!list) { list = []; attemptsByStage.set(dirEntry.stageId, list); }
      list.push({ stageId: dirEntry.stageId, attempt: dirEntry.attempt, controlDir: dirEntry.controlDir, ...parsedMeta });
    }

    for (const list of attemptsByStage.values()) {
      list.sort((a, b) => a.attempt - b.attempt);
      for (let i = 0; i < list.length; i += 1) {
        const meta = list[i];
        const nextMeta = list[i + 1];
        const endedBeforeMs = nextMeta ? nextMeta.startedAtMs : Number.POSITIVE_INFINITY;
        const attemptKey = `${meta.stageId}-a${meta.attempt}`;
        seenAttemptKeys.add(attemptKey);

        const baseLogPath = join(params.dataDir, 'logs', meta.stageId, `attempt-${meta.attempt}.log`);
        // 已彻底退出的历史 attempt 极速跳过：仅核对 plain log + controlDir 目录元数据（2 次 stat 代替 15+ 次）
        const existingEntry = ledger.attempts[attemptKey];
        if (existingEntry && existingEntry.sourceKind === 'plain' && !pricingChanged && !(meta.engine === 'agy' && meta.sessionId)) {
          const settledHit = settledAttemptCache.get(meta.controlDir);
          const localMetaSig = localMetaCache.get(meta.controlDir)?.sig ?? '-';
          if (settledHit && settledHit.exited && settledHit.pricingSig === pricingSig && settledHit.localSig === localMetaSig && existingEntry.offset === settledHit.offset) {
            const plainCheck = fileStatInfo(baseLogPath);
            if (plainCheck && plainCheck.sig === settledHit.plainSig && plainCheck.inode === existingEntry.inode && plainCheck.size === existingEntry.offset) {
              const cdirStat = fileStatInfo(meta.controlDir);
              if (cdirStat && cdirStat.sig === settledHit.controlDirSig) {
                continue;
              }
            }
          }
        }
        const plainStat = fileStatInfo(baseLogPath);
        const gzPath = `${baseLogPath}.gz`;
        const gzStat = !plainStat ? fileStatInfo(gzPath) : undefined;

        let transcriptPath: string | undefined;
        let transcriptStat: { size: number; inode: string; sig: string } | undefined;
        if (meta.engine === 'agy' && meta.sessionId) {
          const candidates = [
            ...(meta.accountId ? [agyTranscriptPath(join(params.dataDir, 'accounts', 'agy', meta.accountId), meta.sessionId)] : []),
            agyTranscriptPath(join(controlRoot, `agy-home-${meta.stageId}`), meta.sessionId),
            agyTranscriptPath(join(meta.controlDir, 'agy-home'), meta.sessionId),
            agyTranscriptPath(homedir(), meta.sessionId),
          ];
          for (const cand of candidates) {
            const st = fileStatInfo(cand, true);
            if (st) {
              transcriptPath = cand;
              transcriptStat = st;
              break;
            }
          }
        }

        let entry: PersistedAttemptUsage | undefined = ledger.attempts[attemptKey];
        const hasReadableSource = Boolean(plainStat || gzStat || transcriptStat);

        // 若价格表变更且源日志仍在，重建该 attempt 的计价游标；源日志已过期时保留已落账的累计值
        if (entry && pricingChanged && hasReadableSource) {
          entry = undefined;
          delete ledger.attempts[attemptKey];
          ledgerDirty = true;
        }

        if (!entry) {
          entry = {
            engine: meta.engine,
            ...(meta.accountId ? { accountId: meta.accountId } : {}),
            ...(meta.authAccountKey ? { authAccountKey: meta.authAccountKey } : {}),
            ...(meta.authMode ? { authMode: meta.authMode } : {}),
            ...(meta.model ? { model: meta.model } : {}),
            startedAtMs: meta.startedAtMs,
            ...(Number.isFinite(endedBeforeMs) ? { endedBeforeMs } : {}),
            offset: 0,
            committedTotal: emptyAccum(),
            recentSamples: [],
          };
          ledger.attempts[attemptKey] = entry;
          ledgerDirty = true;
        } else {
          // 同步账号归属/模型元数据（不重置已落账累计值）
          if (entry.accountId !== meta.accountId) { entry.accountId = meta.accountId; ledgerDirty = true; }
          if (entry.authAccountKey !== meta.authAccountKey) { entry.authAccountKey = meta.authAccountKey; ledgerDirty = true; }
          if (entry.authMode !== meta.authMode) { entry.authMode = meta.authMode; ledgerDirty = true; }
        }

        const commitSamples = (newSamples: readonly UsageSample[]) => {
          for (const s of newSamples) {
            addSampleToAccum(entry!.committedTotal, s);
            if (s.atMs >= cutoff7d) entry!.recentSamples.push(s);
          }
        };

        const defaultAtMs = meta.lastTurnEndedAtMs ?? meta.startedAtMs;

        if (meta.engine === 'agy' && transcriptPath && transcriptStat) {
          const scope = JSON.stringify([meta.startedAtMs, endedBeforeMs, meta.model, meta.accountId, meta.authAccountKey]);
          const previous = entry.transcriptScan;
          const sameWindow = previous?.scope === scope && entry.transcriptPath === transcriptPath
            && entry.transcriptInode === transcriptStat.inode;
          if (!sameWindow || previous.sig !== transcriptStat.sig) {
            const append = sameWindow && transcriptStat.size > previous.size && (entry.transcriptOffset ?? 0) <= previous.size;
            const start = append ? entry.transcriptOffset ?? 0 : 0;
            const chunk = readLogChunkFromOffset(transcriptPath, start, transcriptStat.size);
            // 半行留在已提交偏移之后；短读、并发替换或权限错误不得留下假的“检查完成”记录。
            if (chunk.bytesRead === transcriptStat.size - start && fileStatInfo(transcriptPath, true)?.sig === transcriptStat.sig) {
              const samples = feedAgyTranscriptLines(chunk.lines, meta.startedAtMs, endedBeforeMs, meta.model, params.pricing);
              const continuing = append && !previous.empty && entry.sourceKind === 'transcript';
              entry.transcriptPath = transcriptPath;
              entry.transcriptInode = transcriptStat.inode;
              entry.transcriptOffset = chunk.nextOffset;
              entry.transcriptScan = { sig: transcriptStat.sig, size: transcriptStat.size, scope, empty: !continuing && !samples.length };
              if (samples.length && !continuing) {
                entry.sourceKind = 'transcript';
                entry.committedTotal = emptyAccum();
                entry.recentSamples = [];
                entry.agyAcpState = undefined;
              } else if (!continuing && !samples.length && entry.sourceKind === 'transcript') {
                // 确认重读到的新版本为空（替换、截断或窗口改变），回退 ACP；源文件过期消失时仍保留历史累计。
                entry.sourceKind = undefined;
                entry.committedTotal = emptyAccum();
                entry.recentSamples = [];
              }
              entry.startedAtMs = meta.startedAtMs;
              entry.endedBeforeMs = Number.isFinite(endedBeforeMs) ? endedBeforeMs : undefined;
              entry.model = meta.model;
              commitSamples(samples);
              ledgerDirty = true;
            }
          }
        }

        // 若非 transcript 模式（claude / codex / agy ACP 回退）则按字节偏移增量结算日志
        if (entry.sourceKind !== 'transcript') {
          if (plainStat) {
            const statePath = join(meta.controlDir, 'receipts', 'state.json');
            const stateStat = fileStatInfo(statePath);
            const inboxDirStat = stateStat ? fileStatInfo(join(meta.controlDir, 'inbox')) : undefined;
            const localMetaSig = localMetaCache.get(meta.controlDir)?.sig ?? '-';
            const settledHit = stateStat ? settledAttemptCache.get(meta.controlDir) : undefined;
            if (
              settledHit
              && settledHit.exited
              && settledHit.pricingSig === pricingSig
              && settledHit.localSig === localMetaSig
              && settledHit.stateSig === stateStat!.sig
              && settledHit.plainSig === plainStat.sig
              && settledHit.inboxDirSig === (inboxDirStat?.sig ?? '-')
              && entry.sourceKind === 'plain'
              && entry.inode === plainStat.inode
              && entry.offset === settledHit.offset
              && plainStat.size === entry.offset
            ) {
              continue;
            }
            const inboxInfo = inspectInbox(meta.controlDir);
            const currentInboxSigs: Record<string, string> = {};
            for (const f of inboxInfo.files) currentInboxSigs[String(f.seq)] = f.fsig;
            const inboxMutatedInPlace = Boolean(entry.inboxFileSigs) && Object.entries(entry.inboxFileSigs!).some(
              ([seq, prevSig]) => currentInboxSigs[seq] !== prevSig,
            );
            const canAppend = entry.sourceKind === 'plain'
              && entry.inode === plainStat.inode
              && plainStat.size >= entry.offset
              && !inboxMutatedInPlace;
            if (!canAppend) {
              entry.sourceKind = 'plain';
              entry.inode = plainStat.inode;
              entry.offset = 0;
              entry.gzSig = undefined;
              entry.inboxFileSigs = currentInboxSigs;
              entry.committedTotal = emptyAccum();
              entry.recentSamples = [];
              entry.claudeState = meta.engine === 'claude-code' ? { turnIdx: 0, currentModel: meta.model, openTurnAssistants: [] } : undefined;
              entry.codexState = meta.engine === 'codex' ? { turnIdx: 0, currentModel: meta.model } : undefined;
              entry.agyAcpState = meta.engine === 'agy' ? { turnIdx: 0, currentModel: meta.model } : undefined;
              ledgerDirty = true;
            }
            if (plainStat.size > entry.offset) {
              const chunk = readLogChunkFromOffset(baseLogPath, entry.offset, plainStat.size);
              if (chunk.nextOffset > entry.offset) {
                const promptTimes = readPromptTimestamps(inboxInfo.files);
                if (meta.engine === 'claude-code') {
                  entry.claudeState ??= { turnIdx: 0, currentModel: meta.model, openTurnAssistants: [] };
                  commitSamples(feedClaudeLines(chunk.lines, entry.claudeState, promptTimes, defaultAtMs, params.pricing));
                } else if (meta.engine === 'codex') {
                  entry.codexState ??= { turnIdx: 0, currentModel: meta.model };
                  commitSamples(feedCodexLines(chunk.lines, entry.codexState, promptTimes, defaultAtMs, params.pricing));
                } else if (meta.engine === 'agy') {
                  entry.agyAcpState ??= { turnIdx: 0, currentModel: meta.model };
                  commitSamples(feedAgyAcpLines(chunk.lines, entry.agyAcpState, meta.startedAtMs, promptTimes, params.pricing));
                }
                entry.offset = chunk.nextOffset;
                entry.inboxFileSigs = currentInboxSigs;
                ledgerDirty = true;
              }
            } else if (Object.keys(currentInboxSigs).length !== Object.keys(entry.inboxFileSigs ?? {}).length) {
              entry.inboxFileSigs = currentInboxSigs;
              ledgerDirty = true;
            }
            if (stateStat && plainStat.size === entry.offset) {
              const exited = settledHit && settledHit.stateSig === stateStat.sig
                ? settledHit.exited
                : readAttemptExitedFlag(statePath);
              if (exited) {
                if (settledAttemptCache.size >= MAX_LOCAL_META_CACHE) {
                  const oldest = settledAttemptCache.keys().next().value;
                  if (oldest !== undefined) settledAttemptCache.delete(oldest);
                }
                const cdirStat = fileStatInfo(meta.controlDir);
                settledAttemptCache.set(meta.controlDir, {
                  pricingSig,
                  controlDirSig: cdirStat?.sig ?? '-',
                  localSig: localMetaSig,
                  stateSig: stateStat.sig,
                  plainSig: plainStat.sig,
                  inboxDirSig: inboxDirStat?.sig ?? '-',
                  offset: entry.offset,
                  exited: true,
                });
              }
            } else if (settledHit) {
              settledAttemptCache.delete(meta.controlDir);
            }
          } else if (gzStat) {
            if (entry.sourceKind !== 'gz' || entry.gzSig !== gzStat.sig) {
              const lines = readGzipLogLines(gzPath);
              const promptTimes = readPromptTimestamps(inspectInbox(meta.controlDir).files);
              entry.sourceKind = 'gz';
              entry.gzSig = gzStat.sig;
              entry.inode = gzStat.inode;
              entry.offset = gzStat.size;
              entry.committedTotal = emptyAccum();
              entry.recentSamples = [];
              if (meta.engine === 'claude-code') {
                entry.claudeState = { turnIdx: 0, currentModel: meta.model, openTurnAssistants: [] };
                commitSamples(feedClaudeLines(lines, entry.claudeState, promptTimes, defaultAtMs, params.pricing));
              } else if (meta.engine === 'codex') {
                entry.codexState = { turnIdx: 0, currentModel: meta.model };
                commitSamples(feedCodexLines(lines, entry.codexState, promptTimes, defaultAtMs, params.pricing));
              } else if (meta.engine === 'agy') {
                entry.agyAcpState = { turnIdx: 0, currentModel: meta.model };
                commitSamples(feedAgyAcpLines(lines, entry.agyAcpState, meta.startedAtMs, promptTimes, params.pricing));
              }
              ledgerDirty = true;
            }
          }
          // 若 plain 与 gz 均不存在（日志已因保留期过期删除），直接保留已持久化的 committedTotal 与 recentSamples，不归零！
        }
      }
    }
  }

  // 统一从持久化账本聚合所有 attempt（含日志或控制目录已被保留策略清理的历史 attempt）
  for (const [attemptKey, entry] of Object.entries(ledger.attempts)) {
    const prevLen = entry.recentSamples.length;
    if (prevLen > 0) {
      const pruned = entry.recentSamples.filter(s => s.atMs >= cutoff7d);
      if (pruned.length !== prevLen) {
        entry.recentSamples = pruned;
        ledgerDirty = true;
      }
    }
    const resolvedAcctId = resolveAccountId(entry);
    if (!resolvedAcctId) continue;
    const bucket = accById.get(resolvedAcctId);
    if (!bucket) continue;

    mergeAccumInto(bucket.tot, entry.committedTotal);
    for (const s of entry.recentSamples) {
      if (s.atMs >= cutoff7d) addSampleToAccum(bucket.w7d, s);
      if (s.atMs >= cutoff5h) addSampleToAccum(bucket.w5h, s);
    }

    // 仍在运行且尚未落盘 result/stopReason 的开放轮次动态计入（不污染 committedTotal，避免后续 result 到达时双计）
    if (entry.engine === 'claude-code' && entry.claudeState?.openTurnAssistants.length) {
      for (const s of claudeOpenTurnSamples(entry.claudeState, params.pricing)) {
        addSampleToAccum(bucket.tot, s);
        if (s.atMs >= cutoff7d) addSampleToAccum(bucket.w7d, s);
        if (s.atMs >= cutoff5h) addSampleToAccum(bucket.w5h, s);
      }
    } else if (entry.engine === 'agy' && entry.agyAcpState?.pendingUsage) {
      const s = agyPendingSample(entry.agyAcpState, params.pricing);
      if (s) {
        addSampleToAccum(bucket.tot, s);
        if (s.atMs >= cutoff7d) addSampleToAccum(bucket.w7d, s);
        if (s.atMs >= cutoff5h) addSampleToAccum(bucket.w5h, s);
      }
    }
    void seenAttemptKeys.has(attemptKey);
  }

  if (ledgerDirty) {
    persist(params.dataDir, ledger);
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
