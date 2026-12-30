import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import {
  lifecyclePhaseShortLabel,
  lifecycleProgressStripHtml,
  lifecycleWorkbenchSectionHtml,
  planApprovalCardHtml,
  readPlanDecisionDraft,
  planDecisionFromButton,
} from '../desktop/src/ui/collaboration-lifecycle.ts';
import {
  CollaborationPanel,
  defaultPolicySnapshot,
  lifecycleLabel,
  newPolicy,
  settingsButtons,
} from '../desktop/src/ui/collaboration-settings.ts';
import { collaborationTimelineWorkbenchHtml, sessionCollabHeaderPillHtml } from '../desktop/src/ui/delegation-ui.ts';
import { collaborationNeedsMe } from '../desktop/src/cockpit.ts';
import { cockpitNotificationCandidate } from '../desktop/src/notifications.ts';

const sampleLifecycle = (overrides = {}) => ({
  chainId: 'ch_v4',
  phase: 'awaiting_plan_approval',
  plan: {
    version: 1,
    goalSummary: '重构权限中间件并支持多租户隔离',
    architectureSummary: '抽取独立租户守卫，所有接口统一走中间层校验',
    subtasks: [
      { id: 'T1', title: '抽取租户上下文解析', status: 'done', verification: '单测 10/10 通过' },
      { id: 'T2', title: '改造鉴权中间件', status: 'in_progress' },
      { id: 'T3', title: '补充端到端回归', status: 'pending' },
    ],
    affectedAreas: ['src/auth/tenant.ts', 'src/http.ts'],
    riskLevel: 'high',
    riskFactors: ['涉及鉴权核心路径'],
    triggeredHighRisks: ['auth_security'],
    openQuestions: [
      { id: 'Q1', question: '旧会话令牌是否兼容过渡期？', options: ['兼容 24 小时', '立即强制重登'], recommendation: '兼容 24 小时' },
    ],
    challengeDelegationId: 'd_chal',
    challengeVerdict: 'concerns_resolved',
    challengeSummary: 'Codex 提醒注意空 tenantId 回退逻辑，已纳入方案',
    approvalStatus: 'pending_user',
    escalationReasons: ['方案整体风险评估为高风险', '存在 1 个待确认问题需要你拍板'],
    submittedAt: '2026-12-21T10:00:00.000Z',
    updatedAt: '2026-12-21T10:01:00.000Z',
  },
  updatedAt: '2026-12-21T10:01:00.000Z',
  ...overrides,
});

const samplePolicy = (overrides = {}) => ({
  enabled: true,
  version: 3,
  revision: 1,
  processEnabled: true,
  strategy: 'auto',
  lifecycleMode: 'full_cycle',
  lifecycleScope: 'turn',
  planApprovalPolicy: 'auto_unless_high_risk',
  planChallengeRequired: true,
  deliveryAction: 'ready_for_review',
  maxDelegationsPerChain: 6,
  maxParallelReadonly: 3,
  maxDepth: 1,
  longRunRemindMinutes: 30,
  ...overrides,
});

test('CollaborationPanel lifecycle page toggles full_cycle, scope, risk gate, delivery action, and sanitizes turn-scoped defaults', () => {
  const panel = new CollaborationPanel('session', 'st_1');
  const base = samplePolicy({ lifecycleMode: 'standard', lifecycleScope: undefined, enabled: false, processEnabled: false });

  assert.equal(lifecycleLabel(base), '关闭（轻量模式）');
  const btnOff = settingsButtons(base, 'session', false, panel, [], false);
  assert.ok(btnOff.includes('自主协作'));
  assert.ok(!btnOff.includes('全流程闭环'));

  const onPatch = panel.edit(base, 'lifecycleMode', '', []);
  assert.equal(onPatch?.lifecycleMode, 'full_cycle');
  assert.equal(onPatch?.lifecycleScope, 'turn');
  assert.equal(onPatch?.processEnabled, true);

  const activePolicy = newPolicy(base, onPatch);
  assert.equal(activePolicy.enabled, true);
  assert.equal(lifecycleLabel(activePolicy), '开启 · 仅本轮');
  const btnOn = settingsButtons(activePolicy, 'session', false, panel, [], false);
  assert.ok(btnOn.includes('自主协作'));
  assert.ok(btnOn.includes('aria-pressed="true"'));
  assert.ok(!btnOn.includes('data-cv-open="review"'), 'composer must expose only a single unified 自主协作 button');

  // Turn-scoped full_cycle must NOT leak into global defaults
  const snapTurn = defaultPolicySnapshot(activePolicy);
  assert.equal(snapTurn.lifecycleMode, 'standard');

  // Session-scoped full_cycle DOES persist into global defaults
  const sessionPolicy = newPolicy(activePolicy, panel.edit(activePolicy, 'lifecycleScope', 'session', []));
  assert.equal(lifecycleLabel(sessionPolicy), '开启 · 持续生效');
  const snapSession = defaultPolicySnapshot(sessionPolicy);
  assert.equal(snapSession.lifecycleMode, 'full_cycle');
  assert.equal(snapSession.lifecycleScope, 'session');

  panel.page = 'lifecycle';
  const html = panel.html(sessionPolicy, []);
  assert.ok(html.includes('data-cv-edit="lifecycleMode"'));
  assert.ok(html.includes('data-cv-edit="planApprovalPolicy"'));
  assert.ok(html.includes('data-cv-edit="planChallengeRequired"'));
  assert.ok(html.includes('data-cv-edit="deliveryAction"'));
  assert.ok(html.includes('data-cv-edit="allowPlanWriteDelegation"'));
});

