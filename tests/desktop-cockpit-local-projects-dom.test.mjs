/**
 * LP-04：驾驶舱侧栏零表单添加本地项目、0 项目空态、紧凑项目行、同名消歧、拖拽排序与远端核心的路径输入弹层。
 * 设计见 docs/superpowers/specs/2026-11-30-cockpit-local-projects-design.md，切片见 docs/plans/2026-11-30-cockpit-local-projects-slices.md。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { disambiguateProjectNames, projectRowTooltip, reorderProjectIds, resolveNewSessionProject, summarizeProjectAdd } from '../desktop/src/cockpit.ts';

const at = '2026-11-30T00:00:00.000Z';
const project = (id, name, workspaceDir, extra = {}) => ({ id, name, workspaceDir, pathExists: true, isGitRepo: true, branches: ['main'], currentBranch: 'main', headSha: 'abcdef1234567', origin: 'cockpit', activeLocalCount: 0, worktreeCount: 0, legacyCleanupCount: 0, ...extra });
const session = (id, projectId, title) => ({
  workItem: { id, projectId, template: 'session', title, goal: title, status: 'running', workspaceMode: 'local', requestedAgents: { develop: 'claude' }, createdAt: at, updatedAt: at },
  stage: { id: `s-${id}`, workItemId: id, seq: 0, stageKey: 'session', capability: 'develop', agentId: 'claude', status: 'claimed', attempts: 1, updatedAt: at },
  session: { stageId: `s-${id}`, attempt: 1, state: 'review', worktree: `/repos/${projectId}`, workspace: { mode: 'local', isGitRepo: true }, permissionMode: 'auto', canAccept: true, approvals: [], pendingInputs: [], rounds: [] },
});
const agents = [{ id: 'claude', name: 'Claude', engine: 'claude-code', permissionMode: 'auto' }];
const counts = { called: 0, proactive: 0, acceptance: 0, handoff: 0, escape: 0 };

/** 起一个 jsdom 驾驶舱：fetch 由 routes 处理，事件流保持打开 */
async function mountCockpit(t, { baseUrl, snapshot, routes, opener }) {
  const dom = new JSDOM('<div id="app"></div>', { url: `${baseUrl}/` });
  const originals = new Map(['window', 'document', 'FormData', 'AbortController', 'fetch', 'localStorage', 'requestAnimationFrame'].map(key => [key, globalThis[key]]));
  Object.assign(globalThis, { window: dom.window, document: dom.window.document, FormData: dom.window.FormData, AbortController: dom.window.AbortController, localStorage: dom.window.localStorage, requestAnimationFrame: undefined });
  const requests = [];
  globalThis.fetch = async (url, options = {}) => {
    const parsed = new URL(url); const path = parsed.pathname; const method = options.method ?? 'GET';
    if (path === '/api/v1/events') return new Response(new ReadableStream({ start(controller) { options.signal?.addEventListener('abort', () => { try { controller.close(); } catch {} }, { once: true }); } }), { headers: { 'content-type': 'text/event-stream' } });
    if (path === '/api/v1/snapshot') return Response.json({ seq: 0, workItems: [] });
    if (path === '/api/v1/cockpit' && method === 'GET') return Response.json(snapshot);
    if (path === '/api/v1/cockpit/slash-catalog') return Response.json({ engine: 'claude-code', skills: [], commands: [], catalogVersion: 'v1' });
    const body = options.body ? JSON.parse(options.body) : undefined;
    requests.push({ method, path, body });
    const routed = await routes?.(method, path, body);
    if (routed) return routed;
    throw new Error(`Unexpected fetch: ${method} ${path}`);
  };
  const { CoreClient } = await import('../desktop/src/api.ts');
  const { CockpitApp } = await import('../desktop/src/ui/cockpit.ts');
  const factoryCalls = [];
  const app = new CockpitApp(new CoreClient(baseUrl, 'test-token'), document.querySelector('#app'), () => {}, (...args) => { factoryCalls.push(args); }, snapshot, undefined, undefined, { pollIntervalMs: 400, minRetryMs: 50, maxRetryMs: 100 }, opener);
  t.after(() => { app.stop(); dom.window.close(); for (const [key, value] of originals) globalThis[key] = value; });
  await app.start();
  const until = async (fn, ms = 3000) => { const end = Date.now() + ms; while (!fn()) { if (Date.now() > end) throw new Error('timed out'); await new Promise(r => setTimeout(r, 10)); } };
  return { dom, app, requests, factoryCalls, until };
}

const stubOpener = (overrides = {}) => ({
  canOpenPaths: true,
  url: async () => {},
  path: async () => 'opened',
  pickFolders: async () => [],
  ...overrides,
});
const groupIds = () => [...document.querySelectorAll('[data-cockpit-nav] [data-project-group]')].map(group => group.dataset.projectGroup);

