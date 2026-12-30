/**
 * 三家 CLI 账号隔离目录构造与安全清理（AP-02）。
 *
 * 设计要点：
 * 1. 所有托管账号（kind !== 'host_default'）统一落在 <dataDir>/accounts/<engine>/<accountId>/；
 * 2. 通过选择性符号链接共享本地会话目录与技能配置，支持三家同对话原地切号原生续接：
 *    - Claude Code：共享 projects/、skills/、commands/、agents/、plugins/、CLAUDE.md；严格隔离 .credentials.json、settings.json、cache/
 *    - Codex：共享 sessions/、skills/、AGENTS.md；严格隔离 auth.json、config.toml、log/、cache/、tmp/
 *    - agy：复用 agy-auth.ts 隔离范式，共享 conversations/、brain/、settings.json 与顶层非 .gemini 目录；严格隔离 antigravity-oauth-token、cache/、conversation_summaries.db*
 * 3. 删除隔离目录时严格按 lstatSync 递归清理，绝不跟随符号链接误删真实 $HOME 下的任何文件。
 */
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmdirSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import type { LocalAccountRecord } from './engine-account-registry.js';
import type { AccountSecretEntry } from './account-secrets.js';
import type { SessionModelEngine } from './session-model.js';
import { DEFAULT_AGENT_CATALOG, resolveEnvTemplate } from './engines/index.js';

export interface PreparedAccountEnv {
  isolated: boolean;
  accountDir?: string;
  envOverrides: Record<string, string>;
  unsetEnvKeys: string[];
}

type AccountEnvironmentSpec = Pick<LocalAccountRecord, 'id' | 'engine' | 'kind' | 'label' | 'authMode' | 'baseUrl' | 'config' | 'credentialSlot'>;

export interface PrepareAccountEnvParams {
  dataDir: string;
  account: AccountEnvironmentSpec;
  secret?: AccountSecretEntry;
  /** 'runtime' 正常运行/探测；'login' 执行原生交互登录（agy 不注入 SSH_CONNECTION 以允许浏览器 OAuth） */
  mode?: 'runtime' | 'login';
  hostEnv?: NodeJS.ProcessEnv;
}

const ACCOUNTS_ROOT_DIR = 'accounts';
const CLAUDE_SHARED_ENTRIES = ['projects', 'skills', 'commands', 'agents', 'plugins', 'CLAUDE.md'] as const;
const CODEX_SHARED_ENTRIES = ['sessions', 'skills', 'AGENTS.md'] as const;
const AGY_OAUTH_TOKEN_FILE = 'antigravity-oauth-token';
const AGY_SKIP_GEMINI = new Set(['antigravity-cli', 'jetski-standalone-oauth-token']);
const AGY_SKIP_CLI = new Set([
  AGY_OAUTH_TOKEN_FILE,
  'cache',
  'conversation_summaries.db',
  'conversation_summaries.db-wal',
  'conversation_summaries.db-shm',
]);

function isTokenFileName(name: string): boolean {
  return name.endsWith('-oauth-token') || name.endsWith('.oauth-token');
}

export function accountsRootDir(dataDir: string): string {
  return join(resolve(dataDir), ACCOUNTS_ROOT_DIR);
}

export function accountIsolationDir(dataDir: string, engine: SessionModelEngine, accountId: string): string {
  if (!/^[a-z0-9][a-z0-9_-]{0,63}$/i.test(accountId)) {
    throw new Error(`非法账号目录标识：${accountId}`);
  }
  const safeEngineDir = engine.replace(/[^a-z0-9_-]/gi, '_');
  if (!safeEngineDir || safeEngineDir === '.' || safeEngineDir === '..') {
    throw new Error(`非法引擎目录标识：${engine}`);
  }
  return join(accountsRootDir(dataDir), safeEngineDir, accountId);
}

function assertInsideAccountsRoot(dataDir: string, targetDir: string): void {
  const root = accountsRootDir(dataDir);
  const resolvedTarget = resolve(targetDir);
  const rel = relative(root, resolvedTarget);
  for (const ancestor of [root, dirname(resolvedTarget)]) {
    if (existsSync(ancestor) && lstatSync(ancestor).isSymbolicLink()) throw new Error('账号隔离目录的父目录不能是符号链接');
  }
  if (!rel || rel.startsWith('..') || isAbsolute(rel)) {
    throw new Error(`拒绝操作越界的账号隔离目录：${targetDir}`);
  }
}

