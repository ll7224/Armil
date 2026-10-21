/**
 * 单核心数据库锁 (Core Lock)
 *
 * core_lock 表只有一行（id = 1），记录持有者、pid、主机名与心跳时间。
 * 启动时若已有持有者：同机 pid 已不存在或心跳过期则接管，否则拒绝启动。
 */
import { hostname } from 'node:os';
import type { DatabaseSync } from 'node:sqlite';

/** core_lock 表的行 */
interface LockRow {
  owner: string;
  pid: number;
  hostname: string;
  /** 最后一次心跳（毫秒时间戳） */
  heartbeat_at: number;
}

/** 用 signal 0 探测进程是否存在；EPERM 表示进程存在但属于其他用户 */
function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/**
 * 保证一个数据库只有一个调度核心。正因为只能有一个持有者，
 * 启动时由其他实例持有的认领必然是孤儿，可以立即核对，不必等租约过期。
 */
export class CoreLock {
  private readonly host = hostname();

  /**
   * @param owner 本核心实例 id
   * @param staleMs 心跳超过这么久未更新即视为失联（取租约时长）
   * @param now 时钟，测试可注入
   * @param isAlive 进程存活探测，测试可注入
   */
  constructor(
    private readonly db: DatabaseSync,
    private readonly owner: string,
    private readonly staleMs: number,
    private readonly now: () => number = Date.now,
    private readonly isAlive: (pid: number) => boolean = processAlive,
  ) {}

  /** 获取锁：另一个存活的核心持有时抛错；接管了旧持有者时返回其 id */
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

  /** 心跳；返回 false 表示锁已被其他核心接管，本核心必须停止调度 */
  heartbeat(): boolean {
    const { changes } = this.db.prepare('UPDATE core_lock SET heartbeat_at = ? WHERE id = 1 AND owner = ?')
      .run(this.now(), this.owner);
    return changes === 1;
  }

  /** 正常停机时释放锁，下一个核心无需等待即可启动 */
  release(): void {
    this.db.prepare('DELETE FROM core_lock WHERE id = 1 AND owner = ?').run(this.owner);
  }

  /** 判断现有持有者是否仍然存活：心跳新鲜，且（跨主机无法探测 pid 时）视为存活，同机则看 pid */
  private heldByLiveCore(held: LockRow): boolean {
    if (this.now() - held.heartbeat_at > this.staleMs) return false;
    // 同一台机器上 pid 已不存在，说明上一个核心已崩溃，无需等心跳过期
    return held.hostname !== this.host || this.isAlive(held.pid);
  }
}
