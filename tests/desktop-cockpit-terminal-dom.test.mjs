import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

async function until(check) {
  const deadline = Date.now() + 3000;
  while (!check()) { if (Date.now() > deadline) throw new Error('Terminal handoff component timed out'); await new Promise(resolve => setTimeout(resolve, 5)); }
}

async function harness(t, { engine = 'claude-code', mode = 'now', available = true, nativeError, lostResponse = false, elsewhere = false } = {}) {
  const dom = new JSDOM('<div id="app"></div>', { url: 'http://terminal-component.invalid/' });
  const originals = new Map(['window', 'document', 'FormData', 'AbortController', 'fetch'].map(key => [key, globalThis[key]]));
  Object.assign(globalThis, { window: dom.window, document: dom.window.document, FormData: dom.window.FormData, AbortController: dom.window.AbortController });
  let app;
  t.after(() => { app?.stop(); dom.window.close(); for (const [key, value] of originals) globalThis[key] = value; });
  const at = '2026-11-21T01:00:00.000Z';
  const item = { workItem: { id: 'source', projectId: 'p', template: 'session', title: '交出测试', status: 'running', requestedAgents: { develop: 'agent' }, createdAt: at, updatedAt: at },
    stage: { id: 'source-stage', workItemId: 'source', stageKey: 'session', attempts: 1, agentId: 'agent', status: 'claimed', updatedAt: at },
    session: { stageId: 'source-stage', attempt: 1, state: mode === 'now' ? 'review' : 'running', permissionMode: 'auto',
      sessionId: 'session-123', worktree: "/tmp/original ' 工作区", branch: 'agent-os/source', canAccept: false, approvals: [], pendingInputs: [], rounds: [], resume: { available: false } } };
  const snapshot = { available: true, project: { id: 'p', name: 'P' }, agents: [{ id: 'agent', name: engine, engine }],
    todayInterventions: { called: 0, proactive: 0, acceptance: 0, handoff: 0, escape: 0 }, items: [item] };
  const requests = []; const launches = []; const launchReads = [];
  let queuedReads = 0; let remainingQueuedReads = 0; let holdNextRead = false; let releaseRead;
  const handOff = () => {
    item.stage.status = 'needs_attention'; item.session.state = 'elsewhere'; item.session.resume = { available: true };
    item.session.handoff = { at, mode, command: "cd '/tmp/original worktree' && resume-this-session" };
  };
  if (elsewhere) handOff();
  globalThis.fetch = async (url, options = {}) => {
    const parsed = new URL(url); const path = parsed.pathname;
    if (path.endsWith('/events')) return new Response(new ReadableStream({ start(controller) { options.signal?.addEventListener('abort', () => { try { controller.close(); } catch {} }, { once: true }); } }), { headers: { 'content-type': 'text/event-stream' } });
    if (path.endsWith('/snapshot')) return Response.json({ seq: 0, workItems: [] });
    if (path.endsWith('/cockpit')) {
      if (holdNextRead) { holdNextRead = false; await new Promise(resolve => { releaseRead = resolve; }); }
      if (remainingQueuedReads > 0) {
        remainingQueuedReads--; queuedReads++;
        queueMicrotask(() => { void app.refresh(); });
        await new Promise(resolve => setTimeout(resolve, 1));
      }
      return Response.json(snapshot);
    }
    if (path.endsWith('/escape')) {
      const body = JSON.parse(options.body); requests.push({ path, attempt: parsed.searchParams.get('attempt'), body });
      if (mode === 'now') handOff();
      if (lostResponse) throw new Error('交出成功后响应丢失');
      return Response.json({ accepted: true, pending: mode !== 'now', mode, worktree: item.session.worktree, sessionId: item.session.sessionId, command: 'not-used-as-shell-code' });
    }
    throw new Error(`Unexpected terminal component request: ${path}`);
  };
  const { CoreClient } = await import('../desktop/src/api.ts');
  const { CockpitApp } = await import('../desktop/src/ui/cockpit.ts');
  const terminal = { available, async open(target) { launches.push(target); launchReads.push(queuedReads); if (nativeError && launches.length === 1) throw nativeError; } };
  const root = document.querySelector('#app');
  app = new CockpitApp(new CoreClient('http://127.0.0.1:7420', 'component-test'), root, () => {}, () => {}, snapshot, terminal);
  await app.start(); app.focusTask(item.workItem.id);
  await until(() => root.querySelector('[data-cockpit-connection]').textContent === '核心已连接');
  const escape = async () => {
    root.querySelector('[data-session-more-toggle]').click();
    if (mode !== 'now') root.querySelector('[data-session-escape]').click();
    root.querySelector(`[data-session-escape-mode="${mode}"]`).click();
    await until(() => requests.length === 1);
  };
  return { app, root, item, snapshot, requests, launches, launchReads, handOff, escape,
    queueRefreshes(count) { remainingQueuedReads = count; }, holdNextCockpit() { holdNextRead = true; return () => releaseRead?.(); } };
}

