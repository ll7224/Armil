/**
 * 驾驶舱三引擎自主协作 UI 纯渲染模块（CD-04 / CD-05）。
 *
 * 严格遵循 desktop/DESIGN.md：
 * - 90% 中性灰留白 + 10% 克制语义色（仅用 4 种语义色：等我=红、运行中=信号蓝、已结束=灰、失败=墨粗）；
 * - 复用右侧分屏工作台承载子会话透视（绝不开第 4 栏），对话内联卡片、Dock 条、冒泡审批卡与侧栏父子收拢均保持轻量无装饰；
 * - 零 DOM 依赖、纯字符串输出，便于独立单测与 DOM 快照断言。
 */
import {
  delegationModeLabel,
  delegationStatusLabel,
  engineLabel,
  formatDelegationElapsed,
  isActiveDelegationStatus,
  shortModelLabel,
  type CockpitAgent,
  type DelegationPendingApproval,
  type DelegationRecord,
  type SessionCollaborationState,
} from '../cockpit.js';
import type { SessionCollaborationPolicyInput, StageApproval } from '../types.js';
import type { WorkbenchDelegationTab } from '../workbench.js';
import { esc } from './dom.js';
import { agentEngineClass, agentEngineIcon, ICONS } from './icons.js';
import { questionCardHtml, type QuestionDraft } from './question-card.js';

function statusToneClass(d: Pick<DelegationRecord, 'status' | 'readonlyBreachFiles'>): string {
  if (d.readonlyBreachFiles && d.readonlyBreachFiles.length > 0) return 'is-needs-me';
  if (d.status === 'waiting_approval' || d.status === 'rate_limited') return 'is-needs-me';
  if (d.status === 'running' || d.status === 'queued') return 'is-running';
  if (d.status === 'failed') return 'is-failed';
  return 'is-ended';
}

function agentDisplay(agents: readonly CockpitAgent[], agentId: string, engine: string): { name: string; engine: string; agent?: CockpitAgent } {
  const found = agents.find(a => a.id === agentId);
  return {
    name: found?.name ?? agentId,
    engine: found?.engine ?? engine,
    agent: found,
  };
}

function singleLineExcerpt(text: string | undefined, max = 140): string {
  if (!text) return '';
  const clean = text.replace(/\s+/g, ' ').trim();
  return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean;
}

export interface DelegationWorkbenchRenderOptions {
  tab: WorkbenchDelegationTab;
  agents: readonly CockpitAgent[];
  roundsHtml: string;
  renderApprovalCard: (approval: StageApproval, stageId: string, attempt: number, delegationId: string) => string;
  busy?: boolean;
  nowMs?: number;
}

export interface DelegationWorkbenchParts {
  headHtml: string;
  scrollBodyHtml: string;
  approvalsHtml: string;
  footerHtml: string;
}

