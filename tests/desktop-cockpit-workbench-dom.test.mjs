import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

test('workbench state helpers handle multi-tabs, width persistence, language mapping, and patch baseline reconstruction', async () => {
  const {
    createWorkbenchState,
    upsertWorkbenchTab,
    closeWorkbenchTab,
    activeWorkbenchTab,
    diffTabId,
    fileTabId,
    workbenchTabLabel,
    workbenchTabTitle,
    clampWorkbenchWidthPct,
    loadWorkbenchWidthPct,
    saveWorkbenchWidthPct,
    resolveEditorLanguage,
    reconstructOriginalFromPatch,
    WORKBENCH_DEFAULT_WIDTH_PCT,
  } = await import('../desktop/src/workbench.ts');

  // Multi-tab lifecycle, dedupe, and maxTabs cap
  let state = createWorkbenchState();
  assert.equal(state.open, false);
  assert.equal(activeWorkbenchTab(state), undefined);

  const tabA = { kind: 'file', id: fileTabId('src/a.ts'), workItemId: 'w', stageId: 's', attempt: 1, ref: { path: 'src/a.ts' }, rendered: false, loading: false, diffMode: 'none' };
  const tabB = { kind: 'file', id: fileTabId('src/b.ts'), workItemId: 'w', stageId: 's', attempt: 1, ref: { path: 'src/b.ts' }, rendered: false, loading: false, diffMode: 'none' };
  const tabDiff = { kind: 'diff', id: diffTabId(2), round: 2, expanded: false, loading: false };

  state = upsertWorkbenchTab(state, tabA, 2);
  assert.equal(state.open, true);
  assert.equal(workbenchTabLabel(tabA), 'a.ts');
  assert.equal(workbenchTabTitle(tabA), 'src/a.ts');

  state = upsertWorkbenchTab(state, tabDiff, 2);
  assert.equal(state.tabs.length, 2);
  assert.equal(activeWorkbenchTab(state)?.id, 'diff:round:2');
  assert.equal(workbenchTabLabel(tabDiff), '第 2 轮改动');

  // Updating an existing tab preserves order and does not duplicate
  state = upsertWorkbenchTab(state, { ...tabA, rendered: true }, 2);
  assert.equal(state.tabs.length, 2);
  assert.equal(state.tabs[0].id, 'file:src/a.ts');
  assert.equal(activeWorkbenchTab(state)?.rendered, true);

  // Exceeding maxTabs evicts oldest
  state = upsertWorkbenchTab(state, tabB, 2);
  assert.deepEqual(state.tabs.map(t => t.id), ['diff:round:2', 'file:src/b.ts']);

  // Closing active tab selects neighbor; closing last closes workbench
  state = closeWorkbenchTab(state, 'file:src/b.ts');
  assert.equal(state.open, true);
  assert.equal(state.activeTabId, 'diff:round:2');
  state = closeWorkbenchTab(state, 'diff:round:2');
  assert.equal(state.open, false);
  assert.equal(state.activeTabId, null);

  // Width clamping and persistence via credentials preference store
  const originalLs = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  const store = new Map();
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: { getItem: k => store.get(k) ?? null, setItem: (k, v) => { store.set(k, String(v)); } },
  });
  try {
    assert.equal(loadWorkbenchWidthPct(), WORKBENCH_DEFAULT_WIDTH_PCT);
    assert.equal(clampWorkbenchWidthPct(10), 28);
    assert.equal(clampWorkbenchWidthPct(95), 70);
    assert.equal(saveWorkbenchWidthPct(52.34), 52.3);
    assert.equal(loadWorkbenchWidthPct(), 52.3);
  } finally {
    if (originalLs) Object.defineProperty(globalThis, 'localStorage', originalLs);
    else delete globalThis.localStorage;
  }

  // Language mapping
  assert.equal(resolveEditorLanguage('src/ui/cockpit.ts'), 'typescript');
  assert.equal(resolveEditorLanguage('App.tsx'), 'tsx');
  assert.equal(resolveEditorLanguage('src-tauri/src/open_external.rs'), 'rust');
  assert.equal(resolveEditorLanguage('script.py'), 'python');
  assert.equal(resolveEditorLanguage('config.yaml'), 'yaml');
  assert.equal(resolveEditorLanguage('README.md'), 'markdown');
  assert.equal(resolveEditorLanguage('notes.unknown'), 'plain');

  // Reconstruct original content from unified diff patch
  const current = 'line1\nline2-new\nline3\nline4\nline5-added\nline6\n';
  const patch = [
    'diff --git a/src/a.ts b/src/a.ts',
    '--- a/src/a.ts',
    '+++ b/src/a.ts',
    '@@ -1,4 +1,4 @@',
    ' line1',
    '-line2-old',
    '+line2-new',
    ' line3',
    ' line4',
    '@@ -5,2 +5,2 @@',
    '-line5-old',
    '+line5-added',
    ' line6',
  ].join('\n');
  assert.equal(reconstructOriginalFromPatch(current, patch), 'line1\nline2-old\nline3\nline4\nline5-old\nline6\n');

  // New file patch reconstructs to empty string; binary or mismatched patch returns undefined
  assert.equal(reconstructOriginalFromPatch('hello\n', '--- /dev/null\n+++ b/new.ts\n@@ -0,0 +1 @@\n+hello\n'), '');
  assert.equal(reconstructOriginalFromPatch('abc', 'Binary files a/x.png and b/x.png differ\n'), undefined);
  assert.equal(reconstructOriginalFromPatch('completely different\n', patch), undefined);
});

