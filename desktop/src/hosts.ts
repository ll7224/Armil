/**
 * 桌面端多主机注册表、安全端点规范化、同机判定与远端 Mac 配对兑换（MH-DESK-01）。
 *
 * 安全不变量：
 * 1. 已保存令牌仅发往该 SavedHostProfile 已验证绑定的规范化 baseUrl，绝不因新地址声称相同公开 hostId 而复用旧令牌；
 * 2. 一次性配对兑换（POST /api/v1/auth/pair）永远使用独立无 Authorization 请求且 redirect: 'error'；
 * 3. 同主机下 admin 与 remote_desktop 凭证使用不同 keychainAccount，绝不静默互相覆盖；存量升级首条保留原 baseUrl 账户名；
 * 4. 凭证吊销校验 credentialRevision，防止旧异步 401 误删刚重配的新令牌；
 * 5. 本机回环与同机判定统一收口于本模块（单一真源），非默认端口回环默认按远端保守处理直至用户显式确认。
 */
import type {
  AuthWhoAmIResponse,
  HealthCapabilitiesResponse,
  HostSummaryResponse,
  PairRedeemResponse,
} from './api.js';
import {
  deleteToken as defaultDeleteToken,
  hostMetadataStorage,
  loadToken as defaultLoadToken,
  migrateHostPreferenceScope,
  rememberCoreUrl,
  saveToken as defaultSaveToken,
  savedCoreUrl,
} from './credentials.js';
import { BUILTIN_SIDECAR_PROFILE_ID, clearSidecarKeychainToken } from './sidecar-core.js';

export const SAVED_HOSTS_KEY = 'agent-os.savedHosts.v1';
export const ACTIVE_HOST_KEY = 'agent-os.activeHostId.v1';
export const DEFAULT_LOCAL_CORE_PORT = 7420;
export const DEFAULT_LOCAL_PROBE_TIMEOUT_MS = 2000;
export const DEFAULT_REMOTE_PROBE_TIMEOUT_MS = 6000;

export function isReservedSidecarAccount(account: string): boolean {
  return account.trim().startsWith('sidecar:');
}

export function isReservedSidecarProfile(
  profile: Pick<SavedHostProfile, 'id' | 'managedSidecar' | 'keychainAccount'>,
): boolean {
  return Boolean(profile.managedSidecar)
    || profile.id === BUILTIN_SIDECAR_PROFILE_ID
    || isReservedSidecarAccount(profile.keychainAccount);
}

export type EndpointIdentityCheckResult =
  | { ok: true }
  | { ok: false; kind: 'offline' | 'sidecar_collision' | 'host_mismatch' | 'missing_host_id' | 'unbound_host'; reason: string };

/**
 * 统一发送已保存 Bearer 凭据前的目标身份核验策略（收敛 connect / host-switcher / switchHost / probeOtherHosts，P0-01 Path B）：
 * - 对非 Sidecar 的本机回环端点：
 *   1. `/health` 失败（如 503/超时/离线）绝不放行继续发送 Bearer；
 *   2. 若端口正由内置 Sidecar 运行（`managedBy === 'sidecar'`），绝不发送外部凭据；
 *   3. 若已绑定 `expectedHostId`，要求 `/health.hostId` 存在且完全一致；
 *   4. 若 `requireBoundHostId === true`（手动留空复连或后台 `/host/summary` 探测）且本地尚未绑定 `expectedHostId`，
 *      由于本机回环端口无 TLS 域名锚定，拒绝无身份依据自动复用旧令牌。
 * - 对远端 HTTPS 端点：若本地已绑定 `expectedHostId`，要求 `/health.hostId`（若有）与之匹配；留空复连时亦要求 `/health.hostId` 不得缺失或变更。
 */
export function validateEndpointIdentityBeforeAuth(input: {
  baseUrl: string;
  expectedHostId?: string;
  isManagedSidecar?: boolean;
  requireBoundHostId?: boolean;
  health: HealthCapabilitiesResponse | null | undefined;
}): EndpointIdentityCheckResult {
  const { baseUrl, expectedHostId, isManagedSidecar, requireBoundHostId, health } = input;
  const isLoopback = isLoopbackEndpoint(baseUrl).loopback;
  if (isManagedSidecar) {
    return { ok: true };
  }
  if (isLoopback) {
    if (!health?.ok) {
      return {
        ok: false,
        kind: 'offline',
        reason: `无法核验本机核心 ${shortenEndpointLabel(baseUrl)} 的健康状态，已中止发送已保存凭据。`,
      };
    }
    if (health.runtime?.managedBy === 'sidecar') {
      return {
        ok: false,
        kind: 'sidecar_collision',
        reason: '当前端口正由内置核心运行，已中止发送外部核心凭据；如需切换内置核心请使用「内置本机核心」入口。',
      };
    }
    if (expectedHostId) {
      if (!health.hostId) {
        return {
          ok: false,
          kind: 'missing_host_id',
          reason: '该地址未返回主机身份（hostId 缺失），已中止复用旧令牌，请重新填写新管理员令牌。',
        };
      }
      if (health.hostId !== expectedHostId) {
        return {
          ok: false,
          kind: 'host_mismatch',
          reason: '该地址的主机身份已变更，已中止复用旧令牌，请重新填写新管理员令牌。',
        };
      }
      return { ok: true };
    }
    if (requireBoundHostId) {
      return {
        ok: false,
        kind: 'unbound_host',
        reason: '该本机地址尚未绑定主机身份（hostId），已中止自动复用旧令牌，请手动填写管理员令牌重新认证。',
      };
    }
    return { ok: true };
  }

  // 非回环（HTTPS 远端）：有期望 hostId 时校验匹配（留空复连同时拒绝缺失 hostId）
  if (expectedHostId && health?.ok) {
    if (health.hostId && health.hostId !== expectedHostId) {
      return {
        ok: false,
        kind: 'host_mismatch',
        reason: '该地址的主机身份已变更，已中止复用旧令牌，请重新填写新管理员令牌。',
      };
    }
    if (requireBoundHostId && !health.hostId) {
      return {
        ok: false,
        kind: 'missing_host_id',
        reason: '该地址未返回主机身份（hostId 缺失），已中止复用旧令牌，请重新填写新管理员令牌。',
      };
    }
  }
  return { ok: true };
}

export interface HostCapabilitiesCache {
  mobilePairing?: boolean;
  keepAwake?: boolean;
  pushRelay?: boolean;
  multiHost?: boolean;
  remoteDesktopPairing?: boolean;
  coreRestart?: boolean;
}