export function buildDelegationWorkbenchParts(opts: DelegationWorkbenchRenderOptions): DelegationWorkbenchParts {
  const { tab, agents, roundsHtml, renderApprovalCard, busy = false, nowMs = Date.now() } = opts;
  const del = tab.delegation;
  const status = del?.status ?? 'running';
  const info = agentDisplay(agents, tab.targetAgentId, tab.targetEngine);
  const tone = del ? statusToneClass(del) : 'is-running';
  const elapsed = del ? formatDelegationElapsed(del, nowMs) : '0s';
  const modelText = del?.targetModel ? shortModelLabel(info.agent?.models ?? [], del.targetModel) : '';
  const modeText = delegationModeLabel(tab.mode);
  const recheckTag = del && del.continuedFromRun > 0
    ? `<span class="dlg-pill is-muted">第 ${del.continuedFromRun + 1} 次复检</span>`
    : '';
  const breachFiles = del?.readonlyBreachFiles ?? [];
  const isActive = isActiveDelegationStatus(status);
  const canDiff = Boolean(del && (del.changedFilesCount > 0 || breachFiles.length > 0 || (del.beforeTree && del.afterTree && del.beforeTree !== del.afterTree)));
  const canReassign = status === 'rate_limited' || status === 'failed' || status === 'cancelled';
  const otherAgents = agents.filter(a => a.id !== tab.targetAgentId);

  const headerHtml = `<header class="wb-dlg-head">
    <div class="wb-dlg-head-main">
      <div class="wb-dlg-title-row">
        <span class="agent-engine-mark ${agentEngineClass(info.engine)}" aria-hidden="true">${agentEngineIcon(info.engine)}</span>
        <strong class="wb-dlg-title">${esc(tab.title)}</strong>
        <span class="dlg-status-pill ${tone}" data-wb-dlg-status>${esc(delegationStatusLabel(status))}</span>
      </div>
      <div class="wb-dlg-meta">
        <span>${esc(info.name)}</span>
        ${engineLabel(info.engine) !== info.name ? `<span class="wb-dlg-sep" aria-hidden="true">·</span><span>${esc(engineLabel(info.engine))}</span>` : ''}
        ${modelText ? `<span class="wb-dlg-sep" aria-hidden="true">·</span><span class="n">${esc(modelText)}</span>` : ''}
        <span class="wb-dlg-sep" aria-hidden="true">·</span>
        <span class="dlg-pill ${tab.mode === 'write' ? 'is-write' : 'is-readonly'}">${esc(modeText)}</span>
        ${recheckTag}
        <span class="wb-dlg-sep" aria-hidden="true">·</span>
        <span class="n" data-dlg-elapsed="${esc(tab.delegationId)}">${esc(elapsed)}</span>
      </div>
    </div>
    <div class="wb-dlg-head-actions">
      ${canDiff ? `<button type="button" class="btn-line wb-dlg-btn" data-dlg-diff="${esc(tab.delegationId)}">查看本次改动 ›</button>` : ''}
      ${isActive ? `<button type="button" class="btn-line wb-dlg-btn" data-dlg-cancel="${esc(tab.delegationId)}"${busy ? ' disabled' : ''}>取消</button>` : ''}
    </div>
  </header>`;

  const breachBannerHtml = breachFiles.length > 0
    ? `<div class="wb-dlg-alert is-needs-me" role="alert" data-wb-dlg-breach>
        <div class="wb-dlg-alert-text">只读子任务检测到工作区改动（${breachFiles.length} 个文件）：${esc(breachFiles.slice(0, 5).join('、'))}${breachFiles.length > 5 ? '…' : ''}</div>
        <button type="button" class="btn-line wb-dlg-btn" data-dlg-diff="${esc(tab.delegationId)}">检查改动 ›</button>
      </div>`
    : '';

  const errorBannerHtml = tab.error
    ? `<div class="wb-dlg-alert is-failed" role="alert">${esc(tab.error)}</div>`
    : del?.error && (status === 'failed' || status === 'rate_limited')
      ? `<div class="wb-dlg-alert ${status === 'rate_limited' ? 'is-needs-me' : 'is-failed'}" role="alert">
          <div class="wb-dlg-alert-text">${esc(del.error)}</div>
          ${canReassign && otherAgents.length > 0 ? `<div class="wb-dlg-reassign-row">
            <label class="wb-dlg-reassign-label">一键改派：</label>
            ${otherAgents.map(a => `<button type="button" class="btn-line wb-dlg-btn" data-dlg-reassign="${esc(tab.delegationId)}" data-dlg-target="${esc(a.id)}"${busy ? ' disabled' : ''}>${esc(a.name)}</button>`).join('')}
          </div>` : ''}
        </div>`
      : '';

  const pendingApprovals = tab.item?.session.approvals.filter(a => a.status === 'pending') ?? [];
  const childStageId = tab.item?.stage.id ?? tab.childStageId;
  const childAttempt = tab.item?.stage.attempts ?? 1;
  const approvalsHtml = pendingApprovals.length > 0
    ? `<div class="wb-dlg-approvals" data-wb-dlg-approvals>${pendingApprovals.map(a => renderApprovalCard(a, childStageId, childAttempt, tab.delegationId)).join('')}</div>`
    : '';

  const scrollBodyHtml = tab.loading && !tab.item
    ? '<p class="wb-dlg-empty">正在加载子会话记录…</p>'
    : roundsHtml
      ? `<div class="wb-dlg-rounds" data-wb-dlg-rounds>${roundsHtml}</div>`
      : '<p class="wb-dlg-empty">子会话已创建，等待首轮输出…</p>';

  const canFollowup = Boolean(tab.item && !tab.item.workItem.archivedAt && status !== 'cancelled');
  const footerHtml = canFollowup
    ? `<form class="wb-dlg-compose" data-wb-dlg-compose data-dlg-id="${esc(tab.delegationId)}" data-child-stage-id="${esc(childStageId)}">
        <input type="text" class="wb-dlg-input" name="body" data-wb-dlg-input placeholder="直接向子任务 ${esc(info.name)} 追问或补充…" maxlength="4000"${busy ? ' disabled' : ''}>
        <button type="submit" class="btn-ink wb-dlg-send"${busy ? ' disabled' : ''}>发送</button>
      </form>`
    : '';

  return {
    headHtml: `${headerHtml}${breachBannerHtml}${errorBannerHtml}`,
    scrollBodyHtml,
    approvalsHtml,
    footerHtml,
  };
}

