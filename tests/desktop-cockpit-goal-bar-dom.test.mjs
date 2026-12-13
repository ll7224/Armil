import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

async function until(predicate, timeoutMs = 4000, label = 'condition') {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise(resolve => setTimeout(resolve, 15));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

function makeGoalCapabilities(engine) {
  if (engine === 'codex') {
    return { supported: true, canPauseResume: true, canEdit: true, supportsTokenBudget: true, stateSync: 'native' };
  }
  if (engine === 'claude-code') {
    return { supported: true, canPauseResume: false, canEdit: true, supportsTokenBudget: false, stateSync: 'partial' };
  }
  return { supported: true, canPauseResume: false, canEdit: false, supportsTokenBudget: false, stateSync: 'inferred' };
}

function makeItem({
  id,
  stageId = `st-${id}`,
  title = `Session ${id}`,
  agentId = 'local-codex',
  state = 'waiting',
  permissionMode = 'auto',
  goal,
  rounds = [],
}) {
  const now = new Date().toISOString();
  return {
    workItem: {
      id,
      projectId: 'p1',
      template: 'session',
      title,
      goal: title,
      status: 'running',
      createdAt: now,
      updatedAt: now,
      requestedAgents: { develop: agentId },
      workspaceMode: 'local',
    },
    stage: {
      id: stageId,
      workItemId: id,
      name: 'develop',
      status: 'claimed',
      attempts: 1,
      agentId,
      createdAt: now,
      updatedAt: now,
    },
    session: {
      stageId,
      attempt: 1,
      state,
      rounds,
      pendingInputs: [],
      sessionId: `sid-${id}`,
      worktree: '/tmp/repo',
      permissionMode,
      canAccept: !goal || !['active', 'cancelling'].includes(goal.status),
      approvals: [],
      ...(goal ? { goal } : {}),
    },
  };
}

function setupDom(t) {
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
    url: 'http://goal-bar.invalid/',
  });
  if (typeof dom.window.HTMLDialogElement !== 'undefined') {
    dom.window.HTMLDialogElement.prototype.showModal ??= function showModal() { this.setAttribute('open', ''); };
    dom.window.HTMLDialogElement.prototype.close ??= function close() { this.removeAttribute('open'); };
  }
  const keys = [
    'window', 'document', 'Node', 'HTMLElement', 'HTMLInputElement', 'HTMLTextAreaElement',
    'HTMLSelectElement', 'HTMLFormElement', 'HTMLButtonElement', 'HTMLDialogElement',
    'FormData', 'Event', 'CustomEvent', 'KeyboardEvent', 'localStorage', 'AbortController', 'AbortSignal', 'fetch',
  ];
  const originals = new Map(keys.map(key => [key, globalThis[key]]));
  for (const key of keys) {
    if (key !== 'fetch' && dom.window[key] !== undefined) globalThis[key] = dom.window[key];
  }
  t.after(() => {
    dom.window.close();
    for (const [key, value] of originals) globalThis[key] = value;
  });
  return dom;
}

