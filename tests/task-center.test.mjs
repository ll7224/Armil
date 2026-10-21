import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { openDatabase, LATEST_SCHEMA_VERSION } from '../src/task-center/db.ts';
import { TaskStore } from '../src/task-center/store.ts';
import { TaskScheduler } from '../src/task-center/scheduler.ts';
import { createMockExecutor } from '../src/task-center/executor.ts';
import { createTaskCenterServer } from '../src/task-center/http.ts';
import { parseTaskCenterConfig } from '../src/task-center/config.ts';

const project = { id: 'sandbox-a', name: '沙箱 A', workspaceDir: process.cwd() };
const leaseMs = 90_000;

function tempDbPath(t) {
  const dir = mkdtempSync(join(tmpdir(), 'task-center-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return join(dir, 'task-center.db');
}

function newWorkItem(store) {
  return store.createWorkItem({ projectId: project.id, template: 'standalone-test', title: '跑一遍冒烟测试', goal: '确认首页可访问' });
}

function scheduler(store, executor = createMockExecutor(1), owner = 'core-test') {
  return new TaskScheduler(store, executor, [project], { owner, leaseMs, pollIntervalMs: 10 });
}

async function listen(server) {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  return `http://127.0.0.1:${server.address().port}`;
}

test('empty database migrates to the latest schema without a backup', t => {
  const { db, backupPath } = openDatabase(tempDbPath(t));
  t.after(() => db.close());
  assert.equal(db.prepare('PRAGMA user_version').get().user_version, LATEST_SCHEMA_VERSION);
  assert.equal(backupPath, undefined);
});

test('migrating a database that already holds data backs it up first', t => {
  const path = tempDbPath(t);
  const legacy = new DatabaseSync(path);
  legacy.exec('CREATE TABLE legacy (v TEXT); INSERT INTO legacy VALUES (\'keep\');');
  legacy.close();

  const { db, backupPath } = openDatabase(path);
  t.after(() => db.close());
  assert.ok(backupPath && existsSync(backupPath));
  const backup = new DatabaseSync(backupPath);
  assert.equal(backup.prepare('SELECT v FROM legacy').get().v, 'keep');
  backup.close();
});

test('a manually published work item runs claim → execute → complete through every stage', async t => {
  const { db } = openDatabase(tempDbPath(t));
  t.after(() => db.close());
  const store = new TaskStore(db);
  const item = newWorkItem(store);
  assert.deepEqual(store.listStageTasks(item.id).map(s => s.status), ['ready', 'blocked', 'blocked']);

  const runner = scheduler(store);
  while (await runner.runOnce());

  assert.equal(store.getWorkItem(item.id).status, 'completed');
  const stages = store.listStageTasks(item.id);
  assert.deepEqual(stages.map(s => s.status), ['completed', 'completed', 'completed']);
  assert.deepEqual(stages.map(s => s.result), ['模拟执行完成：classify', '模拟执行完成：test', '模拟执行完成：report']);
  assert.ok(stages.every(s => s.attempts === 1 && s.leaseExpiresAt === undefined));
});

test('two connections racing to claim the same stage: exactly one wins', t => {
  const path = tempDbPath(t);
  const a = openDatabase(path).db;
  const b = new DatabaseSync(path);
  t.after(() => { a.close(); b.close(); });
  const storeA = new TaskStore(a);
  const storeB = new TaskStore(b);
  const [stage] = storeA.listStageTasks(newWorkItem(storeA).id);

  const results = [storeA.claimStage(stage.id, 'core-a', leaseMs), storeB.claimStage(stage.id, 'core-b', leaseMs)];
  assert.equal(results.filter(Boolean).length, 1);
  assert.equal(storeA.getStageTask(stage.id).owner, 'core-a');
  assert.equal(storeB.claimNext('core-b', leaseMs), undefined);
});

test('an expired lease can be taken over and the stale owner can no longer complete', t => {
  const { db } = openDatabase(tempDbPath(t));
  t.after(() => db.close());
  let now = 1_000_000;
  const store = new TaskStore(db, () => now);
  const [stage] = store.listStageTasks(newWorkItem(store).id);

  assert.ok(store.claimStage(stage.id, 'core-old', leaseMs));
  assert.equal(store.claimStage(stage.id, 'core-new', leaseMs), undefined);
  now += leaseMs + 1;
  const takeover = store.claimStage(stage.id, 'core-new', leaseMs);
  assert.equal(takeover.owner, 'core-new');
  assert.equal(takeover.attempts, 2);

  assert.equal(store.renewLease(stage.id, 'core-old', leaseMs), false);
  assert.equal(store.completeStage(stage.id, 'core-old', 'stale'), false);
  assert.equal(store.completeStage(stage.id, 'core-new', 'fresh'), true);
  assert.equal(store.getStageTask(stage.id).result, 'fresh');
});

test('a failing stage fails the work item and leaves later stages blocked', async t => {
  const { db } = openDatabase(tempDbPath(t));
  t.after(() => db.close());
  const store = new TaskStore(db);
  const item = newWorkItem(store);
  const failing = { run: async () => { throw new Error('CLI 退出码 1'); } };

  assert.equal(await scheduler(store, failing).runOnce(), true);
  assert.equal(store.getWorkItem(item.id).status, 'failed');
  const stages = store.listStageTasks(item.id);
  assert.deepEqual(stages.map(s => s.status), ['failed', 'blocked', 'blocked']);
  assert.equal(stages[0].error, 'CLI 退出码 1');
});

test('HTTP API publishes a work item and still reports the real state after a core restart', async t => {
  const path = tempDbPath(t);
  let { db } = openDatabase(path);
  let store = new TaskStore(db);
  let server = createTaskCenterServer(store, [project]);
  let base = await listen(server);

  const created = await fetch(`${base}/api/v1/work-items`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ projectId: project.id, title: '冒烟测试', goal: '确认首页可访问' }),
  });
  assert.equal(created.status, 201);
  const { id, template, stages } = await created.json();
  assert.equal(template, 'standalone-test');
  assert.equal(stages.length, 3);

  const runner = scheduler(store);
  while (await runner.runOnce());
  await new Promise(resolve => server.close(resolve));
  db.close();

  ({ db } = openDatabase(path));
  t.after(() => db.close());
  store = new TaskStore(db);
  server = createTaskCenterServer(store, [project]);
  t.after(() => server.close());
  base = await listen(server);

  const fetched = await (await fetch(`${base}/api/v1/work-items/${id}`)).json();
  assert.equal(fetched.status, 'completed');
  assert.deepEqual(fetched.stages.map(s => s.status), ['completed', 'completed', 'completed']);
  const list = await (await fetch(`${base}/api/v1/work-items?projectId=${project.id}`)).json();
  assert.deepEqual(list.workItems.map(w => w.id), [id]);
});

test('HTTP API rejects invalid input with a clear error', async t => {
  const { db } = openDatabase(tempDbPath(t));
  const server = createTaskCenterServer(new TaskStore(db), [project]);
  t.after(() => { server.close(); db.close(); });
  const base = await listen(server);
  const post = body => fetch(`${base}/api/v1/work-items`, { method: 'POST', headers: { 'content-type': 'application/json' }, body });

  const unknownProject = await post(JSON.stringify({ projectId: 'nope', title: 'x', goal: 'y' }));
  assert.equal(unknownProject.status, 400);
  assert.match((await unknownProject.json()).error, /项目未配置/);

  const missingGoal = await post(JSON.stringify({ projectId: project.id, title: 'x' }));
  assert.equal(missingGoal.status, 400);
  assert.match((await missingGoal.json()).error, /goal/);

  assert.equal((await post('{not json')).status, 400);
  assert.equal((await fetch(`${base}/api/v1/work-items/missing`)).status, 404);
});

test('config rejects duplicate project ids', () => {
  assert.throws(
    () => parseTaskCenterConfig({ projects: [project, project] }, process.cwd()),
    /项目 id 重复/,
  );
});