export interface SavedHostProfile {
  /** 本地稳定槽 ID（UUID 或升级迁移键） */
  id: string;
  /** 最近一次鉴权确认的 Core 持久化 128-bit hostId */
  hostId?: string;
  /** 规范化端点（令牌发送唯一信任锚点） */
  baseUrl: string;
  /** 用户在当前桌面端为该主机起的本地备注名 */
  alias?: string;
  /** 目标 Core 上报的显示名 */
  hostName?: string;
  authKind: 'admin' | 'device';
  scope?: 'remote_desktop';
  deviceId?: string;
  deviceName?: string;
  /** 显式强制按远端处理（只能收紧，不可放宽） */
  forceRemote?: boolean;
  /** 非默认端口回环是否经用户显式确认为本机多实例（默认 false） */
  localHostConfirmed?: boolean;
  /** 是否为随 Armil.app 内嵌托管的本机 Sidecar 核心（CR-05） */
  managedSidecar?: boolean;
  /** 钥匙串账户名（存量升级首条沿用原 baseUrl；新增条按 admin:/device: 隔离） */
  keychainAccount: string;
  /** 每次写入新令牌单调 +1，防止旧异步 401 误删新令牌 */
  credentialRevision: number;
  revoked?: boolean;
  capabilities?: HostCapabilitiesCache;
  lastConnectedAt?: string;
  createdAt: string;
}

export interface ParsedPairingBundle {
  v: 1;
  scope: 'remote_desktop';
  endpoint: string;
  code: string;
  expiresAt: string;
  hostId?: string;
  hostName?: string;
}

export type HostProbeErrorKind = 'timeout' | 'keychain' | 'network' | 'http' | 'mismatch';

export interface HostProbeResult {
  profileId: string;
  status: 'online' | 'offline' | 'revoked';
  latencyMs?: number;
  summary?: HostSummaryResponse;
  health?: HealthCapabilitiesResponse;
  errorKind?: HostProbeErrorKind;
  error?: string;
}

export type HostConflictKind =
  | { kind: 'none' }
  | { kind: 'existing'; profile: SavedHostProfile }
  | { kind: 'same_endpoint_different_host'; existing: SavedHostProfile; incomingHostId: string }
  | { kind: 'same_host_different_endpoint'; existing: SavedHostProfile; incomingBaseUrl: string }
  | { kind: 'same_host_different_auth_kind'; existing: SavedHostProfile };

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export interface HostRegistryDeps {
  storage?: StorageLike | null;
  loadToken?: (account: string) => Promise<string | undefined>;
  saveToken?: (account: string, token: string) => Promise<void>;
  deleteToken?: (account: string) => Promise<void>;
  clearSidecarCredential?: () => Promise<void>;
  fetchImpl?: typeof fetch;
  now?: () => number;
}

function defaultStorage(): StorageLike | null {
  return hostMetadataStorage();
}

function randomProfileId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `hp_${crypto.randomUUID()}`;
  }
  return `hp_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
}

/**
 * 规范化核心端点 URL，并与 `tauri.conf.json` CSP (`http://127.0.0.1:* http://localhost:* https:`) 严格对齐：
 * - 拒绝内嵌 username/password、search、hash；
 * - 仅允许 `https:` 或 `http://127.0.0.1[:port]` / `http://localhost[:port]`；
 * - 去除尾部斜杠，保留合法 Tailscale Serve / 反向代理路径前缀。
 */
export function normalizeEndpoint(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) throw new Error('请输入核心地址');
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error('核心地址格式无效，请输入完整地址（例如 https://mac.ts.net 或 http://127.0.0.1:7420）');
  }
  if (parsed.username || parsed.password) {
    throw new Error('核心地址禁止包含用户名或密码');
  }
  if (parsed.search || parsed.hash) {
    throw new Error('核心地址不能包含查询参数或锚点片段');
  }
  const protocol = parsed.protocol.toLowerCase();
  const hostname = parsed.hostname.toLowerCase();
  if (protocol === 'https:') {
    if (!hostname) throw new Error('核心地址缺少主机名');
  } else if (protocol === 'http:') {
    if (hostname !== '127.0.0.1' && hostname !== 'localhost') {
      throw new Error('远端核心仅允许通过 HTTPS 连接（例如 Tailscale Serve https://*.ts.net）；明文 HTTP 仅限本机 127.0.0.1 或 localhost');
    }
  } else {
    throw new Error(`不支持的地址协议：${parsed.protocol}（仅支持 https:// 或本机 http://127.0.0.1 / http://localhost）`);
  }
  const cleanPath = parsed.pathname.replace(/\/+$/, '');
  return `${parsed.origin}${cleanPath}`;
}

export function isLoopbackEndpoint(baseUrl: string): { loopback: boolean; isDefaultLocalPort: boolean; port: number | null } {
  const trimmed = baseUrl.trim();
  if (!trimmed) return { loopback: false, isDefaultLocalPort: false, port: null };
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { loopback: false, isDefaultLocalPort: false, port: null };
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { loopback: false, isDefaultLocalPort: false, port: null };
  }
  const host = parsed.hostname.toLowerCase();
  let loopback = host === 'localhost' || host === '::1' || host === '[::1]';
  if (!loopback && /^127\.(?:\d{1,3}\.){2}\d{1,3}$/.test(host)) {
    loopback = host.split('.').every(part => {
      const value = Number(part);
      return Number.isInteger(value) && value >= 0 && value <= 255;
    });
  }
  if (!loopback) return { loopback: false, isDefaultLocalPort: false, port: null };
  const explicitPort = parsed.port ? Number(parsed.port) : (parsed.protocol === 'https:' ? 443 : 80);
  const port = Number.isInteger(explicitPort) ? explicitPort : null;
  return { loopback: true, isDefaultLocalPort: port === DEFAULT_LOCAL_CORE_PORT, port };
}

/** 唯一回环地址判定真源（供 native-open.ts / core-sync.ts 统一复用） */
export function isLoopbackCoreUrl(baseUrl: string): boolean {
  return isLoopbackEndpoint(baseUrl).loopback;
}

/**
 * 统一判定当前会话是否处于可信「同机管理员」上下文（决定是否允许原生 Finder / 终端 / 目录选择器 / launchd 重启）。
 * - `remote_desktop` 设备令牌或 `forceRemote === true` 一律返回 `false`；
 * - 非默认端口（!= 7420）回环连接（如 SSH 端口转发 `127.0.0.1:17420`）默认按远端处理，仅用户显式确认 `localHostConfirmed === true` 后才开放本机壳。
 */
