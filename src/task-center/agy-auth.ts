/**
 * agy 原生凭据识别、账号切换检测与运行时凭据隔离。
 *
 * 设计目标：
 * 1. 轻量探测账号变化：macOS 上优先读 Keychain 公开元数据（不带 -w，零授权弹窗），仅在元数据变化或启动新会话时读取令牌；
 *    严格区分「条目不存在 (errSecItemNotFound / exit 44)」与「钥匙串锁定/超时等瞬态读取失败」，绝不因锁屏误回收会话；
 * 2. 稳定账号指纹：从 StoredToken 的 id_token JWT（sub / email）派生不可逆 SHA-256 accountKey，access_token 刷新不误判切号；
 * 3. 运行时隔离 HOME：给常驻 agy acp 分配独立 HOME + AGY_CLI_FORCE_FILE_TOKEN_STORAGE=true + SSH_CONNECTION，
 *    通过选择性符号链接共享 conversations / brain / settings / .ssh / .gitconfig，但绝不让常驻 worker 反写系统钥匙串；
 *    注意：SSH_CONNECTION 会被 agy 派生子进程继承（可阻止无头场景弹出浏览器登录页，关闭 local.agyCredentialIsolation 时一并取消）；
 * 4. 抽象 AgyAuthAdapter，便于后续把驾驶舱内多账号管理 / 主动切号直接接入同一套生命周期接口。
 */
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmdirSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export type AgyAuthSource = 'keychain' | 'file' | 'api-key' | 'none' | 'error';

export type KeychainReadResult<T> =
  | { kind: 'ok'; value: T }
  | { kind: 'not_found' }
  | { kind: 'error'; message: string };

export interface AgyAuthSnapshot {
  source: AgyAuthSource;
  /** 不可逆账号指纹（同一账号刷新 access_token 不变） */
  accountKey?: string;
  /** 脱敏邮箱展示，如 a***@example.com（绝不含原始凭据） */
  accountLabel?: string;
  /** Keychain 元数据或凭据文件 mtime/size 构成的轻量版本号 */
  metadataFingerprint: string;
  /** 来源说明（例如 keychain:jetski-cli 或 file） */
  origin?: string;
  /** 瞬态读取错误（例如 macOS 锁屏导致钥匙串不可读）；出现时不得将其视为退出登录或触发切号回收 */
  error?: string;
  /** 仅用于向隔离运行时写入 0600 文件的原始 StoredToken JSON；禁止写日志或持久化到状态文件 */
  rawTokenJson?: string;
}

export interface AgyAccountChangeEvent {
  previousAccountKey?: string;
  nextAccountKey?: string;
  previousAccountLabel?: string;
  nextAccountLabel?: string;
  source: AgyAuthSource;
  at: string;
}

export interface AgyAuthAdapter {
  /** 仅读元数据指纹（macOS 下不传 -w）；返回 undefined 表示瞬态读取失败（如锁屏），调用方应保持原基线 */
  readMetadataFingerprint(env?: NodeJS.ProcessEnv): Promise<string | undefined>;
  /** 读取当前激活账号身份，按需附带用于隔离目录播种的原始令牌 JSON */
  readActiveAuth(options?: {
    env?: NodeJS.ProcessEnv;
    includeRawToken?: boolean;
    metadataFingerprint?: string;
  }): Promise<AgyAuthSnapshot>;
}

