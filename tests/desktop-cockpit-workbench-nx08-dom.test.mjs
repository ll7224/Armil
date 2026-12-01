import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

test('NX-08 pure workbench helpers: tree building, flatten/collapse, quote formatting, changed lines, and prefs', async () => {
  const {
    buildWorkbenchTree,
    flattenVisibleTreeNodes,
    formatFileLineQuote,
    insertQuoteIntoText,
    computeChangedLines,
    loadWorkbenchAutoSave,
    saveWorkbenchAutoSave,
    loadWorkbenchTreeOpen,
    saveWorkbenchTreeOpen,
    readOnlyReasonMessage,
  } = await import('../desktop/src/workbench.ts');

  const entries = [
    { path: 'README.md', name: 'README.md', type: 'file', size: 10 },
    { path: 'src/ui/app.ts', name: 'app.ts', type: 'file', size: 42, gitStatus: 'M' },
    { path: 'src/index.ts', name: 'index.ts', type: 'file', size: 20 },
    { path: 'src', name: 'src', type: 'directory' },
    { path: 'src/ui', name: 'ui', type: 'directory' },
  ];
  const tree = buildWorkbenchTree(entries);
  assert.equal(tree[0].name, 'src', 'directories sort before files');
  assert.equal(tree[0].changedInside, true, 'changedInside propagates up to parent folders');
  assert.equal(tree[1].name, 'README.md');

  const allExpanded = flattenVisibleTreeNodes(tree, new Set());
  assert.deepEqual(allExpanded.map(n => n.path), ['src', 'src/ui', 'src/ui/app.ts', 'src/index.ts', 'README.md']);

  const collapsedSrc = flattenVisibleTreeNodes(tree, new Set(['src']));
  assert.deepEqual(collapsedSrc.map(n => n.path), ['src', 'README.md']);

  const forcedOpen = flattenVisibleTreeNodes(tree, new Set(['src']), true);
  assert.equal(forcedOpen.length, 5, 'forceExpandAll overrides collapsedDirs during filtering');

  assert.equal(formatFileLineQuote('./src/a.ts', 12), '@src/a.ts:L12');
  assert.equal(formatFileLineQuote('src/a.ts', 12, 28), '@src/a.ts:L12-L28');
  assert.equal(formatFileLineQuote('src/a.ts', 12, 12), '@src/a.ts:L12');

  assert.deepEqual(insertQuoteIntoText('', '@src/a.ts:L2'), { text: '@src/a.ts:L2 ', cursor: 13 });
  assert.deepEqual(insertQuoteIntoText('请看', '@src/a.ts:L2-L5'), { text: '请看 @src/a.ts:L2-L5 ', cursor: 19 });
  assert.deepEqual(insertQuoteIntoText('修改这里', '@src/a.ts:L2', { start: 2, end: 2 }), { text: '修改 @src/a.ts:L2 这里', cursor: 16 });

  assert.deepEqual(computeChangedLines('a\nb\nc\n', 'a\nb2\nc\n'), [2]);
  assert.deepEqual(computeChangedLines('a\nb\n', 'a\nb\nc\nd\n'), [3, 4]);
  assert.deepEqual(computeChangedLines('a\nb\nc\n', 'a\nc\n'), [2]);
  assert.deepEqual(computeChangedLines('same', 'same'), []);

  const originalLs = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  const map = new Map();
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: { getItem: k => map.get(k) ?? null, setItem: (k, v) => { map.set(k, String(v)); } },
  });
  try {
    assert.equal(loadWorkbenchAutoSave(), false);
    saveWorkbenchAutoSave(true);
    assert.equal(loadWorkbenchAutoSave(), true);
    assert.equal(loadWorkbenchTreeOpen(), false);
    saveWorkbenchTreeOpen(true);
    assert.equal(loadWorkbenchTreeOpen(), true);
  } finally {
    if (originalLs) Object.defineProperty(globalThis, 'localStorage', originalLs);
    else delete globalThis.localStorage;
  }
  assert.match(readOnlyReasonMessage('running', true), /暂时只读/);
  assert.match(readOnlyReasonMessage('unloaded'), /只读快照/);
});