/**
 * CD-04：右侧分屏工作台内的「子会话透视」视图。
 * 复用主对话轮次渲染与文件引用链接，底部提供审批/追问/取消/改派/改动 Diff 入口。
 */
export function delegationWorkbenchHtml(opts: DelegationWorkbenchRenderOptions): string {
  const parts = buildDelegationWorkbenchParts(opts);
  return `<div class="wb-dlg-shell" data-wb-delegation="${esc(opts.tab.delegationId)}">
    <div data-wb-dlg-head-slot>${parts.headHtml}</div>
    <div class="wb-dlg-scroll" data-wb-dlg-scroll>${parts.scrollBodyHtml}</div>
    <div data-wb-dlg-approvals-slot>${parts.approvalsHtml}</div>
    <div data-wb-dlg-compose-slot>${parts.footerHtml}</div>
  </div>`;
}

/**
 * CD-05：主对话流中的内联子任务卡片（单条卡片，或同轮 2-3 条并发只读时自动套分组外框）。
 */
export function delegationFeedCardsHtml(
  delegations: readonly DelegationRecord[],
  agents: readonly CockpitAgent[],
  opts: { activeDelegationId?: string; expandedConclusionIds?: ReadonlySet<string>; busy?: boolean; nowMs?: number } = {},
): string {
  if (!delegations.length) return '';
  const nowMs = opts.nowMs ?? Date.now();
  const busy = Boolean(opts.busy);

  const renderSingleCard = (d: DelegationRecord): string => {
    const info = agentDisplay(agents, d.targetAgentId, d.targetEngine);
    const tone = statusToneClass(d);
    const isActive = isActiveDelegationStatus(d.status);
    const isSelected = opts.activeDelegationId === d.id;
    const elapsed = formatDelegationElapsed(d, nowMs);
    const modeText = delegationModeLabel(d.mode);
    const modelText = d.targetModel ? shortModelLabel(info.agent?.models ?? [], d.targetModel) : '';
    const breachCount = d.readonlyBreachFiles?.length ?? 0;
    const hasDiff = d.changedFilesCount > 0 || breachCount > 0;
    const canReassign = d.status === 'rate_limited' || d.status === 'failed';
    const otherAgents = canReassign ? agents.filter(a => a.id !== d.targetAgentId) : [];

    let bodyHtml = '';
    if (breachCount > 0) {
      bodyHtml += `<div class="dlg-card-breach" role="alert">只读越权：修改了 ${breachCount} 个文件（${esc(d.readonlyBreachFiles!.slice(0, 3).join('、'))}${breachCount > 3 ? '…' : ''}）</div>`;
    }
    if (isActive && d.livePreview) {
      bodyHtml += `<p class="dlg-card-preview">${esc(singleLineExcerpt(d.livePreview, 150))}</p>`;
    } else if (d.status === 'failed' || d.status === 'rate_limited') {
      if (d.error) bodyHtml += `<p class="dlg-card-error">${esc(singleLineExcerpt(d.error, 180))}</p>`;
    } else if (d.conclusion) {
      const expanded = Boolean(opts.expandedConclusionIds?.has(d.id));
      const excerpt = singleLineExcerpt(d.conclusion, 160);
      const needsToggle = d.conclusion.trim().length > 160 || d.conclusion.includes('\n');
      bodyHtml += needsToggle
        ? `<details class="dlg-card-conclusion" data-dlg-conclusion="${esc(d.id)}"${expanded ? ' open' : ''}><summary>${esc(excerpt)}</summary><pre class="dlg-card-conclusion-full">${esc(d.conclusion)}</pre></details>`
        : `<p class="dlg-card-summary">${esc(excerpt)}</p>`;
    }

    const actions: string[] = [
      `<button type="button" class="dlg-card-action" data-dlg-open="${esc(d.id)}">在右侧透视 ›</button>`,
    ];
    if (hasDiff) {
      actions.push(`<button type="button" class="dlg-card-action" data-dlg-diff="${esc(d.id)}">查看改动（${d.changedFilesCount || breachCount}）›</button>`);
    }
    if (isActive) {
      actions.push(`<button type="button" class="dlg-card-action is-danger" data-dlg-cancel="${esc(d.id)}"${busy ? ' disabled' : ''}>取消</button>`);
    }
    if (canReassign && otherAgents.length > 0) {
      actions.push(
        `<span class="dlg-reassign-group">${otherAgents.slice(0, 2).map(a =>
          `<button type="button" class="dlg-card-action is-accent" data-dlg-reassign="${esc(d.id)}" data-dlg-target="${esc(a.id)}"${busy ? ' disabled' : ''}>改派 ${esc(a.name)}</button>`,
        ).join('')}</span>`,
      );
    }

    return `<div class="dlg-card ${tone}${isSelected ? ' is-selected' : ''}" data-dlg-card="${esc(d.id)}" data-dlg-status="${esc(d.status)}">
      <div class="dlg-card-head">
        <div class="dlg-card-who">
          <span class="agent-engine-mark ${agentEngineClass(info.engine)}" aria-hidden="true">${agentEngineIcon(info.engine)}</span>
          <span class="dlg-card-agent">${esc(info.name)}</span>
          ${modelText ? `<span class="dlg-pill is-muted n">${esc(modelText)}</span>` : ''}
          <span class="dlg-pill ${d.mode === 'write' ? 'is-write' : 'is-readonly'}">${esc(modeText)}</span>
          ${d.continuedFromRun > 0 ? `<span class="dlg-pill is-muted">第 ${d.continuedFromRun + 1} 次复检</span>` : ''}
          <span class="dlg-card-title">${esc(d.title)}</span>
        </div>
        <div class="dlg-card-right">
          <span class="dlg-status-pill ${tone}">${esc(delegationStatusLabel(d.status))}</span>
          <span class="dlg-card-elapsed n" data-dlg-elapsed="${esc(d.id)}">${esc(elapsed)}</span>
        </div>
      </div>
      ${bodyHtml}
      <div class="dlg-card-foot">${actions.join('')}</div>
    </div>`;
  };

  if (delegations.length >= 2) {
    const doneCount = delegations.filter(d => !isActiveDelegationStatus(d.status)).length;
    return `<div class="dlg-parallel-group" data-dlg-parallel-group>
      <div class="dlg-parallel-head">
        <span class="dlg-parallel-icon" aria-hidden="true">${ICONS.collab}</span>
        <span>并行协作（${doneCount}/${delegations.length}）</span>
      </div>
      <div class="dlg-parallel-list">${delegations.map(renderSingleCard).join('')}</div>
    </div>`;
  }
  return `<div class="dlg-single-wrap">${renderSingleCard(delegations[0])}</div>`;
}