test('local project helpers: disambiguation, reorder, tooltip, add summary and 0 projects', () => {
  const work = project('web-1', 'web', '/Users/a/work/web');
  const personal = project('web-2', 'web', '/Users/a/personal/web');
  const api = project('api', 'api', '/Users/a/work/api');
  const labels = disambiguateProjectNames([work, personal, api]);
  assert.equal(labels.get('web-1'), 'web · work');
  assert.equal(labels.get('web-2'), 'web · personal');
  assert.equal(labels.get('api'), 'api', 'names that do not collide stay as they are');
  // 第一层父目录相同就再往上一层；大小写不同也算撞名
  const deep = disambiguateProjectNames([project('a', 'App', '/x/one/src/app'), project('b', 'app', '/x/two/src/app')]);
  assert.deepEqual([deep.get('a'), deep.get('b')], ['App · one/src', 'app · two/src']);
  // 自定义别名不撞名时不附加父目录
  assert.equal(disambiguateProjectNames([{ ...personal, name: '个人站点', customName: true }, work]).get('web-2'), '个人站点');
  // 没有路径（旧核心）时退回项目 id
  assert.deepEqual([...disambiguateProjectNames([{ id: 'p1', name: 'x' }, { id: 'p2', name: 'x' }]).values()], ['x · p1', 'x · p2']);

  assert.deepEqual(reorderProjectIds(['a', 'b', 'c'], 'c', 'a', 'before'), ['c', 'a', 'b']);
  assert.deepEqual(reorderProjectIds(['a', 'b', 'c'], 'a', 'c', 'after'), ['b', 'c', 'a']);
  assert.deepEqual(reorderProjectIds(['a', 'b', 'c'], 'a', 'b', 'before'), ['a', 'b', 'c'], 'no-op moves keep the order');
  assert.deepEqual(reorderProjectIds(['a', 'b'], 'x', 'a', 'before'), ['a', 'b']);

  const tip = projectRowTooltip({ ...work, remoteLabel: 'github.com/acme/web' }, 'web · work');
  assert.match(tip, /web · work/); assert.match(tip, /\/Users\/a\/work\/web/); assert.match(tip, /分支 main · github\.com\/acme\/web/);
  assert.match(projectRowTooltip({ ...api, isGitRepo: false }), /非 Git 目录/);
  assert.match(projectRowTooltip({ ...api, pathExists: false }), /目录不存在/);

  const added = summarizeProjectAdd([
    { path: '/Users/a/work/web', status: 'added', project: work },
    { path: '/Users/a/personal/web', status: 'restored', project: personal },
    { path: '/tmp/nope', status: 'rejected', error: '目录不存在' },
  ]);
  assert.equal(added.focusProjectId, 'web-1');
  assert.equal(added.notice.tone, 'error');
  assert.match(added.notice.text, /已添加 2 个项目/); assert.match(added.notice.text, /已恢复 web 的历史会话/); assert.match(added.notice.text, /没有添加 nope（目录不存在）/);
  const existing = summarizeProjectAdd([{ path: '/Users/a/work/api', status: 'existing', project: api }]);
  assert.deepEqual([existing.focusProjectId, existing.existingProjectId, existing.notice.text], [undefined, 'api', 'api 已在列表中']);
  assert.deepEqual(summarizeProjectAdd([{ path: '/a', status: 'added', project: api }]), { focusProjectId: 'api' }, 'a single add needs no notice');

  assert.equal(resolveNewSessionProject({ projects: [] }), undefined, '0 projects resolve to no project without throwing');
});