test('NX-08 workbench DOM: filterable file tree, safe inline editing, Cmd+S/autosave, floating undo/redo, 409 conflict diff, non-native unsaved confirm, line quote pill, running read-only guard, and Agent hot reload', async t => {
  const dom = new JSDOM('<div id="app"></div>', { url: 'http://workbench-nx08.invalid/' });
  const original = new Map(['window', 'document', 'FormData', 'AbortController', 'fetch', 'localStorage', 'HTMLElement'].map(key => [key, globalThis[key]]));
  Object.assign(globalThis, {
    window: dom.window,
    document: dom.window.document,
    FormData: dom.window.FormData,
    AbortController: dom.window.AbortController,
    localStorage: dom.window.localStorage,
    HTMLElement: dom.window.HTMLElement,
  });
  Object.defineProperty(dom.window, 'innerWidth', { value: 1440, configurable: true });
  let app;
  t.after(() => {
    app?.stop();
    dom.window.close();
    for (const [key, value] of original) globalThis[key] = value;
  });

  const at = '2026-12-01T11:00:00Z';
  let sessionState = 'review';
  let roundCount = 1;
  let additions = 1;
  const makeSnapshot = () => ({
    available: true,
    project: { id: 'p', name: 'P' },
    agents: [{ id: 'claude', name: 'Claude', engine: 'claude-code' }],
    todayInterventions: { called: 0, proactive: 0, acceptance: 0, handoff: 0, escape: 0 },
    items: [
      {
        workItem: { id: 'w1', title: '工作台全闭环', template: 'session', status: 'running', createdAt: at, updatedAt: at },
        stage: { id: 's1', workItemId: 'w1', stageKey: 'session', agentId: 'claude', attempts: 1, status: 'claimed', updatedAt: at },
        session: {
          stageId: 's1',
          attempt: 1,
          state: sessionState,
          permissionMode: 'auto',
          canAccept: true,
          approvals: [],
          pendingInputs: [],
          worktree: '/wt',
          branch: 'agent-os/w1',
          changes: { files: 1, additions, deletions: 0 },
          rounds: Array.from({ length: roundCount }, (_, idx) => ({
            number: idx + 1,
            state: idx === roundCount - 1 && sessionState === 'running' ? 'running' : 'review',
            inputs: [{ seq: idx + 1, text: `第 ${idx + 1} 轮`, at, delivered: true }],
            steps: [],
            conclusion: idx === 0 ? '查看 `src/a.ts` 和 `src/b.ts`。' : '已更新 `src/a.ts` 和 `src/b.ts`。',
          })),
        },
      },
    ],
  });

  const disk = {
    'src/a.ts': { content: 'const x = 1;\nconst y = 2;\nconst z = 3;\n', etag: 'etag-a-1', mtimeMs: 1000 },
    'src/b.ts': { content: 'export const b = 1;\n', etag: 'etag-b-1', mtimeMs: 1000 },
  };
  let nextPutShouldConflict = false;
  const treeRequests = [];
  const putRequests = [];
  const sentInputs = [];

  globalThis.fetch = async (url, options = {}) => {
    const parsed = new URL(url);
    const path = parsed.pathname;
    if (path.endsWith('/events')) return new Response(new ReadableStream({ start(controller) { options.signal?.addEventListener('abort', () => { try { controller.close(); } catch {} }, { once: true }); } }), { headers: { 'content-type': 'text/event-stream' } });
    if (path.endsWith('/snapshot')) return Response.json({ seq: 0, workItems: [] });
    if (path.endsWith('/cockpit')) return Response.json(makeSnapshot());
    if (path.endsWith('/files/tree')) {
      const q = parsed.searchParams.get('query') ?? '';
      const onlyChanged = parsed.searchParams.get('onlyChanged') === '1';
      treeRequests.push({ q, onlyChanged });
      const allEntries = [
        { path: 'src', name: 'src', type: 'directory' },
        { path: 'src/a.ts', name: 'a.ts', type: 'file', size: disk['src/a.ts'].content.length, gitStatus: 'M' },
        { path: 'src/b.ts', name: 'b.ts', type: 'file', size: disk['src/b.ts'].content.length },
        { path: 'README.md', name: 'README.md', type: 'file', size: 12, gitStatus: 'A' },
      ];
      let filtered = allEntries;
      if (onlyChanged) filtered = filtered.filter(e => e.type === 'file' && Boolean(e.gitStatus));
      if (q) filtered = filtered.filter(e => e.type === 'file' && e.path.toLowerCase().includes(q.toLowerCase()));
      return Response.json({ root: '/wt', entries: filtered, totalFiles: 3, changedCount: 2 });
    }
    if (path.endsWith('/files') && options.method === 'PUT') {
      const body = JSON.parse(options.body);
      putRequests.push(body);
      const entry = disk[body.path];
      if (!entry) return Response.json({ error: '文件不存在' }, { status: 404 });
      if (nextPutShouldConflict || body.expectedEtag !== entry.etag) {
        nextPutShouldConflict = false;
        return Response.json({
          ok: false,
          conflict: true,
          error: '文件已被修改',
          path: body.path,
          currentEtag: entry.etag,
          currentContent: entry.content,
          currentSize: entry.content.length,
          currentMtimeMs: entry.mtimeMs,
        }, { status: 409 });
      }
      entry.content = body.content;
      entry.etag = `${entry.etag}-next-${putRequests.length}`;
      entry.mtimeMs += 100;
      return Response.json({ ok: true, path: body.path, etag: entry.etag, size: entry.content.length, mtimeMs: entry.mtimeMs });
    }
    if (path.endsWith('/files')) {
      const requested = parsed.searchParams.get('path');
      if (requested === '.') {
        return Response.json({ kind: 'directory', path: '.', entries: [{ name: 'src', type: 'directory' }] });
      }
      const entry = disk[requested];
      if (!entry) return Response.json({ error: `找不到文件：${requested}` }, { status: 404 });
      return Response.json({
        kind: 'text',
        path: requested,
        size: entry.content.length,
        content: entry.content,
        etag: entry.etag,
        mtimeMs: entry.mtimeMs,
        writable: sessionState !== 'running',
        ...(sessionState === 'running' ? { readOnlyReason: 'running' } : {}),
      });
    }
    if (path.endsWith('/input') && options.method === 'POST') {
      sentInputs.push(JSON.parse(options.body));
      return Response.json({ ok: true });
    }
    throw new Error(`Unexpected NX-08 request: ${options.method ?? 'GET'} ${path}`);
  };

  const { CoreClient } = await import('../desktop/src/api.ts');
  const { CockpitApp } = await import('../desktop/src/ui/cockpit.ts');
  const root = document.querySelector('#app');
  app = new CockpitApp(
    new CoreClient('http://workbench-nx08.invalid', 'nx08-test'),
    root,
    () => {},
    () => {},
    makeSnapshot(),
    undefined,
    undefined,
    { pollIntervalMs: 60_000 },
  );
  await app.start();
  app.focusTask('w1');

  const until = async check => {
    const end = Date.now() + 3000;
    while (!check()) {
      if (Date.now() > end) throw new Error('NX-08 DOM state timed out');
      await new Promise(resolve => setTimeout(resolve, 10));
    }
  };

  await until(() => root.querySelector('[data-wb-open-root]'));

  // 1. Open workbench via header 文件 button -> file tree pane opens with git M/A badges
  root.querySelector('[data-wb-open-root]').click();
  await until(() => !root.querySelector('[data-wb-tree-pane]').hidden && root.querySelector('[data-wb-tree-file="src/a.ts"]'));
  assert.equal(root.querySelector('[data-wb-tree-file="src/a.ts"] [data-wb-git-status="M"]')?.textContent, 'M');
  assert.equal(root.querySelector('[data-wb-tree-file="README.md"] [data-wb-git-status="A"]')?.textContent, 'A');

  // Collapse/expand folder in file tree
  root.querySelector('[data-wb-tree-dir="src"]').click();
  assert.equal(root.querySelector('[data-wb-tree-file="src/a.ts"]'), null, 'collapsing src hides children');
  root.querySelector('[data-wb-tree-dir="src"]').click();
  assert.ok(root.querySelector('[data-wb-tree-file="src/a.ts"]'));

  // Switch scope to 改动 (onlyChanged=1)
  root.querySelector('[data-wb-tree-scope="changed"]').click();
  await until(() => treeRequests.some(r => r.onlyChanged) && !root.querySelector('[data-wb-tree-file="src/b.ts"]'));
  assert.equal(root.querySelector('[data-wb-tree-file="src/b.ts"]'), null, 'unchanged src/b.ts hidden under changed scope');
  assert.ok(root.querySelector('[data-wb-tree-file="src/a.ts"]'));
  root.querySelector('[data-wb-tree-scope="all"]').click();
  await until(() => root.querySelector('[data-wb-tree-file="src/b.ts"]'));

  // Filter input debounces query fetch
  const filterInput = root.querySelector('[data-wb-tree-filter]');
  filterInput.value = 'a.ts';
  filterInput.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
  await until(() => treeRequests.some(r => r.q === 'a.ts') && !root.querySelector('[data-wb-tree-file="src/b.ts"]'));
  assert.ok(root.querySelector('[data-wb-tree-file="src/a.ts"]'));
  filterInput.value = '';
  filterInput.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
  await until(() => root.querySelector('[data-wb-tree-file="src/b.ts"]'));

  // 2. Open src/a.ts from file tree -> editable, floating undo/redo capsule, edit -> dirty dot + undo/redo + Cmd+S save
  root.querySelector('[data-wb-tree-file="src/a.ts"]').click();
  await until(() => root.querySelector('[data-wb-static-editor]') && root.querySelector('[data-wb-save]'));
  assert.equal(root.querySelector('[data-wb-save]').disabled, true, 'save disabled when clean');
  assert.equal(root.querySelector('[data-wb-undo-capsule]').hidden, false);
  assert.equal(root.querySelector('[data-wb-undo]').disabled, true);

  const editArea = root.querySelector('[data-wb-static-editor]');
  editArea.value = 'const x = 10;\nconst y = 2;\nconst z = 3;\n';
  editArea.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
  assert.ok(root.querySelector('[data-wb-tab="file:src/a.ts"] [data-wb-tab-dirty]'), 'dirty dot appears on edited tab');
  assert.equal(root.querySelector('[data-wb-save]').disabled, false);
  assert.equal(root.querySelector('[data-wb-undo]').disabled, false);

  // Floating Undo & Redo work cleanly
  root.querySelector('[data-wb-undo]').click();
  assert.equal(root.querySelector('[data-wb-tab="file:src/a.ts"] [data-wb-tab-dirty]'), null, 'undoing back to baseline clears dirty');
  assert.equal(root.querySelector('[data-wb-redo]').disabled, false);
  root.querySelector('[data-wb-redo]').click();
  assert.ok(root.querySelector('[data-wb-tab="file:src/a.ts"] [data-wb-tab-dirty]'), 'redo restores dirty edit');

  // Switch to src/b.ts and back to src/a.ts -> unsaved draft survives tab switch!
  root.querySelector('[data-wb-tree-file="src/b.ts"]').click();
  await until(() => root.querySelector('[data-wb-tab="file:src/b.ts"][aria-selected="true"]'));
  root.querySelector('[data-wb-tab="file:src/a.ts"]').click();
  await until(() => root.querySelector('[data-wb-tab="file:src/a.ts"][aria-selected="true"]'));
  assert.equal(root.querySelector('[data-wb-static-editor]').value, 'const x = 10;\nconst y = 2;\nconst z = 3;\n');

  // Cmd+S saves via PUT /files
  root.querySelector('[data-wb-static-editor]').dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 's', metaKey: true, bubbles: true }));
  await until(() => putRequests.length === 1 && !root.querySelector('[data-wb-tab="file:src/a.ts"] [data-wb-tab-dirty]'));
  assert.equal(putRequests[0].path, 'src/a.ts');
  assert.equal(putRequests[0].expectedEtag, 'etag-a-1');
  assert.equal(disk['src/a.ts'].content, 'const x = 10;\nconst y = 2;\nconst z = 3;\n');

  // 3. 409 Conflict flow: simulate external change on disk, edit & save -> conflict bar -> view diff -> reload / overwrite
  disk['src/a.ts'].content = 'const x = 999;\nconst y = 2;\nconst z = 3;\n';
  disk['src/a.ts'].etag = 'etag-a-external';
  const editArea2 = root.querySelector('[data-wb-static-editor]');
  editArea2.value = 'const x = 20;\nconst y = 2;\nconst z = 3;\n';
  editArea2.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
  root.querySelector('[data-wb-save]').click();
  await until(() => root.querySelector('[data-wb-conflict-bar]'));

  // Toggle conflict diff view (split compare disk vs local draft)
  root.querySelector('[data-wb-conflict-diff]').click();
  assert.equal(root.querySelector('[data-wb-merge-mode]')?.getAttribute('data-wb-merge-mode'), 'split');
  assert.match(root.querySelector('.wb-merge-orig')?.textContent ?? '', /const x = 999/);
  assert.match(root.querySelector('.wb-merge-next')?.textContent ?? '', /const x = 20/);

  // Overwrite save resolves 409 using conflict.currentEtag
  root.querySelector('[data-wb-conflict-overwrite]').click();
  await until(() => !root.querySelector('[data-wb-conflict-bar]') && disk['src/a.ts'].content.includes('const x = 20'));
  assert.equal(putRequests.at(-1).expectedEtag, 'etag-a-external');

  // Conflict reload test
  nextPutShouldConflict = true;
  disk['src/a.ts'].content = 'const x = 777;\nconst y = 2;\nconst z = 3;\n';
  disk['src/a.ts'].etag = 'etag-a-777';
  const editArea3 = root.querySelector('[data-wb-static-editor]');
  editArea3.value = 'const x = 30;\n';
  editArea3.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
  root.querySelector('[data-wb-save]').click();
  await until(() => root.querySelector('[data-wb-conflict-bar]'));
  root.querySelector('[data-wb-conflict-reload]').click();
  await until(() => !root.querySelector('[data-wb-conflict-bar]') && root.querySelector('[data-wb-static-editor]').value.includes('const x = 777'));

  // 4. Line selection -> 引用到对话 -> inserts @src/a.ts:L2-L3 pill into left composer and submits cleanly
  const line2 = root.querySelector('.session-file-line[data-line="2"]');
  const line3 = root.querySelector('.session-file-line[data-line="3"]');
  line2.click();
  line3.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true, shiftKey: true }));
  await until(() => !root.querySelector('[data-wb-quote-bar]').hidden);
  assert.match(root.querySelector('[data-wb-quote-bar]').textContent, /第 2–3 行/);
  root.querySelector('[data-wb-quote-selection]').click();
  assert.equal(root.querySelector('[data-wb-quote-bar]').hidden, true);

  const quotePill = root.querySelector('[data-composer-editor="session"] [data-composer-quote="src/a.ts:L2-L3"]');
  assert.ok(quotePill, 'composer renders @src/a.ts:L2-L3 as an inline quote pill');
  root.querySelector('[data-session-compose]').dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
  await until(() => sentInputs.length === 1);
  assert.equal(sentInputs[0].body.trim(), '@src/a.ts:L2-L3');

  // 5. Running-turn auto read-only guard + Agent hot reload (clean tab auto-refreshes & flashes; dirty tab preserves draft)
  // First edit src/b.ts so it has an unsaved local draft
  root.querySelector('[data-wb-tab="file:src/b.ts"]').click();
  await until(() => root.querySelector('[data-wb-tab="file:src/b.ts"][aria-selected="true"]'));
  const editB = root.querySelector('[data-wb-static-editor]');
  editB.value = 'export const b = 2; // my draft\n';
  editB.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
  assert.ok(root.querySelector('[data-wb-tab="file:src/b.ts"] [data-wb-tab-dirty]'));

  // Switch back to clean src/a.ts and simulate Agent starting a turn (running)
  root.querySelector('[data-wb-tab="file:src/a.ts"]').click();
  await until(() => root.querySelector('[data-wb-tab="file:src/a.ts"][aria-selected="true"]'));
  sessionState = 'running';
  roundCount = 2;
  await app.refresh();
  await until(() => root.querySelector('[data-wb-readonly-bar]'));
  assert.equal(root.querySelector('[data-wb-static-editor]'), null, 'running turn forces editor read-only');

  // Agent modifies both src/a.ts (clean) and src/b.ts (dirty) and finishes the turn
  disk['src/a.ts'].content = 'const x = 777;\nconst y = 200;\nconst z = 3;\n';
  disk['src/a.ts'].etag = 'etag-a-agent';
  disk['src/b.ts'].content = 'export const b = 999;\n';
  disk['src/b.ts'].etag = 'etag-b-agent';
  sessionState = 'review';
  additions = 3;
  await app.refresh();

  // Clean src/a.ts auto-reloads and flashes line 2!
  await until(() => root.querySelector('[data-wb-static-editor]')?.value.includes('const y = 200'));
  assert.ok(root.querySelector('.session-file-line[data-line="2"].is-flash'), 'hot-reloaded changed line briefly flashes');
  assert.equal(root.querySelector('[data-wb-readonly-bar]'), null, 'editability restores after turn finishes');

  // Dirty src/b.ts keeps user draft untouched and shows external update banner!
  root.querySelector('[data-wb-tab="file:src/b.ts"]').click();
  await until(() => root.querySelector('[data-wb-external-bar]'));
  assert.equal(root.querySelector('[data-wb-static-editor]').value, 'export const b = 2; // my draft\n');

  // 6. Non-native unsaved close confirm dialog (zero window.confirm)
  root.querySelector('[data-wb-tab-close="file:src/b.ts"]').click();
  await until(() => root.querySelector('[data-wb-unsaved-dialog]'));
  root.querySelector('[data-confirm-cancel]').click();
  assert.equal(root.querySelector('[data-wb-unsaved-dialog]'), null);
  assert.ok(root.querySelector('[data-wb-tab="file:src/b.ts"]'), 'cancel keeps dirty tab open');

  // Discard changes closes dirty tab cleanly
  root.querySelector('[data-wb-tab-close="file:src/b.ts"]').click();
  await until(() => root.querySelector('[data-wb-unsaved-dialog]'));
  root.querySelector('[data-wb-unsaved-discard]').click();
  assert.equal(root.querySelector('[data-wb-tab="file:src/b.ts"]'), null, 'discard closes dirty tab');

  // Reopen src/b.ts, edit, close -> 保存并关闭 saves via PUT /files then closes tab
  root.querySelector('[data-wb-tree-file="src/b.ts"]').click();
  await until(() => root.querySelector('[data-wb-tab="file:src/b.ts"][aria-selected="true"]') && root.querySelector('[data-wb-static-editor]')?.value.includes('999'));
  const editB2 = root.querySelector('[data-wb-static-editor]');
  editB2.value = 'export const b = 1000;\n';
  editB2.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
  root.querySelector('[data-wb-tab-close="file:src/b.ts"]').click();
  await until(() => root.querySelector('[data-wb-unsaved-dialog]'));
  root.querySelector('[data-wb-unsaved-save]').click();
  await until(() => !root.querySelector('[data-wb-unsaved-dialog]') && !root.querySelector('[data-wb-tab="file:src/b.ts"]'));
  assert.equal(disk['src/b.ts'].content, 'export const b = 1000;\n');

  // 7. Autosave toggle persists & saves after debounce
  root.querySelector('[data-wb-toggle-autosave]').click();
  assert.equal(dom.window.localStorage.getItem('yanshi.cockpit.workbenchAutoSave.v1'), 'true');
  const prevPuts = putRequests.length;
  const editAuto = root.querySelector('[data-wb-static-editor]');
  editAuto.value = 'const x = 777;\nconst y = 201;\nconst z = 3;\n';
  editAuto.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
  await until(() => putRequests.length === prevPuts + 1 && !root.querySelector('[data-wb-tab="file:src/a.ts"] [data-wb-tab-dirty]'));
  assert.equal(disk['src/a.ts'].content, 'const x = 777;\nconst y = 201;\nconst z = 3;\n');
});
