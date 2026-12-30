import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import {
  compareSessionAsOf,
  hydrateSessionOnSelect,
  isServerTruncatedStepOutput,
  resolveSessionEmptyViewState,
  SessionSyncTracker,
} from '../desktop/src/session-sync.ts';
import { CoreClient } from '../desktop/src/api.ts';
import { CockpitApp } from '../desktop/src/ui/cockpit.ts';
import { offlineFetch } from './helpers/quiet-session.mjs';

const AT = '2026-12-24T00:04:26.000Z';
const enc = new TextEncoder();

function makeRound(number, opts = {}) {
  return {
    number,
    state: opts.state ?? 'review',
    inputs: opts.inputs ?? [{ seq: number, text: `第${number}轮输入`, at: AT, delivered: true }],
    steps: opts.steps ?? [{ id: `s-${number}`, kind: 'text', name: '说明', text: opts.text ?? `第${number}轮内容` }],
    ...(opts.conclusion !== undefined ? { conclusion: opts.conclusion } : opts.state === 'running' ? {} : { conclusion: `第${number}轮结论` }),
    ...(opts.error ? { error: opts.error } : {}),
    ...(opts.intervention ? { intervention: opts.intervention } : {}),
  };
}

function makeFull(workId, stageId, title, rounds, opts = {}) {
  const attempts = opts.attempts ?? 5;
  const state = opts.state ?? (rounds.at(-1)?.state === 'running' ? 'running' : 'waiting');
  return {
    workItem: {
      id: workId, projectId: 'p', title, template: 'session', status: opts.stageStatus === 'completed' ? 'completed' : 'running',
      createdAt: AT, updatedAt: AT,
      ...(opts.archivedAt ? { archivedAt: opts.archivedAt } : {}),
    },
    stage: {
      id: stageId, workItemId: workId, stageKey: 'session', agentId: 'codex',
      attempts, status: opts.stageStatus ?? 'claimed', updatedAt: AT,
      ...(opts.resumedFrom !== undefined ? { resumedFrom: opts.resumedFrom } : {}),
    },
    session: {
      stageId, attempt: attempts, state, permissionMode: 'auto', canAccept: false,
      approvals: opts.approvals ?? [], pendingInputs: opts.pendingInputs ?? [], worktree: '/wt',
      ...(opts.fault ? { fault: opts.fault } : {}),
      ...(opts.resume ? { resume: opts.resume } : {}),
      ...(opts.workspace ? { workspace: opts.workspace } : {}),
      ...(opts.history ? { history: opts.history } : { history: { totalRounds: rounds.at(-1)?.number ?? rounds.length, hasEarlier: (rounds[0]?.number ?? 1) > 1 } }),
      rounds,
    },
    ...(opts.asOf ? { asOf: opts.asOf } : {}),
  };
}

function makeSummary(workId, stageId, title, opts = {}) {
  const attempts = opts.attempts ?? 5;
  return {
    workItem: {
      id: workId, projectId: 'p', title, template: 'session', status: opts.stageStatus === 'completed' ? 'completed' : 'running',
      createdAt: AT, updatedAt: AT,
      ...(opts.archivedAt ? { archivedAt: opts.archivedAt } : {}),
    },
    stage: {
      id: stageId, workItemId: workId, stageKey: 'session', agentId: 'codex',
      attempts, status: opts.stageStatus ?? 'claimed', updatedAt: AT,
      ...(opts.resumedFrom !== undefined ? { resumedFrom: opts.resumedFrom } : {}),
    },
    session: {
      stageId, attempt: attempts, state: opts.state ?? 'running', permissionMode: 'auto', canAccept: false,
      approvals: [], pendingInputs: opts.pendingInputs ?? [], worktree: '/wt',
      rounds: [],
      summaryOnly: true,
    },
  };
}

function makeSnapshot(items, opts = {}) {
  return {
    available: true,
    sessionStream: opts.sessionStream ?? true,
    latestEventSeq: 100,
    ...(opts.asOf ? { asOf: opts.asOf } : {}),
    project: { id: 'p', name: 'Demo', workspaceDir: '/wt', pathExists: true },
    projects: [{ id: 'p', name: 'Demo', workspaceDir: '/wt', pathExists: true }],
    agents: [{ id: 'codex', name: 'Codex', engine: 'codex' }],
    todayInterventions: { called: 0, proactive: 0, acceptance: 0, handoff: 0, escape: 0 },
    items,
  };
}

function setupDom(t) {
  const dom = new JSDOM('<div id="app"></div>', { url: 'http://sync-ui.invalid/' });
  const originals = new Map(['window', 'document', 'HTMLElement', 'Element', 'Node', 'FormData', 'AbortController', 'fetch', 'localStorage'].map(k => [k, globalThis[k]]));
  const store = new Map();
  Object.assign(globalThis, {
    window: dom.window,
    document: dom.window.document,
    HTMLElement: dom.window.HTMLElement,
    Element: dom.window.Element,
    Node: dom.window.Node,
    FormData: dom.window.FormData,
    AbortController: dom.window.AbortController,
    localStorage: {
      getItem: k => store.get(k) ?? null,
      setItem: (k, v) => store.set(k, String(v)),
      removeItem: k => store.delete(k),
    },
  });
  t.after(() => {
    dom.window.close();
    for (const [k, v] of originals) globalThis[k] = v;
  });
  return dom;
}

const until = async (check, timeout = 2500) => {
  const end = Date.now() + timeout;
  while (!check()) {
    if (Date.now() > end) throw new Error('Timed out waiting for condition');
    await new Promise(r => setTimeout(r, 10));
  }
};

test('session-sync pure helpers: asOf comparison, safe LRU/wakeup hydration, 3-state classifier, server truncation marker', () => {
  assert.equal(compareSessionAsOf({ epoch: 'e1', seq: 5 }, { epoch: 'e1', seq: 3 }), 'newer');
  assert.equal(compareSessionAsOf({ epoch: 'e1', seq: 2 }, { epoch: 'e1', seq: 3 }), 'older');
  assert.equal(compareSessionAsOf({ epoch: 'e1', seq: 3 }, { epoch: 'e1', seq: 3 }), 'equal');
  assert.equal(compareSessionAsOf({ epoch: 'e2', seq: 1 }, { epoch: 'e1', seq: 99 }), 'newer');
  assert.equal(compareSessionAsOf(undefined, { epoch: 'e1', seq: 3 }), 'unknown');

  // Same-attempt LRU hydration preserves waiting state, fault & resume instead of clobbering with sidebar fallback running
  const cachedWaiting = makeFull('w2', 's2', 'B', [makeRound(17)], {
    attempts: 5, state: 'waiting',
    fault: { kind: 'network', summary: '超时', at: AT, recoverable: true, recoveryMode: 'live' },
    resume: { available: true },
    asOf: { epoch: 'e1', seq: 10 },
  });
  const summaryFallbackRunning = makeSummary('w2', 's2', 'B', { attempts: 5, state: 'running' });
  const h1 = hydrateSessionOnSelect(summaryFallbackRunning, cachedWaiting);
  assert.equal(h1.transitional, false);
  assert.equal(h1.item.session.state, 'waiting');
  assert.equal(h1.item.session.fault?.kind, 'network');
  assert.equal(h1.item.session.resume?.available, true);
  assert.deepEqual(h1.item.asOf, { epoch: 'e1', seq: 10 });

  // Cross-attempt hibernation wakeup (resumedFrom present): borrows ONLY rounds & history, clears approvals/pendingInputs, transitional=true
  const cachedWithApproval = makeFull('w2', 's2', 'B', [makeRound(18)], {
    attempts: 5,
    approvals: [{ id: 'ap-1', tool: 'Bash', detail: 'rm', status: 'pending', at: AT }],
    pendingInputs: [{ seq: 9, text: 'old pending', at: AT, delivered: false }],
  });
  const wokenSummary = makeSummary('w2', 's2', 'B', { attempts: 6, resumedFrom: 5, state: 'running' });
  const hWake = hydrateSessionOnSelect(wokenSummary, cachedWithApproval);
  assert.equal(hWake.transitional, true);
  assert.equal(hWake.item.session.summaryOnly, true);
  assert.equal(hWake.item.session.rounds.length, 1);
  assert.equal(hWake.item.session.approvals.length, 0, 'old approvals must not leak across attempts');
  assert.equal(hWake.item.session.pendingInputs.length, 0, 'old pendingInputs must not leak across attempts');

  // Fresh restart without resumedFrom: MUST NOT borrow old rounds
  const freshRestartSummary = makeSummary('w2', 's2', 'B', { attempts: 6, state: 'running' });
  const hRestart = hydrateSessionOnSelect(freshRestartSummary, cachedWithApproval);
  assert.equal(hRestart.transitional, false);
  assert.equal(hRestart.item.session.rounds.length, 0);

  // 3-state empty classifier (attempts===0 -> empty; summaryOnly with attempts>0 -> loading even with pendingInputs!)
  assert.equal(resolveSessionEmptyViewState(makeSummary('w0', 's0', 'New', { attempts: 0 }), { visibleRoundCount: 0, pendingInputCount: 0 }), 'empty');
  assert.equal(resolveSessionEmptyViewState(makeSummary('w2', 's2', 'B', { attempts: 5 }), { visibleRoundCount: 0, pendingInputCount: 1 }), 'loading');
  assert.equal(resolveSessionEmptyViewState(makeSummary('w2', 's2', 'B', { attempts: 5 }), { visibleRoundCount: 0, pendingInputCount: 0, detailError: 'boom' }), 'load_error');
  assert.equal(resolveSessionEmptyViewState(makeFull('w2', 's2', 'B', [], { attempts: 5 }), { visibleRoundCount: 0, pendingInputCount: 0 }), 'empty');
  assert.equal(resolveSessionEmptyViewState(makeFull('w2', 's2', 'B', [makeRound(1)], { attempts: 5 }), { visibleRoundCount: 1, pendingInputCount: 0 }), 'ready');

  // Server truncation detection: structured outputTruncated is authoritative; short text mentioning marker must NOT false-positive
  assert.equal(isServerTruncatedStepOutput({ output: 'short text', outputTruncated: true }), true);
  assert.equal(isServerTruncatedStepOutput({ output: 'abc\n…[输出过长已截断，完整日志保存在磁盘]', outputTruncated: false }), false);
  assert.equal(isServerTruncatedStepOutput({ output: 'abc\n…[输出过长已截断，完整日志保存在磁盘]' }), false, '64-byte string without outputTruncated must not false-positive');
  assert.equal(isServerTruncatedStepOutput({ output: `${'x'.repeat(70_000)}\n…[输出过长已截断，原始 500000 字节，完整日志保存在磁盘]…\ntail` }), true, 'legacy >=64KiB output with marker still detected');
  assert.equal(isServerTruncatedStepOutput('normal output'), false);
});

