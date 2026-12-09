import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

async function until(predicate, timeout = 3000, label = 'condition') {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const val = predicate();
    if (val) return val;
    await new Promise(r => setTimeout(r, 15));
  }
  throw new Error(`timed out waiting for ${label}`);
}

function setupDom(t) {
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
    url: 'http://add-menu.invalid/',
  });
  if (typeof dom.window.HTMLDialogElement !== 'undefined') {
    dom.window.HTMLDialogElement.prototype.showModal ??= function showModal() { this.setAttribute('open', ''); };
    dom.window.HTMLDialogElement.prototype.close ??= function close() { this.removeAttribute('open'); };
  }
  const keys = [
    'window', 'document', 'Element', 'Node', 'Range', 'Selection',
    'HTMLElement', 'HTMLInputElement', 'HTMLTextAreaElement', 'HTMLSelectElement',
    'HTMLFormElement', 'HTMLButtonElement', 'HTMLDialogElement',
    'FormData', 'Event', 'CustomEvent', 'KeyboardEvent', 'MouseEvent',
    'localStorage', 'AbortController', 'AbortSignal', 'fetch',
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

function makeGoal(objective, overrides = {}) {
  const now = new Date().toISOString();
  return {
    objective,
    status: 'active',
    startedAt: now,
    updatedAt: now,
    capabilities: { supported: true, canPauseResume: false, canEdit: true, supportsTokenBudget: false, stateSync: 'partial' },
    ...overrides,
  };
}

function makeItem(overrides = {}) {
  const id = overrides.id ?? 'wi-add-1';
  const stageId = overrides.stageId ?? `st-${id}`;
  return {
    workItem: {
      id,
      projectId: 'p1',
      title: overrides.title ?? '测试会话',
      goal: overrides.title ?? '测试会话',
      template: 'session',
      status: 'running',
      currentStage: 'develop',
      requestedAgents: { develop: 'local-claude' },
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      ...(overrides.workItem ?? {}),
    },
    stage: {
      id: stageId,
      workItemId: id,
      stage: 'develop',
      status: 'claimed',
      agentId: 'local-claude',
      attempts: 1,
      updatedAt: new Date().toISOString(),
      ...(overrides.stage ?? {}),
    },
    session: {
      state: 'waiting',
      worktree: `/tmp/wt-${id}`,
      branch: 'main',
      permissionMode: 'auto',
      rounds: [],
      pendingInputs: [],
      approvals: [],
      canAccept: false,
      interventions: { total: 0, byCategory: {} },
      ...(overrides.session ?? {}),
    },
  };
}

function makeSnapshot(items, overrides = {}) {
  return {
    available: true,
    project: { id: 'p1', name: 'agent-os', path: '/tmp/repo', isGitRepo: true, currentBranch: 'main', branches: ['main'] },
    projects: [{ id: 'p1', name: 'agent-os', path: '/tmp/repo', isGitRepo: true, currentBranch: 'main', branches: ['main'] }],
    agents: [
      { id: 'local-claude', name: 'Claude', engine: 'claude-code', permissionMode: 'auto', models: [{ value: 'sonnet', label: 'sonnet' }] },
      { id: 'local-codex', name: 'Codex', engine: 'codex', permissionMode: 'auto', models: [{ value: 'gpt-5', label: 'gpt-5' }] },
    ],
    todayInterventions: { called: 0, proactive: 0, acceptance: 0, handoff: 0, escape: 0 },
    engines: [],
    items,
    ...overrides,
  };
}

async function mountApp(t, dom, { snapshot, fetchHandler }) {
  globalThis.fetch = async (url, options = {}) => {
    const parsed = new URL(url);
    const path = parsed.pathname;
    const method = options.method ?? 'GET';
    if (fetchHandler) {
      const handled = await fetchHandler({ url, parsed, path, method, options });
      if (handled !== undefined) return handled;
    }
    if (path === '/api/v1/events' || path.includes('/stream')) {
      return new Response(new ReadableStream({
        start(controller) {
          options.signal?.addEventListener('abort', () => { try { controller.close(); } catch {} }, { once: true });
        },
      }), { headers: { 'content-type': 'text/event-stream' } });
    }
    if (path === '/api/v1/snapshot') return Response.json({ seq: 0, workItems: [] });
    if (path === '/api/v1/cockpit') return Response.json(snapshot);
    if (path.includes('/slash-catalog')) return Response.json({ engine: 'claude-code', skills: [], commands: [], catalogVersion: 'v1' });
    return Response.json({});
  };

  const { CoreClient } = await import('../desktop/src/api.ts');
  const { CockpitApp } = await import('../desktop/src/ui/cockpit.ts');
  const root = dom.window.document.getElementById('root');
  const app = new CockpitApp(
    new CoreClient('http://add-menu.invalid', 'tok'),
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
  return { app, root };
}

test('composer-add-menu pure renderers & composerButton cover idle, active, inspect, handoff priority, goalArmed primary button, and XSS escaping', async () => {
  const { composerAddControlHtml, composerGoalActiveChipHtml } = await import('../desktop/src/ui/composer-add-menu.ts');
  const { composerButton } = await import('../desktop/src/session-switch.ts');

  const idleHtml = composerAddControlHtml({ scope: 'new', open: false, disabled: false, goalArmed: false });
  assert.match(idleHtml, /data-composer-add-toggle="new"/);
  assert.match(idleHtml, /data-composer-add-popover="new"[^>]*hidden/);
  assert.match(idleHtml, /data-attach/);
  assert.doesNotMatch(idleHtml, /data-attach-input/, 'file input must live outside replaceable popover wrapper');
  assert.match(idleHtml, /data-composer-add-goal="new"/);
  assert.match(idleHtml, /aria-checked="false"/);
  assert.doesNotMatch(idleHtml, /Token 预算|data-new-goal-budget/);

  const activeHtml = composerAddControlHtml({ scope: 'new', open: true, disabled: false, goalArmed: true });
  assert.match(activeHtml, /aria-expanded="true"/);
  assert.match(activeHtml, /aria-checked="true"/);
  assert.match(activeHtml, /composer-add-item-check/);

  const inspectHtml = composerAddControlHtml({
    scope: 'session',
    open: true,
    disabled: false,
    goalArmed: false,
    existingGoal: { status: 'active', objective: '<script>alert(1)</script>\nsecond line' },
  });
  assert.match(inspectHtml, /data-goal-action="inspect"/);
  assert.match(inspectHtml, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
  assert.doesNotMatch(inspectHtml, /<script>/);
  assert.match(inspectHtml, /进行中的目标 · 展开查看/);

  // Handoff disabled reason must take precedence over existingGoal
  const handoffWithActiveGoalHtml = composerAddControlHtml({
    scope: 'session',
    open: true,
    disabled: false,
    goalArmed: false,
    existingGoal: { status: 'active', objective: '正在推进的目标' },
    goalDisabledReason: '交接中不可用',
  });
  assert.match(handoffWithActiveGoalHtml, /data-goal-action="disabled"/);
  assert.match(handoffWithActiveGoalHtml, /data-composer-add-disabled="true"/);
  assert.match(handoffWithActiveGoalHtml, /交接中不可用/);
  assert.doesNotMatch(handoffWithActiveGoalHtml, /data-goal-action="inspect"/);

  assert.equal(composerGoalActiveChipHtml({ scope: 'new', active: false, disabled: false }), '');
  const chipHtml = composerGoalActiveChipHtml({ scope: 'session', active: true, disabled: false });
  assert.match(chipHtml, /data-composer-goal-clear="session"/);
  assert.match(chipHtml, /composer-goal-sep/);

  // Running session with goalArmed must never fall back to interrupt
  const emptyArmedBtn = composerButton({ state: 'running', hasContent: false, canInterrupt: true, goalArmed: true });
  assert.equal(emptyArmedBtn.mode, 'idle');
  assert.equal(emptyArmedBtn.type, 'submit');
  assert.equal(emptyArmedBtn.ariaLabel, '设置目标');

  const filledArmedBtn = composerButton({ state: 'running', hasContent: true, canInterrupt: true, goalArmed: true });
  assert.equal(filledArmedBtn.mode, 'send');
  assert.equal(filledArmedBtn.type, 'submit');
  assert.equal(filledArmedBtn.ariaLabel, '设置目标');
});

test('unified + menu DOM: connected file picker uploads via menu on new & session, keyboard nav, popover exclusivity, /goal sync & attachment guard', async t => {
  const dom = setupDom(t);
  const item = makeItem();
  const snapshot = makeSnapshot([item]);
  const calls = [];
  let uploadSeq = 0;

  const { root } = await mountApp(t, dom, {
    snapshot,
    fetchHandler: async ({ path, method }) => {
      calls.push({ method, path });
      if (path === '/api/v1/attachments' && method === 'POST') {
        uploadSeq += 1;
        return Response.json({ id: `att-${uploadSeq}`, kind: 'file', name: `notes-${uploadSeq}.txt`, mime: 'text/plain', size: 5 }, { status: 201 });
      }
      return undefined;
    },
  });

  await until(() => Boolean(root.querySelector('[data-composer-add-toggle="new"]')) && !root.querySelector('[data-composer-add-toggle="new"]').disabled, 3000, 'new composer online');

  // 1. ArrowDown on '+' opens popover and focuses first item; ArrowDown/ArrowUp cycle menu items
  const newToggle = root.querySelector('[data-composer-add-toggle="new"]');
  newToggle.focus();
  newToggle.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true }));
  await until(() => root.querySelector('[data-composer-add-popover="new"]')?.hidden === false, 3000, 'ArrowDown opens popover');
  const attachItem = root.querySelector('[data-composer-add-popover="new"] [data-attach]');
  const goalItem = root.querySelector('[data-composer-add-popover="new"] [data-composer-add-goal="new"]');
  assert.equal(dom.window.document.activeElement, attachItem, 'first menu item receives focus');
  attachItem.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true }));
  assert.equal(dom.window.document.activeElement, goalItem, 'ArrowDown moves focus to goal item');
  goalItem.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true, cancelable: true }));
  assert.equal(dom.window.document.activeElement, attachItem, 'ArrowUp moves focus back to attach item');

  // 2. P1-1: Clicking '图片与文件' on NEW clicks a STILL-CONNECTED file input and dispatching change uploads once
  assert.equal(root.querySelector('[data-composer-add-wrap="new"] [data-attach-input]'), null, 'file input is outside replaceable add wrap');
  const clickedInputs = [];
  const origInputClick = dom.window.HTMLInputElement.prototype.click;
  dom.window.HTMLInputElement.prototype.click = function interceptedClick() {
    clickedInputs.push(this);
    return origInputClick.call(this);
  };
  t.after(() => { dom.window.HTMLInputElement.prototype.click = origInputClick; });

  attachItem.click();
  assert.equal(root.querySelector('[data-composer-add-popover="new"]').hidden, true, 'popover closes after triggering file picker');
  assert.equal(clickedInputs.length, 1, 'exactly one file input clicked for new composer');
  assert.equal(clickedInputs[0].isConnected, true, 'clicked file input remains connected after popover closes');
  const newFile = new dom.window.File(['hello-new'], 'notes-1.txt', { type: 'text/plain' });
  Object.defineProperty(clickedInputs[0], 'files', { value: [newFile], configurable: true });
  clickedInputs[0].dispatchEvent(new dom.window.Event('change', { bubbles: true }));
  await until(() => Boolean(root.querySelector('[data-composer-attachments="new"] .composer-attachment[data-state="ready"]')), 3000, 'new attachment uploaded via + menu');
  assert.equal(calls.filter(c => c.path === '/api/v1/attachments' && c.method === 'POST').length, 1, 'new composer uploaded once');

  // 3. Outside click closes popover; opening Agent popover closes '+' popover
  root.querySelector('[data-composer-add-toggle="new"]').click();
  await until(() => root.querySelector('[data-composer-add-popover="new"]')?.hidden === false, 3000, 'popover opened before outside click');
  root.querySelector('.cockpit-new-head').click();
  await until(() => root.querySelector('[data-composer-add-popover="new"]')?.hidden === true, 3000, 'outside click closes popover');

  root.querySelector('[data-composer-add-toggle="new"]').click();
  await until(() => root.querySelector('[data-composer-add-popover="new"]')?.hidden === false, 3000, 'popover opened before agent toggle');
  root.querySelector('[data-agent-toggle]').click();
  await until(() => root.querySelector('[data-composer-add-popover="new"]')?.hidden === true && root.querySelector('[data-agent-popover]')?.hidden === false, 3000, 'opening agent popover closes + popover');
  root.querySelector('[data-composer-add-toggle="new"]').click();
  await until(() => root.querySelector('[data-composer-add-popover="new"]')?.hidden === false && root.querySelector('[data-agent-popover]')?.hidden === true, 3000, 'opening + popover closes agent popover');

  // 4. Switching to a session closes '+' popover & tests session /goal bidirectional sync
  root.querySelector('[data-session="wi-add-1"]').click();
  await until(() => Boolean(root.querySelector('[data-composer-add-toggle="session"]')), 3000, 'session rendered');
  assert.equal(root.querySelector('[data-composer-add-popover="session"]').hidden, true, 'session + popover starts closed');

  const sessionInput = root.querySelector('[data-session-compose] textarea[name="input"]');
  sessionInput.value = '/goal 梳理全部边界用例';
  sessionInput.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
  await until(() => Boolean(root.querySelector('[data-composer-goal-clear="session"]')), 3000, 'typing /goal in session reveals active chip');
  assert.match(root.querySelector('[data-composer-editor="session"]').dataset.placeholder, /输入目标与验收标准/);

  root.querySelector('[data-composer-goal-clear="session"]').click();
  await until(() => root.querySelector('[data-session-goal-chip]').hidden === true, 3000, 'clicking chip off strips /goal in session');
  assert.equal(root.querySelector('[data-composer-editor="session"]').textContent, '梳理全部边界用例');
  assert.equal(sessionInput.value, '梳理全部边界用例');

  // 5. P1-1 on SESSION: click '+' -> '图片与文件', dispatch change on ACTUAL clicked input, verify upload & attachment guard
  clickedInputs.length = 0;
  root.querySelector('[data-composer-add-toggle="session"]').click();
  await until(() => root.querySelector('[data-composer-add-popover="session"]')?.hidden === false, 3000, 'session popover opened for attach');
  root.querySelector('[data-composer-add-popover="session"] [data-attach]').click();
  assert.equal(root.querySelector('[data-composer-add-popover="session"]').hidden, true, 'session popover closes after attach click');
  assert.equal(clickedInputs.length, 1, 'session attach clicked one file input');
  assert.equal(clickedInputs[0].isConnected, true, 'session clicked file input remains connected');
  const sessionFile = new dom.window.File(['hello-session'], 'notes-2.txt', { type: 'text/plain' });
  Object.defineProperty(clickedInputs[0], 'files', { value: [sessionFile], configurable: true });
  clickedInputs[0].dispatchEvent(new dom.window.Event('change', { bubbles: true }));
  await until(() => Boolean(root.querySelector('[data-composer-attachments="wi-add-1"] .composer-attachment[data-state="ready"]')), 3000, 'session attachment uploaded via + menu');
  assert.equal(calls.filter(c => c.path === '/api/v1/attachments' && c.method === 'POST').length, 2, 'session composer uploaded once');

  root.querySelector('[data-composer-add-toggle="session"]').click();
  await until(() => root.querySelector('[data-composer-add-popover="session"]')?.hidden === false, 3000, 'session popover opened');
  root.querySelector('[data-composer-add-goal="session"]').click();
  await until(() => Boolean(root.querySelector('[data-composer-goal-clear="session"]')), 3000, 'session goal armed');

  root.querySelector('[data-session-compose]').dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
  await until(() => !root.querySelector('[data-cockpit-feedback]').hidden, 3000, 'attachment guard feedback shown');
  assert.match(root.querySelector('[data-cockpit-feedback]').textContent, /移除待上传附件/);
  assert.ok(root.querySelector('[data-composer-attachments="wi-add-1"] .composer-attachment[data-state="ready"]'), 'pending attachment preserved');
  assert.equal(calls.some(c => c.path.endsWith('/goal')), false, 'no /goal request sent when attachments exist');
});

