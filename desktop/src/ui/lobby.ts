/**
 * 大厅的渲染（纯函数，返回 HTML）：顶栏、进度、等你处理、设置页。
 *
 * 颜色只有四种语义：进行中（信号蓝）、等你处理（红）、经过的阶段（墨）、已结束（淡灰）。
 * 红色只给需要你决定的事与对应按钮。数据整理在 ../lobby.ts，这里只负责拼 HTML。
 */
import type { BatchResult, Lane, OrderGroup, OrderKey } from '../lobby.js';
import type { CoordinationAdvice } from '../coordination.js';
import { duration } from '../lobby.js';
import type { BoardItem, Policies, PolicyAction, ProjectSummary, UsageOverview } from '../types.js';
import { POLICY_ACTION_TEXT, POLICY_RULE_NAMES } from '../timeline.js';
import { callsign, clock, esc, usd } from './dom.js';
import { ARMIL_PLAN_CORE_ICON, ICONS } from './icons.js';
import { STATUS_NAMES } from './detail.js';

/** 明暗：跟随系统，或固定白天 / 夜间 */
export type Theme = 'system' | 'light' | 'dark';
const THEMES: Array<[Theme, string]> = [['system', '跟随系统'], ['light', '白天'], ['dark', '夜间']];

/** 设置页的分页 */
export type SettingsTab = 'connection' | 'agent' | 'project' | 'worktrees' | 'processes' | 'mobile' | 'machines' | 'rules' | 'usage' | 'archive';
export const SETTINGS_TABS: Array<[SettingsTab, string]> = [
  ['connection', '供应商'], ['agent', 'Agent'], ['project', '项目配置'], ['worktrees', 'Worktrees'], ['processes', '进程治理'], ['mobile', '移动端'], ['machines', '机器'], ['rules', '审批规则'], ['usage', '用量'], ['archive', '任务归档'],
];

export interface TopBarState {
  now: Date;
  running: number;
  /** 待决定事项还没读回来时为空 */
  waiting?: number;
  doneToday: number;
  /** 今日花费（本机当天 0 点起）；还没取到时不显示金额 */
  today?: UsageOverview;
  connection: { kind: string; text: string; title: string };
  inSettings: boolean;
  theme: Theme;
}

/** 顶栏：品牌与截至时刻、四个计数、工具 */
export function topBar(state: TopBarState): string {
  const today = state.today?.global;
  const spend = today ? `${usd(today.costUsd)}${today.unpriced.calls ? '+' : ''}` : '—';
  const spendTitle = today ? `本机今天 0 点起，按官方价折算${today.unpriced.calls ? `；另有 ${today.unpriced.calls} 次调用费用未知` : ''}` : '用量还没有取到';
  return `<div class="brand">${ARMIL_PLAN_CORE_ICON}<strong>Armil</strong></div>
    <div class="clock"><small>截至</small><span class="n">${esc(clock(state.now.toISOString(), state.now))}</span></div>
    <div class="board-status">
      <span><i class="lamp run"></i>进行中 <b class="n">${state.running}</b></span>
      ${state.waiting === undefined ? '<span>等你处理 <b class="n">…</b></span>' : state.waiting ? `<button type="button" class="stopped" data-scroll-orders><i class="lamp"></i>等你处理 <b class="n">${state.waiting}</b></button>` : '<span><i class="lamp ok"></i>等你处理 <b class="n">0</b></span>'}
      <span>今日完成 <b class="n">${state.doneToday}</b></span>
      <span title="${esc(spendTitle)}">今日花费 <b class="n">${esc(spend)}</b></span>
    </div>
    <div class="tools">
      <span class="conn conn-${esc(state.connection.kind)}" title="${esc(state.connection.title)}"><i class="conn-dot"></i><span>${esc(state.connection.text)}</span></span>
      <button type="button" class="btn-ghost" data-palette title="跳转（⌘K）">${ICONS.search}<span class="sr">跳转</span></button>
      <button type="button" class="btn-ink" data-new title="新建任务（⌘N）">${ICONS.plus}<span>新建</span></button>
      <button type="button" class="btn-ghost" data-open-rules title="哪些事可以由总管代办">审批规则</button>
      <button type="button" class="btn-ghost" data-view="${state.inSettings ? 'lobby' : 'settings'}">${state.inSettings ? `${ICONS.back}<span>大厅</span>` : `${ICONS.settings}<span>设置</span>`}</button>
      <div class="seg" role="group" aria-label="明暗">${THEMES.map(([value, label]) => `<button type="button" class="seg-item" data-theme-pick="${value}" aria-pressed="${state.theme === value}">${label}</button>`).join('')}</div>
      <button type="button" class="btn-ghost" data-switch-core>切换核心</button>
      <button type="button" class="btn-ghost" data-signout title="从钥匙串删除令牌并断开">${ICONS.logout}<span class="sr">断开</span></button>
    </div>`;
}