test('REPRO 1 & Stream Exclusivity: in-flight refresh(selected=w1) returning summaryOnly never wipes w2, and stream owns active session after first snapshot', async t => {
  const dom = setupDom(t);
  let resolveSlowRefresh;
  let detailCalls = 0;
  const streamCtrls = new Map();

  globalThis.fetch = async (url, options = {}) => {
    const u = new URL(url);
    if (u.pathname === '/api/v1/events') {
      return new Response(new ReadableStream({
        start(c) {
          c.enqueue(enc.encode('retry: 2000\n\n'));
          options.signal?.addEventListener('abort', () => { try { c.close(); } catch {} }, { once: true });
        },
      }), { headers: { 'content-type': 'text/event-stream' } });
    }
    if (u.pathname === '/api/v1/health') return Response.json({ ok: true });
    if (u.pathname === '/api/v1/cockpit') {
      const sel = u.searchParams.get('selectedWorkItemId');
      if (sel === 'w1') {
        return new Promise(res => {
          resolveSlowRefresh = () => res(Response.json(makeSnapshot([
            makeFull('w1', 's1', 'A', [makeRound(1)], { attempts: 1, asOf: { epoch: 'e1', seq: 11 } }),
            makeSummary('w2', 's2', 'B', { attempts: 5, state: 'running' }),
          ], { asOf: { epoch: 'e1', seq: 11 } })));
        });
      }
      // Late/stale GET for w2 with lower asOf.seq than stream!
      return Response.json(makeSnapshot([
        makeSummary('w1', 's1', 'A', { attempts: 1 }),
        makeFull('w2', 's2', 'B', [makeRound(17)], { attempts: 5, state: 'waiting', asOf: { epoch: 'e1', seq: 15 } }),
      ], { asOf: { epoch: 'e1', seq: 15 } }));
    }
    if (u.pathname === '/api/v1/cockpit/sessions/s2') {
      detailCalls++;
      return Response.json(makeFull('w2', 's2', 'B', [makeRound(18, { state: 'running' })], { attempts: 5, asOf: { epoch: 'e1', seq: 18 } }));
    }
    const sm = /^\/api\/v1\/cockpit\/sessions\/([^/]+)\/stream$/.exec(u.pathname);
    if (sm) {
      const sid = decodeURIComponent(sm[1]);
      return new Response(new ReadableStream({
        start(c) {
          streamCtrls.set(sid, c);
          c.enqueue(enc.encode('retry: 2000\n\n'));
          options.signal?.addEventListener('abort', () => { try { c.close(); } catch {} }, { once: true });
        },
      }), { headers: { 'content-type': 'text/event-stream' } });
    }
    return Response.json({});
  };

  const root = dom.window.document.getElementById('app');
  const initial = makeSnapshot([
    makeFull('w1', 's1', 'A', [makeRound(1)], { attempts: 1, asOf: { epoch: 'e1', seq: 1 } }),
    makeSummary('w2', 's2', 'B', { attempts: 5, state: 'running' }),
  ], { asOf: { epoch: 'e1', seq: 1 } });
  const app = new CockpitApp(new CoreClient('http://sync-ui.invalid', 'tok'), root, () => {}, () => {}, initial, undefined, undefined, {
    pollIntervalMs: 1500, reconcileIntervalMs: 15000, detailFallbackMs: 500, detailRetryDelaysMs: [15, 30],
  });
  t.after(() => app.stop());
  await app.start();

  // Seed w2 in LRU at Round 17 waiting
  app['sessionLru'].set(makeFull('w2', 's2', 'B', [makeRound(17)], { attempts: 5, state: 'waiting', asOf: { epoch: 'e1', seq: 5 } }));
  app['select']('w1');
  const refreshInFlight = app['refresh']();
  await until(() => Boolean(resolveSlowRefresh));

  // Switch to w2 while refresh(selected=w1) is still in flight
  app['select']('w2');
  await until(() => streamCtrls.has('s2'));
  // Stream sent only retry header (no snapshot yet): sessionStreamLive MUST still be false!
  assert.equal(app['sessionStreamLive'], false, 'sessionStreamLive must wait for first snapshot frame');
  assert.equal(app['activePollIntervalMs'](), 1500, 'polling must stay fast until first snapshot arrives');
  assert.equal(app['current'].session.state, 'waiting', 'sidebar summary fallback must not clobber cached state');
  assert.equal(detailCalls, 0, 'opening stream must not eagerly fire redundant detail GET');

  // Now stale refresh(selected=w1) returns w2 as summaryOnly:true -> MUST NOT wipe w2!
  resolveSlowRefresh();
  await refreshInFlight;
  assert.equal(app['current'].session.summaryOnly, undefined);
  assert.equal(app['current'].session.rounds[0].number, 17);
  assert.ok(!root.textContent.includes('正在准备会话与第一轮输入…'));

  // Stream delivers first snapshot with Round 18 (asOf.seq=20)
  streamCtrls.get('s2').enqueue(enc.encode(`id: 1\nevent: session.snapshot\ndata: ${JSON.stringify({
    revision: 1,
    asOf: { epoch: 'e1', seq: 20 },
    item: makeFull('w2', 's2', 'B', [makeRound(18, { state: 'running' })], { attempts: 5, asOf: { epoch: 'e1', seq: 20 } }),
  })}\n\n`));
  await until(() => root.textContent.includes('第18轮内容'));
  assert.equal(app['sessionStreamLive'], true, 'first snapshot activates sessionStreamLive');
  assert.equal(app['activePollIntervalMs'](), 15000);
  assert.equal(detailCalls, 0, 'stream snapshot cancels fallback detail GET');

  // Stale refresh returning Round 17 (asOf.seq=15 < 20) MUST be rejected by stream exclusivity & asOf!
  await app['refresh']();
  assert.equal(app['current'].session.rounds[0].number, 18);
  assert.ok(root.textContent.includes('第18轮内容'));
});