test('cockpit DOM: 0 projects shows the empty state, ⇧⌘O and + open the native picker and add folders on top', async t => {
  const snapshot = { available: true, projects: [], agents, todayInterventions: counts, items: [] };
  const picks = [];
  const pickQueue = [['/Users/a/work/web', '/Users/a/code/api'], []];
  const opener = stubOpener({ pickFolders: async options => { picks.push(options); return pickQueue.shift() ?? []; } });
  const routes = async (method, path, body) => {
    if (method === 'POST' && path === '/api/v1/cockpit/projects') {
      const fresh = body.paths.map(dir => project(dir.split('/').at(-1), dir.split('/').at(-1), dir, dir.endsWith('api') ? { isGitRepo: false, branches: [] } : { remoteLabel: 'github.com/acme/web' }));
      snapshot.projects = [...fresh, ...snapshot.projects];
      return Response.json({ results: fresh.map(p => ({ path: p.workspaceDir, status: 'added', project: p })), projects: snapshot.projects });
    }
    return undefined;
  };
  const { requests, until } = await mountCockpit(t, { baseUrl: 'http://127.0.0.1:17421', snapshot, routes, opener });
  await until(() => document.querySelector('[data-projects-empty] [data-add-project]') && !document.querySelector('[data-projects-empty] [data-add-project]').disabled);

  // 空态：侧栏与主区都只给「选择本地文件夹」，没有可发送的输入框
  assert.equal(groupIds().length, 0, 'no fake default project group');
  assert.ok(document.querySelector('[data-new-no-projects] [data-add-project]'));
  assert.equal(document.querySelector('[data-session-new]'), null, 'no composer until a project exists');
  assert.equal(document.querySelector('[data-manage-projects]'), null);

  // ⇧⌘O → 原生多选 → 两个文件夹一次加入
  document.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'O', metaKey: true, shiftKey: true, bubbles: true, cancelable: true }));
  await until(() => requests.some(request => request.path === '/api/v1/cockpit/projects'));
  assert.deepEqual(picks[0], { multiple: true });
  assert.deepEqual(requests.find(request => request.path === '/api/v1/cockpit/projects').body, { paths: ['/Users/a/work/web', '/Users/a/code/api'] });
  await until(() => groupIds().length === 2 && document.querySelector('[data-session-new]'));
  assert.deepEqual(groupIds(), ['web', 'api'], 'new projects appear on top in the returned order');
  // 新建页切到第一个新项目并按它的 Git 状态联动
  assert.match(document.querySelector('[data-project-pick-toggle]').textContent, /web/);
  assert.equal(localStorage.getItem('yanshi.cockpit.newSessionProject.v1'), JSON.stringify('web'));
  // 空项目只占一行：没有「没有进行中的会话」占位
  for (const group of document.querySelectorAll('[data-project-group]')) {
    assert.equal(group.querySelector('.cockpit-project-sessions'), null);
    assert.ok(group.classList.contains('is-empty'));
  }
  assert.doesNotMatch(document.querySelector('.cockpit-nav-active').textContent, /没有进行中的会话/);
  // 悬停提示：完整路径 + 分支 / remote，非 Git 目录写明
  const webRow = document.querySelector('[data-project-group="web"] summary');
  assert.match(webRow.title, /\/Users\/a\/work\/web/); assert.match(webRow.title, /github\.com\/acme\/web/);
  assert.match(document.querySelector('[data-project-group="api"] summary').title, /非 Git 目录/);

  // 「+」也打开选择器；取消（空数组）不发请求
  const before = requests.length;
  document.querySelector('.cockpit-projects-label [data-add-project]').click();
  await until(() => picks.length === 2);
  await new Promise(r => setTimeout(r, 30));
  assert.equal(requests.length, before, 'cancelling the picker adds nothing');

  // 输入法组字中的 ⇧⌘O 不触发
  document.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'o', metaKey: true, shiftKey: true, isComposing: true, bubbles: true, cancelable: true }));
  await new Promise(r => setTimeout(r, 30));
  assert.equal(picks.length, 2);
});