const KEYCHAIN_ENTRIES = [
  { service: 'gemini', account: 'antigravity', label: 'gemini/antigravity' },
  { service: 'gemini', account: 'jetski-cli', label: 'gemini/jetski-cli' },
  { service: 'jetski-cli', account: 'gemini', label: 'jetski-cli' },
  { service: 'antigravity', account: 'gemini', label: 'antigravity' },
] as const;
const SECURITY_TIMEOUT_MS = 4_000;
const AGY_OAUTH_TOKEN_FILE = 'antigravity-oauth-token';
/** stage 级 agy 隔离 HOME 内由核心独占写入的属主标记文件名，严禁从宿主 HOME 软链镜像 */
export const AGY_ISOLATED_HOME_OWNER_FILE = '.agent-os-agy-home-owner.json';
const AGY_PROBE_HOMES_DIR = 'agy-probe-homes';
const AGY_ISOLATED_SKIP_GEMINI_NAMES = new Set(['antigravity-cli', 'jetski-standalone-oauth-token']);
const AGY_ISOLATED_SKIP_CLI_NAMES = new Set([
  AGY_OAUTH_TOKEN_FILE,
  'cache',
  'conversation_summaries.db',
  'conversation_summaries.db-wal',
  'conversation_summaries.db-shm',
]);

/** 邮箱脱敏：仅保留首字母与域名，例如 a***@example.com */
export function maskEmail(raw?: string | null): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  const at = trimmed.indexOf('@');
  if (at <= 0 || at >= trimmed.length - 1) return undefined;
  return `${trimmed[0]}***@${trimmed.slice(at + 1)}`;
}

function sha256Prefix(input: string, len = 24): string {
  return createHash('sha256').update(input).digest('hex').slice(0, len);
}

/** 解码 macOS `security -w`（可能十六进制编码）与 `zalando/go_keyring`（`go-keyring-base64:`）包装的载荷 */
export function decodeKeyringPayload(raw: string): string {
  let value = raw.trim();
  if (!value) return '';
  if (!value.startsWith('{') && !value.startsWith('go-keyring-base64:') && value.length % 2 === 0 && /^[0-9a-fA-F]+$/.test(value)) {
    try {
      const decoded = Buffer.from(value, 'hex').toString('utf8').trim();
      if (decoded.startsWith('{') || decoded.startsWith('go-keyring-base64:')) {
        value = decoded;
      }
    } catch { /* keep original */ }
  }
  if (value.startsWith('go-keyring-base64:')) {
    const encoded = value.slice('go-keyring-base64:'.length).trim();
    try {
      value = Buffer.from(encoded, 'base64').toString('utf8').trim();
    } catch { /* keep original */ }
  }
  return value;
}