test('CodeMirror 6 state, DESIGN.md themes, and lazy language pack load cleanly', async () => {
  const { createDesignEditorState, loadEditorLanguageExtension } = await import('../desktop/src/ui/file-editor-host.ts');

  const tsLang = await loadEditorLanguageExtension('typescript');
  const rsLang = await loadEditorLanguageExtension('rust');
  const stateLight = createDesignEditorState('export const answer: number = 42;\n', false, [tsLang]);
  const stateDark = createDesignEditorState('fn main() {}\n', true, [rsLang]);
  assert.equal(stateLight.doc.lines, 2);
  assert.equal(stateDark.doc.toString(), 'fn main() {}\n');
});

test('cockpit right-hand split workbench keeps chat interactive, supports multi-tab, inline/split diff, search, external apps, drag resize, responsive nav collapse, and theme sync', async t => {
  const dom = new JSDOM('<div id="app"></div>', { url: 'http://workbench-component.invalid/' });
  const original = new Map(['window', 'document', 'FormData', 'AbortController', 'fetch', 'localStorage', 'HTMLElement', 'PointerEvent'].map(key => [key, globalThis[key]]));
  Object.assign(globalThis, {
    window: dom.window,
    document: dom.window.document,
    FormData: dom.window.FormData,
    AbortController: dom.window.AbortController,
    localStorage: dom.window.localStorage,
    HTMLElement: dom.window.HTMLElement,
  });
  // Medium desktop width (< 1280 and >= 820) to verify auto-collapse of left session sidebar
  Object.defineProperty(dom.window, 'innerWidth', { value: 1120, configurable: true });
  let app;
  t.after(() => {
    app?.stop();
    dom.window.close();
    for (const [key, value] of original) globalThis[key] = value;
  });

  const at = '2026-12-01T10:00:00Z';
  const snapshot = {
    available: true,
    project: { id: 'p', name: 'P' },
    agents: [{ id: 'claude', name: 'Claude', engine: 'claude-code' }],
    todayInterventions: { called: 0, proactive: 0, acceptance: 0, handoff: 0, escape: 0 },
    items: [
      {
        workItem: { id: 'w1', title: '分屏工作台', template: 'session', status: 'running', createdAt: at, updatedAt: at },
        stage: { id: 's1', workItemId: 'w1', stageKey: 'session', agentId: 'claude', attempts: 1, status: 'claimed', updatedAt: at },
        session: {
          stageId: 's1',
          attempt: 1,
          state: 'review',
          permissionMode: 'auto',
          canAccept: true,
          approvals: [],
          pendingInputs: [],
          worktree: '/wt',
          branch: 'agent-os/w1',
          changes: { files: 1, additions: 1, deletions: 1 },
          rounds: [
            {
              number: 1,
              state: 'review',
              inputs: [{ seq: 1, text: '打开文件看改动', at, delivered: true }],
              steps: [],
              conclusion: '改了 `src/a.ts:2` 和 `src/b.ts`。',
            },
          ],
        },
      },
      {
        workItem: { id: 'w2', title: '另一个会话', template: 'session', status: 'running', createdAt: at, updatedAt: at },
        stage: { id: 's2', workItemId: 'w2', stageKey: 'session', agentId: 'claude', attempts: 1, status: 'claimed', updatedAt: at },
        session: {
          stageId: 's2',
          attempt: 1,
          state: 'review',
          permissionMode: 'auto',
          canAccept: false,
          approvals: [],
          pendingInputs: [],
          worktree: '/wt2',
          rounds: [],
        },
      },
    ],
  };

  const sentInputs = [];
  const files = {
    '.': { kind: 'directory', path: '.', entries: [{ name: 'src', type: 'directory' }] },
    'src/a.ts': { kind: 'text', path: 'src/a.ts', size: 32, etag: 'e-a', content: 'const a = 1;\nconst b = 2;\n' },
    'src/b.ts': { kind: 'text', path: 'src/b.ts', size: 24, etag: 'e-b', content: 'export const b = true;\n' },
  };
  const diffPatchForA = [
    'diff --git a/src/a.ts b/src/a.ts',
    '--- a/src/a.ts',
    '+++ b/src/a.ts',
    '@@ -1,2 +1,2 @@',
    ' const a = 1;',
    '-const b = 1;',
    '+const b = 2;',
  ].join('\n');

  globalThis.fetch = async (url, options = {}) => {
    const parsed = new URL(url);
    const path = parsed.pathname;
    if (path.endsWith('/events')) return new Response(new ReadableStream({ start(controller) { options.signal?.addEventListener('abort', () => { try { controller.close(); } catch {} }, { once: true }); } }), { headers: { 'content-type': 'text/event-stream' } });
    if (path.endsWith('/snapshot')) return Response.json({ seq: 0, workItems: [] });
    if (path.endsWith('/cockpit')) return Response.json(snapshot);
    if (path.endsWith('/files/tree')) {
      return Response.json({
        root: '/wt',
        entries: [
          { path: 'src', name: 'src', type: 'directory' },
          { path: 'src/a.ts', name: 'a.ts', type: 'file', size: 32, gitStatus: 'M' },
          { path: 'src/b.ts', name: 'b.ts', type: 'file', size: 24 },
        ],
        totalFiles: 2,
        changedCount: 1,
      });
    }
    if (path.endsWith('/files')) {
      const requested = parsed.searchParams.get('path');
      return files[requested] ? Response.json(files[requested]) : Response.json({ error: `找不到文件：${requested}` }, { status: 404 });
    }
    if (path.endsWith('/diffs')) {
      const selectedFile = parsed.searchParams.get('file') ?? 'src/a.ts';
      const hasChange = selectedFile === 'src/a.ts';
      return Response.json({
        rounds: [],
        current: {
          attempt: 1,
          round: 0,
          scope: 'total',
          base: 'base',
          head: 'head',
          tree: 'tree',
          files: [{ status: 'M', path: 'src/a.ts', additions: 1, deletions: 1 }],
          selectedFile,
          stat: '',
          recordedAt: at,
          patch: hasChange ? diffPatchForA : '',
        },
      });
    }
    if (path.endsWith('/input') && options.method === 'POST') {
      sentInputs.push(JSON.parse(options.body));
      return Response.json({ ok: true });
    }
    throw new Error(`Unexpected workbench test request: ${path}`);
  };

  const openedApps = [];
  const opener = {
    canOpenPaths: true,
    url: async () => {},
    path: async (wt, p, reveal) => { openedApps.push([reveal ? 'finder' : 'default', wt, p]); return reveal ? 'revealed' : 'opened'; },
    openWithApp: async (wt, p, appName) => { openedApps.push([appName, wt, p]); return 'opened'; },
    availableApps: async () => ['finder', 'default', 'vscode', 'cursor'],
  };

  const { createStaticEditorHost } = await import('../desktop/src/ui/file-editor-host.ts');
  const hostRecords = [];
  const spyFactory = {
    create(container, options) {
      const inner = createStaticEditorHost(container, options);
      const record = { options: { ...options }, updates: [], searches: 0, destroyed: false };
      hostRecords.push(record);
      return {
        update(patch) {
          record.options = { ...record.options, ...patch };
          record.updates.push({ ...patch });
          inner.update(patch);
        },
        getDoc: () => inner.getDoc(),
        openSearch() { record.searches++; inner.openSearch(); },
        undo: () => inner.undo(),
        redo: () => inner.redo(),
        canUndo: () => inner.canUndo(),
        canRedo: () => inner.canRedo(),
        scrollToLine: (l, e) => inner.scrollToLine(l, e),
        destroy() { record.destroyed = true; inner.destroy(); },
      };
    },
  };

  const { CoreClient } = await import('../desktop/src/api.ts');
  const { CockpitApp } = await import('../desktop/src/ui/cockpit.ts');
  const root = document.querySelector('#app');
  app = new CockpitApp(new CoreClient('http://workbench-component.invalid', 'component-test'), root, () => {}, () => {}, snapshot, undefined, undefined, {}, opener, spyFactory);
  await app.start();
  app.focusTask('w1');

  const until = async check => {
    const end = Date.now() + 2500;
    while (!check()) {
      if (Date.now() > end) throw new Error('Workbench DOM state timed out');
      await new Promise(resolve => setTimeout(resolve, 5));
    }
  };

  await until(() => root.querySelector('.session-markdown a[data-file-path="src/a.ts"]'));

  // 1. Open file from chat -> right split workbench opens, left sidebar auto-collapses (<1280px), chat & composer stay visible and interactive!
  root.querySelector('.session-markdown a[data-file-path="src/a.ts"]').click();
  await until(() => !root.querySelector('[data-session-workbench]').hidden && hostRecords.length === 1);

  const workspace = root.querySelector('[data-session-workspace]');
  const chatPane = root.querySelector('[data-session-chat-pane]');
  const wbPane = root.querySelector('[data-session-workbench]');
  const body = root.querySelector('[data-cockpit-body]');
  assert.equal(workspace.classList.contains('is-wb-open'), true);
  assert.equal(chatPane.hidden, false);
  assert.equal(wbPane.hidden, false);
  assert.equal(root.querySelector('[data-workbench-resize]').hidden, false);
  assert.equal(body.classList.contains('is-nav-collapsed'), true, 'medium viewport auto-collapses nav when workbench opens');
  assert.equal(hostRecords[0].options.path, 'src/a.ts');
  assert.equal(hostRecords[0].options.targetLine, 2);

  // Composer on the left works while file is open on the right!
  const editor = root.querySelector('[data-composer-editor="session"]');
  editor.textContent = '继续修改 src/a.ts';
  editor.dispatchEvent(new dom.window.InputEvent('input', { bubbles: true, inputType: 'insertText' }));
  root.querySelector('[data-session-compose]').dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
  await until(() => sentInputs.length === 1);
  assert.equal(sentInputs[0].body, '继续修改 src/a.ts');

  // 2. ± 显示更改 -> fetches diff, reconstructs originalDoc, toggles unified & split modes
  root.querySelector('[data-wb-toggle-diff]').click();
  await until(() => hostRecords[0].options.diffMode === 'unified');
  assert.equal(hostRecords[0].options.originalDoc, 'const a = 1;\nconst b = 1;\n');
  assert.ok(root.querySelector('[data-wb-diff-mode="split"]'));
  root.querySelector('[data-wb-diff-mode="split"]').click();
  assert.equal(hostRecords[0].options.diffMode, 'split');
  root.querySelector('[data-wb-toggle-diff]').click();
  assert.equal(hostRecords[0].options.diffMode, 'none');

  // 3. 🔍 Find triggers editorHost.openSearch()
  root.querySelector('[data-wb-find]').click();
  assert.equal(hostRecords[0].searches, 1);

  // 4. 打开 ⌄ dropdown shows VS Code & Cursor from availableApps and routes to opener.openWithApp
  await until(() => root.querySelector('[data-wb-open-app="vscode"]'));
  root.querySelector('[data-wb-open-menu-toggle]').click();
  assert.equal(root.querySelector('[data-wb-open-menu]').hidden, false);
  root.querySelector('[data-wb-open-app="vscode"]').click();
  await until(() => openedApps.length === 1);
  assert.deepEqual(openedApps.shift(), ['vscode', '/wt', 'src/a.ts']);
  assert.equal(root.querySelector('[data-wb-open-menu]').hidden, true);

  // 5. Multi-tab: open second file & diff tab, unchanged file diff notice, switch tabs, close individual tab
  root.querySelector('.session-markdown a[data-file-path="src/b.ts"]').click();
  await until(() => hostRecords.length === 2 && hostRecords[1].options.path === 'src/b.ts');
  assert.equal(hostRecords[0].destroyed, true);
  assert.equal(root.querySelectorAll('[data-wb-tab]').length, 2);

  // Unchanged file shows a graceful status note when clicking ± 显示更改
  root.querySelector('[data-wb-toggle-diff]').click();
  await until(() => root.querySelector('[data-session-file]').textContent.includes('暂无改动'));
  assert.equal(hostRecords[1].options.diffMode, 'none');

  root.querySelector('[data-session-diff-open]').click();
  await until(() => !root.querySelector('[data-session-diff]').hidden);
  assert.equal(root.querySelectorAll('[data-wb-tab]').length, 3);
  assert.equal(hostRecords[1].destroyed, true, 'switching to diff tab destroys CM6 host');
  // Diff tab renders dedicated left-aligned file items (never .btn-ghost) + inline/split + files-collapse toggles
  const diffFileBtn = root.querySelector('[data-session-diff] [data-session-diff-file="0"]');
  assert.ok(diffFileBtn?.classList.contains('session-diff-file-btn'));
  assert.equal(diffFileBtn.classList.contains('btn-ghost'), false);
  assert.equal(diffFileBtn.querySelector('.session-diff-fname')?.textContent, 'a.ts');
  assert.equal(diffFileBtn.querySelector('.session-diff-fdir')?.textContent, 'src/');
  root.querySelector('[data-session-diff-view="split"]').click();
  assert.equal(root.querySelector('[data-session-diff-view="split"]').getAttribute('aria-pressed'), 'true');
  root.querySelector('[data-session-diff-view="unified"]').click();
  assert.equal(root.querySelector('[data-session-diff-view="unified"]').getAttribute('aria-pressed'), 'true');
  root.querySelector('[data-session-diff-files-toggle]').click();
  assert.equal(root.querySelector('[data-session-diff] .session-diff-files').hidden, true);
  root.querySelector('[data-session-diff-files-toggle]').click();
  assert.equal(root.querySelector('[data-session-diff] .session-diff-files').hidden, false);

  // Close src/b.ts tab directly via tab close button while keeping diff & src/a.ts tabs
  root.querySelector('[data-wb-tab-close="file:src/b.ts"]').click();
  assert.equal(root.querySelectorAll('[data-wb-tab]').length, 2);

  // Clicking 查看当前文件 inside Diff activates src/a.ts tab alongside Diff
  root.querySelector('[data-session-diff] [data-file-open-path="src/a.ts"]').click();
  await until(() => !root.querySelector('[data-session-file]').hidden && hostRecords.length === 3);
  assert.equal(hostRecords[2].options.path, 'src/a.ts');
  assert.equal(root.querySelectorAll('[data-wb-tab]').length, 2);

  // 6. Theme change updates mounted editorHost in-place without remounting
  root.querySelector('[data-theme-choice="dark"]').click();
  assert.equal(hostRecords.length, 3);
  assert.equal(hostRecords[2].updates.at(-1)?.dark, true);

  // 7. Split handle drag resize, keyboard resize, and dblclick reset + localStorage persistence
  const handle = root.querySelector('[data-workbench-resize]');
  workspace.getBoundingClientRect = () => ({ left: 0, right: 1000, width: 1000, top: 0, bottom: 700, height: 700 });
  handle.dispatchEvent(new dom.window.MouseEvent('pointerdown', { bubbles: true, button: 0, clientX: 540 }));
  dom.window.dispatchEvent(new dom.window.MouseEvent('pointermove', { bubbles: true, clientX: 400 }));
  dom.window.dispatchEvent(new dom.window.MouseEvent('pointerup', { bubbles: true, clientX: 400 }));
  assert.equal(workspace.style.getPropertyValue('--workbench-w'), '60%');
  assert.equal(dom.window.localStorage.getItem('yanshi.cockpit.workbenchWidthPct.v1'), '60');

  handle.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true }));
  assert.equal(workspace.style.getPropertyValue('--workbench-w'), '62%');

  handle.dispatchEvent(new dom.window.MouseEvent('dblclick', { bubbles: true }));
  assert.equal(workspace.style.getPropertyValue('--workbench-w'), '46%');

  // 8. Maximize & restore
  root.querySelector('[data-wb-maximize]').click();
  assert.equal(workspace.classList.contains('is-wb-maximized'), true);
  assert.equal(handle.hidden, true);
  root.querySelector('[data-wb-maximize]').click();
  assert.equal(workspace.classList.contains('is-wb-maximized'), false);
  assert.equal(handle.hidden, false);

  // 9. Close entire workbench -> destroys host & restores auto-collapsed sidebar
  root.querySelector('[data-wb-close]').click();
  assert.equal(wbPane.hidden, true);
  assert.equal(hostRecords[2].destroyed, true);
  assert.equal(body.classList.contains('is-nav-collapsed'), false, 'closing workbench restores auto-collapsed sidebar');

  // 10. Switching session while workbench open destroys editorHost cleanly
  root.querySelector('[data-wb-open-root]').click();
  await until(() => !root.querySelector('[data-session-workbench]').hidden && root.querySelector('.session-file-entries'));
  root.querySelector('.session-markdown a[data-file-path="src/a.ts"]').click();
  await until(() => hostRecords.length === 4);
  app.focusTask('w2');
  assert.equal(hostRecords[3].destroyed, true);
  assert.equal(root.querySelector('[data-session-workbench]').hidden, true);
});

