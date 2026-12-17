/**
 * 驾驶舱引擎与多账号运行时注册表（AP-01）。
 *
 * 职责：
 * - 统一持久化与热更新 SQLite `local_engines`、`local_accounts` 与 `local_project_account_policies`；
 * - 兼容静态配置（config.agents / config.local.*Command），并支持 `agents: []` 零配置冷启动；
 * - 动态合成当前已启用引擎对应的驾驶舱 AgentConfig 视图供 AgentRegistry / TaskScheduler / HTTP 实时消费；
 * - 敏感 API Key / 中转 Key 只经 account-secrets.ts 写入 0600 受限文件，对外全部脱敏；
 * - 每次变更后通知进程内订阅者并广播 SSE `cockpit.engines.updated` / `cockpit.accounts.updated`。
 */
import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import {
  NATIVE_ENGINE_PROVIDER,
  type AgentConfig,
  type TaskCenterConfig,
  type UpstreamAuthMode,
} from './config.js';
import type { CockpitEngineRouteKind, SessionModelEngine } from './session-model.js';
import { redactSessionSecrets } from './session.js';
import {
  accountSecretRefFor,
  deleteAccountSecret,
  getAccountSecret,
  hasAccountSecret,
  setAccountSecret,
  validateSecretValue,
  type AccountSecretEntry,
} from './account-secrets.js';
import type { CockpitAccountsEventAction, CockpitEnginesEventAction, TaskStore } from './store.js';
import {
  AgentCatalog,
  buildCustomAgentSpec,
  getBuiltinAgentSpec,
  isValidEngineId,
  NATIVE_COCKPIT_ENGINE_IDS,
  resolveEnvTemplate,
  type AgentLaunchSpec,
  type EngineId,
  type EngineModelPreferences,
  type EngineProtocol,
  type StoredEngineSpec,
} from './engines/index.js';

export type EngineKind = 'native' | 'builtin' | 'builtin-preset' | 'acp-preset' | 'acp-registry' | 'custom-acp' | 'custom' | 'pi-rpc';
export type RotationStrategy = 'priority' | 'quota';
export type AccountKind = 'host_default' | 'oauth' | 'relay' | 'api_key' | 'env_profile';
export type AccountStatus = 'unauthenticated' | 'ready' | 'cooling' | 'auth_expired';
export type ProjectAccountPolicyMode = 'inherit' | 'pin' | 'allowlist';

export const BUILTIN_COCKPIT_ENGINES: readonly SessionModelEngine[] = NATIVE_COCKPIT_ENGINE_IDS;

const BUILTIN_ENGINE_META: Record<string, { agentId: string; displayName: string; defaultRole: string }> = {
  'claude-code': { agentId: 'local-claude', displayName: 'Claude Code', defaultRole: 'Claude' },
  codex: { agentId: 'local-codex', displayName: 'Codex', defaultRole: 'Codex' },
  agy: { agentId: 'local-agy', displayName: 'Antigravity', defaultRole: 'Antigravity' },
};

const ORDER_STEP = 10;
const MAX_LABEL_LENGTH = 80;
const ENV_KEY_PATTERN = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;
const ENV_TEMPLATE_ONLY_PATTERN = /^\$\{(?:env:)?[A-Za-z_][A-Za-z0-9_]{0,127}\}$/;
const HEADER_NAME_PATTERN = /^[A-Za-z0-9-]{1,128}$/;

export class EngineAccountError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
    this.name = 'EngineAccountError';
  }
}

export interface LocalEngineRecord {
  engine: SessionModelEngine;
  kind: EngineKind;
  protocol: EngineProtocol;
  displayName: string;
  enabled: boolean;
  sortOrder: number;
  customCommand?: string[];
  customEnv?: Record<string, string>;
  spec?: StoredEngineSpec;
  modelPrefs?: EngineModelPreferences;
  activeAccountId?: string;
  rotationEnabled: boolean;
  rotationStrategy: RotationStrategy;
  rotationPreemptPercent?: number;
  tosAcknowledgedAt?: string;
  lastDetectedPath?: string;
  lastDetectedVersion?: string;
  lastScannedAt?: string;
  createdAt: string;
  updatedAt: string;
}

export interface CreateCustomEngineInput {
  /** 可选显式引擎 ID（不传则自动生成 custom:<slug>） */
  engine?: string;
  displayName: string;
  protocol: Extract<EngineProtocol, 'acp' | 'pi-rpc'>;
  command: readonly string[];
  env?: Record<string, string>;
  defaultModel?: string;
  enabled?: boolean;
  kind?: Extract<EngineKind, 'custom' | 'custom-acp' | 'acp-registry' | 'pi-rpc'>;
  spec?: StoredEngineSpec;
}

export interface LocalAccountConfig {
  models?: string[];
  defaultModel?: string;
  modelProvider?: string;
  headers?: Record<string, string>;
  extraEnv?: Record<string, string>;
  /** 非原生 env_profile 账号显式指定 API Key / BaseURL 写入的目标环境变量名 */
  apiKeyEnvVar?: string;
  baseUrlEnvVar?: string;
}

export interface LocalAccountRecord {
  credentialSlot?: string;
  id: string;
  engine: SessionModelEngine;
  kind: AccountKind;
  label: string;
  accountKey?: string;
  accountLabel?: string;
  sortOrder: number;
  enabled: boolean;
  routeKind: CockpitEngineRouteKind;
  routeLabel?: string;
  baseUrl?: string;
  authMode?: UpstreamAuthMode;
  config?: LocalAccountConfig;
  secretRef?: string;
  secretConfigured: boolean;
  status: AccountStatus;
  cooldownUntil?: string;
  cooldownReason?: string;
  lastError?: string;
  lastUsedAt?: string;
  createdAt: string;
  updatedAt: string;
}

export interface ProjectAccountPolicy {
  projectId: string;
  engine: SessionModelEngine;
  mode: ProjectAccountPolicyMode;
  allowedAccountIds: string[];
  blockRelays: boolean;
  updatedAt: string;
}

export interface EnginePoolSummary {
  total: number;
  enabled: number;
  ready: number;
  cooling: number;
  authExpired: number;
  unauthenticated: number;
  rotationEnabled: boolean;
  rotationStrategy: RotationStrategy;
  rotationPreemptPercent?: number;
}

export interface EngineChangeEvent {
  kind: 'engine' | 'account' | 'policy';
  action: string;
  engine?: SessionModelEngine;
  accountId?: string;
  projectId?: string;
}

export interface UpdateEnginePatch {
  enabled?: boolean;
  displayName?: string;
  customCommand?: string[] | null;
  customEnv?: Record<string, string> | null;
  rotationEnabled?: boolean;
  acknowledgeTos?: boolean;
  rotationStrategy?: RotationStrategy;
  rotationPreemptPercent?: number | null;
}

export interface CreateAccountInput {
  id?: string;
  engine: SessionModelEngine;
  kind: AccountKind;
  label: string;
  accountKey?: string;
  accountLabel?: string;
  enabled?: boolean;
  routeKind?: CockpitEngineRouteKind;
  routeLabel?: string;
  baseUrl?: string;
  authMode?: UpstreamAuthMode;
  config?: LocalAccountConfig;
  apiKey?: string;
  secretHeaders?: Record<string, string>;
  status?: AccountStatus;
  activateIfFirst?: boolean;
}

export interface UpdateAccountPatch {
  credentialSlot?: string;
  label?: string;
  accountKey?: string | null;
  accountLabel?: string | null;
  enabled?: boolean;
  routeKind?: CockpitEngineRouteKind;
  routeLabel?: string | null;
  baseUrl?: string | null;
  authMode?: UpstreamAuthMode | null;
  config?: LocalAccountConfig | null;
  apiKey?: string | null;
  secretHeaders?: Record<string, string> | null;
  status?: AccountStatus;
  cooldownUntil?: string | null;
  cooldownReason?: string | null;
  lastError?: string | null;
  clearCooldown?: boolean;
  /** 显式将 cooling / auth_expired（及非 OAuth 的 unauthenticated）账号恢复为 ready 并清除错误与冷却 */
  recover?: boolean;
}

export interface UpsertProjectPolicyInput {
  mode: ProjectAccountPolicyMode;
  allowedAccountIds?: string[];
  blockRelays?: boolean;
}

export interface EngineAccountRegistryOptions {
  db: DatabaseSync;
  dataDir: string;
  staticAgents?: readonly AgentConfig[];
  defaultConcurrency?: number;
  localCommands?: Partial<Record<SessionModelEngine, readonly string[]>>;
  store?: Pick<TaskStore, 'recordCockpitEnginesUpdated' | 'recordCockpitAccountsUpdated'> & {
    runInTransaction?: <T>(fn: () => T) => T;
  };
  now?: () => number;
}

export interface ScanSyncEntry {
  engine: SessionModelEngine;
  installed: boolean;
  selectedPath?: string;
  version?: string;
  hostAuthDetected: 'oauth' | 'relay' | 'api-key' | 'none';
}

/**
 * 严格只读的引擎与账号注册表视图接口（编译期 CQRS 护栏）：
 * 读路径与 ViewProjector 仅能接收此接口，无法在编译期触及任何写库或广播方法。
 */
export interface EngineRegistryReader {
  readonly catalog: AgentCatalog;
  listEngines(): LocalEngineRecord[];
  hasEngine(engine: SessionModelEngine): boolean;
  getEngine(engine: SessionModelEngine): LocalEngineRecord;
  enabledEngines(): SessionModelEngine[];
  effectiveCommand(engine: SessionModelEngine): string[] | undefined;
  runtimeEngineEnv(engine: SessionModelEngine): Record<string, string> | undefined;
  listAccounts(engine?: SessionModelEngine): LocalAccountRecord[];
  getAccount(accountId: string): LocalAccountRecord | undefined;
  getActiveAccount(engine: SessionModelEngine): LocalAccountRecord | undefined;
  poolSummary(engine: SessionModelEngine): EnginePoolSummary;
  getProjectPolicy(projectId: string, engine: SessionModelEngine): ProjectAccountPolicy;
  listProjectPolicies(projectId: string): Record<string, ProjectAccountPolicy>;
}

