/**
 * 本机驾驶舱按 CLI 引擎维护的会话模型目录、思考强度元信息、账号/中转/额度状态与自动刷新缓存。
 * 只服务本机执行器（executor: local），不触及工厂模式与远端 Worker 的模型配置与计费契约。
 */
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { classifySessionFault, redactSessionErrorDetail, type ClassifiedSessionFault } from './session.js';
export { classifySessionFault, type ClassifiedSessionFault };
import { listDescendantPids, processAlive, processStartedAt, type ProcessDescendant } from '../core/process-identity.js';
import { readCodexBinaryVersion, resolveCodexBinary, resolveCodexCommand } from './codex-bin.js';
import {
  activeAgyProbeHomeNames,
  cleanupOrphanAgyProbeHomes,
  createDefaultAgyAuthAdapter,
  detectAgyUsesApiKey,
  maskEmail,
  withAgyIsolatedEnv,
  type AgyAccountChangeEvent,
  type AgyAuthAdapter,
  type AgyAuthSnapshot,
  type AgyAuthSource,
} from './agy-auth.js';
import { withSystemProxyEnv } from './system-proxy.js';
import { buildRuntimeEnvForBinary } from './probe-env.js';
import {
  applyModelPreferences,
  DEFAULT_AGENT_CATALOG,
  isValidEngineId,
  type EngineId,
  type EngineModelPreferences,
} from './engines/index.js';
export { maskEmail };

export type NativeCockpitEngine = 'claude-code' | 'codex' | 'agy';
export type SessionModelEngine = EngineId;
export type SessionModelOptionSource = 'default' | 'config' | 'cli' | 'builtin';

export type CockpitEngineRouteKind = 'official' | 'relay' | 'api-key' | 'unknown';
export type CockpitEngineQuotaState = 'available' | 'unsupported' | 'relay' | 'unavailable';
export type CockpitEngineAlertCode = 'auth_expired' | 'rate_limited' | 'quota_exceeded' | 'provider_error';

export interface SessionServiceTierOption {
  id: string;
  name: string;
  description?: string;
}

export interface SessionModelOption {
  value: string;
  label: string;
  source: SessionModelOptionSource;
  supportedEfforts?: string[];
  defaultEffort?: string;
  serviceTiers?: SessionServiceTierOption[];
  defaultServiceTier?: string;
}

export interface AgentModelCatalog {
  defaultModel: string;
  /** 本机 CLI 配置或运行时探测到的真实默认模型 ID（供恢复默认时作为明确目标） */
  resolvedDefaultModel?: string;
  options: SessionModelOption[];
  allowCustom: boolean;
  probedAt?: string;
}

export interface CockpitQuotaWindow {
  label: string;
  windowMinutes?: number;
  usedPercent: number;
  resetsAt?: string;
}

export interface CockpitEngineQuota {
  windows: CockpitQuotaWindow[];
  ordinaryUsageAllowed?: boolean;
  spendControlReached?: boolean;
  creditsSummary?: string;
}

export interface CockpitEngineAlert {
  code: CockpitEngineAlertCode;
  summary: string;
  at: string;
}

export interface CockpitEngineStatus {
  engine: SessionModelEngine;
  version?: string;
  routeKind: CockpitEngineRouteKind;
  routeLabel: string;
  accountLabel?: string;
  quotaState: CockpitEngineQuotaState;
  quota?: CockpitEngineQuota;
  quotaError?: string;
  modelCount: number;
  lastRuntimeAlert?: CockpitEngineAlert;
  probedAt?: string;
  refreshing?: boolean;
  stale?: boolean;
  error?: string;
}

export interface CatalogModelItem {
  value: string;
  label: string;
  supportedEfforts?: string[];
  defaultEffort?: string;
  serviceTiers?: SessionServiceTierOption[];
  defaultServiceTier?: string;
}

export interface CatalogEngineEntry {
  options: CatalogModelItem[];
  detectedDefault?: string;
  defaultSupportedEfforts?: string[];
  defaultEffort?: string;
  defaultServiceTiers?: SessionServiceTierOption[];
  defaultServiceTier?: string;
  schemaVersion?: number;
  probedAt?: string;
  version?: string;
  routeKind?: CockpitEngineRouteKind;
  routeLabel?: string;
  accountLabel?: string;
  quotaState?: CockpitEngineQuotaState;
  quota?: CockpitEngineQuota;
  quotaError?: string;
  error?: string;
}

interface PersistedCatalog {
  'claude-code'?: CatalogEngineEntry;
  codex?: CatalogEngineEntry;
  agy?: CatalogEngineEntry;
  /** 开放式扩展引擎缓存（MA-01：避免与顶层 accounts 键冲突，老三家继续保持顶层字段兼容） */
  engines?: Record<string, CatalogEngineEntry>;
  accounts?: Record<string, CatalogEngineEntry>;
}

/** 允许模型名、别名及常见修饰符（例如 claude-opus-5-5[1m]、org/model:tag），禁止空白与控制字符 */
export const SESSION_MODEL_PATTERN = /^[^\s\x00-\x1f\x7f]{1,160}$/;
export const SESSION_EFFORT_PATTERN = /^[a-z0-9_-]{1,32}$/i;
export const SESSION_SERVICE_TIER_PATTERN = /^[a-z0-9_-]{1,32}$/i;

const PROBE_TIMEOUT_MS = 12_000;
/** 目录结构版本号：升级后自动将旧缓存视作过期以便懒刷新补齐 serviceTiers 等新增元数据 */
const CATALOG_SCHEMA_VERSION = 2;
/** agy -p /usage、/credits 需启动内嵌 language server 并完成 loadCodeAssist + quota 拉取，实测 10~15s，12s 易在返回前被 SIGTERM 误杀 */
const AGY_QUOTA_PROBE_TIMEOUT_MS = 30_000;
const AGY_INTERACTIVE_OAUTH_RE = /authentication required\.?\s*please visit the url to log in|accounts\.google\.com\/o\/oauth2\/auth/i;
const CATALOG_FILE = 'local-model-catalog.json';
const DEFAULT_PERIODIC_REFRESH_MS = 0;
const DEFAULT_WATCH_INTERVAL_MS = 0;
const DEFAULT_WATCH_DEBOUNCE_MS = 2_500;
const DEFAULT_AGY_QUOTA_COOLDOWN_MS = 60_000;
const STALE_THRESHOLD_MS = 30 * 60_000;
const MIN_AGY_PRINT_USAGE_VERSION = [1, 1, 11] as const;
const EPOCH_GUARD_MS = 86_400_000;

