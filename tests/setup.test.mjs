import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseTaskCenterConfig, loadTaskCenterConfig, modelEnvironment } from '../src/task-center/config.ts';
import { SetupChangeSchema, SetupService } from '../src/task-center/setup.ts';
import { openDatabase } from '../src/task-center/db.ts';
import { TaskStore } from '../src/task-center/store.ts';
import { BudgetLedger } from '../src/task-center/budget.ts';
import { AdminTokenStore } from '../src/task-center/auth.ts';
import { createTaskCenterServer } from '../src/task-center/http.ts';

function harness(t) {
  const dir = mkdtempSync(join(tmpdir(), 'desktop-setup-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const source = { dataDir: join(dir, 'data'), projects: [{ id: 'p', name: 'old', workspaceDir: dir, budget: { limitUsd: 2 }, models: { anthropic: { apiKeyEnv: 'OLD_KEY' } }, repository: { owner: 'org', repo: 'repo' }, issues: { goal: 'keep-this-goal' } }],
    agents: [{ id: 'old', role: 'old', capabilities: ['develop'], engine: 'claude-code', provider: 'anthropic', model: 'm', projects: ['p'], prompt: 'keep this' }],
    pricing: [{ provider: 'anthropic', model: 'm', inputPerMTok: 1, outputPerMTok: 2 }] };
  const path = join(dir, 'config.json'); writeFileSync(path, JSON.stringify(source, null, 2));
  const active = parseTaskCenterConfig(source, process.cwd());
  const host = { repositoryId: async repo => { if (repo.repo === 'denied') throw new Error('not installed'); return '123'; } };
  const setup = new SetupService(path, active, host, { OLD_KEY: 'legacy-secret' });
  return { dir, source, path, active, setup };
}

test('desktop setup saves private key and connections atomically without exposing secrets; effective config reloads', async t => {
  const h = harness(t);
  const before = h.setup.view();
  assert.equal(before.restartRequired, false);
  const change = SetupChangeSchema.parse({ kind: 'connection', mode: 'create', revision: before.revision,
    connection: { id: 'relay', provider: 'anthropic', baseUrl: 'https://relay.example', auth: 'bearer', headers: {} }, apiKey: 'test-private-key' });
  const saved = h.setup.save(change);
  assert.equal(saved.restartRequired, true);
  assert.equal(saved.connections[0].keyConfigured, true);
  assert.equal(saved.connections[0].keySource, 'managed');
  assert.ok(!JSON.stringify(saved).includes('test-private-key'));
  const overlayFile = join(h.active.dataDir, 'desktop-setup.json');
  assert.equal(statSync(overlayFile).mode & 0o777, 0o600);
  assert.equal(readFileSync(h.path, 'utf8'), JSON.stringify(h.source, null, 2), 'original configuration is preserved');
  const agent = h.setup.save(SetupChangeSchema.parse({ kind: 'agent', mode: 'create', revision: saved.revision,
    agent: { id: 'coder', role: '程序员', capabilities: ['develop'], engine: 'claude-code', provider: 'anthropic', model: 'm', connectionId: 'relay' } }));
  assert.equal(agent.agents.find(a => a.id === 'coder').connectionId, 'relay');
  const reloaded = await loadTaskCenterConfig(h.path);
  const variable = reloaded.connections[0].apiKeyEnv;
  assert.equal(modelEnvironment(reloaded)[variable], 'test-private-key');
  assert.equal(process.env[variable], undefined);
  assert.equal(reloaded.agents.find(a => a.id === 'old').prompt, 'keep this');
  assert.equal(reloaded.projects[0].issues.goal, 'keep-this-goal');
  const restarted = new SetupService(h.path, reloaded, 'disabled');
  assert.equal(restarted.view().restartRequired, false);
});

test('invalid configuration and stale edits cannot overwrite valid setup or other project data', t => {
  const h = harness(t);
  const first = h.setup.view();
  assert.throws(() => h.setup.save(SetupChangeSchema.parse({ kind: 'connection', mode: 'create', revision: first.revision, connection: { id: 'bad', provider: 'anthropic', baseUrl: 'https://relay.example?key=no', apiKeyEnv: 'KEY' } })), /不含凭证/);
  assert.equal(h.setup.view().revision, first.revision);
  const updated = h.setup.save(SetupChangeSchema.parse({ kind: 'project', mode: 'edit', expectedId: 'p', revision: first.revision,
    project: { id: 'p', name: 'renamed', workspaceDir: h.dir, limitUsd: 3, repositoryUrl: 'https://github.com/org/repo', baseBranch: 'main', issuesEnabled: true } }));
  assert.equal(updated.projects[0].name, 'renamed');
  assert.throws(() => h.setup.save(SetupChangeSchema.parse({ kind: 'project', mode: 'edit', expectedId: 'p', revision: first.revision,
    project: { id: 'p', name: 'stale', workspaceDir: h.dir, limitUsd: 4, repositoryUrl: 'https://github.com/org/repo', baseBranch: 'main' } })), /别处修改/);
  assert.equal(h.setup.view().projects[0].name, 'renamed');
  assert.throws(() => h.setup.save(SetupChangeSchema.parse({ kind: 'project', mode: 'create', revision: updated.revision,
    project: { id: 'x', name: 'x', workspaceDir: h.dir, limitUsd: 1, repositoryUrl: 'https://gitlab.com/org/repo', baseBranch: 'main' } })), /只支持 GitHub/);
});

test('project and agent edits preserve existing settings, allow clearing optional scope and review repository permissions', async t => {
  const h = harness(t);
  const c = h.setup.save(SetupChangeSchema.parse({ kind: 'connection', mode: 'create', revision: h.setup.view().revision, connection: { id: 'c', provider: 'anthropic', apiKeyEnv: 'C_KEY' } }));
  const a = h.setup.save(SetupChangeSchema.parse({ kind: 'agent', mode: 'edit', expectedId: 'old', revision: c.revision, agent: { id: 'old', role: 'new', capabilities: ['develop'], engine: 'claude-code', provider: 'anthropic', model: 'm', connectionId: 'c', projects: null } }));
  assert.equal(a.agents.find(v => v.id === 'old').prompt, 'keep this');
  assert.equal(a.agents.find(v => v.id === 'old').projects, undefined);
  assert.deepEqual(await h.setup.checkRepository('https://github.com/org/repo.git'), { ok: true, message: 'GitHub App 可以访问 org/repo' });
  assert.equal((await h.setup.checkRepository('https://github.com/org/denied')).ok, false);
});

test('setup HTTP endpoints require admin auth, never return API keys and return conflict for stale writes', async t => {
  const h = harness(t); const db = openDatabase(join(h.dir, 'core.db')).db; t.after(() => db.close());
  const tokens = new AdminTokenStore(db); const token = tokens.issue();
  const server = createTaskCenterServer({ store: new TaskStore(db), tokens, projects: h.active.projects, ledger: new BudgetLedger(db, h.active), setup: h.setup });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve)); t.after(() => { server.closeAllConnections(); server.close(); });
  const base = `http://127.0.0.1:${server.address().port}/api/v1/setup`;
  assert.equal((await fetch(base)).status, 401);
  const headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };
  const view = await (await fetch(base, { headers })).json();
  const change = { kind: 'connection', mode: 'create', revision: view.revision, connection: { id: 'new', provider: 'anthropic' }, apiKey: 'test-key-never-returned' };
  const response = await fetch(base, { method: 'POST', headers, body: JSON.stringify(change) });
  assert.equal(response.status, 200);
  assert.ok(!(await response.text()).includes(change.apiKey));
  assert.equal((await fetch(base, { method: 'POST', headers, body: JSON.stringify(change) })).status, 409);
  const doc = await (await fetch(`http://127.0.0.1:${server.address().port}/api/v1/openapi.json`)).json();
  assert.ok(doc.paths['/api/v1/setup']);
});

