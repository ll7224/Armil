/**
 * 飞书卡片交互行为与回调事件分发处理器 (Card Action Handler)
 *
 * 核心功能：
 * 统一处理用户在飞书卡片上的所有按钮点击与表单提交动作：
 * 1. `abort_task`：中止运行中的任务（校验操作人是否为任务发起人）
 * 2. `resume_session` / `refresh_resume`：在 /resume 卡片中切换绑定历史 CLI 会话或刷新列表
 * 3. `clarification_select` / `clarification_submit`：需求澄清单选切换与答案提交，驱动下一轮任务执行
 * 4. `product_spec_approve`：用户点击确认产品方案，自动流转派发开发任务
 * 5. `approval_decision`：审批高危操作（批准 / 拒绝），驱动 CLI 恢复执行并通知结果
 */
import type { Bot, CardAction, CardActionResponse } from '../im/lark.js';
import {
  buildApprovalContinuingCard,
  buildApprovalDecidedCard,
  buildClarificationCard,
  buildClarificationContinuingCard,
  buildProductSpecApprovedCard,
  buildProductSpecExpiredCard,
  buildResumeCard,
} from '../im/card.js';
import type {
  BotConfig,
  ProductDeliveryMode,
} from '../core/bot-registry.js';
import { isClarificationOwner } from '../core/clarification.js';
import { isProductSpecOwner } from '../core/product-spec.js';
import { isApprovalOwner, type ApprovalFlow } from '../core/approval.js';
import { requestTaskAbort } from '../core/task-abort.js';
import { getCliAdapter } from '../cli/registry.js';
import { listNativeCliSessions } from '../cli/native-sessions.js';
import { continueClarificationFlow } from './clarification-runner.js';
import { continueApprovalFlow } from './approval-runner.js';
import type { CollaborationService } from './collaboration-service.js';
import type { AppRuntime } from './runtime.js';

/**
 * 调度审批决断后的 CLI 恢复执行流程
 */
export async function scheduleApprovalContinuation(options: {
  runtime: AppRuntime;
  config: BotConfig;
  flow: ApprovalFlow;
  bot: Bot;
}): Promise<void> {
  const { runtime, config, flow, bot } = options;
  const session = runtime.sessions.get(flow.sessionId);
  if (!session || session.status === 'closed') {
    throw new Error('对应的 CLI 会话已经失效。');
  }
  if (session.status === 'active') {
    throw new Error('当前会话仍在执行，请稍后重试。');
  }
  await runtime.sessions.transition(session.id, 'active');
  const run = new AbortController();
  runtime.activeRuns.set(session.id, {
    controller: run,
    ownerOpenId: flow.ownerOpenId,
  });
  queueMicrotask(() => {
    void continueApprovalFlow({
      runtime,
      bot,
      config,
      flow,
      run,
    }).catch((error) => {
      console.error('[审批] 继续执行失败:', (error as Error).message);
    });
  });
}

