/**
 * 进程单 (Strip)：任务在界面上的基本形态。
 *
 * 一张进程单是固定字段格：左边呼号格（短编号 + 项目），中间标题与下一步，右边阶段刻度、负责 Agent 与时刻。
 * 纸色区分来源：手动发布为米黄，来自 Issue 为浅蓝。状态用「层」表达：
 * 待人处理的单子斜插凸出、呼号被红笔圈出；失败的贴一张红色勘误条；完成的盖「已放行」、整体退后。
 */
import { STAGE_LABELS, toCard } from '../board.js';
import type { Decision } from '../decisions.js';
import type { InboxEntry } from '../inbox.js';
import { actorOf } from '../timeline.js';
import type { BoardItem, StageTask } from '../types.js';
import { callsign, esc, since } from './dom.js';

/** 呼号上的红笔圈：手画感的椭圆，只在待人处理时出现 */
const GREASE_RING = '<svg class="ring" viewBox="0 0 64 28" preserveAspectRatio="none" aria-hidden="true"><path d="M8 15c0-7 13-11 26-11s24 4 24 10-12 11-27 11C17 25 5 21 6 13" /></svg>';

/** 阶段刻度：每个阶段一格，已完成实心、当前带缺口、待人处理标红 */
export function stageTicks(stages: StageTask[]): string {
  const ordered = [...stages].sort((a, b) => a.seq - b.seq);
  const current = ordered.find(stage => stage.status !== 'completed');
  return `<span class="ticks" role="img" aria-label="${esc(ordered.map(s => `${STAGE_LABELS[s.stageKey] ?? s.stageKey}：${tickState(s, current)}`).join('，'))}">${
    ordered.map(stage => `<i class="tick tick-${tickClass(stage, current)}"></i>`).join('')
  }</span>`;
}

function tickClass(stage: StageTask, current?: StageTask): string {
  if (stage.status === 'completed') return 'done';
  if (stage.status === 'failed') return 'failed';
  if (stage.status === 'needs_attention') return 'attention';
  if (stage === current) return 'current';
  return 'future';
}

function tickState(stage: StageTask, current?: StageTask): string {
  return { done: '完成', failed: '失败', attention: '等待处理', current: '进行中', future: '未开始' }[tickClass(stage, current)]!;
}

/** 进程单的状态修饰类 */
function stateClass(item: BoardItem): string {
  return { needs_attention: 'is-cocked', failed: 'is-errata', completed: 'is-cleared', running: 'is-live', pending: '' }[item.status];
}

/** 当前阶段的负责者 */
function ownerOf(item: BoardItem): string {
  const current = item.stages.find(stage => stage.status !== 'completed') ?? item.stages.at(-1);
  return current?.agentId ? actorOf(current.agentId) : '—';
}

/**
 * 任务进程单。
 * @param line 第二行文字；缺省为「下一步」
 */
export function taskStrip(item: BoardItem, projectName: string, options: { selected?: boolean; line?: string } = {}): string {
  const card = toCard(item);
  const paper = item.source ? 'paper-blue' : 'paper-buff';
  const second = options.line ?? (card.blocker && item.status !== 'running' ? card.blocker : card.next);
  return `<button type="button" class="strip ${paper} ${stateClass(item)}${options.selected ? ' is-selected' : ''}" data-task="${esc(item.id)}" data-flip="${esc(item.id)}">
    <span class="strip-call">
      <span class="call">${esc(callsign(item.id))}${item.status === 'needs_attention' ? GREASE_RING : ''}</span>
      <span class="proj">${esc(projectName)}</span>
    </span>
    <span class="strip-body">
      <span class="title">${esc(item.title)}</span>
      <span class="line">${esc(second)}</span>
    </span>
    <span class="strip-meta">
      ${stageTicks(item.stages)}
      <span class="who"><span class="agent">${esc(ownerOf(item))}</span><span class="ago">${esc(since(item.updatedAt))}</span></span>
    </span>
    ${item.status === 'failed' ? '<span class="errata">已失败</span>' : ''}
    ${item.status === 'completed' ? '<span class="stamp">已放行</span>' : ''}
  </button>`;
}

/** 待我决定里的一条：与任务绑定的显示成该任务的进程单，第二行写要决定什么 */
export function inboxStrip(entry: InboxEntry, item: BoardItem | undefined, projectName: (id: string) => string, selectedKey?: string): string {
  if (entry.kind === 'blocked') {
    return taskStrip(entry.item, projectName(entry.item.projectId), { selected: selectedKey === `task:${entry.item.id}`, line: entry.reason });
  }
  const decision = entry.decision;
  if ('workItemId' in decision && item) {
    return taskStrip(item, projectName(item.projectId), { selected: selectedKey === `task:${item.id}`, line: `${decision.title} · 等了 ${since(decision.createdAt)}` });
  }
  return looseStrip(decision, projectName, selectedKey);
}

/** 与任务无关的条目：建议区候选、影子模式中的项目 */
function looseStrip(decision: Decision, projectName: (id: string) => string, selectedKey?: string): string {
  const key = `${decision.kind}:${decision.id}`;
  const project = 'projectId' in decision ? projectName(decision.projectId) : '';
  const call = decision.kind === 'candidate' ? `${decision.score}` : '影子';
  const title = decision.kind === 'candidate' ? decision.title.replace(/^建议区：/, '').replace(/（评分 .*?）$/, '') : decision.title;
  const body = 'body' in decision ? decision.body : '';
  const line = decision.kind === 'candidate' ? `评分 ${decision.score} · ${body.split('\n')[0]}` : body.split('\n')[1] ?? '';
  return `<button type="button" class="strip paper-blue${selectedKey === key ? ' is-selected' : ''}" data-decision="${esc(key)}" data-flip="${esc(key)}">
    <span class="strip-call">
      <span class="call">${esc(call)}</span>
      <span class="proj">${esc(project)}</span>
    </span>
    <span class="strip-body">
      <span class="title">${esc(title)}</span>
      <span class="line">${esc(line)}</span>
    </span>
    <span class="strip-meta"><span class="who"><span class="ago">${esc(since(decision.createdAt))}</span></span></span>
  </button>`;
}

/** 流转视图里的小进程单：只有呼号与标题 */
export function miniStrip(item: BoardItem, selected: boolean): string {
  const paper = item.source ? 'paper-blue' : 'paper-buff';
  return `<button type="button" class="mini ${paper} ${stateClass(item)}${selected ? ' is-selected' : ''}" data-task="${esc(item.id)}" data-flip="${esc(item.id)}">
    <span class="call">${esc(callsign(item.id))}${item.status === 'needs_attention' ? GREASE_RING : ''}</span>
    <span class="title">${esc(item.title)}</span>
  </button>`;
}
