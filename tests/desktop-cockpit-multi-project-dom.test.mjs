import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { agentsForProject, cockpitProjects, groupActiveSessionsByProject, resolveNewSessionProject } from '../desktop/src/cockpit.ts';

const at = '2026-11-30T00:00:00.000Z';
const project = (id, name, extra = {}) => ({ id, name, isGitRepo: true, branches: ['main'], currentBranch: 'main', headSha: 'abcdef1234567', activeLocalCount: 0, worktreeCount: 0, legacyCleanupCount: 0, ...extra });
const session = (id, projectId, title) => ({
  workItem: { id, projectId, template: 'session', title, goal: title, status: 'running', workspaceMode: 'local', requestedAgents: { develop: 'claude' }, createdAt: at, updatedAt: at },
  stage: { id: `s-${id}`, workItemId: id, seq: 0, stageKey: 'session', capability: 'develop', agentId: 'claude', status: 'claimed', attempts: 1, updatedAt: at },
  session: { stageId: `s-${id}`, attempt: 1, state: 'review', worktree: `/repos/${projectId}`, workspace: { mode: 'local', isGitRepo: true }, permissionMode: 'auto', canAccept: true, approvals: [], pendingInputs: [], rounds: [] },
});

/** 有一轮已完成对话的会话（「转到独立 Worktree」要在首轮之后才可用） */
const withRound = item => ({ ...item, session: { ...item.session, rounds: [{ number: 1, inputs: [{ seq: 1, text: '讨论方案', at, delivered: true }], steps: [], state: 'review', conclusion: '方案已定' }] } });

test('multi-project helpers: project list, agent filter, new-session project and sidebar groups', () => {
  const p = project('p', 'P 项目'); const q = project('q', 'Q 项目');
  assert.deepEqual(cockpitProjects({ project: p, projects: [p, q] }).map(item => item.id), ['p', 'q']);
  assert.deepEqual(cockpitProjects({ project: p }).map(item => item.id), ['p'], 'older cores only send project');
  assert.deepEqual(cockpitProjects(undefined), []);

  const agents = [{ id: 'both', projectIds: ['p', 'q'] }, { id: 'only-q', projectIds: ['q'] }, { id: 'legacy' }];
  assert.deepEqual(agentsForProject(agents, 'p').map(agent => agent.id), ['both', 'legacy'], 'agents without projectIds fit every project');
  assert.deepEqual(agentsForProject(agents, 'q').map(agent => agent.id), ['both', 'only-q', 'legacy']);

  const snapshot = { project: p, defaultProjectId: 'p', projects: [p, q] };
  assert.equal(resolveNewSessionProject(snapshot, 'q').id, 'q');
  assert.equal(resolveNewSessionProject(snapshot, 'gone').id, 'p', 'a project no longer listed falls back to the default');
  assert.equal(resolveNewSessionProject(snapshot).id, 'p');

  const groups = groupActiveSessionsByProject([session('a', 'q', 'Q 会话'), session('b', 'x', '配置里没有的项目')], [p, q]);
  assert.deepEqual(groups.map(group => [group.id, group.name, group.items.map(item => item.workItem.id)]), [['p', 'P 项目', []], ['q', 'Q 项目', ['a']], ['x', 'x', ['b']]],
    'every cockpit project gets a group in order, even without sessions');
});