/** 项目范围：全部项目或某一个；进度与等你处理都按它筛选 */
function projectScope(projects: ProjectSummary[], selected?: string): string {
  if (projects.length < 2) return '';
  const chip = (id: string, name: string) => `<button type="button" data-project="${esc(id)}" aria-pressed="${(selected ?? '') === id}">${esc(name)}</button>`;
  return `<div class="scope" role="group" aria-label="项目">${chip('', '全部项目')}${projects.map(project => chip(project.id, project.name)).join('')}</div>`;
}

/**
 * 进度：有进度图时画进度图（按时间展开）；核心还没有进度接口时退回阶段行——每一行是一个阶段，任务停在哪一行就列在哪一行。
 * @param projectId 只看某个项目时传入（项目对话从总管的范围进入）
 * @param graph 进度图的 HTML（见 progress-graph.ts）
 */
export function progressHtml(lanes: Lane[], projects: ProjectSummary[], projectId?: string, graph?: string): string {
  const total = lanes.reduce((sum, lane) => sum + lane.entries.length + lane.more, 0);
  const rows = lanes.map(lane => `<div class="lane-row lane-${lane.key}">
      <h3 class="lane-name">${esc(lane.label)}</h3>
      <ul class="lane-list">${lane.entries.map(entry => `<li><button type="button" class="train tone-${entry.tone}${entry.stopped ? ' is-stopped' : ''}" data-task="${esc(entry.item.id)}" title="${esc(entry.item.title)}">
        <i class="sig" aria-hidden="true"></i><span class="cs n">${esc(callsign(entry.item.id))}</span><span class="state">${esc(entry.text)}</span><span class="t">${esc(entry.item.title)}</span>
      </button></li>`).join('')}${lane.more ? `<li class="lane-more">还有 ${lane.more} 个，按 ⌘K 搜索</li>` : ''}${!lane.entries.length && !lane.more ? '<li class="lane-empty" aria-hidden="true"></li>' : ''}</ul>
    </div>`).join('');
  return `<section class="progress" aria-labelledby="progress-title">
    <div class="desk-head"><h2 id="progress-title">进度<span class="sub">${graph ? '每条线是一个任务：竖线是很快通过的阶段，横线是停在某个阶段；红色段在等你处理（最近 7 天）。点一条线看详情。' : '每一行是一个阶段；红色在等你处理，蓝色正在执行，灰色已结束（最近 7 天）。点一个任务看详情。'}</span></h2></div>
    ${projectScope(projects, projectId)}
    ${total ? graph ?? `<div class="lanes">${rows}</div>` : `<div class="empty"><p class="empty-title">${projectId ? '这个项目最近没有任务' : '还没有任务'}</p><p class="empty-text">新建一个任务，或者在右边对总管说要做什么。明确的小需求会直接派给研发 Agent。</p><button type="button" class="btn-ink" data-new>${ICONS.plus}<span>新建任务</span></button></div>`}
  </section>`;
}

/** 成组合并的进度：正在合并哪一组、每个门禁的结果 */
export interface BatchState {
  key: OrderKey;
  running: boolean;
  /** 门禁 id → 结果；还没轮到的没有 */
  results: Map<string, BatchResult>;
  /** 门禁 id → 编号，结果说明里用 */
  labels: Map<string, string>;
}

/**
 * 总管对这一组的建议：一句话写在标题下（替换固定说明），依据在逐个看时列出；
 * 组里的事项变了时注明「总管还没看过最新版本」；还在写、写失败也照实说。
 */
