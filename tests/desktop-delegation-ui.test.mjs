import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import {
  activeDelegationsConfirmHtml,
  collabCallbackInputHtml,
  collaborationComposerControlHtml,
  collaborationComposerPipelineHtml,
  collaborationDockBarHtml,
  collaborationTimelineWorkbenchHtml,
  delegationApprovalCardsHtml,
  delegationFeedCardsHtml,
  roundCollaborationStepperHtml,
  sessionCollabHeaderPillHtml,
  sidebarChildDelegationsHtml,
} from '../desktop/src/ui/delegation-ui.ts';
import { processesDialogHtml } from '../desktop/src/ui/processes-settings.ts';
import { CoreClient } from '../desktop/src/api.ts';

const AGENTS = [
  { id: 'agy', name: 'Antigravity', engine: 'agy', permissionMode: 'auto', models: [{ value: 'default', label: '默认', source: 'default' }] },
  { id: 'codex', name: 'Codex', engine: 'codex', permissionMode: 'auto', models: [{ value: 'default', label: '默认', source: 'default' }] },
  { id: 'claude', name: 'Claude', engine: 'claude-code', permissionMode: 'auto', models: [{ value: 'default', label: '默认', source: 'default' }] },
];

function makeDelegation(overrides = {}) {
  return {
    id: 'd_ui_1',
    parentWorkItemId: 'wi-p1',
    parentStageId: 'st-p1',
    parentAttempt: 1,
    parentRoundNumber: 1,
    chainId: 'ch_1',
    chainSeq: 1,
    depth: 1,
    childWorkItemId: 'wi-c1',
    childStageId: 'st-c1',
    targetAgentId: 'codex',
    targetEngine: 'codex',
    effectivePermissionMode: 'auto',
    mode: 'readonly',
    title: '边界兜底校验',
    instruction: '检查边界',
    continuedFromRun: 0,
    status: 'running',
    deliveredToParent: false,
    changedFilesCount: 0,
    consecutiveFailures: 0,
    clientRequestId: 'req-1',
    createdAt: '2026-12-04T08:00:00.000Z',
    startedAt: '2026-12-04T08:00:00.000Z',
    livePreview: 'Bash pnpm test',
    ...overrides,
  };
}

