/**
 * 管理员令牌 (Admin Token)
 *
 * 首版只有一名管理员：任何时刻最多一个有效令牌，签发新令牌即吊销旧令牌。
 * 数据库只存 SHA-256 哈希，令牌明文只在签发时显示一次。
 */
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';

/** 令牌前缀，便于在日志或配置中识别；不带前缀的输入直接判为无效 */
const TOKEN_PREFIX = 'aos_';

/** 令牌是 32 字节随机数，无需加盐或慢哈希，SHA-256 足以防止数据库泄露后被直接使用 */
function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

export class AdminTokenStore {
  constructor(private readonly db: DatabaseSync) {}

  /** 是否存在未吊销的令牌；首次启动时为 false，用于决定是否自动签发 */
  hasActiveToken(): boolean {
    return this.db.prepare('SELECT 1 FROM admin_tokens WHERE revoked_at IS NULL LIMIT 1').get() !== undefined;
  }

  /** 吊销全部有效令牌并签发新令牌，返回明文（调用方负责只显示一次） */
  issue(): string {
    const token = TOKEN_PREFIX + randomBytes(32).toString('base64url');
    const at = new Date().toISOString();
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db.prepare('UPDATE admin_tokens SET revoked_at = ? WHERE revoked_at IS NULL').run(at);
      this.db.prepare('INSERT INTO admin_tokens (id, token_hash, created_at) VALUES (?, ?, ?)').run(randomUUID(), hashToken(token), at);
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
    return token;
  }

  /** 校验令牌是否有效；每次都查库，因此命令行轮换后对运行中的核心立即生效 */
  verify(token: string | undefined): boolean {
    if (!token?.startsWith(TOKEN_PREFIX)) return false;
    return this.db.prepare('SELECT 1 FROM admin_tokens WHERE token_hash = ? AND revoked_at IS NULL')
      .get(hashToken(token)) !== undefined;
  }
}

/** 从 Authorization 头中取出 Bearer 令牌 */
export function bearerToken(header: string | undefined): string | undefined {
  const match = /^Bearer\s+(\S+)$/i.exec(header ?? '');
  return match?.[1];
}
