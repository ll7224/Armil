/**
 * 进程身份 (Process Identity)
 *
 * 判断「某个 pid 记录的那个进程是否还活着」：pid 存在还不够（重启电脑、容器里固定 PID 1 都会复用 pid），
 * 还要比对进程启动标识。供单核心锁（core-lock.ts）与本机进程治理共用。
 */
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

/** 用 signal 0 探测进程是否存在；EPERM 表示进程存在但属于其他用户 */
export function processAlive(pid: number): boolean {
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
 * ps 路径可显式使用 UTC，以核对 Claude 原生登记的启动时间；默认保留已有核心锁与租约的本地时间格式。
 */
export function processStartedAt(pid: number, timezone?: 'UTC'): string | undefined {
  try {
    if (process.platform === 'linux') {
      const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
      // 第 2 个字段是可能含空格与括号的进程名，从最后一个 ')' 之后按空格切分，第 22 个字段 starttime 位于其中第 20 个
      const starttime = stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19];
      const bootId = readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
      return starttime ? `${bootId}:${starttime}` : undefined;
    }
    const started = execFileSync('ps', ['-o', 'lstart=', '-p', String(pid)], {
      encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 2000, env: { ...process.env, LC_ALL: 'C', ...(timezone ? { TZ: timezone } : {}) },
    }).trim();
    return started || undefined;
  } catch {
    return undefined;
  }
}

/**
 * 一次读出全部进程的启动标识，格式与 processStartedAt 相同；批量核对历史记录时用，避免逐个 pid 启动 ps。
 * 只能用来确认「pid 已被别的进程复用」，且记录必须在调用之前读出；Linux 或读取失败时返回 undefined，由调用方逐个核对。
 */
export function processStartTimes(): Map<number, string> | undefined {
  if (process.platform === 'linux' || process.platform === 'win32') return undefined;
  try {
    const out = execFileSync('ps', ['-axo', 'pid=,lstart='], {
      encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 5000, maxBuffer: 16 * 1024 * 1024, env: { ...process.env, LC_ALL: 'C' },
    });
    const started = new Map<number, string>();
    for (const line of out.split('\n')) {
      const match = /^\s*(\d+)\s+(\S.*?)\s*$/.exec(line);
      if (match) started.set(Number(match[1]), match[2]);
    }
    return started;
  } catch {
    return undefined;
  }
}

export interface ProcessDescendant {
  pid: number;
  ppid: number;
  pgid: number;
  identity?: string;
}

/**
 * 枚举一组根 PID 在 POSIX 系统上的全部后代进程（子孙优先 / bottom-up 顺序）。
 * 用于在停机前捕获自行创建新 PGID 的子进程（例如 codex-code-mode-host），避免仅 kill(-pgid) 遗漏孤儿。
 */
export function listDescendantPids(rootPids: readonly number[], options?: { includeIdentity?: boolean }): ProcessDescendant[] {
  if (process.platform === 'win32') return [];
  const roots = new Set(rootPids.filter(pid => Number.isInteger(pid) && pid > 0));
  if (!roots.size) return [];
  try {
    const out = execFileSync('ps', ['-axo', 'pid=,ppid=,pgid='], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 2000,
    });
    const childrenByParent = new Map<number, ProcessDescendant[]>();
    for (const rawLine of out.split('\n')) {
      const line = rawLine.trim();
      if (!line) continue;
      const match = /^(\d+)\s+(\d+)\s+(\d+)$/.exec(line);
      if (!match) continue;
      const pid = Number(match[1]);
      const ppid = Number(match[2]);
      const pgid = Number(match[3]);
      if (!Number.isInteger(pid) || !Number.isInteger(ppid) || pid <= 0) continue;
      const bucket = childrenByParent.get(ppid);
      if (bucket) bucket.push({ pid, ppid, pgid });
      else childrenByParent.set(ppid, [{ pid, ppid, pgid }]);
    }
    const visited = new Set<number>(roots);
    const ordered: ProcessDescendant[] = [];
    const visit = (parent: number) => {
      for (const child of childrenByParent.get(parent) ?? []) {
        if (visited.has(child.pid)) continue;
        visited.add(child.pid);
        visit(child.pid);
        ordered.push(child);
      }
    };
    for (const root of roots) visit(root);
    if (options?.includeIdentity) {
      for (const entry of ordered) {
        entry.identity = processStartedAt(entry.pid);
      }
    }
    return ordered;
  } catch {
    return [];
  }
}