function safeSymlink(target: string, linkPath: string): void {
  try {
    const st = lstatSync(linkPath);
    if (st.isSymbolicLink()) return;
    // 若已有同名真实目录/文件（非软链），保持不动避免覆盖
    return;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return;
  }
  try {
    symlinkSync(target, linkPath);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== 'EEXIST' && code !== 'EACCES' && code !== 'EPERM') throw error;
  }
}

export function removeTreeWithoutFollowingSymlinks(target: string): void {
  let st;
  try {
    st = lstatSync(target);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
  if (st.isSymbolicLink() || !st.isDirectory()) {
    unlinkSync(target);
    return;
  }
  for (const name of readdirSync(target)) {
    removeTreeWithoutFollowingSymlinks(join(target, name));
  }
  rmdirSync(target);
}

/** 安全删除某托管账号的隔离目录：先校验位于 <dataDir>/accounts/ 内，且绝不跟随软链进入宿主目录 */
export function cleanupAccountIsolationDir(dataDir: string, engine: SessionModelEngine, accountId: string): void {
  const dir = accountIsolationDir(dataDir, engine, accountId);
  assertInsideAccountsRoot(dataDir, dir);
  removeTreeWithoutFollowingSymlinks(dir);
}

/** 构造 Claude Code 托管账号隔离目录与注入环境 */
function prepareClaudeAccount(params: {
  accountDir: string;
  hostHome: string;
  hostClaudeDir: string;
  account: AccountEnvironmentSpec;
  secret?: AccountSecretEntry;
  hostEnv: NodeJS.ProcessEnv;
}): PreparedAccountEnv {
  const { accountDir, hostClaudeDir, account, secret, hostEnv } = params;
  mkdirSync(accountDir, { recursive: true, mode: 0o700 });
  const hostProjects = join(hostClaudeDir, 'projects');
  try { mkdirSync(hostProjects, { recursive: true }); } catch { /* host may be read-only in tests */ }

  for (const name of CLAUDE_SHARED_ENTRIES) {
    const src = join(hostClaudeDir, name);
    if (name === 'projects' || existsSync(src)) {
      safeSymlink(src, join(accountDir, name));
    }
  }
  mkdirSync(join(accountDir, 'cache'), { recursive: true, mode: 0o700 });

  // 合并宿主非敏感设置到隔离 settings.json（去除宿主 ANTHROPIC_* 路由覆盖，避免干扰隔离账号）
  let baseSettings: Record<string, unknown> = {};
  try {
    const parsed = JSON.parse(readFileSync(join(hostClaudeDir, 'settings.json'), 'utf8'));
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      baseSettings = { ...(parsed as Record<string, unknown>) };
      delete baseSettings.apiKeyHelper;
      delete baseSettings.apiBaseUrl;
      if (baseSettings.env && typeof baseSettings.env === 'object' && !Array.isArray(baseSettings.env)) {
        const cleanedEnv = { ...(baseSettings.env as Record<string, unknown>) };
        for (const key of Object.keys(cleanedEnv)) {
          if (/^ANTHROPIC_|^CLAUDE_CODE_BASE_URL$|^CLAUDE_CODE_USE_(?:BEDROCK|VERTEX|FOUNDRY)$|^AWS_BEARER_TOKEN_BEDROCK$/i.test(key)) {
            delete cleanedEnv[key];
          }
        }
        baseSettings.env = cleanedEnv;
      }
    }
  } catch { /* host settings absent */ }

  if (account.config?.defaultModel) {
    baseSettings.model = account.config.defaultModel;
  }
  writeFileSync(join(accountDir, 'settings.json'), `${JSON.stringify(baseSettings, null, 2)}\n`, { mode: 0o600 });

  const envOverrides: Record<string, string> = {
    CLAUDE_CONFIG_DIR: accountDir,
    ...resolveEnvTemplate(account.config?.extraEnv, hostEnv),
    ...secret?.env,
  };
  const unsetEnvKeys: string[] = [
    'CLAUDE_CODE_OAUTH_TOKEN',
    'ANTHROPIC_BASE_URL',
    'CLAUDE_CODE_BASE_URL',
    'ANTHROPIC_API_KEY',
    'ANTHROPIC_AUTH_TOKEN',
    'ANTHROPIC_CUSTOM_HEADERS',
  ];

  if (account.kind === 'relay' || account.kind === 'api_key') {
    if (account.baseUrl) {
      envOverrides.ANTHROPIC_BASE_URL = account.baseUrl;
    }
    if (secret?.apiKey) {
      if (account.authMode === 'bearer') envOverrides.ANTHROPIC_AUTH_TOKEN = secret.apiKey;
      else envOverrides.ANTHROPIC_API_KEY = secret.apiKey;
    }
    const mergedHeaders = { ...(account.config?.headers ?? {}), ...(secret?.headers ?? {}) };
    if (Object.keys(mergedHeaders).length > 0) {
      envOverrides.ANTHROPIC_CUSTOM_HEADERS = Object.entries(mergedHeaders).map(([k, v]) => `${k}: ${v}`).join('\n');
    }
  }

  return { isolated: true, accountDir, envOverrides, unsetEnvKeys };
}

