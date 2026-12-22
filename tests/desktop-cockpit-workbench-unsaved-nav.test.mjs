import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

test('upsertWorkbenchTab never evicts dirty file tabs when exceeding maxTabs', async () => {
  const { createWorkbenchState, upsertWorkbenchTab } = await import('../desktop/src/workbench.ts');
  let state = createWorkbenchState();
  state = upsertWorkbenchTab(state, {
    kind: 'file',
    id: 'file:src/dirty.ts',
    workItemId: 'w1',
    stageId: 's1',
    attempt: 1,
    ref: { path: 'src/dirty.ts' },
    rendered: true,
    loading: false,
    diffMode: 'none',
    dirty: true,
    draftContent: 'unsaved',
  }, 3);
  state = upsertWorkbenchTab(state, {
    kind: 'file',
    id: 'file:src/clean-1.ts',
    workItemId: 'w1',
    stageId: 's1',
    attempt: 1,
    ref: { path: 'src/clean-1.ts' },
    rendered: true,
    loading: false,
    diffMode: 'none',
    dirty: false,
  }, 3);
  state = upsertWorkbenchTab(state, {
    kind: 'file',
    id: 'file:src/clean-2.ts',
    workItemId: 'w1',
    stageId: 's1',
    attempt: 1,
    ref: { path: 'src/clean-2.ts' },
    rendered: true,
    loading: false,
    diffMode: 'none',
    dirty: false,
  }, 3);
  state = upsertWorkbenchTab(state, {
    kind: 'file',
    id: 'file:src/clean-3.ts',
    workItemId: 'w1',
    stageId: 's1',
    attempt: 1,
    ref: { path: 'src/clean-3.ts' },
    rendered: true,
    loading: false,
    diffMode: 'none',
    dirty: false,
  }, 3);

  assert.deepEqual(
    state.tabs.map(t => t.id),
    ['file:src/dirty.ts', 'file:src/clean-2.ts', 'file:src/clean-3.ts'],
    'evicts oldest clean tab instead of dirty tab',
  );
});