test('CD-05 pure renderers: feed single/parallel cards, dock bar, bubbling approvals, sidebar nesting, composer popover, 409 guard & process settings', () => {
  const d1 = makeDelegation({ id: 'd1', targetAgentId: 'codex', targetEngine: 'codex', status: 'running' });
  const d2 = makeDelegation({
    id: 'd2',
    targetAgentId: 'claude',
    targetEngine: 'claude-code',
    status: 'completed',
    conclusion: '第 1 行结论\n第 2 行详细说明，检查完 12 个文件无异常。',
    changedFilesCount: 1,
    readonlyBreachFiles: ['src/leak.ts'],
    continuedFromRun: 1,
  });

  // Single vs Parallel group
  const singleHtml = delegationFeedCardsHtml([d1], AGENTS);
  assert.match(singleHtml, /data-dlg-card="d1"/);
  assert.doesNotMatch(singleHtml, /data-dlg-parallel-group/);
  assert.match(singleHtml, /Bash pnpm test/);

  const parallelHtml = delegationFeedCardsHtml([d1, d2], AGENTS);
  assert.match(parallelHtml, /data-dlg-parallel-group/);
  assert.match(parallelHtml, /并行协作（1\/2）/);
  assert.match(parallelHtml, /第 2 次复检/);
  assert.match(parallelHtml, /只读越权：修改了 1 个文件/);

  // Dock bar: zero output when inactive, rich controls when active / paused / limit_reached
  assert.equal(collaborationDockBarHtml({
    policy: { enabled: true, maxDelegationsPerChain: 6, maxParallelReadonly: 3, maxDepth: 1, longRunRemindMinutes: 30 },
    activeChainUsed: 0,
    activeChainLimit: 6,
    waitingForDelegations: false,
    autoResumePaused: false,
    delegations: [],
  }, AGENTS), '');

  const runningDock = collaborationDockBarHtml({
    policy: { enabled: true, maxDelegationsPerChain: 6, maxParallelReadonly: 3, maxDepth: 1, longRunRemindMinutes: 30 },
    activeChainUsed: 2,
    activeChainLimit: 6,
    waitingForDelegations: true,
    autoResumePaused: false,
    delegations: [d1, d2],
  }, AGENTS);
  assert.match(runningDock, /等待子任务 Codex/);
  assert.match(runningDock, /2\/6/);
  assert.match(runningDock, /data-collab-pause="true"/);
  assert.match(runningDock, /data-collab-cancel-all/);

  const limitDock = collaborationDockBarHtml({
    policy: { enabled: true, maxDelegationsPerChain: 6, maxParallelReadonly: 3, maxDepth: 1, longRunRemindMinutes: 30 },
    activeChainUsed: 6,
    activeChainLimit: 6,
    waitingForDelegations: false,
    autoResumePaused: false,
    blockedReason: 'limit_reached',
    blockedDetail: '已达 6/6 上限',
    delegations: [d2],
  }, AGENTS);
  assert.match(limitDock, /data-collab-extend="6"/);
  assert.match(limitDock, /追加 6 次并继续/);

  // Bubbling approval card
  const approvalHtml = delegationApprovalCardsHtml([{
    delegationId: 'd1',
    childStageId: 'st-c1',
    childWorkItemId: 'wi-c1',
    childAttempt: 1,
    targetAgentId: 'codex',
    targetEngine: 'codex',
    title: '边界兜底校验',
    approvalId: 'apr-9',
    tool: 'Bash',
    detail: 'pnpm test',
    kind: 'approval',
    createdAt: '2026-12-04T08:01:00.000Z',
  }], AGENTS);
  assert.match(approvalHtml, /子任务 Codex 等你批准/);
  assert.match(approvalHtml, /data-dlg-approve="allow"/);
  assert.match(approvalHtml, /data-dlg-open="d1"/);

  // Sidebar collapsible child rows
  const collapsedSidebar = sidebarChildDelegationsHtml('wi-p1', {
    policy: { enabled: true, maxDelegationsPerChain: 6, maxParallelReadonly: 3, maxDepth: 1, longRunRemindMinutes: 30 },
    activeChainUsed: 1,
    activeChainLimit: 6,
    waitingForDelegations: true,
    autoResumePaused: false,
    delegations: [d1],
  }, AGENTS, false);
  assert.match(collapsedSidebar, /data-sidebar-toggle-children="wi-p1"/);
  assert.doesNotMatch(collapsedSidebar, /data-sidebar-child-list/);

  const expandedSidebar = sidebarChildDelegationsHtml('wi-p1', {
    policy: { enabled: true, maxDelegationsPerChain: 6, maxParallelReadonly: 3, maxDepth: 1, longRunRemindMinutes: 30 },
    activeChainUsed: 1,
    activeChainLimit: 6,
    waitingForDelegations: true,
    autoResumePaused: false,
    delegations: [d1],
  }, AGENTS, true);
  assert.match(expandedSidebar, /data-sidebar-open-dlg="d1"/);

  // Composer control & popover (B+C strategy topology cards + zero /collab-* text stuffing; sole-checked Agent disabled)
  const popoverHtml = collaborationComposerControlHtml({
    scope: 'new',
    policy: { enabled: true, strategy: 'auto', maxDelegationsPerChain: 8, allowedAgentIds: ['codex'] },
    agents: AGENTS,
    popoverOpen: true,
  });
  assert.match(popoverHtml, /data-collab-popover="new"/);
  assert.doesNotMatch(popoverHtml, /collab-popover-desc/, 'DESIGN.md forbids explanatory paragraph inside popover');
  assert.match(popoverHtml, /value="codex" checked disabled/, 'sole checked agent must be disabled to prevent empty snap-back');
  assert.match(popoverHtml, /data-collab-strategy="auto"/);
  assert.match(popoverHtml, /data-collab-strategy="verify"/);
  assert.match(popoverHtml, /data-collab-strategy="dual_review"/);
  assert.doesNotMatch(popoverHtml, /data-collab-insert-skill/, 'B+C must not render raw /collab-* text-stuffing buttons');
  assert.match(popoverHtml, /value="8"/);

  // 409 confirm bar
  const confirmHtml = activeDelegationsConfirmHtml({
    actionLabel: '验收通过',
    activeDelegations: [{ id: 'd1', title: '边界兜底校验', targetAgentId: 'codex', status: 'running' }],
  });
  assert.match(confirmHtml, /data-collab-guard-proceed/);
  assert.match(confirmHtml, /验收通过/);

  // Process settings UI includes delegationLongRunRemindMinutes (default 30)
  const procHtml = processesDialogHtml({
    data: {
      settings: {
        idleTimeoutMs: 1_800_000,
        maxIdleHotProcesses: 3,
        autoRetireOutdatedCodex: true,
        goalLongRunRemindMinutes: 60,
        delegationLongRunRemindMinutes: 30,
      },
      summary: { totalLive: 0, running: 0, idle: 0, outdated: 0, elsewhere: 0, hibernated: 0, byEngine: { codex: 0, 'claude-code': 0, agy: 0 } },
      items: [],
    },
  });
  assert.match(procHtml, /name="delegationLongRunRemindMinutes"/);
  assert.match(procHtml, /30 分钟（默认）/);
});