test('Goal Dock Bar DOM: Codex / Claude / agy capabilities, inline confirm, default permission hint, continuation collapse & new-session toggle', async t => {
  const dom = setupDom(t);
  const startedAt = new Date(Date.now() - 45_000).toISOString();

  const items = [
    makeItem({
      id: 'wi-none',
      title: '无目标会话',
      agentId: 'local-codex',
      state: 'waiting',
    }),
    makeItem({
      id: 'wi-codex',
      title: 'Codex 目标会话',
      agentId: 'local-codex',
      state: 'running',
      permissionMode: 'default',
      goal: {
        objective: '排查整个项目的性能问题\n并把基准测试跑绿',
        status: 'active',
        tokenBudget: 200_000,
        tokensUsed: 12_400,
        iterations: 2,
        startedAt,
        updatedAt: startedAt,
        source: 'user',
        capabilities: makeGoalCapabilities('codex'),
      },
      rounds: [
        {
          number: 1,
          inputs: [{ seq: 1, text: '排查整个项目的性能问题', at: startedAt, delivered: true }],
          steps: [],
          state: 'waiting',
          conclusion: '开始分析热点函数',
          durationMs: 4000,
        },
        {
          number: 2,
          inputs: [],
          steps: [{ kind: 'command', id: 's2', name: 'shell', status: 'ok', input: { command: 'pnpm test' }, output: 'pass' }],
          state: 'waiting',
          conclusion: '已完成第一轮性能采样与优化',
          durationMs: 6500,
          goalContinuation: true,
          goalContinuationIndex: 1,
          diff: {
            attempt: 1,
            index: 2,
            files: 1,
            additions: 12,
            deletions: 3,
            fileList: [{ status: 'M', path: 'src/hot.ts', additions: 12, deletions: 3 }],
          },
        },
        {
          number: 3,
          inputs: [],
          steps: [],
          state: 'running',
          goalContinuation: true,
          goalContinuationIndex: 2,
        },
      ],
    }),
    makeItem({
      id: 'wi-codex-budget',
      title: 'Codex 预算用尽',
      agentId: 'local-codex',
      state: 'waiting',
      goal: {
        objective: '重构所有集成测试',
        status: 'budgetLimited',
        statusDetail: '已达 100k token 预算上限',
        tokenBudget: 100_000,
        tokensUsed: 100_500,
        startedAt,
        updatedAt: startedAt,
        source: 'engine',
        capabilities: makeGoalCapabilities('codex'),
      },
    }),
    makeItem({
      id: 'wi-claude',
      title: 'Claude 目标会话',
      agentId: 'local-claude',
      state: 'running',
      goal: {
        objective: '确保全部单元测试通过',
        status: 'active',
        startedAt,
        updatedAt: startedAt,
        source: 'user',
        capabilities: makeGoalCapabilities('claude-code'),
      },
      rounds: [
        {
          number: 1,
          inputs: [{ seq: 1, text: '/goal 确保全部单元测试通过', at: startedAt, delivered: true }],
          steps: [
            {
              kind: 'goal_check',
              id: 'gc-1',
              name: '目标校验 #1 未通过',
              text: '仍有 2 个断言失败',
              status: 'failed',
            },
          ],
          state: 'running',
        },
      ],
    }),
    makeItem({
      id: 'wi-agy',
      title: 'Antigravity 目标会话',
      agentId: 'local-agy',
      state: 'running',
      goal: {
        objective: '持续监控构建直至零告警',
        status: 'active',
        startedAt,
        updatedAt: startedAt,
        source: 'user',
        capabilities: makeGoalCapabilities('agy'),
      },
    }),
  ];

  const snapshot = {
    available: true,
    project: { id: 'p1', name: 'DemoRepo', workspaceDir: '/tmp/repo', isGitRepo: true },
    projects: [{ id: 'p1', name: 'DemoRepo', workspaceDir: '/tmp/repo', isGitRepo: true }],
    agents: [
      { id: 'local-codex', name: 'Codex', engine: 'codex', projectIds: ['p1'] },
      { id: 'local-claude', name: 'Claude', engine: 'claude-code', projectIds: ['p1'] },
      { id: 'local-agy', name: 'Antigravity', engine: 'agy', projectIds: ['p1'] },
    ],
    todayInterventions: { called: 0, proactive: 0, acceptance: 0, handoff: 0, escape: 0 },
    engines: [],
    items,
  };

  const calls = [];
  globalThis.fetch = async (url, options = {}) => {
    const parsed = new URL(url);
    const path = parsed.pathname;
    const method = options.method ?? 'GET';
    const body = options.body ? JSON.parse(options.body) : undefined;
    calls.push({ method, path, query: Object.fromEntries(parsed.searchParams.entries()), body });

    if (path === '/api/v1/events' || path.includes('/stream')) {
      return new Response(new ReadableStream({
        start(controller) {
          options.signal?.addEventListener('abort', () => { try { controller.close(); } catch {} }, { once: true });
        },
      }), { headers: { 'content-type': 'text/event-stream' } });
    }
    if (path === '/api/v1/snapshot') return Response.json({ seq: 0, workItems: [] });
    if (path === '/api/v1/cockpit') return Response.json(snapshot);
    if (path.includes('/slash-catalog')) return Response.json({ engine: 'codex', skills: [], commands: [], catalogVersion: 'v1' });
    if (path === '/api/v1/stages/st-wi-codex/goal/pause' && method === 'POST') {
      const target = items.find(i => i.workItem.id === 'wi-codex');
      target.session.goal = { ...target.session.goal, status: 'paused' };
      return Response.json({ ok: true, goal: target.session.goal });
    }
    if (path === '/api/v1/stages/st-wi-codex/goal' && method === 'POST') {
      const target = items.find(i => i.workItem.id === 'wi-codex');
      target.session.goal = { ...target.session.goal, objective: body.objective, tokenBudget: body.tokenBudget ?? null };
      return Response.json({ ok: true, goal: target.session.goal });
    }
    if (path === '/api/v1/stages/st-wi-none/goal' && method === 'POST') {
      const target = items.find(i => i.workItem.id === 'wi-none');
      target.session.goal = {
        objective: body.objective,
        status: 'active',
        tokenBudget: null,
        startedAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        source: 'user',
        capabilities: makeGoalCapabilities('codex'),
      };
      return Response.json({ ok: true, goal: target.session.goal });
    }
    if (path === '/api/v1/stages/st-wi-codex/permission-mode' && method === 'POST') {
      const target = items.find(i => i.workItem.id === 'wi-codex');
      target.session.permissionMode = body.mode;
      return Response.json({ permissionMode: body.mode });
    }
    if (path === '/api/v1/stages/st-wi-codex-budget/goal/resume' && method === 'POST') {
      const target = items.find(i => i.workItem.id === 'wi-codex-budget');
      target.session.goal = { ...target.session.goal, status: 'active', tokenBudget: body.tokenBudget ?? target.session.goal.tokenBudget };
      return Response.json({ ok: true, goal: target.session.goal });
    }
    if (path === '/api/v1/stages/st-wi-claude/goal' && method === 'DELETE') {
      const target = items.find(i => i.workItem.id === 'wi-claude');
      target.session.goal = { ...target.session.goal, status: 'cancelling', pendingAction: 'clear' };
      return Response.json({ ok: true, pending: true, message: '将在当前轮次结束后自动解除目标', goal: target.session.goal });
    }
    if (path === '/api/v1/stages/st-wi-agy/goal' && method === 'DELETE') {
      if (parsed.searchParams.get('confirmInterrupt') !== 'true') {
        return Response.json({ ok: false, requiresConfirmation: true, message: '需要确认打断当前轮次' });
      }
      const target = items.find(i => i.workItem.id === 'wi-agy');
      target.session.goal = { ...target.session.goal, status: 'cancelling', pendingAction: 'clear' };
      return Response.json({ ok: true, pending: true, goal: target.session.goal });
    }
    if (path === '/api/v1/work-items' && method === 'POST') {
      const created = makeItem({
        id: 'wi-created-goal',
        title: body.title,
        agentId: body.agents?.develop ?? 'local-codex',
        goal: body.goalMode?.enabled ? {
          objective: body.goalMode.objective,
          status: 'active',
          tokenBudget: body.goalMode.tokenBudget ?? null,
          startedAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
          source: 'user',
          capabilities: makeGoalCapabilities('codex'),
        } : undefined,
      });
      items.push(created);
      return Response.json(created.workItem, { status: 201 });
    }
    return Response.json({});
  };

  const { CoreClient } = await import('../desktop/src/api.ts');
  const { CockpitApp } = await import('../desktop/src/ui/cockpit.ts');
  const root = dom.window.document.getElementById('root');
  const app = new CockpitApp(
    new CoreClient('http://goal-bar.invalid', 'tok'),
    root,
    () => {},
    () => {},
    snapshot,
    { available: false, open: async () => {} },
    undefined,
    { pollIntervalMs: 60_000, minRetryMs: 60_000, maxRetryMs: 60_000 },
  );
  t.after(() => app.stop());

  await app.start();
  await until(() => Boolean(root.querySelector('[data-session="wi-codex"]')) && !root.querySelector('[data-composer-add-toggle="new"]')?.disabled, 3000, 'nav rendered and online');

  // 1. Sidebar badges: active/budgetLimited have badge, wi-none does NOT
  assert.ok(root.querySelector('[data-session="wi-codex"] [data-sidebar-goal-badge="active"]'));
  assert.ok(root.querySelector('[data-session="wi-codex-budget"] [data-sidebar-goal-badge="budgetLimited"]'));
  assert.equal(root.querySelector('[data-session="wi-none"] [data-sidebar-goal-badge]'), null);

  // 2. Session without goal occupies ZERO DOM space & supports unified '+' menu to arm/submit goal (plus handoff guard)
  root.querySelector('[data-session="wi-none"]').click();
  await until(() => Boolean(root.querySelector('[data-session-compose]')), 3000, 'wi-none rendered');
  const noneSlot = root.querySelector('[data-session-goal-bar]');
  assert.equal(noneSlot.hidden, true);
  assert.equal(noneSlot.innerHTML, '');
  assert.equal(root.querySelector('.session-compose-wrap').classList.contains('has-goal-dock'), false);
  assert.equal(root.querySelector('[data-session-goal-chip]').hidden, true);
  assert.equal(root.querySelector('[data-composer-goal-clear="session"]'), null);

  root.querySelector('[data-composer-add-toggle="session"]').click();
  await until(() => root.querySelector('[data-composer-add-popover="session"]')?.hidden === false, 3000, 'session add popover opened');
  assert.ok(root.querySelector('[data-composer-add-popover="session"] [data-attach]'));
  const sessionGoalItem = root.querySelector('[data-composer-add-goal="session"]');
  assert.equal(sessionGoalItem.dataset.goalAction, 'toggle');
  sessionGoalItem.click();
  await until(() => Boolean(root.querySelector('[data-composer-goal-clear="session"]')), 3000, 'session goal armed chip visible');
  assert.equal(root.querySelector('[data-composer-add-popover="session"]').hidden, true, 'popover closes after toggling goal');
  assert.match(root.querySelector('[data-composer-editor="session"]').dataset.placeholder, /输入目标与验收标准/);

  // Arming handoff clears armed goal draft and disables goal option in '+' menu
  root.querySelector('[data-session-switch-toggle]').click();
  await until(() => Boolean(root.querySelector('[data-handoff-agent="local-claude"]')), 3000, 'handoff palette opened');
  root.querySelector('[data-handoff-agent="local-claude"]').click();
  root.querySelector('[data-handoff-arm]').click();
  await until(() => root.querySelector('[data-session-goal-chip]').hidden === true, 3000, 'handoff clears armed session goal');
  root.querySelector('[data-composer-add-toggle="session"]').click();
  await until(() => root.querySelector('[data-composer-add-popover="session"]')?.hidden === false, 3000, 'session add popover opened during handoff');
  assert.equal(root.querySelector('[data-composer-add-goal="session"]').disabled, true, 'goal option disabled during handoff');
  assert.match(root.querySelector('[data-composer-add-goal="session"]').textContent, /交接中不可用/);
  root.querySelector('[data-session-switch-cancel]').click();
  await until(() => root.querySelector('[data-session-switch-strip]').hidden === true, 3000, 'handoff cancelled');

  // Re-arm session goal via '+' menu and submit plain text to start goal directly
  root.querySelector('[data-composer-add-toggle="session"]').click();
  await until(() => root.querySelector('[data-composer-add-popover="session"]')?.hidden === false, 3000, 'session add popover re-opened');
  root.querySelector('[data-composer-add-goal="session"]').click();
  await until(() => Boolean(root.querySelector('[data-composer-goal-clear="session"]')), 3000, 'session goal re-armed');
  const noneForm = root.querySelector('[data-session-compose]');
  const noneInput = noneForm.querySelector('textarea[name="input"]');
  noneInput.value = '补全所有边界单测并跑绿';
  noneInput.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
  noneForm.dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
  await until(() => Boolean(root.querySelector('[data-goal-dock]')), 3000, 'session goal dock appeared after submitting armed draft');
  const noneSetCall = calls.find(c => c.path === '/api/v1/stages/st-wi-none/goal' && c.method === 'POST');
  assert.deepEqual(noneSetCall.body, { objective: '补全所有边界单测并跑绿' });
  assert.equal(root.querySelector('[data-session-goal-chip]').hidden, true, 'armed chip clears after goal created');

  // Existing active goal in session: '+' menu shows inspect action and opens Goal Dock Bar drawer
  root.querySelector('[data-composer-add-toggle="session"]').click();
  await until(() => root.querySelector('[data-composer-add-popover="session"]')?.hidden === false, 3000, 'session add popover opened with active goal');
  assert.equal(root.querySelector('[data-composer-add-goal="session"]').dataset.goalAction, 'inspect');
  root.querySelector('[data-composer-add-goal="session"]').click();
  await until(() => Boolean(root.querySelector('[data-goal-drawer]')), 3000, 'clicking inspect goal in + menu expands goal dock');
  assert.equal(root.querySelector('[data-composer-add-popover="session"]').hidden, true);

  // 3. Codex active goal: collapsed single row, pause/clear/expand, default permission soft hint, continuation collapse
  root.querySelector('[data-session="wi-codex"]').click();
  await until(() => Boolean(root.querySelector('[data-goal-dock]')), 3000, 'codex goal dock rendered');
  const composeWrap = root.querySelector('.session-compose-wrap');
  assert.equal(composeWrap.classList.contains('has-goal-dock'), true);
  assert.equal(root.querySelector('[data-goal-status]').textContent, '进行中的目标');
  assert.match(root.querySelector('[data-goal-tokens]').textContent, /12\.4k \/ 200k tokens/);
  assert.ok(root.querySelector('[data-goal-clear]'));
  assert.ok(root.querySelector('[data-goal-pause]'));
  assert.ok(root.querySelector('[data-goal-expand]'));
  assert.ok(root.querySelector('[data-goal-perm-hint]'), 'default permission mode shows soft hint');

  // Quick switch permission mode from Goal Bar
  root.querySelector('[data-goal-switch-mode="auto"]').click();
  await until(() => !root.querySelector('[data-goal-perm-hint]'), 3000, 'permission hint disappears after switching to auto');
  assert.ok(calls.some(c => c.path === '/api/v1/stages/st-wi-codex/permission-mode' && c.body?.mode === 'auto'));

  // Historical goalContinuation round #2 is collapsed by default while keeping Diff card accessible (no #N numbering)
  const contRound = root.querySelector('article[data-round="2"]');
  assert.equal(contRound.dataset.goalContCollapsed, 'true');
  assert.match(contRound.textContent, /目标执行/);
  assert.doesNotMatch(contRound.textContent, /目标续跑 #/);
  assert.ok(contRound.querySelector('[data-diff-card="2"]'), 'diff card stays accessible on collapsed continuation round');
  contRound.querySelector('[data-goal-cont-toggle="2"]').click();
  await until(() => !root.querySelector('article[data-round="2"]').hasAttribute('data-goal-cont-collapsed'), 3000, 'continuation round expanded');
  assert.match(root.querySelector('article[data-round="2"]').textContent, /已完成第一轮性能采样与优化/);

  // Latest continuation round #3 stays expanded
  const latestContRound = root.querySelector('article[data-round="3"]');
  assert.equal(latestContRound.hasAttribute('data-goal-cont-collapsed'), false);
  assert.match(latestContRound.textContent, /目标执行/);
  assert.doesNotMatch(latestContRound.textContent, /目标续跑 #/);

  // Expand drawer & edit Codex goal + budget
  root.querySelector('.goal-dock-actions [data-goal-expand]').click();
  await until(() => Boolean(root.querySelector('[data-goal-drawer]')), 3000, 'drawer expanded');
  assert.match(root.querySelector('[data-goal-full-objective]').textContent, /并把基准测试跑绿/);
  root.querySelector('[data-goal-edit-open]').click();
  await until(() => Boolean(root.querySelector('[data-goal-edit-form]')), 3000, 'edit form opened');
  const editForm = root.querySelector('[data-goal-edit-form]');
  editForm.querySelector('[data-goal-edit-objective]').value = '排查并修复全部慢查询';
  editForm.querySelector('[data-goal-edit-budget]').value = '350k';
  editForm.dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
  await until(() => !root.querySelector('[data-goal-edit-form]') && !root.querySelector('[data-goal-pause]')?.disabled, 3000, 'set goal settled');
  const setCall = calls.find(c => c.path === '/api/v1/stages/st-wi-codex/goal' && c.method === 'POST');
  assert.deepEqual(setCall.body, { objective: '排查并修复全部慢查询', tokenBudget: 350_000 });

  // Pause Codex goal
  root.querySelector('[data-goal-pause]').click();
  await until(() => root.querySelector('[data-goal-status]')?.textContent === '已暂停目标', 3000, 'codex paused');
  assert.ok(root.querySelector('[data-goal-resume]'), 'resume button replaces pause button');

  // 4. Codex budgetLimited: focus guard MUST NOT swallow validation errors or active transition
  root.querySelector('[data-session="wi-codex-budget"]').click();
  await until(() => root.querySelector('[data-goal-status]')?.textContent === '预算已用尽', 3000, 'budgetLimited rendered');
  root.querySelector('[data-goal-expand-focus-budget]').click();
  await until(() => Boolean(root.querySelector('[data-goal-raise-form]')), 3000, 'raise budget form visible');
  const raiseInput = root.querySelector('[data-goal-raise-input]');
  raiseInput.focus();
  raiseInput.value = 'invalid-budget';
  root.querySelector('[data-goal-raise-form]').dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
  await until(() => Boolean(root.querySelector('[data-goal-notice]')), 3000, 'validation notice shown even while input focused');
  assert.match(root.querySelector('[data-goal-notice]').textContent, /预算格式无效/);

  const raiseForm = root.querySelector('[data-goal-raise-form]');
  const focusedRaiseInput = raiseForm.querySelector('[data-goal-raise-input]');
  focusedRaiseInput.focus();
  focusedRaiseInput.value = '500k';
  raiseForm.dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
  await until(() => calls.some(c => c.path === '/api/v1/stages/st-wi-codex-budget/goal/resume'), 3000, 'resume with higher budget called');
  const resumeCall = calls.find(c => c.path === '/api/v1/stages/st-wi-codex-budget/goal/resume');
  assert.deepEqual(resumeCall.body, { tokenBudget: 500_000 });
  await until(() => root.querySelector('[data-goal-status]')?.textContent === '进行中的目标', 3000, 'goal dock updates out of budgetLimited even when submitted while focused');

  // 5. Claude active goal: NO pause button, goal_check step rendered, /goal pause rejected cleanly, /goal clear works
  root.querySelector('[data-session="wi-claude"]').click();
  await until(() => root.querySelector('[data-goal-dock]') && root.querySelector('[data-goal-check-step="gc-1"]'), 3000, 'claude goal & check step rendered');
  assert.equal(root.querySelector('[data-goal-pause]'), null, 'Claude MUST NOT render pause button');
  assert.equal(root.querySelector('[data-goal-resume]'), null, 'Claude MUST NOT render resume button');
  assert.match(root.querySelector('[data-goal-check-step="gc-1"]').textContent, /目标校验 #1 未通过 · 仍有 2 个断言失败/);

  const claudeForm = root.querySelector('[data-session-compose]');
  const claudeTextarea = claudeForm.querySelector('textarea[name="input"]');
  claudeTextarea.value = '/goal pause';
  claudeForm.dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
  await until(() => Boolean(root.querySelector('[data-goal-notice]')), 3000, 'claude pause rejected inline');
  assert.match(root.querySelector('[data-goal-notice]').textContent, /不支持暂停目标/);

  claudeTextarea.value = '/goal clear';
  claudeForm.dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
  await until(() => calls.some(c => c.path === '/api/v1/stages/st-wi-claude/goal' && c.method === 'DELETE'), 3000, 'claude clear called');

  // 6. agy running goal: inline 2-step confirmation (no window.confirm, no duplicate notice banner)
  root.querySelector('[data-session="wi-agy"]').click();
  await until(() => root.querySelector('[data-goal-dock]') && root.querySelector('[data-goal-clear]'), 3000, 'agy goal dock rendered');
  assert.equal(root.querySelector('[data-goal-pause]'), null, 'agy MUST NOT render pause button');
  root.querySelector('[data-goal-clear]').click();
  await until(() => Boolean(root.querySelector('[data-goal-confirm-agy]')), 3000, 'inline agy confirmation appeared');
  assert.equal(root.querySelector('[data-goal-notice]'), null, 'agy confirmation MUST NOT render duplicate notice strip');
  root.querySelector('[data-goal-clear-confirm]').click();
  await until(() => calls.some(c => c.path === '/api/v1/stages/st-wi-agy/goal' && c.query.confirmInterrupt === 'true'), 3000, 'agy confirmed interrupt clear');

  // 7. New-session composer: unified '+' menu (attachments + goal, no token budget) + placeholder sync + Escape + 1-click chip off + publish payload
  root.querySelector('[data-new-session]').click();
  await until(() => Boolean(root.querySelector('[data-composer-add-toggle="new"]')), 3000, 'new session + trigger rendered');
  assert.equal(root.querySelector('[data-new-goal-wrap]').hidden, true, 'inactive goal chip occupies zero space');
  assert.equal(root.querySelector('[data-composer-goal-clear="new"]'), null);
  assert.equal(root.querySelector('[data-new-goal-budget]'), null, 'no token budget field in composer');

  // Open '+' menu & close with Escape restoring focus
  const newAddBtn = root.querySelector('[data-composer-add-toggle="new"]');
  newAddBtn.click();
  await until(() => root.querySelector('[data-composer-add-popover="new"]')?.hidden === false, 3000, 'new add popover opened');
  assert.ok(root.querySelector('[data-composer-add-popover="new"] [data-attach]'), 'attachments entry inside + menu');
  assert.equal(root.querySelector('[data-composer-add-goal="new"]').getAttribute('aria-checked'), 'false');
  root.querySelector('[data-composer-add-goal="new"]').dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
  await until(() => root.querySelector('[data-composer-add-popover="new"]')?.hidden === true, 3000, 'Escape closes + popover');
  assert.equal(dom.window.document.activeElement, root.querySelector('[data-composer-add-toggle="new"]'));

  // Activate goal mode via '+' menu -> auto closes popover, updates placeholder, reveals active bottom chip
  root.querySelector('[data-composer-add-toggle="new"]').click();
  await until(() => root.querySelector('[data-composer-add-popover="new"]')?.hidden === false, 3000, 'new add popover re-opened');
  root.querySelector('[data-composer-add-goal="new"]').click();
  await until(() => Boolean(root.querySelector('[data-composer-goal-clear="new"]')), 3000, 'new goal active chip revealed');
  assert.equal(root.querySelector('[data-composer-add-popover="new"]').hidden, true, 'popover closes on goal select');
  assert.equal(root.querySelector('[data-new-goal-wrap]').hidden, false);
  assert.equal(root.querySelector('[data-new-goal-budget]'), null, 'still no token budget field when active');
  assert.match(root.querySelector('[data-composer-editor="new"]').dataset.placeholder, /输入目标与验收标准/);

  const newForm = root.querySelector('[data-session-new]');
  const newMirror = newForm.querySelector('textarea[name="goal"]');
  newMirror.value = '/goal 修复所有 TypeScript 编译错误';
  newMirror.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
  root.querySelector('[data-composer-goal-clear="new"]').click();
  await until(() => root.querySelector('[data-new-goal-wrap]')?.hidden === true, 3000, '1-click chip off disables goal & strips /goal');
  assert.equal(root.querySelector('[data-composer-editor="new"]').textContent, '修复所有 TypeScript 编译错误');

  root.querySelector('[data-composer-add-toggle="new"]').click();
  await until(() => root.querySelector('[data-composer-add-popover="new"]')?.hidden === false, 3000, 'new add popover opened again');
  root.querySelector('[data-composer-add-goal="new"]').click();
  await until(() => Boolean(root.querySelector('[data-composer-goal-clear="new"]')), 3000, 'new goal re-activated');

  newMirror.value = '/goal 修复所有 TypeScript 编译错误';
  newMirror.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
  newForm.dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));

  await until(() => root.querySelector('[data-session="wi-created-goal"]')?.getAttribute('aria-current') === 'true' && Boolean(root.querySelector('[data-goal-dock]')), 3000, 'created goal session selected with goal dock');
  const pubCall = calls.find(c => c.path === '/api/v1/work-items' && c.method === 'POST');
  assert.equal(pubCall.body.title, '修复所有 TypeScript 编译错误');
  assert.equal(pubCall.body.goal, '修复所有 TypeScript 编译错误');
  assert.deepEqual(pubCall.body.goalMode, {
    enabled: true,
    objective: '修复所有 TypeScript 编译错误',
  });
});