/**
 * CD-05：输入框上方轻量化协作停靠条（Collaboration Dock Bar）。
 * 未开启协作且无活跃/受阻/暂停状态时返回空字符串（零占位），可与 Goal Dock Bar 整齐叠放。
 */
export function collaborationDockBarHtml(
  collab: SessionCollaborationState | undefined,
  agents: readonly CockpitAgent[],
  opts: { busy?: boolean; nowMs?: number } = {},
): string {
  if (!collab) return '';
  const active = collab.delegations.filter(d => isActiveDelegationStatus(d.status));
  const undelivered = collab.delegations.filter(d => !d.deliveredToParent && !isActiveDelegationStatus(d.status));
  const show = Boolean(
    active.length > 0
    || collab.waitingForDelegations
    || collab.autoResumePaused
    || collab.blockedReason
    || collab.pendingRestartNotice,
  );
  if (!show) return '';

  const busy = Boolean(opts.busy);
  const nowMs = opts.nowMs ?? Date.now();
  const toneClass = collab.blockedReason
    ? (collab.blockedReason === 'consecutive_failures' ? 'is-failed' : 'is-needs-me')
    : active.length > 0
      ? 'is-running'
      : 'is-ended';

  let summaryHtml = '';
  if (collab.blockedReason) {
    summaryHtml = esc(collab.blockedDetail || '协作已暂停，等待你的决定');
  } else if (collab.autoResumePaused) {
    summaryHtml = esc(
      undelivered.length > 0
        ? `自动续跑已暂停 · ${undelivered.length} 个子任务结果已就绪`
        : '自动续跑已暂停 · 子任务结束后不会自动唤醒主 Agent',
    );
  } else if (active.length > 0) {
    const names = active.map(d => agentDisplay(agents, d.targetAgentId, d.targetEngine).name).join('、');
    const firstElapsed = formatDelegationElapsed(active[0], nowMs);
    summaryHtml = `等待子任务 ${esc(names)}（${active.length} 个运行中 · <span class="n" data-collab-dock-elapsed="${esc(active[0].id)}">${esc(firstElapsed)}</span>）`;
  } else if (collab.pendingRestartNotice) {
    summaryHtml = esc(collab.pendingRestartNotice);
  } else {
    summaryHtml = '等待子任务结果回传…';
  }

  const quotaChip = `<span class="collab-dock-quota n" title="本次协作链已委派次数 / 上限">${collab.activeChainUsed}/${collab.activeChainLimit}</span>`;

  const actions: string[] = [];
  if (collab.blockedReason === 'limit_reached') {
    actions.push(`<button type="button" class="collab-dock-btn is-primary" data-collab-extend="6"${busy ? ' disabled' : ''}>追加 6 次并继续</button>`);
  }
  if (collab.autoResumePaused) {
    actions.push(`<button type="button" class="collab-dock-btn is-primary" data-collab-pause="false"${busy ? ' disabled' : ''}>${undelivered.length > 0 ? '交回主 Agent 继续' : '恢复自动续跑'}</button>`);
  } else if (active.length > 0 || collab.waitingForDelegations) {
    actions.push(`<button type="button" class="collab-dock-btn" data-collab-pause="true"${busy ? ' disabled' : ''}>暂停自动续跑</button>`);
  }
  if (active.length > 0) {
    actions.push(`<button type="button" class="collab-dock-btn is-danger" data-collab-cancel-all${busy ? ' disabled' : ''}>取消全部</button>`);
  }

  return `<div class="collab-dock-bar ${toneClass}" data-collab-dock-bar role="status">
    <div class="collab-dock-main">
      <span class="collab-dock-icon" aria-hidden="true">${ICONS.collab}</span>
      <span class="collab-dock-text">${summaryHtml}</span>
      ${quotaChip}
    </div>
    ${actions.length ? `<div class="collab-dock-actions">${actions.join('')}</div>` : ''}
  </div>`;
}

