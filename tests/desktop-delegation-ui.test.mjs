import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import {
  activeDelegationsConfirmHtml,
  collabCallbackInputHtml,
  collaborationComposerBarHtml,
  collaborationComposerControlHtml,
  collaborationDockBarHtml,
  collaborationDockFingerprint,
  collaborationTimelineWorkbenchHtml,
  collaborationToggleMeta,
  delegationApprovalCardsHtml,
  delegationFeedCardsHtml,
  delegationWorkbenchHtml,
  deliveryGapBarHtml,
  deliveryGapFingerprint,
  extractDelegationVerdict,
  extractSubtaskTouchedFiles,
  roundCollaborationStepperHtml,
  sessionCollabHeaderPillHtml,
  sessionOverviewAnchorHtml,
  sidebarChildDelegationsHtml,
  stripMarkdownForExcerpt,
} from '../desktop/src/ui/delegation-ui.ts';
import {
  collaborationNeedsMe,
  formatDelegationElapsed,
  mergeSessionRoundsByNumber,
  normalizeSystemEvents,
  parseCollabCallbackSummary,
  partitionSessionDelegations,
  partitionSystemEvents,
  sessionLabel,
} from '../desktop/src/cockpit.ts';
import { cockpitNotificationCandidate } from '../desktop/src/notifications.ts';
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

