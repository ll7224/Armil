/**
 * 共享无工具纯文字推理执行器（供管家 StewardReasoner 与协作大脑 Dream Mode 共用）。
 *
 * 安全红线：
 * 1. 只放行具备「机械零工具隔离」能力的引擎（当前为 `claude-code`）：
 *    - 官方直连 `api_key`：直连 `https://api.anthropic.com/v1/messages`（协议层无工具、禁重定向、单 text 块校验）；
 *    - 本机订阅 `oauth` / `host_default`：在独立 `0700` 空临时目录启动本机 `claude` CLI，
 *      固定附加 `--tools "" --strict-mcp-config --safe-mode --disable-slash-commands --no-chrome --permission-prompts none --no-session-persistence`，
 *      正文仅走 stdin，并在收到 `system/init` 首帧时机械断言 `tools: []`、`mcp_servers: []`、`skills: []`、`slash_commands: []`、
 *      仅内置插件且无任何 `tool_use` / 多轮 / 子代理 / 联网工具调用；任何违规立即 `SIGKILL` 整个进程组并 fail-closed。
 * 2. 严禁抽取或透传 OAuth Token；复用 `prepareAccountEnvironment` 隔离凭据，绝不把未满足机械零工具隔离的引擎（Codex / AGY / Relay）降级为带工具执行会话。
 * 3. `binding` 同意指纹：API Key 沿用 HMAC-SHA256；订阅账号绑定稳定账号身份、凭据槽、模型与二进制真实路径（不哈希运行期会刷新的短期 OAuth 令牌，防误判撤销）。
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { createHash, createHmac } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { delimiter, isAbsolute, join } from 'node:path';
import type { AccountPoolSelector } from './account-pool.js';
import { isRelayAccount } from './account-pool.js';
import { applyAccountEnvironment, prepareAccountEnvironment } from './account-isolation.js';
import type { Route } from './collaboration-v3.js';
import type { ReflectorInvokeResult } from './collab-dream-runner.js';
import type {
  AccountKind,
  EngineAccountRegistry,
  LocalAccountRecord,
  LocalEngineRecord,
} from './engine-account-registry.js';
import { buildHostSearchDirs, buildRuntimeEnvForBinary } from './probe-env.js';
import type { LocalModelCatalog } from './session-model.js';

export const ANTHROPIC_OFFICIAL_ORIGIN = 'https://api.anthropic.com';
export const TOOLLESS_SUPPORTED_ENGINES = ['claude-code'] as const;
export const OFFICIAL_API_MODEL_RE = /^claude-[a-z0-9.-]{1,100}$/;
export const SUBSCRIPTION_MODEL_RE = /^(?:default|sonnet|opus|haiku|claude-[a-z0-9.-]{1,100})$/;
export const SAFE_EFFORT_RE = /^(?:low|medium|high|xhigh|max)$/;

const DEFAULT_SUBSCRIPTION_MODELS = ['default', 'sonnet', 'haiku', 'opus'] as const;
const MAX_STDERR_BYTES = 64 * 1024;
const KILL_GRACE_MS = 500;

const STRIP_CLI_ENV_KEYS = [
  'CLAUDECODE',
  'CLAUDE_CODE_ENTRYPOINT',
  'ANTHROPIC_BASE_URL',
  'CLAUDE_CODE_BASE_URL',
  'ANTHROPIC_CUSTOM_HEADERS',
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_AUTH_TOKEN',
  'CLAUDE_CODE_USE_BEDROCK',
  'CLAUDE_CODE_USE_VERTEX',
  'CLAUDE_CODE_USE_FOUNDRY',
  'AWS_BEARER_TOKEN_BEDROCK',
  'NODE_OPTIONS',
  'LD_PRELOAD',
  'DYLD_INSERT_LIBRARIES',
  'DYLD_LIBRARY_PATH',
] as const;

export type ToollessRouteKind = 'official_api' | 'subscription_cli';

export type ToollessErrorCode =
  | 'isolation_violation'
  | 'auth_failed'
  | 'rate_limited'
  | 'bad_output'
  | 'transport'
  | 'unsupported';

export interface ToollessPoolFault {
  raw: string;
  kind: 'auth' | 'quota';
  summary: string;
}

/** 明确的模型/隔离拒绝错误（区别于传输中断或用户取消）。 */
export class ToollessReplyError extends Error {
  constructor(
    message: string,
    readonly code: ToollessErrorCode = 'bad_output',
    readonly poolFault?: ToollessPoolFault,
  ) {
    super(message);
    this.name = 'ToollessReplyError';
  }
}

export interface ToollessAccountChoice {
  id: string;
  engine: string;
  label: string;
  routeKind: ToollessRouteKind;
  accountKind: AccountKind;
  accountLabel?: string;
  models: string[];
}

export interface ToollessUnsupportedAccount {
  id: string;
  engine: string;
  label: string;
  reason: string;
}

export interface ToollessInvokeInput {
  systemPrompt: string;
  userPrompt: string;
  model?: string;
  effort?: string;
  maxTokens?: number;
  maxPromptChars?: number;
  maxResponseBytes?: number;
  timeoutMs?: number;
  signal?: AbortSignal;
  /** 延迟将限流/认证故障回写到账号池（由调用方在落库 `unavailable` 后调用 `applyPoolFault` 避免同步触发 `revoked`）。 */
  deferPoolFault?: boolean;
}

export interface ToollessInvokeOutput {
  text: string;
  inputTokens?: number;
  outputTokens?: number;
  model?: string;
  routeKind: ToollessRouteKind;
  verifiedToolless: true;
}

export interface ToollessPreparedRoute {
  accountId: string;
  engine: string;
  routeKind: ToollessRouteKind;
  model: string;
  binding: string;
  invoke(input: Omit<ToollessInvokeInput, 'model'> & { model?: string }): Promise<ToollessInvokeOutput>;
}

