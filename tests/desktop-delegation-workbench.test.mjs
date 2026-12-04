import test from 'node:test';
import assert from 'node:assert/strict';
import {
  activeWorkbenchTab,
  closeWorkbenchTab,
  createWorkbenchState,
  delegationDiffTabId,
  delegationTabId,
  fileTabId,
  upsertWorkbenchTab,
  workbenchTabLabel,
  workbenchTabTitle,
} from '../desktop/src/workbench.ts';
import {
  cockpitNotificationCandidate,
  CockpitNotificationTracker,
  notificationDelegationId,
  sendCockpitNotification,
} from '../desktop/src/notifications.ts';
import {
  sessionGroups,
  sessionLabel,
  sessionStatusDot,
} from '../desktop/src/cockpit.ts';
import { delegationWorkbenchHtml } from '../desktop/src/ui/delegation-ui.ts';

function makeParentItem(overrides = {}) {
  const base = {
    workItem: {
      id: 'wi-parent-1',
      projectId: 'p1',
      template: 'session',
      title: '登录校验重构',
      goal: '重构登录逻辑并复检',
      status: 'running',
      createdAt: '2026-12-04T08:00:00.000Z',
      updatedAt: '2026-12-04T08:05:00.000Z',
    },
    stage: {
      id: 'st-parent-1',
      workItemId: 'wi-parent-1',
      seq: 0,
      stageKey: 'session',
      capability: 'develop',
      status: 'claimed',
      agentId: 'agy-main',
      attempts: 1,
      updatedAt: '2026-12-04T08:05:00.000Z',
    },
    session: {
      stageId: 'st-parent-1',
      attempt: 1,
      state: 'waiting',
      rounds: [{ number: 1, inputs: [], steps: [], state: 'waiting', conclusion: '已委派 Codex 校验' }],
      pendingInputs: [],
      permissionMode: 'auto',
      canAccept: false,
      approvals: [],
    },
  };
  return {
    workItem: { ...base.workItem, ...(overrides.workItem ?? {}) },
    stage: { ...base.stage, ...(overrides.stage ?? {}) },
    session: { ...base.session, ...(overrides.session ?? {}) },
  };
}

function makeDelegation(overrides = {}) {
  return {
    id: 'd_test_1',
    parentWorkItemId: 'wi-parent-1',
    parentStageId: 'st-parent-1',
    parentAttempt: 1,
    parentRoundNumber: 1,
    chainId: 'ch_1',
    chainSeq: 1,
    depth: 1,
    childWorkItemId: 'wi-child-1',
    childStageId: 'st-child-1',
    targetAgentId: 'codex-rev',
    targetEngine: 'codex',
    targetModel: 'gpt-5.3-codex',
    effectivePermissionMode: 'auto',
    mode: 'readonly',
    title: '边界条件兜底校验',
    instruction: '检查所有空值边界',
    continuedFromRun: 0,
    status: 'running',
    deliveredToParent: false,
    changedFilesCount: 0,
    consecutiveFailures: 0,
    clientRequestId: 'req-1',
    createdAt: '2026-12-04T08:01:00.000Z',
    startedAt: '2026-12-04T08:01:01.000Z',
    ...overrides,
  };
}

