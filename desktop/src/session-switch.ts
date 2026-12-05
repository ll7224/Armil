/**
 * 本会话交接（纯函数）：交接菜单里每个 Agent 的说明、输入框圆形按钮的六种状态、时间线上的交接分隔文字。
 * 渲染与事件在 `ui/cockpit.ts`；这里不碰 DOM，便于单独测试。
 */
import type { CockpitAgent, SessionRound, SessionRoundHandoff, SessionState } from './cockpit.js';

/** 菜单里的一行：Agent 与它和这段对话的关系 */
export interface SwitchMenuEntry {
  agent: CockpitAgent;
  /** 「正在做 · 第 3–5 轮」「第 2 轮做过 · 会接回它原来的会话」「上次没参与」 */
  detail: string;
  /** 做过这段对话：交接时会接回它原来的原生会话 */
  resumesNative: boolean;
}

/** 某轮是谁回答的：本会话交接之前的旧记录没有登记，按会话当前的 Agent 算 */
export function roundAgentId(round: SessionRound, fallbackAgentId?: string): string | undefined {
  return round.agent?.id ?? fallbackAgentId;
}

/** 「第 3 轮」或「第 3–5 轮」 */
function roundRange(first: number, last: number): string {
  return first === last ? `第 ${first} 轮` : `第 ${first}–${last} 轮`;
}

/**
 * 交接菜单：当前 Agent 一行（不可选）+ 其他已接入的 Agent。
 * @param rounds 已加载的轮次（长会话只加载最近几页）
 * @param hasEarlier 还有更早的轮次没加载：没在已加载轮次里出现的 Agent 不能断言「没参与」
 */
export function switchMenu(rounds: readonly SessionRound[], agents: readonly CockpitAgent[], currentAgentId: string | undefined, hasEarlier = false): { current?: SwitchMenuEntry; others: SwitchMenuEntry[] } {
  const spoken = rounds.filter(round => round.state !== 'running' || round.steps.length || round.conclusion);
  const currentEntry = (() => {
    const agent = agents.find(candidate => candidate.id === currentAgentId);
    if (!agent) return undefined;
    // 当前 Agent 这一段：从它最近一次接手（交接分隔）算起，没有交接过就从第一轮算起
    let first: number | undefined;
    for (let i = spoken.length - 1; i >= 0; i--) {
      if (roundAgentId(spoken[i], currentAgentId) !== currentAgentId) break;
      first = spoken[i].number;
      if (spoken[i].handoff) break;
    }
    const last = spoken.at(-1)?.number;
    return { agent, resumesNative: false, detail: first !== undefined && last !== undefined ? `正在做 · ${roundRange(first, last)}` : '正在做' };
  })();
  const others = agents.filter(agent => agent.id !== currentAgentId).map(agent => {
    const own = spoken.filter(round => roundAgentId(round, currentAgentId) === agent.id);
    const last = own.at(-1)?.number;
    return last !== undefined
      ? { agent, resumesNative: true, detail: `第 ${last} 轮做过 · 会接回它原来的会话` }
      : { agent, resumesNative: false, detail: hasEarlier ? '最近几轮没参与' : '上次没参与' };
  });
  return { ...(currentEntry ? { current: currentEntry } : {}), others };
}

/** 圆形按钮的模式：没内容 / 可发送 / 打断 / 追加 / 准备交接 / 排队交接 */
export type ComposerButtonMode = 'idle' | 'send' | 'interrupt' | 'append' | 'switch' | 'switch-queued';
export interface ComposerButton {
  mode: ComposerButtonMode;
  /** 点击后要做的事：submit 走表单提交（发送 / 追加 / 交接），其余是普通按钮 */
  type: 'submit' | 'button';
  /** 悬停提示，写明动作与快捷键 */
  title: string;
  ariaLabel: string;
}

/**
 * 圆形按钮按状态换图标与动作；在跑且输入框有字时追加优先（④A），准备交接时交接优先；
 * 预备目标模式时禁止退回「打断」，空内容置灰提示填写目标描述，有内容直接发送设置目标。
 * @param target 已选好的交接目标（准备交接）的名字
 * @param queuedTarget 已登记、等这一轮结束的交接目标的名字
 */
export function composerButton(input: { state: SessionState; hasContent: boolean; canInterrupt: boolean; target?: string; queuedTarget?: string; goalArmed?: boolean }): ComposerButton {
  if (input.queuedTarget) return { mode: 'switch-queued', type: 'button', title: `这一轮结束后交给 ${input.queuedTarget} · 点击取消`, ariaLabel: `取消交给 ${input.queuedTarget}` };
  if (input.target) {
    const when = input.state === 'running' ? '，这一轮结束后交接' : '';
    return { mode: 'switch', type: 'submit', title: `交给 ${input.target}${when}（⌘↩）`, ariaLabel: `交给 ${input.target}` };
  }
  if (input.goalArmed) {
    if (input.hasContent) return { mode: 'send', type: 'submit', title: '设置目标（⌘↩）', ariaLabel: '设置目标' };
    return { mode: 'idle', type: 'submit', title: '填写目标描述后发送，开启目标模式', ariaLabel: '设置目标' };
  }
  if (input.state === 'running' && input.hasContent) return { mode: 'append', type: 'submit', title: '追加要求，它做完当前这一步后看到（⌘↩）', ariaLabel: '追加' };
  if (input.state === 'running' && input.canInterrupt) return { mode: 'interrupt', type: 'button', title: '打断这一轮', ariaLabel: '打断' };
  if (input.hasContent) return { mode: 'send', type: 'submit', title: '发送（⌘↩）', ariaLabel: '发送' };
  return { mode: 'idle', type: 'submit', title: '写点什么再发送', ariaLabel: '发送' };
}

/** 时间线上交接分隔的文字：「⇄ 交接 · Claude → Codex · 第 4 轮起 · 你补充：…」 */
export function handoffDividerText(handoff: SessionRoundHandoff, roundNumber: number, nameOf: (agentId: string) => string): string {
  if (handoff.fresh) {
    return ['↺ 带摘要新开会话', `${nameOf(handoff.toAgentId)} 换了干净的上下文`, `第 ${roundNumber} 轮起`, ...(handoff.note ? [`你补充：${handoff.note}`] : [])].join(' · ');
  }
  return [
    '⇄ 交接',
    `${handoff.fromAgentId ? nameOf(handoff.fromAgentId) : '上一位'} → ${nameOf(handoff.toAgentId)}`,
    `第 ${roundNumber} 轮起`,
    ...(handoff.resumedNative ? ['接回它原来的会话'] : []),
    ...(handoff.note ? [`你补充：${handoff.note}`] : []),
  ].join(' · ');
}
