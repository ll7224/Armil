/**
 * 跨进程 CLI 额度 (Shared CLI Slots，#114)
 *
 * 旧飞书进程与任务中心可能同机运行，各自调用 AI CLI。为了让两边合计不超过同一个上限，
 * 用一个共享目录里的额度文件协调：slot-0.json … slot-(N-1).json，每个文件代表一个占用中的额度。
 * - 占用：以 O_EXCL 原子创建一个空闲编号的文件，写入持有进程的 pid、启动标识与随机 nonce；
 * - 释放：删除自己的文件（先核对 nonce，不会删掉别人的）；
 * - 回收：文件的持有进程已经不在（pid 不存在，或 pid 被复用、启动标识对不上）时，任何进程都可以收回这个额度。
 *   收回时先把旧文件原子改名为墓碑，再核对墓碑里正是判定为失效的那份内容，避免误收回别人刚占上的额度。
 *
 * 不配置时完全不启用：两个进程照旧各自管理并发。两边要配置同一个目录与同一个上限。
 */
import { randomBytes } from 'node:crypto';
import { closeSync, linkSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, statSync, unlinkSync, writeSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { processAlive, processStartedAt } from '../core/process-identity.js';

/** 缺省的共享目录 */
export const DEFAULT_SHARED_CLI_DIR = join(homedir(), '.agent-os', 'cli-slots');
/** 刚创建、还没写完内容的额度文件，在这段时间内不判为失效 */
const PARTIAL_WRITE_GRACE_MS = 10_000;

/** 额度文件里记录的持有者 */
export interface SlotHolder {
  /** 哪个进程，例如 task-center、feishu */
  owner: string;
  pid: number;
  /** 进程启动标识（见 process-identity.ts）；读不到时为 null，此时只按 pid 是否存在判断 */
  started: string | null;
  /** 用途说明，便于排查，例如「阶段 develop 第 1 次尝试」 */
  label: string;
  acquiredAt: string;
  nonce: string;
}

/** 一个占用中的额度；用完务必 release（重复调用无害） */
export interface CliSlot {
  readonly index: number;
  release(): void;
}

export interface SharedCliSlotsOptions {
  /** 共享目录；两个进程必须相同 */
  dir?: string;
  /** 全部进程合计的 CLI 并发上限；两个进程必须相同 */
  limit: number;
  /** 本进程的名字，写进额度文件 */
  owner: string;
  /** 以下供测试注入 */
  pid?: number;
  isAlive?: (pid: number) => boolean;
  startedAt?: (pid: number) => string | undefined;
  now?: () => number;
}

export class SharedCliSlots {
  readonly dir: string;
  readonly limit: number;
  private readonly owner: string;
  private readonly pid: number;
  private readonly isAlive: (pid: number) => boolean;
  private readonly startedAt: (pid: number) => string | undefined;
  private readonly now: () => number;
  /** 本进程的启动标识（只读一次） */
  private readonly started: string | null;

  constructor(options: SharedCliSlotsOptions) {
    if (!Number.isInteger(options.limit) || options.limit < 1) throw new Error(`CLI 并发上限必须是正整数：${options.limit}`);
    this.dir = options.dir ?? DEFAULT_SHARED_CLI_DIR;
    this.limit = options.limit;
    this.owner = options.owner;
    this.pid = options.pid ?? process.pid;
    this.isAlive = options.isAlive ?? processAlive;
    this.startedAt = options.startedAt ?? processStartedAt;
    this.now = options.now ?? Date.now;
    this.started = this.startedAt(this.pid) ?? null;
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
  }

  /** 立即尝试占用一个额度；满了返回 undefined（同步，可在调度循环里直接调用） */
  tryAcquire(label: string): CliSlot | undefined {
    for (let index = 0; index < this.limit; index++) {
      const path = this.slotPath(index);
      const holder: SlotHolder = {
        owner: this.owner, pid: this.pid, started: this.started, label,
        acquiredAt: new Date(this.now()).toISOString(), nonce: randomBytes(8).toString('hex'),
      };
      if (this.create(path, holder) || (this.reclaimIfStale(path) && this.create(path, holder))) {
        let released = false;
        return {
          index,
          release: () => {
            if (released) return;
            released = true;
            this.releaseFile(path, holder.nonce);
          },
        };
      }
    }
    return undefined;
  }

  /**
   * 等到有空闲额度再返回；signal 中止时返回 undefined（调用方照常执行，让 CLI 自己按中止处理）。
   * @param onWait 第一次需要等待时调用一次，可用来提示「正在排队」
   */
  async acquire(label: string, options: { signal?: AbortSignal; pollMs?: number; onWait?: (holders: SlotHolder[]) => void } = {}): Promise<CliSlot | undefined> {
    let notified = false;
    for (;;) {
      if (options.signal?.aborted) return undefined;
      const slot = this.tryAcquire(label);
      if (slot) return slot;
      if (!notified) { notified = true; options.onWait?.(this.holders()); }
      await new Promise<void>(resolve => {
        const timer = setTimeout(done, options.pollMs ?? 1_000);
        function done() { clearTimeout(timer); options.signal?.removeEventListener('abort', done); resolve(); }
        options.signal?.addEventListener('abort', done, { once: true });
      });
    }
  }

  /** 当前占用中的额度（不含已失效的），用于展示等待原因 */
  holders(): SlotHolder[] {
    const holders: SlotHolder[] = [];
    for (const name of readdirSync(this.dir)) {
      if (!/^slot-\d+\.json$/.test(name)) continue;
      const holder = this.read(join(this.dir, name));
      if (holder && !this.isStale(holder)) holders.push(holder);
    }
    return holders;
  }

  /** 「等待原因」文案：谁占着额度 */
  describe(): string {
    const counts = new Map<string, number>();
    for (const holder of this.holders()) counts.set(holder.owner, (counts.get(holder.owner) ?? 0) + 1);
    const detail = [...counts].map(([owner, count]) => `${OWNER_NAMES[owner] ?? owner} ${count} 个`).join('、');
    return `等待本机 CLI 并发额度（上限 ${this.limit}${detail ? `，${detail}` : ''}）`;
  }

  private slotPath(index: number): string {
    return join(this.dir, `slot-${index}.json`);
  }

  /** 以 O_EXCL 创建额度文件；已存在时返回 false */
  private create(path: string, holder: SlotHolder): boolean {
    let fd: number;
    try {
      fd = openSync(path, 'wx', 0o600);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') return false;
      throw error;
    }
    try { writeSync(fd, JSON.stringify(holder)); } finally { closeSync(fd); }
    return true;
  }

  private read(path: string): SlotHolder | undefined {
    try {
      const parsed = JSON.parse(readFileSync(path, 'utf8')) as SlotHolder;
      return typeof parsed?.pid === 'number' && typeof parsed.nonce === 'string' ? parsed : undefined;
    } catch {
      return undefined;
    }
  }

  /** 持有进程已经不在：pid 不存在，或 pid 还在但启动标识对不上（被复用） */
  private isStale(holder: SlotHolder): boolean {
    if (!this.isAlive(holder.pid)) return true;
    if (!holder.started) return false;
    const current = this.startedAt(holder.pid);
    return current !== undefined && current !== holder.started;
  }

  /**
   * 文件的持有者已失效时收回它；返回是否已腾出这个编号。
   * 内容读不出（可能刚创建、还没写完）时，超过宽限期才视为失效。
   */
  private reclaimIfStale(path: string): boolean {
    let content: string;
    let mtime: number;
    try {
      content = readFileSync(path, 'utf8');
      mtime = statSync(path).mtimeMs;
    } catch (error) {
      // 读之前被别人释放了：这个编号空出来了
      return (error as NodeJS.ErrnoException).code === 'ENOENT';
    }
    const holder = this.read(path);
    const stale = holder ? this.isStale(holder) : this.now() - mtime > PARTIAL_WRITE_GRACE_MS;
    if (!stale) return false;
    // 原子改名为墓碑：多个进程同时收回时只有一个成功
    const tomb = `${path}.${randomBytes(6).toString('hex')}.stale`;
    try {
      renameSync(path, tomb);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return true;
      throw error;
    }
    let moved = '';
    try { moved = readFileSync(tomb, 'utf8'); } catch { /* 读不到按不一致处理 */ }
    if (moved !== content) {
      // 改名前别人已收回并占上了这个编号：把它原样放回（link 在目标已存在时失败，不会覆盖）
      try { linkSync(tomb, path); } catch { /* 已被别人占上，放弃 */ }
      try { unlinkSync(tomb); } catch { /* 忽略 */ }
      return false;
    }
    unlinkSync(tomb);
    return true;
  }

  /** 只删除自己的额度文件（核对 nonce） */
  private releaseFile(path: string, nonce: string): void {
    if (this.read(path)?.nonce !== nonce) return;
    try { unlinkSync(path); } catch { /* 已不存在 */ }
  }
}

/** 持有者名字的中文说明 */
const OWNER_NAMES: Record<string, string> = { 'task-center': '任务中心', feishu: '飞书进程' };

/**
 * 按环境变量启用（旧飞书进程用）：设置了 AGENT_OS_SHARED_CLI_LIMIT 才启用，目录可用 AGENT_OS_SHARED_CLI_DIR 覆盖。
 * 未设置时返回 undefined，调用方照旧不限并发。
 */
export function sharedCliSlotsFromEnv(owner: string, env: NodeJS.ProcessEnv = process.env): SharedCliSlots | undefined {
  const raw = env.AGENT_OS_SHARED_CLI_LIMIT?.trim();
  if (!raw) return undefined;
  const limit = Number(raw);
  if (!Number.isInteger(limit) || limit < 1) throw new Error(`AGENT_OS_SHARED_CLI_LIMIT 必须是正整数：${raw}`);
  return new SharedCliSlots({ limit, owner, ...(env.AGENT_OS_SHARED_CLI_DIR?.trim() ? { dir: env.AGENT_OS_SHARED_CLI_DIR.trim() } : {}) });
}

/**
 * 占一个额度执行 run，结束（含抛错）后释放。没有配置额度时直接执行。
 * 等待期间被中止时不再占额度，直接执行 run，让 CLI 按中止信号返回它一贯的结果。
 */
export async function withCliSlot<T>(slots: SharedCliSlots | undefined, label: string, signal: AbortSignal | undefined, run: () => Promise<T>, onWait?: (holders: SlotHolder[]) => void): Promise<T> {
  const slot = slots ? await slots.acquire(label, { ...(signal ? { signal } : {}), ...(onWait ? { onWait } : {}) }) : undefined;
  try {
    return await run();
  } finally {
    slot?.release();
  }
}