test('Red-team 4 legal shrinkage/reopen cases accepted via asOf (5->4 retry hide, failed->running, settled->reopened, compacted output, new epoch)', () => {
  const tracker = new SessionSyncTracker();
  const base5 = makeFull('w2', 's2', 'B', [
    makeRound(1), makeRound(2), makeRound(3), makeRound(4),
    makeRound(5, { state: 'interrupted', error: { kind: 'network', summary: 'err', retryable: true } }),
  ], { attempts: 5, asOf: { epoch: 'e1', seq: 10 } });
  assert.equal(tracker.acceptFullUpdate('w2', 5, base5.asOf, 'stream_snapshot'), true);

  // 1) Retry hides failed round: 5 rounds -> 4 rounds (asOf.seq=11 > 10)
  const shrunk4 = makeFull('w2', 's2', 'B', [makeRound(1), makeRound(2), makeRound(3), makeRound(4)], { attempts: 5, asOf: { epoch: 'e1', seq: 11 } });
  const r1 = tracker.reconcileRefreshItem({ incoming: shrunk4, currentLocal: base5, isSelected: true, genAtStart: 1 });
  assert.equal(r1.item.session.rounds.length, 4);

  // 2) Same round number changes from failed -> running (asOf.seq=12)
  const running4 = makeFull('w2', 's2', 'B', [makeRound(1), makeRound(2), makeRound(3), makeRound(4, { state: 'running', text: 'new' })], { attempts: 5, asOf: { epoch: 'e1', seq: 12 } });
  const r2 = tracker.reconcileRefreshItem({ incoming: running4, currentLocal: r1.item, isSelected: true, genAtStart: 1 });
  assert.equal(r2.item.session.rounds[3].state, 'running');

  // 3) Settled round reopened by agy wakeup (asOf.seq=13)
  const settled4 = makeFull('w2', 's2', 'B', [makeRound(4, { state: 'review', conclusion: 'done' })], { attempts: 5, asOf: { epoch: 'e1', seq: 13 } });
  const r3 = tracker.reconcileRefreshItem({ incoming: settled4, currentLocal: r2.item, isSelected: true, genAtStart: 1 });
  assert.equal(r3.item.session.rounds[0].state, 'review');
  const reopened4 = makeFull('w2', 's2', 'B', [makeRound(4, { state: 'running', text: 'woken' })], { attempts: 5, asOf: { epoch: 'e1', seq: 14 } });
  const r4 = tracker.reconcileRefreshItem({ incoming: reopened4, currentLocal: r3.item, isSelected: true, genAtStart: 1 });
  assert.equal(r4.item.session.rounds[0].state, 'running');

  // 4) Backend compaction makes output shorter (asOf.seq=15) & Core restart new epoch with seq=1 accepted!
  const shorter = makeFull('w2', 's2', 'B', [makeRound(4, { steps: [{ id: 's-4', kind: 'command', name: 'run', output: 'short' }] })], { attempts: 5, asOf: { epoch: 'e2', seq: 1 } });
  const r5 = tracker.reconcileRefreshItem({ incoming: shorter, currentLocal: r4.item, isSelected: true, genAtStart: 1 });
  assert.equal(r5.item.session.rounds[0].steps[0].output, 'short');
});

test('3-state loading/error/empty transitions, bounded retries, manual retry button, fallback on hung stream, and logKey/DOM cache isolation', async t => {
  const dom = setupDom(t);
  let detailAttempts = 0;
  let shouldFailDetail = true;

  globalThis.fetch = async (url, options = {}) => {
    const u = new URL(url);
    if (u.pathname === '/api/v1/events') {
      return new Response(new ReadableStream({
        start(c) {
          c.enqueue(enc.encode('retry: 2000\n\n'));
          options.signal?.addEventListener('abort', () => { try { c.close(); } catch {} }, { once: true });
        },
      }), { headers: { 'content-type': 'text/event-stream' } });
    }
    if (u.pathname === '/api/v1/health') return Response.json({ ok: true });
    if (u.pathname === '/api/v1/cockpit/sessions/s2') {
      detailAttempts++;
      if (shouldFailDetail) return Promise.reject(new Error('core busy'));
      return Response.json(makeFull('w2', 's2', 'B', [makeRound(19)], { attempts: 5, asOf: { epoch: 'e1', seq: 30 } }));
    }
    if (u.pathname.endsWith('/stream')) {
      // Hung stream: sends only retry header, never sends snapshot -> triggers fallback detail GET!
      return new Response(new ReadableStream({
        start(c) {
          c.enqueue(enc.encode('retry: 2000\n\n'));
          options.signal?.addEventListener('abort', () => { try { c.close(); } catch {} }, { once: true });
        },
      }), { headers: { 'content-type': 'text/event-stream' } });
    }
    return Response.json(makeSnapshot([]));
  };

  const root = dom.window.document.getElementById('app');
  const initial = makeSnapshot([
    makeSummary('w0', 's0', '全新会话', { attempts: 0 }),
    makeSummary('w2', 's2', '已有历史会话', { attempts: 5 }),
  ]);
  const app = new CockpitApp(new CoreClient('http://sync-ui.invalid', 'tok'), root, () => {}, () => {}, initial, undefined, undefined, {
    pollIntervalMs: 60000, reconcileIntervalMs: 60000, detailFallbackMs: 30, detailRetryDelaysMs: [15, 15],
  });
  t.after(() => app.stop());
  await app.start();

  // attempts === 0 shows true empty state
  app['select']('w0');
  assert.ok(root.querySelector('[data-session-empty]')?.textContent?.includes('正在准备会话与第一轮输入…'));

  // Select w2 (attempts=5, summaryOnly=true) + seed optimistic input -> MUST still show loading indicator!
  app['optimisticInputs'].set('w2', [{
    localId: 'opt-1', seq: 11, minServerSeq: 10, text: '刚发出的新消息',
    at: new Date(Date.now() - 45_000).toISOString(), attempt: 4,
  }]);
  app['select']('w2');
  assert.ok(root.querySelector('[data-session-load-state="loading"]')?.textContent?.includes('正在加载对话记录…'));
  assert.ok(root.textContent.includes('刚发出的新消息'), 'optimistic input preserved during summaryOnly >30s & attempt mismatch');

  // Wait for fallback + 2 retries (total 3 attempts) to exhaust -> transitions cleanly to load_error with retry button!
  await until(() => Boolean(root.querySelector('[data-session-load-state="load_error"]')));
  assert.equal(detailAttempts, 3, 'initial fallback + 2 backoff retries');
  assert.ok(root.querySelector('[data-session-detail-retry]'), 'manual retry button rendered');
  assert.ok(app['optimisticInputs'].has('w2'), 'optimistic bubble must NOT be pruned while still summaryOnly');

  // Click manual retry -> succeeds and renders Round 19!
  shouldFailDetail = false;
  root.querySelector('[data-session-detail-retry]').click();
  await until(() => root.textContent.includes('第19轮内容'));
  assert.equal(root.querySelector('[data-session-load-state]'), null);
  assert.equal(root.querySelector('[data-session-empty]'), null);
  // Full snapshot arrived with opt-1 still unmatched >30s -> marked unconfirmed instead of silently deleted!
  const remainingOpt = app['optimisticInputs'].get('w2')?.[0];
  assert.ok(remainingOpt?.failedError?.includes('送达状态未确认'));
});