export interface ToollessTextRunnerOptions {
  registry: Pick<
    EngineAccountRegistry,
    'hasEngine' | 'getEngine' | 'listAccounts' | 'readAccountSecret'
  > & Partial<Pick<EngineAccountRegistry, 'listEngines' | 'getAccount' | 'effectiveCommand' | 'subscribe'>>;
  pool: Pick<AccountPoolSelector, 'pickAccount'> & Partial<Pick<AccountPoolSelector, 'recordRuntimeFailure'>>;
  dataDir?: string;
  modelCatalog?: Pick<LocalModelCatalog, 'catalogForAgent'> & Partial<Pick<LocalModelCatalog, 'accountCatalog'>>;
  send?: typeof fetch;
  hostEnv?: NodeJS.ProcessEnv;
  /** 仅限受控测试与探针注入假 `claude` CLI 命令，生产路径留空自动解析本机二进制。 */
  claudeCommandOverride?: readonly string[];
  allowSubscriptionCli?: boolean;
  recordAccountFailure?: boolean;
}

function isNonOfficialBaseUrl(raw: unknown): boolean {
  if (typeof raw !== 'string') return false;
  const trimmed = raw.trim();
  if (!trimmed) return false;
  try {
    const parsed = new URL(trimmed);
    return parsed.origin !== ANTHROPIC_OFFICIAL_ORIGIN;
  } catch {
    return true;
  }
}

function isHostClaudeEnvClean(hostEnv: NodeJS.ProcessEnv): boolean {
  if (isNonOfficialBaseUrl(hostEnv.ANTHROPIC_BASE_URL) || isNonOfficialBaseUrl(hostEnv.CLAUDE_CODE_BASE_URL)) {
    return false;
  }
  if (hostEnv.CLAUDE_CODE_USE_BEDROCK || hostEnv.CLAUDE_CODE_USE_VERTEX || hostEnv.CLAUDE_CODE_USE_FOUNDRY) {
    return false;
  }
  if (hostEnv.ANTHROPIC_API_KEY?.trim() || hostEnv.ANTHROPIC_AUTH_TOKEN?.trim() || hostEnv.ANTHROPIC_CUSTOM_HEADERS?.trim()) {
    return false;
  }
  const home = hostEnv.HOME || homedir();
  const dir = hostEnv.CLAUDE_CONFIG_DIR || join(home, '.claude');
  const settingsPath = join(dir, 'settings.json');
  try {
    if (existsSync(settingsPath)) {
      const parsed = JSON.parse(readFileSync(settingsPath, 'utf8')) as {
        apiKeyHelper?: unknown;
        apiBaseUrl?: unknown;
        env?: Record<string, unknown>;
      };
      if (parsed?.apiKeyHelper) return false;
      if (isNonOfficialBaseUrl(parsed?.apiBaseUrl)) return false;
      const envObj = parsed?.env;
      if (envObj && typeof envObj === 'object') {
        if (isNonOfficialBaseUrl(envObj.ANTHROPIC_BASE_URL) || isNonOfficialBaseUrl(envObj.CLAUDE_CODE_BASE_URL)) {
          return false;
        }
        if (
          envObj.ANTHROPIC_API_KEY
          || envObj.ANTHROPIC_AUTH_TOKEN
          || envObj.ANTHROPIC_CUSTOM_HEADERS
          || envObj.CLAUDE_CODE_USE_BEDROCK
          || envObj.CLAUDE_CODE_USE_VERTEX
          || envObj.CLAUDE_CODE_USE_FOUNDRY
        ) {
          return false;
        }
      }
    }
  } catch {
    return false;
  }
  return true;
}

function resolveExecutablePath(bin: string, env: NodeJS.ProcessEnv): string | undefined {
  if (!bin.trim()) return undefined;
  if (isAbsolute(bin)) {
    try {
      const real = realpathSync(bin);
      return statSync(real).isFile() ? real : undefined;
    } catch {
      return undefined;
    }
  }
  const dirs = buildHostSearchDirs(env, { includeExecDir: false, includeSystemFallback: true });
  const extCandidates = process.platform === 'win32' ? ['', '.exe', '.cmd'] : [''];
  for (const dir of dirs) {
    for (const ext of extCandidates) {
      const candidate = join(dir, `${bin}${ext}`);
      try {
        const real = realpathSync(candidate);
        if (statSync(real).isFile()) return real;
      } catch { /* continue */ }
    }
  }
  return undefined;
}

function killProcessGroup(child: ChildProcess, signal: NodeJS.Signals): void {
  if (!child.pid) return;
  if (process.platform !== 'win32') {
    try {
      process.kill(-child.pid, signal);
      return;
    } catch { /* fallback to single pid */ }
  }
  try {
    child.kill(signal);
  } catch { /* ignore already exited */ }
}

function normalizeUsageTokens(usage: unknown): { inputTokens?: number; outputTokens?: number } {
  if (!usage || typeof usage !== 'object') return {};
  const u = usage as Record<string, unknown>;
  const inFields = [u.input_tokens, u.cache_creation_input_tokens, u.cache_read_input_tokens]
    .filter((v): v is number => typeof v === 'number' && Number.isFinite(v) && v >= 0);
  const inputTokens = inFields.length > 0 ? inFields.reduce((sum, n) => sum + n, 0) : undefined;
  const outputTokens = typeof u.output_tokens === 'number' && Number.isFinite(u.output_tokens) && u.output_tokens >= 0
    ? u.output_tokens
    : undefined;
  return {
    ...(inputTokens !== undefined ? { inputTokens } : {}),
    ...(outputTokens !== undefined ? { outputTokens } : {}),
  };
}

function looksLikeAuthFailure(text: string): boolean {
  return /not logged in|please run \/login|authentication_failed|no_credential|invalid api key|unauthorized|oauth.*expired/i.test(text);
}

function looksLikeRateLimit(text: string): boolean {
  return /rate[ _-]?limit|overloaded|quota|too many requests|429|resets? in/i.test(text);
}

