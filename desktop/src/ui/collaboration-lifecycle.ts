/**
 * 驾驶舱自主协作 v4 全流程弹性闭环 UI 纯渲染模块。
 *
 * 严格遵循 desktop/DESIGN.md：
 * - 90% 黑白灰中性色 + 10% 单一强调色（--accent）；
 * - 4px 硬栅格与 1.5 倍留白，单层扁平容器，无大框套小框、无渐变、无多余标语；
 * - 零 window.confirm / alert / prompt；所有交互均在会话内可控完成。
 */
import type {
  CollaborationLifecyclePhase,
  CollaborationLifecycleState,
  PlanDecisionAction,
  PlanDecisionInput,
  PlanRiskLevel,
} from '../../../src/task-center/collaboration-v4.js';
import type { CockpitAgent, SessionCollaborationState } from '../cockpit.js';
import { esc } from './dom.js';

const RISK_LABELS: Record<PlanRiskLevel, string> = {
  low: '低风险',
  medium: '中风险',
  high: '高风险',
};

const PHASE_STEPS: ReadonlyArray<{ id: 'analyze' | 'execute' | 'verify'; num: string; label: string }> = [
  { id: 'analyze', num: '1', label: '分析论证' },
  { id: 'execute', num: '2', label: '执行落地' },
  { id: 'verify', num: '3', label: '验收交付' },
];

const CHALLENGE_VERDICT_LABELS: Record<string, string> = {
  approved: '质疑通过',
  concerns_resolved: '疑点已收敛',
  blocking_objection: '存在阻塞异议',
  skipped_single_engine: '单引擎已跳过',
  not_required: '未强制要求',
};

const APPROVAL_STATUS_LABELS: Record<string, string> = {
  auto_approved: '自动放行',
  pending_user: '待你确认',
  approved_by_user: '你已批准',
  changes_requested: '需修订',
  rejected_by_user: '已取消',
};

function stepStateFor(
  phase: CollaborationLifecyclePhase | undefined,
  stepId: 'analyze' | 'execute' | 'verify',
): 'done' | 'active' | 'pending' {
  if (!phase || phase === 'analyze' || phase === 'awaiting_plan_approval') {
    return stepId === 'analyze' ? 'active' : 'pending';
  }
  if (phase === 'execute') {
    return stepId === 'analyze' ? 'done' : stepId === 'execute' ? 'active' : 'pending';
  }
  if (phase === 'verify') {
    return stepId === 'verify' ? 'active' : 'done';
  }
  return 'done';
}

export function lifecyclePhaseShortLabel(lifecycle?: CollaborationLifecycleState): string {
  if (!lifecycle) return '分析论证';
  switch (lifecycle.phase) {
    case 'analyze': return '分析论证';
    case 'awaiting_plan_approval': return '方案待审批';
    case 'execute': {
      const subs = lifecycle.plan?.subtasks ?? [];
      if (!subs.length) return '执行落地';
      const done = subs.filter(s => s.status === 'done').length;
      return `执行中 ${done}/${subs.length}`;
    }
    case 'verify': return '独立验收';
    case 'delivered': return '已验证就绪';
  }
}

/**
 * 会话输入框上方的紧凑 3 步全流程进度条（无第 4 栏，点「查看方案」复用右侧协作链路工作台）。
 */
