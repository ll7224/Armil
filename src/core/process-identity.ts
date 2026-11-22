/**
 * 进程身份 (Process Identity)
 *
 * 判断「某个 pid 记录的那个进程是否还活着」：pid 存在还不够（重启电脑、容器里固定 PID 1 都会复用 pid），
 * 还要比对进程启动标识。任务中心的单核心锁（task-center/core-lock.ts）与跨进程 CLI 额度（cli/shared-slots.ts）共用。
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