/** 从 JWT 字符串安全解码 payload JSON（不验签，仅用于提取 sub / email 指纹） */
export function decodeJwtPayload(jwt?: unknown): Record<string, unknown> | undefined {
  if (typeof jwt !== 'string') return undefined;
  const parts = jwt.trim().split('.');
  if (parts.length < 2 || !parts[1]) return undefined;
  try {
    const normalized = parts[1].replace(/-/g, '+').replace(/_/g, '/');
    const pad = normalized.length % 4 === 0 ? '' : '='.repeat(4 - (normalized.length % 4));
    const parsed = JSON.parse(Buffer.from(`${normalized}${pad}`, 'base64').toString('utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, unknown> : undefined;
  } catch {
    return undefined;
  }
}

export interface ParsedStoredTokenIdentity {
  accountKey?: string;
  accountLabel?: string;
  normalizedJson: string;
}

/** 解析 `codeassistclient.StoredToken` JSON（兼容顶层平铺字段与 agy 1.5+ `{ token: {...}, id_token_email }` 嵌套结构），提取稳定账号指纹与脱敏邮箱 */
export function parseStoredTokenIdentity(raw: string): ParsedStoredTokenIdentity | undefined {
  const decoded = decodeKeyringPayload(raw);
  if (!decoded) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(decoded);
  } catch {
    return undefined;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined;
  const obj = parsed as Record<string, unknown>;
  const nestedToken = obj.token && typeof obj.token === 'object' && !Array.isArray(obj.token)
    ? obj.token as Record<string, unknown>
    : undefined;
  const pickString = (...candidates: unknown[]): string | undefined => {
    for (const candidate of candidates) {
      if (typeof candidate === 'string' && candidate.trim()) return candidate.trim();
    }
    return undefined;
  };
  const idToken = pickString(obj.id_token, obj.idToken, nestedToken?.id_token, nestedToken?.idToken);
  const claims = decodeJwtPayload(idToken);
  const sub = pickString(claims?.sub, obj.sub, nestedToken?.sub);
  const email = pickString(claims?.email, obj.id_token_email, obj.idTokenEmail, obj.email, nestedToken?.email);
  const refreshToken = pickString(obj.refresh_token, obj.refreshToken, nestedToken?.refresh_token, nestedToken?.refreshToken);
  const accessToken = pickString(obj.access_token, obj.accessToken, nestedToken?.access_token, nestedToken?.accessToken);
  if (!accessToken && !refreshToken && !idToken) return undefined;

  let accountKey: string | undefined;
  if (sub) accountKey = `sub:${sha256Prefix(sub)}`;
  else if (email) accountKey = `email:${sha256Prefix(email.toLowerCase())}`;
  else if (refreshToken) accountKey = `rt:${sha256Prefix(refreshToken)}`;
  else if (accessToken) accountKey = `at:${sha256Prefix(accessToken)}`;

  const accountLabel = maskEmail(email);
  return {
    ...(accountKey ? { accountKey } : {}),
    ...(accountLabel ? { accountLabel } : {}),
    normalizedJson: decoded,
  };
}

export function agyOAuthTokenPath(home: string): string {
  return join(home, '.gemini', 'antigravity-cli', AGY_OAUTH_TOKEN_FILE);
}

export function agyForceFileStorageEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const forced = env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE?.trim().toLowerCase() === 'true';
  return forced || Boolean(env.SSH_CONNECTION || env.SSH_CLIENT || env.SSH_TTY);
}

function shouldQueryMacKeychain(env: NodeJS.ProcessEnv): boolean {
  if (process.platform !== 'darwin') return false;
  if (agyForceFileStorageEnabled(env)) return false;
  if (env.AGY_AUTH_ALLOW_KEYCHAIN === 'true') return true;
  if (!env.HOME) return true;
  try {
    return resolve(env.HOME) === resolve(homedir());
  } catch {
    return false;
  }
}

/**
 * 判断本次 agy 启动是否真正走 Gemini API Key 鉴权（而非 OAuth）：
 * - 显式提供 GEMINI_API_KEY 时走 gemini-api-key；
 * - 使用 Magpie 包装命令时，仅当 settings.json 处于 gemini/magpie 自定义模型模式时才走 gemini-api-key，
 *   Magpie default / 原生 OAuth 场景仍使用 oauth-personal，避免误选导致认证失败。
 */
export function detectAgyUsesApiKey(command: readonly string[], env: NodeJS.ProcessEnv = process.env): boolean {
  if (typeof env.GEMINI_API_KEY === 'string' && env.GEMINI_API_KEY.trim()) return true;
  if (!command.some(part => /magpie/i.test(part))) return false;
  const home = env.HOME || homedir();
  const settingsFile = join(home, '.gemini', 'antigravity-cli', 'settings.json');
  try {
    const parsed = JSON.parse(readFileSync(settingsFile, 'utf8')) as { modelProvider?: unknown; model?: unknown };
    if (parsed?.modelProvider === 'gemini') return true;
    if (typeof parsed?.model === 'string' && parsed.model.trim().startsWith('magpie/')) return true;
  } catch { /* absent or non-JSON settings -> fall back to OAuth */ }
  return false;
}

function statFingerprint(file: string): string {
  try {
    const st = statSync(file);
    return `${Math.trunc(st.mtimeMs)}:${st.size}`;
  } catch {
    return '-';
  }
}

function isKeychainItemNotFound(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const err = error as { code?: unknown; stderr?: unknown; message?: unknown };
  if (err.code === 44) return true;
  const text = `${typeof err.stderr === 'string' ? err.stderr : ''} ${typeof err.message === 'string' ? err.message : ''}`;
  return /could not be found in the keychain|errSecItemNotFound/i.test(text);
}

async function readMacKeychainMetadata(service: string, account: string): Promise<KeychainReadResult<string>> {
  try {
    const { stdout } = await execFileAsync('/usr/bin/security', [
      'find-generic-password', '-s', service, '-a', account,
    ], { encoding: 'utf8', timeout: SECURITY_TIMEOUT_MS, maxBuffer: 64 * 1024 });
    const lines = stdout.split(/\r?\n/)
      .filter(line => /"(?:mdat|cdat|acct|svce)"/.test(line))
      .map(line => line.trim())
      .sort();
    return { kind: 'ok', value: lines.length ? lines.join(';') : 'present' };
  } catch (error) {
    if (isKeychainItemNotFound(error)) return { kind: 'not_found' };
    return { kind: 'error', message: (error as Error)?.message ?? 'keychain metadata unreadable' };
  }
}

async function readMacKeychainSecret(service: string, account: string): Promise<KeychainReadResult<string>> {
  try {
    const { stdout } = await execFileAsync('/usr/bin/security', [
      'find-generic-password', '-s', service, '-a', account, '-w',
    ], { encoding: 'utf8', timeout: SECURITY_TIMEOUT_MS, maxBuffer: 256 * 1024 });
    const trimmed = stdout.trim();
    return trimmed ? { kind: 'ok', value: trimmed } : { kind: 'not_found' };
  } catch (error) {
    if (isKeychainItemNotFound(error)) return { kind: 'not_found' };
    return { kind: 'error', message: (error as Error)?.message ?? 'keychain secret unreadable' };
  }
}

function readFileToken(home: string): { path: string; raw: string } | undefined {
  const file = agyOAuthTokenPath(home);
  try {
    const raw = readFileSync(file, 'utf8').trim();
    return raw ? { path: file, raw } : undefined;
  } catch {
    return undefined;
  }
}

function coerceMetadataResult(raw: string | KeychainReadResult<string>): KeychainReadResult<string> {
  if (typeof raw !== 'string') return raw;
  return raw === '-' ? { kind: 'not_found' } : { kind: 'ok', value: raw };
}

function coerceSecretResult(raw: string | undefined | KeychainReadResult<string>): KeychainReadResult<string> {
  if (raw === undefined) return { kind: 'not_found' };
  if (typeof raw === 'string') return raw.trim() ? { kind: 'ok', value: raw.trim() } : { kind: 'not_found' };
  return raw;
}

export interface DefaultAgyAuthAdapterOptions {
  /** 测试覆盖 Keychain 元数据读取（支持返回 string 或结构化 KeychainReadResult） */
  readKeychainMetadata?: (service: string, account: string) => Promise<string | KeychainReadResult<string>>;
  /** 测试覆盖 Keychain 密钥读取（支持返回 string | undefined 或结构化 KeychainReadResult） */
  readKeychainSecret?: (service: string, account: string) => Promise<string | undefined | KeychainReadResult<string>>;
  /** 显式启用/关闭 macOS Keychain 查询（缺省按平台与 HOME 自动决定） */
  useKeychain?: boolean;
}

export function createDefaultAgyAuthAdapter(options: DefaultAgyAuthAdapterOptions = {}): AgyAuthAdapter {
  const getMeta = async (service: string, account: string): Promise<KeychainReadResult<string>> => {
    if (!options.readKeychainMetadata) return readMacKeychainMetadata(service, account);
    try {
      return coerceMetadataResult(await options.readKeychainMetadata(service, account));
    } catch (error) {
      return { kind: 'error', message: (error as Error)?.message ?? 'keychain metadata error' };
    }
  };
  const getSecret = async (service: string, account: string): Promise<KeychainReadResult<string>> => {
    if (!options.readKeychainSecret) return readMacKeychainSecret(service, account);
    try {
      return coerceSecretResult(await options.readKeychainSecret(service, account));
    } catch (error) {
      return { kind: 'error', message: (error as Error)?.message ?? 'keychain secret error' };
    }
  };

  const keychainEnabled = (env: NodeJS.ProcessEnv): boolean =>
    options.useKeychain !== undefined ? options.useKeychain : shouldQueryMacKeychain(env);

  const readMetadataFingerprint = async (env: NodeJS.ProcessEnv = process.env): Promise<string | undefined> => {
    const home = env.HOME || homedir();
    const parts: string[] = [];
    if (env.GEMINI_API_KEY?.trim()) {
      parts.push(`apikey:${sha256Prefix(env.GEMINI_API_KEY.trim(), 12)}`);
    } else {
      parts.push('apikey:-');
    }
    parts.push(`file:${statFingerprint(agyOAuthTokenPath(home))}`);
    parts.push(`settings:${statFingerprint(join(home, '.gemini', 'antigravity-cli', 'settings.json'))}`);
    if (keychainEnabled(env)) {
      // 优先查 agy 1.5+ 的 service=gemini / account=antigravity，命中即停，避免多余 security 子进程
      let matched = false;
      for (const entry of KEYCHAIN_ENTRIES) {
        const res = await getMeta(entry.service, entry.account);
        if (res.kind === 'error') return undefined;
        if (res.kind === 'ok') {
          parts.push(`${entry.label}:${res.value}`);
          matched = true;
          break;
        }
        parts.push(`${entry.label}:-`);
      }
      if (!matched && !parts.length) return undefined;
    }
    return parts.join('|');
  };

  const readActiveAuth = async (params?: {
    env?: NodeJS.ProcessEnv;
    includeRawToken?: boolean;
    metadataFingerprint?: string;
  }): Promise<AgyAuthSnapshot> => {
    const env = params?.env ?? process.env;
    const includeRawToken = Boolean(params?.includeRawToken);
    const home = env.HOME || homedir();
    const resolvedMeta = params?.metadataFingerprint !== undefined
      ? params.metadataFingerprint
      : await readMetadataFingerprint(env);

    if (typeof env.GEMINI_API_KEY === 'string' && env.GEMINI_API_KEY.trim()) {
      return {
        source: 'api-key',
        accountKey: `apikey:${sha256Prefix(env.GEMINI_API_KEY.trim())}`,
        metadataFingerprint: resolvedMeta ?? '',
        origin: 'env:GEMINI_API_KEY',
      };
    }

    const fromKeychain = async (): Promise<{ snapshot?: AgyAuthSnapshot; error?: string }> => {
      if (!keychainEnabled(env)) return {};
      let lastError: string | undefined;
      for (const entry of KEYCHAIN_ENTRIES) {
        const res = await getSecret(entry.service, entry.account);
        if (res.kind === 'error') {
          lastError = res.message;
          break;
        }
        if (res.kind === 'not_found') continue;
        const parsed = parseStoredTokenIdentity(res.value);
        if (!parsed) continue;
        return {
          snapshot: {
            source: 'keychain',
            ...(parsed.accountKey ? { accountKey: parsed.accountKey } : {}),
            ...(parsed.accountLabel ? { accountLabel: parsed.accountLabel } : {}),
            metadataFingerprint: resolvedMeta ?? '',
            origin: `keychain:${entry.label}`,
            ...(includeRawToken ? { rawTokenJson: parsed.normalizedJson } : {}),
          },
        };
      }
      return lastError ? { error: lastError } : {};
    };

    const fromFile = (): AgyAuthSnapshot | undefined => {
      const file = readFileToken(home);
      if (!file) return undefined;
      const parsed = parseStoredTokenIdentity(file.raw);
      if (!parsed) return undefined;
      return {
        source: 'file',
        ...(parsed.accountKey ? { accountKey: parsed.accountKey } : {}),
        ...(parsed.accountLabel ? { accountLabel: parsed.accountLabel } : {}),
        metadataFingerprint: resolvedMeta ?? '',
        origin: 'file',
        ...(includeRawToken ? { rawTokenJson: parsed.normalizedJson } : {}),
      };
    };

    if (agyForceFileStorageEnabled(env) || !keychainEnabled(env)) {
      const fileSnap = fromFile();
      if (fileSnap) return fileSnap;
      const kc = await fromKeychain();
      if (kc.snapshot) return kc.snapshot;
      if (kc.error || resolvedMeta === undefined) {
        return { source: 'error', metadataFingerprint: '', error: kc.error ?? 'keychain metadata unreadable' };
      }
      return { source: 'none', metadataFingerprint: resolvedMeta };
    }

    if (resolvedMeta === undefined) {
      return { source: 'error', metadataFingerprint: '', error: 'keychain metadata unreadable' };
    }
    const kc = await fromKeychain();
    if (kc.snapshot) return kc.snapshot;
    if (kc.error) {
      return { source: 'error', metadataFingerprint: '', error: kc.error };
    }
    return fromFile() ?? { source: 'none', metadataFingerprint: resolvedMeta };
  };

  return { readMetadataFingerprint, readActiveAuth };
}

function safeSymlink(target: string, linkPath: string): void {
  try {
    symlinkSync(target, linkPath);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== 'EEXIST' && code !== 'EACCES' && code !== 'EPERM') throw error;
  }
}