function escapeTomlString(value: string): string {
  return JSON.stringify(value);
}

/** 构造 Codex 托管账号隔离 CODEX_HOME 与注入环境 */
function prepareCodexAccount(params: {
  accountDir: string;
  hostCodexDir: string;
  account: AccountEnvironmentSpec;
  secret?: AccountSecretEntry;
  hostEnv: NodeJS.ProcessEnv;
}): PreparedAccountEnv {
  const { accountDir, hostCodexDir, account, secret, hostEnv } = params;
  mkdirSync(accountDir, { recursive: true, mode: 0o700 });
  const hostSessions = join(hostCodexDir, 'sessions');
  try { mkdirSync(hostSessions, { recursive: true }); } catch { /* ignore read-only host */ }

  for (const name of CODEX_SHARED_ENTRIES) {
    const src = join(hostCodexDir, name);
    if (name === 'sessions' || existsSync(src)) {
      safeSymlink(src, join(accountDir, name));
    }
  }
  mkdirSync(join(accountDir, 'cache'), { recursive: true, mode: 0o700 });
  mkdirSync(join(accountDir, 'log'), { recursive: true, mode: 0o700 });

  const envOverrides: Record<string, string> = {
    CODEX_HOME: accountDir,
    ...resolveEnvTemplate(account.config?.extraEnv, hostEnv),
    ...secret?.env,
  };
  const unsetEnvKeys: string[] = ['OPENAI_BASE_URL', 'OPENAI_API_KEY', 'AGENT_OS_CODEX_API_KEY'];

  if (account.kind === 'relay' || account.kind === 'api_key') {
    const providerId = account.config?.modelProvider?.replace(/[^a-zA-Z0-9_-]/g, '_') || 'agent_os_custom';
    const lines: string[] = [];
    if (account.config?.defaultModel) {
      lines.push(`model = ${escapeTomlString(account.config.defaultModel)}`);
    }
    if (account.kind === 'relay' && account.baseUrl) {
      lines.push(`model_provider = ${escapeTomlString(providerId)}`);
      lines.push('');
      lines.push(`[model_providers.${providerId}]`);
      lines.push(`name = ${escapeTomlString(account.label)}`);
      lines.push(`base_url = ${escapeTomlString(account.baseUrl)}`);
      lines.push('wire_api = "responses"');
      if (secret?.apiKey) {
        lines.push('env_key = "AGENT_OS_CODEX_API_KEY"');
        envOverrides.AGENT_OS_CODEX_API_KEY = secret.apiKey;
      }
      const nonSecretHeaders = account.config?.headers;
      if (nonSecretHeaders && Object.keys(nonSecretHeaders).length > 0) {
        const pairs = Object.entries(nonSecretHeaders).map(([k, v]) => `${escapeTomlString(k)} = ${escapeTomlString(v)}`);
        lines.push(`http_headers = { ${pairs.join(', ')} }`);
      }
      if (secret?.headers && Object.keys(secret.headers).length > 0) {
        const envPairs: string[] = [];
        let idx = 0;
        for (const [k, v] of Object.entries(secret.headers)) {
          const envKey = `AGENT_OS_CODEX_HDR_${idx++}`;
          envOverrides[envKey] = v;
          envPairs.push(`${escapeTomlString(k)} = ${escapeTomlString(envKey)}`);
        }
        lines.push(`env_http_headers = { ${envPairs.join(', ')} }`);
      }
    } else if (secret?.apiKey) {
      envOverrides.OPENAI_API_KEY = secret.apiKey;
    }
    writeFileSync(join(accountDir, 'config.toml'), `${lines.join('\n')}\n`, { mode: 0o600 });
  } else {
    // 官方 OAuth 账号：仅保留干净的最小 config.toml（避免继承宿主中转 base_url）
    const configPath = join(accountDir, 'config.toml');
    if (!existsSync(configPath)) {
      const lines = account.config?.defaultModel ? [`model = ${escapeTomlString(account.config.defaultModel)}`] : [];
      writeFileSync(configPath, lines.length ? `${lines.join('\n')}\n` : '', { mode: 0o600 });
    }
  }

  return { isolated: true, accountDir, envOverrides, unsetEnvKeys };
}

