/**
 * 看执行中的 Agent 在做什么（偃师大厅 L6）。
 *
 * 像 Claude、Codex 桌面端那样按时间排列：Agent 说的话、读写了哪些文件、跑了什么命令与成败、最后的结论。
 * 运行中输入（PC-07 第一片）：核心打开 worker.liveInput 且本机 Docker 执行 Claude Code 或 Codex 时，可以补充一条消息，
 * 它做完当前这一步后看到；其余情况输入框停用并写明原因。
 * 直接接管（PC-07 第二片）：同样的条件下可以接管，横幅变蓝「你在直接和 coder 对话，总管只旁观」，
 * 可以打断这一步、交还总管（先在界面里确认一次）。
 * 工具审批（PC-07 第三片）：接管期间白名单外的工具调用（Codex 为你开的那一轮里越过沙箱的操作）以红色卡片等你「允许这一次 / 拒绝」。
 * 接着会话（第五片）：执行受阻后可以「接着这次会话」，带着原来的上下文重新执行，开始即由你接管。
 */
import { STAGE_LABELS } from '../board.js';
import { actorOf } from '../timeline.js';
import type { BoardItem, StageActivity, StageApproval, StageTask } from '../types.js';
import { esc } from './dom.js';
import { questionCardHtml, type QuestionDraft } from './question-card.js';

/** 可以旁观的阶段：由 Agent（不是核心）执行过的最近一个；没有时 undefined */
export function watchableStage(stages: StageTask[]): StageTask | undefined {
  const ran = [...stages].sort((a, b) => a.seq - b.seq).filter(stage => stage.agentId && !stage.agentId.startsWith('core-') && stage.attempts > 0);
  return ran.find(stage => stage.status === 'claimed') ?? ran.at(-1);
}

/** 任务详情里的入口：「看 coder 在做什么（研发）」；没有可看的阶段时为空串 */
export function watchEntry(item: Pick<BoardItem, 'id' | 'stages'>): string {
  const stage = watchableStage(item.stages);
  if (!stage) return '';
  const who = actorOf(stage.agentId);
  const name = STAGE_LABELS[stage.stageKey] ?? stage.stageKey;
  return `<section class="talk-entry" aria-label="看它在做什么"><p class="talk-preview">${stage.status === 'claimed' ? `${esc(who)} 正在执行${esc(name)}（第 ${stage.attempts} 次）` : `${esc(who)} 最近一次执行了${esc(name)}（第 ${stage.attempts} 次）`}</p><button type="button" class="btn-line" data-watch="${esc(item.id)}">看它在做什么</button></section>`;
}

const STATUS_MARK: Record<'running' | 'ok' | 'failed', string> = { running: '进行中', ok: '完成', failed: '失败' };

/**
 * 旁观视图的过程区：步骤按时间排列，下面是你在执行中补充的消息与是否已送达，以及回答过的工具审批。
 * 单独导出：执行中每几秒刷新时只换这一块，不冲掉输入框里正在写的内容。
 */
export function watchLogHtml(activity: StageActivity | undefined, error?: string): string {
  const steps = !activity ? `<p class="discussion-empty">${error ? `读取失败：${esc(error)}` : '正在读取…'}</p>`
    : !activity.steps.length ? `<p class="discussion-empty">${activity.running ? '刚开始执行，还没有输出。' : '这次尝试没有留下可读的输出。'}</p>`
    : `<ol class="watch-steps">${activity.steps.map(step => step.kind === 'tool'
        ? `<li class="watch-tool is-${step.status}"><span class="watch-mark">${STATUS_MARK[step.status]}</span><span class="watch-label">${esc(step.label)}</span>${step.detail ? `<code>${esc(step.detail)}</code>` : ''}</li>`
        : step.kind === 'interrupted' ? '<li class="watch-tool"><span class="watch-mark">已打断</span><span class="watch-label">你打断了这一步</span></li>'
        : `<li class="watch-${step.kind}"><div class="prose">${esc(step.text)}</div></li>`).join('')}</ol>`;
  const sent = activity?.input?.sent ?? [];
  const decided = (activity?.approvals ?? []).filter(approval => approval.status !== 'pending');
  return steps + (sent.length ? `<ol class="watch-sent" aria-label="你在执行中补充的">${sent.map(input => `<li class="watch-input"><span class="watch-mark">${input.delivered ? '已送达' : '等待送达'}</span><div class="prose">${esc(input.text)}</div></li>`).join('')}</ol>` : '')
    + (decided.length ? `<ol class="watch-sent" aria-label="回答过的审批">${decided.map(approval => `<li class="watch-tool"><span class="watch-mark">${approvalVerdict(approval)}</span><span class="watch-label">${esc(approval.tool)}</span><code>${esc(approval.detail)}</code></li>`).join('')}</ol>` : '');
}

