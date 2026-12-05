/**
 * 驾驶舱三引擎自主协作 UI 纯渲染模块（CD-04 / CD-05 / B+C 融合改版）。
 *
 * 严格遵循 desktop/DESIGN.md 与 craft-floor：
 * - 90% 中性灰留白 + 10% 克制强调色（信号蓝=运行/当前策略、静默红=等我/漏检告警、墨黑/浅灰=完结）；
 * - 全边框平实容器（无单侧彩色竖条、无渐变、无嵌套卡片），图标采用统一 1.5px 线宽内联 SVG；
 * - 策略化配置彻底替代向输入框正文塞 `/collab-*` 文本，支持为兜底校验 / 双引擎复核直接指定 SOTA 强模型与推理强度；
 * - 顶栏脉冲胶囊 + 右侧分屏工作台「协作链路」时间线 + 轮次工序进度条与漏检一键补派，让是否协作 100% 可感知；
 * - 零 DOM 依赖、纯字符串输出，便于独立单测与 DOM 快照断言。
 */
import {
  collaborationStrategyLabel,
  delegationModeLabel,
  delegationStatusLabel,
  engineLabel,
  formatDelegationElapsed,
  formatReviewerBadgeLabel,
  isActiveDelegationStatus,
  normalizeCollaborationStrategyUi,
  resolveEffectiveReviewers,
  reviewerEffortOptions,
  shortModelLabel,
  type CockpitAgent,
  type DelegationPendingApproval,
  type DelegationRecord,
  type SessionCollaborationState,
  type SessionRound,
} from '../cockpit.js';
import type {
  CollaborationReviewerSpec,
  CollaborationStrategy,
  SessionCollaborationPolicyInput,
  StageApproval,
} from '../types.js';
import type { WorkbenchDelegationTab } from '../workbench.js';
import { esc } from './dom.js';
import { agentEngineClass, agentEngineIcon, ICONS } from './icons.js';
import { questionCardHtml, type QuestionDraft } from './question-card.js';

const SVG_CHECK = '<svg viewBox="0 0 18 18" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m4.2 9.4 3.1 3.1 6.5-6.8"/></svg>';
const SVG_ALERT = '<svg viewBox="0 0 18 18" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="9" cy="9" r="6.5"/><path d="M9 6v3.5M9 12.2h.01"/></svg>';
const SVG_CHEV_RIGHT = '<svg viewBox="0 0 18 18" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m7 5 4 4-4 4"/></svg>';
const SVG_CHEV_DOWN = '<svg viewBox="0 0 18 18" width="12" height="12" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m5 7 4 4 4-4"/></svg>';
const SVG_RETURN = '<svg viewBox="0 0 18 18" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M13.5 4.5v5a2 2 0 0 1-2 2h-7m0 0 2.8-2.8M4.5 11.5l2.8 2.8"/></svg>';

function strategyDiagramSvg(strategy: CollaborationStrategy): string {
  if (strategy === 'auto') {
    return '<svg class="collab-topo-svg" width="84" height="20" viewBox="0 0 84 20" fill="none" stroke="currentColor" stroke-width="1.5" aria-hidden="true"><circle cx="10" cy="10" r="3.6" fill="currentColor"/><path d="M16 10h24" stroke-dasharray="3 3" opacity="0.65"/><circle cx="46" cy="10" r="3.2" opacity="0.65"/></svg>';
  }
  if (strategy === 'verify') {
    return '<svg class="collab-topo-svg" width="84" height="20" viewBox="0 0 84 20" fill="none" stroke="currentColor" stroke-width="1.5" aria-hidden="true"><circle cx="9" cy="10" r="3.6" fill="currentColor"/><path d="M14.5 10h16m0 0-2.6-2.6m2.6 2.6-2.6 2.6"/><circle cx="39" cy="10" r="3.6"/><path d="M44.5 10h16m0 0-2.6-2.6m2.6 2.6-2.6 2.6"/><circle cx="69" cy="10" r="3.2" fill="currentColor"/></svg>';
  }
  return '<svg class="collab-topo-svg" width="84" height="20" viewBox="0 0 84 20" fill="none" stroke="currentColor" stroke-width="1.5" aria-hidden="true"><circle cx="9" cy="10" r="3.6" fill="currentColor"/><path d="M14.5 10c7 0 7-5.5 15.5-5.5M14.5 10c7 0 7 5.5 15.5 5.5"/><circle cx="35.5" cy="4.5" r="2.9"/><circle cx="35.5" cy="15.5" r="2.9"/><path d="M41 4.5c8 0 8 5.5 15.5 5.5M41 15.5c8 0 8-5.5 15.5-5.5"/><circle cx="64.5" cy="10" r="3.2" fill="currentColor"/></svg>';
}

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