function adviceLine(group: OrderGroup, advice: CoordinationAdvice | undefined): string {
  if (!advice) return esc(group.sub);
  if (advice.status === 'failed' && !advice.text) return `${esc(group.sub)}<span class="advice-note">总管的建议没写成：${esc(advice.error ?? '')} <button type="button" class="link" data-advice-retry="${advice.group}">重试</button></span>`;
  if (!advice.text) return `${esc(group.sub)}<span class="advice-note">总管正在看…</span>`;
  return `<span class="advice">总管：${esc(advice.text)}</span>${advice.fresh ? '' : '<span class="advice-note">总管还没看过最新版本</span>'}`;
}

/** 一组里逐个列出的事 */
function orderDetail(group: OrderGroup, batch: BatchState | undefined, now: number, advice?: CoordinationAdvice): string {
  const basis = advice?.text && advice.basis?.length ? `<ul class="advice-basis">${advice.basis.map(line => `<li>${esc(line)}</li>`).join('')}</ul>` : '';
  return `${basis}<ol class="detail">${group.entries.map(entry => {
    const id = entry.gateId ?? entry.plan?.id;
    const result = id ? batch?.results.get(id) : undefined;
    const outcome = result ? `<span class="outcome${result.ok ? ' is-ok' : ' is-error'}">${result.ok ? (group.key === 'plan' ? '已批准' : '已批准，等合并结果') : `没有批准：${esc(result.error ?? '')}`}</span>` : '';
    return `<li><button type="button" data-open="${esc(entry.open)}"><span class="n">${esc(entry.label)}</span><span class="d-title">${esc(entry.title)}<small>${esc(entry.note)}</small></span><span class="w n">${esc(duration(entry.createdAt, now))}</span></button>${outcome}</li>`;
  }).join('')}</ol>`;
}

/** 一组：要做什么、涉及的任务、最久已等、主操作与「逐个看」 */
function orderRow(group: OrderGroup, expanded: boolean, batch: BatchState | undefined, now: number, advice?: CoordinationAdvice): string {
  const mine = batch?.key === group.key ? batch : undefined;
  const open = expanded || Boolean(mine);
  const labels = group.entries.slice(0, 6).map(entry => `<span>${esc(entry.label)}</span>`).join('') + (group.entries.length > 6 ? `<span>等 ${group.entries.length} 个</span>` : '');
  const primary = group.primary
    ? mine?.running
      ? `<button type="button" class="btn-grease" disabled>正在批准 ${mine.results.size}/${mine.labels.size}</button>`
      : `<button type="button" class="btn-grease" data-merge-all="${group.key}">${esc(group.primary.label)}</button>`
    : '';
  return `<article class="order${group.low ? ' is-low' : ''}" data-order="${group.key}">
    <i class="lamp${group.low ? ' ok' : ''}" aria-hidden="true"></i>
    <div class="what">${esc(group.title)}<small>${adviceLine(group, advice)}</small></div>
    <div class="trains n">${labels}</div>
    <div class="waited"><span class="n">${esc(duration(group.oldest, now))}</span><small>最久已等</small></div>
    <div class="acts">${primary}<button type="button" class="btn-line" data-order-toggle="${group.key}" aria-expanded="${open}">${open ? '收起' : '逐个看'}</button></div>
    ${open ? orderDetail(group, mine, now, advice) : ''}
  </article>`;
}

/**
 * 等你处理：同一类事合成一行，低优先级的（建议区、巡检建议、影子模式）折叠在最后。
 * @param notice 上一次成组合并的结果说明
 * @param running 正在推进的任务数，没有等你处理的事时说明
 */
