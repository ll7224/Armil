import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

test('cockpit fetches earlier session pages on demand and keeps them across summary polls', async t => {
  const dom = new JSDOM('<div id="app"></div>', { url: 'http://cockpit-history.invalid/' });
  const originals = new Map(['window', 'document', 'FormData', 'AbortController', 'fetch'].map(key => [key, globalThis[key]]));
  Object.assign(globalThis, { window: dom.window, document: dom.window.document, FormData: dom.window.FormData, AbortController: dom.window.AbortController });
  const at = '2026-11-20T00:00:00.000Z';
  const calls = [];
  let latestNumbers = [3, 4];
  let totalRounds = 4;
  let eventController;
  const makeRound = number => ({ number, inputs: [{ seq: number, text: `第 ${number} 轮`, at, delivered: true }], steps: [], state: 'waiting', conclusion: `结论 ${number}` });
  const snapshot = () => ({ available: true, project: { id: 'p', name: '偃师' }, agents: [{ id: 'claude', name: 'Claude', engine: 'claude-code', permissionMode: 'auto' }],
    todayInterventions: { called: 0, proactive: 0, acceptance: 0, handoff: 0, escape: 0 }, items: [{
      workItem: { id: 'w-history', projectId: 'p', template: 'session', title: '长会话', goal: '逐轮读取', requestedAgents: { develop: 'claude' }, status: 'running', createdAt: at, updatedAt: at },
      stage: { id: 's-history', workItemId: 'w-history', stageKey: 'session', seq: 1, capability: 'develop', status: 'claimed', attempts: 1, agentId: 'claude', updatedAt: at },
      session: { stageId: 's-history', attempt: 1, state: 'waiting', rounds: latestNumbers.map(makeRound), history: { totalRounds, hasEarlier: latestNumbers[0] > 1, nextBeforeRound: latestNumbers[0] > 1 ? latestNumbers[0] : undefined },
        pendingInputs: [], permissionMode: 'auto', canAccept: false, approvals: [], handoffReady: { available: false, reason: 'no snapshot' } },
    }] });
  globalThis.fetch = async (url, options = {}) => {
    const parsed = new URL(url);
    calls.push({ path: parsed.pathname, query: parsed.searchParams.toString() });
    if (parsed.pathname === '/api/v1/events') return new Response(new ReadableStream({
      start(controller) { eventController = controller; options.signal?.addEventListener('abort', () => { try { controller.close(); } catch {} }, { once: true }); },
    }), { headers: { 'content-type': 'text/event-stream' } });
    if (parsed.pathname === '/api/v1/snapshot') return Response.json({ seq: 0, workItems: [] });
    if (parsed.pathname === '/api/v1/cockpit') return Response.json(snapshot());
    if (parsed.pathname === '/api/v1/stages/s-history/session-history') return Response.json({ stageId: 's-history', attempt: 1,
      rounds: [makeRound(1), makeRound(2)], totalRounds: 4, hasEarlier: false });
    throw new Error(`Unexpected history component request: ${parsed.pathname}`);
  };

  const { CoreClient } = await import('../desktop/src/api.ts');
  const { CockpitApp } = await import('../desktop/src/ui/cockpit.ts');
  const app = new CockpitApp(new CoreClient('http://cockpit-history.invalid', 'component-test'), document.querySelector('#app'), () => {}, () => {});
  t.after(() => { app.stop(); dom.window.close(); for (const [key, value] of originals) globalThis[key] = value; });
  const until = async (check, timeoutMs = 2500) => {
    const end = Date.now() + timeoutMs;
    while (!check()) { if (Date.now() > end) throw new Error('History component state timed out'); await new Promise(resolve => setTimeout(resolve, 5)); }
  };
  await app.start();
  app.focusTask('w-history');
  await until(() => document.querySelectorAll('[data-session-log] [data-round]').length === 2);
  assert.ok(calls.some(call => call.path === '/api/v1/cockpit' && call.query.includes('history=summary') && call.query.includes('limit=10')));
  assert.equal(document.querySelector('[data-session-log] [data-round]').dataset.round, '3');
  const log = document.querySelector('[data-session-log]');
  log.scrollTop = 0;
  log.dispatchEvent(new dom.window.Event('scroll', { bubbles: true }));
  await until(() => document.querySelectorAll('[data-session-log] [data-round]').length === 4);
  const historyCall = calls.find(call => call.path.endsWith('/session-history'));
  assert.equal(historyCall.query, 'attempt=1&beforeRound=3&limit=10');
  assert.equal(document.querySelector('[data-session-log] [data-round]').dataset.round, '1');
  await until(() => calls.filter(call => call.path === '/api/v1/cockpit').length >= 2, 2500);
  await until(() => document.querySelectorAll('[data-session-log] [data-round]').length === 4);
  assert.equal(document.querySelector('[data-session-log] [data-round]').dataset.round, '1', 'summary refresh retains already loaded older pages');
  assert.equal(document.querySelector('[data-session-load-older]'), null, 'the last page removes the history control');
  latestNumbers = [5, 6]; totalRounds = 6;
  await app.refresh();
  await until(() => document.querySelectorAll('[data-session-log] [data-round]').length === 6, 3000);
  assert.deepEqual([...document.querySelectorAll('[data-session-log] [data-round]')].map(round => Number(round.dataset.round)), [1, 2, 3, 4, 5, 6],
    'a moving summary page retains both the loaded older page and the rounds displaced from the previous summary');
  eventController?.close();
});

