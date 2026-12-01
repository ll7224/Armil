import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

test('cockpit Codex conversation UI: auto-collapse, compact dismiss persistence, viewed images, diff card, long prompt clamp, and scroll-to-bottom', async t => {
  const dom = new JSDOM('<div id="app"></div>', { url: 'http://codex-ui.invalid/' });
  const originals = new Map(['window', 'document', 'FormData', 'AbortController', 'fetch', 'localStorage'].map(key => [key, globalThis[key]]));
  const originalObjectUrl = [URL.createObjectURL, URL.revokeObjectURL];
  const store = new Map();
  const mockStorage = {
    getItem: k => store.get(k) ?? null,
    setItem: (k, v) => { store.set(k, String(v)); },
    removeItem: k => { store.delete(k); },
  };
  Object.assign(globalThis, {
    window: dom.window,
    document: dom.window.document,
    FormData: dom.window.FormData,
    AbortController: dom.window.AbortController,
    localStorage: mockStorage,
  });
  let blobSeq = 0;
  URL.createObjectURL = () => `blob:codex-ui-${++blobSeq}`;
  URL.revokeObjectURL = () => {};

  const at = '2026-11-27T00:00:00Z';
  const fileList = [
    { status: 'M', path: 'src/task-center/session.ts', additions: 24, deletions: 3 },
    { status: 'A', path: 'desktop/src/ui/new-panel.ts', additions: 60, deletions: 0 },
    { status: 'M', path: 'desktop/src/cockpit.css', additions: 40, deletions: 10 },
    { status: 'D', path: 'desktop/src/legacy.ts', additions: 0, deletions: 18 },
  ];
  const longText = Array.from({ length: 10 }, (_, i) => `第 ${i + 1} 行详细需求说明`).join('\n');
  const snapshot = {
    available: true,
    project: { id: 'p', name: '偃师' },
    agents: [{ id: 'claude', name: 'Claude', engine: 'claude-code' }],
    todayInterventions: { called: 0, proactive: 0, acceptance: 0, handoff: 0, escape: 0 },
    items: [{
      workItem: { id: 'w-codex-ui', title: '对话体验重构', template: 'session', status: 'running', createdAt: at, updatedAt: at },
      stage: { id: 's-ui', workItemId: 'w-codex-ui', stageKey: 'session', agentId: 'claude', attempts: 1, status: 'claimed', updatedAt: at },
      session: {
        stageId: 's-ui', attempt: 1, state: 'running', permissionMode: 'auto', canAccept: false, approvals: [], pendingInputs: [],
        worktree: '/wt', branch: 'session/ui',
        systemEvents: [
          { id: 'c1', seq: 1, at, afterRound: 1, command: 'compact', status: 'failed', summary: '压缩上下文失败', detail: 'rate limit' },
          { id: 'c2', seq: 2, at, afterRound: 1, command: 'compact', status: 'ok', summary: '已压缩上下文' },
          { id: 'c3', seq: 3, at, afterRound: 2, command: 'compact', status: 'failed', summary: '压缩上下文失败', detail: 'upstream 502' },
          { id: 'c4', seq: 4, at, afterRound: 2, command: 'clear', status: 'ok', summary: '已清空上下文' },
        ],
        rounds: [
          {
            number: 1, state: 'review', durationMs: 3200,
            inputs: [{ seq: 1, text: longText, at, delivered: true }],
            steps: [],
            conclusion: '第一轮完成。见 [目录](desktop/src/) 与 `src/task-center/session.ts`。',
            diff: { attempt: 1, index: 1, files: 2, additions: 12, deletions: 4, fileList: fileList.slice(0, 2) },
          },
          {
            number: 2, state: 'running',
            inputs: [{ seq: 2, text: '继续验证截图与改动', at, delivered: true }],
            steps: [
              { id: 'cmp-1', kind: 'compact', name: '上下文已自动压缩', status: 'ok' },
              { id: 'txt-1', kind: 'text', name: '说明', text: '正在核对 **截图** 与 `session.ts`。' },
              { id: 'img-ok', kind: 'read', name: 'Read', status: 'ok', input: { file_path: '/wt/docs/ok.png' }, output: 'ok' },
              { id: 'img-miss', kind: 'read', name: 'Read', status: 'ok', input: { file_path: '/wt/docs/missing.png' }, output: 'ok' },
              { id: 'run-1', kind: 'command', name: 'Bash', status: 'running', input: { command: 'pnpm test' } },
            ],
          },
        ],
      },
    }],
  };

  const diffCalls = [];
  const rawImageRequests = [];
  let eventController;
  globalThis.fetch = async (url, options = {}) => {
    const parsed = new URL(url);
    const path = parsed.pathname;
    if (path.endsWith('/events')) return new Response(new ReadableStream({
      start(controller) { eventController = controller; options.signal?.addEventListener('abort', () => { try { controller.close(); } catch {} }, { once: true }); },
    }), { headers: { 'content-type': 'text/event-stream' } });
    if (path.endsWith('/snapshot')) return Response.json({ seq: 0, workItems: [] });
    if (path.endsWith('/cockpit')) return Response.json(snapshot);
    if (path.endsWith('/files/raw')) {
      const filePath = parsed.searchParams.get('path');
      rawImageRequests.push(filePath);
      if (filePath === 'docs/ok.png') return new Response(new Uint8Array([137, 80, 78, 71]), { headers: { 'content-type': 'image/png' } });
      return Response.json({ error: '找不到文件' }, { status: 404 });
    }
    if (path.endsWith('/diffs')) {
      diffCalls.push({ round: parsed.searchParams.get('round'), file: parsed.searchParams.get('file') });
      return Response.json({
        rounds: [],
        current: { attempt: 1, round: Number(parsed.searchParams.get('round') ?? 0), scope: 'round', base: 'a', head: 'b', tree: 'c', files: fileList, selectedFile: parsed.searchParams.get('file') ?? fileList[0].path, stat: '', recordedAt: at, patch: '@@ -1 +1 @@\n+ok\n' },
      });
    }
    throw new Error(`Unexpected request: ${path}`);
  };

  const { CoreClient } = await import('../desktop/src/api.ts');
  const { CockpitApp } = await import('../desktop/src/ui/cockpit.ts');
  const root = document.querySelector('#app');
  let app = new CockpitApp(new CoreClient('http://codex-ui.invalid', 'test'), root, () => {}, () => {}, snapshot, undefined, undefined, { pollIntervalMs: 50 });
  t.after(() => {
    app?.stop();
    dom.window.close();
    for (const [key, value] of originals) globalThis[key] = value;
    [URL.createObjectURL, URL.revokeObjectURL] = originalObjectUrl;
  });
  const until = async check => {
    const end = Date.now() + 2500;
    while (!check()) { if (Date.now() > end) throw new Error('Timed out'); await new Promise(r => setTimeout(r, 10)); }
  };
  const emitUpdate = seq => eventController.enqueue(new TextEncoder().encode(`id: ${seq}\nevent: stage_task.updated\ndata: ${JSON.stringify({ seq, type: 'stage_task.updated', createdAt: at, payload: { stageTask: snapshot.items[0].stage } })}\n\n`));

  await app.start();
  app.focusTask('w-codex-ui');
  await until(() => root.querySelector('[data-turn="2"]'));

  // 1. Running round 2 auto-opens with auto-compact row, Markdown process text, viewed images, and tail running step
  assert.equal(root.querySelector('[data-turn="2"]').open, true);
  assert.match(root.querySelector('[data-compact-step="cmp-1"]').textContent, /上下文已自动压缩/);
  assert.equal(root.querySelector('[data-turn="2"] .session-process-text strong').textContent, '截图');
  assert.match(root.querySelector('[data-image-group="img-ok"] summary').textContent, /已查看 2 张图像/);
  await until(() => root.querySelector('img[data-file-image="docs/ok.png"]')?.getAttribute('src')?.startsWith('blob:'));
  await until(() => Boolean(root.querySelector('.session-viewed-fallback[data-file-path="docs/missing.png"]')));
  const missingFallback = root.querySelector('.session-viewed-fallback[data-file-path="docs/missing.png"]');
  assert.equal(missingFallback.getAttribute('href'), '#', 'fallback link uses safe # href instead of raw filePath');
  const missingFetchesBefore = rawImageRequests.filter(p => p === 'docs/missing.png').length;
  assert.equal(missingFetchesBefore, 1);

  // 2. Inline file/folder links in Markdown include icon span
  assert.ok(root.querySelector('.session-markdown a[data-file-path="desktop/src/"] .session-file-link-icon svg'));
  assert.ok(root.querySelector('.session-markdown a[data-file-path="src/task-center/session.ts"] .session-file-link-icon svg'));

  // 3. Long user message clamps and toggles cleanly (and does not re-fetch already-failed image in same epoch)
  const longMsg = root.querySelector('[data-user-msg="1:1"]');
  const longToggle = root.querySelector('[data-user-msg-toggle="1:1"]');
  assert.equal(longMsg.classList.contains('is-clamped'), true);
  assert.equal(longToggle.getAttribute('aria-expanded'), 'false');
  longToggle.click();
  await until(() => !root.querySelector('[data-user-msg="1:1"]').classList.contains('is-clamped'));
  assert.equal(root.querySelector('[data-user-msg-toggle="1:1"]').getAttribute('aria-expanded'), 'true');
  assert.equal(rawImageRequests.filter(p => p === 'docs/missing.png').length, 1, 'failed image is cached per epoch and not re-fetched on re-render');

  // 4. Consecutive compacts in slot 1 collapsed to latest ok (c2); c3 can be dismissed and stays dismissed across remount
  assert.equal(root.querySelector('[data-system-event="c1"]'), null, 'superseded compact failure is collapsed');
  assert.ok(root.querySelector('[data-system-event="c2"]'));
  assert.ok(root.querySelector('[data-system-event="c3"].is-failed'));
  assert.ok(root.querySelector('.session-system-clear[data-system-event="c4"]'));
  root.querySelector('[data-system-event-dismiss="c3"]').click();
  await until(() => root.querySelector('[data-system-event="c3"]') === null);
  assert.deepEqual(JSON.parse(store.get('yanshi:dismissed-system-events')), ['w-codex-ui:c3'], 'dismissals go through the named preference store but keep the original key and format, so existing records survive');

  // 5. Untouched running round 2 auto-collapses once finished, and latest diff card shows 3 files + expand + file-specific diff open
  snapshot.items[0].session.state = 'review';
  snapshot.items[0].session.canAccept = true;
  Object.assign(snapshot.items[0].session.rounds[1], {
    state: 'review',
    durationMs: 9500,
    steps: snapshot.items[0].session.rounds[1].steps.map(s => s.id === 'run-1' ? { ...s, status: 'ok', output: 'pass' } : s),
    conclusion: '全部完成。',
    diff: { attempt: 1, index: 2, files: 4, additions: 124, deletions: 31, fileList },
  });
  emitUpdate(1);
  await until(() => root.querySelector('[data-diff-card="2"]'));
  assert.equal(root.querySelector('[data-turn="2"]').open, false, 'untouched running turn auto-collapses when finished');

  // Historical round 1 card is collapsed by default; clicking toggle expands it
  assert.equal(root.querySelector('[data-diff-card="1"]').classList.contains('is-collapsed'), true);
  root.querySelector('[data-diff-card-toggle="1"]').click();
  await until(() => !root.querySelector('[data-diff-card="1"]').classList.contains('is-collapsed'));

  // Latest round 2 card displays 3 files initially, expands to 4 via "再显示 1 个文件", and clicking a file row opens its exact diff
  assert.equal(root.querySelectorAll('[data-diff-card="2"] .session-diff-file-row').length, 3);
  root.querySelector('[data-diff-card-more="2"]').click();
  await until(() => root.querySelectorAll('[data-diff-card="2"] .session-diff-file-row').length === 4);
  root.querySelector('[data-diff-card="2"] [data-session-diff-round-file="desktop/src/ui/new-panel.ts"]').click();
  await until(() => diffCalls.length === 1 && !root.querySelector('[data-session-diff]').hidden);
  assert.deepEqual(diffCalls[0], { round: '2', file: 'desktop/src/ui/new-panel.ts' });

  // 6. Scroll-to-bottom floating button shows when scrolled away and hides at bottom
  const log = root.querySelector('[data-session-log]');
  const scrollBtn = root.querySelector('[data-session-scroll-bottom]');
  Object.defineProperty(log, 'scrollHeight', { value: 1200, configurable: true });
  Object.defineProperty(log, 'clientHeight', { value: 400, configurable: true });
  log.scrollTop = 100;
  log.dispatchEvent(new dom.window.Event('scroll', { bubbles: true }));
  assert.equal(scrollBtn.hidden, false);
  scrollBtn.click();
  assert.equal(log.scrollTop, 1200);
  assert.equal(scrollBtn.hidden, true);

  // 7. Remount verifies dismissed system event c3 remains hidden from localStorage
  app.stop();
  root.innerHTML = '';
  app = new CockpitApp(new CoreClient('http://codex-ui.invalid', 'test'), root, () => {}, () => {}, snapshot, undefined, undefined, { pollIntervalMs: 50 });
  await app.start();
  app.focusTask('w-codex-ui');
  await until(() => root.querySelector('[data-diff-card="2"]'));
  assert.equal(root.querySelector('[data-system-event="c3"]'), null, 'dismissed system event stays hidden after remount');
});