test('cockpit DOM: new sessions go to the picked project with an agent that fits it', async t => {
  const dom = new JSDOM('<div id="app"></div>', { url: 'http://cockpit-multi.invalid/' });
  const originals = new Map(['window', 'document', 'FormData', 'AbortController', 'fetch', 'localStorage'].map(key => [key, globalThis[key]]));
  Object.assign(globalThis, { window: dom.window, document: dom.window.document, FormData: dom.window.FormData, AbortController: dom.window.AbortController, localStorage: dom.window.localStorage });
  const snapshot = {
    available: true,
    project: project('p', 'P 项目', { legacyCleanupCount: 0 }),
    defaultProjectId: 'p',
    projects: [project('p', 'P 项目'), project('q', 'Q 项目', { isGitRepo: false, branches: [], legacyCleanupCount: 2 }), project('r', 'R 项目')],
    agents: [
      { id: 'claude', name: 'Claude', engine: 'claude-code', permissionMode: 'auto', projectIds: ['p', 'q', 'r'] },
      { id: 'codex-p', name: 'Codex P', engine: 'codex', permissionMode: 'auto', projectIds: ['p'] },
    ],
    todayInterventions: { called: 0, proactive: 0, acceptance: 0, handoff: 0, escape: 0 },
    items: [session('w-q', 'q', 'Q 里的会话'), withRound(session('w-r', 'r', 'R 里的会话'))],
  };
  const requests = []; const slashQueries = [];
  globalThis.fetch = async (url, options = {}) => {
    const parsed = new URL(url); const path = parsed.pathname;
    if (path === '/api/v1/events') return new Response(new ReadableStream({ start(controller) { options.signal?.addEventListener('abort', () => { try { controller.close(); } catch {} }, { once: true }); } }), { headers: { 'content-type': 'text/event-stream' } });
    if (path === '/api/v1/snapshot') return Response.json({ seq: 0, workItems: [] });
    if (path === '/api/v1/cockpit') return Response.json(snapshot);
    if (path === '/api/v1/cockpit/slash-catalog') { slashQueries.push(Object.fromEntries(parsed.searchParams)); return Response.json({ engine: 'claude-code', skills: [], commands: [], catalogVersion: 'v1' }); }
    if (path === '/api/v1/work-items') {
      const input = JSON.parse(options.body); requests.push(input);
      const created = session(`w-new-${requests.length}`, input.projectId, input.title);
      snapshot.items.push(created);
      return Response.json({ ...created.workItem, stages: [created.stage] }, { status: 201 });
    }
    if (path.endsWith('/diffs')) return Response.json({ rounds: [] });
    throw new Error(`Unexpected fetch: ${path}`);
  };
  const { CoreClient } = await import('../desktop/src/api.ts');
  const { CockpitApp } = await import('../desktop/src/ui/cockpit.ts');
  const factoryCalls = [];
  const app = new CockpitApp(new CoreClient('http://cockpit-multi.invalid', 'test-token'), document.querySelector('#app'), () => {}, (...args) => { factoryCalls.push(args); }, snapshot, undefined, undefined, { pollIntervalMs: 500, minRetryMs: 50, maxRetryMs: 100 });
  t.after(() => { app.stop(); dom.window.close(); for (const [key, value] of originals) globalThis[key] = value; });
  const until = async (fn, ms = 2500) => { const end = Date.now() + ms; while (!fn()) { if (Date.now() > end) throw new Error('timed out'); await new Promise(r => setTimeout(r, 10)); } };
  await app.start();
  await until(() => document.querySelector('[data-project-pick-toggle]') && !document.querySelector('[data-project-pick-toggle]').disabled);

  // 侧栏：两个项目各一组，Q 的遗留清理计数挂在 Q 上
  assert.deepEqual([...document.querySelectorAll('[data-project-group]')].map(group => group.dataset.projectGroup), ['p', 'q', 'r']);
  assert.ok(document.querySelector('[data-project-group="q"] [data-session="w-q"]'));
  assert.equal(document.querySelector('[data-project-group="q"] [data-project-legacy-count]')?.dataset.projectLegacyCount, '2');
  assert.equal(document.querySelector('[data-project-group="p"] [data-project-legacy-count]'), null);

  // 默认项目 P，Agent 选 Codex P（只能用 P）
  assert.match(document.querySelector('[data-project-pick-toggle]').textContent, /P 项目/);
  document.querySelector('[data-agent-toggle]').click();
  assert.deepEqual([...document.querySelectorAll('[data-agent-pick]')].map(button => button.dataset.agentPick), ['claude', 'codex-p']);
  document.querySelector('[data-agent-pick="codex-p"]').click();
  assert.equal(document.querySelector('[name="agent"]').value, 'codex-p');

  // 换到 Q：Codex P 不能用 Q，换成 Claude；Q 不是 Git 仓库，锁定本地
  document.querySelector('[data-project-pick-toggle]').click();
  assert.equal(document.querySelector('[data-project-popover]').hidden, false);
  document.querySelector('[data-project-pick="q"]').click();
  assert.equal(document.querySelector('[data-project-popover]').hidden, true);
  assert.match(document.querySelector('[data-project-pick-toggle]').textContent, /Q 项目/);
  assert.equal(document.querySelector('[name="agent"]').value, 'claude');
  document.querySelector('[data-agent-toggle]').click();
  assert.deepEqual([...document.querySelectorAll('[data-agent-pick]')].map(button => button.dataset.agentPick), ['claude'], 'only agents that fit Q');
  document.querySelector('[data-agent-toggle]').click();
  assert.equal(document.querySelector('[data-new-workspace-mode="worktree"]').disabled, true, 'Q is not a Git repository');

  const goal = document.querySelector('[name="goal"]');
  goal.value = '在 Q 里干活'; goal.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
  document.querySelector('[data-session-new]').dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
  await until(() => requests.length === 1);
  assert.deepEqual([requests[0].projectId, requests[0].agents.develop, requests[0].workspaceMode], ['q', 'claude', 'local']);
  assert.ok(slashQueries.some(query => query.scope === 'new' && query.projectId === 'q'), 'the / catalog follows the picked project');

  // 新建后打开的是 Q 的会话：头部带项目徽标；回到新建页时跟随这个会话的项目
  await until(() => document.querySelector('[data-session="w-new-1"].is-selected') && document.querySelector('.session-project-badge'));
  assert.match(document.querySelector('.session-project-badge').textContent, /Q 项目/);
  assert.equal(localStorage.getItem('yanshi.cockpit.newSessionProject.v1'), JSON.stringify('q'), 'the last new-session project is remembered');
  document.querySelector('[data-new-session]').click();
  await until(() => document.querySelector('[data-project-pick-toggle]'));
  assert.match(document.querySelector('[data-project-pick-toggle]').textContent, /Q 项目/);

  // 项目行「⋯ → 在此项目新建会话」与「+」都直接选中那个项目
  document.querySelector('[data-project-menu-toggle="p"]').click();
  document.querySelector('[data-project-menu-action="new-session"]').click();
  await until(() => /P 项目/.test(document.querySelector('[data-project-pick-toggle]')?.textContent ?? ''));
  document.querySelector('[data-project-new="q"]').click();
  await until(() => /Q 项目/.test(document.querySelector('[data-project-pick-toggle]')?.textContent ?? ''));
  assert.ok(document.querySelector('[data-project-group="q"]').open, 'the + button does not collapse the group');

  // Local → Worktree 只列能用这个会话项目的 Agent（R 是 Git 仓库，Codex P 不能用 R）
  document.querySelector('[data-session="w-r"]').click();
  await until(() => document.querySelector('[data-session-local-to-worktree]') && !document.querySelector('[data-session-local-to-worktree]').disabled);
  document.querySelector('[data-session-local-to-worktree]').click();
  await until(() => document.querySelector('[data-l2w-agent]'));
  assert.deepEqual([...document.querySelectorAll('[data-l2w-agent] option')].map(option => option.value), ['claude']);
  document.querySelector('[data-local-to-worktree-dialog] [data-confirm-cancel]').click();

  // 「管理」已换成常驻的「+」（添加本地项目，LP-04），不再跳去工厂
  assert.equal(document.querySelector('[data-manage-projects]'), null);
  assert.ok(document.querySelector('.cockpit-projects-label [data-add-project]'));
  assert.equal(factoryCalls.length, 0);
});

