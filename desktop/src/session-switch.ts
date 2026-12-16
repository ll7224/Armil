/**
 * 本会话交接（纯函数）：交接面板的 Agent 列表与原生续接状态、Safe-Triangle 几何判定、
 * 输入框圆形按钮状态、交接摘要与时间线交接分隔文字。
 * 渲染与事件在 `ui/cockpit.ts`；这里不碰 DOM，便于单独测试。
 */
import type {
  CockpitAgent,
  SessionModelOption,
  SessionNativeAgentInfo,
  SessionRound,
  SessionRoundHandoff,
  SessionState,
} from './cockpit.js';
import { shortModelLabel } from './cockpit.js';

export type HandoffMode = 'inplace' | 'fork';

export interface ArmedHandoff {
  mode: HandoffMode;
  agentId: string;
  /** '__native__' = 沿用目标 Agent 上次原生会话模型；'default' = 使用/重置为 Agent 默认；其余为显式模型 ID */
  modelChoice: string;
  /** undefined = 跟随所选模型/原生会话自然默认；'default' = 显式重置为默认档；其余为显式档位 */
  effortChoice?: string;
  /** 仅 fork 模式使用：锁定的来源 attempt / round */
  attempt?: number;
  round?: number;
}

/** 菜单里的一行：Agent 与它和这段对话的关系 */
export interface SwitchMenuEntry {
  agent: CockpitAgent;
  /** 「正在做 · 第 3–5 轮」「第 2 轮做过 · 会接回它原来的会话」「上次没参与」 */
  detail: string;
  /** 做过这段对话：交接时会接回它原来的原生会话 */
  resumesNative: boolean;
  /** 服务端校验过可接回的原生会话元信息（最近轮次、上次模型与思考强度） */
  native?: SessionNativeAgentInfo;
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
 * @param nativeAgents 服务端校验过可接回的原生会话索引（提供时以此为权威判断）
 */
export function switchMenu(
  rounds: readonly SessionRound[],
  agents: readonly CockpitAgent[],
  currentAgentId: string | undefined,
  hasEarlier = false,
  nativeAgents?: Record<string, SessionNativeAgentInfo>,
): { current?: SwitchMenuEntry; others: SwitchMenuEntry[] } {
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
    const native = nativeAgents?.[agent.id];
    const resumesNative = nativeAgents !== undefined ? Boolean(native) : last !== undefined;
    const lastRound = native?.lastRound ?? last;
    return resumesNative
      ? {
          agent,
          resumesNative: true,
          ...(native ? { native } : {}),
          detail: lastRound !== undefined ? `第 ${lastRound} 轮做过 · 会接回它原来的会话` : '会接回它原来的会话',
        }
      : { agent, resumesNative: false, detail: hasEarlier ? '最近几轮没参与' : '上次没参与' };
  });
  return { ...(currentEntry ? { current: currentEntry } : {}), others };
}

/** 2D 点是否落在 Safe-Triangle 内（鼠标从左栏斜移向右侧模型目录时防误切 Agent） */
export function pointInSafeTriangle(
  p: { x: number; y: number },
  a: { x: number; y: number },
  b: { x: number; y: number },
  c: { x: number; y: number },
): boolean {
  const sign = (p1: { x: number; y: number }, p2: { x: number; y: number }, p3: { x: number; y: number }) =>
    (p1.x - p3.x) * (p2.y - p3.y) - (p2.x - p3.x) * (p1.y - p3.y);
  const d1 = sign(p, a, b);
  const d2 = sign(p, b, c);
  const d3 = sign(p, c, a);
  const hasNeg = d1 < 0 || d2 < 0 || d3 < 0;
  const hasPos = d1 > 0 || d2 > 0 || d3 > 0;
  return !(hasNeg && hasPos);
}

/** 将界面选择状态转换为后端 `/switch` 或 `/handoff` 请求中的 `model` / `effort` 字段。 */
export function resolveHandoffPayloadModelEffort(input: {
  mode: HandoffMode;
  resumesNative: boolean;
  modelChoice: string;
  effortChoice?: string;
}): { model?: string; effort?: string } {
  const isNativeInplace = input.mode === 'inplace' && input.resumesNative;
  const model = input.modelChoice === '__native__'
    ? undefined
    : input.modelChoice === 'default'
      ? (isNativeInplace ? 'default' : undefined)
      : input.modelChoice.trim() || undefined;
  const cleanEffort = input.effortChoice?.trim().toLowerCase();
  const effort = !cleanEffort
    ? undefined
    : cleanEffort === 'default'
      ? (isNativeInplace ? 'default' : undefined)
      : cleanEffort;
  return { ...(model ? { model } : {}), ...(effort ? { effort } : {}) };
}

