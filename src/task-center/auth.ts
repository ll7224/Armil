/**
 * 三主体令牌存储 (Host Admin + Remote Mac Desktop + Mobile Companion Device Tokens)
 *
 * - 管理员令牌 (`aos_<32B base64url>`)：本机桌面端默认使用，任何时刻最多一个有效令牌；
 *   默认轮换 (`issue()`) 只轮换管理员令牌，绝不连带吊销已配对设备（传 `{ revokeDevices: true }` 才全量吊销）。
 * - 设备令牌 (`aos_dev_<32B base64url>`)：通过 2 分钟一次性配对码签发，按 `scope` 严格隔离：
 *   - `mobile_cockpit`（iOS/Android/other）：审计 `mobile:<deviceId>`；
 *   - `remote_desktop`（macOS 远端驾驶舱）：审计 `desktop:<deviceId>`。
 * - `scope` 由目标 Mac 本机管理员签发挑战时固化在数据库，兑换时强校验匹配（防跨端提权或误扫）。
 * - 数据库只存 SHA-256 哈希，所有明文令牌与配对码均只在生成时返回一次。
 */
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type { DatabaseSync, StatementSync } from 'node:sqlite';

/** 管理员令牌前缀 */
export const ADMIN_TOKEN_PREFIX = 'aos_';
/** 设备独立令牌前缀（与管理员令牌明确区分） */
export const DEVICE_TOKEN_PREFIX = 'aos_dev_';
/** Crockford Base32 字符表（去除易混淆的 I / L / O / U） */
const PAIRING_ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const DEFAULT_PAIRING_TTL_SECONDS = 120;
const LAST_SEEN_THROTTLE_MS = 60_000;

export type DevicePlatform = 'ios' | 'android' | 'macos' | 'other';
export type DeviceScope = 'mobile_cockpit' | 'remote_desktop';
export type DeviceActor = `mobile:${string}` | `desktop:${string}`;

export function actorForDevice(scope: DeviceScope, deviceId: string): DeviceActor {
  return scope === 'remote_desktop' ? `desktop:${deviceId}` : `mobile:${deviceId}`;
}

export type AuthIdentity =
  | { kind: 'admin'; actor: 'admin' }
  | {
      kind: 'device';
      deviceId: string;
      deviceName: string;
      platform: DevicePlatform;
      scope: DeviceScope;
      actor: DeviceActor;
    };

export type AuthResult =
  | { ok: true; identity: AuthIdentity }
  | { ok: false; code: 'INVALID_TOKEN' | 'DEVICE_TOKEN_REVOKED'; message: string };

export interface DeviceTokenView {
  deviceId: string;
  deviceName: string;
  platform: DevicePlatform;
  scope: DeviceScope;
  appVersion: string;
  actor: DeviceActor;
  createdAt: string;
  lastSeenAt?: string;
  revokedAt?: string;
}

export interface PairingChallengeResult {
  challengeId: string;
  code: string;
  scope: DeviceScope;
  expiresAt: string;
  ttlSeconds: number;
  endpointHint: string;
}

export interface PairingChallengeStatusView {
  challengeId: string;
  scope: DeviceScope;
  status: 'pending' | 'consumed' | 'expired';
  expiresAt: string;
  consumedDevice?: DeviceTokenView;
}

export interface RedeemedDeviceResult {
  deviceId: string;
  deviceName: string;
  platform: DevicePlatform;
  scope: DeviceScope;
  actor: DeviceActor;
  token: string;
  createdAt: string;
}

export type PairingErrorCode =
  | 'PAIRING_CODE_INVALID'
  | 'PAIRING_CODE_USED'
  | 'PAIRING_CODE_EXPIRED'
  | 'PAIRING_SCOPE_MISMATCH';

export class PairingError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly code: PairingErrorCode,
  ) {
    super(message);
  }
}

/** 令牌是 32 字节随机数，无需加盐或慢哈希，SHA-256 足以防止数据库泄露后被直接使用 */
function hashSecret(secret: string): string {
  return createHash('sha256').update(secret).digest('hex');
}

/** 标准化用户或扫码输入的配对码（去除空白与连字符、统一大写） */
export function normalizePairingCode(raw: string): string {
  return raw.trim().replace(/[\s-]+/g, '').toUpperCase();
}

