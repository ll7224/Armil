/**
 * 单核心数据库锁 (Core Lock)
 *
 * core_lock 表只有一行（id = 1），记录持有者、pid、进程启动标识、主机名与心跳时间。
 * 同机只有在旧进程已退出后才能接管；不能仅因心跳超时接管仍存活的进程。
 * pid 仍存在但启动标识不同，说明该 pid 已被无关进程复用（重启电脑、容器内固定 PID 1），视为旧核心已退出。
 */
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { hostname } from 'node:os';
import type { DatabaseSync } from 'node:sqlite';

/** core_lock 表的行 */
interface LockRow {
  owner: string;
  pid: number;
  hostname: string;
  /** 进程启动标识；旧版本写入的锁没有该值 */
  process_started: string | null;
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
 * 读取进程启动标识；进程不存在或无法读取时返回 undefined。
 * Linux 用「开机 id + /proc/<pid>/stat 的启动时刻」，重启电脑或换容器都会变化；其他平台用 ps 的启动时间（秒级）。
 */
export function processStartedAt(pid: number): string | undefined {
  try {
    if (process.platform === 'linux') {
      const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
      // 第 2 个字段是可能含空格与括号的进程名，从最后一个 ')' 之后按空格切分，第 22 个字段 starttime 位于其中第 20 个
      const starttime = stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19];
      const bootId = readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
      return starttime ? `${bootId}:${starttime}` : undefined;
    }
    const started = execFileSync('ps', ['-o', 'lstart=', '-p', String(pid)], {
      encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 2000, env: { ...process.env, LC_ALL: 'C' },
    }).trim();
    return started || undefined;
  } catch {
    return undefined;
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
   * @param startedAt 进程启动标识，测试可注入
   */
  constructor(
    private readonly db: DatabaseSync,
    private readonly owner: string,
    private readonly staleMs: number,
    private readonly now: () => number = Date.now,
    private readonly isAlive: (pid: number) => boolean = processAlive,
    private readonly startedAt: (pid: number) => string | undefined = processStartedAt,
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
        INSERT INTO core_lock (id, owner, pid, process_started, hostname, heartbeat_at) VALUES (1, ?, ?, ?, ?, ?)
        ON CONFLICT (id) DO UPDATE SET owner = excluded.owner, pid = excluded.pid, process_started = excluded.process_started,
          hostname = excluded.hostname, heartbeat_at = excluded.heartbeat_at
      `).run(this.owner, process.pid, this.startedAt(process.pid) ?? null, this.host, this.now());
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

  /** 同机进程仍存活时不能接管：暂停/繁忙的旧核心恢复后仍可能启动 Worker。 */
  private heldByLiveCore(held: LockRow): boolean {
    if (held.hostname !== this.host) return this.now() - held.heartbeat_at <= this.staleMs;
    if (!this.isAlive(held.pid)) return false;
    // 能读到启动标识且与记录不同，才确定 pid 已被复用；读不到（旧锁、无 ps）时保守地视为旧核心仍存活
    const current = held.process_started ? this.startedAt(held.pid) : undefined;
    return !current || current === held.process_started;
  }
}