interface RawEngineRow {
  engine: string;
  kind: string;
  protocol?: string | null;
  display_name: string;
  enabled: number;
  sort_order?: number | null;
  custom_command_json: string | null;
  custom_env_json: string | null;
  spec_json?: string | null;
  model_prefs_json?: string | null;
  active_account_id: string | null;
  rotation_enabled: number;
  rotation_strategy: string;
  rotation_preempt_percent: number | null;
  tos_acknowledged_at: string | null;
  last_detected_path: string | null;
  last_detected_version: string | null;
  last_scanned_at: string | null;
  created_at: string;
  updated_at: string;
}

interface RawAccountRow {
  credential_slot: string | null;
  id: string;
  engine: string;
  kind: string;
  label: string;
  account_key: string | null;
  account_label: string | null;
  sort_order: number;
  enabled: number;
  route_kind: string;
  route_label: string | null;
  base_url: string | null;
  auth_mode: string | null;
  config_json: string | null;
  secret_ref: string | null;
  status: string;
  cooldown_until: string | null;
  cooldown_reason: string | null;
  last_error: string | null;
  last_used_at: string | null;
  created_at: string;
  updated_at: string;
}

interface RawPolicyRow {
  project_id: string;
  engine: string;
  mode: string;
  allowed_account_ids_json: string | null;
  block_relays: number;
  updated_at: string;
}

export function isBuiltinCockpitEngine(value: string): value is SessionModelEngine {
  return value === 'claude-code' || value === 'codex' || value === 'agy';
}

export function validateSafeBaseUrl(raw: string): string {
  const trimmed = raw.trim();
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    throw new EngineAccountError(400, '上游地址格式无效，请填写完整的 http(s):// 地址');
  }
  if (!['http:', 'https:'].includes(url.protocol)) {
    throw new EngineAccountError(400, '上游地址仅支持 http 或 https 协议');
  }
  if (url.username || url.password || url.search || url.hash) {
    throw new EngineAccountError(400, '上游地址不能包含用户名、密码、查询参数或片段');
  }
  return trimmed.replace(/\/+$/, '');
}

export function validateCommandArray(raw: readonly string[]): string[] {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > 32) {
    throw new EngineAccountError(400, '自定义命令不能为空且最多 32 个参数');
  }
  const cleaned = raw.map(part => (typeof part === 'string' ? part.trim() : ''));
  if (cleaned.some(part => !part || /[\r\n\x00]/.test(part) || part.length > 1024)) {
    throw new EngineAccountError(400, '自定义命令包含无效空白或控制字符');
  }
  return cleaned;
}

function sensitiveSetting(key: string, value: string): boolean {
  // 纯 `${env:VAR}` / `${VAR}` 引用模板不含明文密钥，允许存入公开环境变量配置（启动时再从宿主环境展开）
  if (ENV_TEMPLATE_ONLY_PATTERN.test(value.trim())) return false;
  return /authorization|cookie|api[-_]?key|token|secret|password|credential|private[-_]?key|custom[-_]headers/i.test(key)
    || /:\/\/[^/\s]+@/.test(value) || /^(?:bearer|basic)\s/i.test(value);
}

export function validateModelPreferences(raw: EngineModelPreferences): EngineModelPreferences {
  const cleanId = (value: unknown): string | undefined => {
    if (typeof value !== 'string') return undefined;
    const trimmed = value.trim();
    if (!trimmed || /[\s\x00-\x1f\x7f]/.test(trimmed) || trimmed.length > 160) {
      throw new EngineAccountError(400, `模型 ID 格式无效：${String(value)}`);
    }
    return trimmed;
  };
  const cleanList = (arr: unknown, label: string): string[] | undefined => {
    if (arr === undefined) return undefined;
    if (!Array.isArray(arr) || arr.length > 200) {
      throw new EngineAccountError(400, `${label} 须为不超过 200 项的数组`);
    }
    const out: string[] = [];
    const seen = new Set<string>();
    for (const item of arr) {
      const id = cleanId(item);
      if (id && !seen.has(id)) {
        seen.add(id);
        out.push(id);
      }
    }
    return out;
  };
  const defaultModel = raw.defaultModel === undefined || raw.defaultModel === ''
    ? undefined
    : cleanId(raw.defaultModel);
  const customModels = cleanList(raw.customModels, 'customModels');
  const hiddenModels = cleanList(raw.hiddenModels, 'hiddenModels');
  const modelOrder = cleanList(raw.modelOrder, 'modelOrder');
  return {
    ...(defaultModel ? { defaultModel } : {}),
    ...(customModels?.length ? { customModels } : {}),
    ...(hiddenModels?.length ? { hiddenModels } : {}),
    ...(modelOrder?.length ? { modelOrder } : {}),
  };
}

export function validateEnvRecord(raw: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  const entries = Object.entries(raw);
  if (entries.length > 64) throw new EngineAccountError(400, '环境变量数量不能超过 64 个');
  for (const [key, value] of entries) {
    const cleanKey = key.trim();
    if (!ENV_KEY_PATTERN.test(cleanKey)) {
      throw new EngineAccountError(400, `环境变量名无效：${key}`);
    }
    if (typeof value !== 'string' || /[\r\n\x00]/.test(value) || value.length > 4096) {
      throw new EngineAccountError(400, `环境变量 ${cleanKey} 的值无效`);
    }
    if (sensitiveSetting(cleanKey, value)) throw new EngineAccountError(400, `请通过账号密钥字段设置 ${cleanKey}，不能作为公开配置保存`);
    out[cleanKey] = value;
  }
  return out;
}

export function validateHeaders(raw?: Record<string, string>, secret = false): Record<string, string> | undefined {
  if (!raw) return undefined;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw)) {
    const key = k.trim();
    if (!HEADER_NAME_PATTERN.test(key)) throw new EngineAccountError(400, `请求头名称无效：${k}`);
    if (typeof v !== 'string' || /[\r\n\x00]/.test(v) || v.length > 4096) {
      throw new EngineAccountError(400, `请求头 ${key} 的值无效`);
    }
    if (!secret && sensitiveSetting(key, v)) throw new EngineAccountError(400, `请通过 secretHeaders 设置 ${key}`);
    out[key] = v;
  }
  return Object.keys(out).length ? out : undefined;
}

function parseJson<T>(raw: string | null): T | undefined {
  if (!raw) return undefined;
  try { return JSON.parse(raw) as T; } catch { return undefined; }
}

function safeAccountIdPrefix(engine: string): string {
  return engine.replace(/[^a-z0-9_-]+/gi, '-').replace(/^-+|-+$/g, '').slice(0, 48) || 'engine';
}

export function hostDefaultAccountId(engine: SessionModelEngine): string {
  return `host-${safeAccountIdPrefix(engine)}`;
}

export class EngineAccountRegistry implements EngineRegistryReader {
  private readonly db: DatabaseSync;
  private readonly dataDir: string;
  private readonly staticAgents: readonly AgentConfig[];
  private readonly defaultConcurrency: number;
  private readonly localCommands: Partial<Record<SessionModelEngine, readonly string[]>>;
  private readonly store?: EngineAccountRegistryOptions['store'];
  private readonly now: () => number;
  private readonly listeners = new Set<(event: EngineChangeEvent) => void>();
  private txDepth = 0;
  private pendingListenerEvents: EngineChangeEvent[] = [];
  private batchEmitCollector?: {
    engineAction: CockpitEnginesEventAction;
    engines: Set<string>;
    accountAction: CockpitAccountsEventAction;
    accountEngines: Set<string>;
    accountIds: Set<string>;
  };

  readonly catalog: AgentCatalog;

  constructor(options: EngineAccountRegistryOptions) {
    this.db = options.db;
    this.dataDir = options.dataDir;
    this.staticAgents = options.staticAgents ?? [];
    this.defaultConcurrency = Math.max(1, options.defaultConcurrency ?? 6);
    this.localCommands = options.localCommands ?? {};
    this.store = options.store;
    this.now = options.now ?? (() => Date.now());
    this.catalog = new AgentCatalog({
      listCustomSpecs: () => this.listCustomSpecsFromDb(),
      getCustomSpec: engine => this.getCustomSpecFromDb(engine),
    });
    this.ensureBuiltinEngines();
    this.moveLegacyCredentials();
  }

  private listCustomSpecsFromDb(): AgentLaunchSpec[] {
    const rows = this.db.prepare('SELECT * FROM local_engines').all() as unknown as RawEngineRow[];
    const out: AgentLaunchSpec[] = [];
    for (const row of rows) {
      if (getBuiltinAgentSpec(row.engine)) continue;
      const rec = this.toEngine(row);
      out.push(buildCustomAgentSpec({
        engine: rec.engine,
        displayName: rec.displayName,
        protocol: rec.protocol,
        kind: rec.kind,
        customCommand: rec.customCommand,
        spec: rec.spec,
        sortOrder: rec.sortOrder,
      }));
    }
    return out;
  }

  private getCustomSpecFromDb(engine: EngineId): AgentLaunchSpec | undefined {
    if (getBuiltinAgentSpec(engine)) return undefined;
    const row = this.db.prepare('SELECT * FROM local_engines WHERE engine = ?').get(engine) as unknown as RawEngineRow | undefined;
    if (!row) return undefined;
    const rec = this.toEngine(row);
    return buildCustomAgentSpec({
      engine: rec.engine,
      displayName: rec.displayName,
      protocol: rec.protocol,
      kind: rec.kind,
      customCommand: rec.customCommand,
      spec: rec.spec,
      sortOrder: rec.sortOrder,
    });
  }