test('P1-2: failed goal submit preserves draft and armed mode; in-flight success does not clobber newer draft or another session', async t => {
  const dom = setupDom(t);
  const itemA = makeItem({ id: 'wi-a', stageId: 'st-a', title: '会话 A' });
  const itemB = makeItem({ id: 'wi-b', stageId: 'st-b', title: '会话 B' });
  const itemC = makeItem({ id: 'wi-c', stageId: 'st-c', title: '会话 C' });
  const itemD = makeItem({ id: 'wi-d', stageId: 'st-d', title: '会话 D' });
  const snapshot = makeSnapshot([itemA, itemB, itemC, itemD]);

  let goalMode = 'fail409';
  let resolveDeferredGoal = null;
  const goalPayloads = [];
  const inputPayloads = [];

  const { root } = await mountApp(t, dom, {
    snapshot,
    fetchHandler: async ({ path, method, options }) => {
      if (path === '/api/v1/cockpit') return Response.json(snapshot);
      if (path.endsWith('/input') && method === 'POST') {
        inputPayloads.push({ path, body: JSON.parse(options.body ?? '{}') });
        return Response.json({ ok: true });
      }
      if (path.endsWith('/goal') && method === 'POST') {
        const body = JSON.parse(options.body ?? '{}');
        goalPayloads.push({ path, body });
        if (goalMode === 'fail409') {
          return Response.json({ error: '当前存在目标冲突' }, { status: 409 });
        }
        const targetItem = path.includes('st-d') ? itemD : path.includes('st-c') ? itemC : path.includes('st-b') ? itemB : itemA;
        if (goalMode === 'defer') {
          return await new Promise(resolve => {
            resolveDeferredGoal = () => {
              targetItem.session.goal = makeGoal(body.objective);
              resolve(Response.json({ ok: true, goal: targetItem.session.goal }));
            };
          });
        }
        targetItem.session.goal = makeGoal(body.objective);
        return Response.json({ ok: true, goal: targetItem.session.goal });
      }
      return undefined;
    },
  });

  await until(() => Boolean(root.querySelector('[data-session="wi-a"]')), 3000, 'session A listed');
  root.querySelector('[data-session="wi-a"]').click();
  await until(() => Boolean(root.querySelector('[data-composer-add-toggle="session"]')), 3000, 'session A rendered');

  // 1. Menu-armed submit returning HTTP 409 must keep draft text & armed chip
  root.querySelector('[data-composer-add-toggle="session"]').click();
  await until(() => root.querySelector('[data-composer-add-popover="session"]')?.hidden === false, 3000, 'popover open');
  root.querySelector('[data-composer-add-goal="session"]').click();
  await until(() => Boolean(root.querySelector('[data-composer-goal-clear="session"]')), 3000, 'goal armed');

  const inputA = root.querySelector('[data-session-compose] textarea[name="input"]');
  inputA.value = '把所有边界测试修绿';
  inputA.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
  root.querySelector('[data-session-compose]').dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));

  await until(() => !root.querySelector('[data-cockpit-feedback]')?.hidden, 3000, '409 error shown');
  assert.match(root.querySelector('[data-cockpit-feedback]').textContent, /当前存在目标冲突/);
  assert.equal(root.querySelector('[data-session-compose] textarea[name="input"]').value, '把所有边界测试修绿', 'draft preserved after 409');
  assert.equal(root.querySelector('[data-composer-editor="session"]').textContent, '把所有边界测试修绿', 'editor preserved after 409');
  assert.ok(root.querySelector('[data-composer-goal-clear="session"]'), 'armed chip preserved after 409');

  // 2. Explicit `/goal ...` returning HTTP 409 also preserves draft
  root.querySelector('[data-composer-goal-clear="session"]').click();
  await until(() => root.querySelector('[data-session-goal-chip]').hidden === true, 3000, 'chip cleared');
  const inputAfterClear = root.querySelector('[data-session-compose] textarea[name="input"]');
  inputAfterClear.value = '/goal 显式命令目标保留';
  inputAfterClear.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
  root.querySelector('[data-session-compose]').dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));

  await until(() => !root.querySelector('[data-cockpit-feedback]')?.hidden, 3000, '409 error shown for /goal');
  assert.equal(root.querySelector('[data-session-compose] textarea[name="input"]').value, '/goal 显式命令目标保留', '/goal draft preserved after 409');
  assert.ok(root.querySelector('[data-composer-goal-clear="session"]'), '/goal chip preserved after 409');

  // 3. In-flight goal submit on A while user switches to B and types in B must NOT clear B's editor
  goalMode = 'defer';
  root.querySelector('[data-session-compose]').dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
  await until(() => typeof resolveDeferredGoal === 'function', 3000, 'deferred goal request in flight');

  root.querySelector('[data-session="wi-b"]').click();
  await until(() => root.querySelector('[data-composer-attachments="wi-b"]'), 3000, 'switched to session B');
  const inputB = root.querySelector('[data-session-compose] textarea[name="input"]');
  inputB.value = '会话 B 正在写的消息';
  inputB.dispatchEvent(new dom.window.Event('input', { bubbles: true }));

  resolveDeferredGoal();
  await until(() => Boolean(itemA.session.goal), 3000, 'session A goal resolved');
  await new Promise(r => setTimeout(r, 40));

  assert.equal(root.querySelector('[data-session-compose] textarea[name="input"]').value, '会话 B 正在写的消息', 'session B textarea untouched');
  assert.equal(root.querySelector('[data-composer-editor="session"]').textContent, '会话 B 正在写的消息', 'session B editor untouched');

  // Switch back to A: its submitted draft and armed state are cleanly cleared
  root.querySelector('[data-session="wi-a"]').click();
  await until(() => root.querySelector('[data-composer-attachments="wi-a"]'), 3000, 'switched back to session A');
  assert.equal(root.querySelector('[data-session-compose] textarea[name="input"]').value, '', 'session A submitted draft cleared');
  assert.equal(root.querySelector('[data-session-goal-chip]').hidden, true, 'session A armed chip cleared');

  // 4. In-flight goal submit A on B: user cancels ×, re-arms goal mode, types B ->
  //    when A resolves, BOTH B's text AND armed chip MUST survive, and submitting B MUST NOT send /input!
  root.querySelector('[data-session="wi-b"]').click();
  await until(() => root.querySelector('[data-composer-attachments="wi-b"]'), 3000, 'switched to session B for in-flight edit test');
  let resolveGoalB = null;
  goalMode = 'defer';
  root.querySelector('[data-composer-add-toggle="session"]').click();
  await until(() => root.querySelector('[data-composer-add-popover="session"]')?.hidden === false, 3000, 'popover open on B');
  root.querySelector('[data-composer-add-goal="session"]').click();
  await until(() => Boolean(root.querySelector('[data-composer-goal-clear="session"]')), 3000, 'goal armed on B');

  const inputB2 = root.querySelector('[data-session-compose] textarea[name="input"]');
  inputB2.value = '目标 A';
  inputB2.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
  resolveDeferredGoal = null;
  root.querySelector('[data-session-compose]').dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
  await until(() => typeof resolveDeferredGoal === 'function', 3000, 'goal B in flight');
  resolveGoalB = resolveDeferredGoal;

  // Cancel ×, re-arm goal mode, type B, and trigger goalBusy submit while A is still in flight
  root.querySelector('[data-composer-goal-clear="session"]').click();
  await until(() => root.querySelector('[data-session-goal-chip]').hidden === true, 3000, 'disarmed during in-flight');
  root.querySelector('[data-composer-add-toggle="session"]').click();
  await until(() => root.querySelector('[data-composer-add-popover="session"]')?.hidden === false, 3000, 're-open popover during in-flight');
  root.querySelector('[data-composer-add-goal="session"]').click();
  await until(() => Boolean(root.querySelector('[data-composer-goal-clear="session"]')), 3000, 're-armed during in-flight');

  const inputBRe = root.querySelector('[data-session-compose] textarea[name="input"]');
  inputBRe.value = '目标 B';
  inputBRe.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
  root.querySelector('[data-session-compose]').dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
  assert.equal(root.querySelector('[data-session-compose] textarea[name="input"]').value, '目标 B', 'goalBusy rejection preserves newer draft');

  // Original in-flight A resolves -> must NOT clear B's text OR disarm B's goal chip
  resolveGoalB();
  await until(() => Boolean(itemB.session.goal), 3000, 'goal A resolved on session B');
  await new Promise(r => setTimeout(r, 40));
  assert.equal(root.querySelector('[data-session-compose] textarea[name="input"]').value, '目标 B', 'in-flight resolution does not clobber newer draft');
  assert.equal(root.querySelector('[data-composer-editor="session"]').textContent, '目标 B', 'editor keeps newer draft');
  assert.ok(root.querySelector('[data-composer-goal-clear="session"]'), 'armed chip for B survives A completion');

  // Submitting B now must hit active-goal conflict guard, NOT send POST /stages/:id/input
  root.querySelector('[data-session-compose]').dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
  await until(() => !root.querySelector('[data-cockpit-feedback]')?.hidden, 3000, 'conflict shown instead of sending B as normal input');
  assert.match(root.querySelector('[data-cockpit-feedback]').textContent, /此会话已有进行中的目标/);
  assert.equal(inputPayloads.length, 0, 'must NOT silently convert B into POST /stages/:id/input');

  // 5. Appending a single trailing newline while in flight must NOT be treated as unchanged via trim()
  root.querySelector('[data-session="wi-c"]').click();
  await until(() => root.querySelector('[data-composer-attachments="wi-c"]'), 3000, 'switched to session C');
  root.querySelector('[data-composer-add-toggle="session"]').click();
  await until(() => root.querySelector('[data-composer-add-popover="session"]')?.hidden === false, 3000, 'popover open on C');
  root.querySelector('[data-composer-add-goal="session"]').click();
  await until(() => Boolean(root.querySelector('[data-composer-goal-clear="session"]')), 3000, 'goal armed on C');

  const inputC = root.querySelector('[data-session-compose] textarea[name="input"]');
  inputC.value = '目标 C';
  inputC.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
  resolveDeferredGoal = null;
  root.querySelector('[data-session-compose]').dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
  await until(() => typeof resolveDeferredGoal === 'function', 3000, 'goal C in flight');
  const resolveGoalC = resolveDeferredGoal;

  inputC.value = '目标 C\n';
  inputC.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
  resolveGoalC();
  await until(() => Boolean(itemC.session.goal), 3000, 'goal C resolved');
  await new Promise(r => setTimeout(r, 40));
  assert.equal(root.querySelector('[data-session-compose] textarea[name="input"]').value, '目标 C\n', 'trailing newline edit survives in-flight completion');
  assert.ok(root.querySelector('[data-composer-goal-clear="session"]'), 'armed chip survives trailing newline edit');

  // 6. Cursor movement alone (ArrowLeft / editor click) while `/goal D` is in flight MUST NOT bump draft rev:
  //    when `/goal D` resolves, draft clears cleanly so it cannot be accidentally re-submitted
  root.querySelector('[data-session="wi-d"]').click();
  await until(() => root.querySelector('[data-composer-attachments="wi-d"]'), 3000, 'switched to session D');
  const inputD = root.querySelector('[data-session-compose] textarea[name="input"]');
  const editorD = root.querySelector('[data-composer-editor="session"]');
  inputD.value = '/goal 光标移动不阻断清空';
  inputD.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
  const goalCallsBeforeD = goalPayloads.length;
  resolveDeferredGoal = null;
  root.querySelector('[data-session-compose]').dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
  await until(() => typeof resolveDeferredGoal === 'function', 3000, 'goal D in flight');
  const resolveGoalD = resolveDeferredGoal;

  // Move caret via ArrowLeft keyup + click inside editor without modifying text
  editorD.click();
  editorD.dispatchEvent(new dom.window.KeyboardEvent('keyup', { key: 'ArrowLeft', bubbles: true }));
  inputD.dispatchEvent(new dom.window.KeyboardEvent('keyup', { key: 'ArrowLeft', bubbles: true }));

  resolveGoalD();
  await until(() => root.querySelector('[data-session-compose] textarea[name="input"]').value === '', 3000, 'draft clears after success despite caret movement');
  assert.equal(root.querySelector('[data-composer-editor="session"]').textContent, '', 'editor cleared cleanly');
  assert.equal(root.querySelector('[data-session-goal-chip]').hidden, true, 'goal chip hidden after success');
  assert.equal(root.querySelector('[data-session-primary]').disabled, true, 'primary button disabled after clear');
  // Re-submitting empty form does not send a duplicate /goal request
  root.querySelector('[data-session-compose]').dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
  await new Promise(r => setTimeout(r, 30));
  assert.equal(goalPayloads.length, goalCallsBeforeD + 1, 'no duplicate /goal request sent');

  // 7. Programmatic mirror textarea assignment WITHOUT dispatching input (visible editor still holds old text):
  //    clicking editor & pressing ArrowLeft while in flight must NOT restore old text or prevent clearing on success
  inputD.value = '/goal 旧目标内容';
  inputD.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
  assert.equal(editorD.textContent, '/goal 旧目标内容');
  // Assign new value directly to mirror textarea without firing input event
  inputD.value = '/goal 新目标内容';
  const goalCallsBeforeD2 = goalPayloads.length;
  resolveDeferredGoal = null;
  root.querySelector('[data-session-compose]').dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
  await until(() => typeof resolveDeferredGoal === 'function', 3000, 'mirror-only goal D2 in flight');
  const resolveGoalD2 = resolveDeferredGoal;

  editorD.click();
  editorD.dispatchEvent(new dom.window.KeyboardEvent('keyup', { key: 'ArrowLeft', bubbles: true }));
  inputD.dispatchEvent(new dom.window.KeyboardEvent('keyup', { key: 'ArrowLeft', bubbles: true }));

  resolveGoalD2();
  await until(() => root.querySelector('[data-session-compose] textarea[name="input"]').value === '', 3000, 'mirror-assigned draft clears after success despite caret movement');
  assert.equal(root.querySelector('[data-composer-editor="session"]').textContent, '', 'visible editor cleared after mirror-assigned submit');
  assert.equal(root.querySelector('[data-session-primary]').disabled, true, 'primary button disabled after mirror-assigned clear');
  root.querySelector('[data-session-compose]').dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
  await new Promise(r => setTimeout(r, 30));
  assert.equal(goalPayloads.length, goalCallsBeforeD2 + 1, 'only one /goal POST sent');
  assert.equal(goalPayloads.at(-1).body.objective, '新目标内容');
});