export function lifecycleProgressStripHtml(
  collab: SessionCollaborationState | undefined,
  opts: { busy?: boolean } = {},
): string {
  const lifecycle = collab?.lifecycle;
  const fullCycleOn = collab?.policy.lifecycleMode === 'full_cycle';
  if (!fullCycleOn && !lifecycle) return '';
  const phase = lifecycle?.phase ?? 'analyze';
  const subtasks = lifecycle?.plan?.subtasks ?? [];
  const doneCount = subtasks.filter(s => s.status === 'done').length;
  const stepsHtml = PHASE_STEPS.map(step => {
    const st = stepStateFor(phase, step.id);
    const suffix = step.id === 'execute' && subtasks.length > 0 ? ` ${doneCount}/${subtasks.length}` : '';
    const waitSuffix = step.id === 'analyze' && phase === 'awaiting_plan_approval' ? ' · 等你确认' : '';
    return `<span class="cv-lc-step is-${st}" data-lc-step="${step.id}"><span class="cv-lc-dot" aria-hidden="true"></span><span>${step.num} ${esc(step.label)}${esc(suffix)}${esc(waitSuffix)}</span></span>`;
  }).join('<span class="cv-lc-sep" aria-hidden="true">›</span>');

  const metaTag = lifecycle?.deliveryReport?.branchName
    ? `<span class="cv-lc-branch n" title="本地交付分支（未推送远端）">${esc(lifecycle.deliveryReport.branchName)}</span>`
    : fullCycleOn && collab?.policy.lifecycleScope === 'turn'
      ? '<span class="cv-lc-scope">仅本轮</span>'
      : '';

  return `<div class="cv-lifecycle-strip${phase === 'awaiting_plan_approval' ? ' is-needs-me' : phase === 'delivered' ? ' is-delivered' : ''}" data-collab-lifecycle-strip data-lc-phase="${esc(phase)}" role="status">
    <div class="cv-lc-steps">${stepsHtml}</div>
    <div class="cv-lc-right">
      ${metaTag}
      <button type="button" class="cv-lc-open-btn" data-collab-timeline-open${opts.busy ? ' disabled' : ''}>${lifecycle?.plan ? '查看方案 ›' : '协作链路 ›'}</button>
    </div>
  </div>`;
}

export interface PlanApprovalDraft {
  answers: Record<string, string>;
  note: string;
}

/** 从 DOM 中读取尚未提交的问题回答与备注草稿，防止 SSE 刷新冲掉用户输入 */
export function readPlanDecisionDraft(container: ParentNode | null | undefined): PlanApprovalDraft {
  const answers: Record<string, string> = {};
  if (!container) return { answers, note: '' };
  for (const input of container.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>('[data-collab-plan-answer]')) {
    const qid = input.dataset.collabPlanAnswer?.trim();
    if (qid && input.value.trim()) answers[qid] = input.value.trim();
  }
  const noteEl = container.querySelector<HTMLTextAreaElement>('[data-collab-plan-note]');
  return { answers, note: noteEl?.value ?? '' };
}

/** 身份取自用户点击的卡片，绝不回填当前会话的新链或新版本。 */
export function planDecisionFromButton(button: HTMLElement): PlanDecisionInput | undefined {
  const card = button.closest<HTMLElement>('[data-collab-plan-card]');
  const chainId = card?.dataset.collabPlanCard;
  const planVersion = Number(card?.dataset.planVersion);
  const action = button.dataset.collabPlanDecide;
  if (!chainId || !Number.isSafeInteger(planVersion) || planVersion < 1
    || (action !== 'approve' && action !== 'request_changes' && action !== 'reject')) return;
  const { answers, note } = readPlanDecisionDraft(card);
  return {
    action, chainId, planVersion,
    ...(Object.keys(answers).length ? { answers } : {}),
    ...(note.trim() ? { note: note.trim() } : {}),
  };
}

/**
 * Phase 1 风险门控暂停态的内联方案审批卡片（渲染于主会话审批槽位）。
 */