/** 构造 agy 托管账号持久化隔离 HOME 与注入环境 */
function prepareAgyAccount(params: {
  accountDir: string;
  hostHome: string;
  account: AccountEnvironmentSpec;
  secret?: AccountSecretEntry;
  mode: 'runtime' | 'login';
  hostEnv: NodeJS.ProcessEnv;
}): PreparedAccountEnv {
  const { accountDir, hostHome, account, secret, mode, hostEnv } = params;
  const realGemini = join(hostHome, '.gemini');
  const realCliDir = join(realGemini, 'antigravity-cli');
  const realConversations = join(realCliDir, 'conversations');
  const realBrain = join(realCliDir, 'brain');
  try {
    mkdirSync(realConversations, { recursive: true });
    mkdirSync(realBrain, { recursive: true });
  } catch { /* ignore read-only host */ }

  mkdirSync(accountDir, { recursive: true, mode: 0o700 });
  if (existsSync(hostHome)) {
    for (const name of ['.ssh', '.gitconfig', '.config', '.local', '.agents', 'Library']) {
      if (!existsSync(join(hostHome, name))) continue;
      safeSymlink(join(hostHome, name), join(accountDir, name));
    }
  }

  const targetGemini = join(accountDir, '.gemini');
  mkdirSync(targetGemini, { recursive: true, mode: 0o700 });
  if (existsSync(realGemini)) {
    for (const name of readdirSync(realGemini)) {
      if (AGY_SKIP_GEMINI.has(name) || isTokenFileName(name)) continue;
      safeSymlink(join(realGemini, name), join(targetGemini, name));
    }
  }

  const targetCliDir = join(targetGemini, 'antigravity-cli');
  mkdirSync(targetCliDir, { recursive: true, mode: 0o700 });
  if (existsSync(realCliDir)) {
    for (const name of readdirSync(realCliDir)) {
      if (AGY_SKIP_CLI.has(name) || isTokenFileName(name)) continue;
      safeSymlink(join(realCliDir, name), join(targetCliDir, name));
    }
  }

  safeSymlink(realConversations, join(targetCliDir, 'conversations'));
  safeSymlink(realBrain, join(targetCliDir, 'brain'));
  mkdirSync(join(targetCliDir, 'cache'), { recursive: true, mode: 0o700 });

  const envOverrides: Record<string, string> = {
    HOME: accountDir,
    AGY_CLI_FORCE_FILE_TOKEN_STORAGE: 'true',
    ...(mode === 'runtime' ? { SSH_CONNECTION: '127.0.0.1 0 127.0.0.1 0' } : {}),
    ...resolveEnvTemplate(account.config?.extraEnv, hostEnv),
    ...secret?.env,
  };
  const unsetEnvKeys: string[] = ['GEMINI_API_KEY', 'GOOGLE_GEMINI_BASE_URL'];
  if (mode === 'login') {
    unsetEnvKeys.push('SSH_CONNECTION', 'SSH_CLIENT', 'SSH_TTY');
  }
  if ((account.kind === 'api_key' || account.kind === 'relay') && secret?.apiKey) {
    envOverrides.GEMINI_API_KEY = secret.apiKey;
    if (account.baseUrl) envOverrides.GOOGLE_GEMINI_BASE_URL = account.baseUrl;
  }

  return { isolated: true, accountDir, envOverrides, unsetEnvKeys };
}

/**
 * 构造非原生扩展引擎（通用 ACP / Pi-RPC / 自定义 CLI）的环境变量 Profile：
 * - 不篡改 HOME、不注入 AGY_* 变量、不清空 GEMINI_*，完整保留外部 CLI 自身的登录态与配置文件路径；
 * - 展开 extraEnv 里的 `${env:VAR}` 模板，叠加 0600 密钥库里的 secret.env；
 * - 若保存了 secret.apiKey 或 baseUrl，自动注入到显式配置变量名或预设声明的主 Key / 中转变量名。
 */