function formatCompactDuration(ms?: number): string {
  if (!ms || !Number.isFinite(ms) || ms <= 0) return '';
  const secs = Math.round(ms / 1000);
  if (secs < 60) return `${secs}s`;
  const mins = Math.floor(secs / 60);
  const rem = secs % 60;
  return rem > 0 ? `${mins}m ${rem}s` : `${mins}m`;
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
  const effortText = del?.targetEffort ?? '';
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
        ${effortText ? `<span class="wb-dlg-sep" aria-hidden="true">·</span><span class="dlg-pill is-muted n">${esc(effortText)}</span>` : ''}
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
 * B+C 融合：右侧分屏工作台内的「协作链路时间线」总览视图（与子会话透视/Diff 共享右侧工作台）。
 */
export function collaborationTimelineWorkbenchHtml(opts: {
  collab: SessionCollaborationState | undefined;
  agents: readonly CockpitAgent[];
  parentAgentId?: string;
  parentRoundsCount: number;
  busy?: boolean;
  nowMs?: number;
}): string {
  const { collab, agents, parentAgentId, busy = false, nowMs = Date.now() } = opts;
  const policy = collab?.policy;
  const strategy = normalizeCollaborationStrategyUi(policy?.strategy);
  const strategyText = policy?.enabled ? collaborationStrategyLabel(strategy) : '未开启';
  const delegations = collab?.delegations ?? [];
  const active = delegations.filter(d => isActiveDelegationStatus(d.status));
  const used = collab?.activeChainUsed ?? 0;
  const limit = collab?.activeChainLimit ?? policy?.maxDelegationsPerChain ?? 6;
  const readinessLabel = !policy?.enabled
    ? '协作未开启'
    : collab?.envReady === false || collab?.pendingRestartNotice
      ? '下轮生效'
      : '本轮已就绪';
  const readinessTone = !policy?.enabled
    ? 'is-ended'
    : collab?.envReady === false || collab?.pendingRestartNotice
      ? 'is-needs-me'
      : 'is-running';

  const effectiveReviewers = policy?.enabled
    ? resolveEffectiveReviewers(agents, parentAgentId, strategy, policy.reviewers)
    : [];
  const dispatchPreset: 'verify' | 'dual_review' = strategy === 'dual_review' ? 'dual_review' : 'verify';
  const dispatchDisabled = busy || active.length > 0 || agents.length === 0;
  const dispatchLabel = strategy === 'dual_review'
    ? '立即发起双引擎复核'
    : effectiveReviewers[0]
      ? `立即派发 ${formatReviewerBadgeLabel(effectiveReviewers[0], agents)} 校验`
      : '立即补派只读校验';

  const reviewerSummaryHtml = effectiveReviewers.length > 0
    ? `<div class="wb-tl-reviewers" data-wb-tl-reviewers>
        <span class="wb-tl-reviewers-label">指定复核模型</span>
        <div class="wb-tl-reviewers-list">${effectiveReviewers.map((spec, idx) => {
          const info = agentDisplay(agents, spec.agentId, '');
          const modelText = spec.model ? shortModelLabel(info.agent?.models ?? [], spec.model) : '默认模型';
          const focusLabel = strategy === 'dual_review' && spec.focus ? `${idx + 1} · ${spec.focus}` : '兜底校验';
          return `<span class="wb-tl-reviewer-chip"><span class="agent-engine-mark ${agentEngineClass(info.engine)}" aria-hidden="true">${agentEngineIcon(info.engine)}</span><span class="wb-tl-reviewer-focus">${esc(focusLabel)}</span><strong>${esc(info.name)}</strong><span class="n">${esc(modelText)}${spec.effort ? ` · ${esc(spec.effort)}` : ''}</span></span>`;
        }).join('')}</div>
      </div>`
    : '';

  // 按父轮次分组构建时间线
  const byRound = new Map<number, DelegationRecord[]>();
  for (const d of delegations) {
    const bucket = byRound.get(d.parentRoundNumber) ?? [];
    bucket.push(d);
    byRound.set(d.parentRoundNumber, bucket);
  }
  const roundNums = [...byRound.keys()].sort((a, b) => a - b);

  let timelineBodyHtml = '';
  if (delegations.length === 0) {
    timelineBodyHtml = `<div class="wb-tl-empty" data-wb-tl-empty>
      <p class="wb-tl-empty-title">${policy?.enabled ? '本会话已开启自主协作，当前 0 次委派' : '本会话尚未触发协作子任务'}</p>
      <div class="wb-tl-empty-actions">
        <button type="button" class="btn-ink" data-collab-dispatch-preset="${dispatchPreset}"${dispatchDisabled ? ' disabled' : ''}>${esc(dispatchLabel)}</button>
      </div>
    </div>`;
  } else {
    const groupsHtml = roundNums.map(roundNum => {
      const list = byRound.get(roundNum)!;
      const nodesHtml = list.map((d, idx) => {
        const info = agentDisplay(agents, d.targetAgentId, d.targetEngine);
        const tone = statusToneClass(d);
        const isLast = idx === list.length - 1;
        const elapsed = formatDelegationElapsed(d, nowMs);
        const modelText = d.targetModel ? shortModelLabel(info.agent?.models ?? [], d.targetModel) : '';
        const effortText = d.targetEffort ?? '';
        const isActive = isActiveDelegationStatus(d.status);
        const canDiff = d.changedFilesCount > 0 || Boolean(d.readonlyBreachFiles?.length);
        const snippet = isActive
          ? singleLineExcerpt(d.livePreview || '子会话执行中…', 110)
          : d.error
            ? singleLineExcerpt(d.error, 110)
            : singleLineExcerpt(d.conclusion || '已完成', 110);
        return `<div class="wb-tl-node ${tone}" data-wb-tl-node="${esc(d.id)}">
          <div class="wb-tl-axis">
            <span class="wb-tl-dot ${tone}" aria-hidden="true"></span>
            ${isLast ? '' : '<span class="wb-tl-line" aria-hidden="true"></span>'}
          </div>
          <div class="wb-tl-card">
            <div class="wb-tl-card-head">
              <div class="wb-tl-card-who">
                <span class="agent-engine-mark ${agentEngineClass(info.engine)}" aria-hidden="true">${agentEngineIcon(info.engine)}</span>
                <strong class="wb-tl-agent">${esc(info.name)}</strong>
                ${modelText ? `<span class="dlg-pill is-muted n">${esc(modelText)}</span>` : ''}
                ${effortText ? `<span class="dlg-pill is-muted n">${esc(effortText)}</span>` : ''}
                <span class="dlg-pill ${d.mode === 'write' ? 'is-write' : 'is-readonly'}">${esc(delegationModeLabel(d.mode))}</span>
                ${d.continuedFromRun > 0 ? `<span class="dlg-pill is-muted">复检 ×${d.continuedFromRun + 1}</span>` : ''}
              </div>
              <div class="wb-tl-card-right">
                <span class="dlg-status-pill ${tone}">${esc(delegationStatusLabel(d.status))}</span>
                <span class="n wb-tl-elapsed" data-dlg-elapsed="${esc(d.id)}">${esc(elapsed)}</span>
              </div>
            </div>
            <div class="wb-tl-title">${esc(d.title)}</div>
            <p class="wb-tl-snippet">${esc(snippet)}</p>
            <div class="wb-tl-actions">
              <button type="button" class="dlg-card-action" data-dlg-open="${esc(d.id)}">透视子会话 ${SVG_CHEV_RIGHT}</button>
              ${canDiff ? `<button type="button" class="dlg-card-action" data-dlg-diff="${esc(d.id)}">改动（${d.changedFilesCount || d.readonlyBreachFiles?.length || 0}）${SVG_CHEV_RIGHT}</button>` : ''}
              ${isActive ? `<button type="button" class="dlg-card-action is-danger" data-dlg-cancel="${esc(d.id)}"${busy ? ' disabled' : ''}>取消</button>` : ''}
            </div>
          </div>
        </div>`;
      }).join('');
      return `<section class="wb-tl-round" data-wb-tl-round="${roundNum}">
        <div class="wb-tl-round-head">
          <span class="wb-tl-round-badge n">第 ${roundNum} 轮</span>
          <span class="wb-tl-round-count">${list.length} 项委派</span>
        </div>
        <div class="wb-tl-list">${nodesHtml}</div>
      </section>`;
    }).join('');
    timelineBodyHtml = `<div class="wb-tl-groups">${groupsHtml}</div>`;
  }

  return `<div class="wb-tl-shell" data-wb-collab-timeline>
    <header class="wb-dlg-head wb-tl-head">
      <div class="wb-dlg-head-main">
        <div class="wb-dlg-title-row">
          <span class="wb-tl-icon" aria-hidden="true">${ICONS.collab}</span>
          <strong class="wb-dlg-title">协作链路</strong>
          <span class="dlg-status-pill ${readinessTone}">${esc(readinessLabel)}</span>
          <span class="dlg-pill is-muted">${esc(strategyText)}</span>
          <span class="collab-dock-quota n">${used}/${limit}</span>
        </div>
      </div>
      <div class="wb-dlg-head-actions">
        <button type="button" class="btn-line wb-dlg-btn" data-collab-dispatch-preset="${dispatchPreset}"${dispatchDisabled ? ' disabled' : ''}>${esc(strategy === 'dual_review' ? '补派双引擎复核' : '补派校验')}</button>
      </div>
    </header>
    ${reviewerSummaryHtml}
    <div class="wb-dlg-scroll wb-tl-scroll">${timelineBodyHtml}</div>
  </div>`;
}

/**
 * B+C 融合：会话顶栏右侧常驻「协作脉冲胶囊」（点击展开右侧协作链路抽屉）。
 */
export function sessionCollabHeaderPillHtml(opts: {
  collab: SessionCollaborationState | undefined;
  agents: readonly CockpitAgent[];
  sessionRunning: boolean;
  timelineOpen: boolean;
  nowMs?: number;
}): string {
  const { collab, agents, sessionRunning, timelineOpen, nowMs = Date.now() } = opts;
  if (!collab || (!collab.policy.enabled && collab.delegations.length === 0)) return '';
  const delegations = collab.delegations;
  const active = delegations.filter(d => isActiveDelegationStatus(d.status));
  const needsMe = Boolean(
    collab.pendingApprovals?.length
    || collab.blockedReason
    || delegations.some(d => d.status === 'waiting_approval' || d.status === 'rate_limited' || Boolean(d.readonlyBreachFiles?.length)),
  );
  const used = collab.activeChainUsed;
  const limit = collab.activeChainLimit;
  const strategy = normalizeCollaborationStrategyUi(collab.policy.strategy);
  const strategyShort = collaborationStrategyLabel(strategy, true);

  let tone = 'is-ended';
  let dotHtml = '<span class="collab-pill-dot is-muted" aria-hidden="true"></span>';
  let labelHtml = '';

  if (needsMe) {
    tone = 'is-needs-me';
    dotHtml = '<span class="collab-pill-dot is-needs-me" aria-hidden="true"></span>';
    labelHtml = `<span>协作等你处理</span><span class="collab-pill-quota n">${used}/${limit}</span>`;
  } else if (active.length > 0) {
    tone = 'is-running';
    dotHtml = '<span class="collab-pill-dot is-running" aria-hidden="true"></span>';
    const first = active[0];
    const name = agentDisplay(agents, first.targetAgentId, first.targetEngine).name;
    const elapsed = formatDelegationElapsed(first, nowMs);
    const text = active.length > 1 ? `${active.length} 并行中` : `${name} 协作中`;
    labelHtml = `<span>${esc(text)}</span><span class="collab-pill-elapsed n" data-dlg-elapsed="${esc(first.id)}">${esc(elapsed)}</span><span class="collab-pill-quota n">${used}/${limit}</span>`;
  } else if (collab.policy.enabled && (collab.envReady === false || collab.pendingRestartNotice)) {
    tone = 'is-ready';
    dotHtml = '<span class="collab-pill-dot is-ready" aria-hidden="true"></span>';
    labelHtml = `<span>${esc(strategyShort)} · 下轮生效</span><span class="collab-pill-quota n">${used}/${limit}</span>`;
  } else if (delegations.length > 0) {
    tone = 'is-done';
    dotHtml = `<span class="collab-pill-check" aria-hidden="true">${SVG_CHECK}</span>`;
    labelHtml = `<span>已协作 · ${delegations.length} 次</span>`;
  } else if (sessionRunning) {
    tone = 'is-ready';
    dotHtml = '<span class="collab-pill-dot is-ready" aria-hidden="true"></span>';
    labelHtml = `<span>${esc(strategyShort)} · 主控执行中</span><span class="collab-pill-quota n">${used}/${limit}</span>`;
  } else {
    tone = 'is-ready';
    dotHtml = '<span class="collab-pill-dot is-ready" aria-hidden="true"></span>';
    labelHtml = `<span>${esc(strategyShort)} · 未委派</span><span class="collab-pill-quota n">${used}/${limit}</span>`;
  }

  return `<button type="button" class="session-collab-pill ${tone}${timelineOpen ? ' is-open' : ''}" data-collab-timeline-open aria-pressed="${timelineOpen ? 'true' : 'false'}" title="打开右侧协作链路总览">${dotHtml}${labelHtml}</button>`;
}

/**
 * B+C 融合：单轮工序进度条 + 漏检兜底告警 + 单引擎独立完成回执。
 */
export function roundCollaborationStepperHtml(opts: {
  round: SessionRound;
  delegations: readonly DelegationRecord[];
  collab: SessionCollaborationState | undefined;
  agents: readonly CockpitAgent[];
  parentAgentId?: string;
  parentAgentName: string;
  isCallbackRound: boolean;
  isLatestRound: boolean;
  busy?: boolean;
  nowMs?: number;
}): string {
  const { round, delegations, collab, agents, parentAgentId, parentAgentName, isCallbackRound, busy = false, nowMs = Date.now() } = opts;
  const strategy = normalizeCollaborationStrategyUi(collab?.policy.strategy);
  const parentDur = formatCompactDuration(round.durationMs);

  // Case 1: 本轮存在实际委派记录 → 渲染显式工序进度条（主控 → 校验/复核引擎与模型 → 交付）
  if (delegations.length > 0) {
    const anyActive = delegations.some(d => isActiveDelegationStatus(d.status));
    const allDone = !anyActive && delegations.every(d => d.status === 'completed');
    const stepNodes = delegations.map(d => {
      const info = agentDisplay(agents, d.targetAgentId, d.targetEngine);
      const tone = statusToneClass(d);
      const modelText = d.targetModel ? shortModelLabel(info.agent?.models ?? [], d.targetModel) : '';
      const effortText = d.targetEffort ?? '';
      const elapsed = formatDelegationElapsed(d, nowMs);
      const badgeText = [info.name, modelText, effortText].filter(Boolean).join(' · ');
      const recheck = d.continuedFromRun > 0 ? ` ×${d.continuedFromRun + 1}` : '';
      const iconHtml = isActiveDelegationStatus(d.status)
        ? '<span class="collab-pill-dot is-running" aria-hidden="true"></span>'
        : d.status === 'completed'
          ? SVG_CHECK
          : SVG_ALERT;
      return `<button type="button" class="collab-step-node ${tone}" data-dlg-open="${esc(d.id)}" title="在右侧透视 ${esc(d.title)}">${iconHtml}<span>${esc(badgeText)}${esc(recheck)}</span><span class="n collab-step-time" data-dlg-elapsed="${esc(d.id)}">${esc(elapsed)}</span></button>`;
    }).join('<span class="collab-step-plus" aria-hidden="true">+</span>');

    const deliverCls = allDone ? 'is-done' : 'is-pending';
    return `<div class="collab-round-stepper" data-collab-round-stepper="${round.number}">
      <div class="collab-stepper-track">
        <span class="collab-step-node is-done">${SVG_CHECK}<span>${esc(parentAgentName)}${parentDur ? ` · ${esc(parentDur)}` : ''}</span></span>
        <span class="collab-step-arrow" aria-hidden="true">${SVG_CHEV_RIGHT}</span>
        ${stepNodes}
        <span class="collab-step-arrow" aria-hidden="true">${SVG_CHEV_RIGHT}</span>
        <span class="collab-step-node ${deliverCls}">${allDone ? SVG_CHECK : ''}<span>${allDone ? '已回传' : '待回传'}</span></span>
      </div>
    </div>`;
  }

  // Case 2: 开启了协作但本轮 0 委派，且本轮已正常结算（非协作回传轮、非运行中、非中断）
  const settled = round.state === 'review' || round.state === 'waiting' || round.state === 'question';
  if (!collab?.policy.enabled || !settled || isCallbackRound || !round.conclusion?.trim()) {
    return '';
  }

  const effectiveReviewers = resolveEffectiveReviewers(agents, parentAgentId, strategy, collab.policy.reviewers);
  const activeAny = collab.delegations.some(d => isActiveDelegationStatus(d.status));
  const disabled = busy || activeAny || agents.length === 0;

  // 若选了 verify 或 dual_review 却未触发委派 → 显式漏检告警 + 一键补派 SOTA 模型
  if (strategy === 'verify' || strategy === 'dual_review') {
    const fullSummary = effectiveReviewers.length > 0
      ? effectiveReviewers.map(r => formatReviewerBadgeLabel(r, agents)).join(' + ')
      : (strategy === 'dual_review' ? '双引擎' : '兜底校验');
    const btnLabel = strategy === 'dual_review'
      ? '立即补派双引擎复核'
      : `立即补派 ${fullSummary}`;
    return `<div class="collab-round-stepper is-skipped" data-collab-round-missed="${round.number}" role="status">
      <div class="collab-stepper-row">
        <div class="collab-stepper-track">
          <span class="collab-step-node is-done">${SVG_CHECK}<span>${esc(parentAgentName)}${parentDur ? ` · ${esc(parentDur)}` : ''}</span></span>
          <span class="collab-step-arrow" aria-hidden="true">${SVG_CHEV_RIGHT}</span>
          <span class="collab-step-node is-skipped">${SVG_ALERT}<span>未触发预期${esc(collaborationStrategyLabel(strategy))}</span></span>
        </div>
        <button type="button" class="btn-ink collab-dispatch-btn" data-collab-dispatch-preset="${strategy}" data-collab-dispatch-round="${round.number}" title="${esc(`补派目标：${fullSummary}`)}"${disabled ? ' disabled' : ''}>${esc(btnLabel)}</button>
      </div>
    </div>`;
  }

  // 自主模式下 0 委派 → 轻量灰阶单引擎回执（彻底告别“不知道做没做协作”）
  const fallbackReviewer = resolveEffectiveReviewers(agents, parentAgentId, 'verify', collab.policy.reviewers)[0];
  const fallbackLabel = fallbackReviewer ? formatReviewerBadgeLabel(fallbackReviewer, agents) : '异构引擎';
  return `<div class="collab-solo-receipt" data-collab-round-solo="${round.number}">
    <span class="collab-solo-text"><span class="collab-pill-dot is-muted" aria-hidden="true"></span><span>第 ${round.number} 轮 · 单引擎独立完成（未触发委派）</span></span>
    <button type="button" class="dlg-card-action" data-collab-dispatch-preset="verify" data-collab-dispatch-round="${round.number}"${disabled ? ' disabled' : ''}>补派 ${esc(fallbackLabel)} 复核</button>
  </div>`;
}

/**
 * B+C 融合：主对话流中的结构化「协作回传」节点（替代伪装成人类发言的 `[协作回传]` 普通气泡）。
 */
export function collabCallbackInputHtml(opts: {
  msgKey: string;
  headline: string;
  rawText: string;
  expanded: boolean;
}): string {
  const { msgKey, headline, rawText, expanded } = opts;
  return `<div class="collab-callback-row" data-user-row="${esc(msgKey)}" data-collab-callback-row>
    <details class="collab-callback-node" data-collab-callback="${esc(msgKey)}"${expanded ? ' open' : ''}>
      <summary class="collab-callback-summary">
        <span class="collab-callback-icon" aria-hidden="true">${SVG_RETURN}</span>
        <span class="collab-callback-title">${esc(headline)}</span>
        <span class="collab-callback-cue">查看回传正文 ${SVG_CHEV_RIGHT}</span>
      </summary>
      <pre class="collab-callback-body">${esc(rawText)}</pre>
    </details>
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
    const effortText = d.targetEffort ?? '';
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
          ${effortText ? `<span class="dlg-pill is-muted n">${esc(effortText)}</span>` : ''}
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
 * 仅在活跃运行 / 暂停续跑 / 阻塞 / 待生效提醒时显示，静止零占位。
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
    const names = active.map(d => {
      const info = agentDisplay(agents, d.targetAgentId, d.targetEngine);
      const model = d.targetModel ? shortModelLabel(info.agent?.models ?? [], d.targetModel) : '';
      return model ? `${info.name}（${model}）` : info.name;
    }).join('、');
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
 * B+C 融合：输入框内部嵌合的「工序预览条」（输入框正文零污染，点校验节点直接改选 SOTA 模型与推理强度）。
 */
export function collaborationComposerPipelineHtml(opts: {
  scope: 'new' | 'session';
  policy: SessionCollaborationPolicyInput;
  agents: readonly CockpitAgent[];
  parentAgentId?: string;
  disabled?: boolean;
}): string {
  const { scope, policy, agents, parentAgentId, disabled = false } = opts;
  const strategy = normalizeCollaborationStrategyUi(policy.strategy);
  if (!policy.enabled || strategy === 'auto' || agents.length === 0) return '';
  const parent = agents.find(a => a.id === parentAgentId) ?? agents[0];
  const reviewers = resolveEffectiveReviewers(agents, parent?.id, strategy, policy.reviewers);
  if (!reviewers.length) return '';

  const reviewerButtons = reviewers.map((spec, idx) => {
    const info = agentDisplay(agents, spec.agentId, '');
    const modelText = spec.model ? shortModelLabel(info.agent?.models ?? [], spec.model) : '默认模型';
    const effortText = spec.effort ? ` · ${spec.effort}` : '';
    const roleTag = strategy === 'dual_review' && spec.focus ? `${spec.focus} · ` : '';
    return `<button type="button" class="collab-pipe-node is-editable" data-collab-open-reviewer="${scope}" data-reviewer-slot="${idx}" title="点击指定校验引擎、SOTA 模型与推理强度"${disabled ? ' disabled' : ''}>
      <span class="agent-engine-mark ${agentEngineClass(info.engine)}" aria-hidden="true">${agentEngineIcon(info.engine)}</span>
      <span class="collab-pipe-node-text">${esc(roleTag)}${esc(info.name)}</span>
      <span class="collab-pipe-model n">${esc(modelText)}${esc(effortText)}</span>
      ${SVG_CHEV_DOWN}
    </button>`;
  }).join('<span class="collab-pipe-plus" aria-hidden="true">+</span>');

  return `<div class="collab-composer-pipeline" data-collab-composer-pipeline="${scope}">
    <div class="collab-pipe-flow">
      <span class="collab-pipe-node is-parent"><span class="agent-engine-mark ${agentEngineClass(parent.engine)}" aria-hidden="true">${agentEngineIcon(parent.engine)}</span><span>${esc(parent.name)} 执行</span></span>
      <span class="collab-pipe-arrow" aria-hidden="true">${SVG_CHEV_RIGHT}</span>
      ${reviewerButtons}
      <span class="collab-pipe-arrow" aria-hidden="true">${SVG_CHEV_RIGHT}</span>
      <span class="collab-pipe-node is-deliver">交付</span>
    </div>
  </div>`;
}

function renderReviewerSlotEditor(opts: {
  scope: 'new' | 'session';
  slotIndex: number;
  spec: CollaborationReviewerSpec;
  strategy: CollaborationStrategy;
  agents: readonly CockpitAgent[];
  focused: boolean;
  disabled: boolean;
}): string {
  const { scope, slotIndex, spec, strategy, agents, focused, disabled } = opts;
  const selectedAgent = agents.find(a => a.id === spec.agentId) ?? agents[0];
  const models = selectedAgent?.models ?? [];
  const concreteModels = models.filter(m => m.value !== 'default');
  const currentModel = spec.model ?? '';
  const hasCustomCurrent = Boolean(currentModel && !concreteModels.some(m => m.value === currentModel));
  const effortOpts = reviewerEffortOptions(selectedAgent, currentModel || 'default');
  const currentEffort = spec.effort ?? '';
  const slotHeading = strategy === 'dual_review'
    ? `${slotIndex + 1} · ${spec.focus || (slotIndex === 0 ? '边界与回归' : '架构与简洁性')}`
    : '兜底校验模型';

  const agentOptionsHtml = agents.map(a => {
    const eng = engineLabel(a.engine);
    const label = eng !== a.name ? `${a.name}（${eng}）` : a.name;
    return `<option value="${esc(a.id)}"${a.id === selectedAgent?.id ? ' selected' : ''}>${esc(label)}</option>`;
  }).join('');

  const defaultLabel = selectedAgent?.defaultModel
    ? `默认（${shortModelLabel(models, selectedAgent.defaultModel)}）`
    : '跟随 Agent 默认';
  const modelOptionsHtml = [
    `<option value="default"${!currentModel ? ' selected' : ''}>${esc(defaultLabel)}</option>`,
    ...concreteModels.map(m =>
      `<option value="${esc(m.value)}"${m.value === currentModel ? ' selected' : ''}>${esc(m.label || m.value)}</option>`,
    ),
    ...(hasCustomCurrent ? [`<option value="${esc(currentModel)}" selected>${esc(currentModel)}</option>`] : []),
  ].join('');

  const effortHtml = effortOpts.length > 0
    ? `<div class="collab-reviewer-efforts" role="group" aria-label="推理强度">
        <button type="button" class="collab-effort-btn${!currentEffort ? ' is-selected' : ''}" data-collab-reviewer-effort="${scope}" data-reviewer-slot="${slotIndex}" data-effort-value="default"${disabled ? ' disabled' : ''}>默认</button>
        ${effortOpts.map(ef =>
          `<button type="button" class="collab-effort-btn n${currentEffort === ef ? ' is-selected' : ''}" data-collab-reviewer-effort="${scope}" data-reviewer-slot="${slotIndex}" data-effort-value="${esc(ef)}"${disabled ? ' disabled' : ''}>${esc(ef)}</button>`,
        ).join('')}
      </div>`
    : '';

  return `<div class="collab-reviewer-slot${focused ? ' is-focused' : ''}" data-collab-reviewer-slot="${slotIndex}">
    <div class="collab-reviewer-slot-head">
      <span class="collab-popover-label">${esc(slotHeading)}</span>
    </div>
    <div class="collab-reviewer-selects">
      <select class="collab-select" aria-label="${esc(slotHeading)} 引擎" data-collab-reviewer-agent="${scope}" data-reviewer-slot="${slotIndex}"${disabled ? ' disabled' : ''}>${agentOptionsHtml}</select>
      <select class="collab-select is-model n" aria-label="${esc(slotHeading)} 模型" data-collab-reviewer-model="${scope}" data-reviewer-slot="${slotIndex}"${disabled ? ' disabled' : ''}>${modelOptionsHtml}</select>
    </div>
    ${effortHtml}
  </div>`;
}

/**
 * B+C 融合：输入框底部 `⇄ 协作` 按钮与策略 + SOTA 校验模型配置气泡（彻底告别向输入框插 `/collab-*` 文本）。
 */
export function collaborationComposerControlHtml(opts: {
  scope: 'new' | 'session';
  policy: SessionCollaborationPolicyInput;
  agents: readonly CockpitAgent[];
  parentAgentId?: string;
  popoverOpen: boolean;
  focusedReviewerSlot?: number | null;
  envReady?: boolean;
  pendingRestartNotice?: string;
  disabled?: boolean;
  activeCount?: number;
}): string {
  const {
    scope,
    policy,
    agents,
    parentAgentId,
    popoverOpen,
    focusedReviewerSlot = null,
    envReady,
    pendingRestartNotice,
    disabled = false,
    activeCount = 0,
  } = opts;
  const enabled = Boolean(policy.enabled);
  const strategy = normalizeCollaborationStrategyUi(policy.strategy);
  const maxPerChain = policy.maxDelegationsPerChain ?? 6;
  const allowedSet = policy.allowedAgentIds?.length ? new Set(policy.allowedAgentIds) : undefined;
  const checkedCount = agents.filter(a => !allowedSet || allowedSet.has(a.id)).length;
  const strategyShort = collaborationStrategyLabel(strategy, true);
  const label = enabled
    ? (activeCount > 0 ? `${strategyShort} · ${activeCount}` : strategyShort)
    : '协作';

  const readinessText = !enabled
    ? '未开启'
    : pendingRestartNotice || envReady === false
      ? '下轮生效'
      : '本轮已就绪';

  const effectiveReviewers = resolveEffectiveReviewers(agents, parentAgentId, strategy, policy.reviewers);
  const showReviewerEditors = enabled && (strategy === 'verify' || strategy === 'dual_review') && effectiveReviewers.length > 0;

  const strategyCards: Array<{ id: CollaborationStrategy; title: string }> = [
    { id: 'auto', title: '按需自主' },
    { id: 'verify', title: '兜底校验' },
    { id: 'dual_review', title: '双引擎复核' },
  ];

  const popoverHtml = popoverOpen
    ? `<div class="collab-popover" data-collab-popover="${scope}" role="dialog" aria-label="自主协作编排">
        <div class="collab-popover-head">
          <div class="collab-popover-head-left">
            <strong>自主协作</strong>
            <span class="collab-ready-tag${enabled ? (pendingRestartNotice || envReady === false ? ' is-pending' : ' is-ready') : ''}">${esc(readinessText)}</span>
          </div>
          <label class="collab-switch">
            <input type="checkbox" data-collab-toggle-enabled="${scope}"${enabled ? ' checked' : ''}${disabled ? ' disabled' : ''}>
            <span>${enabled ? '已开启' : '未开启'}</span>
          </label>
        </div>

        <div class="collab-strategy-grid" role="radiogroup" aria-label="协作策略">
          ${strategyCards.map(card => {
            const selected = enabled && strategy === card.id;
            return `<button type="button" class="collab-strategy-card${selected ? ' is-selected' : ''}" role="radio" aria-checked="${selected ? 'true' : 'false'}" data-collab-strategy="${card.id}" data-collab-scope="${scope}"${disabled ? ' disabled' : ''}>
              <span class="collab-strategy-diagram">${strategyDiagramSvg(card.id)}</span>
              <span class="collab-strategy-title">${esc(card.title)}</span>
            </button>`;
          }).join('')}
        </div>

        ${showReviewerEditors ? `<div class="collab-reviewers-section" data-collab-reviewers-section>
          ${effectiveReviewers.map((spec, idx) => renderReviewerSlotEditor({
            scope,
            slotIndex: idx,
            spec,
            strategy,
            agents,
            focused: focusedReviewerSlot === idx,
            disabled,
          })).join('')}
        </div>` : ''}

        <details class="collab-advanced-fold"${!showReviewerEditors ? ' open' : ''}>
          <summary class="collab-advanced-summary">
            <span>委派范围与上限</span>
            <span class="n collab-advanced-meta">${checkedCount}/${agents.length} 引擎 · 上限 ${maxPerChain} 次</span>
          </summary>
          <div class="collab-advanced-body">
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
          </div>
        </details>
      </div>`
    : '';

  return `<div class="collab-control-wrap" data-collab-control="${scope}">
    <button type="button" class="composer-pill-btn collab-toggle-btn${enabled ? ' is-active' : ''}" data-collab-open-popover="${scope}" aria-expanded="${popoverOpen ? 'true' : 'false'}" aria-haspopup="dialog" title="自主协作编排与 SOTA 校验模型配置"${disabled ? ' disabled' : ''}>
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