test('cockpit DOM: a project no agent can use says so and blocks sending', async t => {
  const dom = new JSDOM('<div id="app"></div>', { url: 'http://cockpit-empty.invalid/' });
  const originals = new Map(['window', 'document', 'FormData', 'AbortController', 'fetch', 'localStorage'].map(key => [key, globalThis[key]]));
  Object.assign(globalThis, { window: dom.window, document: dom.window.document, FormData: dom.window.FormData, AbortController: dom.window.AbortController, localStorage: dom.window.localStorage });
  const snapshot = { available: true, project: project('p', 'P 项目'), defaultProjectId: 'p', projects: [project('p', 'P 项目'), project('q', 'Q 项目')],
    agents: [{ id: 'claude-p', name: 'Claude P', engine: 'claude-code', permissionMode: 'auto', projectIds: ['p'] }],
    todayInterventions: { called: 0, proactive: 0, acceptance: 0, handoff: 0, escape: 0 }, items: [] };
  globalThis.fetch = async (url, options = {}) => {
    const path = new URL(url).pathname;
    if (path === '/api/v1/events') return new Response(new ReadableStream({ start(controller) { options.signal?.addEventListener('abort', () => { try { controller.close(); } catch {} }, { once: true }); } }), { headers: { 'content-type': 'text/event-stream' } });
    if (path === '/api/v1/snapshot') return Response.json({ seq: 0, workItems: [] });
    if (path === '/api/v1/cockpit') return Response.json(snapshot);
    if (path === '/api/v1/cockpit/slash-catalog') return Response.json({ engine: 'claude-code', skills: [], commands: [], catalogVersion: 'v1' });
    throw new Error(`Unexpected fetch: ${path}`);
  };
  const { CoreClient } = await import('../desktop/src/api.ts');
  const { CockpitApp } = await import('../desktop/src/ui/cockpit.ts');
  const app = new CockpitApp(new CoreClient('http://cockpit-empty.invalid', 'test-token'), document.querySelector('#app'), () => {}, () => {}, snapshot, undefined, undefined, { pollIntervalMs: 500, minRetryMs: 50, maxRetryMs: 100 });
  t.after(() => { app.stop(); dom.window.close(); for (const [key, value] of originals) globalThis[key] = value; });
  await app.start();
  const end = Date.now() + 2500;
  while (!document.querySelector('[data-project-new="q"]')) { if (Date.now() > end) throw new Error('timed out'); await new Promise(r => setTimeout(r, 10)); }
  assert.equal(document.querySelector('[data-new-agent-empty]').hidden, true);
  document.querySelector('[data-project-new="q"]').click();
  const notice = document.querySelector('[data-new-agent-empty]');
  assert.equal(notice.hidden, false);
  assert.match(notice.textContent, /没有能用于「Q 项目」的 Agent/);
  assert.equal(document.querySelector('[data-session-new] button[type="submit"]').disabled, true);
});