export const CANONICAL_EFFORT_ORDER = ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'] as const;
const EFFORT_RANK = new Map<string, number>(CANONICAL_EFFORT_ORDER.map((level, index) => [level, index]));
export const CANONICAL_SERVICE_TIER_ORDER = ['flex', 'fast', 'priority', 'ultrafast'] as const;
const SERVICE_TIER_RANK = new Map<string, number>(CANONICAL_SERVICE_TIER_ORDER.map((tier, index) => [tier, index]));
export const CLAUDE_FAST_SERVICE_TIERS: readonly SessionServiceTierOption[] = [
  { id: 'fast', name: 'Fast', description: '2.5x speed, increased usage' },
];
const DEFAULT_SERVICE_TIER_NAMES: Record<string, string> = {
  flex: 'Flex',
  fast: 'Fast',
  priority: 'Fast',
  ultrafast: 'Ultrafast',
};
const AGY_EFFORT_SUFFIX = /^(.+)-(low|medium|high|xhigh|max|ultra)$/i;
const AGY_LABEL_EFFORT_SUFFIX = /\s*\((low|medium|high|xhigh|max|ultra)\)\s*$/i;
const ANSI_ESCAPE_RE = /\x1b\[[0-9;?]*[ -/]*[@-~]/g;

export function isSessionModelEngine(engine: string): engine is SessionModelEngine {
  return isValidEngineId(engine) && engine !== 'direct' && engine !== 'core';
}

export function normalizeRequestedModel(model?: string | null): string {
  const trimmed = typeof model === 'string' ? model.trim() : '';
  return !trimmed || trimmed === 'default' ? 'default' : trimmed;
}

export function normalizeRequestedEffort(effort?: string | null): string {
  const trimmed = typeof effort === 'string' ? effort.trim().toLowerCase() : '';
  return !trimmed || trimmed === 'default' ? 'default' : trimmed;
}

export function normalizeRequestedServiceTier(tier?: string | null): string {
  const trimmed = typeof tier === 'string' ? tier.trim().toLowerCase() : '';
  return !trimmed || trimmed === 'default' || trimmed === 'standard' ? 'default' : trimmed;
}

export function normalizeServiceTiers(raw: unknown): SessionServiceTierOption[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const seen = new Set<string>();
  const tiers: SessionServiceTierOption[] = [];
  for (const item of raw) {
    let id = '';
    let name = '';
    let description = '';
    if (typeof item === 'string') {
      id = item.trim().toLowerCase();
    } else if (item && typeof item === 'object') {
      const obj = item as { id?: unknown; name?: unknown; description?: unknown };
      id = typeof obj.id === 'string' ? obj.id.trim().toLowerCase() : '';
      name = typeof obj.name === 'string' ? obj.name.trim() : '';
      description = typeof obj.description === 'string' ? obj.description.trim() : '';
    }
    if (!id || id === 'default' || id === 'standard' || seen.has(id)) continue;
    if (!SESSION_SERVICE_TIER_PATTERN.test(id)) continue;
    seen.add(id);
    const resolvedName = name || DEFAULT_SERVICE_TIER_NAMES[id] || (id[0].toUpperCase() + id.slice(1));
    tiers.push({
      id,
      name: resolvedName,
      ...(description ? { description } : {}),
    });
  }
  if (!tiers.length) return undefined;
  tiers.sort((a, b) => {
    const ra = SERVICE_TIER_RANK.get(a.id);
    const rb = SERVICE_TIER_RANK.get(b.id);
    if (ra !== undefined && rb !== undefined) return ra - rb;
    if (ra !== undefined) return -1;
    if (rb !== undefined) return 1;
    return a.id.localeCompare(b.id);
  });
  return tiers;
}

function matchSupportedServiceTierId(
  normalized: string,
  supportedTiers: readonly SessionServiceTierOption[],
): string | undefined {
  if (supportedTiers.some(tier => tier.id === normalized)) return normalized;
  if (normalized === 'fast' && supportedTiers.some(tier => tier.id === 'priority')) return 'priority';
  if (normalized === 'priority' && supportedTiers.some(tier => tier.id === 'fast')) return 'fast';
  return undefined;
}

export function validateSessionServiceTier(
  tier: string,
  supportedTiers?: readonly SessionServiceTierOption[],
  opts?: { engine?: string; knownModel?: boolean },
): string {
  if (/[\x00-\x1f\x7f]/.test(tier)) {
    throw new Error('速度档位格式无效');
  }
  const normalized = normalizeRequestedServiceTier(tier);
  if (normalized === 'default') return 'default';
  if (!SESSION_SERVICE_TIER_PATTERN.test(normalized)) {
    throw new Error('速度档位格式无效');
  }
  if (opts?.engine === 'agy') {
    throw new Error('Antigravity 暂不支持速度档位');
  }
  if (supportedTiers?.length) {
    const matched = matchSupportedServiceTierId(normalized, supportedTiers);
    if (!matched) {
      throw new Error(`当前模型不支持速度档位 ${normalized}（可选：${supportedTiers.map(t => t.id).join(' / ')}）`);
    }
    return matched;
  }
  if (opts?.knownModel) {
    throw new Error('当前模型不支持加速档位');
  }
  if (opts?.engine === 'claude-code' && normalized !== 'fast' && normalized !== 'priority') {
    throw new Error(`Claude Code 不支持速度档位 ${normalized}（仅支持 fast）`);
  }
  return opts?.engine === 'claude-code' && normalized === 'priority' ? 'fast' : normalized;
}

/**
 * 切换模型时的速度档位就近适配：
 * - 原为 default：保持 default；
 * - 新模型无加速档：回落 default；
 * - 新模型支持原档（或 fast/priority 等价别名）：保留；
 * - 新模型不支持原档（如 ultrafast 切到仅支持 Fast 的模型）：就近降级到 <= 当前档位的最高可用加速档，否则回落 default。
 */
export function adaptServiceTierForModel(
  currentRequested: string | undefined | null,
  supportedTiers?: readonly SessionServiceTierOption[],
): { requested: string; adapted: boolean; from?: string; to?: string } {
  const current = normalizeRequestedServiceTier(currentRequested);
  if (current === 'default') return { requested: 'default', adapted: false };
  const supported = supportedTiers ?? [];
  if (!supported.length) {
    return { requested: 'default', adapted: true, from: current, to: 'default' };
  }
  const matched = matchSupportedServiceTierId(current, supported);
  if (matched) return { requested: matched, adapted: matched !== current, ...(matched !== current ? { from: current, to: matched } : {}) };
  const currentRank = SERVICE_TIER_RANK.get(current);
  let chosen: string | undefined;
  if (currentRank !== undefined) {
    for (let i = supported.length - 1; i >= 0; i--) {
      const rank = SERVICE_TIER_RANK.get(supported[i].id);
      if (rank !== undefined && rank <= currentRank) {
        chosen = supported[i].id;
        break;
      }
    }
  }
  const next = chosen ?? 'default';
  return { requested: next, adapted: true, from: current, to: next };
}

export function validateSessionEffort(effort: string, supportedEfforts?: readonly string[]): string {
  if (/[\x00-\x1f\x7f]/.test(effort)) {
    throw new Error('思考强度格式无效');
  }
  const normalized = normalizeRequestedEffort(effort);
  if (normalized === 'default') return 'default';
  if (!SESSION_EFFORT_PATTERN.test(normalized)) {
    throw new Error('思考强度格式无效');
  }
  if (supportedEfforts?.length && !supportedEfforts.includes(normalized)) {
    throw new Error(`当前模型不支持思考强度 ${normalized}（可选：${supportedEfforts.join(' / ')}）`);
  }
  return normalized;
}

export function normalizeEffortLevels(raw: unknown): string[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const seen = new Set<string>();
  const levels: string[] = [];
  for (const item of raw) {
    const val = typeof item === 'string'
      ? item.trim().toLowerCase()
      : item && typeof item === 'object' && typeof (item as { reasoningEffort?: unknown }).reasoningEffort === 'string'
        ? (item as { reasoningEffort: string }).reasoningEffort.trim().toLowerCase()
        : item && typeof item === 'object' && typeof (item as { effort?: unknown }).effort === 'string'
          ? (item as { effort: string }).effort.trim().toLowerCase()
          : '';
    if (!val || seen.has(val)) continue;
    seen.add(val);
    levels.push(val);
  }
  if (!levels.length) return undefined;
  levels.sort((a, b) => {
    const ra = EFFORT_RANK.get(a);
    const rb = EFFORT_RANK.get(b);
    if (ra !== undefined && rb !== undefined) return ra - rb;
    if (ra !== undefined) return -1;
    if (rb !== undefined) return 1;
    return a.localeCompare(b);
  });
  return levels;
}

function pickDefaultEffort(levels?: readonly string[], preferred?: string): string | undefined {
  if (!levels?.length) return undefined;
  const norm = preferred?.trim().toLowerCase();
  if (norm && levels.includes(norm)) return norm;
  if (levels.includes('high')) return 'high';
  if (levels.includes('medium')) return 'medium';
  return levels[0];
}

/**
 * 切换模型时的推理强度就近适配（方案 A）：
 * - 原为 default：保持 default（跟随新模型默认档）；
 * - 新模型无分级：回落 default；
 * - 新模型支持当前档位：原样保留；
 * - 新模型不支持当前档位：优先就近降级到 <= 当前档位的最高可用档，否则取最低可用档或默认档。
 */
export function adaptEffortForModel(
  currentRequested: string | undefined | null,
  supportedEfforts?: readonly string[],
  defaultEffort?: string,
): { requested: string; adapted: boolean; from?: string; to?: string } {
  const current = normalizeRequestedEffort(currentRequested);
  if (current === 'default') return { requested: 'default', adapted: false };
  const supported = supportedEfforts ?? [];
  if (!supported.length) {
    return { requested: 'default', adapted: true, from: current, to: 'default' };
  }
  if (supported.includes(current)) return { requested: current, adapted: false };
  const currentRank = EFFORT_RANK.get(current);
  let chosen: string | undefined;
  if (currentRank !== undefined) {
    for (let i = supported.length - 1; i >= 0; i--) {
      const rank = EFFORT_RANK.get(supported[i]);
      if (rank !== undefined && rank <= currentRank) {
        chosen = supported[i];
        break;
      }
    }
    if (!chosen) chosen = supported[0];
  } else {
    chosen = pickDefaultEffort(supported, defaultEffort) ?? supported[0];
  }
  return { requested: chosen, adapted: true, from: current, to: chosen };
}

export function validateSessionModel(engine: string, model: string, knownAgyValues?: readonly string[]): string {
  if (/[\x00-\x1f\x7f]/.test(model)) {
    throw new Error('模型名称格式无效：须为 1 到 160 个非空白控制字符');
  }
  const trimmed = model.trim();
  if (!trimmed || trimmed === 'default') return 'default';
  if (!SESSION_MODEL_PATTERN.test(trimmed)) {
    throw new Error('模型名称格式无效：须为 1 到 160 个非空白控制字符');
  }
  if (engine === 'agy' && knownAgyValues?.length && !knownAgyValues.includes(trimmed)) {
    throw new Error(`Antigravity ACP 当前不支持模型 ${trimmed}（可选：${knownAgyValues.join('、')}）`);
  }
  return trimmed;
}

export function extractSafeHost(rawUrl?: string | null): string | undefined {
  if (typeof rawUrl !== 'string') return undefined;
  const trimmed = rawUrl.trim();
  if (!trimmed) return undefined;
  try {
    const url = new URL(/^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`);
    return url.hostname || undefined;
  } catch {
    return undefined;
  }
}

export function redactAlertSummary(raw: string): string {
  return redactSessionErrorDetail(raw);
}

/** 回放已判定的终态告警直接使用其种类，不能二次解析截断后的展示字符串。 */
export type RuntimeFaultEvidence = Pick<ClassifiedSessionFault, 'kind' | 'summary'>;

export function classifyRuntimeAlert(rawText?: string | null, evidence?: RuntimeFaultEvidence): { code: CockpitEngineAlertCode; summary: string } | undefined {
  if (typeof rawText !== 'string' || !rawText.trim()) return undefined;
  const fault = evidence ?? classifySessionFault(rawText);
  if (!fault) return undefined;
  switch (fault.kind) {
    case 'client_not_allowed':
    case 'forbidden':
    case 'model_unavailable':
      return { code: 'provider_error', summary: fault.summary };
    case 'auth':
      // 账号池本地的可用性提示不能作为上游认证失效的依据。
      if (/没有处于就绪状态的账号|暂无可用账号|凭据或额度曾报错|已停用/.test(rawText)) return undefined;
      return { code: 'auth_expired', summary: redactAlertSummary(rawText) };
    case 'quota':
      return { code: /\b429\b|rate[_ -]?limit|too many requests/i.test(rawText) ? 'rate_limited' : 'quota_exceeded', summary: redactAlertSummary(rawText) };
    default:
      return undefined;
  }
}

export function builtinModelsForEngine(engine: SessionModelEngine): SessionModelOption[] {
  if (engine === 'claude-code') {
    return [
      { value: 'opus', label: 'Opus', source: 'builtin' },
      { value: 'sonnet', label: 'Sonnet', source: 'builtin' },
      { value: 'haiku', label: 'Haiku', source: 'builtin' },
    ];
  }
  if (engine === 'agy') {
    return [
      { value: 'gemini-4-neon', label: 'Gemini 4 Neon', source: 'builtin' },
      { value: 'gemini-4-argon', label: 'Gemini 4 Argon', source: 'builtin' },
      { value: 'gemini-3.8-flash', label: 'Gemini 3.8 Flash', source: 'builtin' },
    ];
  }
  return [];
}

const claudeSettingsFileCache = new Map<string, { sig: string; value?: Record<string, unknown> }>();

function fileStatSig(file: string): string | undefined {
  try {
    const st = statSync(file);
    return `${st.ino}:${st.size}:${st.mtimeMs}:${st.ctimeMs}`;
  } catch {
    return undefined;
  }
}

function readClaudeSettingsJson(env: NodeJS.ProcessEnv = process.env): Record<string, unknown> | undefined {
  const home = env.CLAUDE_CONFIG_DIR || join(env.HOME || homedir(), '.claude');
  const file = join(home, 'settings.json');
  const sig = fileStatSig(file);
  if (!sig) {
    claudeSettingsFileCache.delete(file);
    return undefined;
  }
  const cached = claudeSettingsFileCache.get(file);
  if (cached?.sig === sig) return cached.value;
  let value: Record<string, unknown> | undefined;
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8'));
    value = parsed && typeof parsed === 'object' ? parsed as Record<string, unknown> : undefined;
  } catch {
    value = undefined;
  }
  claudeSettingsFileCache.set(file, { sig, value });
  if (claudeSettingsFileCache.size > 32) claudeSettingsFileCache.delete(claudeSettingsFileCache.keys().next().value!);
  return value;
}

/** 只读读取本机 ~/.claude/settings.json 的默认 model 字段 */
export function readClaudeConfiguredDefault(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const parsed = readClaudeSettingsJson(env);
  if (typeof parsed?.model === 'string' && parsed.model.trim() && parsed.model.trim() !== 'default') {
    return parsed.model.trim();
  }
  return undefined;
}

export function readClaudeBaseUrlHost(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const fromEnv = env.ANTHROPIC_BASE_URL || env.CLAUDE_CODE_BASE_URL;
  if (fromEnv) return extractSafeHost(fromEnv);
  const parsed = readClaudeSettingsJson(env);
  const settingsEnv = parsed?.env && typeof parsed.env === 'object' ? parsed.env as Record<string, unknown> : undefined;
  const fromSettings = typeof settingsEnv?.ANTHROPIC_BASE_URL === 'string'
    ? settingsEnv.ANTHROPIC_BASE_URL
    : typeof parsed?.apiBaseUrl === 'string'
      ? parsed.apiBaseUrl
      : undefined;
  return extractSafeHost(fromSettings);
}

const codexCatalogPathCache = new Map<string, { sig: string; catalogPath?: string }>();

function resolveCodexConfigPathValue(rawPath: string, codexHome: string, homeDir: string): string {
  const trimmed = rawPath.trim();
  if (trimmed === '~') return homeDir;
  if (trimmed.startsWith('~/') || trimmed.startsWith('~\\')) return join(homeDir, trimmed.slice(2));
  return isAbsolute(trimmed) ? trimmed : resolve(codexHome, trimmed);
}

type CodexTopLevelConfig = { model?: string; reasoningEffort?: string; modelProvider?: string; baseUrl?: string; modelCatalogJson?: string; serviceTier?: string };
const codexTopLevelConfigCache = new Map<string, { sig: string; value: CodexTopLevelConfig }>();

function readCodexTopLevelConfig(env: NodeJS.ProcessEnv = process.env): CodexTopLevelConfig {
  const homeDir = env.HOME || homedir();
  const home = env.CODEX_HOME || join(homeDir, '.codex');
  const file = join(home, 'config.toml');
  const cacheKey = `${file}\0${homeDir}`;
  const sig = fileStatSig(file);
  if (!sig) {
    codexTopLevelConfigCache.delete(cacheKey);
    return {};
  }
  const cached = codexTopLevelConfigCache.get(cacheKey);
  if (cached?.sig === sig) return cached.value;
  const result: CodexTopLevelConfig = {};
  try {
    const lines = readFileSync(file, 'utf8').split(/\r?\n/);
    let section = '';
    for (const raw of lines) {
      const stripped = raw.replace(/#.*$/, '').trim();
      if (!stripped) continue;
      const sectionMatch = /^\[([^\]]+)\]$/.exec(stripped);
      if (sectionMatch) {
        section = sectionMatch[1].trim();
        continue;
      }
      if (!section) {
        const modelMatch = /^model\s*=\s*(?:"([^"]+)"|'([^']+)')\s*$/.exec(stripped);
        if (modelMatch) {
          const val = (modelMatch[1] ?? modelMatch[2])?.trim();
          if (val && val !== 'default') result.model = val;
        }
        const effortMatch = /^model_reasoning_effort\s*=\s*(?:"([^"]+)"|'([^']+)')\s*$/.exec(stripped);
        if (effortMatch) {
          const val = (effortMatch[1] ?? effortMatch[2])?.trim().toLowerCase();
          if (val && val !== 'default') result.reasoningEffort = val;
        }
        const providerMatch = /^model_provider\s*=\s*(?:"([^"]+)"|'([^']+)')\s*$/.exec(stripped);
        if (providerMatch) {
          const val = (providerMatch[1] ?? providerMatch[2])?.trim();
          if (val) result.modelProvider = val;
        }
        const tierMatch = /^service_tier\s*=\s*(?:"([^"]+)"|'([^']+)')\s*$/.exec(stripped);
        if (tierMatch) {
          const val = normalizeRequestedServiceTier(tierMatch[1] ?? tierMatch[2]);
          if (val !== 'default') result.serviceTier = val;
        }
        const catalogMatch = /^model_catalog_json\s*=\s*(?:"((?:\\.|[^"\\])+)"|'([^']+)')\s*$/.exec(stripped);
        if (catalogMatch) {
          const rawVal = catalogMatch[1] !== undefined
            ? catalogMatch[1].replace(/\\(["\\])/g, '$1')
            : catalogMatch[2];
          if (rawVal?.trim()) {
            result.modelCatalogJson = resolveCodexConfigPathValue(rawVal, home, homeDir);
          }
        }
      } else if (result.modelProvider && section === `model_providers.${result.modelProvider}`) {
        const baseMatch = /^base_url\s*=\s*(?:"([^"]+)"|'([^']+)')\s*$/.exec(stripped);
        if (baseMatch) {
          const val = (baseMatch[1] ?? baseMatch[2])?.trim();
          if (val) result.baseUrl = val;
        }
      }
    }
  } catch { /* ignore absent or unreadable user config */ }
  codexTopLevelConfigCache.set(cacheKey, { sig, value: result });
  if (codexTopLevelConfigCache.size > 32) codexTopLevelConfigCache.delete(codexTopLevelConfigCache.keys().next().value!);
  return result;
}

/** 轻量读取 ~/.codex/config.toml 顶层 model = "..."（仅看首个 [section] 之前的顶层键） */
export function readCodexConfiguredDefault(env: NodeJS.ProcessEnv = process.env): string | undefined {
  return readCodexTopLevelConfig(env).model;
}

/** 轻量读取 ~/.codex/config.toml 顶层 model_reasoning_effort = "..." */
export function readCodexConfiguredEffort(env: NodeJS.ProcessEnv = process.env): string | undefined {
  return readCodexTopLevelConfig(env).reasoningEffort;
}

export function parseClaudeModelsPayload(models: unknown): {
  options: CatalogModelItem[];
  detectedDefault?: string;
  defaultSupportedEfforts?: string[];
  defaultEffort?: string;
  defaultServiceTiers?: SessionServiceTierOption[];
  relayPrefix?: string;
} {
  if (!Array.isArray(models)) return { options: [] };
  const options: CatalogModelItem[] = [];
  let detectedDefault: string | undefined;
  let defaultSupportedEfforts: string[] | undefined;
  let defaultEffort: string | undefined;
  let defaultServiceTiers: SessionServiceTierOption[] | undefined;
  let relayPrefix: string | undefined;
  for (const item of models) {
    if (!item || typeof item !== 'object') continue;
    const candidate = item as {
      value?: unknown; displayName?: unknown; name?: unknown; resolvedModel?: unknown;
      description?: unknown; supportsEffort?: unknown; supportedEffortLevels?: unknown;
      supportsFastMode?: unknown;
    };
    const value = typeof candidate.value === 'string' ? candidate.value.trim() : '';
    const resolved = typeof candidate.resolvedModel === 'string' ? candidate.resolvedModel.trim() : '';
    const display = typeof candidate.displayName === 'string' ? candidate.displayName.trim()
      : typeof candidate.name === 'string' ? candidate.name.trim() : '';
    const description = typeof candidate.description === 'string' ? candidate.description.trim() : '';
    const supportedEfforts = candidate.supportsEffort === false ? undefined : normalizeEffortLevels(candidate.supportedEffortLevels);
    const pickedDefaultEffort = pickDefaultEffort(supportedEfforts);
    const serviceTiers = candidate.supportsFastMode === true
      ? CLAUDE_FAST_SERVICE_TIERS.map(tier => ({ ...tier }))
      : undefined;
    if (!value) continue;
    if (!relayPrefix) {
      const prefixSource = resolved || value;
      const slash = prefixSource.indexOf('/');
      if (slash > 0) {
        const prefix = prefixSource.slice(0, slash).trim();
        if (prefix && prefix !== 'auto' && prefix !== 'anthropic') relayPrefix = prefix;
      } else if (/\bvia\s+([a-z0-9._-]+)/i.test(description)) {
        relayPrefix = /\bvia\s+([a-z0-9._-]+)/i.exec(description)?.[1];
      }
    }
    if (value === 'default') {
      if (resolved && resolved !== 'default') detectedDefault = resolved;
      if (supportedEfforts?.length) {
        defaultSupportedEfforts = supportedEfforts;
        defaultEffort = pickedDefaultEffort;
      }
      if (serviceTiers?.length) {
        defaultServiceTiers = serviceTiers;
      }
      continue;
    }
    const label = display && resolved && !display.toLowerCase().includes(resolved.toLowerCase())
      ? `${display} (${resolved})`
      : display || resolved || value;
    options.push({
      value,
      label,
      ...(supportedEfforts?.length ? { supportedEfforts, ...(pickedDefaultEffort ? { defaultEffort: pickedDefaultEffort } : {}) } : {}),
      ...(serviceTiers?.length ? { serviceTiers } : {}),
    });
  }
  return {
    options,
    ...(detectedDefault ? { detectedDefault } : {}),
    ...(defaultSupportedEfforts ? { defaultSupportedEfforts } : {}),
    ...(defaultEffort ? { defaultEffort } : {}),
    ...(defaultServiceTiers ? { defaultServiceTiers } : {}),
    ...(relayPrefix ? { relayPrefix } : {}),
  };
}

export function parseCodexModelsPayload(data: unknown): {
  options: CatalogModelItem[];
  detectedDefault?: string;
  defaultSupportedEfforts?: string[];
  defaultEffort?: string;
  defaultServiceTiers?: SessionServiceTierOption[];
  defaultServiceTier?: string;
} {
  if (!Array.isArray(data)) return { options: [] };
  const options: CatalogModelItem[] = [];
  let detectedDefault: string | undefined;
  let defaultSupportedEfforts: string[] | undefined;
  let defaultEffort: string | undefined;
  let defaultServiceTiers: SessionServiceTierOption[] | undefined;
  let defaultServiceTier: string | undefined;
  for (const item of data) {
    if (!item || typeof item !== 'object') continue;
    const candidate = item as {
      id?: unknown; model?: unknown; displayName?: unknown; hidden?: unknown; isDefault?: unknown;
      supportedReasoningEfforts?: unknown; defaultReasoningEffort?: unknown;
      serviceTiers?: unknown; additionalSpeedTiers?: unknown; defaultServiceTier?: unknown;
    };
    if (candidate.hidden === true) continue;
    const value = (typeof candidate.model === 'string' && candidate.model.trim())
      || (typeof candidate.id === 'string' && candidate.id.trim())
      || '';
    if (!value) continue;
    const supportedEfforts = normalizeEffortLevels(candidate.supportedReasoningEfforts);
    const rawDefault = typeof candidate.defaultReasoningEffort === 'string' ? candidate.defaultReasoningEffort.trim().toLowerCase() : undefined;
    const pickedDefaultEffort = pickDefaultEffort(supportedEfforts, rawDefault);
    let serviceTiers = normalizeServiceTiers(candidate.serviceTiers);
    if (candidate.serviceTiers === undefined && Array.isArray(candidate.additionalSpeedTiers)) {
      const legacyFast = candidate.additionalSpeedTiers.some(t => typeof t === 'string' && t.trim().toLowerCase() === 'fast');
      if (legacyFast) {
        serviceTiers = [{ id: 'priority', name: 'Fast', description: '1.5x speed, increased usage' }];
      }
    }
    const rawDefaultTier = typeof candidate.defaultServiceTier === 'string'
      ? normalizeRequestedServiceTier(candidate.defaultServiceTier)
      : 'default';
    const pickedDefaultTier = rawDefaultTier !== 'default'
      ? (serviceTiers?.length ? matchSupportedServiceTierId(rawDefaultTier, serviceTiers) ?? rawDefaultTier : rawDefaultTier)
      : undefined;
    if (candidate.isDefault === true && !detectedDefault) {
      detectedDefault = value;
      if (supportedEfforts?.length) {
        defaultSupportedEfforts = supportedEfforts;
        defaultEffort = pickedDefaultEffort;
      }
      if (serviceTiers?.length) {
        defaultServiceTiers = serviceTiers;
      }
      if (pickedDefaultTier) {
        defaultServiceTier = pickedDefaultTier;
      }
    }
    const display = typeof candidate.displayName === 'string' ? candidate.displayName.trim() : '';
    const label = display && display.toLowerCase() !== value.toLowerCase() ? `${display} (${value})` : display || value;
    options.push({
      value,
      label,
      ...(supportedEfforts?.length ? { supportedEfforts, ...(pickedDefaultEffort ? { defaultEffort: pickedDefaultEffort } : {}) } : {}),
      ...(serviceTiers?.length ? { serviceTiers } : {}),
      ...(pickedDefaultTier ? { defaultServiceTier: pickedDefaultTier } : {}),
    });
  }
  return {
    options,
    ...(detectedDefault ? { detectedDefault } : {}),
    ...(defaultSupportedEfforts ? { defaultSupportedEfforts } : {}),
    ...(defaultEffort ? { defaultEffort } : {}),
    ...(defaultServiceTiers ? { defaultServiceTiers } : {}),
    ...(defaultServiceTier ? { defaultServiceTier } : {}),
  };
}

/**
 * 解析 `agy models` 输出：
 * - 多档位同前缀（如 gemini-4-neon-{high,xhigh,medium,low}）归并为基础模型 id，提取有序 supportedEfforts 与首行默认档；
 * - 单档带后缀（如 gpt-oss-120b-medium）保留原 id（与 agy acp configOptions 一致），记录单档 supportedEfforts；
 * - 无后缀模型（如 gemini-pro-orchestrator）直接保留。
 */
export function parseAgyModelsOutput(rawOutput: string): {
  options: CatalogModelItem[];
  detectedDefault?: string;
  defaultSupportedEfforts?: string[];
  defaultEffort?: string;
} {
  const cleaned = rawOutput.replace(ANSI_ESCAPE_RE, '');
  const rawRows: Array<{ id: string; label: string }> = [];
  const seenRowIds = new Set<string>();
  for (const rawLine of cleaned.split(/\r?\n/)) {
    const segments = rawLine.split('\r');
    const line = (segments[segments.length - 1] ?? '').trim();
    if (!line || /fetching available models/i.test(line)) continue;
    const match = /^([a-zA-Z0-9._:/-]+)(?:\t+|\s{2,})(.+)$/.exec(line);
    if (!match) continue;
    const id = match[1].trim();
    const label = match[2].trim();
    if (!id || seenRowIds.has(id)) continue;
    seenRowIds.add(id);
    rawRows.push({ id, label });
  }
  if (!rawRows.length) return { options: [] };

  // 统计同一基础前缀对应的档位数，只有 >=2 档才按基础前缀合并
  const groupCounts = new Map<string, number>();
  for (const row of rawRows) {
    const m = AGY_EFFORT_SUFFIX.exec(row.id);
    if (m) groupCounts.set(m[1], (groupCounts.get(m[1]) ?? 0) + 1);
  }

  const orderedKeys: string[] = [];
  const groups = new Map<string, { value: string; label: string; efforts: string[]; firstEffort?: string }>();
  for (const row of rawRows) {
    const m = AGY_EFFORT_SUFFIX.exec(row.id);
    if (m && (groupCounts.get(m[1]) ?? 0) >= 2) {
      const baseId = m[1];
      const effort = m[2].toLowerCase();
      const baseLabel = row.label.replace(AGY_LABEL_EFFORT_SUFFIX, '').trim() || baseId;
      let group = groups.get(baseId);
      if (!group) {
        group = { value: baseId, label: baseLabel, efforts: [], firstEffort: effort };
        groups.set(baseId, group);
        orderedKeys.push(baseId);
      }
      if (!group.efforts.includes(effort)) group.efforts.push(effort);
    } else {
      const singleEffort = m ? m[2].toLowerCase() : undefined;
      const singleLabel = m ? row.label.replace(AGY_LABEL_EFFORT_SUFFIX, '').trim() || row.label : row.label;
      if (!groups.has(row.id)) {
        groups.set(row.id, {
          value: row.id,
          label: singleLabel,
          efforts: singleEffort ? [singleEffort] : [],
          ...(singleEffort ? { firstEffort: singleEffort } : {}),
        });
        orderedKeys.push(row.id);
      }
    }
  }

  const options: CatalogModelItem[] = orderedKeys.map(key => {
    const group = groups.get(key)!;
    const supportedEfforts = normalizeEffortLevels(group.efforts);
    const defaultEffort = pickDefaultEffort(supportedEfforts, group.firstEffort);
    return {
      value: group.value,
      label: group.label,
      ...(supportedEfforts?.length ? { supportedEfforts, ...(defaultEffort ? { defaultEffort } : {}) } : {}),
    };
  });
  const first = options[0];
  return {
    options,
    ...(first ? { detectedDefault: first.value } : {}),
    ...(first?.supportedEfforts ? { defaultSupportedEfforts: first.supportedEfforts } : {}),
    ...(first?.defaultEffort ? { defaultEffort: first.defaultEffort } : {}),
  };
}

/** 解析 Codex account/rateLimits/read 或 account/rateLimits/updated 载荷 */
export function parseCodexRateLimits(raw: unknown): CockpitEngineQuota | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const obj = raw as Record<string, unknown>;
  const root = (obj.rateLimits && typeof obj.rateLimits === 'object' ? obj.rateLimits : obj) as Record<string, unknown>;
  const windows: CockpitQuotaWindow[] = [];
  const pushWindow = (entry: unknown, fallbackLabel: string) => {
    if (!entry || typeof entry !== 'object') return;
    const w = entry as { usedPercent?: unknown; windowDurationMins?: unknown; resetsAt?: unknown };
    if (typeof w.usedPercent !== 'number' || !Number.isFinite(w.usedPercent)) return;
    const mins = typeof w.windowDurationMins === 'number' && Number.isFinite(w.windowDurationMins) ? w.windowDurationMins : undefined;
    const label = mins === 300 ? '5h' : mins === 10080 ? '7d' : mins ? (mins >= 1440 && mins % 1440 === 0 ? `${mins / 1440}d` : mins >= 60 && mins % 60 === 0 ? `${mins / 60}h` : `${mins}m`) : fallbackLabel;
    let resetsAt: string | undefined;
    if (typeof w.resetsAt === 'number' && Number.isFinite(w.resetsAt) && w.resetsAt > 0) {
      const ms = w.resetsAt > 1e12 ? w.resetsAt : w.resetsAt * 1000;
      resetsAt = new Date(ms).toISOString();
    } else if (typeof w.resetsAt === 'string' && w.resetsAt.trim()) {
      const parsed = Date.parse(w.resetsAt);
      if (!Number.isNaN(parsed)) resetsAt = new Date(parsed).toISOString();
    }
    windows.push({
      label,
      ...(mins !== undefined ? { windowMinutes: mins } : {}),
      usedPercent: Math.max(0, Math.min(100, Math.round(w.usedPercent))),
      ...(resetsAt ? { resetsAt } : {}),
    });
  };
  pushWindow(root.primary, '5h');
  pushWindow(root.secondary, '7d');
  const credits = root.credits && typeof root.credits === 'object'
    ? root.credits as { hasCredits?: unknown; unlimited?: unknown; balance?: unknown }
    : undefined;
  let creditsSummary: string | undefined;
  if (credits?.unlimited === true) creditsSummary = 'Credits 无上限';
  else if (credits?.hasCredits === true && credits.balance !== undefined && credits.balance !== null) {
    creditsSummary = `Credits 余额 ${String(credits.balance)}`;
  }
  const ordinaryUsageAllowed = typeof obj.ordinaryUsageAllowed === 'boolean' ? obj.ordinaryUsageAllowed : undefined;
  const spendControlReached = typeof obj.spendControlReached === 'boolean' ? obj.spendControlReached : undefined;
  if (!windows.length && !creditsSummary && ordinaryUsageAllowed === undefined && spendControlReached === undefined) {
    return undefined;
  }
  return {
    windows,
    ...(ordinaryUsageAllowed !== undefined ? { ordinaryUsageAllowed } : {}),
    ...(spendControlReached !== undefined ? { spendControlReached } : {}),
    ...(creditsSummary ? { creditsSummary } : {}),
  };
}

/** 仅 agy >= 1.1.11 在 -p 模式下支持只读 /usage、/credits（避免旧版误把斜杠命令当作计费对话） */
export function supportsAgyPrintUsage(version?: string): boolean {
  if (typeof version !== 'string') return false;
  const match = /(\d+)\.(\d+)\.(\d+)/.exec(version.trim());
  if (!match) return false;
  const [maj, min, pat] = [Number(match[1]), Number(match[2]), Number(match[3])];
  const [reqMaj, reqMin, reqPat] = MIN_AGY_PRINT_USAGE_VERSION;
  if (maj !== reqMaj) return maj > reqMaj;
  if (min !== reqMin) return min > reqMin;
  return pat >= reqPat;
}

function parseTrailingJsonObject(rawOutput: string): Record<string, unknown> | undefined {
  const cleaned = rawOutput.replace(ANSI_ESCAPE_RE, '').trim();
  if (!cleaned) return undefined;
  try {
    const parsed = JSON.parse(cleaned);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed as Record<string, unknown>;
  } catch { /* fall back to scanning JSON lines */ }
  const lines = cleaned.split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i].trim();
    if (!line.startsWith('{')) continue;
    try {
      const parsed = JSON.parse(line);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed as Record<string, unknown>;
    } catch { /* keep scanning */ }
  }
  return undefined;
}

function formatAgyGroupLabel(rawName: string): string {
  const trimmed = rawName.trim();
  if (!trimmed) return '';
  if (/gemini/i.test(trimmed)) return 'Gemini';
  if (/claude.*gpt|gpt.*claude/i.test(trimmed)) return 'Claude/GPT';
  return trimmed.replace(/\s+models?$/i, '').trim() || trimmed;
}

function parseAgyBucketWindow(bucket: { window?: unknown; name?: unknown; id?: unknown }): { label: string; windowMinutes?: number; order: number } {
  const rawWindow = typeof bucket.window === 'string' ? bucket.window.trim().toLowerCase() : '';
  const rawHint = `${rawWindow} ${typeof bucket.name === 'string' ? bucket.name : ''} ${typeof bucket.id === 'string' ? bucket.id : ''}`.toLowerCase();
  if (rawWindow === '5h' || /\b5h\b|five\s*hour/.test(rawHint)) {
    return { label: '5h', windowMinutes: 300, order: 0 };
  }
  if (rawWindow === 'daily' || rawWindow === '24h' || /\b24h\b|daily/.test(rawHint)) {
    return { label: '24h', windowMinutes: 1440, order: 1 };
  }
  if (rawWindow === 'weekly' || rawWindow === '7d' || /\b7d\b|week/.test(rawHint)) {
    return { label: '7d', windowMinutes: 10080, order: 2 };
  }
  const fallback = (typeof bucket.window === 'string' && bucket.window.trim())
    || (typeof bucket.name === 'string' && bucket.name.trim())
    || (typeof bucket.id === 'string' && bucket.id.trim())
    || 'quota';
  return { label: fallback, order: 3 };
}

/** 解析 `agy -p /usage --output-format json` 输出（多模型分组 × 5h/7d 窗口，过滤 1970 零值重置时间） */
export function parseAgyUsageOutput(rawOutput: string): CockpitEngineQuota | undefined {
  const payload = parseTrailingJsonObject(rawOutput);
  if (!payload) return undefined;
  if (typeof payload.status === 'string' && payload.status.toUpperCase() !== 'SUCCESS') return undefined;
  const cmd = payload.command && typeof payload.command === 'object'
    ? payload.command as { name?: unknown; data?: unknown }
    : undefined;
  if (cmd?.name !== undefined && cmd.name !== 'usage' && cmd.name !== 'quota') return undefined;
  const data = (cmd?.data && typeof cmd.data === 'object' ? cmd.data : payload) as { groups?: unknown };
  if (!Array.isArray(data.groups)) return undefined;

  const windows: CockpitQuotaWindow[] = [];
  for (const rawGroup of data.groups) {
    if (!rawGroup || typeof rawGroup !== 'object') continue;
    const group = rawGroup as { name?: unknown; buckets?: unknown };
    if (!Array.isArray(group.buckets)) continue;
    const groupLabel = typeof group.name === 'string' ? formatAgyGroupLabel(group.name) : '';
    const parsedBuckets: Array<{ order: number; win: CockpitQuotaWindow }> = [];
    for (const rawBucket of group.buckets) {
      if (!rawBucket || typeof rawBucket !== 'object') continue;
      const bucket = rawBucket as {
        id?: unknown; name?: unknown; window?: unknown;
        remaining_fraction?: unknown; reset_time?: unknown;
      };
      if (typeof bucket.remaining_fraction !== 'number' || !Number.isFinite(bucket.remaining_fraction)) continue;
      const remaining = Math.max(0, Math.min(1, bucket.remaining_fraction));
      const usedPercent = Math.max(0, Math.min(100, Math.round((1 - remaining) * 100)));
      const meta = parseAgyBucketWindow(bucket);
      let resetsAt: string | undefined;
      if (typeof bucket.reset_time === 'string' && bucket.reset_time.trim()) {
        const parsedMs = Date.parse(bucket.reset_time);
        if (Number.isFinite(parsedMs) && parsedMs > EPOCH_GUARD_MS) {
          resetsAt = new Date(parsedMs).toISOString();
        }
      }
      const label = groupLabel ? `${groupLabel} · ${meta.label}` : meta.label;
      parsedBuckets.push({
        order: meta.order,
        win: {
          label,
          ...(meta.windowMinutes !== undefined ? { windowMinutes: meta.windowMinutes } : {}),
          usedPercent,
          ...(resetsAt ? { resetsAt } : {}),
        },
      });
    }
    parsedBuckets.sort((a, b) => a.order - b.order);
    for (const item of parsedBuckets) windows.push(item.win);
  }
  return windows.length ? { windows } : undefined;
}

/** 从 `agy -p /usage --output-format json` 的错误响应中提取可读原因，避免前端只笼统显示「暂未获取到额度信息」 */
export function parseAgyUsageError(rawOutput: string): string | undefined {
  const payload = parseTrailingJsonObject(rawOutput);
  if (!payload) return undefined;
  const status = typeof payload.status === 'string' ? payload.status.toUpperCase() : '';
  const rawErr = typeof payload.error === 'string' ? payload.error.trim() : '';
  if (!rawErr && status !== 'ERROR') return undefined;
  const cleanErr = redactSessionErrorDetail(rawErr);
  if (!cleanErr) return undefined;
  if (/not eligible.*location|not currently available in your location/i.test(cleanErr)) {
    return '当前账号所在地区暂不支持 Antigravity 额度查询';
  }
  if (/authentication failed|authentication timed out|unauthenticated|login required/i.test(cleanErr)) {
    return '账号认证已失效，请重新登录';
  }
  if (/rate.?limit|too many requests|quota.*exceeded/i.test(cleanErr)) {
    return '额度接口触发限流，请稍后重试';
  }
  const singleLine = cleanErr.replace(/\s+/g, ' ').trim();
  return singleLine.length > 96 ? `${singleLine.slice(0, 95)}…` : singleLine;
}

/** 解析 `agy -p /credits --output-format json` 输出（正余额才展示 AI Credits 摘要） */
export function parseAgyCreditsOutput(rawOutput: string): { remainingCredits: number; creditsSummary?: string } | undefined {
  const payload = parseTrailingJsonObject(rawOutput);
  if (!payload) return undefined;
  if (typeof payload.status === 'string' && payload.status.toUpperCase() !== 'SUCCESS') return undefined;
  const cmd = payload.command && typeof payload.command === 'object'
    ? payload.command as { name?: unknown; data?: unknown }
    : undefined;
  if (cmd?.name !== undefined && cmd.name !== 'credits') return undefined;
  const data = (cmd?.data && typeof cmd.data === 'object' ? cmd.data : payload) as { remaining_credits?: unknown };
  if (typeof data.remaining_credits !== 'number' || !Number.isFinite(data.remaining_credits)) return undefined;
  const remainingCredits = Math.max(0, data.remaining_credits);
  return {
    remainingCredits,
    ...(remainingCredits > 0 ? { creditsSummary: `AI Credits 余额 ${remainingCredits}` } : {}),
  };
}

/** 解析 ACP session/new / session/load / config_option_update 中的 configOptions 数组 */
export function parseAgyConfigOptions(options: unknown): {
  configId?: string;
  currentValue?: string;
  options: Array<{ value: string; name?: string }>;
} {
  if (!Array.isArray(options)) return { options: [] };
  const items = options as Array<Record<string, unknown>>;
  const modelOption = items.find(candidate =>
    candidate && typeof candidate === 'object'
    && (candidate.category === 'model' || (typeof candidate.id === 'string' && candidate.id.toLowerCase() === 'model')));
  if (!modelOption) return { options: [] };
  const configId = typeof modelOption.id === 'string' && modelOption.id ? modelOption.id : undefined;
  const currentValue = typeof modelOption.currentValue === 'string' && modelOption.currentValue.trim()
    ? modelOption.currentValue.trim() : undefined;
  const flattened: Array<{ value: string; name?: string }> = [];
  const collect = (rawList: unknown) => {
    if (!Array.isArray(rawList)) return;
    for (const entry of rawList) {
      if (!entry || typeof entry !== 'object') continue;
      const obj = entry as { value?: unknown; name?: unknown; label?: unknown; options?: unknown };
      if (Array.isArray(obj.options)) {
        collect(obj.options);
        continue;
      }
      if (typeof obj.value === 'string' && obj.value.trim()) {
        const name = typeof obj.name === 'string' && obj.name.trim() ? obj.name.trim()
          : typeof obj.label === 'string' && obj.label.trim() ? obj.label.trim() : undefined;
        flattened.push({ value: obj.value.trim(), ...(name ? { name } : {}) });
      }
    }
  };
  collect(modelOption.options);
  return { ...(configId ? { configId } : {}), ...(currentValue ? { currentValue } : {}), options: flattened };
}

/** 解析 ACP configOptions 中的 thought_level（思考强度）选项 */
export function parseAgyThoughtOptions(options: unknown): {
  configId?: string;
  currentValue?: string;
  options: string[];
} {
  if (!Array.isArray(options)) return { options: [] };
  const items = options as Array<Record<string, unknown>>;
  const thoughtOption = items.find(candidate =>
    candidate && typeof candidate === 'object'
    && (candidate.category === 'thought_level' || (typeof candidate.id === 'string' && candidate.id.toLowerCase() === 'thought_level')));
  if (!thoughtOption) return { options: [] };
  const configId = typeof thoughtOption.id === 'string' && thoughtOption.id ? thoughtOption.id : undefined;
  const currentValue = typeof thoughtOption.currentValue === 'string' && thoughtOption.currentValue.trim()
    ? thoughtOption.currentValue.trim().toLowerCase() : undefined;
  const rawValues: string[] = [];
  const collect = (rawList: unknown) => {
    if (!Array.isArray(rawList)) return;
    for (const entry of rawList) {
      if (!entry || typeof entry !== 'object') continue;
      const obj = entry as { value?: unknown; options?: unknown };
      if (Array.isArray(obj.options)) { collect(obj.options); continue; }
      if (typeof obj.value === 'string' && obj.value.trim()) rawValues.push(obj.value.trim().toLowerCase());
    }
  };
  collect(thoughtOption.options);
  return {
    ...(configId ? { configId } : {}),
    ...(currentValue ? { currentValue } : {}),
    options: normalizeEffortLevels(rawValues) ?? [],
  };
}

export function mergeAgentModelCatalog(params: {
  engine: SessionModelEngine;
  agentModel?: string;
  agentModels?: readonly string[];
  cliEntry?: CatalogEngineEntry;
  modelPrefs?: EngineModelPreferences;
  allowCustomOverride?: boolean;
  env?: NodeJS.ProcessEnv;
}): AgentModelCatalog {
  const env = params.env ?? process.env;
  const defaultModel = normalizeRequestedModel(params.agentModel);
  const codexTop = params.engine === 'codex' ? readCodexTopLevelConfig(env) : undefined;
  const configuredHint = params.engine === 'claude-code'
    ? readClaudeConfiguredDefault(env)
    : params.engine === 'codex'
      ? codexTop?.model
      : undefined;
  const effectiveDefaultHint = configuredHint ?? params.cliEntry?.detectedDefault;
  const matchedDefaultCli = effectiveDefaultHint
    ? params.cliEntry?.options.find(item => item.value === effectiveDefaultHint)
    : undefined;
  const defaultEfforts = params.cliEntry?.defaultSupportedEfforts ?? matchedDefaultCli?.supportedEfforts;
  const defaultEffort = params.cliEntry?.defaultEffort ?? matchedDefaultCli?.defaultEffort;
  const defaultServiceTiers = matchedDefaultCli?.serviceTiers ?? params.cliEntry?.defaultServiceTiers;
  const rawDefaultServiceTier = matchedDefaultCli?.defaultServiceTier
    ?? params.cliEntry?.defaultServiceTier;
  const defaultServiceTier = rawDefaultServiceTier && defaultServiceTiers?.length
    ? matchSupportedServiceTierId(rawDefaultServiceTier, defaultServiceTiers)
    : rawDefaultServiceTier;
  const seen = new Set<string>(['default']);
  const options: SessionModelOption[] = [{
    value: 'default',
    label: effectiveDefaultHint ? `跟随 CLI 默认（当前 ${effectiveDefaultHint}）` : '跟随 CLI 默认',
    source: 'default',
    ...(defaultEfforts?.length ? { supportedEfforts: defaultEfforts, ...(defaultEffort ? { defaultEffort } : {}) } : {}),
    ...(defaultServiceTiers?.length ? { serviceTiers: defaultServiceTiers } : {}),
    ...(defaultServiceTier ? { defaultServiceTier } : {}),
  }];
  const pushOption = (item: {
    value: string; label: string; source: SessionModelOptionSource;
    supportedEfforts?: string[]; defaultEffort?: string;
    serviceTiers?: SessionServiceTierOption[]; defaultServiceTier?: string;
  }) => {
    const clean = item.value.trim();
    if (!clean || seen.has(clean)) return;
    seen.add(clean);
    options.push({
      value: clean,
      label: item.label.trim() || clean,
      source: item.source,
      ...(item.supportedEfforts?.length ? { supportedEfforts: item.supportedEfforts, ...(item.defaultEffort ? { defaultEffort: item.defaultEffort } : {}) } : {}),
      ...(item.serviceTiers?.length ? { serviceTiers: item.serviceTiers } : {}),
      ...(item.defaultServiceTier ? { defaultServiceTier: item.defaultServiceTier } : {}),
    });
  };

  const cliByValue = new Map((params.cliEntry?.options ?? []).map(opt => [opt.value, opt]));
  if (defaultModel !== 'default') {
    const meta = cliByValue.get(defaultModel);
    pushOption({
      value: defaultModel, label: meta?.label ?? defaultModel, source: 'config',
      supportedEfforts: meta?.supportedEfforts, defaultEffort: meta?.defaultEffort,
      serviceTiers: meta?.serviceTiers, defaultServiceTier: meta?.defaultServiceTier,
    });
  }
  for (const model of params.agentModels ?? []) {
    const clean = model.trim();
    if (clean && clean !== 'default') {
      const meta = cliByValue.get(clean);
      pushOption({
        value: clean, label: meta?.label ?? clean, source: 'config',
        supportedEfforts: meta?.supportedEfforts, defaultEffort: meta?.defaultEffort,
        serviceTiers: meta?.serviceTiers, defaultServiceTier: meta?.defaultServiceTier,
      });
    }
  }
  for (const item of params.cliEntry?.options ?? []) {
    pushOption({
      value: item.value, label: item.label, source: 'cli',
      supportedEfforts: item.supportedEfforts, defaultEffort: item.defaultEffort,
      serviceTiers: item.serviceTiers, defaultServiceTier: item.defaultServiceTier,
    });
  }
  const useBuiltin = !(params.engine === 'agy' && (params.cliEntry?.options.length ?? 0) > 0);
  if (useBuiltin) {
    for (const item of builtinModelsForEngine(params.engine)) {
      pushOption(item);
    }
  }
  const applied = applyModelPreferences(
    options,
    params.modelPrefs,
    modelId => ({ value: modelId, label: modelId, source: 'config' as const }),
  );
  const allowCustom = params.allowCustomOverride ?? DEFAULT_AGENT_CATALOG.capabilitiesFor(params.engine).allowCustomModel;
  return {
    defaultModel: applied.defaultModel ?? defaultModel,
    ...(effectiveDefaultHint ? { resolvedDefaultModel: effectiveDefaultHint } : {}),
    options: applied.options,
    allowCustom,
    ...(params.cliEntry?.probedAt ? { probedAt: params.cliEntry.probedAt } : {}),
  };
}

function deriveClaudeRoute(params: {
  env: NodeJS.ProcessEnv;
  account?: { tokenSource?: unknown; apiProvider?: unknown; email?: unknown };
  relayPrefix?: string;
}): { routeKind: CockpitEngineRouteKind; routeLabel: string; accountLabel?: string; quotaState: CockpitEngineQuotaState } {
  const baseHost = readClaudeBaseUrlHost(params.env);
  const isCustomHost = Boolean(baseHost && baseHost !== 'api.anthropic.com');
  const tokenSource = typeof params.account?.tokenSource === 'string' ? params.account.tokenSource : '';
  const apiProvider = typeof params.account?.apiProvider === 'string' ? params.account.apiProvider : '';
  const accountLabel = maskEmail(typeof params.account?.email === 'string' ? params.account.email : undefined);

  if (isCustomHost) {
    const isLoopback = baseHost === '127.0.0.1' || baseHost === 'localhost' || baseHost === '::1';
    const label = isLoopback && params.relayPrefix ? `中转 · ${params.relayPrefix}` : `中转 · ${baseHost}`;
    return { routeKind: 'relay', routeLabel: label, ...(accountLabel ? { accountLabel } : {}), quotaState: 'relay' };
  }
  if (params.relayPrefix) {
    return { routeKind: 'relay', routeLabel: `中转 · ${params.relayPrefix}`, ...(accountLabel ? { accountLabel } : {}), quotaState: 'relay' };
  }
  if (tokenSource === 'ANTHROPIC_API_KEY' || (Boolean(params.env.ANTHROPIC_API_KEY) && !tokenSource)) {
    return { routeKind: 'api-key', routeLabel: 'API Key', ...(accountLabel ? { accountLabel } : {}), quotaState: 'relay' };
  }
  if (apiProvider && apiProvider !== 'firstParty') {
    return { routeKind: 'relay', routeLabel: `中转 · ${apiProvider}`, ...(accountLabel ? { accountLabel } : {}), quotaState: 'relay' };
  }
  if (tokenSource || apiProvider) {
    return { routeKind: 'official', routeLabel: 'Claude 官方直连', ...(accountLabel ? { accountLabel } : {}), quotaState: 'unsupported' };
  }
  return { routeKind: 'unknown', routeLabel: '未探测到通道', quotaState: 'unavailable' };
}

function capitalizeWord(raw?: string): string | undefined {
  if (!raw?.trim()) return undefined;
  const s = raw.trim();
  return s[0].toUpperCase() + s.slice(1);
}

function deriveCodexRoute(params: {
  env: NodeJS.ProcessEnv;
  account?: { type?: unknown; email?: unknown; planType?: unknown; workspaceName?: unknown };
  quota?: CockpitEngineQuota;
}): { routeKind: CockpitEngineRouteKind; routeLabel: string; accountLabel?: string; quotaState: CockpitEngineQuotaState } {
  const toml = readCodexTopLevelConfig(params.env);
  const customHost = extractSafeHost(params.env.OPENAI_BASE_URL || toml.baseUrl);
  const isCustomHost = Boolean(customHost && customHost !== 'api.openai.com' && customHost !== 'chatgpt.com');
  const acctType = typeof params.account?.type === 'string' ? params.account.type : '';
  const maskedEmail = maskEmail(typeof params.account?.email === 'string' ? params.account.email : undefined);
  const workspace = typeof params.account?.workspaceName === 'string' && params.account.workspaceName.trim() ? params.account.workspaceName.trim() : undefined;
  const plan = capitalizeWord(typeof params.account?.planType === 'string' ? params.account.planType : undefined);

  if (isCustomHost) {
    return { routeKind: 'relay', routeLabel: `中转 · ${customHost}`, ...(maskedEmail ? { accountLabel: maskedEmail } : {}), quotaState: 'relay' };
  }
  if (acctType === 'apiKey' || (toml.modelProvider && toml.modelProvider !== 'openai')) {
    const label = toml.modelProvider && toml.modelProvider !== 'openai' ? `中转 · ${toml.modelProvider}` : 'API Key';
    return { routeKind: toml.modelProvider && toml.modelProvider !== 'openai' ? 'relay' : 'api-key', routeLabel: label, quotaState: 'relay' };
  }
  if (acctType === 'chatgpt' || plan) {
    const accountParts = [maskedEmail, workspace].filter(Boolean);
    return {
      routeKind: 'official',
      routeLabel: plan ? `ChatGPT ${plan}` : 'ChatGPT',
      ...(accountParts.length ? { accountLabel: accountParts.join(' · ') } : {}),
      quotaState: params.quota?.windows.length ? 'available' : 'unavailable',
    };
  }
  return {
    routeKind: 'unknown',
    routeLabel: '未探测到账号',
    quotaState: params.quota?.windows.length ? 'available' : 'unavailable',
  };
}

const activeModelProbeChildren = new Set<ReturnType<typeof spawn>>();

function trackProbeChild(child: ReturnType<typeof spawn>): void {
  activeModelProbeChildren.add(child);
  const remove = () => { activeModelProbeChildren.delete(child); };
  child.once('close', remove);
  child.once('exit', remove);
  child.once('error', remove);
}

function killProbeProcessTree(child: ReturnType<typeof spawn>, signal: NodeJS.Signals): void {
  if (child.pid && process.platform !== 'win32') {
    try { process.kill(-child.pid, signal); return; } catch { /* fall through to direct kill */ }
  }
  try { child.kill(signal); } catch {}
}

function signalEscapedDescendants(escaped: readonly ProcessDescendant[], signal: NodeJS.Signals): boolean {
  let anyAlive = false;
  for (const desc of escaped) {
    if (!desc.identity || !processAlive(desc.pid) || processStartedAt(desc.pid) !== desc.identity) continue;
    anyAlive = true;
    try { process.kill(desc.pid, signal); } catch {}
  }
  return anyAlive;
}

function cleanupProbeChild(child: ReturnType<typeof spawn>): void {
  activeModelProbeChildren.delete(child);
  const escaped = child.pid && process.platform !== 'win32'
    ? listDescendantPids([child.pid], { includeIdentity: true }).filter(d => Boolean(d.identity) && d.pgid !== child.pid)
    : [];
  try { child.stdin?.end(); } catch {}
  try { child.stdout?.destroy(); } catch {}
  killProbeProcessTree(child, 'SIGTERM');
  const hadAliveEscaped = signalEscapedDescendants(escaped, 'SIGTERM');
  if ((child.exitCode === null && child.signalCode === null) || hadAliveEscaped) {
    const force = setTimeout(() => {
      if (child.exitCode === null && child.signalCode === null) {
        killProbeProcessTree(child, 'SIGKILL');
      }
      signalEscapedDescendants(escaped, 'SIGKILL');
    }, 1_500);
    force.unref?.();
  }
  try { child.unref(); } catch {}
}

async function probeClaudeInitialize(command: string[], env: NodeJS.ProcessEnv, timeoutMs: number): Promise<CatalogEngineEntry | undefined> {
  return new Promise(resolve => {
    const [bin, ...baseArgs] = command;
    if (!bin) { resolve(undefined); return; }
    const childEnv = withSystemProxyEnv(buildRuntimeEnvForBinary(bin, { ...process.env, ...env }));
    delete childEnv.CLAUDECODE;
    delete childEnv.CLAUDE_CODE_ENTRYPOINT;
    let settled = false;
    let buffer = '';
    const finish = (entry?: CatalogEngineEntry) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      cleanupProbeChild(child);
      resolve(entry);
    };
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(bin, [
        ...baseArgs, '-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose',
        '--strict-mcp-config', '--mcp-config', '{"mcpServers":{}}',
      ], { env: childEnv, detached: process.platform !== 'win32', stdio: ['pipe', 'pipe', 'ignore'] });
      trackProbeChild(child);
    } catch { resolve(undefined); return; }
    child.stdin?.on('error', () => {});
    const timer = setTimeout(() => finish(undefined), timeoutMs);
    timer.unref?.();
    child.once('error', () => finish(undefined));
    child.once('close', () => finish(undefined));
    child.stdout?.on('data', bytes => {
      buffer += String(bytes);
      let nl;
      while ((nl = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, nl).trim();
        buffer = buffer.slice(nl + 1);
        if (!line.startsWith('{')) continue;
        try {
          const msg = JSON.parse(line) as {
            type?: string;
            response?: {
              request_id?: string;
              subtype?: string;
              response?: {
                models?: unknown;
                claude_code_version?: unknown;
                account?: { tokenSource?: unknown; apiProvider?: unknown; email?: unknown };
              };
            };
          };
          if (msg.type === 'control_response' && msg.response?.request_id === 'catalog-init') {
            if (msg.response.subtype !== 'success') { finish(undefined); return; }
            const payload = msg.response.response;
            const parsed = parseClaudeModelsPayload(payload?.models);
            const version = typeof payload?.claude_code_version === 'string' && payload.claude_code_version.trim()
              ? payload.claude_code_version.trim() : undefined;
            const route = deriveClaudeRoute({ env: childEnv, account: payload?.account, relayPrefix: parsed.relayPrefix });
            finish(parsed.options.length || parsed.detectedDefault || version
              ? {
                options: parsed.options,
                ...(parsed.detectedDefault ? { detectedDefault: parsed.detectedDefault } : {}),
                ...(parsed.defaultSupportedEfforts ? { defaultSupportedEfforts: parsed.defaultSupportedEfforts } : {}),
                ...(parsed.defaultEffort ? { defaultEffort: parsed.defaultEffort } : {}),
                ...(parsed.defaultServiceTiers ? { defaultServiceTiers: parsed.defaultServiceTiers } : {}),
                schemaVersion: CATALOG_SCHEMA_VERSION,
                ...(version ? { version } : {}),
                routeKind: route.routeKind,
                routeLabel: route.routeLabel,
                ...(route.accountLabel ? { accountLabel: route.accountLabel } : {}),
                quotaState: route.quotaState,
                probedAt: new Date().toISOString(),
              }
              : undefined);
            return;
          }
        } catch { /* ignore non-JSON line */ }
      }
    });
    child.stdin?.write(`${JSON.stringify({ type: 'control_request', request_id: 'catalog-init', request: { subtype: 'initialize' } })}\n`);
  });
}

async function probeCodexStatusAndModels(command: string[], env: NodeJS.ProcessEnv, timeoutMs: number): Promise<CatalogEngineEntry | undefined> {
  return new Promise(resolve => {
    const [bin, ...baseArgs] = command;
    if (!bin) { resolve(undefined); return; }
    const childEnv = withSystemProxyEnv(buildRuntimeEnvForBinary(bin, { ...process.env, ...env }));
    const codexHome = childEnv.CODEX_HOME || join(childEnv.HOME || homedir(), '.codex');
    try { if (!existsSync(codexHome)) mkdirSync(codexHome, { recursive: true, mode: 0o700 }); } catch {}
    let settled = false;
    let buffer = '';
    let gotModels = false;
    let gotAccount = false;
    let gotRateLimits = false;
    let parsedModels: ReturnType<typeof parseCodexModelsPayload> = { options: [] };
    let accountPayload: { type?: unknown; email?: unknown; planType?: unknown; workspaceName?: unknown } | undefined;
    let quotaPayload: CockpitEngineQuota | undefined;
    let version: string | undefined;

    const buildEntry = (): CatalogEngineEntry | undefined => {
      if (!parsedModels.options.length && !parsedModels.detectedDefault && !accountPayload && !quotaPayload) return undefined;
      const route = deriveCodexRoute({ env: childEnv, account: accountPayload, quota: quotaPayload });
      return {
        options: parsedModels.options,
        ...(parsedModels.detectedDefault ? { detectedDefault: parsedModels.detectedDefault } : {}),
        ...(parsedModels.defaultSupportedEfforts ? { defaultSupportedEfforts: parsedModels.defaultSupportedEfforts } : {}),
        ...(parsedModels.defaultEffort ? { defaultEffort: parsedModels.defaultEffort } : {}),
        ...(parsedModels.defaultServiceTiers ? { defaultServiceTiers: parsedModels.defaultServiceTiers } : {}),
        ...(parsedModels.defaultServiceTier ? { defaultServiceTier: parsedModels.defaultServiceTier } : {}),
        schemaVersion: CATALOG_SCHEMA_VERSION,
        ...(version ? { version } : {}),
        routeKind: route.routeKind,
        routeLabel: route.routeLabel,
        ...(route.accountLabel ? { accountLabel: route.accountLabel } : {}),
        quotaState: route.quotaState,
        ...(quotaPayload && route.quotaState === 'available' ? { quota: quotaPayload } : {}),
        probedAt: new Date().toISOString(),
      };
    };

    const finish = (entry?: CatalogEngineEntry) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      cleanupProbeChild(child);
      resolve(entry);
    };
    const maybeDone = () => {
      if (gotModels && gotAccount && gotRateLimits) finish(buildEntry());
    };

    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(bin, baseArgs, { env: childEnv, detached: process.platform !== 'win32', stdio: ['pipe', 'pipe', 'ignore'] });
      trackProbeChild(child);
    } catch { resolve(undefined); return; }
    child.stdin?.on('error', () => {});
    const timer = setTimeout(() => finish(buildEntry()), timeoutMs);
    timer.unref?.();
    child.once('error', () => finish(buildEntry()));
    child.once('close', () => finish(buildEntry()));
    child.stdout?.on('data', bytes => {
      buffer += String(bytes);
      let nl;
      while ((nl = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, nl).trim();
        buffer = buffer.slice(nl + 1);
        if (!line.startsWith('{')) continue;
        try {
          const msg = JSON.parse(line) as { id?: number | string; result?: Record<string, unknown>; error?: unknown };
          if (msg.id === 1 && !msg.error && msg.result) {
            const ua = typeof msg.result.userAgent === 'string' ? msg.result.userAgent : '';
            const verMatch = /\/(\d+\.\d+\.\d+[^\s)]*)/.exec(ua);
            if (verMatch?.[1]) version = verMatch[1];
          } else if (msg.id === 2) {
            gotModels = true;
            if (!msg.error) parsedModels = parseCodexModelsPayload(msg.result?.data);
            maybeDone();
          } else if (msg.id === 3) {
            gotAccount = true;
            if (!msg.error && msg.result?.account && typeof msg.result.account === 'object') {
              accountPayload = msg.result.account as { type?: unknown; email?: unknown; planType?: unknown; workspaceName?: unknown };
            }
            maybeDone();
          } else if (msg.id === 4) {
            gotRateLimits = true;
            if (!msg.error && msg.result) quotaPayload = parseCodexRateLimits(msg.result);
            maybeDone();
          }
        } catch { /* ignore non-JSON line */ }
      }
    });
    child.stdin?.write(`${JSON.stringify({ id: 1, method: 'initialize', params: { clientInfo: { name: 'agent-os-catalog', version: '1.0.0' } } })}\n`);
    child.stdin?.write(`${JSON.stringify({ method: 'initialized' })}\n`);
    child.stdin?.write(`${JSON.stringify({ id: 2, method: 'model/list', params: {} })}\n`);
    child.stdin?.write(`${JSON.stringify({ id: 3, method: 'account/read', params: { refreshToken: false } })}\n`);
    child.stdin?.write(`${JSON.stringify({ id: 4, method: 'account/rateLimits/read', params: {} })}\n`);
  });
}

function agyBaseBinary(command: string[]): { bin: string; prefixArgs: string[] } | undefined {
  const [bin, ...rest] = command;
  if (!bin) return undefined;
  const acpIndex = rest.indexOf('acp');
  return { bin, prefixArgs: acpIndex >= 0 ? rest.slice(0, acpIndex) : rest };
}

function agyProbeChildEnv(env: NodeJS.ProcessEnv, binaryPath?: string): NodeJS.ProcessEnv {
  return withSystemProxyEnv(buildRuntimeEnvForBinary(binaryPath, {
    ...process.env,
    ...env,
    AGY_CLI_DISABLE_AUTO_UPDATE: env.AGY_CLI_DISABLE_AUTO_UPDATE ?? '1',
  }));
}

async function probeAgyModelsCli(command: string[], env: NodeJS.ProcessEnv, timeoutMs: number): Promise<ReturnType<typeof parseAgyModelsOutput> | undefined> {
  const base = agyBaseBinary(command);
  if (!base) return undefined;
  return new Promise(resolve => {
    let settled = false;
    let out = '';
    const finish = (parsed?: ReturnType<typeof parseAgyModelsOutput>) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      cleanupProbeChild(child);
      resolve(parsed);
    };
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(base.bin, [...base.prefixArgs, 'models'], { env: agyProbeChildEnv(env, base.bin), detached: process.platform !== 'win32', stdio: ['ignore', 'pipe', 'ignore'] });
      trackProbeChild(child);
    } catch { resolve(undefined); return; }
    const timer = setTimeout(() => finish(undefined), timeoutMs);
    timer.unref?.();
    child.once('error', () => finish(undefined));
    child.stdout?.on('data', bytes => { out += String(bytes); });
    child.once('close', code => {
      if (code !== 0 && !out.trim()) { finish(undefined); return; }
      const parsed = parseAgyModelsOutput(out);
      finish(parsed.options.length ? parsed : undefined);
    });
  });
}

/** 仅执行 agy acp initialize → authenticate（不调用 session/new，零空会话污染），获取版本与订阅档位 */
async function probeAgyAcpAuth(
  command: string[],
  env: NodeJS.ProcessEnv,
  timeoutMs: number,
  onVersion?: (version: string) => void,
  preferredAuthMethod: 'oauth-personal' | 'gemini-api-key' = 'oauth-personal',
): Promise<{ version?: string; tierName?: string } | undefined> {
  const [bin, ...baseArgs] = command;
  if (!bin) return undefined;
  const args = baseArgs.includes('acp') ? baseArgs : [...baseArgs, 'acp'];
  return new Promise(resolve => {
    let settled = false;
    let buffer = '';
    let version: string | undefined;
    const finish = (result?: { version?: string; tierName?: string }) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      cleanupProbeChild(child);
      resolve(result);
    };
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(bin, args, { env: agyProbeChildEnv(env, bin), detached: process.platform !== 'win32', stdio: ['pipe', 'pipe', 'ignore'] });
      trackProbeChild(child);
    } catch { resolve(undefined); return; }
    child.stdin?.on('error', () => {});
    const timer = setTimeout(() => finish(version ? { version } : undefined), timeoutMs);
    timer.unref?.();
    child.once('error', () => finish(version ? { version } : undefined));
    child.once('close', () => finish(version ? { version } : undefined));
    child.stdout?.on('data', bytes => {
      buffer += String(bytes);
      let nl;
      while ((nl = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, nl).trim();
        buffer = buffer.slice(nl + 1);
        if (!line.startsWith('{')) continue;
        try {
          const msg = JSON.parse(line) as { id?: number; result?: Record<string, unknown>; error?: unknown };
          if (msg.id === 1 && !msg.error && msg.result) {
            const agentInfo = msg.result.agentInfo as { version?: unknown } | undefined;
            if (typeof agentInfo?.version === 'string' && agentInfo.version.trim()) {
              version = agentInfo.version.trim();
              onVersion?.(version);
            }
            const methods = Array.isArray(msg.result.authMethods) ? msg.result.authMethods as Array<{ id?: unknown }> : [];
            const preferred = methods.find(method => method.id === preferredAuthMethod);
            const fallback = methods.find(method => typeof method.id === 'string');
            const methodId = typeof preferred?.id === 'string' ? preferred.id : typeof fallback?.id === 'string' ? fallback.id : preferredAuthMethod;
            child.stdin?.write(`${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'authenticate', params: { methodId } })}\n`);
          } else if (msg.id === 2) {
            const meta = (msg.result?._meta as { antigravity?: { tier?: { name?: unknown } } } | undefined)?.antigravity;
            const tierName = typeof meta?.tier?.name === 'string' && meta.tier.name.trim() ? meta.tier.name.trim() : undefined;
            finish(version || tierName ? { ...(version ? { version } : {}), ...(tierName ? { tierName } : {}) } : undefined);
            return;
          }
        } catch { /* ignore non-JSON line */ }
      }
    });
    child.stdin?.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: 1, clientCapabilities: {}, clientInfo: { name: 'agent-os-catalog', version: '1.0.0' } } })}\n`);
  });
}

