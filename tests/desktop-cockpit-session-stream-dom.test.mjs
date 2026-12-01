import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { applySessionStreamPatch, mergeStreamRound, SessionViewCache } from '../desktop/src/cockpit.ts';
import { diffStreamRound, roundBaseline } from '../src/task-center/session-stream.ts';

test('applySessionStreamPatch updates active round immutably and SessionViewCache enforces LRU bounds', () => {
  const at = '2026-11-30T00:00:00Z';
  const makeItem = (id, text = 'init') => ({
    workItem: { id, title: `T-${id}`, template: 'session', status: 'running', createdAt: at, updatedAt: at },
    stage: { id: `st-${id}`, workItemId: id, stageKey: 'session', agentId: 'codex', attempts: 1, status: 'claimed', updatedAt: at },
    session: {
      stageId: `st-${id}`, attempt: 1, state: 'running', permissionMode: 'auto', canAccept: false,
      approvals: [], pendingInputs: [],
      history: { totalRounds: 2, hasEarlier: false },
      rounds: [
        { number: 1, state: 'review', inputs: [{ seq: 1, text: 'hi', at, delivered: true }], steps: [], conclusion: 'done' },
        { number: 2, state: 'running', inputs: [{ seq: 2, text: 'go', at, delivered: true }], steps: [{ id: 'm1', kind: 'text', name: '说明', text }] },
      ],
    },
  });

  const item = makeItem('w1', 'chunk-1');
  const patched = applySessionStreamPatch(item, {
    revision: 2,
    attempt: 1,
    state: 'running',
    totalRounds: 2,
    round: {
      number: 2,
      state: 'running',
      inputs: [{ seq: 2, text: 'go', at, delivered: true }],
      steps: [{ id: 'm1', kind: 'text', name: '说明', text: 'chunk-1 chunk-2' }],
    },
    pendingInputs: [],
    approvals: [],
    contextUsage: { usedTokens: 12000, contextWindowTokens: 200000, source: 'codex' },
  });
  assert.equal(item.session.rounds[1].steps[0].text, 'chunk-1', 'original item must remain unmutated');
  assert.equal(patched.session.rounds[1].steps[0].text, 'chunk-1 chunk-2');
  assert.equal(patched.session.rounds[0].conclusion, 'done', 'earlier round preserved');
  assert.deepEqual(patched.session.contextUsage, { usedTokens: 12000, contextWindowTokens: 200000, source: 'codex' });

  // Mismatched attempt is ignored safely
  const ignored = applySessionStreamPatch(item, {
    revision: 3, attempt: 2, state: 'running', totalRounds: 2,
    round: patched.session.rounds[1], pendingInputs: [], approvals: [],
  });
  assert.equal(ignored, item);

  // LRU eviction & recency refresh & prune
  const lru = new SessionViewCache(2);
  lru.set(makeItem('a'));
  lru.set(makeItem('b'));
  assert.equal(lru.get('a')?.workItem.id, 'a'); // touches 'a', making 'b' oldest
  lru.set(makeItem('c'));
  assert.equal(lru.size, 2);
  assert.equal(lru.get('b'), undefined, 'least recently used session evicted');
  assert.equal(lru.get('a')?.workItem.id, 'a');
  assert.equal(lru.get('c')?.workItem.id, 'c');
  lru.prune(new Set(['c']));
  assert.equal(lru.size, 1);
  assert.equal(lru.get('a'), undefined);
});

