/**
 * 三家 CLI 统一登录编排器（AP-03）。
 *
 * 借鉴 T3 Code 的「浏览器直连 + 内嵌终端兜底」机制：
 * - 100% 调用未修改的官方原生 CLI 登录命令（claude auth login / codex login / agy acp --login）；
 * - 在独立隔离目录内执行，自动捕获授权 URL 供桌面端一键拉起浏览器；
 * - 同步缓冲脱敏终端输出并允许写入 stdin，满足 SSO / 设备码 / 手动回调等终端兜底场景；
 * - 登录成功后自动解析各家原生身份文件，按 accountKey 去重并更新 EngineAccountRegistry。
 */
import { execFile } from 'node:child_process';
import { createRequire } from 'node:module';
import type { IPty } from 'node-pty';
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';
import {
  agyOAuthTokenPath,
  decodeJwtPayload,
  maskEmail,
  parseStoredTokenIdentity,
} from './agy-auth.js';
import { withSystemProxyEnv } from './system-proxy.js';
import { buildRuntimeEnvForBinary } from './probe-env.js';
import {
  applyAccountEnvironment,
  cleanupAccountIsolationDir,
  prepareAccountEnvironment,
} from './account-isolation.js';
import {
  EngineAccountError,
  validateHeaders,
  validateSafeBaseUrl,
  type EngineAccountRegistry,
  type LocalAccountRecord,
} from './engine-account-registry.js';
import { type SessionModelEngine } from './session-model.js';

const execFileAsync = promisify(execFile);

export type LoginSessionStatus = 'pending' | 'waiting_browser' | 'succeeded' | 'failed' | 'cancelled';

export interface LoginSessionView {
  loginId: string;
  engine: SessionModelEngine;
  accountId: string;
  isNewAccount: boolean;
  status: LoginSessionStatus;
  authUrl?: string;
  outputTail: string;
  ptySupported: boolean;
  error?: string;
  account?: LocalAccountRecord;
  startedAt: string;
  finishedAt?: string;
}

export interface StartOAuthLoginInput {
  engine: SessionModelEngine;
  accountId?: string;
  label?: string;
  claudeMode?: 'claudeai' | 'console';
  sso?: boolean;
  email?: string;
}

export interface AccountAuthManagerOptions {
  dataDir: string;
  registry: EngineAccountRegistry;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  isInUse?: (accountId: string) => boolean;
  /** 可选自定义命令解析器（便于测试或复用 CliScanner） */
  resolveBaseCommand?: (engine: SessionModelEngine) => string[];
}

interface InternalLoginSession {
  view: LoginSessionView;
  accountDir: string;
  child?: IPty;
  slot: string;
  timer?: ReturnType<typeof setTimeout>;
  urlSettleTimer?: ReturnType<typeof setTimeout>;
  mergedEnv: NodeJS.ProcessEnv;
  baseCommand: string[];
  rawOutput: string;
}

