/**
 * 会话状态呈现与视图辅助模块 (Session View Helper)
 *
 * 功能：
 * 1. 格式化会话详情文本（供 /status 命令展示）；
 * 2. 状态机快速流转辅助函数（markSessionIdle）。
 */
import { getCliAdapter } from "../cli/registry.js";
import type { Session, SessionManager } from "../core/session-manager.js";

const STATUS_LABELS: Record<Session["status"], string> = {
  creating: "创建中",
  active: "执行中",
  idle: "空闲",
  closed: "已关闭",
};

/**
 * 将会话对象转换为可读的中文格式化文本
 */
export function formatSessionStatus(session: Session, botId: string): string {
  const adapter = getCliAdapter(session.cliId);
  return [
    `机器人：${botId}`,
    `会话：${session.id}`,
    `状态：${STATUS_LABELS[session.status]}`,
    `执行引擎：${adapter.displayName}`,
    `CLI 会话：${session.cliSessionId ?? "(尚未建立)"}`,
    `工作目录：${session.workspaceDir}`,
    `话题：${session.threadId}`,
    `更新时间：${session.updatedAt}`,
  ].join("\n");
}

export async function markSessionIdle(
  sessions: SessionManager,
  sessionId: string,
): Promise<void> {
  if (sessions.get(sessionId)?.status !== "active") return;
  await sessions.transition(sessionId, "idle");
  console.log(`[会话] id=${sessionId} status=idle`);
}