/**
 * CD-05：主对话输入框上方双向冒泡的子任务安全审批 / 结构化提问卡片。
 */
export function delegationApprovalCardsHtml(
  approvals: readonly DelegationPendingApproval[] | undefined,
  agents: readonly CockpitAgent[],
  opts: {
    busy?: boolean;
    questionDrafts?: ReadonlyMap<string, ReadonlyMap<string, QuestionDraft>>;
    rejectionDrafts?: ReadonlyMap<string, string>;
  } = {},
): string {
  if (!approvals || !approvals.length) return '';
  const busy = Boolean(opts.busy);
  const disabledAttr = busy ? ' disabled' : '';
  return approvals.map(item => {
    const info = agentDisplay(agents, item.targetAgentId, item.targetEngine);
    const attempt = item.childAttempt ?? 1;
    if (item.questions && item.questions.length > 0) {
      const stageApproval: StageApproval = {
        id: item.approvalId,
        tool: item.tool,
        detail: item.detail ?? '',
        at: item.createdAt,
        status: 'pending',
        questions: item.questions,
      };
      const baseAttrs = `data-approval-id="${esc(item.approvalId)}" data-child-stage-id="${esc(item.childStageId)}" data-child-attempt="${attempt}"`;
      return `<div class="dlg-bubble-approval is-question" data-dlg-bubble-approval="${esc(item.approvalId)}" data-child-stage-id="${esc(item.childStageId)}" data-child-attempt="${attempt}" data-dlg-id="${esc(item.delegationId)}">
        <div class="dlg-bubble-badge">
          <span class="agent-engine-mark ${agentEngineClass(info.engine)}" aria-hidden="true">${agentEngineIcon(info.engine)}</span>
          <span>子任务 ${esc(info.name)} · ${esc(item.title)} 向你提问</span>
          <button type="button" class="dlg-bubble-inspect" data-dlg-open="${esc(item.delegationId)}">在右侧透视 ›</button>
        </div>
        ${questionCardHtml(stageApproval, info.name, opts.questionDrafts?.get(item.approvalId) ?? new Map(), {
          disabledAttr,
          submitAttrs: `data-dlg-approve="allow" ${baseAttrs}`,
          skipAttrs: `data-dlg-approve="deny" ${baseAttrs}`,
        })}
      </div>`;
    }
    const rejectionDraft = opts.rejectionDrafts?.get(item.approvalId) ?? '';
    return `<div class="dlg-bubble-approval" data-approval-card="${esc(item.approvalId)}" data-dlg-bubble-approval="${esc(item.approvalId)}" data-child-stage-id="${esc(item.childStageId)}" data-child-attempt="${attempt}" data-dlg-id="${esc(item.delegationId)}" role="alert">
      <div class="dlg-bubble-badge">
        <span class="agent-engine-mark ${agentEngineClass(info.engine)}" aria-hidden="true">${agentEngineIcon(info.engine)}</span>
        <span>子任务 ${esc(info.name)} 等你批准 · ${esc(item.title)}</span>
        <button type="button" class="dlg-bubble-inspect" data-dlg-open="${esc(item.delegationId)}">在右侧透视 ›</button>
      </div>
      <div class="dlg-bubble-body">
        <span class="dlg-bubble-tool">${esc(item.tool)}</span>
        ${item.detail ? `<code class="dlg-bubble-detail">${esc(item.detail)}</code>` : ''}
      </div>
      <label class="sr" for="dlg-approval-msg-${esc(item.approvalId)}">拒绝说明</label>
      <textarea id="dlg-approval-msg-${esc(item.approvalId)}" class="dlg-bubble-note" data-approval-message rows="2" maxlength="2000" placeholder="拒绝时说明原因"${disabledAttr}>${esc(rejectionDraft)}</textarea>
      <div class="dlg-bubble-actions">
        <button type="button" class="btn-grease" data-dlg-approve="allow" data-approval-id="${esc(item.approvalId)}" data-child-stage-id="${esc(item.childStageId)}" data-child-attempt="${attempt}"${busy ? ' disabled' : ''}>允许这一次</button>
        <button type="button" class="btn-line" data-dlg-approve="deny" data-approval-id="${esc(item.approvalId)}" data-child-stage-id="${esc(item.childStageId)}" data-child-attempt="${attempt}"${busy ? ' disabled' : ''}>拒绝并说明</button>
      </div>
    </div>`;
  }).join('');
}