  /** v58 previews allowed credential headers/env in public JSON. Write the protected copy first so an interrupted upgrade can retry. */
  private moveLegacyCredentials(): void {
    const takeSecrets = (values?: Record<string, string>) => {
      const entries = Object.entries(values ?? {}).filter(([key,value]) => sensitiveSetting(key,value));
      for (const [key] of entries) delete values![key];
      return entries.length ? Object.fromEntries(entries) : undefined;
    };
    for (const row of this.db.prepare('SELECT engine,custom_env_json FROM local_engines WHERE custom_env_json IS NOT NULL').all() as unknown as RawEngineRow[]) {
      const values = parseJson<Record<string,string>>(row.custom_env_json);
      const env = takeSecrets(values);
      if (!env) continue;
      const ref = `engine:${row.engine}`;
      setAccountSecret(this.dataDir, ref, {env:{...getAccountSecret(this.dataDir,ref)?.env,...env}});
      this.db.prepare('UPDATE local_engines SET custom_env_json=? WHERE engine=?').run(JSON.stringify(values),row.engine);
    }
    for (const row of this.db.prepare('SELECT id,config_json,secret_ref FROM local_accounts WHERE config_json IS NOT NULL').all() as unknown as RawAccountRow[]) {
      const config = parseJson<LocalAccountConfig>(row.config_json);
      const headers = takeSecrets(config?.headers), env = takeSecrets(config?.extraEnv);
      if (!headers && !env) continue;
      const ref = row.secret_ref ?? accountSecretRefFor(row.id);
      const prev = getAccountSecret(this.dataDir,ref);
      setAccountSecret(this.dataDir,ref,{...prev,env:{...env,...prev?.env},headers:{...headers,...prev?.headers}});
      this.db.prepare('UPDATE local_accounts SET config_json=?,secret_ref=? WHERE id=?').run(JSON.stringify(config),ref,row.id);
    }
  }

  runtimeEngineEnv(engine: SessionModelEngine, hostEnv: NodeJS.ProcessEnv = process.env): Record<string, string> {
    const rec = this.getEngine(engine);
    const expandedCustom = resolveEnvTemplate(rec.customEnv, hostEnv);
    const expandedSpec = resolveEnvTemplate(rec.spec?.envTemplate, hostEnv);
    return { ...expandedSpec, ...expandedCustom, ...getAccountSecret(this.dataDir, `engine:${engine}`)?.env };
  }

