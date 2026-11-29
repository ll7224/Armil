import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { parseTaskCenterConfig, resolveCockpitProjects } from '../src/task-center/config.ts';
import { openDatabase } from '../src/task-center/db.ts';
import { TaskStore } from '../src/task-center/store.ts';
import { AgentRegistry } from '../src/task-center/agents.ts';
import { TaskScheduler } from '../src/task-center/scheduler.ts';
import { LocalStageExecutor } from '../src/task-center/local-executor.ts';
import { AdminTokenStore } from '../src/task-center/auth.ts';
import { LocalSkillCatalog } from '../src/task-center/session-skills.ts';
import { UsageLedger } from '../src/task-center/usage-ledger.ts';
import { createTaskCenterServer } from '../src/task-center/http.ts';
import { CockpitSchema, InterventionSummarySchema, buildOpenApiDocument } from '../src/task-center/api-contract.ts';

const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
async function until(check, label) {
  const end = Date.now() + 15_000;
  for (;;) { const value = await check(); if (value) return value; if (Date.now() > end) throw new Error(`Timed out waiting for ${label}`); await new Promise(resolve => setTimeout(resolve, 20)); }
}
/** 一个本机 Git 仓库，带一个只属于这个项目的 Claude 技能 `<name>-skill` */
function repo(root, name) {
  const dir = join(root, name); mkdirSync(dir);
  git(dir, 'init'); git(dir, 'config', 'user.email', 'probe@example.invalid'); git(dir, 'config', 'user.name', 'Multi-project probe');
  writeFileSync(join(dir, 'README.md'), `${name}\n`);
  mkdirSync(join(dir, '.claude', 'skills', `${name}-skill`), { recursive: true });
  writeFileSync(join(dir, '.claude', 'skills', `${name}-skill`, 'SKILL.md'), `---\nname: ${name}-skill\ndescription: ${name} 项目的技能\n---\n正文\n`);
  git(dir, 'add', '.'); git(dir, 'commit', '-m', 'fixture');
  return dir;
}

/**
 * 两个本机项目 p（默认）与 q，外加一个自动克隆项目 m（不进驾驶舱）。
 * Agent：claude 两个项目都能用，claude-q 只能用 q，claude-p 只能用 p。
 */