test('CD-05 JSDOM interactive flow: feed cards, sidebar child open -> right workbench, bubbling approval, dock pause, popover PATCH, and 409 ACTIVE_DELEGATIONS retry', async t => {
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', { url: 'http://localhost/' });
  const keys = ['window', 'document', 'Node', 'Element', 'HTMLElement', 'FormData', 'AbortController', 'AbortSignal', 'fetch', 'localStorage', 'requestAnimationFrame', 'cancelAnimationFrame'];
  const originals = new Map(keys.map(k => [k, globalThis[k]]));
  Object.assign(globalThis, {
    window: dom.window,
    document: dom.window.document,
    Node: dom.window.Node,
    Element: dom.window.Element,
    HTMLElement: dom.window.HTMLElement,
    FormData: dom.window.FormData,
    AbortController: dom.window.AbortController,
    AbortSignal: dom.window.AbortSignal,
    localStorage: dom.window.localStorage,
    requestAnimationFrame: fn => setTimeout(() => fn(Date.now()), 0),
    cancelAnimationFrame: id => clearTimeout(id),
  });

  const calls = [];
  const d1 = makeDelegation({ id: 'd_dom_1', targetAgentId: 'codex', targetEngine: 'codex', status: 'waiting_approval' });
  const d2 = makeDelegation({
    id: 'd_dom_2',
    targetAgentId: 'claude',
    targetEngine: 'claude-code',
    title: '安全校验 <img src=x onerror=alert(1)>',
    status: 'completed',
    conclusion: 'Claude 复核通过',
    changedFilesCount: 1,
  });

  const parentItem = {
    workItem: {
      id: 'wi-p1',
      projectId: 'p1',
      template: 'session',
      title: '登录模块重构',
      goal: '重构并双引擎校验',
      status: 'running',
      requestedAgents: { develop: 'agy' },
      collaboration: { enabled: true, maxDelegationsPerChain: 6, maxParallelReadonly: 3, maxDepth: 1, longRunRemindMinutes: 30 },
      createdAt: '2026-12-04T08:00:00.000Z',
      updatedAt: '2026-12-04T08:02:00.000Z',
    },
    stage: {
      id: 'st-p1',
      workItemId: 'wi-p1',
      seq: 0,
      stageKey: 'session',
      capability: 'develop',
      status: 'claimed',
      agentId: 'agy',
      attempts: 1,
      updatedAt: '2026-12-04T08:02:00.000Z',
    },
    session: {
      stageId: 'st-p1',
      attempt: 1,
      state: 'review',
      rounds: [{ number: 1, inputs: [{ seq: 1, text: '开始重构', at: '2026-12-04T08:00:00.000Z', delivered: true }], steps: [], state: 'review', conclusion: '已委派 Codex 和 Claude 校验。' }],
      pendingInputs: [],
      permissionMode: 'auto',
      canAccept: true,
      approvals: [],
      collaboration: {
        policy: { enabled: true, maxDelegationsPerChain: 6, maxParallelReadonly: 3, maxDepth: 1, longRunRemindMinutes: 30 },
        activeChainId: 'ch_1',
        activeChainUsed: 2,
        activeChainLimit: 6,
        waitingForDelegations: true,
        autoResumePaused: false,
        pendingApprovals: [
          {
            delegationId: 'd_dom_1',
            childStageId: 'st-c1',
            childWorkItemId: 'wi-c1',
            childAttempt: 1,
            targetAgentId: 'codex',
            targetEngine: 'codex',
            title: '边界兜底校验',
            approvalId: 'apr-child-1',
            tool: 'Bash',
            detail: 'pnpm test',
            kind: 'approval',
            createdAt: '2026-12-04T08:01:00.000Z',
          },
          {
            delegationId: 'd_dom_1',
            childStageId: 'st-c1',
            childWorkItemId: 'wi-c1',
            childAttempt: 1,
            targetAgentId: 'codex',
            targetEngine: 'codex',
            title: '边界兜底校验',
            approvalId: 'apr-child-q1',
            tool: 'AskUserQuestion',
            kind: 'question',
            questions: [{
              id: 'q_compat',
              header: '兼容范围',
              question: '是否保留旧导出字段？',
              options: [{ label: '保留' }, { label: '移除' }],
            }],
            createdAt: '2026-12-04T08:01:05.000Z',
          },
        ],
        delegations: [d1, d2],
      },
    },
  };

  const snapshot = {
    available: true,
    sessionStream: false,
    defaultProjectId: 'p1',
    projects: [{ id: 'p1', name: 'Demo', workspaceDir: '/repo', pathExists: true, isGitRepo: true }],
    agents: AGENTS,
    todayInterventions: { called: 0, proactive: 0, acceptance: 0, handoff: 0, escape: 0 },
    items: [parentItem],
  };

  globalThis.fetch = async (url, init = {}) => {
    const u = new URL(String(url));
    const path = u.pathname;
    const method = init.method ?? 'GET';
    calls.push({ method, path, search: u.search, body: init.body ? JSON.parse(init.body) : undefined });

    if (path === '/api/v1/events') {
      return new Response(new ReadableStream({
        start(c) { init.signal?.addEventListener('abort', () => { try { c.close(); } catch {} }, { once: true }); },
      }), { headers: { 'content-type': 'text/event-stream' } });
    }
    if (path === '/api/v1/snapshot') return Response.json({ seq: 0, workItems: [] });
    if (path === '/api/v1/cockpit') return Response.json(snapshot);
    if (path === '/api/v1/cockpit/slash-catalog') return Response.json({ engine: 'agy', skills: [], commands: [], catalogVersion: 'v1' });
    if (path === '/api/v1/delegations/d_dom_1') {
      return Response.json({
        delegation: d1,
        workItem: { ...parentItem.workItem, id: 'wi-c1', parentWorkItemId: 'wi-p1', title: d1.title },
        stage: { ...parentItem.stage, id: 'st-c1', workItemId: 'wi-c1', agentId: 'codex' },
        session: {
          stageId: 'st-c1',
          attempt: 1,
          state: 'running',
          rounds: [{
            number: 1,
            inputs: [],
            steps: [{
              id: 'child-step-1',
              kind: 'command',
              name: 'Bash',
              text: 'pnpm test',
              output: 'CHILD_TOOL_OUTPUT_VERIFIED_42_PASS',
              status: 'completed',
            }],
            state: 'running',
            conclusion: '正在核对边界…',
          }],
          pendingInputs: [],
          permissionMode: 'auto',
          canAccept: false,
          approvals: [{ id: 'apr-child-1', tool: 'Bash', detail: 'pnpm test', at: '2026-12-04T08:01:00.000Z', status: 'pending' }],
        },
      });
    }
    if (path === '/api/v1/delegations/d_dom_2/diff') {
      return Response.json({
        rounds: [{ attempt: 1, round: 1, base: 'aaa', head: 'bbb', files: [{ status: 'M', path: 'src/a.ts', additions: 2, deletions: 1 }], recordedAt: '2026-12-04T08:02:00.000Z' }],
        current: { attempt: 1, round: 1, base: 'aaa', head: 'bbb', scope: 'round', stat: 'M src/a.ts (+2 -1)', patch: 'diff --git a/src/a.ts b/src/a.ts\n', files: [{ status: 'M', path: 'src/a.ts', additions: 2, deletions: 1 }], recordedAt: '2026-12-04T08:02:00.000Z' },
      });
    }
    if (path.startsWith('/api/v1/stages/st-c1/approvals/') && method === 'POST') {
      const reqId = path.split('/').pop();
      parentItem.session.collaboration.pendingApprovals = parentItem.session.collaboration.pendingApprovals.filter(a => a.approvalId !== reqId);
      return Response.json({ seq: 2 }, { status: 202 });
    }
    if (path === '/api/v1/stages/st-p1/collaboration/pause' && method === 'POST') {
      parentItem.session.collaboration.autoResumePaused = true;
      return Response.json({ collaboration: parentItem.session.collaboration });
    }
    if (path === '/api/v1/stages/st-p1/collaboration' && method === 'PATCH') {
      parentItem.session.collaboration.policy.enabled = Boolean(JSON.parse(init.body).enabled);
      return Response.json({ collaboration: parentItem.session.collaboration });
    }
    if (path === '/api/v1/stages/st-p1/accept' && method === 'POST') {
      if (u.searchParams.get('stopActiveDelegations') !== '1') {
        return Response.json({
          error: '当前有 1 个协作子任务正在运行',
          code: 'ACTIVE_DELEGATIONS',
          activeDelegations: [{ id: 'd_dom_1', title: d1.title, targetAgentId: 'codex', status: 'running' }],
        }, { status: 409 });
      }
      parentItem.session.state = 'accepted';
      return Response.json({ accepted: true });
    }
    return Response.json({});
  };

  const { CockpitApp } = await import('../desktop/src/ui/cockpit.ts');
  const root = dom.window.document.getElementById('root');
  const client = new CoreClient('http://127.0.0.1:7420', 'test-token');
  const app = new CockpitApp(client, root, () => {}, () => {}, snapshot);

  t.after(() => {
    app.stop();
    for (const [k, v] of originals) globalThis[k] = v;
    dom.window.close();
  });

  await app.start();
  const flush = () => new Promise(r => setTimeout(r, 30));

  // Select parent session
  root.querySelector('[data-session="wi-p1"]').click();
  await flush();

  // 1. Main feed renders parallel delegation group + dock bar + bubbling approval card
  assert.ok(root.querySelector('[data-dlg-parallel-group]'), 'parallel group should render in main feed');
  assert.ok(root.querySelector('[data-collab-dock-bar]'), 'collaboration dock bar should render');
  assert.ok(root.querySelector('[data-dlg-bubble-approval="apr-child-1"]'), 'bubbling child approval should render');

  // 2. Sidebar parent-child expand & click child -> opens right split WorkbenchDelegationTab
  const toggleChildrenBtn = root.querySelector('[data-sidebar-toggle-children="wi-p1"]');
  assert.ok(toggleChildrenBtn);
  toggleChildrenBtn.click();
  await flush();
  const openChildBtn = root.querySelector('[data-sidebar-open-dlg="d_dom_1"]');
  assert.ok(openChildBtn, 'expanded sidebar should show child delegation row');
  openChildBtn.click();
  await flush();
  assert.ok(root.querySelector('[data-wb-delegation="d_dom_1"]'), 'right split workbench should render child delegation tab');

  // 2b. Child tool <details> lazy-loads child step output & SSE/re-render preserves <input data-wb-dlg-input> reference (#11 & #12)
  const wbComposeInputBefore = root.querySelector('[data-wb-dlg-input]');
  assert.ok(wbComposeInputBefore, 'child workbench compose input should exist');
  wbComposeInputBefore.value = '正在输入拼音草稿';
  const childToolDetails = root.querySelector('[data-session-delegation] details.session-tool[data-step="child-step-1"]');
  assert.ok(childToolDetails, 'child tool step details should render inside workbench');
  childToolDetails.open = true;
  childToolDetails.dispatchEvent(new dom.window.Event('toggle'));
  assert.match(childToolDetails.innerHTML, /CHILD_TOOL_OUTPUT_VERIFIED_42_PASS/, 'expanding child tool step must load child step output');

  // Simulate incremental child round update -> compose <input> DOM node & draft must stay identical!
  app['updateDelegationTab']('d_dom_1', tab => ({
    ...tab,
    item: {
      ...tab.item,
      session: {
        ...tab.item.session,
        rounds: [{
          ...tab.item.session.rounds[0],
          conclusion: '正在核对边界…（增量流式更新）',
        }],
      },
    },
  }));
  const wbComposeInputAfter = root.querySelector('[data-wb-dlg-input]');
  assert.equal(wbComposeInputAfter, wbComposeInputBefore, 'SSE update must preserve exact <input> DOM node without disrupting IME');
  assert.equal(wbComposeInputAfter.value, '正在输入拼音草稿');

  // 2c. Escape key closes active WorkbenchDelegationTab (#18)
  root.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  await flush();
  assert.equal(Boolean(root.querySelector('[data-session-delegation]:not([hidden])')), false, 'Escape should close active delegation workbench tab');

  // 3. Open child diff tab via feed card button -> title shows escaped delegationTitle (#19)
  root.querySelector('[data-dlg-diff="d_dom_2"]').click();
  await flush();
  assert.ok(calls.some(c => c.path === '/api/v1/delegations/d_dom_2/diff'), 'should request delegation diff endpoint');
  const diffBarTitle = root.querySelector('.session-diff-bar-title');
  assert.ok(diffBarTitle);
  assert.match(diffBarTitle.textContent ?? '', /子任务「安全校验 <img src=x onerror=alert\(1\)>」的改动/);
  assert.equal(diffBarTitle.querySelector('img'), null, 'delegationTitle in diff header must be HTML-escaped');

  // 4. Deny bubbling child tool approval WITH rejection reason & answer bubbling structured question (#11 & #19)
  const noteArea = root.querySelector('[data-dlg-bubble-approval="apr-child-1"] [data-approval-message]');
  assert.ok(noteArea, 'bubbling child approval card should provide rejection note textarea');
  noteArea.value = '请改用只读命令';
  root.querySelector('[data-dlg-bubble-approval="apr-child-1"] [data-dlg-approve="deny"]').click();
  await flush();
  assert.ok(calls.some(c => c.path === '/api/v1/stages/st-c1/approvals/apr-child-1' && c.body?.decision === 'deny' && c.body?.message === '请改用只读命令'));

  const questionRadio = root.querySelector('[data-dlg-bubble-approval="apr-child-q1"] input[type="radio"]');
  assert.ok(questionRadio, 'bubbling structured question radio should render');
  questionRadio.checked = true;
  root.querySelector('[data-dlg-bubble-approval="apr-child-q1"] [data-dlg-approve="allow"]').click();
  await flush();
  const questionSubmitCall = calls.find(c => c.path === '/api/v1/stages/st-c1/approvals/apr-child-q1');
  assert.ok(questionSubmitCall, 'bubbling question submit should call approvals API');
  assert.deepEqual(questionSubmitCall.body?.answers, { q_compat: ['保留'] }, 'bubbling question submit MUST send structured answers');

  // 5. Pause auto-resume from dock bar
  root.querySelector('[data-collab-pause="true"]').click();
  await flush();
  assert.ok(calls.some(c => c.path === '/api/v1/stages/st-p1/collaboration/pause' && c.body?.paused === true));

  // 6. Open ⇄ 协作 popover and toggle off -> PATCH /stages/:id/collaboration
  root.querySelector('[data-collab-open-popover="session"]').click();
  await flush();
  const checkbox = root.querySelector('[data-collab-toggle-enabled="session"]');
  assert.ok(checkbox);
  checkbox.checked = false;
  checkbox.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
  await flush();
  assert.ok(calls.some(c => c.method === 'PATCH' && c.path === '/api/v1/stages/st-p1/collaboration' && c.body?.enabled === false));

  // 7. Trigger 409 ACTIVE_DELEGATIONS on acceptSession -> inline confirmation -> retry with stopActiveDelegations=1
  const acceptBtn = root.querySelector('[data-session-accept]');
  assert.ok(acceptBtn, 'accept button should exist');
  acceptBtn.click();
  await flush();
  const proceedBtn = root.querySelector('[data-collab-guard-proceed]');
  assert.ok(proceedBtn, '409 ACTIVE_DELEGATIONS should render inline confirmation bar');
  proceedBtn.click();
  await flush();
  assert.ok(
    calls.some(c => c.path === '/api/v1/stages/st-p1/accept' && c.search.includes('stopActiveDelegations=1')),
    'clicking proceed should retry with stopActiveDelegations=1',
  );
});

