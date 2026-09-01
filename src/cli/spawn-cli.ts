/**
 * 底层 CLI 子进程启动与跨平台控制模块 (Spawn CLI)
 *
 * 功能定位：
 * 1. 跨平台创建并执行命令行子进程（如 `claude` CLI、`codex` CLI 等）；
 * 2. 处理 Windows 与 POSIX (macOS / Linux) 环境下的底层进程调用差异（如 `shell: true`、stdio 配置）；
 * 3. 实现可靠的跨平台进程终止机制（Kill）：
 *    - Windows 下通过 `taskkill /t /f` 强杀整棵进程树（包括父进程 cmd.exe 及子进程 cli.exe），防止出现孤儿僵尸进程。
 */

import {
  spawn,
  type ChildProcess,
  type ChildProcessByStdio,
  type SpawnOptions,
} from "node:child_process";
import type { Readable, Writable } from "node:stream";

/**
 * 跨平台终止 CLI 子进程及其子进程树
 *
 * @param child 需要终止的 ChildProcess 实例
 * @param signal 发送给 POSIX 系统的信号（默认 SIGTERM）
 */
export function killCli(
  child: ChildProcess,
  signal: NodeJS.Signals = "SIGTERM",
): void {
  // 如果子进程没有 pid 或已经退出，直接尝试默认 kill
  if (!child.pid) return void child.kill(signal);

  // macOS / Linux 下直接向进程发送信号
  if (process.platform !== "win32") return void child.kill(signal);

  /**
   * Windows 专用强杀逻辑：
   * 在 Windows 下，通过 shell 启动的程序会派生 `cmd.exe -> claude.exe`。
   * 单纯调用 `child.kill()` 只会杀死外层的 cmd 包装层，内层的 claude.exe 依然会在后台驻留。
   * 因此必须使用系统工具 `taskkill`：
   * - `/pid <pid>`：指定目标父进程 PID
   * - `/t` (Tree)：递归终止该进程及其创建的所有子进程（整棵进程树）
   * - `/f` (Force)：强制终止进程，忽略未保存状态
   */
  spawn("taskkill", ["/pid", String(child.pid), "/t", "/f"], {
    windowsHide: true,
    stdio: "ignore",
  });
}

/**
 * 重载 1：当 stdio 为 ['ignore', 'pipe', 'pipe']（如 Unix 下 runClaude）
 * stdin 为 null，stdout/stderr 为 Readable 流
 */
export function spawnCli(
  command: string,
  args: string[],
  options: SpawnOptions & { stdio: ["ignore", "pipe", "pipe"] },
): ChildProcessByStdio<null, Readable, Readable>;

/**
 * 重载 2：当 stdio 为 ['pipe', 'pipe', 'pipe']（如 Windows 下 runClaude 需写入 stdin）
 * stdin 为 Writable 流，stdout/stderr 为 Readable 流
 */
export function spawnCli(
  command: string,
  args: string[],
  options: SpawnOptions & { stdio: ["pipe", "pipe", "pipe"] },
): ChildProcessByStdio<Writable, Readable, Readable>;

/**
 * 跨平台启动 CLI 子进程实现
 *
 * @param command 可执行命令名称（如 "claude"）
 * @param args 命令行参数列表
 * @param options Node.js spawn 选项
 * @returns 强类型的 ChildProcess 实例
 */
export function spawnCli(
  command: string,
  args: string[],
  options: SpawnOptions & { stdio: SpawnOptions["stdio"] },
): ChildProcessByStdio<any, any, any> {
  // macOS / Linux：直接执行原生可执行文件
  if (process.platform !== "win32") {
    return spawn(command, args, options);
  }

  // Windows：需要启用 shell: true 并在后台隐藏控制台窗口
  return spawn(command, args, {
    ...options,
    shell: true,
    windowsHide: true,
  });
}