export function ordersHtml(groups: OrderGroup[] | undefined, expanded: Set<OrderKey>, batch: BatchState | undefined, notice: { message: string; error?: boolean } | undefined, running: number, now: number, reviewsError?: string,
  advice: Map<string, CoordinationAdvice> = new Map()): string {
  if (!groups) return `<section class="orders-wrap" id="orders" aria-labelledby="orders-title"><div class="desk-head"><h2 id="orders-title">等你处理</h2></div><p class="all-clear" role="status">正在读取等你处理的事…</p></section>`;
  const urgent = groups.filter(group => !group.low);
  const low = groups.filter(group => group.low);
  const lowCount = low.reduce((sum, group) => sum + group.entries.length, 0);
  const clear = urgent.length ? '' : `<p class="all-clear"><i class="lamp ok" aria-hidden="true"></i>没有等你处理的事。${running ? `${running} 个任务正在推进，有需要你决定的事会出现在这里，飞书也会通知你。` : ''}</p>`;
  return `<section class="orders-wrap" id="orders" aria-labelledby="orders-title">
    <div class="desk-head"><h2 id="orders-title">等你处理<span class="sub">同一类事合成一行，总管的建议写在每行下面；成组处理按顺序逐个调用，任何一个变了只有它被拒</span></h2></div>
    ${notice ? `<p class="orders-notice${notice.error ? ' is-error' : ''}" role="status">${esc(notice.message)}</p>` : ''}
    ${reviewsError ? `<p class="orders-notice is-error" role="status">${esc(reviewsError)}</p>` : ''}
    <div class="orders">${urgent.map(group => orderRow(group, expanded.has(group.key), batch, now, advice.get(group.key))).join('')}${clear}</div>
    ${low.length ? `<details class="orders-low"${low.some(group => expanded.has(group.key)) ? ' open' : ''}><summary>其他 ${lowCount} 条：${esc(low.map(group => group.title).join('、'))}</summary><div class="orders">${low.map(group => orderRow(group, expanded.has(group.key), batch, now)).join('')}</div></details>` : ''}
  </section>`;
}

/** 设置页的一个任务行：编号、标题、项目、状态 */
export function taskRow(item: BoardItem, projectName: string): string {
  return `<button type="button" class="setup-row task-row" data-task="${esc(item.id)}"><span class="setup-row-name"><span class="n">${esc(callsign(item.id))}</span> ${esc(item.title)}</span><span class="setup-row-detail">${esc(projectName)} · ${esc(STATUS_NAMES[item.status])}${item.stoppedAt ? ' · 已停止' : ''} · ${esc(clock(item.updatedAt))}</span></button>`;
}

export interface SettingsRestartUiState {
  restarting?: boolean;
  confirmMessage?: string;
  notice?: { tone: 'ok' | 'warn' | 'error'; message: string; command?: string };
}

/** 设置页：分页按钮 + 内容 */
export function settingsHtml(
  tab: SettingsTab,
  content: string,
  restartRequired: boolean,
  restartUi?: SettingsRestartUiState,
): string {
  let restartBanner = '';
  if (restartUi?.restarting) {
    restartBanner = '<span class="setup-pending is-restarting" role="status">核心重启中，等待新进程就绪…</span>';
  } else if (restartUi?.confirmMessage) {
    restartBanner = `<span class="setup-pending is-confirm" role="alert">${esc(restartUi.confirmMessage)} <button type="button" class="setup-restart-btn is-primary" data-core-restart-confirm-force>立即重启核心</button> <button type="button" class="setup-restart-btn" data-core-restart-cancel>稍后再说</button></span>`;
  } else if (restartUi?.notice) {
    const cmdHtml = restartUi.notice.command ? ` <code>${esc(restartUi.notice.command)}</code>` : '';
    restartBanner = `<span class="setup-pending is-${restartUi.notice.tone}" role="status">${esc(restartUi.notice.message)}${cmdHtml}</span>`;
  } else if (restartRequired) {
    restartBanner = '<span class="setup-pending">配置已保存，待重启核心生效 <button type="button" class="setup-restart-btn is-primary" data-restart-core>立即重启核心</button></span>';
  }
  return `<section class="settings" aria-labelledby="settings-title">
    <div class="desk-head"><h2 id="settings-title">设置${restartBanner}</h2></div>
    <nav class="tabs" aria-label="设置分页">${SETTINGS_TABS.map(([key, label]) => `<button type="button" data-settings-tab="${key}" aria-current="${tab === key ? 'page' : 'false'}">${label}</button>`).join('')}</nav>
    <div class="settings-body">${content}</div>
  </section>`;
}

/** 代办离执行还有多久：「3 分钟后」「即将」 */
function countdown(executeAt: string, now: number): string {
  const minutes = Math.ceil((Date.parse(executeAt) - now) / 60_000);
  return minutes > 0 ? `${minutes} 分钟后` : '即将';
}

/** 代办的状态说法 */
const POLICY_STATUS: Record<PolicyAction['status'], string> = { scheduled: '准备代办', done: '已代办', revoked: '已撤销', skipped: '没有代办' };

/**
 * 「等你处理」上方的「总管准备代办」：到期前可以撤销；没有时为空串。
 * @param label 任务 id → 编号
 */
