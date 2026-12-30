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

async function longHistory(t) {
  const dom = new JSDOM('<div id="app"></div>', { url: 'https://replay.invalid' });
  const originals = new Map(['window', 'document', 'FormData', 'AbortController', 'fetch'].map(k => [k, globalThis[k]]));
  Object.assign(globalThis, { window: dom.window, document: dom.window.document, FormData: dom.window.FormData, AbortController: dom.window.AbortController });
  t.after(() => { dom.window.close(); for (const [k, value] of originals) globalThis[k] = value; });
  const { replayData, mountReplay, offlineFetch } = await import('./helpers/quiet-session.mjs');
  const data = replayData(58);
  const all = data.main.session.rounds;
  // A single explicit page exceeds 4 MiB; no more than eight adjacent rounds fit.
  for (const r of all) r.steps[0].output = 'x'.repeat(240000);
  data.main.session.rounds = all.slice(-10);
  data.main.session.history = { totalRounds: 58, hasEarlier: true, nextBeforeRound: 49 };
  globalThis.fetch = offlineFetch(structuredClone(data.snapshot));
  const root = document.querySelector('#app');
  const { app, client, feed } = await mountReplay(root, data);
  t.after(() => app.stop());
  const respond = (stageId, attempt, before, limit) => ({
    stageId, attempt, rounds: all.slice(Math.max(0, before - 1 - limit), before - 1),
    totalRounds: 58, hasEarlier: before - 1 > limit,
  });
  client.sessionHistory = async (...args) => respond(...args);
  const numbers = () => [...root.querySelectorAll('[data-session-log] article[data-round]')].map(el => Number(el.dataset.round));
  const control = direction => root.querySelector('[data-session-load-' + direction + ']');
  const click = async direction => {
    assert.ok(control(direction), 'missing control: ' + direction);
    control(direction).click();
    await new Promise(resolve => setTimeout(resolve, 0));
    assert.equal(app.historyLoading.size, 0);
  };
  return { app, client, respond, feed, numbers, control, click };
}

test('evidence links jump directly across a large history gap without losing the live page or loading intervening pages', async t => {
  const { app, client, respond, numbers, control, click } = await longHistory(t);
  const target = () => document.querySelector('[data-session-log] [data-round-targeted]')?.dataset.round;
  let reads = 0;
  client.sessionHistory = async (...args) => { reads++; return respond(...args); };
  await app.scrollToSessionRound('main', 2);
  assert.equal(target(), '2');
  assert.equal(reads, 1);
  assert.ok(control('newer'));
  await app.scrollToSessionRound('main', 34);
  assert.equal(target(), '34');
  assert.equal(reads, 2);
  assert.ok(numbers().length <= 20);
  assert.deepEqual(numbers().slice(-10), [49, 50, 51, 52, 53, 54, 55, 56, 57, 58]);
  await app.scrollToSessionRound('main', 58);
  assert.equal(target(), '58');
  assert.equal(reads, 2);
  await click('older');
  assert.ok(numbers()[0] < 25);
  assert.equal(app.sessionLru.get('main').session.rounds[0].number, 49);
});

test('jumping to a live evidence target cancels a slow page, keeps controls enabled and ignores its late result', async t => {
  const { app, client, respond, numbers, control } = await longHistory(t);
  let finish, signal;
  client.sessionHistory = (...args) => new Promise(resolve => {
    signal = args[4];
    finish = () => resolve(respond(...args));
  });
  const pending = app.scrollToSessionRound('main', 2);
  await app.scrollToSessionRound('main', 51);
  assert.equal(signal.aborted, true);
  finish();
  await pending;
  assert.equal(numbers()[0], 49);
  assert.equal(document.querySelector('[data-session-log] [data-round-targeted]')?.dataset.round, '51');
  assert.equal(control('older').disabled, false);
});

test('oversized history advances both ways, labels the hole, retains the live tail and leaves no old page off screen', async t => {
  const { app, numbers, control, click, feed } = await longHistory(t);
  const check = start => {
    const ns = numbers();
    assert.equal(ns[0], start);
    assert.equal(ns.at(-1), 58);
    assert.ok(ns.length <= 28 && new Set(ns).size === ns.length);
    const jumps = ns.filter((n, i) => i && n !== ns[i - 1] + 1);
    assert.deepEqual(jumps, control('newer') ? [49] : []);
    return ns;
  };
  const seen = new Set(check(49));
  for (const start of [39, 29, 19, 9, 1]) {
    await click('older');
    for (const n of check(start)) seen.add(n);
  }
  assert.equal(seen.size, 58);
  assert.equal(control('older'), null);
  assert.match(control('newer').textContent, /17.*48/);
  await app.refresh();
  check(1);
  feed('实时内容不能被历史页覆盖');
  let next = 17;
  while (control('newer')) {
    await click('newer');
    const ns = check(next - 8);
    assert.ok(ns.includes(next));
    next += 10;
    assert.ok(next <= 57);
  }
  assert.match(app.current.session.rounds.at(-1).steps.at(-1).text, /实时内容不能被历史页覆盖/);
  assert.equal(app.current.session.history.hasEarlier, true);
  assert.equal(app.current.session.history.nextBeforeRound, numbers()[0]);
  app.requestSelect();
  assert.equal(app.loadedOlderRounds.size, 0);
  assert.equal(app.summaryRounds.size, 0);
  assert.equal(app.data.items[0].session.rounds.length, 10);
  assert.equal(app.sessionLru.get('main').session.rounds[0].number, 49);
});