/** 生成 8 位 Crockford Base32 一次性配对码（40-bit 熵），格式化为 XXXX-XXXX */
function generatePairingCode(): string {
  const bytes = randomBytes(8);
  let chars = '';
  for (let i = 0; i < 8; i += 1) {
    chars += PAIRING_ALPHABET[bytes[i]! & 31]!;
  }
  return `${chars.slice(0, 4)}-${chars.slice(4)}`;
}

/** 判断操作者是否属于本机机主主体（本机管理员、已配对移动设备或远端 Mac 桌面端） */
export function isOwnerActor(actor: string | undefined): boolean {
  return actor === 'admin' || Boolean(actor?.startsWith('mobile:')) || Boolean(actor?.startsWith('desktop:'));
}

interface DeviceRow {
  id: string;
  device_name: string;
  platform: DevicePlatform;
  scope: DeviceScope;
  app_version: string;
  created_at: string;
  last_seen_at: string | null;
  revoked_at: string | null;
}

interface ChallengeRow {
  id: string;
  scope: DeviceScope;
  expires_at: string;
  consumed_at: string | null;
  consumed_device_id: string | null;
}

function toDeviceView(row: DeviceRow): DeviceTokenView {
  const scope: DeviceScope = row.scope === 'remote_desktop' ? 'remote_desktop' : 'mobile_cockpit';
  return {
    deviceId: row.id,
    deviceName: row.device_name,
    platform: row.platform,
    scope,
    appVersion: row.app_version,
    actor: actorForDevice(scope, row.id),
    createdAt: row.created_at,
    ...(row.last_seen_at ? { lastSeenAt: row.last_seen_at } : {}),
    ...(row.revoked_at ? { revokedAt: row.revoked_at } : {}),
  };
}

export class AdminTokenStore {
  private readonly lastSeenTouchAt = new Map<string, number>();
  private readonly tokenHashCache = new Map<string, string>();
  private readonly stmtCache = new Map<string, StatementSync>();

  constructor(readonly db: DatabaseSync) {}

  private stmt(sql: string): StatementSync {
    let cached = this.stmtCache.get(sql);
    if (!cached) {
      cached = this.db.prepare(sql);
      this.stmtCache.set(sql, cached);
    }
    return cached;
  }

  private cachedHash(secret: string): string {
    let hash = this.tokenHashCache.get(secret);
    if (hash !== undefined) return hash;
    hash = hashSecret(secret);
    if (this.tokenHashCache.size >= 64) {
      const oldest = this.tokenHashCache.keys().next().value;
      if (oldest !== undefined) this.tokenHashCache.delete(oldest);
    }
    this.tokenHashCache.set(secret, hash);
    return hash;
  }

  /** 是否存在未吊销的管理员令牌；首次启动时为 false，用于决定是否自动签发 */
  hasActiveToken(): boolean {
    return this.stmt('SELECT 1 FROM admin_tokens WHERE revoked_at IS NULL LIMIT 1').get() !== undefined;
  }

  /**
   * 吊销现有管理员令牌并签发新令牌，返回明文（调用方负责只显示一次）。
   * 默认仅轮换管理员令牌，不影响已配对设备（手机与远端 Mac）；传 `{ revokeDevices: true }` 时一并吊销全部设备。
   */
  issue(options: { revokeDevices?: boolean; onBeforeCommit?: (token: string) => void } = {}): string {
    const token = ADMIN_TOKEN_PREFIX + randomBytes(32).toString('base64url');
    const at = new Date().toISOString();
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db.prepare('UPDATE admin_tokens SET revoked_at = ? WHERE revoked_at IS NULL').run(at);
      this.db.prepare('INSERT INTO admin_tokens (id, token_hash, created_at) VALUES (?, ?, ?)').run(randomUUID(), hashSecret(token), at);
      if (options.revokeDevices) {
        this.db.prepare('UPDATE device_tokens SET revoked_at = ? WHERE revoked_at IS NULL').run(at);
      }
      options.onBeforeCommit?.(token);
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
    return token;
  }

  /** 兼容既有布尔校验：有效管理员或有效设备令牌均返回 true */
  verify(token: string | undefined): boolean {
    return this.authenticate(token).ok;
  }

