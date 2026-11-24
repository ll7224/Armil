import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

test('permission picker: shared composer menu, keyboard dismissal, saved defaults, API recovery, and disabled states', async t => {
  const dom = new JSDOM('<div id="app"></div>', { url: 'http://permission-picker.invalid/' });
  const originals = new Map(['window', 'document', 'FormData', 'AbortController', 'fetch'].map(key => [key, globalThis[key]]));
  Object.assign(globalThis, { window: dom.window, document: dom.window.document, FormData: dom.window.FormData, AbortController: dom.window.AbortController });
  const at = '2026-11-24T00:00:00Z';
  const requests = [];
  const snapshot = {
    available: true, project: { id: 'p', name: '偃师' },
    agents: [
      { id: 'claude', name: 'Claude', engine: 'claude-code', permissionMode: 'auto', models: [{ value: 'default', label: '默认', source: 'default' }] },
      { id: 'agy', name: 'agy', engine: 'agy', permissionMode: 'default' },
    ],
    todayInterventions: { called: 0, proactive: 0, acceptance: 0, handoff: 0, escape: 0 }, items: [],
  };
  let events;
  let offline = false;
  let failPermission = false;
  globalThis.fetch = async (url, options = {}) => {
    if (offline) throw new Error('fixture offline');
    const path = new URL(url).pathname;
    if (path.endsWith('/events')) return new Response(new ReadableStream({ start(controller) {
      events = controller;
      options.signal?.addEventListener('abort', () => { try { controller.close(); } catch {} }, { once: true });
    } }), { headers: { 'content-type': 'text/event-stream' } });
    if (path.endsWith('/snapshot')) return Response.json({ seq: 0, workItems: [] });
    if (path.endsWith('/cockpit')) return Response.json(snapshot);
    const input = JSON.parse(options.body);
    requests.push({ path, input });
    if (path.endsWith('/work-items')) {
      const workItem = { id: 'w-permissions', ...input, requestedAgents: input.agents, status: 'running', createdAt: at, updatedAt: at };
      const stage = { id: 's-permissions', workItemId: workItem.id, stageKey: 'session', agentId: input.agents.develop, status: 'claimed', attempts: 2, updatedAt: at };
      snapshot.items.push({ workItem, stage, session: {
        stageId: stage.id, attempt: 2, state: 'running', permissionMode: input.permissionMode,
        approvals: [], pendingInputs: [], rounds: [], canAccept: false,
        model: { requested: 'default', value: 'sonnet', switchable: true },
      } });
      return Response.json({ ...workItem, stages: [stage] }, { status: 201 });
    }
    if (path.endsWith('/permission-mode')) {
      assert.equal(new URL(url).searchParams.get('attempt'), '2');
      if (failPermission) return Response.json({ error: '权限切换失败，请重试' }, { status: 409 });
      snapshot.items[0].session.permissionMode = input.mode;
      return Response.json({ permissionMode: input.mode }, { status: 202 });
    }
    throw new Error(`Unexpected fixture request: ${path}`);
  };
  const { CockpitApp } = await import('../desktop/src/ui/cockpit.ts');
  const { CoreClient } = await import('../desktop/src/api.ts');
  const app = new CockpitApp(new CoreClient('http://permission-picker.invalid', 'test'), document.querySelector('#app'), () => {}, () => {}, snapshot,
    undefined, undefined, { pollIntervalMs: 40, minRetryMs: 20, maxRetryMs: 40 });
  t.after(() => { app.stop(); dom.window.close(); for (const [key, value] of originals) globalThis[key] = value; });
  const until = async predicate => {
    const end = Date.now() + 2500;
    while (!predicate()) { if (Date.now() > end) throw new Error('Permission UI timed out'); await new Promise(resolve => setTimeout(resolve, 5)); }
  };
  const toggle = scope => document.querySelector(`[data-permission-toggle="${scope}"]`);
  const popover = scope => document.querySelector(`[data-permission-popover="${scope}"]`);
  const key = (target, value) => target.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: value, bubbles: true, cancelable: true }));
  const update = () => events.enqueue(new TextEncoder().encode(`id: 1\nevent: stage_task.updated\ndata: ${JSON.stringify({ seq: 1, type: 'stage_task.updated', createdAt: at, payload: { stageTask: snapshot.items[0].stage } })}\n\n`));

  await app.start();
  await until(() => toggle('new')?.disabled === false);
  const draft = document.querySelector('[name="goal"]');
  draft.value = '保留权限切换行为'; draft.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
  toggle('new').click();
  assert.equal(popover('new').hidden, false);
  assert.ok(popover('new').classList.contains('cockpit-picker-popover'), 'permission and model use the same popover shell');
  assert.equal(popover('new').querySelectorAll('[role="option"]').length, 3);
  assert.equal(popover('new').querySelectorAll('.cockpit-permission-icon svg').length, 3);
  assert.equal(popover('new').querySelectorAll('.cockpit-picker-check svg').length, 1);
  assert.equal(document.activeElement.dataset.permissionPick, 'auto');
  // 布局尺寸不依赖入场动画的缩放；窄窗与滚动时仍约束在视口内。
  const { innerWidth, innerHeight } = dom.window;
  dom.window.innerWidth = 375; dom.window.innerHeight = 812;
  Object.defineProperty(popover('new'), 'offsetWidth', { value: 327 });
  Object.defineProperty(popover('new'), 'offsetHeight', { value: 232 });
  toggle('new').getBoundingClientRect = () => ({ left: 130, top: 150 });
  dom.window.dispatchEvent(new dom.window.Event('resize'));
  assert.equal(popover('new').style.left, '36px');
  assert.equal(popover('new').style.top, '12px');
  toggle('new').getBoundingClientRect = () => ({ left: 130, top: 500 });
  document.querySelector('.cockpit-new').dispatchEvent(new dom.window.Event('scroll'));
  assert.equal(popover('new').style.top, '260px');
  dom.window.innerWidth = innerWidth; dom.window.innerHeight = innerHeight;
  key(document.activeElement, 'End');
  assert.equal(document.activeElement.dataset.permissionPick, 'bypassPermissions');
  assert.equal(document.querySelector('[name="permissionMode"]').value, 'auto', 'arrow navigation does not grant broader permissions');
  key(document.activeElement, 'Home');
  key(document.activeElement, 'ArrowUp');
  assert.equal(document.activeElement.dataset.permissionPick, 'bypassPermissions', 'arrow keys wrap');
  key(document.activeElement, 'Escape');
  assert.equal(popover('new').hidden, true);
  assert.equal(document.activeElement, toggle('new'));
  key(toggle('new'), 'ArrowDown');
  key(document.activeElement, 'Tab');
  assert.equal(popover('new').hidden, true, 'Tab leaves and dismisses the menu');
  toggle('new').click();
  toggle('new').click();
  assert.equal(document.activeElement, toggle('new'), 'closing via the trigger preserves focus');
  toggle('new').click();
  document.querySelector('[data-model-toggle="new"] svg').dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }));
  assert.equal(popover('new').hidden, true);
  assert.equal(document.querySelector('[data-me-popover="new"]').hidden, false);
  toggle('new').querySelector('svg').dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }));
  assert.equal(document.querySelector('[data-me-popover="new"]').hidden, true);
  assert.equal(popover('new').hidden, false, 'clicking a nested SVG still opens the new menu after the old one re-renders');
  document.querySelector('[data-rail-popover-toggle="theme"] svg').dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }));
  assert.equal(popover('new').hidden, true);
  assert.equal(document.querySelector('[data-rail-popover="theme"]').hidden, false, 'one click swaps from permission to theme menu');
  document.querySelector('.cockpit-new-head').click();
  assert.equal(popover('new').hidden, true, 'outside click dismisses');
  toggle('new').click();
  popover('new').querySelector('[data-permission-pick="bypassPermissions"]').click();
  assert.equal(document.querySelector('[name="permissionMode"]').value, 'bypassPermissions');
  assert.equal(document.querySelector('[name="goal"]'), draft);
  assert.equal(draft.value, '保留权限切换行为');
  const agent = document.querySelector('[name="agent"]');
  agent.value = 'agy'; agent.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
  assert.equal(toggle('new').dataset.permissionValue, 'default', 'changing agent restores its own default');
  toggle('new').click();
  popover('new').querySelector('[data-permission-pick="auto"]').click();
  document.querySelector('[data-session-new]').dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
  await until(() => toggle('session')?.disabled === false);
  assert.equal(requests[0].input.permissionMode, 'auto');

  const message = document.querySelector('[name="input"]');
  message.value = '回答草稿'; message.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
  toggle('session').click();
  update();
  await new Promise(resolve => setTimeout(resolve, 60));
  assert.equal(popover('session').hidden, false, 'polling preserves the open menu');
  assert.equal(document.activeElement.dataset.permissionPick, 'auto');
  popover('session').querySelector('[data-permission-pick="auto"]').click();
  assert.equal(requests.length, 1, 'choosing the current mode does not call the API');
  failPermission = true;
  toggle('session').click();
  popover('session').querySelector('[data-permission-pick="bypassPermissions"]').click();
  await until(() => !toggle('session').disabled && !document.querySelector('[data-cockpit-feedback]').hidden);
  assert.equal(toggle('session').dataset.permissionValue, 'auto', 'failed change keeps the real mode');
  assert.match(document.querySelector('[data-cockpit-feedback]').textContent, /权限切换失败/);
  failPermission = false;
  toggle('session').click();
  popover('session').querySelector('[data-permission-pick="bypassPermissions"]').click();
  await until(() => toggle('session').dataset.permissionValue === 'bypassPermissions' && !toggle('session').disabled);
  assert.deepEqual(requests.at(-1), { path: '/api/v1/stages/s-permissions/permission-mode', input: { mode: 'bypassPermissions' } });
  assert.equal(popover('session').hidden, true);
  assert.equal(document.activeElement, toggle('session'));
  assert.equal(message.value, '回答草稿');
  toggle('session').click();
  offline = true; events.error(new Error('fixture disconnect'));
  await until(() => toggle('session').disabled);
  assert.equal(popover('session').hidden, true, 'disconnect dismisses the menu and disables changes');
  offline = false;
  await until(() => !toggle('session').disabled);
  snapshot.items[0].session.state = 'accepted'; snapshot.items[0].stage.status = 'done'; update();
  await until(() => toggle('session').disabled);
  assert.equal(popover('session').hidden, true, 'accepted sessions cannot change permissions');
});