test('the native bridge passes structured session data and no arbitrary command', async t => {
  const previous = globalThis.window; t.after(() => { globalThis.window = previous; });
  const calls = [];
  globalThis.window = { __TAURI_INTERNALS__: { invoke: async (...args) => { calls.push(args); } } };
  const { desktopSessionTerminal } = await import('../desktop/src/session-terminal.ts');
  const terminal = desktopSessionTerminal(); assert.equal(terminal.available, true);
  const target = { engine: 'codex', worktree: "/tmp/task ' 中文", sessionId: 'thread-123' };
  await terminal.open({ ...target, command: 'arbitrary command must never cross the bridge' });
  assert.deepEqual(calls[0].slice(0, 2), ['open_session_terminal', target]);
  globalThis.window = {}; assert.equal(desktopSessionTerminal().available, false);
});

test('all three escape modes open the correct engine only after confirmed process handoff, once', async t => {
  for (const [mode, engine] of [['now', 'claude-code'], ['wait', 'codex'], ['interrupt', 'agy']]) {
    await t.test(`${mode} / ${engine}`, async t => {
      const h = await harness(t, { engine, mode });
      await h.escape();
      assert.equal(h.requests[0].attempt, '1'); assert.deepEqual(h.requests[0].body, { mode });
      if (mode !== 'now') {
        await until(() => !h.app.busy);
        await h.app.refresh(); assert.equal(h.launches.length, 0, 'an accepted pending request is not proof that processes exited');
        h.handOff(); h.item.stage.status = 'claimed';
        await h.app.refresh(); assert.equal(h.launches.length, 0, 'wait until the scheduler has released the source');
        assert.equal(h.root.querySelector('[name="input"]').disabled, true, 'an elsewhere session cannot receive compose input');
        h.item.stage.status = 'needs_attention'; await h.app.refresh();
      }
      await until(() => h.root.querySelector('[data-session-terminal]')?.textContent === '终端已打开');
      assert.deepEqual(h.launches, [{ engine, worktree: h.item.session.worktree, sessionId: 'session-123' }]);
      await h.app.refresh(); await h.app.refresh();
      h.app.focusTask(h.item.workItem.id);
      assert.equal(h.launches.length, 1, 'polls and selection never replay a terminal launch');
      assert.equal(h.root.querySelector('[data-session-terminal]').disabled, true);
    });
  }
});

test('a lost escape response still opens once; a native failure keeps the command and supports explicit retry', async t => {
  const h = await harness(t, { lostResponse: true, nativeError: 'macOS 拒绝控制终端' });
  await h.escape();
  await until(() => h.root.querySelector('.session-recovery [role="alert"]'));
  assert.equal(h.launches.length, 1); assert.match(h.root.querySelector('.session-recovery').textContent, /macOS 拒绝控制终端/);
  assert.match(h.root.querySelector('.session-handoff-command').textContent, /resume-this-session/);
  await h.app.refresh(); assert.equal(h.launches.length, 1, 'a failed native launch never repeats in the background');
  h.root.querySelector('[data-session-terminal]').click();
  await until(() => h.root.querySelector('[data-session-terminal]')?.textContent === '终端已打开');
  assert.equal(h.launches.length, 2); assert.equal(h.requests.length, 1, 'retry only opens Terminal, without another escape intervention');
  assert.equal(h.root.querySelector('.session-recovery [role="alert"]'), null);
});