async function probeAgyPrintCommand(
  command: string[],
  slashCmd: '/usage' | '/credits',
  env: NodeJS.ProcessEnv,
  timeoutMs: number,
): Promise<{ exitCode: number | null; stdout: string } | undefined> {
  const base = agyBaseBinary(command);
  if (!base) return undefined;
  return new Promise(resolve => {
    let settled = false;
    let out = '';
    let errBuf = '';
    const finish = (result?: { exitCode: number | null; stdout: string }) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      cleanupProbeChild(child);
      resolve(result);
    };
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(base.bin, [...base.prefixArgs, '-p', slashCmd, '--output-format', 'json'], {
        env: agyProbeChildEnv(env, base.bin),
        detached: process.platform !== 'win32',
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      trackProbeChild(child);
    } catch { resolve(undefined); return; }
    const timer = setTimeout(() => finish(undefined), timeoutMs);
    timer.unref?.();
    child.once('error', () => finish(undefined));
    child.stdout?.on('data', bytes => { out += String(bytes); });
    child.stderr?.on('data', bytes => {
      if (errBuf.length < 4096) errBuf += String(bytes);
      if (AGY_INTERACTIVE_OAUTH_RE.test(errBuf)) {
        finish(undefined);
      }
    });
    child.once('close', code => {
      finish({ exitCode: code, stdout: out });
    });
  });
}