test('cockpit DOM: same-name folders are disambiguated, missing folders are marked, drag and keyboard reorder persist', async t => {
  const snapshot = {
    available: true, defaultProjectId: 'web-1',
    projects: [
      project('web-1', 'web', '/Users/a/work/web'),
      project('web-2', 'web', '/Users/a/personal/web'),
      project('api', 'api', '/Users/a/work/api'),
      project('gone', 'gone', '/Users/a/old/gone', { pathExists: false, isGitRepo: false, branches: [] }),
    ],
    agents, todayInterventions: counts, items: [session('w1', 'api', 'API 会话')],
  };
  let failOrder = false;
  const routes = async (method, path, body) => {
    if (method === 'PUT' && path === '/api/v1/cockpit/projects/order') {
      if (failOrder) return Response.json({ error: '数据库忙' }, { status: 500 });
      const byId = new Map(snapshot.projects.map(p => [p.id, p]));
      snapshot.projects = body.projectIds.map(id => byId.get(id));
      return Response.json({ projects: snapshot.projects });
    }
    return undefined;
  };
  const { dom, requests, until } = await mountCockpit(t, { baseUrl: 'http://127.0.0.1:17421', snapshot, routes, opener: stubOpener() });
  await until(() => document.querySelector('[data-project-drag="api"]'));

  const name = id => document.querySelector(`[data-project-group="${id}"] .cockpit-project-name`).textContent;
  assert.deepEqual(['web-1', 'web-2', 'api'].map(name), ['web · work', 'web · personal', 'api']);
  // 只有会话的项目才有会话列表
  assert.ok(document.querySelector('[data-project-group="api"] .cockpit-project-sessions [data-session="w1"]'));
  assert.equal(document.querySelector('[data-project-group="web-1"] .cockpit-project-sessions'), null);
  // 目录不存在：警示、没有「在此新建」
  const gone = document.querySelector('[data-project-group="gone"]');
  assert.ok(gone.querySelector('summary').classList.contains('is-missing'));
  assert.match(gone.querySelector('.cockpit-project-missing').textContent, /目录不存在/);
  assert.equal(gone.querySelector('[data-project-new]'), null);
  assert.ok(gone.querySelector('[data-project-menu-toggle]'), 'the ⋯ menu stays for relocation and removal');

  // 拖拽：把 api 拖到 web-1 上半部 → 插在最前
  const apiRow = document.querySelector('[data-project-drag="api"]');
  apiRow.dispatchEvent(new dom.window.Event('dragstart', { bubbles: true }));
  assert.ok(document.querySelector('[data-project-group="api"]').classList.contains('is-dragging'));
  const target = document.querySelector('[data-project-group="web-1"] summary');
  target.dispatchEvent(new dom.window.MouseEvent('dragover', { bubbles: true, cancelable: true, clientY: -1 }));
  assert.ok(document.querySelector('[data-project-group="web-1"]').classList.contains('is-drop-before'), 'an insert line marks the drop spot');
  target.dispatchEvent(new dom.window.Event('drop', { bubbles: true, cancelable: true }));
  await until(() => groupIds()[0] === 'api');
  await until(() => requests.some(request => request.method === 'PUT'));
  assert.deepEqual(requests.find(request => request.method === 'PUT').body, { projectIds: ['api', 'web-1', 'web-2', 'gone'] });
  assert.equal(document.querySelector('.is-drop-before, .is-drop-after, .is-dragging'), null, 'drag decorations are cleared');
  // 轮询后仍保持新顺序
  await new Promise(r => setTimeout(r, 500));
  assert.deepEqual(groupIds(), ['api', 'web-1', 'web-2', 'gone']);

  // 键盘重排失败：回滚并提示
  failOrder = true;
  const web2 = document.querySelector('[data-project-drag="web-2"]');
  web2.focus();
  web2.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'ArrowUp', altKey: true, shiftKey: true, bubbles: true, cancelable: true }));
  await until(() => document.querySelector('[data-project-notice]'));
  assert.match(document.querySelector('[data-project-notice]').textContent, /没有保存项目顺序：数据库忙/);
  assert.deepEqual(groupIds(), ['api', 'web-1', 'web-2', 'gone'], 'the optimistic order is rolled back');

  // 折叠状态按核心地址记住
  const apiGroup = document.querySelector('[data-project-group="api"]');
  apiGroup.open = false;
  apiGroup.dispatchEvent(new dom.window.Event('toggle'));
  assert.deepEqual(JSON.parse(localStorage.getItem('yanshi.cockpit.collapsedProjects.v1')), { 'http://127.0.0.1:17421': ['api'] });

  // 新建页选中失联项目：说明原因并停用发送
  document.querySelector('[data-project-pick-toggle]').click();
  assert.match(document.querySelector('[data-project-pick="gone"]').textContent, /目录不存在/);
  assert.ok(document.querySelector('[data-project-popover] [data-add-project]'), 'the picker offers 添加本地项目…');
  document.querySelector('[data-project-pick="gone"]').click();
  await until(() => !document.querySelector('[data-new-agent-empty]').hidden);
  assert.match(document.querySelector('[data-new-agent-empty]').textContent, /目录不存在/);
  assert.equal(document.querySelector('[data-session-new] button[type="submit"]').disabled, true);
});

