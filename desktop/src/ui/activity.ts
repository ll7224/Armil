/**
 * 看执行中的 Agent 在做什么（偃师大厅 L6 的第一步：旁观）。
 *
 * 像 Claude、Codex 桌面端那样按时间排列：Agent 说的话、读写了哪些文件、跑了什么命令与成败、最后的结论。
 * 运行中输入（PC-07 第一片）：核心打开 worker.liveInput 且本机 Docker 执行 Claude Code 时，可以补充一条消息，
 * 它做完当前这一步后看到；其余情况输入框停用并写明原因。工具审批、打断与接管 / 交还随 PC-07 后续提供，
 * 需要改变方向时给任务追加执行要求，或交给总管。
 */
import { STAGE_LABELS } from '../board.js';
import { actorOf } from '../timeline.js';
import type { BoardItem, StageActivity, StageTask } from '../types.js';
import { esc } from './dom.js';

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
 * 旁观视图的过程区：步骤按时间排列，下面是你在执行中补充的消息与是否已送达。
 * 单独导出：执行中每几秒刷新时只换这一块，不冲掉输入框里正在写的内容。
 */
export function watchLogHtml(activity: StageActivity | undefined, error?: string): string {
  const steps = !activity ? `<p class="discussion-empty">${error ? `读取失败：${esc(error)}` : '正在读取…'}</p>`
    : !activity.steps.length ? `<p class="discussion-empty">${activity.running ? '刚开始执行，还没有输出。' : '这次尝试没有留下可读的输出。'}</p>`
    : `<ol class="watch-steps">${activity.steps.map(step => step.kind === 'tool'
        ? `<li class="watch-tool is-${step.status}"><span class="watch-mark">${STATUS_MARK[step.status]}</span><span class="watch-label">${esc(step.label)}</span>${step.detail ? `<code>${esc(step.detail)}</code>` : ''}</li>`
        : `<li class="watch-${step.kind}"><div class="prose">${esc(step.text)}</div></li>`).join('')}</ol>`;
  const sent = activity?.input?.sent ?? [];
  return steps + (sent.length ? `<ol class="watch-sent" aria-label="你在执行中补充的">${sent.map(input => `<li class="watch-input"><span class="watch-mark">${input.delivered ? '已送达' : '等待送达'}</span><div class="prose">${esc(input.text)}</div></li>`).join('')}</ol>` : '');
}

/** 输入区的说明：能补充时说明何时生效，不能时写明原因 */
export function watchInputNote(activity: StageActivity | undefined): string {
  if (!activity) return '';
  if (activity.input?.available) return `${esc(activityWho(activity))} 做完当前这一步后会看到。${esc(activity.takeover.reason)}`;
  return esc(activity.input?.reason ?? activity.takeover.reason);
}

function activityWho(activity: StageActivity): string {
  return activity.agentId ? actorOf(activity.agentId) : 'Agent';
}

/**
 * 旁观视图：蓝色横幅说明你在旁观谁，步骤按时间排列，底部是补充消息的输入框（不能补充时停用并写明原因）。
 * @param error 读取失败的原因
 */
export function watchSheet(workItemId: string, title: string, activity: StageActivity | undefined, error?: string): string {
  const who = activity ? activityWho(activity) : 'Agent';
  const stage = activity ? STAGE_LABELS[activity.stageKey] ?? activity.stageKey : '';
  const open = Boolean(activity?.input?.available);
  return `<article class="sheet talk watch" data-watch-sheet="${esc(workItemId)}">
    <p class="talk-banner">你在旁观 ${esc(who)}${stage ? ` 执行${esc(stage)}` : ''}${activity ? `（第 ${activity.attempt} 次${activity.running ? '，进行中' : '，已结束'}）` : ''}。<button type="button" class="link" data-talk-return="${esc(workItemId)}">交给总管</button><button type="button" class="link" data-talk-close="${esc(workItemId)}">回到任务详情</button></p>
    <header class="sheet-head"><h1 class="sheet-title">${esc(title)}</h1><p class="setup-note">按时间排列：它说的话、读写的文件、跑的命令与成败、最后的结论。${activity?.running ? '执行中每几秒刷新。' : ''}</p></header>
    <section class="discussion talk-body" aria-label="执行过程">
      <div data-watch-log>${watchLogHtml(activity, error)}</div>
      <form class="discussion-compose" data-watch-input="${esc(activity?.stageId ?? '')}">
        <textarea name="input" rows="2" maxlength="8000" aria-label="给执行中的 Agent 的消息"${open ? '' : ' disabled'} placeholder="${open ? `补充给 ${esc(who)} 的话，例如「顺便补一条测试」` : '暂时只能旁观'}"></textarea>
        <div class="discussion-actions"><p class="discussion-error" role="alert" hidden></p><button type="submit" class="btn-ink"${open ? '' : ' disabled'}>发送</button></div>
        <p class="setup-note" data-watch-note>${watchInputNote(activity)}</p>
      </form>
    </section>
  </article>`;
}
