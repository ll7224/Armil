import { execFileSync } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';

/**
 * 列出命令行引用了 root 的进程及其全部子孙进程（不含当前测试进程）。
 * 本机会话的 relay 命令行带着控制目录（在 root 下）；假 Agent 可能放在 root 里，
 * 也可能是仓库里的 tests/fixtures 脚本，后者只能顺着父进程找到。
 */
export function sessionProcessesUnder(root) {
  const prefixes = [`${root}/`];
  try { prefixes.push(`${realpathSync(root)}/`); } catch { /* 目录已删除 */ }
  let out = '';
  try {
    out = execFileSync('ps', ['-axww', '-o', 'pid=,ppid=,command='], { encoding: 'utf8', maxBuffer: 64 << 20 });
  } catch {
    return [];
  }
  const all = [];
  for (const line of out.split('\n')) {
    const m = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line);
    if (m) all.push({ pid: Number(m[1]), ppid: Number(m[2]), command: m[3] });
  }
  const found = new Map();
  for (const p of all) {
    if (p.pid !== process.pid && prefixes.some(prefix => p.command.includes(prefix))) found.set(p.pid, p);
  }
  for (let grew = true; grew;) {
    grew = false;
    for (const p of all) {
      if (!found.has(p.pid) && found.has(p.ppid)) { found.set(p.pid, p); grew = true; }
    }
  }
  return [...found.values()];
}

/**
 * 测试收尾：停掉这个测试在 root 里启动的全部本机会话。
 * 返回 leftovers（停完后仍残留、只好强制结束的进程命令行）和 stopErrors（停止失败的阶段）。
 *
 * relay 按设计要在核心重启后继续存活。只停调度器、删临时目录的话，它会对着已删除的控制目录一直轮询，
 * 假 Agent 的 stdin 也一直开着，两者都不会退出（本机曾因此累积 600 多个进程、约 3 GB 内存）。
 * 所以先走核心自己的停止路径，包括委派子任务（listWorkItems 默认不列子任务），
 * 再兜底结束 root 下仍活着的进程。leftovers 非空说明停止路径漏了进程，调用方应让测试失败。
 */
export async function stopLocalSessions({ root, store, executor, graceMs = 3000 }) {
  // 先摘掉委派钩子（会停掉协作协调器），避免停子会话时又唤醒主会话、拉起新的 relay
  executor.dispose();
  const stopErrors = [];
  for (const workItem of store.listWorkItems({ includeChildren: true })) {
    for (const stage of store.listStageTasks(workItem.id)) {
      try {
        await executor.ensureStopped(stage);
      } catch (error) {
        stopErrors.push(`${stage.id}: ${error?.message ?? error}`);
      }
    }
  }
  // ensureStopped 已等到 relay 与 CLI 退出；这里只给晚一步退出的子孙进程留一点时间
  let left = sessionProcessesUnder(root);
  for (const deadline = Date.now() + graceMs; left.length && Date.now() < deadline;) {
    await delay(100);
    left = sessionProcessesUnder(root);
  }
  const leftovers = left.map(p => p.command);
  if (left.length) {
    for (const p of left) { try { process.kill(p.pid, 'SIGTERM'); } catch { /* 已退出 */ } }
    await delay(500);
    // 重新扫描后再强杀，避免误伤刚退出后被复用的 PID
    for (const p of sessionProcessesUnder(root)) { try { process.kill(p.pid, 'SIGKILL'); } catch { /* 已退出 */ } }
  }
  return { leftovers, stopErrors };
}
