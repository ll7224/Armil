/**
 * 本机 CLI 进程治理视图渲染（驾驶舱弹窗 + 工厂「设置 → 进程治理」分页共用）：
 * - 严格遵循 DESIGN.md：90/10 中性灰、Geist + Geist Mono、4px 栅格、1.5x 留白、克制去噪无嵌套盒；
 * - 展示存活受管进程（Codex / Claude / agy）、旧版本告警、外部终端占用、单条/一键休眠，以及即时生效的治理策略。
 */
import {
  engineLabel,
  formatIdleDuration,
  type ProcessInventoryItem,
  type ProcessInventoryResponse,
} from '../cockpit.js';
import { callsign, esc } from './dom.js';
import { agentEngineClass, agentEngineIcon } from './icons.js';

export interface ProcessPolicyDraft {
  idleTimeoutMinutes: string;
  maxIdleHotProcesses: string;
  autoRetireOutdatedCodex: boolean;
  goalLongRunRemindMinutes?: string;
  delegationLongRunRemindMinutes?: string;
}

export interface ProcessesViewState {
  data?: ProcessInventoryResponse;
  loading?: boolean;
  busy?: boolean;
  parkingId?: string;
  error?: string;
  notice?: { message: string; error?: boolean };
  policyDraft?: ProcessPolicyDraft;
}

const IDLE_TIMEOUT_PRESETS: ReadonlyArray<{ minutes: number; label: string }> = [
  { minutes: 0, label: '关闭定时休眠' },
  { minutes: 10, label: '10 分钟' },
  { minutes: 15, label: '15 分钟' },
  { minutes: 30, label: '30 分钟' },
  { minutes: 60, label: '60 分钟' },
  { minutes: 120, label: '2 小时' },
];

const GOAL_LONG_RUN_PRESETS: ReadonlyArray<{ minutes: number; label: string }> = [
  { minutes: 0, label: '关闭长时提醒' },
  { minutes: 30, label: '30 分钟' },
  { minutes: 60, label: '60 分钟（默认）' },
  { minutes: 120, label: '2 小时' },
  { minutes: 240, label: '4 小时' },
];

const DELEGATION_LONG_RUN_PRESETS: ReadonlyArray<{ minutes: number; label: string }> = [
  { minutes: 0, label: '关闭长时提醒' },
  { minutes: 15, label: '15 分钟' },
  { minutes: 30, label: '30 分钟（默认）' },
  { minutes: 60, label: '60 分钟' },
  { minutes: 120, label: '2 小时' },
];

function renderPresetOptions(presets: ReadonlyArray<{ minutes: number; label: string }>, selectedMinutes: string): string {
  const num = Number(selectedMinutes);
  const hasPreset = presets.some(opt => String(opt.minutes) === selectedMinutes);
  const options = presets.map(opt =>
    `<option value="${opt.minutes}"${String(opt.minutes) === selectedMinutes ? ' selected' : ''}>${esc(opt.label)}</option>`,
  );
  if (!hasPreset && Number.isFinite(num) && num > 0) {
    options.push(`<option value="${esc(selectedMinutes)}" selected>${esc(selectedMinutes)} 分钟</option>`);
  }
  return options.join('');
}

function renderGoalLongRunOptions(selectedMinutes: string): string {
  return renderPresetOptions(GOAL_LONG_RUN_PRESETS, selectedMinutes);
}

function renderDelegationLongRunOptions(selectedMinutes: string): string {
  return renderPresetOptions(DELEGATION_LONG_RUN_PRESETS, selectedMinutes);
}

export function idleTimeoutMinutesFromMs(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return '0';
  return String(Math.max(1, Math.round(ms / 60_000)));
}

