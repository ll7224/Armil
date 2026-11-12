/**
 * 与产品经理的多轮对话（项目对话，以及任务的「直接和它对话」）。
 * 直接对话（talk）像 Claude、Codex 桌面端：读了哪些文件、搜了什么按时间展开在回复里，正在回复时可以打断这一步。
 */
import { replyState, toolSummary } from '../discussion.js';
import type { Conversation, DiscussionMessage, ProjectDiscussionMessage } from '../types.js';
import { clock, esc } from './dom.js';

function entry(message: DiscussionMessage | ProjectDiscussionMessage, talk = false): string {
  const who = message.role === 'admin' ? '你' : `产品经理${message.agentId ? `（${message.agentId}）` : ''}`;
  const reads = (message.toolCalls ?? []).filter(call => ['list_files','read_file','search_code'].includes(call.name));
  const tools = !reads.length ? ''
    : talk ? `<ol class="msg-steps">${reads.map(call => `<li class="mono">${esc(toolSummary(call))}</li>`).join('')}</ol>`
    : `<details class="msg-tools"><summary>查看了 ${reads.length} 处代码</summary><ul>${reads.map(call => `<li class="mono">${esc(toolSummary(call))}</li>`).join('')}</ul></details>`;
  const plan = 'artifactId' in message && message.artifactId ? '<p class="msg-plan">提交了一版方案，等你在「等你处理」里审核。</p>' : '';
  const status = message.replyStatus === 'pending' ? `<p class="msg-status" aria-live="polite">产品经理正在回复…${talk ? ' <button type="button" class="btn-line" data-discussion-interrupt>打断这一步</button>' : ''}</p>`
    : message.replyStatus === 'failed' ? `<p class="msg-status is-failed">回复失败：${esc(message.replyError ?? '未知原因')}</p>` : '';
  return `<li class="msg msg-${message.role}" data-seq="${message.seq}">
    <div class="msg-meta"><span>${esc(who)}</span><span class="mono">${esc(clock(message.createdAt))}</span></div>
    ${talk ? `${tools}<div class="prose">${esc(message.body)}</div>` : `<div class="prose">${esc(message.body)}</div>${'inspectionCommit' in message && message.inspectionCommit ? `<p class="setup-note">巡检提交 <span class="mono">${esc(message.inspectionCommit)}</span></p>` : ''}${tools}`}${plan}${status}
  </li>`;
}

/**
 * 消息列表与回复状态；实时更新时只重画这一块，不碰输入框。
 * @param talk 任务的「直接和它对话」：工具调用按时间展开，正在回复时给出「打断这一步」
 */
export function discussionLog(discussion: Conversation | undefined, error?: string, project = false, talk = false): string {
  if (!discussion) return error ? `<p class="discussion-empty">读取讨论失败：${esc(error)}</p>` : '<p class="discussion-empty">正在读取讨论…</p>';
  const state = replyState(discussion.messages);
  const hint = discussion.canSubmitPlan ? '<p class="discussion-hint">产品阶段在等你回答；需求清楚后，产品经理会直接在讨论里给出方案。</p>' : '';
  const list = discussion.messages.length
    ? `<ol class="discussion-log">${discussion.messages.map(message => entry(message, talk)).join('')}</ol>`
    : `<p class="discussion-empty">${project ? '在这里讨论项目目标、查看现有实现，或梳理下一步工作。' : '还没有讨论。可以问产品经理这个任务的范围、现有实现或验收方式。'}</p>`;
  const retry = state.kind === 'failed' ? '<button type="button" class="btn-ghost" data-discussion-retry>重试回复</button>' : '';
  return `${hint}${list}${retry}${error?`<p class="discussion-error" role="alert">${esc(error)}</p>`:''}`;
}

/**
 * 任务的「直接和它对话」（大厅 L5）：抽屉加宽，顶部蓝色横幅说明你在直接和产品经理对话、总管只旁观；
 * 「交还总管」回到总管。与任务讨论共用接口与消息，重画机制与讨论区相同（data-discussion）。
 */
export function talkSheet(workItemId: string, title: string, discussion: Conversation | undefined, error?: string): string {
  const agent = [...discussion?.messages ?? []].reverse().find(message => message.role === 'agent' && message.agentId)?.agentId ?? '产品经理';
  const replying = discussion ? replyState(discussion.messages).kind === 'replying' : true;
  return `<article class="sheet talk">
    <p class="talk-banner">你在直接和 ${esc(agent)} 对话，总管只旁观。<button type="button" class="link" data-talk-return="${esc(workItemId)}">交还总管</button><button type="button" class="link" data-talk-close="${esc(workItemId)}">回到任务详情</button></p>
    <header class="sheet-head"><h1 class="sheet-title">${esc(title)}</h1><p class="setup-note">产品经理能只读地查看已提交的代码；需求清楚后会在对话里直接给出方案，方案仍在「等你处理」审核。</p></header>
    <section class="discussion talk-body" data-discussion="${esc(workItemId)}" aria-label="对话">
      <div class="discussion-body" data-discussion-log data-talk-log>${discussionLog(discussion, error, false, true)}</div>
      <form class="discussion-compose" data-discussion-form>
        <textarea name="discussion" aria-label="给产品经理的消息" rows="3" maxlength="8000" placeholder="回答问题、补充需求，或请产品经理出方案"></textarea>
        <div class="discussion-actions"><p class="discussion-error" role="alert" hidden></p><button type="submit" class="btn-ink"${replying ? ' disabled' : ''}>发送</button></div>
      </form>
    </section>
  </article>`;
}

/**
 * 任务详情里的入口：最近一条对话的摘要与「直接和它对话」。
 */
export function talkEntry(workItemId: string, discussion: Conversation | undefined): string {
  const last = discussion?.messages.at(-1);
  const preview = last ? `${last.role === 'admin' ? '你' : '产品经理'}：${last.body.replace(/\s+/g, ' ').slice(0, 80)}${last.body.length > 80 ? '…' : ''}` : '还没有对话。可以问产品经理这个任务的范围、现有实现或验收方式。';
  const state = discussion ? replyState(discussion.messages) : undefined;
  return `<section class="talk-entry" aria-label="直接和它对话"><p class="talk-preview">${esc(preview)}${state?.kind === 'replying' ? '<span class="setup-note">（正在回复）</span>' : ''}</p><button type="button" class="btn-line" data-talk="${esc(workItemId)}">直接和它对话</button></section>`;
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