test('leaving and reselecting the same item fences late history replies, bad pages are retriable', async t => {
  const { app, client, respond, numbers, control, click } = await longHistory(t);
  let finishOld, finishNew, oldSignal;
  client.sessionHistory = (...args) => new Promise(resolve => {
    oldSignal = args[4];
    finishOld = () => resolve(respond(...args));
  });
  control('older').click();
  assert.equal(app.historyLoading.size, 1);
  app.requestSelect();
  app.focusTask('main');
  assert.equal(oldSignal?.aborted, true);
  client.sessionHistory = (...args) => new Promise(resolve => {
    finishNew = () => resolve({ ...respond(...args), attempt: 2 });
  });
  control('older').click();
  finishOld();
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.equal(app.historyLoading.size, 1);
  assert.equal(numbers()[0], 49);
  finishNew();
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.equal(app.historyLoading.size, 0);
  assert.equal(numbers()[0], 49);
  client.sessionHistory = async (...args) => ({ ...respond(...args), stageId: 'unrelated' });
  await click('older');
  assert.equal(numbers()[0], 49);
  assert.match(app.error, /重试/);
  client.sessionHistory = async (...args) => ({ ...respond(...args), rounds: [] });
  await click('older');
  assert.equal(numbers()[0], 49);
  assert.match(app.error, /重试/);
  client.sessionHistory = async (...args) => respond(...args);
  await click('older');
  assert.equal(numbers()[0], 39);
  assert.equal(app.error, '');
});

test('an unversioned page is re-read after a newer snapshot, but live text patches do not starve history reads', async t => {
  const { app, client, respond, numbers, control, feed } = await longHistory(t);
  let release, reads = 0;
  client.sessionHistory = async (...args) => {
    const result = respond(...args);
    if (++reads === 1) {
      result.rounds[0] = { ...result.rounds[0], conclusion: '迟到的旧正文' };
      await new Promise(resolve => { release = resolve; });
    }
    return result;
  };
  control('older').click();
  await app.refresh();
  release();
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.equal(reads, 2);
  assert.equal(numbers()[0], 39);
  assert.notEqual(app.current.session.rounds[0].conclusion, '迟到的旧正文');
  assert.equal(app.sessionLru.get('main').session.rounds[0].number, 49, 'the LRU only retains the live page');
  client.sessionHistory = async (...args) => {
    reads++;
    assert.ok(app.sessionSync.acceptFullUpdate('main', 1, undefined, 'stream_patch'));
    feed('同步中…');
    return respond(...args);
  };
  control('older').click();
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.equal(reads, 3);
  assert.equal(numbers()[0], 29);
  assert.match(app.current.session.rounds.at(-1).steps.at(-1).text, /同步中/);
  assert.equal(app.sessionLru.get('main').session.rounds[0].number, 49);
});

test('delegations and system events in the unloaded range do not attach to an unrelated turn', async t => {
  const { app, click, control } = await longHistory(t);
  const { session } = app.current;
  const base = session.collaboration.delegations[0];
  session.collaboration.delegations = [
    { ...base, id: 'hidden', parentRoundNumber: 20, status: 'completed', deliveredToParent: true },
    { ...base, id: 'active', parentRoundNumber: 22, status: 'running' },
  ];
  session.systemEvents = [{ id: 'folded', seq: 20, command: 'compact', status: 'ok', afterRound: 20, summary: '第 20 轮压缩' }];
  for (let i = 0; i < 5; i++) await click('older');
  const log = document.querySelector('[data-session-log]');
  assert.ok(control('newer'));
  assert.equal(log.querySelector('[data-dlg-card="hidden"]'), null);
  assert.equal(log.querySelector('[data-system-event="folded"]'), null);
  assert.ok(log.querySelector('[data-delegations-slot^="trailing"] [data-dlg-card="active"]'));
  await click('newer');
  assert.ok(log.querySelector('[data-delegations-slot="20"] [data-dlg-card="hidden"]'));
  assert.ok(log.querySelector('[data-system-slot="20"] [data-system-event="folded"]'));
  assert.ok(log.querySelector('[data-delegations-slot="22"] [data-dlg-card="active"]'));
});