function renderIdleOptions(selectedMinutes: string): string {
  const num = Number(selectedMinutes);
  const hasPreset = IDLE_TIMEOUT_PRESETS.some(opt => String(opt.minutes) === selectedMinutes);
  const options = IDLE_TIMEOUT_PRESETS.map(opt =>
    `<option value="${opt.minutes}"${String(opt.minutes) === selectedMinutes ? ' selected' : ''}>${esc(opt.label)}</option>`,
  );
  if (!hasPreset && Number.isFinite(num) && num > 0) {
    options.push(`<option value="${esc(selectedMinutes)}" selected>${esc(selectedMinutes)} 分钟</option>`);
  }
  return options.join('');
}

function stateBadgeHtml(item: ProcessInventoryItem): string {
  if (item.kind === 'elsewhere' || item.state === 'elsewhere') {
    return '<span class="proc-state-pill is-elsewhere">外部终端</span>';
  }
  if (item.state === 'running') {
    return '<span class="proc-state-pill is-running">运行中</span>';
  }
  if (item.state === 'retiring') {
    return '<span class="proc-state-pill is-retiring">待本轮结束回收</span>';
  }
  return `<span class="proc-state-pill is-idle">空闲 ${esc(formatIdleDuration(item.idleMs))}</span>`;
}

function versionMetaHtml(item: ProcessInventoryItem): string {
  if (item.outdated && item.cliVersion && item.latestVersion) {
    return `<span class="proc-ver is-outdated n" title="已安装新版 v${esc(item.latestVersion)}">v${esc(item.cliVersion)} → v${esc(item.latestVersion)}</span>`;
  }
  if (item.cliVersion) {
    return `<span class="proc-ver n">v${esc(item.cliVersion)}</span>`;
  }
  return '';
}

function renderProcessRow(item: ProcessInventoryItem, options: { busy: boolean; parkingId?: string; canJump: boolean }): string {
  const isParking = options.parkingId === item.workItemId;
  const pidText = item.cliPid ? `PID ${item.cliPid}` : item.relayPid ? `Relay ${item.relayPid}` : '';
  const metaParts = [
    item.projectName,
    engineLabel(item.engine),
    pidText,
  ].filter(Boolean);
  const titleHtml = options.canJump
    ? `<button type="button" class="proc-row-title-btn" data-proc-open-session="${esc(item.workItemId)}"><span class="n">#${esc(callsign(item.workItemId))}</span><span>${esc(item.title)}</span></button>`
    : `<span class="proc-row-title"><span class="n">#${esc(callsign(item.workItemId))}</span><span>${esc(item.title)}</span></span>`;

  const actionHtml = item.canPark
    ? `<button type="button" class="btn-line proc-park-btn" data-proc-park="${esc(item.workItemId)}"${options.busy ? ' disabled' : ''}>${isParking ? '休眠中…' : '休眠'}</button>`
    : `<span class="proc-block-reason" title="${esc(item.parkBlockReason ?? '')}">${esc(item.parkBlockReason ?? '—')}</span>`;

  return `<div class="proc-row${item.outdated ? ' is-outdated' : ''}" data-proc-row="${esc(item.workItemId)}" data-proc-engine="${esc(item.engine)}" data-proc-state="${esc(item.state)}">
    <span class="proc-engine-icon ${agentEngineClass(item.engine)}" aria-hidden="true">${agentEngineIcon(item.engine)}</span>
    <div class="proc-row-main">
      <div class="proc-row-head">${titleHtml}${versionMetaHtml(item)}</div>
      <div class="proc-row-meta n">${esc(metaParts.join(' · '))}</div>
    </div>
    <div class="proc-row-status">${stateBadgeHtml(item)}</div>
    <div class="proc-row-action">${actionHtml}</div>
  </div>`;
}