export function isLocalHostContext(
  profileOrBaseUrl: Pick<SavedHostProfile, 'baseUrl' | 'authKind' | 'forceRemote' | 'localHostConfirmed' | 'managedSidecar'> | string,
  auth?: { kind?: 'admin' | 'device' },
): boolean {
  if (typeof profileOrBaseUrl === 'string') {
    if (auth?.kind === 'device') return false;
    const info = isLoopbackEndpoint(profileOrBaseUrl);
    return info.loopback && info.isDefaultLocalPort;
  }
  if (profileOrBaseUrl.forceRemote) return false;
  if (profileOrBaseUrl.authKind !== 'admin') return false;
  if (auth?.kind && auth.kind !== 'admin') return false;
  const info = isLoopbackEndpoint(profileOrBaseUrl.baseUrl);
  if (!info.loopback) return false;
  return info.isDefaultLocalPort || profileOrBaseUrl.localHostConfirmed === true || profileOrBaseUrl.managedSidecar === true;
}

export function shortenEndpointLabel(baseUrl: string): string {
  try {
    const parsed = new URL(baseUrl);
    const path = parsed.pathname.replace(/\/+$/, '');
    return `${parsed.host}${path}`;
  } catch {
    return baseUrl.replace(/^https?:\/\//i, '').replace(/\/+$/, '');
  }
}

export function displayHostLabel(profile: Pick<SavedHostProfile, 'alias' | 'hostName' | 'baseUrl' | 'managedSidecar'>): string {
  const alias = profile.alias?.trim();
  if (alias) return alias;
  const hostName = profile.hostName?.trim();
  if (hostName) return hostName;
  if (profile.managedSidecar) return '本机 Mac';
  const info = isLoopbackEndpoint(profile.baseUrl);
  if (info.loopback && info.isDefaultLocalPort) return '本机 Mac';
  return shortenEndpointLabel(profile.baseUrl);
}

export function hostPreferenceScopeKey(profile: Pick<SavedHostProfile, 'id' | 'hostId' | 'baseUrl'>): string {
  return profile.hostId || profile.id || profile.baseUrl;
}

export function newKeychainAccount(authKind: 'admin' | 'device', baseUrl: string, deviceId?: string): string {
  if (authKind === 'device') {
    return `device:${baseUrl}:${deviceId ?? 'pending'}`;
  }
  return `admin:${baseUrl}`;
}

function decodeBase64UrlUtf8(encoded: string): string {
  const normalized = encoded.replace(/-/g, '+').replace(/_/g, '/');
  const pad = normalized.length % 4 === 0 ? '' : '='.repeat(4 - (normalized.length % 4));
  const binary = atob(normalized + pad);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
}

/** 解析公司 Mac 复制的 `armil-pair:v1:<base64url>` 组合配对串 */
export function parsePairingBundle(raw: string): ParsedPairingBundle | null {
  const trimmed = raw.trim();
  const prefix = 'armil-pair:v1:';
  if (!trimmed.startsWith(prefix)) return null;
  const payload = trimmed.slice(prefix.length).trim();
  if (!payload || !/^[A-Za-z0-9_-]+$/.test(payload)) return null;
  try {
    const parsed = JSON.parse(decodeBase64UrlUtf8(payload)) as Record<string, unknown>;
    if (parsed.v !== 1 || parsed.scope !== 'remote_desktop') return null;
    if (typeof parsed.endpoint !== 'string' || typeof parsed.code !== 'string' || typeof parsed.expiresAt !== 'string') {
      return null;
    }
    const endpoint = normalizeEndpoint(parsed.endpoint);
    const code = parsed.code.trim();
    if (!code) return null;
    return {
      v: 1,
      scope: 'remote_desktop',
      endpoint,
      code,
      expiresAt: parsed.expiresAt,
      ...(typeof parsed.hostId === 'string' && parsed.hostId.trim() ? { hostId: parsed.hostId.trim() } : {}),
      ...(typeof parsed.hostName === 'string' && parsed.hostName.trim() ? { hostName: parsed.hostName.trim() } : {}),
    };
  } catch {
    return null;
  }
}

export async function probeEndpointHealth(
  baseUrl: string,
  options: { fetchImpl?: typeof fetch; signal?: AbortSignal } = {},
): Promise<{ ok: boolean; status: number; latencyMs: number; health: HealthCapabilitiesResponse | null }> {
  const fetchFn = options.fetchImpl ?? fetch;
  const started = Date.now();
  const res = await fetchFn(`${baseUrl}/api/v1/health`, {
    method: 'GET',
    cache: 'no-store',
    redirect: 'error',
    ...(options.signal ? { signal: options.signal } : {}),
  });
  const latencyMs = Math.max(0, Date.now() - started);
  if (!res.ok) return { ok: false, status: res.status, latencyMs, health: null };
  const health = await res.json().catch(() => null) as HealthCapabilitiesResponse | null;
  return { ok: Boolean(health?.ok), status: res.status, latencyMs, health };
}

/**
 * 独立无 Bearer 远端 Mac 配对兑换：
 * 1. 先探测 `/api/v1/health`：旧 Core 若缺少 `remoteDesktopPairing: true` 直接提示升级，绝不降级成手机配对；
 * 2. 使用不带任何 `Authorization` 头且 `redirect: 'error'` 的独立请求调用 `POST /api/v1/auth/pair`；
 * 3. 强校验响应中的 `token / deviceId / scope === 'remote_desktop' / platform === 'macos' / hostId`。
 */
export async function redeemRemoteDesktopPairing(
  input: { endpoint: string; code: string; deviceName: string; appVersion?: string },
  options: { fetchImpl?: typeof fetch; signal?: AbortSignal } = {},
): Promise<PairRedeemResponse> {
  const fetchFn = options.fetchImpl ?? fetch;
  const endpoint = normalizeEndpoint(input.endpoint);
  const code = input.code.trim();
  const deviceName = input.deviceName.trim();
  if (!code) throw new Error('请输入 8 位配对码');
  if (!deviceName) throw new Error('请输入当前 Mac 显示名称');

  let healthProbe: Awaited<ReturnType<typeof probeEndpointHealth>>;
  try {
    healthProbe = await probeEndpointHealth(endpoint, { fetchImpl: fetchFn, signal: options.signal });
  } catch (error) {
    throw new Error(`无法连接目标主机 ${shortenEndpointLabel(endpoint)}：${(error as Error).message}`);
  }
  if (!healthProbe.ok || !healthProbe.health) {
    throw new Error(`无法连接目标主机 ${shortenEndpointLabel(endpoint)}（HTTP ${healthProbe.status}）`);
  }
  if (healthProbe.health.capabilities?.remoteDesktopPairing !== true) {
    throw Object.assign(
      new Error('目标 Mac 核心版本较旧，请升级后再使用远端 Mac 配对码，或切换至「管理员令牌」直连'),
      { code: 'REMOTE_PAIRING_UNSUPPORTED' },
    );
  }

  const res = await fetchFn(`${endpoint}/api/v1/auth/pair`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    redirect: 'error',
    body: JSON.stringify({
      code,
      deviceName,
      platform: 'macos',
      scope: 'remote_desktop',
      ...(input.appVersion ? { appVersion: input.appVersion } : {}),
    }),
    ...(options.signal ? { signal: options.signal } : {}),
  });
  const body = await res.json().catch(() => ({})) as Partial<PairRedeemResponse> & { error?: string; code?: string };
  if (!res.ok) {
    let msg = body.error || `配对失败（HTTP ${res.status}）`;
    if (body.code === 'PAIRING_SCOPE_MISMATCH') {
      msg = '该配对码仅限手机伴侣使用，请在目标 Mac 切换至「远端 Mac」重新生成配对码';
    } else if (body.code === 'PAIRING_CODE_EXPIRED') {
      msg = '配对码已过期，请在目标 Mac 重新生成';
    } else if (body.code === 'PAIRING_CODE_USED') {
      msg = '配对码已被使用，请在目标 Mac 重新生成';
    } else if (body.code === 'PAIRING_CODE_INVALID') {
      msg = '配对码不正确，请核对后重试';
    } else if (body.code === 'RATE_LIMITED') {
      msg = '尝试次数过多，请 1 分钟后再试';
    }
    throw Object.assign(new Error(msg), { status: res.status, ...(body.code ? { code: body.code } : {}) });
  }
  if (
    typeof body.token !== 'string' || !body.token
    || typeof body.deviceId !== 'string' || !body.deviceId
    || body.scope !== 'remote_desktop'
    || body.platform !== 'macos'
  ) {
    throw new Error('目标主机返回了无效的远端桌面配对响应，请确认目标核心版本');
  }
  if (healthProbe.health.hostId && body.hostId && healthProbe.health.hostId !== body.hostId) {
    throw new Error('目标主机身份校验不一致（/health 与 /auth/pair 返回的 hostId 不匹配），已中止配对');
  }
  return body as PairRedeemResponse;
}