function isTokenFileName(name: string): boolean {
  return name.endsWith('-oauth-token') || name.endsWith('.oauth-token');
}

export interface PrepareAgyIsolatedHomeParams {
  realHome: string;
  targetHome: string;
  allowedParentDir: string;
  rawTokenJson: string;
  /** 纯文本调用不加载宿主 hooks、MCP、模型配置，也不共享会话目录。 */
  credentialsOnly?: boolean;
}

export interface PreparedAgyIsolatedHome {
  homeDir: string;
  tokenPath: string;
  envOverrides: Record<string, string>;
}

function assertSafeIsolatedHomePath(targetHome: string, allowedParentDir: string): void {
  const resolvedParent = resolve(allowedParentDir);
  const resolvedTarget = resolve(targetHome);
  const rel = relative(resolvedParent, resolvedTarget);
  if (!rel || rel.startsWith('..') || isAbsolute(rel)) {
    throw new Error(`拒绝操作越界的 agy 隔离目录：${targetHome}`);
  }
  const base = basename(resolvedTarget);
  if (base !== 'agy-home' && !base.startsWith('agy-home-')) {
    throw new Error(`拒绝操作非 agy 隔离目录：${targetHome}`);
  }
  // 校验控制父目录本身及其到 targetHome 之间的祖先均不是符号链接，防止词法路径看似合法实则逃逸到控制目录之外
  try {
    if (lstatSync(resolvedParent).isSymbolicLink()) {
      throw new Error(`拒绝操作位于符号链接父目录下的 agy 隔离目录：${targetHome}`);
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  const parts = rel.split(/[\\/]+/).filter(Boolean);
  let cursor = resolvedParent;
  for (let i = 0; i < parts.length - 1; i++) {
    cursor = join(cursor, parts[i]);
    try {
      if (lstatSync(cursor).isSymbolicLink()) {
        throw new Error(`拒绝穿越符号链接操作 agy 隔离目录：${targetHome}`);
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }
}

/** 逐段 lstatSync 核验无任何符号链接祖先后再删除隔离令牌，绝不跟随软链误删控制目录外文件 */
function unlinkTokenWithoutFollowingSymlinks(targetHome: string): void {
  let cursor = targetHome;
  for (const segment of ['', '.gemini', 'antigravity-cli']) {
    if (segment) cursor = join(cursor, segment);
    let st;
    try {
      st = lstatSync(cursor);
    } catch {
      return;
    }
    if (st.isSymbolicLink() || !st.isDirectory()) return;
  }
  const tokenFile = join(cursor, AGY_OAUTH_TOKEN_FILE);
  try {
    const st = lstatSync(tokenFile);
    if (st.isFile() && !st.isSymbolicLink()) unlinkSync(tokenFile);
  } catch { /* ignore absent token */ }
}

/**
 * 为单次 agy 运行准备隔离 HOME：
 * - 顶层共享 .gitconfig / .ssh / .config / .local / .agents / Library 等环境目录；
 * - `.gemini` 共享 config / rules / skills / plugins；
 * - `.gemini/antigravity-cli` 共享 conversations / brain / settings.json，
 *   但严格隔离 `*-oauth-token`、`cache` 与 `conversation_summaries.db*`（防 SQLite WAL 冲突）；
 * - 写入 0600 独立令牌文件并强制 `AGY_CLI_FORCE_FILE_TOKEN_STORAGE=true` + `SSH_CONNECTION`，
 *   保证子进程绝不反写 macOS 系统钥匙串。
 */
export function prepareAgyIsolatedHome(params: PrepareAgyIsolatedHomeParams): PreparedAgyIsolatedHome {
  const { realHome, targetHome, allowedParentDir, rawTokenJson } = params;
  assertSafeIsolatedHomePath(targetHome, allowedParentDir);

  cleanupAgyIsolatedHome(targetHome, allowedParentDir);
  mkdirSync(targetHome, { recursive: true, mode: 0o700 });
  if (!params.credentialsOnly) linkSharedAgyFiles(realHome, targetHome);
  const tokenPath = agyOAuthTokenPath(targetHome);
  mkdirSync(dirname(tokenPath), { recursive: true, mode: 0o700 });
  writeFileSync(tokenPath, rawTokenJson, { mode: 0o600 });

  return {
    homeDir: targetHome,
    tokenPath,
    envOverrides: {
      HOME: targetHome,
      AGY_CLI_FORCE_FILE_TOKEN_STORAGE: 'true',
      SSH_CONNECTION: '127.0.0.1 0 127.0.0.1 0',
    },
  };
}

function linkSharedAgyFiles(realHome: string, targetHome: string): void {
  const realGemini = join(realHome, '.gemini');
  const realCliDir = join(realGemini, 'antigravity-cli');
  const realConversations = join(realCliDir, 'conversations');
  const realBrain = join(realCliDir, 'brain');
  try {
    mkdirSync(realConversations, { recursive: true });
    mkdirSync(realBrain, { recursive: true });
  } catch { /* realHome may be read-only in restricted tests */ }

  if (existsSync(realHome)) {
    for (const name of readdirSync(realHome)) {
      if (name === '.gemini' || name === AGY_ISOLATED_HOME_OWNER_FILE) continue;
      safeSymlink(join(realHome, name), join(targetHome, name));
    }
  }

  const targetGemini = join(targetHome, '.gemini');
  mkdirSync(targetGemini, { recursive: true, mode: 0o700 });
  if (existsSync(realGemini)) {
    for (const name of readdirSync(realGemini)) {
      if (AGY_ISOLATED_SKIP_GEMINI_NAMES.has(name) || isTokenFileName(name)) continue;
      safeSymlink(join(realGemini, name), join(targetGemini, name));
    }
  }

  const targetCliDir = join(targetGemini, 'antigravity-cli');
  mkdirSync(targetCliDir, { recursive: true, mode: 0o700 });
  if (existsSync(realCliDir)) {
    for (const name of readdirSync(realCliDir)) {
      if (AGY_ISOLATED_SKIP_CLI_NAMES.has(name) || isTokenFileName(name)) continue;
      safeSymlink(join(realCliDir, name), join(targetCliDir, name));
    }
  }

  safeSymlink(realConversations, join(targetCliDir, 'conversations'));
  safeSymlink(realBrain, join(targetCliDir, 'brain'));
  mkdirSync(join(targetCliDir, 'cache'), { recursive: true, mode: 0o700 });
}

function removeTreeWithoutFollowingSymlinks(target: string): void {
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

/** 安全清理隔离 HOME：逐段校验无符号链接后先删令牌文件，再仅按 lstatSync 递归删除，绝不跟随任何符号链接进入真实 $HOME */
export function cleanupAgyIsolatedHome(targetHome: string, allowedParentDir: string): void {
  assertSafeIsolatedHomePath(targetHome, allowedParentDir);
  unlinkTokenWithoutFollowingSymlinks(targetHome);
  try {
    removeTreeWithoutFollowingSymlinks(targetHome);
  } catch { /* best-effort cleanup */ }
}

/** 启动或停机时清理因异常崩溃（如 SIGKILL）残留在 <baseDir>/agy-probe-homes/ 下的临时令牌隔离目录 */
export function cleanupOrphanAgyProbeHomes(baseDir: string, activeNames?: ReadonlySet<string>): number {
  const probesRoot = join(baseDir, AGY_PROBE_HOMES_DIR);
  if (!existsSync(probesRoot)) return 0;
  let cleaned = 0;
  try {
    for (const name of readdirSync(probesRoot)) {
      if (!name.startsWith('agy-home-') || activeNames?.has(name)) continue;
      cleanupAgyIsolatedHome(join(probesRoot, name), probesRoot);
      cleaned++;
    }
  } catch { /* best-effort sweep */ }
  return cleaned;
}

const activeProbeHomeNames = new Set<string>();

/** 为短生命周期 agy 探测命令（models / acp auth / usage / credits）临时创建隔离环境并在 finally 彻底清理 */
export async function withAgyIsolatedEnv<T>(params: {
  baseDir: string;
  command: readonly string[];
  env: NodeJS.ProcessEnv;
  adapter: AgyAuthAdapter;
  enabled: boolean;
  credentialsOnly?: boolean;
  preloadedAuth?: AgyAuthSnapshot;
  run: (env: NodeJS.ProcessEnv, auth: AgyAuthSnapshot) => Promise<T>;
}): Promise<T> {
  const { baseDir, command, env, adapter, enabled, preloadedAuth, run } = params;
  const usesApiKey = detectAgyUsesApiKey(command, env);
  const needRawToken = enabled && !usesApiKey;
  const auth = preloadedAuth && (!needRawToken || preloadedAuth.rawTokenJson || preloadedAuth.source === 'none' || preloadedAuth.source === 'api-key')
    ? preloadedAuth
    : await adapter.readActiveAuth({ env, includeRawToken: needRawToken });
  if (!needRawToken || !auth.rawTokenJson) {
    const fallbackEnv = enabled && !usesApiKey && auth.source === 'none' && !env.SSH_CONNECTION
      ? { ...env, SSH_CONNECTION: '127.0.0.1 0 127.0.0.1 0' }
      : env;
    return run(fallbackEnv, auth);
  }
  const realHome = env.HOME || homedir();
  const probesRoot = join(baseDir, AGY_PROBE_HOMES_DIR);
  mkdirSync(probesRoot, { recursive: true, mode: 0o700 });
  const dirName = `agy-home-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const targetHome = join(probesRoot, dirName);
  activeProbeHomeNames.add(dirName);
  try {
    const prepared = prepareAgyIsolatedHome({
      realHome,
      targetHome,
      allowedParentDir: probesRoot,
      rawTokenJson: auth.rawTokenJson,
      credentialsOnly: params.credentialsOnly,
    });
    return await run({ ...env, ...prepared.envOverrides }, auth);
  } finally {
    activeProbeHomeNames.delete(dirName);
    cleanupAgyIsolatedHome(targetHome, probesRoot);
  }
}

/** 供测试与停机清理检查当前进程内仍在使用的探测目录名 */
export function activeAgyProbeHomeNames(): ReadonlySet<string> {
  return activeProbeHomeNames;
}