export interface AgyQuotaProbeResult {
  quota?: CockpitEngineQuota;
  quotaError?: string;
  apiKeyDetected?: boolean;
  creditsChecked?: boolean;
}

async function probeAgyQuotaCli(
  command: string[],
  env: NodeJS.ProcessEnv,
  timeoutMs: number,
  includeCredits: boolean,
): Promise<AgyQuotaProbeResult | undefined> {
  const [usageRes, initialCreditsRes] = await Promise.all([
    probeAgyPrintCommand(command, '/usage', env, timeoutMs),
    includeCredits ? probeAgyPrintCommand(command, '/credits', env, timeoutMs) : Promise.resolve(undefined),
  ]);
  if (usageRes?.exitCode === 2) {
    return { apiKeyDetected: true };
  }
  const quota = usageRes ? parseAgyUsageOutput(usageRes.stdout) : undefined;
  let creditsRes = initialCreditsRes;
  let creditsChecked = includeCredits && creditsRes !== undefined;
  if (!includeCredits && quota?.windows.some(win => win.usedPercent >= 100)) {
    creditsRes = await probeAgyPrintCommand(command, '/credits', env, timeoutMs);
    creditsChecked = creditsRes !== undefined;
  }
  const credits = creditsRes && creditsRes.exitCode !== 2 ? parseAgyCreditsOutput(creditsRes.stdout) : undefined;
  if (!quota) {
    const quotaError = usageRes ? parseAgyUsageError(usageRes.stdout) : undefined;
    return quotaError ? { quotaError, creditsChecked } : undefined;
  }
  return {
    quota: {
      ...quota,
      ...(credits?.creditsSummary ? { creditsSummary: credits.creditsSummary } : {}),
    },
    creditsChecked,
  };
}

