/**
 * 全 Agent 原生 MCP 统一盘点与安全读写核心服务（LocalMcpCatalog，T3）。
 *
 * 严格遵循红队安全与并发红线：
 * 1. 以各 Agent 原生配置文件为单一事实来源，首版绝不做 ACP 明文运行时注入、绝不建独立托管 JSON、
 *    绝不调用有副作用的 `prepareAccountEnvironment()`、绝不删除配置模拟启停开关；
 * 2. 保护内部协作边界：拒绝读写/覆盖 `armil-collab` 保留名及 `YANSHI_COLLAB_*` 内部环境变量；
 * 3. 全链路凭据脱敏：env、headers、args 密钥参数、URL userinfo/敏感 query、嵌套 auth、错误与诊断消息全量脱敏；
 * 4. 敏感字段编辑使用明确 `keep / replace / remove` 三态，当目标 `command` / `url` / `transport` 变更时，
 *    未经 `confirmCredentialRetarget: true` 严禁静默沿用旧凭据；
 * 5. 项目级与插件级来源首版一律只读；用户级写入走 `mcp-file-io.ts` 串行互斥锁 + 内容哈希乐观锁（冲突返脱敏 409）
 *    + `O_EXCL` 原子替换 + 非目标字段不变校验。
 */
import { createHash, createHmac, randomBytes } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { isAlias, isMap, isPair, isScalar, isSeq, parseDocument, type Document as YamlDocument } from 'yaml';
import type { EngineId } from './engines/types.js';
import {
  getMcpAdapterSpec,
  listBuiltinMcpAdapterSpecs,
  type McpAccountSharing,
  type McpConfigFormat,
  type McpConfigSourceSpec,
  type McpEngineAdapterSpec,
  type McpEngineManagementTier,
  type McpReloadBehavior,
  type McpToggleSupport,
  type McpTransportKind,
} from './mcp-adapters.js';
import {
  ABSENT_FINGERPRINT,
  DEFAULT_MAX_MCP_CONFIG_BYTES,
  McpFileConflictError,
  McpFileIoError,
  isPathWithinRoot,
  readConfigFileSnapshot,
  resolveCanonicalConfigPath,
  resolveCanonicalPath,
  updateConfigFileAtomic,
} from './mcp-file-io.js';
import {
  TomlEditError,
  deleteTomlMcpServer,
  parseTomlMcpServers,
  toggleTomlMcpServer,
  upsertTomlMcpServer,
} from './mcp-toml.js';
import { redactSessionSecrets } from './session.js';
import type { SkillProjectInfo } from './session-skills.js';

export type McpScope = 'user' | 'project' | 'plugin';

export interface McpRedactedEntry {
  key: string;
  isEnvRef: boolean;
  /** 仅当为 `${ENV_VAR}` 模板引用时原样展示，其余一律脱敏为 `••••••••` */
  preview: string;
  configured: boolean;
}

export interface DiscoveredMcpServer {
  id: string;
  engine: EngineId;
  name: string;
  scope: McpScope;
  transport: McpTransportKind;
  enabled: boolean;
  /** stdio 命令 */
  command?: string;
  /** 已脱敏的命令参数 */
  args?: string[];
  hasArgSecrets?: boolean;
  /** 参数是否包含明文凭据或环境变量引用（用于目标变更时的凭据改向确认） */
  hasArgCredentialRefs?: boolean;
  cwd?: string;
  /** 已脱敏的远程端点 URL */
  url?: string;
  hasUrlSecrets?: boolean;
  /** URL 是否包含明文凭据或环境变量模板引用（用于前端改向确认） */
  hasUrlCredentialRefs?: boolean;
  /** URL 中引用的安全环境变量名列表（仅变量名，不含明文值） */
  urlEnvRefs?: string[];
  bearerTokenEnvVar?: string;
  /** 已脱敏的环境变量列表（绝不回显明文值） */
  env: McpRedactedEntry[];
  /** 已脱敏的 HTTP 请求头列表（绝不回显明文值） */
  headers: McpRedactedEntry[];
  /** 仅记录环境变量名引用的头（Codex env_http_headers） */
  envHeaders?: Array<{ header: string; envVar: string }>;
  /** 原条目是否包含原生扩展认证字段（如 oauth / auth / apiKey），用于前端同步判定改向确认 */
  hasNativeAuth?: boolean;
  /** 配置文件展示路径与真实路径 */
  configPath: string;
  resolvedConfigPath: string;
  configFormat: McpConfigFormat;
  /** 乐观锁内容指纹（编辑/启停/删除时必须回传） */
  configFingerprint: string;
  /** 不可逆进程内随机密钥 HMAC 目标摘要（用于 409 刷新检测脱敏 URL/参数是否被外部修改，零凭据泄露） */
  targetFingerprint?: string;
  projectId?: string;
  pluginId?: string;
  writable: boolean;
  toggleCapability: McpToggleSupport;
  readOnlyReason?: string;
  loadError?: string;
}

export interface McpDiagnostic {
  engine: EngineId;
  path: string;
  message: string;
}

export interface McpEngineSummary {
  engine: EngineId;
  displayName: string;
  shortName: string;
  iconKey: string;
  enabled: boolean;
  installed: boolean;
  tier: McpEngineManagementTier;
  discover: boolean;
  nativeWrite: boolean;
  nativeToggle: McpToggleSupport;
  supportedTransports: McpTransportKind[];
  supportsCwd: boolean;
  reloadBehavior: McpReloadBehavior;
  accountSharing: McpAccountSharing;
  accountSharingNote: string;
  unsupportedReason?: string;
  /** 用户级默认配置文件路径与乐观锁指纹（用于新建 MCP） */
  userConfigPath?: string;
  userConfigExists: boolean;
  userConfigFingerprint: string;
  userConfigWritable: boolean;
  userConfigReadOnlyReason?: string;
  counts: {
    total: number;
    enabled: number;
    disabled: number;
    errors: number;
  };
}

export interface CockpitMcpSnapshot {
  projects: Array<{ id: string; name: string }>;
  selectedProjectId?: string;
  engines: McpEngineSummary[];
  servers: DiscoveredMcpServer[];
  diagnostics: McpDiagnostic[];
  version: string;
  scannedAt: string;
}

export interface McpEngineDescriptorInput {
  engine: EngineId;
  displayName: string;
  shortName: string;
  iconKey: string;
  enabled: boolean;
  installed: boolean;
}

export interface McpSecretFieldMutation {
  key: string;
  action: 'keep' | 'replace' | 'remove';
  value?: string;
}

export interface McpUpsertRequest {
  engine: EngineId;
  name: string;
  /** 明确区分新建与更新（必填）：create 禁止覆盖已有同名项（409），update 禁止重建已删除项（404） */
  mode: 'create' | 'update';
  expectedFingerprint: string;
  transport: McpTransportKind;
  enabled?: boolean;
  command?: string;
  /** 仅当 `argsAction !== 'keep'` 时替换原参数；若编辑已有带密钥参数的条目且命令未变，可传 `argsAction: 'keep'` 保留原参数 */
  args?: string[];
  argsAction?: 'keep' | 'replace';
  cwd?: string;
  url?: string;
  /** 编辑已有含 URL 敏感查询/认证信息的条目且未改地址时可传 `'keep'` */
  urlAction?: 'keep' | 'replace';
  bearerTokenEnvVar?: string;
  env?: McpSecretFieldMutation[];
  headers?: McpSecretFieldMutation[];
  /** 当目标执行命令/参数/目录/地址变化且仍保留旧凭据或原生认证时，必须显式确认 */
  confirmCredentialRetarget?: boolean;
  /** 已知项目列表（用于写锁内校验物理路径不落入项目工作区或只读配置） */
  projects?: readonly SkillProjectInfo[];
}

export interface McpToggleRequest {
  engine: EngineId;
  serverId?: string;
  name: string;
  enabled: boolean;
  expectedFingerprint: string;
  projects?: readonly SkillProjectInfo[];
}

export interface McpDeleteRequest {
  engine: EngineId;
  serverId?: string;
  name: string;
  expectedFingerprint: string;
  projects?: readonly SkillProjectInfo[];
}

export interface McpMutationResult {
  engine: EngineId;
  name: string;
  configPath: string;
  fingerprint: string;
  notice: string;
  server?: DiscoveredMcpServer;
}

export class McpCatalogError extends Error {
  constructor(readonly status: number, message: string, readonly code?: string) {
    super(message);
    this.name = 'McpCatalogError';
  }
}

const RESERVED_SERVER_NAMES = new Set(['armil-collab']);
const RESERVED_ENV_PREFIX = 'YANSHI_COLLAB_';
const RESERVED_ENV_REF_RE = /\bYANSHI_COLLAB_[A-Za-z0-9_]*\b/i;
const SERVER_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._:@/-]{0,127}$/;
const ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;
const HEADER_KEY_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const ENV_TEMPLATE_ONLY_RE = /^\$\{(?:env:)?[A-Za-z_][A-Za-z0-9_]{0,127}\}$/;
const BRACED_ENV_REF_EXTRACT_RE = /\$\{(?:env:)?([A-Za-z_][A-Za-z0-9_]{0,127})\}/g;
const ENV_REF_IN_TEXT_RE = /\$\{(?:env:)?[A-Za-z_][A-Za-z0-9_]{0,127}\}|\$[A-Za-z_][A-Za-z0-9_]{0,127}\b/;
const ENV_REF_EXTRACT_RE = /\$\{(?:env:)?([A-Za-z_][A-Za-z0-9_]{0,127})\}|\$([A-Za-z_][A-Za-z0-9_]{0,127})\b/g;
const FORBIDDEN_SECRET_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const MASKED_PLACEHOLDER = '••••••••';
const ARG_MASK_TOKEN = '***';
const SOURCE_BOUND_FP_PREFIX = 'v1:';

// 检测正则（无 g 标志，避免 lastIndex 漂移）与替换正则（带 g 标志）严格分离
const GENERIC_FLAG_EQ_RE = /^(--?[A-Za-z0-9_-]+)=(.+)$/;
const GENERIC_FLAG_NAME_RE = /^--?[A-Za-z0-9_-]+$/;
const HEADER_ARG_FLAG_NAME_RE = /^(?:-H|--header)$/i;
const HEADER_ARG_FLAG_EQ_RE = /^(--header|-H)=(.+)$/i;
const HEADER_ARG_SHORT_ATTACHED_RE = /^(-H)(.+)$/;
const INLINE_KV_ARG_RE = /^([A-Za-z_][A-Za-z0-9_.-]{1,127})=(.+)$/;
const INLINE_SECRET_TOKEN_TEST_RE = /\b(?:sk-[A-Za-z0-9_-]{12,}|ghp_[A-Za-z0-9]{20,}|gho_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|glpat-[A-Za-z0-9_-]{16,}|xox[baprs]-[A-Za-z0-9-]{12,}|AIza[0-9A-Za-z_-]{20,}|AKIA[0-9A-Z]{16}|eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}(?:\.[A-Za-z0-9_-]{4,})?)\b/;
const INLINE_SECRET_TOKEN_REPLACE_RE = /\b(?:sk-[A-Za-z0-9_-]{12,}|ghp_[A-Za-z0-9]{20,}|gho_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|glpat-[A-Za-z0-9_-]{16,}|xox[baprs]-[A-Za-z0-9-]{12,}|AIza[0-9A-Za-z_-]{20,}|AKIA[0-9A-Z]{16}|eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}(?:\.[A-Za-z0-9_-]{4,})?)\b/g;
const AUTH_SCHEME_TEST_RE = /\b(?:Bearer|Basic|Token)\s+[A-Za-z0-9._~+/=-]{4,}/i;
const AUTH_SCHEME_REPLACE_RE = /\b(Bearer|Basic|Token)\s+[A-Za-z0-9._~+/=-]{4,}/gi;
const EMBEDDED_URL_REPLACE_RE = /(?:https?|wss?|postgres(?:ql)?|mysql|mongodb(?:\+srv)?|redis|amqp):\/\/[^\s'"<>]+/gi;
const EMBEDDED_URL_TEST_RE = /(?:https?|wss?|postgres(?:ql)?|mysql|mongodb(?:\+srv)?|redis|amqp):\/\/[^\s'"<>]+/i;
const NATIVE_AUTH_FIELD_RE = /^(?:oauth|oauth_?config|auth|authentication|client_?secret|clientSecret|api_?key|apiKey|token|access_?token|accessToken|refresh_?token|refreshToken|credentials|bearer_?token|bearerToken|bearer_?token_?env_?var|bearerTokenEnvVar|env_?vars|envVars|env_?http_?headers|envHttpHeaders)$/i;

const SENSITIVE_KEY_TOKENS = new Set([
  'token', 'apikey', 'key', 'secret', 'password', 'passwd', 'pwd',
  'auth', 'authorization', 'bearer', 'pat', 'credential', 'credentials', 'cred',
  'cookie', 'session', 'jwt', 'sig', 'signature', 'pass', 'passphrase',
]);
const COMPACT_SENSITIVE_KEY_ALIASES = new Set([
  'accesstoken', 'refreshtoken', 'idtoken', 'authtoken', 'sessiontoken', 'bearertoken',
  'apitoken', 'oauthtoken', 'clientsecret', 'appsecret', 'apisecret', 'webhooksecret',
  'signingsecret', 'sharedsecret', 'privatekey', 'secretkey', 'accesskey', 'signingkey',
  'masterkey', 'encryptionkey', 'sessionid', 'sessionkey', 'authkey', 'authheader',
  'userpassword', 'dbpassword', 'rootpassword', 'adminpassword', 'githubpat', 'gitlabpat',
  'personalaccesstoken', 'basicauth', 'bearerauth',
]);
const SENSITIVE_COMPOUND_TOKEN_RE = /(?:token|secret|password|passwd|credential|apikey|privatekey|signingkey|passphrase)$/i;

const NON_SENSITIVE_HEADER_NAMES = new Set([
  'accept',
  'accept-charset',
  'accept-encoding',
  'accept-language',
  'cache-control',
  'connection',
  'content-language',
  'content-length',
  'content-type',
  'origin',
  'pragma',
  'referer',
  'user-agent',
  'x-request-id',
  'x-correlation-id',
]);

/** 按分隔符/驼峰完整分词 + 紧凑型复合凭据别名识别敏感键名，避免 author/path/design 等普通路由参数误匹配 */
function tokenizeParamKey(key: string): string[] {
  return key
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1_$2')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
}

function isSensitiveParamKey(key: string): boolean {
  const compact = key.toLowerCase().replace(/[^a-z0-9]/g, '');
  if (COMPACT_SENSITIVE_KEY_ALIASES.has(compact) || SENSITIVE_COMPOUND_TOKEN_RE.test(compact)) {
    return true;
  }
  const tokens = tokenizeParamKey(key);
  return tokens.some(tok =>
    SENSITIVE_KEY_TOKENS.has(tok)
    || COMPACT_SENSITIVE_KEY_ALIASES.has(tok)
    || SENSITIVE_COMPOUND_TOKEN_RE.test(tok),
  );
}

function extractBracedEnvRefsFromSafeText(text: string, out: Set<string>): void {
  const decoded = tryDecodeUriSafe(text);
  if (INLINE_SECRET_TOKEN_TEST_RE.test(decoded) || AUTH_SCHEME_TEST_RE.test(decoded)) return;
  for (const candidate of [text, decoded]) {
    for (const m of candidate.matchAll(BRACED_ENV_REF_EXTRACT_RE)) {
      const name = m[1];
      if (name && isSafeEnvVarNameForDisplay(name)) out.add(name);
    }
  }
}

/**
 * 仅从 URL 的非敏感区域提取显式 `${VAR}` / `${env:VAR}` 模板变量名：
 * 绝不扫描 userinfo 密码、敏感查询参数、敏感 fragment 或裸 `$SUFFIX`，杜绝凭据片段经元数据泄露。
 */
function extractSafeUrlEnvRefs(rawUrl: string): string[] {
  const names = new Set<string>();
  let parsed: URL;
  try { parsed = new URL(rawUrl.trim()); } catch { return []; }
  for (const seg of parsed.pathname.split('/')) {
    if (!seg) continue;
    extractBracedEnvRefsFromSafeText(seg, names);
  }
  for (const [k, v] of parsed.searchParams.entries()) {
    if (isSensitiveParamKey(k)) continue;
    extractBracedEnvRefsFromSafeText(v, names);
  }
  if (parsed.hash) {
    const body = parsed.hash.startsWith('#') ? parsed.hash.slice(1) : parsed.hash;
    const qIdx = body.indexOf('?');
    if (qIdx >= 0) {
      extractBracedEnvRefsFromSafeText(body.slice(0, qIdx), names);
      const params = new URLSearchParams(body.slice(qIdx + 1));
      for (const [k, v] of params.entries()) {
        if (isSensitiveParamKey(k)) continue;
        extractBracedEnvRefsFromSafeText(v, names);
      }
    } else if (body.includes('=')) {
      const params = new URLSearchParams(body);
      for (const [k, v] of params.entries()) {
        if (isSensitiveParamKey(k)) continue;
        extractBracedEnvRefsFromSafeText(v, names);
      }
    } else if (body) {
      extractBracedEnvRefsFromSafeText(body, names);
    }
  }
  return [...names];
}

function computeOpaqueTargetFingerprint(raw: RawParsedServer, hmacKey: Buffer): string {
  const canonical = JSON.stringify([
    raw.transport,
    (raw.command ?? '').trim(),
    raw.args ?? [],
    (raw.cwd ?? '').trim(),
    (raw.url ?? '').trim(),
  ]);
  return createHmac('sha256', hmacKey).update(canonical, 'utf8').digest('hex').slice(0, 24);
}

function extractEnvRefNames(texts: readonly string[] | undefined): Set<string> {
  const names = new Set<string>();
  if (!texts) return names;
  for (const text of texts) {
    for (const m of text.matchAll(ENV_REF_EXTRACT_RE)) {
      const name = m[1] || m[2];
      if (name) names.add(name);
    }
  }
  return names;
}

function tryDecodeUriSafe(text: string): string {
  try { return decodeURIComponent(text); } catch { return text; }
}

function computeSourcePathHash(logicalPath: string, realPath: string): string {
  return createHash('sha256')
    .update(JSON.stringify([resolve(logicalPath), realPath]), 'utf8')
    .digest('hex')
    .slice(0, 16);
}

function makeSourceBoundFingerprint(logicalPath: string, realPath: string, contentFingerprint: string): string {
  return `${SOURCE_BOUND_FP_PREFIX}${computeSourcePathHash(logicalPath, realPath)}:${contentFingerprint}`;
}

function parseSourceBoundFingerprint(expected: string): { pathHash: string; contentFingerprint: string } {
  if (!expected.startsWith(SOURCE_BOUND_FP_PREFIX)) {
    throw new McpCatalogError(409, '配置文件来源指纹无效或已过期，请刷新后重试', 'MCP_CONFIG_SOURCE_CHANGED');
  }
  const rest = expected.slice(SOURCE_BOUND_FP_PREFIX.length);
  const sepIdx = rest.indexOf(':');
  if (sepIdx <= 0 || sepIdx === rest.length - 1) {
    throw new McpCatalogError(409, '配置文件来源指纹无效或已过期，请刷新后重试', 'MCP_CONFIG_SOURCE_CHANGED');
  }
  return {
    pathHash: rest.slice(0, sepIdx),
    contentFingerprint: rest.slice(sepIdx + 1),
  };
}

function containsRedactionPlaceholder(text: string): boolean {
  return text.includes(MASKED_PLACEHOLDER)
    || text.includes(ARG_MASK_TOKEN)
    || /\[REDACTED\]/i.test(text);
}

function hasNativeAuthFields(raw: Record<string, unknown> | undefined): boolean {
  if (!raw) return false;
  for (const [k, v] of Object.entries(raw)) {
    if (!NATIVE_AUTH_FIELD_RE.test(k)) continue;
    if (v === undefined || v === null || v === false || v === '') continue;
    if (Array.isArray(v) && v.length === 0) continue;
    if (typeof v === 'object' && !Array.isArray(v) && Object.keys(v as Record<string, unknown>).length === 0) continue;
    return true;
  }
  return false;
}

function assertNoReservedCollabReferences(value: unknown, pathLabel = '配置'): void {
  if (typeof value === 'string') {
    if (RESERVED_ENV_REF_RE.test(value)) {
      throw new McpCatalogError(400, `${pathLabel} 引用了 Armil 内部协作保留环境变量（YANSHI_COLLAB_*），已拒绝写入`, 'RESERVED_COLLAB_ENV_FORBIDDEN');
    }
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) assertNoReservedCollabReferences(item, pathLabel);
    return;
  }
  if (isPlainObject(value)) {
    for (const [k, v] of Object.entries(value)) {
      if (k.toUpperCase().startsWith(RESERVED_ENV_PREFIX) || RESERVED_ENV_REF_RE.test(k)) {
        throw new McpCatalogError(400, `${pathLabel} 包含 Armil 内部协作保留键（YANSHI_COLLAB_*），已拒绝写入`, 'RESERVED_COLLAB_ENV_FORBIDDEN');
      }
      assertNoReservedCollabReferences(v, pathLabel);
    }
  }
}

function hashShort(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex').slice(0, 12);
}

function makeMcpId(engine: EngineId, scope: McpScope, name: string, configPath: string, pluginId?: string): string {
  return `${engine}:${scope}:${pluginId ?? ''}:${name}:${hashShort(configPath)}`;
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return false;
  const proto = Object.getPrototypeOf(v);
  return proto === null || proto === Object.prototype;
}

function stableCanonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableCanonicalJson).join(',')}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([k, v]) => `${JSON.stringify(k)}:${stableCanonicalJson(v)}`);
  return `{${entries.join(',')}}`;
}