test('CD-04: WorkbenchDelegationTab and delegation diff tab coexist with file tabs and deduplicate by id', () => {
  let state = createWorkbenchState();
  const dlgTab = {
    kind: 'delegation',
    id: delegationTabId('d_test_1'),
    delegationId: 'd_test_1',
    childWorkItemId: 'wi-child-1',
    childStageId: 'st-child-1',
    parentWorkItemId: 'wi-parent-1',
    title: '边界条件兜底校验',
    targetAgentId: 'codex-rev',
    targetEngine: 'codex',
    mode: 'readonly',
    loading: false,
  };
  state = upsertWorkbenchTab(state, dlgTab);
  assert.equal(state.open, true);
  assert.equal(state.tabs.length, 1);
  assert.equal(activeWorkbenchTab(state)?.id, 'delegation:d_test_1');
  assert.match(workbenchTabLabel(dlgTab), /codex-rev/);
  assert.match(workbenchTabTitle(dlgTab), /只读/);

  // Re-opening same delegation deduplicates
  state = upsertWorkbenchTab(state, { ...dlgTab, title: '边界条件兜底校验(更新)' });
  assert.equal(state.tabs.length, 1);

  // Open a file tab and a delegation diff tab inside the same workbench
  const fileTab = {
    kind: 'file',
    id: fileTabId('src/auth.ts'),
    workItemId: 'wi-parent-1',
    stageId: 'st-parent-1',
    attempt: 1,
    ref: { path: 'src/auth.ts' },
    rendered: true,
    loading: false,
    diffMode: 'none',
  };
  state = upsertWorkbenchTab(state, fileTab);
  const diffTab = {
    kind: 'diff',
    id: delegationDiffTabId('d_test_1'),
    delegationId: 'd_test_1',
    delegationTitle: '边界条件兜底校验',
    expanded: false,
    loading: false,
  };
  state = upsertWorkbenchTab(state, diffTab);
  assert.equal(state.tabs.length, 3);
  assert.match(workbenchTabLabel(diffTab), /改动/);
  assert.match(workbenchTabTitle(diffTab), /增量改动/);

  // Closing tabs steps back cleanly
  state = closeWorkbenchTab(state, diffTab.id);
  assert.equal(state.tabs.length, 2);
  state = closeWorkbenchTab(state, fileTab.id);
  state = closeWorkbenchTab(state, dlgTab.id);
  assert.equal(state.open, false);
  assert.equal(state.tabs.length, 0);
});

test('CD-04: notifications cover delegation_approval, delegation_attention (breach/429/limit), delegation_long_run and suppress premature waiting', () => {
  // 1. Running child suppresses premature parent waiting notification
  const runningParent = makeParentItem({
    session: {
      state: 'waiting',
      collaboration: {
        policy: { enabled: true, maxDelegationsPerChain: 6, maxParallelReadonly: 3, maxDepth: 1, longRunRemindMinutes: 30 },
        activeChainId: 'ch_1',
        activeChainUsed: 1,
        activeChainLimit: 6,
        waitingForDelegations: true,
        autoResumePaused: false,
        delegations: [makeDelegation({ status: 'running' })],
      },
    },
  });
  assert.equal(cockpitNotificationCandidate(runningParent, 'Antigravity'), undefined);

  // 2. Child approval bubbles immediately as delegation_approval
  const approvalParent = makeParentItem({
    session: {
      collaboration: {
        policy: { enabled: true, maxDelegationsPerChain: 6, maxParallelReadonly: 3, maxDepth: 1, longRunRemindMinutes: 30 },
        activeChainId: 'ch_1',
        activeChainUsed: 1,
        activeChainLimit: 6,
        waitingForDelegations: true,
        autoResumePaused: false,
        pendingApprovals: [{
          delegationId: 'd_test_1',
          childStageId: 'st-child-1',
          childWorkItemId: 'wi-child-1',
          childAttempt: 1,
          targetAgentId: 'codex-rev',
          targetEngine: 'codex',
          title: '边界条件兜底校验',
          approvalId: 'apr-1',
          tool: 'Bash',
          detail: 'npm test',
          kind: 'approval',
          createdAt: '2026-12-04T08:02:00.000Z',
        }],
        delegations: [makeDelegation({ status: 'waiting_approval' })],
      },
    },
  });
  const cApproval = cockpitNotificationCandidate(approvalParent, 'Antigravity');
  assert.equal(cApproval?.kind, 'delegation_approval');
  assert.equal(cApproval?.workItemId, 'wi-parent-1');
  assert.equal(cApproval?.delegationId, 'd_test_1');
  assert.match(cApproval?.body ?? '', /npm test/);

  // 3. Readonly breach triggers delegation_attention
  const breachParent = makeParentItem({
    session: {
      collaboration: {
        policy: { enabled: true, maxDelegationsPerChain: 6, maxParallelReadonly: 3, maxDepth: 1, longRunRemindMinutes: 30 },
        activeChainId: 'ch_1',
        activeChainUsed: 1,
        activeChainLimit: 6,
        waitingForDelegations: false,
        autoResumePaused: false,
        delegations: [makeDelegation({ status: 'completed', readonlyBreachFiles: ['src/auth.ts'], deliveredToParent: false })],
      },
    },
  });
  const cBreach = cockpitNotificationCandidate(breachParent, 'Antigravity');
  assert.equal(cBreach?.kind, 'delegation_attention');
  assert.match(cBreach?.body ?? '', /src\/auth\.ts/);

  // 4. Rate limited / limit_reached triggers delegation_attention
  const limitedParent = makeParentItem({
    session: {
      collaboration: {
        policy: { enabled: true, maxDelegationsPerChain: 6, maxParallelReadonly: 3, maxDepth: 1, longRunRemindMinutes: 30 },
        activeChainId: 'ch_1',
        activeChainUsed: 6,
        activeChainLimit: 6,
        waitingForDelegations: false,
        autoResumePaused: false,
        blockedReason: 'limit_reached',
        blockedDetail: '本次协作链已用完上限（6/6）',
        delegations: [makeDelegation({ status: 'completed', deliveredToParent: true })],
      },
    },
  });
  const cLimit = cockpitNotificationCandidate(limitedParent, 'Antigravity');
  assert.equal(cLimit?.kind, 'delegation_attention');
  assert.match(cLimit?.title ?? '', /上限/);

  // 5. Long-run remind triggers delegation_long_run once (deduplicated by tracker)
  const longRunParent = makeParentItem({
    session: {
      collaboration: {
        policy: { enabled: true, maxDelegationsPerChain: 6, maxParallelReadonly: 3, maxDepth: 1, longRunRemindMinutes: 30 },
        activeChainId: 'ch_1',
        activeChainUsed: 1,
        activeChainLimit: 6,
        waitingForDelegations: true,
        autoResumePaused: false,
        delegations: [makeDelegation({ status: 'running', longRunRemindedAt: '2026-12-04T08:35:00.000Z' })],
      },
    },
  });
  const cLong = cockpitNotificationCandidate(longRunParent, 'Antigravity');
  assert.equal(cLong?.kind, 'delegation_long_run');

  const tracker = new CockpitNotificationTracker('http://127.0.0.1:7420', undefined);
  const snapshot = {
    available: true,
    agents: [{ id: 'agy-main', name: 'Antigravity', engine: 'agy' }],
    todayInterventions: { called: 0, proactive: 0, acceptance: 0, handoff: 0, escape: 0 },
    items: [runningParent],
  };
  tracker.seed(snapshot);
  const first = tracker.newCandidates({ ...snapshot, items: [longRunParent] });
  assert.equal(first.length, 1);
  const second = tracker.newCandidates({ ...snapshot, items: [longRunParent] });
  assert.equal(second.length, 0);
});