test('cockpit DOM: a remote core gets the path dialog with a live preview instead of the native picker', async t => {
  const snapshot = { available: true, defaultProjectId: 'p', projects: [project('p', 'p', '/srv/p')], agents, todayInterventions: counts, items: [] };
  const picks = [];
  const routes = async (method, path, body) => {
    if (method === 'POST' && path === '/api/v1/cockpit/projects/inspect') {
      if (body.path === '/srv/nope') return Response.json({ exists: false, isDirectory: false, alreadyAdded: false, existingProjectId: null, hiddenProjectId: null, rejectedReason: '目录不存在' });
      if (body.path === '/srv/p') return Response.json({ resolvedPath: '/srv/p', exists: true, isDirectory: true, suggestedName: 'p', alreadyAdded: true, existingProjectId: 'p', hiddenProjectId: null, rejectedReason: null, git: { isGitRepo: true, currentBranch: 'main' } });
      return Response.json({ resolvedPath: '/srv/shop', exists: true, isDirectory: true, suggestedName: 'shop', alreadyAdded: false, existingProjectId: null, hiddenProjectId: 'shop', rejectedReason: null, git: { isGitRepo: true, currentBranch: 'dev', remoteLabel: 'gitlab.com/acme/shop' } });
    }
    if (method === 'POST' && path === '/api/v1/cockpit/projects') {
      const shop = project('shop', 'shop', '/srv/shop', { currentBranch: 'dev' });
      snapshot.projects = [shop, ...snapshot.projects];
      return Response.json({ results: [{ path: body.paths[0], status: 'restored', project: shop }], projects: snapshot.projects });
    }
    return undefined;
  };
  const { dom, requests, until } = await mountCockpit(t, { baseUrl: 'http://core.remote.invalid', snapshot, routes, opener: stubOpener({ pickFolders: async () => { picks.push(1); return []; } }) });
  await until(() => document.querySelector('.cockpit-projects-label [data-add-project]') && !document.querySelector('.cockpit-projects-label [data-add-project]').disabled);

  document.querySelector('.cockpit-projects-label [data-add-project]').click();
  await until(() => document.querySelector('[data-project-add-form]'));
  assert.equal(picks.length, 0, 'a remote core never opens the local folder picker');
  assert.match(document.querySelector('[data-project-add-form]').textContent, /核心所在机器上的文件夹路径/);
  const input = document.querySelector('[data-project-path-input]');
  const submit = document.querySelector('[data-project-path-submit]');
  const type = value => { input.value = value; input.dispatchEvent(new dom.window.Event('input', { bubbles: true })); };

  type('/srv/nope');
  await until(() => !document.querySelector('[data-project-path-error]').hidden);
  assert.match(document.querySelector('[data-project-path-error]').textContent, /目录不存在/);
  assert.equal(submit.disabled, true);

  type('/srv/p');
  await until(() => submit.textContent === '定位到该项目');
  assert.match(document.querySelector('[data-project-path-preview]').textContent, /已在列表中/);

  type('/srv/shop');
  await until(() => /gitlab\.com\/acme\/shop/.test(document.querySelector('[data-project-path-preview]').textContent));
  assert.match(document.querySelector('[data-project-path-preview]').textContent, /shop/);
  assert.match(document.querySelector('[data-project-path-preview]').textContent, /分支 dev/);
  assert.match(document.querySelector('[data-project-path-preview]').textContent, /恢复历史会话/);
  assert.equal(submit.disabled, false);
  assert.equal(document.querySelector('[data-project-path-input]'), input, 'the input is never rebuilt while typing');
  // 每次停顿后各预检一次（防抖），由核心检查它那台机器上的路径
  assert.deepEqual(requests.filter(request => request.path.endsWith('/inspect')).map(request => request.body.path), ['/srv/nope', '/srv/p', '/srv/shop']);

  document.querySelector('[data-project-add-form]').dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
  await until(() => groupIds()[0] === 'shop');
  assert.deepEqual(requests.find(request => request.path === '/api/v1/cockpit/projects').body, { paths: ['/srv/shop'] });
  await until(() => !document.querySelector('[data-project-add-form]'));
  assert.match(document.querySelector('[data-project-pick-toggle]').textContent, /shop/, 'the restored project becomes the new-session target');
  assert.match(document.querySelector('[data-project-notice]').textContent, /已恢复 shop 的历史会话/);
});

// ── LP-05：自闭环 ⋯ 菜单、轻量项目设置、重新定位、安全移除与工厂展示 ──

const openMenu = async (until, id) => {
  document.querySelector(`[data-project-menu-toggle="${id}"]`).click();
  await until(() => !document.querySelector('[data-project-menu]').hidden);
  return [...document.querySelectorAll('[data-project-menu] [data-project-menu-action]')];
};
const menuAction = action => document.querySelector(`[data-project-menu] [data-project-menu-action="${action}"]`);