test('完整对账接管慢详情后，迟到的 401 和 503 不得登出或污染正文；当前请求仍须鉴权', async t => {
  const dom = setupDom(t);
  const root = dom.window.document.getElementById('app');
  const signedOut = [];
  const summary = id => makeSummary(id, 's-' + id, id, { stageStatus: 'completed' });
  const snapshot = (selected, seq) => makeSnapshot(['one', 'two', 'three'].map(id => selected === id
    ? makeFull(id, 's-' + id, id, [makeRound(seq)], { stageStatus: 'completed' })
    : summary(id)), { sessionStream: false, asOf: { epoch: 'e1', seq } });
  const initial = snapshot(undefined, 1);
  const fallback = offlineFetch(initial);
  const pending = new Map();
  let next = initial;
  globalThis.fetch = async (url, options = {}) => {
    const { pathname } = new URL(url);
    if (pathname === '/api/v1/cockpit') return Response.json(next);
    if (pathname.startsWith('/api/v1/cockpit/sessions/s-')) {
      // 模拟传输层取消过迟，仍能解析到响应。
      return new Promise(resolve => pending.set(pathname.split('s-').at(-1), {
        signal: options.signal,
        rejectWith: status => resolve(Response.json({ error: 'detail-' + status }, { status })),
      }));
    }
    return fallback(url);
  };
  const app = new CockpitApp(new CoreClient('http://sync-ui.invalid', 'tok'), root,
    reason => signedOut.push(reason), undefined, initial, undefined, undefined,
    { pollIntervalMs: 60000, detailRetryDelaysMs: [] });
  t.after(() => app.stop());
  await app.start();
  for (const [id, status, seq] of [['one', 401, 2], ['two', 503, 3]]) {
    app.focusTask(id);
    await until(() => pending.has(id));
    const detail = pending.get(id);
    await app.refresh();
    assert.ok(!detail.signal.aborted, '只收到摘要应继续等待');
    next = snapshot(id, seq);
    await app.refresh();
    assert.ok(root.textContent.includes('第' + seq + '轮内容'));
    // SessionReads 在最后一个读者的 finally 才取消共享传输。
    await new Promise(resolve => setTimeout(resolve, 0));
    const cancelled = detail.signal.aborted;
    detail.rejectWith(status);
    await new Promise(resolve => setTimeout(resolve, 0));
    assert.deepEqual(signedOut, []);
    assert.equal(app.sessionSync.detailErrorOf(id), undefined);
    assert.ok(cancelled, '采信完整对账后应立即取消在途详情');
    assert.equal(app.current.session.rounds.at(-1).number, seq);
  }
  app.focusTask('three');
  await until(() => pending.has('three'));
  pending.get('three').rejectWith(401);
  await until(() => signedOut.length);
  assert.deepEqual(signedOut, ['detail-401']);
});

test('Wakeup cross-attempt transition borrows rounds without polluting LRU, and server-truncated step output renders honest label', async t => {
  const dom = setupDom(t);
  globalThis.fetch = async (url, options = {}) => {
    const u = new URL(url);
    if (u.pathname === '/api/v1/events') {
      return new Response(new ReadableStream({
        start(c) {
          c.enqueue(enc.encode('retry: 2000\n\n'));
          options.signal?.addEventListener('abort', () => { try { c.close(); } catch {} }, { once: true });
        },
      }), { headers: { 'content-type': 'text/event-stream' } });
    }
    if (u.pathname === '/api/v1/health') return Response.json({ ok: true });
    if (u.pathname.endsWith('/stream')) {
      return new Response(new ReadableStream({
        start(c) {
          c.enqueue(enc.encode('retry: 2000\n\n'));
          options.signal?.addEventListener('abort', () => { try { c.close(); } catch {} }, { once: true });
        },
      }), { headers: { 'content-type': 'text/event-stream' } });
    }
    return Response.json(makeSnapshot([]));
  };

  const truncatedOut = `${'a'.repeat(13_000)}\n…[输出过长已截断，原始 500000 字节，完整日志保存在磁盘]…\ntail`;
  const cachedA5 = makeFull('w2', 's2', 'B', [
    makeRound(18, { steps: [{ id: 'cmd-1', kind: 'command', name: 'npm test', status: 'ok', output: truncatedOut, outputTruncated: true }] }),
  ], { attempts: 5, approvals: [{ id: 'old-ap', tool: 'Bash', detail: 'x', status: 'pending', at: AT }] });

  const root = dom.window.document.getElementById('app');
  const initial = makeSnapshot([
    makeSummary('w2', 's2', 'B', { attempts: 6, resumedFrom: 5, state: 'running' }),
  ]);
  const app = new CockpitApp(new CoreClient('http://sync-ui.invalid', 'tok'), root, () => {}, () => {}, initial, undefined, undefined, {
    pollIntervalMs: 60000, reconcileIntervalMs: 60000, detailFallbackMs: 60000,
  });
  t.after(() => app.stop());
  await app.start();

  app['sessionLru'].set(cachedA5);
  app['select']('w2');

  // Transitional rendering shows Round 18 without blanking, clears old approval, and keeps LRU untouched at attempt 5!
  assert.ok(root.textContent.includes('第18轮结论'));
  assert.equal(app['current'].session.approvals.length, 0);
  assert.equal(app['sessionLru'].get('w2')?.stage.attempts, 5, 'transitional item must never overwrite sessionLru');

  // Open process + step details to verify honest server-truncated output label
  const stepDetails = root.querySelector('details[data-step="cmd-1"]');
  assert.ok(stepDetails, 'command step rendered');
  stepDetails.open = true;
  stepDetails.dispatchEvent(new dom.window.Event('toggle'));
  const expandBtn = root.querySelector('[data-session-output-expand="cmd-1"]');
  assert.ok(expandBtn, 'expand button rendered for >12k truncated snippet');
  assert.equal(expandBtn.textContent, '展开已缓存片段', 'must not falsely claim 显示全部 when server-truncated');
  expandBtn.click();
  assert.ok(root.querySelector('[data-session-output-truncated]')?.textContent?.includes('服务端已截断超长输出'));
});

test('Stage 3 回归（Codex P1-01）：被拒绝的陈旧 SSE 首帧不得获得独占权或污染 textAppend，补丁失配须先释放独占权', async t => {
  const dom = setupDom(t);
  let streamOpens = 0;
  const streamCtrls = [];
  let refreshReturnItem = makeFull('w1', 's1', 'A', [
    makeRound(1, { state: 'running', text: 'xyz', conclusion: undefined }),
  ], { attempts: 1, asOf: { epoch: 'e1', seq: 3 } });

  globalThis.fetch = async (url, options = {}) => {
    const u = new URL(url);
    if (u.pathname === '/api/v1/events') {
      return new Response(new ReadableStream({
        start(c) {
          c.enqueue(enc.encode('retry: 2000\n\n'));
          options.signal?.addEventListener('abort', () => { try { c.close(); } catch {} }, { once: true });
        },
      }), { headers: { 'content-type': 'text/event-stream' } });
    }
    if (u.pathname === '/api/v1/health') return Response.json({ ok: true });
    if (u.pathname === '/api/v1/cockpit') {
      return Response.json(makeSnapshot([refreshReturnItem], { asOf: refreshReturnItem.asOf }));
    }
    if (u.pathname === '/api/v1/cockpit/sessions/s1/stream') {
      streamOpens += 1;
      return new Response(new ReadableStream({
        start(c) {
          streamCtrls.push(c);
          c.enqueue(enc.encode('retry: 2000\n\n'));
          options.signal?.addEventListener('abort', () => { try { c.close(); } catch {} }, { once: true });
        },
      }), { headers: { 'content-type': 'text/event-stream' } });
    }
    return Response.json(makeSnapshot([]));
  };

  const root = dom.window.document.getElementById('app');
  const initial = makeSnapshot([refreshReturnItem], { asOf: { epoch: 'e1', seq: 3 } });
  const app = new CockpitApp(new CoreClient('http://sync-p101.invalid', 'tok'), root, () => {}, () => {}, initial, undefined, undefined, {
    pollIntervalMs: 60000, reconcileIntervalMs: 60000, detailFallbackMs: 60000,
  });
  t.after(() => app.stop());
  await app.start();
  app['select']('w1');
  await until(() => streamOpens === 1);

  // 1. 延迟到达的旧 SSE 首帧 seq=2（正文 abc）必须被拒且不得获得独占权，也不得让后续 patch 把 ! 拼到 xyz 上
  const staleSnap = makeFull('w1', 's1', 'A', [
    makeRound(1, { state: 'running', text: 'abc', conclusion: undefined }),
  ], { attempts: 1, asOf: { epoch: 'e1', seq: 2 } });
  streamCtrls[0].enqueue(enc.encode(`event: session.snapshot\ndata: ${JSON.stringify({ revision: 1, asOf: { epoch: 'e1', seq: 2 }, item: staleSnap })}\n\n`));
  // 紧跟着发来基于 abc 的 seq=4 patch
  try {
    streamCtrls[0].enqueue(enc.encode(`event: session.patch\ndata: ${JSON.stringify({
      revision: 2, asOf: { epoch: 'e1', seq: 4 }, attempt: 1, state: 'running', totalRounds: 1, pendingInputs: [], approvals: [],
      round: { number: 1, state: 'running', inputs: [{ seq: 1, text: '第1轮输入', at: AT, delivered: true }], steps: [{ id: 's-1', same: true, textAppend: { at: 3, value: '!' } }] },
    })}\n\n`));
  } catch { /* stream already aborted on stale snapshot */ }

  await until(() => streamOpens >= 2, 1500);
  assert.notEqual(app['current'].session.rounds[0].steps[0].text, 'xyz!', '陈旧首帧被拒后绝不可拼接出 xyz!');

  // 2. 新连接送来 seq=13 正常基线后，再发一次基线失配补丁触发 5s 限流：必须先释放独占权让兜底 GET seq=15 生效
  const snap13 = makeFull('w1', 's1', 'A', [
    makeRound(1, { state: 'running', text: 'base-13', conclusion: undefined }),
  ], { attempts: 1, asOf: { epoch: 'e1', seq: 13 } });
  streamCtrls[1].enqueue(enc.encode(`event: session.snapshot\ndata: ${JSON.stringify({ revision: 1, asOf: { epoch: 'e1', seq: 13 }, item: snap13 })}\n\n`));
  await until(() => app['current'].session.rounds[0].steps[0].text === 'base-13');

  refreshReturnItem = makeFull('w1', 's1', 'A', [
    makeRound(1, { state: 'running', text: 'fresh-15', conclusion: undefined }),
  ], { attempts: 1, asOf: { epoch: 'e1', seq: 15 } });
  // 刚刚在 5s 内重连过（sessionStreamResyncAt 已刷新），此时发一个 at=999 的失配 patch 触发限流退回 refresh()
  streamCtrls[1].enqueue(enc.encode(`event: session.patch\ndata: ${JSON.stringify({
    revision: 2, asOf: { epoch: 'e1', seq: 14 }, attempt: 1, state: 'running', totalRounds: 1, pendingInputs: [], approvals: [],
    round: { number: 1, state: 'running', inputs: [{ seq: 1, text: '第1轮输入', at: AT, delivered: true }], steps: [{ id: 's-1', same: true, textAppend: { at: 999, value: 'bad' } }] },
  })}\n\n`));
  await until(() => app['current'].session.rounds[0].steps[0].text === 'fresh-15');
  assert.equal(app['current'].asOf?.seq, 15, '5s 限流退回 refresh 时独占权已释放，界面更新到 seq=15');
});