/** 强力脱敏任意错误/诊断文本，防止异常上下文泄露明文凭据 */
export function sanitizeMcpDiagnostic(raw: string): string {
  const step1 = redactSessionSecrets(raw);
  const step2 = step1
    .replace(INLINE_SECRET_TOKEN_REPLACE_RE, ARG_MASK_TOKEN)
    .replace(/(Bearer|Basic|Token)\s+[A-Za-z0-9._~+/=-]{4,}/gi, `$1 ${ARG_MASK_TOKEN}`)
    .replace(/([A-Za-z][A-Za-z0-9+.-]*:\/\/)([^/\s:@]+):([^/\s@]+)@/gi, `$1${ARG_MASK_TOKEN}:${ARG_MASK_TOKEN}@`);
  return step2.length > 240 ? `${step2.slice(0, 239)}…` : step2;
}

function sortQueryPairsPreservingSameKeyOrder(pairs: Array<[string, string]>): Array<[string, string]> {
  return pairs
    .map((pair, idx) => ({ pair, idx }))
    .sort((a, b) => (a.pair[0] === b.pair[0] ? a.idx - b.idx : a.pair[0].localeCompare(b.pair[0])))
    .map(item => item.pair);
}

function sanitizeUrlPathname(rawPathname: string): { pathname: string; hasSecrets: boolean } {
  let hasSecrets = false;
  const segments = rawPathname.split('/').map(seg => {
    if (!seg) return seg;
    const decoded = tryDecodeUriSafe(seg);
    const hasInline = INLINE_SECRET_TOKEN_TEST_RE.test(decoded) || AUTH_SCHEME_TEST_RE.test(decoded);
    if (!hasInline) return seg;
    hasSecrets = true;
    const masked = decoded
      .replace(INLINE_SECRET_TOKEN_REPLACE_RE, ARG_MASK_TOKEN)
      .replace(AUTH_SCHEME_REPLACE_RE, `$1 ${ARG_MASK_TOKEN}`);
    return encodeURIComponent(masked).replace(/%2A/gi, '*');
  });
  return { pathname: segments.join('/'), hasSecrets };
}

function sanitizeUrlFragment(rawHash: string): { hash: string; identityHash: unknown; hasSecrets: boolean } {
  if (!rawHash) return { hash: '', identityHash: '', hasSecrets: false };
  const body = rawHash.startsWith('#') ? rawHash.slice(1) : rawHash;
  if (!body) return { hash: '', identityHash: '', hasSecrets: false };
  let hasSecrets = false;

  const maskInlineDecoded = (text: string): string => {
    const decoded = tryDecodeUriSafe(text);
    const maskedDecoded = decoded
      .replace(INLINE_SECRET_TOKEN_REPLACE_RE, ARG_MASK_TOKEN)
      .replace(AUTH_SCHEME_REPLACE_RE, `$1 ${ARG_MASK_TOKEN}`);
    if (maskedDecoded !== decoded) {
      hasSecrets = true;
      return maskedDecoded;
    }
    const maskedRaw = text
      .replace(INLINE_SECRET_TOKEN_REPLACE_RE, ARG_MASK_TOKEN)
      .replace(AUTH_SCHEME_REPLACE_RE, `$1 ${ARG_MASK_TOKEN}`);
    if (maskedRaw !== text) hasSecrets = true;
    return maskedRaw;
  };

  const qIdx = body.indexOf('?');
  if (qIdx >= 0) {
    const hashPath = maskInlineDecoded(body.slice(0, qIdx));
    const params = new URLSearchParams(body.slice(qIdx + 1));
    const cleanParams = new URLSearchParams();
    const idPairs: Array<[string, string]> = [];
    for (const [k, v] of params.entries()) {
      const decV = tryDecodeUriSafe(v);
      if (isSensitiveParamKey(k) || INLINE_SECRET_TOKEN_TEST_RE.test(decV) || AUTH_SCHEME_TEST_RE.test(decV)) {
        hasSecrets = true;
        cleanParams.append(k, ARG_MASK_TOKEN);
        idPairs.push([k, '<secret>']);
      } else {
        cleanParams.append(k, v);
        idPairs.push([k, v]);
      }
    }
    const sorted = sortQueryPairsPreservingSameKeyOrder(idPairs);
    const qStr = cleanParams.toString();
    return {
      hash: `#${hashPath}${qStr ? `?${qStr}` : ''}`,
      identityHash: [hashPath, sorted],
      hasSecrets,
    };
  }

  if (body.includes('=')) {
    const params = new URLSearchParams(body);
    const cleanParams = new URLSearchParams();
    const idPairs: Array<[string, string]> = [];
    for (const [k, v] of params.entries()) {
      const decV = tryDecodeUriSafe(v);
      if (isSensitiveParamKey(k) || INLINE_SECRET_TOKEN_TEST_RE.test(decV) || AUTH_SCHEME_TEST_RE.test(decV)) {
        hasSecrets = true;
        cleanParams.append(k, ARG_MASK_TOKEN);
        idPairs.push([k, '<secret>']);
      } else {
        cleanParams.append(k, v);
        idPairs.push([k, v]);
      }
    }
    const sorted = sortQueryPairsPreservingSameKeyOrder(idPairs);
    return {
      hash: `#${cleanParams.toString()}`,
      identityHash: sorted,
      hasSecrets,
    };
  }

  const masked = maskInlineDecoded(body);
  return { hash: `#${masked}`, identityHash: masked, hasSecrets };
}

/** 脱敏远程 MCP URL（移除 userinfo 密码、路径内令牌、敏感查询参数与 URL 编码 fragment 凭据，并输出无碰撞结构化身份键） */
export function sanitizeMcpUrl(rawUrl: string): { url: string; hasSecrets: boolean; identityKey: string } {
  const trimmed = rawUrl.trim();
  let hasSecrets = false;
  try {
    const parsed = new URL(trimmed);
    if (parsed.username || parsed.password) {
      hasSecrets = true;
      parsed.username = ARG_MASK_TOKEN;
      parsed.password = '';
    }
    const rawPathname = parsed.pathname;
    const pathRes = sanitizeUrlPathname(rawPathname);
    if (pathRes.hasSecrets) {
      hasSecrets = true;
      parsed.pathname = pathRes.pathname;
    }
    const cleanParams = new URLSearchParams();
    const identityQueryPairs: Array<[string, string]> = [];
    for (const [k, v] of parsed.searchParams.entries()) {
      const decV = tryDecodeUriSafe(v);
      const isSecretParam = isSensitiveParamKey(k)
        || INLINE_SECRET_TOKEN_TEST_RE.test(decV)
        || AUTH_SCHEME_TEST_RE.test(decV);
      if (isSecretParam) {
        hasSecrets = true;
        cleanParams.append(k, ARG_MASK_TOKEN);
        identityQueryPairs.push([k, '<secret>']);
      } else {
        cleanParams.append(k, v);
        identityQueryPairs.push([k, v]);
      }
    }
    parsed.search = cleanParams.toString() ? `?${cleanParams.toString()}` : '';
    const frag = sanitizeUrlFragment(parsed.hash);
    if (frag.hasSecrets) hasSecrets = true;
    parsed.hash = frag.hash;

    const sortedQuery = sortQueryPairsPreservingSameKeyOrder(identityQueryPairs);
    // 内部目标身份基于脱敏前规范化路径 rawPathname 计算（绝不向外暴露），防止两个不同含凭据路径碰撞为同一身份
    const identityKey = JSON.stringify([
      parsed.protocol,
      parsed.host,
      rawPathname,
      sortedQuery,
      frag.identityHash,
    ]);
    return { url: parsed.toString(), hasSecrets, identityKey };
  } catch {
    const masked = sanitizeMcpDiagnostic(trimmed);
    return { url: masked, hasSecrets: masked !== trimmed, identityKey: JSON.stringify(['raw', trimmed]) };
  }
}

function redactHeaderArgValue(headerSpec: string): { text: string; masked: boolean } {
  const sepIdx = headerSpec.search(/[:=]/);
  if (sepIdx <= 0) {
    const maskedInline = headerSpec
      .replace(INLINE_SECRET_TOKEN_REPLACE_RE, ARG_MASK_TOKEN)
      .replace(AUTH_SCHEME_REPLACE_RE, `$1 ${ARG_MASK_TOKEN}`);
    return { text: maskedInline, masked: maskedInline !== headerSpec };
  }
  const sep = headerSpec[sepIdx];
  const headerName = headerSpec.slice(0, sepIdx).trim();
  const headerVal = headerSpec.slice(sepIdx + 1).trim();
  if (!headerVal || ENV_TEMPLATE_ONLY_RE.test(headerVal)) {
    return { text: headerSpec, masked: false };
  }
  // 除极少数明确非敏感标准头外，所有自定义请求头值（支持 : 与 = 分隔符）一律默认脱敏
  const isKnownNonSensitive = NON_SENSITIVE_HEADER_NAMES.has(headerName.toLowerCase())
    && !AUTH_SCHEME_TEST_RE.test(headerVal)
    && !INLINE_SECRET_TOKEN_TEST_RE.test(headerVal);
  if (isKnownNonSensitive) return { text: headerSpec, masked: false };
  return { text: `${headerName}${sep === ':' ? ': ' : '='}${ARG_MASK_TOKEN}`, masked: true };
}

/** 独立判断参数数组是否包含明文凭据或环境变量凭据引用（区分“允许展示变量名”与“受改向保护”） */
export function argsContainCredentialRefs(args: readonly string[] | undefined): boolean {
  if (!args?.length) return false;
  if (sanitizeMcpArgs(args).hasSecrets) return true;
  return args.some(arg => ENV_REF_IN_TEXT_RE.test(arg));
}

function urlContainsCredentialRefs(rawUrl: string | undefined): boolean {
  if (!rawUrl) return false;
  if (sanitizeMcpUrl(rawUrl).hasSecrets) return true;
  return ENV_REF_IN_TEXT_RE.test(rawUrl);
}

function redactEmbeddedUrlsInText(text: string): { text: string; masked: boolean } {
  if (!EMBEDDED_URL_TEST_RE.test(text)) return { text, masked: false };
  let masked = false;
  const next = text.replace(EMBEDDED_URL_REPLACE_RE, match => {
    const res = sanitizeMcpUrl(match);
    if (res.hasSecrets) {
      masked = true;
      return res.url;
    }
    return match;
  });
  return { text: next, masked };
}

/** 脱敏 stdio args 里的敏感 flag 参数、请求头、内嵌 URL、内联 KV、Bearer 与知名 token 前缀 */
export function sanitizeMcpArgs(args: readonly string[]): { args: string[]; hasSecrets: boolean } {
  const out: string[] = [];
  let hasSecrets = false;
  let maskNextMode: 'none' | 'secret' | 'header' = 'none';
  for (const raw of args) {
    if (maskNextMode === 'secret') {
      maskNextMode = 'none';
      if (ENV_TEMPLATE_ONLY_RE.test(raw.trim())) {
        out.push(raw);
      } else {
        hasSecrets = true;
        out.push(ARG_MASK_TOKEN);
      }
      continue;
    }
    if (maskNextMode === 'header') {
      maskNextMode = 'none';
      const redactedHeader = redactHeaderArgValue(raw);
      if (redactedHeader.masked) {
        hasSecrets = true;
        out.push(redactedHeader.text);
        continue;
      }
    }
    const headerEq = HEADER_ARG_FLAG_EQ_RE.exec(raw);
    if (headerEq) {
      const redactedHeader = redactHeaderArgValue(headerEq[2]);
      if (redactedHeader.masked) {
        hasSecrets = true;
        out.push(`${headerEq[1]}=${redactedHeader.text}`);
        continue;
      }
    }
    if (HEADER_ARG_FLAG_NAME_RE.test(raw)) {
      maskNextMode = 'header';
      out.push(raw);
      continue;
    }
    const shortHeaderAttached = HEADER_ARG_SHORT_ATTACHED_RE.exec(raw);
    if (shortHeaderAttached && !shortHeaderAttached[2].startsWith('=')) {
      const redactedHeader = redactHeaderArgValue(shortHeaderAttached[2]);
      if (redactedHeader.masked) {
        hasSecrets = true;
        out.push(`${shortHeaderAttached[1]}${redactedHeader.text}`);
        continue;
      }
    }
    const eqMatch = GENERIC_FLAG_EQ_RE.exec(raw);
    if (eqMatch && isSensitiveParamKey(eqMatch[1].replace(/^-+/, ''))) {
      const val = eqMatch[2];
      if (ENV_TEMPLATE_ONLY_RE.test(val.trim())) {
        out.push(raw);
      } else {
        hasSecrets = true;
        out.push(`${eqMatch[1]}=${ARG_MASK_TOKEN}`);
      }
      continue;
    }
    if (GENERIC_FLAG_NAME_RE.test(raw) && isSensitiveParamKey(raw.replace(/^-+/, ''))) {
      maskNextMode = 'secret';
      out.push(raw);
      continue;
    }
    const kvMatch = INLINE_KV_ARG_RE.exec(raw);
    if (kvMatch && isSensitiveParamKey(kvMatch[1]) && !ENV_TEMPLATE_ONLY_RE.test(kvMatch[2].trim())) {
      hasSecrets = true;
      out.push(`${kvMatch[1]}=${ARG_MASK_TOKEN}`);
      continue;
    }

    let current = raw;
    const urlRes = redactEmbeddedUrlsInText(current);
    if (urlRes.masked) {
      hasSecrets = true;
      current = urlRes.text;
    }
    const maskedInline = current
      .replace(INLINE_SECRET_TOKEN_REPLACE_RE, ARG_MASK_TOKEN)
      .replace(/(Bearer|Basic|Token)\s+[A-Za-z0-9._~+/=-]{4,}/gi, `$1 ${ARG_MASK_TOKEN}`);
    if (maskedInline !== current) {
      hasSecrets = true;
      out.push(maskedInline);
    } else {
      out.push(current);
    }
  }
  return { args: out, hasSecrets };
}

function redactKeyValueMap(map: Record<string, string> | undefined): McpRedactedEntry[] {
  if (!map) return [];
  return Object.entries(map)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([key, value]) => {
      const isEnvRef = ENV_TEMPLATE_ONLY_RE.test(value.trim());
      return {
        key,
        isEnvRef,
        preview: isEnvRef ? value.trim() : MASKED_PLACEHOLDER,
        configured: true,
      };
    });
}

function stripJsonComments(raw: string): { stripped: string; hadComments: boolean } {
  let out = '';
  let inString = false;
  let escaped = false;
  let hadComments = false;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    const next = raw[i + 1];
    if (inString) {
      out += ch;
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
      continue;
    }
    if (ch === '/' && next === '/') {
      hadComments = true;
      while (i < raw.length && raw[i] !== '\n') i++;
      if (i < raw.length) out += '\n';
      continue;
    }
    if (ch === '/' && next === '*') {
      hadComments = true;
      i += 2;
      while (i < raw.length && !(raw[i] === '*' && raw[i + 1] === '/')) {
        if (raw[i] === '\n') out += '\n';
        i++;
      }
      i++;
      continue;
    }
    out += ch;
  }
  // 容忍 JSONC 尾逗号
  const withoutTrailingCommas = out.replace(/,(\s*[}\]])/g, '$1');
  if (withoutTrailingCommas !== out) hadComments = true;
  return { stripped: withoutTrailingCommas, hadComments };
}

/** 精确十进制规整：用于校验任意 JSON/YAML 数字（整数、普通/前导小数、科学计数法）经 JS Number 往返后是否完全无损 */
function normalizeDecimalNumber(raw: string): { neg: boolean; digits: string; exp: bigint } | null {
  const m = /^([+-])?(?:(\d+)(?:\.(\d*))?|\.(\d+))(?:[eE]([+-]?\d+))?$/.exec(raw.trim());
  if (!m) return null;
  const neg = m[1] === '-';
  const intPart = m[2] ?? '0';
  const fracPart = m[3] ?? m[4] ?? '';
  const rawExp = m[5] ? BigInt(m[5]) : 0n;
  let combined = `${intPart}${fracPart}`.replace(/^0+/, '');
  if (!combined) return { neg: false, digits: '0', exp: 0n };
  let exp = rawExp - BigInt(fracPart.length);
  const trimmedRight = combined.replace(/0+$/, '');
  exp += BigInt(combined.length - trimmedRight.length);
  combined = trimmedRight;
  return { neg, digits: combined, exp };
}

