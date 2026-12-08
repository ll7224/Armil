/**
 * 驾驶舱目标模式停靠条（Goal Dock Bar）：
 * - 参照 Codex 桌面端形态，紧贴在 `.cockpit-composer` 上方、左右内缩 14px、顶角圆角与输入框上沿自然咬合；
 * - 未设置目标时返回空字符串，完全零占位；
 * - 严格遵循 DESIGN.md：90/10 中性灰 + 克制单一强调色，Geist / Geist Mono，4px 栅格，无渐变/霓虹/嵌套盒，无 window.confirm。
 */
import {
  engineLabel,
  formatGoalElapsed,
  formatGoalTokenProgress,
  goalStatusLabel,
  type SessionGoalState,
  type SessionGoalStatus,
} from '../cockpit.js';
import type { UnifiedPermissionMode } from '../types.js';
import { esc } from './dom.js';
import { GOAL_ICONS } from './icons.js';

export interface GoalEditDraft {
  objective: string;
  tokenBudget: string;
}

export interface GoalBarViewState {
  goal?: SessionGoalState;
  engine: string;
  permissionMode: UnifiedPermissionMode;
  expanded: boolean;
  editing?: GoalEditDraft;
  budgetDraft?: string;
  confirmAgyClear?: boolean;
  busy?: boolean;
  disabled?: boolean;
  /** 会话阶段是否在线可暂停目标（默认 true；离线/休眠/中断时禁用暂停按钮） */
  canPause?: boolean;
  notice?: { message: string; error?: boolean };
  nowMs?: number;
}

export function formatBudgetForInput(tokens?: number | null): string {
  if (typeof tokens !== 'number' || !Number.isFinite(tokens) || tokens <= 0) return '';
  if (tokens % 1_000_000 === 0) return `${tokens / 1_000_000}m`;
  if (tokens % 1_000 === 0) return `${tokens / 1_000}k`;
  return String(Math.round(tokens));
}

export function suggestRaisedBudget(goal: Pick<SessionGoalState, 'tokenBudget' | 'tokensUsed'>): string {
  const base = Math.max(goal.tokenBudget ?? 0, goal.tokensUsed ?? 0);
  if (base <= 0) return '200k';
  const doubled = Math.ceil((base * 2) / 50_000) * 50_000;
  return formatBudgetForInput(Math.min(doubled, 100_000_000));
}

function goalToneClass(status: SessionGoalStatus): string {
  if (status === 'active') return 'is-active';
  if (status === 'paused') return 'is-paused';
  if (status === 'complete') return 'is-complete';
  if (status === 'cancelling') return 'is-cancelling';
  return 'is-attention';
}

function stateSyncLabel(stateSync: SessionGoalState['capabilities']['stateSync']): string {
  if (stateSync === 'native') return '原生状态同步';
  if (stateSync === 'partial') return '局部状态同步';
  return '推断状态';
}

function firstLinePreview(text: string): string {
  const line = text.replace(/\r\n/g, '\n').split('\n').map(part => part.trim()).find(Boolean) ?? text.trim();
  return line;
}

