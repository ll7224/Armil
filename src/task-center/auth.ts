import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';

const TOKEN_PREFIX = 'aos_';

function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

/** Single-admin bearer tokens; only the SHA-256 hash is stored, so a token is shown exactly once. */
export class AdminTokenStore {
  constructor(private readonly db: DatabaseSync) {}

  hasActiveToken(): boolean {
    return this.db.prepare('SELECT 1 FROM admin_tokens WHERE revoked_at IS NULL LIMIT 1').get() !== undefined;
  }

  /** Revokes every active token and returns a fresh one. */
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

  verify(token: string | undefined): boolean {
    if (!token?.startsWith(TOKEN_PREFIX)) return false;
    return this.db.prepare('SELECT 1 FROM admin_tokens WHERE token_hash = ? AND revoked_at IS NULL')
      .get(hashToken(token)) !== undefined;
  }
}

export function bearerToken(header: string | undefined): string | undefined {
  const match = /^Bearer\s+(\S+)$/i.exec(header ?? '');
  return match?.[1];
}