test('cockpit UI: reasoning steps render as collapsible summary blocks without polluting tool groups or conclusion', async () => {
  const { buildProcessBlocks } = await import('../desktop/src/cockpit.ts');
  const { sessionRoundsHtml } = await import('../desktop/src/ui/cockpit.ts');
  const at = '2026-11-30T00:00:00Z';
  const steps = [
    { id: 'rs-1', kind: 'reasoning', name: '思考', text: '先检查增量解析缓存', status: 'ok' },
    { id: 'rs-2', kind: 'reasoning', name: '思考', text: '再核对 rollout 合并逻辑', status: 'ok' },
    { id: 'rs-empty', kind: 'reasoning', name: '思考', text: '   ', status: 'ok' },
    { id: 'r1', kind: 'read', name: 'Read', status: 'ok', input: { file_path: 'src/a.ts' } },
    { id: 'rs-run', kind: 'reasoning', name: '思考', text: '正在整理最终方案', status: 'running' },
  ];
  const blocks = buildProcessBlocks(steps, { running: true });
  assert.deepEqual(blocks.map(b => b.kind), ['reasoning', 'activity', 'reasoning']);
  assert.equal(blocks[0].text, '先检查增量解析缓存\n\n再核对 rollout 合并逻辑');
  assert.equal(blocks[1].steps.length, 1, 'reasoning steps must not be counted in tool activity group');
  assert.equal(blocks[2].status, 'running');

  const html = sessionRoundsHtml([
    { number: 1, state: 'running', inputs: [{ seq: 1, text: '优化 Codex 回放', at, delivered: true }], steps },
  ]);
  assert.match(html, /class="session-reasoning" data-reasoning-step="rs-1" data-step="rs-1"/);
  assert.doesNotMatch(html, /data-reasoning-step="rs-1"[^>]* open/, 'settled reasoning block starts collapsed');
  assert.match(html, /class="session-reasoning is-running" data-reasoning-step="rs-run" data-step="rs-run" open/, 'running reasoning block opens live');
  assert.match(html, /正在思考 · 正在整理最终方案/);
  assert.match(html, /思考 · 先检查增量解析缓存/);
});