test('CD-04: sidebar grouping promotes parent to 等我 on child approval/block and keeps it in 运行中 while child runs', () => {
  const runningParent = makeParentItem({
    workItem: { id: 'wi-run' },
    session: {
      state: 'waiting',
      collaboration: {
        policy: { enabled: true, maxDelegationsPerChain: 6, maxParallelReadonly: 3, maxDepth: 1, longRunRemindMinutes: 30 },
        activeChainUsed: 1,
        activeChainLimit: 6,
        waitingForDelegations: true,
        autoResumePaused: false,
        delegations: [makeDelegation({ status: 'running' })],
      },
    },
  });
  const blockedParent = makeParentItem({
    workItem: { id: 'wi-need' },
    session: {
      state: 'running',
      collaboration: {
        policy: { enabled: true, maxDelegationsPerChain: 6, maxParallelReadonly: 3, maxDepth: 1, longRunRemindMinutes: 30 },
        activeChainUsed: 1,
        activeChainLimit: 6,
        waitingForDelegations: true,
        autoResumePaused: false,
        blockedReason: 'rate_limited',
        delegations: [makeDelegation({ status: 'rate_limited' })],
      },
    },
  });

  const groups = sessionGroups([runningParent, blockedParent]);
  const waitingIds = groups.find(g => g.key === 'waiting').items.map(i => i.workItem.id);
  const runningIds = groups.find(g => g.key === 'running').items.map(i => i.workItem.id);
  assert.deepEqual(waitingIds, ['wi-need']);
  assert.deepEqual(runningIds, ['wi-run']);
  assert.equal(sessionStatusDot(runningParent), 'running');
  assert.equal(sessionLabel(runningParent), '等待子任务');
  assert.equal(sessionLabel(blockedParent), '子任务限流，待改派');
});

