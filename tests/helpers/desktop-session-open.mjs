import { JSDOM } from 'jsdom';

export const appList = [
  ['finder', 'filesystem', 'Finder'], ['finder-open', 'filesystem', 'Finder'], ['finder-reveal', 'filesystem', 'Finder'],
  ['default', 'filesystem', '默认应用'], ['vscode', 'editor', 'VS Code'], ['zed', 'editor', 'Zed'], ['xcode', 'editor', 'Xcode'],
  ['iterm', 'terminal', 'iTerm2'], ['ghostty', 'terminal', 'Ghostty'], ['fork', 'git', 'Fork'],
].map(([id, category, label]) => ({
  id, category, label, openDirectory: true, openFile: (category === 'editor' || category === 'filesystem') && id !== 'finder-open',
  gotoLine: category === 'editor', gotoColumn: category === 'editor' && id !== 'xcode',
  nativeResume: id === 'iterm', copyOnly: id === 'ghostty', gitRootOnly: category === 'git',
}));

export async function until(check) {
  const end = Date.now() + 3000;
  while (!check()) {
    if (Date.now() > end) throw new Error('未等到：' + check);
    await new Promise(resolve => setTimeout(resolve, 5));
  }
}

export function installDom(t, width = 1440) {
  const dom = new JSDOM('<div id="app"></div>', { url: 'http://session-test.invalid/' });
  const { window } = dom;
  const root = window.document.querySelector('#app');
  const original = new Map(['window', 'document', 'FormData', 'AbortController', 'localStorage', 'HTMLElement', 'fetch']
    .map(key => [key, globalThis[key]]));
  for (const key of original.keys()) if (key !== 'fetch') globalThis[key] = window[key];
  Object.defineProperty(window, 'innerWidth', { value: width, configurable: true });
  const copied = [];
  Object.defineProperty(window.navigator, 'clipboard', { value: { writeText: async text => { copied.push(text); } } });
  const key = (key, extra = {}) => {
    const event = new window.KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...extra });
    window.document.activeElement.dispatchEvent(event);
    return event;
  };
  const mouse = (node, type, x, y) => {
    const event = new window.MouseEvent(type, { bubbles: true, cancelable: true, clientX: x, clientY: y, button: type === 'contextmenu' ? 2 : 0 });
    node.dispatchEvent(event);
    return event;
  };
  return { window, root, copied, key, mouse, find: selector => root.querySelector(selector), close() {
    dom.window.close();
    for (const [key, value] of original) globalThis[key] = value;
  } };
}

