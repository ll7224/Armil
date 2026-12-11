/**
 * 驾驶舱输入框统一「＋」添加与模式菜单纯渲染模块：
 * - 将「图片与文件」与「目标模式」收束至左端圆形「＋」触发器与与输入框等宽的浮层菜单；
 * - 未开启目标时底栏零占位；开启后在底栏左侧末尾按需渲染无框轻态「│ ◎ 目标 ×」胶囊；
 * - 复用于「新建会话」与「进行中会话」两个输入框，严格遵循 DESIGN.md 4px 栅格与 90/10 中性克制体系。
 */
import { goalStatusLabel, type SessionGoalStatus } from '../cockpit.js';
import { esc } from './dom.js';
import { COMPOSER_ADD_ICONS, GOAL_ICONS } from './icons.js';

export type ComposerAddScope = 'new' | 'session';

export interface ComposerAddControlState {
  scope: ComposerAddScope;
  open: boolean;
  disabled: boolean;
  /** 草稿是否已开启目标模式（新建为 newGoalMode || 行首 /goal；会话为预备态 || 行首 /goal） */
  goalArmed: boolean;
  /** 进行中会话已存在未结束的目标（存在时点击菜单项改为展开上方 Goal Dock Bar） */
  existingGoal?: {
    status: SessionGoalStatus;
    objective: string;
  };
  /** 仅进行中会话：如准备交接时禁用目标入口并给出简短原因 */
  goalDisabledReason?: string;
  /** 当前引擎是否支持原生/标记目标模式（false 时按能力隐藏，不留灰置占位） */
  goalSupported?: boolean;
}

export interface ComposerGoalActiveChipState {
  scope: ComposerAddScope;
  active: boolean;
  disabled: boolean;
}

function firstLinePreview(text: string): string {
  return text.replace(/\r\n/g, '\n').split('\n').map(part => part.trim()).find(Boolean) ?? text.trim();
}

export function composerAddControlHtml(state: ComposerAddControlState): string {
  const { scope, open, disabled, goalArmed, existingGoal, goalDisabledReason, goalSupported = true } = state;
  const effectiveOpen = open && !disabled;
  const popoverId = `composer-add-popover-${scope}`;
  const disabledAttr = disabled ? ' disabled' : '';

  let goalItemHtml = '';
  if (goalSupported || existingGoal) {
    if (goalDisabledReason) {
      goalItemHtml = `<button type="button" class="composer-add-item is-disabled" role="menuitem" data-composer-add-goal="${scope}" data-goal-action="disabled" data-composer-add-disabled="true" tabindex="-1" disabled><span class="composer-add-item-icon" aria-hidden="true">${GOAL_ICONS.goalSmall}</span><span class="composer-add-item-body"><span class="composer-add-item-title">目标</span><span class="composer-add-item-desc">${esc(goalDisabledReason)}</span></span></button>`;
    } else if (existingGoal) {
      const statusText = goalStatusLabel(existingGoal.status);
      const preview = firstLinePreview(existingGoal.objective);
      goalItemHtml = `<button type="button" class="composer-add-item is-selected" role="menuitem" data-composer-add-goal="${scope}" data-goal-action="inspect" tabindex="-1"${disabledAttr}><span class="composer-add-item-icon" aria-hidden="true">${GOAL_ICONS.goalSmall}</span><span class="composer-add-item-body"><span class="composer-add-item-title">目标</span><span class="composer-add-item-desc">${esc(preview)}</span></span><span class="composer-add-item-status">${esc(statusText)} · 展开查看</span></button>`;
    } else {
      goalItemHtml = `<button type="button" class="composer-add-item${goalArmed ? ' is-selected' : ''}" role="menuitemcheckbox" aria-checked="${goalArmed ? 'true' : 'false'}" data-composer-add-goal="${scope}" data-goal-action="toggle" tabindex="-1"${disabledAttr}><span class="composer-add-item-icon" aria-hidden="true">${GOAL_ICONS.goalSmall}</span><span class="composer-add-item-body"><span class="composer-add-item-title">目标</span><span class="composer-add-item-desc">设置要持续追求的目标</span></span>${goalArmed ? `<span class="composer-add-item-check" aria-hidden="true">${COMPOSER_ADD_ICONS.check}</span>` : ''}</button>`;
    }
  }

  return `<button type="button" class="cockpit-ghost-btn composer-add-trigger${effectiveOpen ? ' is-open' : ''}${disabled ? ' is-disabled' : ''}" data-composer-add-toggle="${scope}" aria-label="添加图片、文件或模式" aria-haspopup="menu" aria-expanded="${effectiveOpen ? 'true' : 'false'}" aria-controls="${popoverId}" title="添加图片、文件或开启目标模式"${disabledAttr}>${COMPOSER_ADD_ICONS.plus}</button><div id="${popoverId}" class="composer-add-popover" data-composer-add-popover="${scope}" role="menu" aria-label="添加与模式"${effectiveOpen ? '' : ' hidden'}><div class="composer-add-section">添加</div><div class="composer-add-list"><button type="button" class="composer-add-item" role="menuitem" data-attach data-composer-add-attach="${scope}" tabindex="-1"${disabledAttr}><span class="composer-add-item-icon" aria-hidden="true">${COMPOSER_ADD_ICONS.paperclip}</span><span class="composer-add-item-body"><span class="composer-add-item-title">图片与文件</span><span class="composer-add-item-desc composer-add-item-tail">支持粘贴截图或拖入</span></span></button>${goalItemHtml}</div></div>`;
}

export function composerGoalActiveChipHtml(state: ComposerGoalActiveChipState): string {
  if (!state.active) return '';
  return `<span class="composer-goal-active" data-composer-goal-active="${state.scope}"><span class="composer-goal-sep" aria-hidden="true"></span><button type="button" class="composer-goal-chip" data-composer-goal-clear="${state.scope}" aria-label="关闭目标模式" title="目标模式已开启（点击关闭）"${state.disabled ? ' disabled' : ''}><span class="composer-goal-chip-icon" aria-hidden="true">${GOAL_ICONS.goalSmall}</span><span class="composer-goal-chip-label">目标</span><span class="composer-goal-chip-close" aria-hidden="true">${COMPOSER_ADD_ICONS.closeTiny}</span></button></span>`;
}