export function pendingPolicyHtml(actions: PolicyAction[], label: (workItemId: string) => string, now: number): string {
  const scheduled = actions.filter(action => action.status === 'scheduled').sort((a, b) => a.executeAt.localeCompare(b.executeAt));
  if (!scheduled.length) return '';
  return `<section class="policy-pending" aria-label="总管准备代办">
    <p class="policy-pending-title">总管准备按审批规则代办 ${scheduled.length} 件，到期前可以撤销</p>
    <ul>${scheduled.map(action => `<li><button type="button" class="n link" data-task="${esc(action.workItemId)}">${esc(label(action.workItemId))}</button>
      <span>${esc(POLICY_ACTION_TEXT[action.action])} · 规则「${esc(POLICY_RULE_NAMES[action.rule])}」</span>
      <span class="policy-when">${esc(countdown(action.executeAt, now))}执行</span>
      <button type="button" class="btn-line" data-policy-revoke="${esc(action.id)}">撤销</button>
      <details><summary>为什么</summary><ul class="advice-basis">${action.conditions.map(c => `<li>${esc(c)}</li>`).join('')}</ul></details></li>`).join('')}</ul>
  </section>`;
}

/**
 * 设置里的「审批规则」：每类待决定事项一行，各项目一列；能打开的给开关，只能你决定的与锁定的写明。
 * 下面是最近的代办记录。
 * @param busy 正在保存的「项目:规则」
 */
export function rulesHtml(data: Policies | undefined, projects: ProjectSummary[], label: (workItemId: string) => string, now: number, busy?: string, error?: string): string {
  if (!data) return `<div class="empty"><p class="empty-title">${error ? '无法读取审批规则' : '正在读取审批规则…'}</p>${error ? `<p class="empty-text">${esc(error)}</p>` : ''}</div>`;
  const on = new Map(data.policies.map(p => [`${p.projectId}:${p.rule}`, p.enabled]));
  const head = `<tr><th>类别</th><th>条件</th>${projects.map(p => `<th>${esc(p.name)}</th>`).join('')}</tr>`;
  const rows = data.catalog.map(entry => `<tr${entry.locked ? ' class="is-locked"' : ''}><th scope="row">${esc(entry.category)}</th><td>${esc(entry.condition)}</td>${projects.map(project => {
    if (!entry.rule) return `<td class="rule-fixed">${entry.locked ? '锁定 · 你批准' : '你批准'}</td>`;
    const key = `${project.id}:${entry.rule}`;
    return `<td><label class="rule-toggle"><input type="checkbox" data-policy-toggle="${esc(key)}"${on.get(key) ? ' checked' : ''}${busy === key ? ' disabled' : ''}><span>${on.get(key) ? '总管代办' : '你批准'}</span></label></td>`;
  }).join('')}</tr>`).join('');
  const log = data.actions.slice(0, 30).map(action => `<li class="policy-log is-${action.status}">
      <time class="n">${esc(new Date(action.createdAt).toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' }))}</time>
      <button type="button" class="n link" data-task="${esc(action.workItemId)}">${esc(label(action.workItemId))}</button>
      <span>${esc(POLICY_ACTION_TEXT[action.action])} · 「${esc(POLICY_RULE_NAMES[action.rule])}」</span>
      <span class="policy-status">${esc(POLICY_STATUS[action.status])}${action.status === 'scheduled' ? ` · ${esc(countdown(action.executeAt, now))}执行` : ''}${action.reason ? `：${esc(action.reason)}` : ''}</span>
      ${action.status === 'scheduled' ? `<button type="button" class="btn-line" data-policy-revoke="${esc(action.id)}">撤销</button>` : ''}
    </li>`).join('');
  return `<p class="setup-note">条件由核心按写死的规则判定，不由模型判定；默认全部「你批准」，按项目逐条打开。代办先登记，5 分钟后再核对一次才执行，期间可以撤销；决定人记为规则，进时间线。</p>
    ${error ? `<p class="orders-notice is-error" role="alert">${esc(error)}</p>` : ''}
    <div class="rules-wrap"><table class="rules">${head}${rows}</table></div>
    <section class="slot"><h3 class="slot-title">最近的代办<span class="count">${data.actions.length}</span></h3>${log ? `<ul class="policy-logs">${log}</ul>` : '<p class="setup-empty">还没有代办</p>'}</section>`;
}
