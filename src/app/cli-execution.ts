/**
 * 应用层 CLI 任务执行封装模块 (CLI Execution Helper)
 *
 * 功能：
 * 对底层 runCli 进行门面封装，注入当前会话的工作目录、中断信号、中止工具白名单及上下文环境变量。
 */
import { runCli } from "../cli/runner.js";
import type { CliAdapter } from "../cli/types.js";

/**
 * 触发执行 AI CLI 任务
 */
export function executeCli(
  adapter: CliAdapter,
  prompt: string,
  workspaceDir: string,
  sessionId: string | undefined,
  signal: AbortSignal,
  stopToolNames: string[],
  onEvent: Parameters<typeof runCli>[0]["onEvent"],
  env?: Record<string, string>,
  allowedTools?: string[],
) {
  return runCli({
    adapter,
    prompt,
    cwd: workspaceDir,
    sessionId,
    signal,
    stopToolNames,
    allowedTools,
    env,
    onEvent,
  });
}