function prepareGenericEnvProfileAccount(params: {
  account: AccountEnvironmentSpec;
  secret?: AccountSecretEntry;
  hostEnv: NodeJS.ProcessEnv;
}): PreparedAccountEnv {
  const { account, secret, hostEnv } = params;
  const spec = DEFAULT_AGENT_CATALOG.get(account.engine);
  const envOverrides: Record<string, string> = {
    ...resolveEnvTemplate(account.config?.extraEnv, hostEnv),
    ...secret?.env,
  };
  if (secret?.apiKey) {
    const keyVar = account.config?.apiKeyEnvVar?.trim()
      || spec?.detect.hostAuthHints?.envVars?.[0]
      || 'OPENAI_API_KEY';
    if (!envOverrides[keyVar]) {
      envOverrides[keyVar] = secret.apiKey;
    }
  }
  if (account.baseUrl) {
    const baseUrlVar = account.config?.baseUrlEnvVar?.trim()
      || spec?.detect.hostAuthHints?.relayEnvVars?.[0];
    if (baseUrlVar && !envOverrides[baseUrlVar]) {
      envOverrides[baseUrlVar] = account.baseUrl;
    }
  }
  return { isolated: false, envOverrides, unsetEnvKeys: [] };
}

/** 仅读取现有登录槽的调用不应重写 settings/config，也不能经符号链接落回其他账号。 */
export function managedAccountDir(dataDir: string, account: AccountEnvironmentSpec): string {
  const dir = accountIsolationDir(dataDir, account.engine, account.credentialSlot ?? account.id);
  assertInsideAccountsRoot(dataDir, dir);
  if (existsSync(dir) && lstatSync(dir).isSymbolicLink()) throw new Error('账号隔离目录不能是符号链接');
  return dir;
}

/** 统一准备各引擎账号的运行/登录环境；老三家走完整目录隔离，其他引擎走无侵入 env-profile 注入 */
export function prepareAccountEnvironment(params: PrepareAccountEnvParams): PreparedAccountEnv {
  const hostEnv = params.hostEnv ?? process.env;
  const mode = params.mode ?? 'runtime';
  if (params.account.kind === 'host_default') {
    return {
      isolated: false,
      envOverrides: {
        ...resolveEnvTemplate(params.account.config?.extraEnv, hostEnv),
        ...params.secret?.env,
      },
      unsetEnvKeys: [],
    };
  }
  if (params.account.engine !== 'claude-code' && params.account.engine !== 'codex' && params.account.engine !== 'agy') {
    return prepareGenericEnvProfileAccount({
      account: params.account,
      secret: params.secret,
      hostEnv,
    });
  }
  const hostHome = hostEnv.HOME || homedir();
  const dir = managedAccountDir(params.dataDir, params.account);

  if (params.account.engine === 'claude-code') {
    const hostClaudeDir = hostEnv.CLAUDE_CONFIG_DIR || join(hostHome, '.claude');
    return prepareClaudeAccount({
      accountDir: dir,
      hostHome,
      hostClaudeDir,
      account: params.account,
      secret: params.secret,
      hostEnv,
    });
  }
  if (params.account.engine === 'codex') {
    const hostCodexDir = hostEnv.CODEX_HOME || join(hostHome, '.codex');
    return prepareCodexAccount({
      accountDir: dir,
      hostCodexDir,
      account: params.account,
      secret: params.secret,
      hostEnv,
    });
  }
  return prepareAgyAccount({
    accountDir: dir,
    hostHome,
    account: params.account,
    secret: params.secret,
    mode,
    hostEnv,
  });
}

/** 将 PreparedAccountEnv 合并到基础环境变量（先删除 unsetEnvKeys 再写入 envOverrides） */
export function applyAccountEnvironment(
  baseEnv: NodeJS.ProcessEnv,
  prepared: PreparedAccountEnv,
  engineCustomEnv?: Record<string, string>,
): NodeJS.ProcessEnv {
  const next: NodeJS.ProcessEnv = { ...baseEnv, ...(engineCustomEnv ?? {}) };
  for (const key of prepared.unsetEnvKeys) {
    delete next[key];
  }
  Object.assign(next, prepared.envOverrides);
  return next;
}