test('editing multiple base agents preserves previous overlay and clears scope without mutating source objects', t => {
  const h = harness(t);
  const saved = h.setup.save(SetupChangeSchema.parse({ kind: 'agent', mode: 'edit', expectedId: 'old', revision: h.setup.view().revision,
    agent: { id: 'old', role: 'edited', capabilities: ['develop'], engine: 'claude-code', provider: 'anthropic', model: 'm', projects: null, connectionId: null } }));
  assert.equal(saved.agents[0].projects, undefined);
  assert.equal(saved.agents[0].prompt, 'keep this');
  assert.equal(h.source.agents[0].projects[0], 'p');
  const loaded = h.setup.view();
  assert.equal(loaded.agents[0].projects, undefined);
});

test('external base file changes cause conflict and restart-required state', t => {
  const h = harness(t); const first = h.setup.view();
  writeFileSync(h.path, JSON.stringify({ ...h.source, eventRetention: 1001 }, null, 2));
  assert.equal(h.setup.view().restartRequired, true);
  assert.throws(() => h.setup.save(SetupChangeSchema.parse({ kind: 'agent', mode: 'edit', expectedId: 'old', revision: first.revision,
    agent: { id: 'old', role: 'test', capabilities: ['develop'], engine: 'claude-code', provider: 'anthropic', model: 'm' } })), /别处修改/);
});