function numberLiteralRoundTripsLosslessly(rawToken: string, parsedNum: number): boolean {
  if (!Number.isFinite(parsedNum)) return false;
  const a = normalizeDecimalNumber(rawToken);
  const b = normalizeDecimalNumber(String(parsedNum));
  if (!a || !b) return false;
  return a.neg === b.neg && a.digits === b.digits && a.exp === b.exp;
}

/**
 * 词法检查 JSON 是否可经 JSON.parse / JSON.stringify 无损往返：
 * 1. 检测任意对象层级中的重复键（避免静默丢弃早先字段）；
 * 2. 检测任意整数、小数或科学计数法数字经 IEEE-754 Number 转换后的精度损失或溢出（如 9007199254740993e0、1e400、0.1234567890123456789）。
 */
function checkJsonLosslessWritable(content: string): string | undefined {
  let i = 0;
  const n = content.length;
  const skipWs = (): void => {
    while (i < n && (content[i] === ' ' || content[i] === '\t' || content[i] === '\r' || content[i] === '\n')) i++;
  };
  const readStringToken = (): string | null => {
    if (content[i] !== '"') return null;
    const start = i++;
    while (i < n) {
      const ch = content[i++];
      if (ch === '\\') {
        if (i >= n) return null;
        i++;
      } else if (ch === '"') {
        return content.slice(start, i);
      }
    }
    return null;
  };
  const scanValue = (): string | undefined => {
    skipWs();
    if (i >= n) return undefined;
    const ch = content[i];
    if (ch === '{') {
      i++;
      const keys = new Set<string>();
      skipWs();
      if (content[i] === '}') { i++; return undefined; }
      while (i < n) {
        skipWs();
        const keyTok = readStringToken();
        if (!keyTok) return undefined;
        let decoded: string;
        try { decoded = JSON.parse(keyTok) as string; } catch { return undefined; }
        if (decoded === '__proto__') {
          return '配置文件包含保留键名 __proto__，为避免写回语义异常已降级为只读';
        }
        if (keys.has(decoded)) {
          return '配置文件包含重复 JSON 键，为避免写回覆盖已降级为只读';
        }
        keys.add(decoded);
        skipWs();
        if (content[i] !== ':') return undefined;
        i++;
        const err = scanValue();
        if (err) return err;
        skipWs();
        if (content[i] === ',') { i++; continue; }
        if (content[i] === '}') { i++; return undefined; }
        return undefined;
      }
      return undefined;
    }
    if (ch === '[') {
      i++;
      skipWs();
      if (content[i] === ']') { i++; return undefined; }
      while (i < n) {
        const err = scanValue();
        if (err) return err;
        skipWs();
        if (content[i] === ',') { i++; continue; }
        if (content[i] === ']') { i++; return undefined; }
        return undefined;
      }
      return undefined;
    }
    if (ch === '"') {
      readStringToken();
      return undefined;
    }
    if (ch === '-' || (ch >= '0' && ch <= '9')) {
      const start = i;
      if (content[i] === '-') i++;
      while (i < n && content[i] >= '0' && content[i] <= '9') i++;
      if (content[i] === '.') {
        i++;
        while (i < n && content[i] >= '0' && content[i] <= '9') i++;
      }
      if (content[i] === 'e' || content[i] === 'E') {
        i++;
        if (content[i] === '+' || content[i] === '-') i++;
        while (i < n && content[i] >= '0' && content[i] <= '9') i++;
      }
      const numTok = content.slice(start, i);
      const parsedNum = Number(numTok);
      if (!numberLiteralRoundTripsLosslessly(numTok, parsedNum)) {
        return '配置文件包含超出 IEEE-754 无损精度范围的数值，为避免写回精度丢失已降级为只读';
      }
      return undefined;
    }
    // true / false / null
    while (i < n && /[a-z]/i.test(content[i])) i++;
    return undefined;
  };
  return scanValue();
}

interface ResolvedJsonContainer {
  ok: boolean;
  topKey: 'mcp' | 'mcpServers' | 'servers';
  container?: Record<string, unknown>;
  readOnlyReason?: string;
}

function looksLikeOpenCodeServerEntry(obj: Record<string, unknown>): boolean {
  if (typeof obj.type === 'string' && /^(?:local|remote|stdio|http|sse)$/i.test(obj.type.trim())) return true;
  if (Array.isArray(obj.command) || typeof obj.command === 'string') return true;
  if (typeof obj.url === 'string') return true;
  return false;
}

function resolveJsonContainer(root: Record<string, unknown>, format: McpConfigFormat): ResolvedJsonContainer {
  if (format === 'opencode-json') {
    const hasMcp = Object.prototype.hasOwnProperty.call(root, 'mcp') && root.mcp !== undefined;
    if (hasMcp && !isPlainObject(root.mcp)) {
      return { ok: false, topKey: 'mcp', readOnlyReason: '配置文件 mcp 字段不是有效对象，已降级为只读以避免覆盖' };
    }
    if (isPlainObject(root.mcp)) {
      const mcp = root.mcp as Record<string, unknown>;
      const hasServers = Object.prototype.hasOwnProperty.call(mcp, 'servers') && mcp.servers !== undefined;
      if (hasServers) {
        if (!isPlainObject(mcp.servers)) {
          return { ok: false, topKey: 'mcp', readOnlyReason: '配置文件 mcp.servers 字段不是有效对象，已降级为只读以避免覆盖' };
        }
        // 名为 "servers" 的直接服务条目（含 type/command/url）不可与嵌套容器混淆
        if (looksLikeOpenCodeServerEntry(mcp.servers)) {
          return { ok: true, topKey: 'mcp', container: mcp };
        }
        const siblingKeys = Object.keys(mcp).filter(k => k !== '$schema' && k !== 'servers');
        if (siblingKeys.length > 0) {
          return { ok: false, topKey: 'mcp', readOnlyReason: 'OpenCode mcp 字段同时包含嵌套 servers 容器与其他同级条目，存在结构歧义已降级为只读' };
        }
        return { ok: true, topKey: 'mcp', container: mcp.servers };
      }
      return { ok: true, topKey: 'mcp', container: mcp };
    }
    return { ok: true, topKey: 'mcp', container: undefined };
  }

  const hasMcpServers = Object.prototype.hasOwnProperty.call(root, 'mcpServers') && root.mcpServers !== undefined;
  const hasServers = Object.prototype.hasOwnProperty.call(root, 'servers') && root.servers !== undefined;
  if (hasMcpServers && !isPlainObject(root.mcpServers)) {
    return { ok: false, topKey: 'mcpServers', readOnlyReason: '配置文件 mcpServers 字段不是有效对象，已降级为只读以避免覆盖' };
  }
  if (hasServers && !isPlainObject(root.servers)) {
    return { ok: false, topKey: 'servers', readOnlyReason: '配置文件 servers 字段不是有效对象，已降级为只读以避免覆盖' };
  }
  if (hasMcpServers && hasServers) {
    return { ok: false, topKey: 'mcpServers', readOnlyReason: '配置文件同时包含 mcpServers 与 servers 容器，已降级为只读以避免容器冲突' };
  }
  if (hasServers) {
    return { ok: true, topKey: 'servers', container: root.servers as Record<string, unknown> };
  }
  return { ok: true, topKey: 'mcpServers', container: isPlainObject(root.mcpServers) ? root.mcpServers : undefined };
}

interface RawParsedServer {
  name: string;
  transport: McpTransportKind;
  enabled: boolean;
  command?: string;
  args?: string[];
  cwd?: string;
  url?: string;
  bearerTokenEnvVar?: string;
  env: Record<string, string>;
  headers: Record<string, string>;
  envHeaders?: Array<{ header: string; envVar: string }>;
  rawEnvHttpHeaders?: Record<string, string>;
  rawExtraFields?: Record<string, unknown>;
  hasNativeAuth?: boolean;
  writable: boolean;
  readOnlyReason?: string;
}

function inspectStringRecordStrict(raw: unknown): { record: Record<string, string>; lossless: boolean } {
  if (raw === undefined) return { record: Object.create(null) as Record<string, string>, lossless: true };
  if (!isPlainObject(raw)) return { record: Object.create(null) as Record<string, string>, lossless: false };
  const out = Object.create(null) as Record<string, string>;
  let lossless = true;
  for (const [k, v] of Object.entries(raw)) {
    if (k === '__proto__' || k === 'constructor' || k === 'prototype') {
      lossless = false;
      continue;
    }
    if (typeof v === 'string') out[k] = v;
    else {
      lossless = false;
      if (typeof v === 'number' || typeof v === 'boolean') out[k] = String(v);
    }
  }
  return { record: out, lossless };
}

function inspectStringArrayStrict(raw: unknown): { list: string[] | undefined; lossless: boolean } {
  if (raw === undefined) return { list: undefined, lossless: true };
  if (!Array.isArray(raw)) return { list: undefined, lossless: false };
  const lossless = raw.every(item => typeof item === 'string');
  return {
    list: raw.filter((item): item is string => typeof item === 'string'),
    lossless,
  };
}