export function isCleanOfficialApiAccount(account: LocalAccountRecord): boolean {
  return account.enabled
    && account.engine === 'claude-code'
    && account.kind === 'api_key'
    && account.status === 'ready'
    && account.secretConfigured
    && (!account.baseUrl || account.baseUrl === ANTHROPIC_OFFICIAL_ORIGIN)
    && ['api-key', 'official'].includes(account.routeKind)
    && (!account.authMode || account.authMode === 'x-api-key')
    && !account.config?.modelProvider
    && !account.config?.apiKeyEnvVar
    && !account.config?.baseUrlEnvVar
    && !Object.keys(account.config?.headers ?? {}).length
    && !Object.keys(account.config?.extraEnv ?? {}).length;
}

export function isCleanSubscriptionCliAccount(
  account: LocalAccountRecord,
  engineRecord: Pick<LocalEngineRecord, 'enabled' | 'customEnv' | 'customCommand'>,
  hostEnv: NodeJS.ProcessEnv,
  hasOverrideCommand = false,
): boolean {
  if (!engineRecord.enabled) return false;
  if (!account.enabled || account.engine !== 'claude-code' || account.status !== 'ready') return false;
  if (account.kind !== 'oauth' && account.kind !== 'host_default') return false;
  if (isRelayAccount(account) || account.routeKind === 'relay') return false;
  if (account.kind === 'host_default' && account.routeKind === 'api-key') return false;
  if (account.baseUrl) return false;
  if (account.config?.modelProvider || account.config?.apiKeyEnvVar || account.config?.baseUrlEnvVar) return false;
  if (Object.keys(account.config?.headers ?? {}).length || Object.keys(account.config?.extraEnv ?? {}).length) return false;
  if (!hasOverrideCommand) {
    if (Object.keys(engineRecord.customEnv ?? {}).length > 0) return false;
    if (engineRecord.customCommand && engineRecord.customCommand.length > 1) return false;
  }
  if (account.kind === 'host_default' && !hasOverrideCommand && !isHostClaudeEnvClean(hostEnv)) {
    return false;
  }
  return true;
}

export function validateToollessModelForKind(model: string, routeKind: ToollessRouteKind): boolean {
  if (!model || model.startsWith('-')) return false;
  return routeKind === 'official_api'
    ? OFFICIAL_API_MODEL_RE.test(model)
    : SUBSCRIPTION_MODEL_RE.test(model);
}

export class ToollessTextRunner {
  private readonly send: typeof fetch;
  private readonly hostEnv: NodeJS.ProcessEnv;
  private readonly allowSubscriptionCli: boolean;
  private readonly recordAccountFailure: boolean;

  constructor(private readonly opts: ToollessTextRunnerOptions) {
    this.send = opts.send ?? fetch;
    this.hostEnv = opts.hostEnv ?? process.env;
    this.allowSubscriptionCli = opts.allowSubscriptionCli ?? true;
    this.recordAccountFailure = opts.recordAccountFailure ?? true;
  }

  subscribe(check: () => void): () => void {
    if (!this.opts.registry.subscribe) return () => {};
    return this.opts.registry.subscribe(event => {
      if (!event.engine || event.engine === 'claude-code') check();
    });
  }

  supportsEngine(engine: string): boolean {
    return engine === 'claude-code';
  }

  supportedEngines(): readonly string[] {
    return TOOLLESS_SUPPORTED_ENGINES;
  }

  private getClaudeEngine(): LocalEngineRecord | undefined {
    if (!this.opts.registry.hasEngine('claude-code')) return undefined;
    try {
      const eng = this.opts.registry.getEngine('claude-code');
      return eng.enabled ? eng : undefined;
    } catch {
      return undefined;
    }
  }

  applyPoolFault(accountId: string, fault?: ToollessPoolFault): void {
    if (!this.recordAccountFailure || !fault) return;
    try {
      this.opts.pool.recordRuntimeFailure?.('claude-code', accountId, fault.raw, {
        kind: fault.kind,
        summary: fault.summary,
      });
    } catch { /* never break error path */ }
  }

  private resolveClaudeCommand(engineRecord: LocalEngineRecord): { command: string[]; fingerprint: string } | undefined {
    if (this.opts.claudeCommandOverride?.length) {
      return {
        command: [...this.opts.claudeCommandOverride],
        fingerprint: this.opts.claudeCommandOverride.join('\0'),
      };
    }
    const configured = engineRecord.customCommand?.length
      ? [...engineRecord.customCommand]
      : this.opts.registry.effectiveCommand?.('claude-code');
    if (configured && configured.length > 1) return undefined;
    const rawBin = configured?.[0] || engineRecord.lastDetectedPath || 'claude';
    const resolved = resolveExecutablePath(rawBin, this.hostEnv);
    if (!resolved) return undefined;
    return { command: [resolved], fingerprint: resolved };
  }

  private modelsForAccount(account: LocalAccountRecord, routeKind: ToollessRouteKind): string[] {
    const out = new Set<string>();
    const addIfValid = (m: unknown) => {
      if (typeof m === 'string' && validateToollessModelForKind(m.trim(), routeKind)) {
        out.add(m.trim());
      }
    };
    if (routeKind === 'subscription_cli') {
      for (const m of DEFAULT_SUBSCRIPTION_MODELS) out.add(m);
    }
    addIfValid(account.config?.defaultModel);
    for (const m of account.config?.models ?? []) addIfValid(m);
    try {
      const acctEntry = this.opts.modelCatalog?.accountCatalog?.('claude-code', account.id);
      for (const opt of acctEntry?.options ?? []) addIfValid(opt.value);
      const catalog = this.opts.modelCatalog?.catalogForAgent({ engine: 'claude-code', model: account.config?.defaultModel ?? 'default' });
      for (const opt of catalog?.options ?? []) addIfValid(opt.value);
    } catch { /* ignore catalog absence */ }
    return [...out];
  }