export function planApprovalCardHtml(
  lifecycle: CollaborationLifecycleState | undefined,
  opts: { busy?: boolean; draft?: PlanApprovalDraft; decisionKey?: string } = {},
): string {
  if (!lifecycle || lifecycle.phase !== 'awaiting_plan_approval' || !lifecycle.plan) return '';
  const plan = lifecycle.plan;
  const busy = Boolean(opts.busy);
  const disabledAttr = busy ? ' disabled' : '';
  const draftAnswers = opts.draft?.answers ?? {};
  const draftNote = opts.draft?.note ?? '';
  const decisionKeyAttr = opts.decisionKey ? ` data-decision-key="${esc(opts.decisionKey)}"` : '';

  const reasonsHtml = plan.escalationReasons.length > 0
    ? `<ul class="cv-plan-reasons" data-plan-reasons>${plan.escalationReasons.map(r => `<li>${esc(r)}</li>`).join('')}</ul>`
    : '';

  const areasHtml = plan.affectedAreas.length > 0
    ? `<div class="cv-plan-areas">${plan.affectedAreas.slice(0, 12).map(a => `<code class="cv-plan-area">${esc(a)}</code>`).join('')}${plan.affectedAreas.length > 12 ? `<span class="cv-plan-more">+${plan.affectedAreas.length - 12}</span>` : ''}</div>`
    : '';

  const subtasksHtml = plan.subtasks.length > 0
    ? `<ol class="cv-plan-subtasks">${plan.subtasks.map(s => `<li><span class="cv-plan-sub-id n">${esc(s.id)}</span><span class="cv-plan-sub-title">${esc(s.title)}</span></li>`).join('')}</ol>`
    : '';

  const challengeHtml = plan.challengeSummary || plan.challengeDelegationId
    ? `<div class="cv-plan-challenge">
        <span class="cv-plan-label">方案质疑 · ${esc(CHALLENGE_VERDICT_LABELS[plan.challengeVerdict ?? ''] ?? '已完成')}</span>
        ${plan.challengeSummary ? `<p>${esc(plan.challengeSummary)}</p>` : ''}
        ${plan.challengeDelegationId ? `<button type="button" class="cv-plan-link" data-dlg-open="${esc(plan.challengeDelegationId)}">查看质疑记录 ›</button>` : ''}
      </div>`
    : '';

  const questionsHtml = plan.openQuestions.length > 0
    ? `<div class="cv-plan-questions" data-plan-questions>
        ${plan.openQuestions.map(q => {
          const val = draftAnswers[q.id] ?? q.answer ?? '';
          const optionsHtml = q.options && q.options.length > 0
            ? `<div class="cv-plan-q-opts">${q.options.map(opt =>
                `<button type="button" class="cv-plan-opt${val === opt ? ' is-selected' : ''}" data-collab-plan-option="${esc(q.id)}" data-option-val="${esc(opt)}"${disabledAttr}>${esc(opt)}</button>`,
              ).join('')}</div>`
            : '';
          return `<div class="cv-plan-q" data-plan-question-id="${esc(q.id)}">
            <label class="cv-plan-q-text" for="plan-q-${esc(q.id)}">${esc(q.question)}${q.recommendation ? ` <span class="cv-plan-q-rec">建议：${esc(q.recommendation)}</span>` : ''}</label>
            ${optionsHtml}
            <input type="text" id="plan-q-${esc(q.id)}" class="cv-plan-q-input" data-collab-plan-answer="${esc(q.id)}" value="${esc(val)}" maxlength="2000" placeholder="输入你的决定或选择上方选项"${disabledAttr}>
          </div>`;
        }).join('')}
      </div>`
    : '';

  return `<section class="cv-plan-card" data-collab-plan-card="${esc(lifecycle.chainId)}" data-plan-version="${plan.version}"${decisionKeyAttr} role="region" aria-label="执行方案审批">
    <header class="cv-plan-head">
      <div class="cv-plan-title-row">
        <strong>执行方案确认</strong>
        <span class="cv-plan-risk is-${esc(plan.riskLevel)}">${esc(RISK_LABELS[plan.riskLevel])}</span>
        <span class="cv-plan-ver n">v${plan.version}</span>
      </div>
    </header>
    ${reasonsHtml}
    <p class="cv-plan-goal">${esc(plan.goalSummary)}</p>
    ${areasHtml}
    ${subtasksHtml}
    ${challengeHtml}
    ${questionsHtml}
    <label class="sr" for="collab-plan-note">补充说明</label>
    <textarea id="collab-plan-note" class="cv-plan-note" data-collab-plan-note rows="2" maxlength="2000" placeholder="补充说明或修改意见（可选）"${disabledAttr}>${esc(draftNote)}</textarea>
    <div class="cv-plan-actions">
      <button type="button" class="cv-plan-btn is-primary" data-collab-plan-decide="approve" data-plan-version="${plan.version}"${disabledAttr}>批准开工</button>
      <button type="button" class="cv-plan-btn is-subtle" data-collab-plan-decide="request_changes" data-plan-version="${plan.version}"${disabledAttr}>要求修改</button>
      <button type="button" class="cv-plan-btn is-ghost" data-collab-plan-decide="reject" data-plan-version="${plan.version}"${disabledAttr}>取消</button>
    </div>
  </section>`;
}

/**
 * 右侧分屏工作台「协作链路」抽屉顶部的全流程方案、子任务清单与交付报告视图。
 */