test('B+C fusion pure renderers: SOTA reviewer model/effort picker, pipeline preview, top telemetry pill, timeline drawer, missed-review guard & structured callback node', () => {
  const richAgents = [
    {
      id: 'agy',
      name: 'Antigravity',
      engine: 'agy',
      permissionMode: 'auto',
      defaultModel: 'gemini-4-neon',
      models: [
        { value: 'default', label: '默认', source: 'default', supportedEfforts: ['low', 'medium', 'high', 'xhigh'] },
        { value: 'gemini-4-neon', label: 'gemini-4-neon', source: 'runtime', supportedEfforts: ['low', 'medium', 'high', 'xhigh'] },
      ],
    },
    {
      id: 'codex',
      name: 'Codex',
      engine: 'codex',
      permissionMode: 'auto',
      defaultModel: 'gpt-5.3-codex',
      models: [
        { value: 'default', label: '默认', source: 'default', supportedEfforts: ['medium', 'high', 'xhigh'] },
        { value: 'gpt-5.3-codex', label: 'gpt-5.3-codex', source: 'catalog', supportedEfforts: ['medium', 'high', 'xhigh'] },
      ],
    },
    {
      id: 'claude',
      name: 'Claude',
      engine: 'claude-code',
      permissionMode: 'auto',
      defaultModel: 'claude-opus-4-6',
      models: [
        { value: 'default', label: '默认', source: 'default', supportedEfforts: ['low', 'medium', 'high', 'max'] },
        { value: 'claude-opus-4-6', label: 'claude-opus-4-6', source: 'catalog', supportedEfforts: ['low', 'medium', 'high', 'max'] },
      ],
    },
  ];

  // 1. Popover with verify + SOTA reviewer model & effort
  const verifyPopover = collaborationComposerControlHtml({
    scope: 'session',
    policy: {
      enabled: true,
      strategy: 'verify',
      reviewers: [{ agentId: 'codex', model: 'gpt-5.3-codex', effort: 'xhigh', focus: '兜底校验' }],
      maxDelegationsPerChain: 6,
    },
    agents: richAgents,
    parentAgentId: 'agy',
    popoverOpen: true,
    focusedReviewerSlot: 0,
    envReady: true,
  });
  assert.match(verifyPopover, /data-collab-reviewer-slot="0"/);
  assert.match(verifyPopover, /data-collab-reviewer-model="session"/);
  assert.match(verifyPopover, /value="gpt-5\.3-codex" selected/);
  assert.match(verifyPopover, /data-effort-value="xhigh"/);
  assert.match(verifyPopover, /本轮已就绪/);

  // 2. Embedded pipeline preview inside composer (zero prompt pollution)
  const pipelineHtml = collaborationComposerPipelineHtml({
    scope: 'session',
    policy: {
      enabled: true,
      strategy: 'dual_review',
      reviewers: [
        { agentId: 'codex', model: 'gpt-5.3-codex', effort: 'xhigh', focus: '边界与回归' },
        { agentId: 'claude', model: 'claude-opus-4-6', effort: 'max', focus: '架构与简洁性' },
      ],
    },
    agents: richAgents,
    parentAgentId: 'agy',
  });
  assert.match(pipelineHtml, /data-collab-composer-pipeline="session"/);
  assert.match(pipelineHtml, /Antigravity 执行/);
  assert.match(pipelineHtml, /gpt-5\.3-codex · xhigh/);
  assert.match(pipelineHtml, /claude-opus-4-6 · max/);
  assert.match(pipelineHtml, /data-collab-open-reviewer="session" data-reviewer-slot="1"/);

  // 3. Top header telemetry pill across states
  const runningPill = sessionCollabHeaderPillHtml({
    collab: {
      policy: { enabled: true, strategy: 'verify', maxDelegationsPerChain: 6, maxParallelReadonly: 3, maxDepth: 1, longRunRemindMinutes: 30 },
      activeChainUsed: 1,
      activeChainLimit: 6,
      waitingForDelegations: true,
      autoResumePaused: false,
      envReady: true,
      delegations: [makeDelegation({ id: 'd_pill', targetAgentId: 'codex', targetEngine: 'codex', targetModel: 'gpt-5.3-codex', targetEffort: 'xhigh', status: 'running' })],
    },
    agents: richAgents,
    sessionRunning: false,
    timelineOpen: false,
  });
  assert.match(runningPill, /data-collab-timeline-open/);
  assert.match(runningPill, /Codex 协作中/);

  const idleUnrunPill = sessionCollabHeaderPillHtml({
    collab: {
      policy: { enabled: true, strategy: 'verify', maxDelegationsPerChain: 6, maxParallelReadonly: 3, maxDepth: 1, longRunRemindMinutes: 30 },
      activeChainUsed: 0,
      activeChainLimit: 6,
      waitingForDelegations: false,
      autoResumePaused: false,
      envReady: true,
      delegations: [],
    },
    agents: richAgents,
    sessionRunning: false,
    timelineOpen: false,
  });
  assert.match(idleUnrunPill, /兜底校验 · 未委派/);

  // 4. Round stepper: missed-review guard on verify round with 0 delegations vs solo receipt on auto
  const settledRound = { number: 2, inputs: [{ seq: 1, text: '重构并发锁', at: '2026-12-04T08:00:00Z', delivered: true }], state: 'review', conclusion: '已重构', durationMs: 29_000, steps: [] };
  const missedHtml = roundCollaborationStepperHtml({
    round: settledRound,
    delegations: [],
    collab: {
      policy: {
        enabled: true,
        strategy: 'verify',
        reviewers: [{ agentId: 'codex', model: 'gpt-5.3-codex', effort: 'xhigh' }],
        maxDelegationsPerChain: 6,
        maxParallelReadonly: 3,
        maxDepth: 1,
        longRunRemindMinutes: 30,
      },
      activeChainUsed: 0,
      activeChainLimit: 6,
      waitingForDelegations: false,
      autoResumePaused: false,
      envReady: true,
      delegations: [],
    },
    agents: richAgents,
    parentAgentId: 'agy',
    parentAgentName: 'Antigravity',
    isCallbackRound: false,
    isLatestRound: true,
  });
  assert.match(missedHtml, /data-collab-round-missed="2"/);
  assert.match(missedHtml, /未触发预期兜底校验/);
  assert.match(missedHtml, /立即补派 Codex · gpt-5\.3-codex · xhigh/);
  assert.match(missedHtml, /data-collab-dispatch-preset="verify" data-collab-dispatch-round="2"/);

  const soloHtml = roundCollaborationStepperHtml({
    round: settledRound,
    delegations: [],
    collab: {
      policy: { enabled: true, strategy: 'auto', maxDelegationsPerChain: 6, maxParallelReadonly: 3, maxDepth: 1, longRunRemindMinutes: 30 },
      activeChainUsed: 0,
      activeChainLimit: 6,
      waitingForDelegations: false,
      autoResumePaused: false,
      envReady: true,
      delegations: [],
    },
    agents: richAgents,
    parentAgentId: 'agy',
    parentAgentName: 'Antigravity',
    isCallbackRound: false,
    isLatestRound: true,
  });
  assert.match(soloHtml, /data-collab-round-solo="2"/);
  assert.match(soloHtml, /单引擎独立完成（未触发委派）/);

  // 5. Right-hand timeline drawer & structured callback node
  const timelineHtml = collaborationTimelineWorkbenchHtml({
    collab: {
      policy: {
        enabled: true,
        strategy: 'verify',
        reviewers: [{ agentId: 'codex', model: 'gpt-5.3-codex', effort: 'xhigh' }],
        maxDelegationsPerChain: 6,
        maxParallelReadonly: 3,
        maxDepth: 1,
        longRunRemindMinutes: 30,
      },
      activeChainUsed: 1,
      activeChainLimit: 6,
      waitingForDelegations: false,
      autoResumePaused: false,
      envReady: true,
      delegations: [makeDelegation({ id: 'd_tl', targetAgentId: 'codex', targetEngine: 'codex', targetModel: 'gpt-5.3-codex', targetEffort: 'xhigh', status: 'completed', conclusion: '边界核查通过' })],
    },
    agents: richAgents,
    parentAgentId: 'agy',
    parentRoundsCount: 2,
  });
  assert.match(timelineHtml, /data-wb-collab-timeline/);
  assert.match(timelineHtml, /gpt-5\.3-codex/);
  assert.match(timelineHtml, /xhigh/);
  assert.match(timelineHtml, /data-dlg-open="d_tl"/);

  const cbHtml = collabCallbackInputHtml({
    msgKey: '2:2',
    headline: '协作回传 · Codex 只读校验完成',
    rawText: '[协作回传] 你委派的 1 个子任务已结束',
    expanded: false,
  });
  assert.match(cbHtml, /data-collab-callback-row/);
  assert.match(cbHtml, /协作回传 · Codex 只读校验完成/);
});