test('unsaved workbench edits guard session switching, new session, shortcuts, autosave-pending, save failures, archive, factory, and beforeunload', async t => {
  const dom = new JSDOM('<div id="app"></div>', { url: 'http://workbench-unsaved.invalid/' });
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

  const at = '2026-12-06T12:00:00Z';
  const makeSnapshot = () => ({
    available: true,
    project: { id: 'p1', name: 'Project One' },
    projects: [
      { id: 'p1', name: 'Project One', path: '/p1', pathExists: true },
      { id: 'p2', name: 'Project Two', path: '/p2', pathExists: true },
    ],
    agents: [{ id: 'claude', name: 'Claude', engine: 'claude-code' }],
    todayInterventions: { called: 0, proactive: 0, acceptance: 0, handoff: 0, escape: 0 },
    items: [
      {
        workItem: { id: 'w1', projectId: 'p1', title: '会话一', template: 'session', status: 'running', createdAt: at, updatedAt: at },
        stage: { id: 's1', workItemId: 'w1', stageKey: 'session', agentId: 'claude', attempts: 1, status: 'claimed', updatedAt: at },
        session: {
          stageId: 's1',
          attempt: 1,
          state: 'review',
          permissionMode: 'auto',
          canAccept: true,
          approvals: [],
          pendingInputs: [],
          worktree: '/wt1',
          branch: 'agent-os/w1',
          changes: { files: 1, additions: 1, deletions: 0 },
          rounds: [{
            number: 1,
            state: 'review',
            inputs: [{ seq: 1, text: '查看文件', at, delivered: true }],
            steps: [],
            conclusion: '查看 `src/a.ts` 和 `src/b.ts`。',
          }],
        },
      },
      {
        workItem: { id: 'w2', projectId: 'p1', title: '会话二', template: 'session', status: 'running', createdAt: at, updatedAt: at },
        stage: { id: 's2', workItemId: 'w2', stageKey: 'session', agentId: 'claude', attempts: 1, status: 'claimed', updatedAt: at },
        session: {
          stageId: 's2',
          attempt: 1,
          state: 'review',
          permissionMode: 'auto',
          canAccept: true,
          approvals: [],
          pendingInputs: [],
          worktree: '/wt2',
          branch: 'agent-os/w2',
          changes: { files: 0, additions: 0, deletions: 0 },
          rounds: [{
            number: 1,
            state: 'review',
            inputs: [{ seq: 1, text: '第二会话', at, delivered: true }],
            steps: [],
            conclusion: '完成。',
          }],
        },
      },
    ],
  });

  const disk = {
    'src/a.ts': { content: 'export const a = 1;\n', etag: 'etag-a-1', mtimeMs: 1000 },
    'src/b.ts': { content: 'export const b = 1;\n', etag: 'etag-b-1', mtimeMs: 1000 },
  };
  let nextPutFailure = null;
  const putRequests = [];
  const archiveRequests = [];
  const factoryCalls = [];

  globalThis.fetch = async (url, options = {}) => {
    const parsed = new URL(url);
    const path = parsed.pathname;
    if (path.endsWith('/events')) {
      return new Response(new ReadableStream({
        start(controller) {
          options.signal?.addEventListener('abort', () => { try { controller.close(); } catch {} }, { once: true });
        },
      }), { headers: { 'content-type': 'text/event-stream' } });
    }
    if (path.endsWith('/snapshot')) return Response.json({ seq: 0, workItems: [] });
    if (path.endsWith('/cockpit')) return Response.json(makeSnapshot());
    if (path.endsWith('/files/tree')) {
      return Response.json({
        root: '/wt1',
        entries: [
          { path: 'src', name: 'src', type: 'directory' },
          { path: 'src/a.ts', name: 'a.ts', type: 'file', size: disk['src/a.ts'].content.length, gitStatus: 'M' },
          { path: 'src/b.ts', name: 'b.ts', type: 'file', size: disk['src/b.ts'].content.length },
        ],
        totalFiles: 2,
        changedCount: 1,
      });
    }
    if (path.endsWith('/files') && options.method === 'PUT') {
      const body = JSON.parse(options.body);
      putRequests.push(body);
      if (nextPutFailure === 'error') {
        nextPutFailure = null;
        return Response.json({ error: '磁盘写入失败' }, { status: 500 });
      }
      const entry = disk[body.path];
      if (!entry) return Response.json({ error: '文件不存在' }, { status: 404 });
      if (nextPutFailure === 'conflict' || body.expectedEtag !== entry.etag) {
        nextPutFailure = null;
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
        writable: true,
      });
    }
    if (path.endsWith('/archive') && options.method === 'POST') {
      archiveRequests.push({ path, body: JSON.parse(options.body) });
      return Response.json({ ok: true });
    }
    throw new Error(`Unexpected request: ${options.method ?? 'GET'} ${path}`);
  };

  const { CoreClient } = await import('../desktop/src/api.ts');
  const { CockpitApp } = await import('../desktop/src/ui/cockpit.ts');
  const root = document.querySelector('#app');
  app = new CockpitApp(
    new CoreClient('http://workbench-unsaved.invalid', 'test-token'),
    root,
    () => {},
    id => { factoryCalls.push(id ?? ''); },
    makeSnapshot(),
    undefined,
    undefined,
    { pollIntervalMs: 60_000 },
  );
  await app.start();
  app.focusTask('w1');

  const until = async (check, label = 'state') => {
    const end = Date.now() + 3000;
    while (!check()) {
      if (Date.now() > end) throw new Error(`Timed out waiting for: ${label}`);
      await new Promise(resolve => setTimeout(resolve, 10));
    }
  };

  const openAndEdit = async (filePath, nextContent) => {
    if (!root.querySelector(`[data-wb-tree-file="${filePath}"]`)) {
      root.querySelector('[data-wb-open-root]').click();
      await until(() => root.querySelector(`[data-wb-tree-file="${filePath}"]`), `tree file ${filePath}`);
    }
    root.querySelector(`[data-wb-tree-file="${filePath}"]`).click();
    await until(() => root.querySelector(`[data-wb-tab="file:${filePath}"][aria-selected="true"]`) && root.querySelector('[data-wb-static-editor]'), `editor for ${filePath}`);
    const editor = root.querySelector('[data-wb-static-editor]');
    editor.value = nextContent;
    editor.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
    await until(() => root.querySelector(`[data-wb-tab="file:${filePath}"] [data-wb-tab-dirty]`), `dirty dot for ${filePath}`);
  };

  const selectedSessionId = () => root.querySelector('[data-cockpit-nav] [data-session].is-selected')?.dataset.session ?? null;

  await until(() => root.querySelector('[data-wb-open-root]'), 'workbench root button');
  await openAndEdit('src/a.ts', 'export const a = 42;\n');

  // 1. Clicking already-selected session w1 must NOT reset workbench or lose dirty draft
  root.querySelector('[data-cockpit-nav] [data-session="w1"]').click();
  assert.equal(root.querySelector('[data-wb-unsaved-dialog]'), null, 'same session click does not prompt');
  assert.ok(root.querySelector('[data-wb-tab="file:src/a.ts"] [data-wb-tab-dirty]'), 'same session click preserves dirty tab');
  assert.equal(root.querySelector('[data-wb-static-editor]').value, 'export const a = 42;\n');

  // 2. Clicking another session w2 -> prompt -> Cancel stays on w1 with draft intact & 0 PUTs
  root.querySelector('[data-cockpit-nav] [data-session="w2"]').click();
  await until(() => root.querySelector('[data-wb-unsaved-dialog]'), 'unsaved dialog on w2 click');
  assert.equal(selectedSessionId(), 'w1');
  assert.equal(putRequests.length, 0);
  root.querySelector('[data-confirm-cancel]').click();
  assert.equal(root.querySelector('[data-wb-unsaved-dialog]'), null);
  assert.equal(selectedSessionId(), 'w1');
  assert.equal(root.querySelector('[data-wb-static-editor]').value, 'export const a = 42;\n');

  // 3. Save failure (HTTP 500) must NOT navigate to w2; stays on w1 with error visible
  nextPutFailure = 'error';
  root.querySelector('[data-cockpit-nav] [data-session="w2"]').click();
  await until(() => root.querySelector('[data-wb-unsaved-dialog]'), 'unsaved dialog before 500');
  root.querySelector('[data-wb-unsaved-save]').click();
  await until(() => !root.querySelector('[data-wb-unsaved-dialog]') && putRequests.length === 1, 'dialog closed after save error');
  assert.equal(selectedSessionId(), 'w1', 'failed save must not navigate away');
  assert.ok(root.querySelector('[data-wb-tab="file:src/a.ts"] [data-wb-tab-dirty]'), 'tab stays dirty after save error');
  assert.equal(disk['src/a.ts'].content, 'export const a = 1;\n');

  // 4. Save conflict (HTTP 409) must NOT navigate to w2; activates conflicted tab with conflict bar
  nextPutFailure = 'conflict';
  root.querySelector('[data-cockpit-nav] [data-session="w2"]').click();
  await until(() => root.querySelector('[data-wb-unsaved-dialog]'), 'unsaved dialog before 409');
  root.querySelector('[data-wb-unsaved-save]').click();
  await until(() => !root.querySelector('[data-wb-unsaved-dialog]') && root.querySelector('[data-wb-conflict-bar]'), 'conflict bar shown');
  assert.equal(selectedSessionId(), 'w1', '409 conflict must not navigate away');
  assert.ok(root.querySelector('[data-wb-tab="file:src/a.ts"] [data-wb-tab-dirty]'));

  // 5. Save & Switch succeeds -> writes disk and switches to w2
  root.querySelector('[data-cockpit-nav] [data-session="w2"]').click();
  await until(() => root.querySelector('[data-wb-unsaved-dialog]'), 'unsaved dialog before successful save');
  root.querySelector('[data-wb-unsaved-save]').click();
  await until(() => selectedSessionId() === 'w2' && !root.querySelector('[data-wb-unsaved-dialog]'), 'switched to w2 after save');
  assert.equal(disk['src/a.ts'].content, 'export const a = 42;\n', 'draft saved to disk before switching');

  // Switch back to w1 and test New Session button + Discard
  root.querySelector('[data-cockpit-nav] [data-session="w1"]').click();
  await until(() => selectedSessionId() === 'w1', 'back to w1');
  await openAndEdit('src/a.ts', 'export const a = 99;\n');
  const putsBeforeDiscard = putRequests.length;
  root.querySelector('[data-new-session]').click();
  await until(() => root.querySelector('[data-wb-unsaved-dialog]'), 'unsaved dialog on new session');
  assert.equal(selectedSessionId(), 'w1');
  root.querySelector('[data-wb-unsaved-discard]').click();
  await until(() => selectedSessionId() === null && !root.querySelector('[data-wb-unsaved-dialog]'), 'navigated to new session after discard');
  assert.equal(putRequests.length, putsBeforeDiscard, 'discard performs no PUT');
  assert.equal(disk['src/a.ts'].content, 'export const a = 42;\n', 'disk untouched after discard');

  // 6. Keyboard shortcuts: Cmd+N and Alt+ArrowDown must be guarded
  root.querySelector('[data-cockpit-nav] [data-session="w1"]').click();
  await until(() => selectedSessionId() === 'w1', 'back to w1 for shortcuts');
  await openAndEdit('src/a.ts', 'export const a = 100;\n');
  document.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'n', metaKey: true, bubbles: true, cancelable: true }));
  await until(() => root.querySelector('[data-wb-unsaved-dialog]'), 'unsaved dialog on Cmd+N');
  assert.equal(selectedSessionId(), 'w1');
  root.querySelector('[data-confirm-cancel]').click();
  assert.equal(selectedSessionId(), 'w1');

  const w1Btn = root.querySelector('[data-cockpit-nav] [data-session="w1"]');
  w1Btn.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'ArrowDown', altKey: true, bubbles: true, cancelable: true }));
  await until(() => root.querySelector('[data-wb-unsaved-dialog]'), 'unsaved dialog on Alt+ArrowDown');
  assert.equal(selectedSessionId(), 'w1');
  root.querySelector('[data-confirm-cancel]').click();
  assert.equal(selectedSessionId(), 'w1');

  // 7. Project '+' button ([data-project-new]) must be guarded
  root.querySelector('[data-project-new="p2"]').click();
  await until(() => root.querySelector('[data-wb-unsaved-dialog]'), 'unsaved dialog on project new');
  assert.equal(selectedSessionId(), 'w1');
  root.querySelector('[data-wb-unsaved-save]').click();
  await until(() => selectedSessionId() === null && !root.querySelector('[data-wb-unsaved-dialog]'), 'switched to new session for p2');
  assert.equal(disk['src/a.ts'].content, 'export const a = 100;\n');

  // 8. Autosave enabled: switching BEFORE 800ms timer fires still guards & saves
  root.querySelector('[data-cockpit-nav] [data-session="w1"]').click();
  await until(() => selectedSessionId() === 'w1', 'back to w1 for autosave');
  await openAndEdit('src/b.ts', 'export const b = 2;\n');
  // Toggle autosave ON, then edit again (starts 800ms timer) and immediately click w2
  root.querySelector('[data-wb-toggle-autosave]').click();
  const editorB = root.querySelector('[data-wb-static-editor]');
  editorB.value = 'export const b = 3;\n';
  editorB.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
  root.querySelector('[data-cockpit-nav] [data-session="w2"]').click();
  await until(() => root.querySelector('[data-wb-unsaved-dialog]'), 'unsaved dialog during autosave debounce');
  assert.equal(selectedSessionId(), 'w1');
  root.querySelector('[data-wb-unsaved-save]').click();
  await until(() => selectedSessionId() === 'w2', 'switched to w2 after saving autosave-pending edit');
  assert.equal(disk['src/b.ts'].content, 'export const b = 3;\n');

  // 9. Turn autosave back OFF; test focusTask(unknown -> factory) & beforeunload & archive on current session
  root.querySelector('[data-cockpit-nav] [data-session="w1"]').click();
  await until(() => selectedSessionId() === 'w1', 'back to w1 for factory & beforeunload');
  await openAndEdit('src/a.ts', 'export const a = 200;\n');
  // Turn autosave off so beforeunload stays dirty deterministically
  root.querySelector('[data-wb-toggle-autosave]').click();

  const dirtyUnload = new dom.window.Event('beforeunload', { cancelable: true });
  dom.window.dispatchEvent(dirtyUnload);
  assert.equal(dirtyUnload.defaultPrevented, true, 'beforeunload prevented when dirty');

  // focusTask to another session is guarded by unsaved workbench check
  app.focusTask('w2');
  await until(() => root.querySelector('[data-wb-unsaved-dialog]'), 'unsaved dialog on focusTask switch');
  assert.equal(selectedSessionId(), 'w1');
  root.querySelector('[data-confirm-cancel]').click();
  assert.equal(selectedSessionId(), 'w1');

  // Archive current session via context menu is guarded and saves before archiving
  const w1NavBtn = root.querySelector('[data-cockpit-nav] [data-session="w1"]');
  w1NavBtn.dispatchEvent(new dom.window.MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 50, clientY: 50 }));
  await until(() => root.querySelector('[data-context-action="archive"]'), 'context menu archive button');
  root.querySelector('[data-context-action="archive"]').click();
  await until(() => root.querySelector('[data-wb-unsaved-dialog]'), 'unsaved dialog before archive');
  assert.equal(archiveRequests.length, 0);
  root.querySelector('[data-wb-unsaved-save]').click();
  await until(() => archiveRequests.length === 1 && selectedSessionId() === null, 'saved and archived');
  assert.equal(disk['src/a.ts'].content, 'export const a = 200;\n');

  // When clean, beforeunload is NOT prevented
  const cleanUnload = new dom.window.Event('beforeunload', { cancelable: true });
  dom.window.dispatchEvent(cleanUnload);
  assert.equal(cleanUnload.defaultPrevented, false, 'beforeunload not prevented when clean');
});
