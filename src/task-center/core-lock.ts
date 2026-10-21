import { hostname } from 'node:os';
import type { DatabaseSync } from 'node:sqlite';

interface LockRow {
  owner: string;
  pid: number;
  hostname: string;
  heartbeat_at: number;
}

function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/**
 * Guarantees a single scheduling core per database. Because only one core can hold it, every claim
 * owned by someone else at startup is known to be orphaned and can be recovered without waiting for its lease.
 */
export class CoreLock {
  private readonly host = hostname();

  constructor(
    private readonly db: DatabaseSync,
    private readonly owner: string,
    private readonly staleMs: number,
    private readonly now: () => number = Date.now,
    private readonly isAlive: (pid: number) => boolean = processAlive,
  ) {}

  /** Throws if another live core holds the lock; returns the previous owner when one was taken over. */
  acquire(): { previousOwner?: string } {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const held = this.db.prepare('SELECT * FROM core_lock WHERE id = 1').get() as LockRow | undefined;
      if (held && held.owner !== this.owner && this.heldByLiveCore(held)) {
        throw new Error(`另一个任务中心核心正在使用该数据库（${held.hostname} pid ${held.pid}），请先停止它`);
      }
      this.db.prepare(`
        INSERT INTO core_lock (id, owner, pid, hostname, heartbeat_at) VALUES (1, ?, ?, ?, ?)
        ON CONFLICT (id) DO UPDATE SET owner = excluded.owner, pid = excluded.pid,
          hostname = excluded.hostname, heartbeat_at = excluded.heartbeat_at
      `).run(this.owner, process.pid, this.host, this.now());
      this.db.exec('COMMIT');
      return held && held.owner !== this.owner ? { previousOwner: held.owner } : {};
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  /** Returns false if the lock was taken over, in which case this core must stop scheduling. */
  heartbeat(): boolean {
    const { changes } = this.db.prepare('UPDATE core_lock SET heartbeat_at = ? WHERE id = 1 AND owner = ?')
      .run(this.now(), this.owner);
    return changes === 1;
  }

  release(): void {
    this.db.prepare('DELETE FROM core_lock WHERE id = 1 AND owner = ?').run(this.owner);
  }

  private heldByLiveCore(held: LockRow): boolean {
    if (this.now() - held.heartbeat_at > this.staleMs) return false;
    // Same machine: a dead pid means the previous core crashed, so there is no need to wait for staleness.
    return held.hostname !== this.host || this.isAlive(held.pid);
  }
}