test('B+C JSDOM interactive flow: strategy switch without composer pollution, SOTA reviewer model/effort PATCH, timeline drawer & missed-review dispatch', async t => {
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', { url: 'http://localhost/' });
  const keys = ['window', 'document', 'Node', 'Element', 'HTMLElement', 'FormData', 'AbortController', 'AbortSignal', 'fetch', 'localStorage', 'requestAnimationFrame', 'cancelAnimationFrame'];
  const originals = new Map(keys.map(k => [k, globalThis[k]]));
  Object.assign(globalThis, {
    window: dom.window,
    document: dom.window.document,
    Node: dom.window.Node,
    Element: dom.window.Element,
    HTMLElement: dom.window.HTMLElement,
    FormData: dom.window.FormData,
    AbortController: dom.window.AbortController,
    AbortSignal: dom.window.AbortSignal,
    localStorage: dom.window.localStorage,
    requestAnimationFrame: fn => setTimeout(() => fn(Date.now()), 0),
    cancelAnimationFrame: id => clearTimeout(id),
  });
  const calls = [];
  let collabState = {
    policy: {
      enabled: true,
      strategy: 'auto',
      maxDelegationsPerChain: 6,
      maxParallelReadonly: 3,
      maxDepth: 1,
      longRunRemindMinutes: 30,
    },
    activeChainId: 'ch_bc',
    activeChainUsed: 0,
    activeChainLimit: 6,
    waitingForDelegations: false,
    autoResumePaused: false,
    envReady: true,
    delegations: [],
  };

  const buildSnapshot = () => ({
    available: true,
    projects: [{ id: 'p1', name: 'Demo', workspaceDir: '/tmp/demo', isGitRepo: true }],
    agents: [
      {
        id: 'agy',
        name: 'Antigravity',
        engine: 'agy',
        permissionMode: 'auto',
        projectIds: ['p1'],
        defaultModel: 'gemini-4-neon',
        models: [{ value: 'default', label: '默认', source: 'default' }, { value: 'gemini-4-neon', label: 'gemini-4-neon', source: 'runtime', supportedEfforts: ['low', 'high', 'xhigh'] }],
      },
      {
        id: 'codex',
        name: 'Codex',
        engine: 'codex',
        permissionMode: 'auto',
        projectIds: ['p1'],
        defaultModel: 'gpt-5.3-codex',
        models: [{ value: 'default', label: '默认', source: 'default', supportedEfforts: ['medium', 'high', 'xhigh'] }, { value: 'gpt-5.3-codex', label: 'gpt-5.3-codex', source: 'catalog', supportedEfforts: ['medium', 'high', 'xhigh'] }],
      },
      {
        id: 'claude',
        name: 'Claude',
        engine: 'claude-code',
        permissionMode: 'auto',
        projectIds: ['p1'],
        defaultModel: 'claude-opus-4-6',
        models: [{ value: 'default', label: '默认', source: 'default', supportedEfforts: ['medium', 'high', 'max'] }, { value: 'claude-opus-4-6', label: 'claude-opus-4-6', source: 'catalog', supportedEfforts: ['medium', 'high', 'max'] }],
      },
    ],
    items: [{
      workItem: { id: 'wi-bc', projectId: 'p1', template: 'session', title: 'B+C 验收会话', goal: '重构并发锁', status: 'in_progress', requestedAgents: { develop: 'agy' }, workspaceMode: 'local', createdAt: '2026-12-04T08:00:00Z', updatedAt: '2026-12-04T08:05:00Z' },
      stage: { id: 'st-bc', workItemId: 'wi-bc', kind: 'develop', status: 'claimed', attempts: 1, agentId: 'agy', updatedAt: '2026-12-04T08:05:00Z' },
      session: {
        state: 'review',
        sessionId: 'sess-bc',
        permissionMode: 'auto',
        rounds: [
          {
            number: 1,
            inputs: [{ seq: 1, text: '重构并发锁', at: '2026-12-04T08:00:00Z', delivered: true }],
            state: 'review',
            conclusion: '已完成锁重构并跑通单测。',
            durationMs: 32_000,
            steps: [],
          },
          {
            number: 2,
            inputs: [{ seq: 2, text: '[协作回传] 你委派的 1 个子任务已结束，请基于以下结果继续你的工作：\n\n### 子任务 `d_1` · Codex / gpt-5.3-codex · readonly\n- 状态：已完成', at: '2026-12-04T08:03:00Z', delivered: true }],
            state: 'review',
            conclusion: '复核通过。',
            durationMs: 12_000,
            steps: [],
          },
        ],
        pendingInputs: [],
        approvals: [],
        collaboration: collabState,
      },
    }],
  });

  globalThis.fetch = async (url, init = {}) => {
    const parsed = new URL(String(url), 'http://localhost');
    const body = init.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ method: init.method ?? 'GET', path: parsed.pathname, body });
    const json = (data, status = 200) => new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json' } });
    if (parsed.pathname === '/api/v1/cockpit') return json(buildSnapshot());
    if (parsed.pathname === '/api/v1/snapshot') return json({ seq: 0, workItems: [] });
    if (parsed.pathname === '/api/v1/events') {
      return new Response(new ReadableStream({
        start(c) { init.signal?.addEventListener('abort', () => { try { c.close(); } catch {} }, { once: true }); },
      }), { status: 200, headers: { 'content-type': 'text/event-stream' } });
    }
    if (parsed.pathname === '/api/v1/cockpit/slash-catalog') return json({ engine: 'agy', skills: [], commands: [], catalogVersion: 'v1' });
    if (parsed.pathname === '/api/v1/stages/st-bc/collaboration' && init.method === 'PATCH') {
      collabState = {
        ...collabState,
        policy: {
          ...collabState.policy,
          ...(body.enabled !== undefined ? { enabled: body.enabled } : {}),
          ...(body.strategy !== undefined ? { strategy: body.strategy } : {}),
          ...(body.reviewers !== undefined ? { reviewers: body.reviewers ?? undefined } : {}),
        },
      };
      return json({ collaboration: collabState });
    }
    if (parsed.pathname === '/api/v1/stages/st-bc/delegations/dispatch' && init.method === 'POST') {
      const dispatched = makeDelegation({
        id: 'd_manual_1',
        parentWorkItemId: 'wi-bc',
        parentStageId: 'st-bc',
        parentRoundNumber: body?.roundNumber ?? 1,
        targetAgentId: 'claude',
        targetEngine: 'claude-code',
        targetModel: 'claude-opus-4-6',
        targetEffort: 'max',
        status: 'running',
      });
      collabState = { ...collabState, activeChainUsed: 1, waitingForDelegations: true, delegations: [dispatched] };
      return json({ delegations: [dispatched], collaboration: collabState }, 201);
    }
    return json({});
  };

  const { CockpitApp } = await import('../desktop/src/ui/cockpit.ts');
  const root = dom.window.document.getElementById('root');
  const client = new CoreClient('http://127.0.0.1:7420', 'tok');
  const app = new CockpitApp(client, root, () => {}, () => {}, buildSnapshot());
  t.after(() => {
    app.stop();
    for (const [k, v] of originals) globalThis[k] = v;
    dom.window.close();
  });

  const flush = () => new Promise(r => setTimeout(r, 40));
  await app.start();
  root.querySelector('[data-session="wi-bc"]').click();
  await flush();

  // 1. [协作回传] renders as structured callback node, NOT a fake human .session-user bubble
  assert.ok(root.querySelector('[data-collab-callback-row]'), '[协作回传] should render as structured callback node');
  assert.equal(root.querySelectorAll('.session-user').length, 1, 'only the real human input should use .session-user');

  // 2. Open collab popover and switch to verify strategy -> ZERO /collab-verify stuffed into composer!
  root.querySelector('[data-collab-open-popover="session"]').click();
  await flush();
  root.querySelector('[data-collab-strategy="verify"]').click();
  await flush();
  const editorText = root.querySelector('[data-composer-editor="session"]')?.textContent ?? '';
  assert.equal(editorText.includes('/collab-verify'), false, 'switching strategy must NEVER pollute composer text');
  assert.ok(calls.some(c => c.method === 'PATCH' && c.path === '/api/v1/stages/st-bc/collaboration' && c.body?.strategy === 'verify'));

  // 3. Embedded pipeline preview renders inside composer; change SOTA reviewer agent -> claude, model -> claude-opus-4-6, effort -> max
  assert.ok(root.querySelector('[data-collab-composer-pipeline="session"]'), 'embedded pipeline preview should appear in composer');
  const agentSel = root.querySelector('[data-collab-reviewer-agent="session"][data-reviewer-slot="0"]');
  assert.ok(agentSel);
  agentSel.value = 'claude';
  agentSel.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
  await flush();

  const modelSel = root.querySelector('[data-collab-reviewer-model="session"][data-reviewer-slot="0"]');
  assert.ok(modelSel);
  modelSel.value = 'claude-opus-4-6';
  modelSel.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
  await flush();

  const effortBtn = root.querySelector('[data-collab-reviewer-effort="session"][data-effort-value="max"]');
  assert.ok(effortBtn);
  effortBtn.click();
  await flush();
  assert.ok(
    calls.some(c => c.method === 'PATCH' && c.body?.reviewers?.[0]?.agentId === 'claude' && c.body?.reviewers?.[0]?.model === 'claude-opus-4-6' && c.body?.reviewers?.[0]?.effort === 'max'),
    'selecting SOTA model and effort must PATCH exact reviewer spec',
  );

  // 4. Missed-review guard appears on Round 1 (verify strategy + 0 delegations) -> click one-click dispatch!
  const missedCard = root.querySelector('[data-collab-round-missed="1"]');
  assert.ok(missedCard, 'settled verify round with 0 delegations must display missed-review guard');
  missedCard.querySelector('[data-collab-dispatch-preset="verify"]').click();
  await flush();
  assert.ok(
    calls.some(c => c.method === 'POST' && c.path === '/api/v1/stages/st-bc/delegations/dispatch' && c.body?.preset === 'verify' && c.body?.roundNumber === 1),
    'clicking 立即补派 must call dispatch endpoint with verify preset and roundNumber',
  );

  // 5. Click top header telemetry pill -> opens right-hand Collaboration Timeline Drawer
  const headerPill = root.querySelector('[data-collab-timeline-open]');
  assert.ok(headerPill, 'session header should show collaboration telemetry pill');
  headerPill.click();
  await flush();
  assert.ok(root.querySelector('[data-wb-collab-timeline]'), 'clicking top telemetry pill must open Collaboration Timeline drawer');
  assert.match(root.querySelector('[data-wb-collab-timeline]').textContent ?? '', /claude-opus-4-6/);
});