test('Stage 3 回归（Codex P1-02/P2-01/P2-02/P2-03/P2-04/P2-05）：跨 attempt 防回滚、epoch 退役、工作区与介入合并、LRU 防污染、过渡态错误可见与气泡对账', async t => {
  // 1. P1-02 + P2-01 + P2-02 + P2-03 纯状态机 + 全链路核验
  const tracker = new SessionSyncTracker();
  const a6Seq13 = makeFull('w1', 's1', 'A', [
    makeRound(1, { state: 'review', text: '历史轮', intervention: { id: 41, category: 'correct', subtype: 'bug' } }),
    makeRound(2, { state: 'running', text: '流式正文', conclusion: undefined }),
  ], { attempts: 6, asOf: { epoch: 'B', seq: 13 }, workspace: { mode: 'worktree', isGitRepo: true, state: 'mounted', changeStatus: { kind: 'clean', uncommittedFiles: 0, unmergedCommits: 0 } } });
  tracker.beginStream('w1', 's1');
  assert.equal(tracker.acceptFullUpdate('w1', 6, { epoch: 'B', seq: 13 }, 'stream_snapshot'), true);
  tracker.confirmStreamFrame('w1', 's1', 6);

  // P1-02 Path 1: 旧 GET (attempt 5, seq=12) 绝不回滚 attempt 6
  const staleA5Full = makeFull('w1', 's1', 'A', [makeRound(1)], { attempts: 5, asOf: { epoch: 'B', seq: 12 } });
  const r1 = tracker.reconcileRefreshItem({ incoming: staleA5Full, snapshotAsOf: { epoch: 'B', seq: 12 }, currentLocal: a6Seq13, isSelected: true, genAtStart: 0 });
  assert.equal(r1.stale, true);
  assert.equal(r1.item.stage.attempts, 6);
  assert.equal(tracker.canCacheItem(staleA5Full, a6Seq13), false, '旧 attempt 不可写入 LRU');

  // P1-02 Path 2: 旧 summaryOnly (attempt 5, snapshotAsOf seq=12) 绝不退回加载态
  const staleA5Summary = makeSummary('w1', 's1', 'A', { attempts: 5 });
  const r2 = tracker.reconcileRefreshItem({ incoming: staleA5Summary, snapshotAsOf: { epoch: 'B', seq: 12 }, currentLocal: a6Seq13, isSelected: true, genAtStart: 0 });
  assert.equal(r2.stale, true);
  assert.equal(r2.item.session.summaryOnly, undefined);
  assert.equal(r2.item.stage.attempts, 6);

  // P1-02 Path 3: 流仅确认 attempt 5，对 attempt 6 不构成 streamOwns
  assert.equal(tracker.streamOwns('w1', 's1', 6), true);
  assert.equal(tracker.streamOwns('w1', 's1', 7), false);

  // P2-01 Core restart epoch retirement: A(seq=99) -> 重启切到 B(seq=13) 自动退役 A -> 后续 A 的任何迟到 GET 或流帧均拒绝
  const retireTracker = new SessionSyncTracker();
  assert.equal(retireTracker.acceptFullUpdate('w1', 6, { epoch: 'A', seq: 99 }, 'refresh', 0, 0), true);
  assert.equal(retireTracker.acceptFullUpdate('w1', 6, { epoch: 'B', seq: 13 }, 'stream_snapshot'), true);
  assert.equal(retireTracker.acceptFullUpdate('w1', 6, { epoch: 'A', seq: 100 }, 'refresh', 1, 1), false);
  assert.equal(retireTracker.acceptFullUpdate('w1', 6, { epoch: 'A', seq: 101 }, 'stream_snapshot'), false);

  // P2-01 Legacy core (no asOf): refresh 推进 gen 后，先前发起的 detail 必须被拒
  const legacy = new SessionSyncTracker();
  const g0 = legacy.generationOf('w-old');
  assert.equal(legacy.acceptFullUpdate('w-old', 1, undefined, 'refresh', g0), true);
  assert.equal(legacy.acceptFullUpdate('w-old', 1, undefined, 'detail', g0), false, '旧核心 refresh 推进代次后，更早发起的 detail 必须被拒');

  // P2-02 流独占下，较新的 GET 可合并 workspace.changeStatus=dirty 与历史非末轮 intervention id 41->42，同时不动末轮流式 steps
  const freshGetWithOverlays = makeFull('w1', 's1', 'A', [
    makeRound(1, { state: 'review', text: '历史轮', intervention: { id: 42, category: 'correct', subtype: 'bug' } }),
    makeRound(2, { state: 'running', text: 'GET里的另一版本', conclusion: undefined }),
  ], { attempts: 6, asOf: { epoch: 'B', seq: 14 }, workspace: { mode: 'worktree', isGitRepo: true, state: 'mounted', changeStatus: { kind: 'dirty', uncommittedFiles: 2, unmergedCommits: 0 } } });
  const rOverlay = tracker.reconcileRefreshItem({ incoming: freshGetWithOverlays, snapshotAsOf: { epoch: 'B', seq: 14 }, currentLocal: a6Seq13, isSelected: true, genAtStart: 1 });
  assert.equal(rOverlay.item.session.workspace?.changeStatus?.kind, 'dirty');
  assert.equal(rOverlay.item.session.rounds[0].intervention?.id, 42);
  assert.equal(rOverlay.item.session.rounds[1].steps[0].text, '流式正文', '流式末轮基线保持原样');

  // P2-03 后台 refresh 与悬停预取旧版本不得污染 LRU
  const bgTracker = new SessionSyncTracker();
  const bgFresh = makeFull('w-bg', 's-bg', 'BG', [makeRound(1, { text: 'v3' })], { attempts: 1, asOf: { epoch: 'e1', seq: 3 } });
  const bgStale = makeFull('w-bg', 's-bg', 'BG', [makeRound(1, { text: 'v2' })], { attempts: 1, asOf: { epoch: 'e1', seq: 2 } });
  assert.equal(bgTracker.acceptFullUpdate('w-bg', 1, { epoch: 'e1', seq: 3 }, 'stream_snapshot'), true);
  const bgRec = bgTracker.reconcileRefreshItem({ incoming: bgStale, snapshotAsOf: { epoch: 'e1', seq: 2 }, currentLocal: bgFresh, cachedLru: bgFresh, isSelected: false, genAtStart: 0 });
  assert.equal(bgRec.stale, true);
  assert.equal(bgTracker.canCacheItem(bgStale, bgFresh), false);

  // 2. P2-04 + P2-05 JSDOM 端到端验证：过渡态详情失败显示重试按钮、loadOlderRounds 不写坏 LRU、热摘要去重气泡、旧核心超时气泡按 seq 消除
  const dom = setupDom(t);
  let detailFails = true;
  globalThis.fetch = async (url, options = {}) => {
    const u = new URL(url);
    if (u.pathname === '/api/v1/events') {
      return new Response(new ReadableStream({
        start(c) {
          c.enqueue(enc.encode('retry: 2000\n\n'));
          options.signal?.addEventListener('abort', () => { try { c.close(); } catch {} }, { once: true });
        },
      }), { headers: { 'content-type': 'text/event-stream' } });
    }
    if (u.pathname === '/api/v1/health') return Response.json({ ok: true });
    if (u.pathname.endsWith('/stream')) {
      return new Response(new ReadableStream({
        start(c) {
          c.enqueue(enc.encode('retry: 2000\n\n'));
          options.signal?.addEventListener('abort', () => { try { c.close(); } catch {} }, { once: true });
        },
      }), { headers: { 'content-type': 'text/event-stream' } });
    }
    if (u.pathname === '/api/v1/cockpit/sessions/s2') {
      if (detailFails) return Response.json({ error: 'detail timeout' }, { status: 503 });
      return Response.json(makeFull('w2', 's2', 'B', [makeRound(18), makeRound(19)], { attempts: 6, asOf: { epoch: 'e1', seq: 20 } }));
    }
    if (u.pathname === '/api/v1/cockpit/sessions/s2/history') {
      return Response.json({ stageId: 's2', attempt: 6, rounds: [makeRound(17)], totalRounds: 18, hasEarlier: false });
    }
    return Response.json(makeSnapshot([]));
  };

  const root = dom.window.document.getElementById('app');
  const cachedA5 = makeFull('w2', 's2', 'B', [makeRound(18)], {
    attempts: 5,
    history: { totalRounds: 18, hasEarlier: true, nextBeforeRound: 18 },
    asOf: { epoch: 'e1', seq: 10 },
  });
  const wakingSummary = makeSummary('w2', 's2', 'B', {
    attempts: 6, resumedFrom: 5, state: 'running',
    pendingInputs: [{ seq: 1, text: '重复气泡检查', at: AT, delivered: true, clientMessageId: 'cid-dup' }],
  });
  const app = new CockpitApp(new CoreClient('http://sync-p2.invalid', 'tok'), root, () => {}, () => {}, makeSnapshot([wakingSummary]), undefined, undefined, {
    pollIntervalMs: 60000, reconcileIntervalMs: 60000, detailFallbackMs: 25, detailRetryDelaysMs: [10],
  });
  t.after(() => app.stop());
  await app.start();

  // P2-05 Path 1: 热摘要含同 clientMessageId 的 pendingInputs 时，乐观气泡必须立即消重
  app['optimisticInputs'].set('w2', [{
    localId: 'cid-dup', minServerSeq: 0, text: '重复气泡检查', at: AT, attempt: 6,
  }]);
  app['sessionLru'].set(cachedA5);
  app['select']('w2');
  // 直接对热摘要调用 pruneOptimisticInputs：精确 ID 匹配应立即消除重复乐观气泡
  app['pruneOptimisticInputs'](wakingSummary);
  assert.equal(app['optimisticInputs'].get('w2'), undefined, '热摘要精确 clientMessageId 必须消重乐观气泡');

  // P2-04: 过渡态下详情失败必须展示错误与重试按钮，同时保留借用的第18轮，且 loadOlderRounds 不可把 summaryOnly 写进 LRU
  await until(() => root.querySelector('[data-session-load-state="load_error"]') !== null);
  assert.ok(root.textContent.includes('第18轮结论'), '保留借用的历史轮次');
  assert.ok(root.querySelector('[data-session-detail-retry]'), '过渡态失败必须可见重试按钮');
  app['loadOlderRounds'](app['current']);
  await new Promise(r => setTimeout(r, 40));
  assert.equal(app['sessionLru'].get('w2')?.stage.attempts, 5, '过渡态翻页不得把 summaryOnly=true 覆写进 LRU');

  // 点击重试成功恢复完整 attempt 6
  detailFails = false;
  root.querySelector('[data-session-detail-retry]').click();
  await until(() => root.textContent.includes('第19轮结论'));
  assert.equal(root.querySelector('[data-session-load-state]'), null);

  // P2-05 Path 2: 旧核心无 clientMessageId，超过 30s 标为 unconfirmedTimeout 后，迟到的同 attempt+seq+text 服务端确认必须消除假失败气泡
  const oldAt = new Date(Date.now() - 40_000).toISOString();
  app['optimisticInputs'].set('w2', [{
    localId: 'cid-legacy-timeout', seq: 77, minServerSeq: 70, text: '旧核心延迟确认', at: oldAt, attempt: 6,
  }]);
  const fullBeforeConfirm = makeFull('w2', 's2', 'B', [makeRound(19)], { attempts: 6 });
  app['pruneOptimisticInputs'](fullBeforeConfirm);
  assert.equal(app['optimisticInputs'].get('w2')?.[0]?.unconfirmedTimeout, true);
  assert.ok(app['optimisticInputs'].get('w2')?.[0]?.failedError?.includes('送达状态未确认'));

  const fullAfterConfirm = makeFull('w2', 's2', 'B', [
    makeRound(19),
    makeRound(20, { inputs: [{ seq: 77, text: '旧核心延迟确认', at: oldAt, delivered: true, attempt: 6 }] }),
  ], { attempts: 6 });
  app['pruneOptimisticInputs'](fullAfterConfirm);
  assert.equal(app['optimisticInputs'].get('w2'), undefined, '旧核心严格 seq+attempt+text 确认后必须消除假失败气泡');
});

