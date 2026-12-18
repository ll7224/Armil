import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

test('switching cores from the factory or cockpit preserves both saved tokens; disconnect still removes only the current token', async t => {
  const dom = new JSDOM('<div id="app"></div>', { url: 'https://core-switch-component.invalid/' });
  const originals = new Map(['window', 'document', 'FormData', 'AbortController', 'fetch'].map(key => [key, globalThis[key]]));
  Object.assign(globalThis, { window: dom.window, document: dom.window.document, FormData: dom.window.FormData, AbortController: dom.window.AbortController });
  const { CoreClient } = await import('../desktop/src/api.ts');
  const { saveToken, loadToken, deleteToken } = await import('../desktop/src/credentials.ts');
  const { App } = await import('../desktop/src/ui/app.ts');
  const { CockpitApp } = await import('../desktop/src/ui/cockpit.ts');
  const { topBar } = await import('../desktop/src/ui/lobby.ts');
  const { renderConnect } = await import('../desktop/src/ui/connect.ts');
  const oldCore = 'https://core-switch-component.invalid';
  const newCore = 'https://other-core-switch-component.invalid';
  await saveToken(oldCore, 'old-core-fixture');
  await saveToken(newCore, 'new-core-fixture');
  const snapshot = { available: true, project: { id: 'p', name: '偃师' }, agents: [], items: [], todayInterventions: { called: 0, proactive: 0, acceptance: 0, handoff: 0, escape: 0 } };
  globalThis.fetch = async (url, options = {}) => {
    const path = new URL(url).pathname;
    if (path === '/api/v1/cockpit') return Response.json(snapshot);
    if (path === '/api/v1/snapshot') return Response.json({ seq: 0, workItems: [] });
    if (path === '/api/v1/events') return new Response(new ReadableStream({
      start(controller) { options.signal?.addEventListener('abort', () => { try { controller.close(); } catch {} }, { once: true }); },
    }), { headers: { 'content-type': 'text/event-stream' } });
    throw new Error(`Unexpected request while switching cores: ${path}`);
  };
  const root = document.querySelector('#app');
  let cockpit;
  t.after(async () => {
    cockpit?.stop();
    await deleteToken(oldCore); await deleteToken(newCore);
    dom.window.close();
    for (const [key, value] of originals) globalThis[key] = value;
  });
  root.innerHTML = topBar({ now: new Date(), running: 0, waiting: 0, doneToday: 0, connection: { kind: 'live', text: '核心已连接', title: oldCore }, inSettings: false, theme: 'system' });
  const switches = [];
  const factory = new App(new CoreClient(oldCore, 'old-core-fixture'), root, () => { switches.push('factory'); factory.stop(); });
  factory.bind();
  root.querySelector('[data-switch-core]').click();
  assert.deepEqual(switches, ['factory']);
  assert.equal(await loadToken(oldCore), 'old-core-fixture');
  assert.equal(await loadToken(newCore), 'new-core-fixture');

  cockpit = new CockpitApp(new CoreClient(newCore, 'new-core-fixture'), root, () => { switches.push('cockpit'); cockpit.stop(); }, () => {}, snapshot);
  await cockpit.start();
  assert.equal(root.querySelector('.cockpit-nav-empty p').textContent, '没有进行中的会话');
  assert.equal(root.querySelector('[data-ended-drawer]').open, false);
  assert.equal(root.querySelector('.cockpit-group.is-ended .cockpit-group-empty').textContent, '归档或验收后的会话留在这里');
  root.querySelector('[data-switch-core]').click();
  assert.deepEqual(switches, ['factory', 'cockpit']);
  assert.equal(await loadToken(oldCore), 'old-core-fixture');
  assert.equal(await loadToken(newCore), 'new-core-fixture');

  cockpit = new CockpitApp(new CoreClient(newCore, 'new-core-fixture'), root, () => { switches.push('disconnect'); cockpit.stop(); }, () => {}, snapshot);
  await cockpit.start();
  root.querySelector('[data-cockpit-disconnect]').click();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(switches, ['factory', 'cockpit', 'disconnect']);
  assert.equal(await loadToken(newCore), undefined);
  assert.equal(await loadToken(oldCore), 'old-core-fixture');

  const connected = [];
  const requests = [];
  globalThis.fetch = async (url, options = {}) => {
    const pathname = new URL(url).pathname;
    requests.push({ url, pathname, headers: options.headers });
    if (pathname === '/api/v1/health') return Response.json({ ok: true });
    if (pathname === '/api/v1/auth/whoami') return Response.json({ kind: 'admin', actor: 'admin', hostId: 'host_old', hostName: '旧机' });
    return Response.json({ projects: [] });
  };
  renderConnect(root, client => connected.push(client));
  root.querySelector('[name="url"]').value = oldCore;
  root.querySelector('form').dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
  const deadline = Date.now() + 2500;
  while (!connected.length) { if (Date.now() > deadline) throw new Error('saved connection timed out'); await new Promise(resolve => setTimeout(resolve, 5)); }
  assert.equal(connected[0].token, 'old-core-fixture');
  assert.equal(requests.find(request => request.pathname === '/api/v1/auth/whoami').headers.authorization, 'Bearer old-core-fixture');

  const reqCountBeforeUnknown = requests.length;
  renderConnect(root, () => assert.fail('an unknown core must not receive another core’s saved token'));
  root.querySelector('[name="url"]').value = 'https://unknown-core.invalid';
  root.querySelector('form').dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
  await new Promise(resolve => setImmediate(resolve));
  assert.match(root.querySelector('[role="alert"]').textContent, /尚未保存令牌/);
  assert.equal(requests.length, reqCountBeforeUnknown, 'the unknown core receives no health or authenticated requests');
});