test('stream patches carry only what changed since the previous frame and the desktop rebuilds the round from them', () => {
  const at = '2026-12-01T00:00:00Z';
  const big = 'x'.repeat(200_000);
  const round = (output, extra = {}) => ({ number: 3, state: 'running', inputs: [{ seq: 3, text: 'run', at, delivered: true }], steps: [
    { id: 'c1', kind: 'command', name: 'npm test', input: { command: 'npm test', content: 'y'.repeat(50_000) }, output, status: 'running' },
    { id: 'm1', kind: 'text', name: '说明', text: '进行中', ...extra },
  ] });
  const first = round(big);
  const sent = roundBaseline(first);
  // 输出追加了一行：只带追加部分，参数与说明都按「沿用」
  const grown = round(`${big}\nok`);
  const diff = diffStreamRound(sent, grown);
  assert.equal(diff.changed, true);
  assert.deepEqual(diff.patch.steps[0], { id: 'c1', same: true, outputAppend: { at: big.length, value: '\nok' } });
  assert.deepEqual(diff.patch.steps[1], { id: 'm1', same: true, keepText: true });
  assert.ok(JSON.stringify(diff.patch).length < 400, '增量里没有 200k 的输出与 50k 的参数');
  assert.equal(diffStreamRound(diff.next, round(`${big}\nok`)).changed, false, '没有变化时不必发');
  // 状态变化：给出完整元数据，输出仍按沿用
  const done = diffStreamRound(diff.next, { ...round(`${big}\nok`), steps: [{ ...round(`${big}\nok`).steps[0], status: 'ok' }, round('').steps[1]] });
  assert.equal(done.patch.steps[0].status, 'ok');
  assert.equal(done.patch.steps[0].keepOutput, true);
  assert.equal(done.patch.steps[0].input.command, 'npm test');
  // 非追加的改动（被替换）给完整值；轮次号变了按全新一轮
  assert.equal(diffStreamRound(sent, round('replaced')).patch.steps[0].output, 'replaced');
  assert.equal(diffStreamRound(sent, { ...round(big), number: 4 }).patch.steps[0].output, big);

  // 桌面端还原：本地有上一帧的内容时接得上；本地内容比起点长（被整份拉取更新过）也接得对
  const local = { ...first, steps: first.steps.map(step => ({ ...step })) };
  const rebuilt = mergeStreamRound(local, diff.patch);
  assert.equal(rebuilt.steps[0].output, `${big}\nok`);
  assert.equal(rebuilt.steps[0].input.content.length, 50_000);
  assert.equal(rebuilt.steps[1].text, '进行中');
  const pollNewer = { ...first, steps: [{ ...first.steps[0], output: `${big}\nok` }, first.steps[1]] };
  assert.equal(mergeStreamRound(pollNewer, diff.patch).steps[0].output, `${big}\nok`, '不会重复接上同一段');
  // 本地没有沿用所需的内容：对不上，交给调用方重连
  assert.equal(mergeStreamRound(undefined, diff.patch), undefined);
  assert.equal(mergeStreamRound({ ...first, steps: [{ ...first.steps[0], output: 'short' }, first.steps[1]] }, diff.patch), undefined);
});

