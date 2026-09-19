/**
 * 飞书结果通知服务 (Result Notification Service)
 *
 * 功能：
 * 在任务执行完成、派发给其他成员或需要人工确认/审批时，向用户或协作发起人发送 @提及 通知消息。
 */
import type { Bot, BotIdentity } from "../im/lark.js";

/**
 * 发送携带 @提及 的飞书结果通知
 */
export async function sendResultNotification(options: {
  bot: Bot;
  replyToMessageId: string;
  target: BotIdentity;
  text: string;
  replyInThread: boolean;
}): Promise<void> {
  try {
    await options.bot.replyMention(
      options.replyToMessageId,
      options.target,
      options.text,
      options.replyInThread,
    );
  } catch (error) {
    console.error("[通知] 结果通知发送失败:", (error as Error).message);
  }
}