test('cockpit DOM: a single project keeps the static project label', async t => {
  const dom = new JSDOM('<div id="app"></div>', { url: 'http://cockpit-single.invalid/' });
  const originals = new Map(['window', 'document', 'FormData', 'AbortController', 'fetch', 'localStorage'].map(key => [key, globalThis[key]]));
  Object.assign(globalThis, { window: dom.window, document: dom.window.document, FormData: dom.window.FormData, AbortController: dom.window.AbortController, localStorage: dom.window.localStorage });
  // 旧核心：只有 project，没有 projects / projectIds
  const snapshot = { available: true, project: project('p', 'P 项目'), agents: [{ id: 'claude', name: 'Claude', engine: 'claude-code', permissionMode: 'auto' }], todayInterventions: { called: 0, proactive: 0, acceptance: 0, handoff: 0, escape: 0 }, items: [] };
  globalThis.fetch = async (url, options = {}) => {
    const path = new URL(url).pathname;
    if (path === '/api/v1/events') return new Response(new ReadableStream({ start(controller) { options.signal?.addEventListener('abort', () => { try { controller.close(); } catch {} }, { once: true }); } }), { headers: { 'content-type': 'text/event-stream' } });
    if (path === '/api/v1/snapshot') return Response.json({ seq: 0, workItems: [] });
    if (path === '/api/v1/cockpit') return Response.json(snapshot);
    if (path === '/api/v1/cockpit/slash-catalog') return Response.json({ engine: 'claude-code', skills: [], commands: [], catalogVersion: 'v1' });
    throw new Error(`Unexpected fetch: ${path}`);
  };
  const { CoreClient } = await import('../desktop/src/api.ts');
  const { CockpitApp } = await import('../desktop/src/ui/cockpit.ts');
  const app = new CockpitApp(new CoreClient('http://cockpit-single.invalid', 'test-token'), document.querySelector('#app'), () => {}, () => {}, snapshot, undefined, undefined, { pollIntervalMs: 500, minRetryMs: 50, maxRetryMs: 100 });
  t.after(() => { app.stop(); dom.window.close(); for (const [key, value] of originals) globalThis[key] = value; });
  await app.start();
  const end = Date.now() + 2500;
  while (!document.querySelector('[data-new-project-wrap] .cockpit-project-pill')) { if (Date.now() > end) throw new Error('timed out'); await new Promise(r => setTimeout(r, 10)); }
  assert.equal(document.querySelector('[data-project-pick-toggle]'), null);
  assert.equal(document.querySelector('[data-new-project-wrap] .cockpit-project-pill').textContent, 'P 项目');
  assert.deepEqual([...document.querySelectorAll('[data-project-group]')].map(group => group.dataset.projectGroup), ['p']);
});

