/**
 * 飞书话题与任务 ID 映射推导模块 (Topic to Task ID Derivation)
 *
 * 功能：
 * 根据飞书消息所在的会话维度（chatId + threadId/rootId/messageId）生成确定性的 24 位 Task ID，
 * 用于跨 Bot、跨流程关联同一话题下的澄清流、审批流与产物流。
 */
import { createHash } from "node:crypto";

export interface TopicAddress {
  messageId: string;
  chatId: string;
  threadId: string;
  rootId: string;
}

/**
 * 提取归属话题的根标识（threadId > rootId > messageId）
 */
export function topicIdOf(message: TopicAddress): string {
  return message.threadId || message.rootId || message.messageId;
}

/**
 * 根据 chatId 与话题标识生成 24 位 SHA256 哈希 TaskId
 */
export function topicTaskId(message: TopicAddress): string {
  return createHash("sha256")
    .update(`${message.chatId}:${topicIdOf(message)}`)
    .digest("hex")
    .slice(0, 24);
}
