import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

test('Codex DOM: save engine policy, publish its default, change next-turn policy, and render the correct agent', async t => {
  const dom = new JSDOM('<div id="app"></div>', { url: 'http://codex-component.invalid/' });
  const originals = new Map(['window', 'document', 'FormData', 'AbortController', 'fetch'].map(key => [key, globalThis[key]]));
  Object.assign(globalThis, { window: dom.window, document: dom.window.document, FormData: dom.window.FormData, AbortController: dom.window.AbortController });
  let cockpit;
  t.after(() => { cockpit?.stop(); dom.window.close(); for (const [key, value] of originals) globalThis[key] = value; });
  const { App } = await import('../desktop/src/ui/app.ts');
  const { setupSheet } = await import('../desktop/src/ui/setup.ts');
  const root = document.querySelector('#app');
  const agent = { id: 'codex', role: 'Codex', capabilities: ['develop'], engine: 'codex', provider: 'openai', model: 'default', permissionMode: 'bypassPermissions', maxConcurrency: 1 };
  const setup = { revision: 'r', connections: [], agents: [agent], projects: [], pricing: [] };
  root.innerHTML = setupSheet('agent', setup, 'codex');
  const form = root.querySelector('form');
  assert.equal(form.querySelector('[data-permission-modes="codex"]').hidden, false);
  assert.equal(form.querySelector('[data-permission-mode="codex"]').value, 'bypassPermissions');
  const saved = [];
  const app = Object.assign(Object.create(App.prototype), { setupData: setup, root, renderDesk() {}, connectionDiagnostics: { hasProbeResults: () => false }, client: { async saveSetup(change) { saved.push(change); return setup; } } });
  const engine = form.querySelector('[name="engine"]');
  engine.value = 'claude-code'; app.onSetupChange(engine);
  assert.equal(form.querySelector('[data-permission-modes="codex"]').hidden, true);
  engine.value = 'codex'; app.onSetupChange(engine);
  form.querySelector('[name="modelRef"]').value = 'legacy';
  await app.saveSetup(form);
  assert.equal(saved[0]?.agent.engine, 'codex');
  assert.equal(saved[0]?.agent.permissionMode, 'bypassPermissions');

  const at = '2026-11-21T00:00:00Z';
  const calls = [];
  const snapshot = { available: true, project: { id: 'p', name: 'P' }, agents: [{ id: 'codex', name: 'Codex', engine: 'codex', permissionMode: 'bypassPermissions' }], items: [], todayInterventions: { called: 0, proactive: 0, acceptance: 0, handoff: 0, escape: 0 } };
  globalThis.fetch = async (url, options = {}) => {
    const path = new URL(url).pathname;
    if (path.endsWith('/events')) return new Response(new ReadableStream({ start(controller) { options.signal?.addEventListener('abort', () => { try { controller.close(); } catch {} }, { once: true }); } }), { headers: { 'content-type': 'text/event-stream' } });
    if (path.endsWith('/snapshot')) return Response.json({ seq: 0, workItems: [] });
    if (path.endsWith('/cockpit')) return Response.json(snapshot);
    const body = JSON.parse(options.body); calls.push({ path, body });
    if (path.endsWith('/work-items')) {
      const workItem = { id: 'codex-component', ...body, requestedAgents: body.agents, createdAt: at, updatedAt: at, status: 'running' };
      const stage = { id: 'codex-stage', workItemId: workItem.id, agentId: 'codex', status: 'claimed', stageKey: 'session', attempts: 1, updatedAt: at };
      snapshot.items.push({ workItem, stage, session: { stageId: stage.id, attempt: 1, state: 'running', permissionMode: 'bypassPermissions', rounds: [], pendingInputs: [], canAccept: false,
        approvals: [{ id: 'permission', tool: '额外权限', detail: 'network access', scope: 'turn', at, status: 'pending' }] } });
      return Response.json({ ...workItem, stages: [stage] }, { status: 201 });
    }
    if (path.endsWith('/permission-mode')) { snapshot.items[0].session.permissionMode = body.mode; return Response.json({ permissionMode: body.mode }, { status: 202 }); }
    if (path.includes('/approvals/')) { snapshot.items[0].session.approvals = []; return Response.json({ seq: 3, approval: { status: 'allowed' } }, { status: 202 }); }
    throw new Error(`Unexpected Codex component request: ${path}`);
  };
  const { CockpitApp } = await import('../desktop/src/ui/cockpit.ts');
  const { CoreClient } = await import('../desktop/src/api.ts');
  root.innerHTML = '';
  cockpit = new CockpitApp(new CoreClient('http://codex-component.invalid', 'component-test'), root, () => {}, () => {}, snapshot);
  await cockpit.start();
  const until = async predicate => { const end = Date.now() + 2500; while (!predicate()) { if (Date.now() > end) throw new Error('Codex DOM state timed out'); await new Promise(resolve => setTimeout(resolve, 5)); } };
  await until(() => document.querySelector('[data-session-new] button')?.disabled === false);
  assert.equal(document.querySelector('[name="permissionMode"]').value, 'bypassPermissions');
  document.querySelector('[name="goal"]').value = '交给 Codex 检查';
  document.querySelector('[data-session-new]').dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
  await until(() => document.querySelector('[data-session-mode]'));
  assert.deepEqual(calls[0].body.agents, { develop: 'codex' });
  assert.equal(calls[0].body.permissionMode, 'bypassPermissions');
  assert.match(document.querySelector('[data-session-compose]').textContent, /Codex/);
  assert.match(document.querySelector('[data-session-compose]').textContent, /下一轮生效/);
  assert.match(document.querySelector('.watch-approval-title').textContent, /Codex 想用/);
  assert.equal(document.querySelector('[data-decision="allow"]').textContent, '允许本轮权限');
  assert.match(document.querySelector('[data-session-approvals]').textContent, /权限有效至当前轮次结束/);
  const mode = document.querySelector('[data-session-mode]');
  assert.equal(mode.dataset.permissionValue, 'bypassPermissions');
  mode.click();
  const popover = document.querySelector('[data-permission-popover="session"]');
  assert.equal(popover.hidden, false);
  assert.match(popover.textContent, /下一轮生效/);
  assert.deepEqual([...popover.querySelectorAll('[data-permission-pick]')].map(option => option.dataset.permissionPick), ['default', 'auto', 'bypassPermissions']);
  popover.querySelector('[data-permission-pick="auto"]').click();
  await until(() => calls.some(call => call.path.endsWith('/permission-mode')));
  assert.deepEqual(calls.find(call => call.path.endsWith('/permission-mode')).body, { mode: 'auto' });
  await until(() => document.querySelector('[data-session-mode]').dataset.permissionValue === 'auto');
  assert.equal(document.querySelector('[data-permission-popover="session"]').hidden, true);
  await until(() => !document.querySelector('[data-decision="allow"]').disabled);
  document.querySelector('[data-decision="allow"]').click();
  await until(() => calls.some(call => call.path.includes('/approvals/')));
  assert.deepEqual(calls.find(call => call.path.includes('/approvals/')).body, { decision: 'allow' });
});
