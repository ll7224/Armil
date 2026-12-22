import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { JSDOM } from 'jsdom';
import { openDatabase } from '../src/task-center/db.ts';
import { TaskStore } from '../src/task-center/store.ts';
import { LocalStageExecutor } from '../src/task-center/local-executor.ts';

function writeMinimalAttempt(dataDir, stageId, attempt, outputText) {
  const controlDir = join(dataDir, 'control', `${stageId}-a${attempt}`);
  const inboxDir = join(controlDir, 'inbox');
  const receiptsDir = join(controlDir, 'receipts');
  const logDir = join(dataDir, 'logs', stageId);
  mkdirSync(inboxDir, { recursive: true });
  mkdirSync(receiptsDir, { recursive: true });
  mkdirSync(logDir, { recursive: true });
  const at = '2026-12-06T12:00:00.000Z';
  writeFileSync(join(controlDir, 'local.json'), JSON.stringify({
    engine: 'claude-code',
    controlDir,
    worktree: dataDir,
    workspaceMode: 'local',
    sessionId: `sess-${stageId}`,
    permissionMode: 'auto',
    startedAt: at,
    lastTurnEndedAt: at,
  }));
  writeFileSync(join(inboxDir, '1.json'), JSON.stringify({ seq: 1, at, kind: 'prompt', actor: 'admin', text: 'hi' }));
  writeFileSync(join(receiptsDir, 'ack.json'), JSON.stringify({ seq: 1 }));
  writeFileSync(join(receiptsDir, 'state.json'), JSON.stringify({ exitedAt: at, exitCode: 0 }));
  writeFileSync(join(logDir, `attempt-${attempt}.log`), [
    JSON.stringify({ type: 'system', subtype: 'init', session_id: `sess-${stageId}` }),
    JSON.stringify({ type: 'user', isReplay: true, message: { role: 'user', content: 'hi' } }),
    JSON.stringify({ type: 'assistant', message: { id: 'm1', role: 'assistant', content: [{ type: 'text', text: outputText }] } }),
    JSON.stringify({ type: 'result', subtype: 'success', result: outputText }),
  ].join('\n') + '\n');
}