test('cockpit DOM: archived sessions and ⌘K show and search the project', async t => {
  const dom = new JSDOM('<div id="app"></div>', { url: 'http://cockpit-search.invalid/' });
  const originals = new Map(['window', 'document', 'FormData', 'AbortController', 'fetch', 'localStorage'].map(key => [key, globalThis[key]]));
  Object.assign(globalThis, { window: dom.window, document: dom.window.document, FormData: dom.window.FormData, AbortController: dom.window.AbortController, localStorage: dom.window.localStorage });
  if (!dom.window.HTMLDialogElement.prototype.showModal) dom.window.HTMLDialogElement.prototype.showModal = function () { this.open = true; };
  const archived = (id, projectId, title, agentId) => {
    const item = session(id, projectId, title);
    return { ...item, workItem: { ...item.workItem, archivedAt: at, requestedAgents: { develop: agentId } }, stage: { ...item.stage, agentId } };
  };
  const snapshot = { available: true, project: project('p', 'P 项目'), defaultProjectId: 'p', projects: [project('p', 'P 项目'), project('q', 'Q 项目')],
    agents: [{ id: 'claude', name: 'Claude', engine: 'claude-code', projectIds: ['p', 'q'] }, { id: 'codex', name: 'Codex', engine: 'codex', projectIds: ['p', 'q'] }],
    todayInterventions: { called: 0, proactive: 0, acceptance: 0, handoff: 0, escape: 0 },
    items: [archived('a-p', 'p', '归档在 P', 'claude'), archived('a-q', 'q', '归档在 Q', 'codex'), session('live-q', 'q', '进行中的 Q')] };
  globalThis.fetch = async (url, options = {}) => {
    const path = new URL(url).pathname;
    if (path === '/api/v1/events') return new Response(new ReadableStream({ start(controller) { options.signal?.addEventListener('abort', () => { try { controller.close(); } catch {} }, { once: true }); } }), { headers: { 'content-type': 'text/event-stream' } });
    if (path === '/api/v1/snapshot') return Response.json({ seq: 0, workItems: [] });
    if (path === '/api/v1/cockpit') return Response.json(snapshot);
    if (path === '/api/v1/cockpit/slash-catalog') return Response.json({ engine: 'claude-code', skills: [], commands: [], catalogVersion: 'v1' });
    throw new Error(`Unexpected fetch: ${path}`);
  };
  const { CoreClient } = await import('../desktop/src/api.ts');
  const { CockpitApp } = await import('../desktop/src/ui/cockpit.ts');
  const app = new CockpitApp(new CoreClient('http://cockpit-search.invalid', 'test-token'), document.querySelector('#app'), () => {}, () => {}, snapshot, undefined, undefined, { pollIntervalMs: 500, minRetryMs: 50, maxRetryMs: 100 });
  t.after(() => { app.stop(); dom.window.close(); for (const [key, value] of originals) globalThis[key] = value; });
  await app.start();
  const until = async (fn, ms = 2500) => { const end = Date.now() + ms; while (!fn()) { if (Date.now() > end) throw new Error('timed out'); await new Promise(r => setTimeout(r, 10)); } };
  await until(() => document.querySelector('[data-ended-search]'));
  assert.equal(document.querySelector('[data-session="a-q"] .cockpit-session-project')?.textContent, 'Q 项目');
  const search = document.querySelector('[data-ended-search]');
  search.value = 'Q 项目'; search.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
  await until(() => !document.querySelector('.cockpit-archive [data-session="a-p"]'));
  assert.ok(document.querySelector('.cockpit-archive [data-session="a-q"]'));
  const again = document.querySelector('[data-ended-search]');
  again.value = 'codex'; again.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
  await until(() => document.querySelector('.cockpit-archive [data-session="a-q"]') && !document.querySelector('.cockpit-archive [data-session="a-p"]'));

  document.querySelector('[data-jump]').click();
  const input = document.querySelector('[data-session-palette] input');
  input.value = 'q 项目'; input.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
  const results = () => [...document.querySelectorAll('[data-session-results] [data-jump-session]')].map(button => button.dataset.jumpSession).sort();
  assert.deepEqual(results(), ['a-q', 'live-q']);
  assert.match(document.querySelector('[data-session-results]').textContent, /Q 项目/);
  input.value = 'codex'; input.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
  assert.deepEqual(results(), ['a-q'], 'searches the real agent name, not a hard-coded Claude');
});

test('session search matches the project only when one is given', async () => {
  // ui/cockpit.ts 加载时绑定 DOMPurify 到当时的 window，放到 DOM 用例之后再加载
  const { sessionMatchesQuery } = await import('../desktop/src/ui/cockpit.ts');
  const item = session('abcdef12', 'q', '首页文案');
  assert.equal(sessionMatchesQuery(item, 'Codex', 'codex'), true, 'the real agent name');
  assert.equal(sessionMatchesQuery(item, 'Codex', 'Q 项目', 'Q 项目'), true, 'project name');
  assert.equal(sessionMatchesQuery(item, 'Codex', 'q', 'Q 项目'), true, 'project id');
  assert.equal(sessionMatchesQuery(item, 'Codex', 'Q 项目'), false, 'single-project cockpits do not search by project');
});