  /** 解析并校验 Bearer 令牌，区分本机管理员、远端 Mac 桌面端与移动伴侣，并识别已吊销设备 */
  authenticate(token: string | undefined, nowMs = Date.now()): AuthResult {
    if (!token) {
      return { ok: false, code: 'INVALID_TOKEN', message: '缺少或无效的管理员令牌' };
    }
    if (token.startsWith(DEVICE_TOKEN_PREFIX)) {
      const row = this.stmt(
        'SELECT id, device_name, platform, scope, app_version, created_at, last_seen_at, revoked_at FROM device_tokens WHERE token_hash = ?',
      ).get(this.cachedHash(token)) as DeviceRow | undefined;
      if (!row) {
        return { ok: false, code: 'INVALID_TOKEN', message: '缺少或无效的设备令牌' };
      }
      if (row.revoked_at !== null) {
        return { ok: false, code: 'DEVICE_TOKEN_REVOKED', message: '设备令牌已吊销，请重新配对' };
      }
      const scope: DeviceScope = row.scope === 'remote_desktop' ? 'remote_desktop' : 'mobile_cockpit';
      this.touchDeviceLastSeen(row.id, nowMs);
      return {
        ok: true,
        identity: {
          kind: 'device',
          deviceId: row.id,
          deviceName: row.device_name,
          platform: row.platform,
          scope,
          actor: actorForDevice(scope, row.id),
        },
      };
    }
    if (!token.startsWith(ADMIN_TOKEN_PREFIX)) {
      return { ok: false, code: 'INVALID_TOKEN', message: '缺少或无效的管理员令牌' };
    }
    const active = this.stmt('SELECT 1 FROM admin_tokens WHERE token_hash = ? AND revoked_at IS NULL')
      .get(this.cachedHash(token)) !== undefined;
    if (!active) {
      return { ok: false, code: 'INVALID_TOKEN', message: '缺少或无效的管理员令牌' };
    }
    return { ok: true, identity: { kind: 'admin', actor: 'admin' } };
  }

  /** 节流更新设备最近活跃时间（每设备每 60s 最多写库一次，避免高频轮询写放大） */
  private touchDeviceLastSeen(deviceId: string, nowMs: number): void {
    const prev = this.lastSeenTouchAt.get(deviceId) ?? 0;
    if (nowMs - prev < LAST_SEEN_THROTTLE_MS) return;
    this.lastSeenTouchAt.set(deviceId, nowMs);
    try {
      this.stmt('UPDATE device_tokens SET last_seen_at = ? WHERE id = ? AND revoked_at IS NULL')
        .run(new Date(nowMs).toISOString(), deviceId);
    } catch {
      // 非关键指标，不因偶发写锁失败阻断业务请求
    }
  }

  /** 按 actor（`mobile:<id>` 或 `desktop:<id>`）解析已脱敏的设备名称，供会话/审计回显 */
  deviceNameForActor(actor: string | undefined): string | undefined {
    if (!actor) return undefined;
    const match = /^(?:mobile|desktop):(dev_[0-9a-f]+)$/i.exec(actor);
    if (!match) return undefined;
    const row = this.stmt('SELECT device_name FROM device_tokens WHERE id = ?').get(match[1]) as { device_name?: string } | undefined;
    return row?.device_name || undefined;
  }

  /**
   * 签发 2 分钟一次性配对挑战码（目标 Mac 本机管理员调用）。
   * 按 `scope` 隔离作废同作用域下未消费的旧挑战：手机码与远端 Mac 码可各自保留最多 1 枚活跃挑战，互不误作废。
   */
  createPairingChallenge(options: {
    endpointHint?: string;
    ttlSeconds?: number;
    scope?: DeviceScope;
    nowMs?: number;
  } = {}): PairingChallengeResult {
    const ttlSeconds = Math.max(30, Math.min(300, Math.trunc(options.ttlSeconds ?? DEFAULT_PAIRING_TTL_SECONDS)));
    const nowMs = options.nowMs ?? Date.now();
    const createdAt = new Date(nowMs).toISOString();
    const expiresAt = new Date(nowMs + ttlSeconds * 1000).toISOString();
    const challengeId = `pch_${randomBytes(6).toString('hex')}`;
    const scope: DeviceScope = options.scope === 'remote_desktop' ? 'remote_desktop' : 'mobile_cockpit';
    const code = generatePairingCode();
    const normalized = normalizePairingCode(code);
    const endpointHint = (options.endpointHint ?? '').trim();

    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db.prepare(
        'UPDATE pairing_challenges SET expires_at = ? WHERE consumed_at IS NULL AND expires_at > ? AND scope = ?',
      ).run(createdAt, createdAt, scope);
      this.db.prepare(
        'INSERT INTO pairing_challenges (id, code_hash, endpoint_hint, scope, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?)',
      ).run(challengeId, hashSecret(normalized), endpointHint, scope, createdAt, expiresAt);
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }

    return { challengeId, code, scope, expiresAt, ttlSeconds, endpointHint };
  }

  /** 精准查询单枚配对挑战的当前状态（解决双作用域并发出码时桌面轮询误判成功） */
  getPairingChallengeStatus(challengeId: string, nowMs = Date.now()): PairingChallengeStatusView | undefined {
    const row = this.stmt(
      'SELECT id, scope, expires_at, consumed_at, consumed_device_id FROM pairing_challenges WHERE id = ?',
    ).get(challengeId) as ChallengeRow | undefined;
    if (!row) return undefined;
    const scope: DeviceScope = row.scope === 'remote_desktop' ? 'remote_desktop' : 'mobile_cockpit';
    if (row.consumed_at !== null) {
      let consumedDevice: DeviceTokenView | undefined;
      if (row.consumed_device_id) {
        const dev = this.stmt(
          'SELECT id, device_name, platform, scope, app_version, created_at, last_seen_at, revoked_at FROM device_tokens WHERE id = ?',
        ).get(row.consumed_device_id) as DeviceRow | undefined;
        if (dev) consumedDevice = toDeviceView(dev);
      }
      return {
        challengeId: row.id,
        scope,
        status: 'consumed',
        expiresAt: row.expires_at,
        ...(consumedDevice ? { consumedDevice } : {}),
      };
    }
    const status = nowMs > Date.parse(row.expires_at) ? 'expired' : 'pending';
    return {
      challengeId: row.id,
      scope,
      status,
      expiresAt: row.expires_at,
    };
  }

  /**
   * 原子兑换一次性配对码为每设备独立令牌 (`aos_dev_*`)。
   * - 无效码 → 401 PAIRING_CODE_INVALID
   * - 已使用 → 409 PAIRING_CODE_USED
   * - 已过期 → 409 PAIRING_CODE_EXPIRED
   * - 作用域/平台不匹配 → 409 PAIRING_SCOPE_MISMATCH（回滚不消费原码，杜绝旧 iOS 误兑远端桌面码或客户端提权）
   */
  redeemPairingChallenge(input: {
    code: string;
    deviceName: string;
    platform: DevicePlatform;
    scope?: DeviceScope;
    appVersion?: string;
    nowMs?: number;
  }): RedeemedDeviceResult {
    const normalized = normalizePairingCode(input.code);
    if (!/^[0-9A-Z]{6,32}$/.test(normalized)) {
      throw new PairingError(401, '配对码无效', 'PAIRING_CODE_INVALID');
    }
    const nowMs = input.nowMs ?? Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const deviceId = `dev_${randomBytes(4).toString('hex')}`;
    const deviceName = input.deviceName.trim().slice(0, 80) || (input.platform === 'macos' ? 'Remote Mac' : 'Mobile Device');
    const appVersion = (input.appVersion ?? '').trim().slice(0, 40);
    const token = DEVICE_TOKEN_PREFIX + randomBytes(32).toString('base64url');
    let grantedScope: DeviceScope = 'mobile_cockpit';

    this.db.exec('BEGIN IMMEDIATE');
    try {
      const challenge = this.db.prepare(
        'SELECT id, scope, expires_at, consumed_at, consumed_device_id FROM pairing_challenges WHERE code_hash = ?',
      ).get(hashSecret(normalized)) as ChallengeRow | undefined;

      if (!challenge) {
        this.db.exec('ROLLBACK');
        throw new PairingError(401, '配对码无效', 'PAIRING_CODE_INVALID');
      }
      if (challenge.consumed_at !== null) {
        this.db.exec('ROLLBACK');
        throw new PairingError(409, '配对码已被使用，请在目标 Mac 重新生成', 'PAIRING_CODE_USED');
      }
      if (nowMs > Date.parse(challenge.expires_at)) {
        this.db.exec('ROLLBACK');
        throw new PairingError(409, '配对码已过期，请在目标 Mac 重新生成', 'PAIRING_CODE_EXPIRED');
      }

      const challengeScope: DeviceScope = challenge.scope === 'remote_desktop' ? 'remote_desktop' : 'mobile_cockpit';
      if (challengeScope === 'remote_desktop') {
        if (input.scope !== 'remote_desktop' || input.platform !== 'macos') {
          this.db.exec('ROLLBACK');
          throw new PairingError(409, '该配对码仅限 Armil macOS 桌面端使用，请在目标 Mac 切换至「手机伴侣」重新生成', 'PAIRING_SCOPE_MISMATCH');
        }
      } else if (input.scope === 'remote_desktop' || input.platform === 'macos') {
        this.db.exec('ROLLBACK');
        throw new PairingError(409, '该配对码仅限移动端伴侣使用，请在目标 Mac 切换至「远端 Mac」重新生成配对码', 'PAIRING_SCOPE_MISMATCH');
      }

      grantedScope = challengeScope;
      this.db.prepare('UPDATE pairing_challenges SET consumed_at = ?, consumed_device_id = ? WHERE id = ?')
        .run(nowIso, deviceId, challenge.id);
      this.db.prepare(
        'INSERT INTO device_tokens (id, device_name, platform, scope, app_version, token_hash, created_at, last_seen_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      ).run(deviceId, deviceName, input.platform, grantedScope, appVersion, hashSecret(token), nowIso, nowIso);
      this.db.exec('COMMIT');
    } catch (error) {
      try { this.db.exec('ROLLBACK'); } catch { /* 已回滚 */ }
      throw error;
    }

    this.lastSeenTouchAt.set(deviceId, nowMs);
    return {
      deviceId,
      deviceName,
      platform: input.platform,
      scope: grantedScope,
      actor: actorForDevice(grantedScope, deviceId),
      token,
      createdAt: nowIso,
    };
  }

  /** 列出活跃设备（含手机与远端 Mac）及最近 30 天内吊销的设备摘要（绝不返回 token_hash） */
  listDevices(nowMs = Date.now()): DeviceTokenView[] {
    const cutoff = new Date(nowMs - 30 * 24 * 60 * 60 * 1000).toISOString();
    const rows = this.db.prepare(
      `SELECT id, device_name, platform, scope, app_version, created_at, last_seen_at, revoked_at
       FROM device_tokens
       WHERE revoked_at IS NULL OR revoked_at >= ?
       ORDER BY (revoked_at IS NOT NULL) ASC, created_at DESC`,
    ).all(cutoff) as unknown as DeviceRow[];

    return rows.map(toDeviceView);
  }

  /** 吊销单台设备令牌（幂等） */
  revokeDevice(deviceId: string, nowMs = Date.now()): { found: boolean; alreadyRevoked: boolean } {
    const row = this.db.prepare('SELECT id, revoked_at FROM device_tokens WHERE id = ?')
      .get(deviceId) as { id: string; revoked_at: string | null } | undefined;
    if (!row) return { found: false, alreadyRevoked: false };
    if (row.revoked_at !== null) return { found: true, alreadyRevoked: true };
    this.db.prepare('UPDATE device_tokens SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL')
      .run(new Date(nowMs).toISOString(), deviceId);
    this.lastSeenTouchAt.delete(deviceId);
    return { found: true, alreadyRevoked: false };
  }

  /** 吊销全部活跃设备令牌，返回被吊销数量 */
  revokeAllDevices(nowMs = Date.now()): number {
    const result = this.db.prepare('UPDATE device_tokens SET revoked_at = ? WHERE revoked_at IS NULL')
      .run(new Date(nowMs).toISOString());
    this.lastSeenTouchAt.clear();
    return Number(result.changes ?? 0);
  }
}

/** 从 Authorization 头中取出 Bearer 令牌 */
export function bearerToken(header: string | undefined): string | undefined {
  const match = /^Bearer\s+(\S+)$/i.exec(header ?? '');
  return match?.[1];
}