test('CD-04: delegationWorkbenchHtml renders breach banner, reassign buttons, child approval card and follow-up compose', () => {
  const agents = [
    { id: 'codex-rev', name: 'Codex', engine: 'codex' },
    { id: 'claude-rev', name: 'Claude', engine: 'claude-code' },
  ];
  const del = makeDelegation({
    status: 'rate_limited',
    error: '429 Too Many Requests',
    readonlyBreachFiles: ['src/login.ts'],
    changedFilesCount: 1,
    continuedFromRun: 1,
  });
  const html = delegationWorkbenchHtml({
    tab: {
      kind: 'delegation',
      id: delegationTabId(del.id),
      delegationId: del.id,
      childWorkItemId: del.childWorkItemId,
      childStageId: del.childStageId,
      parentWorkItemId: del.parentWorkItemId,
      title: del.title,
      targetAgentId: del.targetAgentId,
      targetEngine: del.targetEngine,
      targetModel: del.targetModel,
      mode: del.mode,
      delegation: del,
      item: {
        workItem: makeParentItem().workItem,
        stage: { ...makeParentItem().stage, id: del.childStageId },
        session: {
          ...makeParentItem().session,
          approvals: [{ id: 'apr-2', tool: 'Bash', detail: 'git diff', at: '2026-12-04T08:03:00.000Z', status: 'pending' }],
        },
      },
      loading: false,
    },
    agents,
    roundsHtml: '<article class="session-round">测试轮次</article>',
    renderApprovalCard: a => `<div data-approval-card="${a.id}">${a.tool}</div>`,
    nowMs: Date.parse('2026-12-04T08:01:46.000Z'),
  });

  assert.match(html, /data-wb-delegation="d_test_1"/);
  assert.match(html, /第 2 次复检/);
  assert.match(html, /data-wb-dlg-breach/);
  assert.match(html, /src\/login\.ts/);
  assert.match(html, /data-dlg-diff="d_test_1"/);
  assert.match(html, /data-dlg-reassign="d_test_1" data-dlg-target="claude-rev"/);
  assert.match(html, /data-approval-card="apr-2"/);
  assert.match(html, /data-wb-dlg-compose/);
  assert.match(html, /45s/);
});

test('Review regressions: question notification body uses question prompt and sendCockpitNotification forwards delegationId in extra', async () => {
  const questionParent = makeParentItem({
    session: {
      collaboration: {
        policy: { enabled: true, maxDelegationsPerChain: 6, maxParallelReadonly: 3, maxDepth: 1, longRunRemindMinutes: 30 },
        activeChainId: 'ch_1',
        activeChainUsed: 1,
        activeChainLimit: 6,
        waitingForDelegations: true,
        autoResumePaused: false,
        pendingApprovals: [{
          delegationId: 'd_q_1',
          childStageId: 'st-child-q',
          childWorkItemId: 'wi-child-q',
          childAttempt: 1,
          targetAgentId: 'claude-rev',
          targetEngine: 'claude-code',
          title: '架构审查',
          approvalId: 'apr-q-1',
          tool: 'AskUserQuestion',
          kind: 'question',
          questions: [{ id: 'q1', header: '兼容策略', question: '是否需要兼容 v1 旧版客户端？', options: [{ label: '是' }, { label: '否' }] }],
          createdAt: '2026-12-04T08:02:00.000Z',
        }],
        delegations: [makeDelegation({ id: 'd_q_1', status: 'waiting_approval' })],
      },
    },
  });
  const candidate = cockpitNotificationCandidate(questionParent, 'Antigravity');
  assert.equal(candidate?.kind, 'delegation_approval');
  assert.equal(candidate?.delegationId, 'd_q_1');
  assert.match(candidate?.body ?? '', /是否需要兼容 v1 旧版客户端/);
  assert.doesNotMatch(candidate?.body ?? '', /想用 AskUserQuestion/);

  const sentPayloads = [];
  const res = await sendCockpitNotification(candidate, {
    available: () => true,
    permissionState: async () => 'granted',
    isPermissionGranted: async () => true,
    requestPermission: async () => 'granted',
    sendNotification: async payload => { sentPayloads.push(payload); return 'sent'; },
  });
  assert.equal(res, 'sent');
  assert.equal(sentPayloads[0].extra.delegationId, 'd_q_1');
  assert.equal(notificationDelegationId(sentPayloads[0].extra), 'd_q_1');
});