  private classifyAccount(account: LocalAccountRecord, claudeEngine?: LocalEngineRecord):
    | { ok: true; routeKind: ToollessRouteKind }
    | { ok: false; reason: string } {
    if (!account.enabled) return { ok: false, reason: '账号已停用' };
    if (account.engine !== 'claude-code') {
      return { ok: false, reason: `${account.engine} 暂不支持机械零工具隔离` };
    }
    if (!claudeEngine) return { ok: false, reason: 'Claude Code 引擎未启用' };
    if (account.status !== 'ready') {
      return {
        ok: false,
        reason: account.status === 'cooling' ? '账号冷却中' : account.status === 'auth_expired' ? '账号登录已过期' : '账号尚未登录就绪',
      };
    }
    if (isCleanOfficialApiAccount(account)) {
      return { ok: true, routeKind: 'official_api' };
    }
    if (this.allowSubscriptionCli && (account.kind === 'oauth' || account.kind === 'host_default')) {
      if (account.kind === 'oauth' && !this.opts.dataDir) {
        return { ok: false, reason: '缺少账号隔离目录，拒绝回退至宿主凭据' };
      }
      if (!isCleanSubscriptionCliAccount(account, claudeEngine, this.hostEnv, Boolean(this.opts.claudeCommandOverride?.length))) {
        return { ok: false, reason: '仅支持无中转/无自定义环境变量的官方本机订阅' };
      }
      if (!this.resolveClaudeCommand(claudeEngine)) {
        return { ok: false, reason: '未检测到可用的本机 claude 可执行文件' };
      }
      return { ok: true, routeKind: 'subscription_cli' };
    }
    return { ok: false, reason: '中转或自定义环境账号不支持无工具直连' };
  }

  listChoices(): { choices: ToollessAccountChoice[]; unsupported: ToollessUnsupportedAccount[] } {
    const claudeEngine = this.getClaudeEngine();
    const allAccounts = this.opts.registry.listAccounts();
    const choices: ToollessAccountChoice[] = [];
    const unsupported: ToollessUnsupportedAccount[] = [];
    const seenUnsupportedEngines = new Set<string>();

    for (const account of allAccounts) {
      if (!account.enabled) continue;
      if (account.engine !== 'claude-code') {
        if (!seenUnsupportedEngines.has(account.engine)) {
          seenUnsupportedEngines.add(account.engine);
          const engLabel = account.engine === 'codex' ? 'Codex' : account.engine === 'agy' ? 'Antigravity' : account.engine;
          unsupported.push({
            id: account.id,
            engine: account.engine,
            label: engLabel,
            reason: '暂不支持机械零工具隔离，未纳入无工具外发路线',
          });
        }
        continue;
      }
      const verdict = this.classifyAccount(account, claudeEngine);
      if (verdict.ok) {
        const suffix = verdict.routeKind === 'subscription_cli' ? '（本机订阅 · 无工具）' : '（官方 API Key）';
        const baseLabel = account.label || (account.kind === 'host_default' ? '本机默认 Claude' : account.id);
        choices.push({
          id: account.id,
          engine: account.engine,
          label: `${baseLabel}${suffix}`,
          routeKind: verdict.routeKind,
          accountKind: account.kind,
          ...(account.accountLabel ? { accountLabel: account.accountLabel } : {}),
          models: this.modelsForAccount(account, verdict.routeKind),
        });
      } else {
        unsupported.push({
          id: account.id,
          engine: account.engine,
          label: account.label || account.id,
          reason: verdict.reason,
        });
      }
    }

    return { choices, unsupported };
  }

  private findAccount(accountId: string): LocalAccountRecord | undefined {
    if (typeof this.opts.registry.getAccount === 'function') {
      return this.opts.registry.getAccount(accountId);
    }
    return this.opts.registry.listAccounts('claude-code').find(a => a.id === accountId);
  }