/**
 * CD-05：左侧会话列表的父子收拢条目（默认折叠，点开可直达右侧子会话透视）。
 */
export function sidebarChildDelegationsHtml(
  parentWorkItemId: string,
  collab: SessionCollaborationState | undefined,
  agents: readonly CockpitAgent[],
  expanded: boolean,
): string {
  if (!collab || !collab.delegations.length) return '';
  const active = collab.delegations.filter(d => isActiveDelegationStatus(d.status));
  const needsMe = collab.delegations.filter(d => d.status === 'waiting_approval' || d.status === 'rate_limited' || Boolean(d.readonlyBreachFiles?.length));
  const summaryAgent = active[0] ?? needsMe[0] ?? collab.delegations.at(-1)!;
  const info = agentDisplay(agents, summaryAgent.targetAgentId, summaryAgent.targetEngine);
  const badgeText = needsMe.length > 0
    ? `↗ ${info.name} ${delegationStatusLabel(needsMe[0].status)}`
    : active.length > 0
      ? `↗ ${info.name} 运行中${active.length > 1 ? ` +${active.length - 1}` : ''}`
      : `↗ ${collab.delegations.length} 个子任务`;
  const tone = needsMe.length > 0 ? 'is-needs-me' : active.length > 0 ? 'is-running' : 'is-ended';

  const listHtml = expanded
    ? `<ul class="session-child-list" data-sidebar-child-list="${esc(parentWorkItemId)}">${collab.delegations.map(d => {
      const childInfo = agentDisplay(agents, d.targetAgentId, d.targetEngine);
      const childTone = statusToneClass(d);
      return `<li class="session-child-item"><button type="button" class="session-child-btn ${childTone}" data-sidebar-open-dlg="${esc(d.id)}" data-parent-id="${esc(parentWorkItemId)}" title="${esc(`${childInfo.name} · ${d.title}`)}"><span class="session-child-dot" aria-hidden="true"></span><span class="session-child-agent">${esc(childInfo.name)}</span><span class="session-child-title">${esc(d.title)}</span><span class="session-child-state">${esc(delegationStatusLabel(d.status))}</span></button></li>`;
    }).join('')}</ul>`
    : '';

  return `<div class="session-child-wrap" data-sidebar-children="${esc(parentWorkItemId)}">
    <button type="button" class="session-child-toggle ${tone}" data-sidebar-toggle-children="${esc(parentWorkItemId)}" aria-expanded="${expanded ? 'true' : 'false'}">
      <span class="session-child-caret" aria-hidden="true">${expanded ? '▾' : '▸'}</span>
      <span class="session-child-badge">${esc(badgeText)}</span>
    </button>
    ${listHtml}
  </div>`;
}