test('Stage 3 复检回归（P1-R1/P1-R2/P2-R1/P2-R2/P2-R3 + P3）：全局 epoch 不误退役、focusTask/openTerminal 不破坏流基线、预取选中直出、重试清空旧 seq、热摘要水合保待发/队列与工作区可选字段清除', async t => {
  // 1. P1-R1 Probe 1: 首屏纯摘要(A) -> X GET(A:100) 在途 -> 切 Y 遇重启接纳 B:1 -> X 迟到 A:100 整包拒绝，B 不被退役，B:2/B:6 正常生效
  const t1 = new SessionSyncTracker();
  t1.observeSnapshotBootstrap(makeSnapshot([
    makeSummary('wx', 'sx', 'X', { attempts: 1 }),
    makeSummary('wy', 'sy', 'Y', { attempts: 1 }),
  ], { asOf: { epoch: 'A', seq: 1 } }));
  const epochGenBeforeRestart = t1.captureEpochGen();
  // Y 收到新核心 B:1 SSE 首帧
  assert.equal(t1.acceptFullUpdate('wy', 1, { epoch: 'B', seq: 1 }, 'stream_snapshot'), true);
  // 迟到的 A:100 GET 整包被拒，绝不能切回 A 或退役 B
  assert.equal(t1.acceptSnapshotEpoch({ epoch: 'A', seq: 100 }, epochGenBeforeRestart), false);
  assert.equal(t1.acceptFullUpdate('wx', 1, { epoch: 'A', seq: 100 }, 'refresh', 0, epochGenBeforeRestart), false);
  // 后续 B:2 patch 和 B:6 GET 必须全部通过
  assert.equal(t1.acceptFullUpdate('wy', 1, { epoch: 'B', seq: 2 }, 'stream_patch'), true);
  assert.equal(t1.acceptFullUpdate('wy', 1, { epoch: 'B', seq: 6 }, 'refresh', 2, t1.captureEpochGen()), true);

  // 2. P1-R1 Probe 2: 反向重叠 — 冷启动无 asOf 发起 GET(epochGen=0) -> 详情 A:100 先确立 -> 重叠 GET 带回真实新核心 B:1 仅拒绝本次不退役 B -> 下一帧 B:9 正常恢复
  const t2 = new SessionSyncTracker();
  const coldEpochGen = t2.captureEpochGen();
  assert.equal(t2.acceptFullUpdate('wx', 1, { epoch: 'A', seq: 100 }, 'detail', 0, coldEpochGen), true);
  assert.equal(t2.acceptSnapshotEpoch({ epoch: 'B', seq: 1 }, coldEpochGen), false, '重叠不明 epoch 仅拒绝当次');
  assert.equal(t2.acceptSnapshotEpoch({ epoch: 'B', seq: 9 }, t2.captureEpochGen()), true, 'B 未被误退役，下一轮正常切到新核心 B');
  assert.equal(t2.acceptFullUpdate('wx', 1, { epoch: 'B', seq: 9 }, 'refresh', 1, t2.captureEpochGen()), true);

  // 3. P2-R1 后台摘要推进水位后，更旧的悬停预取不可写入 LRU
  const tObs = new SessionSyncTracker();
  tObs.reconcileRefreshItem({
    incoming: makeSummary('wbg', 'sbg', 'BG', { attempts: 6 }),
    snapshotAsOf: { epoch: 'e1', seq: 5 },
    isSelected: false,
    genAtStart: 0,
    epochGenAtStart: 0,
  });
  const stalePrefetch = makeFull('wbg', 'sbg', 'BG', [makeRound(1)], { attempts: 5, asOf: { epoch: 'e1', seq: 2 } });
  assert.equal(tObs.acceptFullUpdate('wbg', 5, stalePrefetch.asOf, 'detail', 0, 0), false);
  assert.equal(tObs.canCacheItem(stalePrefetch), false, '后台摘要已到 attempt 6 seq=5，旧 attempt 5 seq=2 预取不可入 LRU');

  // 4. P2-R3 热摘要精确消重后水合保留新 pendingInputs / queuedInputs / queuePausedReason
  const oldCached = makeFull('wx', 'sx', 'X', [makeRound(1)], { attempts: 2, asOf: { epoch: 'e1', seq: 5 } });
  const hotSummary = {
    ...makeSummary('wx', 'sx', 'X', {
      attempts: 2,
      pendingInputs: [{ seq: 2, text: '已确认待发', at: AT, delivered: true, clientMessageId: 'cid-ok' }],
    }),
    session: {
      ...makeSummary('wx', 'sx', 'X', {
        attempts: 2,
        pendingInputs: [{ seq: 2, text: '已确认待发', at: AT, delivered: true, clientMessageId: 'cid-ok' }],
      }).session,
      queuedInputs: [{ id: 'q1', sortOrder: 1, text: '排队项', at: AT, status: 'queued', dispatchMode: 'queue' }],
      queuePausedReason: 'manual',
    },
  };
  const hydrated = hydrateSessionOnSelect(hotSummary, oldCached);
  assert.equal(hydrated.item.session.pendingInputs.length, 1);
  assert.equal(hydrated.item.session.pendingInputs[0].clientMessageId, 'cid-ok');
  assert.equal(hydrated.item.session.queuedInputs?.[0]?.id, 'q1');
  assert.equal(hydrated.item.session.queuePausedReason, 'manual');

  // 5. P3 工作区可选字段清除：流独占下完整 GET 取消 pinned 并清除 hookError
  const tWs = new SessionSyncTracker();
  const localPinned = makeFull('ww', 'sw', 'W', [makeRound(1)], {
    attempts: 1,
    asOf: { epoch: 'e1', seq: 10 },
    workspace: { mode: 'worktree', isGitRepo: true, state: 'mounted', pinned: true, hookError: 'old hook err', changeStatus: { kind: 'dirty', uncommittedFiles: 1, unmergedCommits: 0 } },
  });
  tWs.beginStream('ww', 'sw');
  tWs.acceptFullUpdate('ww', 1, localPinned.asOf, 'stream_snapshot');
  tWs.confirmStreamFrame('ww', 'sw', 1);
  const fullCleared = makeFull('ww', 'sw', 'W', [makeRound(1)], {
    attempts: 1,
    asOf: { epoch: 'e1', seq: 11 },
    workspace: { mode: 'worktree', isGitRepo: true, state: 'mounted' },
  });
  const recWs = tWs.reconcileRefreshItem({ incoming: fullCleared, snapshotAsOf: fullCleared.asOf, currentLocal: localPinned, isSelected: true, genAtStart: 1, epochGenAtStart: tWs.captureEpochGen() });
  assert.equal(recWs.item.session.workspace?.pinned, undefined, '完整 GET 取消锁定后必须清除 pinned');
  assert.equal(recWs.item.session.workspace?.hookError, undefined, '完整 GET 清除 hookError 后必须生效');
  assert.equal(recWs.item.session.workspace?.changeStatus?.kind, 'dirty', '若完整 GET 未带 changeStatus 则保留已有扫描状态');

  // 6. P1-R2 + P2-R1 + P2-R2 + P3(outputTruncated DOM重绘) 真实 CockpitApp JSDOM 端到端验证
  const dom = setupDom(t);
  let resolveSlowOpenTerm;
  let heldOpenTerm = false;
  let resolvePrefetch;
  const streamCtrls = new Map();
  let cockpitCalls = 0;

  globalThis.fetch = async (url, options = {}) => {
    const u = new URL(url);
    if (u.pathname === '/api/v1/events') {
      return new Response(new ReadableStream({
        start(c) {
          c.enqueue(enc.encode('retry: 2000\n\n'));
          options.signal?.addEventListener('abort', () => { try { c.close(); } catch {} }, { once: true });
        },
      }), { headers: { 'content-type': 'text/event-stream' } });
    }
    if (u.pathname === '/api/v1/health') return Response.json({ ok: true });
    if (u.pathname.endsWith('/stream')) {
      const sid = u.pathname.split('/')[5];
      return new Response(new ReadableStream({
        start(c) {
          streamCtrls.set(sid, c);
          c.enqueue(enc.encode('retry: 2000\n\n'));
          options.signal?.addEventListener('abort', () => { try { c.close(); } catch {} }, { once: true });
        },
      }), { headers: { 'content-type': 'text/event-stream' } });
    }
    if (u.pathname === '/api/v1/cockpit') {
      cockpitCalls += 1;
      const sel = u.searchParams.get('selectedWorkItemId');
      if (sel === 'wz') {
        // focusTask 查列表外会话 wz，返回 wx 为 summaryOnly
        return Response.json(makeSnapshot([
          makeSummary('wx', 'sx', 'X', { attempts: 1 }),
          makeFull('wz', 'sz', 'Z', [makeRound(1)], { attempts: 1, asOf: { epoch: 'e1', seq: 7 } }),
          makeSummary('wp', 'sp', 'P', { attempts: 1 }),
        ], { asOf: { epoch: 'e1', seq: 7 } }));
      }
      // openTerminal 触发的整份 cockpit GET：仅首次挂起，稍后返回较旧的 seq=3（包含旧正文 abc）；后续 action 内部 refresh 立即放行
      if (!heldOpenTerm) {
        heldOpenTerm = true;
        return new Promise(resolve => { resolveSlowOpenTerm = resolve; });
      }
      return Response.json(makeSnapshot([itemXSeq3Stale, itemYSeq3, itemP], { asOf: { epoch: 'e1', seq: 5 } }));
    }
    if (u.pathname === '/api/v1/cockpit/sessions/sp') {
      return new Promise(resolve => { resolvePrefetch = resolve; });
    }
    if (u.pathname.endsWith('/input')) {
      return Promise.reject(new Error('network failed'));
    }
    return Response.json(makeSnapshot([]));
  };

  const root = dom.window.document.getElementById('app');
  const itemX = makeFull('wx', 'sx', 'X', [
    makeRound(1, { state: 'running', steps: [{ id: 's-1', kind: 'text', name: '说明', text: 'abc' }, { id: 'cmd-t', kind: 'command', name: 'run', status: 'ok', output: 'o'.repeat(13_000) }], conclusion: undefined }),
  ], { attempts: 1, asOf: { epoch: 'e1', seq: 2 } });
  const itemY = makeFull('wy', 'sy', 'Y', [makeRound(1)], {
    attempts: 1, state: 'elsewhere', stageStatus: 'needs_attention',
    resume: { available: true },
    asOf: { epoch: 'e1', seq: 2 },
  });
  const itemP = makeSummary('wp', 'sp', 'P', { attempts: 1 });
  const fakeTerminal = { available: true, open: async () => {} };
  const app = new CockpitApp(new CoreClient('http://127.0.0.1:7420', 'tok'), root, () => {}, () => {}, makeSnapshot([itemX, itemY, itemP], { asOf: { epoch: 'e1', seq: 2 } }), fakeTerminal, undefined, {
    pollIntervalMs: 60000, reconcileIntervalMs: 60000, detailFallbackMs: 60000,
  });
  t.after(() => app.stop());
  await app.start();
  app['select']('wx');
  await until(() => streamCtrls.has('sx'));

  // 确认 X 的 SSE 基线 seq=2 ('abc')
  streamCtrls.get('sx').enqueue(enc.encode(`event: session.snapshot\ndata: ${JSON.stringify({ revision: 1, asOf: { epoch: 'e1', seq: 2 }, item: itemX })}\n\n`));
  await until(() => app['sessionSync'].streamOwns('wx', 'sx', 1));

  // P1-R2a: 发起后台 Y 的 openTerminal，期间 X 收到 SSE seq=4 ('xyz')，之后 openTerminal 单会话回包迟到 -> 绝不破坏 X 的 'xyz' 基线
  const termPromise = app['openTerminal'](itemY);
  await until(() => Boolean(resolveSlowOpenTerm));
  const itemXSeq4 = makeFull('wx', 'sx', 'X', [
    makeRound(1, { state: 'running', steps: [{ id: 's-1', kind: 'text', name: '说明', text: 'xyz' }, { id: 'cmd-t', kind: 'command', name: 'run', status: 'ok', output: 'o'.repeat(13_000) }], conclusion: undefined }),
  ], { attempts: 1, asOf: { epoch: 'e1', seq: 4 } });
  streamCtrls.get('sx').enqueue(enc.encode(`event: session.snapshot\ndata: ${JSON.stringify({ revision: 2, asOf: { epoch: 'e1', seq: 4 }, item: itemXSeq4 })}\n\n`));
  await until(() => app['current'].session.rounds[0].steps[0].text === 'xyz');
  const itemXSeq3Stale = makeFull('wx', 'sx', 'X', [
    makeRound(1, { state: 'running', steps: [{ id: 's-1', kind: 'text', name: '说明', text: 'abc' }, { id: 'cmd-t', kind: 'command', name: 'run', status: 'ok', output: 'o'.repeat(13_000) }], conclusion: undefined }),
  ], { attempts: 1, asOf: { epoch: 'e1', seq: 3 } });
  const itemYSeq3 = { ...itemY, asOf: { epoch: 'e1', seq: 3 }, session: { ...itemY.session, sessionId: 'sess-y' } };
  resolveSlowOpenTerm(Response.json(makeSnapshot([itemXSeq3Stale, itemYSeq3, itemP], { asOf: { epoch: 'e1', seq: 3 } })));
  await termPromise;
  // 再收到基于 xyz 的 seq=6 textAppend('!') -> 必须得到 'xyz!'，绝不是 'abc!'
  streamCtrls.get('sx').enqueue(enc.encode(`event: session.patch\ndata: ${JSON.stringify({
    revision: 3, asOf: { epoch: 'e1', seq: 6 }, attempt: 1, state: 'running', totalRounds: 1, pendingInputs: [], approvals: [],
    round: {
      number: 1, state: 'running', inputs: [{ seq: 1, text: '第1轮输入', at: AT, delivered: true }],
      steps: [
        { id: 's-1', same: true, textAppend: { at: 3, value: '!' } },
        // P3(P3-01): 仅 outputTruncated 变为 true（keepOutput: true）必须触发按钮文案重绘
        { id: 'cmd-t', kind: 'command', name: 'run', status: 'ok', outputTruncated: true, keepOutput: true },
      ],
    },
  })}\n\n`));
  await until(() => app['current'].session.rounds[0].steps[0].text === 'xyz!');
  assert.equal(app['current'].session.rounds[0].steps[0].text, 'xyz!');
  const cmdStepEl = root.querySelector('details[data-step="cmd-t"]');
  if (cmdStepEl) {
    cmdStepEl.open = true;
    cmdStepEl.dispatchEvent(new dom.window.Event('toggle'));
  }
  await until(() => root.querySelector('[data-session-output-expand="cmd-t"]')?.textContent === '展开已缓存片段');

  // P1-R2b: focusTask 定位列表外 wz，即使 requestSelect 取消切换，wx 仍保持完整正文不退回 summaryOnly
  const origRequestSelect = app['requestSelect'].bind(app);
  app['requestSelect'] = () => {}; // 模拟存在未保存文件取消切换
  app.focusTask('wz');
  await until(() => cockpitCalls >= 1 && app['data'].items.some(i => i.workItem.id === 'wz'));
  assert.equal(app['current'].workItem.id, 'wx');
  assert.equal(app['current'].session.summaryOnly, undefined, 'focusTask 取消切换后原会话绝不可被洗成 summaryOnly');
  assert.equal(app['current'].session.rounds[0].steps[0].text, 'xyz!');
  app['requestSelect'] = origRequestSelect;

  // P2-R2: 乐观气泡重试前清空旧 seq 与 unconfirmedTimeout，且服务端同 seq 不同文本的 pending 绝不误删重试气泡
  app['optimisticInputs'].set('wx', [{
    localId: 'cid-retry-1', seq: 2, minServerSeq: 1, text: '我的原消息', at: AT, attempt: 1, failedError: '送达状态未确认', unconfirmedTimeout: true,
  }]);
  app['data'].items[0].stage.attempts = 2;
  app['data'].items[0].session.pendingInputs = [{ seq: 2, text: '服务端另一条不同文本', at: AT, delivered: true, attempt: 2 }];
  app['render']();
  const retryBtn = root.querySelector('[data-local-retry="cid-retry-1"]');
  assert.ok(retryBtn, '失败重试按钮存在');
  retryBtn.click();
  await until(() => Boolean(app['optimisticInputs'].get('wx')?.[0]?.failedError?.includes('网络异常')));
  assert.equal(app['optimisticInputs'].get('wx')?.[0]?.text, '我的原消息', '点击重试网络失败后，气泡不得被不同文本的同 seq pending 误删');
  assert.equal(app['optimisticInputs'].get('wx')?.[0]?.seq, undefined);
  assert.equal(app['optimisticInputs'].get('wx')?.[0]?.unconfirmedTimeout, undefined);

  // P2-R1: 真实 pointerover 触发悬停预取 sp 在途期间用户点击选中 wp -> 预取先完成时直接渲染正文并取消冗余详情，绝不卡在 loading 态
  const navBtn = root.querySelector('[data-cockpit-nav] [data-session="wp"]');
  assert.ok(navBtn, '侧栏 wp 导航按钮存在');
  navBtn.dispatchEvent(new dom.window.Event('pointerover', { bubbles: true }));
  await until(() => Boolean(resolvePrefetch), 1500);
  app['select']('wp');
  // 旧核心无 asOf 场景下预取先回包
  resolvePrefetch(Response.json(makeFull('wp', 'sp', 'P', [makeRound(1, { text: '预取正文直出' })], { attempts: 1 })));
  await until(() => root.textContent.includes('预取正文直出'));
  assert.equal(app['current'].session.summaryOnly, undefined);
  assert.equal(root.querySelector('[data-session-load-state]'), null);
});