async function harness(t) {
  const root = mkdtempSync(join(tmpdir(), 'cockpit-multi-http-'));
  const config = parseTaskCenterConfig({ executor: 'local', dataDir: join(root, 'data'), projects: [
    { id: 'p', name: 'P 项目', workspaceDir: repo(root, 'p'), maxConcurrency: 2 },
    { id: 'm', name: 'M 克隆', repository: { owner: 'x', repo: 'm' } },
    { id: 'q', name: 'Q 项目', workspaceDir: repo(root, 'q'), maxConcurrency: 2 },
  ], agents: [
    { id: 'claude', role: 'Claude', capabilities: ['develop'], engine: 'claude-code', provider: 'anthropic', model: 'default', projects: ['p', 'q'] },
    { id: 'claude-q', role: 'Claude Q', capabilities: ['develop'], engine: 'claude-code', provider: 'anthropic', model: 'default', projects: ['q'] },
    { id: 'claude-p', role: 'Claude P', capabilities: ['develop'], engine: 'claude-code', provider: 'anthropic', model: 'default', projects: ['p'] },
  ] }, root);
  const { db } = openDatabase(join(root, 'core.db')); const store = new TaskStore(db);
  const local = new LocalStageExecutor({ dataDir: config.dataDir, worktreeDir: join(root, 'worktrees'), command: [process.execPath, resolve('tests/fixtures/cockpit-cli.cjs')],
    env: { HOME: join(root, 'home'), CLAUDE_CONFIG_DIR: join(root, 'claude-home') } });
  const agents = new AgentRegistry(config.agents, config.projects, [], {}, true);
  const scheduler = new TaskScheduler(store, local, config.projects, { owner: 'multi-core', agents, leaseMs: 30_000, pollIntervalMs: 20, globalConcurrency: 3 });
  // 与 main.ts 的装配一致：默认项目置顶，Agent → 它有研发准入的本机项目
  const cockpitProjects = resolveCockpitProjects(config);
  const projectIds = cockpitProjects.projects.map(project => project.id);
  const agentProjectIds = Object.fromEntries(config.agents.map(agent => [agent.id, projectIds.filter(id => agents.eligible('develop', id).some(candidate => candidate.id === agent.id))]));
  const tokens = new AdminTokenStore(db); const token = tokens.issue();
  // 技能目录只用本机文件（隔离 HOME），不探测真实 CLI
  const skillCatalog = new LocalSkillCatalog(config.dataDir, { env: { HOME: join(root, 'home') }, probeCodex: async () => ({ skills: [], errors: [] }), probeClaude: async () => ({ commands: [] }) });
  const server = createTaskCenterServer({ store, tokens, projects: config.projects, ledger: new UsageLedger(db), controls: scheduler, liveInput: local,
    cockpit: { executor: local, projectId: cockpitProjects.defaultProjectId, projectIds, agents: config.agents, agentProjectIds, skillCatalog } });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    await scheduler.stop();
    for (const item of store.listWorkItems()) for (const stage of store.listStageTasks(item.id)) await local.ensureStopped(stage).catch(() => {});
    skillCatalog.stop();
    server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); db.close(); rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  });
  const request = async (path, body, method = body === undefined ? 'GET' : 'POST') => {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api/v1${path}`, { method,
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    return { status: response.status, body: await response.json() };
  };
  return { root, config, store, local, scheduler, request };
}

test('the cockpit lists every local project, each agent\'s projects, and sessions from all of them', async t => {
  const h = await harness(t);
  const empty = await h.request('/cockpit');
  assert.equal(empty.status, 200); CockpitSchema.parse(empty.body);
  assert.equal(empty.body.defaultProjectId, 'p');
  assert.deepEqual(empty.body.projects.map(project => [project.id, project.name, project.isGitRepo]), [['p', 'P 项目', true], ['q', 'Q 项目', true]], 'managed-source projects stay out');
  assert.deepEqual(empty.body.project, empty.body.projects[0], 'project stays the default project for older desktops');
  assert.deepEqual(Object.fromEntries(empty.body.agents.map(agent => [agent.id, agent.projectIds])), { claude: ['p', 'q'], 'claude-q': ['q'], 'claude-p': ['p'] });

  const session = (projectId, agentId, title) => h.request('/work-items', { projectId, template: 'session', title, goal: '读取文件后完成', agents: { develop: agentId } });
  const managed = await session('m', 'claude', '克隆项目');
  assert.equal(managed.status, 400); assert.match(managed.body.error, /会话模板需要本机驾驶舱项目/);
  const wrongAgent = await session('q', 'claude-p', '用错 Agent');
  assert.equal(wrongAgent.status, 400); assert.match(wrongAgent.body.error, /Agent claude-p 不能用于项目 q/);
  const inQ = await session('q', 'claude-q', 'Q 里的会话');
  assert.equal(inQ.status, 201, JSON.stringify(inQ.body));
  const inP = await session('p', 'claude', 'P 里的会话');
  assert.equal(inP.status, 201, JSON.stringify(inP.body));

  h.scheduler.start();
  const stageOf = id => h.store.listStageTasks(id)[0];
  await until(() => [inQ, inP].every(created => h.local.session(stageOf(created.body.id)).canAccept), 'both sessions settle');
  const snapshot = await h.request('/cockpit');
  CockpitSchema.parse(snapshot.body);
  assert.deepEqual(snapshot.body.items.map(item => [item.workItem.title, item.workItem.projectId]), [['Q 里的会话', 'q'], ['P 里的会话', 'p']]);
  assert.deepEqual(snapshot.body.projects.map(project => [project.id, project.activeLocalCount]), [['p', 1], ['q', 1]], 'counts are per project');
  const qItem = snapshot.body.items[0];
  assert.equal(qItem.session.worktree, realpathSync(h.config.projects.find(project => project.id === 'q').workspaceDir), 'a local session runs in its own project directory');

  // 会话级接口认全部驾驶舱项目，不只默认项目
  const qStage = stageOf(inQ.body.id);
  const history = await h.request(`/stages/${qStage.id}/session-history?attempt=${qStage.attempts}&beforeRound=2`);
  assert.equal(history.status, 200, JSON.stringify(history.body));
  const preview = await h.request(`/cockpit/sessions/${inQ.body.id}/delete-preview`);
  assert.equal(preview.status, 200, JSON.stringify(preview.body));
  // 本会话交接只能交给能用这个项目的 Agent
  const switched = await h.request(`/stages/${qStage.id}/switch?attempt=${qStage.attempts}`, { requestId: randomUUID(), agentId: 'claude-p' });
  assert.equal(switched.status, 409); assert.match(switched.body.error, /目标 Agent 不能用于项目 q/);
  const handoff = await h.request(`/stages/${qStage.id}/handoff?attempt=${qStage.attempts}`, { requestId: randomUUID(), agentId: 'claude-p', round: 1 });
  assert.equal(handoff.status, 400); assert.match(handoff.body.error, /Agent claude-p 不能用于项目 q/);
});

test('intervention review covers every cockpit project unless one is picked', async t => {
  const h = await harness(t);
  const p = h.store.createWorkItem({ projectId: 'p', template: 'session', title: 'P', goal: 'P', requestedAgents: { develop: 'claude' } });
  const q = h.store.createWorkItem({ projectId: 'q', template: 'session', title: 'Q', goal: 'Q', requestedAgents: { develop: 'claude-q' } });
  let seq = 0;
  const record = (item, category) => h.store.recordSessionIntervention({ sourceKey: `test:${++seq}`, projectId: item.projectId, workItemId: item.id, agentId: 'claude', category, subtype: 'test', actor: 'admin' });
  record(p, 'called'); record(q, 'called'); record(q, 'proactive');

  const all = await h.request('/cockpit/interventions');
  assert.equal(all.status, 200); InterventionSummarySchema.parse(all.body);
  assert.equal('projectId' in all.body, false);
  assert.equal(all.body.totals.called + all.body.totals.proactive, 3);
  assert.deepEqual(all.body.perWorkItem.map(row => [row.title, row.projectId]).sort(), [['P', 'p'], ['Q', 'q']], 'perWorkItem keeps each project id through the contract');
  const onlyQ = await h.request('/cockpit/interventions?projectId=q');
  assert.equal(onlyQ.status, 200);
  assert.equal(onlyQ.body.projectId, 'q');
  assert.deepEqual([onlyQ.body.totals.called, onlyQ.body.totals.proactive], [1, 1]);
  assert.equal((await h.request('/cockpit/interventions?projectId=m')).status, 404, 'managed-source projects are not cockpit projects');
  assert.deepEqual((await h.request('/cockpit')).body.todayInterventions, { called: 2, proactive: 1, acceptance: 0, handoff: 0, escape: 0 }, 'today counts cover every cockpit project');
});

test('a worktree session in a non-default project goes through its whole lifecycle', async t => {
  const h = await harness(t);
  const created = await h.request('/work-items', { projectId: 'q', template: 'session', title: 'Q 的 Worktree', goal: '读取文件后完成', agents: { develop: 'claude' }, workspaceMode: 'worktree' });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const id = created.body.id;
  h.scheduler.start();
  const stage = () => h.store.listStageTasks(id)[0];
  await until(() => h.local.session(stage()).canAccept, 'the q session settles');
  const view = h.local.session(stage());
  assert.match(view.worktree, /worktrees\/q\//, 'the worktree lives under the q project directory');
  const qDir = realpathSync(h.config.projects.find(project => project.id === 'q').workspaceDir);
  assert.equal(git(view.worktree, 'rev-parse', 'HEAD'), git(qDir, 'rev-parse', 'HEAD'), 'the worktree starts from q, not the default project');

  const sid = stage().id; const attempt = stage().attempts;
  assert.equal((await h.request(`/stages/${sid}/diffs?attempt=${attempt}`)).status, 200);
  const file = await h.request(`/stages/${sid}/files?attempt=${attempt}&path=README.md`);
  assert.equal(file.status, 200); assert.equal(file.body.content, 'q\n');
  assert.equal((await h.request(`/stages/${sid}/permission-mode?attempt=${attempt}`, { mode: 'default' })).status, 202);
  assert.equal((await h.request(`/cockpit/sessions/${id}/worktree/pin`, { pinned: true })).status, 200);
  assert.equal((await h.request(`/cockpit/sessions/${id}/worktree/pin`, { pinned: false })).status, 200);
  assert.equal((await h.request(`/cockpit/sessions/${id}/archive`, { archived: true })).status, 200);
  assert.equal((await h.request(`/cockpit/sessions/${id}/archive`, { archived: false })).status, 200);
  const unloaded = await h.request(`/cockpit/sessions/${id}/worktree/unload`, {});
  assert.equal(unloaded.status, 200, JSON.stringify(unloaded.body));
  const rehydrated = await h.request(`/cockpit/sessions/${id}/worktree/rehydrate`, {});
  assert.equal(rehydrated.status, 200, JSON.stringify(rehydrated.body));
  assert.equal((await h.request(`/cockpit/sessions/${id}/delete-preview`)).status, 200);
  assert.equal((await h.request(`/cockpit/sessions/${id}/delete`, { removeWorktree: true })).status, 200);
  assert.equal(h.store.getWorkItem(id), undefined, 'the q session is gone');
});

test('the / catalog and skill views follow the project, and unknown projects are rejected', async t => {
  const h = await harness(t);
  const names = body => body.skills.map(skill => skill.name);
  const slash = async query => h.request(`/cockpit/slash-catalog?agentId=claude&scope=new${query}`);
  assert.ok(names((await slash('')).body).includes('p-skill'), 'defaults to the default project');
  const inQ = (await slash('&projectId=q')).body;
  assert.ok(names(inQ).includes('q-skill')); assert.ok(!names(inQ).includes('p-skill'));
  assert.equal((await slash('&projectId=m')).status, 404, 'managed-source projects are not cockpit projects');

  const session = h.store.createWorkItem({ projectId: 'q', template: 'session', title: 'Q', goal: 'Q', requestedAgents: { develop: 'claude' } });
  const stageId = h.store.listStageTasks(session.id)[0].id;
  assert.ok(names((await h.request(`/cockpit/slash-catalog?agentId=claude&scope=session&stageId=${stageId}`)).body).includes('q-skill'), 'a session uses its own project');

  const skills = await h.request('/cockpit/skills');
  assert.equal(skills.status, 200);
  assert.deepEqual(skills.body.projects.map(project => project.id), ['p', 'q'], 'only cockpit projects, default first');
  assert.equal(skills.body.selectedProjectId, 'p');
  assert.equal((await h.request(`/cockpit/skills?stageId=${stageId}`)).body.selectedProjectId, 'q');
  assert.equal((await h.request('/cockpit/skills?projectId=m')).status, 404);

  const openApi = buildOpenApiDocument('test');
  assert.ok(openApi.paths['/api/v1/cockpit/slash-catalog'].get.parameters.some(param => param.name === 'projectId'));
  assert.ok(openApi.paths['/api/v1/cockpit/interventions'].get.parameters.some(param => param.name === 'projectId'));
});