function renderPolicyFormHtml(state: ProcessesViewState, compact: boolean): string {
  const settings = state.data?.settings;
  if (!settings) return '';
  const busy = Boolean(state.busy);
  const busyAttr = busy ? ' disabled' : '';
  const draftIdle = state.policyDraft?.idleTimeoutMinutes ?? idleTimeoutMinutesFromMs(settings.idleTimeoutMs);
  const draftMaxHot = state.policyDraft?.maxIdleHotProcesses ?? String(settings.maxIdleHotProcesses);
  const draftRetireCodex = state.policyDraft?.autoRetireOutdatedCodex ?? settings.autoRetireOutdatedCodex;
  const draftGoalRemind = state.policyDraft?.goalLongRunRemindMinutes ?? String(settings.goalLongRunRemindMinutes ?? 60);
  const draftDelegationRemind = state.policyDraft?.delegationLongRunRemindMinutes ?? String(settings.delegationLongRunRemindMinutes ?? 30);

  return `<form class="proc-policy-form${compact ? ' is-compact' : ''}" data-proc-settings-form>
    <div class="proc-policy-grid">
      <label class="proc-field">
        <span class="proc-field-label">空闲自动休眠</span>
        <select name="idleTimeoutMinutes"${busyAttr}>${renderIdleOptions(draftIdle)}</select>
      </label>
      <label class="proc-field">
        <span class="proc-field-label">空闲热进程上限</span>
        <input type="number" name="maxIdleHotProcesses" min="0" max="50" step="1" required value="${esc(draftMaxHot)}"${busyAttr}>
      </label>
      <label class="proc-field">
        <span class="proc-field-label">目标长时提醒（Claude / agy）</span>
        <select name="goalLongRunRemindMinutes"${busyAttr}>${renderGoalLongRunOptions(draftGoalRemind)}</select>
      </label>
      <label class="proc-field">
        <span class="proc-field-label">协作子任务长时提醒</span>
        <select name="delegationLongRunRemindMinutes"${busyAttr}>${renderDelegationLongRunOptions(draftDelegationRemind)}</select>
      </label>
    </div>
    <div class="proc-policy-foot">
      <label class="proc-check">
        <input type="checkbox" name="autoRetireOutdatedCodex"${draftRetireCodex ? ' checked' : ''}${busyAttr}>
        <span>Codex 升级后自动回收旧版进程</span>
      </label>
      <button type="submit" class="btn-ink proc-save-btn" data-proc-save-settings${busyAttr}>保存策略</button>
    </div>
  </form>`;
}

/** 驾驶舱内「进程治理」弹窗内容（遵循 DESIGN.md：中性留白、无多余边框嵌套） */
export function processesDialogHtml(state: ProcessesViewState): string {
  const busy = Boolean(state.busy);
  const loading = Boolean(state.loading);
  const data = state.data;
  const noticeHtml = state.notice
    ? `<p class="proc-notice${state.notice.error ? ' is-error' : ''}" data-proc-notice role="status">${esc(state.notice.message)}</p>`
    : '';
  const errorHtml = state.error
    ? `<p class="proc-notice is-error" data-proc-error role="alert">${esc(state.error)}</p>`
    : '';

  if (!data) {
    return `<div class="cockpit-confirm-card proc-dialog-card" data-proc-dialog>
      <div class="proc-dialog-head">
        <h2>本机进程治理</h2>
        <button type="button" class="btn-line" data-proc-refresh${loading ? ' disabled' : ''}>${loading ? '盘点中…' : '刷新'}</button>
      </div>
      ${errorHtml}
      ${!state.error ? '<p class="cockpit-confirm-desc">正在读取本机常驻进程…</p>' : ''}
      <div class="cockpit-confirm-actions">
        <button type="button" class="btn-line" data-confirm-cancel>关闭</button>
      </div>
    </div>`;
  }

  const { summary, items } = data;
  const parkableCount = items.filter(item => item.canPark).length;
  const summaryParts = [
    `常驻 ${summary.totalLive}`,
    `运行中 ${summary.running}`,
    `空闲 ${summary.idle}`,
    `已休眠 ${summary.hibernated}`,
    ...(summary.elsewhere > 0 ? [`外部终端 ${summary.elsewhere}`] : []),
    ...(summary.outdated > 0 ? [`旧版 Codex ${summary.outdated}`] : []),
  ];

  const listHtml = items.length
    ? `<div class="proc-list" data-proc-list>${items.map(item => renderProcessRow(item, { busy, parkingId: state.parkingId, canJump: true })).join('')}</div>`
    : '<p class="proc-empty" data-proc-empty>当前没有常驻或外部终端进程。</p>';

  return `<div class="cockpit-confirm-card proc-dialog-card" data-proc-dialog>
    <div class="proc-dialog-head">
      <div class="proc-dialog-title-wrap">
        <h2>本机进程治理</h2>
        <div class="proc-summary n" data-proc-summary>${esc(summaryParts.join(' · '))}</div>
      </div>
      <div class="proc-dialog-head-actions">
        <button type="button" class="btn-line" data-proc-refresh${busy || loading ? ' disabled' : ''}>${loading ? '刷新中…' : '刷新'}</button>
        <button type="button" class="btn-ink" data-proc-park-idle${parkableCount === 0 || busy ? ' disabled' : ''}>释放空闲（${parkableCount}）</button>
      </div>
    </div>
    ${noticeHtml}${errorHtml}
    ${listHtml}
    <div class="proc-policy-section">
      <div class="proc-section-label">自动治理策略</div>
      ${renderPolicyFormHtml(state, true)}
    </div>
    <div class="cockpit-confirm-actions">
      <button type="button" class="btn-line" data-confirm-cancel${busy ? ' disabled' : ''}>关闭</button>
    </div>
  </div>`;
}