export function goalDockBarHtml(state: GoalBarViewState): string {
  const { goal } = state;
  if (!goal) return '';

  const nowMs = state.nowMs ?? Date.now();
  const toneClass = goalToneClass(goal.status);
  const statusText = goalStatusLabel(goal.status);
  const objectivePreview = firstLinePreview(goal.objective);
  const elapsedText = formatGoalElapsed(goal, nowMs);
  const tokenProgress = formatGoalTokenProgress(goal);
  const interactiveDisabled = Boolean(state.busy || state.disabled);
  const clearDisabled = interactiveDisabled || goal.status === 'cancelling';
  const drawerOpen = Boolean(state.expanded || state.editing || state.confirmAgyClear);

  const canShowPauseResume = Boolean(
    goal.capabilities.canPauseResume
    && goal.status !== 'complete'
    && goal.status !== 'cancelling',
  );
  const pauseDisabled = interactiveDisabled || state.canPause === false;
  const pauseTitle = state.canPause === false ? '会话当前离线或已中断，无法暂停目标' : '暂停目标';
  const pauseResumeBtn = canShowPauseResume
    ? goal.status === 'active'
      ? `<button type="button" class="goal-dock-icon-btn" data-goal-pause aria-label="暂停目标" title="${pauseTitle}"${pauseDisabled ? ' disabled' : ''}>${GOAL_ICONS.pauseCircle}</button>`
      : `<button type="button" class="goal-dock-icon-btn" data-goal-resume aria-label="恢复目标" title="恢复目标"${interactiveDisabled ? ' disabled' : ''}>${GOAL_ICONS.playCircle}</button>`
    : '';

  const clearBtn = `<button type="button" class="goal-dock-icon-btn" data-goal-clear aria-label="解除目标" title="${goal.status === 'cancelling' ? '正在解除目标…' : '解除目标'}"${clearDisabled ? ' disabled' : ''}>${GOAL_ICONS.trash}</button>`;
  const expandBtn = `<button type="button" class="goal-dock-icon-btn" data-goal-expand tabindex="-1" aria-expanded="${drawerOpen ? 'true' : 'false'}" aria-controls="goal-dock-drawer" aria-label="${drawerOpen ? '收起目标详情' : '展开目标详情'}" title="${drawerOpen ? '收起详情' : '展开详情'}">${drawerOpen ? GOAL_ICONS.collapse : GOAL_ICONS.expand}</button>`;

  const headHtml = `<div class="goal-dock-head">
    <button type="button" class="goal-dock-head-main" data-goal-expand aria-expanded="${drawerOpen ? 'true' : 'false'}" aria-controls="goal-dock-drawer" title="${esc(`${statusText}：${goal.objective}`)}">
      <span class="goal-dock-icon" aria-hidden="true">${GOAL_ICONS.goal}</span>
      <span class="goal-dock-status" data-goal-status>${esc(statusText)}</span>
      <span class="goal-dock-objective">${esc(objectivePreview)}</span>
      <span class="goal-dock-sep" aria-hidden="true">·</span>
      <span class="goal-dock-elapsed n" data-goal-elapsed>${esc(elapsedText)}</span>
      ${tokenProgress ? `<span class="goal-dock-sep goal-dock-tokens-sep" aria-hidden="true">·</span><span class="goal-dock-tokens n" data-goal-tokens>${esc(tokenProgress)}</span>` : ''}
    </button>
    <div class="goal-dock-actions">${clearBtn}${pauseResumeBtn}${expandBtn}</div>
  </div>`;

  // 轻提示条：默认权限模式或长时运行/错误/待确认提示
  const permHintHtml = goal.status === 'active' && state.permissionMode === 'default'
    ? `<div class="goal-dock-strip goal-dock-perm-hint" data-goal-perm-hint role="status">
        <span class="goal-dock-strip-text">当前为「逐项询问」权限，自动续跑可能频繁等待审批</span>
        <span class="goal-dock-strip-actions">
          <button type="button" class="goal-dock-link-btn" data-goal-switch-mode="auto"${interactiveDisabled ? ' disabled' : ''}>切换自动判断</button>
          <button type="button" class="goal-dock-link-btn" data-goal-switch-mode="bypassPermissions"${interactiveDisabled ? ' disabled' : ''}>全量放开</button>
        </span>
      </div>`
    : '';

  const longRunBannerHtml = goal.longRunRemindedAt && goal.status === 'active'
    ? `<div class="goal-dock-strip goal-dock-remind" data-goal-long-run role="status"><span class="goal-dock-strip-text">目标已持续运行较长时间，请按需查看进展或随时解除目标。</span></div>`
    : '';

  const needsCancelBannerHtml = goal.needsCancelMarker
    ? `<div class="goal-dock-strip goal-dock-warn" data-goal-needs-cancel role="status"><span class="goal-dock-strip-text">当前轮已打断，残余目标状态尚未清理；点击右侧解除以退出目标模式。</span></div>`
    : '';

  const inlineNoticeHtml = state.notice
    ? `<div class="goal-dock-strip${state.notice.error ? ' is-error' : ''}" data-goal-notice role="${state.notice.error ? 'alert' : 'status'}"><span class="goal-dock-strip-text">${esc(state.notice.message)}</span></div>`
    : '';

  // 展开抽屉主体（仅在 drawerOpen 时渲染）
  let drawerHtml = '';
  if (drawerOpen) {
    const agyConfirmHtml = state.confirmAgyClear
      ? `<div class="goal-dock-confirm" data-goal-confirm-agy role="alert">
          <p class="goal-dock-confirm-text">Antigravity 正在执行当前轮次。解除目标会先打断当前轮，再写入取消目标指令。</p>
          <div class="goal-dock-confirm-actions">
            <button type="button" class="btn-ink" data-goal-clear-confirm${state.busy ? ' disabled' : ''}>确认打断并解除</button>
            <button type="button" class="btn-line" data-goal-clear-cancel${state.busy ? ' disabled' : ''}>取消</button>
          </div>
        </div>`
      : '';

    let objectiveSectionHtml: string;
    if (state.editing) {
      const budgetFieldHtml = goal.capabilities.supportsTokenBudget
        ? `<label class="goal-dock-field">
            <span class="goal-dock-field-label">Token 预算（可选）</span>
            <input type="text" class="goal-dock-input n" name="tokenBudget" data-goal-edit-budget value="${esc(state.editing.tokenBudget)}" placeholder="留空表示不限，例如 200k 或 1m"${interactiveDisabled ? ' disabled' : ''}>
          </label>`
        : '';
      objectiveSectionHtml = `<form class="goal-dock-edit-form" data-goal-edit-form>
        <label class="goal-dock-field">
          <span class="goal-dock-field-label">目标描述</span>
          <textarea class="goal-dock-textarea" name="objective" rows="2" maxlength="4000" data-goal-edit-objective required${interactiveDisabled ? ' disabled' : ''}>${esc(state.editing.objective)}</textarea>
        </label>
        ${budgetFieldHtml}
        <div class="goal-dock-form-actions">
          <button type="submit" class="btn-ink" data-goal-edit-save${interactiveDisabled ? ' disabled' : ''}>保存目标</button>
          <button type="button" class="btn-line" data-goal-edit-cancel${state.busy ? ' disabled' : ''}>取消</button>
        </div>
      </form>`;
    } else {
      const metaParts: string[] = [
        engineLabel(state.engine),
        stateSyncLabel(goal.capabilities.stateSync),
      ];
      if (typeof goal.iterations === 'number' && goal.iterations > 0) {
        metaParts.push(`已迭代 ${goal.iterations} 轮`);
      }
      if (goal.capabilities.supportsTokenBudget) {
        metaParts.push(tokenProgress ?? '预算不限');
      }
      const canEditNow = Boolean(goal.capabilities.canEdit && !interactiveDisabled && goal.status !== 'cancelling');
      objectiveSectionHtml = `<div class="goal-dock-body-main">
        <p class="goal-dock-full-objective" data-goal-full-objective>${esc(goal.objective)}</p>
        <div class="goal-dock-meta-row">
          <span class="goal-dock-meta n">${esc(metaParts.join(' · '))}</span>
          ${canEditNow ? '<button type="button" class="goal-dock-link-btn" data-goal-edit-open>编辑目标</button>' : ''}
        </div>
      </div>`;
    }

    const raiseBudgetHtml = !state.editing && goal.status === 'budgetLimited' && goal.capabilities.supportsTokenBudget
      ? `<form class="goal-dock-raise-form" data-goal-raise-form>
          <label class="goal-dock-raise-label">
            <span>新 Token 预算</span>
            <input type="text" class="goal-dock-input n" name="tokenBudget" data-goal-raise-input value="${esc(state.budgetDraft ?? suggestRaisedBudget(goal))}" placeholder="例如 400k 或 1m"${interactiveDisabled ? ' disabled' : ''}>
          </label>
          <button type="submit" class="btn-ink" data-goal-raise-submit${interactiveDisabled ? ' disabled' : ''}>提高预算并继续</button>
        </form>`
      : '';

    const statusDetailHtml = goal.statusDetail && goal.statusDetail !== statusText
      ? `<p class="goal-dock-detail" data-goal-status-detail>${esc(goal.statusDetail)}</p>`
      : '';

    const errorHtml = goal.error
      ? `<p class="goal-dock-detail is-error" data-goal-error role="alert">${esc(goal.error)}</p>`
      : '';

    drawerHtml = `<div id="goal-dock-drawer" class="goal-dock-drawer" data-goal-drawer>
      ${agyConfirmHtml}
      ${objectiveSectionHtml}
      ${raiseBudgetHtml}
      ${statusDetailHtml}
      ${errorHtml}
    </div>`;
  } else {
    // 折叠态也把最关键的阻断/错误原因或预算用尽按钮露出一行，避免信息藏死
    const collapsedAttention = (goal.status === 'budgetLimited' && goal.capabilities.supportsTokenBudget)
      ? `<div class="goal-dock-strip goal-dock-attention-strip" data-goal-collapsed-action>
          <span class="goal-dock-strip-text">${esc(goal.statusDetail || '已达 Token 预算上限，任务已暂停')}</span>
          <span class="goal-dock-strip-actions"><button type="button" class="goal-dock-link-btn" data-goal-expand data-goal-expand-focus-budget aria-expanded="false" aria-controls="goal-dock-drawer">提高预算并继续</button></span>
        </div>`
      : (goal.error || (goal.statusDetail && ['blocked', 'usageLimited', 'cancelling'].includes(goal.status)))
        ? `<div class="goal-dock-strip${goal.error ? ' is-error' : ''}" data-goal-collapsed-detail><span class="goal-dock-strip-text">${esc(goal.error ?? goal.statusDetail ?? '')}</span></div>`
        : '';
    drawerHtml = collapsedAttention;
  }

  return `<section class="goal-dock ${toneClass}${drawerOpen ? ' is-expanded' : ''}" data-goal-dock data-goal-status-value="${esc(goal.status)}" aria-label="目标模式">
    ${headHtml}
    ${drawerHtml}
    ${needsCancelBannerHtml}
    ${longRunBannerHtml}
    ${permHintHtml}
    ${inlineNoticeHtml}
  </section>`;
}
