/** 任务详情里的讨论区：与产品经理的多轮对话。只是一张进程单上的批注栏，不另起视觉体系。 */
import { replyState, toolSummary } from '../discussion.js';
import type { Conversation, DiscussionMessage, ProjectDiscussionMessage } from '../types.js';
import { clock, esc } from './dom.js';

function entry(message: DiscussionMessage | ProjectDiscussionMessage): string {
  const who = message.role === 'admin' ? '你' : `产品经理${message.agentId ? `（${message.agentId}）` : ''}`;
  const reads = (message.toolCalls ?? []).filter(call => ['list_files','read_file','search_code'].includes(call.name));
  const tools = reads.length
    ? `<details class="msg-tools"><summary>查看了 ${reads.length} 处代码</summary><ul>${reads.map(call => `<li class="mono">${esc(toolSummary(call))}</li>`).join('')}</ul></details>`
    : '';
  const plan = 'artifactId' in message && message.artifactId ? '<p class="msg-plan">提交了一版方案，等你在「需要你处理」里审核。</p>' : '';
  const status = message.replyStatus === 'pending' ? '<p class="msg-status" aria-live="polite">产品经理正在回复…</p>'
    : message.replyStatus === 'failed' ? `<p class="msg-status is-failed">回复失败：${esc(message.replyError ?? '未知原因')}</p>` : '';
  return `<li class="msg msg-${message.role}" data-seq="${message.seq}">
    <div class="msg-meta"><span>${esc(who)}</span><span class="mono">${esc(clock(message.createdAt))}</span></div>
    <div class="prose">${esc(message.body)}</div>${'inspectionCommit' in message && message.inspectionCommit ? `<p class="setup-note">巡检提交 <span class="mono">${esc(message.inspectionCommit)}</span></p>` : ''}${tools}${plan}${status}
  </li>`;
}

/** 消息列表与回复状态；实时更新时只重画这一块，不碰输入框 */
export function discussionLog(discussion: Conversation | undefined, error?: string, project = false): string {
  if (!discussion) return error ? `<p class="discussion-empty">读取讨论失败：${esc(error)}</p>` : '<p class="discussion-empty">正在读取讨论…</p>';
  const state = replyState(discussion.messages);
  const hint = discussion.canSubmitPlan ? '<p class="discussion-hint">产品阶段在等你回答；需求清楚后，产品经理会直接在讨论里给出方案。</p>' : '';
  const list = discussion.messages.length
    ? `<ol class="discussion-log">${discussion.messages.map(entry).join('')}</ol>`
    : `<p class="discussion-empty">${project ? '在这里讨论项目目标、查看现有实现，或梳理下一步工作。' : '还没有讨论。可以问产品经理这个任务的范围、现有实现或验收方式。'}</p>`;
  const retry = state.kind === 'failed' ? '<button type="button" class="btn-ghost" data-discussion-retry>重试回复</button>' : '';
  return `${hint}${list}${retry}${error?`<p class="discussion-error" role="alert">${esc(error)}</p>`:''}`;
}

/** 讨论区整体：标题、消息与输入框 */
export function discussionSection(workItemId: string, discussion: Conversation | undefined, error?: string, project = false): string {
  const replying = discussion ? replyState(discussion.messages).kind === 'replying' : true;
  return `<section class="discussion" data-discussion="${esc(workItemId)}" aria-label="讨论">
    <h2 class="discussion-title">${project ? '项目总对话' : '讨论'}</h2>
    <div class="discussion-body" data-discussion-log>${discussionLog(discussion, error, project)}</div>
    <form class="discussion-compose" data-discussion-form>
      <textarea name="discussion" aria-label="给产品经理的消息" rows="3" maxlength="8000" placeholder="回答问题、补充需求，或请产品经理出方案"></textarea>
      <div class="discussion-actions"><p class="discussion-error" role="alert" hidden></p><button type="submit" class="btn-ink"${replying ? ' disabled' : ''}>发送</button></div>
    </form>
  </section>`;
}