test('cockpit DOM: the ⋯ menu opens Finder / Terminal, renames, edits worktree hooks and relocates a missing folder', async t => {
  const snapshot = {
    available: true, defaultProjectId: 'web',
    projects: [
      project('web', 'web', '/Users/a/work/web', { remoteLabel: 'github.com/acme/web', gitRoot: '/Users/a/work', relativeSubdir: 'web', worktree: { cleanupCommand: './stop.sh' } }),
      project('gone', 'gone', '/Users/a/old/gone', { pathExists: false, isGitRepo: false, branches: [] }),
    ],
    agents, todayInterventions: counts, items: [],
  };
  const opened = []; const picks = [];
  const opener = stubOpener({
    openProjectInFinder: async dir => { opened.push(['finder', dir]); },
    openProjectInTerminal: async dir => { opened.push(['terminal', dir]); throw new Error('终端没有授权'); },
    pickFolders: async options => { picks.push(options); return ['/Users/a/new/gone']; },
  });
  const routes = async (method, path, body) => {
    const match = /^\/api\/v1\/cockpit\/projects\/([^/]+)$/.exec(path);
    if (method === 'PATCH' && match) {
      const id = decodeURIComponent(match[1]);
      if (body.name === '冲突') return Response.json({ error: '名称不合法' }, { status: 400 });
      snapshot.projects = snapshot.projects.map(p => {
        if (p.id !== id) return p;
        const next = { ...p };
        if (body.name !== undefined) { next.name = body.name ?? p.workspaceDir.split('/').at(-1); next.customName = body.name !== null; }
        if (body.workspaceDir) Object.assign(next, { workspaceDir: body.workspaceDir, pathExists: true });
        if (body.worktree) next.worktree = { ...(body.worktree.setupCommand ? { setupCommand: body.worktree.setupCommand } : {}), ...(body.worktree.cleanupCommand ? { cleanupCommand: body.worktree.cleanupCommand } : {}) };
        return next;
      });
      return Response.json({ project: snapshot.projects.find(p => p.id === id), projects: snapshot.projects });
    }
    return undefined;
  };
  const { dom, requests, until } = await mountCockpit(t, { baseUrl: 'http://localhost:17421', snapshot, routes, opener });
  await until(() => document.querySelector('[data-project-menu-toggle="web"]') && document.querySelector('[data-project-drag]'));

  // 菜单顺序：新建、重新定位、Finder、终端、重命名、设置、清理、移除（分割线后）
  const actions = (await openMenu(until, 'web')).map(button => button.dataset.projectMenuAction);
  assert.deepEqual(actions, ['new-session', 'relocate', 'reveal', 'terminal', 'rename', 'settings', 'cleanup-worktrees', 'remove']);
  assert.ok(document.querySelector('[data-project-menu] [role="separator"] + [data-project-menu-action="remove"]'));
  menuAction('reveal').click();
  await until(() => opened.length === 1);
  assert.deepEqual(opened[0], ['finder', '/Users/a/work/web']);
  await openMenu(until, 'web');
  menuAction('terminal').click();
  await until(() => document.querySelector('[data-project-notice]'));
  assert.deepEqual(opened[1], ['terminal', '/Users/a/work/web']);
  assert.match(document.querySelector('[data-project-notice]').textContent, /没有在终端中打开：终端没有授权/);

  // 重命名：失败写在弹窗里；成功热更新侧栏；留空恢复文件夹名
  await openMenu(until, 'web');
  menuAction('rename').click();
  await until(() => document.querySelector('[data-project-rename-form]'));
  const renameInput = document.querySelector('[data-project-rename-input]');
  assert.equal(renameInput.placeholder, 'web');
  const rename = async value => {
    const input = document.querySelector('[data-project-rename-input]');
    input.value = value; input.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
    document.querySelector('[data-project-rename-form]').dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
  };
  await rename('冲突');
  await until(() => !document.querySelector('[data-project-rename-error]')?.hidden);
  assert.match(document.querySelector('[data-project-rename-error]').textContent, /名称不合法/);
  await rename('  前端  ');
  await until(() => !document.querySelector('[data-project-rename-form]'));
  assert.deepEqual(requests.filter(r => r.method === 'PATCH').map(r => r.body).slice(-1), [{ name: '前端' }]);
  assert.equal(document.querySelector('[data-project-group="web"] .cockpit-project-name').textContent, '前端');
  await openMenu(until, 'web');
  menuAction('rename').click();
  await until(() => document.querySelector('[data-project-rename-input]')?.value === '前端');
  await rename('');
  await until(() => !document.querySelector('[data-project-rename-form]'));
  assert.deepEqual(requests.filter(r => r.method === 'PATCH').at(-1).body, { name: null });
  await until(() => document.querySelector('[data-project-group="web"] .cockpit-project-name').textContent === 'web');

  // 项目设置：只读事实 + 热保存两个钩子（留空的发 null）
  await openMenu(until, 'web');
  menuAction('settings').click();
  await until(() => document.querySelector('[data-project-settings-form]'));
  const facts = document.querySelector('[data-project-facts]').textContent;
  for (const fact of ['/Users/a/work/web', '仓库根目录', '/Users/a/work', '仓库子目录', 'main', 'github.com/acme/web', '在驾驶舱添加']) assert.ok(facts.includes(fact), fact);
  assert.equal(document.querySelector('[data-project-cleanup-input]').value, './stop.sh');
  const setup = document.querySelector('[data-project-setup-input]');
  setup.value = 'pnpm install'; setup.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
  const cleanup = document.querySelector('[data-project-cleanup-input]');
  cleanup.value = '   '; cleanup.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
  document.querySelector('[data-project-settings-form]').dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
  await until(() => !document.querySelector('[data-project-settings-form]'));
  assert.deepEqual(requests.filter(r => r.method === 'PATCH').at(-1).body, { worktree: { setupCommand: 'pnpm install', cleanupCommand: null } });
  assert.match(document.querySelector('[data-project-notice]').textContent, /已保存「web」的项目设置/);

  // 失联目录：「重新定位文件夹…」置顶，新建 / Finder / 终端停用；原生单选后热更新、原 id 不变
  const goneActions = (await openMenu(until, 'gone')).map(button => button.dataset.projectMenuAction);
  assert.equal(goneActions[0], 'relocate');
  for (const action of ['new-session', 'reveal', 'terminal']) assert.equal(menuAction(action).disabled, true, action);
  menuAction('relocate').click();
  await until(() => requests.some(r => r.method === 'PATCH' && r.path.endsWith('/gone')));
  assert.deepEqual(picks.at(-1), { multiple: false });
  assert.deepEqual(requests.find(r => r.path.endsWith('/gone')).body, { workspaceDir: '/Users/a/new/gone' });
  await until(() => !document.querySelector('[data-project-group="gone"] summary').classList.contains('is-missing'));
  assert.ok(document.querySelector('[data-project-group="gone"] [data-project-new]'), 'creating sessions works again');
  assert.match(document.querySelector('[data-project-notice]').textContent, /已指向 \/Users\/a\/new\/gone，原有会话保留/);
});