test('continuously coalesced refreshes cannot starve a confirmed terminal launch', async t => {
  const h = await harness(t, { mode: 'wait' }); await h.escape();
  await until(() => !h.app.busy && !h.app.reading);
  h.handOff(); h.queueRefreshes(8); await h.app.refresh();
  await until(() => h.launches.length === 1);
  assert.ok(h.launchReads[0] < 8, `terminal should open while refreshes are still queued, not after all ${h.launchReads[0]} finish`);
});

test('temporary process-identity uncertainty preserves the request until the core confirms resume is safe', async t => {
  const h = await harness(t, { mode: 'wait' }); await h.escape();
  await until(() => !h.app.busy && !h.app.reading);
  h.handOff(); h.item.session.resume = { available: false, reason: '无法核实旧进程身份' };
  await h.app.refresh(); assert.equal(h.launches.length, 0);
  h.item.session.resume = { available: true }; await h.app.refresh();
  await until(() => h.launches.length === 1);
});

test('existing elsewhere sessions require a click, and a stale banner cannot open an already-resumed session', async t => {
  const h = await harness(t, { elsewhere: true });
  await h.app.refresh(); assert.equal(h.launches.length, 0, 'starting or reloading the app does not reopen old terminals');
  h.item.stage.status = 'claimed'; h.item.session.state = 'running'; h.item.session.resume = { available: false, reason: '会话已经接回驾驶舱' };
  h.root.querySelector('[data-session-terminal]').click();
  await until(() => h.root.querySelector('[data-cockpit-feedback]')?.textContent.includes('会话已经接回驾驶舱'));
  assert.equal(h.launches.length, 0);
});

test('browser mode keeps the resume command without invoking a native launcher', async t => {
  const h = await harness(t, { available: false }); await h.escape();
  await until(() => h.root.querySelector('.session-handoff-command'));
  assert.equal(h.launches.length, 0); assert.equal(h.root.querySelector('[data-session-terminal]'), null);
  assert.ok(h.root.querySelector('[data-session-resume]'));
});

test('leaving the cockpit while its final core check is pending cancels the terminal launch', async t => {
  const h = await harness(t, { elsewhere: true });
  await until(() => !h.app.reading);
  const release = h.holdNextCockpit();
  h.root.querySelector('[data-session-terminal]').click();
  await until(() => h.app.busy);
  h.app.stop(); release();
  await until(() => !h.app.busy);
  assert.equal(h.launches.length, 0);
});

test('external Codex takeover renders passive takeover banner without terminal buttons and disables composer with external placeholder', async t => {
  const h = await harness(t, { engine: 'codex', elsewhere: true });
  h.item.session.handoff = {
    at: '2026-11-21T01:05:00.000Z',
    mode: 'now',
    command: 'codex resume session-123',
    source: 'external',
  };
  h.item.session.resume = { available: false, reason: '会话正在外部 Codex 中打开，关闭后再接回来' };
  await h.app.refresh();
  const recovery = h.root.querySelector('.session-recovery');
  assert.ok(recovery, 'external takeover must render recovery banner');
  assert.equal(recovery.dataset.elsewhereSource, 'external');
  assert.match(recovery.textContent, /已在外部 Codex 接管/);
  assert.match(recovery.textContent, /外部新增对话会自动同步到这里/);
  assert.match(recovery.textContent, /会话正在外部 Codex 中打开，关闭后再接回来/);
  assert.equal(h.root.querySelector('[data-session-terminal]'), null, 'passive Codex takeover must not show open-terminal button');
  assert.equal(h.root.querySelector('[data-session-copy-command]'), null, 'passive Codex takeover must not show copy-command button');
  assert.equal(h.root.querySelector('[data-session-resume]'), null, 'resume button stays hidden while external writer holds the lock');
  assert.equal(h.root.querySelector('[name="input"]').disabled, true);
  assert.match(h.root.querySelector('[data-composer-editor="session"]').dataset.placeholder, /会话正在外部 Codex 中打开/);
});