test('parseUnifiedPatch and computeInlineDiffRanges extract code lines, dual line numbers, word spans, and split docs', async () => {
  const { parseUnifiedPatch, computeInlineDiffRanges } = await import('../desktop/src/workbench.ts');
  const patch = [
    'diff --git a/src/a.ts b/src/a.ts',
    'index 1111111..2222222 100644',
    '--- a/src/a.ts',
    '+++ b/src/a.ts',
    '@@ -10,4 +10,5 @@ export function demo() {',
    ' const keep = true;',
    '-const tone = var(--ink);',
    '+const tone = var(--diff-add);',
    '+const extra = 2;',
    ' return tone;',
  ].join('\n');

  const parsed = parseUnifiedPatch(patch);
  assert.equal(parsed.hasHunks, true);
  assert.equal(parsed.lines.length, 5);
  assert.equal(parsed.lines[0].hunkHeader, '@@ -10,4 +10,5 @@ export function demo() {');
  assert.deepEqual(
    parsed.lines.map(l => [l.kind, l.oldLine, l.newLine, l.text]),
    [
      ['context', 10, 10, 'const keep = true;'],
      ['del', 11, undefined, 'const tone = var(--ink);'],
      ['add', undefined, 11, 'const tone = var(--diff-add);'],
      ['add', undefined, 12, 'const extra = 2;'],
      ['context', 12, 13, 'return tone;'],
    ],
  );
  assert.deepEqual(parsed.lines[1].emphasis, { from: 19, to: 22 });
  assert.deepEqual(parsed.lines[2].emphasis, { from: 19, to: 27 });
  assert.equal(parsed.oldDoc, 'const keep = true;\nconst tone = var(--ink);\nreturn tone;');
  assert.deepEqual(parsed.oldLineNumbers, [10, 11, 12]);
  assert.equal(parsed.newDoc, 'const keep = true;\nconst tone = var(--diff-add);\nconst extra = 2;\nreturn tone;');
  assert.deepEqual(parsed.newLineNumbers, [10, 11, 12, 13]);

  const noHunk = parseUnifiedPatch('diff --git a/a b/a\nold mode 100644\nnew mode 100755\n');
  assert.equal(noHunk.hasHunks, false);

  assert.deepEqual(computeInlineDiffRanges('same', 'same'), {});
  assert.deepEqual(computeInlineDiffRanges('completely different', 'zzzzz'), {});
});
