import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { JSDOM } from 'jsdom';
import { openDatabase } from '../src/task-center/db.ts';
import { TaskStore } from '../src/task-center/store.ts';
import { AdminTokenStore } from '../src/task-center/auth.ts';
import { DelegationCoordinator } from '../src/task-center/delegation-coordinator.ts';
import { AttemptInbox } from '../src/task-center/live-input.ts';
import { diffStreamRound, roundBaseline } from '../src/task-center/session-stream.ts';
import { createAgyReplayParser } from '../src/task-center/agy-live.ts';
import { createCodexReplayParser } from '../src/task-center/codex-session.ts';
import { mergeStreamRound } from '../desktop/src/cockpit.ts';

test('SQLite v64 indexes, batch store/delegation queries, and AdminTokenStore cache preserve exact semantics', () => {
  const dir = mkdtempSync(join(tmpdir(), 'perf-opt-db-'));
  try {
    const dbPath = join(dir, 'task-center.db');
    const { db } = openDatabase(dbPath);
    const indexes = db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name LIKE 'idx_%'").all().map(r => r.name);
    for (const expected of [
      'idx_stage_tasks_work_item_seq',
      'idx_work_items_session_active',
      'idx_work_items_session_archived',
      'idx_session_delegations_child_stage',
      'idx_interventions_project_created',
    ]) {
      assert.ok(indexes.includes(expected), `missing v64 index: ${expected}`);
    }

    const store = new TaskStore(db);
    const created = [];
    for (let i = 0; i < 6; i++) {
      const wi = store.createWorkItem({
        projectId: 'p1',
        title: `Session ${i}`,
        goal: `Goal ${i}`,
        template: 'session',
        requestedAgents: { develop: 'codex' },
      });
      created.push(wi);
      if (i % 2 === 0) {
        const parentStage = store.listStageTasks(wi.id)[0];
        store.createDelegationAtomic({
          id: `dlg-${i}`,
          chainId: `ch-${i}`,
          clientRequestId: `req-${i}`,
          parentWorkItemId: wi.id,
          parentStageId: parentStage.id,
          parentAttempt: 1,
          parentRoundNumber: 1,
          title: `Check ${i}`,
          instruction: 'Inspect hotspots',
          mode: 'readonly',
          targetAgentId: 'codex',
          targetEngine: 'codex',
          effectivePermissionMode: 'auto',
          maxLimit: 6,
          maxParallelReadonly: 3,
          actor: 'test',
          childGoalPrompt: 'Inspect hotspots',
        });
      }
    }

    // Batch stage lookup matches per-item lookup
    const ids = created.map(w => w.id);
    const batchStages = store.listPrimaryStageTasksByWorkItemIds(ids);
    for (const wi of created) {
      assert.deepEqual(batchStages.get(wi.id), store.listStageTasks(wi.id)[0]);
    }

    // Snapshot preserves all work items and stages without N+1
    const snap = store.snapshot();
    assert.ok(snap.workItems.length >= 6);
    for (const wi of created) {
      const snapWi = snap.workItems.find(x => x.id === wi.id);
      assert.ok(snapWi);
      assert.equal(snapWi.stages.length, store.listStageTasks(wi.id).length);
    }

    // Batch collaboration summary matches single-item buildCollaborationSummary
    const coord = new DelegationCoordinator(store, {
      listAgents: () => [{ id: 'codex', name: 'Codex', engine: 'codex', models: [] }],
      getParentContext: () => undefined,
      captureWorktreeTree: () => undefined,
      diffWorktreeFiles: () => [],
      startChildSession: () => {},
      continueChildSession: () => {},
      stopChildSession: () => {},
      wakeParentSession: () => {},
      listChildPendingApprovals: () => [],
      notifyParentChanged: () => {},
      longRunRemindMinutes: () => 30,
    });
    const batchCollab = coord.buildCollaborationSummariesBatch(created);
    for (const wi of created) {
      if (wi.collaboration || store.listDelegationsForParent(wi.id).length > 0) {
        assert.deepEqual(batchCollab.get(wi.id), coord.buildCollaborationSummary(wi.id));
      } else {
        assert.equal(batchCollab.get(wi.id), undefined);
      }
    }

    // AdminTokenStore cache validates and respects token rotation
    const tokens = new AdminTokenStore(db);
    const first = tokens.issue();
    assert.equal(tokens.verify(first), true);
    assert.equal(tokens.verify(first), true); // cached hit
    assert.equal(tokens.verify('wrong-token'), false);
    const rotated = tokens.issue();
    assert.equal(tokens.verify(first), false, 'revoked token must not pass cached verification');
    assert.equal(tokens.verify(rotated), true);

    db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('AttemptInbox readOnly avoids mkdir, diffStreamRound & mergeStreamRound preserve identity, and Agy/Codex parsers stay exact', () => {
  const dir = mkdtempSync(join(tmpdir(), 'perf-opt-stream-'));
  try {
    // AttemptInbox readOnly does not touch disk
    const missing = join(dir, 'nonexistent-attempt');
    const ro = new AttemptInbox(missing, { readOnly: true });
    assert.equal(existsSync(missing), false);
    assert.deepEqual(ro.entries(), []);
    assert.equal(ro.ackInfo().seq, 0);
    assert.deepEqual(ro.ackInfo().offsets, {});

    // Default AttemptInbox still creates directories (backwards compatibility)
    const rwDir = join(dir, 'rw-attempt');
    new AttemptInbox(rwDir);
    assert.equal(existsSync(join(rwDir, 'inbox')), true);
    assert.equal(existsSync(join(rwDir, 'receipts')), true);

    // diffStreamRound zero-alloc unchanged fast path + mergeStreamRound step object identity preservation
    const at = '2026-12-08T10:00:00.000Z';
    const stepA = { id: 's1', kind: 'command', name: 'Bash', status: 'ok', input: { command: 'pnpm test' }, output: 'pass\n'.repeat(200) };
    const stepB = { id: 's2', kind: 'text', name: 'text', text: 'hello' };
    const r1 = { number: 1, state: 'running', inputs: [{ seq: 1, text: 'go', at, delivered: true }], steps: [stepA, stepB] };
    const base = roundBaseline(r1);
    const unchanged = diffStreamRound(base, r1);
    assert.equal(unchanged.changed, false);
    assert.equal(unchanged.next, base, 'unchanged round reuses baseline without reallocating');

    const r2 = { ...r1, steps: [stepA, { ...stepB, text: 'hello world' }] };
    const delta = diffStreamRound(base, r2);
    assert.equal(delta.changed, true);
    const merged = mergeStreamRound(r1, delta.patch);
    assert.ok(merged);
    assert.equal(merged.steps[0], stepA, 'unchanged step keeps exact object identity');
    assert.equal(merged.steps[1].text, 'hello world');

    // AgyReplayParser marker fast-path: ignores fenced marker, detects split real marker
    const agyParser = createAgyReplayParser();
    const promptLine = JSON.stringify({ method: 'session/prompt', params: { sessionId: 's1', prompt: [{ type: 'text', text: '/goal finish perf' }] } });
    const entries = [{ seq: 1, kind: 'prompt', method: 'session/prompt', text: '/goal finish perf', at, delivered: true, line: promptLine, logOffset: 0 }];
    agyParser.feedLines([
      JSON.stringify({ method: 'session/update', params: { update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '```html\n<!-- GOAL_COMPLETE -->\n```\nWorking ' } } } }),
    ], entries, 1);
    assert.equal(agyParser.goalState?.status, 'active', 'marker inside fenced code block must be ignored');
    agyParser.feedLines([
      JSON.stringify({ method: 'session/update', params: { update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'done <!-- GOAL_' } } } }),
      JSON.stringify({ method: 'session/update', params: { update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'COMPLETE -->' } } } }),
    ], entries, 1);
    assert.equal(agyParser.goalState?.status, 'complete', 'marker split across chunks must be detected');

    // CodexAppServerReplayParser O(1) delta + settled turn cache
    const codex = createCodexReplayParser();
    const codexEntries = [
      { seq: 1, method: 'turn/start', text: 't1', at, delivered: true },
      { seq: 2, method: 'turn/start', text: 't2', at, delivered: true },
    ];
    codex.feedFullLines([
      JSON.stringify({ id: 1, result: { turn: { id: 't1' } } }),
      JSON.stringify({ method: 'turn/started', params: { turn: { id: 't1' } } }),
      JSON.stringify({ method: 'item/completed', params: { turnId: 't1', item: { id: 'm1', type: 'agentMessage', text: 'done 1\n状态：完成' } } }),
      JSON.stringify({ method: 'turn/completed', params: { turn: { id: 't1', status: 'completed', durationMs: 100 } } }),
      JSON.stringify({ id: 2, result: { turn: { id: 't2' } } }),
      JSON.stringify({ method: 'turn/started', params: { turn: { id: 't2' } } }),
      JSON.stringify({ method: 'item/started', params: { turnId: 't2', item: { id: 'c2', type: 'commandExecution', command: 'echo hi' } } }),
    ], codexEntries, 2);
    const snap1 = codex.snapshot(codexEntries, 2);
    codex.feedLines([
      JSON.stringify({ method: 'item/commandExecution/outputDelta', params: { turnId: 't2', itemId: 'c2', delta: 'line1\n' } }),
      JSON.stringify({ method: 'item/commandExecution/outputDelta', params: { turnId: 't2', itemId: 'c2', delta: 'line2\n' } }),
    ], codexEntries, 2);
    const snap2 = codex.snapshot(codexEntries, 2);
    assert.equal(snap1.rounds[0].conclusion, snap2.rounds[0].conclusion);
    assert.equal(snap2.rounds[1].steps[0].output, 'line1\nline2\n');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Desktop UI optimizations: incremental markdown XSS-safety, zero sidebar rebuilds on switch, zero startup refetch, lazy editor loader & CSS containment', async t => {
  const dom = new JSDOM('<!doctype html><div id="app"></div>', { url: 'http://perf-regression.invalid/' });
  const orig = new Map(['window', 'document', 'FormData', 'AbortController', 'fetch', 'localStorage'].map(k => [k, globalThis[k]]));
  const ls = new Map();
  Object.assign(globalThis, {
    window: dom.window,
    document: dom.window.document,
    FormData: dom.window.FormData,
    AbortController: dom.window.AbortController,
    localStorage: { getItem: k => ls.get(k) ?? null, setItem: (k, v) => ls.set(k, String(v)), removeItem: k => ls.delete(k) },
  });
  t.after(() => {
    dom.window.close();
    for (const [k, v] of orig) globalThis[k] = v;
  });

  // 1. File editor loader has zero static @codemirror imports
  const loaderSrc = readFileSync(resolve('desktop/src/ui/file-editor-loader.ts'), 'utf8');
  assert.doesNotMatch(loaderSrc, /^import\s+.*['"]@codemirror\//m);
  const { defaultFileEditorHostFactory } = await import('../desktop/src/ui/file-editor-loader.ts');
  const hostBox = document.createElement('div');
  const host = defaultFileEditorHostFactory().create(hostBox, { doc: 'const x = 1;\n', path: 'src/a.ts', readOnly: true });
  assert.ok(hostBox.querySelector('.session-file-text'), 'JSDOM uses static editor host synchronously');
  host.destroy();

  // 2. CSS containment & compositor rules
  const css = readFileSync(resolve('desktop/src/cockpit.css'), 'utf8');
  // 文件树行保留 content-visibility；会话轮次不能用：视口外按占位高度排版、滚到附近才换真实高度，会让进入会话停在随机位置、往上滚时内容跳动
  assert.match(css, /\.wb-tree-list > li \{[^}]*content-visibility:\s*auto/);
  assert.doesNotMatch(css, /\.session-round[^{]*\{[^}]*content-visibility/);
  assert.match(css, /\.session-log \{[^}]*overflow-anchor:\s*none/);
  assert.match(css, /contain:\s*layout style/);
  assert.match(css, /\.cockpit-body\.is-nav-resizing \*/);
  assert.match(css, /\.cockpit-effort-thumb\s*\{[^}]*translate3d\(calc\(\(100cqi/);

  // 3. Incremental sessionMarkdown preserves fenced code, reference links, and XSS sanitization
  const { CockpitApp, sessionMarkdown } = await import('../desktop/src/ui/cockpit.ts');
  const { CoreClient } = await import('../desktop/src/api.ts');
  const md = [
    '# Title',
    '',
    'Paragraph one with `src/task-center/store.ts` and <script>alert(1)</script> and [evil](javascript:alert(1)).',
    '',
    '```ts',
    'const a = 1;',
    '',
    'const b = 2;',
    '```',
    '',
    'Tail paragraph.',
  ].join('\n');
  const html = sessionMarkdown(md);
  assert.doesNotMatch(html, /<script/i);
  assert.doesNotMatch(html, /javascript:/i);
  assert.match(html, /class="session-file-link"/);
  assert.match(html, /const a = 1;\n\nconst b = 2;/, 'blank line inside fenced code block must never split the fence');
  const refMd = `${'Intro paragraph. '.repeat(25)}\n\nSee [docs][d1].\n\n[d1]: https://example.com/docs`;
  const refHtml = sessionMarkdown(refMd);
  assert.match(refHtml, /href="https:\/\/example\.com\/docs"/, 'reference links must still resolve');

  // 4. Zero redundant startup /api/v1/cockpit fetches & zero nav DOM rebuilds on switch
  const at = '2026-12-08T10:00:00.000Z';
  const makeItem = id => ({
    workItem: { id, projectId: 'p1', title: `T-${id}`, goal: 'g', template: 'session', status: 'running', requestedAgents: { develop: 'agy' }, createdAt: at, updatedAt: at },
    stage: { id: `st-${id}`, workItemId: id, stageKey: 'session', agentId: 'agy', attempts: 1, status: 'claimed', updatedAt: at },
    session: {
      stageId: `st-${id}`, attempt: 1, state: 'review', permissionMode: 'auto', canAccept: true, approvals: [], pendingInputs: [],
      rounds: [{ number: 1, state: 'review', inputs: [{ seq: 1, text: `hi ${id}`, at, delivered: true }], steps: [], conclusion: `done ${id}` }],
    },
  });
  const snap = {
    available: true,
    sessionStream: true,
    project: { id: 'p1', name: 'P1', workspaceDir: '/wt', pathExists: true },
    projects: [{ id: 'p1', name: 'P1', workspaceDir: '/wt', pathExists: true }],
    agents: [{ id: 'agy', name: 'Agy', engine: 'agy' }],
    todayInterventions: { called: 0, proactive: 0, acceptance: 0, handoff: 0, escape: 0 },
    items: [makeItem('w1'), makeItem('w2')],
  };
  let cockpitFetches = 0;
  globalThis.fetch = async (url, options = {}) => {
    const p = new URL(url).pathname;
    if (p === '/api/v1/events' || p.endsWith('/stream')) {
      return new Response(new ReadableStream({
        start(c) { options.signal?.addEventListener('abort', () => { try { c.close(); } catch {} }, { once: true }); },
      }), { headers: { 'content-type': 'text/event-stream' } });
    }
    if (p === '/api/v1/snapshot') return Response.json({ seq: 0, workItems: [] });
    if (p === '/api/v1/cockpit') { cockpitFetches++; return Response.json(snap); }
    return Response.json({});
  };

  const root = document.querySelector('#app');
  const app = new CockpitApp(new CoreClient('http://perf-regression.invalid', 'tok'), root, () => {}, () => {}, snap, undefined, undefined, { pollIntervalMs: 60_000 });
  t.after(() => app.stop());
  await app.start();
  assert.equal(cockpitFetches, 0, 'fresh initial snapshot must not trigger redundant /api/v1/cockpit waterfall on start');

  const btn1Before = root.querySelector('[data-cockpit-nav] button[data-session="w1"]');
  const btn2Before = root.querySelector('[data-cockpit-nav] button[data-session="w2"]');
  app.focusTask('w1');
  const shellBefore = root.querySelector('[data-session-workspace]');
  const round1Before = root.querySelector('[data-session-log] article[data-round="1"]');
  app.focusTask('w2');
  assert.equal(root.querySelector('[data-cockpit-nav] button[data-session="w1"]'), btn1Before, 'sidebar button DOM must survive session switch');
  assert.equal(root.querySelector('[data-cockpit-nav] button[data-session="w2"]'), btn2Before, 'target sidebar button DOM must survive session switch');
  assert.equal(btn2Before.classList.contains('is-selected'), true);
  assert.equal(btn1Before.classList.contains('is-selected'), false);
  assert.equal(root.querySelector('[data-session-workspace]'), shellBefore, 'session shell DOM must be reused across session switches');
  app.focusTask('w1');
  assert.equal(root.querySelector('[data-session-log] article[data-round="1"]'), round1Before, 'cached session log DOM fragment must be restored on revisit');
});