export class HostRegistry {
  private readonly storage: StorageLike | null;
  private readonly loadTokenFn: (account: string) => Promise<string | undefined>;
  private readonly saveTokenFn: (account: string, token: string) => Promise<void>;
  private readonly deleteTokenFn: (account: string) => Promise<void>;
  private readonly clearSidecarCredentialFn: () => Promise<void>;
  private readonly fetchFn: typeof fetch;
  private readonly now: () => number;

  constructor(deps: HostRegistryDeps = {}) {
    this.storage = deps.storage === undefined ? defaultStorage() : deps.storage;
    this.loadTokenFn = deps.loadToken ?? defaultLoadToken;
    this.saveTokenFn = deps.saveToken ?? defaultSaveToken;
    this.deleteTokenFn = deps.deleteToken ?? defaultDeleteToken;
    this.clearSidecarCredentialFn = deps.clearSidecarCredential ?? clearSidecarKeychainToken;
    this.fetchFn = deps.fetchImpl ?? fetch;
    this.now = deps.now ?? Date.now;
  }

  private readAllRaw(): SavedHostProfile[] | null {
    if (!this.storage) return null;
    try {
      const raw = this.storage.getItem(SAVED_HOSTS_KEY);
      if (!raw) return null;
      const parsed = JSON.parse(raw);
      if (!Array.isArray(parsed)) return null;
      return parsed.filter((item): item is SavedHostProfile => (
        Boolean(item)
        && typeof item === 'object'
        && typeof (item as SavedHostProfile).id === 'string'
        && typeof (item as SavedHostProfile).baseUrl === 'string'
        && typeof (item as SavedHostProfile).keychainAccount === 'string'
      ));
    } catch {
      return null;
    }
  }

  private writeAll(profiles: SavedHostProfile[]): void {
    if (!this.storage) return;
    try {
      this.storage.setItem(SAVED_HOSTS_KEY, JSON.stringify(profiles));
    } catch { /* ignore storage quota errors */ }
  }

  /**
   * 首次升级零摩擦迁移：若 `agent-os.savedHosts.v1` 尚不存在，按旧版 `agent-os.coreUrl`
   * 创建首条主机配置，并沿用原 `keychainAccount = oldBaseUrl`（零额外钥匙串授权弹窗）。
   */
  ensureMigrated(fallbackUrl?: string): SavedHostProfile[] {
    const existing = this.readAllRaw();
    if (existing) return existing;
    let storedLegacyUrl: string | undefined;
    try {
      const fromStorage = this.storage?.getItem('agent-os.coreUrl')?.trim();
      if (fromStorage) storedLegacyUrl = fromStorage;
    } catch { /* ignore */ }
    const rawUrl = (fallbackUrl ?? storedLegacyUrl ?? savedCoreUrl()).trim().replace(/\/+$/, '');
    if (!rawUrl) {
      this.writeAll([]);
      return [];
    }
    let normalized = rawUrl;
    try {
      normalized = normalizeEndpoint(rawUrl);
    } catch {
      // 保留存量旧地址以免升级直接丢弃既有连接配置
    }
    const nowIso = new Date(this.now()).toISOString();
    const migrated: SavedHostProfile = {
      id: 'legacy-primary',
      baseUrl: normalized,
      authKind: 'admin',
      localHostConfirmed: isLoopbackEndpoint(normalized).isDefaultLocalPort,
      keychainAccount: rawUrl,
      credentialRevision: 1,
      createdAt: nowIso,
    };
    this.writeAll([migrated]);
    this.setActiveId(migrated.id);
    return [migrated];
  }

  /** 仅读取当前已落盘主机列表，不触发存量迁移占位写入 */
  listExisting(): SavedHostProfile[] {
    return this.readAllRaw() ?? [];
  }