  subscribe(listener: (event: EngineChangeEvent) => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  private inTransaction<T>(fn: () => T): T {
    if (this.txDepth > 0) {
      return fn();
    }
    this.txDepth = 1;
    let result!: T;
    let succeeded = false;
    try {
      const exec = () => {
        result = fn();
      };
      if (this.store?.runInTransaction) {
        this.store.runInTransaction(exec);
      } else {
        exec();
      }
      succeeded = true;
      return result;
    } finally {
      this.txDepth = 0;
      const queued = this.pendingListenerEvents;
      this.pendingListenerEvents = [];
      if (succeeded) {
        for (const ev of queued) {
          for (const listener of [...this.listeners]) {
            try { listener(ev); } catch { /* listener error must not break mutations */ }
          }
        }
      }
    }
  }

  private emit(event: EngineChangeEvent): void {
    if (this.txDepth > 0) {
      this.pendingListenerEvents.push(event);
    } else {
      for (const listener of [...this.listeners]) {
        try { listener(event); } catch { /* listener error must not break mutations */ }
      }
    }
    if (this.batchEmitCollector) {
      if (event.kind === 'engine' && event.engine) {
        this.batchEmitCollector.engines.add(event.engine);
      } else if (event.kind === 'account') {
        if (event.engine) this.batchEmitCollector.accountEngines.add(event.engine);
        if (event.accountId) this.batchEmitCollector.accountIds.add(event.accountId);
      }
      return;
    }
    if (event.kind === 'engine') {
      this.store?.recordCockpitEnginesUpdated(event.action as CockpitEnginesEventAction, event.engine ? [event.engine] : []);
    } else if (event.kind === 'account') {
      this.store?.recordCockpitAccountsUpdated(
        event.action as CockpitAccountsEventAction,
        event.engine ? [event.engine] : [],
        event.accountId ? [event.accountId] : [],
      );
    } else if (event.kind === 'policy') {
      this.store?.recordCockpitAccountsUpdated('policy_updated', event.engine ? [event.engine] : [], []);
    }
  }

  private nowIso(): string {
    return new Date(this.now()).toISOString();
  }

  private ensureBuiltinEngines(): void {
    const existing = new Set(
      (this.db.prepare('SELECT engine FROM local_engines').all() as Array<{ engine: string }>).map(row => row.engine),
    );
    const configuredEngines = new Set(
      this.staticAgents
        .filter(agent => isBuiltinCockpitEngine(agent.engine) && agent.capabilities.includes('develop'))
        .map(agent => agent.engine as SessionModelEngine),
    );
    const hasStaticAgents = configuredEngines.size > 0;
    const at = this.nowIso();
    const stmt = this.db.prepare(`
      INSERT OR IGNORE INTO local_engines
        (engine, kind, protocol, display_name, enabled, sort_order, rotation_enabled, rotation_strategy, created_at, updated_at)
      VALUES (?, 'native', ?, ?, ?, ?, 0, 'priority', ?, ?)
    `);
    for (const engine of BUILTIN_COCKPIT_ENGINES) {
      if (existing.has(engine)) continue;
      const spec = getBuiltinAgentSpec(engine);
      // 有历史静态配置时优先启用已配置的引擎；零配置冷启动默认先启用全部三家待首次扫描校准
      const enabled = hasStaticAgents ? (configuredEngines.has(engine) ? 1 : 0) : 1;
      stmt.run(
        engine,
        spec?.protocol ?? 'acp',
        spec?.meta.displayName ?? BUILTIN_ENGINE_META[engine]?.displayName ?? engine,
        enabled,
        spec?.defaultSortOrder ?? 100,
        at,
        at,
      );
    }
  }

  private toEngine(row: RawEngineRow): LocalEngineRecord {
    const engine = row.engine as SessionModelEngine;
    const builtinSpec = getBuiltinAgentSpec(engine);
    const customCommand = parseJson<string[]>(row.custom_command_json);
    const customEnv = parseJson<Record<string, string>>(row.custom_env_json);
    const spec = parseJson<StoredEngineSpec>(row.spec_json ?? null);
    const modelPrefs = parseJson<EngineModelPreferences>(row.model_prefs_json ?? null);
    const inferredProtocol: EngineProtocol = (
      row.protocol === 'claude-stream' || row.protocol === 'codex-rpc' || row.protocol === 'acp' || row.protocol === 'pi-rpc'
        ? row.protocol
        : builtinSpec?.protocol ?? (engine === 'claude-code' ? 'claude-stream' : engine === 'codex' ? 'codex-rpc' : 'acp')
    );
    const sortOrder = typeof row.sort_order === 'number'
      ? row.sort_order
      : builtinSpec?.defaultSortOrder ?? 100;
    return {
      engine,
      kind: row.kind as EngineKind,
      protocol: inferredProtocol,
      displayName: engine === 'agy' && row.display_name === 'agy' ? BUILTIN_ENGINE_META.agy.displayName : row.display_name,
      enabled: row.enabled === 1,
      sortOrder,
      ...(customCommand?.length ? { customCommand } : {}),
      ...(customEnv && Object.keys(customEnv).length ? { customEnv } : {}),
      ...(spec ? { spec } : {}),
      ...(modelPrefs && Object.keys(modelPrefs).length ? { modelPrefs } : {}),
      ...(row.active_account_id ? { activeAccountId: row.active_account_id } : {}),
      rotationEnabled: row.rotation_enabled === 1,
      rotationStrategy: (row.rotation_strategy === 'quota' ? 'quota' : 'priority') as RotationStrategy,
      ...(typeof row.rotation_preempt_percent === 'number' ? { rotationPreemptPercent: row.rotation_preempt_percent } : {}),
      ...(row.tos_acknowledged_at ? { tosAcknowledgedAt: row.tos_acknowledged_at } : {}),
      ...(row.last_detected_path ? { lastDetectedPath: row.last_detected_path } : {}),
      ...(row.last_detected_version ? { lastDetectedVersion: row.last_detected_version } : {}),
      ...(row.last_scanned_at ? { lastScannedAt: row.last_scanned_at } : {}),
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  private toAccount(row: RawAccountRow): LocalAccountRecord {
    const config = parseJson<LocalAccountConfig>(row.config_json);
    let status = row.status as AccountStatus;
    let cooldownUntil = row.cooldown_until ?? undefined;
    let cooldownReason = row.cooldown_reason ?? undefined;
    // 冷却时间已过时在视图层自动复位为 ready，并懒更新数据库
    if (status === 'cooling' && cooldownUntil) {
      const untilMs = Date.parse(cooldownUntil);
      if (Number.isFinite(untilMs) && untilMs <= this.now()) {
        status = 'ready';
        cooldownUntil = undefined;
        cooldownReason = undefined;
        try {
          this.db.prepare(
            "UPDATE local_accounts SET status = 'ready', cooldown_until = NULL, cooldown_reason = NULL, updated_at = ? WHERE id = ? AND status = 'cooling'",
          ).run(this.nowIso(), row.id);
        } catch { /* best-effort lazy reset */ }
      }
    }
    return {
      id: row.id,
      engine: row.engine as SessionModelEngine,
      kind: row.kind as AccountKind,
      ...(row.credential_slot ? { credentialSlot: row.credential_slot } : {}),
      label: row.label,
      ...(row.account_key ? { accountKey: row.account_key } : {}),
      ...(row.account_label ? { accountLabel: row.account_label } : {}),
      sortOrder: row.sort_order,
      enabled: row.enabled === 1,
      routeKind: row.route_kind as CockpitEngineRouteKind,
      ...(row.route_label ? { routeLabel: row.route_label } : {}),
      ...(row.base_url ? { baseUrl: row.base_url } : {}),
      ...(row.auth_mode ? { authMode: row.auth_mode as UpstreamAuthMode } : {}),
      ...(config ? { config } : {}),
      ...(row.secret_ref ? { secretRef: row.secret_ref } : {}),
      secretConfigured: hasAccountSecret(this.dataDir, row.secret_ref),
      status,
      ...(cooldownUntil ? { cooldownUntil } : {}),
      ...(cooldownReason ? { cooldownReason } : {}),
      ...(row.last_error ? { lastError: row.last_error } : {}),
      ...(row.last_used_at ? { lastUsedAt: row.last_used_at } : {}),
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  listEngines(): LocalEngineRecord[] {
    const rows = this.db.prepare('SELECT * FROM local_engines').all() as unknown as RawEngineRow[];
    return rows
      .map(row => this.toEngine(row))
      .sort((a, b) => a.sortOrder - b.sortOrder || a.engine.localeCompare(b.engine));
  }

  hasEngine(engine: string): boolean {
    const row = this.db.prepare('SELECT 1 FROM local_engines WHERE engine = ?').get(engine);
    return Boolean(row);
  }

  getEngine(engine: SessionModelEngine): LocalEngineRecord {
    const row = this.db.prepare('SELECT * FROM local_engines WHERE engine = ?').get(engine) as unknown as RawEngineRow | undefined;
    if (!row) throw new EngineAccountError(404, `未知引擎：${engine}`);
    return this.toEngine(row);
  }

  /** 按需将某个内置 Preset 引擎物化到 local_engines（已存在则直接返回） */
  ensurePresetEngine(
    engine: EngineId,
    options?: { enabled?: boolean; detectedPath?: string; detectedVersion?: string },
  ): LocalEngineRecord {
    if (this.hasEngine(engine)) return this.getEngine(engine);
    const spec = getBuiltinAgentSpec(engine);
    if (!spec) throw new EngineAccountError(404, `未知内置引擎预设：${engine}`);
    const at = this.nowIso();
    const kind: EngineKind = spec.source === 'native'
      ? 'native'
      : spec.protocol === 'pi-rpc'
        ? 'pi-rpc'
        : 'acp-preset';
    const maxSort = this.listEngines().reduce((max, item) => Math.max(max, item.sortOrder), 0);
    const sortOrder = spec.source === 'native' ? spec.defaultSortOrder : Math.max(maxSort + ORDER_STEP, spec.defaultSortOrder);
    return this.inTransaction(() => {
      this.db.prepare(`
        INSERT OR IGNORE INTO local_engines
          (engine, kind, protocol, display_name, enabled, sort_order, last_detected_path, last_detected_version, rotation_enabled, rotation_strategy, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, 'priority', ?, ?)
      `).run(
        spec.id,
        kind,
        spec.protocol,
        spec.meta.displayName,
        options?.enabled ? 1 : 0,
        sortOrder,
        options?.detectedPath ?? null,
        options?.detectedVersion ?? null,
        at,
        at,
      );
      const created = this.getEngine(spec.id);
      this.emit({ kind: 'engine', action: 'updated', engine: spec.id });
      return created;
    });
  }

  /** 注册自定义 ACP / Pi-RPC（或 ACP Registry）引擎 */
  createCustomEngine(input: CreateCustomEngineInput): LocalEngineRecord {
    const displayName = input.displayName.trim();
    if (!displayName || displayName.length > MAX_LABEL_LENGTH) {
      throw new EngineAccountError(400, '引擎名称长度须为 1 到 80 个字符');
    }
    if (input.protocol !== 'acp' && input.protocol !== 'pi-rpc') {
      throw new EngineAccountError(400, '自定义引擎仅支持 acp 或 pi-rpc 协议');
    }
    const cleanCommand = validateCommandArray(input.command);
    const cleanEnv = input.env ? validateEnvRecord(input.env) : undefined;
    const cleanModelPrefs = input.defaultModel?.trim()
      ? validateModelPreferences({ defaultModel: input.defaultModel.trim() })
      : undefined;
    let engineId = input.engine?.trim().toLowerCase() ?? '';
    if (!engineId) {
      const slug = displayName
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-+|-+$/g, '')
        .slice(0, 32) || randomUUID().slice(0, 8);
      engineId = `custom:${slug}`;
      if (this.hasEngine(engineId)) {
        engineId = `custom:${slug}-${randomUUID().slice(0, 4)}`;
      }
    }
    if (!isValidEngineId(engineId) || engineId === 'direct' || engineId === 'core') {
      throw new EngineAccountError(400, `引擎 ID 格式无效：${engineId}`);
    }
    if (getBuiltinAgentSpec(engineId)) {
      throw new EngineAccountError(409, `引擎 ID 与内置预设冲突：${engineId}`);
    }
    if (this.hasEngine(engineId)) {
      throw new EngineAccountError(409, `引擎已存在：${engineId}`);
    }
    const kind: EngineKind = input.kind ?? (input.protocol === 'pi-rpc' ? 'pi-rpc' : 'custom-acp');
    const maxSort = this.listEngines().reduce((max, item) => Math.max(max, item.sortOrder), 100);
    const at = this.nowIso();
    return this.inTransaction(() => {
      this.db.prepare(`
        INSERT INTO local_engines
          (engine, kind, protocol, display_name, enabled, sort_order, custom_command_json, custom_env_json, spec_json, model_prefs_json, rotation_enabled, rotation_strategy, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 'priority', ?, ?)
      `).run(
        engineId,
        kind,
        input.protocol,
        displayName,
        input.enabled === false ? 0 : 1,
        maxSort + ORDER_STEP,
        JSON.stringify(cleanCommand),
        cleanEnv && Object.keys(cleanEnv).length ? JSON.stringify(cleanEnv) : null,
        input.spec ? JSON.stringify(input.spec) : null,
        cleanModelPrefs && Object.keys(cleanModelPrefs).length ? JSON.stringify(cleanModelPrefs) : null,
        at,
        at,
      );
      this.ensureHostDefaultAccount(engineId, { routeKind: 'unknown', status: 'ready' });
      const created = this.getEngine(engineId);
      this.emit({ kind: 'engine', action: 'updated', engine: engineId });
      return created;
    });
  }

  /** 删除用户自定义或 Registry 引擎（内置引擎拒绝删除，仅可停用） */
  deleteCustomEngine(engine: EngineId): { deleted: true; engine: EngineId } {
    const current = this.getEngine(engine);
    if (getBuiltinAgentSpec(engine) || current.kind === 'native' || current.kind === 'builtin') {
      throw new EngineAccountError(400, '内置引擎不能删除，如需隐藏请将其停用');
    }
    return this.inTransaction(() => {
      const accounts = this.listAccounts(engine);
      for (const acct of accounts) {
        deleteAccountSecret(this.dataDir, acct.secretRef);
      }
      deleteAccountSecret(this.dataDir, `engine:${engine}`);
      this.db.prepare('DELETE FROM local_engines WHERE engine = ?').run(engine);
      this.emit({ kind: 'engine', action: 'updated', engine });
      return { deleted: true as const, engine };
    });
  }

  /** 调整已登记引擎的全局展示顺序（同步影响新建、交接与协作列表） */
  reorderEngines(engineIds: readonly EngineId[]): LocalEngineRecord[] {
    const existing = this.listEngines();
    const byId = new Map(existing.map(item => [item.engine, item]));
    const ordered: LocalEngineRecord[] = [];
    const seen = new Set<string>();
    for (const id of engineIds) {
      const found = byId.get(id);
      if (found && !seen.has(id)) {
        seen.add(id);
        ordered.push(found);
      }
    }
    for (const item of existing) {
      if (!seen.has(item.engine)) ordered.push(item);
    }
    const at = this.nowIso();
    return this.inTransaction(() => {
      const stmt = this.db.prepare('UPDATE local_engines SET sort_order = ?, updated_at = ? WHERE engine = ?');
      for (let i = 0; i < ordered.length; i++) {
        stmt.run((i + 1) * ORDER_STEP, at, ordered[i].engine);
      }
      this.emit({ kind: 'engine', action: 'updated' });
      return this.listEngines();
    });
  }

  /** 更新单引擎模型偏好（默认模型 / 隐藏模型 / 排序 / 自定义模型 ID） */
  updateModelPrefs(engine: EngineId, prefs: EngineModelPreferences | null): LocalEngineRecord {
    this.getEngine(engine);
    const validated = prefs === null ? undefined : validateModelPreferences(prefs);
    const serialized = validated && Object.keys(validated).length ? JSON.stringify(validated) : null;
    const at = this.nowIso();
    return this.inTransaction(() => {
      this.db.prepare('UPDATE local_engines SET model_prefs_json = ?, updated_at = ? WHERE engine = ?')
        .run(serialized, at, engine);
      const updated = this.getEngine(engine);
      this.emit({ kind: 'engine', action: 'updated', engine });
      return updated;
    });
  }

  enabledEngines(): SessionModelEngine[] {
    return this.listEngines().filter(item => item.enabled).map(item => item.engine);
  }

  /** 返回某引擎的有效启动命令：优先用户覆写，其次静态配置，最后探测路径 + Spec 默认参数 */
  effectiveCommand(engine: SessionModelEngine): string[] | undefined {
    const record = this.getEngine(engine);
    if (record.customCommand?.length) return [...record.customCommand];
    const fromStatic = this.localCommands[engine];
    if (fromStatic?.length) return [...fromStatic];
    if (record.lastDetectedPath) {
      const wrapper = engine === 'agy' && /magpie/i.test(record.lastDetectedPath) ? 'magpie' : undefined;
      return this.catalog.suggestedCommandFor(engine, record.lastDetectedPath, wrapper);
    }
    return undefined;
  }

  /**
   * 合成当前驾驶舱可用的 AgentConfig 列表（动态热生效）：
   * - 保留非驾驶舱静态 Agent（如 direct 引擎）不动；
   * - 对每个已启用的驾驶舱引擎（含老三家、内置 Preset 与自定义引擎），沿用静态配置或按目录档案合成标准本机 Agent。
   */
  synthesizedAgents(): AgentConfig[] {
    const registeredSet = new Set(this.listEngines().map(e => e.engine));
    const nonCockpit = this.staticAgents.filter(
      agent => (!isBuiltinCockpitEngine(agent.engine) && !registeredSet.has(agent.engine)) || !agent.capabilities.includes('develop'),
    );
    const result: AgentConfig[] = [...nonCockpit];
    for (const eng of this.listEngines()) {
      if (!eng.enabled) continue;
      const staticMatches = this.staticAgents.filter(
        agent => agent.engine === eng.engine && agent.capabilities.includes('develop'),
      );
      if (staticMatches.length > 0) {
        result.push(...staticMatches);
      } else {
        const spec = this.catalog.get(eng.engine);
        const meta = BUILTIN_ENGINE_META[eng.engine];
        result.push({
          id: meta?.agentId ?? spec?.defaultAgentId ?? `local-${eng.engine.replace(/[^a-z0-9-]+/gi, '-')}`,
          role: meta?.defaultRole ?? spec?.meta.shortName ?? eng.displayName,
          capabilities: ['develop'],
          engine: eng.engine,
          permissionMode: 'auto',
          provider: NATIVE_ENGINE_PROVIDER[eng.engine] ?? 'openai',
          model: eng.modelPrefs?.defaultModel ?? 'default',
          ...(eng.modelPrefs?.customModels?.length ? { models: eng.modelPrefs.customModels } : {}),
          skills: [],
          maxConcurrency: this.defaultConcurrency,
        });
      }
    }
    return result;
  }

  /** 仅返回驾驶舱可展示和新建会话的本机开发 Agent 列表（严格限于 local_engines 已启用的引擎，避免静态工厂 Docker Agent 误入） */
  cockpitAgents(): AgentConfig[] {
    const enabledEngines = new Set(this.listEngines().filter(e => e.enabled).map(e => e.engine));
    return this.synthesizedAgents().filter(
      agent => enabledEngines.has(agent.engine) && agent.engine !== 'direct' && agent.engine !== 'core' && agent.capabilities.includes('develop'),
    );
  }

  updateEngine(engine: SessionModelEngine, patch: UpdateEnginePatch): LocalEngineRecord {
    const current = this.getEngine(engine);
    const nextEnabled = patch.enabled ?? current.enabled;
    const nextDisplayName = patch.displayName !== undefined ? patch.displayName.trim() : current.displayName;
    if (!nextDisplayName || nextDisplayName.length > MAX_LABEL_LENGTH) {
      throw new EngineAccountError(400, '引擎名称长度须为 1 到 80 个字符');
    }
    const nextCommand = patch.customCommand === undefined
      ? current.customCommand
      : patch.customCommand === null
        ? undefined
        : validateCommandArray(patch.customCommand);
    const nextEnv = patch.customEnv === undefined
      ? current.customEnv
      : patch.customEnv === null
        ? undefined
        : validateEnvRecord(patch.customEnv);

    const nextRotationEnabled = patch.rotationEnabled ?? current.rotationEnabled;
    let nextTosAck = current.tosAcknowledgedAt;
    if (nextRotationEnabled && !current.tosAcknowledgedAt) {
      if (!patch.acknowledgeTos) {
        throw new EngineAccountError(400, '开启自动轮换前请先确认厂商使用条款（ToS）风险提示');
      }
      nextTosAck = this.nowIso();
    } else if (patch.acknowledgeTos && !nextTosAck) {
      nextTosAck = this.nowIso();
    }

    const nextStrategy: RotationStrategy = patch.rotationStrategy ?? current.rotationStrategy;
    if (nextStrategy !== 'priority' && nextStrategy !== 'quota') {
      throw new EngineAccountError(400, '不支持的轮换策略，仅支持 priority 或 quota');
    }
    let nextPreempt = current.rotationPreemptPercent;
    if (patch.rotationPreemptPercent !== undefined) {
      if (patch.rotationPreemptPercent === null) {
        nextPreempt = undefined;
      } else {
        if (!Number.isInteger(patch.rotationPreemptPercent) || patch.rotationPreemptPercent < 50 || patch.rotationPreemptPercent > 99) {
          throw new EngineAccountError(400, '预切阈值须为 50 到 99 之间的整数百分比');
        }
        nextPreempt = patch.rotationPreemptPercent;
      }
    }

    const at = this.nowIso();
    return this.inTransaction(() => {
      this.db.prepare(`
        UPDATE local_engines
        SET display_name = ?, enabled = ?, custom_command_json = ?, custom_env_json = ?,
            rotation_enabled = ?, rotation_strategy = ?, rotation_preempt_percent = ?,
            tos_acknowledged_at = ?, updated_at = ?
        WHERE engine = ?
      `).run(
        nextDisplayName,
        nextEnabled ? 1 : 0,
        nextCommand ? JSON.stringify(nextCommand) : null,
        nextEnv && Object.keys(nextEnv).length ? JSON.stringify(nextEnv) : null,
        nextRotationEnabled ? 1 : 0,
        nextStrategy,
        nextPreempt ?? null,
        nextTosAck ?? null,
        at,
        engine,
      );
      const updated = this.getEngine(engine);
      this.emit({ kind: 'engine', action: 'updated', engine });
      return updated;
    });
  }

  /**
   * 记录一次 Preflight CLI 扫描结果（语义级幂等脏检查）：
   * - 冷启动无历史记录时可按是否安装自动更新 enabled；
   * - 若已记录过首次扫描且 enabled / lastDetectedPath / lastDetectedVersion 均无实质变化，
   *   严格零写入、不刷新 updated_at、不广播 SSE 事件。
   */
  recordScanResult(
    engine: SessionModelEngine,
    info: {
      installed: boolean;
      selectedPath?: string;
      version?: string;
      autoToggleIfUnconfigured?: boolean;
    },
  ): LocalEngineRecord {
    const current = this.getEngine(engine);
    const shouldAutoToggle = Boolean(
      info.autoToggleIfUnconfigured
      && !current.lastScannedAt
      && !current.customCommand?.length
      && this.listAccounts(engine).length === 0,
    );
    const nextEnabled = shouldAutoToggle ? info.installed : current.enabled;
    const nextPath = info.selectedPath ?? undefined;
    const nextVersion = info.version ?? undefined;
    const unchanged = Boolean(current.lastScannedAt)
      && nextEnabled === current.enabled
      && nextPath === current.lastDetectedPath
      && nextVersion === current.lastDetectedVersion;
    if (unchanged) {
      return current;
    }
    const at = this.nowIso();
    return this.inTransaction(() => {
      this.db.prepare(`
        UPDATE local_engines
        SET enabled = ?, last_detected_path = ?, last_detected_version = ?, last_scanned_at = ?, updated_at = ?
        WHERE engine = ?
      `).run(
        nextEnabled ? 1 : 0,
        nextPath ?? null,
        nextVersion ?? null,
        at,
        at,
        engine,
      );
      const updated = this.getEngine(engine);
      this.emit({ kind: 'engine', action: 'scanned', engine });
      return updated;
    });
  }

  /**
   * 原子批量同步一批 Preflight CLI 扫描结果：
   * - 在单个 SQLite 事务内完成全部引擎与宿主默认账号的脏检查写入；
   * - 合并广播至多 1 条 `cockpit.engines.updated` 与至多 1 条 `cockpit.accounts.updated`；
   * - 若本轮无任何语义变化，严格零写入、零事件。
   */
  syncScanResults(
    entries: readonly ScanSyncEntry[],
    options: { autoToggleIfUnconfigured?: boolean } = {},
  ): { changedEngines: SessionModelEngine[]; changedAccountIds: string[] } {
    if (!entries.length) return { changedEngines: [], changedAccountIds: [] };
    return this.inTransaction(() => {
      const collector = {
        engineAction: 'scanned' as CockpitEnginesEventAction,
        engines: new Set<string>(),
        accountAction: 'updated' as CockpitAccountsEventAction,
        accountEngines: new Set<string>(),
        accountIds: new Set<string>(),
      };
      const prevCollector = this.batchEmitCollector;
      this.batchEmitCollector = collector;
      try {
        for (const entry of entries) {
          if (!this.hasEngine(entry.engine)) {
            if (getBuiltinAgentSpec(entry.engine)) {
              this.ensurePresetEngine(entry.engine, {
                enabled: false,
                detectedPath: entry.selectedPath,
                detectedVersion: entry.version,
              });
            } else {
              continue;
            }
          }
          this.recordScanResult(entry.engine, {
            installed: entry.installed,
            selectedPath: entry.selectedPath,
            version: entry.version,
            autoToggleIfUnconfigured: options.autoToggleIfUnconfigured,
          });
          if (entry.installed || entry.hostAuthDetected !== 'none') {
            const routeKind = entry.hostAuthDetected === 'relay'
              ? 'relay'
              : entry.hostAuthDetected === 'api-key'
                ? 'api-key'
                : entry.hostAuthDetected === 'oauth'
                  ? 'official'
                  : 'unknown';
            const status = entry.hostAuthDetected === 'none' ? 'unauthenticated' : 'ready';
            this.ensureHostDefaultAccount(entry.engine, { routeKind, status });
          }
        }
      } finally {
        this.batchEmitCollector = prevCollector;
      }

      const changedEngines = [...collector.engines];
      const changedAccountIds = [...collector.accountIds];
      const changedAccountEngines = [...collector.accountEngines];
      if (prevCollector) {
        for (const eng of changedEngines) prevCollector.engines.add(eng);
        for (const eng of changedAccountEngines) prevCollector.accountEngines.add(eng);
        for (const id of changedAccountIds) prevCollector.accountIds.add(id);
      } else {
        if (changedEngines.length > 0) {
          this.store?.recordCockpitEnginesUpdated('scanned', changedEngines);
        }
        if (changedAccountIds.length > 0) {
          this.store?.recordCockpitAccountsUpdated('updated', changedAccountEngines, changedAccountIds);
        }
      }
      return { changedEngines, changedAccountIds };
    });
  }

  // ── 账号池管理 ──────────────────────────────────────────────────────────────

  listAccounts(engine?: SessionModelEngine): LocalAccountRecord[] {
    const rows = engine
      ? (this.db.prepare('SELECT * FROM local_accounts WHERE engine = ? ORDER BY sort_order ASC, created_at ASC, id ASC').all(engine) as unknown as RawAccountRow[])
      : (this.db.prepare('SELECT * FROM local_accounts ORDER BY engine ASC, sort_order ASC, created_at ASC, id ASC').all() as unknown as RawAccountRow[]);
    return rows.map(row => this.toAccount(row));
  }

  getAccount(accountId: string): LocalAccountRecord | undefined {
    const row = this.db.prepare('SELECT * FROM local_accounts WHERE id = ?').get(accountId) as unknown as RawAccountRow | undefined;
    return row ? this.toAccount(row) : undefined;
  }

  requireAccount(accountId: string): LocalAccountRecord {
    const found = this.getAccount(accountId);
    if (!found) throw new EngineAccountError(404, `找不到账号：${accountId}`);
    return found;
  }

  findAccountByKey(engine: SessionModelEngine, accountKey: string, excludeKind?: AccountKind): LocalAccountRecord | undefined {
    const accounts = this.listAccounts(engine);
    return accounts.find(acct => acct.accountKey === accountKey && (!excludeKind || acct.kind !== excludeKind));
  }

  getActiveAccount(engine: SessionModelEngine): LocalAccountRecord | undefined {
    const eng = this.getEngine(engine);
    const accounts = this.listAccounts(engine);
    if (eng.activeAccountId) {
      const matched = accounts.find(a => a.id === eng.activeAccountId && a.enabled);
      if (matched) return matched;
    }
    return accounts.find(a => a.enabled && a.status === 'ready') ?? accounts.find(a => a.enabled) ?? accounts[0];
  }

  poolSummary(engine: SessionModelEngine): EnginePoolSummary {
    const eng = this.getEngine(engine);
    const accounts = this.listAccounts(engine);
    const enabled = accounts.filter(a => a.enabled);
    return {
      total: accounts.length,
      enabled: enabled.length,
      ready: enabled.filter(a => a.status === 'ready').length,
      cooling: enabled.filter(a => a.status === 'cooling').length,
      authExpired: enabled.filter(a => a.status === 'auth_expired').length,
      unauthenticated: enabled.filter(a => a.status === 'unauthenticated').length,
      rotationEnabled: eng.rotationEnabled,
      rotationStrategy: eng.rotationStrategy,
      ...(eng.rotationPreemptPercent !== undefined ? { rotationPreemptPercent: eng.rotationPreemptPercent } : {}),
    };
  }

  /** 为宿主本机默认 CLI 建立或同步默认账号条目（零重新登录开箱即用；语义无变更时不写库不发事件，且绝不覆盖运行态 cooling/auth_expired） */
  ensureHostDefaultAccount(
    engine: SessionModelEngine,
    info?: {
      accountKey?: string;
      accountLabel?: string;
      routeKind?: CockpitEngineRouteKind;
      routeLabel?: string;
      status?: AccountStatus;
    },
  ): LocalAccountRecord {
    const id = hostDefaultAccountId(engine);
    const existing = this.getAccount(id);
    if (existing) {
      if (!info) return existing;
      const runtimeOwnedStatus = existing.status === 'cooling' || existing.status === 'auth_expired';
      const allowStatusUpdate = info.status !== undefined && !runtimeOwnedStatus;
      const nextAccountKey = info.accountKey !== undefined ? info.accountKey : existing.accountKey;
      const nextAccountLabel = info.accountLabel !== undefined ? info.accountLabel : existing.accountLabel;
      const nextRouteKind = info.routeKind !== undefined ? info.routeKind : existing.routeKind;
      const nextRouteLabel = info.routeLabel !== undefined ? info.routeLabel : existing.routeLabel;
      const nextStatus = allowStatusUpdate ? info.status! : existing.status;
      if (
        nextAccountKey === existing.accountKey
        && nextAccountLabel === existing.accountLabel
        && nextRouteKind === existing.routeKind
        && nextRouteLabel === existing.routeLabel
        && nextStatus === existing.status
      ) {
        return existing;
      }
      return this.updateAccount(id, {
        ...(info.accountKey !== undefined ? { accountKey: info.accountKey } : {}),
        ...(info.accountLabel !== undefined ? { accountLabel: info.accountLabel } : {}),
        ...(info.routeKind !== undefined ? { routeKind: info.routeKind } : {}),
        ...(info.routeLabel !== undefined ? { routeLabel: info.routeLabel } : {}),
        ...(allowStatusUpdate ? { status: info.status } : {}),
      });
    }
    return this.createAccount({
      id,
      engine,
      kind: 'host_default',
      label: '本机默认',
      ...(info?.accountKey ? { accountKey: info.accountKey } : {}),
      ...(info?.accountLabel ? { accountLabel: info.accountLabel } : {}),
      routeKind: info?.routeKind ?? 'unknown',
      ...(info?.routeLabel ? { routeLabel: info.routeLabel } : {}),
      status: info?.status ?? 'ready',
      activateIfFirst: true,
    });
  }

  createAccount(input: CreateAccountInput): LocalAccountRecord {
    this.getEngine(input.engine);
    const label = input.label.trim();
    if (!label || label.length > MAX_LABEL_LENGTH) {
      throw new EngineAccountError(400, '账号名称长度须为 1 到 80 个字符');
    }
    const id = input.id?.trim() || `${safeAccountIdPrefix(input.engine)}-${randomUUID().slice(0, 8)}`;
    if (!/^[a-z0-9][a-z0-9_-]{0,63}$/i.test(id)) {
      throw new EngineAccountError(400, '账号 ID 格式无效');
    }
    if (this.getAccount(id)) {
      throw new EngineAccountError(409, `账号 ID 已存在：${id}`);
    }
    const baseUrl = input.baseUrl?.trim() ? validateSafeBaseUrl(input.baseUrl) : undefined;
    if (input.kind === 'relay' && !baseUrl) {
      throw new EngineAccountError(400, '中转通道必须填写有效的上游地址');
    }
    const validateOptionalEnvKey = (raw?: string, field = '环境变量名'): string | undefined => {
      if (!raw?.trim()) return undefined;
      const key = raw.trim();
      if (!ENV_KEY_PATTERN.test(key)) throw new EngineAccountError(400, `${field}无效：${raw}`);
      return key;
    };
    const cleanApiKeyEnvVar = validateOptionalEnvKey(input.config?.apiKeyEnvVar, 'API Key 环境变量名');
    const cleanBaseUrlEnvVar = validateOptionalEnvKey(input.config?.baseUrlEnvVar, 'BaseURL 环境变量名');
    const cleanHeaders = validateHeaders(input.config?.headers);
    const cleanConfig: LocalAccountConfig | undefined = input.config
      ? {
        ...(input.config.models?.length ? { models: [...new Set(input.config.models.map(m => m.trim()).filter(Boolean))] } : {}),
        ...(input.config.defaultModel?.trim() ? { defaultModel: input.config.defaultModel.trim() } : {}),
        ...(input.config.modelProvider?.trim() ? { modelProvider: input.config.modelProvider.trim() } : {}),
        ...(cleanHeaders ? { headers: cleanHeaders } : {}),
        ...(input.config.extraEnv ? { extraEnv: validateEnvRecord(input.config.extraEnv) } : {}),
        ...(cleanApiKeyEnvVar ? { apiKeyEnvVar: cleanApiKeyEnvVar } : {}),
        ...(cleanBaseUrlEnvVar ? { baseUrlEnvVar: cleanBaseUrlEnvVar } : {}),
      }
      : undefined;

    let secretRef: string | undefined;
    const secretEntry: AccountSecretEntry = {};
    if (input.apiKey !== undefined && input.apiKey.trim()) {
      secretEntry.apiKey = validateSecretValue(input.apiKey, 'API Key');
    }
    if (input.secretHeaders) {
      const validated = validateHeaders(input.secretHeaders, true);
      if (validated) secretEntry.headers = validated;
    }
    if (secretEntry.apiKey || secretEntry.headers) {
      secretRef = accountSecretRefFor(id);
      setAccountSecret(this.dataDir, secretRef, secretEntry);
    }

    const existing = this.listAccounts(input.engine);
    // 默认排序：官方号在前，中转/API Key 排在末尾作为兜底
    let sortOrder: number;
    if (existing.length === 0) {
      sortOrder = 0;
    } else if (input.kind === 'host_default') {
      sortOrder = Math.min(...existing.map(a => a.sortOrder)) - ORDER_STEP;
    } else if (input.kind === 'oauth') {
      const lastOfficial = [...existing].filter(a => a.kind === 'host_default' || a.kind === 'oauth').at(-1);
      sortOrder = lastOfficial ? lastOfficial.sortOrder + 5 : 0;
    } else {
      sortOrder = Math.max(...existing.map(a => a.sortOrder)) + ORDER_STEP;
    }

    const routeKind: CockpitEngineRouteKind = input.routeKind
      ?? (input.kind === 'relay' ? 'relay' : input.kind === 'api_key' ? 'api-key' : input.kind === 'oauth' ? 'official' : 'unknown');
    const routeLabel = input.routeLabel?.trim()
      || (input.kind === 'relay' && baseUrl ? `中转 · ${new URL(baseUrl).host}` : input.kind === 'api_key' ? 'API Key' : undefined);
    const status: AccountStatus = input.status ?? (input.kind === 'oauth' && !input.accountKey ? 'unauthenticated' : 'ready');
    const at = this.nowIso();

    try {
      return this.inTransaction(() => {
        this.db.prepare(`
          INSERT INTO local_accounts
            (id, engine, kind, label, account_key, account_label, sort_order, enabled, route_kind, route_label,
             base_url, auth_mode, config_json, secret_ref, status, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(
          id,
          input.engine,
          input.kind,
          label,
          input.accountKey ?? null,
          input.accountLabel ?? null,
          sortOrder,
          input.enabled === false ? 0 : 1,
          routeKind,
          routeLabel ?? null,
          baseUrl ?? null,
          input.authMode ?? null,
          cleanConfig && Object.keys(cleanConfig).length ? JSON.stringify(cleanConfig) : null,
          secretRef ?? null,
          status,
          at,
          at,
        );
        this.normalizeAccountOrder(input.engine);
        const eng = this.getEngine(input.engine);
        if ((input.activateIfFirst ?? true) && !eng.activeAccountId && status === 'ready' && input.enabled !== false) {
          this.db.prepare('UPDATE local_engines SET active_account_id = ?, updated_at = ? WHERE engine = ?').run(id, at, input.engine);
        }
        const created = this.requireAccount(id);
        this.emit({ kind: 'account', action: 'added', engine: input.engine, accountId: id });
        return created;
      });
    } catch (error) {
      if (secretRef) deleteAccountSecret(this.dataDir, secretRef);
      throw error;
    }
  }

  updateAccount(accountId: string, patch: UpdateAccountPatch): LocalAccountRecord {
    const current = this.requireAccount(accountId);
    const nextLabel = patch.label !== undefined ? patch.label.trim() : current.label;
    if (!nextLabel || nextLabel.length > MAX_LABEL_LENGTH) {
      throw new EngineAccountError(400, '账号名称长度须为 1 到 80 个字符');
    }
    const nextBaseUrl = patch.baseUrl === undefined
      ? current.baseUrl
      : patch.baseUrl === null || !patch.baseUrl.trim()
        ? undefined
        : validateSafeBaseUrl(patch.baseUrl);
    if (current.kind === 'relay' && !nextBaseUrl) {
      throw new EngineAccountError(400, '中转通道必须保留有效的上游地址');
    }
    const nextAuthMode = patch.authMode === undefined ? current.authMode : (patch.authMode ?? undefined);
    const nextConfig = patch.config === undefined
      ? current.config
      : patch.config === null
        ? undefined
        : {
          ...(patch.config.models?.length ? { models: [...new Set(patch.config.models.map(m => m.trim()).filter(Boolean))] } : {}),
          ...(patch.config.defaultModel?.trim() ? { defaultModel: patch.config.defaultModel.trim() } : {}),
          ...(patch.config.modelProvider?.trim() ? { modelProvider: patch.config.modelProvider.trim() } : {}),
          ...(validateHeaders(patch.config.headers) ? { headers: validateHeaders(patch.config.headers) } : {}),
          ...(patch.config.extraEnv ? { extraEnv: validateEnvRecord(patch.config.extraEnv) } : {}),
          ...(patch.config.apiKeyEnvVar?.trim()
            ? (() => {
              const k = patch.config!.apiKeyEnvVar!.trim();
              if (!ENV_KEY_PATTERN.test(k)) throw new EngineAccountError(400, `API Key 环境变量名无效：${k}`);
              return { apiKeyEnvVar: k };
            })()
            : {}),
          ...(patch.config.baseUrlEnvVar?.trim()
            ? (() => {
              const k = patch.config!.baseUrlEnvVar!.trim();
              if (!ENV_KEY_PATTERN.test(k)) throw new EngineAccountError(400, `BaseURL 环境变量名无效：${k}`);
              return { baseUrlEnvVar: k };
            })()
            : {}),
        };

    let nextSecretRef = current.secretRef;
    if (patch.apiKey !== undefined || patch.secretHeaders !== undefined) {
      const ref = nextSecretRef ?? accountSecretRefFor(current.id);
      const existingSecret = getAccountSecret(this.dataDir, ref) ?? {};
      const nextEntry: AccountSecretEntry = { ...existingSecret };
      if (patch.apiKey === null) delete nextEntry.apiKey;
      else if (patch.apiKey !== undefined && patch.apiKey.trim()) nextEntry.apiKey = validateSecretValue(patch.apiKey, 'API Key');
      if (patch.secretHeaders === null) delete nextEntry.headers;
      else if (patch.secretHeaders !== undefined) {
        const cleaned = validateHeaders(patch.secretHeaders, true);
        if (cleaned) nextEntry.headers = cleaned;
        else delete nextEntry.headers;
      }
      if (nextEntry.apiKey || nextEntry.headers || nextEntry.env) {
        setAccountSecret(this.dataDir, ref, nextEntry);
        nextSecretRef = ref;
      } else {
        deleteAccountSecret(this.dataDir, ref);
        nextSecretRef = undefined;
      }
    }

    const nextEnabled = patch.enabled ?? current.enabled;
    const nextAccountKey = patch.accountKey === undefined ? current.accountKey : (patch.accountKey ?? undefined);
    const nextAccountLabel = patch.accountLabel === undefined ? current.accountLabel : (patch.accountLabel ?? undefined);
    const nextRouteKind = patch.routeKind ?? current.routeKind;
    const nextRouteLabel = patch.routeLabel === undefined ? current.routeLabel : (patch.routeLabel ?? undefined);

    let nextStatus = patch.status ?? current.status;
    let nextCooldownUntil = patch.cooldownUntil === undefined ? current.cooldownUntil : (patch.cooldownUntil ?? undefined);
    let nextCooldownReason = patch.cooldownReason === undefined ? current.cooldownReason : (patch.cooldownReason ? redactSessionSecrets(patch.cooldownReason) : undefined);
    let nextLastError = patch.lastError === undefined ? current.lastError : (patch.lastError ? redactSessionSecrets(patch.lastError) : undefined);

    const credentialsUpdated = (current.kind === 'relay' || current.kind === 'api_key')
      && (patch.apiKey !== undefined || patch.baseUrl !== undefined || patch.secretHeaders !== undefined);

    if (patch.recover) {
      if (nextStatus === 'cooling' || nextStatus === 'auth_expired' || (nextStatus === 'unauthenticated' && current.kind !== 'oauth')) {
        nextStatus = 'ready';
      }
      nextCooldownUntil = undefined;
      nextCooldownReason = undefined;
      nextLastError = undefined;
    } else if (patch.clearCooldown) {
      if (nextStatus === 'cooling') nextStatus = 'ready';
      nextCooldownUntil = undefined;
      nextCooldownReason = undefined;
      nextLastError = undefined;
    } else if (credentialsUpdated && (nextStatus === 'cooling' || nextStatus === 'auth_expired')) {
      nextStatus = 'ready';
      nextCooldownUntil = undefined;
      nextCooldownReason = undefined;
      nextLastError = undefined;
    } else if (nextStatus === 'ready') {
      nextCooldownUntil = undefined;
      nextCooldownReason = undefined;
    }

    const at = this.nowIso();
    return this.inTransaction(() => {
      this.db.prepare(`
        UPDATE local_accounts
        SET credential_slot = ?, label = ?, account_key = ?, account_label = ?, enabled = ?, route_kind = ?, route_label = ?,
            base_url = ?, auth_mode = ?, config_json = ?, secret_ref = ?, status = ?,
            cooldown_until = ?, cooldown_reason = ?, last_error = ?, updated_at = ?
        WHERE id = ?
      `).run(
        patch.credentialSlot ?? current.credentialSlot ?? null,
        nextLabel,
        nextAccountKey ?? null,
        nextAccountLabel ?? null,
        nextEnabled ? 1 : 0,
        nextRouteKind,
        nextRouteLabel ?? null,
        nextBaseUrl ?? null,
        nextAuthMode ?? null,
        nextConfig && Object.keys(nextConfig).length ? JSON.stringify(nextConfig) : null,
        nextSecretRef ?? null,
        nextStatus,
        nextCooldownUntil ?? null,
        nextCooldownReason ?? null,
        nextLastError ?? null,
        at,
        accountId,
      );

      // 若停用了当前激活主号，自动将引擎 active_account_id 顺延至下一个启用账号
      if (!nextEnabled) {
        const eng = this.getEngine(current.engine);
        if (eng.activeAccountId === accountId) {
          const fallback = this.listAccounts(current.engine).find(a => a.enabled && a.id !== accountId && a.status === 'ready')
            ?? this.listAccounts(current.engine).find(a => a.enabled && a.id !== accountId);
          this.db.prepare('UPDATE local_engines SET active_account_id = ?, updated_at = ? WHERE engine = ?')
            .run(fallback?.id ?? null, at, current.engine);
        }
      }

      const updated = this.requireAccount(accountId);
      this.emit({ kind: 'account', action: 'updated', engine: current.engine, accountId });
      return updated;
    });
  }

  deleteAccount(accountId: string): { deleted: true; engine: SessionModelEngine; nextActiveAccountId?: string } {
    const current = this.requireAccount(accountId);
    if (current.kind === 'host_default') {
      throw new EngineAccountError(400, '本机默认账号不能删除，如需停止使用请将其停用');
    }
    const policies = this.db.prepare("SELECT * FROM local_project_account_policies WHERE engine = ? AND mode != 'inherit'").all(current.engine) as unknown as RawPolicyRow[];
    const dependent = policies.find(row => parseJson<string[]>(row.allowed_account_ids_json)?.includes(accountId));
    if (dependent) throw new EngineAccountError(409, `项目 ${dependent.project_id} 仍在使用此账号策略，请先更改项目允许的账号`);
    const at = this.nowIso();
    return this.inTransaction(() => {
      this.db.prepare('DELETE FROM local_accounts WHERE id = ?').run(accountId);
      // 清理未锁定会话上残留的已删除账号引用，避免唤醒时误触发「锁定的账号不可用」
      this.db.prepare('UPDATE work_items SET account_id = NULL WHERE account_id = ? AND account_pinned = 0').run(accountId);
      deleteAccountSecret(this.dataDir, current.secretRef);

      const eng = this.getEngine(current.engine);
      let nextActiveAccountId = eng.activeAccountId;
      if (eng.activeAccountId === accountId) {
        const fallback = this.listAccounts(current.engine).find(a => a.enabled && a.status === 'ready')
          ?? this.listAccounts(current.engine).find(a => a.enabled);
        nextActiveAccountId = fallback?.id;
        this.db.prepare('UPDATE local_engines SET active_account_id = ?, updated_at = ? WHERE engine = ?')
          .run(nextActiveAccountId ?? null, at, current.engine);
      }
      this.normalizeAccountOrder(current.engine);
      this.emit({ kind: 'account', action: 'removed', engine: current.engine, accountId });
      return { deleted: true as const, engine: current.engine, ...(nextActiveAccountId ? { nextActiveAccountId } : {}) };
    });
  }

  reorderAccounts(engine: SessionModelEngine, accountIds: readonly string[]): LocalAccountRecord[] {
    this.getEngine(engine);
    const existing = this.listAccounts(engine);
    const byId = new Map(existing.map(a => [a.id, a]));
    const ordered: LocalAccountRecord[] = [];
    const seen = new Set<string>();
    for (const id of accountIds) {
      const found = byId.get(id);
      if (found && !seen.has(id)) {
        seen.add(id);
        ordered.push(found);
      }
    }
    for (const acct of existing) {
      if (!seen.has(acct.id)) ordered.push(acct);
    }
    const at = this.nowIso();
    return this.inTransaction(() => {
      const stmt = this.db.prepare('UPDATE local_accounts SET sort_order = ?, updated_at = ? WHERE id = ?');
      for (let i = 0; i < ordered.length; i++) {
        stmt.run(i * ORDER_STEP, at, ordered[i].id);
      }
      this.emit({ kind: 'account', action: 'reordered', engine });
      return this.listAccounts(engine);
    });
  }

  private normalizeAccountOrder(engine: SessionModelEngine): void {
    const accounts = this.listAccounts(engine);
    const stmt = this.db.prepare('UPDATE local_accounts SET sort_order = ? WHERE id = ?');
    for (let i = 0; i < accounts.length; i++) {
      const desired = i * ORDER_STEP;
      if (accounts[i].sortOrder !== desired) stmt.run(desired, accounts[i].id);
    }
  }

  activateAccount(engine: SessionModelEngine, accountId: string): { engine: LocalEngineRecord; account: LocalAccountRecord } {
    this.getEngine(engine);
    const acct = this.requireAccount(accountId);
    if (acct.engine !== engine) {
      throw new EngineAccountError(400, `账号 ${accountId} 不属于引擎 ${engine}`);
    }
    if (!acct.enabled || acct.status !== 'ready') throw new EngineAccountError(409, `账号「${acct.label}」尚未就绪，不能设为当前账号`);
    const at = this.nowIso();
    return this.inTransaction(() => {
      this.db.prepare('UPDATE local_engines SET active_account_id = ?, updated_at = ? WHERE engine = ?')
        .run(accountId, at, engine);
      // 手动设置全局主号取代临时会话选择，显式锁定的会话保留原账号。
      this.db.prepare('UPDATE work_items SET account_id=NULL WHERE account_pinned=0 AND account_id IN (SELECT id FROM local_accounts WHERE engine=?)').run(engine);
      this.emit({ kind: 'account', action: 'activated', engine, accountId });
      return { engine: this.getEngine(engine), account: this.requireAccount(accountId) };
    });
  }

  markAccountCooling(accountId: string, untilIso: string, reason: string): LocalAccountRecord {
    const acct = this.requireAccount(accountId);
    const at = this.nowIso();
    const safeReason = redactSessionSecrets(reason);
    return this.inTransaction(() => {
      this.db.prepare(`
        UPDATE local_accounts
        SET status = 'cooling', cooldown_until = ?, cooldown_reason = ?, last_error = ?, updated_at = ?
        WHERE id = ?
      `).run(untilIso, safeReason, safeReason, at, accountId);
      this.emit({ kind: 'account', action: 'cooling', engine: acct.engine, accountId });
      return this.requireAccount(accountId);
    });
  }

  markAccountAuthExpired(accountId: string, reason: string): LocalAccountRecord {
    const acct = this.requireAccount(accountId);
    const at = this.nowIso();
    const safeReason = redactSessionSecrets(reason);
    return this.inTransaction(() => {
      this.db.prepare(`
        UPDATE local_accounts
        SET status = 'auth_expired', cooldown_until = NULL, cooldown_reason = NULL, last_error = ?, updated_at = ?
        WHERE id = ?
      `).run(safeReason, at, accountId);
      this.emit({ kind: 'account', action: 'auth_expired', engine: acct.engine, accountId });
      return this.requireAccount(accountId);
    });
  }

  /** 将账号恢复为就绪态并清除冷却与上次错误（已就绪且无残余错误时为幂等空操作） */
  markAccountReady(accountId: string): LocalAccountRecord | undefined {
    const acct = this.getAccount(accountId);
    if (!acct) return undefined;
    if (acct.status === 'ready' && !acct.cooldownUntil && !acct.cooldownReason && !acct.lastError) {
      return acct;
    }
    const at = this.nowIso();
    return this.inTransaction(() => {
      this.db.prepare(`
        UPDATE local_accounts
        SET status = 'ready', cooldown_until = NULL, cooldown_reason = NULL, last_error = NULL, updated_at = ?
        WHERE id = ?
      `).run(at, accountId);
      this.emit({ kind: 'account', action: 'updated', engine: acct.engine, accountId });
      return this.requireAccount(accountId);
    });
  }

  markAccountUsed(accountId: string): void {
    const at = this.nowIso();
    this.db.prepare('UPDATE local_accounts SET last_used_at = ?, updated_at = ? WHERE id = ?').run(at, at, accountId);
  }

  /** 读取账号的敏感密钥（仅限核心内部执行器与探测子进程使用，严禁外泄） */
  readAccountSecret(accountId: string): AccountSecretEntry | undefined {
    const acct = this.getAccount(accountId);
    return acct?.secretRef ? getAccountSecret(this.dataDir, acct.secretRef) : undefined;
  }

  // ── 项目级账号策略 ──────────────────────────────────────────────────────────

  getProjectPolicy(projectId: string, engine: SessionModelEngine): ProjectAccountPolicy {
    const row = this.db.prepare(
      'SELECT * FROM local_project_account_policies WHERE project_id = ? AND engine = ?',
    ).get(projectId, engine) as unknown as RawPolicyRow | undefined;
    if (!row) {
      return {
        projectId,
        engine,
        mode: 'inherit',
        allowedAccountIds: [],
        blockRelays: false,
        updatedAt: '',
      };
    }
    return {
      projectId: row.project_id,
      engine: row.engine as SessionModelEngine,
      mode: row.mode as ProjectAccountPolicyMode,
      allowedAccountIds: parseJson<string[]>(row.allowed_account_ids_json) ?? [],
      blockRelays: row.block_relays === 1,
      updatedAt: row.updated_at,
    };
  }

  listProjectPolicies(projectId: string, preloadedEngines?: readonly LocalEngineRecord[]): Record<string, ProjectAccountPolicy> {
    const rows = this.db.prepare(
      'SELECT * FROM local_project_account_policies WHERE project_id = ?',
    ).all(projectId) as unknown as RawPolicyRow[];
    const byEngine = new Map<string, ProjectAccountPolicy>();
    for (const row of rows) {
      byEngine.set(row.engine, {
        projectId: row.project_id,
        engine: row.engine as SessionModelEngine,
        mode: row.mode as ProjectAccountPolicyMode,
        allowedAccountIds: parseJson<string[]>(row.allowed_account_ids_json) ?? [],
        blockRelays: row.block_relays === 1,
        updatedAt: row.updated_at,
      });
    }
    const out: Record<string, ProjectAccountPolicy> = {};
    const engineIds = preloadedEngines ? preloadedEngines.map(e => e.engine) : this.listEngines().map(e => e.engine);
    for (const engine of new Set([...BUILTIN_COCKPIT_ENGINES, ...engineIds])) {
      out[engine] = byEngine.get(engine) ?? {
        projectId,
        engine,
        mode: 'inherit',
        allowedAccountIds: [],
        blockRelays: false,
        updatedAt: '',
      };
    }
    return out;
  }

  validateProjectPolicy(engine: SessionModelEngine, input: UpsertProjectPolicyInput) {
    this.getEngine(engine);
    const mode = input.mode;
    if (!['inherit', 'pin', 'allowlist'].includes(mode)) {
      throw new EngineAccountError(400, `无效的项目账号策略模式：${mode}`);
    }
    const allowedIds = [...new Set((input.allowedAccountIds ?? []).map(id => id.trim()).filter(Boolean))];
    for (const id of allowedIds) {
      const acct = this.getAccount(id);
      if (!acct || acct.engine !== engine) {
        throw new EngineAccountError(400, `项目策略引用了不存在或不属于 ${engine} 的账号：${id}`);
      }
    }
    if (mode === 'pin' && allowedIds.length !== 1) {
      throw new EngineAccountError(400, '锁定单账号模式必须且只能指定 1 个账号');
    }
    if (mode === 'allowlist' && allowedIds.length === 0) {
      throw new EngineAccountError(400, '白名单模式至少需要选择 1 个允许的账号');
    }
    return { mode, allowedIds, blockRelays: Boolean(input.blockRelays) };
  }

  setProjectPolicy(projectId: string, engine: SessionModelEngine, input: UpsertProjectPolicyInput): ProjectAccountPolicy {
    const { mode, allowedIds, blockRelays } = this.validateProjectPolicy(engine, input);
    const at = this.nowIso();
    return this.inTransaction(() => {
      if (mode === 'inherit' && !blockRelays) {
        this.db.prepare('DELETE FROM local_project_account_policies WHERE project_id = ? AND engine = ?')
          .run(projectId, engine);
      } else {
        this.db.prepare(`
          INSERT INTO local_project_account_policies (project_id, engine, mode, allowed_account_ids_json, block_relays, updated_at)
          VALUES (?, ?, ?, ?, ?, ?)
          ON CONFLICT(project_id, engine) DO UPDATE SET
            mode = excluded.mode,
            allowed_account_ids_json = excluded.allowed_account_ids_json,
            block_relays = excluded.block_relays,
            updated_at = excluded.updated_at
        `).run(projectId, engine, mode, allowedIds.length ? JSON.stringify(allowedIds) : null, blockRelays ? 1 : 0, at);
      }
      this.emit({ kind: 'policy', action: 'updated', engine, projectId });
      return this.getProjectPolicy(projectId, engine);
    });
  }
}

export function extractLocalCommandsFromConfig(config: Pick<TaskCenterConfig, 'explicitCliCommands'>): Partial<Record<SessionModelEngine, readonly string[]>> {
  return config.explicitCliCommands ?? {};
}