test('委派前确认覆盖读写：区分主会话全量与全流程的方案授权', () => {
  const panel = new CollaborationPanel('session', 'st_1');
  panel.page = 'confirm';
  const settings = mode => new JSDOM(panel.html(samplePolicy({ lifecycleMode: mode }), [])).window.document;
  const standard = settings('standard');
  assert.match(standard.querySelector('label.cv-line').textContent, /只读与可写委派/);
  assert.equal(standard.querySelector('[data-cv-edit="confirmation"]').value, 'never');
  assert.match(standard.querySelector('small').textContent, /全量放开.*直接启动/);
  assert.match(settings('full_cycle').querySelector('small').textContent, /开启方案内免确认.*绑定已批准/);
});

test('lifecycleProgressStripHtml, planApprovalCardHtml, readPlanDecisionDraft, and workbench rendering in JSDOM', () => {
  const lifecycle = sampleLifecycle();
  const collab = {
    policy: samplePolicy(),
    activeChainId: 'ch_v4',
    activeChainUsed: 1,
    activeChainLimit: 6,
    waitingForDelegations: false,
    autoResumePaused: false,
    delegations: [],
    lifecycle,
  };

  // Needs-me & header pill & desktop notification elevation
  assert.equal(collaborationNeedsMe(collab), true);
  const pill = sessionCollabHeaderPillHtml({ collab, agents: [], sessionRunning: false, timelineOpen: false });
  assert.ok(pill.includes('方案等你审批'));
  assert.ok(pill.includes('is-needs-me'));

  const notif = cockpitNotificationCandidate({
    workItem: { id: 'wi_abc1', projectId: 'demo', template: 'session', title: 't', goal: 'g', status: 'running' },
    stage: { id: 'st_1', workItemId: 'wi_abc1', seq: 1, stageKey: 'develop', capability: 'develop', status: 'claimed', attempts: 1, updatedAt: '' },
    session: { stageId: 'st_1', attempt: 1, state: 'waiting', rounds: [], pendingInputs: [], permissionMode: 'auto', canAccept: false, approvals: [], collaboration: collab },
  }, 'Claude');
  assert.equal(notif?.kind, 'delegation_approval');
  assert.ok(notif?.title.includes('执行方案等你审批'));

  // Progress strip across phases
  const stripWait = lifecycleProgressStripHtml(collab);
  assert.ok(stripWait.includes('data-lc-phase="awaiting_plan_approval"'));
  assert.ok(stripWait.includes('1/3'));
  assert.ok(stripWait.includes('查看方案 ›'));

  const execLifecycle = sampleLifecycle({ phase: 'execute' });
  assert.equal(lifecyclePhaseShortLabel(execLifecycle), '执行中 1/3');

  // Plan approval card + draft reading in JSDOM
  const cardHtml = planApprovalCardHtml(lifecycle, { draft: { answers: { Q1: '兼容 24 小时' }, note: '请保留审计日志' } });
  const dom = new JSDOM(`<div id="root">${cardHtml}</div>`);
  const root = dom.window.document.getElementById('root');
  assert.ok(root.querySelector('[data-collab-plan-card="ch_v4"]'));
  assert.equal(root.querySelectorAll('[data-collab-plan-option="Q1"]').length, 2);
  assert.ok(root.querySelector('[data-collab-plan-option="Q1"].is-selected'));
  assert.ok(root.querySelector('[data-dlg-open="d_chal"]'));
  assert.ok(root.querySelector('[data-collab-plan-decide="approve"]'));
  assert.ok(root.querySelector('[data-collab-plan-decide="request_changes"]'));
  assert.ok(root.querySelector('[data-collab-plan-decide="reject"]'));

  const draft = readPlanDecisionDraft(root);
  assert.deepEqual(draft, { answers: { Q1: '兼容 24 小时' }, note: '请保留审计日志' });

  for (const action of ['approve', 'request_changes', 'reject']) {
    const button = root.querySelector(`[data-collab-plan-decide="${action}"]`);
    assert.deepEqual(planDecisionFromButton(button), { action, chainId: 'ch_v4', planVersion: 1, ...draft });
  }
  root.querySelector('[data-collab-plan-card]').removeAttribute('data-plan-version');
  assert.equal(planDecisionFromButton(root.querySelector('[data-collab-plan-decide]')), undefined);

  // Delivered workbench rendering inside collaborationTimelineWorkbenchHtml
  const deliveredCollab = {
    ...collab,
    lifecycle: sampleLifecycle({
      phase: 'delivered',
      deliveryReport: {
        summary: '已完成多租户鉴权中间件改造并通过全部测试',
        testCommands: [{ command: 'pnpm test', passed: true, summary: '42/42 pass' }],
        reviewDelegationIds: ['d_rev1'],
        changedFilesCount: 4,
        branchName: 'armil/multi-tenant-auth',
        commitSha: '9f8e7d6',
        readyForAccept: true,
        deliveredAt: '2026-12-21T10:20:00.000Z',
      },
    }),
  };
  const wbHtml = collaborationTimelineWorkbenchHtml({ collab: deliveredCollab, agents: [], parentRoundsCount: 3 });
  assert.ok(wbHtml.includes('data-wb-lifecycle="ch_v4"'));
  assert.ok(wbHtml.includes('data-wb-lc-delivery'));
  assert.ok(wbHtml.includes('armil/multi-tenant-auth'));
  assert.ok(wbHtml.includes('9f8e7d6'));
  assert.ok(wbHtml.includes('pnpm test'));
  assert.ok(lifecycleWorkbenchSectionHtml(deliveredCollab.lifecycle).includes('已验证就绪'));
});
