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
  // 布局与图标：去掉 Enter 提示；权限与模型位于开始会话左侧；权限与 Agent 按钮均为纯图标；Agent 使用模型同款浮层且每项前带图标
  assert.equal(document.querySelector('[data-session-new] .cockpit-kbd-hint'), null, 'Enter hint is removed');
  assert.doesNotMatch(document.querySelector('[data-session-new]').textContent, /⌘Enter/);
  assert.equal(document.querySelector('[data-session-new] select[name="agent"]'), null, 'native agent select is replaced by custom picker');
  const submitGroup = document.querySelector('[data-session-new] .cockpit-composer-submit');
  const leftControls = document.querySelector('[data-session-new] .cockpit-composer-controls');
  assert.ok(leftControls.contains(document.querySelector('[data-agent-toggle]')), 'agent picker stays on the left controls');
  assert.ok(submitGroup.contains(toggle('new')), 'permission picker sits next to start session');
  assert.ok(submitGroup.contains(document.querySelector('[data-model-toggle="new"]')), 'model picker sits next to start session');
  assert.equal(toggle('new').textContent.trim(), '', 'permission trigger renders icon only without text');
  assert.ok(toggle('new').querySelector('svg'), 'permission trigger renders an SVG icon');
  assert.equal(document.querySelector('[data-agent-toggle]').textContent.trim(), '', 'agent trigger renders icon only without text');
  assert.ok(document.querySelector('[data-agent-toggle] svg'), 'agent trigger renders an SVG icon');
  assert.ok(document.querySelector('[data-model-toggle="new"] .cockpit-me-trigger-icon svg'), 'model trigger renders a leading model SVG icon');

  // Agent 自定义浮层：与模型/权限共用浮层壳，每项前面有图标，键盘导航与竞态关闭正常
  const agentToggle = () => document.querySelector('[data-agent-toggle]');
  const agentPopover = () => document.querySelector('[data-agent-popover]');
  agentToggle().click();
  assert.equal(agentPopover().hidden, false);
  assert.ok(agentPopover().classList.contains('cockpit-picker-popover'), 'agent picker shares popover shell with model picker');
  assert.equal(agentPopover().querySelectorAll('[role="option"]').length, 2);
  assert.equal(agentPopover().querySelectorAll('.cockpit-agent-option-icon svg').length, 2, 'each agent row renders a leading icon');
  assert.equal(agentPopover().querySelectorAll('.cockpit-picker-check svg').length, 1);
  assert.equal(document.activeElement.dataset.agentPick, 'claude');
  key(document.activeElement, 'ArrowDown');
  assert.equal(document.activeElement.dataset.agentPick, 'agy');
  key(document.activeElement, 'Escape');
  assert.equal(agentPopover().hidden, true);
  assert.equal(document.activeElement, agentToggle());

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
  agentToggle().querySelector('svg').dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }));
  assert.equal(document.querySelector('[data-me-popover="new"]').hidden, true);
  assert.equal(agentPopover().hidden, false, 'clicking agent nested SVG swaps from model menu');
  toggle('new').querySelector('svg').dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }));
  assert.equal(agentPopover().hidden, true);
  assert.equal(popover('new').hidden, false, 'clicking a nested SVG still opens the new menu after the old one re-renders');
  document.querySelector('[data-rail-popover-toggle="theme"] svg').dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }));
  assert.equal(popover('new').hidden, true);
  assert.equal(document.querySelector('[data-rail-popover="theme"]').hidden, false, 'one click swaps from permission to theme menu');
  document.querySelector('.cockpit-new-head').click();
  assert.equal(popover('new').hidden, true, 'outside click dismisses');
  toggle('new').click();
  popover('new').querySelector('[data-permission-pick="bypassPermissions"]').click();
  assert.equal(document.querySelector('[name="permissionMode"]').value, 'bypassPermissions');
  assert.equal(toggle('new').classList.contains('is-bypass'), true);
  assert.equal(document.querySelector('[name="goal"]'), draft);
  assert.equal(draft.value, '保留权限切换行为');
  agentToggle().click();
  agentPopover().querySelector('[data-agent-pick="agy"]').click();
  assert.equal(agentPopover().hidden, true);
  assert.equal(agentToggle().dataset.agentValue, 'agy');
  assert.equal(agentToggle().dataset.agentEngine, 'agy');
  assert.equal(document.querySelector('[name="agent"]').value, 'agy');
  assert.equal(toggle('new').dataset.permissionValue, 'default', 'changing agent restores its own default');
  // 已选 Agent 从快照移除时，自动回落到首个可用 Agent，不提交失效 ID
  const removedAgy = snapshot.agents.pop();
  await until(() => agentToggle().dataset.agentValue === 'claude');
  assert.equal(document.querySelector('[name="agent"]').value, 'claude');
  assert.equal(toggle('new').dataset.permissionValue, 'auto');
  snapshot.agents.push(removedAgy);
  await until(() => {
    agentToggle().click();
    const ok = Boolean(agentPopover().querySelector('[data-agent-pick="agy"]'));
    if (!ok) agentToggle().click();
    return ok;
  });
  agentPopover().querySelector('[data-agent-pick="agy"]').click();
  assert.equal(agentToggle().dataset.agentValue, 'agy');
  toggle('new').click();
  popover('new').querySelector('[data-permission-pick="auto"]').click();
  document.querySelector('[data-session-new]').dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
  await until(() => toggle('session')?.disabled === false);
  assert.equal(requests[0].input.permissionMode, 'auto');
  assert.equal(requests[0].input.agents.develop, 'agy');
  const sessionLeftControls = document.querySelector('[data-session-compose] .cockpit-composer-controls');
  const sessionSubmitGroup = document.querySelector('[data-session-compose] .session-actions.cockpit-composer-submit');
  assert.ok(sessionLeftControls.contains(document.querySelector('[data-session-compose] [data-attach]')), 'attach stays on the left controls');
  assert.ok(sessionSubmitGroup.contains(toggle('session')), 'session permission picker moves to the right next to send');
  assert.ok(sessionSubmitGroup.contains(document.querySelector('[data-model-toggle="session"]')), 'session model picker moves to the right next to send');
  assert.equal(toggle('session').querySelector('.session-permission-label').textContent, '自动判断');
  assert.equal(toggle('session').getAttribute('aria-label'), '权限模式：自动判断');
  assert.ok(toggle('session').querySelector('svg'));
  assert.ok(document.querySelector('[data-model-toggle="session"] .cockpit-me-trigger-icon svg'), 'session model trigger renders leading SVG icon');
  assert.equal(document.querySelector('[data-input-note]').textContent, '', 'active session hides Enter hint');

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
  assert.equal(toggle('session').querySelector('.session-permission-label').textContent, '全量放开');
  assert.equal(toggle('session').getAttribute('aria-label'), '权限模式：全量放开');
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