/** 回答过的审批怎么说：谁允许 / 拒绝；core 表示没人接管或交还时按白名单拒绝 */
function approvalVerdict(approval: StageApproval): string {
  if (approval.status === 'cancelled') return '已作废';
  if (approval.by === 'core') return '按白名单拒绝';
  return approval.status === 'allowed' ? (approval.scope === 'turn' ? '你允许了本轮' : '你允许了这一次') : '你拒绝了';
}

/**
 * 等你批准的工具调用（PC-07 第三片）：只在你接管时出现，是这个视图里唯一的红色。
 * 允许只放行这一次，网络与凭证仍在容器与核心代理的边界之内。单独导出：刷新时只换这一块。
 * Codex 的结构化提问（requestUserInput）按表单作答（与驾驶舱共用 question-card.ts），不用审批的红色。
 * @param drafts 重画前读出的提问草稿（请求 id → 题 id），保留正在填写的回答
 */
export function watchApprovalsHtml(activity: StageActivity | undefined, control: WatchControlState = {}, drafts: ReadonlyMap<string, ReadonlyMap<string, QuestionDraft>> = new Map()): string {
  if (!activity?.takeover.by) return '';
  const pending = (activity.approvals ?? []).filter(approval => approval.status === 'pending');
  const busy = control.busy ? ' disabled' : '';
  return pending.map(approval => approval.questions?.length
    ? questionCardHtml(approval, activityWho(activity), drafts.get(approval.id) ?? new Map(), {
        disabledAttr: busy,
        submitAttrs: `${watchAttempt(activity)} data-watch-approve="${esc(approval.id)}"`,
        skipAttrs: `${watchAttempt(activity)} data-watch-deny="${esc(approval.id)}"`,
      })
    : `<section class="watch-approval" aria-label="等你批准">
    <p class="watch-approval-title">${esc(activityWho(activity))} 想用 ${esc(approval.tool)}</p>
    <code>${esc(approval.detail)}</code>
    <div class="plate-actions"><button type="button" class="btn-grease" ${watchAttempt(activity)} data-watch-approve="${esc(approval.id)}"${busy}>${approval.scope === 'turn' ? '允许本轮权限' : '允许这一次'}</button><button type="button" class="btn-ghost" ${watchAttempt(activity)} data-watch-deny="${esc(approval.id)}"${busy}>拒绝</button></div>
    <p class="setup-note">它在等你决定。${approval.scope === 'turn' ? '权限有效至当前轮次结束。' : '此决定仅适用于当前请求。'}</p>
  </section>`).join('');
}

/** 输入区的说明：能补充时说明何时生效（接管前后不同），不能时写明原因 */
export function watchInputNote(activity: StageActivity | undefined): string {
  if (!activity) return '';
  if (activity.resume?.available) return `这次执行已经结束。「接着这次会话」会带着它的上下文重新执行，开始后由你直接接管，${esc(activityWho(activity))} 等你说第一句话。`;
  if (!activity.input?.available) return esc(activity.input?.reason ?? activity.takeover.reason ?? '');
  const who = esc(activityWho(activity));
  if (activity.takeover.by) return `${who} 做完当前这一步后会看到；要它马上停下当前这一步，用「打断这一步」。白名单外的工具会在上面等你批准。`;
  return `${who} 做完当前这一步后会看到。接管后还可以打断这一步、批准白名单外的工具，总管只旁观，直到你交还。`;
}

/** 输入框的提示文字：接管后是直接告诉它怎么做 */
export function watchPlaceholder(activity: StageActivity | undefined): string {
  if (!activity?.input?.available) return '暂时只能旁观';
  const who = activityWho(activity);
  return activity.takeover.by ? `直接告诉 ${who} 接下来怎么做` : `补充给 ${who} 的话，例如「顺便补一条测试」`;
}

function activityWho(activity: StageActivity): string {
  return activity.agentId ? actorOf(activity.agentId) : 'Agent';
}

const watchAttempt = (activity: StageActivity) => `data-stage-id="${esc(activity.stageId)}" data-attempt="${activity.attempt}"`;

/** 横幅上接管操作的界面状态：正在提交、等确认交还、上一次失败的原因 */
export interface WatchControlState {
  busy?: boolean;
  confirmHandback?: boolean;
  error?: string;
}

/**
 * 操作失败后重读到的执行（接管 / 打断 / 审批 / 交还 / 接着会话）：仍是原来那次就照旧显示原因；
 * 已换成另一次执行（核心以 409 拒绝过期的尝试号）时，把原因带到新的这次横幅上并说明为什么没生效，
 * 只带原因，不带「正在提交」「等确认交还」这类只属于旧那次的状态。
 * @param failed 失败时记下的界面状态（所属阶段与尝试号）
 * @param activity 重读到的执行；读取失败时为空，照旧保留原状态
 */
