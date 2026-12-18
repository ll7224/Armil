/**
 * 主机稳定身份与远端桌面策略服务（MH-CORE-01）
 *
 * - 持久化 128-bit 随机 `hostId`（`host_<22位 base64url>`）至 `mobile_host_settings('host_identity')`，
 *   作为多主机切换、深链接路由与推送识别的稳定主键（与可变的系统主机名及 Tailscale 域名解耦）。
 * - 并发初始化采用 `INSERT OR IGNORE` 后回读数据库获胜记录，绝不静默覆盖已损坏数据。
 * - 管理 `mobile_host_settings('remote_policy')`：
 *   - `allowedProjectRoots`：目标机管理员显式预授权给 `remote_desktop` 新增/检查/重定位项目的规范化根目录列表（默认空数组）；
 *   - `permissionModeCap`：可选的远端权限模式上限（`null` | `'auto'` | `'default'`）。
 */
import { randomBytes } from 'node:crypto';
import { realpathSync, statSync } from 'node:fs';
import { homedir, hostname as osHostname } from 'node:os';
import { isAbsolute, resolve, sep } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { coerceStoredPermissionMode, type CockpitPermissionMode, type UnifiedCockpitPermissionMode } from './permission.js';

const HOST_IDENTITY_KEY = 'host_identity';
const REMOTE_POLICY_KEY = 'remote_policy';
const MAX_CUSTOM_NAME_LEN = 40;
const MAX_ALLOWED_ROOTS = 32;

const HOST_ID_RE = /^host_[A-Za-z0-9_-]{16,64}$/;

export type RemotePermissionModeCap = 'default' | 'auto' | null;

export interface StoredHostIdentity {
  hostId: string;
  customName: string;
  createdAt: string;
  updatedAt: string;
}

export interface HostIdentityView {
  hostId: string;
  hostName: string;
  customName: string;
  osHostname: string;
}

export interface RemoteHostPolicy {
  allowedProjectRoots: string[];
  permissionModeCap: RemotePermissionModeCap;
}

export interface RemoteHostPolicyPatch {
  allowedProjectRoots?: string[];
  permissionModeCap?: RemotePermissionModeCap;
}

export interface ResetHostIdentityResult {
  previousHostId?: string;
  hostId: string;
  hostName: string;
  revokedDevices: number;
}

export class HostIdentityError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly code?: string,
  ) {
    super(message);
  }
}

export interface HostIdentityServiceOptions {
  db: DatabaseSync;
  osHostname?: string;
  homeDir?: string;
  now?: () => number;
  onChange?: () => void;
}

export function generateHostId(): string {
  return `host_${randomBytes(16).toString('base64url')}`;
}

export function sanitizeHostDisplayName(raw: string): string {
  return raw
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, MAX_CUSTOM_NAME_LEN);
}

export function sanitizeOsHostname(raw: string): string {
  const cleaned = sanitizeHostDisplayName(raw.replace(/\.local\.?$/i, ''));
  return cleaned || 'Armil Host';
}

function isSameOrChildPath(candidate: string, ancestor: string): boolean {
  if (candidate === ancestor) return true;
  const prefix = ancestor.endsWith(sep) ? ancestor : `${ancestor}${sep}`;
  return candidate.startsWith(prefix);
}

function canonicalizeExistingDir(rawPath: string): string {
  const trimmed = rawPath.trim();
  if (!trimmed || trimmed.includes('\0') || !isAbsolute(trimmed)) {
    throw new HostIdentityError(400, `远端授权根目录必须是合法绝对路径：${rawPath}`, 'INVALID_REMOTE_ROOT');
  }
  let canonical: string;
  try {
    canonical = realpathSync(trimmed);
  } catch {
    throw new HostIdentityError(400, `远端授权根目录不存在或不可访问：${rawPath}`, 'INVALID_REMOTE_ROOT');
  }
  let stat;
  try {
    stat = statSync(canonical);
  } catch {
    throw new HostIdentityError(400, `无法读取远端授权根目录状态：${rawPath}`, 'INVALID_REMOTE_ROOT');
  }
  if (!stat.isDirectory()) {
    throw new HostIdentityError(400, `远端授权根目录必须是文件夹：${rawPath}`, 'INVALID_REMOTE_ROOT');
  }
  return canonical;
}