test('P1-3: remote active goal arriving via polling never silently converts armed goal draft into normal /input', async t => {
  const dom = setupDom(t);
  const item = makeItem();
  const snapshot = makeSnapshot([item]);
  const calls = [];

  const { app, root } = await mountApp(t, dom, {
    snapshot,
    fetchHandler: async ({ path, method, options }) => {
      calls.push({ method, path, body: options?.body ? JSON.parse(options.body) : undefined });
      if (path === '/api/v1/cockpit') return Response.json(snapshot);
      if (path.endsWith('/goal') && method === 'POST') {
        const body = JSON.parse(options?.body ?? '{}');
        item.session.goal = makeGoal(body.objective);
        return Response.json({ ok: true, goal: item.session.goal });
      }
      return undefined;
    },
  });

  await until(() => Boolean(root.querySelector('[data-session="wi-add-1"]')), 3000, 'session listed');
  root.querySelector('[data-session="wi-add-1"]').click();
  await until(() => Boolean(root.querySelector('[data-composer-add-toggle="session"]')), 3000, 'session rendered');

  // Arm goal via '+' menu and write draft
  root.querySelector('[data-composer-add-toggle="session"]').click();
  await until(() => root.querySelector('[data-composer-add-popover="session"]')?.hidden === false, 3000, 'popover opened');
  root.querySelector('[data-composer-add-goal="session"]').click();
  await until(() => Boolean(root.querySelector('[data-composer-goal-clear="session"]')), 3000, 'goal armed');

  const input = root.querySelector('[data-session-compose] textarea[name="input"]');
  input.value = '原本打算设成目标的内容';
  input.dispatchEvent(new dom.window.Event('input', { bubbles: true }));

  // Another client creates an active goal and poll refreshes
  item.session.goal = makeGoal('远端客户端新建的活跃目标');
  await app.refresh();

  // Armed chip & draft must remain intact
  assert.ok(root.querySelector('[data-composer-goal-clear="session"]'), 'armed chip still visible after remote goal poll');
  assert.equal(root.querySelector('[data-session-compose] textarea[name="input"]').value, '原本打算设成目标的内容');

  // Submitting must NOT send /input or /goal; must warn user and expand Dock
  root.querySelector('[data-session-compose]').dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
  await until(() => !root.querySelector('[data-cockpit-feedback]')?.hidden, 3000, 'conflict warning displayed');
  assert.match(root.querySelector('[data-cockpit-feedback]').textContent, /此会话已有进行中的目标/);
  assert.equal(calls.some(c => c.path.endsWith('/input')), false, 'must NOT send POST /stages/:id/input');
  assert.equal(calls.some(c => c.path.endsWith('/goal')), false, 'must NOT send POST /stages/:id/goal');
  assert.equal(root.querySelector('[data-session-compose] textarea[name="input"]').value, '原本打算设成目标的内容', 'draft preserved');
  assert.ok(root.querySelector('[data-goal-dock] [data-goal-edit-open], [data-goal-dock] .goal-dock-body'), 'Goal Dock expanded for inspection/editing');

  // Clicking bottom-bar '目标 ×' explicitly disarms goal mode, clears error, and preserves draft
  root.querySelector('[data-composer-goal-clear="session"]').click();
  await until(() => root.querySelector('[data-session-goal-chip]').hidden === true, 3000, 'armed chip dismissed');
  assert.equal(root.querySelector('[data-cockpit-feedback]').hidden, true, 'conflict warning cleared on disarm');
  assert.equal(root.querySelector('[data-session-compose] textarea[name="input"]').value, '原本打算设成目标的内容', 'draft still available to send normally');

  // P1-3(b): Menu-armed + `/goal A` must ALSO be blocked when remote active goal B arrives (must NOT overwrite B!)
  item.session.goal = undefined;
  await app.refresh();
  root.querySelector('[data-composer-add-toggle="session"]').click();
  await until(() => root.querySelector('[data-composer-add-popover="session"]')?.hidden === false, 3000, 'popover opened for /goal conflict');
  root.querySelector('[data-composer-add-goal="session"]').click();
  await until(() => Boolean(root.querySelector('[data-composer-goal-clear="session"]')), 3000, 'goal armed for /goal conflict');

  const input2 = root.querySelector('[data-session-compose] textarea[name="input"]');
  input2.value = '/goal 菜单预备后又加前缀的目标 A';
  input2.dispatchEvent(new dom.window.Event('input', { bubbles: true }));

  item.session.goal = makeGoal('远端活跃目标 B');
  await app.refresh();

  root.querySelector('[data-session-compose]').dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
  await until(() => !root.querySelector('[data-cockpit-feedback]')?.hidden, 3000, 'conflict warning shown for armed + /goal');
  assert.match(root.querySelector('[data-cockpit-feedback]').textContent, /此会话已有进行中的目标/);
  assert.equal(calls.some(c => c.path.endsWith('/goal')), false, 'armed + /goal must NOT overwrite remote active goal B');
  assert.equal(calls.some(c => c.path.endsWith('/input')), false, 'armed + /goal must NOT send /input');

  // Disarming menu mode and explicitly typing `/goal ...` on an active goal session STILL works for intentional updates
  root.querySelector('[data-composer-goal-clear="session"]').click();
  await until(() => root.querySelector('[data-session-goal-chip]').hidden === true, 3000, 'disarmed before explicit /goal update');
  const input3 = root.querySelector('[data-session-compose] textarea[name="input"]');
  input3.value = '/goal 用户主动更新后的目标 C';
  input3.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
  root.querySelector('[data-session-compose]').dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
  await until(() => calls.some(c => c.path.endsWith('/goal')) && root.querySelector('[data-session-compose] textarea[name="input"]').value === '', 3000, 'explicit un-armed /goal updates active goal and clears draft');
  assert.equal(calls.find(c => c.path.endsWith('/goal')).body.objective, '用户主动更新后的目标 C');
});

