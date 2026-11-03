/**
 * 应用层 CLI 任务执行封装模块 (CLI Execution Helper)
 *
 * 功能：
 * 对底层 runCli 进行门面封装，注入当前会话的工作目录、中断信号、中止工具白名单及上下文环境变量；
 * 配置了共享 CLI 额度时，先占额度再执行（与任务中心合计不超过上限，#114）。
 */
import { runCli } from "../cli/runner.js";
import { sharedCliSlotsFromEnv, withCliSlot, type SharedCliSlots } from "../cli/shared-slots.js";
import type { CliAdapter } from "../cli/types.js";

/** 与任务中心共享的 CLI 并发额度（#114）：设置 AGENT_OS_SHARED_CLI_LIMIT 才启用，首次调用时读取环境 */
let sharedSlots: SharedCliSlots | null | undefined;

/** 本进程的共享 CLI 额度；未配置时为 undefined（照旧不限并发） */
export function feishuCliSlots(): SharedCliSlots | undefined {
  if (sharedSlots === undefined) sharedSlots = sharedCliSlotsFromEnv("feishu") ?? null;
  return sharedSlots ?? undefined;
}

/** 额度满时只在日志里提示一次，不打断会话 */
function logWaiting(label: string) {
  return (holders: { owner: string }[]) => console.log(`[cli] ${label} 等待 CLI 并发额度（已占用 ${holders.length} 个）`);
}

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
  const label = `飞书会话 ${sessionId ?? "新会话"}`;
  return withCliSlot(feishuCliSlots(), label, signal, () => runCli({
    adapter,
    prompt,
    cwd: workspaceDir,
    sessionId,
    signal,
    stopToolNames,
    allowedTools,
    env,
    onEvent,
  }), logWaiting(label));
}
