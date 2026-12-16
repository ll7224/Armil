/**
 * 输入框上方运行中引导队列条（Follow-Up Queue & Mid-Turn Steer Dock，MF-02）。
 *
 * 严格遵循 desktop/DESIGN.md：
 * - 90% 中性黑白灰 + 10% 单一强调色（--accent）
 * - Geist 字体、4px 栅格、12px/8px 圆角、无嵌套卡片、无冗余解释文字
 * - Reicon 风格 18px / 1.5px 线宽图标置入 24x24px 透明框
 */
import type {
  MidTurnInputCapability,
  SessionQueuedInput,
  SessionQueuePausedReason,
  SessionState,
} from '../cockpit.js';

function esc(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

const DOCK_ICONS = {
  queue: '<svg viewBox="0 0 18 18" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 4.5v5a2 2 0 0 0 2 2h8"/><path d="M11 8.5 14 11.5 11 14.5"/></svg>',
  edit: '<svg viewBox="0 0 18 18" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12.6 3.4a1.4 1.4 0 0 1 2 2L6.8 13.2 3.5 14l.8-3.3 8.3-7.3Z"/></svg>',
  close: '<svg viewBox="0 0 18 18" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 5l8 8M13 5l-8 8"/></svg>',
  top: '<svg viewBox="0 0 18 18" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M9 13.5V4.5M5.5 8 9 4.5 12.5 8"/></svg>',
  clip: '<svg viewBox="0 0 18 18" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M13.5 8.2 7.8 13.9a3 3 0 0 1-4.2-4.2l6.1-6.1a2 2 0 1 1 2.8 2.8L6.8 12.1a1 1 0 1 1-1.4-1.4l5.2-5.2"/></svg>',
};

export interface FollowUpDockRenderInput {
  queuedInputs: readonly SessionQueuedInput[];
  pausedReason?: SessionQueuePausedReason;
  capability: MidTurnInputCapability;
  sessionState: SessionState;
  expanded: boolean;
  online: boolean;
  busy: boolean;
  pendingQueueId?: string;
}

export function followupPausedLabel(reason: SessionQueuePausedReason): string {
  switch (reason) {
    case 'approval': return '等待上方审批 · 队列已暂停';
    case 'error': return '上一轮出错 · 队列已暂停';
    case 'interrupted': return '已停止 · 队列已暂停';
    case 'switch_pending': return '等待交接 · 队列已暂停';
    case 'manual': return '队列已暂停';
  }
}

export function followupComposerHintText(
  state: SessionState,
  capability: MidTurnInputCapability,
  hasQueuedItems: boolean,
): string {
  if (state !== 'running') {
    return hasQueuedItems ? '↑ 编辑队尾 · ↩ 发送 · ⇧↩ 换行' : '';
  }
  const recall = hasQueuedItems ? '↑ 编辑队尾 · ' : '';
  if (capability === 'native-steer') return `${recall}↩ 排队 · ⌥↩ 立即引导 · ⇧↩ 换行`;
  if (capability === 'interrupt-redirect') return `${recall}↩ 排队 · ⌥↩ 打断并引导 · ⇧↩ 换行`;
  return `${recall}↩ 排队 · ⇧↩ 换行`;
}

export function followupDockRenderKey(input: FollowUpDockRenderInput): string {
  if (!input.queuedInputs.length) return '';
  return JSON.stringify([
    input.capability,
    input.sessionState,
    input.pausedReason ?? '',
    input.expanded,
    input.online,
    input.busy,
    input.pendingQueueId ?? '',
    input.queuedInputs.map(q => [
      q.id,
      q.sortOrder,
      q.status,
      q.dispatchMode,
      q.text,
      q.attachments?.map(a => a.id ?? a.name) ?? [],
      q.skills?.map(s => s.name) ?? [],
      q.lastError ?? '',
    ]),
  ]);
}

const FOLD_THRESHOLD = 3;
const FOLD_VISIBLE = 2;

export function followupDockHtml(input: FollowUpDockRenderInput): string {
  const items = input.queuedInputs;
  if (!items.length) return '';

  const disabledAttr = input.online && !input.busy ? '' : ' disabled';
  const showFold = items.length > FOLD_THRESHOLD && !input.expanded;
  const visible = showFold ? items.slice(0, FOLD_VISIBLE) : items;
  const hiddenCount = items.length - visible.length;
  const canResume = Boolean(
    input.pausedReason
    && input.pausedReason !== 'approval'
    && input.pausedReason !== 'switch_pending'
    && input.sessionState !== 'running',
  );

  const pauseBarHtml = input.pausedReason
    ? `<div class="followup-dock-head" data-followup-paused="${esc(input.pausedReason)}">
        <span class="followup-dock-paused-text">${esc(followupPausedLabel(input.pausedReason))}</span>
        ${canResume ? `<button type="button" class="followup-resume-btn" data-followup-resume${disabledAttr}>继续发送</button>` : ''}
      </div>`
    : '';

  const rowsHtml = visible.map((item, idx) => {
    const isSteering = item.status === 'steering' || input.pendingQueueId === item.id;
    const oneLineText = item.text.replace(/\s+/g, ' ').trim();
    const attCount = item.attachments?.length ?? 0;
    const displayText = oneLineText || (attCount > 0 ? `附件（${attCount}）` : '（空消息）');
    const attBadge = attCount > 0
      ? `<span class="followup-att-badge" title="${esc(item.attachments!.map(a => a.name).join('、'))}">${DOCK_ICONS.clip}<span class="n">${attCount}</span></span>`
      : '';

    let primaryBtnHtml = '';
    if (!isSteering) {
      if (input.capability === 'native-steer') {
        const label = input.sessionState === 'running' ? '立即引导' : '立即发送';
        const shortLabel = input.sessionState === 'running' ? '引导' : '发送';
        const tip = input.sessionState === 'running'
          ? '在当前步骤间隙直接注入本轮，不打断正在执行的任务'
          : '立即作为下一轮发送';
        primaryBtnHtml = `<button type="button" class="followup-steer-btn is-native" data-followup-steer="${esc(item.id)}" title="${esc(tip)}"${disabledAttr}><span class="followup-label-full">${label}</span><span class="followup-label-short">${shortLabel}</span></button>`;
      } else if (input.capability === 'interrupt-redirect') {
        const label = input.sessionState === 'running' ? '打断并引导' : '立即发送';
        const shortLabel = input.sessionState === 'running' ? '打断引导' : '发送';
        const tip = input.sessionState === 'running'
          ? '中止当前步骤并立即执行此指令，保留已有代码改动与上下文'
          : '立即作为下一轮发送';
        primaryBtnHtml = `<button type="button" class="followup-steer-btn is-redirect" data-followup-steer="${esc(item.id)}" title="${esc(tip)}"${disabledAttr}><span class="followup-label-full">${label}</span><span class="followup-label-short">${shortLabel}</span></button>`;
      }
    }

    const steeringText = item.dispatchMode === 'interrupt_redirect' || input.capability === 'interrupt-redirect'
      ? '正在打断并接力…'
      : '正在插入…';

    const actionsHtml = isSteering
      ? `<span class="followup-row-status">${steeringText}</span>`
      : `<span class="followup-row-actions">
          ${primaryBtnHtml}
          ${idx > 0 ? `<button type="button" class="followup-icon-btn" data-followup-top="${esc(item.id)}" aria-label="移至队首" title="移至队首"${disabledAttr}>${DOCK_ICONS.top}</button>` : ''}
          <button type="button" class="followup-icon-btn" data-followup-edit="${esc(item.id)}" aria-label="编辑" title="放回输入框编辑"${disabledAttr}>${DOCK_ICONS.edit}</button>
          <button type="button" class="followup-icon-btn" data-followup-delete="${esc(item.id)}" aria-label="撤回" title="撤回这条排队消息"${disabledAttr}>${DOCK_ICONS.close}</button>
        </span>`;

    const errHtml = item.lastError
      ? `<div class="followup-row-err" role="status">${esc(item.lastError)}</div>`
      : '';

    return `<div class="followup-row${isSteering ? ' is-steering' : ''}" data-followup-row="${esc(item.id)}" data-followup-status="${esc(item.status)}">
      <div class="followup-row-main">
        <span class="followup-row-icon${isSteering ? ' is-spinning' : ''}" aria-hidden="true">${DOCK_ICONS.queue}</span>
        <span class="followup-row-text" title="${esc(item.text)}">${esc(displayText)}</span>
        ${attBadge}
        ${actionsHtml}
      </div>
      ${errHtml}
    </div>`;
  }).join('');

  const foldHtml = showFold
    ? `<button type="button" class="followup-fold-btn" data-followup-expand="1">展开其余 ${hiddenCount} 条排队</button>`
    : items.length > FOLD_THRESHOLD && input.expanded
      ? `<button type="button" class="followup-fold-btn" data-followup-expand="0">收起排队（共 ${items.length} 条）</button>`
      : '';

  return `<section class="followup-dock" data-followup-dock aria-label="待发送引导队列">
    ${pauseBarHtml}
    <div class="followup-dock-list">${rowsHtml}</div>
    ${foldHtml}
  </section>`;
}