export function carryWatchFailure(failed: WatchControlState & { stageId: string; attempt: number }, activity: StageActivity | undefined): WatchControlState & { stageId: string; attempt: number } {
  if (!activity || !failed.error || (activity.stageId === failed.stageId && activity.attempt === failed.attempt)) return failed;
  const changed = activity.stageId === failed.stageId
    ? `执行尝试已变化：第 ${failed.attempt} 次已结束，现在是第 ${activity.attempt} 次，请重新操作`
    : `执行已换到${STAGE_LABELS[activity.stageKey] ?? activity.stageKey}第 ${activity.attempt} 次，请重新操作`;
  return { stageId: activity.stageId, attempt: activity.attempt, error: `${failed.error.replace(/[。.]$/, '')}。${changed}。` };
}

/**
 * 旁观视图顶部的横幅。没接管时说明你在旁观谁，能接管时给出「接管」；
 * 接管后是「你在直接和 coder 对话，总管只旁观」与「打断这一步」「交还总管」，交还先确认一次。
 * 单独导出：接管状态变化时只换横幅。
 */
export function watchBannerHtml(workItemId: string, activity: StageActivity | undefined, control: WatchControlState = {}): string {
  const who = activity ? activityWho(activity) : 'Agent';
  const stage = activity ? STAGE_LABELS[activity.stageKey] ?? activity.stageKey : '';
  const busy = control.busy ? ' disabled' : '';
  const back = `<button type="button" class="link" data-talk-close="${esc(workItemId)}">回到任务详情</button>`;
  const error = control.error ? `<span class="discussion-error" role="alert">${esc(control.error)}</span>` : '';
  if (activity?.takeover.by) {
    const handback = control.confirmHandback
      ? `<span class="slot-confirm" role="group" aria-label="确认交还">交还后它做完手上这一轮就结束这次执行，结论照常交给后续阶段。<button type="button" class="btn-ghost" ${watchAttempt(activity)} data-watch-handback-confirm${busy}>确认交还</button><button type="button" class="btn-ghost" data-watch-handback-cancel${busy}>取消</button></span>`
      : `<button type="button" class="link" data-watch-handback${busy}>交还总管</button>`;
    const resumed = activity.resumedFrom ? `（接着第 ${activity.resumedFrom} 次的会话）` : '';
    return `<p class="talk-banner" data-watch-banner>你在直接和 ${esc(who)} 对话${resumed}，总管只旁观。${activity.running ? `<button type="button" class="link" ${watchAttempt(activity)} data-watch-interrupt${busy}>打断这一步</button>` : ''}${handback}${back}${error}</p>`;
  }
  const takeover = activity?.takeover.available ? `<button type="button" class="link" ${watchAttempt(activity)} data-watch-takeover${busy}>接管</button>` : '';
  // 接着会话（PC-07 第五片）：受阻时带着这次的上下文重新执行，开始后由你直接接管
  const resume = activity?.resume?.available ? `<button type="button" class="link" data-watch-resume${busy}>接着这次会话</button>` : '';
  return `<p class="talk-banner" data-watch-banner>你在旁观 ${esc(who)}${stage ? ` 执行${esc(stage)}` : ''}${activity ? `（第 ${activity.attempt} 次${activity.running ? '，进行中' : '，已结束'}）` : ''}。${takeover}${resume}<button type="button" class="link" data-talk-return="${esc(workItemId)}">交给总管</button>${back}${error}</p>`;
}

/**
 * 旁观视图：横幅说明你在旁观谁（或正在直接对话），步骤按时间排列，底部是补充消息的输入框（不能补充时停用并写明原因）。
 * @param error 读取失败的原因
 * @param control 横幅上接管操作的界面状态
 */
export function watchSheet(workItemId: string, title: string, activity: StageActivity | undefined, error?: string, control: WatchControlState = {}): string {
  const open = Boolean(activity?.input?.available);
  return `<article class="sheet talk watch" data-watch-sheet="${esc(workItemId)}">
    ${watchBannerHtml(workItemId, activity, control)}
    <header class="sheet-head"><h1 class="sheet-title">${esc(title)}</h1><p class="setup-note">按时间排列：它说的话、读写的文件、跑的命令与成败、最后的结论。${activity?.running ? '执行中每几秒刷新。' : ''}</p></header>
    <section class="discussion talk-body" aria-label="执行过程">
      <div data-watch-log>${watchLogHtml(activity, error)}</div>
      <div data-watch-approvals>${watchApprovalsHtml(activity, control)}</div>
      <form class="discussion-compose" data-watch-input="${esc(activity?.stageId ?? '')}">
        <textarea name="input" rows="2" maxlength="8000" aria-label="给执行中的 Agent 的消息"${open ? '' : ' disabled'} placeholder="${esc(watchPlaceholder(activity))}"></textarea>
        <div class="discussion-actions"><p class="discussion-error" role="alert" hidden></p><button type="submit" class="btn-ink"${open ? '' : ' disabled'}>发送</button></div>
        <p class="setup-note" data-watch-note>${watchInputNote(activity)}</p>
      </form>
    </section>
  </article>`;
}