function forbiddenSensitiveRoots(homeDir: string): { exactOnly: string[]; subtreeBlocked: string[]; realHome: string } {
  const tryReal = (p: string): string => {
    try { return realpathSync(p); } catch { return resolve(p); }
  };
  const realHome = tryReal(homeDir);
  const exactOnly = [
    '/',
    realHome,
    '/tmp',
    '/private/tmp',
    '/var',
    '/private/var',
    '/var/folders',
    '/private/var/folders',
  ].map(tryReal);
  const subtreeBlocked = [
    '/System',
    '/Library',
    '/etc',
    '/private/etc',
    '/var/root',
    '/private/var/root',
    '/var/db',
    '/private/var/db',
    '/var/lib',
    '/var/log',
    '/private/var/log',
    '/var/run',
    '/private/var/run',
    '/var/backups',
    '/private/var/backups',
    '/var/mail',
    '/private/var/mail',
    '/var/spool',
    '/private/var/spool',
    '/var/vm',
    '/private/var/vm',
    '/var/audit',
    '/private/var/audit',
    '/var/at',
    '/private/var/at',
    '/usr',
    '/bin',
    '/sbin',
    resolve(realHome, '.ssh'),
    resolve(realHome, '.aws'),
    resolve(realHome, '.gnupg'),
    resolve(realHome, '.kube'),
    resolve(realHome, '.config'),
    resolve(realHome, 'Library'),
    resolve(realHome, '.claude'),
    resolve(realHome, '.codex'),
    resolve(realHome, '.gemini'),
    resolve(realHome, '.agent-os'),
  ].map(tryReal);
  return { exactOnly, subtreeBlocked, realHome };
}

function isSensitiveOrForbiddenPath(candidate: string, homeDir: string): boolean {
  const { exactOnly, subtreeBlocked } = forbiddenSensitiveRoots(homeDir);
  if (exactOnly.includes(candidate)) return true;
  return subtreeBlocked.some(blocked => isSameOrChildPath(candidate, blocked));
}

function validateAllowedRemoteRoots(rawRoots: readonly string[], homeDir: string): string[] {
  if (rawRoots.length > MAX_ALLOWED_ROOTS) {
    throw new HostIdentityError(400, `远端授权根目录数量不能超过 ${MAX_ALLOWED_ROOTS} 个`, 'INVALID_REMOTE_ROOT');
  }
  const { exactOnly, subtreeBlocked, realHome } = forbiddenSensitiveRoots(homeDir);
  const deduped: string[] = [];
  const seen = new Set<string>();
  for (const raw of rawRoots) {
    const canonical = canonicalizeExistingDir(raw);
    if (exactOnly.includes(canonical) || isSameOrChildPath(realHome, canonical)) {
      throw new HostIdentityError(400, `禁止将系统根目录、用户主目录或其上级目录授权给远端设备：${canonical}`, 'FORBIDDEN_REMOTE_ROOT');
    }
    for (const blocked of subtreeBlocked) {
      if (isSameOrChildPath(canonical, blocked) || isSameOrChildPath(blocked, canonical)) {
        throw new HostIdentityError(400, `禁止将系统、敏感配置目录或其上级目录授权给远端设备：${canonical}`, 'FORBIDDEN_REMOTE_ROOT');
      }
    }
    if (!seen.has(canonical)) {
      seen.add(canonical);
      deduped.push(canonical);
    }
  }
  return deduped;
}

const PERMISSION_RANK: Record<UnifiedCockpitPermissionMode, number> = {
  default: 0,
  auto: 1,
  bypassPermissions: 2,
};

export class HostIdentityService {
  private readonly db: DatabaseSync;
  private readonly defaultOsHostname: string;
  private readonly homeDir: string;
  private readonly now: () => number;
  private readonly changeListeners = new Set<() => void>();
  private cachedIdentity: StoredHostIdentity | undefined;

  constructor(options: HostIdentityServiceOptions) {
    this.db = options.db;
    this.defaultOsHostname = sanitizeOsHostname(options.osHostname ?? osHostname());
    this.homeDir = options.homeDir ?? homedir();
    this.now = options.now ?? (() => Date.now());
    if (options.onChange) this.changeListeners.add(options.onChange);
  }