test('cockpit DOM: removing a project is blocked by live sessions, asks about unmerged worktrees, and is plain when clean', async t => {
  const snapshot = {
    available: true, defaultProjectId: 'busy',
    projects: [project('busy', 'busy', '/w/busy'), project('dirty', 'dirty', '/w/dirty'), project('clean', 'clean', '/w/clean')],
    agents, todayInterventions: counts, items: [session('live1', 'busy', '还在跑的会话')],
  };
  const routes = async (method, path, body) => {
    const match = /^\/api\/v1\/cockpit\/projects\/([^/]+)\/remove$/.exec(path);
    if (method !== 'POST' || !match) return undefined;
    const id = match[1];
    if (id === 'busy') return Response.json({ removed: false, projectId: id, blocked: true, reason: 'active_sessions', activeSessions: [{ workItemId: 'live1', title: '还在跑的会话', status: 'running' }] });
    if (id === 'dirty' && !body.worktreeAction) return Response.json({ removed: false, projectId: id, requiresConfirmation: true, dirtyWorktrees: [{ workItemId: 'd1', title: '改了一半', worktree: '/wt/d1', changeKind: 'dirty', dirtyFiles: 3, unmergedCommits: 1, externalProcess: false }] });
    if (body.dryRun) return Response.json({ removed: false, projectId: id, blocked: false, requiresConfirmation: false, activeSessions: [], dirtyWorktrees: [] });
    snapshot.projects = snapshot.projects.filter(p => p.id !== id);
    return Response.json({ removed: true, projectId: id, ...(body.worktreeAction === 'unload' ? { unloadedWorktrees: 1 } : {}), projects: snapshot.projects });
  };
  const { dom, requests, until } = await mountCockpit(t, { baseUrl: 'http://127.0.0.1:17421', snapshot, routes, opener: stubOpener() });
  await until(() => document.querySelector('[data-project-menu-toggle="busy"]') && document.querySelector('[data-project-drag]'));
  const removeReqs = id => requests.filter(r => r.path === `/api/v1/cockpit/projects/${id}/remove`).map(r => r.body);

  // 有运行中的会话：只列出、不给移除按钮，点会话直接打开它
  await openMenu(until, 'busy');
  menuAction('remove').click();
  await until(() => document.querySelector('[data-project-remove-sessions]'));
  assert.deepEqual(removeReqs('busy'), [{ dryRun: true }]);
  assert.match(document.querySelector('[data-project-remove-sessions]').textContent, /还在跑的会话.*运行中/s);
  assert.equal(document.querySelector('[data-project-remove-confirm]'), null);
  document.querySelector('[data-project-remove-open="live1"]').click();
  await until(() => document.querySelector('[data-session="live1"].is-selected'));
  assert.equal(document.querySelector('[data-project-remove-dialog]'), null);

  // 有未合入改动：二选一（默认推荐冻结释放），选「保留」后按所选发出
  await openMenu(until, 'dirty');
  menuAction('remove').click();
  await until(() => document.querySelector('[data-project-remove-dirty]'));
  assert.match(document.querySelector('[data-project-remove-dirty]').textContent, /改了一半.*3 个未提交改动、1 个未合并提交/s);
  assert.equal(document.querySelector('[data-project-remove-choice][value="unload"]').checked, true);
  const keep = document.querySelector('[data-project-remove-choice][value="keep"]');
  keep.checked = true; keep.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
  document.querySelector('[data-project-remove-confirm]').click();
  await until(() => !document.querySelector('[data-project-group="dirty"]'));
  assert.deepEqual(removeReqs('dirty'), [{ dryRun: true }, { worktreeAction: 'keep' }]);
  assert.match(document.querySelector('[data-project-notice]').textContent, /已从列表移除「dirty」。磁盘上的文件没动/);

  // 没有风险：简洁确认后软移除
  await openMenu(until, 'clean');
  menuAction('remove').click();
  await until(() => document.querySelector('[data-project-remove-confirm]'));
  assert.match(document.querySelector('[data-project-remove-dialog]').textContent, /不会删除磁盘上的任何文件/);
  document.querySelector('[data-project-remove-confirm]').click();
  await until(() => !document.querySelector('[data-project-group="clean"]'));
  assert.deepEqual(removeReqs('clean'), [{ dryRun: true }, {}]);
  assert.deepEqual(groupIds(), ['busy']);
});