test('P1 #8 server: sidebar summaries perform zero log replay and archived sessions paginate cleanly in SQLite', () => {
  const dir = mkdtempSync(join(tmpdir(), 'yanshi-sidebar-split-'));
  const { db } = openDatabase(join(dir, 'center.sqlite'));
  const store = new TaskStore(db);
  const executor = new LocalStageExecutor({ dataDir: dir, worktreeDir: join(dir, 'wt') });

  try {
    const activeStages = [];
    for (let i = 0; i < 5; i++) {
      const wi = store.createWorkItem({
        projectId: 'p1',
        template: 'session',
        title: `活跃会话 ${i}`,
        goal: 'active',
        requestedAgents: { develop: 'claude' },
        workspaceMode: 'local',
      }, 'admin');
      const st = store.listStageTasks(wi.id)[0];
      writeMinimalAttempt(dir, st.id, 1, `活跃正文 ${i}`);
      activeStages.push({ wi, st: { ...st, attempts: 1, status: 'needs_attention' } });
    }
    for (let i = 0; i < 25; i++) {
      const wi = store.createWorkItem({
        projectId: 'p1',
        template: 'session',
        title: `归档会话 ${i}`,
        goal: 'archived',
        requestedAgents: { develop: 'claude' },
        workspaceMode: 'local',
      }, 'admin');
      store.archiveSessionWorkItem(wi.id, true, 'admin');
      const st = store.listStageTasks(wi.id)[0];
      writeMinimalAttempt(dir, st.id, 1, `归档正文 ${i}`);
    }

    assert.equal(store.countArchivedSessionWorkItems(['p1']), 25);
    assert.equal(store.listSessionWorkItemsPaged(['p1'], { archived: false }).length, 5);
    const page1 = store.listSessionWorkItemsPaged(['p1'], { archived: true, limit: 20, offset: 0 });
    const page2 = store.listSessionWorkItemsPaged(['p1'], { archived: true, limit: 20, offset: 20 });
    assert.equal(page1.length, 20);
    assert.equal(page2.length, 5);

    // Building sidebar summaries for all active + paginated archived sessions triggers ZERO log replays
    for (const { st } of activeStages) {
      const sum = executor.sessionSidebarSummary(st);
      assert.equal(sum.summaryOnly, true);
      assert.equal(sum.rounds.length, 0);
    }
    for (const wi of page1) {
      const st = { ...store.listStageTasks(wi.id)[0], attempts: 1, status: 'needs_attention' };
      const sum = executor.sessionSidebarSummary(st);
      assert.equal(sum.summaryOnly, true);
      assert.equal(sum.rounds.length, 0);
    }
    assert.equal(executor.getAttemptReplayCacheStats().entries, 0, 'sidebar summaries must not replay logs or populate attemptReplayCache');

    // Opening one selected session builds full rounds on demand
    const detail = executor.session(activeStages[0].st);
    assert.equal(detail.rounds.length, 1);
    assert.equal(detail.rounds[0].conclusion, '活跃正文 0');
    assert.equal(executor.getAttemptReplayCacheStats().entries, 1, 'only the opened session populates replay cache');
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('P1 #8 desktop: requests sidebar mode, fetches detail on session open, and paginates archived sessions on demand', async t => {
  const dom = new JSDOM('<div id="app"></div>', { url: 'http://cockpit-sidebar-split.invalid/' });
  const originals = new Map(['window', 'document', 'FormData', 'AbortController', 'fetch', 'localStorage'].map(key => [key, globalThis[key]]));
  Object.assign(globalThis, {
    window: dom.window,
    document: dom.window.document,
    FormData: dom.window.FormData,
    AbortController: dom.window.AbortController,
    localStorage: dom.window.localStorage,
  });
  const at = '2026-12-06T12:00:00.000Z';
  const calls = [];
  const makeItem = (id, stageId, title, archived, summaryOnly) => ({
    workItem: {
      id,
      projectId: 'p1',
      template: 'session',
      title,
      goal: title,
      requestedAgents: { develop: 'claude' },
      status: archived ? 'completed' : 'running',
      ...(archived ? { archivedAt: at } : {}),
      createdAt: at,
      updatedAt: at,
    },
    stage: { id: stageId, workItemId: id, stageKey: 'session', seq: 1, capability: 'develop', status: 'claimed', attempts: 1, agentId: 'claude', updatedAt: at },
    session: {
      stageId,
      attempt: 1,
      state: archived ? 'accepted' : 'waiting',
      rounds: summaryOnly ? [] : [{ number: 1, inputs: [{ seq: 1, text: `打开 ${title}`, at, delivered: true }], steps: [], state: 'waiting', conclusion: `详情正文 ${title}` }],
      pendingInputs: [],
      permissionMode: 'auto',
      canAccept: !archived,
      approvals: [],
      handoffReady: { available: false, reason: 'none' },
      ...(summaryOnly ? { summaryOnly: true } : {}),
    },
  });

  const activeItemSummary = makeItem('w-active', 's-active', '活跃会话', false, true);
  const archivedPage1 = [makeItem('w-arch-1', 's-arch-1', '归档一', true, true), makeItem('w-arch-2', 's-arch-2', '归档二', true, true)];
  const archivedPage2 = [makeItem('w-arch-3', 's-arch-3', '归档三', true, true)];

  globalThis.fetch = async (url, options = {}) => {
    const parsed = new URL(url);
    calls.push({ path: parsed.pathname, query: parsed.searchParams.toString() });
    if (parsed.pathname === '/api/v1/events') {
      return new Response(new ReadableStream({
        start(controller) { options.signal?.addEventListener('abort', () => { try { controller.close(); } catch {} }, { once: true }); },
      }), { headers: { 'content-type': 'text/event-stream' } });
    }
    if (parsed.pathname === '/api/v1/snapshot') return Response.json({ seq: 0, workItems: [] });
    if (parsed.pathname === '/api/v1/cockpit') {
      const selected = parsed.searchParams.get('selectedWorkItemId');
      return Response.json({
        available: true,
        project: { id: 'p1', name: 'P1' },
        projects: [{ id: 'p1', name: 'P1', pathExists: true }],
        agents: [{ id: 'claude', name: 'Claude', engine: 'claude-code', permissionMode: 'auto' }],
        todayInterventions: { called: 0, proactive: 0, acceptance: 0, handoff: 0, escape: 0 },
        items: [
          selected === 'w-active' ? makeItem('w-active', 's-active', '活跃会话', false, false) : activeItemSummary,
          ...archivedPage1,
        ],
        archivedPagination: { total: 3, loaded: 2, hasMore: true, nextOffset: 2 },
      });
    }
    if (parsed.pathname === '/api/v1/cockpit/archived') {
      return Response.json({ items: archivedPage2, total: 3, hasMore: false });
    }
    if (parsed.pathname === '/api/v1/cockpit/sessions/s-active') {
      return Response.json(makeItem('w-active', 's-active', '活跃会话', false, false));
    }
    throw new Error(`Unexpected request: ${parsed.pathname}`);
  };

  const { CoreClient } = await import('../desktop/src/api.ts');
  const { CockpitApp } = await import('../desktop/src/ui/cockpit.ts');
  const app = new CockpitApp(new CoreClient('http://cockpit-sidebar-split.invalid', 'test'), document.querySelector('#app'), () => {}, () => {}, undefined, undefined, undefined, { pollIntervalMs: 60_000 });
  t.after(() => { app.stop(); dom.window.close(); for (const [key, value] of originals) globalThis[key] = value; });
  const until = async (check) => {
    const end = Date.now() + 3000;
    while (!check()) {
      if (Date.now() > end) throw new Error('timed out');
      await new Promise(r => setTimeout(r, 10));
    }
  };

  await app.start();
  await until(() => document.querySelector('[data-archived-load-more]:enabled'));

  const initialCall = calls.find(c => c.path === '/api/v1/cockpit');
  assert.ok(initialCall.query.includes('view=sidebar'), 'desktop homepage requests lightweight sidebar mode');
  assert.match(document.querySelector('[data-ended-drawer] summary .n').textContent, /^3$/);

  // Load more archived sessions via /api/v1/cockpit/archived
  document.querySelector('[data-archived-load-more]').click();
  await until(() => document.querySelector('[data-session="w-arch-3"]') && !document.querySelector('[data-archived-load-more]'));
  assert.ok(calls.some(c => c.path === '/api/v1/cockpit/archived' && c.query.includes('offset=2')));

  // Selecting a summaryOnly session fetches single-session detail and renders its rounds
  document.querySelector('[data-session="w-active"]').click();
  await until(() => document.querySelector('[data-session-log]')?.textContent.includes('详情正文 活跃会话'));
  assert.ok(calls.some(c => c.path === '/api/v1/cockpit/sessions/s-active'));
});