test('P1-4: running session with armed empty goal disables primary button instead of interrupting current turn', async t => {
  const dom = setupDom(t);
  const item = makeItem({ session: { state: 'running' } });
  const snapshot = makeSnapshot([item]);
  const calls = [];

  const { root } = await mountApp(t, dom, {
    snapshot,
    fetchHandler: async ({ path, method }) => {
      calls.push({ method, path });
      if (path === '/api/v1/cockpit') return Response.json(snapshot);
      return undefined;
    },
  });

  await until(() => Boolean(root.querySelector('[data-session="wi-add-1"]')), 3000, 'session listed');
  root.querySelector('[data-session="wi-add-1"]').click();
  await until(() => Boolean(root.querySelector('[data-session-primary]')), 3000, 'session rendered');

  // Normally a running session with empty input offers interrupt
  const btn = root.querySelector('[data-session-primary]');
  assert.equal(btn.dataset.mode, 'interrupt');
  assert.equal(btn.disabled, false);

  // Arm goal with empty input -> idle/disabled submit with aria-label='设置目标', NOT interrupt
  root.querySelector('[data-composer-add-toggle="session"]').click();
  await until(() => root.querySelector('[data-composer-add-popover="session"]')?.hidden === false, 3000, 'popover open');
  root.querySelector('[data-composer-add-goal="session"]').click();
  await until(() => Boolean(root.querySelector('[data-composer-goal-clear="session"]')), 3000, 'goal armed');

  assert.equal(btn.dataset.mode, 'idle', 'empty armed goal uses idle mode instead of interrupt');
  assert.equal(btn.type, 'submit');
  assert.equal(btn.disabled, true, 'empty armed goal disables primary button');
  assert.equal(btn.getAttribute('aria-label'), '设置目标');
  btn.click();
  await new Promise(r => setTimeout(r, 30));
  assert.equal(calls.some(c => c.path.includes('/takeover') || c.path.includes('/interrupt')), false, 'must NOT interrupt running turn');

  // Typing text switches primary button to send
  const input = root.querySelector('[data-session-compose] textarea[name="input"]');
  input.value = '跑完所有测试';
  input.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
  assert.equal(btn.dataset.mode, 'send');
  assert.equal(btn.disabled, false);
  assert.equal(btn.getAttribute('aria-label'), '设置目标');

  // Clearing text & disarming goal restores normal interrupt button
  input.value = '';
  input.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
  root.querySelector('[data-composer-goal-clear="session"]').click();
  await until(() => root.querySelector('[data-session-goal-chip]').hidden === true, 3000, 'goal disarmed');
  assert.equal(btn.dataset.mode, 'interrupt', 'disarming empty goal restores interrupt mode');
  assert.equal(btn.disabled, false);
});