const DEFAULT_LOGIN_TIMEOUT_MS = 5 * 60_000;
const URL_SETTLE_DELAY_MS = 150;
const MAX_OUTPUT_CHARS = 16_000;
const OSC_ESCAPE_RE = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g;
const ANSI_ESCAPE_RE = /\x1b\[[0-9;?]*[ -/]*[@-~]/g;
const AUTH_URL_RE = /https:\/\/(?:accounts\.google\.com|auth\.openai\.com|chatgpt\.com|claude\.ai|claude\.com|console\.anthropic\.com|platform\.claude\.com)[^\s"'<>)\]\x00-\x1f\x7f-\x9f]+/i;
const GENERIC_AUTH_URL_RE = /https?:\/\/[^\s"'<>)\]\x00-\x1f\x7f-\x9f]+(?:oauth|auth|login|authorize|device)[^\s"'<>)\]\x00-\x1f\x7f-\x9f]*/i;

function sha256Prefix(input: string, len = 24): string {
  return createHash('sha256').update(input).digest('hex').slice(0, len);
}

function stripAnsi(raw: string): string {
  return raw
    .replace(OSC_ESCAPE_RE, '')
    .replace(ANSI_ESCAPE_RE, '')
    .replace(/\x07/g, '');
}

function redactLoginOutput(raw: string): string {
  return raw
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer ***')
    .replace(/\b(?:sk|rk|pk|ak|ghp|gho|glpat|AIza)[A-Za-z0-9_-]{8,}\b/g, '***')
    .replace(/((?:api[_-]?key|token|secret|password|authorization)\s*[:=]\s*)(["']?)[^\s"',;}{]+(\2)/gi, '$1$2***$3');
}

export function extractAuthUrl(text: string, options: { allowUnterminated?: boolean } = {}): string | undefined {
  const cleaned = stripAnsi(text);
  const match = AUTH_URL_RE.exec(cleaned) ?? GENERIC_AUTH_URL_RE.exec(cleaned);
  if (!match) return undefined;
  const end = match.index + match[0].length;
  // 若 URL 恰好顶在当前输出缓冲区末尾，可能仍在分片传输（含未闭合 OSC-8 超链接）；等后续分隔符或短暂静默后再发布，避免前端提前打开截断链接。
  if (!options.allowUnterminated && end >= cleaned.length) {
    return undefined;
  }
  return match[0].replace(/[.,;]+$/, '');
}

export function formatOutputTail(raw: string): string {
  const safe = redactLoginOutput(stripAnsi(raw).replace(/\r\n?/g, '\n')).trim();
  return safe.length > MAX_OUTPUT_CHARS ? safe.slice(-MAX_OUTPUT_CHARS) : safe;
}

function baseBinaryForLogin(engine: SessionModelEngine, command: readonly string[]): { bin: string; prefixArgs: string[] } {
  const [bin, ...rest] = command;
  if (!bin) {
    return {
      bin: engine === 'claude-code' ? 'claude' : engine === 'codex' ? 'codex' : 'agy',
      prefixArgs: [],
    };
  }
  if (engine === 'codex') {
    const idx = rest.indexOf('app-server');
    return { bin, prefixArgs: idx >= 0 ? rest.slice(0, idx) : rest };
  }
  if (engine === 'agy') {
    const idx = rest.indexOf('acp');
    return { bin, prefixArgs: idx >= 0 ? rest.slice(0, idx) : rest };
  }
  return { bin, prefixArgs: rest };
}

function buildLoginCommand(input: StartOAuthLoginInput, baseCommand: readonly string[]): { bin: string; args: string[] } {
  const base = baseBinaryForLogin(input.engine, baseCommand);
  if (input.engine === 'claude-code') {
    const args = [...base.prefixArgs, 'auth', 'login'];
    if (input.claudeMode === 'console') args.push('--console');
    else args.push('--claudeai');
    if (input.sso) args.push('--sso');
    if (input.email?.trim()) args.push('--email', input.email.trim());
    return { bin: base.bin, args };
  }
  if (input.engine === 'codex') {
    return { bin: base.bin, args: [...base.prefixArgs, 'login'] };
  }
  return { bin: base.bin, args: [...base.prefixArgs, 'acp', '--login'] };
}

interface ResolvedOAuthIdentity {
  accountKey?: string;
  accountLabel?: string;
  routeLabel?: string;
}

/** 登录与单轮反思使用同一套账号指纹；只返回脱敏身份，不暴露原始凭据。 */
export function codexLoginIdentity(accountDir: string): ResolvedOAuthIdentity {
  try {
    const parsed = JSON.parse(readFileSync(join(accountDir, 'auth.json'), 'utf8')) as {
      tokens?: { id_token?: string; account_id?: string; access_token?: string };
      id_token?: string;
      account_id?: string;
      OPENAI_API_KEY?: string;
    };
    const idToken = parsed?.tokens?.id_token ?? parsed?.id_token;
    const claims = decodeJwtPayload(idToken);
    const email = typeof claims?.email === 'string' ? claims.email : undefined;
    const sub = typeof claims?.sub === 'string' ? claims.sub : (parsed?.tokens?.account_id ?? parsed?.account_id);
    const accountKey = sub ? `sub:${sha256Prefix(sub)}` : email ? `email:${sha256Prefix(email.toLowerCase())}` : undefined;
    return {
      ...(accountKey ? { accountKey } : {}),
      ...(maskEmail(email) ? { accountLabel: maskEmail(email) } : {}),
      routeLabel: 'ChatGPT',
    };
  } catch { /* ignore */ }
  return { routeLabel: 'ChatGPT' };
}

export function claudeLoginIdentity(parsed: { email?: unknown; accountUuid?: unknown; subscriptionType?: unknown }): ResolvedOAuthIdentity {
  const email = typeof parsed?.email === 'string' && parsed.email.trim() ? parsed.email.trim() : undefined;
  const uuid = typeof parsed?.accountUuid === 'string' && parsed.accountUuid.trim() ? parsed.accountUuid.trim() : undefined;
  const sub = typeof parsed?.subscriptionType === 'string' && parsed.subscriptionType.trim() ? parsed.subscriptionType.trim() : undefined;
  const accountKey = uuid ? `sub:${sha256Prefix(uuid)}` : email ? `email:${sha256Prefix(email.toLowerCase())}` : undefined;
  return {
    ...(accountKey ? { accountKey } : {}),
    ...(maskEmail(email) ? { accountLabel: maskEmail(email) } : {}),
    routeLabel: sub ? `Claude ${sub}` : 'Claude 官方直连',
  };
}

async function resolvePostLoginIdentity(
  engine: SessionModelEngine,
  accountDir: string,
  baseCommand: readonly string[],
  env: NodeJS.ProcessEnv,
): Promise<ResolvedOAuthIdentity> {
  if (engine === 'agy') {
    try {
      const raw = readFileSync(agyOAuthTokenPath(accountDir), 'utf8');
      const parsed = parseStoredTokenIdentity(raw);
      if (parsed) {
        return {
          ...(parsed.accountKey ? { accountKey: parsed.accountKey } : {}),
          ...(parsed.accountLabel ? { accountLabel: parsed.accountLabel } : {}),
          routeLabel: 'Antigravity',
        };
      }
    } catch { /* fallback below */ }
    return { routeLabel: 'Antigravity' };
  }

  if (engine === 'codex') return codexLoginIdentity(accountDir);

  // claude-code: call `claude auth status --json` inside isolated CLAUDE_CONFIG_DIR
  const base = baseBinaryForLogin('claude-code', baseCommand);
  try {
    const { stdout } = await execFileAsync(base.bin, [...base.prefixArgs, 'auth', 'status', '--json'], {
      env,
      timeout: 6_000,
      encoding: 'utf8',
      maxBuffer: 128 * 1024,
    });
    return claudeLoginIdentity(JSON.parse(stdout.trim()));
  } catch {
    return { routeLabel: 'Claude 官方直连' };
  }
}

export class AccountAuthManager {
  private readonly dataDir: string;
  private readonly registry: EngineAccountRegistry;
  private readonly env: NodeJS.ProcessEnv;
  private readonly timeoutMs: number;
  private readonly resolveBaseCommand?: (engine: SessionModelEngine) => string[];
  private readonly sessions = new Map<string, InternalLoginSession>();

  constructor(private readonly options: AccountAuthManagerOptions) {
    this.dataDir = options.dataDir;
    this.registry = options.registry;
    this.env = options.env ?? process.env;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_LOGIN_TIMEOUT_MS;
    this.resolveBaseCommand = options.resolveBaseCommand;
  }

  private commandFor(engine: SessionModelEngine): string[] {
    if (this.resolveBaseCommand) return this.resolveBaseCommand(engine);
    const configured = this.registry.effectiveCommand(engine);
    if (configured?.length) return configured;
    return engine === 'claude-code' ? ['claude'] : engine === 'codex' ? ['codex', 'app-server'] : ['agy', 'acp'];
  }

  getLoginSession(loginId: string): LoginSessionView | undefined {
    const entry = this.sessions.get(loginId);
    return entry ? { ...entry.view } : undefined;
  }

  listActiveLogins(): LoginSessionView[] {
    return [...this.sessions.values()].map(s => ({ ...s.view }));
  }

  startOAuthLogin(input: StartOAuthLoginInput): LoginSessionView {
    for (const [id, session] of this.sessions) {
      if (session.view.finishedAt && Date.now() - Date.parse(session.view.finishedAt) > DEFAULT_LOGIN_TIMEOUT_MS) this.sessions.delete(id);
    }
    this.registry.getEngine(input.engine);
    const existing = input.accountId ? this.registry.requireAccount(input.accountId) : undefined;
    if (existing && (existing.engine !== input.engine || existing.kind !== 'oauth')) throw new EngineAccountError(400, '请选择同引擎的官方 OAuth 账号');
    if (existing && this.options.isInUse?.(existing.id)) throw new EngineAccountError(409, '账号正在运行，请先休眠会话再登录');
    if ([...this.sessions.values()].some(s => s.view.engine === input.engine && ['pending', 'waiting_browser'].includes(s.view.status))) throw new EngineAccountError(409, '该引擎已有登录进行中');
    const slot = `${input.engine}-${randomUUID()}`;
    // 暂存于未发布的原生凭据目录，成功核实身份后才向账号池发布。
    const account = { engine: input.engine, kind: 'oauth' as const, id: slot, credentialSlot: slot };
    const isNewAccount = !existing;
    const prepared = prepareAccountEnvironment({
      dataDir: this.dataDir,
      account: { ...account, label: existing?.label ?? input.label ?? '' },
      mode: 'login',
      hostEnv: this.env,
    });
    const baseCommand = this.commandFor(input.engine);
    const { bin, args } = buildLoginCommand(input, baseCommand);
    const mergedEnv = withSystemProxyEnv(
      buildRuntimeEnvForBinary(bin, applyAccountEnvironment(this.env, prepared, this.registry.runtimeEngineEnv(input.engine))),
    );

    const loginId = `login-${randomUUID().slice(0, 12)}`;
    const view: LoginSessionView = {
      loginId,
      engine: input.engine,
      accountId: existing?.id ?? slot,
      isNewAccount,
      status: 'pending',
      outputTail: '',
      ptySupported: true,
      startedAt: new Date().toISOString(),
    };
    const internal: InternalLoginSession = {
      view, slot,
      accountDir: prepared.accountDir!,
      mergedEnv,
      baseCommand,
      rawOutput: '',
    };
    this.sessions.set(loginId, internal);

    let child: IPty;
    try {
      const pty: typeof import('node-pty') = createRequire(import.meta.url)('node-pty');
      child = pty.spawn(bin, args, { env: mergedEnv, cols: 120, rows: 32, name: 'xterm-256color' });
    } catch (error) {
      view.status = 'failed';
      view.error = `无法启动 ${bin}：${(error as Error).message}`;
      view.finishedAt = new Date().toISOString();
      cleanupAccountIsolationDir(this.dataDir, input.engine, slot);
      return { ...view };
    }

    internal.child = child;
    const publishAuthUrl = (allowUnterminated: boolean) => {
      const url = extractAuthUrl(internal.rawOutput, { allowUnterminated });
      if (url && (!view.authUrl || (url.startsWith(view.authUrl) && url.length > view.authUrl.length))) {
        view.authUrl = url;
        if (view.status === 'pending') view.status = 'waiting_browser';
      }
      return Boolean(url);
    };
    const onChunk = (bytes: Buffer | string) => {
      const text = String(bytes);
      internal.rawOutput += text;
      if (internal.rawOutput.length > MAX_OUTPUT_CHARS) {
        internal.rawOutput = internal.rawOutput.slice(-MAX_OUTPUT_CHARS);
      }
      if (internal.urlSettleTimer) {
        clearTimeout(internal.urlSettleTimer);
        internal.urlSettleTimer = undefined;
      }
      const captured = publishAuthUrl(false);
      if (!captured && extractAuthUrl(internal.rawOutput, { allowUnterminated: true })) {
        internal.urlSettleTimer = setTimeout(() => {
          internal.urlSettleTimer = undefined;
          if (view.status === 'pending' || view.status === 'waiting_browser') {
            publishAuthUrl(true);
          }
        }, URL_SETTLE_DELAY_MS);
        internal.urlSettleTimer.unref?.();
      }
      view.outputTail = formatOutputTail(internal.rawOutput);
    };
    child.onData(onChunk);

    internal.timer = setTimeout(() => {
      if (view.status === 'pending' || view.status === 'waiting_browser') {
        this.finalizeFailed(internal, '登录超时，请重试或展开终端检查登录提示');
        try { child.kill('SIGTERM'); } catch { /* ignore */ }
      }
    }, this.timeoutMs);
    internal.timer.unref?.();

    child.onExit(({ exitCode: code }) => {
      internal.child = undefined;
      if (internal.timer) clearTimeout(internal.timer);
      if (internal.urlSettleTimer) {
        clearTimeout(internal.urlSettleTimer);
        internal.urlSettleTimer = undefined;
      }
      if (view.status === 'cancelled' || view.status === 'failed') {
        cleanupAccountIsolationDir(this.dataDir, view.engine, slot);
        return;
      }
      if (code === 0) {
        void this.finalizeSuccess(internal, input.label);
      } else {
        this.finalizeFailed(internal, `原生登录命令退出（code=${code ?? 'null'}），请检查输出或重试`);
      }
    });

    return { ...view };
  }

  private async finalizeSuccess(internal: InternalLoginSession, label?: string): Promise<void> {
    const { view, accountDir, mergedEnv, baseCommand } = internal;
    try {
      const identity = await resolvePostLoginIdentity(view.engine, accountDir, baseCommand, mergedEnv);
      if (view.status === 'cancelled' || view.status === 'failed') { cleanupAccountIsolationDir(this.dataDir, view.engine, internal.slot); return; }
      if (!identity.accountKey) throw new Error('无法核实原生登录身份，未更改账号池');
      const prior = !view.isNewAccount ? this.registry.requireAccount(view.accountId) : undefined;
      if (prior?.accountKey && prior.accountKey !== identity.accountKey) throw new Error('登录身份与原账号不同，请使用「添加账号」');
      const duplicate = this.registry.findAccountByKey(view.engine, identity.accountKey, 'host_default');
      const target = prior ?? duplicate;
      if (target && this.options.isInUse?.(target.id)) throw new Error('该身份正在运行，请先休眠会话再重新登录');
      const finalAccountId = target?.id ?? internal.slot;
      const updated = target ? this.registry.updateAccount(target.id, {
        credentialSlot: internal.slot, ...identity, status: 'ready', clearCooldown: true,
      }) : this.registry.createAccount({
        id: finalAccountId, engine: view.engine, kind: 'oauth', label: label?.trim() || `${this.registry.getEngine(view.engine).displayName} 账号 ${this.registry.listAccounts(view.engine).length + 1}`,
        ...(identity.accountKey ? { accountKey: identity.accountKey } : {}),
        ...(identity.accountLabel ? { accountLabel: identity.accountLabel } : {}),
        routeKind: 'official',
        ...(identity.routeLabel ? { routeLabel: identity.routeLabel } : {}),
        status: 'ready',
      });

      view.status = 'succeeded';
      view.accountId = finalAccountId;
      // 发布新目录后，旧目录清理失败不能撤销已提交的登录或删除新凭据。
      if (target) { try { cleanupAccountIsolationDir(this.dataDir, view.engine, target.credentialSlot ?? target.id); } catch { /* retired slot, never reused */ } }
      const eng = this.registry.getEngine(view.engine);
      if (!eng.activeAccountId) {
        this.registry.activateAccount(view.engine, updated.id);
      }

      view.account = updated;
      view.finishedAt = new Date().toISOString();
    } catch (error) {
      this.finalizeFailed(internal, `登录后读取账号状态失败：${(error as Error).message}`);
    }
  }

  private finalizeFailed(internal: InternalLoginSession, message: string): void {
    const { view } = internal;
    if (internal.timer) clearTimeout(internal.timer);
    if (internal.urlSettleTimer) {
      clearTimeout(internal.urlSettleTimer);
      internal.urlSettleTimer = undefined;
    }
    if (view.status === 'cancelled' || view.status === 'succeeded') return;
    view.status = 'failed';
    view.error = message;
    view.finishedAt = new Date().toISOString();
    if (!internal.child) cleanupAccountIsolationDir(this.dataDir, view.engine, internal.slot);
  }

  sendInput(loginId: string, text: string): LoginSessionView {
    const internal = this.sessions.get(loginId);
    if (!internal) throw new EngineAccountError(404, `登录会话不存在：${loginId}`);
    if (internal.view.status !== 'pending' && internal.view.status !== 'waiting_browser') {
      throw new EngineAccountError(409, '该登录会话已结束，无法继续输入');
    }
    if (!internal.child) {
      throw new EngineAccountError(409, '登录进程标准输入不可写');
    }
    internal.child.write(text.replace(/[\r\n]+$/, '') + '\r');
    return { ...internal.view };
  }

  cancelLogin(loginId: string): LoginSessionView {
    const internal = this.sessions.get(loginId);
    if (!internal) throw new EngineAccountError(404, `登录会话不存在：${loginId}`);
    if (internal.timer) clearTimeout(internal.timer);
    if (internal.urlSettleTimer) {
      clearTimeout(internal.urlSettleTimer);
      internal.urlSettleTimer = undefined;
    }
    if (internal.view.status === 'pending' || internal.view.status === 'waiting_browser') {
      internal.view.status = 'cancelled';
      internal.view.finishedAt = new Date().toISOString();
      try { internal.child?.kill('SIGTERM'); } catch { /* ignore */ }

    }
    return { ...internal.view };
  }

  /** 校验中转或 API Key 通道配置连通性（零计费：仅检查地址格式、上游 HTTP 响应或 CLI 存在性） */
  async testRelayConfig(params: {
    engine: SessionModelEngine;
    baseUrl?: string;
    apiKey?: string;
    authMode?: 'bearer' | 'x-api-key' | 'x-goog-api-key';
    headers?: Record<string, string>;
  }): Promise<{ ok: boolean; message: string }> {
    const targetUrl = params.baseUrl?.trim();
    if (!targetUrl) {
      if (!params.apiKey?.trim()) return { ok: false, message: '请填写 API Key 或上游地址' };
      return { ok: true, message: '配置格式有效（官方地址 + API Key，保存后将在首次探测时核实可用性）' };
    }
    let safeBaseUrl: string;
    let parsed: URL;
    try {
      safeBaseUrl = validateSafeBaseUrl(targetUrl);
      parsed = new URL(safeBaseUrl);
    } catch (error) {
      return { ok: false, message: (error as Error).message };
    }
    let validatedHeaders: Record<string, string> | undefined;
    try {
      validatedHeaders = validateHeaders(params.headers, true);
    } catch (error) {
      return { ok: false, message: (error as Error).message };
    }
    const probeUrl = params.engine === 'codex'
      ? `${safeBaseUrl}/models`
      : params.engine === 'claude-code'
        ? `${safeBaseUrl}/v1/models`
        : `${safeBaseUrl}/v1beta/models`;
    const headers: Record<string, string> = { ...(validatedHeaders ?? {}) };
    if (params.apiKey?.trim()) {
      const mode = params.authMode
        ?? (params.engine === 'claude-code' ? 'x-api-key' : params.engine === 'agy' ? 'x-goog-api-key' : 'bearer');
      if (mode === 'bearer') headers.authorization = `Bearer ${params.apiKey.trim()}`;
      else headers[mode] = params.apiKey.trim();
    }
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 5_000);
    timer.unref?.();
    try {
      const res = await fetch(probeUrl, { method: 'GET', headers, signal: ctrl.signal });
      if (res.status === 401 || res.status === 403) {
        return { ok: false, message: `上游返回 ${res.status} 鉴权失败，请检查 API Key 或鉴权方式` };
      }
      if (res.ok || res.status === 404 || res.status === 405) {
        return { ok: true, message: `上游连通正常（${parsed.host}，HTTP ${res.status}）` };
      }
      return { ok: false, message: `上游返回异常状态 HTTP ${res.status}` };
    } catch (error) {
      return { ok: false, message: `无法连接上游 ${parsed.host}：${(error as Error).message}` };
    } finally {
      clearTimeout(timer);
    }
  }

  stop(): void {
    for (const internal of this.sessions.values()) {
      if (internal.timer) clearTimeout(internal.timer);
      if (internal.urlSettleTimer) {
        clearTimeout(internal.urlSettleTimer);
        internal.urlSettleTimer = undefined;
      }
      if (internal.view.status === 'pending' || internal.view.status === 'waiting_browser') {
        this.cancelLogin(internal.view.loginId);
      }
    }
    this.sessions.clear();
  }
}
