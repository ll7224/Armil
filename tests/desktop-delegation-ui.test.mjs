import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import {
  activeDelegationsConfirmHtml,
  collaborationComposerControlHtml,
  collaborationDockBarHtml,
  delegationApprovalCardsHtml,
  delegationFeedCardsHtml,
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

  // Composer control & popover (DESIGN.md zero-prose rule: no .collab-popover-desc; sole-checked Agent disabled)
  const popoverHtml = collaborationComposerControlHtml({
    scope: 'new',
    policy: { enabled: true, maxDelegationsPerChain: 8, allowedAgentIds: ['codex'] },
    agents: AGENTS,
    popoverOpen: true,
  });
  assert.match(popoverHtml, /data-collab-popover="new"/);
  assert.doesNotMatch(popoverHtml, /collab-popover-desc/, 'DESIGN.md forbids explanatory paragraph inside popover');
  assert.match(popoverHtml, /value="codex" checked disabled/, 'sole checked agent must be disabled to prevent empty snap-back');
  assert.match(popoverHtml, /data-collab-insert-skill="collab-verify"/);
  assert.match(popoverHtml, /data-collab-insert-skill="collab-dual-review"/);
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