export function lifecycleWorkbenchSectionHtml(
  lifecycle: CollaborationLifecycleState | undefined,
  _agents: readonly CockpitAgent[] = [],
): string {
  if (!lifecycle) return '';
  const plan = lifecycle.plan;
  const report = lifecycle.deliveryReport;
  const subtasks = plan?.subtasks ?? [];
  const doneCount = subtasks.filter(s => s.status === 'done').length;

  const phaseText = lifecyclePhaseShortLabel(lifecycle);
  const approvalBadge = plan?.approvalStatus
    ? `<span class="wb-lc-badge">${esc(APPROVAL_STATUS_LABELS[plan.approvalStatus] ?? plan.approvalStatus)}</span>`
    : '';
  const riskBadge = plan
    ? `<span class="cv-plan-risk is-${esc(plan.riskLevel)}">${esc(RISK_LABELS[plan.riskLevel])}</span>`
    : '';

  const subtasksHtml = subtasks.length > 0
    ? `<div class="wb-lc-block">
        <div class="wb-lc-block-head"><span>拆解子任务</span><span class="n">${doneCount}/${subtasks.length}</span></div>
        <ul class="wb-lc-subtasks">${subtasks.map(s => {
          const mark = s.status === 'done' ? '✓' : s.status === 'in_progress' ? '●' : s.status === 'blocked' ? '!' : '○';
          return `<li class="wb-lc-sub is-${esc(s.status)}" data-wb-lc-subtask="${esc(s.id)}">
            <span class="wb-lc-mark" aria-hidden="true">${mark}</span>
            <div class="wb-lc-sub-body">
              <div class="wb-lc-sub-top"><span class="cv-plan-sub-id n">${esc(s.id)}</span><span>${esc(s.title)}</span>${s.delegationId ? `<button type="button" class="cv-plan-link" data-dlg-open="${esc(s.delegationId)}">子任务 ›</button>` : ''}</div>
              ${s.verification ? `<div class="wb-lc-sub-meta">${esc(s.verification)}</div>` : ''}
              ${s.note ? `<div class="wb-lc-sub-meta">${esc(s.note)}</div>` : ''}
            </div>
          </li>`;
        }).join('')}</ul>
      </div>`
    : '';

  const challengeHtml = plan && (plan.challengeSummary || plan.challengeDelegationId || plan.challengeVerdict)
    ? `<div class="wb-lc-block">
        <div class="wb-lc-block-head"><span>跨引擎方案质疑</span><span>${esc(CHALLENGE_VERDICT_LABELS[plan.challengeVerdict ?? ''] ?? '')}</span></div>
        ${plan.challengeSummary ? `<p class="wb-lc-text">${esc(plan.challengeSummary)}</p>` : ''}
        ${plan.challengeDelegationId ? `<button type="button" class="cv-plan-link" data-dlg-open="${esc(plan.challengeDelegationId)}">查看质疑子会话 ›</button>` : ''}
      </div>`
    : '';

  const deliveryHtml = report
    ? `<div class="wb-lc-block wb-lc-delivery" data-wb-lc-delivery>
        <div class="wb-lc-block-head"><span>交付报告</span><span>${report.readyForAccept ? '已验证就绪' : '待完善'}</span></div>
        <p class="wb-lc-text">${esc(report.summary)}</p>
        ${report.testCommands.length > 0 ? `<ul class="wb-lc-tests">${report.testCommands.map(t =>
          `<li class="${t.passed ? 'is-pass' : 'is-fail'}"><span aria-hidden="true">${t.passed ? '✓' : '×'}</span><code>${esc(t.command)}</code>${t.summary ? `<span>${esc(t.summary)}</span>` : ''}</li>`,
        ).join('')}</ul>` : ''}
        ${report.branchName ? `<div class="wb-lc-branch n">本地分支：${esc(report.branchName)}${report.commitSha ? ` · ${esc(report.commitSha)}` : ''}（未推送远端）</div>` : ''}
      </div>`
    : '';

  return `<section class="wb-lc-panel" data-wb-lifecycle="${esc(lifecycle.chainId)}" data-wb-lc-phase="${esc(lifecycle.phase)}">
    <div class="wb-lc-head">
      <div class="wb-lc-title-row">
        <strong>全流程闭环</strong>
        <span class="wb-lc-phase">${esc(phaseText)}</span>
        ${riskBadge}
        ${approvalBadge}
      </div>
    </div>
    ${plan ? `<p class="wb-lc-goal">${esc(plan.goalSummary)}</p>` : '<p class="wb-lc-text">等待主 Agent 完成代码分析与方案提交…</p>'}
    ${plan?.architectureSummary ? `<p class="wb-lc-text">${esc(plan.architectureSummary)}</p>` : ''}
    ${subtasksHtml}
    ${challengeHtml}
    ${deliveryHtml}
  </section>`;
}

export type PlanDecisionUiAction = PlanDecisionAction;