test('P2-1, P2-2, P2-3, P2-4 & P3-1: handoff priority, paste/attach guard, focus & disable lifecycle, tight-viewport positioning, and stale cleanup', async t => {
  const dom = setupDom(t);
  const item = makeItem({
    session: {
      goal: makeGoal('已有活跃目标'),
    },
  });
  const snapshot = makeSnapshot([item], { agents: [] });
  const calls = [];

  const { app, root } = await mountApp(t, dom, {
    snapshot,
    fetchHandler: async ({ path, method }) => {
      calls.push({ method, path });
      if (path === '/api/v1/cockpit') return Response.json(snapshot);
      if (path === '/api/v1/attachments' && method === 'POST') {
        return Response.json({ id: 'att-bad', kind: 'file', name: 'pasted.png', mime: 'image/png', size: 4 }, { status: 201 });
      }
      return undefined;
    },
  });

  // P2-2: New session with 0 available agents disables '+', hidden file input, and blocks pasted/dropped files while allowing text draft
  await until(() => Boolean(root.querySelector('[data-composer-add-toggle="new"]')), 3000, 'new composer rendered');
  assert.equal(root.querySelector('[data-composer-add-toggle="new"]').disabled, true, '+ trigger disabled with 0 agents');
  assert.equal(root.querySelector('[data-session-new] [data-attach-input]').disabled, true, 'hidden file input disabled with 0 agents');
  const newEditor = root.querySelector('[data-composer-editor="new"]');
  assert.equal(newEditor.getAttribute('contenteditable'), 'true', 'plain text editor remains editable');

  const pasteFile = new dom.window.File(['png'], 'pasted.png', { type: 'image/png' });
  const pasteEvent = new dom.window.Event('paste', { bubbles: true, cancelable: true });
  Object.defineProperty(pasteEvent, 'clipboardData', {
    value: { files: [pasteFile], items: [], types: ['Files'] },
  });
  newEditor.dispatchEvent(pasteEvent);
  await new Promise(r => setTimeout(r, 30));
  assert.equal(calls.some(c => c.path === '/api/v1/attachments'), false, 'pasting file blocked when no agents available');

  // Restore agents and switch to session
  snapshot.agents = [
    { id: 'local-claude', name: 'Claude', engine: 'claude-code', permissionMode: 'auto', models: [{ value: 'sonnet', label: 'sonnet' }] },
    { id: 'local-codex', name: 'Codex', engine: 'codex', permissionMode: 'auto', models: [{ value: 'gpt-5', label: 'gpt-5' }] },
  ];
  await app.refresh();
  root.querySelector('[data-session="wi-add-1"]').click();
  await until(() => Boolean(root.querySelector('[data-composer-add-toggle="session"]')), 3000, 'session rendered');

  // P2-1: Active goal + armed handoff disables goal row and does NOT expand Dock
  root.querySelector('[data-session-switch-toggle]').click();
  await until(() => Boolean(root.querySelector('[data-handoff-agent="local-codex"]')), 3000, 'handoff palette opened');
  root.querySelector('[data-handoff-agent="local-codex"]').click();
  root.querySelector('[data-handoff-arm]').click();
  await until(() => Boolean(root.querySelector('[data-session-switch-cancel]')), 3000, 'handoff armed');
  root.querySelector('[data-composer-add-toggle="session"]').click();
  await until(() => root.querySelector('[data-composer-add-popover="session"]')?.hidden === false, 3000, 'popover opened during handoff');
  const handoffGoalBtn = root.querySelector('[data-composer-add-goal="session"]');
  assert.equal(handoffGoalBtn.disabled, true, 'goal item disabled during handoff even with active goal');
  assert.equal(handoffGoalBtn.dataset.goalAction, 'disabled');
  assert.match(handoffGoalBtn.textContent, /交接中不可用/);
  handoffGoalBtn.click();
  assert.equal(root.querySelector('[data-goal-dock] [data-goal-edit-open]'), null, 'clicking disabled goal item does not expand Dock');
  root.querySelector('[data-session-switch-cancel]').click();
  await until(() => !root.querySelector('[data-session-switch-cancel]'), 3000, 'handoff cancelled');

  // P2-3(a): Open '+' menu, focus goal item, poll changes goal objective AND transitions running -> waiting ->
  //          menu stays open & keyboard focus MUST stay inside the open menu (not stolen by editor auto-focus!)
  item.session.state = 'running';
  await app.refresh();
  root.querySelector('[data-composer-add-toggle="session"]').click();
  await until(() => root.querySelector('[data-composer-add-popover="session"]')?.hidden === false, 3000, 'popover opened before poll');
  root.querySelector('[data-composer-add-goal="session"]').focus();
  assert.equal(dom.window.document.activeElement, root.querySelector('[data-composer-add-goal="session"]'));

  item.session.goal = { ...item.session.goal, objective: '轮询更新后的目标文案', updatedAt: new Date(Date.now() + 1000).toISOString() };
  await app.refresh();
  assert.equal(root.querySelector('[data-composer-add-popover="session"]').hidden, false, 'menu remains open after goal text update');
  assert.equal(dom.window.document.activeElement, root.querySelector('[data-composer-add-goal="session"]'), 'focus restored onto goal menu item after innerHTML update');

  item.session.state = 'waiting';
  await app.refresh();
  assert.equal(root.querySelector('[data-composer-add-popover="session"]').hidden, false, 'menu remains open after running->waiting transition');
  assert.equal(dom.window.document.activeElement, root.querySelector('[data-composer-add-goal="session"]'), 'running->waiting poll does not steal focus from open + menu');

  // P2-3(b): Disable -> re-enable session does NOT auto-reopen '+' popover
  item.stage.status = 'completed';
  await app.refresh();
  assert.equal(root.querySelector('[data-composer-add-popover="session"]').hidden, true, 'popover closes when session becomes disabled');
  item.stage.status = 'claimed';
  await app.refresh();
  assert.equal(root.querySelector('[data-composer-add-popover="session"]').hidden, true, 'popover stays closed when session becomes enabled again');

  // P2-4: Tight viewport top space never overlaps Goal Dock Bar
  Object.defineProperty(dom.window, 'innerHeight', { value: 680, configurable: true });
  Object.defineProperty(dom.window, 'innerWidth', { value: 1200, configurable: true });
  const composerEl = root.querySelector('[data-session-compose] .cockpit-composer');
  const dockEl = root.querySelector('[data-goal-dock]');
  composerEl.getBoundingClientRect = () => ({ left: 260, top: 105, bottom: 220, right: 1020, width: 760, height: 115 });
  dockEl.getBoundingClientRect = () => ({ left: 260, top: 65, bottom: 105, right: 1020, width: 760, height: 40 });

  root.querySelector('[data-composer-add-toggle="session"]').click();
  await until(() => root.querySelector('[data-composer-add-popover="session"]')?.hidden === false, 3000, 'popover opened for geometry test');
  const pop = root.querySelector('[data-composer-add-popover="session"]');
  Object.defineProperty(pop, 'offsetHeight', { value: 116, configurable: true });
  Object.defineProperty(pop, 'scrollHeight', { value: 116, configurable: true });
  dom.window.dispatchEvent(new dom.window.Event('resize'));
  // Case 1: dock.top=65 (< 116+20), composer.bottom=220 (plenty of room below) -> flips cleanly below composer
  assert.equal(parseInt(pop.style.top, 10), 228, 'popover flips below composer when top space is cramped and bottom has room');
  assert.equal(pop.style.maxHeight, '', 'full height shown below without truncation');

  // Case 2: both top and bottom cramped (vh=250, dock.top=100, composer.bottom=238) -> capped above, bottom <= dock.top - 8
  Object.defineProperty(dom.window, 'innerHeight', { value: 250, configurable: true });
  composerEl.getBoundingClientRect = () => ({ left: 260, top: 140, bottom: 238, right: 1020, width: 760, height: 98 });
  dockEl.getBoundingClientRect = () => ({ left: 260, top: 100, bottom: 140, right: 1020, width: 760, height: 40 });
  dom.window.dispatchEvent(new dom.window.Event('resize'));
  const cappedTop = parseInt(pop.style.top, 10);
  const cappedMax = parseInt(pop.style.maxHeight, 10);
  assert.ok(cappedTop >= 12, `popover top (${cappedTop}) stays within viewport`);
  assert.ok(cappedMax > 0 && cappedTop + cappedMax <= 92, `popover bottom (${cappedTop + cappedMax}) never overlaps Dock (dock.top=100)`);

  // Case 3: Both above and below are 0 (vh=480, dock.top=16..56, composer.bottom=464, height=118) ->
  //         switches to scrollable independent sheet below Dock with explicit positive maxHeight & zero Dock overlap
  Object.defineProperty(dom.window, 'innerHeight', { value: 480, configurable: true });
  Object.defineProperty(pop, 'offsetHeight', { value: 118, configurable: true });
  Object.defineProperty(pop, 'scrollHeight', { value: 118, configurable: true });
  dockEl.getBoundingClientRect = () => ({ left: 260, top: 16, bottom: 56, right: 1020, width: 760, height: 40 });
  composerEl.getBoundingClientRect = () => ({ left: 260, top: 56, bottom: 464, right: 1020, width: 760, height: 408 });
  dom.window.dispatchEvent(new dom.window.Event('resize'));
  assert.equal(pop.dataset.placement, 'sheet', 'switches to sheet mode when both above and below spaces are 0');
  const sheetTop = parseInt(pop.style.top, 10);
  const sheetMax = parseInt(pop.style.maxHeight, 10);
  assert.ok(sheetMax > 0 && sheetMax <= 404, `sheet maxHeight (${sheetMax}) is explicitly bounded`);
  assert.ok(sheetTop >= 64, `sheet top (${sheetTop}) never overlaps Dock (dock.bottom=56)`);
  assert.ok(sheetTop + Math.min(118, sheetMax) <= 468, `sheet bottom (${sheetTop + Math.min(118, sheetMax)}) stays inside viewport`);

  // Case 4: Ultra-cramped everywhere (expanded Dock 16..430 inside 480px viewport) -> centered scrollable sheet with maxHeight=456
  dockEl.getBoundingClientRect = () => ({ left: 260, top: 16, bottom: 430, right: 1020, width: 760, height: 414 });
  composerEl.getBoundingClientRect = () => ({ left: 260, top: 430, bottom: 464, right: 1020, width: 760, height: 34 });
  dom.window.dispatchEvent(new dom.window.Event('resize'));
  assert.equal(pop.dataset.placement, 'sheet');
  assert.equal(parseInt(pop.style.maxHeight, 10), 456, 'fallback sheet always sets positive viewport-clamped maxHeight');
  assert.ok(parseInt(pop.style.top, 10) >= 12, 'fallback sheet stays within viewport');

  root.querySelector('[data-composer-add-toggle="session"]').click();
  await until(() => root.querySelector('[data-composer-add-popover="session"]')?.hidden === true, 3000, 'popover closed after geometry test');

  // P3-1: Disappearing work item prunes sessionGoalArmed
  item.session.goal = undefined;
  await app.refresh();
  root.querySelector('[data-composer-add-toggle="session"]').click();
  await until(() => root.querySelector('[data-composer-add-popover="session"]')?.hidden === false, 3000, 'popover open before arm');
  root.querySelector('[data-composer-add-goal="session"]').click();
  await until(() => Boolean(root.querySelector('[data-composer-goal-clear="session"]')), 3000, 'session goal armed before removal');

  snapshot.items = [];
  await app.refresh();
  snapshot.items = [item];
  await app.refresh();
  root.querySelector('[data-session="wi-add-1"]').click();
  await until(() => Boolean(root.querySelector('[data-composer-add-toggle="session"]')), 3000, 'session re-selected');
  assert.equal(root.querySelector('[data-session-goal-chip]').hidden, true, 'sessionGoalArmed pruned when work item disappeared');
});