async function probeAgyStatusAndModels(
  command: string[],
  env: NodeJS.ProcessEnv,
  timeoutMs: number,
  options?: {
    dataDir: string;
    agyAuth: AgyAuthAdapter;
    agyCredentialIsolation: boolean;
    preloadedAuth?: AgyAuthSnapshot;
    quotaTimeoutMs?: number;
    onAuthSnapshot?: (snap: AgyAuthSnapshot) => void;
  },
): Promise<CatalogEngineEntry | undefined> {
  const quotaTimeoutMs = options?.quotaTimeoutMs ?? timeoutMs;
  const runProbe = async (probeEnv: NodeJS.ProcessEnv, accountLabel?: string, authSource?: AgyAuthSource): Promise<CatalogEngineEntry | undefined> => {
    const usesApiKey = detectAgyUsesApiKey(command, env);
    const preferredAuthMethod = usesApiKey ? 'gemini-api-key' : 'oauth-personal';
    const skipQuotaForAuthError = authSource === 'error';
    // initialize 响应在毫秒级即返回版本号；确认 >= 1.1.11 且无 GEMINI_API_KEY 且凭据未发生锁屏/读取错误时立即并行拉起 /usage 与 /credits
    let eagerQuotaPromise: Promise<AgyQuotaProbeResult | undefined> | undefined;
    const [models, auth] = await Promise.all([
      probeAgyModelsCli(command, probeEnv, timeoutMs),
      probeAgyAcpAuth(command, probeEnv, timeoutMs, version => {
        if (!usesApiKey && !skipQuotaForAuthError && supportsAgyPrintUsage(version) && !eagerQuotaPromise) {
          eagerQuotaPromise = probeAgyQuotaCli(command, probeEnv, quotaTimeoutMs, true);
        }
      }, preferredAuthMethod),
    ]);
    if (!models && !auth) return undefined;
    let hasApiKey = Boolean(usesApiKey && !auth?.tierName);
    let quotaResult: AgyQuotaProbeResult | undefined;
    const printUsageSupported = supportsAgyPrintUsage(auth?.version);
    if (!hasApiKey && !skipQuotaForAuthError && printUsageSupported) {
      quotaResult = await (eagerQuotaPromise ?? probeAgyQuotaCli(command, probeEnv, quotaTimeoutMs, true));
      if (quotaResult?.apiKeyDetected) hasApiKey = true;
    }
    const quota = !hasApiKey && quotaResult?.quota?.windows.length ? quotaResult.quota : undefined;
    const quotaState: CockpitEngineQuotaState = hasApiKey
      ? 'relay'
      : quota
        ? 'available'
        : auth?.version && !printUsageSupported
          ? 'unsupported'
          : 'unavailable';
    return {
      options: models?.options ?? [],
      ...(models?.detectedDefault ? { detectedDefault: models.detectedDefault } : {}),
      ...(models?.defaultSupportedEfforts ? { defaultSupportedEfforts: models.defaultSupportedEfforts } : {}),
      ...(models?.defaultEffort ? { defaultEffort: models.defaultEffort } : {}),
      ...(auth?.version ? { version: auth.version } : {}),
      routeKind: hasApiKey ? 'api-key' : 'official',
      routeLabel: auth?.tierName ?? (hasApiKey ? 'Gemini API Key' : 'Antigravity'),
      ...(!hasApiKey && accountLabel ? { accountLabel } : {}),
      quotaState,
      ...(quota ? { quota } : {}),
      ...(!hasApiKey && !quota && quotaResult?.quotaError ? { quotaError: quotaResult.quotaError } : {}),
      probedAt: new Date().toISOString(),
    };
  };

  if (options) {
    return withAgyIsolatedEnv({
      baseDir: options.dataDir,
      command,
      env,
      adapter: options.agyAuth,
      enabled: options.agyCredentialIsolation,
      ...(options.preloadedAuth ? { preloadedAuth: options.preloadedAuth } : {}),
      run: (isolatedEnv, authSnap) => {
        options.onAuthSnapshot?.(authSnap);
        return runProbe(isolatedEnv, authSnap.accountLabel, authSnap.source);
      },
    });
  }
  return runProbe(env);
}