/**
 * CD-05：输入框底部 `⇄ 协作` 按钮与轻量配置气泡（支持新建页与已开启会话热切换）。
 */
export function collaborationComposerControlHtml(opts: {
  scope: 'new' | 'session';
  policy: SessionCollaborationPolicyInput;
  agents: readonly CockpitAgent[];
  popoverOpen: boolean;
  disabled?: boolean;
  activeCount?: number;
}): string {
  const { scope, policy, agents, popoverOpen, disabled = false, activeCount = 0 } = opts;
  const enabled = Boolean(policy.enabled);
  const maxPerChain = policy.maxDelegationsPerChain ?? 6;
  const allowedSet = policy.allowedAgentIds?.length ? new Set(policy.allowedAgentIds) : undefined;
  const checkedCount = agents.filter(a => !allowedSet || allowedSet.has(a.id)).length;
  const label = enabled
    ? activeCount > 0 ? `协作 · ${activeCount}` : '协作'
    : '协作';

  const popoverHtml = popoverOpen
    ? `<div class="collab-popover" data-collab-popover="${scope}" role="dialog" aria-label="自主协作配置">
        <div class="collab-popover-head">
          <strong>自主协作</strong>
          <label class="collab-switch">
            <input type="checkbox" data-collab-toggle-enabled="${scope}"${enabled ? ' checked' : ''}${disabled ? ' disabled' : ''}>
            <span>${enabled ? '已开启' : '未开启'}</span>
          </label>
        </div>
        <div class="collab-popover-section">
          <div class="collab-popover-label">允许委派的本机 Agent</div>
          <div class="collab-agent-list">${agents.map(a => {
            const checked = !allowedSet || allowedSet.has(a.id);
            const soleChecked = checked && checkedCount === 1 && agents.length > 1;
            return `<label class="collab-agent-opt"${soleChecked ? ' title="至少保留一个可委派的 Agent"' : ''}><input type="checkbox" data-collab-agent-opt="${scope}" value="${esc(a.id)}"${checked ? ' checked' : ''}${disabled || soleChecked ? ' disabled' : ''}><span class="agent-engine-mark ${agentEngineClass(a.engine)}" aria-hidden="true">${agentEngineIcon(a.engine)}</span><span>${esc(a.name)}</span><span class="collab-agent-eng">${esc(engineLabel(a.engine))}</span></label>`;
          }).join('')}</div>
        </div>
        <label class="collab-popover-limit">
          <span>单链委派上限</span>
          <input type="number" min="1" max="50" step="1" class="n" data-collab-limit-input="${scope}" value="${maxPerChain}"${disabled ? ' disabled' : ''}>
          <span>次</span>
        </label>
        <div class="collab-popover-templates">
          <span class="collab-popover-label">快捷套用协作模板</span>
          <div class="collab-template-btns">
            <button type="button" class="btn-line" data-collab-insert-skill="collab-verify" data-collab-scope="${scope}">/collab-verify 兜底校验</button>
            <button type="button" class="btn-line" data-collab-insert-skill="collab-dual-review" data-collab-scope="${scope}">/collab-dual-review 双引擎复核</button>
          </div>
        </div>
      </div>`
    : '';

  return `<div class="collab-control-wrap" data-collab-control="${scope}">
    <button type="button" class="composer-pill-btn collab-toggle-btn${enabled ? ' is-active' : ''}" data-collab-open-popover="${scope}" aria-expanded="${popoverOpen ? 'true' : 'false'}" aria-haspopup="dialog" title="自主协作设置（允许 Agent 自动委派其他本机引擎）"${disabled ? ' disabled' : ''}>
      <span class="composer-pill-icon" aria-hidden="true">${ICONS.collab}</span>
      <span>${esc(label)}</span>
    </button>
    ${popoverHtml}
  </div>`;
}

/**
 * CD-05：409 ACTIVE_DELEGATIONS 行内确认条（禁止 window.confirm）。
 */
export function activeDelegationsConfirmHtml(pending: {
  actionLabel: string;
  activeDelegations: Array<{ id: string; title: string; targetAgentId: string; status: string }>;
} | undefined, busy = false): string {
  if (!pending) return '';
  const names = pending.activeDelegations.map(d => `${d.targetAgentId}（${d.title}）`).join('、');
  return `<div class="collab-guard-confirm" data-collab-guard-confirm role="alert">
    <div class="collab-guard-text">当前有 ${pending.activeDelegations.length} 个协作子任务仍在运行（${esc(names)}）。是否先中止这些子任务并继续「${esc(pending.actionLabel)}」？</div>
    <div class="collab-guard-actions">
      <button type="button" class="btn-ink" data-collab-guard-proceed${busy ? ' disabled' : ''}>停止子任务并继续</button>
      <button type="button" class="btn-line" data-collab-guard-dismiss${busy ? ' disabled' : ''}>取消</button>
    </div>
  </div>`;
}