export function createCardActionHandler(options: {
  runtime: AppRuntime;
  config: BotConfig;
  collaborationService: CollaborationService;
  defaultProductDeliveryMode: ProductDeliveryMode;
}): (action: CardAction) => Promise<CardActionResponse | undefined> {
  const { runtime, config, collaborationService, defaultProductDeliveryMode } = options;
  return async (action) => {
    if (action.value.action === 'approve_product_spec') {
      const flowToken = typeof action.value.flowToken === 'string'
        ? action.value.flowToken
        : '';
      const flow = runtime.productSpecFlows.get(flowToken);
      if (!flow || flow.botId !== config.id || !action.messageId) {
        return { toast: { type: 'error', content: '这份产品方案已经失效。' } };
      }
      if (flow.status === 'expired') {
        return {
          toast: { type: 'warning', content: '这份产品方案已经失效。' },
          card: {
            type: 'raw',
            data: buildProductSpecExpiredCard(flow),
          },
        };
      }
      if (flow.status === 'approved') {
        return {
          toast: { type: 'info', content: '产品方案已经确认。' },
          card: {
            type: 'raw',
            data: buildProductSpecApprovedCard(flow),
          },
        };
      }
      if (!isProductSpecOwner(flow, action)) {
        return { toast: { type: 'warning', content: '只有任务发起人可以确认。' } };
      }
      const approved = runtime.productSpecFlows.approve(flowToken);
      if (!approved) {
        return { toast: { type: 'warning', content: '方案状态已经更新。' } };
      }
      const targetBotId = approved.collaboration?.reportToBotId ?? runtime.teamRegistry.leaderBotId;
      if (targetBotId) {
        const botRuntime = runtime.botRuntimes.get(config.id);
        if (!botRuntime) {
          return { toast: { type: 'error', content: '当前 Bot 尚未就绪。' } };
        }
        const collaboration = approved.collaboration;
        const productDescription = approved.request.deliveryMode === 'lark-doc'
          ? `文档 URL：${approved.request.documentUrl}`
          : `Spec：${approved.request.specPath}\nTickets：${approved.request.ticketsPath}`;
        try {
          await collaborationService.dispatch({
            senderConfig: config,
            senderBot: botRuntime.bot,
            replyToMessageId: action.messageId,
            targetBotId,
            taskId: collaboration?.taskId ?? approved.taskId,
            ownerOpenId: approved.ownerOpenId,
            ownerUnionId: approved.ownerUnionId,
            reportToBotId: targetBotId,
            objective: `产品方案已确认，必须派发开发实现：${approved.request.title}`,
            instruction: [
              `${config.role} 已经完成产品方案与实现任务拆解（Tickets），用户已确认通过。`,
              `方案标题：${approved.request.title}`,
              `方案摘要：${approved.request.summary}`,
              productDescription,
              `确认记录：${approved.approvedAt ?? new Date().toISOString()}`,
              '【核心指令·必须立即执行】：',
              '1. 本产品方案已获得用户最终确认，后续代码开发与验证环节必须执行。',
              '2. 你必须立即调用 dispatch_task 工具，将本方案及 Tickets 派发给开发工程师（targetBotId: "developer"）进行编码实现与验证。',
              '3. 严禁在本轮回复中仅做文字总结或宣称任务完成！未调用 dispatch_task 派发给 developer 属于严重流程违规。',
            ].join('\n\n'),
            expectedOutput: '必须立即调用 dispatch_task 工具将开发实现任务派发给 developer。',
            round: (collaboration?.round ?? 0) + 1,
            maxRounds: collaboration?.maxRounds ?? config.collaborationMaxRounds ?? 16,
            workspaceDir: runtime.sessions.get(approved.sessionId)?.workspaceDir
              ?? config.workspaceDir,
          });
        } catch (error) {
          return {
            toast: {
              type: 'error',
              content: `确认结果交回失败：${(error as Error).message}`,
            },
          };
        }
      }
      return {
        toast: { type: 'success', content: '产品方案已确认。' },
        card: {
          type: 'raw',
          data: buildProductSpecApprovedCard(approved),
        },
      };
    }

    if (action.value.action === 'answer_clarification') {
      const flowToken = typeof action.value.flowToken === 'string'
        ? action.value.flowToken
        : '';
      const questionId = typeof action.value.questionId === 'string'
        ? action.value.questionId
        : '';
      const flow = runtime.clarificationFlows.get(flowToken);
      if (!flow || flow.botId !== config.id || !action.messageId) {
        return { toast: { type: 'error', content: '这组澄清问题已经失效。' } };
      }
      if (!isClarificationOwner(flow, action)) {
        return { toast: { type: 'warning', content: '只有任务发起人可以回答。' } };
      }

      const question = flow.request.questions[flow.currentIndex];
      if (!question || question.id !== questionId) {
        return { toast: { type: 'warning', content: '问题已经更新，请按当前卡片作答。' } };
      }

      const decisionMode = action.value.decisionMode === 'current'
        || action.value.decisionMode === 'remaining'
        ? action.value.decisionMode
        : undefined;
      let answered;
      if (decisionMode) {
        answered = runtime.clarificationFlows.answerWithRecommendation(
          flowToken,
          decisionMode === 'remaining',
        );
      } else {
        const custom = action.value.custom === true;
        const optionId = typeof action.value.optionId === 'string'
          ? action.value.optionId
          : '';
        const selectedOption = question.options.find(
          (option) => option.id === optionId,
        );
        const customAnswer = typeof action.formValue.custom_answer === 'string'
          ? action.formValue.custom_answer.trim()
          : '';
        const answer = custom ? customAnswer : selectedOption?.label ?? '';
        if (!answer) {
          return {
            toast: {
              type: 'warning',
              content: custom ? '请先输入你的答案。' : '这个选项已经失效。',
            },
          };
        }
        answered = runtime.clarificationFlows.answer(
          flowToken,
          questionId,
          answer,
        );
      }
      if (!answered) {
        return { toast: { type: 'warning', content: '答案没有保存，请重试。' } };
      }
      if (!answered.complete) {
        return {
          toast: { type: 'success', content: '已记录，继续下一题。' },
          card: {
            type: 'raw',
            data: buildClarificationCard({ flow: answered.flow }),
          },
        };
      }

      const session = runtime.sessions.get(answered.flow.sessionId);
      const botRuntime = runtime.botRuntimes.get(config.id);
      if (!session || !botRuntime || session.status === 'closed') {
        return { toast: { type: 'error', content: '对应的 CLI 会话已经失效。' } };
      }
      if (session.status === 'active') {
        return { toast: { type: 'warning', content: '当前会话仍在执行，请稍后重试。' } };
      }

      try {
        await runtime.sessions.transition(session.id, 'active');
        const run = new AbortController();
        runtime.activeRuns.set(session.id, {
          controller: run,
          ownerOpenId: answered.flow.ownerOpenId,
        });
        runtime.clarificationFlows.delete(flowToken);
        queueMicrotask(() => {
          void continueClarificationFlow({
            runtime,
            bot: botRuntime.bot,
            config,
            flow: answered.flow,
            run,
            defaultDeliveryMode: defaultProductDeliveryMode,
          }).catch((error) => {
            console.error('[澄清] 继续执行失败:', (error as Error).message);
          });
        });
        return {
          toast: { type: 'success', content: '答案已收到。' },
          card: {
            type: 'raw',
            data: buildClarificationContinuingCard(answered.flow),
          },
        };
      } catch (error) {
        return { toast: { type: 'error', content: (error as Error).message } };
      }
    }

    if (action.value.action === 'decide_approval') {
      const flowToken = typeof action.value.flowToken === 'string'
        ? action.value.flowToken
        : '';
      const decision = action.value.decision === 'reject' ? 'reject' : 'approve';
      const flow = runtime.approvalFlows.get(flowToken);
      if (!flow || flow.botId !== config.id || !action.messageId) {
        return { toast: { type: 'error', content: '这份审批请求已经失效。' } };
      }
      if (flow.status !== 'pending') {
        return {
          toast: { type: 'info', content: '这份审批已经处理过。' },
          card: {
            type: 'raw',
            data: buildApprovalDecidedCard(flow),
          },
        };
      }
      if (new Date(flow.expiresAt).getTime() < Date.now()) {
        const expired = runtime.approvalFlows.expire(flowToken);
        const botRuntime = runtime.botRuntimes.get(config.id);
        if (expired && botRuntime) {
          try {
            await scheduleApprovalContinuation({
              runtime,
              config,
              flow: expired,
              bot: botRuntime.bot,
            });
          } catch (error) {
            console.error('[审批] 超时收束失败:', (error as Error).message);
          }
        }
        return {
          toast: { type: 'warning', content: '审批已超时，按拒绝处理。' },
          card: {
            type: 'raw',
            data: buildApprovalDecidedCard(expired ?? flow),
          },
        };
      }
      if (!action.operatorOpenId) {
        return { toast: { type: 'warning', content: '无法识别操作者，无法审批。' } };
      }
      if (!isApprovalOwner(flow, action)) {
        return { toast: { type: 'warning', content: '只有任务发起人可以进行此项审批。' } };
      }
      const resolved = runtime.approvalFlows.resolve(
        flowToken,
        decision === 'approve' ? 'approved' : 'rejected',
      );
      if (!resolved) {
        return { toast: { type: 'warning', content: '审批状态已经更新。' } };
      }
      const botRuntime = runtime.botRuntimes.get(config.id);
      if (!botRuntime) {
        return { toast: { type: 'error', content: '当前 Bot 尚未就绪。' } };
      }
      try {
        await scheduleApprovalContinuation({
          runtime,
          config,
          flow: resolved,
          bot: botRuntime.bot,
        });
        return {
          toast: {
            type: 'success',
            content: decision === 'approve' ? '已放行。' : '已拒绝。',
          },
          card: {
            type: 'raw',
            data: buildApprovalContinuingCard(resolved),
          },
        };
      } catch (error) {
        return { toast: { type: 'error', content: (error as Error).message } };
      }
    }

    if (action.value.action === 'resume_cli_session') {
      const agentSessionId = typeof action.value.agentSessionId === 'string'
        ? action.value.agentSessionId
        : '';
      const cliSessionId = typeof action.value.cliSessionId === 'string'
        ? action.value.cliSessionId
        : '';
      const session = runtime.sessions.get(agentSessionId);
      if (!session || session.botId !== config.id || !cliSessionId) {
        return { toast: { type: 'error', content: '这条会话记录已经失效。' } };
      }
      if (session.status === 'active') {
        return { toast: { type: 'warning', content: '当前任务结束后才能切换会话。' } };
      }
      if (session.status === 'closed') {
        return { toast: { type: 'warning', content: '当前话题的会话已经关闭。' } };
      }
      try {
        const cliAdapter = getCliAdapter(session.cliId);
        const nativeSessions = await listNativeCliSessions({
          adapter: cliAdapter,
          cwd: session.workspaceDir,
        });
        if (!nativeSessions.some((item) => item.id === cliSessionId)) {
          return {
            toast: { type: 'error', content: '这个 CLI 会话已经不在当前工作目录中。' },
          };
        }
        const updated = await runtime.sessions.setCliSessionId(
          session.id,
          cliSessionId,
        );
        return {
          toast: { type: 'success', content: '已切换到选中的历史会话。' },
          card: {
            type: 'raw',
            data: buildResumeCard({
              agentSessionId: updated.id,
              cliName: cliAdapter.displayName,
              currentCliSessionId: updated.cliSessionId,
              sessions: nativeSessions,
            }),
          },
        };
      } catch (error) {
        return { toast: { type: 'error', content: (error as Error).message } };
      }
    }

    if (action.value.action !== 'abort_task') return undefined;
    const sessionId = typeof action.value.sessionId === 'string'
      ? action.value.sessionId
      : '';
    const outcome = requestTaskAbort(
      runtime.activeRuns,
      sessionId,
      action.operatorOpenId,
    );
    if (outcome === 'not_found') {
      return { toast: { type: 'info', content: '任务已经结束，无需再次停止。' } };
    }
    if (outcome === 'forbidden') {
      return { toast: { type: 'warning', content: '只有任务发起人可以停止任务。' } };
    }
    if (outcome === 'already_stopping') {
      return { toast: { type: 'info', content: '正在停止任务，请稍候。' } };
    }
    return { toast: { type: 'success', content: '已发送停止指令。' } };
  };
}