  /** 全新空白安装确认走内置核心时显式落盘空列表，避免后续 list() 自动创建 legacy-primary（P0-03） */
  ensureInitializedEmpty(): void {
    if (this.readAllRaw() === null) {
      this.writeAll([]);
    }
  }

  list(): SavedHostProfile[] {
    return this.ensureMigrated();
  }

  get(profileId: string): SavedHostProfile | undefined {
    return this.list().find(p => p.id === profileId);
  }

  getActiveId(): string | undefined {
    const profiles = this.list();
    if (!this.storage) return profiles[0]?.id;
    try {
      const id = this.storage.getItem(ACTIVE_HOST_KEY);
      if (id && profiles.some(p => p.id === id)) return id;
    } catch { /* ignore */ }
    return profiles[0]?.id;
  }

  setActiveId(profileId: string | undefined): void {
    if (!this.storage) return;
    try {
      if (!profileId) this.storage.removeItem(ACTIVE_HOST_KEY);
      else this.storage.setItem(ACTIVE_HOST_KEY, profileId);
    } catch { /* ignore */ }
    if (profileId) {
      const prof = this.get(profileId);
      if (prof) rememberCoreUrl(prof.baseUrl);
    }
  }

  getActive(): SavedHostProfile | undefined {
    const id = this.getActiveId();
    return id ? this.get(id) : undefined;
  }

  findByBaseUrl(baseUrl: string, authKind?: 'admin' | 'device'): SavedHostProfile | undefined {
    const clean = baseUrl.trim().replace(/\/+$/, '');
    return this.list().find(p => p.baseUrl === clean && (!authKind || p.authKind === authKind));
  }

  /** 按规范化地址查找非内置托管的外部/远端主机（排除 `builtin-sidecar` / `sidecar:*` 保留命名空间，P0-01/P1-01） */
  findExternalByBaseUrl(baseUrl: string, authKind?: 'admin' | 'device'): SavedHostProfile | undefined {
    const clean = baseUrl.trim().replace(/\/+$/, '');
    return this.list().find(
      p => !isReservedSidecarProfile(p) && p.baseUrl === clean && (!authKind || p.authKind === authKind),
    );
  }

  findByHostId(hostId: string): SavedHostProfile | undefined {
    if (!hostId) return undefined;
    return this.list().find(p => p.hostId === hostId);
  }

  /**
   * 显式检测新增/接入主机时的身份与地址冲突（绝不静默跨地址复用旧令牌，亦不静默覆盖 admin 与 device 凭证）。
   * 默认跳过内置托管核心保留命名空间（`builtin-sidecar` / `sidecar:*`），确保同地址外部核心与内置核心严格隔离（P1-01）。
   * 按严格优先级四步扫描，避免同地址并存 admin/device 时被排在前面的条目截断：
   * 1. 同地址任意条目出现不同 hostId → same_endpoint_different_host
   * 2. 同地址存在相同 authKind → existing
   * 3. 其他地址存在相同 hostId（优先匹配相同 authKind）→ same_host_different_endpoint
   * 4. 同地址存在不同 authKind → same_host_different_auth_kind
   */
  detectConflict(input: { baseUrl: string; hostId?: string; authKind: 'admin' | 'device'; deviceId?: string }): HostConflictKind {
    const profiles = this.list().filter(p => !isReservedSidecarProfile(p));
    const sameEndpoint = profiles.filter(p => p.baseUrl === input.baseUrl);
    if (input.hostId) {
      const diffHost = sameEndpoint.find(p => Boolean(p.hostId) && p.hostId !== input.hostId);
      if (diffHost) {
        return { kind: 'same_endpoint_different_host', existing: diffHost, incomingHostId: input.hostId };
      }
    }
    const exactMatch = sameEndpoint.find(p => p.authKind === input.authKind);
    if (exactMatch) {
      return { kind: 'existing', profile: exactMatch };
    }
    if (input.hostId) {
      const sameHostSameKind = profiles.find(
        p => p.hostId === input.hostId && p.baseUrl !== input.baseUrl && p.authKind === input.authKind,
      );
      const sameHostAny = sameHostSameKind
        ?? profiles.find(p => p.hostId === input.hostId && p.baseUrl !== input.baseUrl);
      if (sameHostAny) {
        return { kind: 'same_host_different_endpoint', existing: sameHostAny, incomingBaseUrl: input.baseUrl };
      }
    }
    const diffKind = sameEndpoint.find(p => p.authKind !== input.authKind);
    if (diffKind) {
      return { kind: 'same_host_different_auth_kind', existing: diffKind };
    }
    return { kind: 'none' };
  }

  upsertProfile(
    input: Omit<SavedHostProfile, 'id' | 'createdAt' | 'credentialRevision'> & {
      id?: string;
      createdAt?: string;
      credentialRevision?: number;
      /** 整槽替换模式（冲突替换/重绑时使用）：仅保留 id/createdAt/credentialRevision/可选 alias，清除互斥旧字段 */
      replaceFields?: boolean;
    },
  ): SavedHostProfile {
    const { replaceFields, ...fields } = input;
    const isSidecarWrite = fields.managedSidecar === true;
    if (!isSidecarWrite) {
      if (fields.id === BUILTIN_SIDECAR_PROFILE_ID || isReservedSidecarAccount(fields.keychainAccount)) {
        throw new Error('RESERVED_SIDECAR_NAMESPACE: 内置核心标识与钥匙串槽位为保留命名空间，禁止外部主机复用');
      }
    }
    const profiles = this.list();
    const nowIso = new Date(this.now()).toISOString();
    const idx = fields.id ? profiles.findIndex(p => p.id === fields.id) : -1;
    if (idx >= 0) {
      const prev = profiles[idx]!;
      if (!isSidecarWrite && isReservedSidecarProfile(prev)) {
        throw new Error('RESERVED_SIDECAR_NAMESPACE: 禁止将外部主机配置覆盖写入内置核心槽位');
      }
      const updated: SavedHostProfile = replaceFields
        ? {
          ...(prev.alias && fields.alias === undefined ? { alias: prev.alias } : {}),
          ...fields,
          id: prev.id,
          createdAt: prev.createdAt,
          credentialRevision: fields.credentialRevision ?? prev.credentialRevision,
        }
        : {
          ...prev,
          ...fields,
          id: prev.id,
          createdAt: prev.createdAt,
          credentialRevision: fields.credentialRevision ?? prev.credentialRevision,
        };
      // 确保互斥身份字段绝不残留
      if (updated.authKind === 'admin') {
        delete updated.scope;
        delete updated.deviceId;
        delete updated.deviceName;
      } else {
        delete updated.localHostConfirmed;
        delete updated.managedSidecar;
      }
      profiles[idx] = updated;
      this.writeAll(profiles);
      return updated;
    }
    const created: SavedHostProfile = {
      ...fields,
      id: fields.id ?? randomProfileId(),
      credentialRevision: fields.credentialRevision ?? 1,
      createdAt: fields.createdAt ?? nowIso,
    };
    if (created.authKind === 'admin') {
      delete created.scope;
      delete created.deviceId;
      delete created.deviceName;
    } else {
      delete created.localHostConfirmed;
      delete created.managedSidecar;
    }
    profiles.push(created);
    this.writeAll(profiles);
    return created;
  }