  onChange(listener: () => void): () => void {
    this.changeListeners.add(listener);
    return () => { this.changeListeners.delete(listener); };
  }

  private emitChange(): void {
    for (const listener of this.changeListeners) {
      try { listener(); } catch { /* listener failure must not break core writes */ }
    }
  }

  private parseStoredIdentity(rawJson: string): StoredHostIdentity {
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawJson);
    } catch {
      throw new HostIdentityError(500, '数据库中的主机身份记录已损坏（非合法 JSON），请检查或执行 reset-host-identity 恢复', 'HOST_IDENTITY_CORRUPT');
    }
    if (!parsed || typeof parsed !== 'object') {
      throw new HostIdentityError(500, '数据库中的主机身份记录结构无效', 'HOST_IDENTITY_CORRUPT');
    }
    const obj = parsed as Partial<StoredHostIdentity>;
    if (typeof obj.hostId !== 'string' || !HOST_ID_RE.test(obj.hostId)) {
      throw new HostIdentityError(500, '数据库中的 hostId 格式无效', 'HOST_IDENTITY_CORRUPT');
    }
    const customName = typeof obj.customName === 'string' ? sanitizeHostDisplayName(obj.customName) : '';
    const nowIso = new Date(this.now()).toISOString();
    return {
      hostId: obj.hostId,
      customName,
      createdAt: typeof obj.createdAt === 'string' && obj.createdAt ? obj.createdAt : nowIso,
      updatedAt: typeof obj.updatedAt === 'string' && obj.updatedAt ? obj.updatedAt : nowIso,
    };
  }

  /**
   * 确保数据库中存在持久化的 128-bit `hostId`。
   * 并发初始化时通过 `INSERT OR IGNORE` 后回读获胜记录，保证所有进程与调用方看到完全一致的 `hostId`。
   */
  ensure(): StoredHostIdentity {
    if (this.cachedIdentity) return this.cachedIdentity;
    const existing = this.db.prepare('SELECT value_json FROM mobile_host_settings WHERE key = ?')
      .get(HOST_IDENTITY_KEY) as { value_json?: string } | undefined;
    if (existing?.value_json !== undefined) {
      this.cachedIdentity = this.parseStoredIdentity(existing.value_json);
      return this.cachedIdentity;
    }

    const nowIso = new Date(this.now()).toISOString();
    const candidate: StoredHostIdentity = {
      hostId: generateHostId(),
      customName: '',
      createdAt: nowIso,
      updatedAt: nowIso,
    };
    this.db.prepare(
      'INSERT OR IGNORE INTO mobile_host_settings (key, value_json, updated_at) VALUES (?, ?, ?)',
    ).run(HOST_IDENTITY_KEY, JSON.stringify(candidate), nowIso);

    const winner = this.db.prepare('SELECT value_json FROM mobile_host_settings WHERE key = ?')
      .get(HOST_IDENTITY_KEY) as { value_json?: string } | undefined;
    if (!winner?.value_json) {
      throw new HostIdentityError(500, '无法初始化主机身份记录', 'HOST_IDENTITY_INIT_FAILED');
    }
    this.cachedIdentity = this.parseStoredIdentity(winner.value_json);
    return this.cachedIdentity;
  }

  getHostId(): string {
    return this.ensure().hostId;
  }

  getIdentity(): HostIdentityView {
    const stored = this.ensure();
    return {
      hostId: stored.hostId,
      hostName: stored.customName || this.defaultOsHostname,
      customName: stored.customName,
      osHostname: this.defaultOsHostname,
    };
  }

  getDisplayName(): string {
    return this.getIdentity().hostName;
  }

  updateCustomName(rawCustomName: string): HostIdentityView {
    const collapsed = rawCustomName
      .replace(/[\u0000-\u001f\u007f]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    if (collapsed.length > MAX_CUSTOM_NAME_LEN) {
      throw new HostIdentityError(400, `主机显示名最多 ${MAX_CUSTOM_NAME_LEN} 个字符`, 'INVALID_HOST_NAME');
    }
    const customName = collapsed;
    const nowIso = new Date(this.now()).toISOString();
    let next: StoredHostIdentity;
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const row = this.db.prepare('SELECT value_json FROM mobile_host_settings WHERE key = ?')
        .get(HOST_IDENTITY_KEY) as { value_json?: string } | undefined;
      const current = row?.value_json
        ? this.parseStoredIdentity(row.value_json)
        : { hostId: generateHostId(), customName: '', createdAt: nowIso, updatedAt: nowIso };
      next = {
        ...current,
        customName,
        updatedAt: nowIso,
      };
      this.db.prepare(
        `INSERT INTO mobile_host_settings (key, value_json, updated_at)
         VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`,
      ).run(HOST_IDENTITY_KEY, JSON.stringify(next), nowIso);
      this.db.exec('COMMIT');
    } catch (error) {
      try { this.db.exec('ROLLBACK'); } catch { /* already rolled back */ }
      throw error;
    }
    this.cachedIdentity = next;
    this.emitChange();
    return this.getIdentity();
  }

  /**
   * 重置持久化 `hostId`（用于整库备份克隆到全新 Mac 时区分物理主机）；可选一并吊销继承的设备令牌。
   */
  resetIdentity(options: { revokeDevices?: boolean } = {}): ResetHostIdentityResult {
    const nowIso = new Date(this.now()).toISOString();
    let previousHostId: string | undefined;
    let customName = '';
    const existing = this.db.prepare('SELECT value_json FROM mobile_host_settings WHERE key = ?')
      .get(HOST_IDENTITY_KEY) as { value_json?: string } | undefined;
    if (existing?.value_json) {
      try {
        const parsed = this.parseStoredIdentity(existing.value_json);
        previousHostId = parsed.hostId;
        customName = parsed.customName;
      } catch {
        // 损坏记录允许经显式 reset 命令恢复重建
      }
    }
    const next: StoredHostIdentity = {
      hostId: generateHostId(),
      customName,
      createdAt: nowIso,
      updatedAt: nowIso,
    };
    let revokedDevices = 0;
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db.prepare(
        `INSERT INTO mobile_host_settings (key, value_json, updated_at)
         VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`,
      ).run(HOST_IDENTITY_KEY, JSON.stringify(next), nowIso);
      if (options.revokeDevices) {
        const result = this.db.prepare('UPDATE device_tokens SET revoked_at = ? WHERE revoked_at IS NULL').run(nowIso);
        revokedDevices = Number(result.changes ?? 0);
      }
      this.db.exec('COMMIT');
    } catch (error) {
      try { this.db.exec('ROLLBACK'); } catch { /* already rolled back */ }
      throw error;
    }
    this.cachedIdentity = next;
    this.emitChange();
    return {
      ...(previousHostId ? { previousHostId } : {}),
      hostId: next.hostId,
      hostName: next.customName || this.defaultOsHostname,
      revokedDevices,
    };
  }

  getRemotePolicy(): RemoteHostPolicy {
    const row = this.db.prepare('SELECT value_json FROM mobile_host_settings WHERE key = ?')
      .get(REMOTE_POLICY_KEY) as { value_json?: string } | undefined;
    if (!row?.value_json) {
      return { allowedProjectRoots: [], permissionModeCap: null };
    }
    try {
      const parsed = JSON.parse(row.value_json) as Partial<RemoteHostPolicy>;
      const roots = Array.isArray(parsed.allowedProjectRoots)
        ? parsed.allowedProjectRoots.filter((item): item is string => typeof item === 'string' && isAbsolute(item))
        : [];
      const cap: RemotePermissionModeCap = parsed.permissionModeCap === 'default' || parsed.permissionModeCap === 'auto'
        ? parsed.permissionModeCap
        : null;
      return { allowedProjectRoots: roots, permissionModeCap: cap };
    } catch {
      return { allowedProjectRoots: [], permissionModeCap: null };
    }
  }

  updateRemotePolicy(patch: RemoteHostPolicyPatch): RemoteHostPolicy {
    const current = this.getRemotePolicy();
    const nextRoots = patch.allowedProjectRoots !== undefined
      ? validateAllowedRemoteRoots(patch.allowedProjectRoots, this.homeDir)
      : current.allowedProjectRoots;
    let nextCap: RemotePermissionModeCap = current.permissionModeCap;
    if (patch.permissionModeCap !== undefined) {
      if (patch.permissionModeCap !== null && patch.permissionModeCap !== 'default' && patch.permissionModeCap !== 'auto') {
        throw new HostIdentityError(400, '远端权限模式上限只允许为 null、auto 或 default', 'INVALID_PERMISSION_CAP');
      }
      nextCap = patch.permissionModeCap;
    }
    const saved: RemoteHostPolicy = {
      allowedProjectRoots: nextRoots,
      permissionModeCap: nextCap,
    };
    const nowIso = new Date(this.now()).toISOString();
    this.db.prepare(
      `INSERT INTO mobile_host_settings (key, value_json, updated_at)
       VALUES (?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`,
    ).run(REMOTE_POLICY_KEY, JSON.stringify(saved), nowIso);
    this.emitChange();
    return saved;
  }

  /**
   * 词法预检：不触碰文件系统（零 stat / git 探测），先拦截明显落在管理员预授权根目录之外的原始路径。
   * 兼容 macOS `/var` -> `/private/var` 与 `/tmp` -> `/private/tmp` 顶层别名；通过词法预检后再由 `validateLocalProjectPath`
   * + `isPathAllowedForRemote(canonicalDir)` 用真实 `realpathSync` 复核防符号链接逃逸。
   */
  isRawPathLexicallyAllowedForRemote(rawPath: string): boolean {
    const trimmed = rawPath.trim();
    if (!trimmed || trimmed.includes('\0')) return false;
    let expanded: string;
    if (trimmed === '~' || trimmed.startsWith('~/')) {
      expanded = resolve(this.homeDir, trimmed.slice(2));
    } else if (isAbsolute(trimmed)) {
      expanded = resolve(trimmed);
    } else {
      return false;
    }
    const { allowedProjectRoots } = this.getRemotePolicy();
    if (allowedProjectRoots.length === 0) return false;
    const candidates = [expanded];
    if (expanded === '/var' || expanded.startsWith('/var/')) candidates.push(`/private${expanded}`);
    if (expanded === '/tmp' || expanded.startsWith('/tmp/')) candidates.push(`/private${expanded}`);
    return candidates.some(candidate => (
      !isSensitiveOrForbiddenPath(candidate, this.homeDir)
      && allowedProjectRoots.some(root => isSameOrChildPath(candidate, root))
    ));
  }

  /** 判断规范化目录路径是否落在管理员预授权给远端设备的根目录白名单内（同时二次兜底排除敏感目录） */
  isPathAllowedForRemote(canonicalDir: string): boolean {
    if (!canonicalDir || !isAbsolute(canonicalDir)) return false;
    if (isSensitiveOrForbiddenPath(canonicalDir, this.homeDir)) return false;
    const { allowedProjectRoots } = this.getRemotePolicy();
    if (allowedProjectRoots.length === 0) return false;
    return allowedProjectRoots.some(root => isSameOrChildPath(canonicalDir, root));
  }

  /** 判断远端设备是否被允许执行超出权限上限的模式 */
  exceedsRemotePermissionCap(mode: CockpitPermissionMode): { blocked: boolean; cap: RemotePermissionModeCap } {
    const { permissionModeCap } = this.getRemotePolicy();
    if (!permissionModeCap) return { blocked: false, cap: null };
    const normalized = coerceStoredPermissionMode(mode);
    return {
      blocked: PERMISSION_RANK[normalized] > PERMISSION_RANK[permissionModeCap],
      cap: permissionModeCap,
    };
  }

  /** 将隐式继承的权限模式按远端策略封顶 */
  capRemotePermissionMode(mode: CockpitPermissionMode): CockpitPermissionMode {
    const { permissionModeCap } = this.getRemotePolicy();
    if (!permissionModeCap) return mode;
    const normalized = coerceStoredPermissionMode(mode);
    return PERMISSION_RANK[normalized] > PERMISSION_RANK[permissionModeCap] ? permissionModeCap : mode;
  }
}