test('setup rejects key name collisions and removes unused managed secrets when switching to environment credentials', t => {
  const h = harness(t);
  const collisionService = new SetupService(h.path, h.active, 'disabled', { AGENT_OS_CONNECTION_RELAY_A_KEY: 'external-value' });
  assert.throws(() => collisionService.save(SetupChangeSchema.parse({ kind: 'connection', mode: 'create', revision: collisionService.view().revision,
    connection: { id: 'relay-a', provider: 'anthropic' }, apiKey: 'must-not-overwrite' })), /变量名已被其他配置使用/);
  const a = h.setup.save(SetupChangeSchema.parse({ kind: 'connection', mode: 'create', revision: h.setup.view().revision, connection: { id: 'relay-a', provider: 'anthropic' }, apiKey: 'first-test-key' }));
  h.setup.save(SetupChangeSchema.parse({ kind: 'connection', mode: 'edit', expectedId: 'relay-a', revision: a.revision, connection: { id: 'relay-a', provider: 'anthropic', apiKeyEnv: 'EXTERNAL_KEY' } }));
  assert.ok(!readFileSync(join(h.active.dataDir, 'desktop-setup.json'), 'utf8').includes('first-test-key'));
});

test('clearing relay URL and auth restores provider defaults without altering the base config', t => {
  const h = harness(t);
  const first = h.setup.save(SetupChangeSchema.parse({ kind: 'connection', mode: 'create', revision: h.setup.view().revision,
    connection: { id: 'relay', provider: 'anthropic', baseUrl: 'https://relay.example', auth: 'bearer', apiKeyEnv: 'KEY' } }));
  const reset = h.setup.save(SetupChangeSchema.parse({ kind: 'connection', mode: 'edit', expectedId: 'relay', revision: first.revision,
    connection: { id: 'relay', provider: 'anthropic', baseUrl: null, auth: null } }));
  assert.equal(reset.connections[0].baseUrl, undefined);
  assert.equal(reset.connections[0].auth, undefined);
});

test('a project with work history cannot be redirected to another repository or workspace', t => {
  const h = harness(t); const original = h.setup.view();
  const project = { id: 'p', name: 'p', workspaceDir: h.dir, limitUsd: 2, repositoryUrl: 'https://github.com/other/repo', baseBranch: 'main' };
  assert.throws(() => h.setup.save(SetupChangeSchema.parse({ kind: 'project', mode: 'edit', expectedId: 'p', revision: original.revision, project })), /已有任务/);
  project.repositoryUrl = 'https://github.com/org/repo'; project.workspaceDir = join(h.dir, 'other');
  assert.throws(() => h.setup.save(SetupChangeSchema.parse({ kind: 'project', mode: 'edit', expectedId: 'p', revision: original.revision, project })), /已有任务/);
});

test('disable and re-enable Issue intake restores the original rules after reload', async t => {
  const h = harness(t);
  const project = { id: 'p', name: 'old', workspaceDir: h.dir, limitUsd: 2, repositoryUrl: 'https://github.com/org/repo', baseBranch: 'main' };
  const save = enabled => h.setup.save(SetupChangeSchema.parse({ kind: 'project', mode: 'edit', expectedId: 'p', revision: h.setup.view().revision, project: { ...project, issuesEnabled: enabled } }));
  save(false);
  assert.equal((await loadTaskCenterConfig(h.path)).projects[0].issues, undefined);
  h.setup.save(SetupChangeSchema.parse({ kind: 'project', mode: 'edit', expectedId: 'p', revision: h.setup.view().revision, project }));
  assert.equal((await loadTaskCenterConfig(h.path)).projects[0].issues, undefined);
  save(true);
  assert.equal((await loadTaskCenterConfig(h.path)).projects[0].issues.goal, 'keep-this-goal');
});