test('cockpit DOM: on a remote core the menu hides Finder / Terminal and relocation uses the path dialog', async t => {
  const snapshot = { available: true, defaultProjectId: 'p', projects: [project('p', 'p', '/srv/p', { pathExists: false })], agents, todayInterventions: counts, items: [] };
  const routes = async (method, path, body) => {
    if (method === 'POST' && path.endsWith('/inspect')) return Response.json({ resolvedPath: body.path, exists: true, isDirectory: true, suggestedName: 'p2', alreadyAdded: false, existingProjectId: null, hiddenProjectId: null, rejectedReason: null, git: { isGitRepo: false } });
    if (method === 'PATCH' && path === '/api/v1/cockpit/projects/p') {
      snapshot.projects = [{ ...snapshot.projects[0], workspaceDir: body.workspaceDir, pathExists: true }];
      return Response.json({ project: snapshot.projects[0], projects: snapshot.projects });
    }
    return undefined;
  };
  const opener = stubOpener({ openProjectInFinder: async () => {}, openProjectInTerminal: async () => {}, pickFolders: async () => { throw new Error('should not pick'); } });
  const { dom, requests, until } = await mountCockpit(t, { baseUrl: 'http://core.remote.invalid', snapshot, routes, opener });
  await until(() => document.querySelector('[data-project-menu-toggle="p"]') && !document.querySelector('.cockpit-projects-label [data-add-project]').disabled);
  const actions = (await openMenu(until, 'p')).map(button => button.dataset.projectMenuAction);
  assert.ok(!actions.includes('reveal') && !actions.includes('terminal'), 'the core folder is not on this Mac');
  menuAction('relocate').click();
  await until(() => document.querySelector('[data-project-add-form]'));
  assert.match(document.querySelector('[data-project-add-form] h2').textContent, /重新定位文件夹/);
  const input = document.querySelector('[data-project-path-input]');
  input.value = '/srv/p2'; input.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
  await until(() => document.querySelector('[data-project-path-submit]').textContent === '重新定位' && /p2/.test(document.querySelector('[data-project-path-preview]').textContent));
  document.querySelector('[data-project-add-form]').dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
  await until(() => !document.querySelector('[data-project-add-form]'));
  assert.deepEqual(requests.find(r => r.method === 'PATCH').body, { workspaceDir: '/srv/p2' });
  assert.equal(requests.some(r => r.path === '/api/v1/cockpit/projects'), false, 'relocation never adds a new project');
});

test('factory settings: local cockpit projects read 本机项目 instead of 尚未配置仓库', async () => {
  const { projectSummary } = await import('../desktop/src/ui/setup.ts');
  assert.equal(projectSummary({ id: 'web', name: 'web', workspaceDir: '/Users/a/web', origin: 'cockpit', detectedRemote: 'github.com/acme/web', issuesEnabled: false, repository: null }), '本机项目 · github.com/acme/web');
  assert.equal(projectSummary({ id: 'docs', name: 'docs', workspaceDir: '/Users/a/docs', origin: 'cockpit', issuesEnabled: false, repository: null }), '本机项目 · /Users/a/docs');
  assert.equal(projectSummary({ id: 'n', name: 'n', workspaceDir: '', issuesEnabled: false, repository: null }), '尚未配置仓库');
  assert.equal(projectSummary({ id: 'g', name: 'g', workspaceDir: '/x', issuesEnabled: false, repository: { owner: 'a', repo: 'b', baseBranch: 'main' } }), 'a/b', 'a configured repository still wins');
});