  /** 安全清理已被替代的旧钥匙串槽（绝不允许删除 `sidecar:*` 保留槽位，P1-01/P1-07） */
  async deleteKeychainAccount(account: string): Promise<void> {
    if (!account || isReservedSidecarAccount(account)) return;
    try {
      await this.deleteTokenFn(account);
    } catch { /* best effort keychain cleanup */ }
  }

  renameProfile(profileId: string, alias: string): SavedHostProfile | undefined {
    const profiles = this.list();
    const idx = profiles.findIndex(p => p.id === profileId);
    if (idx < 0) return undefined;
    const cleaned = alias.trim().slice(0, 40);
    const next: SavedHostProfile = { ...profiles[idx]! };
    if (cleaned) next.alias = cleaned;
    else delete next.alias;
    profiles[idx] = next;
    this.writeAll(profiles);
    return next;
  }

  /** 将已保存的非默认端口本机回环管理员配置确认为可信同机核心（开放管家、Finder 与终端；拒绝远端/设备/forceRemote）。 */
  confirmLocalHost(profileId: string): SavedHostProfile | undefined {
    const profiles = this.list();
    const idx = profiles.findIndex(p => p.id === profileId);
    if (idx < 0) return undefined;
    const prev = profiles[idx]!;
    if (prev.authKind !== 'admin' || prev.forceRemote || !isLoopbackEndpoint(prev.baseUrl).loopback) {
      return undefined;
    }
    if (prev.localHostConfirmed === true) return prev;
    const next: SavedHostProfile = { ...prev, localHostConfirmed: true };
    profiles[idx] = next;
    this.writeAll(profiles);
    return next;
  }

  /** 将令牌写入该主机专属 keychainAccount，并单调递增 credentialRevision（禁止外部写入 `sidecar:*` 保留槽，P1-01） */
  async saveProfileCredential(profileId: string, token: string): Promise<SavedHostProfile> {
    const profiles = this.list();
    const idx = profiles.findIndex(p => p.id === profileId);
    if (idx < 0) throw new Error(`主机配置不存在：${profileId}`);
    const prev = profiles[idx]!;
    if (isReservedSidecarProfile(prev) || isReservedSidecarAccount(prev.keychainAccount)) {
      throw new Error('RESERVED_KEYCHAIN_NAMESPACE: 内置核心凭据仅由原生托管核心写入，禁止外部覆盖');
    }
    await this.saveTokenFn(prev.keychainAccount, token);
    const next: SavedHostProfile = {
      ...prev,
      credentialRevision: prev.credentialRevision + 1,
      revoked: false,
      lastConnectedAt: new Date(this.now()).toISOString(),
    };
    profiles[idx] = next;
    this.writeAll(profiles);
    return next;
  }

  /** 仅从该主机绑定的 keychainAccount 读取令牌（绝不读取其他地址或内置 `sidecar:*` 保留槽，P0-01/P1-01） */
  async loadProfileCredential(profileId: string): Promise<string | undefined> {
    const profile = this.get(profileId);
    if (!profile) return undefined;
    if (isReservedSidecarProfile(profile) || isReservedSidecarAccount(profile.keychainAccount)) {
      return undefined;
    }
    return this.loadTokenFn(profile.keychainAccount);
  }

  /**
   * 仅当 credentialRevision 精确匹配时才删除钥匙串令牌并标 revoked（防止旧异步 401 误删刚重配的新令牌）。
   */
  async revokeProfileCredential(profileId: string, expectedRevision: number): Promise<boolean> {
    const profiles = this.list();
    const idx = profiles.findIndex(p => p.id === profileId);
    if (idx < 0) return false;
    const current = profiles[idx]!;
    if (current.credentialRevision !== expectedRevision) return false;
    const sharedByOther = profiles.some(
      (p, i) => i !== idx && p.keychainAccount === current.keychainAccount,
    );
    if (!sharedByOther) {
      try {
        if (isReservedSidecarProfile(current) || isReservedSidecarAccount(current.keychainAccount)) {
          await this.clearSidecarCredentialFn();
        } else {
          await this.deleteTokenFn(current.keychainAccount);
        }
      } catch { /* best effort keychain cleanup */ }
    }
    profiles[idx] = { ...current, revoked: true };
    this.writeAll(profiles);
    return true;
  }

  /** 删除主机配置；若为远端配对主机且开启 tryRemoteUnpair，先尽力 2s 通知目标机自解绑 */
  async removeProfile(
    profileId: string,
    options: { tryRemoteUnpair?: boolean; timeoutMs?: number } = {},
  ): Promise<{ removed: boolean; remoteUnpaired: boolean }> {
    const profiles = this.list();
    const idx = profiles.findIndex(p => p.id === profileId);
    if (idx < 0) return { removed: false, remoteUnpaired: false };
    const target = profiles[idx]!;
    let remoteUnpaired = false;
    if (target.authKind === 'device' && !isReservedSidecarProfile(target) && options.tryRemoteUnpair !== false && !target.revoked) {
      try {
        const token = await this.loadTokenFn(target.keychainAccount);
        if (token) {
          const ac = new AbortController();
          const timer = setTimeout(() => ac.abort(), options.timeoutMs ?? 2000);
          try {
            const res = await this.fetchFn(`${target.baseUrl}/api/v1/auth/devices/me`, {
              method: 'DELETE',
              headers: { authorization: `Bearer ${token}` },
              redirect: 'error',
              signal: ac.signal,
            });
            remoteUnpaired = res.ok;
          } finally {
            clearTimeout(timer);
          }
        }
      } catch {
        // 目标机离线/超时仍允许本地移除
      }
    }
    const sharedByOther = profiles.some(
      (p, i) => i !== idx && p.keychainAccount === target.keychainAccount,
    );
    if (!sharedByOther) {
      try {
        if (isReservedSidecarProfile(target) || isReservedSidecarAccount(target.keychainAccount)) {
          await this.clearSidecarCredentialFn();
        } else {
          await this.deleteTokenFn(target.keychainAccount);
        }
      } catch { /* ignore */ }
    }
    profiles.splice(idx, 1);
    this.writeAll(profiles);
    if (this.getActiveId() === profileId) {
      this.setActiveId(profiles[0]?.id);
    }
    return { removed: true, remoteUnpaired };
  }