/**
 * 返回决定本机 Codex 模型与提供商列表的配置文件集合（不含 auth.json OAuth 令牌文件）：
 * 包括 config.toml、config.toml 中声明的自定义 model_catalog_json，以及 Magpie 默认写入的 magpie-desktop-models.json。
 */
export function codexConfigWatchFiles(env: NodeJS.ProcessEnv = process.env): string[] {
  const home = env.HOME || homedir();
  const dir = env.CODEX_HOME || join(home, '.codex');
  const configPath = join(dir, 'config.toml');
  const defaultMagpieCatalog = join(dir, 'magpie-desktop-models.json');
  let sig = '-';
  try {
    const st = statSync(configPath);
    sig = `${st.mtimeMs}:${st.size}`;
  } catch { /* absent config.toml */ }
  let cached = codexCatalogPathCache.get(configPath);
  if (!cached || cached.sig !== sig) {
    const catalogPath = sig === '-' ? undefined : readCodexTopLevelConfig(env).modelCatalogJson;
    cached = { sig, ...(catalogPath ? { catalogPath } : {}) };
    codexCatalogPathCache.delete(configPath);
    codexCatalogPathCache.set(configPath, cached);
    if (codexCatalogPathCache.size > 32) {
      codexCatalogPathCache.delete(codexCatalogPathCache.keys().next().value!);
    }
  }
  return [...new Set([
    configPath,
    ...(cached.catalogPath ? [cached.catalogPath] : []),
    defaultMagpieCatalog,
  ])];
}

export function codexConfigFingerprint(env: NodeJS.ProcessEnv = process.env): string {
  return fileFingerprint(codexConfigWatchFiles(env));
}

export function watchedFilesForEngine(engine: SessionModelEngine, env: NodeJS.ProcessEnv = process.env): string[] {
  const home = env.HOME || homedir();
  if (engine === 'claude-code') {
    const dir = env.CLAUDE_CONFIG_DIR || join(home, '.claude');
    return [
      join(dir, 'settings.json'),
      join(dir, 'settings.local.json'),
      join(dir, '.credentials.json'),
      join(home, '.claude.json'),
    ];
  }
  if (engine === 'codex') {
    const dir = env.CODEX_HOME || join(home, '.codex');
    return [...new Set([join(dir, 'auth.json'), ...codexConfigWatchFiles(env)])];
  }
  if (engine === 'agy') {
    return [
      join(home, '.gemini', 'antigravity-cli', 'settings.json'),
      join(home, '.gemini', 'settings.json'),
      join(home, '.gemini', 'oauth_creds.json'),
      join(home, '.gemini', 'antigravity', 'config.json'),
      join(home, '.config', 'antigravity', 'config.json'),
    ];
  }
  const spec = DEFAULT_AGENT_CATALOG.get(engine);
  return (spec?.detect.hostAuthHints?.configPaths ?? []).map(rel => join(home, rel));
}

function fileFingerprint(files: readonly string[]): string {
  return files.map(file => {
    try {
      const st = statSync(file);
      return `${file}:${st.mtimeMs}:${st.size}`;
    } catch {
      return `${file}:-`;
    }
  }).join('|');
}

export interface LocalModelCatalogOptions {
  claudeCommand?: string[];
  codexCommand?: string[];
  agyCommand?: string[];
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  probe?: (engine: SessionModelEngine) => Promise<CatalogEngineEntry | undefined>;
  probeAgyQuota?: () => Promise<AgyQuotaProbeResult | undefined>;
  agyQuotaCooldownMs?: number;
  periodicRefreshMs?: number;
  watchIntervalMs?: number;
  watchDebounceMs?: number;
  staleThresholdMs?: number;
  /** agy 凭据识别适配器（支持 macOS Keychain / 文件令牌及未来驾驶舱内多账号切换） */
  agyAuth?: AgyAuthAdapter;
  /** 短生命周期 agy 探测子进程是否启用隔离 HOME（缺省 true） */
  agyCredentialIsolation?: boolean;
  /** 检测到 agy 激活账号变化时的即时回调（不经过防抖，用于立刻回收旧账号常驻进程） */
  onAgyAccountChanged?: (event: AgyAccountChangeEvent) => void | Promise<void>;
  /** 检测到本机 Codex 二进制版本变化时的回调（用于回收旧版常驻 codex app-server 进程） */
  onCodexVersionChanged?: (event: CodexVersionChangeEvent) => void | Promise<void>;
  /** 检测到本机 Codex 配置文件或外部模型目录（如 Magpie model_catalog_json）变化时的回调 */
  onCodexConfigChanged?: (event: CodexConfigChangeEvent) => void | Promise<void>;
  activeAccountId?: (engine: SessionModelEngine) => string | undefined;
  /** 动态解析指定引擎或指定托管账号的命令与隔离环境（AP-04） */
  resolveAccountContext?: (engine: SessionModelEngine, accountId?: string) => {
    command?: string[];
    env?: NodeJS.ProcessEnv;
    accountId?: string;
    isolated?: boolean;
  } | undefined;
  /** 备用账号探测缓存有效期（毫秒，缺省 5 分钟） */
  standbyCacheTtlMs?: number;
}

export interface CodexVersionChangeEvent {
  previousVersion?: string;
  nextVersion: string;
  binaryPath?: string;
  at: string;
}

export interface CodexConfigChangeEvent {
  files: string[];
  at: string;
}

/** 本机模型目录与引擎状态缓存：<dataDir>/local-model-catalog.json，同步供读接口消费、异步探测、文件变更监听与运行时回写。 */
export class LocalModelCatalog {
  private readonly file: string;
  private readonly agyAuth: AgyAuthAdapter;
  private cache: PersistedCatalog = {};
  private readonly inflight = new Map<SessionModelEngine, Promise<void>>();
  private readonly accountSerialChain = new Map<SessionModelEngine, Promise<void>>();
  private readonly accountRefreshing = new Set<string>();
  private agyQuotaInflight?: Promise<void>;
  private lastAgyQuotaProbeAt = 0;
  private agyAuthInitialized = false;
  private agyMetadataFp?: string;
  private agyAccountKey?: string;
  private agyAccountLabel?: string;
  private agyAuthCheckInflight?: Promise<boolean>;
  private agyAccountChangeHandler?: (event: AgyAccountChangeEvent) => void | Promise<void>;
  private codexVersionChangeHandler?: (event: CodexVersionChangeEvent) => void | Promise<void>;
  private codexConfigChangeHandler?: (event: CodexConfigChangeEvent) => void | Promise<void>;
  private lastKnownCodexVersion?: string;
  private codexConfigFp?: string;
  private readonly runtimeAlerts = new Map<SessionModelEngine, CockpitEngineAlert>();
  private readonly watchedFingerprints = new Map<SessionModelEngine, string>();
  private readonly debounceTimers = new Map<SessionModelEngine, ReturnType<typeof setTimeout>>();
  private periodicTimer?: ReturnType<typeof setInterval>;
  private watchTimer?: ReturnType<typeof setInterval>;
  private monitoredEngines: SessionModelEngine[] = [];
  private stopped = false;

  constructor(private readonly dataDir: string, private readonly options: LocalModelCatalogOptions = {}) {
    this.file = join(dataDir, CATALOG_FILE);
    this.agyAuth = options.agyAuth ?? createDefaultAgyAuthAdapter();
    this.agyAccountChangeHandler = options.onAgyAccountChanged;
    this.codexVersionChangeHandler = options.onCodexVersionChanged;
    this.codexConfigChangeHandler = options.onCodexConfigChanged;
    this.cache = this.load();
    this.lastKnownCodexVersion = this.cache.codex?.version;
  }

  private hostCodexWatchEnv(): NodeJS.ProcessEnv {
    const ctx = this.options.resolveAccountContext?.('codex');
    if (ctx && !ctx.isolated && ctx.env) return ctx.env;
    return this.options.env ?? process.env;
  }

  /** 注册或替换 agy 账号切换回调（供核心组装阶段连接 LocalStageExecutor） */
  setAgyAccountChangeHandler(handler?: (event: AgyAccountChangeEvent) => void | Promise<void>): void {
    this.agyAccountChangeHandler = handler;
  }

  /** 注册或替换 Codex 版本升级回调（供核心组装阶段连接 LocalStageExecutor） */
  setCodexVersionChangeHandler(handler?: (event: CodexVersionChangeEvent) => void | Promise<void>): void {
    this.codexVersionChangeHandler = handler;
  }

  /** 注册或替换 Codex 配置 / Magpie 模型列表变更回调（供核心组装阶段连接 LocalStageExecutor） */
  setCodexConfigChangeHandler(handler?: (event: CodexConfigChangeEvent) => void | Promise<void>): void {
    this.codexConfigChangeHandler = handler;
  }

  /** 无子进程检查本机 Codex 二进制版本是否升级；变化时立即触发回调并重探目录 */
  checkCodexVersionDrift(env: NodeJS.ProcessEnv = this.options.env ?? process.env): string | undefined {
    const resolvedCmd = resolveCodexCommand(this.options.codexCommand, env);
    const bin = resolvedCmd[0] === 'codex' ? resolveCodexBinary(env) : resolvedCmd[0];
    if (!bin) return undefined;
    const nextVersion = readCodexBinaryVersion(bin, { allowSpawn: false });
    if (!nextVersion) return undefined;
    const prevVersion = this.lastKnownCodexVersion ?? this.cache.codex?.version;
    if (prevVersion && prevVersion !== nextVersion) {
      this.lastKnownCodexVersion = nextVersion;
      const event: CodexVersionChangeEvent = {
        previousVersion: prevVersion,
        nextVersion,
        binaryPath: bin,
        at: new Date().toISOString(),
      };
      try {
        void Promise.resolve(this.codexVersionChangeHandler?.(event)).catch(() => {});
      } catch { /* handler errors must not abort watch loop */ }
      if (!this.stopped) void this.warmOne('codex', true);
      return nextVersion;
    }
    this.lastKnownCodexVersion = nextVersion;
    return nextVersion;
  }

  /** 返回当前已知的 agy 激活账号指纹与脱敏展示名 */
  currentAgyAccount(): { accountKey?: string; accountLabel?: string } {
    return {
      ...(this.agyAccountKey ? { accountKey: this.agyAccountKey } : {}),
      ...(this.agyAccountLabel ? { accountLabel: this.agyAccountLabel } : {}),
    };
  }

  private load(): PersistedCatalog {
    try {
      const parsed = JSON.parse(readFileSync(this.file, 'utf8')) as PersistedCatalog;
      return parsed && typeof parsed === 'object' ? parsed : {};
    } catch {
      return {};
    }
  }

  private save(): void {
    try {
      mkdirSync(dirname(this.file), { recursive: true, mode: 0o700 });
      writeFileSync(`${this.file}.tmp`, JSON.stringify(this.cache, null, 2), { mode: 0o600 });
      renameSync(`${this.file}.tmp`, this.file);
    } catch { /* catalog cache is best-effort */ }
  }

  private getEngineEntry(engine: SessionModelEngine): CatalogEngineEntry | undefined {
    if (engine === 'claude-code' || engine === 'codex' || engine === 'agy') {
      return this.cache[engine];
    }
    return this.cache.engines?.[engine];
  }

  private setEngineEntry(engine: SessionModelEngine, entry: CatalogEngineEntry): void {
    if (engine === 'claude-code' || engine === 'codex' || engine === 'agy') {
      this.cache = { ...this.cache, [engine]: entry };
    } else {
      this.cache = { ...this.cache, engines: { ...(this.cache.engines ?? {}), [engine]: entry } };
    }
  }

  catalogForAgent(agent: {
    engine: string;
    model?: string;
    models?: readonly string[];
    modelPrefs?: EngineModelPreferences;
    allowCustomOverride?: boolean;
  }): AgentModelCatalog | undefined {
    if (!isSessionModelEngine(agent.engine)) return undefined;
    return mergeAgentModelCatalog({
      engine: agent.engine,
      agentModel: agent.model,
      agentModels: agent.models,
      cliEntry: this.getEngineEntry(agent.engine),
      modelPrefs: agent.modelPrefs,
      allowCustomOverride: agent.allowCustomOverride,
      env: this.options.env ?? process.env,
    });
  }

  engineStatus(engine: SessionModelEngine): CockpitEngineStatus {
    const entry = this.getEngineEntry(engine);
    const alert = this.runtimeAlerts.get(engine);
    const refreshing = this.inflight.has(engine);
    const staleThreshold = this.options.staleThresholdMs ?? STALE_THRESHOLD_MS;
    const probedMs = entry?.probedAt ? Date.parse(entry.probedAt) : Number.NaN;
    const stale = !entry?.probedAt || Number.isNaN(probedMs) || (Date.now() - probedMs > staleThreshold);

    const env = this.options.env ?? process.env;
    let fallbackRoute: { routeKind: CockpitEngineRouteKind; routeLabel: string; quotaState: CockpitEngineQuotaState };
    if (engine === 'claude-code') {
      const baseHost = readClaudeBaseUrlHost(env);
      fallbackRoute = baseHost && baseHost !== 'api.anthropic.com'
        ? { routeKind: 'relay', routeLabel: `中转 · ${baseHost}`, quotaState: 'relay' }
        : { routeKind: 'unknown', routeLabel: '等待探测', quotaState: 'unavailable' };
    } else if (engine === 'codex') {
      const toml = readCodexTopLevelConfig(env);
      const customHost = extractSafeHost(env.OPENAI_BASE_URL || toml.baseUrl);
      fallbackRoute = customHost && customHost !== 'api.openai.com'
        ? { routeKind: 'relay', routeLabel: `中转 · ${customHost}`, quotaState: 'relay' }
        : { routeKind: 'unknown', routeLabel: '等待探测', quotaState: 'unavailable' };
    } else {
      fallbackRoute = { routeKind: 'unknown', routeLabel: '等待探测', quotaState: 'unavailable' };
    }

    return {
      engine,
      ...(entry?.version ? { version: entry.version } : {}),
      routeKind: entry?.routeKind ?? fallbackRoute.routeKind,
      routeLabel: entry?.routeLabel ?? fallbackRoute.routeLabel,
      ...(entry?.accountLabel ? { accountLabel: entry.accountLabel } : {}),
      quotaState: entry?.quotaState ?? fallbackRoute.quotaState,
      ...(entry?.quota ? { quota: entry.quota } : {}),
      ...(!entry?.quota && entry?.quotaError ? { quotaError: entry.quotaError } : {}),
      modelCount: entry?.options.length ?? 0,
      ...(alert ? { lastRuntimeAlert: alert } : {}),
      ...(entry?.probedAt ? { probedAt: entry.probedAt } : {}),
      ...(refreshing ? { refreshing: true } : {}),
      ...(stale ? { stale: true } : {}),
      ...(entry?.error ? { error: entry.error } : {}),
    };
  }

  engineStatuses(engines: readonly SessionModelEngine[]): CockpitEngineStatus[] {
    const unique = [...new Set(engines)];
    return unique.map(engine => this.engineStatus(engine));
  }

  knownAgyModelValues(): string[] | undefined {
    const entries = this.cache.agy?.options;
    if (!entries?.length) return undefined;
    return entries.map(option => option.value);
  }

  recordRuntimeOptions(
    engine: SessionModelEngine,
    options: Array<{
      value: string; label?: string; name?: string;
      supportedEfforts?: string[]; defaultEffort?: string;
      serviceTiers?: SessionServiceTierOption[]; defaultServiceTier?: string;
    }>,
    detectedDefault?: string,
    defaultServiceTiers?: SessionServiceTierOption[],
  ): void {
    const prev = this.getEngineEntry(engine);
    const prevByValue = new Map((prev?.options ?? []).map(item => [item.value, item]));
    const normalized: CatalogModelItem[] = options
      .map(item => {
        const value = item.value.trim();
        const existing = prevByValue.get(value);
        const supportedEfforts = item.supportedEfforts ?? existing?.supportedEfforts;
        const defaultEffort = item.defaultEffort ?? existing?.defaultEffort;
        const serviceTiers = item.serviceTiers ?? existing?.serviceTiers;
        const defaultServiceTier = item.defaultServiceTier ?? existing?.defaultServiceTier;
        return {
          value,
          label: (item.label ?? item.name ?? item.value).trim() || value,
          ...(supportedEfforts?.length ? { supportedEfforts, ...(defaultEffort ? { defaultEffort } : {}) } : {}),
          ...(serviceTiers?.length ? { serviceTiers } : {}),
          ...(defaultServiceTier ? { defaultServiceTier } : {}),
        };
      })
      .filter(item => item.value && item.value !== 'default');
    if (!normalized.length && !detectedDefault) return;
    const next: CatalogEngineEntry = {
      ...prev,
      options: normalized.length ? normalized : prev?.options ?? [],
      ...(detectedDefault ?? prev?.detectedDefault ? { detectedDefault: detectedDefault ?? prev?.detectedDefault } : {}),
      ...(defaultServiceTiers?.length ? { defaultServiceTiers } : {}),
      probedAt: new Date().toISOString(),
    };
    const unchanged = prev
      && JSON.stringify(prev.options) === JSON.stringify(next.options)
      && prev.detectedDefault === next.detectedDefault
      && JSON.stringify(prev.defaultServiceTiers ?? null) === JSON.stringify(next.defaultServiceTiers ?? null);
    if (unchanged) return;
    this.setEngineEntry(engine, next);
    this.save();
  }