/** 生成用于确认条 / 输入框占位符的模型与强度短标签（如 `GPT-5.4 · xhigh`、`沿用上次 · Opus 4.6`）。 */
export function formatHandoffSelectionSpec(input: {
  options: readonly SessionModelOption[];
  modelChoice: string;
  effortChoice?: string;
  native?: SessionNativeAgentInfo;
  agentDefaultModel?: string;
}): string {
  const { options, modelChoice, effortChoice, native, agentDefaultModel } = input;
  const parts: string[] = [];
  if (modelChoice === '__native__') {
    const label = native?.model ? shortModelLabel(options, native.model, native.model) : (agentDefaultModel ? shortModelLabel(options, 'default', agentDefaultModel) : '原会话');
    parts.push(label === '原会话' ? '沿用上次' : `沿用上次 · ${label}`);
    const eff = effortChoice && effortChoice !== 'default' ? effortChoice : (effortChoice === 'default' ? '默认强度' : native?.effort);
    if (eff && eff !== 'default') parts.push(eff);
  } else if (modelChoice === 'default') {
    const defaultLabel = shortModelLabel(options, 'default', agentDefaultModel);
    parts.push(defaultLabel && defaultLabel !== '默认' ? `默认 (${defaultLabel})` : '默认');
    if (effortChoice && effortChoice !== 'default') parts.push(effortChoice);
  } else {
    parts.push(shortModelLabel(options, modelChoice, modelChoice));
    if (effortChoice && effortChoice !== 'default') parts.push(effortChoice);
  }
  return parts.join(' · ');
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
export function composerButton(input: { state: SessionState; hasContent: boolean; canInterrupt: boolean; target?: string; fork?: boolean; queuedTarget?: string; goalArmed?: boolean }): ComposerButton {
  if (input.queuedTarget) return { mode: 'switch-queued', type: 'button', title: `这一轮结束后交给 ${input.queuedTarget} · 点击取消`, ariaLabel: `取消交给 ${input.queuedTarget}` };
  if (input.target) {
    if (input.fork) {
      return { mode: 'switch', type: 'submit', title: `另开会话交给 ${input.target}（↩ 发送 · ⇧↩ 换行）`, ariaLabel: `另开会话交给 ${input.target}` };
    }
    const when = input.state === 'running' ? '，这一轮结束后交接' : '';
    return { mode: 'switch', type: 'submit', title: `交给 ${input.target}${when}（↩ 发送 · ⇧↩ 换行）`, ariaLabel: `交给 ${input.target}` };
  }
  if (input.goalArmed) {
    if (input.hasContent) return { mode: 'send', type: 'submit', title: '设置目标（↩ 发送 · ⇧↩ 换行）', ariaLabel: '设置目标' };
    return { mode: 'idle', type: 'submit', title: '填写目标描述后发送，开启目标模式', ariaLabel: '设置目标' };
  }
  if (input.state === 'running' && input.hasContent) return { mode: 'append', type: 'submit', title: '加入上方引导队列（↩ 排队 · ⌥↩ 立即引导 · ⇧↩ 换行）', ariaLabel: '加入队列' };
  if (input.state === 'running' && input.canInterrupt) return { mode: 'interrupt', type: 'button', title: '打断这一轮', ariaLabel: '打断' };
  if (input.hasContent) return { mode: 'send', type: 'submit', title: '发送（↩ 发送 · ⇧↩ 换行）', ariaLabel: '发送' };
  return { mode: 'idle', type: 'submit', title: '写点什么再发送', ariaLabel: '发送' };
}

/** 时间线上交接分隔的文字：「⇄ 交接 · Claude → Codex (gpt-5.4 · xhigh) · 第 4 轮起 · 你补充：…」 */
export function handoffDividerText(handoff: SessionRoundHandoff, roundNumber: number, nameOf: (agentId: string) => string): string {
  const targetModelParts = [handoff.model && handoff.model !== 'default' ? handoff.model : undefined, handoff.effort && handoff.effort !== 'default' ? handoff.effort : undefined].filter((v): v is string => Boolean(v));
  const targetSuffix = targetModelParts.length ? ` (${targetModelParts.join(' · ')})` : '';
  if (handoff.fresh) {
    return ['↺ 带摘要新开会话', `${nameOf(handoff.toAgentId)}${targetSuffix} 换了干净的上下文`, `第 ${roundNumber} 轮起`, ...(handoff.note ? [`你补充：${handoff.note}`] : [])].join(' · ');
  }
  return [
    '⇄ 交接',
    `${handoff.fromAgentId ? nameOf(handoff.fromAgentId) : '上一位'} → ${nameOf(handoff.toAgentId)}${targetSuffix}`,
    `第 ${roundNumber} 轮起`,
    ...(handoff.resumedNative ? ['接回它原来的会话'] : []),
    ...(handoff.note ? [`你补充：${handoff.note}`] : []),
  ].join(' · ');
}