  /**
   * 同步 `/auth/whoami` 与 `/health` 元数据；若同一 baseUrl 出现与已绑定 hostId 不同的新 hostId，
   * 不覆盖原 hostId，返回 `hostIdMismatch` 交由上层拦截并提示用户确认身份。
   */
  syncMetadataFromServer(
    profileId: string,
    who: AuthWhoAmIResponse,
    health?: HealthCapabilitiesResponse | null,
  ): { profile: SavedHostProfile; hostIdMismatch?: { expectedHostId: string; actualHostId: string } } {
    const profiles = this.list();
    const idx = profiles.findIndex(p => p.id === profileId);
    if (idx < 0) throw new Error(`主机配置不存在：${profileId}`);
    const prev = profiles[idx]!;
    const incomingHostId = who.hostId || health?.hostId;
    if (prev.hostId && incomingHostId && prev.hostId !== incomingHostId) {
      return {
        profile: prev,
        hostIdMismatch: { expectedHostId: prev.hostId, actualHostId: incomingHostId },
      };
    }
    const next: SavedHostProfile = {
      ...prev,
      ...(incomingHostId ? { hostId: incomingHostId } : {}),
      ...(who.hostName ? { hostName: who.hostName } : {}),
      authKind: who.kind,
      ...(who.kind === 'device' ? { scope: 'remote_desktop' as const, deviceId: who.deviceId, deviceName: who.deviceName } : {}),
      ...(health?.capabilities ? {
        capabilities: {
          mobilePairing: health.capabilities.mobilePairing,
          keepAwake: health.capabilities.keepAwake,
          pushRelay: health.capabilities.pushRelay,
          multiHost: health.capabilities.multiHost,
          remoteDesktopPairing: health.capabilities.remoteDesktopPairing,
          coreRestart: health.capabilities.coreRestart,
        },
      } : {}),
      revoked: false,
      lastConnectedAt: new Date(this.now()).toISOString(),
    };
    if (!prev.hostId && incomingHostId) {
      // 首次回填 hostId（如存量 legacy-primary 升级）：平滑搬迁偏好分桶，避免重启后丢失原偏好
      migrateHostPreferenceScope(prev.id, incomingHostId);
    }
    profiles[idx] = next;
    this.writeAll(profiles);
    return { profile: next };
  }

  /** 仅更新主机缓存的显示名与能力位（如修改本机别名或轻探成功） */
  updateCachedHostInfo(profileId: string, patch: { hostName?: string; capabilities?: HostCapabilitiesCache }): SavedHostProfile | undefined {
    const profiles = this.list();
    const idx = profiles.findIndex(p => p.id === profileId);
    if (idx < 0) return undefined;
    const prev = profiles[idx]!;
    const next: SavedHostProfile = {
      ...prev,
      ...(patch.hostName !== undefined ? { hostName: patch.hostName } : {}),
      ...(patch.capabilities ? { capabilities: { ...prev.capabilities, ...patch.capabilities } } : {}),
    };
    profiles[idx] = next;
    this.writeAll(profiles);
    return next;
  }