  /**
   * 运行态学习缓存：当 agy ACP 切换模型后回传该模型真实的 thought_level 档位（或确认无分级），
   * 反写进对应模型的目录缓存，后续再切换该模型时 0ms 即可获得准确档位，不再依赖历史猜值。
   */
  recordModelEfforts(engine: SessionModelEngine, modelValue: string, supportedEfforts: readonly string[], currentEffort?: string): void {
    const cleanModel = modelValue.trim();
    if (!cleanModel || cleanModel === 'default') return;
    const prev = this.getEngineEntry(engine);
    if (!prev?.options?.length) return;
    const idx = prev.options.findIndex(item => item.value === cleanModel);
    if (idx < 0) return;
    const existing = prev.options[idx];
    const normalizedEfforts = normalizeEffortLevels([...supportedEfforts]);
    const nextDefault = normalizedEfforts?.length
      ? pickDefaultEffort(normalizedEfforts, existing.defaultEffort ?? currentEffort)
      : undefined;
    const nextItem: CatalogModelItem = {
      value: existing.value,
      label: existing.label,
      ...(normalizedEfforts?.length
        ? { supportedEfforts: normalizedEfforts, ...(nextDefault ? { defaultEffort: nextDefault } : {}) }
        : {}),
      ...(existing.serviceTiers?.length ? { serviceTiers: existing.serviceTiers } : {}),
      ...(existing.defaultServiceTier ? { defaultServiceTier: existing.defaultServiceTier } : {}),
    };
    const isDetectedDefault = prev.detectedDefault === cleanModel;
    const unchanged = JSON.stringify(existing) === JSON.stringify(nextItem)
      && (!isDetectedDefault || (
        JSON.stringify(prev.defaultSupportedEfforts ?? null) === JSON.stringify(normalizedEfforts ?? null)
        && (prev.defaultEffort ?? undefined) === (nextDefault ?? undefined)
      ));
    if (unchanged) return;
    const nextOptions = [...prev.options.slice(0, idx), nextItem, ...prev.options.slice(idx + 1)];
    const next: CatalogEngineEntry = {
      ...prev,
      options: nextOptions,
      ...(isDetectedDefault
        ? {
            ...(normalizedEfforts?.length ? { defaultSupportedEfforts: normalizedEfforts } : {}),
            ...(nextDefault ? { defaultEffort: nextDefault } : {}),
          }
        : {}),
    };
    if (isDetectedDefault && !normalizedEfforts?.length) {
      delete next.defaultSupportedEfforts;
      delete next.defaultEffort;
    }
    this.setEngineEntry(engine, next);
    this.save();
  }

  recordRuntimeAlert(engine: SessionModelEngine, rawError: string, evidence?: RuntimeFaultEvidence): void {
    const classified = classifyRuntimeAlert(rawError, evidence);
    if (!classified) return;
    this.runtimeAlerts.set(engine, {
      code: classified.code,
      summary: classified.summary,
      at: new Date().toISOString(),
    });
  }

  recordRuntimeHealthy(engine: SessionModelEngine): void {
    this.runtimeAlerts.delete(engine);
  }

  recordCodexRateLimits(rawPayload: unknown, accountId?: string): void {
    const quota = parseCodexRateLimits(rawPayload);
    if (!quota) return;
    const prev = accountId ? this.accountCatalog('codex', accountId) : this.cache.codex;
    const next: CatalogEngineEntry = {
      ...prev,
      options: prev?.options ?? [],
      quotaState: prev?.routeKind === 'relay' || prev?.routeKind === 'api-key' ? 'relay' : 'available',
      quota,
      probedAt: new Date().toISOString(),
    };
    if (accountId) return this.saveAccountEntry('codex', accountId, next, this.options.activeAccountId?.('codex') === accountId);
    this.cache = { ...this.cache, codex: next };
    this.save();
  }

  /**
   * 轮次结束后静默刷新 agy 额度（单飞合并 + 冷却节流，默认 60s 内不重复拉起子进程）：
   * 仅执行轻量 `agy -p /usage --output-format json`（不重跑 `agy models` / `agy acp`），
   * 仅当某桶已满 100% 时才按需补查 `/credits`，绝不阻塞会话主流程。
   */
  scheduleAgyQuotaRefresh(options?: { force?: boolean; accountId?: string }): Promise<void> | undefined {
    const id = options?.accountId;
    if (id) {
      const prev = this.accountCatalog('agy', id);
      if (this.stopped || prev?.quotaState === 'relay') return;
      const cooldown = this.options.agyQuotaCooldownMs ?? DEFAULT_AGY_QUOTA_COOLDOWN_MS;
      const chain = this.accountSerialChain.get('agy') ?? Promise.resolve();
      const run = chain.catch(() => {}).then(async () => {
        const latest = this.accountCatalog('agy', id);
        if (this.stopped || (!options?.force && latest?.probedAt && Date.now() - Date.parse(latest.probedAt) < cooldown)) return;
        const ctx = this.options.resolveAccountContext?.('agy', id);
        if (!ctx || ctx.accountId !== id) return;
        const command = ctx.command ?? this.options.agyCommand ?? ['agy', 'acp'];
        const env = ctx.env ?? this.options.env ?? process.env;
        if (detectAgyUsesApiKey(command, env)) return;
        const probe = (probeEnv: NodeJS.ProcessEnv) => probeAgyQuotaCli(command, probeEnv, this.options.timeoutMs ?? AGY_QUOTA_PROBE_TIMEOUT_MS, false);
        const result = this.options.probeAgyQuota ? await this.options.probeAgyQuota()
          : ctx.isolated ? await probe(env) : await withAgyIsolatedEnv({ baseDir: this.dataDir, command, env, adapter: this.agyAuth,
            enabled: this.options.agyCredentialIsolation ?? true, run: (e, snap) => snap.source === 'error' ? Promise.resolve(undefined) : probe(e) });
        if (!this.stopped && result?.quota) {
          const nextEntry: CatalogEngineEntry = { ...latest, options: latest?.options ?? [], quota: result.quota, quotaState: 'available', probedAt: new Date().toISOString() };
          delete nextEntry.quotaError;
          this.saveAccountEntry('agy', id, nextEntry, this.options.activeAccountId?.('agy') === id);
        } else if (!this.stopped && result?.quotaError) {
          const nextEntry: CatalogEngineEntry = { ...latest, options: latest?.options ?? [], quotaState: 'unavailable', quotaError: result.quotaError, probedAt: new Date().toISOString() };
          delete nextEntry.quota;
          this.saveAccountEntry('agy', id, nextEntry, this.options.activeAccountId?.('agy') === id);
        }
      }).catch(() => {});
      this.accountSerialChain.set('agy', run);
      return run;
    }
    if (this.stopped || this.inflight.has('agy') || this.agyQuotaInflight) return this.agyQuotaInflight;
    const prev = this.cache.agy;
    if (prev?.routeKind === 'api-key' || prev?.routeKind === 'relay' || prev?.quotaState === 'relay') return undefined;
    if (!this.options.probeAgyQuota && !supportsAgyPrintUsage(prev?.version)) return undefined;
    const cooldownMs = this.options.agyQuotaCooldownMs ?? DEFAULT_AGY_QUOTA_COOLDOWN_MS;
    const now = Date.now();
    if (!options?.force && cooldownMs > 0 && this.lastAgyQuotaProbeAt > 0 && now - this.lastAgyQuotaProbeAt < cooldownMs) {
      return undefined;
    }
    this.lastAgyQuotaProbeAt = now;
    const task = (async () => {
      try {
        const quotaTimeoutMs = this.options.timeoutMs ?? AGY_QUOTA_PROBE_TIMEOUT_MS;
        const env = this.options.env ?? process.env;
        const res = this.options.probeAgyQuota
          ? await Promise.race([
            this.options.probeAgyQuota(),
            new Promise<undefined>(resolve => setTimeout(() => resolve(undefined), quotaTimeoutMs)),
          ])
          : await withAgyIsolatedEnv({
            baseDir: this.dataDir,
            command: this.options.agyCommand ?? ['agy', 'acp'],
            env,
            adapter: this.agyAuth,
            enabled: this.options.agyCredentialIsolation ?? true,
            run: (isolatedEnv, authSnap) => (authSnap.source === 'error'
              ? Promise.resolve(undefined)
              : probeAgyQuotaCli(this.options.agyCommand ?? ['agy', 'acp'], isolatedEnv, quotaTimeoutMs, false)),
          });
        if (this.stopped || !res) return;
        const latest = this.cache.agy;
        if (res.apiKeyDetected) {
          const next: CatalogEngineEntry = {
            ...latest,
            options: latest?.options ?? [],
            routeKind: 'api-key',
            routeLabel: latest?.routeLabel && latest.routeLabel !== 'Antigravity' ? latest.routeLabel : 'Gemini API Key',
            quotaState: 'relay',
            probedAt: new Date().toISOString(),
          };
          delete next.quota;
          delete next.quotaError;
          this.cache = { ...this.cache, agy: next };
          this.save();
          return;
        }
        if (res.quota?.windows.length) {
          const creditsSummary = res.creditsChecked
            ? res.quota.creditsSummary
            : res.quota.creditsSummary ?? latest?.quota?.creditsSummary;
          const mergedQuota: CockpitEngineQuota = {
            ...res.quota,
            ...(creditsSummary ? { creditsSummary } : {}),
          };
          const next: CatalogEngineEntry = {
            ...latest,
            options: latest?.options ?? [],
            routeKind: latest?.routeKind ?? 'official',
            routeLabel: latest?.routeLabel ?? 'Antigravity',
            quotaState: 'available',
            quota: mergedQuota,
            probedAt: new Date().toISOString(),
          };
          delete next.quotaError;
          this.cache = { ...this.cache, agy: next };
          this.save();
        } else if (res.quotaError) {
          const next: CatalogEngineEntry = {
            ...latest,
            options: latest?.options ?? [],
            routeKind: latest?.routeKind ?? 'official',
            routeLabel: latest?.routeLabel ?? 'Antigravity',
            quotaState: 'unavailable',
            quotaError: res.quotaError,
            probedAt: new Date().toISOString(),
          };
          delete next.quota;
          this.cache = { ...this.cache, agy: next };
          this.save();
        }
      } catch { /* post-turn agy quota refresh is best-effort */ }
      finally {
        this.lastAgyQuotaProbeAt = Date.now();
        this.agyQuotaInflight = undefined;
      }
    })();
    this.agyQuotaInflight = task;
    return task;
  }

  /**
   * 立即检测 agy 原生凭据是否发生账号切换：
   * 1. 先比对轻量元数据指纹（macOS Keychain 公开属性 + 文件 mtime），未变化或钥匙串瞬态不可读（锁屏/超时）时保持基线、绝不误回收；
   * 2. 元数据变化时才读取并比对不可逆 accountKey，同账号 access_token 刷新绝不误触发切号回收；
   * 3. 确认账号变更后立刻更新展示标签、清除旧告警、同步触发 onAgyAccountChanged 回收旧进程并重探额度。
   */
  async checkAgyAccountChange(options?: { forceReadAuth?: boolean; skipWarm?: boolean; includeRawToken?: boolean }): Promise<boolean> {
    const result = await this.checkAgyAccountChangeWithSnapshot(options);
    return result.changed;
  }

  private async checkAgyAccountChangeWithSnapshot(options?: {
    forceReadAuth?: boolean;
    skipWarm?: boolean;
    includeRawToken?: boolean;
  }): Promise<{ changed: boolean; snapshot?: AgyAuthSnapshot }> {
    if (this.stopped) return { changed: false };
    if (this.agyAuthCheckInflight && !options?.includeRawToken) {
      return { changed: await this.agyAuthCheckInflight };
    }
    let resolvedSnapshot: AgyAuthSnapshot | undefined;
    let task!: Promise<boolean>;
    task = (async (): Promise<boolean> => {
      try {
        const env = this.options.env ?? process.env;
        let precomputedMeta: string | undefined;
        if (!options?.forceReadAuth && this.agyAuthInitialized) {
          const metaFp = await this.agyAuth.readMetadataFingerprint(env);
          if (this.stopped) return false;
          // 瞬态不可读（锁屏/钥匙串超时）：保持原基线，绝不误触发退出或回收
          if (metaFp === undefined) return false;
          if (metaFp === this.agyMetadataFp) return false;
          precomputedMeta = metaFp;
        }
        const snap = await this.agyAuth.readActiveAuth({
          env,
          includeRawToken: Boolean(options?.includeRawToken),
          ...(precomputedMeta !== undefined ? { metadataFingerprint: precomputedMeta } : {}),
        });
        if (this.stopped) return false;
        // 密钥读取发生瞬态错误（如锁屏/权限拒绝/超时）：不覆盖基线、不触发切号回收
        if (snap.source === 'error') return false;
        resolvedSnapshot = snap;
        this.agyMetadataFp = snap.metadataFingerprint;
        if (!this.agyAuthInitialized) {
          this.agyAuthInitialized = true;
          this.agyAccountKey = snap.accountKey;
          this.agyAccountLabel = snap.accountLabel;
          if (this.cache.agy && snap.accountLabel && this.cache.agy.accountLabel !== snap.accountLabel && this.cache.agy.routeKind !== 'api-key') {
            this.cache = { ...this.cache, agy: { ...this.cache.agy, accountLabel: snap.accountLabel } };
            this.save();
          }
          return false;
        }
        if (snap.accountKey === this.agyAccountKey) {
          if (snap.accountLabel !== this.agyAccountLabel) {
            this.agyAccountLabel = snap.accountLabel;
            if (this.cache.agy && this.cache.agy.routeKind !== 'api-key') {
              const next: CatalogEngineEntry = { ...this.cache.agy };
              if (snap.accountLabel) next.accountLabel = snap.accountLabel;
              else delete next.accountLabel;
              this.cache = { ...this.cache, agy: next };
              this.save();
            }
          }
          return false;
        }
        const prevKey = this.agyAccountKey;
        const prevLabel = this.agyAccountLabel;
        this.agyAccountKey = snap.accountKey;
        this.agyAccountLabel = snap.accountLabel;
        this.runtimeAlerts.delete('agy');
        if (this.cache.agy) {
          const next: CatalogEngineEntry = { ...this.cache.agy };
          if (snap.accountLabel && snap.source !== 'api-key') next.accountLabel = snap.accountLabel;
          else delete next.accountLabel;
          delete next.quota;
          delete next.quotaError;
          this.cache = { ...this.cache, agy: next };
          this.save();
        }
        const pendingDebounce = this.debounceTimers.get('agy');
        if (pendingDebounce) {
          clearTimeout(pendingDebounce);
          this.debounceTimers.delete('agy');
        }
        const event: AgyAccountChangeEvent = {
          ...(prevKey ? { previousAccountKey: prevKey } : {}),
          ...(snap.accountKey ? { nextAccountKey: snap.accountKey } : {}),
          ...(prevLabel ? { previousAccountLabel: prevLabel } : {}),
          ...(snap.accountLabel ? { nextAccountLabel: snap.accountLabel } : {}),
          source: snap.source,
          at: new Date().toISOString(),
        };
        try {
          await this.agyAccountChangeHandler?.(event);
        } catch { /* handler errors must not abort catalog refresh */ }
        if (!options?.skipWarm && !this.stopped) {
          void this.warmOne('agy', true);
        }
        return true;
      } catch {
        return false;
      } finally {
        if (this.agyAuthCheckInflight === task) this.agyAuthCheckInflight = undefined;
      }
    })();
    if (!this.agyAuthCheckInflight) this.agyAuthCheckInflight = task;
    const changed = await task;
    return { changed, ...(resolvedSnapshot ? { snapshot: resolvedSnapshot } : {}) };
  }

  /** 同步更新监视的引擎集合（引擎热启停免重启生效，禁用引擎跳过探测） */
  updateMonitoredEngines(engines: readonly SessionModelEngine[]): void {
    const unique = [...new Set(engines)];
    this.monitoredEngines = unique;
    const env = this.options.env ?? process.env;
    for (const engine of unique) {
      const watchEnv = engine === 'codex' ? this.hostCodexWatchEnv() : env;
      if (!this.watchedFingerprints.has(engine)) {
        this.watchedFingerprints.set(engine, fileFingerprint(watchedFilesForEngine(engine, watchEnv)));
      }
      if (engine === 'codex' && this.codexConfigFp === undefined) {
        this.codexConfigFp = fileFingerprint(codexConfigWatchFiles(watchEnv));
      }
    }
  }