test('CockpitApp subscribes to active session SSE stream, renders patches immediately, slows background polling, switches cleanly, and falls back on 404', async t => {
  const dom = new JSDOM('<div id="app"></div>', { url: 'http://stream-ui.invalid/' });
  const originals = new Map(['window', 'document', 'FormData', 'AbortController', 'fetch', 'localStorage'].map(k => [k, globalThis[k]]));
  const store = new Map();
  Object.assign(globalThis, {
    window: dom.window,
    document: dom.window.document,
    FormData: dom.window.FormData,
    AbortController: dom.window.AbortController,
    localStorage: {
      getItem: k => store.get(k) ?? null,
      setItem: (k, v) => store.set(k, String(v)),
      removeItem: k => store.delete(k),
    },
  });

  const at = '2026-11-30T00:00:00Z';
  const makeSessionItem = (workId, stageId, title, text) => ({
    workItem: { id: workId, projectId: 'p', title, template: 'session', status: 'running', createdAt: at, updatedAt: at },
    stage: { id: stageId, workItemId: workId, stageKey: 'session', agentId: 'codex', attempts: 1, status: 'claimed', updatedAt: at },
    session: {
      stageId, attempt: 1, state: 'running', permissionMode: 'auto', canAccept: false,
      approvals: [], pendingInputs: [], worktree: '/wt',
      rounds: [{
        number: 1, state: 'running',
        inputs: [{ seq: 1, text: title, at, delivered: true }],
        steps: [{ id: 'm1', kind: 'text', name: '说明', text }],
      }],
    },
  });

  const snapshot = {
    available: true,
    sessionStream: true,
    project: { id: 'p', name: 'Demo', workspaceDir: '/wt', pathExists: true },
    projects: [{ id: 'p', name: 'Demo', workspaceDir: '/wt', pathExists: true }],
    agents: [{ id: 'codex', name: 'Codex', engine: 'codex' }],
    todayInterventions: { called: 0, proactive: 0, acceptance: 0, handoff: 0, escape: 0 },
    items: [
      makeSessionItem('w1', 's1', '会话一', '初始内容一'),
      makeSessionItem('w2', 's2', '会话二', '初始内容二'),
    ],
  };

  let cockpitPolls = 0;
  let return404ForStream = false;
  const openedStreams = [];
  const abortedStreams = [];
  const streamControllers = new Map();
  const enc = new TextEncoder();

  globalThis.fetch = async (url, options = {}) => {
    const parsed = new URL(url);
    const path = parsed.pathname;
    if (path === '/api/v1/events') {
      return new Response(new ReadableStream({
        start(controller) {
          options.signal?.addEventListener('abort', () => { try { controller.close(); } catch {} }, { once: true });
        },
      }), { headers: { 'content-type': 'text/event-stream' } });
    }
    if (path === '/api/v1/snapshot') return Response.json({ seq: 0, workItems: [] });
    if (path === '/api/v1/cockpit') {
      cockpitPolls++;
      return Response.json(snapshot);
    }
    const streamMatch = /^\/api\/v1\/cockpit\/sessions\/([^/]+)\/stream$/.exec(path);
    if (streamMatch) {
      const stageId = decodeURIComponent(streamMatch[1]);
      openedStreams.push(stageId);
      if (return404ForStream) return Response.json({ error: 'Not Found' }, { status: 404 });
      return new Response(new ReadableStream({
        start(controller) {
          streamControllers.set(stageId, controller);
          options.signal?.addEventListener('abort', () => {
            abortedStreams.push(stageId);
            try { controller.close(); } catch {}
          }, { once: true });
        },
      }), { headers: { 'content-type': 'text/event-stream' } });
    }
    throw new Error(`Unexpected request: ${path}`);
  };

  const { CoreClient } = await import('../desktop/src/api.ts');
  const { CockpitApp } = await import('../desktop/src/ui/cockpit.ts');
  const root = document.querySelector('#app');
  const app = new CockpitApp(new CoreClient('http://stream-ui.invalid', 'test'), root, () => {}, () => {}, snapshot, undefined, undefined, {
    pollIntervalMs: 35,
    reconcileIntervalMs: 10_000,
    minRetryMs: 20,
    maxRetryMs: 40,
  });
  t.after(() => {
    app.stop();
    dom.window.close();
    for (const [key, value] of originals) globalThis[key] = value;
  });

  const until = async (check, timeout = 2500) => {
    const end = Date.now() + timeout;
    while (!check()) {
      if (Date.now() > end) throw new Error('Timed out');
      await new Promise(r => setTimeout(r, 10));
    }
  };

  await app.start();
  app.focusTask('w1');
  await until(() => openedStreams.includes('s1'));
  assert.match(root.textContent, /初始内容一/);

  // Push a session.patch delta directly over SSE -> DOM updates immediately without polling /api/v1/cockpit
  const pollsBeforeDelta = cockpitPolls;
  streamControllers.get('s1').enqueue(enc.encode(`id: 2\nevent: session.patch\ndata: ${JSON.stringify({
    revision: 2,
    attempt: 1,
    state: 'running',
    totalRounds: 1,
    round: {
      number: 1,
      state: 'running',
      inputs: [{ seq: 1, text: '会话一', at, delivered: true }],
      steps: [{ id: 'm1', kind: 'text', name: '说明', text: '毫秒级实时流式内容' }],
    },
    pendingInputs: [],
    approvals: [],
  })}\n\n`));
  await until(() => root.textContent.includes('毫秒级实时流式内容'));

  // Background polling must be slowed down (reconcileIntervalMs = 10_000) instead of 35ms
  await new Promise(r => setTimeout(r, 140));
  assert.equal(cockpitPolls, pollsBeforeDelta, 'active session stream must slow down full /api/v1/cockpit polling');

  // Switching to session w2 aborts s1 stream and opens s2 stream
  app.focusTask('w2');
  await until(() => abortedStreams.includes('s1') && openedStreams.includes('s2'));
  assert.match(root.textContent, /初始内容二/);

  // Switching back to w1 with 404 stream triggers graceful fallback to fast polling (35ms)
  return404ForStream = true;
  app.focusTask('w1');
  await until(() => abortedStreams.includes('s2') && openedStreams.filter(s => s === 's1').length >= 2);
  const pollsBeforeFallback = cockpitPolls;
  await until(() => cockpitPolls > pollsBeforeFallback, 1000);

  // 404 只说明这个会话没有流：其他会话照常开流，不会整体退回轮询
  return404ForStream = false;
  const s2Opened = openedStreams.filter(s => s === 's2').length;
  app.focusTask('w2');
  await until(() => openedStreams.filter(s => s === 's2').length > s2Opened);
  const s1Opened = openedStreams.filter(s => s === 's1').length;
  app.focusTask('w1');
  await new Promise(r => setTimeout(r, 120));
  assert.equal(openedStreams.filter(s => s === 's1').length, s1Opened, '被 404 拒绝过的会话不再反复开流');
});