test('P1 #6: unselected sessions do not hoard rolled-off rounds and server round updates overwrite stale cached rounds', async t => {
  const dom = new JSDOM('<div id="app"></div>', { url: 'http://cockpit-history-bound.invalid/' });
  const originals = new Map(['window', 'document', 'FormData', 'AbortController', 'fetch'].map(key => [key, globalThis[key]]));
  Object.assign(globalThis, { window: dom.window, document: dom.window.document, FormData: dom.window.FormData, AbortController: dom.window.AbortController });
  const at = '2026-12-06T00:00:00.000Z';
  let windowEnd = 10;
  let round10Conclusion = '旧结论 10';
  const makeRound = (number, conclusion = `结论 ${number}`) => ({
    number,
    inputs: [{ seq: number, text: `第 ${number} 轮`, at, delivered: true }],
    steps: [],
    state: 'waiting',
    conclusion,
  });
  const makeSnapshot = () => {
    const start = Math.max(1, windowEnd - 9);
    const rounds = Array.from({ length: windowEnd - start + 1 }, (_, i) => {
      const n = start + i;
      return makeRound(n, n === 10 ? round10Conclusion : `结论 ${n}`);
    });
    return {
      available: true,
      project: { id: 'p', name: '偃师' },
      agents: [{ id: 'claude', name: 'Claude', engine: 'claude-code', permissionMode: 'auto' }],
      todayInterventions: { called: 0, proactive: 0, acceptance: 0, handoff: 0, escape: 0 },
      items: [{
        workItem: { id: 'w-bg', projectId: 'p', template: 'session', title: '后台长会话', goal: '推进到100轮', requestedAgents: { develop: 'claude' }, status: 'running', createdAt: at, updatedAt: at },
        stage: { id: 's-bg', workItemId: 'w-bg', stageKey: 'session', seq: 1, capability: 'develop', status: 'claimed', attempts: 1, agentId: 'claude', updatedAt: at },
        session: {
          stageId: 's-bg',
          attempt: 1,
          state: 'waiting',
          rounds,
          history: { totalRounds: windowEnd, hasEarlier: start > 1, ...(start > 1 ? { nextBeforeRound: start } : {}) },
          pendingInputs: [],
          permissionMode: 'auto',
          canAccept: false,
          approvals: [],
          handoffReady: { available: false, reason: 'no snapshot' },
        },
      }],
    };
  };
  globalThis.fetch = async (url, options = {}) => {
    const parsed = new URL(url);
    if (parsed.pathname === '/api/v1/events') return new Response(new ReadableStream({
      start(controller) { options.signal?.addEventListener('abort', () => { try { controller.close(); } catch {} }, { once: true }); },
    }), { headers: { 'content-type': 'text/event-stream' } });
    if (parsed.pathname === '/api/v1/snapshot') return Response.json({ seq: 0, workItems: [] });
    if (parsed.pathname === '/api/v1/cockpit') return Response.json(makeSnapshot());
    if (parsed.pathname === '/api/v1/stages/s-bg/session-history') {
      return Response.json({
        stageId: 's-bg',
        attempt: 1,
        rounds: [makeRound(10, '旧结论 10')],
        totalRounds: windowEnd,
        hasEarlier: false,
      });
    }
    throw new Error(`Unexpected request: ${parsed.pathname}`);
  };

  const { CoreClient } = await import('../desktop/src/api.ts');
  const { CockpitApp } = await import('../desktop/src/ui/cockpit.ts');
  const app = new CockpitApp(new CoreClient('http://cockpit-history-bound.invalid', 'test'), document.querySelector('#app'), () => {}, () => {}, undefined, undefined, undefined, { pollIntervalMs: 60_000 });
  t.after(() => { app.stop(); dom.window.close(); for (const [key, value] of originals) globalThis[key] = value; });
  await app.start();

  // Never select w-bg; advance its 10-round sliding window from 10 to 100
  for (let end = 20; end <= 100; end += 10) {
    windowEnd = end;
    await app.refresh();
  }
  const bgItem = app.data.items.find(i => i.workItem.id === 'w-bg');
  assert.equal(bgItem.session.rounds.length, 10, 'unselected session retains only the latest 10-round summary');
  assert.equal(bgItem.session.rounds[0].number, 91);
  assert.equal(bgItem.session.rounds[9].number, 100);
  assert.equal(app.loadedOlderRounds.size, 0, 'unselected session must not hoard rounds in loadedOlderRounds');

  // Verify server updates overwrite cached older round on merge
  windowEnd = 10;
  await app.refresh();
  app.focusTask('w-bg');
  app.loadedOlderRounds.set('w-bg:1', [makeRound(10, '旧结论 10')]);
  round10Conclusion = '服务端新结论 10';
  await app.refresh();
  const updated = app.data.items.find(i => i.workItem.id === 'w-bg');
  assert.equal(updated.session.rounds.find(r => r.number === 10)?.conclusion, '服务端新结论 10', 'newer server round must overwrite stale cached round');
});
