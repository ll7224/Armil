/**
 * 定时任务直接执行引擎 (Scheduled Task Direct Runner)
 *
 * 核心机制：
 * 1. 寻找目标 Bot 配置与对应的工作空间；
 * 2. 映射或创建 `scheduled-${task.id}` 专用独立话题会话；
 * 3. 构造注入团队上下文与触发时间的 System Prompt；
 * 4. 驱动 AI CLI 执行巡检任务，记录产生的 CLI Session ID 并保证执行完毕后将会话重置为空闲态。
 */
import { runCli } from '../cli/runner.js';
import { withCliSlot } from '../cli/shared-slots.js';
import { feishuCliSlots } from './cli-execution.js';
import { getCliAdapter } from '../cli/registry.js';
import { resolveAllowedTools } from '../cli/app-tools.js';
import { buildBotPrompt } from '../core/bot-registry.js';
import type { AppRuntime } from './runtime.js';
import type { ScheduledTask } from '../core/schedule.js';
import { markSessionIdle } from './session-view.js';
import { buildMarkdownCard } from '../im/card.js';

export async function runScheduledTaskDirectly(options: {
  runtime: AppRuntime;
  task: ScheduledTask;
  scheduledFor: string;
  defaultProductDeliveryMode: 'local' | 'lark-doc';
}): Promise<{ sessionId?: string }> {
  const { runtime, task, scheduledFor } = options;
  const target = runtime.teamRegistry.get(task.targetBotId);
  if (!target) {
    throw new Error(`定时任务目标成员未注册或未启用: ${task.targetBotId}`);
  }

  const messageAddress = {
    messageId: `scheduled-${task.id}`,
    chatId: task.chatId,
    threadId: `scheduled-${task.id}`,
    rootId: '',
  };
  const resolved = await runtime.sessions.resolve(
    messageAddress,
    target.defaultCliId,
    target.id,
    target.workspaceDir,
  );
  let { session } = resolved;
  if (resolved.isNew && session.status === 'creating') {
    session = await runtime.sessions.transition(session.id, 'idle');
  }
  if (session.status === 'active') {
    throw new Error('目标 bot 当前会话仍在执行');
  }
  await runtime.sessions.transition(session.id, 'active');

  const prompt = buildBotPrompt(
    target,
    [
      `这是一条由 Agent OS 发起的定时任务，计划触发时间：${scheduledFor}。`,
      task.prompt,
      '直接执行任务要求；如果任务要求把结果推送给你或其他用户，请自行完成推送。',
    ].join('\n\n'),
    runtime.teamRegistry.contextFor(target.id),
    options.defaultProductDeliveryMode,
  );
  const adapter = getCliAdapter(session.cliId);
  const allowedTools = resolveAllowedTools(target);
  const run = new AbortController();
  try {
    const result = await withCliSlot(feishuCliSlots(), `定时任务 ${task.id}`, run.signal, () => runCli({
      adapter,
      prompt,
      cwd: session.workspaceDir,
      sessionId: session.cliSessionId,
      signal: run.signal,
      allowedTools,
      env: {
        AGENT_OS_CHAT_ID: task.chatId,
        AGENT_OS_OWNER_OPEN_ID: task.creatorOpenId,
      },
      onEvent: (event) => {
        if (event.type === 'tool_start') {
          console.log(`[定时] ${task.id} 开始 ${event.label}${'detail' in event && event.detail ? ` ${event.detail}` : ''}`);
        }
      },
    }), () => console.log(`[定时] ${task.id} 等待 CLI 并发额度`));
    if (result.sessionId) {
      await runtime.sessions.setCliSessionId(session.id, result.sessionId);
    }
    if (result.stats?.contextWindowTokens) {
      runtime.contextWindows.set(session.id, result.stats.contextWindowTokens);
    }
    console.log(`[定时] ${task.id} 直接执行完成`);

    // 如果 AI 执行给出了结果回答（例如巡检总结），且未通过工具直接推送，则将结果卡片发送到群聊
    const answer = result.answer?.trim();
    if (answer) {
      const botRuntime = runtime.botRuntimes.get(target.id)
        ?? runtime.botRuntimes.get(runtime.teamRegistry.leaderBotId);
      if (botRuntime) {
        try {
          const card = buildMarkdownCard({
            title: `定时巡检完成报告 · ${task.id}`,
            subtitle: `执行成员：${target.id}${target.role ? `（${target.role}）` : ''} · 计划时间：${scheduledFor}`,
            markdown: answer,
            template: 'green',
          });
          await botRuntime.bot.sendCard(task.chatId, card);
        } catch (sendErr) {
          console.error(`[定时] 推送定时任务完成卡片失败:`, (sendErr as Error).message);
        }
      }
    }

    return { sessionId: result.sessionId };
  } finally {
    await markSessionIdle(runtime.sessions, session.id);
  }
}