export async function mountSession(t, options = {}) {
  const h = installDom(t, options.width);
  const { root, find } = h;
  let app;
  t.after(async () => { app?.stop(); await Promise.resolve(); h.close(); });
  options.setup?.(h);
  const calls = [];
  const at = '2026-12-23T10:00:00.000Z';
  const files = [
    { path: 'src/a.ts', status: 'M', additions: 1, deletions: 1 },
    { path: 'src/old.ts', status: 'D', additions: 0, deletions: 1 },
    { path: 'icon.png', status: 'M', binary: true, additions: 0, deletions: 0 },
  ];
  const makeItem = id => ({
    workItem: { id, projectId: 'p', title: '服务预览 ' + id, template: 'session', status: 'running', createdAt: at, updatedAt: at },
    stage: { id: 's' + id, workItemId: id, stageKey: 'session', attempts: 1, agentId: 'codex', status: 'claimed', updatedAt: at },
    session: {
      stageId: 's' + id, attempt: 1, state: 'review', sessionId: 'thread-' + id, worktree: '/wt/' + id,
      workspace: { mode: 'worktree', isGitRepo: true, state: 'mounted' }, cwdRelativeToWorktree: 'apps/site',
      permissionMode: 'auto', approvals: [], pendingInputs: [], canAccept: true,
      changes: { files: 3, additions: 1, deletions: 2 },
      rounds: [{ number: 1, state: 'review', inputs: [{ seq: 1, text: '用户输入 http://localhost:9111', at, delivered: true }],
        steps: [], conclusion: '查看 `src/a.ts:12:3` 和 [另一个文件](src/b.ts#L5C2-L8)。' }],
    },
  });
  const item = makeItem('a');
  Object.assign(item.session, options.session);
  const projects = [{ id: 'p', name: 'Studio', workspaceDir: '/project', pathExists: true, isGitRepo: true }];
  const snapshot = {
    available: true, sessionStream: !!options.stream, projects, project: projects[0], items: [item, makeItem('b')],
    agents: [{ id: 'codex', engine: 'codex', name: 'Codex', capabilities: { terminalHandoff: options.capability ?? 'native-resume' } }],
    todayInterventions: { called: 0, proactive: 0, acceptance: 0, handoff: 0, escape: 0 },
  };
  const streams = new Map();
  globalThis.fetch = async (url, init = {}) => {
    const parsed = new URL(url);
    const path = parsed.pathname;
    if (path.endsWith('/events') || path.endsWith('/stream')) {
      return new Response(new ReadableStream({ start(controller) {
        streams.set(path.split('/').at(-2), controller);
        init.signal?.addEventListener('abort', () => { try { controller.close(); } catch {} }, { once: true });
      } }), { headers: { 'content-type': 'text/event-stream' } });
    }
    if (path.endsWith('/snapshot')) return Response.json({ seq: 0, workItems: [] });
    if (path.endsWith('/cockpit')) return Response.json(snapshot);
    if (path.endsWith('/files/tree')) return Response.json({
      root: '/wt/a', totalFiles: 2, changedCount: 1, entries: [
        { path: 'src/a.ts', name: 'a.ts', type: 'file', gitStatus: 'M' },
        { path: 'src/ a.ts:12:3', name: ' a.ts:12:3', type: 'file' },
      ],
    });
    if (path.endsWith('/files')) {
      const name = parsed.searchParams.get('path');
      calls.push([init.method ?? 'GET', name]);
      return Response.json(name === '.' ? { path: '.', kind: 'directory', entries: [] } :
        { path: name, kind: 'text', content: 'let x = 3;\n'.repeat(16), size: 176, etag: 'file-etag', writable: true });
    }
    if (path.endsWith('/diffs')) return Response.json({ rounds: [], current: {
      attempt: 1, round: 0, scope: 'total', base: 'base', head: 'head', files, selectedFile: parsed.searchParams.get('file') ?? files[0].path,
      patch: '@@ -40,2 +70,2 @@\n const a = 10;\n-const b = 9;\n+const b = 11;', ...options.diff,
    } });
    if (path.endsWith('/escape')) {
      calls.push(['escape', JSON.parse(init.body)]);
      item.stage.status = 'needs_attention';
      Object.assign(item.session, { state: 'elsewhere', resume: { available: true }, handoff: { at, mode: 'now', command: 'fallback' } });
      return Response.json({ accepted: true });
    }
    if (path.endsWith('/slash-catalog')) return Response.json({ engine: 'codex', skills: [], commands: [] });
    if (path.endsWith('/health')) return Response.json({ ok: true });
    throw new Error('Unexpected request: ' + path);
  };
  const record = name => async (...args) => { calls.push([name, ...args]); return 'opened'; };
  const opener = {
    canOpenPaths: true, url: record('url'), path: record('legacy'),
    listExternalApps: async () => { calls.push(['list']); return appList; },
    openWorktreeTarget: record('open'), openWorktreeInTerminal: record('terminal'),
    openProjectWithApp: record('project'), openProjectInTerminal: record('project-terminal'), ...options.opener,
  };
  const terminal = { available: true, open: record('legacy-resume'), openWithResult: async request => {
    calls.push(['resume', request]);
    return options.result ?? { status: 'nativeResume' };
  } };
  const host = { profile: { id: 'slot', hostId: 'host-1', baseUrl: 'http://127.0.0.1:7420', authKind: 'admin', ...options.profile }, connectionGeneration: 7 };
  const { CoreClient } = await import('../../desktop/src/api.ts');
  const { CockpitApp } = await import('../../desktop/src/ui/cockpit.ts');
  const { createStaticEditorHost } = await import('../../desktop/src/ui/file-editor-loader.ts');
  const editor = { create(container, opts) {
    const instance = createStaticEditorHost(container, opts);
    h.mount = opts;
    h.editor = options.caret ? { ...instance, getCaret: options.caret } : instance;
    return h.editor;
  } };
  app = new CockpitApp(new CoreClient(host.profile.baseUrl, 'component-test'), root, () => {}, undefined, snapshot, terminal,
    undefined, { pollIntervalMs: 60_000, reconcileIntervalMs: 60_000 }, opener, editor, host);
  await app.start();
  app.focusTask('a');
  await until(() => find('[data-cockpit-connection]')?.textContent === '核心已连接' && find('[data-session-head]'));
  const menu = () => find('[data-context-menu]:not([hidden])');
  return Object.assign(h, {
    app, item, snapshot, host, calls, streams, menu, files,
    action: id => menu()?.querySelector('[data-context-action="' + id + '"]'),
    context: el => h.mouse(typeof el === 'string' ? find(el) : el, 'contextmenu', 384, 196),
    send(stageId, event, data) {
      streams.get(stageId).enqueue(new TextEncoder().encode('event: ' + event + '\ndata: ' + JSON.stringify(data) + '\n\n'));
    },
  });
}