function detectJsonServerTransport(raw: Record<string, unknown>): McpTransportKind {
  const explicitType = typeof raw.type === 'string' ? raw.type.trim().toLowerCase() : '';
  if (explicitType === 'sse') return 'sse';
  if (explicitType === 'http' || explicitType === 'streamable-http' || explicitType === 'streamable_http' || explicitType === 'remote') return 'http';
  if (explicitType === 'stdio' || explicitType === 'local') return 'stdio';
  const url = typeof raw.url === 'string' ? raw.url : (typeof raw.serverUrl === 'string' ? raw.serverUrl : '');
  if (url.trim()) return /\/sse(?:[/?#]|$)/i.test(url) ? 'sse' : 'http';
  return 'stdio';
}

const KNOWN_OPENCODE_TYPES = new Set(['local', 'remote', 'stdio', 'http', 'sse']);
const KNOWN_JSON_MCP_TYPES = new Set(['stdio', 'local', 'http', 'sse', 'streamable-http', 'streamable_http', 'remote']);

function parseJsonServersFromObject(
  root: Record<string, unknown>,
  format: McpConfigFormat,
  fileWritable: boolean,
  fileReadOnlyReason?: string,
): RawParsedServer[] {
  const servers: RawParsedServer[] = [];
  const resolved = resolveJsonContainer(root, format);
  const mapNode = resolved.container;
  if (!mapNode) return servers;

  if (format === 'opencode-json') {
    for (const [name, raw] of Object.entries(mapNode)) {
      if (name === '$schema' || !isPlainObject(raw)) continue;
      let entryWritable = fileWritable;
      let entryReason = fileReadOnlyReason;
      const degrade = (reason: string) => {
        if (entryWritable) {
          entryWritable = false;
          entryReason = reason;
        }
      };

      const transport = detectJsonServerTransport(raw);
      if (raw.type !== undefined && (typeof raw.type !== 'string' || !KNOWN_OPENCODE_TYPES.has(raw.type.trim().toLowerCase()))) {
        degrade('该 MCP 条目 type 字段非标准类型，已降级为只读');
      }
      if (raw.serverUrl !== undefined) {
        degrade('OpenCode 条目包含非标准 serverUrl 字段，已降级为只读');
      }
      if (raw.enabled !== undefined && typeof raw.enabled !== 'boolean') degrade('该 MCP 条目 enabled 字段非布尔值，已降级为只读');
      if (raw.disabled !== undefined && typeof raw.disabled !== 'boolean') degrade('该 MCP 条目 disabled 字段非布尔值，已降级为只读');
      const enabled = typeof raw.enabled === 'boolean'
        ? raw.enabled
        : typeof raw.disabled === 'boolean'
          ? !raw.disabled
          : true;
      let command: string | undefined;
      let args: string[] | undefined;
      if (Array.isArray(raw.command)) {
        const checked = inspectStringArrayStrict(raw.command);
        if (!checked.lossless) degrade('该 MCP 条目 command 数组包含非字符串元素，已降级为只读');
        if (raw.args !== undefined) degrade('OpenCode 条目同时包含 command 数组与独立 args 字段，已降级为只读以避免写回丢失');
        command = checked.list?.[0];
        args = checked.list?.slice(1);
      } else if (typeof raw.command === 'string' && raw.command.trim()) {
        command = raw.command;
        const checkedArgs = inspectStringArrayStrict(raw.args);
        if (!checkedArgs.lossless) degrade('该 MCP 条目 args 字段包含非字符串元素，已降级为只读');
        args = checkedArgs.list;
      } else if (raw.command !== undefined) {
        degrade('该 MCP 条目 command 字段类型异常，已降级为只读');
      }
      if (raw.url !== undefined && typeof raw.url !== 'string') degrade('该 MCP 条目 url 字段非字符串，已降级为只读');
      const url = typeof raw.url === 'string' && raw.url.trim() ? raw.url.trim() : undefined;
      if (raw.environment !== undefined && raw.env !== undefined) {
        degrade('OpenCode 条目同时包含 environment 与 env 别名字段，已降级为只读以避免写回丢失');
      }
      const envCheck = inspectStringRecordStrict(raw.environment !== undefined ? raw.environment : raw.env);
      if (!envCheck.lossless) degrade('该 MCP 条目环境变量包含非字符串值，已降级为只读');
      const hdrCheck = inspectStringRecordStrict(raw.headers);
      if (!hdrCheck.lossless) degrade('该 MCP 条目请求头包含非字符串值，已降级为只读');
      if (transport === 'stdio' && (raw.url !== undefined || raw.headers !== undefined)) {
        degrade('OpenCode 本地条目同时包含远程字段（url/headers），已降级为只读以避免写回丢失');
      }
      if (transport !== 'stdio' && (raw.command !== undefined || raw.args !== undefined || raw.cwd !== undefined)) {
        degrade('OpenCode 远程条目同时包含本地命令字段（command/args/cwd），已降级为只读以避免写回丢失');
      }
      servers.push({
        name,
        transport,
        enabled,
        ...(command ? { command } : {}),
        ...(args ? { args } : {}),
        ...(url ? { url } : {}),
        env: envCheck.record,
        headers: hdrCheck.record,
        ...(hasNativeAuthFields(raw) ? { hasNativeAuth: true } : {}),
        writable: entryWritable,
        ...(entryReason ? { readOnlyReason: entryReason } : {}),
      });
    }
    return servers;
  }

  for (const [name, raw] of Object.entries(mapNode)) {
    if (!isPlainObject(raw)) continue;
    let entryWritable = fileWritable;
    let entryReason = fileReadOnlyReason;
    const degrade = (reason: string) => {
      if (entryWritable) {
        entryWritable = false;
        entryReason = reason;
      }
    };

    const transport = detectJsonServerTransport(raw);
    if (raw.type !== undefined && (typeof raw.type !== 'string' || !KNOWN_JSON_MCP_TYPES.has(raw.type.trim().toLowerCase()))) {
      degrade('该 MCP 条目 type 字段非标准类型，已降级为只读');
    }
    if (raw.disabled !== undefined && typeof raw.disabled !== 'boolean') degrade('该 MCP 条目 disabled 字段非布尔值，已降级为只读');
    if (raw.enabled !== undefined && typeof raw.enabled !== 'boolean') degrade('该 MCP 条目 enabled 字段非布尔值，已降级为只读');
    const enabled = typeof raw.disabled === 'boolean'
      ? !raw.disabled
      : typeof raw.enabled === 'boolean'
        ? raw.enabled
        : true;
    if (raw.command !== undefined && typeof raw.command !== 'string') degrade('该 MCP 条目 command 字段非字符串，已降级为只读');
    const command = typeof raw.command === 'string' && raw.command.trim() ? raw.command : undefined;
    const argsCheck = inspectStringArrayStrict(raw.args);
    if (!argsCheck.lossless) degrade('该 MCP 条目 args 字段包含非字符串元素，已降级为只读');
    if (raw.cwd !== undefined && typeof raw.cwd !== 'string') degrade('该 MCP 条目 cwd 字段非字符串，已降级为只读');
    const cwd = typeof raw.cwd === 'string' && raw.cwd.trim() ? raw.cwd : undefined;
    if (raw.url !== undefined && typeof raw.url !== 'string') degrade('该 MCP 条目 url 字段非字符串，已降级为只读');
    if (raw.serverUrl !== undefined && typeof raw.serverUrl !== 'string') degrade('该 MCP 条目 serverUrl 字段非字符串，已降级为只读');
    if (raw.url !== undefined && raw.serverUrl !== undefined) degrade('该 MCP 条目同时包含 url 与 serverUrl 别名字段，已降级为只读');
    const rawUrl = typeof raw.url === 'string' && raw.url.trim()
      ? raw.url.trim()
      : (typeof raw.serverUrl === 'string' && raw.serverUrl.trim() ? raw.serverUrl.trim() : undefined);
    const envCheck = inspectStringRecordStrict(raw.env);
    if (!envCheck.lossless) degrade('该 MCP 条目环境变量包含非字符串值，已降级为只读');
    const hdrCheck = inspectStringRecordStrict(raw.headers);
    if (!hdrCheck.lossless) degrade('该 MCP 条目请求头包含非字符串值，已降级为只读');
    if (transport === 'stdio' && (raw.url !== undefined || raw.serverUrl !== undefined || raw.headers !== undefined)) {
      degrade('该 stdio MCP 条目同时包含远程字段（url/serverUrl/headers），已降级为只读以避免写回丢失');
    }
    if (transport !== 'stdio' && (raw.command !== undefined || raw.args !== undefined || raw.cwd !== undefined)) {
      degrade('该远程 MCP 条目同时包含本地命令字段（command/args/cwd），已降级为只读以避免写回丢失');
    }
    servers.push({
      name,
      transport,
      enabled,
      ...(command ? { command } : {}),
      ...(argsCheck.list ? { args: argsCheck.list } : {}),
      ...(cwd ? { cwd } : {}),
      ...(rawUrl ? { url: rawUrl } : {}),
      env: envCheck.record,
      headers: hdrCheck.record,
      ...(hasNativeAuthFields(raw) ? { hasNativeAuth: true } : {}),
      writable: entryWritable,
      ...(entryReason ? { readOnlyReason: entryReason } : {}),
    });
  }
  return servers;
}

function formatSafeYamlError(err: unknown): string {
  const line = (err as { linePos?: Array<{ line?: number }> })?.linePos?.[0]?.line;
  return typeof line === 'number' && line > 0
    ? `第 ${line} 行存在 YAML 语法错误，已降级为只读`
    : '配置文件 YAML 格式错误，已降级为只读';
}

function hasYamlAnchorOrAlias(node: unknown): boolean {
  if (!node || typeof node !== 'object') return false;
  if (isAlias(node)) return true;
  if (typeof (node as { anchor?: unknown }).anchor === 'string' && (node as { anchor: string }).anchor.length > 0) {
    return true;
  }
  if (isMap(node) || isSeq(node)) {
    for (const item of node.items) {
      if (hasYamlAnchorOrAlias(item)) return true;
    }
  } else if (isPair(node)) {
    if (hasYamlAnchorOrAlias(node.key) || hasYamlAnchorOrAlias(node.value)) return true;
  }
  return false;
}

const STANDARD_YAML_TAGS = new Set([
  'tag:yaml.org,2002:str',
  'tag:yaml.org,2002:null',
  'tag:yaml.org,2002:bool',
  'tag:yaml.org,2002:int',
  'tag:yaml.org,2002:float',
  'tag:yaml.org,2002:seq',
  'tag:yaml.org,2002:map',
]);

function isCustomYamlTag(node: unknown): boolean {
  const tag = (node as { tag?: unknown } | null)?.tag;
  return typeof tag === 'string' && tag.length > 0 && !STANDARD_YAML_TAGS.has(tag);
}

function hasCustomYamlTag(node: unknown): boolean {
  if (!node || typeof node !== 'object') return false;
  if (isCustomYamlTag(node)) return true;
  if (isMap(node) || isSeq(node)) return node.items.some(item => hasCustomYamlTag(item));
  if (isPair(node)) return hasCustomYamlTag(node.key) || hasCustomYamlTag(node.value);
  return false;
}

function hasYamlPrecisionLossScalar(node: unknown): boolean {
  if (!node || typeof node !== 'object') return false;
  if (isScalar(node)) {
    if (typeof node.value === 'number') {
      if (!Number.isFinite(node.value)) return true;
      if (typeof node.source !== 'string') return true;
      const raw = node.source.trim().replace(/_/g, '');
      if (/^[+-]?0[xXoObB]/.test(raw)) {
        try {
          const sign = raw.startsWith('-') ? -1n : 1n;
          const body = raw.replace(/^[+-]/, '');
          const bi = sign * BigInt(body);
          if (bi > BigInt(Number.MAX_SAFE_INTEGER) || bi < BigInt(Number.MIN_SAFE_INTEGER)) return true;
        } catch { return true; }
      } else if (!numberLiteralRoundTripsLosslessly(raw, node.value)) {
        return true;
      }
    }
    return false;
  }
  if (isMap(node) || isSeq(node)) {
    return node.items.some(item => hasYamlPrecisionLossScalar(item));
  }
  if (isPair(node)) {
    return hasYamlPrecisionLossScalar(node.key) || hasYamlPrecisionLossScalar(node.value);
  }
  return false;
}

/** 递归将 YAML CST 转为纯值，同时将任意未知标签（含 !secret / !!secret 及映射键标签）强制掩码，避免明文投影泄露 */
function yamlNodeToSafePlain(node: unknown): unknown {
  if (node === null || node === undefined) return node;
  if (typeof node !== 'object') return node;
  if (isCustomYamlTag(node)) return ARG_MASK_TOKEN;
  if (isScalar(node)) return node.value;
  if (isSeq(node)) return node.items.map(item => yamlNodeToSafePlain(item));
  if (isMap(node)) {
    const out: Record<string, unknown> = Object.create(null);
    let redactedKeyIdx = 0;
    for (const pair of node.items) {
      if (!isPair(pair)) continue;
      const k = isCustomYamlTag(pair.key)
        ? `redacted_key_${++redactedKeyIdx}`
        : isScalar(pair.key)
          ? String(pair.key.value ?? '')
          : String(yamlNodeToSafePlain(pair.key) ?? '');
      if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
      out[k] = yamlNodeToSafePlain(pair.value);
    }
    return out;
  }
  return undefined;
}

function inspectYamlDocument(content: string): {
  ok: boolean;
  doc?: YamlDocument;
  plain?: unknown;
  writable: boolean;
  readOnlyReason?: string;
  error?: string;
} {
  const doc = parseDocument(content || '{}\n', { logLevel: 'silent' });
  if (doc.errors.length > 0) {
    const safeMsg = formatSafeYamlError(doc.errors[0]);
    return { ok: false, writable: false, error: safeMsg, readOnlyReason: safeMsg };
  }
  const hasWarnings = doc.warnings.length > 0 || hasCustomYamlTag(doc.contents);
  let plain: unknown;
  try {
    plain = hasWarnings ? yamlNodeToSafePlain(doc.contents) : doc.toJSON();
  } catch (err) {
    const safeMsg = formatSafeYamlError(err);
    return { ok: false, writable: false, error: safeMsg, readOnlyReason: safeMsg };
  }
  if (hasWarnings) {
    return {
      ok: true,
      doc,
      plain,
      writable: false,
      readOnlyReason: '配置文件包含无法无损保真的 YAML 标签或告警，已降级为只读',
    };
  }
  if (hasYamlAnchorOrAlias(doc.contents)) {
    return {
      ok: true,
      doc,
      plain,
      writable: false,
      readOnlyReason: '配置文件包含 YAML 锚点或别名引用，为防止联动修改其他配置已降级为只读',
    };
  }
  if (hasYamlPrecisionLossScalar(doc.contents)) {
    return {
      ok: true,
      doc,
      plain,
      writable: false,
      readOnlyReason: '配置文件包含超出安全精度的数值，为避免写回精度丢失已降级为只读',
    };
  }
  return { ok: true, doc, plain, writable: true };
}

function parseGooseYamlServers(
  content: string,
  fileWritable: boolean,
  fileReadOnlyReason?: string,
): { ok: boolean; writable: boolean; readOnlyReason?: string; error?: string; servers: RawParsedServer[] } {
  const inspected = inspectYamlDocument(content);
  if (!inspected.ok) {
    return { ok: false, writable: false, error: inspected.error, readOnlyReason: inspected.readOnlyReason, servers: [] };
  }
  const effectiveWritable = fileWritable && inspected.writable;
  const effectiveReason = !fileWritable ? fileReadOnlyReason : inspected.readOnlyReason;
  const parsed = inspected.plain;
  if (parsed === null || parsed === undefined) {
    return { ok: true, writable: effectiveWritable, ...(effectiveReason ? { readOnlyReason: effectiveReason } : {}), servers: [] };
  }
  if (!isPlainObject(parsed)) {
    return { ok: false, writable: false, error: 'YAML 根节点不是对象', readOnlyReason: 'YAML 根节点不是对象，已降级为只读', servers: [] };
  }
  const ext = parsed.extensions;
  if (ext !== undefined && !isPlainObject(ext)) {
    return { ok: true, writable: false, readOnlyReason: 'YAML extensions 字段不是有效映射对象，已降级为只读', servers: [] };
  }
  if (!isPlainObject(ext)) {
    return { ok: true, writable: effectiveWritable, ...(effectiveReason ? { readOnlyReason: effectiveReason } : {}), servers: [] };
  }
  const servers: RawParsedServer[] = [];
  for (const [name, raw] of Object.entries(ext)) {
    if (!isPlainObject(raw)) continue;
    const rawType = typeof raw.type === 'string' ? raw.type.toLowerCase() : '';
    // 跳过 Goose 内置非 MCP 扩展（如 builtin）
    if (rawType === 'builtin') continue;
    if (rawType !== 'stdio' && rawType !== 'sse' && rawType !== 'streamable_http') continue;
    let entryWritable = effectiveWritable;
    let entryReason = effectiveReason;
    const degrade = (reason: string) => {
      if (entryWritable) {
        entryWritable = false;
        entryReason = reason;
      }
    };
    const transport: McpTransportKind = rawType === 'sse'
      ? 'sse'
      : rawType === 'streamable_http' ? 'http' : 'stdio';
    if (raw.enabled !== undefined && typeof raw.enabled !== 'boolean') degrade('该 Goose 扩展 enabled 字段非布尔值，已降级为只读');
    const enabled = typeof raw.enabled === 'boolean' ? raw.enabled : true;
    if (raw.cmd !== undefined && typeof raw.cmd !== 'string') degrade('该 Goose 扩展 cmd 字段非字符串，已降级为只读');
    const command = typeof raw.cmd === 'string' && raw.cmd.trim() ? raw.cmd : undefined;
    const argsCheck = inspectStringArrayStrict(raw.args);
    if (!argsCheck.lossless) degrade('该 Goose 扩展 args 字段包含非字符串元素，已降级为只读');
    if (raw.uri !== undefined && typeof raw.uri !== 'string') degrade('该 Goose 扩展 uri 字段非字符串，已降级为只读');
    const url = typeof raw.uri === 'string' && raw.uri.trim() ? raw.uri.trim() : undefined;
    const envCheck = inspectStringRecordStrict(raw.envs);
    if (!envCheck.lossless) degrade('该 Goose 扩展 envs 字段包含非字符串值，已降级为只读');
    const hdrCheck = inspectStringRecordStrict(raw.headers);
    if (!hdrCheck.lossless) degrade('该 Goose 扩展 headers 字段包含非字符串值，已降级为只读');
    if (transport === 'stdio' && (raw.uri !== undefined || raw.headers !== undefined)) {
      degrade('该 Goose stdio 扩展同时包含远程字段（uri/headers），已降级为只读以避免写回丢失');
    }
    if (transport !== 'stdio' && (raw.cmd !== undefined || raw.args !== undefined)) {
      degrade('该 Goose 远程扩展同时包含本地命令字段（cmd/args），已降级为只读以避免写回丢失');
    }
    servers.push({
      name,
      transport,
      enabled,
      ...(command ? { command } : {}),
      ...(argsCheck.list ? { args: argsCheck.list } : {}),
      ...(url ? { url } : {}),
      env: envCheck.record,
      headers: hdrCheck.record,
      ...(hasNativeAuthFields(raw) ? { hasNativeAuth: true } : {}),
      writable: entryWritable,
      ...(entryReason ? { readOnlyReason: entryReason } : {}),
    });
  }
  return { ok: true, writable: effectiveWritable, ...(effectiveReason ? { readOnlyReason: effectiveReason } : {}), servers };
}

function parseConfigSourceContent(
  content: string,
  format: McpConfigFormat,
  sourceWritable: boolean,
  sourceReadOnlyReason?: string,
  filePathHint?: string,
): { ok: boolean; writable: boolean; readOnlyReason?: string; error?: string; servers: RawParsedServer[] } {
  if (!content.trim()) {
    return {
      ok: true,
      writable: sourceWritable,
      ...(sourceReadOnlyReason ? { readOnlyReason: sourceReadOnlyReason } : {}),
      servers: [],
    };
  }

  if (format === 'codex-toml') {
    const parsed = parseTomlMcpServers(content);
    const effectiveWritable = sourceWritable && parsed.writable;
    const effectiveReason = !sourceWritable ? sourceReadOnlyReason : parsed.readOnlyReason;
    const servers: RawParsedServer[] = Object.values(parsed.servers).map(rec => {
      const transport: McpTransportKind = rec.url ? 'http' : 'stdio';
      const invalidBearer = Boolean(rec.bearerTokenEnvVar !== undefined && !isSafeEnvVarNameForDisplay(rec.bearerTokenEnvVar));
      const invalidEnvHeader = Boolean(rec.envHttpHeaders && Object.values(rec.envHttpHeaders).some(v => !isSafeEnvVarNameForDisplay(v)));
      const credRefInvalid = invalidBearer || invalidEnvHeader;
      const entryWritable = sourceWritable && rec.writable && !credRefInvalid;
      const entryReason = !sourceWritable
        ? sourceReadOnlyReason
        : credRefInvalid
          ? '凭据环境变量引用字段格式异常，已脱敏并降级为只读'
          : rec.readOnlyReason;
      return {
        name: rec.name,
        transport,
        enabled: rec.enabled,
        ...(rec.command ? { command: rec.command } : {}),
        ...(rec.args ? { args: rec.args } : {}),
        ...(rec.cwd ? { cwd: rec.cwd } : {}),
        ...(rec.url ? { url: rec.url } : {}),
        ...(rec.bearerTokenEnvVar ? { bearerTokenEnvVar: rec.bearerTokenEnvVar } : {}),
        env: rec.env ?? {},
        headers: rec.httpHeaders ?? {},
        ...(rec.envHttpHeaders
          ? {
            envHeaders: Object.entries(rec.envHttpHeaders).map(([header, envVar]) => ({ header, envVar })),
            rawEnvHttpHeaders: rec.envHttpHeaders,
          }
          : {}),
        ...(rec.extraFields ? { rawExtraFields: rec.extraFields } : {}),
        ...(hasNativeAuthFields(rec.extraFields) ? { hasNativeAuth: true } : {}),
        writable: entryWritable,
        ...(entryReason ? { readOnlyReason: entryReason } : {}),
      };
    });
    return {
      ok: parsed.ok,
      writable: effectiveWritable,
      ...(effectiveReason ? { readOnlyReason: effectiveReason } : {}),
      ...(parsed.error ? { error: parsed.error } : {}),
      servers,
    };
  }

  if (format === 'goose-yaml') {
    return parseGooseYamlServers(content, sourceWritable, sourceReadOnlyReason);
  }

  if (format === 'json-mcp-servers' || format === 'claude-json' || format === 'opencode-json') {
    const isJsoncFile = Boolean(filePathHint && /\.jsonc$/i.test(filePathHint));
    let rawObj: unknown;
    let degradedReason = sourceReadOnlyReason;
    let writable = sourceWritable;
    try {
      rawObj = JSON.parse(content);
    } catch {
      if (format === 'opencode-json' || isJsoncFile) {
        const { stripped, hadComments } = stripJsonComments(content);
        try {
          rawObj = JSON.parse(stripped);
          if (hadComments || isJsoncFile) {
            writable = false;
            degradedReason = '含注释或尾逗号的 JSONC 配置文件已降级为只读，避免写回丢失注释';
          }
        } catch {
          return { ok: false, writable: false, error: '配置文件 JSONC 格式错误，已降级为只读', readOnlyReason: '配置文件 JSONC 格式错误，已降级为只读', servers: [] };
        }
      } else {
        return { ok: false, writable: false, error: '配置文件 JSON 格式错误，已降级为只读', readOnlyReason: '配置文件 JSON 格式错误，已降级为只读', servers: [] };
      }
    }
    if (!isPlainObject(rawObj)) {
      return { ok: false, writable: false, error: '配置文件根节点不是有效对象，已降级为只读', readOnlyReason: '配置文件根节点不是有效对象，已降级为只读', servers: [] };
    }
    // 1) 校验 JSON 是否存在重复键或大整数精度损失，发现即降级只读
    if (writable) {
      const losslessIssue = checkJsonLosslessWritable(content);
      if (losslessIssue) {
        writable = false;
        degradedReason = losslessIssue;
      }
    }
    // 2) 校验既有 MCP 容器结构（mcp / mcpServers / servers），非法或双容器直接降级只读，绝不覆盖
    const containerCheck = resolveJsonContainer(rawObj, format);
    if (!containerCheck.ok) {
      writable = false;
      degradedReason = containerCheck.readOnlyReason;
    }
    const servers = parseJsonServersFromObject(rawObj, format, writable, degradedReason);
    return {
      ok: true,
      writable,
      ...(degradedReason ? { readOnlyReason: degradedReason } : {}),
      servers,
    };
  }

  return { ok: true, writable: false, readOnlyReason: sourceReadOnlyReason, servers: [] };
}

function isStrictSafeServerName(name: string): boolean {
  return name.length > 0 && name === name.trim() && SERVER_NAME_RE.test(name);
}

function isSafeEnvVarNameForDisplay(raw: string): boolean {
  if (!raw || raw !== raw.trim()) return false;
  if (!ENV_KEY_RE.test(raw)) return false;
  if (INLINE_SECRET_TOKEN_TEST_RE.test(raw)) return false;
  if (/^(?:ghp|gho|ghu|ghs|ghr|github_pat|glpat|sk|xox[baprs])_/i.test(raw)) return false;
  if (/^(?:AIza|AKIA)[0-9A-Za-z_-]{12,}$/.test(raw)) return false;
  return true;
}

function projectRawServerToDiscovered(params: {
  raw: RawParsedServer;
  engine: EngineId;
  scope: McpScope;
  configPath: string;
  resolvedConfigPath: string;
  configFormat: McpConfigFormat;
  configFingerprint: string;
  targetFingerprint?: string;
  toggleCapability: McpToggleSupport;
  projectId?: string;
  pluginId?: string;
}): DiscoveredMcpServer {
  const { raw, engine, scope, configPath, resolvedConfigPath, configFormat, configFingerprint, targetFingerprint, projectId, pluginId } = params;
  const sanitizedArgs = raw.args ? sanitizeMcpArgs(raw.args) : undefined;
  const hasArgCredentialRefs = argsContainCredentialRefs(raw.args);
  const sanitizedUrl = raw.url ? sanitizeMcpUrl(raw.url) : undefined;
  const hasUrlCredentialRefs = urlContainsCredentialRefs(raw.url);
  // 仅从非敏感 URL 区域提取显式 ${VAR} 模板名，杜绝密码/敏感参数中的 $片段泄露
  const urlEnvRefs = raw.url ? extractSafeUrlEnvRefs(raw.url) : [];
  const isReserved = RESERVED_SERVER_NAMES.has(raw.name.trim().toLowerCase());
  const strictNameOk = isStrictSafeServerName(raw.name);

  // 凭据引用字段仅允许展示通过 ENV_KEY_RE 且不含已知令牌前缀的合法环境变量名，其余一律掩码并降级只读
  let projectedBearer: string | undefined;
  let invalidCredRef = false;
  if (raw.bearerTokenEnvVar !== undefined) {
    if (isSafeEnvVarNameForDisplay(raw.bearerTokenEnvVar)) {
      projectedBearer = raw.bearerTokenEnvVar;
    } else {
      projectedBearer = MASKED_PLACEHOLDER;
      invalidCredRef = true;
    }
  }
  const projectedEnvHeaders = raw.envHeaders?.map(item => {
    if (isSafeEnvVarNameForDisplay(item.envVar)) {
      return item;
    }
    invalidCredRef = true;
    return { header: item.header, envVar: MASKED_PLACEHOLDER };
  });

  const projectedCommand = raw.command
    ? raw.command
      .replace(INLINE_SECRET_TOKEN_REPLACE_RE, ARG_MASK_TOKEN)
      .replace(AUTH_SCHEME_REPLACE_RE, `$1 ${ARG_MASK_TOKEN}`)
    : undefined;

  const writable = !isReserved && strictNameOk && !invalidCredRef && scope === 'user' && raw.writable;
  const toggleCapability: McpToggleSupport = writable ? params.toggleCapability : 'unsupported';
  const readOnlyReason = isReserved
    ? 'Armil 内部协作保留服务，禁止通过配置管理修改'
    : !strictNameOk
      ? '服务名称包含首尾空白或非标准字符，已降级为只读以避免定位歧义'
      : invalidCredRef
        ? '凭据环境变量引用字段格式异常，已脱敏并降级为只读'
        : !writable
          ? (raw.readOnlyReason ?? (scope !== 'user' ? '项目或插件来源 MCP 仅支持只读盘点' : undefined))
          : undefined;

  return {
    id: makeMcpId(engine, scope, raw.name, configPath, pluginId),
    engine,
    name: raw.name,
    scope,
    transport: raw.transport,
    enabled: raw.enabled,
    ...(projectedCommand ? { command: projectedCommand } : {}),
    ...(sanitizedArgs
      ? {
        args: sanitizedArgs.args,
        ...(sanitizedArgs.hasSecrets ? { hasArgSecrets: true } : {}),
        ...(hasArgCredentialRefs ? { hasArgCredentialRefs: true } : {}),
      }
      : {}),
    ...(raw.cwd ? { cwd: raw.cwd } : {}),
    ...(sanitizedUrl
      ? {
        url: sanitizedUrl.url,
        ...(sanitizedUrl.hasSecrets ? { hasUrlSecrets: true } : {}),
        ...(hasUrlCredentialRefs ? { hasUrlCredentialRefs: true } : {}),
        ...(urlEnvRefs.length ? { urlEnvRefs } : {}),
      }
      : {}),
    ...(projectedBearer ? { bearerTokenEnvVar: projectedBearer } : {}),
    env: redactKeyValueMap(raw.env),
    headers: redactKeyValueMap(raw.headers),
    ...(projectedEnvHeaders?.length ? { envHeaders: projectedEnvHeaders } : {}),
    ...(raw.hasNativeAuth ? { hasNativeAuth: true } : {}),
    configPath,
    resolvedConfigPath,
    configFormat,
    configFingerprint: makeSourceBoundFingerprint(configPath, resolvedConfigPath, configFingerprint),
    ...(targetFingerprint ? { targetFingerprint } : {}),
    ...(projectId ? { projectId } : {}),
    ...(pluginId ? { pluginId } : {}),
    writable,
    toggleCapability,
    ...(readOnlyReason ? { readOnlyReason } : {}),
  };
}

function resolveUserTargetPath(source: McpConfigSourceSpec, env: NodeJS.ProcessEnv): string {
  const candidates = source.resolvePaths(env);
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  return candidates[0];
}

function discoverPluginMcps(params: {
  engine: EngineId;
  kind: 'claude-plugins' | 'agy-plugins';
  env: NodeJS.ProcessEnv;
  targetHmacKey: Buffer;
  project?: SkillProjectInfo;
  diagnostics: McpDiagnostic[];
}): DiscoveredMcpServer[] {
  const { engine, kind, env, targetHmacKey, project, diagnostics } = params;
  const home = env.HOME || homedir();
  const out: DiscoveredMcpServer[] = [];

  if (kind === 'claude-plugins') {
    const claudeHome = env.CLAUDE_CONFIG_DIR?.trim() || join(home, '.claude');
    const installedFile = join(claudeHome, 'plugins', 'installed_plugins.json');
    if (!existsSync(installedFile)) return out;
    let enabledPlugins: Record<string, boolean> = {};
    try {
      const settings = JSON.parse(readFileSync(join(claudeHome, 'settings.json'), 'utf8')) as { enabledPlugins?: Record<string, boolean> };
      if (isPlainObject(settings?.enabledPlugins)) enabledPlugins = settings.enabledPlugins as Record<string, boolean>;
    } catch { /* optional */ }
    try {
      const parsed = JSON.parse(readFileSync(installedFile, 'utf8')) as { plugins?: Record<string, Array<{ installPath?: string }>> };
      for (const [pluginKey, entries] of Object.entries(parsed?.plugins ?? {})) {
        if (enabledPlugins[pluginKey] === false) continue;
        const installPath = entries?.[0]?.installPath;
        if (!installPath) continue;
        const mcpPath = join(installPath, '.mcp.json');
        if (!existsSync(mcpPath)) continue;
        const pluginId = pluginKey.split('@')[0] || pluginKey;
        try {
          const snap = readConfigFileSnapshot(mcpPath);
          const parsedMcp = parseConfigSourceContent(snap.content, 'json-mcp-servers', false, '插件自带 MCP 仅支持只读盘点', mcpPath);
          if (parsedMcp.error) diagnostics.push({ engine, path: mcpPath, message: parsedMcp.error });
          for (const raw of parsedMcp.servers) {
            out.push(projectRawServerToDiscovered({
              raw,
              engine,
              scope: 'plugin',
              configPath: mcpPath,
              resolvedConfigPath: snap.realPath,
              configFormat: 'json-mcp-servers',
              configFingerprint: snap.fingerprint,
              targetFingerprint: computeOpaqueTargetFingerprint(raw, targetHmacKey),
              toggleCapability: 'unsupported',
              pluginId,
            }));
          }
        } catch (err) {
          diagnostics.push({ engine, path: mcpPath, message: sanitizeMcpDiagnostic((err as Error).message) });
        }
      }
    } catch { /* ignore malformed installed_plugins.json */ }
    return out;
  }

  // agy plugins: ~/.gemini/config/plugins/*/mcp_config.json & <project>/.agents/plugins/*/mcp_config.json
  const pluginRoots: Array<{ dir: string; projectId?: string }> = [
    { dir: join(home, '.gemini', 'config', 'plugins') },
  ];
  if (project?.workspaceDir) {
    pluginRoots.push({ dir: join(project.workspaceDir, '.agents', 'plugins'), projectId: project.id });
  }
  for (const root of pluginRoots) {
    if (!existsSync(root.dir)) continue;
    let entries;
    try { entries = readdirSync(root.dir, { withFileTypes: true }); } catch { continue; }
    for (const entry of entries) {
      if (entry.name.startsWith('.')) continue;
      const pluginDir = join(root.dir, entry.name);
      let realPluginDir: string;
      try { realPluginDir = realpathSync(pluginDir); } catch { continue; }
      try { if (!statSync(realPluginDir).isDirectory()) continue; } catch { continue; }
      const mcpPath = join(realPluginDir, 'mcp_config.json');
      if (!existsSync(mcpPath)) continue;
      try {
        const snap = readConfigFileSnapshot(mcpPath);
        const parsedMcp = parseConfigSourceContent(snap.content, 'json-mcp-servers', false, '插件自带 MCP 仅支持只读盘点', mcpPath);
        if (parsedMcp.error) diagnostics.push({ engine, path: mcpPath, message: parsedMcp.error });
        for (const raw of parsedMcp.servers) {
          out.push(projectRawServerToDiscovered({
            raw,
            engine,
            scope: 'plugin',
            configPath: mcpPath,
            resolvedConfigPath: snap.realPath,
            configFormat: 'json-mcp-servers',
            configFingerprint: snap.fingerprint,
            targetFingerprint: computeOpaqueTargetFingerprint(raw, targetHmacKey),
            toggleCapability: 'unsupported',
            pluginId: entry.name,
            ...(root.projectId ? { projectId: root.projectId } : {}),
          }));
        }
      } catch (err) {
        diagnostics.push({ engine, path: mcpPath, message: sanitizeMcpDiagnostic((err as Error).message) });
      }
    }
  }
  return out;
}

function assertSafeServerName(name: string): string {
  // 严禁静默 trim()：避免 "demo " 被规范化后误修改/误删除同名条目 "demo"
  if (!name || name !== name.trim() || !SERVER_NAME_RE.test(name)) {
    throw new McpCatalogError(400, 'MCP 服务名称格式无效（仅支持字母、数字及 ._:@/- 且不能含首尾空白或控制字符）');
  }
  if (RESERVED_SERVER_NAMES.has(name.toLowerCase())) {
    throw new McpCatalogError(400, `服务名称 "${name}" 为 Armil 内部协作保留名，禁止修改或覆盖`);
  }
  return name;
}

function validateSecretMutations(
  mutations: readonly McpSecretFieldMutation[] | undefined,
  kind: 'env' | 'headers',
): void {
  if (!mutations) return;
  const keyRe = kind === 'env' ? ENV_KEY_RE : HEADER_KEY_RE;
  const label = kind === 'env' ? '环境变量' : '请求头';
  for (const item of mutations) {
    const key = item.key?.trim() ?? '';
    if (!key || !keyRe.test(key)) {
      throw new McpCatalogError(400, `${label}名格式无效（仅支持字母、数字与常规分隔符）`);
    }
    if (FORBIDDEN_SECRET_KEYS.has(key)) {
      throw new McpCatalogError(400, `${label}名包含保留关键字，已拒绝写入`);
    }
    if (kind === 'env' && key.toUpperCase().startsWith(RESERVED_ENV_PREFIX)) {
      throw new McpCatalogError(400, '环境变量属于 Armil 内部协作保留前缀（YANSHI_COLLAB_*），禁止写入外部 MCP 配置', 'RESERVED_COLLAB_ENV_FORBIDDEN');
    }
    if (item.action === 'replace') {
      if (typeof item.value !== 'string') {
        throw new McpCatalogError(400, `${label}缺少替换值`);
      }
      if (containsRedactionPlaceholder(item.value)) {
        throw new McpCatalogError(400, `检测到脱敏占位符，请填写实际值或选择保留原值（keep）`, 'MCP_MASKED_PLACEHOLDER_REJECTED');
      }
      if (/[\r\n\0]/.test(item.value)) {
        throw new McpCatalogError(400, `${label}值不能包含换行或 NUL 控制字符`);
      }
      assertNoReservedCollabReferences(item.value, label);
    }
  }
}

function applySecretMutations(
  existing: Readonly<Record<string, string>>,
  mutations: readonly McpSecretFieldMutation[] | undefined,
  identityChanged: boolean,
  confirmCredentialRetarget: boolean,
  kind: 'env' | 'headers',
): Record<string, string> {
  if (!mutations) {
    // 未显式传 mutations 时，仅在目标身份未变时保留原值；目标变了且原条目有凭据时拒绝静默沿用
    if (identityChanged && Object.keys(existing).length > 0 && !confirmCredentialRetarget) {
      throw new McpCatalogError(
        400,
        '目标命令、参数、目录或远程地址已变更，请重新填写凭据或显式确认保留原有凭据，防止凭据被静默发往新目标',
        'CREDENTIAL_RETARGET_CONFIRM_REQUIRED',
      );
    }
    return Object.assign(Object.create(null), existing) as Record<string, string>;
  }

  const next = Object.create(null) as Record<string, string>;
  for (const item of mutations) {
    const key = item.key.trim();
    if (FORBIDDEN_SECRET_KEYS.has(key)) {
      throw new McpCatalogError(400, `${kind === 'env' ? '环境变量' : '请求头'}名包含保留关键字，已拒绝写入`);
    }
    if (item.action === 'remove') continue;
    if (item.action === 'keep') {
      if (!Object.prototype.hasOwnProperty.call(existing, key)) {
        throw new McpCatalogError(400, `无法保留不存在的${kind === 'env' ? '环境变量' : '请求头'}：${key}`);
      }
      if (identityChanged && !confirmCredentialRetarget) {
        throw new McpCatalogError(
          400,
          '目标命令、参数、目录或远程地址已变更，禁止静默沿用旧凭据；请重新填写或显式勾选确认保留',
          'CREDENTIAL_RETARGET_CONFIRM_REQUIRED',
        );
      }
      next[key] = existing[key];
    } else if (item.action === 'replace') {
      next[key] = item.value ?? '';
    }
  }
  return next;
}

function computeTargetIdentity(server: {
  transport: McpTransportKind;
  command?: string;
  args?: readonly string[];
  cwd?: string;
  url?: string;
}): string {
  if (server.transport === 'stdio') {
    return JSON.stringify([
      'stdio',
      (server.command ?? '').trim(),
      server.args ?? [],
      (server.cwd ?? '').trim(),
    ]);
  }
  const urlInfo = server.url ? sanitizeMcpUrl(server.url) : { identityKey: '' };
  return JSON.stringify([server.transport, urlInfo.identityKey]);
}

function computeTrustedUserRoots(env: NodeJS.ProcessEnv): string[] {
  const roots = new Set<string>();
  const home = env.HOME || homedir();
  if (home) roots.add(home);
  for (const key of ['XDG_CONFIG_HOME', 'CODEX_HOME', 'CLAUDE_CONFIG_DIR', 'KIMI_HOME', 'PI_CODING_AGENT_DIR', 'OMP_HOME', 'OPENCODE_CONFIG_DIR']) {
    const val = env[key]?.trim();
    if (val) roots.add(val);
  }
  return [...roots];
}

/**
 * 统一盘点与写入侧的只读物理路径收集器：
 * 覆盖全部项目工作区、全部引擎的项目级候选配置（含尚未创建的文件）、全部 Claude 插件及全部 AGY 全局/项目插件配置与目录。
 */
function collectAllReadonlyPaths(
  projects: readonly SkillProjectInfo[] | undefined,
  env: NodeJS.ProcessEnv,
  extraWorktree?: string,
): { readonlyRealPaths: Set<string>; projectDirs: string[]; forbiddenRoots: string[] } {
  const readonlyRealPaths = new Set<string>();
  const projectDirSet = new Set<string>();
  const forbiddenRootSet = new Set<string>();
  for (const proj of projects ?? []) {
    if (proj.workspaceDir) {
      projectDirSet.add(proj.workspaceDir);
      forbiddenRootSet.add(proj.workspaceDir);
    }
  }
  if (extraWorktree) {
    projectDirSet.add(extraWorktree);
    forbiddenRootSet.add(extraWorktree);
  }
  const projectDirs = [...projectDirSet];

  // 1) 所有引擎的所有项目级候选配置真实路径（使用 resolveCanonicalPath 兼容尚不存在文件与悬空软链目标）
  const allSpecs = listBuiltinMcpAdapterSpecs();
  for (const dir of projectDirs) {
    for (const spec of allSpecs) {
      for (const projSource of spec.projectSources ?? []) {
        for (const p of projSource.resolvePaths(env, dir)) {
          const real = safeResolveAnyPath(p);
          if (real) readonlyRealPaths.add(real);
        }
      }
    }
  }

  // 2) Claude 插件根目录及全部已安装插件目录与 .mcp.json（使用 resolveCanonicalPath 兼容目录与悬空软链）
  const home = env.HOME || homedir();
  const claudeHome = env.CLAUDE_CONFIG_DIR?.trim() || join(home, '.claude');
  const claudePluginsRoot = safeResolveAnyPath(join(claudeHome, 'plugins'));
  if (claudePluginsRoot) forbiddenRootSet.add(claudePluginsRoot);
  const installedPlugins = join(claudeHome, 'plugins', 'installed_plugins.json');
  if (existsSync(installedPlugins)) {
    try {
      const parsed = JSON.parse(readFileSync(installedPlugins, 'utf8')) as { plugins?: Record<string, Array<{ installPath?: string }>> };
      for (const entries of Object.values(parsed?.plugins ?? {})) {
        for (const item of entries ?? []) {
          if (!item?.installPath) continue;
          const realDir = safeResolveAnyPath(item.installPath);
          if (realDir) forbiddenRootSet.add(realDir);
          const r = safeResolveAnyPath(join(item.installPath, '.mcp.json'));
          if (r) readonlyRealPaths.add(r);
        }
      }
    } catch { /* ignore */ }
  }

  // 3) AGY 全部全局与项目插件根目录（即使子目录尚未存在也纳入禁写根）及已安装插件目录与 mcp_config.json
  const agyPluginRoots: string[] = [join(home, '.gemini', 'config', 'plugins')];
  for (const dir of projectDirs) {
    agyPluginRoots.push(join(dir, '.agents', 'plugins'));
  }
  for (const rootDir of agyPluginRoots) {
    const realRootDir = safeResolveAnyPath(rootDir);
    if (realRootDir) forbiddenRootSet.add(realRootDir);
    if (!existsSync(rootDir)) continue;
    let entries;
    try { entries = readdirSync(rootDir, { withFileTypes: true }); } catch { continue; }
    for (const entry of entries) {
      if (entry.name.startsWith('.')) continue;
      const pluginDir = join(rootDir, entry.name);
      const realPluginDir = safeResolveAnyPath(pluginDir);
      if (!realPluginDir) continue;
      forbiddenRootSet.add(realPluginDir);
      const r = safeResolveAnyPath(join(realPluginDir, 'mcp_config.json'));
      if (r) readonlyRealPaths.add(r);
    }
  }

  return { readonlyRealPaths, projectDirs, forbiddenRoots: [...forbiddenRootSet] };
}

function buildJsonServerEntry(
  format: McpConfigFormat,
  existingRaw: Record<string, unknown> | undefined,
  merged: {
    transport: McpTransportKind;
    enabled: boolean;
    command?: string;
    args?: string[];
    cwd?: string;
    url?: string;
    env: Record<string, string>;
    headers: Record<string, string>;
  },
  toggleStyle?: 'disabled_bool' | 'enabled_bool',
): Record<string, unknown> {
  const base: Record<string, unknown> = existingRaw ? { ...existingRaw } : {};
  const preserveServerUrlKey = Boolean(existingRaw && typeof existingRaw.serverUrl === 'string' && existingRaw.url === undefined);

  if (format === 'opencode-json') {
    delete base.command;
    delete base.args;
    delete base.url;
    delete base.serverUrl;
    delete base.env;
    delete base.environment;
    delete base.headers;
    delete base.disabled;
    if (merged.transport === 'stdio') {
      base.type = 'local';
      base.command = [merged.command!, ...(merged.args ?? [])];
    } else {
      base.type = 'remote';
      base.url = merged.url;
      if (Object.keys(merged.headers).length > 0) base.headers = merged.headers;
    }
    if (Object.keys(merged.env).length > 0) base.environment = merged.env;
    base.enabled = merged.enabled;
    return base;
  }

  delete base.command;
  delete base.args;
  delete base.cwd;
  delete base.url;
  delete base.serverUrl;
  delete base.env;
  delete base.headers;

  if (merged.transport === 'stdio') {
    if (format === 'claude-json' || base.type !== undefined) base.type = 'stdio';
    base.command = merged.command;
    if (merged.args && merged.args.length > 0) base.args = merged.args;
    if (merged.cwd) base.cwd = merged.cwd;
  } else {
    // 切换 HTTP/SSE 或 URL 路径含 /sse 时必须显式写入 type，避免 serverUrl 模式下 SSE 切换静默失效
    const explicitTypeNeeded = merged.transport === 'sse'
      || !preserveServerUrlKey
      || base.type !== undefined
      || (merged.transport === 'http' && /\/sse(?:[/?#]|$)/i.test(merged.url ?? ''));
    if (explicitTypeNeeded) base.type = merged.transport;
    if (preserveServerUrlKey) base.serverUrl = merged.url;
    else base.url = merged.url;
    if (Object.keys(merged.headers).length > 0) base.headers = merged.headers;
  }
  if (Object.keys(merged.env).length > 0) base.env = merged.env;

  if (toggleStyle === 'disabled_bool') {
    if (merged.enabled) {
      delete base.disabled;
      if (base.enabled === false) base.enabled = true;
    } else {
      base.disabled = true;
      if (base.enabled === true) delete base.enabled;
    }
  } else if (toggleStyle === 'enabled_bool') {
    delete base.disabled;
    base.enabled = merged.enabled;
  }
  return base;
}

function assertJsonNonMcpUnchanged(
  beforeObj: Record<string, unknown>,
  afterObj: Record<string, unknown>,
  targetKey: 'mcp' | 'mcpServers' | 'servers',
): void {
  const beforeRest: Record<string, unknown> = {};
  const afterRest: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(beforeObj)) {
    if (k !== targetKey) beforeRest[k] = v;
  }
  for (const [k, v] of Object.entries(afterObj)) {
    if (k !== targetKey) afterRest[k] = v;
  }
  if (stableCanonicalJson(beforeRest) !== stableCanonicalJson(afterRest)) {
    throw new McpCatalogError(500, '写回校验失败：检测到非 MCP 顶级配置字段发生变化，已中止写入');
  }
}

const GOOSE_MCP_TYPES = new Set(['stdio', 'sse', 'streamable_http']);

function patchYamlStringMapInPlace(
  doc: YamlDocument,
  basePath: string[],
  nextMap: Record<string, string> | undefined,
): void {
  const entries = nextMap ? Object.entries(nextMap) : [];
  if (entries.length === 0) {
    doc.deleteIn(basePath);
    return;
  }
  const existingNode = doc.getIn(basePath, true);
  if (isMap(existingNode)) {
    const nextKeys = new Set(entries.map(([k]) => k));
    const existingKeys: string[] = [];
    for (const pair of existingNode.items) {
      const k = typeof (pair.key as { value?: unknown })?.value === 'string'
        ? (pair.key as { value: string }).value
        : String(pair.key);
      existingKeys.push(k);
    }
    for (const oldKey of existingKeys) {
      if (!nextKeys.has(oldKey)) doc.deleteIn([...basePath, oldKey]);
    }
    for (const [k, v] of entries) {
      const cur = doc.getIn([...basePath, k]);
      if (cur !== v) doc.setIn([...basePath, k], v);
    }
  } else {
    doc.setIn(basePath, Object.fromEntries(entries));
  }
}

function assertGooseExtensionWritable(content: string, name: string): void {
  const inspected = inspectYamlDocument(content);
  if (!inspected.ok || !inspected.writable) {
    throw new McpCatalogError(409, inspected.readOnlyReason ?? inspected.error ?? 'Goose 配置不可无损写回');
  }
  const root = isPlainObject(inspected.plain) ? inspected.plain : {};
  const exts = isPlainObject(root.extensions) ? root.extensions : {};
  if (Object.prototype.hasOwnProperty.call(exts, name)) {
    const existing = isPlainObject(exts[name]) ? (exts[name] as Record<string, unknown>) : undefined;
    const rawType = typeof existing?.type === 'string' ? existing.type.toLowerCase() : '';
    if (!GOOSE_MCP_TYPES.has(rawType)) {
      throw new McpCatalogError(
        409,
        `扩展 "${name}" 属于 Goose 内置或非 MCP 扩展，禁止通过 MCP 管理修改、覆盖或删除`,
        'GOOSE_NON_MCP_EXTENSION',
      );
    }
  }
}

function applyGooseYamlMutation(
  content: string,
  action: 'toggle' | 'upsert' | 'delete',
  name: string,
  payload?: {
    mode?: 'create' | 'update';
    enabled: boolean;
    transport?: McpTransportKind;
    command?: string;
    args?: string[];
    url?: string;
    env?: Record<string, string>;
    headers?: Record<string, string>;
  },
): string {
  const inspected = inspectYamlDocument(content);
  if (!inspected.ok || !inspected.doc || !inspected.writable) {
    throw new McpCatalogError(409, inspected.readOnlyReason ?? inspected.error ?? 'YAML 配置文件不可无损写回，已拒绝修改');
  }
  const doc = inspected.doc;
  const beforeRoot = isPlainObject(inspected.plain) ? inspected.plain : {};
  if (beforeRoot.extensions !== undefined && !isPlainObject(beforeRoot.extensions)) {
    throw new McpCatalogError(409, 'Goose 配置中的 extensions 字段不是有效对象，已拒绝修改');
  }
  const existingExtensions = isPlainObject(beforeRoot.extensions) ? beforeRoot.extensions : {};
  const hasExistingRaw = Object.prototype.hasOwnProperty.call(existingExtensions, name);
  const existingPlain = hasExistingRaw && isPlainObject(existingExtensions[name])
    ? (existingExtensions[name] as Record<string, unknown>)
    : undefined;

  // 保护 Goose 内置（type: builtin）或未知非 MCP 扩展，严禁覆盖、启停或删除
  if (hasExistingRaw) {
    const rawType = typeof existingPlain?.type === 'string' ? existingPlain.type.toLowerCase() : '';
    if (!GOOSE_MCP_TYPES.has(rawType)) {
      throw new McpCatalogError(
        409,
        `扩展 "${name}" 属于 Goose 内置或非 MCP 扩展，禁止通过 MCP 管理修改、覆盖或删除`,
        'GOOSE_NON_MCP_EXTENSION',
      );
    }
  }

  if (action === 'toggle') {
    if (!hasExistingRaw) throw new McpCatalogError(404, `未在 Goose 配置中找到 MCP：${name}`, 'MCP_SERVER_NOT_FOUND');
    if (payload!.enabled) {
      assertNoReservedCollabReferences(existingPlain, 'MCP 目标配置');
    }
    doc.setIn(['extensions', name, 'enabled'], payload!.enabled);
  } else if (action === 'delete') {
    if (!hasExistingRaw) throw new McpCatalogError(404, `未在 Goose 配置中找到 MCP：${name}`, 'MCP_SERVER_NOT_FOUND');
    doc.deleteIn(['extensions', name]);
  } else {
    if (payload?.mode === 'create' && hasExistingRaw) {
      throw new McpCatalogError(409, `Goose 配置中已存在同名 MCP "${name}"，请改用编辑或更换名称`, 'MCP_SERVER_ALREADY_EXISTS');
    }
    if (payload?.mode === 'update' && !hasExistingRaw) {
      throw new McpCatalogError(404, `目标 MCP "${name}" 不存在或已被外部删除，无法保存编辑`, 'MCP_SERVER_NOT_FOUND');
    }

    const gooseType = payload!.transport === 'stdio'
      ? 'stdio'
      : payload!.transport === 'sse' ? 'sse' : 'streamable_http';

    if (hasExistingRaw) {
      // 字段级 CST 局部修改：保留已有自定义 name 字段、未修改的 args CST 节点与 envs/headers 内部注释
      if (existingPlain?.name === undefined) {
        doc.setIn(['extensions', name, 'name'], name);
      }
      doc.setIn(['extensions', name, 'enabled'], payload!.enabled);
      doc.setIn(['extensions', name, 'type'], gooseType);
      if (payload!.transport === 'stdio') {
        doc.setIn(['extensions', name, 'cmd'], payload!.command);
        const existingArgs = Array.isArray(existingPlain?.args)
          ? existingPlain.args.filter((a): a is string => typeof a === 'string')
          : [];
        const nextArgs = payload!.args ?? [];
        if (stableCanonicalJson(existingArgs) !== stableCanonicalJson(nextArgs)) {
          if (nextArgs.length > 0) doc.setIn(['extensions', name, 'args'], nextArgs);
          else doc.deleteIn(['extensions', name, 'args']);
        }
        doc.deleteIn(['extensions', name, 'uri']);
        doc.deleteIn(['extensions', name, 'headers']);
      } else {
        doc.setIn(['extensions', name, 'uri'], payload!.url);
        patchYamlStringMapInPlace(doc, ['extensions', name, 'headers'], payload!.headers);
        doc.deleteIn(['extensions', name, 'cmd']);
        doc.deleteIn(['extensions', name, 'args']);
      }
      patchYamlStringMapInPlace(doc, ['extensions', name, 'envs'], payload!.env);
    } else {
      const nextEntry: Record<string, unknown> = {
        name,
        enabled: payload!.enabled,
        type: gooseType,
      };
      if (payload!.transport === 'stdio') {
        nextEntry.cmd = payload!.command;
        if (payload!.args?.length) nextEntry.args = payload!.args;
      } else {
        nextEntry.uri = payload!.url;
        if (payload!.headers && Object.keys(payload!.headers).length > 0) nextEntry.headers = payload!.headers;
      }
      if (payload!.env && Object.keys(payload!.env).length > 0) nextEntry.envs = payload!.env;
      doc.setIn(['extensions', name], nextEntry);
    }
  }

  const nextText = doc.toString();
  const afterInspected = inspectYamlDocument(nextText);
  if (!afterInspected.ok || !afterInspected.writable) {
    throw new McpCatalogError(500, 'YAML 写回校验失败：生成结果无法无损重解析，已中止写入');
  }
  const afterRoot = isPlainObject(afterInspected.plain) ? afterInspected.plain : {};
  const beforeNonExt: Record<string, unknown> = {};
  const afterNonExt: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(beforeRoot)) { if (k !== 'extensions') beforeNonExt[k] = v; }
  for (const [k, v] of Object.entries(afterRoot)) { if (k !== 'extensions') afterNonExt[k] = v; }
  if (stableCanonicalJson(beforeNonExt) !== stableCanonicalJson(afterNonExt)) {
    throw new McpCatalogError(500, 'YAML 写回校验失败：检测到非 extensions 字段发生变化，已中止写入');
  }

  // 严格校验所有非目标扩展（包括内置扩展及其他 MCP 扩展）语义零变化
  const afterExtensions = isPlainObject(afterRoot.extensions) ? afterRoot.extensions : {};
  const beforeOtherExt: Record<string, unknown> = {};
  const afterOtherExt: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(existingExtensions)) { if (k !== name) beforeOtherExt[k] = v; }
  for (const [k, v] of Object.entries(afterExtensions)) { if (k !== name) afterOtherExt[k] = v; }
  if (stableCanonicalJson(beforeOtherExt) !== stableCanonicalJson(afterOtherExt)) {
    throw new McpCatalogError(500, 'YAML 写回校验失败：检测到其他扩展配置发生变化，已中止写入');
  }

  // 最终条目完整递归校验内部协作保留环境变量引用
  if (action === 'upsert' || (action === 'toggle' && payload?.enabled)) {
    assertNoReservedCollabReferences(afterExtensions[name], 'MCP 最终配置');
  }
  return nextText;
}

export interface LocalMcpCatalogOptions {
  env?: NodeJS.ProcessEnv;
}

export class LocalMcpCatalog {
  private readonly env: NodeJS.ProcessEnv;
  private readonly targetHmacKey = randomBytes(32);

  constructor(options: LocalMcpCatalogOptions = {}) {
    this.env = options.env ?? process.env;
  }

  /**
   * 纯只读盘点全部已注册 Agent 的原生 MCP 配置（零写副作用，绝不调用 prepareAccountEnvironment）。
   */
  snapshot(params: {
    engines: readonly McpEngineDescriptorInput[];
    projects: readonly SkillProjectInfo[];
    selectedProjectId?: string;
    worktree?: string;
  }): CockpitMcpSnapshot {
    const selectedProject = params.projects.find(p => p.id === params.selectedProjectId) ?? params.projects[0];
    const projectDir = params.worktree || selectedProject?.workspaceDir;
    const trustedUserRoots = computeTrustedUserRoots(this.env);
    const { readonlyRealPaths, forbiddenRoots } = collectAllReadonlyPaths(params.projects, this.env, projectDir);
    const engineSummaries: McpEngineSummary[] = [];
    const allServers: DiscoveredMcpServer[] = [];
    const allDiagnostics: McpDiagnostic[] = [];

    for (const eng of params.engines) {
      const adapter: McpEngineAdapterSpec = getMcpAdapterSpec(eng.engine);
      const engineServers: DiscoveredMcpServer[] = [];
      const engineDiags: McpDiagnostic[] = [];
      const engineReadonlyReals = new Set<string>(readonlyRealPaths);

      // 先盘点项目级与插件级（首版一律只读），并将其规范物理路径加入只读冲突集
      const projectAndPluginServers: DiscoveredMcpServer[] = [];
      if (adapter.discover && projectDir && adapter.projectSources?.length) {
        const seenProjReal = new Set<string>();
        for (const projSource of adapter.projectSources) {
          for (const p of projSource.resolvePaths(this.env, projectDir)) {
            if (!existsSync(p)) continue;
            try {
              const snap = readConfigFileSnapshot(p);
              engineReadonlyReals.add(snap.realPath);
              if (seenProjReal.has(snap.realPath)) continue;
              seenProjReal.add(snap.realPath);
              const parsed = parseConfigSourceContent(snap.content, projSource.format, false, projSource.readOnlyReason, p);
              if (parsed.error) engineDiags.push({ engine: eng.engine, path: p, message: parsed.error });
              for (const raw of parsed.servers) {
                projectAndPluginServers.push(projectRawServerToDiscovered({
                  raw,
                  engine: eng.engine,
                  scope: 'project',
                  configPath: p,
                  resolvedConfigPath: snap.realPath,
                  configFormat: projSource.format,
                  configFingerprint: snap.fingerprint,
                  targetFingerprint: computeOpaqueTargetFingerprint(raw, this.targetHmacKey),
                  toggleCapability: 'unsupported',
                  ...(selectedProject ? { projectId: selectedProject.id } : {}),
                }));
              }
            } catch (err) {
              engineDiags.push({ engine: eng.engine, path: p, message: sanitizeMcpDiagnostic((err as Error).message) });
            }
          }
        }
      }

      if (adapter.discover && adapter.pluginDiscovery) {
        const pluginServers = discoverPluginMcps({
          engine: eng.engine,
          kind: adapter.pluginDiscovery,
          env: this.env,
          targetHmacKey: this.targetHmacKey,
          project: selectedProject,
          diagnostics: engineDiags,
        });
        for (const ps of pluginServers) engineReadonlyReals.add(ps.resolvedConfigPath);
        projectAndPluginServers.push(...pluginServers);
      }

      let userConfigPath: string | undefined;
      let userConfigExists = false;
      let userConfigFingerprint = ABSENT_FINGERPRINT;
      let userConfigWritable = false;
      let userConfigReadOnlyReason = adapter.unsupportedReason;

      if (adapter.discover && adapter.userSource) {
        const candidates = adapter.userSource.resolvePaths(this.env);
        const primaryPath = resolveUserTargetPath(adapter.userSource, this.env);
        userConfigPath = primaryPath;
        const scannedPaths = new Set<string>();
        const pathsToRead = candidates.filter(p => existsSync(p));
        if (pathsToRead.length === 0 && primaryPath) {
          userConfigExists = false;
          const primaryReal = safeResolveQuiet(primaryPath);
          userConfigFingerprint = primaryReal
            ? makeSourceBoundFingerprint(primaryPath, primaryReal, ABSENT_FINGERPRINT)
            : ABSENT_FINGERPRINT;
          const pathUnsafe = Boolean(
            !primaryReal
            || !trustedUserRoots.some(r => isPathWithinRoot(primaryReal, r))
            || engineReadonlyReals.has(primaryReal)
            || forbiddenRoots.some(dir => isPathWithinRoot(primaryReal, dir)),
          );
          userConfigWritable = adapter.userSource.writable && !pathUnsafe;
          userConfigReadOnlyReason = pathUnsafe
            ? '配置文件真实路径指向项目/插件目录或用户可信目录之外，已自动降级为只读'
            : adapter.userSource.readOnlyReason;
        } else {
          for (let i = 0; i < pathsToRead.length; i++) {
            const p = pathsToRead[i];
            const isPrimary = p === primaryPath;
            try {
              const snap = readConfigFileSnapshot(p);
              if (scannedPaths.has(snap.realPath)) continue;
              scannedPaths.add(snap.realPath);

              const escapesTrusted = !trustedUserRoots.some(r => isPathWithinRoot(snap.realPath, r));
              const hitsReadonly = engineReadonlyReals.has(snap.realPath)
                || forbiddenRoots.some(dir => isPathWithinRoot(snap.realPath, dir));
              const ownerReadOnly = Boolean(snap.exists && snap.mode !== undefined && (snap.mode & 0o200) === 0);

              let candidateWritable = adapter.userSource.writable;
              let candidateReason = adapter.userSource.readOnlyReason;
              if (!isPrimary) {
                candidateWritable = false;
                candidateReason = '存在优先级更高的主配置文件，次级候选配置仅支持只读盘点';
              } else if (escapesTrusted || hitsReadonly) {
                candidateWritable = false;
                candidateReason = '配置文件真实路径指向项目/插件目录或用户可信目录之外，已自动降级为只读';
              } else if (ownerReadOnly) {
                candidateWritable = false;
                candidateReason = '配置文件为只读权限（属主不可写），已自动降级为只读';
              }

              const parsed = parseConfigSourceContent(
                snap.content,
                adapter.userSource.format,
                candidateWritable,
                candidateReason,
                p,
              );
              if (isPrimary) {
                userConfigExists = snap.exists;
                userConfigFingerprint = makeSourceBoundFingerprint(p, snap.realPath, snap.fingerprint);
                userConfigWritable = parsed.writable;
                userConfigReadOnlyReason = parsed.readOnlyReason;
              }
              if (parsed.error) {
                engineDiags.push({ engine: eng.engine, path: p, message: parsed.error });
              }
              for (const raw of parsed.servers) {
                engineServers.push(projectRawServerToDiscovered({
                  raw,
                  engine: eng.engine,
                  scope: 'user',
                  configPath: p,
                  resolvedConfigPath: snap.realPath,
                  configFormat: adapter.userSource.format,
                  configFingerprint: snap.fingerprint,
                  targetFingerprint: computeOpaqueTargetFingerprint(raw, this.targetHmacKey),
                  toggleCapability: parsed.writable ? adapter.userSource.toggleSupport : 'unsupported',
                }));
              }
            } catch (err) {
              const msg = sanitizeMcpDiagnostic((err as Error).message);
              engineDiags.push({ engine: eng.engine, path: p, message: msg });
              if (isPrimary) {
                userConfigWritable = false;
                userConfigReadOnlyReason = msg;
              }
            }
          }
        }
      }

      engineServers.push(...projectAndPluginServers);

      // 同一引擎内按精确原始名称 + 作用域 + 规范物理路径去重，不因大小写归一化隐藏合法独立条目
      const dedupedServers: DiscoveredMcpServer[] = [];
      const seenKeys = new Set<string>();
      for (const s of engineServers) {
        const key = `${s.scope}:${s.pluginId ?? ''}:${s.name}:${s.resolvedConfigPath}`;
        if (seenKeys.has(key)) continue;
        seenKeys.add(key);
        dedupedServers.push(s);
      }

      allServers.push(...dedupedServers);
      allDiagnostics.push(...engineDiags);

      const enabledCount = dedupedServers.filter(s => s.enabled).length;
      const disabledCount = dedupedServers.length - enabledCount;
      engineSummaries.push({
        engine: eng.engine,
        displayName: eng.displayName,
        shortName: eng.shortName,
        iconKey: eng.iconKey,
        enabled: eng.enabled,
        installed: eng.installed,
        tier: adapter.tier,
        discover: adapter.discover,
        nativeWrite: adapter.nativeWrite,
        nativeToggle: adapter.nativeToggle,
        supportedTransports: [...adapter.supportedTransports],
        supportsCwd: Boolean(adapter.userSource?.supportsCwd),
        reloadBehavior: adapter.reloadBehavior,
        accountSharing: adapter.accountSharing,
        accountSharingNote: adapter.accountSharingNote,
        ...(adapter.unsupportedReason ? { unsupportedReason: adapter.unsupportedReason } : {}),
        ...(userConfigPath ? { userConfigPath } : {}),
        userConfigExists,
        userConfigFingerprint,
        userConfigWritable,
        ...(userConfigReadOnlyReason ? { userConfigReadOnlyReason } : {}),
        counts: {
          total: dedupedServers.length,
          enabled: enabledCount,
          disabled: disabledCount,
          errors: engineDiags.length,
        },
      });
    }

    const version = hashShort(JSON.stringify([
      engineSummaries.map(e => [e.engine, e.userConfigFingerprint, e.counts.total, e.counts.enabled, e.counts.errors]),
      allServers.map(s => [s.id, s.enabled, s.transport, s.command ?? '', s.url ?? '', s.targetFingerprint ?? '', s.configFingerprint]),
      allDiagnostics.map(d => [d.engine, d.path, d.message]),
    ]));

    return {
      projects: params.projects.map(({ id, name }) => ({ id, name })),
      ...(selectedProject ? { selectedProjectId: selectedProject.id } : {}),
      engines: engineSummaries,
      servers: allServers,
      diagnostics: allDiagnostics,
      version,
      scannedAt: new Date().toISOString(),
    };
  }

  /** 按原生能力启停指定引擎的用户级 MCP（无原生开关一律诚实拒绝 409，绝不删除配置模拟） */
  async toggleServer(req: McpToggleRequest): Promise<McpMutationResult> {
    const cleanName = assertSafeServerName(req.name);
    const adapter = getMcpAdapterSpec(req.engine);
    if (!adapter.userSource || !adapter.nativeWrite || adapter.nativeToggle !== 'native') {
      throw new McpCatalogError(
        409,
        adapter.userSource?.readOnlyReason
        ?? `${req.engine} 暂无已验证的用户级原生 MCP 启停开关，Armil 不会通过删除配置模拟禁用`,
        'MCP_TOGGLE_UNSUPPORTED',
      );
    }
    const targetPath = resolveUserTargetPath(adapter.userSource, this.env);
    const format = adapter.userSource.format;
    const toggleStyle = adapter.userSource.toggleStyle;
    const { pathHash: expectedPathHash, contentFingerprint: expectedContentFp } = parseSourceBoundFingerprint(req.expectedFingerprint);
    const { allowedRoots, forbiddenRoots, forbiddenRealPaths } = this.buildWriteGuard(req.projects);
    const revalidateInLock = this.createLockRevalidator(adapter.userSource, targetPath, expectedPathHash, req.projects);

    try {
      const result = await updateConfigFileAtomic(targetPath, {
        expectedFingerprint: expectedContentFp,
        allowedRoots,
        forbiddenRoots,
        forbiddenRealPaths,
        maxBytes: DEFAULT_MAX_MCP_CONFIG_BYTES,
        revalidateInLock,
        transform: latest => {
          if (!latest.exists) {
            throw new McpCatalogError(404, `配置文件不存在，未找到 MCP：${cleanName}`, 'MCP_SERVER_NOT_FOUND');
          }
          // 全格式统一文件级与条目级只读预检（Goose 优先校验 builtin 409 契约）
          if (format === 'goose-yaml') {
            assertGooseExtensionWritable(latest.content, cleanName);
          }
          const preCheck = parseConfigSourceContent(latest.content, format, true, undefined, targetPath);
          if (!preCheck.ok || !preCheck.writable) {
            throw new McpCatalogError(409, preCheck.readOnlyReason ?? preCheck.error ?? '配置文件不可无损写回，已拒绝修改');
          }
          const existingParsed = preCheck.servers.find(s => s.name === cleanName);
          if (existingParsed && !existingParsed.writable) {
            throw new McpCatalogError(409, existingParsed.readOnlyReason ?? '该 MCP 条目当前为只读状态，已拒绝修改');
          }

          if (format === 'codex-toml') {
            if (req.enabled) {
              const parsedToml = parseTomlMcpServers(latest.content);
              const existingToml = Object.prototype.hasOwnProperty.call(parsedToml.servers, cleanName)
                ? parsedToml.servers[cleanName]
                : undefined;
              if (existingToml) {
                assertNoReservedCollabReferences(existingToml, 'MCP 目标配置');
              }
            }
            return toggleTomlMcpServer(latest.content, cleanName, req.enabled);
          }
          if (format === 'goose-yaml') {
            return applyGooseYamlMutation(latest.content, 'toggle', cleanName, { enabled: req.enabled });
          }
          if (format === 'json-mcp-servers' || format === 'opencode-json') {
            let obj: unknown;
            try { obj = JSON.parse(latest.content); }
            catch { throw new McpCatalogError(409, '配置文件含 JSONC 注释或 JSON 格式错误，已降级为只读'); }
            if (!isPlainObject(obj)) throw new McpCatalogError(409, '配置文件根节点不是有效对象');
            const beforeSnapshot = structuredClone(obj);
            const resolved = resolveJsonContainer(obj, format);
            if (!resolved.ok) {
              throw new McpCatalogError(409, resolved.readOnlyReason ?? '配置文件 MCP 容器结构不可无损写回');
            }
            const container = resolved.container;
            if (!container || !Object.prototype.hasOwnProperty.call(container, cleanName) || !isPlainObject(container[cleanName])) {
              throw new McpCatalogError(404, `未在配置中找到 MCP：${cleanName}`, 'MCP_SERVER_NOT_FOUND');
            }
            const entry = container[cleanName] as Record<string, unknown>;
            if (req.enabled) {
              assertNoReservedCollabReferences(entry, 'MCP 目标配置');
            }
            if (format === 'opencode-json') {
              delete entry.disabled;
              entry.enabled = req.enabled;
            } else if (toggleStyle === 'disabled_bool') {
              if (req.enabled) {
                delete entry.disabled;
                if (entry.enabled === false) entry.enabled = true;
              } else {
                entry.disabled = true;
                if (entry.enabled === true) delete entry.enabled;
              }
            } else {
              delete entry.disabled;
              entry.enabled = req.enabled;
            }
            assertJsonNonMcpUnchanged(beforeSnapshot, obj, resolved.topKey);
            return `${JSON.stringify(obj, null, 2)}\n`;
          }
          throw new McpCatalogError(409, '该配置格式不支持原生启停');
        },
        verify: nextContent => {
          const check = parseConfigSourceContent(nextContent, format, true, undefined, targetPath);
          if (!check.ok) throw new McpCatalogError(500, check.error ?? '写回后配置校验失败');
          const toggled = check.servers.find(s => s.name === cleanName);
          if (!toggled || toggled.enabled !== req.enabled) {
            throw new McpCatalogError(500, '写回校验失败：目标 MCP 启停状态未真实生效，已中止写入');
          }
        },
      });

      const boundFp = makeSourceBoundFingerprint(targetPath, result.realPath, result.fingerprint);
      const refreshedSnap = readConfigFileSnapshot(result.realPath);
      const refreshedParsed = parseConfigSourceContent(refreshedSnap.content, format, true, undefined, targetPath);
      const rawServer = refreshedParsed.servers.find(s => s.name === cleanName);
      const server = rawServer ? projectRawServerToDiscovered({
        raw: rawServer,
        engine: req.engine,
        scope: 'user',
        configPath: targetPath,
        resolvedConfigPath: result.realPath,
        configFormat: format,
        configFingerprint: result.fingerprint,
        targetFingerprint: computeOpaqueTargetFingerprint(rawServer, this.targetHmacKey),
        toggleCapability: adapter.userSource.toggleSupport,
      }) : undefined;

      return {
        engine: req.engine,
        name: cleanName,
        configPath: targetPath,
        fingerprint: boundFp,
        notice: req.enabled
          ? `已原生启用 ${cleanName}（写入 ${targetPath}，新会话生效）。`
          : `已原生禁用 ${cleanName}（写入 ${targetPath}，新会话生效）。`,
        ...(server ? { server } : {}),
      };
    } catch (err) {
      throw this.normalizeError(err);
    }
  }

  /** 新增或编辑已验证 Agent 的用户级原生 MCP 配置（严格执行乐观锁、敏感项三态与目标变更凭据保护） */
  async upsertServer(req: McpUpsertRequest): Promise<McpMutationResult> {
    if (req.mode !== 'create' && req.mode !== 'update') {
      throw new McpCatalogError(400, '必须明确指定操作模式（create 或 update）', 'MCP_MODE_REQUIRED');
    }
    const cleanName = assertSafeServerName(req.name);
    const adapter = getMcpAdapterSpec(req.engine);
    if (!adapter.userSource || !adapter.nativeWrite || !adapter.userSource.writable) {
      throw new McpCatalogError(
        409,
        adapter.userSource?.readOnlyReason ?? adapter.unsupportedReason ?? `${req.engine} 当前仅支持只读盘点，不支持写入 MCP 配置`,
        'MCP_WRITE_UNSUPPORTED',
      );
    }
    if (!adapter.supportedTransports.includes(req.transport)) {
      throw new McpCatalogError(400, `${req.engine} 不支持 ${req.transport} 传输方式`);
    }

    validateSecretMutations(req.env, 'env');
    validateSecretMutations(req.headers, 'headers');

    if (req.transport === 'stdio') {
      if (req.url !== undefined || req.urlAction !== undefined) {
        throw new McpCatalogError(400, 'stdio 类型 MCP 不支持服务地址（url / urlAction）字段');
      }
      if (req.bearerTokenEnvVar?.trim()) {
        throw new McpCatalogError(400, 'stdio 类型 MCP 不支持 bearerTokenEnvVar 字段');
      }
      if (req.headers?.some(h => h.action !== 'remove')) {
        throw new McpCatalogError(400, 'stdio 类型 MCP 不支持请求头（headers）字段');
      }
      const cmd = req.command?.trim() ?? '';
      if (!cmd || /[\r\n\0]/.test(cmd)) {
        throw new McpCatalogError(400, 'stdio 类型 MCP 必须填写有效的启动命令');
      }
      if (containsRedactionPlaceholder(cmd)) {
        throw new McpCatalogError(400, '启动命令不能包含脱敏占位符', 'MCP_MASKED_PLACEHOLDER_REJECTED');
      }
      assertNoReservedCollabReferences(cmd, '启动命令');
      if (req.cwd?.trim()) {
        if (!adapter.userSource.supportsCwd) {
          throw new McpCatalogError(400, `${req.engine} 原生 MCP 配置不支持自定义工作目录（cwd）`, 'MCP_CWD_UNSUPPORTED');
        }
        if (containsRedactionPlaceholder(req.cwd)) {
          throw new McpCatalogError(400, '工作目录不能包含脱敏占位符', 'MCP_MASKED_PLACEHOLDER_REJECTED');
        }
        assertNoReservedCollabReferences(req.cwd, '工作目录');
      }
      if (req.argsAction !== 'keep' && req.args) {
        for (const arg of req.args) {
          if (/[\r\n\0]/.test(arg)) throw new McpCatalogError(400, '命令参数不能包含换行或 NUL 控制字符');
          if (containsRedactionPlaceholder(arg)) {
            throw new McpCatalogError(400, '命令参数包含脱敏占位符，请填写真实参数或选择保留原参数', 'MCP_MASKED_PLACEHOLDER_REJECTED');
          }
          assertNoReservedCollabReferences(arg, '命令参数');
        }
      }
    } else {
      if (req.command?.trim()) {
        throw new McpCatalogError(400, '远程 HTTP/SSE 类型 MCP 不支持启动命令（command）字段');
      }
      if (req.args !== undefined || req.argsAction !== undefined) {
        throw new McpCatalogError(400, '远程 HTTP/SSE 类型 MCP 不支持命令参数（args / argsAction）字段');
      }
      if (req.cwd?.trim()) {
        throw new McpCatalogError(400, '远程 HTTP/SSE 类型 MCP 不支持工作目录（cwd）字段', 'MCP_CWD_UNSUPPORTED');
      }
      if (req.urlAction !== 'keep') {
        const rawUrl = req.url?.trim() ?? '';
        if (!rawUrl) throw new McpCatalogError(400, '远程 HTTP/SSE 类型 MCP 必须填写服务 URL');
        if (containsRedactionPlaceholder(rawUrl)) {
          throw new McpCatalogError(400, 'URL 包含脱敏占位符，请填写完整 URL 或选择保留原地址', 'MCP_MASKED_PLACEHOLDER_REJECTED');
        }
        assertNoReservedCollabReferences(rawUrl, '服务 URL');
        let parsedUrl: URL;
        try { parsedUrl = new URL(rawUrl); } catch {
          throw new McpCatalogError(400, '服务 URL 格式无效，仅支持 http:// 或 https://');
        }
        if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
          throw new McpCatalogError(400, '服务 URL 仅支持 http:// 或 https:// 协议');
        }
      }
      if (req.bearerTokenEnvVar?.trim()) {
        if (req.engine !== 'codex') {
          throw new McpCatalogError(400, `${req.engine} 原生 MCP 配置不支持 bearerTokenEnvVar 字段`, 'MCP_BEARER_UNSUPPORTED');
        }
        const bearerKey = req.bearerTokenEnvVar.trim();
        if (!isSafeEnvVarNameForDisplay(bearerKey)) {
          throw new McpCatalogError(400, 'bearerTokenEnvVar 必须是合法环境变量名（不可填写明文令牌值）');
        }
        if (bearerKey.toUpperCase().startsWith(RESERVED_ENV_PREFIX)) {
          throw new McpCatalogError(400, 'bearerTokenEnvVar 不能引用 Armil 内部协作保留变量（YANSHI_COLLAB_*）', 'RESERVED_COLLAB_ENV_FORBIDDEN');
        }
      }
    }

    const targetPath = resolveUserTargetPath(adapter.userSource, this.env);
    const format = adapter.userSource.format;
    const toggleStyle = adapter.userSource.toggleStyle;
    const { pathHash: expectedPathHash, contentFingerprint: expectedContentFp } = parseSourceBoundFingerprint(req.expectedFingerprint);
    const { allowedRoots, forbiddenRoots, forbiddenRealPaths } = this.buildWriteGuard(req.projects);
    const revalidateInLock = this.createLockRevalidator(adapter.userSource, targetPath, expectedPathHash, req.projects);

    let expectedSaved: {
      transport: McpTransportKind;
      enabled: boolean;
      command?: string;
      args?: string[];
      cwd?: string;
      url?: string;
      bearerTokenEnvVar?: string;
      env: Record<string, string>;
      headers: Record<string, string>;
    } | undefined;

    try {
      const result = await updateConfigFileAtomic(targetPath, {
        expectedFingerprint: expectedContentFp,
        allowedRoots,
        forbiddenRoots,
        forbiddenRealPaths,
        maxBytes: DEFAULT_MAX_MCP_CONFIG_BYTES,
        revalidateInLock,
        transform: latest => {
          // Goose 内置/非 MCP 扩展检查优先于 update 404，确保错误契约一致返回 409 GOOSE_NON_MCP_EXTENSION
          if (format === 'goose-yaml' && latest.exists) {
            assertGooseExtensionWritable(latest.content, cleanName);
          }
          const parsedBefore = parseConfigSourceContent(latest.content, format, true, undefined, targetPath);
          if (latest.exists && (!parsedBefore.ok || !parsedBefore.writable)) {
            throw new McpCatalogError(409, parsedBefore.readOnlyReason ?? parsedBefore.error ?? '原配置文件不可无损写回，已中止写入');
          }
          const existing = parsedBefore.servers.find(s => s.name === cleanName);
          const existingCaseInsensitive = parsedBefore.servers.find(s => s.name.toLowerCase() === cleanName.toLowerCase());

          if (req.mode === 'create' && (existing || existingCaseInsensitive)) {
            throw new McpCatalogError(409, `该 Agent 下已存在同名 MCP 服务 "${cleanName}"，请使用编辑或更换名称`, 'MCP_SERVER_ALREADY_EXISTS');
          }
          if (req.mode === 'update' && !existing) {
            throw new McpCatalogError(404, `目标 MCP 服务 "${cleanName}" 不存在或已被外部删除，无法保存编辑`, 'MCP_SERVER_NOT_FOUND');
          }
          if (existing && !existing.writable) {
            throw new McpCatalogError(409, existing.readOnlyReason ?? '该 MCP 条目包含非标准只读字段，已拒绝写回');
          }

          const nextUrl = req.transport === 'stdio'
            ? undefined
            : req.urlAction === 'keep'
              ? existing?.url
              : req.url?.trim();
          if (req.transport !== 'stdio' && !nextUrl) {
            throw new McpCatalogError(400, '无法保留不存在的原 URL，请填写有效服务地址');
          }
          const nextCommand = req.transport === 'stdio' ? req.command!.trim() : undefined;
          const nextCwd = req.transport === 'stdio' && req.cwd?.trim() ? req.cwd.trim() : undefined;
          let nextArgs: string[] | undefined;
          if (req.transport === 'stdio') {
            if (req.argsAction === 'keep') {
              if (!existing) throw new McpCatalogError(400, '新建 MCP 无法保留原参数');
              nextArgs = existing.args;
            } else {
              nextArgs = req.args ? [...req.args] : [];
            }
          }

          const nextIdentity = computeTargetIdentity({
            transport: req.transport,
            command: nextCommand,
            args: nextArgs,
            cwd: nextCwd,
            url: nextUrl,
          });
          const prevIdentity = existing ? computeTargetIdentity(existing) : undefined;
          const identityChanged = Boolean(existing && prevIdentity !== nextIdentity);
          const confirmed = Boolean(req.confirmCredentialRetarget);

          if (identityChanged && !confirmed) {
            if (req.transport === 'stdio' && req.argsAction === 'keep' && argsContainCredentialRefs(existing?.args)) {
              throw new McpCatalogError(
                400,
                '执行目标已变更，禁止静默沿用含凭据或环境变量引用的原参数；请重新填写或显式确认保留',
                'CREDENTIAL_RETARGET_CONFIRM_REQUIRED',
              );
            }
            if (req.transport !== 'stdio' && req.urlAction === 'keep' && urlContainsCredentialRefs(existing?.url)) {
              throw new McpCatalogError(
                400,
                '目标传输方式或地址已变更，禁止静默沿用含凭据或环境变量引用的原 URL；请重新填写或显式确认保留',
                'CREDENTIAL_RETARGET_CONFIRM_REQUIRED',
              );
            }
            // 跨传输方式（stdio args <-> remote URL）统一合并原/新全部环境变量引用集合计算交集
            const prevAllRefs = extractEnvRefNames([
              ...(existing?.args ?? []),
              ...(existing?.url ? [existing.url] : []),
            ]);
            const nextAllRefs = extractEnvRefNames([
              ...(nextArgs ?? []),
              ...(nextUrl ? [nextUrl] : []),
            ]);
            if (prevAllRefs.size > 0 && [...prevAllRefs].some(ref => nextAllRefs.has(ref))) {
              throw new McpCatalogError(
                400,
                '执行目标已变更且新配置仍沿用原有环境变量凭据引用，请显式确认保留后再保存',
                'CREDENTIAL_RETARGET_CONFIRM_REQUIRED',
              );
            }
            // 原生认证扩展（oauth/auth/env_vars）、Codex env_http_headers 或保留的 bearerTokenEnvVar 在目标变更时同样要求显式确认
            if (existing?.hasNativeAuth) {
              throw new McpCatalogError(
                400,
                '执行目标已变更且原条目包含原生认证或凭据引用扩展（如 OAuth/Auth/env_vars），请显式确认保留原有凭据后再保存',
                'CREDENTIAL_RETARGET_CONFIRM_REQUIRED',
              );
            }
            if (req.transport !== 'stdio' && existing?.rawEnvHttpHeaders && Object.keys(existing.rawEnvHttpHeaders).length > 0) {
              throw new McpCatalogError(
                400,
                '执行目标已变更且原条目包含 env_http_headers 凭据头引用，请显式确认保留后再保存',
                'CREDENTIAL_RETARGET_CONFIRM_REQUIRED',
              );
            }
          }

          const nextEnv = applySecretMutations(
            existing?.env ?? {},
            req.env,
            identityChanged,
            confirmed,
            'env',
          );
          const nextHeaders = req.transport === 'stdio'
            ? (Object.create(null) as Record<string, string>)
            : applySecretMutations(
              existing?.headers ?? {},
              req.headers,
              identityChanged,
              confirmed,
              'headers',
            );
          const nextEnabled = req.enabled ?? existing?.enabled ?? true;
          const nextBearerEnv = req.transport !== 'stdio' && req.bearerTokenEnvVar?.trim()
            ? req.bearerTokenEnvVar.trim()
            : undefined;
          if (nextBearerEnv && !isSafeEnvVarNameForDisplay(nextBearerEnv)) {
            throw new McpCatalogError(400, 'bearerTokenEnvVar 必须是合法环境变量名（不可填写明文令牌值）');
          }
          if (nextBearerEnv && nextBearerEnv.toUpperCase().startsWith(RESERVED_ENV_PREFIX)) {
            throw new McpCatalogError(400, 'bearerTokenEnvVar 不能引用 Armil 内部协作保留变量（YANSHI_COLLAB_*）', 'RESERVED_COLLAB_ENV_FORBIDDEN');
          }
          if (identityChanged && !confirmed && nextBearerEnv && existing?.bearerTokenEnvVar && nextBearerEnv === existing.bearerTokenEnvVar) {
            throw new McpCatalogError(
              400,
              '远程地址已变更且仍沿用原有 Bearer 环境变量引用，请显式确认保留后再保存',
              'CREDENTIAL_RETARGET_CONFIRM_REQUIRED',
            );
          }

          // 主动从远程切换为 stdio 时必须显式清除不适用字段（http_headers / env_http_headers / bearer）
          const preservedEnvHttpHeaders = req.transport === 'stdio' ? undefined : existing?.rawEnvHttpHeaders;
          assertNoReservedCollabReferences({
            command: nextCommand,
            args: nextArgs,
            cwd: nextCwd,
            url: nextUrl,
            bearerTokenEnvVar: nextBearerEnv,
            env: nextEnv,
            headers: nextHeaders,
            envHttpHeaders: preservedEnvHttpHeaders,
            extraFields: existing?.rawExtraFields,
          }, 'MCP 配置');

          expectedSaved = {
            transport: req.transport,
            enabled: nextEnabled,
            ...(nextCommand ? { command: nextCommand } : {}),
            ...(nextArgs?.length ? { args: nextArgs } : {}),
            ...(nextCwd ? { cwd: nextCwd } : {}),
            ...(nextUrl ? { url: nextUrl } : {}),
            ...(nextBearerEnv ? { bearerTokenEnvVar: nextBearerEnv } : {}),
            env: nextEnv,
            headers: req.transport === 'stdio' ? {} : nextHeaders,
          };

          if (format === 'codex-toml') {
            const nextToml = upsertTomlMcpServer(latest.content, cleanName, {
              enabled: nextEnabled,
              ...(nextCommand ? { command: nextCommand } : {}),
              ...(nextArgs?.length ? { args: nextArgs } : {}),
              ...(nextCwd ? { cwd: nextCwd } : {}),
              ...(nextUrl ? { url: nextUrl } : {}),
              ...(nextBearerEnv ? { bearerTokenEnvVar: nextBearerEnv } : {}),
              ...(Object.keys(nextEnv).length > 0 ? { env: nextEnv } : {}),
              ...(Object.keys(nextHeaders).length > 0 ? { httpHeaders: nextHeaders } : {}),
              ...(preservedEnvHttpHeaders && Object.keys(preservedEnvHttpHeaders).length > 0 ? { envHttpHeaders: preservedEnvHttpHeaders } : {}),
            });
            const reParsedToml = parseTomlMcpServers(nextToml);
            const finalTomlEntry = Object.prototype.hasOwnProperty.call(reParsedToml.servers, cleanName)
              ? reParsedToml.servers[cleanName]
              : undefined;
            if (finalTomlEntry) {
              assertNoReservedCollabReferences(finalTomlEntry, 'MCP 最终配置');
            }
            return nextToml;
          }

          if (format === 'goose-yaml') {
            return applyGooseYamlMutation(latest.content, 'upsert', cleanName, {
              mode: req.mode,
              enabled: nextEnabled,
              transport: req.transport,
              command: nextCommand,
              args: nextArgs,
              url: nextUrl,
              env: nextEnv,
              headers: nextHeaders,
            });
          }

          // JSON 系列（claude-json / json-mcp-servers / opencode-json）
          let root: Record<string, unknown> = {};
          if (latest.exists && latest.content.trim()) {
            let parsedJson: unknown;
            try { parsedJson = JSON.parse(latest.content); }
            catch { throw new McpCatalogError(409, '配置文件含 JSONC 注释或 JSON 格式错误，已降级为只读'); }
            if (!isPlainObject(parsedJson)) throw new McpCatalogError(409, '配置文件根节点不是有效 JSON 对象');
            root = parsedJson;
          }
          const beforeSnapshot = structuredClone(root);
          const resolved = resolveJsonContainer(root, format);
          if (!resolved.ok) {
            throw new McpCatalogError(409, resolved.readOnlyReason ?? '配置文件 MCP 容器结构不可无损写回');
          }

          let container = resolved.container;
          if (!container) {
            root[resolved.topKey] = {};
            container = root[resolved.topKey] as Record<string, unknown>;
          }
          const existingRaw = Object.prototype.hasOwnProperty.call(container, cleanName) && isPlainObject(container[cleanName])
            ? (container[cleanName] as Record<string, unknown>)
            : undefined;
          if (req.mode === 'create' && Object.prototype.hasOwnProperty.call(container, cleanName)) {
            throw new McpCatalogError(409, `该 Agent 下已存在同名 MCP 服务 "${cleanName}"`, 'MCP_SERVER_ALREADY_EXISTS');
          }
          const nextEntry = buildJsonServerEntry(
            format,
            existingRaw,
            {
              transport: req.transport,
              enabled: nextEnabled,
              command: nextCommand,
              args: nextArgs,
              cwd: nextCwd,
              url: nextUrl,
              env: nextEnv,
              headers: nextHeaders,
            },
            toggleStyle,
          );
          assertNoReservedCollabReferences(nextEntry, 'MCP 最终配置');
          container[cleanName] = nextEntry;

          assertJsonNonMcpUnchanged(beforeSnapshot, root, resolved.topKey);
          return `${JSON.stringify(root, null, 2)}\n`;
        },
        verify: nextContent => {
          const check = parseConfigSourceContent(nextContent, format, true, undefined, targetPath);
          if (!check.ok) throw new McpCatalogError(500, check.error ?? '写回后配置校验失败');
          const saved = check.servers.find(s => s.name === cleanName);
          if (!saved || !expectedSaved) {
            throw new McpCatalogError(500, '写回校验失败：未能重新解析出目标 MCP 条目');
          }
          if (saved.transport !== expectedSaved.transport) {
            throw new McpCatalogError(500, '写回校验失败：保存后的传输方式与预期不一致');
          }
          if (expectedSaved.transport === 'stdio') {
            if ((saved.command ?? '') !== (expectedSaved.command ?? '')) {
              throw new McpCatalogError(500, '写回校验失败：保存后的启动命令与预期不一致');
            }
            if (stableCanonicalJson(saved.args ?? []) !== stableCanonicalJson(expectedSaved.args ?? [])) {
              throw new McpCatalogError(500, '写回校验失败：保存后的命令参数与预期不一致');
            }
            if ((saved.cwd ?? '') !== (expectedSaved.cwd ?? '')) {
              throw new McpCatalogError(500, '写回校验失败：保存后的工作目录与预期不一致');
            }
            if (saved.url || saved.bearerTokenEnvVar || Object.keys(saved.headers).length > 0 || (saved.envHeaders?.length ?? 0) > 0) {
              throw new McpCatalogError(500, '写回校验失败：stdio 条目仍残留远程传输字段');
            }
          } else {
            if ((saved.url ?? '') !== (expectedSaved.url ?? '')) {
              throw new McpCatalogError(500, '写回校验失败：保存后的远程地址与预期不一致');
            }
            if (format === 'codex-toml' && (saved.bearerTokenEnvVar ?? '') !== (expectedSaved.bearerTokenEnvVar ?? '')) {
              throw new McpCatalogError(500, '写回校验失败：保存后的 Bearer 环境变量引用与预期不一致');
            }
            if (stableCanonicalJson(saved.headers) !== stableCanonicalJson(expectedSaved.headers)) {
              throw new McpCatalogError(500, '写回校验失败：保存后的请求头与预期不一致');
            }
            if (saved.command || (saved.args?.length ?? 0) > 0 || saved.cwd) {
              throw new McpCatalogError(500, '写回校验失败：远程条目仍残留本地命令字段');
            }
          }
          if (stableCanonicalJson(saved.env) !== stableCanonicalJson(expectedSaved.env)) {
            throw new McpCatalogError(500, '写回校验失败：保存后的环境变量与预期不一致');
          }
          if (adapter.nativeToggle === 'native' && saved.enabled !== expectedSaved.enabled) {
            throw new McpCatalogError(500, '写回校验失败：保存后的启用状态与预期不一致');
          }
        },
      });

      const boundFp = makeSourceBoundFingerprint(targetPath, result.realPath, result.fingerprint);
      const refreshedSnap = readConfigFileSnapshot(result.realPath);
      const refreshedParsed = parseConfigSourceContent(refreshedSnap.content, format, true, undefined, targetPath);
      const rawServer = refreshedParsed.servers.find(s => s.name === cleanName);
      const server = rawServer ? projectRawServerToDiscovered({
        raw: rawServer,
        engine: req.engine,
        scope: 'user',
        configPath: targetPath,
        resolvedConfigPath: result.realPath,
        configFormat: format,
        configFingerprint: result.fingerprint,
        targetFingerprint: computeOpaqueTargetFingerprint(rawServer, this.targetHmacKey),
        toggleCapability: adapter.userSource.toggleSupport,
      }) : undefined;

      return {
        engine: req.engine,
        name: cleanName,
        configPath: targetPath,
        fingerprint: boundFp,
        notice: `已保存 ${cleanName} 至 ${targetPath}（新会话生效）。`,
        ...(server ? { server } : {}),
      };
    } catch (err) {
      throw this.normalizeError(err);
    }
  }

  /** 删除已验证 Agent 的用户级原生 MCP 条目（绝不触碰项目/插件配置，绝不修改无关配置节） */
  async deleteServer(req: McpDeleteRequest): Promise<McpMutationResult> {
    const cleanName = assertSafeServerName(req.name);
    const adapter = getMcpAdapterSpec(req.engine);
    if (!adapter.userSource || !adapter.nativeWrite || !adapter.userSource.writable) {
      throw new McpCatalogError(
        409,
        adapter.userSource?.readOnlyReason ?? adapter.unsupportedReason ?? `${req.engine} 当前不支持删除原生 MCP 配置`,
        'MCP_WRITE_UNSUPPORTED',
      );
    }
    const targetPath = resolveUserTargetPath(adapter.userSource, this.env);
    const format = adapter.userSource.format;
    const { pathHash: expectedPathHash, contentFingerprint: expectedContentFp } = parseSourceBoundFingerprint(req.expectedFingerprint);
    const { allowedRoots, forbiddenRoots, forbiddenRealPaths } = this.buildWriteGuard(req.projects);
    const revalidateInLock = this.createLockRevalidator(adapter.userSource, targetPath, expectedPathHash, req.projects);

    try {
      const result = await updateConfigFileAtomic(targetPath, {
        expectedFingerprint: expectedContentFp,
        allowedRoots,
        forbiddenRoots,
        forbiddenRealPaths,
        maxBytes: DEFAULT_MAX_MCP_CONFIG_BYTES,
        revalidateInLock,
        transform: latest => {
          if (!latest.exists) {
            throw new McpCatalogError(404, `配置文件不存在，未找到 MCP：${cleanName}`, 'MCP_SERVER_NOT_FOUND');
          }
          // 全格式统一文件级与条目级只读预检（Goose 优先校验 builtin 409 契约）
          if (format === 'goose-yaml') {
            assertGooseExtensionWritable(latest.content, cleanName);
          }
          const preCheck = parseConfigSourceContent(latest.content, format, true, undefined, targetPath);
          if (!preCheck.ok || !preCheck.writable) {
            throw new McpCatalogError(409, preCheck.readOnlyReason ?? preCheck.error ?? '配置文件不可无损写回，已拒绝删除');
          }
          const existingParsed = preCheck.servers.find(s => s.name === cleanName);
          if (existingParsed && !existingParsed.writable) {
            throw new McpCatalogError(409, existingParsed.readOnlyReason ?? '该 MCP 条目当前为只读状态，已拒绝删除');
          }
          if (format === 'codex-toml') {
            return deleteTomlMcpServer(latest.content, cleanName);
          }
          if (format === 'goose-yaml') {
            return applyGooseYamlMutation(latest.content, 'delete', cleanName);
          }
          let root: unknown;
          try { root = JSON.parse(latest.content); }
          catch { throw new McpCatalogError(409, '配置文件含 JSONC 注释或 JSON 格式错误，已降级为只读'); }
          if (!isPlainObject(root)) throw new McpCatalogError(409, '配置文件根节点不是有效对象');
          const beforeSnapshot = structuredClone(root);
          const resolved = resolveJsonContainer(root, format);
          if (!resolved.ok) {
            throw new McpCatalogError(409, resolved.readOnlyReason ?? '配置文件 MCP 容器结构不可无损写回');
          }
          const container = resolved.container;
          if (!container || !Object.prototype.hasOwnProperty.call(container, cleanName)) {
            throw new McpCatalogError(404, `未在配置中找到 MCP：${cleanName}`, 'MCP_SERVER_NOT_FOUND');
          }
          delete container[cleanName];
          assertJsonNonMcpUnchanged(beforeSnapshot, root, resolved.topKey);
          return `${JSON.stringify(root, null, 2)}\n`;
        },
        verify: nextContent => {
          const check = parseConfigSourceContent(nextContent, format, true, undefined, targetPath);
          if (!check.ok) throw new McpCatalogError(500, check.error ?? '写回后配置校验失败');
          if (check.servers.some(s => s.name === cleanName)) {
            throw new McpCatalogError(500, '删除校验失败：目标 MCP 条目仍然存在');
          }
        },
      });

      const boundFp = makeSourceBoundFingerprint(targetPath, result.realPath, result.fingerprint);
      return {
        engine: req.engine,
        name: cleanName,
        configPath: targetPath,
        fingerprint: boundFp,
        notice: `已从 ${targetPath} 删除 ${cleanName}（新会话生效）。`,
      };
    } catch (err) {
      throw this.normalizeError(err);
    }
  }

  /** 在写锁内与 rename 前实时重新计算主候选配置与项目/插件只读集合，杜绝排队或写入期间状态漂移 */
  private createLockRevalidator(
    userSource: McpConfigSourceSpec,
    initialTargetPath: string,
    expectedPathHash: string,
    projects: readonly SkillProjectInfo[] | undefined,
  ): (lockedRealPath: string) => void {
    return lockedRealPath => {
      const liveTargetPath = resolveUserTargetPath(userSource, this.env);
      const liveTargetReal = resolveCanonicalConfigPath(liveTargetPath);
      if (
        liveTargetPath !== initialTargetPath
        || liveTargetReal !== lockedRealPath
        || computeSourcePathHash(liveTargetPath, liveTargetReal) !== expectedPathHash
      ) {
        throw new McpCatalogError(
          409,
          '目标配置文件来源已变更、主配置已出现或已被移除，已拒绝写入，请刷新后重新选择',
          'MCP_CONFIG_SOURCE_CHANGED',
        );
      }
      const freshGuard = this.buildWriteGuard(projects);
      if (!freshGuard.allowedRoots.some(root => isPathWithinRoot(lockedRealPath, root))) {
        throw new McpCatalogError(403, '目标配置文件真实路径超出用户可信配置目录，已拒绝写入');
      }
      if (
        freshGuard.forbiddenRealPaths.has(lockedRealPath)
        || freshGuard.forbiddenRoots.some(root => isPathWithinRoot(lockedRealPath, root))
      ) {
        throw new McpCatalogError(403, '目标配置文件真实路径与只读项目或插件来源冲突，已拒绝写入');
      }
    };
  }

  private buildWriteGuard(
    projects: readonly SkillProjectInfo[] | undefined,
  ): { allowedRoots: string[]; forbiddenRoots: string[]; forbiddenRealPaths: Set<string>; projectDirs: string[] } {
    const allowedRoots = computeTrustedUserRoots(this.env);
    const { readonlyRealPaths, projectDirs, forbiddenRoots } = collectAllReadonlyPaths(projects, this.env);
    return { allowedRoots, forbiddenRoots, forbiddenRealPaths: readonlyRealPaths, projectDirs };
  }

  /** 安全校验某配置文件路径属于当前快照发现的合法 MCP 配置（供 Finder 显示守卫） */
  resolveAllowedConfigPath(
    engines: readonly McpEngineDescriptorInput[],
    projects: readonly SkillProjectInfo[],
    requestedPath: string,
    selectedProjectId?: string,
  ): { rootPath: string; targetPath: string } | undefined {
    const snap = this.snapshot({ engines, projects, selectedProjectId });
    let realRequested: string;
    try { realRequested = resolveCanonicalConfigPath(requestedPath); } catch { return undefined; }
    const matched = snap.servers.find(s => s.resolvedConfigPath === realRequested || s.configPath === requestedPath)
      ?? snap.engines.find(e => e.userConfigPath && (e.userConfigPath === requestedPath || safeResolveQuiet(e.userConfigPath) === realRequested));
    if (!matched) return undefined;
    const targetPath = 'resolvedConfigPath' in matched ? matched.resolvedConfigPath : realRequested;
    const idx = targetPath.lastIndexOf('/');
    const rootPath = idx > 0 ? targetPath.slice(0, idx) : '/';
    return { rootPath, targetPath };
  }

  private normalizeError(err: unknown): McpCatalogError {
    if (err instanceof McpCatalogError) return err;
    if (err instanceof McpFileConflictError) {
      return new McpCatalogError(409, err.message, err.code);
    }
    if (err instanceof McpFileIoError) {
      return new McpCatalogError(err.status, err.message);
    }
    if (err instanceof TomlEditError) {
      return new McpCatalogError(409, err.message, 'TOML_EDIT_REJECTED');
    }
    return new McpCatalogError(500, 'MCP 配置操作失败，请检查配置文件格式或核心日志');
  }
}

function safeResolveQuiet(p: string): string | undefined {
  try { return resolveCanonicalConfigPath(p); } catch { return undefined; }
}

function safeResolveAnyPath(p: string): string | undefined {
  try { return resolveCanonicalPath(p); } catch { return undefined; }
}