test('creation cannot overwrite and editing requires an existing unchanged identity', t => {
  const h = harness(t);
  const examples = [
    ['connection', { id: 'c', provider: 'anthropic', apiKeyEnv: 'KEY' }],
    ['agent', { id: 'old', role: 'role', capabilities: ['develop'], engine: 'claude-code', provider: 'anthropic', model: 'm' }],
    ['project', { id: 'p', name: 'p', workspaceDir: h.dir, limitUsd: 2, repositoryUrl: 'https://github.com/org/repo', baseBranch: 'main' }],
  ];
  const connection = examples[0];
  h.setup.save(SetupChangeSchema.parse({ kind: connection[0], mode: 'create', revision: h.setup.view().revision, [connection[0]]: connection[1] }));
  for (const [kind, item] of examples) {
    const revision = h.setup.view().revision;
    assert.throws(() => h.setup.save(SetupChangeSchema.parse({ kind, mode: 'create', revision, [kind]: item })), /已存在/);
    assert.throws(() => h.setup.save(SetupChangeSchema.parse({ kind, mode: 'edit', expectedId: 'other', revision, [kind]: item })), /不能更改 ID/);
    assert.throws(() => h.setup.save(SetupChangeSchema.parse({ kind, mode: 'edit', expectedId: 'missing', revision, [kind]: { ...item, id: 'missing' } })), /不存在/);
  }
});

test('repository-less projects can update budget without inventing a repository', async t => {
  const h = harness(t);
  h.source.projects[0].repository = undefined;
  h.source.projects[0].issues = undefined;
  writeFileSync(h.path, JSON.stringify(h.source));
  const setup = new SetupService(h.path, parseTaskCenterConfig(h.source, process.cwd()), 'disabled');
  setup.save(SetupChangeSchema.parse({ kind: 'project', mode: 'edit', expectedId: 'p', revision: setup.view().revision,
    project: { id: 'p', name: 'old', workspaceDir: h.dir, limitUsd: 4, repositoryUrl: '', baseBranch: 'main', issuesEnabled: false } }));
  const project = (await loadTaskCenterConfig(h.path)).projects[0];
  assert.equal(project.repository, undefined);
  assert.equal(project.budget.limitUsd, 4);
});

test('intake candidates, cursor or state each protect project identity', async t => {
  const { projectHasHistory } = await import('../src/task-center/setup.ts');
  const none = { listWorkItems: () => [], listCandidates: () => [], intakeCursor: () => undefined, getIntakeState: () => undefined };
  assert.equal(projectHasHistory(none, 'p'), false);
  for (const [name, result] of [['listWorkItems', [{}]], ['listCandidates', [{}]], ['intakeCursor', 'cursor'], ['getIntakeState', {}]]) {
    assert.equal(projectHasHistory({ ...none, [name]: () => result }, 'p'), true, name);
  }
});


test('real intake cursor prevents changing project repository without any work items', async t => {
  const h = harness(t); const db = openDatabase(join(h.dir, 'history.db')).db; t.after(() => db.close());
  const store = new TaskStore(db); store.setIntakeCursor('p', '2026-01-01T00:00:00Z');
  const { projectHasHistory } = await import('../src/task-center/setup.ts');
  const setup = new SetupService(h.path, h.active, 'disabled', {}, undefined, id => projectHasHistory(store, id));
  assert.throws(() => setup.save(SetupChangeSchema.parse({ kind: 'project', mode: 'edit', expectedId: 'p', revision: setup.view().revision,
    project: { id: 'p', name: 'old', workspaceDir: h.dir, limitUsd: 2, repositoryUrl: 'https://github.com/new/repo', baseBranch: 'main' } })), /收录记录/);
});

test('project discussion alone protects repository identity before any work item exists',async t=>{
 const h=harness(t),db=openDatabase(join(h.dir,'discussion-history.db')).db;t.after(()=>db.close());
 const store=new TaskStore(db);store.postProjectDiscussion('p','只讨论，尚未创建工作项');
 const {projectHasHistory}=await import('../src/task-center/setup.ts');assert.equal(projectHasHistory(store,'p'),true);assert.equal(store.listWorkItems('p').length,0);
 const setup=new SetupService(h.path,h.active,'disabled',{},undefined,id=>projectHasHistory(store,id));
 assert.throws(()=>setup.save(SetupChangeSchema.parse({kind:'project',mode:'edit',expectedId:'p',revision:setup.view().revision,
 project:{id:'p',name:'old',workspaceDir:h.dir,limitUsd:2,repositoryUrl:'https://github.com/new/repo',baseBranch:'main'}})),/项目对话/);
});