  prepareAccount(params: {
    accountId: string;
    model: string;
    projectIds?: readonly string[];
    requireOfficialApiOnly?: boolean;
  }): ToollessPreparedRoute | undefined {
    const claudeEngine = this.getClaudeEngine();
    if (!claudeEngine) return undefined;
    const account = this.findAccount(params.accountId);
    if (!account) return undefined;
    const verdict = this.classifyAccount(account, claudeEngine);
    if (!verdict.ok) return undefined;
    if (params.requireOfficialApiOnly && verdict.routeKind !== 'official_api') return undefined;

    const model = params.model.trim();
    if (!validateToollessModelForKind(model, verdict.routeKind)) return undefined;

    const allowedModels = this.modelsForAccount(account, verdict.routeKind);
    if (verdict.routeKind === 'official_api') {
      const configuredModels = [...new Set([account.config?.defaultModel, ...(account.config?.models ?? [])].filter((s): s is string => !!s && OFFICIAL_API_MODEL_RE.test(s)))];
      if (configuredModels.length && !configuredModels.includes(model)) return undefined;
    } else if (allowedModels.length && !SUBSCRIPTION_MODEL_RE.test(model)) {
      return undefined;
    }

    const projectIds = params.projectIds ?? [];
    for (const projectId of projectIds) {
      const picked = this.opts.pool.pickAccount({
        projectId,
        engine: 'claude-code',
        sessionAccountId: account.id,
        sessionAccountPinned: true,
        modelHint: model,
      });
      if (picked.kind !== 'picked' || picked.account.id !== account.id) return undefined;
      const recheck = this.classifyAccount(picked.account, claudeEngine);
      if (!recheck.ok || recheck.routeKind !== verdict.routeKind) return undefined;
    }

    if (verdict.routeKind === 'official_api') {
      let secret;
      try { secret = this.opts.registry.readAccountSecret(account.id); }
      catch { return undefined; }
      const key = secret?.apiKey;
      if (!key || Object.keys(secret?.env ?? {}).length || Object.keys(secret?.headers ?? {}).length) {
        return undefined;
      }
      const binding = createHmac('sha256', key)
        .update(JSON.stringify([ANTHROPIC_OFFICIAL_ORIGIN, account.id, model]))
        .digest('hex');
      return {
        accountId: account.id,
        engine: 'claude-code',
        routeKind: 'official_api',
        model,
        binding,
        invoke: input => this.invokeOfficialApi({
          apiKey: key,
          model: input.model ?? model,
          systemPrompt: input.systemPrompt,
          userPrompt: input.userPrompt,
          maxTokens: input.maxTokens ?? 1200,
          maxPromptChars: input.maxPromptChars ?? 6000,
          maxResponseBytes: input.maxResponseBytes ?? 65536,
          signal: input.signal,
        }),
      };
    }

    // subscription_cli: verify no hidden secret env/header injection
    let secret;
    try { secret = this.opts.registry.readAccountSecret(account.id); }
    catch { secret = undefined; }
    if (secret?.apiKey || Object.keys(secret?.env ?? {}).length || Object.keys(secret?.headers ?? {}).length) {
      return undefined;
    }
    const resolvedCmd = this.resolveClaudeCommand(claudeEngine);
    if (!resolvedCmd) return undefined;

    // 绑定稳定账号身份、凭据槽、模型与可执行文件真实路径（不哈希运行期会刷新的短期 OAuth token，防运行中刷新误判 revoked）。
    const binding = createHash('sha256').update(JSON.stringify([
      'subscription_cli',
      account.engine,
      account.id,
      account.kind,
      account.accountKey ?? '',
      account.credentialSlot ?? '',
      account.routeKind,
      model,
      resolvedCmd.fingerprint,
    ])).digest('hex');

    return {
      accountId: account.id,
      engine: 'claude-code',
      routeKind: 'subscription_cli',
      model,
      binding,
      invoke: input => this.invokeSubscriptionCli({
        account,
        claudeCommand: resolvedCmd.command,
        model: input.model ?? model,
        effort: input.effort,
        systemPrompt: input.systemPrompt,
        userPrompt: input.userPrompt,
        maxPromptChars: input.maxPromptChars ?? 6000,
        maxResponseBytes: input.maxResponseBytes ?? 512 * 1024,
        timeoutMs: input.timeoutMs ?? 90_000,
        signal: input.signal,
        deferPoolFault: input.deferPoolFault,
      }),
    };
  }

  /** 判断 Dream 候选 Route 是否可由当前无工具推理器安全执行（同时核查账号池状态与模型格式）。 */
  private resolveDreamPreparedRoute(route: Route, projectId?: string): ToollessPreparedRoute | undefined {
    if (!this.supportsEngine(route.engine)) return undefined;
    const claudeEngine = this.getClaudeEngine();
    if (!claudeEngine) return undefined;

    const picked = this.opts.pool.pickAccount({
      engine: 'claude-code',
      ...(projectId ? { projectId } : {}),
      ...(route.accountId ? { sessionAccountId: route.accountId, sessionAccountPinned: true } : {}),
      modelHint: route.model,
    });
    if (picked.kind !== 'picked') return undefined;
    const account = picked.account;
    const verdict = this.classifyAccount(account, claudeEngine);
    if (!verdict.ok) return undefined;

    let effectiveModel = (route.model || 'default').trim();
    if (verdict.routeKind === 'official_api' && !OFFICIAL_API_MODEL_RE.test(effectiveModel)) {
      const fallback = account.config?.defaultModel?.trim();
      if (fallback && OFFICIAL_API_MODEL_RE.test(fallback)) {
        effectiveModel = fallback;
      } else {
        return undefined;
      }
    }
    if (!validateToollessModelForKind(effectiveModel, verdict.routeKind)) return undefined;
    if (route.effort && !SAFE_EFFORT_RE.test(route.effort.trim().toLowerCase())) return undefined;

    return this.prepareAccount({
      accountId: account.id,
      model: effectiveModel,
      ...(projectId ? { projectIds: [projectId] } : {}),
    });
  }

  supportsDreamRoute(route: Route, projectId?: string): boolean {
    return Boolean(this.resolveDreamPreparedRoute(route, projectId));
  }

  /** 是否至少配置了一个启用中的受支持引擎账号（含暂时冷却中，避免冷却期锁死 Dream 切换控件）。 */
  hasConfiguredSupportedAccount(): boolean {
    const claudeEngine = this.getClaudeEngine();
    if (!claudeEngine) return false;
    return this.opts.registry.listAccounts('claude-code').some(a =>
      a.enabled && (a.kind === 'api_key' || (this.allowSubscriptionCli && (a.kind === 'oauth' || a.kind === 'host_default'))),
    );
  }

  hasAvailableDreamRoute(routes: readonly Route[], projectId?: string): boolean {
    return routes.some(r => !r.unavailable && this.supportsDreamRoute(r, projectId));
  }

  async invokeForDream(
    prompt: string,
    route: Route,
    opts?: { signal?: AbortSignal; projectId?: string; timeoutMs?: number },
  ): Promise<ReflectorInvokeResult> {
    const prepared = this.resolveDreamPreparedRoute(route, opts?.projectId);
    if (!prepared) {
      throw new ToollessReplyError('当前所选反思路线不满足机械无工具隔离或账号不可用', 'unsupported');
    }
    const effort = route.effort?.trim().toLowerCase();
    const res = await prepared.invoke({
      systemPrompt: '你是 Armil 本机协作大脑的离线反思蒸馏器（Dream Mode）。你没有任何工具、无法访问工作区或网络。请严格按用户消息中的要求输出单个合法 JSON 对象，禁止输出额外说明或代码块之外的文本。',
      userPrompt: prompt,
      ...(effort && SAFE_EFFORT_RE.test(effort) ? { effort } : {}),
      maxTokens: 2048,
      maxPromptChars: 120_000,
      maxResponseBytes: 512 * 1024,
      timeoutMs: opts?.timeoutMs ?? 90_000,
      signal: opts?.signal,
    });
    return {
      text: res.text,
      ...(res.inputTokens !== undefined ? { inputTokens: res.inputTokens } : {}),
      ...(res.outputTokens !== undefined ? { outputTokens: res.outputTokens } : {}),
    };
  }