  /**
   * 展开切换器时对其他非激活、非吊销主机并发轻探：
   * - 本机回环默认 2s 超时，远端 HTTPS（如 Tailscale DERP 中继）默认 6s 超时；
   * - 钥匙串读取在 HTTP 超时计时之外执行，避免系统授权/IPC 耗时挤占网络超时或污染延迟读数；
   * - 先按缓存/探测的 `capabilities.multiHost` 决定路径；新 Core 调 `GET /api/v1/host/summary`；旧 Core 仅调 `GET /api/v1/health`；
   * - 任何异常或 401 仅影响该行展示，绝不删除钥匙串或干扰当前激活驾驶舱。
   */
  async probeOtherHosts(
    activeProfileId: string | undefined,
    options: {
      timeoutMs?: number;
      localTimeoutMs?: number;
      remoteTimeoutMs?: number;
      getSidecarStatus?: () => Promise<{ running: boolean; baseUrl?: string }>;
    } = {},
  ): Promise<Map<string, HostProbeResult>> {
    const targets = this.list().filter(p => p.id !== activeProfileId);
    const out = new Map<string, HostProbeResult>();
    const runWithTimeout = async <T>(ms: number, fn: (signal: AbortSignal) => Promise<T>): Promise<T> => {
      const ac = new AbortController();
      const timer = setTimeout(() => ac.abort(), ms);
      try {
        return await fn(ac.signal);
      } finally {
        clearTimeout(timer);
      }
    };
    await Promise.all(targets.map(async profile => {
      if (profile.revoked) {
        out.set(profile.id, { profileId: profile.id, status: 'revoked' });
        return;
      }
      // P0-01：非活跃的内置 Sidecar 绝不向旧回环端口发带 Bearer 令牌的 HTTP 探测，仅经可信 Rust Supervisor 查询存活态
      if (isReservedSidecarProfile(profile)) {
        try {
          const st = options.getSidecarStatus ? await options.getSidecarStatus() : null;
          const online = Boolean(st?.running && (!st.baseUrl || st.baseUrl === profile.baseUrl));
          out.set(profile.id, { profileId: profile.id, status: online ? 'online' : 'offline' });
        } catch {
          out.set(profile.id, { profileId: profile.id, status: 'offline' });
        }
        return;
      }
      const isLoopback = isLoopbackEndpoint(profile.baseUrl).loopback;
      const perHostTimeoutMs = options.timeoutMs
        ?? (isLoopback
          ? (options.localTimeoutMs ?? DEFAULT_LOCAL_PROBE_TIMEOUT_MS)
          : (options.remoteTimeoutMs ?? DEFAULT_REMOTE_PROBE_TIMEOUT_MS));
      try {
        let multiHost = profile.capabilities?.multiHost;
        let healthData: HealthCapabilitiesResponse | undefined;
        // P0-01：回环外部主机（即使缓存 multiHost=true）也必须先查无鉴权 /health 并经统一身份核验策略校验，
        // 防止外部核心离线、未绑定 hostId 或同端口被内置 Sidecar 占用时泄露外部 Bearer 令牌
        if (multiHost === undefined || isLoopback) {
          const h = await runWithTimeout(
            perHostTimeoutMs,
            signal => probeEndpointHealth(profile.baseUrl, { fetchImpl: this.fetchFn, signal }),
          );
          if (!h.ok || !h.health) {
            out.set(profile.id, { profileId: profile.id, status: 'offline', errorKind: 'http', error: `HTTP ${h.status}` });
            return;
          }
          healthData = h.health;
          const idCheck = validateEndpointIdentityBeforeAuth({
            baseUrl: profile.baseUrl,
            expectedHostId: profile.hostId,
            isManagedSidecar: false,
            requireBoundHostId: isLoopback,
            health: h.health,
          });
          if (!idCheck.ok) {
            out.set(profile.id, {
              profileId: profile.id,
              status: 'offline',
              errorKind: idCheck.kind === 'offline' ? 'network' : 'mismatch',
              error: idCheck.reason,
            });
            return;
          }
          multiHost = h.health.capabilities?.multiHost === true;
          this.updateCachedHostInfo(profile.id, {
            capabilities: {
              mobilePairing: h.health.capabilities?.mobilePairing,
              keepAwake: h.health.capabilities?.keepAwake,
              pushRelay: h.health.capabilities?.pushRelay,
              multiHost,
              remoteDesktopPairing: h.health.capabilities?.remoteDesktopPairing,
              coreRestart: h.health.capabilities?.coreRestart,
            },
          });
          if (!multiHost) {
            out.set(profile.id, {
              profileId: profile.id,
              status: 'online',
              latencyMs: h.latencyMs,
              health: h.health,
            });
            return;
          }
        }
        if (multiHost === false) {
          const h = await runWithTimeout(
            perHostTimeoutMs,
            signal => probeEndpointHealth(profile.baseUrl, { fetchImpl: this.fetchFn, signal }),
          );
          out.set(profile.id, h.ok && h.health
            ? { profileId: profile.id, status: 'online', latencyMs: h.latencyMs, health: h.health }
            : { profileId: profile.id, status: 'offline', errorKind: 'http', error: `HTTP ${h.status}` });
          return;
        }
        let token: string | undefined;
        try {
          token = await this.loadTokenFn(profile.keychainAccount);
        } catch (err) {
          out.set(profile.id, {
            profileId: profile.id,
            status: 'offline',
            errorKind: 'keychain',
            error: (err as Error)?.message || '无法读取钥匙串凭据',
          });
          return;
        }
        if (!token) {
          out.set(profile.id, { profileId: profile.id, status: 'revoked', error: '缺少已保存令牌' });
          return;
        }
        const started = this.now();
        const res = await runWithTimeout(perHostTimeoutMs, signal => this.fetchFn(`${profile.baseUrl}/api/v1/host/summary`, {
          method: 'GET',
          headers: { authorization: `Bearer ${token}` },
          cache: 'no-store',
          redirect: 'error',
          signal,
        }));
        const latencyMs = Math.max(0, this.now() - started);
        if (res.status === 401) {
          const errBody = await res.json().catch(() => ({})) as { code?: string; error?: string };
          const isRevoked = errBody.code === 'DEVICE_TOKEN_REVOKED' || errBody.code === 'INVALID_TOKEN';
          out.set(profile.id, {
            profileId: profile.id,
            status: isRevoked ? 'revoked' : 'offline',
            ...(!isRevoked ? { errorKind: 'http' as const } : {}),
            error: errBody.error ?? '鉴权失败',
          });
          return;
        }
        if (!res.ok) {
          out.set(profile.id, { profileId: profile.id, status: 'offline', errorKind: 'http', error: `HTTP ${res.status}` });
          return;
        }
        const summary = await res.json() as HostSummaryResponse;
        if (profile.hostId && summary.hostId && summary.hostId !== profile.hostId) {
          out.set(profile.id, { profileId: profile.id, status: 'offline', errorKind: 'mismatch', error: '主机身份不一致' });
          return;
        }
        if (summary.hostName && summary.hostName !== profile.hostName) {
          this.updateCachedHostInfo(profile.id, { hostName: summary.hostName });
        }
        out.set(profile.id, {
          profileId: profile.id,
          status: 'online',
          latencyMs,
          summary,
          ...(healthData ? { health: healthData } : {}),
        });
      } catch (error) {
        const isAbort = (error as Error).name === 'AbortError';
        out.set(profile.id, {
          profileId: profile.id,
          status: 'offline',
          errorKind: isAbort ? 'timeout' : 'network',
          error: isAbort ? '连接超时' : (error as Error).message,
        });
      }
    }));
    return out;
  }
}

/**
 * 严格判定 401 是否应删除钥匙串凭据（安全不变量 #9 / P1-07）：
 * - `INVALID_TOKEN`：对 admin 与 device 均确认凭据已失效；
 * - `DEVICE_TOKEN_REVOKED`：仅对 `device` 令牌生效，绝不用于吊销管理员或内置 Sidecar 凭据（P1-07）；
 * - 若为 `device` 令牌，或核心（本次或历史缓存）支持 `multiHost`：无上述明确错误码一律视为代理/网关 401，绝不删令牌；
 * - 仅当确认是旧版 `admin` Core（本次 `/health` 返回 `ok: true` 且 `capabilities.multiHost !== true`）返回无 `code` 401 时才吊销。
 */
export function shouldRevokeCredentialFor401(
  code: string | undefined,
  capabilities: HealthCapabilitiesResponse['capabilities'] | undefined,
  profile: Pick<SavedHostProfile, 'authKind' | 'capabilities' | 'managedSidecar'>,
  healthReachedLegacyCore: boolean,
): boolean {
  // P1-07：托管 Sidecar 优先收敛为严格 INVALID_TOKEN，即使记录异常标记为 device 也绝不受 DEVICE_TOKEN_REVOKED 影响
  if (profile.managedSidecar) return code === 'INVALID_TOKEN';
  if (code === 'INVALID_TOKEN') return true;
  if (code === 'DEVICE_TOKEN_REVOKED') return profile.authKind === 'device';
  if (profile.authKind === 'device') return false;
  if (capabilities?.multiHost === true || profile.capabilities?.multiHost === true) return false;
  return !code && healthReachedLegacyCore;
}