  /** 读取某个具体账号的缓存状态（含额度与模型目录） */
  accountCatalog(engine: SessionModelEngine, accountId: string): CatalogEngineEntry | undefined {
    return this.cache.accounts?.[`${engine}:${accountId}`];
  }

  /** 读取某个具体账号的最新额度快照（供 AccountPoolSelector 预切/选号消费） */
  accountQuota(engine: SessionModelEngine, accountId: string): CockpitEngineQuota | undefined {
    return this.accountCatalog(engine, accountId)?.quota;
  }

  isAccountRefreshing(engine: SessionModelEngine, accountId: string): boolean {
    return this.accountRefreshing.has(`${engine}:${accountId}`);
  }

  /** 将某个具体账号的探测结果写入双维度缓存，并在其为当前激活号时同步主引擎摘要 */
  private saveAccountEntry(engine: SessionModelEngine, accountId: string, entry: CatalogEngineEntry, isActive: boolean): void {
    const key = `${engine}:${accountId}`;
    const accounts = { ...(this.cache.accounts ?? {}), [key]: entry };
    this.cache = { ...this.cache, accounts };
    if (isActive) this.setEngineEntry(engine, entry);
    this.save();
  }

  /** 按引擎串行队列（并发=1 + 5 分钟缓存）按需探测单个账号（AP-04 探测节流） */
  refreshAccount(
    engine: SessionModelEngine,
    accountId: string,
    options?: { force?: boolean; isActive?: boolean },
  ): Promise<CatalogEngineEntry | undefined> {
    const key = `${engine}:${accountId}`;
    const ttl = this.options.standbyCacheTtlMs ?? 5 * 60_000;
    const cached = this.cache.accounts?.[key];
    if (!options?.force && cached?.probedAt) {
      const age = Date.now() - Date.parse(cached.probedAt);
      if (Number.isFinite(age) && age >= 0 && age < ttl) {
        return Promise.resolve(cached);
      }
    }
    const prev = this.accountSerialChain.get(engine) ?? Promise.resolve();
    let result: CatalogEngineEntry | undefined = cached;
    const run = prev.catch(() => {}).then(async () => {
      if (this.stopped) return;
      this.accountRefreshing.add(key);
      try {
        const timeoutMs = this.options.timeoutMs ?? PROBE_TIMEOUT_MS;
        const ctx = this.options.resolveAccountContext?.(engine, accountId);
        if (this.options.resolveAccountContext && (!ctx || ctx.accountId !== accountId)) return;
        const env = ctx?.env ?? this.options.env ?? process.env;
        const cmd = ctx?.command;
        let probed: CatalogEngineEntry | undefined;
        if (this.options.probe) {
          probed = await Promise.race([
            this.options.probe(engine),
            new Promise<undefined>(resolve => setTimeout(() => resolve(undefined), timeoutMs)),
          ]);
        } else if (engine === 'claude-code') {
          probed = await probeClaudeInitialize(cmd ?? this.options.claudeCommand ?? ['claude'], env, timeoutMs);
        } else if (engine === 'codex') {
          probed = await probeCodexStatusAndModels(resolveCodexCommand(cmd ?? this.options.codexCommand, env), env, timeoutMs);
        } else if (engine === 'agy') {
          const agyCmd = cmd ?? this.options.agyCommand ?? ['agy', 'acp'];
          // 托管隔离账号已自带独立 HOME + file token，无需再重复走 Keychain 播种
          probed = await probeAgyStatusAndModels(
            agyCmd,
            env,
            timeoutMs,
            ctx?.isolated
              ? undefined
              : {
                dataDir: this.dataDir,
                agyAuth: this.agyAuth,
                agyCredentialIsolation: this.options.agyCredentialIsolation ?? true,
                quotaTimeoutMs: this.options.timeoutMs ?? AGY_QUOTA_PROBE_TIMEOUT_MS,
              },
          );
        }
        if (probed) {
          this.saveAccountEntry(engine, accountId, probed, this.options.activeAccountId ? this.options.activeAccountId(engine) === accountId : Boolean(options?.isActive));
          result = probed;
        }
      } catch { /* best-effort standby probe */ }
      finally {
        this.accountRefreshing.delete(key);
      }
    });
    this.accountSerialChain.set(engine, run);
    return run.then(() => result);
  }

  /** 串行按需探测某引擎下的多个账号（并发=1，保护机器与避免风控） */
  async refreshAccountsSerial(
    engine: SessionModelEngine,
    accountIds: readonly string[],
    options?: { force?: boolean; activeAccountId?: string },
  ): Promise<Record<string, CatalogEngineEntry | undefined>> {
    const out: Record<string, CatalogEngineEntry | undefined> = {};
    for (const id of [...new Set(accountIds)]) {
      if (this.stopped) break;
      out[id] = await this.refreshAccount(engine, id, {
        force: options?.force,
        isActive: id === options?.activeAccountId,
      });
    }
    return out;
  }

  /** 初始化受监视引擎与启动基线；后台周期巡检与文件/钥匙串轮询默认关闭（由事件驱动与弹窗按需懒刷新替代），仅在显式配置间隔 > 0 时开启 */
  startMonitoring(engines: readonly SessionModelEngine[]): void {
    const unique = [...new Set(engines)];
    this.monitoredEngines = unique;
    this.stopped = false;
    const env = this.options.env ?? process.env;
    if (unique.includes('codex')) {
      const codexWatchEnv = this.hostCodexWatchEnv();
      this.checkCodexVersionDrift(codexWatchEnv);
    }
    if (this.watchTimer) { clearInterval(this.watchTimer); this.watchTimer = undefined; }
    if (this.periodicTimer) { clearInterval(this.periodicTimer); this.periodicTimer = undefined; }

    const watchIntervalMs = this.options.watchIntervalMs ?? DEFAULT_WATCH_INTERVAL_MS;
    const debounceMs = this.options.watchDebounceMs ?? DEFAULT_WATCH_DEBOUNCE_MS;
    if (watchIntervalMs > 0) {
      for (const engine of unique) {
        const watchEnv = engine === 'codex' ? this.hostCodexWatchEnv() : env;
        this.watchedFingerprints.set(engine, fileFingerprint(watchedFilesForEngine(engine, watchEnv)));
      }
      if (unique.includes('codex')) {
        this.codexConfigFp = fileFingerprint(codexConfigWatchFiles(this.hostCodexWatchEnv()));
      }
      if (unique.includes('agy')) {
        void this.checkAgyAccountChange();
      }
      this.watchTimer = setInterval(() => {
        if (this.stopped) return;
        for (const engine of this.monitoredEngines) {
          const watchEnv = engine === 'codex' ? this.hostCodexWatchEnv() : env;
          if (engine === 'agy') {
            void this.checkAgyAccountChange();
          } else if (engine === 'codex') {
            this.checkCodexVersionDrift(watchEnv);
            const cfgFiles = codexConfigWatchFiles(watchEnv);
            const nextCfgFp = fileFingerprint(cfgFiles);
            if (this.codexConfigFp !== undefined && nextCfgFp !== this.codexConfigFp) {
              this.codexConfigFp = nextCfgFp;
              try {
                void Promise.resolve(this.codexConfigChangeHandler?.({
                  files: cfgFiles,
                  at: new Date().toISOString(),
                })).catch(() => {});
              } catch { /* handler errors must not abort watch loop */ }
            } else if (this.codexConfigFp === undefined) {
              this.codexConfigFp = nextCfgFp;
            }
          }
          const nextFp = fileFingerprint(watchedFilesForEngine(engine, watchEnv));
          const prevFp = this.watchedFingerprints.get(engine);
          if (prevFp !== undefined && nextFp !== prevFp) {
            this.watchedFingerprints.set(engine, nextFp);
            const existing = this.debounceTimers.get(engine);
            if (existing) clearTimeout(existing);
            const timer = setTimeout(() => {
              this.debounceTimers.delete(engine);
              if (!this.stopped) void this.warmOne(engine, true);
            }, debounceMs);
            timer.unref?.();
            this.debounceTimers.set(engine, timer);
          } else if (prevFp === undefined) {
            this.watchedFingerprints.set(engine, nextFp);
          }
        }
      }, watchIntervalMs);
      this.watchTimer.unref?.();
    }

    const periodicMs = this.options.periodicRefreshMs ?? DEFAULT_PERIODIC_REFRESH_MS;
    if (periodicMs > 0) {
      this.periodicTimer = setInterval(() => {
        if (this.stopped || !this.monitoredEngines.length) return;
        void this.warm(this.monitoredEngines);
      }, periodicMs);
      this.periodicTimer.unref?.();
    }
  }

  private isEngineStale(engine: SessionModelEngine, maxAgeMs: number): boolean {
    const activeId = this.options.activeAccountId?.(engine);
    const entry = (activeId ? this.accountCatalog(engine, activeId) : undefined) ?? this.getEngineEntry(engine);
    if (!entry?.probedAt || entry.error) return true;
    if ((engine === 'codex' || engine === 'claude-code') && (entry.schemaVersion ?? 1) < CATALOG_SCHEMA_VERSION) {
      return true;
    }
    const probedMs = Date.parse(entry.probedAt);
    if (!Number.isFinite(probedMs)) return true;
    if (Date.now() - probedMs >= maxAgeMs) return true;
    if (engine === 'codex' && !this.options.resolveAccountContext?.('codex')?.isolated) {
      for (const file of codexConfigWatchFiles(this.hostCodexWatchEnv())) {
        try {
          if (statSync(file).mtimeMs > probedMs) return true;
        } catch { /* absent file */ }
      }
    }
    return false;
  }

  private seedAgyAuthBaseline(snap: AgyAuthSnapshot): void {
    if (this.agyAuthInitialized || snap.source === 'error') return;
    this.agyAuthInitialized = true;
    this.agyMetadataFp = snap.metadataFingerprint;
    this.agyAccountKey = snap.accountKey;
    this.agyAccountLabel = snap.accountLabel;
  }

  stop(): void {
    this.stopped = true;
    if (this.watchTimer) { clearInterval(this.watchTimer); this.watchTimer = undefined; }
    if (this.periodicTimer) { clearInterval(this.periodicTimer); this.periodicTimer = undefined; }
    for (const timer of this.debounceTimers.values()) clearTimeout(timer);
    this.debounceTimers.clear();
    for (const child of [...activeModelProbeChildren]) cleanupProbeChild(child);
    cleanupOrphanAgyProbeHomes(this.dataDir, activeAgyProbeHomeNames());
  }

  async warm(engines: readonly SessionModelEngine[]): Promise<void> {
    const unique = [...new Set(engines)];
    await Promise.all(unique.map(engine => this.warmOne(engine, false)));
  }

  async refresh(
    engines: readonly SessionModelEngine[],
    options?: { maxAgeMs?: number },
  ): Promise<CockpitEngineStatus[]> {
    const unique = [...new Set(engines)];
    const maxAgeMs = options?.maxAgeMs;
    const targets = maxAgeMs !== undefined && maxAgeMs > 0
      ? unique.filter(engine => this.isEngineStale(engine, maxAgeMs))
      : unique;
    if (!targets.length) {
      return this.engineStatuses(unique);
    }
    if (targets.includes('codex')) {
      this.checkCodexVersionDrift();
    }
    let preloadedAgyAuth: AgyAuthSnapshot | undefined;
    if (targets.includes('agy')) {
      const activeCtx = this.options.resolveAccountContext?.('agy');
      if (!activeCtx?.isolated) {
        const env = activeCtx?.env ?? this.options.env ?? process.env;
        const command = activeCtx?.command ?? this.options.agyCommand ?? ['agy', 'acp'];
        const needRaw = (this.options.agyCredentialIsolation ?? true) && !detectAgyUsesApiKey(command, env);
        const checked = await this.checkAgyAccountChangeWithSnapshot({ forceReadAuth: true, skipWarm: true, includeRawToken: needRaw });
        preloadedAgyAuth = checked.snapshot;
      }
    }
    await Promise.all(targets.map(engine => this.warmOne(engine, true, engine === 'agy' ? preloadedAgyAuth : undefined)));
    return this.engineStatuses(unique);
  }

  private async warmOne(engine: SessionModelEngine, isExplicitRefresh: boolean, preloadedAgyAuth?: AgyAuthSnapshot): Promise<void> {
    if (this.inflight.has(engine)) return this.inflight.get(engine);
    const task = (async () => {
      try {
        const timeoutMs = this.options.timeoutMs ?? PROBE_TIMEOUT_MS;
        const env = this.options.env ?? process.env;
        const activeCtx = this.options.resolveAccountContext?.(engine);
        const run = async (): Promise<CatalogEngineEntry | undefined> => {
          if (this.options.probe) {
            return await Promise.race([
              this.options.probe(engine),
              new Promise<undefined>(resolve => setTimeout(() => resolve(undefined), timeoutMs)),
            ]);
          }
          const effectiveEnv = activeCtx?.env ?? env;
          if (engine === 'claude-code') return probeClaudeInitialize(activeCtx?.command ?? this.options.claudeCommand ?? ['claude'], effectiveEnv, timeoutMs);
          if (engine === 'codex') return probeCodexStatusAndModels(resolveCodexCommand(activeCtx?.command ?? this.options.codexCommand, effectiveEnv), effectiveEnv, timeoutMs);
          if (engine === 'agy') {
            return probeAgyStatusAndModels(
              activeCtx?.command ?? this.options.agyCommand ?? ['agy', 'acp'],
              effectiveEnv,
              timeoutMs,
              activeCtx?.isolated
                ? undefined
                : {
                  dataDir: this.dataDir,
                  agyAuth: this.agyAuth,
                  agyCredentialIsolation: this.options.agyCredentialIsolation ?? true,
                  quotaTimeoutMs: this.options.timeoutMs ?? AGY_QUOTA_PROBE_TIMEOUT_MS,
                  ...(preloadedAgyAuth ? { preloadedAuth: preloadedAgyAuth } : {}),
                  onAuthSnapshot: snap => this.seedAgyAuthBaseline(snap),
                },
            );
          }
          return undefined;
        };
        const entry = await run();
        if (entry && (entry.options.length || entry.detectedDefault || entry.version || entry.routeLabel)) {
          const prev = activeCtx?.accountId ? this.accountCatalog(engine, activeCtx.accountId) : this.getEngineEntry(engine);
          const merged: CatalogEngineEntry = {
            ...prev,
            ...entry,
            options: entry.options.length ? entry.options : prev?.options ?? [],
            schemaVersion: CATALOG_SCHEMA_VERSION,
            probedAt: entry.probedAt ?? new Date().toISOString(),
          };
          if (engine === 'agy' && !entry.accountLabel && (entry.routeKind === 'api-key' || !this.agyAccountLabel)) {
            delete merged.accountLabel;
          }
          if (!entry.quota && entry.quotaState && entry.quotaState !== 'available') {
            const canPreserveTransientAgyQuota = engine === 'agy'
              && entry.quotaState === 'unavailable'
              && !entry.quotaError
              && Boolean(prev?.quota?.windows.length)
              && prev?.routeKind === merged.routeKind
              && prev?.accountLabel === merged.accountLabel;
            if (canPreserveTransientAgyQuota && prev?.quota) {
              merged.quota = prev.quota;
              merged.quotaState = 'available';
              delete merged.quotaError;
            } else {
              delete merged.quota;
              if (!entry.quotaError) delete merged.quotaError;
            }
          } else if (entry.quota) {
            delete merged.quotaError;
          }
          delete merged.error;
          if (activeCtx?.accountId) this.saveAccountEntry(engine, activeCtx.accountId, merged, this.options.activeAccountId?.(engine) === activeCtx.accountId);
          else { this.setEngineEntry(engine, merged); this.save(); }
          if (engine === 'codex' && merged.version) {
            const prevCodexVer = this.lastKnownCodexVersion ?? prev?.version;
            this.lastKnownCodexVersion = merged.version;
            if (prevCodexVer && prevCodexVer !== merged.version) {
              try {
                void Promise.resolve(this.codexVersionChangeHandler?.({
                  previousVersion: prevCodexVer,
                  nextVersion: merged.version,
                  at: new Date().toISOString(),
                })).catch(() => {});
              } catch { /* ignore */ }
            }
          }
          if (engine === 'agy') this.lastAgyQuotaProbeAt = Date.now();
          if (isExplicitRefresh) this.runtimeAlerts.delete(engine);
        } else if (isExplicitRefresh) {
          const prev = this.getEngineEntry(engine);
          this.setEngineEntry(engine, {
            options: prev?.options ?? [],
            ...prev,
            error: '未探测到 CLI 响应，保留上次可用目录',
          });
        }
      } catch (err) {
        if (isExplicitRefresh) {
          const prev = this.getEngineEntry(engine);
          this.setEngineEntry(engine, {
            options: prev?.options ?? [],
            ...prev,
            error: redactAlertSummary((err as Error)?.message ?? '探测失败'),
          });
        }
      }
      finally { this.inflight.delete(engine); }
    })();
    this.inflight.set(engine, task);
    return task;
  }
}
