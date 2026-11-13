/**
 * 看执行中的 Agent 在做什么（偃师大厅 L6 的第一步：旁观）。
 *
 * 像 Claude、Codex 桌面端那样按时间排列：Agent 说的话、读写了哪些文件、跑了什么命令与成败、最后的结论。
 * 只读：运行中输入、工具审批、打断与接管随 PC-07（#148）提供，在那之前输入框停用并写明原因；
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
 * 旁观视图：蓝色横幅说明只能旁观与原因，步骤按时间排列，底部是停用的输入框。
 * @param error 读取失败的原因
 */
export function watchSheet(workItemId: string, title: string, activity: StageActivity | undefined, error?: string): string {
  const who = activity?.agentId ? actorOf(activity.agentId) : 'Agent';
  const stage = activity ? STAGE_LABELS[activity.stageKey] ?? activity.stageKey : '';
  const steps = !activity ? `<p class="discussion-empty">${error ? `读取失败：${esc(error)}` : '正在读取…'}</p>`
    : !activity.steps.length ? `<p class="discussion-empty">${activity.running ? '刚开始执行，还没有输出。' : '这次尝试没有留下可读的输出。'}</p>`
    : `<ol class="watch-steps">${activity.steps.map(step => step.kind === 'tool'
        ? `<li class="watch-tool is-${step.status}"><span class="watch-mark">${STATUS_MARK[step.status]}</span><span class="watch-label">${esc(step.label)}</span>${step.detail ? `<code>${esc(step.detail)}</code>` : ''}</li>`
        : `<li class="watch-${step.kind}"><div class="prose">${esc(step.text)}</div></li>`).join('')}</ol>`;
  return `<article class="sheet talk watch" data-watch-sheet="${esc(workItemId)}">
    <p class="talk-banner">你在旁观 ${esc(who)}${stage ? ` 执行${esc(stage)}` : ''}${activity ? `（第 ${activity.attempt} 次${activity.running ? '，进行中' : '，已结束'}）` : ''}。<button type="button" class="link" data-talk-return="${esc(workItemId)}">交给总管</button><button type="button" class="link" data-talk-close="${esc(workItemId)}">回到任务详情</button></p>
    <header class="sheet-head"><h1 class="sheet-title">${esc(title)}</h1><p class="setup-note">按时间排列：它说的话、读写的文件、跑的命令与成败、最后的结论。${activity?.running ? '执行中每几秒刷新。' : ''}</p></header>
    <section class="discussion talk-body" aria-label="执行过程">${steps}
      <div class="discussion-compose"><textarea rows="2" disabled aria-label="给执行中的 Agent 的消息" placeholder="暂时只能旁观"></textarea>
        <p class="setup-note">${esc(activity?.takeover.reason ?? '')}</p></div>
    </section>
  </article>`;
}