  private async invokeOfficialApi(params: {
    apiKey: string;
    model: string;
    systemPrompt: string;
    userPrompt: string;
    maxTokens: number;
    maxPromptChars: number;
    maxResponseBytes: number;
    signal?: AbortSignal;
  }): Promise<ToollessInvokeOutput> {
    if (!params.userPrompt.trim() || params.userPrompt.length > params.maxPromptChars) {
      throw new Error('消息长度超限');
    }
    const response = await this.send(`${ANTHROPIC_OFFICIAL_ORIGIN}/v1/messages`, {
      method: 'POST',
      redirect: 'error',
      signal: params.signal,
      headers: {
        'content-type': 'application/json',
        'x-api-key': params.apiKey,
        'anthropic-version': '2023-06-01',
      },
      body: JSON.stringify({
        model: params.model,
        max_tokens: params.maxTokens,
        system: params.systemPrompt,
        messages: [{ role: 'user', content: params.userPrompt }],
      }),
    });
    if (!response.ok || !response.body) {
      throw new ToollessReplyError('模型不可用', response.status === 401 ? 'auth_failed' : response.status === 429 ? 'rate_limited' : 'bad_output');
    }
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let bytes = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > params.maxResponseBytes) {
        await reader.cancel();
        throw new ToollessReplyError('回复过长', 'bad_output');
      }
      chunks.push(value);
    }
    try {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
        stop_reason?: unknown;
        content?: unknown;
        usage?: unknown;
        model?: unknown;
      };
      if (
        body?.stop_reason === 'end_turn'
        && Array.isArray(body.content)
        && body.content.length === 1
        && body.content[0]?.type === 'text'
        && typeof body.content[0].text === 'string'
      ) {
        const usage = normalizeUsageTokens(body.usage);
        return {
          text: body.content[0].text.trim(),
          ...usage,
          ...(typeof body.model === 'string' ? { model: body.model } : {}),
          routeKind: 'official_api',
          verifiedToolless: true,
        };
      }
    } catch {
      /* Do not include any upstream body in the error. */
    }
    throw new ToollessReplyError('无有效文字回复', 'bad_output');
  }

  private async invokeSubscriptionCli(params: {
    account: LocalAccountRecord;
    claudeCommand: readonly string[];
    model: string;
    effort?: string;
    systemPrompt: string;
    userPrompt: string;
    maxPromptChars: number;
    maxResponseBytes: number;
    timeoutMs: number;
    signal?: AbortSignal;
    deferPoolFault?: boolean;
  }): Promise<ToollessInvokeOutput> {
    if (!params.userPrompt.trim() || params.userPrompt.length > params.maxPromptChars) {
      throw new Error('消息长度超限');
    }
    if (params.signal?.aborted) {
      throw new Error('请求已中止');
    }
    if (!validateToollessModelForKind(params.model, 'subscription_cli')) {
      throw new ToollessReplyError('无效的模型名称', 'unsupported');
    }
    if (params.effort && !SAFE_EFFORT_RE.test(params.effort)) {
      throw new ToollessReplyError('无效的推理强度', 'unsupported');
    }

    if (params.account.kind === 'oauth' && !this.opts.dataDir) {
      throw new ToollessReplyError('缺少账号隔离目录，拒绝回退至宿主凭据', 'isolation_violation');
    }
    const emptyCwd = mkdtempSync(join(tmpdir(), 'armil-toolless-'));
    let childSpawned = false;
    try {
      const preparedEnv = params.account.kind !== 'host_default'
        ? prepareAccountEnvironment({
          dataDir: this.opts.dataDir!,
          account: params.account,
          mode: 'runtime',
          hostEnv: this.hostEnv,
        })
        : { isolated: false, envOverrides: {}, unsetEnvKeys: [] };

      const baseEnv = buildRuntimeEnvForBinary(params.claudeCommand[0], this.hostEnv);
      const childEnv = applyAccountEnvironment(baseEnv, preparedEnv);
      for (const key of STRIP_CLI_ENV_KEYS) {
        delete childEnv[key];
      }
      if (params.account.kind === 'oauth') {
        delete childEnv.CLAUDE_CODE_OAUTH_TOKEN;
      }

      const cliArgs = [
        ...params.claudeCommand.slice(1),
        '-p',
        '--output-format', 'stream-json',
        '--verbose',
        '--no-session-persistence',
        '--tools', '',
        '--strict-mcp-config',
        '--mcp-config', '{"mcpServers":{}}',
        '--safe-mode',
        '--disable-slash-commands',
        '--no-chrome',
        '--permission-prompts', 'none',
        '--system-prompt', params.systemPrompt,
        ...(params.model && params.model !== 'default' ? ['--model', params.model] : []),
        ...(params.effort ? ['--effort', params.effort] : []),
      ];

      return await new Promise<ToollessInvokeOutput>((resolve, reject) => {
        let settled = false;
        let killTimer: ReturnType<typeof setTimeout> | undefined;
        let timeoutTimer: ReturnType<typeof setTimeout> | undefined;
        let stdoutBytes = 0;
        let stderrBytes = 0;
        let stdoutBuf = '';
        let stderrText = '';

        let sawInit = false;
        let initModel: string | undefined;
        let resultText: string | undefined;
        let resultUsage: { inputTokens?: number; outputTokens?: number } = {};
        let sawResult = false;
        let apiErrorDetail = '';
        const assistantTextsById = new Map<string, string>();
        let assistantFallbackCounter = 0;

        const child = spawn(params.claudeCommand[0], cliArgs, {
          cwd: emptyCwd,
          env: childEnv,
          detached: process.platform !== 'win32',
          stdio: ['pipe', 'pipe', 'pipe'],
        });
        childSpawned = true;

        const cleanupTimers = () => {
          if (timeoutTimer) { clearTimeout(timeoutTimer); timeoutTimer = undefined; }
          if (killTimer) { clearTimeout(killTimer); killTimer = undefined; }
          params.signal?.removeEventListener('abort', onAbort);
        };

        const terminate = (immediate = false) => {
          killProcessGroup(child, immediate ? 'SIGKILL' : 'SIGTERM');
          if (!immediate && !killTimer) {
            killTimer = setTimeout(() => { killProcessGroup(child, 'SIGKILL'); }, KILL_GRACE_MS);
            killTimer.unref?.();
          }
        };

        const fail = (err: Error, killImmediate = false) => {
          if (settled) return;
          settled = true;
          cleanupTimers();
          terminate(killImmediate);
          reject(err);
        };

        const succeed = (out: ToollessInvokeOutput) => {
          if (settled) return;
          settled = true;
          cleanupTimers();
          resolve(out);
        };

        const onAbort = () => {
          fail(new Error('请求已中止'), false);
        };

        params.signal?.addEventListener('abort', onAbort, { once: true });
        timeoutTimer = setTimeout(() => {
          fail(new Error('本机订阅推理超时'), false);
        }, params.timeoutMs);
        timeoutTimer.unref?.();

        const classifyPoolFault = (raw: string): ToollessPoolFault | undefined => {
          if (!this.recordAccountFailure || !raw) return undefined;
          if (looksLikeAuthFailure(raw)) {
            return { raw, kind: 'auth', summary: '本机订阅账号未登录或凭据已过期' };
          }
          if (looksLikeRateLimit(raw)) {
            return { raw, kind: 'quota', summary: '本机订阅额度受限或触发限流' };
          }
          return undefined;
        };

        const emitFailureWithFault = (errCode: ToollessErrorCode, detail: string) => {
          const fault = classifyPoolFault(detail);
          if (fault && !params.deferPoolFault) {
            this.applyPoolFault(params.account.id, fault);
          }
          fail(new ToollessReplyError(
            errCode === 'auth_failed' ? '本机订阅账号未登录或凭据已过期' : errCode === 'rate_limited' ? '本机订阅额度受限或触发限流' : '模型不可用',
            errCode,
            params.deferPoolFault ? fault : undefined,
          ), false);
        };

        const inspectLine = (line: string) => {
          const trimmed = line.trim();
          if (!trimmed || settled) return;
          let ev: Record<string, unknown>;
          try {
            const parsed = JSON.parse(trimmed);
            if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
              fail(new ToollessReplyError('CLI 输出格式异常', 'bad_output'), true);
              return;
            }
            ev = parsed as Record<string, unknown>;
          } catch {
            fail(new ToollessReplyError('CLI 输出非 JSON', 'bad_output'), true);
            return;
          }

          if (ev.parent_tool_use_id != null) {
            fail(new ToollessReplyError('检测到未授权子代理或工具活动', 'isolation_violation'), true);
            return;
          }

          if (ev.type === 'system') {
            if (ev.subtype === 'init') {
              if (sawInit) {
                fail(new ToollessReplyError('检测到重复初始化帧', 'isolation_violation'), true);
                return;
              }
              const tools = ev.tools;
              const mcpServers = ev.mcp_servers;
              const slashCommands = ev.slash_commands;
              const skills = ev.skills;
              const addDirs = ev.additional_directories;
              const plugins = ev.plugins;
              const pluginsBuiltinOnly = !Array.isArray(plugins) || plugins.every(
                p => p && typeof p === 'object' && (p as { path?: unknown }).path === 'builtin',
              );
              const noTools = Array.isArray(tools) && tools.length === 0;
              const noMcp = Array.isArray(mcpServers) && mcpServers.length === 0;
              const noSlash = !Array.isArray(slashCommands) || slashCommands.length === 0;
              const noSkills = !Array.isArray(skills) || skills.length === 0;
              const noExtraDirs = !Array.isArray(addDirs) || addDirs.length === 0;
              const officialUpstream = ev.served_by_anthropic !== false;
              const apiKeySource = ev.apiKeySource;
              const notApiKeyBilling = apiKeySource === undefined || apiKeySource === 'none' || apiKeySource === 'oauth';

              if (!noTools || !noMcp || !noSlash || !noSkills || !noExtraDirs || !pluginsBuiltinOnly || !officialUpstream || !notApiKeyBilling) {
                fail(new ToollessReplyError('本机订阅 CLI 未满足机械无工具隔离条件', 'isolation_violation'), true);
                return;
              }
              sawInit = true;
              if (typeof ev.model === 'string') initModel = ev.model;
            } else if (ev.subtype !== 'ui_invalidate' && ev.subtype !== 'status') {
              fail(new ToollessReplyError('检测到未授权系统事件帧', 'isolation_violation'), true);
            }
            return;
          }

          if (ev.type === 'user') {
            fail(new ToollessReplyError('检测到多轮工具回传帧', 'isolation_violation'), true);
            return;
          }

          if (ev.type === 'assistant') {
            if (!sawInit) {
              fail(new ToollessReplyError('缺少无工具初始化确认帧', 'isolation_violation'), true);
              return;
            }
            if (ev.is_api_error_message === true || typeof ev.error === 'string') {
              const msgObj = ev.message as { content?: Array<{ text?: unknown }> } | undefined;
              const firstText = Array.isArray(msgObj?.content) && typeof msgObj.content[0]?.text === 'string'
                ? msgObj.content[0].text : '';
              apiErrorDetail = [String(ev.error ?? ''), String(ev.api_error ?? ''), firstText].filter(Boolean).join(' ');
              return;
            }
            const msg = ev.message as { id?: unknown; content?: unknown } | undefined;
            if (!msg || !Array.isArray(msg.content)) {
              fail(new ToollessReplyError('回复内容结构无效', 'bad_output'), true);
              return;
            }
            const texts: string[] = [];
            for (const block of msg.content) {
              if (!block || typeof block !== 'object') {
                fail(new ToollessReplyError('回复块格式无效', 'bad_output'), true);
                return;
              }
              const bType = (block as { type?: unknown }).type;
              if (bType === 'text' && typeof (block as { text?: unknown }).text === 'string') {
                texts.push((block as { text: string }).text);
              } else if (bType === 'thinking' || bType === 'redacted_thinking') {
                // 允许模型内部思考块，但严禁提取到最终 JSON 正文
              } else {
                // 任何 tool_use / server_tool_use / mcp_tool_use / 未知块立即强杀
                fail(new ToollessReplyError('检测到工具调用块，已中止', 'isolation_violation'), true);
                return;
              }
            }
            if (texts.length > 0) {
              const key = typeof msg.id === 'string' && msg.id ? msg.id : `anon-${++assistantFallbackCounter}`;
              assistantTextsById.set(key, texts.join('\n'));
            }
            return;
          }

          if (ev.type === 'result') {
            if (!sawInit) {
              fail(new ToollessReplyError('缺少无工具初始化确认帧', 'isolation_violation'), true);
              return;
            }
            sawResult = true;
            if (ev.is_error === true || ev.subtype !== 'success') {
              const detail = [
                apiErrorDetail,
                typeof ev.api_error === 'string' ? ev.api_error : '',
                typeof ev.result === 'string' ? ev.result : '',
              ].filter(Boolean).join(' ');
              const code: ToollessErrorCode = looksLikeAuthFailure(detail)
                ? 'auth_failed'
                : looksLikeRateLimit(detail)
                  ? 'rate_limited'
                  : 'bad_output';
              emitFailureWithFault(code, detail);
              return;
            }
            const numTurnsValid = typeof ev.num_turns === 'number' && ev.num_turns === 1;
            const spawnedRaw = (ev.subagent_stats as { spawned?: unknown } | undefined)?.spawned;
            const spawned = spawnedRaw === undefined ? 0 : Number(spawnedRaw);
            const denials = Array.isArray(ev.permission_denials) ? ev.permission_denials.length : 0;
            const serverTools = (ev.usage as { server_tool_use?: Record<string, unknown> } | undefined)?.server_tool_use;
            const serverToolCount = serverTools && typeof serverTools === 'object'
              ? Object.values(serverTools).reduce<number>((sum, v) => sum + (typeof v === 'number' && Number.isFinite(v) ? v : 1), 0)
              : 0;
            if (!numTurnsValid || !Number.isFinite(spawned) || spawned > 0 || denials > 0 || serverToolCount > 0) {
              fail(new ToollessReplyError('检测到越界轮次或内置工具执行', 'isolation_violation'), true);
              return;
            }
            resultUsage = normalizeUsageTokens(ev.usage);
            if (typeof ev.result === 'string' && ev.result.trim()) {
              resultText = ev.result.trim();
            }
          }
        };

        child.stdin?.on('error', () => { /* 防止提前退出触发未捕获 EPIPE */ });
        child.stdout?.on('error', () => {});
        child.stderr?.on('error', () => {});

        child.stdout?.on('data', (chunk: Buffer) => {
          if (settled) return;
          stdoutBytes += chunk.byteLength;
          if (stdoutBytes > params.maxResponseBytes) {
            fail(new ToollessReplyError('回复过长', 'bad_output'), true);
            return;
          }
          stdoutBuf += chunk.toString('utf8');
          for (;;) {
            const idx = stdoutBuf.indexOf('\n');
            if (idx < 0) break;
            const line = stdoutBuf.slice(0, idx);
            stdoutBuf = stdoutBuf.slice(idx + 1);
            inspectLine(line);
            if (settled) return;
          }
        });

        child.stderr?.on('data', (chunk: Buffer) => {
          if (settled) return;
          if (stderrBytes < MAX_STDERR_BYTES) {
            const take = Math.min(chunk.byteLength, MAX_STDERR_BYTES - stderrBytes);
            stderrBytes += take;
            stderrText += chunk.subarray(0, take).toString('utf8');
          }
        });

        child.on('error', () => {
          fail(new ToollessReplyError('无法启动本机订阅 CLI', 'transport'), true);
        });

        child.on('close', (code, signal) => {
          if (killTimer) { clearTimeout(killTimer); killTimer = undefined; }
          try { rmSync(emptyCwd, { recursive: true, force: true }); } catch { /* ignore */ }
          if (settled) return;
          if (stdoutBuf.trim()) inspectLine(stdoutBuf);
          if (settled) return;
          if (code !== 0 || signal) {
            const diag = [apiErrorDetail, stderrText].filter(Boolean).join(' ');
            const errCode: ToollessErrorCode = looksLikeAuthFailure(diag)
              ? 'auth_failed'
              : looksLikeRateLimit(diag)
                ? 'rate_limited'
                : 'bad_output';
            emitFailureWithFault(errCode, diag);
            return;
          }
          const finalText = resultText || [...assistantTextsById.values()].join('\n').trim();
          if (!sawInit || !sawResult || !finalText) {
            fail(new ToollessReplyError('无有效文字回复', 'bad_output'));
            return;
          }
          succeed({
            text: finalText,
            ...resultUsage,
            ...(initModel ? { model: initModel } : {}),
            routeKind: 'subscription_cli',
            verifiedToolless: true,
          });
        });

        try {
          child.stdin?.end(params.userPrompt);
        } catch { /* handled by close/error */ }
      });
    } finally {
      if (!childSpawned) {
        try { rmSync(emptyCwd, { recursive: true, force: true }); } catch { /* ignore */ }
      }
    }
  }
}
