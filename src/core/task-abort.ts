/**
 * 任务中止与权限校验模块 (Task Abort Controller)
 *
 * 功能定位：
 * 1. 管理正在运行中的任务取消状态（ActiveRun）；
 * 2. 校验卡片操作人权限（仅允许任务发起人点击【停止任务】按钮中止）；
 * 3. 触发 AbortController 中止底层 CLI 进程。
 */

/**
 * 活跃任务实例结构
 */
export interface ActiveRun {
  /** 控制底层子进程中断的 AbortController */
  controller: AbortController;
  /** 任务发起人的飞书 open_id */
  ownerOpenId: string;
  /** 中止模式：'stop' 手动停止 | 'close' 关闭会话触发的停止 */
  cancelMode?: "stop" | "close";
}

/**
 * 任务终止操作的返回结果枚举
 */
export type AbortTaskOutcome =
  | "stopped"          // 成功发送停止信号
  | "already_stopping" // 任务已经在停止中
  | "not_found"        // 未找到活跃任务（已结束）
  | "forbidden";       // 非任务发起人，无权停止

/**
 * 请求终止指定会话正在运行的任务
 *
 * @param activeRuns 活跃运行中的任务映射表
 * @param sessionId 会话唯一 ID
 * @param operatorOpenId 操作人的飞书 open_id
 * @returns 操作结果状态枚举
 */
export function requestTaskAbort(
  activeRuns: Map<string, ActiveRun>,
  sessionId: string,
  operatorOpenId: string,
): AbortTaskOutcome {
  const active = activeRuns.get(sessionId);
  if (!active) return "not_found";
  if (!operatorOpenId || operatorOpenId !== active.ownerOpenId) return "forbidden";
  if (active.controller.signal.aborted) return "already_stopping";
  active.cancelMode = "stop";
  active.controller.abort();
  return "stopped";
}