/** 工厂「设置 → 进程治理」分页内容 */
export function processesSettingsHtml(state: ProcessesViewState): string {
  if (!state.data) {
    return `<div class="empty" data-processes-settings>
      <p class="empty-title">${state.error ? '无法读取本机进程状态' : '正在盘点本机 CLI 进程…'}</p>
      ${state.error ? `<p class="empty-text">${esc(state.error)}</p><button type="button" class="btn-line" data-proc-refresh${state.loading ? ' disabled' : ''}>${state.loading ? '重试中…' : '重试'}</button>` : ''}
    </div>`;
  }
  const { summary, items } = state.data;
  const busy = Boolean(state.busy);
  const loading = Boolean(state.loading);
  const parkableCount = items.filter(item => item.canPark).length;
  const noticeHtml = state.notice
    ? `<p class="orders-notice${state.notice.error ? ' is-error' : ''}" data-proc-notice role="status">${esc(state.notice.message)}</p>`
    : '';
  const errorHtml = state.error
    ? `<p class="orders-notice is-error" data-proc-error role="alert">${esc(state.error)}</p>`
    : '';

  const listHtml = items.length
    ? `<div class="proc-list" data-proc-list>${items.map(item => renderProcessRow(item, { busy, parkingId: state.parkingId, canJump: false })).join('')}</div>`
    : '<p class="setup-empty" data-proc-empty>当前没有常驻或外部终端进程。</p>';

  return `<div class="wt-settings proc-settings" data-processes-settings>
    ${noticeHtml}${errorHtml}
    <section class="slot" data-proc-policy>
      <h3 class="slot-title">自动治理策略</h3>
      ${renderPolicyFormHtml(state, false)}
    </section>
    <section class="slot" data-proc-inventory>
      <div class="wt-inventory-head">
        <h3 class="slot-title">存活进程盘点<span class="count">${summary.totalLive + summary.elsewhere}</span></h3>
        <div class="wt-inventory-actions">
          <button type="button" class="btn-line" data-proc-refresh${busy || loading ? ' disabled' : ''}>${loading ? '刷新中…' : '刷新'}</button>
          <button type="button" class="btn-ink" data-proc-park-idle${parkableCount === 0 || busy ? ' disabled' : ''}>释放全部空闲（${parkableCount}）</button>
        </div>
      </div>
      <div class="proc-summary-bar n">常驻 ${summary.totalLive}（运行中 ${summary.running} · 空闲 ${summary.idle}）· 已休眠 ${summary.hibernated}${summary.elsewhere > 0 ? ` · 外部终端 ${summary.elsewhere}` : ''}${summary.outdated > 0 ? ` · 旧版 Codex ${summary.outdated}` : ''}</div>
      ${listHtml}
    </section>
  </div>`;
}