test('AC-01: feed, inspector and timeline agree on requested vs confirmed, client rejection and old records', () => {
  const d = makeDelegation({
    status: 'failed', targetModel: 'planned-model', faultKind: 'client_not_allowed',
    execution: { stageAttempt: 1, inputSeq: 3, requestedModel: 'asked-model', requestedEffort: 'high', accountLabel: '开发号', routeLabel: '中转 · 测试' },
    error: '当前渠道不接受此客户端的请求（HTTP 403 · client_not_allowed）',
  });
  const feed = delegationFeedCardsHtml([d], AGENTS);
  const inspector = delegationWorkbenchHtml({
    tab: { delegationId: d.id, delegation: d, mode: d.mode, title: d.title, targetAgentId: 'codex', targetEngine: 'codex' },
    agents: AGENTS, roundsHtml: '<article>已结束</article>', renderApprovalCard: () => '',
  });
  const timeline = collaborationTimelineWorkbenchHtml({
    collab: { policy: { enabled: true }, activeChainUsed: 1, activeChainLimit: 6, delegations: [d] },
    agents: AGENTS, parentAgentId: 'claude', parentRoundsCount: 1,
  });
  for (const html of [feed, inspector, timeline]) {
    assert.match(html, /请求 asked-model · high · 实际未确认/);
    assert.match(html, /开发号 · 中转 · 测试（上游未确认）/);
    assert.match(html, /403 · client_not_allowed/);
    assert.doesNotMatch(html, /认证失败|已取消|planned-model|只读边界完整|Bash pnpm test/);
  }
  assert.match(feed, /data-open-engines-view="codex"[^>]*>检查渠道/);
  const reported = delegationFeedCardsHtml([{ ...d, execution: { ...d.execution, reportedModel: 'model-v2' } }], AGENTS);
  assert.match(reported, /请求 asked-model · high · 引擎报告 model-v2/);
  assert.doesNotMatch(reported, /model-v2 · high/);
  const old = delegationFeedCardsHtml([{ ...d, execution: undefined }], AGENTS);
  assert.match(old, /拟用 planned-model · 实际未确认/);
  assert.doesNotMatch(old, /开发号|已确认/);
  const limited = delegationFeedCardsHtml([makeDelegation({ status: 'rate_limited', error: '额度用尽' })], AGENTS);
  assert.match(limited, /限流暂停/);
  assert.match(limited, /额度用尽/);
  assert.doesNotMatch(limited, /校验中|Bash pnpm test/);
});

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
  assert.match(parallelHtml, /并行协作 · 1\/2 已完成/);
  assert.match(parallelHtml, /复检 #1/);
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

async function mountDelegationApp(t, v3 = false, customRoutes = undefined) {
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

  const collab = parentItem.session.collaboration;
  const route = { id: 'ready', agentId: 'codex', name: 'Codex', engine: 'codex', tier: 1, model: 'model-a', effort: 'high', accountLabel: '工作号', accountId: 'primary', channel: 'native', routeLabel: '官方' };
  const first = { ...route, id: 'relay', accountId: 'old', accountLabel: '旧账号', channel: 'relay', routeLabel: '中转' };
  const routes = customRoutes ?? [{ ...first, unavailable: '本链受限 · client_not_allowed' }, route,
    { ...route, id: 'second', accountLabel: '备用号', accountId: 'secondary' },
    { ...route, agentId: 'claude', engine: 'claude-code', id: 'other', name: 'Claude', model: 'model-b' }];
  if (v3) {
    collab.pendingApprovals = [];
    Object.assign(collab.policy, { version: 3, revision: 1, processEnabled: true, strategy: 'auto', preferredRoutes: { codex: 'relay' } });
    Object.assign(d1, { status: 'running', task: { route, revision: 3, runNo: 1, attemptNo: 2, minProtection: 1,
      owner: 'agent', locks: {}, origin: 'auto', intent: '验证', expected: '检查错误归因', recoveries: 1, startedCount: 2 } });
  }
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

    if (v3) {
      if (path === '/api/v1/health') return Response.json({ ok: true, capabilities: { collaborationV3: true, collaborationV2: true, collaborationDefaults: true } });
      if (path === '/api/v1/collaboration/routes') return Response.json({ routes });
      if (path === '/api/v1/collaboration/defaults' && method === 'PUT') {
        const body = JSON.parse(init.body);
        snapshot.collaborationDefault = { ...body, maxDepth: 1, strategy: body.strategy ?? 'auto', maxDelegationsPerChain: body.maxDelegationsPerChain ?? 6, maxParallelReadonly: body.maxParallelReadonly ?? 3, longRunRemindMinutes: body.longRunRemindMinutes ?? 30 };
        return Response.json({ policy: snapshot.collaborationDefault, scope: body.scope ?? 'global' });
      }
      if (path === '/api/v1/collaboration/defaults' && method === 'GET') {
        return Response.json({ policy: snapshot.collaborationDefault ?? null, scope: snapshot.collaborationDefault ? 'global' : 'none' });
      }
      if (path === '/api/v1/stages/st-p1/collaboration' && method === 'PATCH') {
        const patch = JSON.parse(init.body);
        if (patch.revision !== collab.policy.revision || patch.version !== 3) return Response.json({ error: '策略过期' }, { status: 409 });
        Object.assign(collab.policy, patch, { revision: patch.revision + 1 });
        return Response.json({ collaboration: collab });
      }
      if (path === '/api/v1/delegations/d_dom_1/control') {
        const cmd = JSON.parse(init.body);
        if (cmd.revision !== d1.task.revision || cmd.runNo !== 1 || cmd.attemptNo !== 2 || !cmd.requestId) return Response.json({ error: '版本错误' }, { status: 409 });
        if (cmd.action === 'takeover') d1.task.owner = 'user';
        if (cmd.action === 'handback') d1.task.owner = 'agent';
        if (cmd.action === 'stop-relay') d1.task.relayStopped = true;
        d1.task.revision++;
        return Response.json({ delegation: d1, collaboration: collab });
      }
      if (path === '/api/v1/stages/st-c1/input') {
        const entry = { id: new Headers(init.headers).get('x-idempotency-key'), text: JSON.parse(init.body).body };
        d1.task.supplements = [entry];
        d1.task.revision++;
        return Response.json({ seq: 3 });
      }
    }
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
        ...(v3 ? { attempts: [{ ...d1, task: { ...d1.task, route: first, attemptNo: 1 }, status: 'failed', faultKind: 'client_not_allowed' }, d1] } : {}),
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
          approvals: v3 ? [] : [{ id: 'apr-child-1', tool: 'Bash', detail: 'pnpm test', at: '2026-12-04T08:01:00.000Z', status: 'pending' }],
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

  return { dom, app, root, calls, flush, d1, collab, snapshot };
}

test('CD-05 JSDOM interactive flow: feed cards, sidebar child open -> right workbench, bubbling approval, dock pause, popover PATCH, and 409 ACTIVE_DELEGATIONS retry', async t => {
  const { dom, app, root, calls, flush } = await mountDelegationApp(t);
  // 1. Main feed renders parallel delegation group + dock bar + bubbling approval card
  assert.ok(root.querySelector('[data-dlg-parallel-group]'), 'parallel group should render in main feed');
  assert.ok(root.querySelector('[data-collab-dock-bar]'), 'collaboration dock bar should render');
  assert.ok(root.querySelector('[data-dlg-bubble-approval="apr-child-1"]'), 'bubbling child approval should render');

  // 2. Left sidebar has NO nested child rows (Option B); open child via top-right unified overview popover -> right split WorkbenchDelegationTab
  assert.equal(root.querySelector('[data-sidebar-children="wi-p1"]'), null, 'left sidebar must NOT nest subtask rows under parent session');
  const overviewToggle = root.querySelector('[data-session-overview-toggle]');
  assert.ok(overviewToggle, 'top-right unified overview toggle must render');
  overviewToggle.click();
  await flush();
  const overviewPop = root.querySelector('[data-session-overview-popover]');
  assert.ok(overviewPop && !overviewPop.hidden, 'clicking overview trigger must open floating popover');
  const openChildBtn = overviewPop.querySelector('[data-dlg-open="d_dom_1"]');
  assert.ok(openChildBtn, 'overview popover must list child delegation row directly without extra expand click');
  openChildBtn.click();
  await flush();
  assert.equal(root.querySelector('[data-session-overview-popover]').hidden, true, 'picking a subtask closes the overview popover');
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
  root.querySelector('[data-dlg-bubble-approval="apr-child-1"] [data-dlg-approve="deny"]').click();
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

  // 2. Compact single-pill composer toggle meta (no redundant inner pipeline box, strips provider suffix cleanly)
  const verifyToggle = collaborationToggleMeta({
    policy: {
      enabled: true,
      strategy: 'verify',
      reviewers: [{ agentId: 'codex', model: 'codex-2/gpt-6-astra', effort: 'high' }],
    },
    agents: [
      ...richAgents.filter(a => a.id !== 'codex'),
      {
        id: 'codex',
        name: 'Codex',
        engine: 'codex',
        permissionMode: 'auto',
        defaultModel: 'codex-2/gpt-6-astra',
        models: [
          { value: 'default', label: '默认', source: 'default', supportedEfforts: ['high', 'xhigh'] },
          { value: 'codex-2/gpt-6-astra', label: 'GPT-6 Astra · codex 2', source: 'catalog', supportedEfforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'] },
        ],
      },
    ],
    parentAgentId: 'agy',
  });
  assert.equal(verifyToggle.label, '本轮校验 · GPT-6 Astra');
  assert.equal(verifyToggle.isTurnScoped, true);
  assert.match(verifyToggle.title, /GPT-6 Astra · codex 2 · high/);
  assert.equal(verifyToggle.active, true);

  const dualToggle = collaborationToggleMeta({
    policy: {
      enabled: true,
      strategy: 'dual_review',
      strategyScope: 'session',
      reviewers: [
        { agentId: 'codex', model: 'gpt-5.3-codex', effort: 'xhigh', focus: '边界与回归' },
        { agentId: 'claude', model: 'claude-opus-4-6', effort: 'max', focus: '架构与简洁性' },
      ],
    },
    agents: richAgents,
    parentAgentId: 'agy',
  });
  assert.equal(dualToggle.label, '持续双核 · Codex + Claude');
  assert.equal(dualToggle.isTurnScoped, false);
  assert.match(dualToggle.title, /gpt-5\.3-codex · xhigh/);
  assert.match(dualToggle.title, /claude-opus-4-6 · max/);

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

  // 4. Round stepper: NEVER pollutes historical rounds or pre-activation rounds; quiet dismissible footer ONLY on latest qualifying round
  const settledRound = { number: 2, inputs: [{ seq: 1, text: '重构并发锁', at: '2026-12-04T08:05:00Z', delivered: true }], state: 'review', conclusion: '已重构', durationMs: 29_000, steps: [] };
  const verifyCollab = {
    policy: {
      enabled: true,
      strategy: 'verify',
      strategyActivatedAt: '2026-12-04T08:00:00Z',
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
  };

  // 4a. Historical round with 0 delegations -> MUST render empty string (zero pollution)
  assert.equal(roundCollaborationStepperHtml({
    round: settledRound,
    delegations: [],
    collab: verifyCollab,
    agents: richAgents,
    parentAgentId: 'agy',
    parentAgentName: 'Antigravity',
    isCallbackRound: false,
    isLatestRound: false,
  }), '', 'historical 0-delegation round must NEVER render missed-review banner');

  // 4b. Latest round started BEFORE strategyActivatedAt -> MUST render empty string (no retroactive false positive)
  assert.equal(roundCollaborationStepperHtml({
    round: settledRound,
    delegations: [],
    collab: { ...verifyCollab, policy: { ...verifyCollab.policy, strategyActivatedAt: '2026-12-04T08:10:00Z' } },
    agents: richAgents,
    parentAgentId: 'agy',
    parentAgentName: 'Antigravity',
    isCallbackRound: false,
    isLatestRound: true,
  }), '', 'round started before verify was activated must NOT be flagged as missed');

  // 4b2. Legacy session missing strategyActivatedAt -> MUST conservatively return empty string
  assert.equal(roundCollaborationStepperHtml({
    round: settledRound,
    delegations: [],
    collab: { ...verifyCollab, policy: { ...verifyCollab.policy, strategyActivatedAt: undefined } },
    agents: richAgents,
    parentAgentId: 'agy',
    parentAgentName: 'Antigravity',
    isCallbackRound: false,
    isLatestRound: true,
  }), '', 'legacy session without strategyActivatedAt must conservatively suppress missed-review prompt');

  // 4c. Latest round under auto mode with 0 delegations -> MUST render empty string (no noisy solo box)
  assert.equal(roundCollaborationStepperHtml({
    round: settledRound,
    delegations: [],
    collab: { ...verifyCollab, policy: { ...verifyCollab.policy, strategy: 'auto', strategyActivatedAt: undefined } },
    agents: richAgents,
    parentAgentId: 'agy',
    parentAgentName: 'Antigravity',
    isCallbackRound: false,
    isLatestRound: true,
  }), '', 'auto mode 0-delegation round should stay quiet in chat stream');

  // 4d. Latest round started AFTER strategyActivatedAt with 0 delegations -> quiet dismissible inline footer
  const missedHtml = roundCollaborationStepperHtml({
    round: settledRound,
    delegations: [],
    collab: verifyCollab,
    agents: richAgents,
    parentAgentId: 'agy',
    parentAgentName: 'Antigravity',
    isCallbackRound: false,
    isLatestRound: true,
  });
  assert.match(missedHtml, /collab-missed-inline/);
  assert.match(missedHtml, /data-collab-round-missed="2"/);
  assert.match(missedHtml, /本轮未触发兜底校验/);
  assert.match(missedHtml, /补派 gpt-5\.3-codex · xhigh/);
  assert.match(missedHtml, /data-collab-dispatch-preset="verify" data-collab-dispatch-round="2"/);
  assert.match(missedHtml, /data-collab-dismiss-missed="2"/);

  // 4e. Dismissed latest round -> empty string
  assert.equal(roundCollaborationStepperHtml({
    round: settledRound,
    delegations: [],
    collab: verifyCollab,
    agents: richAgents,
    parentAgentId: 'agy',
    parentAgentName: 'Antigravity',
    isCallbackRound: false,
    isLatestRound: true,
    dismissed: true,
  }), '');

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
          {
            number: 3,
            inputs: [{ seq: 3, text: '补充边界保护并更新文档', at: '2099-01-01T00:00:00Z', delivered: true }],
            state: 'review',
            conclusion: '已补充边界保护与文档。',
            durationMs: 18_000,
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
      const nextEnabled = body.enabled !== undefined ? body.enabled : collabState.policy.enabled;
      const nextStrategy = body.strategy !== undefined ? body.strategy : collabState.policy.strategy;
      const activated = nextEnabled && nextStrategy !== 'auto'
        ? (collabState.policy.strategyActivatedAt ?? '2026-12-04T08:04:00Z')
        : undefined;
      collabState = {
        ...collabState,
        policy: {
          ...collabState.policy,
          ...(body.enabled !== undefined ? { enabled: body.enabled } : {}),
          ...(body.strategy !== undefined ? { strategy: body.strategy } : {}),
          ...(body.reviewers !== undefined ? { reviewers: body.reviewers ?? undefined } : {}),
          ...(body.maxDelegationsPerChain !== undefined ? { maxDelegationsPerChain: body.maxDelegationsPerChain } : {}),
          ...(activated ? { strategyActivatedAt: activated } : { strategyActivatedAt: undefined }),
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
  assert.equal(root.querySelectorAll('.session-user').length, 2, 'only real human inputs (Round 1 & Round 3) should use .session-user');

  // 2. Open collab popover and switch strategy/agent/model/effort -> ZERO popover teardown, ZERO full refresh, ZERO composer pollution!
  root.querySelector('[data-collab-open-popover="session"]').click();
  await flush();
  const popoverNode = root.querySelector('[data-collab-popover="session"]');
  assert.ok(popoverNode, 'collab popover should mount');
  const cockpitFetchesBefore = calls.filter(c => c.path === '/api/v1/cockpit').length;

  root.querySelector('[data-collab-strategy="verify"]').click();
  // Synchronous 0ms optimistic update: popover node stays mounted, controls stay enabled, single pill updates immediately
  assert.equal(root.querySelector('[data-collab-popover="session"]'), popoverNode, 'switching strategy must NEVER tear down .collab-popover');
  assert.equal(root.querySelector('[data-collab-strategy="verify"]')?.disabled, false, 'switching strategy must NOT lock global busy/disabled');
  assert.equal(root.querySelector('[data-collab-composer-pipeline="session"]'), null, 'composer must stay clean without redundant inner pipeline box');
  assert.match(root.querySelector('[data-collab-open-popover="session"]')?.textContent ?? '', /校验/);
  await flush();
  const editorText = root.querySelector('[data-composer-editor="session"]')?.textContent ?? '';
  assert.equal(editorText.includes('/collab-verify'), false, 'switching strategy must NEVER pollute composer text');
  assert.ok(calls.some(c => c.method === 'PATCH' && c.path === '/api/v1/stages/st-bc/collaboration' && c.body?.strategy === 'verify'));

  // 3. Change SOTA reviewer agent -> claude, model -> claude-opus-4-6, effort -> max (popover & <select> nodes stay connected and retain focus!)
  const agentSel = root.querySelector('[data-collab-reviewer-agent="session"][data-reviewer-slot="0"]');
  assert.ok(agentSel);
  agentSel.focus();
  agentSel.value = 'claude';
  agentSel.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
  assert.equal(root.querySelector('[data-collab-popover="session"]'), popoverNode, 'changing reviewer agent must keep same popover node');
  assert.equal(agentSel.isConnected, true, 'changing reviewer agent must keep <select> node mounted');
  assert.equal(dom.window.document.activeElement, agentSel, 'changing reviewer agent must preserve focus on <select>');
  await flush();

  const modelSel = root.querySelector('[data-collab-reviewer-model="session"][data-reviewer-slot="0"]');
  assert.ok(modelSel);
  modelSel.focus();
  modelSel.value = 'claude-opus-4-6';
  modelSel.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
  assert.equal(root.querySelector('[data-collab-popover="session"]'), popoverNode, 'changing reviewer model must keep same popover node');
  assert.equal(modelSel.isConnected, true, 'changing reviewer model must keep model <select> node mounted');
  assert.equal(dom.window.document.activeElement, modelSel, 'changing reviewer model must preserve focus on model <select>');
  await flush();

  const effortBtn = root.querySelector('[data-collab-reviewer-effort="session"][data-effort-value="max"]');
  assert.ok(effortBtn);
  effortBtn.click();
  assert.equal(root.querySelector('[data-collab-popover="session"]'), popoverNode, 'changing effort must keep same popover node');
  assert.equal(effortBtn.classList.contains('is-selected'), true, 'effort selection must update in-place at 0ms');
  await flush();

  // Delta-only PATCH check: updating maxDelegationsPerChain must NOT send unrelated reviewers/allowedAgentIds
  const limitInput = root.querySelector('[data-collab-limit-input="session"]');
  assert.ok(limitInput);
  limitInput.value = '9';
  limitInput.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
  await flush();
  const limitCall = [...calls].reverse().find(c => c.method === 'PATCH' && c.body?.maxDelegationsPerChain === 9);
  assert.ok(limitCall, 'limit change should PATCH maxDelegationsPerChain=9');
  assert.equal('reviewers' in limitCall.body, false, 'limit delta PATCH must not overwrite reviewers edited elsewhere');
  assert.equal('allowedAgentIds' in limitCall.body, false, 'limit delta PATCH must not overwrite allowedAgentIds edited elsewhere');

  assert.equal(
    calls.filter(c => c.path === '/api/v1/cockpit').length,
    cockpitFetchesBefore,
    'collaboration policy tweaks must NEVER trigger full /api/v1/cockpit refresh',
  );
  assert.ok(
    calls.some(c => c.method === 'PATCH' && c.body?.reviewers?.[0]?.agentId === 'claude' && c.body?.reviewers?.[0]?.model === 'claude-opus-4-6' && c.body?.reviewers?.[0]?.effort === 'max'),
    'selecting SOTA model and effort must PATCH exact reviewer spec',
  );
  assert.match(root.querySelector('[data-collab-open-popover="session"]')?.textContent ?? '', /校验 · claude-opus-4-6/);

  // 4. Historical Round 1 must NEVER show missed-review prompt; ONLY latest Round 3 (started after activation) shows quiet inline footer!
  assert.equal(root.querySelector('[data-collab-round-missed="1"]'), null, 'historical round 1 must NOT be polluted by missed-review prompt');
  const missedInline = root.querySelector('[data-collab-round-missed="3"]');
  assert.ok(missedInline, 'latest qualifying verify round with 0 delegations must display quiet inline missed-review footer');
  missedInline.querySelector('[data-collab-dispatch-preset="verify"]').click();
  await flush();
  assert.ok(
    calls.some(c => c.method === 'POST' && c.path === '/api/v1/stages/st-bc/delegations/dispatch' && c.body?.preset === 'verify' && c.body?.roundNumber === 3),
    'clicking 补派 must call dispatch endpoint with verify preset and latest roundNumber',
  );

  // 5. Click top header telemetry pill -> opens right-hand Collaboration Timeline Drawer
  const headerPill = root.querySelector('[data-collab-timeline-open]');
  assert.ok(headerPill, 'session header should show collaboration telemetry pill');
  headerPill.click();
  await flush();
  assert.ok(root.querySelector('[data-wb-collab-timeline]'), 'clicking top telemetry pill must open Collaboration Timeline drawer');
  assert.match(root.querySelector('[data-wb-collab-timeline]').textContent ?? '', /claude-opus-4-6/);
});

test('B+C Codex review regressions: stale GET guard, PATCH failure rollback, cross-session seq isolation, collaborationOnly event dedup & live catalog sync', async t => {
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

  let agentsCatalog = [
    { id: 'agy', name: 'Antigravity', engine: 'agy', permissionMode: 'auto', projectIds: ['p1'], defaultModel: 'gemini-4-neon', models: [{ value: 'default', label: '默认', source: 'default' }] },
    { id: 'codex', name: 'Codex', engine: 'codex', permissionMode: 'auto', projectIds: ['p1'], defaultModel: 'gpt-5.3-codex', models: [{ value: 'default', label: '默认', source: 'default', supportedEfforts: ['high', 'xhigh'] }, { value: 'gpt-5.3-codex', label: 'gpt-5.3-codex', source: 'catalog', supportedEfforts: ['high', 'xhigh'] }] },
  ];
  let collabA = {
    policy: { enabled: true, strategy: 'auto', maxDelegationsPerChain: 6, maxParallelReadonly: 3, maxDepth: 1, longRunRemindMinutes: 30 },
    activeChainUsed: 0, activeChainLimit: 6, waitingForDelegations: false, autoResumePaused: false, envReady: true, delegations: [],
  };
  let collabB = {
    policy: { enabled: true, strategy: 'auto', maxDelegationsPerChain: 6, maxParallelReadonly: 3, maxDepth: 1, longRunRemindMinutes: 30 },
    activeChainUsed: 0, activeChainLimit: 6, waitingForDelegations: false, autoResumePaused: false, envReady: true, delegations: [],
  };

  let holdGetCockpit = null;
  let failAllGets = false;
  let failPatchA = false;
  let holdPatchA = null;
  let holdPatchC = null;
  let holdReconcileA = null;
  let cockpitGetCount = 0;
  let sseEnqueue = null;

  const makeSnap = () => ({
    available: true,
    projects: [{ id: 'p1', name: 'Demo', workspaceDir: '/tmp/demo', isGitRepo: true }],
    agents: agentsCatalog,
    items: [
      {
        workItem: { id: 'wi-a', projectId: 'p1', template: 'session', title: 'Session A', goal: 'A', status: 'in_progress', requestedAgents: { develop: 'agy' }, workspaceMode: 'local', createdAt: '2026-12-04T08:00:00Z', updatedAt: '2026-12-04T08:00:00Z' },
        stage: { id: 'st-a', workItemId: 'wi-a', kind: 'develop', status: 'claimed', attempts: 1, agentId: 'agy', updatedAt: '2026-12-04T08:00:00Z' },
        session: { state: 'review', sessionId: 'sa', permissionMode: 'auto', rounds: [], pendingInputs: [], approvals: [], collaboration: structuredClone(collabA) },
      },
      {
        workItem: { id: 'wi-b', projectId: 'p1', template: 'session', title: 'Session B', goal: 'B', status: 'in_progress', requestedAgents: { develop: 'agy' }, workspaceMode: 'local', createdAt: '2026-12-04T08:00:00Z', updatedAt: '2026-12-04T08:00:00Z' },
        stage: { id: 'st-b', workItemId: 'wi-b', kind: 'develop', status: 'claimed', attempts: 1, agentId: 'agy', updatedAt: '2026-12-04T08:00:00Z' },
        session: { state: 'review', sessionId: 'sb', permissionMode: 'auto', rounds: [], pendingInputs: [], approvals: [], collaboration: structuredClone(collabB) },
      },
      {
        workItem: { id: 'wi-c', projectId: 'p1', template: 'session', title: 'Session C (no collab)', goal: 'C', status: 'in_progress', requestedAgents: { develop: 'agy' }, workspaceMode: 'local', createdAt: '2026-12-04T08:00:00Z', updatedAt: '2026-12-04T08:00:00Z' },
        stage: { id: 'st-c', workItemId: 'wi-c', kind: 'develop', status: 'claimed', attempts: 1, agentId: 'agy', updatedAt: '2026-12-04T08:00:00Z' },
        session: { state: 'review', sessionId: 'sc', permissionMode: 'auto', rounds: [], pendingInputs: [], approvals: [] },
      },
    ],
  });

  const enc = new TextEncoder();
  globalThis.fetch = async (url, init = {}) => {
    const parsed = new URL(String(url), 'http://localhost');
    const body = init.body ? JSON.parse(String(init.body)) : undefined;
    const json = (data, status = 200) => new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json' } });
    if (parsed.pathname === '/api/v1/cockpit') {
      cockpitGetCount++;
      if (failAllGets) return json({ error: 'offline' }, 503);
      if (holdGetCockpit) {
        const snap = makeSnap();
        await new Promise(resolve => { holdGetCockpit = resolve; });
        return json(snap);
      }
      return json(makeSnap());
    }
    if (parsed.pathname === '/api/v1/snapshot') return json({ seq: 0, workItems: [] });
    if (parsed.pathname === '/api/v1/events') {
      return new Response(new ReadableStream({
        start(c) {
          sseEnqueue = chunk => { try { c.enqueue(enc.encode(chunk)); } catch {} };
          init.signal?.addEventListener('abort', () => { try { c.close(); } catch {} }, { once: true });
        },
      }), { status: 200, headers: { 'content-type': 'text/event-stream' } });
    }
    if (parsed.pathname === '/api/v1/cockpit/slash-catalog') return json({ engine: 'agy', skills: [], commands: [], catalogVersion: 'v1' });
    if (parsed.pathname === '/api/v1/stages/st-a/delegations' && (!init.method || init.method === 'GET')) {
      const snap = structuredClone(collabA);
      if (holdReconcileA) {
        await new Promise(resolve => { holdReconcileA = resolve; });
      }
      return json({ collaboration: snap });
    }
    if (parsed.pathname === '/api/v1/stages/st-a/collaboration' && init.method === 'PATCH') {
      if (failPatchA) return json({ error: 'patch rejected' }, 500);
      const responseSnap = { ...collabA, envReady: false, policy: { ...collabA.policy, ...body } };
      collabA = structuredClone(responseSnap);
      if (holdPatchA) {
        await new Promise(resolve => { holdPatchA = resolve; });
      }
      return json({ collaboration: responseSnap });
    }
    if (parsed.pathname === '/api/v1/stages/st-b/collaboration' && init.method === 'PATCH') {
      collabB = { ...collabB, policy: { ...collabB.policy, ...body } };
      return json({ collaboration: structuredClone(collabB) });
    }
    if (parsed.pathname === '/api/v1/stages/st-c/collaboration' && init.method === 'PATCH') {
      if (holdPatchC) {
        await new Promise(resolve => { holdPatchC = resolve; });
      }
      return json({ error: 'stage C patch failed' }, 500);
    }
    return json({});
  };

  const { CockpitApp } = await import('../desktop/src/ui/cockpit.ts');
  const root = dom.window.document.getElementById('root');
  const client = new CoreClient('http://127.0.0.1:7420', 'tok');
  const app = new CockpitApp(client, root, () => {}, () => {}, makeSnap());
  t.after(() => {
    app.stop();
    for (const [k, v] of originals) globalThis[k] = v;
    dom.window.close();
  });
  const flush = () => new Promise(r => setTimeout(r, 40));

  await app.start();
  root.querySelector('[data-session="wi-a"]').click();
  await flush();
  root.querySelector('[data-collab-open-popover="session"]').click();
  await flush();

  // 1. P1-1: Stale GET /cockpit started BEFORE PATCH must NOT overwrite newly saved `verify` back to `auto`
  holdGetCockpit = () => {};
  const staleRefresh = app.refresh();
  await flush();
  root.querySelector('[data-collab-strategy="verify"]').click();
  await flush();
  // Release the stale GET captured when collabA was still `auto`
  holdGetCockpit();
  holdGetCockpit = null;
  await staleRefresh;
  await flush();
  assert.equal(
    app.current?.session.collaboration?.policy.strategy,
    'verify',
    'stale GET /cockpit returning after PATCH must NOT overwrite confirmed verify strategy back to auto',
  );

  // 2. P2-4: collaborationOnly work_item.updated from another tab right after local PATCH applies immediately WITHOUT full /cockpit refresh!
  const getsBeforeEvt = cockpitGetCount;
  const otherTabPolicy = { ...collabA.policy, maxDelegationsPerChain: 12 };
  sseEnqueue?.(`id: 1\nevent: work_item.updated\ndata: ${JSON.stringify({ seq: 1, type: 'work_item.updated', payload: { workItem: { id: 'wi-a', collaboration: otherTabPolicy }, collaborationOnly: true } })}\n\n`);
  await flush();
  assert.equal(cockpitGetCount, getsBeforeEvt, 'collaborationOnly work_item.updated must apply directly without full /cockpit refresh');
  assert.equal(app.current?.session.collaboration?.policy.maxDelegationsPerChain, 12, 'another tab edit arriving immediately after local PATCH must NOT be dropped');

  // 2b. P3-5: First checkbox uncheck in allowed-agent list keeps checkbox node mounted and retains focus!
  const firstAgentBox = root.querySelector('[data-collab-agent-opt="session"][value="agy"]');
  assert.ok(firstAgentBox);
  firstAgentBox.focus();
  firstAgentBox.checked = false;
  firstAgentBox.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
  assert.equal(firstAgentBox.isConnected, true, 'first uncheck in allowed-agent list must NOT rebuild checkbox DOM');
  assert.equal(dom.window.document.activeElement, firstAgentBox, 'first uncheck must preserve focus on checkbox');
  await flush();

  // 2c. P2-3: Live running delegation added while PATCH is in-flight must NOT be wiped when PATCH response (with delegations: []) arrives
  holdPatchA = () => {};
  root.querySelector('[data-collab-strategy="auto"]').click();
  await flush();
  const runningDlg = makeDelegation({ id: 'd_live_sse', parentWorkItemId: 'wi-a', parentStageId: 'st-a', status: 'running' });
  app.current.session = {
    ...app.current.session,
    collaboration: { ...app.current.session.collaboration, activeChainUsed: 1, waitingForDelegations: true, delegations: [runningDlg] },
  };
  holdPatchA();
  holdPatchA = null;
  await flush();
  assert.equal(app.current?.session.collaboration?.delegations.length, 1, 'PATCH response must preserve newer live delegations');
  assert.equal(app.current?.session.collaboration?.delegations[0].id, 'd_live_sse');
  // 2d. P2-4 (in-flight PATCH + other tab event): local PATCH in-flight (returns stale limit 6) while other tab commits limit 15 & emits collaborationOnly event -> reconciles via lightweight GET /stages/st-a/delegations to 15 WITHOUT full /cockpit refresh!
  const getsBeforeInflightEvt = cockpitGetCount;
  holdPatchA = () => {};
  root.querySelector('[data-collab-strategy="dual_review"]').click();
  await flush();
  // Other tab commits maxDelegationsPerChain=15 on server while local PATCH response (which still has limit 12) hasn't returned yet
  collabA = { ...collabA, policy: { ...collabA.policy, maxDelegationsPerChain: 15 } };
  sseEnqueue?.(`id: 2\nevent: work_item.updated\ndata: ${JSON.stringify({ seq: 2, type: 'work_item.updated', payload: { workItem: { id: 'wi-a', collaboration: collabA.policy }, collaborationOnly: true } })}\n\n`);
  await flush();
  // Now release the stale local PATCH response (still carrying limit=12)
  holdPatchA();
  holdPatchA = null;
  await flush();
  assert.equal(cockpitGetCount, getsBeforeInflightEvt, 'reconciling in-flight external event must NOT trigger full /api/v1/cockpit refresh');
  assert.equal(
    app.current?.session.collaboration?.policy.maxDelegationsPerChain,
    15,
    'in-flight external collaborationOnly event must trigger lightweight stage reconcile so local converges to authoritative limit 15',
  );

  // 2e. Stale reconcile GET must NOT overwrite a newer collaborationOnly event (18) AND maxParallelReadonly/longRunRemindMinutes changes must trigger reconcile!
  holdPatchA = () => {};
  root.querySelector('[data-collab-strategy="auto"]').click();
  await flush();
  // External tab updates ONLY maxParallelReadonly=6 & longRunRemindMinutes=45 while local PATCH is in flight
  collabA = { ...collabA, policy: { ...collabA.policy, maxParallelReadonly: 6, longRunRemindMinutes: 45 } };
  sseEnqueue?.(`id: 3\nevent: work_item.updated\ndata: ${JSON.stringify({ seq: 3, type: 'work_item.updated', payload: { workItem: { id: 'wi-a', collaboration: collabA.policy }, collaborationOnly: true } })}\n\n`);
  await flush();
  // Hold the triggered reconcile GET (which captures limit 15, maxParallelReadonly 6)
  holdReconcileA = () => {};
  holdPatchA();
  holdPatchA = null;
  await flush();
  // Before stale reconcile GET finishes, a newer external event sets maxDelegationsPerChain=18
  collabA = { ...collabA, policy: { ...collabA.policy, maxDelegationsPerChain: 18 } };
  sseEnqueue?.(`id: 4\nevent: work_item.updated\ndata: ${JSON.stringify({ seq: 4, type: 'work_item.updated', payload: { workItem: { id: 'wi-a', collaboration: collabA.policy }, collaborationOnly: true } })}\n\n`);
  await flush();
  assert.equal(app.current?.session.collaboration?.policy.maxDelegationsPerChain, 18);
  assert.equal(app.current?.session.collaboration?.policy.maxParallelReadonly, 6);
  // Now release the stale reconcile GET (still holding limit=15) -> MUST be discarded!
  holdReconcileA();
  holdReconcileA = null;
  await flush();
  assert.equal(
    app.current?.session.collaboration?.policy.maxDelegationsPerChain,
    18,
    'stale reconcile GET returning after newer collaborationOnly event must NOT overwrite limit 18 back to 15',
  );
  // Restore verify for subsequent assertions
  root.querySelector('[data-collab-strategy="verify"]').click();
  await flush();

  // 3. P1-2: PATCH failure + failed refresh MUST immediately roll back UI to last confirmed strategy (`verify`), not stay stuck on `dual_review`
  failPatchA = true;
  failAllGets = true;
  root.querySelector('[data-collab-strategy="dual_review"]').click();
  await flush();
  assert.equal(
    app.current?.session.collaboration?.policy.strategy,
    'verify',
    'failed PATCH with offline GET must roll back immediately to last confirmed verify strategy',
  );
  failPatchA = false;
  failAllGets = false;

  // 4. P2-3: Cross-session PATCH isolation — A in-flight while B mutates; A resolves with envReady:false and must NOT be dropped!
  holdPatchA = () => {};
  root.querySelector('[data-collab-strategy="dual_review"]').click();
  await flush();
  root.querySelector('[data-session="wi-b"]').click();
  await flush();
  root.querySelector('[data-collab-open-popover="session"]').click();
  await flush();
  root.querySelector('[data-collab-strategy="verify"]').click();
  await flush();
  holdPatchA();
  holdPatchA = null;
  await flush();
  root.querySelector('[data-session="wi-a"]').click();
  await flush();
  assert.equal(app.current?.session.collaboration?.envReady, false, 'Session A PATCH response must not be dropped when Session B mutated concurrently');

  // 5. P2-6: Adding a 3rd agent to catalog while popover stays open updates BOTH allowed-agent checkboxes AND reviewer agent options in place!
  root.querySelector('[data-collab-open-popover="session"]').click();
  await flush();
  const popNode = root.querySelector('[data-collab-popover="session"]');
  assert.equal(root.querySelectorAll('[data-collab-agent-opt="session"]').length, 2);
  agentsCatalog = [
    ...agentsCatalog,
    { id: 'claude', name: 'Claude', engine: 'claude-code', permissionMode: 'auto', projectIds: ['p1'], defaultModel: 'claude-opus-4-6', models: [{ value: 'default', label: '默认', source: 'default', supportedEfforts: ['high', 'max'] }] },
  ];
  await app.refresh();
  await flush();
  assert.equal(root.querySelector('[data-collab-popover="session"]'), popNode, 'catalog refresh must keep popover mounted');
  assert.equal(root.querySelectorAll('[data-collab-agent-opt="session"]').length, 3, 'allowed-agent checkbox list must sync newly added 3rd agent');
  const revAgentSel = root.querySelector('[data-collab-reviewer-agent="session"][data-reviewer-slot="0"]');
  assert.equal(revAgentSel?.options.length, 3, 'reviewer agent <select> must sync newly added 3rd agent');

  // 6. P1-2 (no-collab rollback + in-flight GET): session C starts with collaboration=undefined -> optimistic verify -> GET starts (prevCollabByStage captures optimistic verify!) -> PATCH fails & rolls back to undefined -> GET finishes -> collaboration stays undefined!
  root.querySelector('[data-session="wi-c"]').click();
  await flush();
  assert.equal(app.current?.session.collaboration, undefined);
  root.querySelector('[data-collab-open-popover="session"]').click();
  await flush();
  holdPatchC = () => {};
  root.querySelector('[data-collab-strategy="verify"]').click();
  await flush();
  assert.equal(app.current?.session.collaboration?.policy.strategy, 'verify', 'optimistic verify applied before GET starts');
  holdGetCockpit = () => {};
  const inflightGetC = app.refresh();
  await flush();
  // Now fail PATCH -> rolls back to undefined (and triggers refreshAgain while GET is still held)
  holdPatchC();
  holdPatchC = null;
  await flush();
  assert.equal(app.current?.session.collaboration, undefined, 'failed PATCH immediately rolls back to undefined');
  // Now release the in-flight GET whose prevCollabByStage held optimistic verify (and keep subsequent refreshes offline so nothing hides a resurrection!)
  failAllGets = true;
  holdGetCockpit();
  holdGetCockpit = null;
  await inflightGetC;
  await flush();
  failAllGets = false;
  assert.equal(
    app.current?.session.collaboration,
    undefined,
    'in-flight GET returning after rollback to undefined must NOT resurrect optimistic verify',
  );
});

test('Feed card & subtask workbench redesign: stripped markdown verdicts, hairline callback, hidden repo tree, outline rail, and readonly receipt', async t => {
  // 1. Pure helpers: markdown stripping, verdict extraction, callback cleanup, touched file extraction
  assert.equal(
    stripMarkdownForExcerpt('## 复检结论：尚不能 PASS\n- **问题**：`desktop/src/ui/cockpit.ts` 缺版本校验'),
    '复检结论：尚不能 PASS · 问题：desktop/src/ui/cockpit.ts 缺版本校验',
  );
  const vWarn = extractDelegationVerdict('## 复检结论：尚不能 PASS，剩余 1 项 P2\n**两项 P1 已修复**');
  assert.equal(vWarn.badge, '尚不能 PASS');
  assert.equal(vWarn.tone, 'is-warn');
  assert.doesNotMatch(vWarn.summary, /##|\*\*/);

  const vPass = extractDelegationVerdict('## 复检结论：PASS\n全部 P1/P2 已关闭');
  assert.equal(vPass.badge, 'PASS');
  assert.equal(vPass.tone, 'is-ok');
  assert.match(vPass.summary, /全部 P1\/P2 已关闭/);

  const vReq = extractDelegationVerdict('## 结论：REQUEST_CHANGES\n`active_chain_used` 需校验');
  assert.equal(vReq.badge, '需修改');
  assert.equal(vReq.tone, 'is-warn');
  assert.match(vReq.summary, /active_chain_used/);

  const cbSummary = parseCollabCallbackSummary('[协作回传] 你委派的 1 个子任务已结束\n\n### 子任务 `d_1` · Codex / codex-2/gpt-6-astra · readonly · 复检 #2\n- 状态：已完成');
  assert.equal(cbSummary.headline, 'Codex 复检 #2 已回传 · 主控继续');

  const touched = extractSubtaskTouchedFiles([
    {
      number: 1,
      inputs: [],
      state: 'review',
      steps: [
        { id: 's1', kind: 'read', name: 'Read', input: { file_path: '/repo/wt/desktop/src/ui/cockpit.ts' }, status: 'ok' },
        { id: 's2', kind: 'command', name: 'Bash', input: { command: 'rg -n foo src/task-center/http.ts' }, status: 'ok' },
      ],
      conclusion: '已核查 desktop/src/ui/delegation-ui.ts:120 无问题',
    },
  ], '/repo/wt');
  assert.deepEqual(touched.map(f => `${f.path}:${f.action}`), [
    'desktop/src/ui/cockpit.ts:已读',
    'src/task-center/http.ts:已读',
    'desktop/src/ui/delegation-ui.ts:已读',
  ]);

  // 2. Subtask workbench pure HTML: inherited permission label, run pills, collapsible brief, readonly receipt & outline rail
  const delDone = makeDelegation({
    id: 'd_sub_1',
    readonlyVerification: 'clean',
    targetAgentId: 'codex',
    targetEngine: 'codex',
    targetModel: 'codex-2/gpt-6-astra',
    targetEffort: 'high',
    effectivePermissionMode: 'bypassPermissions',
    status: 'completed',
    continuedFromRun: 1,
    instruction: '核查 desktop/src/ui/cockpit.ts 异步竞态与回滚边界',
    conclusion: '## 复检结论：PASS\n全部问题已关闭',
  });
  const wbHtml = delegationWorkbenchHtml({
    tab: {
      kind: 'delegation',
      id: 'delegation:d_sub_1',
      delegationId: 'd_sub_1',
      childWorkItemId: 'wi-child-1',
      childStageId: 'st-child-1',
      parentWorkItemId: 'wi-parent-1',
      title: delDone.title,
      targetAgentId: 'codex',
      targetAgentName: 'Codex',
      targetEngine: 'codex',
      targetModel: delDone.targetModel,
      mode: 'readonly',
      delegation: delDone,
      item: {
        workItem: { id: 'wi-child-1', projectId: 'p1', template: 'session', title: delDone.title, goal: delDone.instruction, createdAt: '2026-12-04T08:00:00.000Z', updatedAt: '2026-12-04T08:01:00.000Z' },
        stage: { id: 'st-child-1', workItemId: 'wi-child-1', stage: 'develop', status: 'needs_attention', attempts: 1 },
        session: {
          state: 'review',
          worktree: '/repo/wt',
          permissionMode: 'bypassPermissions',
          rounds: [
            { number: 1, inputs: [], steps: [{ id: 'r1s1', kind: 'read', name: 'Read', input: { path: 'desktop/src/ui/cockpit.ts' }, status: 'ok' }], state: 'review', durationMs: 42000, conclusion: '## 复检结论：尚不能 PASS\n剩余 1 项 P2' },
            { number: 2, inputs: [], steps: [], state: 'review', durationMs: 28000, conclusion: '## 复检结论：PASS\n全部关闭' },
          ],
          pendingInputs: [],
          approvals: [],
        },
      },
      loading: false,
    },
    agents: [
      { id: 'codex', name: 'Codex', engine: 'codex', models: [{ value: 'codex-2/gpt-6-astra', label: 'GPT-6 Astra · codex 2', source: 'cli' }] },
    ],
    roundsHtml: '<article class="session-round" data-round="1">R1</article><article class="session-round" data-round="2">R2</article>',
    renderApprovalCard: () => '',
    outlineOpen: true,
    siblingDelegations: [delDone],
    parentPermissionMode: 'bypassPermissions',
    worktree: '/repo/wt',
  });
  assert.match(wbHtml, /跟随全量放开/);
  assert.match(wbHtml, /data-wb-dlg-brief/);
  assert.match(wbHtml, /data-wb-dlg-readonly-receipt/);
  assert.match(wbHtml, /只读边界完整/);
  assert.match(wbHtml, /data-wb-dlg-outline/);
  assert.match(wbHtml, /data-file-open-path="desktop\/src\/ui\/cockpit\.ts"/);
  assert.match(wbHtml, /#2 PASS/);

  // 3. JSDOM interactive integration: no duplicate feed stepper, hidden 606-file repo tree on delegation tab, outline toggle works, leaked parent round.diff suppressed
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
  // Pre-enable repo file tree preference to prove delegation tab STILL hides the 606-file repo tree!
  dom.window.localStorage.setItem('agent_os.pref.workbenchTreeOpen', 'true');

  const parentItem = {
    workItem: {
      id: 'wi-p1',
      projectId: 'p1',
      template: 'session',
      title: '主对话',
      goal: '重构协作界面',
      createdAt: '2026-12-04T08:00:00.000Z',
      updatedAt: '2026-12-04T08:02:00.000Z',
      collaboration: { enabled: true, strategy: 'verify', maxDelegationsPerChain: 6, maxParallelReadonly: 3, maxDepth: 1, longRunRemindMinutes: 30 },
    },
    stage: { id: 'st-p1', workItemId: 'wi-p1', stage: 'develop', agentId: 'local-agy', status: 'claimed', attempts: 1 },
    session: {
      state: 'review',
      worktree: '/repo/wt',
      permissionMode: 'bypassPermissions',
      rounds: [{
        number: 1,
        inputs: [{ seq: 1, text: '重构协作 UI', at: '2026-12-04T08:00:00.000Z' }],
        steps: [],
        state: 'review',
        conclusion: '已完成实现并交由 Codex 校验。',
        durationMs: 45000,
      }],
      pendingInputs: [],
      approvals: [],
      collaboration: {
        policy: { enabled: true, strategy: 'verify', maxDelegationsPerChain: 6, maxParallelReadonly: 3, maxDepth: 1, longRunRemindMinutes: 30 },
        activeChainUsed: 1,
        activeChainLimit: 6,
        waitingForDelegations: false,
        autoResumePaused: false,
        envReady: true,
        delegations: [delDone],
      },
    },
  };
  const snap = {
    projects: [{ id: 'p1', name: 'agent-os', kind: 'local' }],
    agents: [
      { id: 'local-agy', name: 'Antigravity', engine: 'agy', permissionMode: 'bypassPermissions', projectIds: ['p1'] },
      { id: 'codex', name: 'Codex', engine: 'codex', permissionMode: 'auto', projectIds: ['p1'], models: [{ value: 'codex-2/gpt-6-astra', label: 'GPT-6 Astra · codex 2', source: 'cli' }] },
    ],
    items: [parentItem],
    archivedCount: 0,
    processSettings: { idleTimeoutMinutes: 30, delegationLongRunRemindMinutes: 30 },
  };
  let fileTreeRequests = 0;
  const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  globalThis.fetch = async (url, init = {}) => {
    const parsed = new URL(String(url));
    if (parsed.pathname === '/api/v1/cockpit') return json(snap);
    if (parsed.pathname === '/api/v1/snapshot') return json({ seq: 0, workItems: [] });
    if (parsed.pathname === '/api/v1/events') {
      return new Response(new ReadableStream({
        start(c) {
          init.signal?.addEventListener('abort', () => { try { c.close(); } catch {} }, { once: true });
        },
      }), { status: 200, headers: { 'content-type': 'text/event-stream' } });
    }
    if (parsed.pathname === '/api/v1/cockpit/slash-catalog') return json({ engine: 'agy', skills: [], commands: [], catalogVersion: 'v1' });
    if (parsed.pathname === '/api/v1/delegations/d_sub_1') {
      return json({
        delegation: delDone,
        workItem: { id: 'wi-child-1', projectId: 'p1', template: 'session', parentWorkItemId: 'wi-p1', title: delDone.title, goal: delDone.instruction, createdAt: '2026-12-04T08:00:00.000Z', updatedAt: '2026-12-04T08:02:00.000Z' },
        stage: { id: 'st-child-1', workItemId: 'wi-child-1', stage: 'develop', agentId: 'codex', status: 'needs_attention', attempts: 1 },
        session: {
          state: 'review',
          worktree: '/repo/wt',
          permissionMode: 'bypassPermissions',
          rounds: [{
            number: 1,
            inputs: [],
            steps: [{ id: 's1', kind: 'read', name: 'Read', input: { file_path: '/repo/wt/desktop/src/ui/cockpit.ts' }, status: 'ok' }],
            state: 'review',
            conclusion: '## 复检结论：PASS\n未修改任何仓库文件。',
            durationMs: 32000,
            diff: { attempt: 1, index: 1, files: 6, additions: 278, deletions: 76, fileList: [{ path: 'desktop/src/ui/cockpit.ts', status: 'M', additions: 127, deletions: 50 }] },
          }],
          pendingInputs: [],
          approvals: [],
        },
      });
    }
    if (parsed.pathname.includes('/file-tree')) {
      fileTreeRequests++;
      return json({ root: '/repo/wt', entries: [{ path: '.agents/skills/SKILL.md', type: 'file', changed: false }], totalCount: 606, changedCount: 39 });
    }
    return json({});
  };

  const { CockpitApp } = await import('../desktop/src/ui/cockpit.ts');
  const root = dom.window.document.getElementById('root');
  const client = new CoreClient('http://127.0.0.1:7420', 'tok');
  const app = new CockpitApp(client, root, () => {}, () => {}, snap);
  t.after(() => {
    app.stop();
    for (const [k, v] of originals) {
      if (v === undefined) delete globalThis[k];
      else globalThis[k] = v;
    }
    dom.window.close();
  });

  const flush = () => new Promise(r => setTimeout(r, 40));
  await app.start();
  root.querySelector('[data-session="wi-p1"]').click();
  await flush();

  // Feed check: unified delegation card exists, NO duplicate round stepper above it, formatted Markdown ready!
  assert.ok(root.querySelector('[data-dlg-card="d_sub_1"]'), 'feed delegation card must render');
  assert.equal(root.querySelector('[data-collab-round-stepper]'), null, 'must NOT render duplicate stepper box above feed delegation card');
  assert.ok(root.querySelector('.dlg-card-conclusion-md'), 'expanded conclusion uses rendered Markdown container');

  // Click 透视 › to open subtask workbench
  root.querySelector('[data-dlg-open="d_sub_1"]').click();
  await flush();

  // Repo 606-file tree MUST stay hidden and NOT even be fetched on delegation tab!
  const treePane = root.querySelector('[data-wb-tree-pane]');
  assert.equal(treePane.hidden, true, 'repo file tree must be hidden on delegation tab even if workbenchTreeOpen pref is true');
  assert.equal(fileTreeRequests, 0, 'opening delegation tab must not waste requests loading repo file tree');

  // Tab label uses human name "Codex", NOT raw agent ID
  const tabLabel = root.querySelector('[data-wb-tab="delegation:d_sub_1"] .wb-tab-label')?.textContent ?? '';
  assert.match(tabLabel, /^Codex · /);

  // Readonly child MUST NOT render leaked parent "已编辑 6 个文件" diff card; MUST render readonly integrity receipt!
  const dlgDrawer = root.querySelector('[data-session-delegation]');
  assert.equal(dlgDrawer.querySelector('[data-diff-card]'), null, 'readonly subtask must not display parent worktree edits');
  assert.ok(dlgDrawer.querySelector('[data-wb-dlg-readonly-receipt]'), 'readonly subtask renders readonly boundary receipt');
  assert.equal(dlgDrawer.querySelector('[data-wb-dlg-outline]'), null, 'outline rail is collapsed by default for 100% reading width');

  const inspect = () => root.querySelector('[data-dlg-card="d_sub_1"] .dlg-inspect-btn');
  assert.equal(inspect().getAttribute('aria-expanded'), 'true');
  const childInput = dlgDrawer.querySelector('[data-wb-dlg-input]');
  childInput.value = '补充核对账号状态';
  childInput.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
  inspect().click();
  assert.equal(inspect().getAttribute('aria-expanded'), 'false');
  assert.equal(dom.window.document.activeElement, inspect());
  inspect().click();
  await flush();
  assert.equal(dlgDrawer.querySelector('[data-wb-dlg-input]').value, '补充核对账号状态');

  // Clicking top-right "大纲" button opens subtask outline rail (NOT repo file tree!)
  const toggleBtn = root.querySelector('[data-wb-toggle-tree]');
  assert.match(toggleBtn.textContent, /大纲/);
  toggleBtn.click();
  await flush();
  assert.equal(treePane.hidden, true, 'clicking 大纲 on delegation tab must NOT open repo file tree');
  assert.ok(dlgDrawer.querySelector('[data-wb-dlg-outline]'), 'clicking 大纲 opens context-aware subtask outline rail');
  assert.ok(dlgDrawer.querySelector('[data-file-open-path="desktop/src/ui/cockpit.ts"]'), 'outline rail lists subtask touched files');

  // 4. Option B pure renderer states for sessionOverviewAnchorHtml (avatar stack, running, needs-me, diff-only, empty)
  const ovAvatars = sessionOverviewAnchorHtml({
    open: true,
    collab: parentItem.session.collaboration,
    agents: snap.agents,
    isGitRepo: true,
    workspaceMode: 'worktree',
    branchLabel: 'feat/collab',
    changes: { additions: 120, deletions: 34 },
    diffDisabled: false,
    diffLabel: '改动 (+120 −34)',
    diffTitle: '改动 (+120 −34)',
    wbDiffOpen: false,
    wbCollabOpen: false,
  });
  assert.match(ovAvatars, /session-ov-avatars/);
  assert.match(ovAvatars, /工作区改动/);
  assert.match(ovAvatars, /\+120.*−34/);
  assert.match(ovAvatars, /data-dlg-open="d_sub_1"/);
  assert.match(ovAvatars, /在右侧展开链路/);

  const ovEmpty = sessionOverviewAnchorHtml({
    open: false,
    collab: undefined,
    agents: snap.agents,
    isGitRepo: true,
    workspaceMode: 'local',
    diffDisabled: false,
    diffLabel: '查看改动',
    diffTitle: '查看改动',
    wbDiffOpen: false,
    wbCollabOpen: false,
  });
  assert.match(ovEmpty, /session-ov-icon-btn/);
  assert.match(ovEmpty, /data-session-overview-popover[^>]*hidden/);

  const ovDiffOnly = sessionOverviewAnchorHtml({
    open: false,
    collab: undefined,
    agents: snap.agents,
    isGitRepo: true,
    workspaceMode: 'worktree',
    changes: { additions: 9, deletions: 3 },
    diffDisabled: false,
    diffLabel: '改动 (+9 −3)',
    diffTitle: '改动 (+9 −3)',
    wbDiffOpen: false,
    wbCollabOpen: false,
  });
  assert.match(ovDiffOnly, /session-ov-trigger is-diff/);
  assert.match(ovDiffOnly, /\+9.*−3/);
});

test('Delegation ordering regression: folded historical rounds never leak to bottom or merge into bogus parallel group', () => {
  const claude1 = makeDelegation({
    id: 'd_claude_1',
    parentRoundNumber: 2,
    chainSeq: 1,
    targetAgentId: 'claude',
    targetEngine: 'claude-code',
    status: 'completed',
    continuedFromRun: 2,
    createdAt: '2026-12-07T08:00:00.000Z',
    finishedAt: '2026-12-07T08:09:17.000Z',
    conclusion: '复检 #2 结论：没有阻塞缺陷',
  });
  const claude2 = makeDelegation({
    id: 'd_claude_2',
    parentRoundNumber: 5,
    chainSeq: 2,
    targetAgentId: 'claude',
    targetEngine: 'claude-code',
    status: 'completed',
    continuedFromRun: 2,
    createdAt: '2026-12-07T09:00:00.000Z',
    finishedAt: '2026-12-07T09:03:39.000Z',
    conclusion: '终验结论：可以交给用户拍板',
  });
  const claude3 = makeDelegation({
    id: 'd_claude_3',
    parentRoundNumber: 8,
    chainSeq: 3,
    targetAgentId: 'claude',
    targetEngine: 'claude-code',
    status: 'completed',
    continuedFromRun: 1,
    createdAt: '2026-12-07T10:00:00.000Z',
    finishedAt: '2026-12-07T10:16:13.000Z',
    conclusion: '复检结论：10 项都已闭环',
  });
  const codexLatest = makeDelegation({
    id: 'd_codex_latest',
    parentRoundNumber: 19,
    chainSeq: 4,
    targetAgentId: 'codex',
    targetEngine: 'codex',
    status: 'completed',
    continuedFromRun: 2,
    createdAt: '2026-12-08T03:00:00.000Z',
    finishedAt: '2026-12-08T03:54:00.000Z',
    conclusion: '最终终验：通过',
  });

  // 1. Paginated view (rounds 11..20 visible, hasOlder=true): historical Claude records stay folded, NOT dumped at bottom
  const paginatedRounds = Array.from({ length: 10 }, (_, idx) => ({ number: 11 + idx }));
  const paged = partitionSessionDelegations([claude3, codexLatest, claude1, claude2], paginatedRounds, true);
  assert.equal(paged.foldedOlderCount, 3);
  assert.deepEqual(paged.leadingGroups, []);
  assert.deepEqual(paged.trailingGroups, []);
  assert.deepEqual(paged.byRound.get(19)?.map(d => d.id), ['d_codex_latest']);
  assert.equal(paged.byRound.size, 1);

  // 2. Expanded view (rounds 1..20 visible, hasOlder=false): each delegation attaches chronologically under its own round
  const allRounds = Array.from({ length: 20 }, (_, idx) => ({ number: idx + 1 }));
  const expanded = partitionSessionDelegations([claude3, codexLatest, claude1, claude2], allRounds, false);
  assert.equal(expanded.foldedOlderCount, 0);
  assert.deepEqual(expanded.leadingGroups, []);
  assert.deepEqual(expanded.trailingGroups, []);
  assert.deepEqual(expanded.byRound.get(2)?.map(d => d.id), ['d_claude_1']);
  assert.deepEqual(expanded.byRound.get(5)?.map(d => d.id), ['d_claude_2']);
  assert.deepEqual(expanded.byRound.get(8)?.map(d => d.id), ['d_claude_3']);
  assert.deepEqual(expanded.byRound.get(19)?.map(d => d.id), ['d_codex_latest']);

  // 3. Same-round parallel delegations still group together; cross-round delegations never merge into 并行协作
  const codexParallel = makeDelegation({
    id: 'd_codex_parallel',
    parentRoundNumber: 19,
    chainSeq: 5,
    targetAgentId: 'claude',
    targetEngine: 'claude-code',
    status: 'completed',
    createdAt: '2026-12-08T03:00:05.000Z',
    finishedAt: '2026-12-08T03:54:10.000Z',
  });
  const withParallel = partitionSessionDelegations([codexLatest, codexParallel], paginatedRounds, true);
  assert.deepEqual(withParallel.byRound.get(19)?.map(d => d.id), ['d_codex_latest', 'd_codex_parallel']);
  const crossRoundHtml = delegationFeedCardsHtml([claude1, claude2, claude3], AGENTS);
  assert.doesNotMatch(crossRoundHtml, /data-dlg-parallel-group/);
  const sameRoundHtml = delegationFeedCardsHtml([codexLatest, codexParallel], AGENTS);
  assert.match(sameRoundHtml, /data-dlg-parallel-group/);

  // 4. Active delegation from a folded round remains visible in trailingGroups (split by parentRoundNumber)
  const activeOld = makeDelegation({
    id: 'd_old_running',
    parentRoundNumber: 4,
    chainSeq: 6,
    status: 'running',
  });
  const withActiveOld = partitionSessionDelegations([claude1, activeOld, codexLatest], paginatedRounds, true);
  assert.equal(withActiveOld.foldedOlderCount, 1);
  assert.deepEqual(withActiveOld.trailingGroups.map(g => g.map(d => d.id)), [['d_old_running']]);

  // 5. Session overview popover sorts most recently finished/continued delegation first (Codex ahead of older Claude)
  const ovHtml = sessionOverviewAnchorHtml({
    open: true,
    collab: {
      policy: { enabled: true, maxDelegationsPerChain: 6, maxParallelReadonly: 3 },
      activeChainId: 'ch_1',
      activeChainUsed: 4,
      activeChainLimit: 6,
      delegations: [claude1, claude2, claude3, codexLatest],
      pendingApprovals: [],
    },
    agents: AGENTS,
    isGitRepo: true,
    workspaceMode: 'worktree',
    diffDisabled: false,
    diffLabel: '改动',
    diffTitle: '改动',
    wbDiffOpen: false,
    wbCollabOpen: false,
  });
  const codexIdx = ovHtml.indexOf('data-dlg-open="d_codex_latest"');
  const claudeIdx = ovHtml.indexOf('data-dlg-open="d_claude_3"');
  assert.ok(codexIdx > 0 && claudeIdx > 0 && codexIdx < claudeIdx, 'overview popover must list latest Codex delegation ahead of older Claude delegations');
});

test('CockpitApp DOM regression: paginated session hides older completed delegations until older rounds load, then restores strict chronological order', async t => {
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', { url: 'http://127.0.0.1:7420/' });
  const originals = new Map();
  const patchGlobal = (key, val) => { originals.set(key, globalThis[key]); globalThis[key] = val; };
  patchGlobal('window', dom.window);
  patchGlobal('document', dom.window.document);
  patchGlobal('Element', dom.window.Element);
  patchGlobal('HTMLElement', dom.window.HTMLElement);
  patchGlobal('FormData', dom.window.FormData);
  patchGlobal('AbortController', dom.window.AbortController);
  patchGlobal('AbortSignal', dom.window.AbortSignal);
  patchGlobal('HTMLTextAreaElement', dom.window.HTMLTextAreaElement);
  patchGlobal('HTMLInputElement', dom.window.HTMLInputElement);
  patchGlobal('HTMLSelectElement', dom.window.HTMLSelectElement);
  patchGlobal('HTMLButtonElement', dom.window.HTMLButtonElement);
  patchGlobal('HTMLDetailsElement', dom.window.HTMLDetailsElement);
  patchGlobal('Node', dom.window.Node);
  patchGlobal('localStorage', dom.window.localStorage);
  patchGlobal('EventSource', undefined);
  patchGlobal('requestAnimationFrame', cb => setTimeout(() => cb(Date.now()), 0));
  patchGlobal('cancelAnimationFrame', id => clearTimeout(id));
  patchGlobal('fetch', globalThis.fetch);

  const makeRound = (num, text = `第 ${num} 轮回复`) => ({
    number: num,
    inputs: [{ seq: num, text: `用户第 ${num} 轮指令`, delivered: true }],
    steps: [],
    state: 'review',
    conclusion: text,
  });
  const all20Rounds = Array.from({ length: 20 }, (_, i) => makeRound(i + 1));
  const claude1 = makeDelegation({
    id: 'd_claude_1',
    parentRoundNumber: 2,
    chainSeq: 1,
    targetAgentId: 'claude',
    targetEngine: 'claude-code',
    status: 'completed',
    continuedFromRun: 2,
    createdAt: '2026-12-07T08:00:00.000Z',
    finishedAt: '2026-12-07T08:09:17.000Z',
    conclusion: '复检 #2 结论：没有阻塞缺陷',
  });
  const claude2 = makeDelegation({
    id: 'd_claude_2',
    parentRoundNumber: 5,
    chainSeq: 2,
    targetAgentId: 'claude',
    targetEngine: 'claude-code',
    status: 'completed',
    continuedFromRun: 2,
    createdAt: '2026-12-07T09:00:00.000Z',
    finishedAt: '2026-12-07T09:03:39.000Z',
    conclusion: '终验结论：可以交给用户拍板',
  });
  const claude3 = makeDelegation({
    id: 'd_claude_3',
    parentRoundNumber: 8,
    chainSeq: 3,
    targetAgentId: 'claude',
    targetEngine: 'claude-code',
    status: 'completed',
    continuedFromRun: 1,
    createdAt: '2026-12-07T10:00:00.000Z',
    finishedAt: '2026-12-07T10:16:13.000Z',
    conclusion: '复检结论：10 项都已闭环',
  });
  const codexLatest = makeDelegation({
    id: 'd_codex_latest',
    parentRoundNumber: 19,
    chainSeq: 4,
    targetAgentId: 'codex',
    targetEngine: 'codex',
    status: 'completed',
    continuedFromRun: 2,
    createdAt: '2026-12-08T03:00:00.000Z',
    finishedAt: '2026-12-08T03:54:00.000Z',
    conclusion: '最终终验：通过',
  });

  const parentItem = {
    workItem: {
      id: 'wi-p1',
      projectId: 'p1',
      template: 'session',
      title: 'Armil 协作排序复现',
      goal: '测试分页历史轮次中的协作排序',
      createdAt: '2026-12-07T08:00:00.000Z',
      updatedAt: '2026-12-08T03:55:00.000Z',
      collaboration: { enabled: true, strategy: 'single_review', maxDelegationsPerChain: 6, maxParallelReadonly: 3 },
    },
    stage: { id: 'st-p1', workItemId: 'wi-p1', stage: 'develop', agentId: 'agy', status: 'needs_attention', attempts: 1 },
    session: {
      state: 'review',
      worktree: '/repo/wt',
      permissionMode: 'auto',
      rounds: all20Rounds.slice(10), // rounds 11..20 only (paginated default)
      history: { totalRounds: 20, hasEarlier: true, nextBeforeRound: 11 },
      systemEvents: [
        { id: 'ev_old_3', kind: 'compact', title: '已压缩旧上下文', state: 'done', afterRound: 3 },
      ],
      pendingInputs: [],
      approvals: [],
      collaboration: {
        policy: { enabled: true, strategy: 'single_review', maxDelegationsPerChain: 6, maxParallelReadonly: 3 },
        envReady: true,
        activeChainId: 'ch_1',
        activeChainUsed: 4,
        activeChainLimit: 6,
        delegations: [claude1, claude2, claude3, codexLatest],
        pendingApprovals: [],
      },
    },
  };
  const snap = {
    seq: 1,
    projects: [{ id: 'p1', name: 'agent-os', repoPath: '/repo', defaultBranch: 'main' }],
    agents: AGENTS,
    engines: [],
    items: [parentItem],
    archivedCount: 0,
    processSettings: { idleTimeoutMinutes: 30, delegationLongRunRemindMinutes: 30 },
  };

  const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  globalThis.fetch = async (url, init = {}) => {
    const parsed = new URL(String(url));
    if (parsed.pathname === '/api/v1/cockpit') return json(snap);
    if (parsed.pathname === '/api/v1/snapshot') return json({ seq: 0, workItems: [] });
    if (parsed.pathname === '/api/v1/events') {
      return new Response(new ReadableStream({
        start(c) {
          init.signal?.addEventListener('abort', () => { try { c.close(); } catch {} }, { once: true });
        },
      }), { status: 200, headers: { 'content-type': 'text/event-stream' } });
    }
    if (parsed.pathname === '/api/v1/cockpit/slash-catalog') return json({ engine: 'agy', skills: [], commands: [], catalogVersion: 'v1' });
    if (parsed.pathname === '/api/v1/stages/st-p1/session-history') {
      return json({
        stageId: 'st-p1',
        attempt: 1,
        totalRounds: 20,
        rounds: all20Rounds.slice(0, 10), // rounds 1..10
        hasEarlier: false,
      });
    }
    return json({});
  };

  const { CockpitApp } = await import('../desktop/src/ui/cockpit.ts');
  const root = dom.window.document.getElementById('root');
  const client = new CoreClient('http://127.0.0.1:7420', 'tok');
  const app = new CockpitApp(client, root, () => {}, () => {}, snap);
  t.after(() => {
    app.stop();
    for (const [k, v] of originals) {
      if (v === undefined) delete globalThis[k];
      else globalThis[k] = v;
    }
    dom.window.close();
  });

  const flush = () => new Promise(r => setTimeout(r, 40));
  await app.start();
  root.querySelector('[data-session="wi-p1"]').click();
  await flush();

  const logEl = root.querySelector('[data-session-log]');
  // Paginated state: older Claude delegations MUST NOT leak to the bottom or merge into 并行协作
  assert.equal(logEl.querySelector('[data-delegations-slot^="trailing"]'), null, 'no historical delegation may leak to trailing slot');
  assert.equal(logEl.querySelector('[data-dlg-parallel-group]'), null, 'historical single delegations must never merge into 并行协作');
  assert.equal(logEl.querySelector('[data-dlg-card="d_claude_1"]'), null, 'folded round 2 delegation stays hidden behind 加载更早轮次');
  assert.equal(logEl.querySelector('[data-dlg-card="d_claude_2"]'), null, 'folded round 5 delegation stays hidden behind 加载更早轮次');
  assert.equal(logEl.querySelector('[data-dlg-card="d_claude_3"]'), null, 'folded round 8 delegation stays hidden behind 加载更早轮次');
  assert.equal(logEl.querySelector('[data-system-strip="trailing"]'), null, 'folded historical system event must not leak to bottom');
  assert.ok(logEl.querySelector('[data-delegations-slot="19"] [data-dlg-card="d_codex_latest"]'), 'latest Codex delegation renders under round 19');

  // Click 加载更早轮次 to expand rounds 1..10
  const loadOlderBtn = logEl.querySelector('[data-session-load-older]');
  assert.ok(loadOlderBtn, '加载更早轮次 button is visible when hasOlder=true');
  loadOlderBtn.click();
  await flush();

  // Expanded state: strict chronological order in DOM, still zero bogus 并行协作 card
  assert.equal(logEl.querySelector('[data-dlg-parallel-group]'), null, 'distinct historical rounds still render as separate single cards');
  assert.equal(logEl.querySelector('[data-delegations-slot^="trailing"]'), null, 'still nothing in trailing slot after loading older rounds');
  const renderedCards = [...logEl.querySelectorAll('[data-dlg-card]')].map(el => el.getAttribute('data-dlg-card'));
  assert.deepEqual(renderedCards, ['d_claude_1', 'd_claude_2', 'd_claude_3', 'd_codex_latest']);
  const slotOrder = [...logEl.querySelectorAll('[data-delegations-slot]')].map(el => el.getAttribute('data-delegations-slot'));
  assert.deepEqual(slotOrder, ['2', '5', '8', '19']);
});

test('Full sweep regressions: round merge freshness, systemEvents partitioning, --continue elapsed/recheck alignment, sidebar/outline/header/notifier ordering', () => {
  // 1. mergeSessionRoundsByNumber: fresher server/SSE round always overwrites stale cached/older round
  const staleRound15 = { number: 15, inputs: [{ seq: 15, text: 'hi', delivered: true }], steps: [], state: 'running' };
  const freshRound15 = { number: 15, inputs: [{ seq: 15, text: 'hi', delivered: true }], steps: [], state: 'review', conclusion: '已完成' };
  const mergedRounds = mergeSessionRoundsByNumber([
    { number: 1, inputs: [], steps: [], state: 'review', conclusion: 'r1' },
    staleRound15,
  ], [freshRound15]);
  assert.deepEqual(mergedRounds.map(r => r.number), [1, 15]);
  assert.equal(mergedRounds[1].state, 'review');
  assert.equal(mergedRounds[1].conclusion, '已完成');

  // 2. normalizeSystemEvents collapses interleaved compact commands at same afterRound; partitionSystemEvents folds older & anchors mid-gaps
  const normEvents = normalizeSystemEvents([
    { id: 'c1', command: 'compact', title: '压缩失败', state: 'failed', afterRound: 12 },
    { id: 's1', command: 'status', title: '状态查询', state: 'done', afterRound: 12 },
    { id: 'c2', command: 'compact', title: '已压缩', state: 'done', afterRound: 12 },
    { id: 'old3', command: 'compact', title: '历史压缩', state: 'done', afterRound: 3 },
    { id: 'gap13', command: 'status', title: '中间轮事件', state: 'done', afterRound: 13 },
  ], 15);
  assert.equal(normEvents.filter(e => e.afterRound === 12 && e.command === 'compact').length, 1);
  assert.equal(normEvents.find(e => e.afterRound === 12 && e.command === 'compact')?.id, 'c2');
  assert.equal(normEvents.find(e => e.afterRound === 12 && e.command === 'compact')?.supersededCount, 1);

  const partEv = partitionSystemEvents(normEvents, [{ number: 11 }, { number: 12 }, { number: 14 }, { number: 15 }], true);
  assert.equal(partEv.foldedOlderCount, 1);
  assert.deepEqual(partEv.trailing, []);
  assert.ok(partEv.byAfterRound.get(12)?.some(e => e.id === 'gap13'), 'mid-range gap event anchors to preceding visible round 12');

  // 3. formatDelegationElapsed does NOT show Run 1 createdAt age while --continue is queued without startedAt
  const queuedContinue = makeDelegation({
    id: 'd_cont_q',
    status: 'queued',
    continuedFromRun: 2,
    createdAt: '2026-12-07T08:00:00.000Z',
    startedAt: undefined,
    finishedAt: undefined,
  });
  assert.equal(formatDelegationElapsed(queuedContinue, Date.parse('2026-12-07T08:25:00.000Z')), '0s');

  // 4. Cross-chain delegations on the same round do NOT falsely merge into 并行协作
  const ch1 = makeDelegation({ id: 'd_ch1', parentRoundNumber: 5, chainId: 'ch_1', status: 'completed' });
  const ch2 = makeDelegation({ id: 'd_ch2', parentRoundNumber: 5, chainId: 'ch_2', status: 'completed' });
  assert.doesNotMatch(delegationFeedCardsHtml([ch1, ch2], AGENTS), /data-dlg-parallel-group/);

  // 5. Delivered historical readonly breach does NOT lock header pill/overview into needs-me or mask active running delegation
  const deliveredBreach = makeDelegation({
    id: 'd_old_breach',
    parentRoundNumber: 1,
    status: 'completed',
    deliveredToParent: true,
    readonlyBreachFiles: ['old.ts'],
    createdAt: '2026-12-07T08:00:00.000Z',
    finishedAt: '2026-12-07T08:01:00.000Z',
  });
  const liveCodex = makeDelegation({
    id: 'd_live_codex',
    parentRoundNumber: 5,
    targetAgentId: 'codex',
    targetEngine: 'codex',
    status: 'running',
    createdAt: '2026-12-07T09:00:00.000Z',
    startedAt: '2026-12-07T09:00:01.000Z',
  });
  const pillHtml = sessionCollabHeaderPillHtml({
    collab: {
      policy: { enabled: true, maxDelegationsPerChain: 6, maxParallelReadonly: 3 },
      activeChainId: 'ch_2',
      activeChainUsed: 2,
      activeChainLimit: 6,
      delegations: [deliveredBreach, liveCodex],
      pendingApprovals: [],
    },
    agents: AGENTS,
    sessionRunning: false,
    timelineOpen: false,
  });
  assert.match(pillHtml, /is-running/);
  assert.doesNotMatch(pillHtml, /协作等你处理/);

  // 6. sidebarChildDelegationsHtml matches needsMe agent name & labels readonly breach accurately
  const undeliveredClaudeBreach = makeDelegation({
    id: 'd_claude_breach',
    targetAgentId: 'claude',
    targetEngine: 'claude-code',
    status: 'completed',
    deliveredToParent: false,
    readonlyBreachFiles: ['leak.ts'],
  });
  const sidebarHtml = sidebarChildDelegationsHtml('wi-p1', {
    policy: { enabled: true, maxDelegationsPerChain: 6, maxParallelReadonly: 3 },
    activeChainId: 'ch_2',
    activeChainUsed: 2,
    activeChainLimit: 6,
    delegations: [liveCodex, undeliveredClaudeBreach],
    pendingApprovals: [],
  }, AGENTS, false);
  assert.match(sidebarHtml, /↗ Claude 只读越权/);

  // 7. Subtask outline sibling list shows 5 MOST RECENT delegations, not 5 oldest
  const manySiblings = Array.from({ length: 7 }, (_, i) => makeDelegation({
    id: `d_sib_${i + 1}`,
    parentRoundNumber: i + 1,
    title: `子任务 #${i + 1}`,
    status: 'completed',
    createdAt: `2026-12-07T08:0${i}:00.000Z`,
    finishedAt: `2026-12-07T08:0${i}:30.000Z`,
  }));
  const wbHtml = delegationWorkbenchHtml({
    tab: {
      kind: 'delegation',
      id: 'delegation:d_cur',
      delegationId: 'd_cur',
      childWorkItemId: 'wi-c-cur',
      childStageId: 'st-c-cur',
      parentWorkItemId: 'wi-p1',
      title: '当前子任务',
      targetAgentId: 'codex',
      targetEngine: 'codex',
      mode: 'readonly',
      delegation: makeDelegation({ id: 'd_cur', continuedFromRun: 2, status: 'completed' }),
      item: undefined,
      loading: false,
    },
    agents: AGENTS,
    roundsHtml: '',
    renderApprovalCard: () => '',
    outlineOpen: true,
    siblingDelegations: manySiblings,
  });
  assert.match(wbHtml, /第 2 次复检/);
  assert.match(wbHtml, /data-dlg-open="d_sib_7"/);
  assert.doesNotMatch(wbHtml, /data-dlg-open="d_sib_1"/);

  // 8. cockpitNotificationCandidate picks latest rate_limited delegation on blockedReason='rate_limited' and separates repeat --continue breach keys
  const oldFailed = makeDelegation({
    id: 'd_old_fail',
    parentRoundNumber: 2,
    status: 'failed',
    createdAt: '2026-12-07T08:00:00.000Z',
    finishedAt: '2026-12-07T08:01:00.000Z',
  });
  const newRateLimited = makeDelegation({
    id: 'd_new_429',
    parentRoundNumber: 8,
    status: 'rate_limited',
    createdAt: '2026-12-07T09:00:00.000Z',
    startedAt: '2026-12-07T09:00:05.000Z',
  });
  const makeItemForNotify = (delegations, blockedReason) => ({
    workItem: { id: 'wi-p1', projectId: 'p1', template: 'session', title: 't', goal: 'g', createdAt: '2026-12-07T08:00:00.000Z', updatedAt: '2026-12-07T09:00:00.000Z' },
    stage: { id: 'st-p1', workItemId: 'wi-p1', stage: 'develop', agentId: 'agy', status: 'claimed', attempts: 1 },
    session: {
      state: 'waiting',
      rounds: [],
      pendingInputs: [],
      approvals: [],
      collaboration: {
        policy: { enabled: true, maxDelegationsPerChain: 6, maxParallelReadonly: 3 },
        activeChainId: 'ch_1',
        activeChainUsed: 2,
        activeChainLimit: 6,
        ...(blockedReason ? { blockedReason, blockedDetail: '429' } : {}),
        delegations,
        pendingApprovals: [],
      },
    },
  });
  const rateLimitedCand = cockpitNotificationCandidate(makeItemForNotify([oldFailed, newRateLimited], 'rate_limited'));
  assert.equal(rateLimitedCand?.delegationId, 'd_new_429', 'rate_limited notification must open latest rate_limited delegation, not old failed one');

  const breachRun0 = makeDelegation({
    id: 'd_breach_1',
    status: 'completed',
    continuedFromRun: 0,
    deliveredToParent: false,
    readonlyBreachFiles: ['a.ts'],
    finishedAt: '2026-12-07T08:05:00.000Z',
  });
  const breachRun1 = { ...breachRun0, continuedFromRun: 1, finishedAt: '2026-12-07T08:15:00.000Z' };
  const c0 = cockpitNotificationCandidate(makeItemForNotify([breachRun0]));
  const c1 = cockpitNotificationCandidate(makeItemForNotify([breachRun1]));
  assert.ok(c0?.key && c1?.key && c0.key !== c1.key, 'repeat readonly breach after --continue must produce distinct notification key');
});

test('CD2-02: minimal UI convergence - 4-state pill, turn|session scope switch, one-click clear turn override, and suppressed missed-review noise for turn scope', () => {
  const testAgents = [
    { id: 'agy', name: 'Antigravity', engine: 'agy', permissionMode: 'auto', defaultModel: 'gemini-3-pro', models: [{ value: 'gemini-3-pro', label: 'Gemini 3 Pro', source: 'catalog' }] },
    { id: 'codex', name: 'Codex', engine: 'codex', permissionMode: 'auto', defaultModel: 'gpt-5.3-codex', models: [{ value: 'gpt-5.3-codex', label: 'gpt-5.3-codex', source: 'catalog', supportedEfforts: ['high', 'xhigh'] }] },
    { id: 'claude', name: 'Claude', engine: 'claude-code', permissionMode: 'auto', defaultModel: 'claude-opus-4-6', models: [{ value: 'claude-opus-4-6', label: 'claude-opus-4-6', source: 'catalog', supportedEfforts: ['high', 'max'] }] },
  ];
  const autoHtml = collaborationComposerControlHtml({
    scope: 'session',
    policy: { enabled: true, strategy: 'auto', maxDelegationsPerChain: 6 },
    agents: testAgents,
    parentAgentId: 'agy',
    popoverOpen: true,
    envReady: true,
  });
  assert.match(autoHtml, />自主协作</);
  assert.match(autoHtml, /data-collab-scope-bar[^>]*hidden/);
  assert.match(autoHtml, /data-collab-clear-turn="session"[^>]*hidden/);

  const turnHtml = collaborationComposerControlHtml({
    scope: 'session',
    policy: {
      enabled: true,
      strategy: 'verify',
      strategyScope: 'turn',
      returnAfterTurn: { enabled: false, strategy: 'auto' },
      reviewers: [{ agentId: 'codex', model: 'gpt-5.3-codex', effort: 'high' }],
      maxDelegationsPerChain: 6,
    },
    agents: testAgents,
    parentAgentId: 'agy',
    popoverOpen: true,
    envReady: true,
  });
  assert.match(turnHtml, /本轮校验 ·/);
  assert.doesNotMatch(turnHtml, /data-collab-scope-bar[^>]*hidden/);
  assert.doesNotMatch(turnHtml, /data-collab-clear-turn="session"[^>]*hidden/);
  assert.match(turnHtml, /仅对本轮生效，校验闭环完成后自动关闭协作/);

  const sessionHtml = collaborationComposerControlHtml({
    scope: 'session',
    policy: {
      enabled: true,
      strategy: 'dual_review',
      strategyScope: 'session',
      reviewers: [
        { agentId: 'codex', model: 'gpt-5.3-codex', effort: 'xhigh' },
        { agentId: 'claude', model: 'claude-opus-4-6', effort: 'high' },
      ],
      maxDelegationsPerChain: 6,
    },
    agents: testAgents,
    parentAgentId: 'agy',
    popoverOpen: true,
    envReady: true,
  });
  assert.match(sessionHtml, /持续双核 · Codex \+ Claude/);
  assert.match(sessionHtml, /data-collab-clear-turn="session"[^>]*hidden/);
  assert.match(sessionHtml, /后续每轮实质改动都会触发/);

  // 主对话流纯净降噪：strategyScope === 'turn' 时绝不弹漏检告警条；仅 session 锁定时才克制提示
  const turnMissedHtml = roundCollaborationStepperHtml({
    round: {
      number: 2,
      state: 'review',
      inputs: [{ seq: 1, text: '修个小问题', at: '2026-12-08T10:05:00.000Z', delivered: true }],
      steps: [],
      conclusion: '已修复完毕。',
    },
    delegations: [],
    collab: {
      policy: {
        enabled: true,
        strategy: 'verify',
        strategyScope: 'turn',
        strategyActivatedAt: '2026-12-08T10:00:00.000Z',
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
    agents: testAgents,
    parentAgentId: 'agy',
    parentAgentName: 'Antigravity',
    isLatestRound: true,
    isCallbackRound: false,
  });
  assert.equal(turnMissedHtml, '');
});

test('AC-08: settings drill down returns to the actual entry, previews the fallback and edits the same policy in the workbench', async t => {
  const { dom, root, calls, flush, collab } = await mountDelegationApp(t, true);
  const el = selector => root.querySelector(selector);
  const click = async selector => { assert.ok(el(selector), selector); el(selector).click(); await flush(); };
  const esc = () => root.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  await click('[data-cv-open="root"]');
  const codex = '[data-cv-agent="codex"]';
  assert.match(el(codex).textContent, /model-a · high.*工作号 · 官方/s);
  await click(codex);
  await click('[data-cv-edit="prefer"][value="second"]');
  esc();
  assert.ok(el('[data-cv-settings="root"]'), 'direct entry should skip the agents list on return');
  assert.equal(dom.window.document.activeElement, el(codex));
  assert.match(el(codex).textContent, /备用号/);
  await click('[data-cv-page="agents"]'); await click(codex); esc();
  assert.ok(el('[data-cv-settings="agents"]'));
  esc(); await click('[data-cv-page="relay"]');
  await click('[data-cv-edit="sim"]');
  assert.match(el('.cv-sim [role="status"]').textContent, /换 Agent.*Claude/);
  await click('[data-cv-edit="relayLimit"][value="2"]');
  assert.match(el('.cv-sim [role="status"]').textContent, /没有可用组合/);
  assert.ok(el('.cv-table tbody tr:last-child td.cv-hit'), 'exhausted simulation should highlight landing cell in 仍未成功 row');
  await click('[data-cv-page="all"]');
  assert.equal(el('.cv-popover'), null);
  assert.ok(el('.cv-sheet [data-cv-edit="relayLimit"][value="2"][aria-pressed="true"]'));
  await click('.cv-sheet [data-cv-edit="process"]');
  await click('[data-cv-open="root"]');
  assert.equal(el('[data-cv-open="review"]'), null, 'unified composer must only expose a single 自主协作 button');
  assert.equal(el('.cv-sheet:not([hidden])')?.closest('[data-session-delegation]:not([hidden])') ?? null, null);
  await click('.cv-popover [data-cv-page="review"]');
  await click('.cv-popover [data-cv-edit="strategy"][value="dual_review"]');
  assert.equal(collab.policy.processEnabled, false);
  assert.deepEqual(collab.policy.reviewers.map(r => r.agentId), ['codex', 'claude']);
  assert.equal(collab.policy.strategyScope, 'turn');
  esc(); assert.ok(el('[data-cv-settings="root"]'), 'Esc from review page returns to root');
  esc(); assert.equal(dom.window.document.activeElement, el('[data-cv-open="root"]'));
  assert.deepEqual(calls.filter(c => c.method === 'PATCH').map(c => c.body.revision), [1,2,3,4]);
});

test('AC-06/07: inspector keeps two attempts, drafts, ownership and versioned controls separate from the parent', async t => {
  const { dom, root, calls, flush, d1 } = await mountDelegationApp(t, true);
  const el = selector => root.querySelector(selector);
  const click = async selector => { assert.ok(el(selector), selector); el(selector).click(); await flush(); };
  const esc = async () => { root.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); await flush(); };
  const inspect = '[data-dlg-card="d_dom_1"] .dlg-inspect-btn';
  const draft = text => {
    const box = el('[data-wb-dlg-input]');
    box.value = text;
    box.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
  };
  const main = el('[data-session-compose] textarea');
  main.value = '主会话未发草稿';
  main.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
  await click(inspect);
  assert.ok(el('[data-dlg-card="d_dom_1"].is-selected'));
  assert.equal(el('[data-wb-dlg-scroll]').dataset.scrollPage, 'history');
  assert.equal(el('[data-wb-dlg-scroll]').scrollTop, 0, 'opening V3 history page must keep top summary in view');
  assert.match(el('.cv-story').textContent, /403 · 渠道拒绝客户端/);
  assert.equal(root.querySelectorAll('.cv-story li').length, 2);
  await click('[data-cv-tab="basis"]');
  assert.equal(el('[data-wb-dlg-scroll]').dataset.scrollPage, 'basis');
  assert.match(el('.cv-story').textContent, /检查错误归因/);
  await click('[data-cv-tab="conversation"]');
  assert.equal(el('[data-wb-dlg-scroll]').dataset.scrollPage, 'conversation');
  draft('追加对照样例');
  await click('.wb-dlg-send');
  const send = calls.find(c => c.path.endsWith('st-c1/input'));
  assert.deepEqual(send.body, { body: '追加对照样例', delegation: { revision: 3, runNo: 1, attemptNo: 2 } });
  assert.ok(d1.task.supplements[0].id);
  assert.equal(d1.task.owner, 'agent');
  draft('暂存子任务草稿');
  await click('.cv-tools [data-cv-command="takeover"]');
  assert.equal(d1.task.owner, 'user');
  await esc();
  assert.equal(dom.window.document.activeElement, el(inspect));
  assert.equal(main.value, '主会话未发草稿');
  await click(inspect);
  assert.equal(el('[data-wb-dlg-input]').value, '暂存子任务草稿');
  assert.match(el('.wb-dlg-head').textContent, /由你接管/);
  await click('[data-cv-tools]');
  assert.ok(el('[data-cv-replace]'));
  await esc();
  assert.ok(el('[data-cv-tools][aria-expanded="false"]'));
  assert.equal(dom.window.document.activeElement, el('[data-cv-tools]'));
  await click('.cv-tools [data-cv-command="handback"]');
  await click('[data-cv-tools]');
  await click('[data-cv-command="stop-relay"]');
  assert.equal(d1.task.relayStopped, true);
  assert.equal(d1.status, 'running');
  await click('[data-cv-tools]');
  const route = el('[data-cv-replace]');
  route.value = 'other';
  route.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
  assert.match(el('.cv-intervene p').textContent, /Claude.*model-b.*L1/);
  const actions = () => calls.filter(c => c.path.endsWith('d_dom_1/control')).map(c => c.body);
  assert.deepEqual(actions().map(a => a.action), ['takeover', 'handback', 'stop-relay']);
  await click('[data-cv-command="reassign"]');
  assert.equal(actions().at(-1).routeId, 'other');
  assert.deepEqual(actions().map(a => a.revision), [4,5,6,7]);
  assert.equal(new Set(actions().map(a => a.requestId)).size, 4);
});

test('AC-06/07/08: V3 needs-me promotion, overview status, notifications, cancelled review inline action, and takeover reply input', () => {
  const route = { id: 'r1', agentId: 'codex', name: 'Codex', engine: 'codex', tier: 1, model: 'gpt-5', accountLabel: '工作号', routeLabel: '官方', channel: 'native' };
  const heldTask = makeDelegation({
    id: 'd_held',
    status: 'failed',
    deliveredToParent: false,
    task: { revision: 2, runNo: 1, attemptNo: 1, recoveries: 0, policyRevision: 1, owner: 'agent', origin: 'user', intent: '验证', expected: '复核', locks: { agentId: 'codex' }, route, minProtection: 1, startedCount: 1, hold: '点名对象无可用渠道，请确认是否改派 Claude' },
  });
  const takenOverDone = makeDelegation({
    id: 'd_user_done',
    status: 'completed',
    deliveredToParent: false,
    conclusion: '已核对完成',
    execution: { stageAttempt: 1, inputSeq: 1, requestedModel: 'gpt-5', reportedModel: 'gpt-5' },
    readonlyVerification: 'clean',
    task: { revision: 3, runNo: 1, attemptNo: 1, recoveries: 0, policyRevision: 1, owner: 'user', origin: 'auto', intent: '验证', expected: '复核', locks: {}, route, minProtection: 1, startedCount: 1 },
  });
  const cancelledReview = makeDelegation({
    id: 'd_cancel_rev',
    status: 'cancelled',
    deliveredToParent: true,
    task: { revision: 2, runNo: 1, attemptNo: 1, recoveries: 0, policyRevision: 1, owner: 'agent', origin: 'review', intent: '验证', expected: '复核', locks: { agentId: 'codex' }, slot: 0, route, minProtection: 1, startedCount: 1 },
  });

  const heldCollab = { policy: { enabled: true, version: 3, maxDelegationsPerChain: 6, maxParallelReadonly: 3, maxDepth: 1, longRunRemindMinutes: 30 }, activeChainUsed: 1, activeChainLimit: 6, waitingForDelegations: false, autoResumePaused: false, delegations: [heldTask] };
  assert.equal(collaborationNeedsMe(heldCollab), true);
  const heldOverview = sessionOverviewAnchorHtml({ collab: heldCollab, agents: AGENTS, open: true });
  assert.match(heldOverview, /等你处理/);
  assert.match(heldOverview, /等你确认/);
  const heldPill = sessionCollabHeaderPillHtml({ collab: heldCollab, agents: AGENTS, sessionRunning: false, timelineOpen: false });
  assert.match(heldPill, /协作等你处理/);

  const makeItem = (collab) => ({
    workItem: { id: 'wi-v3', projectId: 'p1', template: 'session', title: 't', goal: 'g', createdAt: '2026-12-14T08:00:00.000Z', updatedAt: '2026-12-14T08:01:00.000Z' },
    stage: { id: 'st-v3', workItemId: 'wi-v3', stage: 'develop', agentId: 'agy', status: 'claimed', attempts: 1 },
    session: { state: 'waiting', rounds: [], pendingInputs: [], approvals: [], collaboration: collab },
  });
  assert.equal(sessionLabel(makeItem(heldCollab)), '子任务等你确认');
  const heldNote = cockpitNotificationCandidate(makeItem(heldCollab));
  assert.equal(heldNote?.kind, 'delegation_attention');
  assert.equal(heldNote?.delegationId, 'd_held');
  assert.match(heldNote?.body ?? '', /点名对象无可用渠道/);

  // User-taken-over completed task promotes to needs-me, shows 由你接管, and keeps child follow-up form open
  const takenCollab = { ...heldCollab, delegations: [takenOverDone] };
  assert.equal(collaborationNeedsMe(takenCollab), true);
  assert.equal(sessionLabel(makeItem(takenCollab)), '子任务由你接管');
  assert.match(sessionOverviewAnchorHtml({ collab: takenCollab, agents: AGENTS, open: true }), /由你接管/);
  const takenInspector = delegationWorkbenchHtml({
    tab: { delegationId: takenOverDone.id, delegation: takenOverDone, mode: 'readonly', title: takenOverDone.title, targetAgentId: 'codex', targetEngine: 'codex', childStageId: 'st-c1', item: { workItem: { archivedAt: undefined }, stage: { id: 'st-c1', attempts: 1 }, session: { rounds: [], approvals: [] } } },
    agents: AGENTS, roundsHtml: '<article>完成</article>', renderApprovalCard: () => '',
    inspector: { policy: { enabled: true, version: 3 }, routes: [route] },
  });
  assert.match(takenInspector, /data-wb-dlg-compose/, 'taken-over completed task must allow follow-up input before return');

  // Cancelled required review keeps inline intervention entry so user can explicitly waive
  const cancelledFeed = delegationFeedCardsHtml([cancelledReview], AGENTS);
  assert.match(cancelledFeed, /data-cv-intervene/);

  // Preconfirmation notification avoids raw tool name & stop_unconfirmed gets dedicated title
  const preconfirmCollab = {
    ...heldCollab,
    pendingApprovals: [{ delegationId: 'd_pre', childStageId: 'st-c2', childWorkItemId: 'wi-c2', targetAgentId: 'codex', targetEngine: 'codex', title: '只读核对', approvalId: 'write_start:d_pre', tool: 'delegation_start', detail: '核对边界', kind: 'delegation_start', createdAt: '2026-12-14T08:01:00.000Z' }],
  };
  const preNote = cockpitNotificationCandidate(makeItem(preconfirmCollab));
  assert.match(preNote?.title ?? '', /等你确认/);
  assert.doesNotMatch(preNote?.body ?? '', /delegation_start/);

  const stopCollab = { ...heldCollab, delegations: [], blockedReason: 'stop_unconfirmed', blockedDetail: '进程尚未确认退出' };
  const stopNote = cockpitNotificationCandidate(makeItem(stopCollab));
  assert.match(stopNote?.title ?? '', /停止未确认/);
});

test('AC-08: CollaborationPanel renders cannotPinModel label on routes that cannot force a model', async () => {
  const { CollaborationPanel } = await import('../desktop/src/ui/collaboration-settings.ts');
  const panel = new CollaborationPanel('session', 'st-1');
  panel.routes = [
    { id: 'r-no-pin', agentId: 'custom', name: 'Custom', engine: 'custom:cli', tier: 3, model: 'default', accountLabel: '本机默认', routeLabel: '本机配置', channel: 'native', cannotPinModel: true },
  ];
  const rootHtml = panel.html({ enabled: true, version: 3, processEnabled: true }, []);
  assert.match(rootHtml, /无法指定模型/);
  panel.openAgent('custom');
  const agentHtml = panel.html({ enabled: true, version: 3, processEnabled: true }, []);
  assert.match(agentHtml, /无法指定模型/);
});

test('Spec §3.2: collaboration inspector & timeline display per-attempt usage, per-run recovery ratios, chain launches and unknown usage without synthesizing 0', () => {
  const r1 = { id: 'codex|relay', agentId: 'codex', name: 'Codex', engine: 'codex', tier: 1, model: 'gpt-5', accountLabel: '中转号', routeLabel: '中转渠道', channel: 'relay' };
  const r2 = { id: 'codex|official', agentId: 'codex', name: 'Codex', engine: 'codex', tier: 1, model: 'gpt-5', accountLabel: '官方号', routeLabel: '官方渠道', channel: 'official' };
  const attempt1 = {
    id: 'd_spec32', chainId: 'ch_spec32', childWorkItemId: 'wi-c1', childStageId: 'st-c1',
    status: 'failed', instruction: '检查边界', faultKind: 'client_not_allowed', error: '403',
    execution: { stageAttempt: 1, inputSeq: 1, requestedModel: 'gpt-5', accountLabel: '中转号', routeLabel: '中转渠道', inputTokens: 1200, outputTokens: 80, durationMs: 2400 },
    task: { revision: 1, runNo: 1, attemptNo: 1, recoveries: 0, policyRevision: 1, owner: 'agent', origin: 'auto', intent: '验证', expected: '核对边界', locks: {}, route: r1, minProtection: 1, startedCount: 1, stopped: true },
  };
  const attempt2 = {
    id: 'd_spec32', chainId: 'ch_spec32', childWorkItemId: 'wi-c2', childStageId: 'st-c2',
    status: 'completed', instruction: '检查边界', conclusion: '发现一处边界',
    execution: { stageAttempt: 1, inputSeq: 1, requestedModel: 'gpt-5', reportedModel: 'gpt-5', accountLabel: '官方号', routeLabel: '官方渠道', inputTokens: 2400, outputTokens: 320, durationMs: 3600 },
    task: { revision: 2, runNo: 1, attemptNo: 2, recoveries: 1, policyRevision: 1, owner: 'agent', origin: 'auto', intent: '验证', expected: '核对边界', locks: {}, route: r2, minProtection: 1, startedCount: 2 },
  };
  const currentRun2 = makeDelegation({
    id: 'd_spec32', chainId: 'ch_spec32', status: 'completed', deliveredToParent: true, conclusion: '复检通过',
    execution: { stageAttempt: 1, inputSeq: 2, requestedModel: 'gpt-5', reportedModel: 'gpt-5', accountLabel: '官方号', routeLabel: '官方渠道' },
    task: { revision: 3, runNo: 2, attemptNo: 1, recoveries: 0, policyRevision: 1, owner: 'agent', origin: 'auto', intent: '验证', expected: '核对边界', locks: {}, route: r2, minProtection: 1, startedCount: 3 },
  });
  const chainSummary = {
    chainId: 'ch_spec32', used: 2, limit: 6, startedCount: 3,
    usage: { inputTokens: 3600, outputTokens: 400, measuredAttempts: 2, unknownAttempts: 1 },
  };

  const html = delegationWorkbenchHtml({
    tab: {
      delegationId: currentRun2.id, delegation: currentRun2, attempts: [attempt1, attempt2, currentRun2], controls: [], chainSummary,
      mode: 'readonly', title: currentRun2.title, targetAgentId: 'codex', targetEngine: 'codex', childStageId: 'st-c2',
      item: { workItem: { archivedAt: undefined }, stage: { id: 'st-c2', attempts: 1 }, session: { rounds: [], approvals: [] } },
    },
    agents: AGENTS, roundsHtml: '', renderApprovalCard: () => '',
    inspector: { policy: { enabled: true, version: 3, maxRecoveries: 2 }, routes: [r1, r2], chainSummary },
  });
  assert.match(html, /委派 2 \/ 6 · 首次自动恢复 1 \/ 2 · 复检自动恢复 0 \/ 2 · 全链共启动 3 次/);
  assert.match(html, /全链用量 输入 3\.6k · 输出 400 tokens（另有 1 次未知）/);
  assert.match(html, /用量 输入 1\.2k · 输出 80 tokens · 耗时 2s/);
  assert.match(html, /用量 输入 2\.4k · 输出 320 tokens · 耗时 4s/);
  assert.match(html, /用量 未知/);
  assert.doesNotMatch(html, /输入 0\b|输出 0\b|\b0 tokens/);

  // Timeline workbench header also displays chain launches & usage
  const timeline = collaborationTimelineWorkbenchHtml({
    collab: {
      policy: { enabled: true, version: 3, strategy: 'auto', maxDelegationsPerChain: 6, maxParallelReadonly: 3, maxDepth: 1, longRunRemindMinutes: 30 },
      activeChainId: 'ch_spec32', activeChainUsed: 2, activeChainLimit: 6, activeChainSummary: chainSummary,
      waitingForDelegations: false, autoResumePaused: false, delegations: [currentRun2],
    },
    agents: AGENTS, parentRoundsCount: 2,
  });
  assert.match(timeline, /全链共启动 3 次 · 全链用量 输入 3\.6k · 输出 400 tokens（另有 1 次未知）/);

  // All-unknown usage displays 未知 (never 0) and denied/unstarted displays 未启动（不计执行）
  const deniedTask = makeDelegation({
    id: 'd_denied', chainId: 'ch_denied', status: 'cancelled', startApprovalStatus: 'denied',
    task: { revision: 2, runNo: 1, attemptNo: 1, recoveries: 0, policyRevision: 1, owner: 'agent', origin: 'auto', intent: '验证', expected: '核对', locks: {}, route: r1, minProtection: 1, startedCount: 0 },
  });
  const deniedHtml = delegationWorkbenchHtml({
    tab: {
      delegationId: deniedTask.id, delegation: deniedTask, attempts: [deniedTask], controls: [],
      chainSummary: { chainId: 'ch_denied', used: 1, limit: 6, startedCount: 0, usage: { measuredAttempts: 0, unknownAttempts: 0 } },
      mode: 'readonly', title: deniedTask.title, targetAgentId: 'codex', targetEngine: 'codex', childStageId: 'st-d1',
      item: { workItem: { archivedAt: undefined }, stage: { id: 'st-d1', attempts: 1 }, session: { rounds: [], approvals: [] } },
    },
    agents: AGENTS, roundsHtml: '', renderApprovalCard: () => '',
    inspector: { policy: { enabled: true, version: 3, maxRecoveries: 2 }, routes: [r1] },
  });
  assert.match(deniedHtml, /全链共启动 0 次/);
  assert.match(deniedHtml, /全链用量 尚未启动/);
  assert.match(deniedHtml, /未启动（不计执行）/);

  const unknownOnlyHtml = delegationWorkbenchHtml({
    tab: {
      delegationId: currentRun2.id, delegation: currentRun2, attempts: [currentRun2], controls: [],
      chainSummary: { chainId: 'ch_spec32', used: 1, limit: 6, startedCount: 2, usage: { measuredAttempts: 0, unknownAttempts: 2 } },
      mode: 'readonly', title: currentRun2.title, targetAgentId: 'codex', targetEngine: 'codex', childStageId: 'st-c2',
      item: { workItem: { archivedAt: undefined }, stage: { id: 'st-c2', attempts: 1 }, session: { rounds: [], approvals: [] } },
    },
    agents: AGENTS, roundsHtml: '', renderApprovalCard: () => '',
    inspector: { policy: { enabled: true, version: 3, maxRecoveries: 2 }, routes: [r2] },
  });
  assert.match(unknownOnlyHtml, /全链用量 未知/);
  assert.doesNotMatch(unknownOnlyHtml, /0 tokens/);
});

test('Scheme A inline accordion caliper: groups models, orders efforts canonically, updates policy/review/reassign cleanly', async t => {
  const mkClaude = (model, effort, defaultEffort = false) => ({
    id: `claude|${model}|${effort ?? ''}`,
    agentId: 'claude',
    name: 'Claude',
    engine: 'claude-code',
    tier: 1,
    model,
    ...(effort ? { effort } : {}),
    ...(defaultEffort ? { defaultEffort: true } : {}),
    accountId: 'acc-vm2api',
    accountLabel: '本机默认',
    channel: 'relay:vm2api',
    routeLabel: '中转 · vm2api',
  });
  const mkCodex = (effort, defaultEffort = false) => ({
    id: `codex|gpt-5|${effort}`,
    agentId: 'codex',
    name: 'Codex',
    engine: 'codex',
    tier: 1,
    model: 'gpt-5',
    effort,
    ...(defaultEffort ? { defaultEffort: true } : {}),
    accountId: 'acc-codex',
    accountLabel: '工作号',
    channel: 'native',
    routeLabel: '官方渠道',
  });
  const multiRoutes = [
    ...['low', 'medium', 'high', 'xhigh', 'max'].map(e => mkClaude('vm2api/claude-fable-5-2[1m]', e, e === 'high')),
    ...['low', 'medium', 'high', 'xhigh'].map(e => mkClaude('vm2api/claude-haiku-5-5[1m]', e, e === 'high')),
    mkClaude('claude-3-5-haiku', undefined, false),
    ...['low', 'medium', 'high', 'xhigh'].map(e => mkCodex(e, e === 'high')),
  ];

  const { dom, root, calls, flush, collab } = await mountDelegationApp(t, true, multiRoutes);
  const el = selector => root.querySelector(selector);
  const els = selector => [...root.querySelectorAll(selector)];
  const click = async selector => { assert.ok(el(selector), selector); el(selector).click(); await flush(); };

  // 1) Open 自主协作 -> drill into < Claude
  await click('[data-cv-open="root"]');
  await click('[data-cv-agent="claude"]');
  const groupRows = els('[data-cv-group-row]');
  assert.equal(groupRows.length, 3, 'multi-effort models must collapse into 1 row per (account, model)');

  // First multi-effort model (fable) auto-expands inline caliper with canonical order low -> max
  const fableCaliper = el('[data-cv-caliper="effort"]');
  assert.ok(fableCaliper, 'default multi-effort model should auto-expand caliper on agent page');
  assert.equal(fableCaliper.getAttribute('aria-valuetext'), 'high');
  assert.deepEqual(
    els('[data-cv-drawer] [data-cv-caliper-label]').map(b => b.textContent),
    ['low', 'medium', 'high', 'xhigh', 'max'],
  );

  // 2) Click 'medium' stop -> narrows fable to medium while keeping haiku & fixed intact
  await click('[data-cv-drawer] [data-cv-edit="effort"][value="claude|vm2api/claude-fable-5-2[1m]|medium"]');
  assert.equal(el('[data-cv-caliper="effort"]').getAttribute('aria-valuetext'), 'medium');
  const fableAllowed = collab.policy.allowedRoutes.claude.filter(id => id.includes('claude-fable'));
  assert.deepEqual(fableAllowed, ['claude|vm2api/claude-fable-5-2[1m]|medium']);
  assert.equal(collab.policy.allowedRoutes.claude.filter(id => id.includes('claude-haiku')).length, 4);

  // 3) Click haiku row -> accordion collapses fable (showing 'medium' readout) and expands haiku
  const fableKey = groupRows[0].dataset.cvGroupRow;
  const haikuKey = groupRows[1].dataset.cvGroupRow;
  await click(`[data-cv-group-row="${haikuKey}"] .cv-row-main`);
  assert.equal(els('[data-cv-drawer]').length, 1, 'accordion must keep at most one drawer open');
  assert.equal(el(`[data-cv-group-row="${fableKey}"]`)?.classList.contains('is-expanded'), false);
  assert.equal(el(`[data-cv-group-row="${fableKey}"] .cv-effort-readout`)?.textContent, 'medium');
  assert.deepEqual(
    els('[data-cv-drawer] [data-cv-caliper-label]').map(b => b.textContent),
    ['low', 'medium', 'high', 'xhigh'],
  );

  // 4) Keyboard ArrowRight on caliper advances haiku high -> xhigh and preserves focus
  const haikuTrack = el('[data-cv-caliper="effort"]');
  haikuTrack.focus();
  haikuTrack.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
  await flush();
  assert.equal(el('[data-cv-caliper="effort"]').getAttribute('aria-valuetext'), 'xhigh');
  assert.equal(dom.window.document.activeElement, el('[data-cv-caliper="effort"]'));

  // 5) Prefer haiku, then change haiku effort -> preferredRoutes stays synced
  await click('[data-cv-drawer] [data-cv-edit="prefer"]');
  assert.equal(collab.policy.preferredRoutes.claude, 'claude|vm2api/claude-haiku-5-5[1m]|xhigh');
  await click('[data-cv-drawer] [data-cv-edit="effort"][value="claude|vm2api/claude-haiku-5-5[1m]|low"]');
  assert.equal(collab.policy.preferredRoutes.claude, 'claude|vm2api/claude-haiku-5-5[1m]|low');

  // 6) Uncheck haiku removes all haiku routes & collapses drawer; re-check restores remembered 'low' & re-expands
  const haikuCb = el(`[data-cv-group-row="${haikuKey}"] input[data-cv-edit="route"]`);
  haikuCb.checked = false;
  haikuCb.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
  await flush();
  assert.equal(collab.policy.allowedRoutes.claude.some(id => id.includes('claude-haiku')), false);
  assert.equal(el('[data-cv-drawer]'), null);

  const haikuCbAgain = el(`[data-cv-group-row="${haikuKey}"] input[data-cv-edit="route"]`);
  haikuCbAgain.checked = true;
  haikuCbAgain.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
  await flush();
  assert.deepEqual(
    collab.policy.allowedRoutes.claude.filter(id => id.includes('claude-haiku')),
    ['claude|vm2api/claude-haiku-5-5[1m]|low'],
  );
  assert.equal(el('[data-cv-caliper="effort"]')?.getAttribute('aria-valuetext'), 'low');

  // 7) 全部设置 sheet counts model groups (3 可用 for Claude) and starts collapsed
  await click('[data-cv-page="all"]');
  assert.match(el('.cv-sheet').textContent, /3 可用 · L1/);
  assert.equal(el('.cv-sheet [data-cv-drawer]'), null, 'all-settings sheet drawers should start collapsed');

  // 8) 复核偏好（从统一自主协作弹层进入）<select> deduplicates multi-effort models and shows caliper below for Codex (4 efforts allowed)
  await click('[data-cv-open="root"]');
  await click('.cv-popover [data-cv-page="review"]');
  await click('.cv-popover [data-cv-edit="strategy"][value="verify"]');
  const reviewSelect = el('.cv-popover select[data-cv-edit="review0"]');
  assert.ok(reviewSelect);
  // Options: @claude, @codex, + 4 grouped models (claude fable, claude haiku, claude fixed, codex gpt-5) = 6
  const codexOpts = [...reviewSelect.options].filter(o => o.textContent.includes('gpt-5'));
  assert.equal(codexOpts.length, 1, 'review <select> must deduplicate multi-effort models to 1 option');
  reviewSelect.value = codexOpts[0].value;
  reviewSelect.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
  await flush();
  const reviewCaliper = el('.cv-popover [data-cv-caliper="reviewEffort0"]');
  assert.ok(reviewCaliper, 'selecting a multi-effort reviewer model must reveal inline effort caliper');
  assert.deepEqual(
    els('.cv-popover [data-cv-caliper-label]').map(b => b.textContent),
    ['low', 'medium', 'high', 'xhigh'],
  );
  await click('.cv-popover [data-cv-edit="reviewEffort0"][value="codex|gpt-5|xhigh"]');
  assert.equal(collab.policy.reviewers[0].effort, 'xhigh');

  // 8b) Reviewer slot with focus metadata still matches its route and keeps caliper visible
  collab.policy.reviewers = [{ ...collab.policy.reviewers[0], focus: '边界校验' }];
  await click('[data-cv-open="root"]');
  await click('[data-cv-open="root"]');
  await click('.cv-popover [data-cv-page="review"]');
  assert.equal(el('.cv-popover [data-cv-caliper="reviewEffort0"]')?.getAttribute('aria-valuetext'), 'xhigh');

  // 9) 本次改派 in inspector groups candidates and adjusts effort via replace-effort caliper
  await click('[data-dlg-card="d_dom_1"] .dlg-inspect-btn');
  await click('[data-cv-tools]');
  const replaceSelect = el('[data-cv-replace]');
  assert.ok(replaceSelect);
  const replaceCodexOpts = [...replaceSelect.options].filter(o => o.textContent.includes('gpt-5'));
  assert.equal(replaceCodexOpts.length, 1, 'reassign <select> must deduplicate multi-effort models');
  replaceSelect.value = replaceCodexOpts[0].value;
  replaceSelect.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
  await flush();
  assert.ok(el('[data-cv-caliper="replace-effort"]'), 'reassign should render caliper for multi-effort candidate');
  await click('[data-cv-replace-effort][value="codex|gpt-5|xhigh"]');
  assert.match(el('.cv-intervene p').textContent, /gpt-5 · xhigh/);
  await click('[data-cv-command="reassign"]');
  const reassignCall = calls.filter(c => c.path.endsWith('d_dom_1/control')).at(-1);
  assert.equal(reassignCall?.body?.action, 'reassign');
  assert.equal(reassignCall?.body?.routeId, 'codex|gpt-5|xhigh');
});

test('Collaboration defaults: session edits auto-sync to global defaults for new sessions, while single-turn review and unchecked box stay local', async t => {
  const routes = [
    { id: 'claude|opus|max', agentId: 'claude', name: 'Claude', engine: 'claude-code', tier: 1, model: 'opus', effort: 'max', accountId: 'acc-1', accountLabel: '本机默认', channel: 'relay:vm2api', routeLabel: '中转 · vm2api' },
    { id: 'claude|sonnet|high', agentId: 'claude', name: 'Claude', engine: 'claude-code', tier: 1, model: 'sonnet', effort: 'high', defaultEffort: true, accountId: 'acc-1', accountLabel: '本机默认', channel: 'relay:vm2api', routeLabel: '中转 · vm2api' },
    { id: 'codex|gpt-6|max', agentId: 'codex', name: 'Codex', engine: 'codex', tier: 1, model: 'gpt-6', effort: 'max', defaultEffort: true, accountId: 'acc-2', accountLabel: '本机默认', channel: 'native', routeLabel: 'ChatGPT Plus' },
  ];
  const { dom, root, calls, flush } = await mountDelegationApp(t, true, routes);
  const el = selector => root.querySelector(selector);
  const click = async selector => { assert.ok(el(selector), selector); el(selector).click(); await flush(); };

  // 1) Open 自主协作 popover in existing session -> 同步为新会话默认 is checked by default
  await click('[data-cv-open="root"]');
  const defaultCb = el('input[data-cv-edit="defaults"]');
  assert.ok(defaultCb, 'defaults checkbox should render');
  assert.equal(defaultCb.checked, true, '同步为新会话默认 should be checked by default');

  // 2) Set Claude opus·max as 默认请求 -> automatically calls PUT /api/v1/collaboration/defaults
  await click('[data-cv-agent="claude"]');
  await click('[data-cv-group-row] [data-cv-edit="prefer"][value="claude|opus|max"]');
  const putCalls = () => calls.filter(c => c.path === '/api/v1/collaboration/defaults' && c.method === 'PUT');
  assert.equal(putCalls().length, 1, 'setting preferred route should sync global default automatically');
  assert.equal(putCalls()[0].body.preferredRoutes?.claude, 'claude|opus|max');
  assert.equal(putCalls()[0].body.processEnabled, true);

  // 3) Selecting single-turn 复核偏好（仅本轮） must NOT overwrite global default
  await click('.cv-popover [data-cv-page="back"]');
  await click('.cv-popover [data-cv-page="review"]');
  await click('.cv-popover [data-cv-edit="strategy"][value="verify"]');
  assert.equal(putCalls().length, 1, 'single-turn review must not overwrite global default');

  // 4) Unchecking 同步为新会话默认 makes subsequent edits session-only
  await click('.cv-popover [data-cv-page="back"]');
  const cbNow = el('input[data-cv-edit="defaults"]');
  cbNow.checked = false;
  cbNow.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
  await flush();
  await click('[data-cv-edit="process"]'); // toggle process off for this session only
  assert.equal(putCalls().length, 1, 'unchecked box must keep edits scoped to current session');

  // 5) Navigating to New Session inherits the saved global default (processEnabled: true + claude|opus|max)
  await click('[data-new-session]');
  const newAutoBtn = el('[data-new-collab-wrap] [data-cv-open="root"]');
  assert.equal(newAutoBtn?.getAttribute('aria-pressed'), 'true', 'new session should inherit processEnabled=true default');
  const savedLocal = JSON.parse(dom.window.localStorage.getItem('yanshi.cockpit.collaborationDefaults.v3') ?? '{}');
  assert.equal(savedLocal['http://127.0.0.1:7420:__global__']?.preferredRoutes?.claude, 'claude|opus|max');
  assert.equal(savedLocal.global, undefined, 'localStorage fallback must be scoped per core baseUrl');

  // 6) Unedited new session omits collaboration on POST /api/v1/work-items so core applies project->global cascade (P1-2)
  const editor = el('#cockpit-new-goal-editor');
  const mirror = el('#cockpit-new-goal');
  editor.textContent = '直接继承核心默认';
  mirror.value = '直接继承核心默认';
  el('form[data-session-new]').dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
  await flush();
  const postWi = calls.filter(c => c.path === '/api/v1/work-items' && c.method === 'POST').at(-1);
  assert.ok(postWi, 'should publish work item');
  assert.equal(postWi.body.collaboration, undefined, 'unedited new session should defer collaboration inheritance to core');
});

test('Collaboration defaults edge regressions: serialized PUTs, double-500 confirmed rollback, cross-project draft preservation, returnAfterTurn baseline, and V3->V2 DOM invalidation', async t => {
  const { defaultPolicySnapshot, newPolicy } = await import('../desktop/src/ui/collaboration-settings.ts');
  const persistentDefault = {
    version: 3, enabled: true, processEnabled: true,
    strategy: 'verify', strategyScope: 'session',
    reviewers: [{ agentId: 'codex', model: 'gpt-6', effort: 'max' }],
  };
  // R2-P1-3: newPolicy captures persistent review into returnAfterTurn when entering turn-scoped override
  const turnDraft = newPolicy(persistentDefault, {
    strategy: 'dual_review', strategyScope: 'turn',
    reviewers: [{ agentId: 'claude' }, { agentId: 'codex' }],
  });
  assert.equal(turnDraft.strategy, 'dual_review');
  assert.equal(turnDraft.strategyScope, 'turn');
  assert.equal(turnDraft.returnAfterTurn?.strategy, 'verify');
  assert.equal(turnDraft.returnAfterTurn?.strategyScope, 'session');
  assert.equal(turnDraft.returnAfterTurn?.reviewers?.[0]?.agentId, 'codex');

  // R2-P1-3: non-review edit after cancelling temporary review still preserves persistent default review
  const snap = defaultPolicySnapshot(
    { version: 3, enabled: false, processEnabled: false, strategy: 'auto' },
    persistentDefault,
    { preserveExistingReview: true },
  );
  assert.equal(snap.processEnabled, false);
  assert.equal(snap.strategy, 'verify');
  assert.equal(snap.strategyScope, 'session');
  assert.equal(snap.reviewers?.[0]?.agentId, 'codex');

  // R3-P1-3: project-level persistent review & returnAfterTurn must NOT pollute global review baseline on non-review edit
  const globalPeerDefault = {
    version: 3, enabled: true, processEnabled: true,
    strategy: 'verify', strategyScope: 'session',
    reviewers: [{ agentId: 'codex', model: 'gpt-6', effort: 'max' }],
  };
  const projectPrimaryTurnDraft = newPolicy(
    {
      version: 3, enabled: true, processEnabled: true,
      strategy: 'verify', strategyScope: 'session',
      reviewers: [{ agentId: 'claude', model: 'opus', effort: 'max' }],
    },
    { strategy: 'dual_review', strategyScope: 'turn', reviewers: [{ agentId: 'claude' }, { agentId: 'codex' }] },
  );
  const preservedGlobal = defaultPolicySnapshot(
    { ...projectPrimaryTurnDraft, processEnabled: false },
    globalPeerDefault,
    { preserveExistingReview: true },
  );
  assert.equal(preservedGlobal.processEnabled, false);
  assert.equal(preservedGlobal.strategy, 'verify');
  assert.equal(preservedGlobal.reviewers?.[0]?.agentId, 'codex', 'non-review edit in project A must keep global reviewer codex, not project A claude');

  const preservedGlobalAuto = defaultPolicySnapshot(
    { ...projectPrimaryTurnDraft, processEnabled: false },
    { version: 3, enabled: true, processEnabled: true, strategy: 'auto' },
    { preserveExistingReview: true },
  );
  assert.equal(preservedGlobalAuto.strategy, 'auto', 'non-review edit in project A must keep global auto when global has no persistent review');

  // R2/R3 real CockpitApp test: serialized PUTs, pending-PUT submit wait & abort on 500, stale /cockpit GET vs confirmed rollback,
  // double-500 confirmed rollback, cross-project draft preservation, cross-scope review baseline isolation, and V3->V2 downgrade
  const routes = [
    { id: 'claude|opus|max', agentId: 'claude', name: 'Claude', engine: 'claude-code', tier: 1, model: 'opus', effort: 'max', accountId: 'acc-1', accountLabel: '本机默认', channel: 'relay:vm2api', routeLabel: '中转 · vm2api' },
    { id: 'codex|gpt-6|max', agentId: 'codex', name: 'Codex', engine: 'codex', tier: 1, model: 'gpt-6', effort: 'max', defaultEffort: true, accountId: 'acc-2', accountLabel: '本机默认', channel: 'native', routeLabel: 'ChatGPT Plus' },
  ];
  const { dom, root, calls, flush, snapshot, app } = await mountDelegationApp(t, true, routes);
  snapshot.projects = [
    { id: 'p1', name: 'Demo A', workspaceDir: '/repo-a', pathExists: true, isGitRepo: true },
    { id: 'p2', name: 'Demo B', workspaceDir: '/repo-b', pathExists: true, isGitRepo: true },
  ];
  snapshot.agents = snapshot.agents.map(a => ({ ...a, projectIds: ['p1', 'p2'] }));
  snapshot.collaborationDefault = {
    version: 3, enabled: true, processEnabled: true, strategy: 'auto',
    maxDelegationsPerChain: 6, maxParallelReadonly: 3, maxDepth: 1, longRunRemindMinutes: 30,
  };
  await app.refresh();
  await flush();

  const el = selector => root.querySelector(selector);
  const click = async selector => { assert.ok(el(selector), selector); el(selector).click(); await flush(); };

  // 1) Serialized PUTs: second PUT waits until first finishes (strictly 1 in-flight at a time)
  let inFlightPuts = 0;
  let maxConcurrentPuts = 0;
  let putMode = 'serial';
  const serverSavedOrder = [];
  const putPayloads = [];
  const postEvents = [];
  const origFetch = globalThis.fetch;
  let releasePut;
  let holdNextPut = true;
  let holdCockpitGet = false;
  let releaseCockpitGet;
  let staleCockpitPayload = null;
  globalThis.fetch = async (url, init = {}) => {
    const u = new URL(String(url));
    const method = init.method ?? 'GET';
    if (u.pathname === '/api/v1/cockpit' && method === 'GET' && holdCockpitGet) {
      holdCockpitGet = false;
      const frozen = structuredClone(staleCockpitPayload ?? snapshot);
      await new Promise(resolve => { releaseCockpitGet = resolve; });
      return Response.json(frozen);
    }
    if (u.pathname === '/api/v1/collaboration/defaults' && method === 'PUT') {
      const body = JSON.parse(init.body);
      putPayloads.push(body);
      inFlightPuts++;
      maxConcurrentPuts = Math.max(maxConcurrentPuts, inFlightPuts);
      if (holdNextPut) {
        holdNextPut = false;
        await new Promise(resolve => { releasePut = resolve; });
      }
      if (putMode === 'fail500') {
        inFlightPuts--;
        return Response.json({ error: '数据库写入失败' }, { status: 500 });
      }
      serverSavedOrder.push(body.processEnabled);
      snapshot.collaborationDefault = { ...body, maxDepth: 1, strategy: body.strategy ?? 'auto', maxDelegationsPerChain: body.maxDelegationsPerChain ?? 6, maxParallelReadonly: body.maxParallelReadonly ?? 3, longRunRemindMinutes: body.longRunRemindMinutes ?? 30 };
      inFlightPuts--;
      return Response.json({ policy: snapshot.collaborationDefault, scope: 'global' });
    }
    if (u.pathname === '/api/v1/work-items' && method === 'POST') {
      postEvents.push({ at: serverSavedOrder.length, body: JSON.parse(init.body) });
    }
    return origFetch(url, init);
  };

  await click('[data-cv-open="root"]');
  // Toggle OFF (starts PUT #1 and holds), then immediately toggle ON (queued until PUT #1 finishes)
  el('[data-cv-edit="process"]').click();
  await flush();
  el('[data-cv-edit="process"]').click();
  await flush();
  assert.equal(maxConcurrentPuts, 1, 'default policy PUTs must be strictly serialized');
  releasePut?.();
  await flush();
  assert.deepEqual(serverSavedOrder, [false, true], 'serialized PUTs must reach core in exact user intent order');

  // 2) R3-P1-1: Pending PUT returns 500 while unedited Project B submits -> MUST wait, abort without POST, keep goal text, show error, and roll back to ON
  await click('[data-new-session]');
  app.selectNewProject('p1');
  await flush();
  putMode = 'fail500';
  holdNextPut = true;
  await click('[data-new-collab-wrap] [data-cv-open="root"]');
  el('[data-new-collab-wrap] [data-cv-edit="process"]').click(); // starts PUT(OFF) and holds
  await flush();
  await click('[data-new-collab-wrap] [data-cv-page="close"]');
  app.selectNewProject('p2');
  await flush();
  assert.equal(el('[data-new-collab-wrap] [data-cv-open="root"]')?.getAttribute('aria-pressed'), 'false', 'p2 optimistically displays OFF while PUT is in flight');
  const goalInput = el('#cockpit-new-goal-editor');
  const goalMirror = el('#cockpit-new-goal');
  assert.ok(goalInput && goalMirror, 'new goal editor should exist');
  goalInput.textContent = '不要在默认关闭失败时按旧授权开启协作';
  goalMirror.value = '不要在默认关闭失败时按旧授权开启协作';
  goalInput.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
  await flush();
  const submitCountBefore = postEvents.length;
  el('form[data-session-new]').dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
  await flush();
  assert.equal(postEvents.length, submitCountBefore, 'submit must wait while default PUT is still in flight');
  releasePut?.(); // PUT fails with 500
  await flush();
  await flush();
  assert.equal(postEvents.length, submitCountBefore, 'failed default PUT must abort publish instead of creating session with stale ON policy');
  assert.match(root.textContent ?? '', /默认协作策略未保存.*已中止创建/);
  assert.equal(el('#cockpit-new-goal-editor')?.textContent?.trim(), '不要在默认关闭失败时按旧授权开启协作', 'aborted submit must preserve user goal input');
  assert.equal(el('[data-new-collab-wrap] [data-cv-open="root"]')?.getAttribute('aria-pressed'), 'true', 'p2 must roll back to confirmed ON after 500');

  // 3) R3-P1-1 positive: Pending PUT succeeds (OFF) while Project B submits -> waits until PUT finishes, then sends POST with omitted collaboration
  app.newCollabPolicies.clear();
  app.selectNewProject('p1');
  await flush();
  assert.equal(snapshot.collaborationDefault.processEnabled, true, 'precondition: server default is ON');
  putMode = 'serial';
  holdNextPut = true;
  await click('[data-new-collab-wrap] [data-cv-open="root"]');
  el('[data-new-collab-wrap] [data-cv-edit="process"]').click(); // toggles ON -> OFF, starts PUT(OFF) and holds
  await flush();
  await click('[data-new-collab-wrap] [data-cv-page="close"]');
  app.selectNewProject('p2');
  await flush();
  const savedBeforeSubmit = serverSavedOrder.length;
  el('form[data-session-new]').dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
  await flush();
  assert.equal(postEvents.length, submitCountBefore, 'submit must still wait for in-flight PUT before sending POST');
  releasePut?.();
  await flush();
  await flush();
  assert.equal(snapshot.collaborationDefault.processEnabled, false, 'PUT(OFF) should persist OFF');
  assert.equal(postEvents.length, submitCountBefore + 1, 'submit proceeds after default PUT succeeds');
  assert.equal(postEvents[postEvents.length - 1].at, savedBeforeSubmit + 1, 'POST must run strictly after default PUT persisted');
  assert.equal(postEvents[postEvents.length - 1].body.collaboration, undefined, 'unedited new session omits collaboration so core inherits persisted default');

  // 4) R3-P1-2: Stale in-flight GET /cockpit returning ON arrives AFTER PUT #1 confirmed OFF and WHILE PUT #2 is in-flight, then PUT #2 fails 500 -> confirmed rollback MUST stay OFF
  await click('[data-new-session]');
  app.newCollabPolicies.clear();
  app.selectNewProject('p1');
  await flush();
  // First confirm server default is ON so stale GET captures ON
  putMode = 'serial';
  holdNextPut = false;
  await click('[data-new-collab-wrap] [data-cv-open="root"]');
  await click('[data-new-collab-wrap] [data-cv-edit="process"]'); // OFF -> ON
  await click('[data-new-collab-wrap] [data-cv-page="close"]');
  assert.equal(snapshot.collaborationDefault.processEnabled, true, 'precondition: stale GET captures ON');
  staleCockpitPayload = structuredClone(snapshot); // captures ON
  holdCockpitGet = true;
  const staleRefresh = app.refresh(); // starts stale GET (will return ON later)
  await flush();
  // PUT #1 succeeds (sets SQLite to OFF)
  await click('[data-new-collab-wrap] [data-cv-open="root"]');
  await click('[data-new-collab-wrap] [data-cv-edit="process"]'); // ON -> OFF, confirmed OFF
  assert.equal(snapshot.collaborationDefault.processEnabled, false, 'PUT #1 should persist OFF');
  // PUT #2 starts (tries ON) and holds, will return 500
  putMode = 'fail500';
  holdNextPut = true;
  el('[data-new-collab-wrap] [data-cv-edit="process"]').click(); // OFF -> ON (in-flight, will fail 500)
  await flush();
  // Stale GET (ON) arrives while PUT #2 is in-flight
  releaseCockpitGet?.();
  await staleRefresh;
  await flush();
  // Now PUT #2 fails 500 -> must roll back to confirmed OFF, NOT stale GET's ON!
  releasePut?.();
  await flush();
  assert.equal(app.confirmedCollaborationDefault?.processEnabled, false, 'confirmedCollaborationDefault must remain OFF');
  await click('[data-new-collab-wrap] [data-cv-page="close"]');
  app.selectNewProject('p2');
  await flush();
  assert.equal(el('[data-new-collab-wrap] [data-cv-open="root"]')?.getAttribute('aria-pressed'), 'false', 'stale /cockpit GET must NOT pollute confirmedCollaborationDefault back to ON');

  // 5) R2-P1-2 + R3-P2-2: Cross-project explicit draft & alsoDefault=false survive another project's double-500 failure, AND double-500 preserves confirmed snapshot
  // Reset confirmed global default to ON first
  app.newCollabPolicies.clear();
  putMode = 'serial';
  holdNextPut = false;
  await click('[data-new-collab-wrap] [data-cv-open="root"]');
  await click('[data-new-collab-wrap] [data-cv-edit="process"]'); // OFF -> ON, confirmed ON
  assert.equal(snapshot.collaborationDefault.processEnabled, true, 'precondition: confirmed global default is ON');
  await click('[data-new-collab-wrap] [data-cv-page="close"]');
  app.newCollabPolicies.clear();
  app.selectNewProject('p1');
  await flush();
  await click('[data-new-collab-wrap] [data-cv-open="root"]');
  const cbA = el('[data-new-collab-wrap] input[data-cv-edit="defaults"]');
  cbA.checked = false;
  cbA.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
  await flush();
  await click('[data-new-collab-wrap] [data-cv-edit="process"]'); // Project p1 local draft: OFF, alsoDefault=false
  assert.equal(el('[data-new-collab-wrap] [data-cv-open="root"]')?.getAttribute('aria-pressed'), 'false');

  // Switch to Project p2 and trigger two consecutive 500 failures on default save
  await click('[data-new-collab-wrap] [data-cv-page="close"]');
  app.selectNewProject('p2');
  await flush();
  putMode = 'fail500';
  await click('[data-new-collab-wrap] [data-cv-open="root"]');
  await click('[data-new-collab-wrap] [data-cv-edit="process"]'); // 500 #1 (tried OFF)
  await click('[data-new-collab-wrap] [data-cv-edit="process"]'); // 500 #2 (tried ON)
  assert.match(el('.cv-popover [role="alert"]')?.textContent ?? '', /默认策略未保存.*数据库写入失败/);
  assert.equal(app.confirmedCollaborationDefault?.processEnabled, true, 'double-500 must keep confirmedCollaborationDefault at last confirmed ON');
  assert.equal(app.collaborationDefault?.processEnabled, true, 'double-500 must roll back active global default to last confirmed ON');

  // Switch back to Project p1: explicit draft (OFF) AND alsoDefault=false MUST still be intact!
  await click('[data-new-collab-wrap] [data-cv-page="close"]');
  app.selectNewProject('p1');
  await flush();
  assert.equal(el('[data-new-collab-wrap] [data-cv-open="root"]')?.getAttribute('aria-pressed'), 'false', 'p1 explicit draft must survive p2 save failure');
  await click('[data-new-collab-wrap] [data-cv-open="root"]');
  assert.equal(el('[data-new-collab-wrap] input[data-cv-edit="defaults"]')?.checked, false, 'p1 alsoDefault=false must survive project switch');

  // 6) R3-P1-3 UI E2E: Global persistent review = codex, Project p1 persistent review = claude -> temporary dual_review + process toggle on p1 keeps global codex!
  await click('[data-new-collab-wrap] [data-cv-page="close"]');
  putMode = 'serial';
  holdNextPut = false;
  snapshot.collaborationDefault = {
    version: 3, enabled: true, processEnabled: true,
    strategy: 'verify', strategyScope: 'session',
    reviewers: [{ agentId: 'codex', model: 'gpt-6', effort: 'max' }],
    maxDelegationsPerChain: 6, maxParallelReadonly: 3, maxDepth: 1, longRunRemindMinutes: 30,
  };
  snapshot.collaborationProjectDefaults = {
    p1: {
      version: 3, enabled: true, processEnabled: true,
      strategy: 'verify', strategyScope: 'session',
      reviewers: [{ agentId: 'claude', model: 'opus', effort: 'max' }],
      maxDelegationsPerChain: 6, maxParallelReadonly: 3, maxDepth: 1, longRunRemindMinutes: 30,
    },
  };
  app.newCollabPolicies.clear();
  app.newCollabAlsoDefault.clear();
  app.collabPanel = undefined;
  await app.refresh();
  await flush();
  app.selectNewProject('p1');
  await flush();
  const putsBeforeCrossScope = putPayloads.length;
  // Choose temporary turn-scoped dual_review in Project p1 via unified 自主协作 -> 复核偏好
  await click('[data-new-collab-wrap] [data-cv-open="root"]');
  await click('[data-new-collab-wrap] [data-cv-page="review"]');
  await click('[data-new-collab-wrap] [data-cv-edit="strategy"][value="dual_review"]');
  assert.equal(putPayloads.length, putsBeforeCrossScope, 'temporary turn dual_review must NOT trigger default PUT');
  await click('[data-new-collab-wrap] [data-cv-page="close"]');
  // Now toggle process (non-review edit) in Project p1 -> triggers global PUT which MUST preserve global reviewer codex!
  await click('[data-new-collab-wrap] [data-cv-open="root"]');
  await click('[data-new-collab-wrap] [data-cv-edit="process"]');
  assert.equal(putPayloads.length, putsBeforeCrossScope + 1);
  assert.equal(putPayloads[putPayloads.length - 1].strategy, 'verify');
  assert.equal(putPayloads[putPayloads.length - 1].strategyScope, 'session');
  assert.equal(putPayloads[putPayloads.length - 1].reviewers?.[0]?.agentId, 'codex', 'global PUT must preserve global codex reviewer, not project p1 claude');

  // 7) V3 -> V2 downgrade invalidates V3 DOM cache, replaces .cv-buttons, and discards in-flight PUT responses (R2-P2-1 + R3-P1-2)
  await click('[data-new-collab-wrap] [data-cv-page="close"]');
  holdNextPut = true;
  await click('[data-new-collab-wrap] [data-cv-open="root"]');
  el('[data-new-collab-wrap] [data-cv-edit="process"]').click(); // starts PUT and holds
  await flush();
  const prevFetch = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    const u = new URL(String(url));
    if (u.pathname === '/api/v1/health') return Response.json({ ok: true, capabilities: { collaborationV2: true, collaborationV3: false, collaborationDefaults: false } });
    return prevFetch(url, init);
  };
  await app.refreshCoreHealth(true);
  await flush();
  releasePut?.(); // stale in-flight PUT resolves AFTER downgrade
  await flush();
  assert.equal(el('[data-new-collab-wrap] .cv-buttons'), null, 'V3->V2 downgrade must clear V3 .cv-buttons DOM');
  assert.equal(app.confirmedCollaborationDefault, undefined, 'stale in-flight PUT resolving after downgrade must NOT repopulate confirmedCollaborationDefault');
  assert.equal(app.collaborationDefault, undefined, 'stale in-flight PUT resolving after downgrade must NOT repopulate collaborationDefault');
});

test('CollaborationDefaultsSync module: session alsoDefault persistence, project defaults refresh on stale global gen, and defaults-only downgrade aborts pending submit', async t => {
  const { CollaborationDefaultsSync } = await import('../desktop/src/ui/collaboration-defaults-sync.ts');
  let supportsDefaults = true;
  let releasePut;
  const savedCalls = [];
  const sync = new CollaborationDefaultsSync({
    baseUrl: 'http://127.0.0.1:7420',
    supportsDefaults: () => supportsDefaults,
    canSyncCore: () => supportsDefaults,
    saveRemote: async input => {
      savedCalls.push(input);
      await new Promise(resolve => { releasePut = resolve; });
      return {
        scope: 'global',
        policy: { ...input, strategy: input.strategy ?? 'auto', maxDelegationsPerChain: 6, maxParallelReadonly: 3, maxDepth: 1, longRunRemindMinutes: 30 },
      };
    },
    getActivePanel: () => undefined,
    onSaved: () => {},
    onError: () => {},
  });

  // 1) P2-1: per-session alsoDefault=false persists across session switches and prunes on removal
  sync.setAlsoDefault('session', 'st-a', false);
  sync.setAlsoDefault('session', 'st-b', true);
  assert.equal(sync.alsoDefaultFor('session', 'st-a'), false);
  sync.pruneSessions(new Set(['st-a']));
  assert.equal(sync.alsoDefaultFor('session', 'st-a'), false);
  assert.equal(sync.alsoDefaultFor('session', 'st-b'), undefined);

  // 2) P2-3: projectDefaults STILL updates from snapshot even when global gen advanced
  sync.seed({
    collaborationDefault: { version: 3, enabled: true, processEnabled: true, strategy: 'auto', maxDelegationsPerChain: 6, maxParallelReadonly: 3, maxDepth: 1, longRunRemindMinutes: 30 },
    collaborationProjectDefaults: {},
  });
  const genAtStart = sync.captureGeneration();
  sync.saveGlobal('p1', { version: 3, enabled: false, processEnabled: false, strategy: 'auto' });
  releasePut?.();
  await sync.awaitFlushIfPending();
  assert.equal(sync.confirmedDefault?.processEnabled, false);
  sync.applySnapshot({
    collaborationDefault: { version: 3, enabled: true, processEnabled: true, strategy: 'auto', maxDelegationsPerChain: 6, maxParallelReadonly: 3, maxDepth: 1, longRunRemindMinutes: 30 },
    collaborationProjectDefaults: {
      p2: { version: 3, enabled: true, processEnabled: true, strategy: 'auto', maxDelegationsPerChain: 6, maxParallelReadonly: 3, maxDepth: 1, longRunRemindMinutes: 30 },
    },
  }, genAtStart, true);
  assert.equal(sync.confirmedDefault?.processEnabled, false, 'stale global default must still be ignored');
  assert.equal(sync.projectDefaults.p2?.processEnabled, true, 'project-level default must still update from snapshot');

  // 3) P2-6: defaults-only downgrade (V3 stays true, collaborationDefaults flips false) aborts pending submit flush
  sync.saveGlobal('p1', { version: 3, enabled: true, processEnabled: true, strategy: 'auto' });
  const pending = sync.awaitFlushIfPending();
  assert.ok(pending, 'flush promise should be pending');
  supportsDefaults = false;
  sync.handleCapabilityReset({ clearDrafts: false });
  releasePut?.();
  const flushRes = await pending;
  assert.equal(flushRes.ok, false, 'defaults-only downgrade during in-flight PUT must return ok=false so submit aborts');
  assert.equal(sync.confirmedDefault, undefined);
});

test('交付缺口点名：提示条写出卡在哪个任务，时间线卡片显示「已返回 · 待处理」而不是「已完成」', () => {
  const route = { id: 'codex|relay', agentId: 'codex', name: 'Codex', engine: 'codex', tier: 1, model: 'gpt-5', accountLabel: '中转号', routeLabel: '中转渠道', channel: 'relay' };
  const task = { revision: 13, runNo: 4, attemptNo: 1, recoveries: 0, policyRevision: 1, owner: 'agent', origin: 'auto', intent: '验证', expected: '核对', locks: {}, route, minProtection: 1, startedCount: 4 };
  const finished = { status: 'completed', deliveredToParent: true, finishedAt: '2026-12-04T09:00:00.000Z', livePreview: undefined, conclusion: '复检结论' };
  // 现场形态：旧的「发起复检」待处理条目 + 换了 evidence 措辞的收口条目并存
  const stuck = makeDelegation({ ...finished, id: 'd_stuck', parentRoundNumber: 15, continuedFromRun: 3, title: '复核 armil-ios <P0> 同步',
    task: { ...task, findings: [{ decision: 'pending', evidence: 'a.swift', reason: '发起复检 #4' }, { decision: 'adopted', evidence: 'a.swift, b.swift', reason: '收口', verification: '92/92' }] } });
  const done = makeDelegation({ ...finished, id: 'd_done', parentRoundNumber: 13, title: '复核 Mac Core',
    task: { ...task, findings: [{ decision: 'adopted', evidence: 'x.ts', reason: '通过', verification: '35/35' }] } });
  const collab = {
    policy: { enabled: true, version: 3, strategy: 'auto', maxDelegationsPerChain: 6, maxParallelReadonly: 3, maxDepth: 1, longRunRemindMinutes: 30 },
    activeChainUsed: 0, activeChainLimit: 6, waitingForDelegations: false, autoResumePaused: false,
    delegations: [done, stuck], deliveryGap: '还有待处理的发现', deliveryGapDelegationIds: ['d_stuck'],
  };

  const bar = deliveryGapBarHtml(collab);
  assert.match(bar, /还有待处理的发现：复核 armil-ios &lt;P0&gt; 同步 <button type="button" data-collab-timeline-open>查看协作<\/button>/);
  assert.match(deliveryGapBarHtml({ ...collab, deliveryGapDelegationIds: ['d_stuck', 'd_done'] }), /还有待处理的发现：复核 armil-ios &lt;P0&gt; 同步 等 2 项/);
  // 旧核心不返回点名：只显示缺口文字，与改动前一致
  assert.match(deliveryGapBarHtml({ ...collab, deliveryGapDelegationIds: undefined }), /<div class="cv-gap" role="status">还有待处理的发现 <button/);
  assert.equal(deliveryGapBarHtml({ ...collab, deliveryGap: undefined }), '');
  assert.equal(deliveryGapBarHtml({ ...collab, delegations: [...collab.delegations, makeDelegation({ id: 'd_run' })] }), '', '仍有子任务在跑时不提示');

  const timeline = collaborationTimelineWorkbenchHtml({ collab, agents: AGENTS, parentRoundsCount: 15 });
  const doc = new JSDOM(`<div>${timeline}</div>`).window.document;
  const pill = id => doc.querySelector(`[data-wb-tl-node="${id}"] .dlg-status-pill`).textContent.trim();
  assert.equal(pill('d_stuck'), '已返回 · 待处理');
  assert.equal(pill('d_done'), '已完成');
});

test('V3 settings 0ms optimistic caliper/prefer + serial revision queue + SWR route cache keep fieldset unlocked', async t => {
  const mk = (model, effort, isDef = false) => ({
    id: `claude|claude-code|${model}|${effort}|acc1|relay:vm2api`,
    agentId: 'claude', name: 'Claude', engine: 'claude-code', tier: 2, model, effort,
    ...(isDef ? { defaultEffort: true } : {}),
    accountId: 'acc1', accountLabel: '本机默认', routeLabel: '中转 · vm2api', channel: 'relay:vm2api',
  });
  const routes = [
    mk('vm2api/claude-fable-5-2[1m]', 'low'),
    mk('vm2api/claude-fable-5-2[1m]', 'high', true),
    mk('vm2api/claude-fable-5-2[1m]', 'xhigh'),
    mk('vm2api/claude-haiku-5-5[1m]', 'high', true),
    mk('vm2api/claude-haiku-5-5[1m]', 'xhigh'),
    mk('vm2api/claude-haiku-5-5[1m]', 'max'),
  ];
  const { app, root, calls, flush, collab } = await mountDelegationApp(t, true, routes);
  // 1) Background prefetch populates routes before opening the popover
  assert.ok(calls.some(c => c.path === '/api/v1/collaboration/routes'), 'selecting a V3 session must prefetch collaboration routes in background');
  root.querySelector('[data-cv-open="root"]').click();
  assert.equal(root.querySelector('[data-cv-settings] fieldset')?.disabled, false, 'prefetched routes must render immediately without disabling fieldset');
  assert.ok(root.querySelector('[data-cv-agent="claude"]'), 'prefetched collaborative agents must appear immediately at 0ms');
  root.querySelector('[data-cv-page="close"]').click();

  const origFetch = globalThis.fetch;
  const patchResolvers = [];
  let routeFetches = 0;
  let forceNextPatchError = false;
  globalThis.fetch = async (url, init = {}) => {
    const u = new URL(String(url));
    if (u.pathname === '/api/v1/collaboration/routes') {
      routeFetches++;
      return Response.json({ routes });
    }
    if (u.pathname === '/api/v1/stages/st-p1/collaboration' && init.method === 'PATCH') {
      const body = JSON.parse(init.body);
      calls.push({ method: 'PATCH', path: u.pathname, body });
      if (forceNextPatchError) {
        forceNextPatchError = false;
        return Response.json({ error: '策略冲突' }, { status: 409 });
      }
      return await new Promise(resolve => {
        patchResolvers.push(() => {
          assert.equal(body.revision, collab.policy.revision, 'queued V3 PATCH must carry latest server revision');
          Object.assign(collab.policy, body, { revision: body.revision + 1 });
          resolve(Response.json({ collaboration: structuredClone(collab) }));
        });
      });
    }
    if (u.pathname === '/api/v1/stages/st-p1/delegations' && (!init.method || init.method === 'GET')) {
      return Response.json({ collaboration: structuredClone(collab) });
    }
    return origFetch(url, init);
  };

  // 2) Cold open fetches routes once; reopening within fresh cache window reuses SWR cache without locking fieldset
  app.collabRoutesCache.clear();
  app.collabPanel = undefined;
  root.querySelector('[data-cv-open="root"]').click();
  await flush();
  assert.equal(routeFetches, 1);
  root.querySelector('[data-cv-page="close"]').click();
  root.querySelector('[data-cv-open="root"]').click();
  assert.equal(root.querySelector('[data-cv-settings] fieldset')?.disabled, false, 'reopen with cached routes must not disable fieldset');
  assert.equal(routeFetches, 1, 'reopening within fresh cache window must reuse cached routes without redundant fetch');

  // 3) Drill into Claude -> expand haiku group -> click xhigh caliper stop & prefer while PATCH #1 stays deferred
  root.querySelector('[data-cv-agent="claude"]').click();
  const haikuRow = root.querySelectorAll('[data-cv-group-row]')[1];
  assert.ok(haikuRow, 'haiku route group row should exist');
  haikuRow.querySelector('[data-cv-toggle-group]').click();
  const haikuXhigh = mk('vm2api/claude-haiku-5-5[1m]', 'xhigh').id;
  const haikuMax = mk('vm2api/claude-haiku-5-5[1m]', 'max').id;
  root.querySelector(`[data-cv-edit="effort"][value="${haikuXhigh}"]`).click();

  // Immediately (0ms, before server responds): caliper & fieldset stay interactive!
  assert.equal(patchResolvers.length, 1);
  assert.equal(root.querySelector('[data-cv-settings] fieldset')?.disabled, false);
  assert.equal(root.querySelector('[data-cv-caliper-val]')?.textContent, 'xhigh');

  // Rapidly click 设为默认请求 + switch effort to max while first PATCH is still in-flight -> queued, updates UI at 0ms
  root.querySelector(`[data-cv-edit="prefer"][value="${haikuXhigh}"]`).click();
  root.querySelector(`[data-cv-edit="effort"][value="${haikuMax}"]`).click();
  assert.equal(root.querySelector('[data-cv-caliper-val]')?.textContent, 'max');
  assert.equal(patchResolvers.length, 1, 'follow-up PATCHes must wait for first PATCH revision before sending');

  // Resolve PATCH #1 -> automatically flushes coalesced PATCH #2 with incremented revision!
  patchResolvers.shift()();
  await flush();
  assert.equal(patchResolvers.length, 1, 'queued coalesced PATCH must flush automatically');
  patchResolvers.shift()();
  await flush();
  assert.equal(collab.policy.preferredRoutes.claude, haikuMax);
  assert.equal(collab.policy.revision, 3);

  // 4) 409 conflict rolls back to authoritative server policy and displays error alert
  forceNextPatchError = true;
  root.querySelector(`[data-cv-edit="effort"][value="${haikuXhigh}"]`).click();
  await flush();
  assert.match(root.querySelector('[data-cv-settings] [role="alert"]')?.textContent ?? '', /策略冲突/);
  assert.equal(root.querySelector('[data-cv-caliper-val]')?.textContent, 'max');
});

test('Composer collaboration slot: single-slot mutual exclusion, zero dead button, fingerprint hide & one-click dismiss', async t => {
  const failedSub = makeDelegation({
    id: 'd_fail2',
    targetAgentId: 'claude',
    targetEngine: 'claude-code',
    title: 'CR-05 终检 B（Claude）',
    status: 'failed',
    deliveredToParent: false,
    consecutiveFailures: 2,
    error: 'API Error: 400 vm2api',
  });
  const blockedCollab = {
    policy: { enabled: true, version: 3, strategy: 'verify', maxDelegationsPerChain: 6, maxParallelReadonly: 3, maxDepth: 1, longRunRemindMinutes: 30 },
    activeChainId: 'ch_cur',
    activeChainUsed: 0,
    activeChainLimit: 6,
    waitingForDelegations: false,
    autoResumePaused: true,
    blockedReason: 'consecutive_failures',
    blockedDetail: '子任务「CR-05 终检 B（Claude）」连续失败 2 次：API Error: 400 vm2api',
    blockedDelegationIds: ['d_fail2'],
    deliveryGap: '协作结果尚未送达',
    delegations: [failedSub],
  };

  // 1) Pure render: single slot shows ONLY dock bar (no stacked .cv-gap) and never shows dead "交回主 Agent 继续" button
  const combined = collaborationComposerBarHtml(blockedCollab, AGENTS, { sessionRunning: true });
  assert.match(combined, /data-collab-dock-bar/);
  assert.doesNotMatch(combined, /class="cv-gap"/, 'must not stack .cv-gap on top of dock bar');
  assert.doesNotMatch(combined, /交回主 Agent 继续/, 'consecutive_failures must not render dead pause(false) button');
  assert.match(combined, /data-collab-dock-inspect="d_fail2"/);
  assert.match(combined, /data-collab-dismiss="consecutive_failures"/);
  assert.match(combined, /data-collab-dismiss-ids="d_fail2"/);
  assert.match(combined, /data-collab-bar-hide=/);

  // 2) Hiding P1 dock bar by fingerprint clears slot completely and does NOT fall back to revealing .cv-gap
  const fp = collaborationDockFingerprint(blockedCollab);
  assert.ok(fp);
  assert.equal(
    collaborationComposerBarHtml(blockedCollab, AGENTS, { sessionRunning: false, dismissedFingerprints: new Set([fp]) }),
    '',
    'hiding P1 dock bar must not fall back to revealing redundant P2 .cv-gap',
  );
  // New failure revision produces a different fingerprint and re-surfaces the alert
  const newFailCollab = {
    ...blockedCollab,
    delegations: [{ ...failedSub, consecutiveFailures: 3 }],
  };
  assert.notEqual(collaborationDockFingerprint(newFailCollab), fp);
  assert.match(
    collaborationComposerBarHtml(newFailCollab, AGENTS, { sessionRunning: false, dismissedFingerprints: new Set([fp]) }),
    /data-collab-dock-bar/,
  );

  // 3) Static deliveryGap hides while parent agent is running, shows with hide button when idle
  const gapOnlyCollab = {
    ...blockedCollab,
    autoResumePaused: false,
    blockedReason: undefined,
    blockedDetail: undefined,
    blockedDelegationIds: undefined,
    deliveryGap: '还有待处理的发现',
    delegations: [makeDelegation({ id: 'd_done', status: 'completed', deliveredToParent: true })],
  };
  assert.equal(collaborationComposerBarHtml(gapOnlyCollab, AGENTS, { sessionRunning: true }), '', 'running parent hides static .cv-gap');
  const idleGap = collaborationComposerBarHtml(gapOnlyCollab, AGENTS, { sessionRunning: false });
  assert.match(idleGap, /class="cv-gap"/);
  const gapFp = deliveryGapFingerprint(gapOnlyCollab);
  assert.ok(gapFp);
  assert.equal(
    collaborationComposerBarHtml(gapOnlyCollab, AGENTS, { sessionRunning: false, dismissedFingerprints: new Set([gapFp]) }),
    '',
  );

  // 4) rate_limited, limit_reached, loop_detected each expose an honest close/abandon button; stop_unconfirmed cannot be hidden with ×
  const rateHtml = collaborationDockBarHtml({ ...blockedCollab, blockedReason: 'rate_limited', blockedDetail: '429 额度受限' }, AGENTS);
  assert.match(rateHtml, /改派其他引擎/);
  assert.match(rateHtml, /data-collab-dismiss="rate_limited"/);
  assert.match(rateHtml, /data-collab-bar-hide=/);

  const limitHtml = collaborationDockBarHtml({ ...blockedCollab, blockedReason: 'limit_reached', activeChainUsed: 6, activeChainLimit: 6, blockedDetail: '已达 6/6' }, AGENTS);
  assert.match(limitHtml, /追加 6 次并继续/);
  assert.match(limitHtml, /data-collab-dismiss="limit_reached"/);
  assert.match(limitHtml, /不再委派/);

  const loopHtml = collaborationDockBarHtml({ ...blockedCollab, blockedReason: 'loop_detected', blockedDetail: '循环熔断' }, AGENTS);
  assert.match(loopHtml, /解除循环熔断/);
  assert.match(loopHtml, /data-collab-dismiss="loop_detected"/);
  assert.match(loopHtml, /停止复检/);

  const stopUnconfirmedHtml = collaborationDockBarHtml({
    ...blockedCollab,
    blockedReason: 'stop_unconfirmed',
    blockedDetail: '停止未确认',
    delegations: [makeDelegation({ id: 'd_stop', status: 'stop_unconfirmed' })],
    blockedDelegationIds: ['d_stop'],
  }, AGENTS);
  assert.doesNotMatch(stopUnconfirmedHtml, /data-collab-bar-hide/, 'stop_unconfirmed safety redline cannot be hidden');
  assert.match(stopUnconfirmedHtml, /重试停止/);

  // 5) Real DOM integration via mountDelegationApp: × hides bar immediately (top-bar retains 等你处理); 放弃并继续 POSTs /collaboration/dismiss
  const { app: app2, root: root2, calls: calls2, flush: flush2, collab: collab2 } = await mountDelegationApp(t, true);
  Object.assign(collab2, {
    blockedReason: 'consecutive_failures',
    blockedDetail: '子任务「CR-05 终检 B（Claude）」连续失败 2 次：API Error: 400',
    blockedDelegationIds: ['d_fail2'],
    deliveryGap: '协作结果尚未送达',
    autoResumePaused: true,
    delegations: [failedSub],
  });
  const origFetch2 = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    const u = new URL(String(url));
    if (u.pathname === '/api/v1/stages/st-p1/collaboration/dismiss' && init.method === 'POST') {
      const body = JSON.parse(init.body || '{}');
      calls2.push({ method: 'POST', path: u.pathname, body });
      collab2.blockedReason = undefined;
      collab2.blockedDetail = undefined;
      collab2.blockedDelegationIds = undefined;
      collab2.deliveryGap = undefined;
      collab2.autoResumePaused = false;
      collab2.delegations = [{ ...failedSub, deliveredToParent: true }];
      return Response.json({ collaboration: structuredClone(collab2) });
    }
    return origFetch2(url, init);
  };
  await app2.refresh();
  await flush2();

  const barSlot = root2.querySelector('[data-session-collab-bar]');
  assert.ok(barSlot && !barSlot.hidden, 'blocked dock bar should be visible initially');
  assert.equal(barSlot.querySelectorAll('.cv-gap').length, 0, 'must not stack .cv-gap above dock bar');
  assert.ok(barSlot.querySelector('[data-collab-bar-hide]'), 'close button should exist');

  // Click × -> bar hides at 0ms, while top-bar overview still keeps 等你处理
  barSlot.querySelector('[data-collab-bar-hide]').click();
  assert.equal(barSlot.hidden, true, 'clicking × must hide the composer slot immediately');
  assert.match(root2.querySelector('[data-session-overview-toggle]')?.textContent ?? '', /等你处理/);

  // Clear local hide and click 放弃并继续 -> POST /collaboration/dismiss clears block completely
  app2.dismissedCollabBars.clear();
  app2.render();
  assert.equal(barSlot.hidden, false);
  barSlot.querySelector('[data-collab-dismiss="consecutive_failures"]').click();
  await flush2();
  const dismissCall = calls2.find(c => c.path === '/api/v1/stages/st-p1/collaboration/dismiss');
  assert.ok(dismissCall, 'clicking 放弃并继续 must POST /collaboration/dismiss');
  assert.equal(dismissCall.body.kind, 'consecutive_failures');
  assert.deepEqual(dismissCall.body.delegationIds, ['d_fail2']);
  assert.equal(barSlot.hidden, true, 'after dismiss completes, composer slot must remain empty');
});

test('Visual autonomous decision chain renders assess/delegate/agentChoices/evidence/linked delegation and solo skip pill', () => {
  const linkedDelegation = {
    id: 'd_vis_1',
    parentWorkItemId: 'wi_p',
    parentStageId: 'st_p',
    parentAttempt: 1,
    parentRoundNumber: 1,
    chainId: 'ch_vis',
    chainSeq: 1,
    depth: 1,
    childWorkItemId: 'wi_c1',
    childStageId: 'st_c1',
    targetAgentId: 'local-codex',
    targetEngine: 'codex',
    targetModel: 'gpt-5.3-codex',
    effectivePermissionMode: 'bypassPermissions',
    mode: 'readonly',
    title: '边界与并发回归核验',
    instruction: '核查状态机并发',
    status: 'completed',
    deliveredToParent: true,
    changedFilesCount: 0,
    conclusion: '已核查 3 处边界条件，无阻塞问题',
    consecutiveFailures: 0,
    continuedFromRun: 0,
    clientRequestId: 'req_1',
    createdAt: '2026-12-29T09:00:05.000Z',
    startedAt: '2026-12-29T09:00:05.000Z',
    finishedAt: '2026-12-29T09:00:25.000Z',
  };
  const collab = {
    policy: { enabled: true, version: 3, processEnabled: true, strategy: 'auto', maxDelegationsPerChain: 6, maxParallelReadonly: 3, maxDepth: 1, longRunRemindMinutes: 30 },
    activeChainId: 'ch_vis',
    activeChainUsed: 1,
    activeChainLimit: 6,
    waitingForDelegations: false,
    autoResumePaused: false,
    delegations: [linkedDelegation],
    decisions: [
      {
        id: 'dec_1',
        chainId: 'ch_vis',
        parentWorkItemId: 'wi_p',
        roundNumber: 1,
        seq: 1,
        stage: 'assess',
        complexity: 'complex',
        decision: '主 Agent 实现核心状态机，由 Codex 做只读边界核验',
        rationale: '任务涉及 SQLite 迁移与并发控制，Codex 历史命中率 88%',
        agentChoices: [
          { agentId: 'local-codex', agentName: 'Codex', engine: 'codex', model: 'gpt-5.3-codex', role: '只读校验', reason: '历史命中率 88%', selected: true },
          { agentId: 'local-claude', agentName: 'Claude', engine: 'claude-code', reason: '暂不需要双路并行', selected: false },
        ],
        evidence: ['src/task-center/db.ts', 'codex 命中率 88%'],
        source: 'model',
        createdAt: '2026-12-29T09:00:01.000Z',
      },
      {
        id: 'dec_2',
        chainId: 'ch_vis',
        parentWorkItemId: 'wi_p',
        roundNumber: 1,
        seq: 2,
        stage: 'delegate',
        decision: '委派 Codex：边界与并发回归核验',
        rationale: '核心状态机改动需独立视角核查竞态',
        agentChoices: [
          { agentId: 'local-codex', agentName: 'Codex', engine: 'codex', model: 'gpt-5.3-codex', role: '只读校验', reason: '独立视角核查', selected: true },
        ],
        evidence: ['src/task-center/store.ts'],
        delegationId: 'd_vis_1',
        source: 'auto',
        createdAt: '2026-12-29T09:00:05.000Z',
      },
    ],
  };
  const html = collaborationTimelineWorkbenchHtml({ collab, agents: AGENTS, parentRoundsCount: 1 });
  const doc = new JSDOM(html).window.document;
  assert.equal(doc.querySelectorAll('[data-wb-dec-node]').length, 2, 'should render both decision nodes');
  assert.equal(doc.querySelectorAll('[data-wb-tl-node="d_vis_1"]').length, 1, 'linked delegation must be deduplicated into its decision node');
  assert.match(doc.querySelector('[data-wb-dec-node="dec_1"]').textContent, /研判.*复杂.*Codex.*gpt-5\.3-codex.*选定.*Claude.*跳过/s);
  assert.match(doc.querySelector('[data-wb-dec-node="dec_1"] [data-wb-dec-evidence]').textContent, /src\/task-center\/db\.ts/);
  assert.ok(doc.querySelector('[data-wb-dec-node="dec_2"] [data-dlg-open="d_vis_1"]'), 'linked decision node exposes 透视子会话 action');

  // Solo skip decision (0 delegations, 1 decision) still surfaces clickable header pill & drawer node
  const soloCollab = {
    ...collab,
    activeChainUsed: 0,
    delegations: [],
    decisions: [{
      id: 'dec_solo',
      chainId: 'ch_solo',
      parentWorkItemId: 'wi_p',
      roundNumber: 1,
      seq: 1,
      stage: 'skip',
      complexity: 'simple',
      decision: '单文件文案修正，主 Agent 直接独立完成',
      rationale: '改动仅 1 处文案，无跨模块风险',
      evidence: ['desktop/src/ui/collaboration-settings.ts'],
      source: 'model',
      createdAt: '2026-12-29T09:05:00.000Z',
    }],
  };
  const soloPill = sessionCollabHeaderPillHtml({ collab: soloCollab, agents: AGENTS, sessionRunning: false, timelineOpen: false });
  assert.match(soloPill, /决策链路 · 1 步/);
  const soloDrawer = new JSDOM(collaborationTimelineWorkbenchHtml({ collab: soloCollab, agents: AGENTS, parentRoundsCount: 1 })).window.document;
  assert.equal(soloDrawer.querySelector('[data-wb-tl-empty]'), null, 'solo decision should render decision chain rather than empty state');
  assert.match(soloDrawer.querySelector('[data-wb-dec-node="dec_solo"]').textContent, /独立直通.*简单/s);
});
