import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { openDatabase, LATEST_SCHEMA_VERSION, MIGRATIONS } from '../src/task-center/db.ts';
import { CoreLock, processStartedAt } from '../src/task-center/core-lock.ts';
import { AgentRegistry } from '../src/task-center/agents.ts';
import { TaskStore } from '../src/task-center/store.ts';
import { TaskScheduler } from '../src/task-center/scheduler.ts';
import { createMockExecutor } from '../src/task-center/executor.ts';
import { createTaskCenterServer } from '../src/task-center/http.ts';
import { parseTaskCenterConfig } from '../src/task-center/config.ts';
import { AdminTokenStore } from '../src/task-center/auth.ts';
import { WorkItemDetailSchema, SnapshotSchema, TaskEventSchema, ResetEventSchema } from '../src/task-center/api-contract.ts';

const project = { id: 'sandbox-a', name: '沙箱 A', workspaceDir: process.cwd(), maxConcurrency: 1 };
const leaseMs = 90_000;

/** 测试用 Agent：能执行全部能力、参与两个测试项目，并发足够大以免干扰调度相关断言 */
const testAgents = new AgentRegistry([{
  id: 'worker', role: '万能测试员', capabilities: ['classify', 'test', 'report', 'develop', 'product'],
  engine: 'claude-code', provider: 'anthropic', model: 'claude-test', skills: [],
  projects: ['sandbox-a', 'sandbox-b'], maxConcurrency: 99,
}], [
  { id: 'sandbox-a', name: 'A', workspaceDir: process.cwd(), maxConcurrency: 1, models: {} },
  { id: 'sandbox-b', name: 'B', workspaceDir: process.cwd(), maxConcurrency: 1, models: {} },
]);

function tempDbPath(t) {
  const dir = mkdtempSync(join(tmpdir(), 'task-center-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return join(dir, 'task-center.db');
}

function newWorkItem(store) {
  return store.createWorkItem({ projectId: project.id, template: 'standalone-test', title: '跑一遍冒烟测试', goal: '确认首页可访问' });
}

function scheduler(store, executor = createMockExecutor(1), owner = 'core-test') {
  return new TaskScheduler(store, executor, [project], { agents: testAgents, owner, leaseMs, pollIntervalMs: 10 });
}

function serve(t, db, options = {}) {
  const store = new TaskStore(db);
  const tokens = new AdminTokenStore(db);
  const token = tokens.issue();
  const server = createTaskCenterServer({ store, tokens, projects: [project], ...options });
  t.after(() => { server.closeAllConnections(); server.close(); });
  return { store, tokens, token, server };
}

function authed(token, init = {}) {
  return { ...init, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', ...init.headers } };
}

/** Minimal SSE reader: collects frames until `until(frames)` is true, then aborts the connection. */
async function readSse(url, headers, until) {
  const abort = new AbortController();
  const res = await fetch(url, { headers, signal: abort.signal });
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type'), /text\/event-stream/);
  const frames = [];
  let buffer = '';
  const decoder = new TextDecoder();
  const timeout = setTimeout(() => abort.abort(), 5_000);
  try {
    for await (const chunk of res.body) {
      buffer += decoder.decode(chunk, { stream: true });
      let index;
      while ((index = buffer.indexOf('\n\n')) >= 0) {
        const raw = buffer.slice(0, index);
        buffer = buffer.slice(index + 2);
        const frame = {};
        for (const line of raw.split('\n')) {
          const match = /^(id|event|data): (.*)$/.exec(line);
          if (match) frame[match[1]] = match[2];
        }
        if (frame.data) frames.push({ ...frame, data: JSON.parse(frame.data) });
      }
      if (until(frames)) break;
    }
  } catch (error) {
    if (error.name !== 'AbortError') throw error;
  } finally {
    clearTimeout(timeout);
    abort.abort();
  }
  return frames;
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

test('v47 migration preserves cockpit data and accepts agy permission modes', t => {
  const path = tempDbPath(t);
  const legacy = new DatabaseSync(path);
  for (const migration of MIGRATIONS.filter(item => item.version <= 46)) legacy.exec(migration.sql);
  legacy.exec(`PRAGMA user_version=46;
    INSERT INTO work_items(id, project_id, template, title, goal, status, created_at, updated_at, permission_mode)
      VALUES ('agy-item', 'sandbox-a', 'session', 'agy', 'g', 'pending', '2026-11-21', '2026-11-21', 'default');`);
  legacy.close();
  const { db } = openDatabase(path);
  t.after(() => db.close());
  assert.equal(db.prepare('PRAGMA user_version').get().user_version, LATEST_SCHEMA_VERSION);
  db.prepare("UPDATE work_items SET permission_mode='accept-edits' WHERE id='agy-item'").run();
  db.prepare("INSERT INTO interventions(source_key, project_id, work_item_id, category, subtype, permission_mode, actor, created_at) VALUES ('agy:mode', 'sandbox-a', 'agy-item', 'called', 'approval', 'plan', 'admin', '2026-11-21')").run();
  assert.equal(db.prepare("SELECT permission_mode FROM interventions WHERE source_key='agy:mode'").get().permission_mode, 'plan');
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
});

test('v48 migration preserves intervention correction chains and accepts Codex policies', t => {
  const path = tempDbPath(t);
  const legacy = new DatabaseSync(path);
  for (const migration of MIGRATIONS.filter(item => item.version <= 47)) legacy.exec(migration.sql);
  legacy.exec(`PRAGMA user_version=47;
    INSERT INTO work_items(id, project_id, template, title, goal, status, created_at, updated_at, permission_mode)
      VALUES ('codex-item', 'sandbox-a', 'session', 'Codex', 'g', 'pending', '2026-11-21', '2026-11-21', 'auto');
    INSERT INTO interventions(id, source_key, project_id, work_item_id, category, subtype, permission_mode, actor, created_at, supersedes_id)
      VALUES (41, 'original', 'sandbox-a', 'codex-item', 'called', 'answer', 'auto', 'admin', '2026-11-21', NULL),
        (42, 'corrected', 'sandbox-a', 'codex-item', 'proactive', 'rework', 'auto', 'admin', '2026-11-21', 41);`);
  legacy.close();
  const { db, backupPath } = openDatabase(path); t.after(() => db.close());
  assert.ok(backupPath && existsSync(backupPath));
  assert.equal(db.prepare("SELECT supersedes_id FROM interventions WHERE id=42").get().supersedes_id, 41);
  db.prepare("UPDATE work_items SET permission_mode='on-request' WHERE id='codex-item'").run();
  const added = db.prepare("INSERT INTO interventions(source_key, project_id, work_item_id, category, subtype, permission_mode, actor, created_at) VALUES ('codex:mode', 'sandbox-a', 'codex-item', 'called', 'approval', 'never', 'admin', '2026-11-21')").run();
  assert.ok(Number(added.lastInsertRowid) > 42);
  assert.equal(db.prepare("SELECT permission_mode FROM work_items WHERE id='codex-item'").get().permission_mode, 'on-request');
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
});

test('v49 migration preserves old sessions and persists unique handoff lineage across reopening', t => {
  const path = tempDbPath(t); const legacy = new DatabaseSync(path);
  for (const migration of MIGRATIONS.filter(item => item.version <= 48)) legacy.exec(migration.sql);
  legacy.exec(`PRAGMA user_version=48;
    INSERT INTO work_items(id, project_id, template, title, goal, status, created_at, updated_at, permission_mode)
      VALUES ('source', 'sandbox-a', 'session', 'source', 'original goal', 'pending', '2026-11-21', '2026-11-21', 'dontAsk');`);
  legacy.close();
  const { db, backupPath } = openDatabase(path);
  assert.ok(backupPath && existsSync(backupPath));
  assert.equal(db.prepare("SELECT goal, session_source FROM work_items WHERE id='source'").get().goal, 'original goal');
  assert.equal(db.prepare("SELECT session_source FROM work_items WHERE id='source'").get().session_source, null);
  const source = { requestId: 'bd311122-628a-4652-96e7-d393a3b5ff6e', workItemId: 'source', stageId: 'source-stage', attempt: 1, round: 2, controlVersion: 1,
    agentId: 'claude', tree: 'a'.repeat(40), commit: 'b'.repeat(40), instruction: 'independent review' };
  const insert = db.prepare("INSERT INTO work_items(id, project_id, template, title, goal, status, created_at, updated_at, session_source) VALUES (?, 'sandbox-a', 'session', 'target', 'context', 'pending', '2026-11-21', '2026-11-21', ?)");
  insert.run('target', JSON.stringify(source));
  assert.throws(() => insert.run('duplicate', JSON.stringify(source)), /UNIQUE/);
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
  db.close();
  const { db: reopened } = openDatabase(path); t.after(() => reopened.close());
  assert.deepEqual(new TaskStore(reopened).getWorkItem('target').sessionSource, source);
  assert.equal(new TaskStore(reopened).getWorkItem('source').permissionMode, 'dontAsk');
});

test('v50 migration preserves legacy permission modes and accepts bypassPermissions and untrusted', t => {
  const path = tempDbPath(t); const legacy = new DatabaseSync(path);
  for (const migration of MIGRATIONS.filter(item => item.version <= 49)) legacy.exec(migration.sql);
  legacy.exec(`PRAGMA user_version=49;
    INSERT INTO work_items(id, project_id, template, title, goal, status, created_at, updated_at, permission_mode)
      VALUES ('legacy-on-request', 'sandbox-a', 'session', 'codex', 'g', 'pending', '2026-11-22', '2026-11-22', 'on-request');`);
  legacy.close();
  const { db, backupPath } = openDatabase(path); t.after(() => db.close());
  assert.ok(backupPath && existsSync(backupPath));
  assert.equal(db.prepare('PRAGMA user_version').get().user_version, LATEST_SCHEMA_VERSION);
  assert.equal(db.prepare("SELECT permission_mode FROM work_items WHERE id='legacy-on-request'").get().permission_mode, 'on-request');
  db.prepare("UPDATE work_items SET permission_mode='bypassPermissions' WHERE id='legacy-on-request'").run();
  db.prepare("INSERT INTO work_items(id, project_id, template, title, goal, status, created_at, updated_at, permission_mode) VALUES ('untrusted-item', 'sandbox-a', 'session', 'codex', 'g', 'pending', '2026-11-23', '2026-11-23', 'untrusted')").run();
  db.prepare("INSERT INTO interventions(source_key, project_id, work_item_id, category, subtype, permission_mode, actor, created_at) VALUES ('v50:bypass', 'sandbox-a', 'legacy-on-request', 'called', 'tool_approval', 'bypassPermissions', 'admin', '2026-11-23')").run();
  db.prepare("INSERT INTO interventions(source_key, project_id, work_item_id, category, subtype, permission_mode, actor, created_at) VALUES ('v50:untrusted', 'sandbox-a', 'untrusted-item', 'called', 'tool_approval', 'untrusted', 'admin', '2026-11-23')").run();
  assert.equal(db.prepare("SELECT permission_mode FROM work_items WHERE id='legacy-on-request'").get().permission_mode, 'bypassPermissions');
  assert.equal(db.prepare("SELECT permission_mode FROM interventions WHERE source_key='v50:bypass'").get().permission_mode, 'bypassPermissions');
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
});

test('v51 migration adds work_items.model preserving existing items and accepts custom model strings', t => {
  const path = tempDbPath(t); const legacy = new DatabaseSync(path);
  for (const migration of MIGRATIONS.filter(item => item.version <= 50)) legacy.exec(migration.sql);
  legacy.exec(`PRAGMA user_version=50;
    INSERT INTO work_items(id, project_id, template, title, goal, status, created_at, updated_at, permission_mode)
      VALUES ('old-item', 'sandbox-a', 'session', 'old', 'g', 'pending', '2026-11-23', '2026-11-23', 'auto');`);
  legacy.close();
  const { db, backupPath } = openDatabase(path); t.after(() => db.close());
  assert.ok(backupPath && existsSync(backupPath));
  assert.equal(db.prepare('PRAGMA user_version').get().user_version, LATEST_SCHEMA_VERSION);
  const store = new TaskStore(db);
  assert.equal(store.getWorkItem('old-item').model, undefined);
  const created = store.createWorkItem({
    projectId: 'sandbox-a', template: 'session', title: 'custom-model', goal: 'run',
    model: 'claude-opus-5-5[1m]', permissionMode: 'auto', requestedAgents: { develop: 'claude' },
  });
  assert.equal(created.model, 'claude-opus-5-5[1m]');
  assert.equal(store.getWorkItem(created.id).model, 'claude-opus-5-5[1m]');
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
});

test('migration refuses to modify a live older schema, and token access cannot migrate it', t => {
  const path = tempDbPath(t);
  const legacy = new DatabaseSync(path);
  t.after(() => legacy.close());
  const prior = LATEST_SCHEMA_VERSION - 1;
  for (const migration of MIGRATIONS.filter(m => m.version <= prior)) legacy.exec(migration.sql);
  legacy.exec(`PRAGMA user_version=${prior}`);
  const lock = new CoreLock(legacy, 'old-core', leaseMs);
  lock.acquire();
  const oldColumns = legacy.prepare('PRAGMA table_info(stage_tasks)').all().map(row => row.name);
  assert.throws(() => openDatabase(path, { leaseMs }), /另一个任务中心核心正在使用/);
  assert.throws(() => openDatabase(path, { currentOnly: true }), /不兼容/);
  assert.equal(legacy.prepare('PRAGMA user_version').get().user_version, prior);
  assert.deepEqual(legacy.prepare('PRAGMA table_info(stage_tasks)').all().map(row => row.name), oldColumns);
  assert.equal(lock.heartbeat(), true);
  lock.release();
  const { db, backupPath } = openDatabase(path, { leaseMs });
  assert.ok(backupPath);
  assert.equal(db.prepare('PRAGMA user_version').get().user_version, LATEST_SCHEMA_VERSION);
  db.close();
});

test('an older binary cannot open a newer database for writing', t => {
  const path = tempDbPath(t);
  const db = new DatabaseSync(path);
  db.exec(`PRAGMA user_version=${LATEST_SCHEMA_VERSION + 1}`);
  db.close();
  assert.throws(() => openDatabase(path), /不兼容/);
  assert.throws(() => openDatabase(path, { currentOnly: true }), /不兼容/);
});

test('v22 ledger migration preserves costs and blocks without inventing provider attribution', t => {
  const path=tempDbPath(t);const legacy=new DatabaseSync(path);
  for(const migration of MIGRATIONS.filter(item=>item.version<=22)) legacy.exec(migration.sql);
  legacy.exec(`PRAGMA user_version=22;
    INSERT INTO model_usage (project_id,provider,model,status_code,input_tokens,output_tokens,cache_read_tokens,cache_write_tokens,cost_micros,metering,created_at) VALUES ('sandbox-a','anthropic','m',200,5,2,3,4,123,'metered','2026-01-01');
    INSERT INTO model_blocks VALUES ('sandbox-a','anthropic','paused','2026-01-01');`);
  legacy.close();
  const {db,backupPath}=openDatabase(path);t.after(()=>db.close());
  const backup=new DatabaseSync(backupPath);assert.equal(backup.prepare('PRAGMA user_version').get().user_version,22);backup.close();
  const usageRow = db.prepare('SELECT cost_micros, connection_id FROM model_usage WHERE project_id = ?').get('sandbox-a');
  assert.equal(usageRow.cost_micros, 123);
  assert.equal(usageRow.connection_id, null);
  assert.equal(db.prepare('SELECT reason FROM model_blocks').get().reason,'paused','old blocks are kept for audit');
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(),[]);
});

test('a manually published work item runs claim → execute → complete through every stage', async t => {
  const { db } = openDatabase(tempDbPath(t));
  t.after(() => db.close());
  const store = new TaskStore(db);
  const item = newWorkItem(store);
  assert.deepEqual(store.listStageTasks(item.id).map(s => s.status), ['ready', 'blocked']);

  const runner = scheduler(store);
  await runner.runUntilIdle();

  assert.equal(store.getWorkItem(item.id).status, 'completed');
  const stages = store.listStageTasks(item.id);
  assert.deepEqual(stages.map(s => s.status), ['completed', 'completed']);
  assert.deepEqual(stages.map(s => s.result), ['模拟执行完成：test\nTEST_RESULT: PASS', '模拟执行完成：report']);
  assert.ok(stages.every(s => s.agentId === 'worker'));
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
  const failing = { run: async () => { throw new Error('CLI 退出码 1'); }, inspectInterrupted: async () => ({ kind: 'restart' }) };

  await scheduler(store, failing).runUntilIdle();
  assert.equal(store.getWorkItem(item.id).status, 'failed');
  const stages = store.listStageTasks(item.id);
  assert.deepEqual(stages.map(s => s.status), ['failed', 'blocked']);
  assert.equal(stages[0].error, 'CLI 退出码 1');
});

test('HTTP API publishes a work item and still reports the real state after a core restart', async t => {
  const path = tempDbPath(t);
  let { db } = openDatabase(path);
  let { store, server, token } = serve(t, db);
  let base = await listen(server);

  const created = await fetch(`${base}/api/v1/work-items`, authed(token, {
    method: 'POST',
    body: JSON.stringify({ projectId: project.id, template: 'standalone-test', title: '冒烟测试', goal: '确认首页可访问' }),
  }));
  assert.equal(created.status, 201);
  const body = WorkItemDetailSchema.parse(await created.json());
  const { id, template, stages } = body;
  assert.equal(template, 'standalone-test');
  assert.equal(stages.length, 2);

  const runner = scheduler(store);
  await runner.runUntilIdle();
  await new Promise(resolve => server.close(resolve));
  db.close();

  ({ db } = openDatabase(path));
  t.after(() => db.close());
  const tokens = new AdminTokenStore(db);
  assert.equal(tokens.verify(token), true, 'token survives a restart');
  store = new TaskStore(db);
  server = createTaskCenterServer({ store, tokens, projects: [project] });
  t.after(() => server.close());
  base = await listen(server);

  const fetched = WorkItemDetailSchema.parse(await (await fetch(`${base}/api/v1/work-items/${id}`, authed(token))).json());
  assert.equal(fetched.status, 'completed');
  assert.deepEqual(fetched.stages.map(s => s.status), ['completed', 'completed']);
  const list = await (await fetch(`${base}/api/v1/work-items?projectId=${project.id}`, authed(token))).json();
  assert.deepEqual(list.workItems.map(w => w.id), [id]);
});

test('HTTP API rejects invalid input with a clear error', async t => {
  const { db } = openDatabase(tempDbPath(t));
  t.after(() => db.close());
  const { server, token } = serve(t, db);
  const base = await listen(server);
  const post = body => fetch(`${base}/api/v1/work-items`, authed(token, { method: 'POST', body }));

  const unknownProject = await post(JSON.stringify({ projectId: 'nope', title: 'x', goal: 'y' }));
  assert.equal(unknownProject.status, 400);
  assert.match((await unknownProject.json()).error, /项目未配置/);

  const missingGoal = await post(JSON.stringify({ projectId: project.id, title: 'x' }));
  assert.equal(missingGoal.status, 400);
  assert.match((await missingGoal.json()).error, /goal/);

  assert.equal((await post('{not json')).status, 400);
  assert.equal((await fetch(`${base}/api/v1/work-items/missing`, authed(token))).status, 404);
  assert.equal((await fetch(`${base}/api/v1/events?lastEventId=abc`, authed(token))).status, 400);
});

test('config rejects duplicate project ids', () => {
  assert.throws(
    () => parseTaskCenterConfig({ projects: [project, project] }, process.cwd()),
    /项目 id 重复/,
  );
});

test('every endpoint except health and openapi requires a valid admin token', async t => {
  const { db } = openDatabase(tempDbPath(t));
  t.after(() => db.close());
  const { server, token } = serve(t, db);
  const base = await listen(server);

  assert.equal((await fetch(`${base}/api/v1/health`)).status, 200);
  const openapi = await (await fetch(`${base}/api/v1/openapi.json`)).json();
  assert.equal(openapi.openapi, '3.1.0');
  assert.ok(openapi.components.schemas.WorkItemDetail);

  for (const path of ['/api/v1/projects', '/api/v1/work-items', '/api/v1/snapshot', '/api/v1/events']) {
    assert.equal((await fetch(`${base}${path}`)).status, 401, `${path} without token`);
    assert.equal((await fetch(`${base}${path}`, authed('aos_wrong'))).status, 401, `${path} with wrong token`);
  }
  assert.equal((await fetch(`${base}/api/v1/projects`, authed(token))).status, 200);
});

test('rotating the token invalidates the old one immediately, even from another connection', async t => {
  const path = tempDbPath(t);
  const { db } = openDatabase(path);
  t.after(() => db.close());
  const { server, token } = serve(t, db);
  const base = await listen(server);

  const rotated = await fetch(`${base}/api/v1/auth/rotate`, authed(token, { method: 'POST' }));
  const { token: second } = await rotated.json();
  assert.notEqual(second, token);
  assert.equal((await fetch(`${base}/api/v1/projects`, authed(token))).status, 401);
  assert.equal((await fetch(`${base}/api/v1/projects`, authed(second))).status, 200);

  // `pnpm center:token rotate` writes through its own connection while the core keeps running.
  const cli = new DatabaseSync(path);
  const third = new AdminTokenStore(cli).issue();
  cli.close();
  assert.equal((await fetch(`${base}/api/v1/projects`, authed(second))).status, 401);
  assert.equal((await fetch(`${base}/api/v1/projects`, authed(third))).status, 200);

  const stored = db.prepare('SELECT token_hash FROM admin_tokens').all().map(row => row.token_hash);
  assert.ok(stored.every(hash => /^[0-9a-f]{64}$/.test(hash) && ![token, second, third].includes(hash)), 'only hashes are stored');
});

test('SSE replays exactly the events after Last-Event-ID, then streams live ones', async t => {
  const { db } = openDatabase(tempDbPath(t));
  t.after(() => db.close());
  const { store, server, token } = serve(t, db);
  const base = await listen(server);
  const runner = scheduler(store);

  newWorkItem(store);
  await runner.runUntilIdle();
  newWorkItem(store);
  const snapshot = SnapshotSchema.parse(await (await fetch(`${base}/api/v1/snapshot`, authed(token))).json());
  assert.equal(snapshot.seq, store.latestEventSeq());

  await runner.runUntilIdle();
  const missed = store.listEventsAfter(snapshot.seq).map(e => e.seq);
  assert.ok(missed.length > 0);

  const frames = await readSse(
    `${base}/api/v1/events`,
    { authorization: `Bearer ${token}`, 'last-event-id': String(snapshot.seq) },
    frames => {
      if (frames.length === missed.length) store.createWorkItem({ projectId: project.id, template: 'standalone-test', title: '实时', goal: '直播' });
      return frames.some(f => f.event === 'work_item.created');
    },
  );
  const seqs = frames.map(f => Number(f.id));
  assert.deepEqual(seqs.slice(0, missed.length), missed, 'replay has no gaps and no duplicates');
  assert.deepEqual(seqs, [...seqs].sort((a, b) => a - b));
  assert.equal(new Set(seqs).size, seqs.length);
  for (const frame of frames) {
    const event = TaskEventSchema.parse(frame.data);
    assert.equal(event.type, frame.event);
    assert.equal(String(event.seq), frame.id);
  }

  // Applying the replayed events to the snapshot reproduces the core's current board.
  const board = new Map(snapshot.workItems.map(item => [item.id, structuredClone(item)]));
  for (const { data: event } of frames) {
    if (event.type === 'work_item.created') board.set(event.payload.workItem.id, { ...event.payload.workItem, stages: event.payload.stages });
    if (event.type === 'work_item.updated') Object.assign(board.get(event.payload.workItem.id), event.payload.workItem);
    if (event.type === 'stage_task.updated') {
      const item = board.get(event.payload.stageTask.workItemId);
      // 有则更新、无则插入（分类后追加的阶段首次出现就是 stage_task.updated）
      const others = item.stages.filter(stage => stage.id !== event.payload.stageTask.id);
      item.stages = [...others, event.payload.stageTask].sort((a, b) => a.seq - b.seq);
    }
  }
  assert.deepEqual([...board.values()], store.snapshot().workItems);
});

test('SSE tells the client to reload the snapshot when events were pruned or the seq is from the future', async t => {
  const { db } = openDatabase(tempDbPath(t));
  t.after(() => db.close());
  const { store, server, token } = serve(t, db);
  const base = await listen(server);
  const runner = scheduler(store);
  for (let i = 0; i < 3; i++) newWorkItem(store);
  await runner.runUntilIdle();

  const latest = store.latestEventSeq();
  assert.ok(store.pruneEvents(2) > 0);
  const headers = id => ({ authorization: `Bearer ${token}`, 'last-event-id': String(id) });

  const [gap] = await readSse(`${base}/api/v1/events`, headers(1), frames => frames.length > 0);
  assert.equal(gap.event, 'reset');
  assert.deepEqual(ResetEventSchema.parse(gap.data), { reason: 'gap', latestSeq: latest });

  const [ahead] = await readSse(`${base}/api/v1/events`, headers(latest + 5), frames => frames.length > 0);
  assert.deepEqual(ahead.data, { reason: 'ahead', latestSeq: latest });

  const recent = await readSse(`${base}/api/v1/events`, headers(latest - 2), frames => frames.length === 2);
  assert.deepEqual(recent.map(f => Number(f.id)), [latest - 1, latest]);
});

test('an already-connected SSE stream closes after API or database token rotation', async t => {
  const path = tempDbPath(t);
  const { db } = openDatabase(path);
  t.after(() => db.close());
  // 心跳远长于测试：关闭只能来自轮换接口的立即关闭，或定期的令牌核对
  const { store, token, server } = serve(t, db, { heartbeatMs: 60_000, tokenCheckMs: 100 });
  const base = await listen(server);
  /** 打开事件流并在后台读：text 为已收到的内容，ended 在服务端关闭时兑现（带关闭时刻） */
  const open = async admin => {
    const abort = new AbortController();
    t.after(() => abort.abort());
    const res = await fetch(`${base}/api/v1/events`, authed(admin, { signal: abort.signal }));
    const stream = { status: res.status, text: '', closedAt: undefined };
    if (res.status !== 200) return stream;
    const decoder = new TextDecoder();
    stream.ended = (async () => {
      try { for await (const chunk of res.body) stream.text += decoder.decode(chunk, { stream: true }); } catch { /* 测试结束时中止 */ }
      stream.closedAt = Date.now();
    })();
    return stream;
  };
  const waitFor = async (check, what, ms = 5_000) => {
    for (const deadline = Date.now() + ms; !check(); await new Promise(r => setTimeout(r, 10))) {
      if (Date.now() > deadline) throw new Error(`等不到：${what}`);
    }
  };

  const first = await open(token);
  assert.equal(first.status, 200);
  const rotatedAt = Date.now();
  const { token: next } = await (await fetch(`${base}/api/v1/auth/rotate`, authed(token, { method: 'POST' }))).json();
  await first.ended;
  assert.ok(first.closedAt - rotatedAt < 1_000, `the old-token stream closes at once on API rotation (${first.closedAt - rotatedAt} ms)`);
  newWorkItem(store);
  assert.doesNotMatch(first.text, /work_item.created/);

  // 新令牌打开的流不受影响，照常收到事件，也不会被核对关掉
  const second = await open(next);
  assert.equal(second.status, 200);
  newWorkItem(store);
  await waitFor(() => /work_item.created/.test(second.text), 'the new-token stream receives events');
  await new Promise(resolve => setTimeout(resolve, 250));
  assert.equal(second.closedAt, undefined, 'a stream opened with the current token stays open across token checks');

  // 命令行在另一个连接（另一个进程）轮换：快速关闭，不等 60 秒的心跳
  const external = openDatabase(path, { currentOnly: true }).db;
  const externalAt = Date.now();
  try { new AdminTokenStore(external).issue(); } finally { external.close(); }
  await second.ended;
  assert.ok(second.closedAt - externalAt < 1_000, `the stream closes within tokenCheckMs of CLI rotation (${second.closedAt - externalAt} ms)`);
  assert.equal((await open(next)).status, 401);
});

test('config refuses remote listening without TLS', () => {
  assert.throws(
    () => parseTaskCenterConfig({ listen: { host: '0.0.0.0' }, projects: [project] }, process.cwd()),
    /必须配置 listen\.tls/,
  );
  const withTls = parseTaskCenterConfig({ listen: { host: '0.0.0.0', tls: { certPath: 'c.pem', keyPath: 'k.pem' } }, projects: [project] }, '/srv');
  assert.equal(withTls.listen.tls.certPath, '/srv/c.pem');
  assert.equal(parseTaskCenterConfig({ projects: [project] }, process.cwd()).listen.host, '127.0.0.1');
});

const projectB = { id: 'sandbox-b', name: '沙箱 B', workspaceDir: process.cwd(), maxConcurrency: 1 };

function publish(store, projectId, title = '任务') {
  return store.createWorkItem({ projectId, template: 'standalone-test', title, goal: '验证调度' });
}

/** Executor whose runs stay open until released, recording concurrency per project. */
function gatedExecutor() {
  const pending = [];
  const live = new Map();
  const peak = new Map();
  const order = [];
  const executions = new Map();
  const bump = (key, delta) => {
    live.set(key, (live.get(key) ?? 0) + delta);
    peak.set(key, Math.max(peak.get(key) ?? 0, live.get(key)));
  };
  return {
    order, peak, executions, pending,
    async run({ project, stage, signal }) {
      order.push(project.id);
      executions.set(stage.id, (executions.get(stage.id) ?? 0) + 1);
      bump(project.id, 1); bump('*', 1);
      try {
        await new Promise((resolve, reject) => {
          pending.push(resolve);
          signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
        });
        return { output: `done ${stage.stageKey}` };
      } finally {
        bump(project.id, -1); bump('*', -1);
      }
    },
    inspectInterrupted: async () => ({ kind: 'restart' }),
    /** Releases every open run, repeatedly, until the scheduler goes idle. */
    async drain(runner) {
      const idle = runner.runUntilIdle();
      let finished = false;
      idle.then(() => { finished = true; });
      while (!finished) {
        pending.splice(0).forEach(resolve => resolve());
        await new Promise(resolve => setImmediate(resolve));
      }
      await idle;
    },
  };
}

test('projects are served round-robin, so one backlog cannot starve another', async t => {
  const { db } = openDatabase(tempDbPath(t));
  t.after(() => db.close());
  const store = new TaskStore(db);
  for (let i = 0; i < 3; i++) publish(store, project.id, `A${i}`);
  for (let i = 0; i < 3; i++) publish(store, projectB.id, `B${i}`);

  const executor = gatedExecutor();
  const runner = new TaskScheduler(store, executor, [project, projectB], { agents: testAgents, owner: 'core', leaseMs, pollIntervalMs: 10, globalConcurrency: 1 });
  await executor.drain(runner);

  assert.equal(executor.order.length, 12);
  assert.deepEqual(executor.order.slice(0, 6), ['sandbox-a', 'sandbox-b', 'sandbox-a', 'sandbox-b', 'sandbox-a', 'sandbox-b']);
  assert.ok(store.listWorkItems().every(item => item.status === 'completed'));
});

test('project and global concurrency limits both hold', async t => {
  const { db } = openDatabase(tempDbPath(t));
  t.after(() => db.close());
  const store = new TaskStore(db);
  const wide = { ...project, maxConcurrency: 2 };
  for (let i = 0; i < 4; i++) { publish(store, wide.id); publish(store, projectB.id); }

  const executor = gatedExecutor();
  const runner = new TaskScheduler(store, executor, [wide, projectB], { agents: testAgents, owner: 'core', leaseMs, pollIntervalMs: 10, globalConcurrency: 3 });
  await runner.tick();
  assert.deepEqual(runner.running.map(r => r.projectId).sort(), ['sandbox-a', 'sandbox-a', 'sandbox-b']);
  await executor.drain(runner);
  assert.equal(executor.peak.get('sandbox-a'), 2);
  assert.equal(executor.peak.get('sandbox-b'), 1);
  assert.equal(executor.peak.get('*'), 3);

  const tight = gatedExecutor();
  for (let i = 0; i < 2; i++) { publish(store, wide.id); publish(store, projectB.id); }
  const capped = new TaskScheduler(store, tight, [wide, projectB], { agents: testAgents, owner: 'core', leaseMs, pollIntervalMs: 10, globalConcurrency: 2 });
  await capped.tick();
  assert.deepEqual(capped.running.map(r => r.projectId).sort(), ['sandbox-a', 'sandbox-b'], 'global cap shared fairly');
  await tight.drain(capped);
  assert.equal(tight.peak.get('*'), 2);
});

test('a run waiting for a person frees its project, agent and global slots, then counts again when it resumes', async t => {
  const { db } = openDatabase(tempDbPath(t));
  t.after(() => db.close());
  const store = new TaskStore(db);
  const oneSlotAgent = new AgentRegistry([{
    id: 'worker', role: '单并发测试员', capabilities: ['classify', 'test', 'report'], engine: 'claude-code', provider: 'anthropic',
    model: 'claude-test', skills: [], projects: [project.id], maxConcurrency: 1,
  }], [{ ...project, models: {} }]);
  const executor = gatedExecutor();
  const idle = new Map();
  const run = executor.run;
  executor.run = execution => { idle.set(execution.workItem.id, execution.onIdleChange); return run(execution); };
  const runner = new TaskScheduler(store, executor, [project], { agents: oneSlotAgent, owner: 'core', leaseMs, pollIntervalMs: 60_000, globalConcurrency: 1 });
  const [first, second, third] = ['一', '二', '三'].map(title => publish(store, project.id, title));
  const status = item => store.listStageTasks(item.id)[0].status;
  const settle = () => new Promise(resolve => setTimeout(resolve, 20));
  t.after(() => runner.stop());

  runner.start();
  await settle();
  assert.deepEqual([first, second, third].map(status), ['claimed', 'ready', 'ready']);

  // 轮询间隔是一分钟：能马上补位说明是让出名额触发的
  idle.get(first.id)(true);
  idle.get(first.id)(true);
  await settle();
  assert.deepEqual([first, second, third].map(status), ['claimed', 'claimed', 'ready'], '只多放一个，重复上报不重复让名额');
  assert.equal(runner.running.length, 2, '空闲会话仍被认领');
  assert.equal(runner.activeRuns.length, 1);

  // 空闲会话收到消息直接继续，不排队；之后要等两个都让出名额才放新的
  idle.get(first.id)(false);
  assert.equal(runner.activeRuns.length, 2, '允许短暂超过上限');
  idle.get(second.id)(true);
  await settle();
  assert.equal(status(third), 'ready', '仍有一个在干活，不再放新的');
  idle.get(first.id)(true);
  await settle();
  assert.equal(status(third), 'claimed');
});

test('claims left by another core are recovered through inspection and never end up with two owners', async t => {
  const { db } = openDatabase(tempDbPath(t));
  t.after(() => db.close());
  const store = new TaskStore(db);
  const item = publish(store, project.id);
  const [stage] = store.listStageTasks(item.id);
  // Lease still 90 s in the future: the core lock guarantees core-old is dead, so there is no need to wait.
  assert.ok(store.claimStage(stage.id, 'core-old', leaseMs));

  const runner = new TaskScheduler(store, createMockExecutor(1), [project], { agents: testAgents, owner: 'core-new', leaseMs, pollIntervalMs: 10 });
  await runner.tick();
  assert.deepEqual(runner.running.map(r => r.stageId), [stage.id], 'released and reclaimed in the same tick');
  assert.equal(store.getStageTask(stage.id).owner, 'core-new');
  assert.equal(store.claimStage(stage.id, 'core-third', leaseMs), undefined, 'only one owner at a time');

  await runner.runUntilIdle();
  const recovered = store.getStageTask(stage.id);
  assert.equal(recovered.status, 'completed');
  assert.equal(recovered.attempts, 2);
  assert.equal(store.completeStage(stage.id, 'core-old', 'late'), false, 'the old owner cannot overwrite the result');
  assert.equal(store.getStageTask(stage.id).result, '模拟执行完成：test\nTEST_RESULT: PASS');
  assert.equal(store.getWorkItem(item.id).status, 'completed');
});

test('core restart mid-execution: side-effect-free stages resume, completed stages are not rerun', async t => {
  const path = tempDbPath(t);
  const first = openDatabase(path).db;
  const store1 = new TaskStore(first);
  const item = publish(store1, project.id);
  const executor = gatedExecutor();
  const crashed = new TaskScheduler(store1, executor, [project], { agents: testAgents, owner: 'core-1', leaseMs, pollIntervalMs: 10 });

  executor.pending.length = 0;
  await crashed.tick();
  executor.pending.shift()();                       // test 阶段完成
  await new Promise(resolve => setImmediate(resolve));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(store1.listStageTasks(item.id)[1].status, 'claimed', 'report stage is mid-execution');
  // Kill the core: stop() aborts the run but, like a crash, leaves the claim (lease 90 s in the future) behind.
  await crashed.stop();
  first.close();
  assert.equal(executor.executions.size, 2);

  const second = openDatabase(path).db;
  t.after(() => second.close());
  const store2 = new TaskStore(second);
  const restarted = new TaskScheduler(store2, executor, [project], { agents: testAgents, owner: 'core-2', leaseMs, pollIntervalMs: 10 });
  await executor.drain(restarted);

  const stages = store2.listStageTasks(item.id);
  assert.deepEqual(stages.map(s => s.status), ['completed', 'completed']);
  assert.deepEqual(stages.map(s => executor.executions.get(s.id)), [1, 2], 'only the interrupted stage ran again');
  assert.deepEqual(stages.map(s => s.attempts), [1, 2]);
  assert.ok(stages.every(s => s.owner === 'core-2' || s.seq === 0));
});

test('core restart mid-execution: a stage with possible side effects goes to needs_attention', async t => {
  const { db } = openDatabase(tempDbPath(t));
  t.after(() => db.close());
  const store = new TaskStore(db);
  const item = publish(store, project.id);
  const [stage] = store.listStageTasks(item.id);
  store.claimStage(stage.id, 'core-dead', leaseMs);

  let ran = 0;
  const cautious = {
    run: async () => { ran++; return { output: 'x' }; },
    inspectInterrupted: async () => ({ kind: 'unknown', reason: '无法确认执行结果' }),
  };
  await new TaskScheduler(store, cautious, [project], { agents: testAgents, owner: 'core-live', leaseMs, pollIntervalMs: 10 }).runUntilIdle();

  assert.equal(ran, 0, 'nothing is executed again');
  const marked = store.getStageTask(stage.id);
  assert.equal(marked.status, 'needs_attention');
  assert.equal(marked.attentionReason, '无法确认执行结果');
  assert.equal(store.getWorkItem(item.id).status, 'needs_attention');
  assert.equal(store.claimNext('core-live', leaseMs), undefined);
});

test('an executor reporting a finished attempt is backfilled instead of rerun', async t => {
  const { db } = openDatabase(tempDbPath(t));
  t.after(() => db.close());
  const store = new TaskStore(db);
  const item = publish(store, project.id);
  const [stage] = store.listStageTasks(item.id);
  store.claimStage(stage.id, 'core-dead', leaseMs);

  const runs = [];
  const backfilling = {
    run: async ({ stage: s }) => { runs.push(s.stageKey); return { output: 'ok' }; },
    inspectInterrupted: async () => ({ kind: 'completed', output: '已从产物回填' }),
  };
  await new TaskScheduler(store, backfilling, [project], { agents: testAgents, owner: 'core-live', leaseMs, pollIntervalMs: 10 }).runUntilIdle();
  assert.equal(store.getStageTask(stage.id).result, '已从产物回填');
  assert.deepEqual(runs, ['report']);
});

test('a stage interrupted too many times stops retrying', async t => {
  const { db } = openDatabase(tempDbPath(t));
  t.after(() => db.close());
  let now = 1_000;
  const store = new TaskStore(db, () => now);
  const [stage] = store.listStageTasks(publish(store, project.id).id);
  for (let i = 0; i < 3; i++) {
    store.claimStage(stage.id, `core-${i}`, leaseMs);
    now += leaseMs + 1;
  }
  await new TaskScheduler(store, createMockExecutor(1), [project], { agents: testAgents, owner: 'core-live', leaseMs, pollIntervalMs: 10, maxStageAttempts: 3 }).tick();
  assert.equal(store.getStageTask(stage.id).status, 'needs_attention');
  assert.match(store.getStageTask(stage.id).attentionReason, /超过自动重试上限 3/);
});

test('a completed or still-running third attempt is recovered even at the restart limit', async t => {
  for (const verdict of ['completed', 'reattach']) {
    const { db } = openDatabase(tempDbPath(t));
    t.after(() => db.close());
    let now = 1_000;
    const store = new TaskStore(db, () => now);
    const [stage] = store.listStageTasks(publish(store, project.id).id);
    for (let i = 0; i < 3; i++) {
      store.claimStage(stage.id, 'old', leaseMs, 'worker');
      now += leaseMs + 1;
    }
    const calls = [];
    const executor = {
      async inspectInterrupted() { calls.push('inspect'); return { kind: verdict, output: '旧尝试结论' }; },
      async reattach() { calls.push('reattach'); return { output: '旧尝试结论' }; },
      async run({ stage: next }) { assert.notEqual(next.id, stage.id); return { output: 'ok' }; },
    };
    await new TaskScheduler(store, executor, [project], { agents: testAgents, leaseMs, owner: 'new', pollIntervalMs: 10, maxStageAttempts: 3 }).runUntilIdle();
    const settled = store.getStageTask(stage.id);
    assert.deepEqual([settled.attempts, settled.status, settled.result], [3, 'completed', '旧尝试结论']);
    assert.deepEqual(calls, verdict === 'completed' ? ['inspect'] : ['inspect', 'reattach']);
  }
});

test('core lock: a live same-host core blocks takeover even after heartbeat expiry; a dead one is taken over', t => {
  const { db } = openDatabase(tempDbPath(t));
  t.after(() => db.close());
  let now = 10_000;
  const clock = () => now;
  const alive = new Set([111]);
  const lockAs = (owner, pid) => {
    const lock = new CoreLock(db, owner, leaseMs, clock, p => alive.has(p));
    // Pretend each core runs under its own pid.
    return { lock, acquire: () => withPid(pid, () => lock.acquire()) };
  };
  const withPid = (pid, fn) => {
    const original = Object.getOwnPropertyDescriptor(process, 'pid');
    Object.defineProperty(process, 'pid', { value: pid, configurable: true });
    try { return fn(); } finally { Object.defineProperty(process, 'pid', original); }
  };

  const a = lockAs('core-a', 111);
  assert.deepEqual(a.acquire(), {});
  assert.throws(() => lockAs('core-b', 222).acquire(), /另一个任务中心核心正在使用/);

  alive.delete(111);                                // core-a crashed
  const b = lockAs('core-b', 222);
  assert.deepEqual(b.acquire(), { previousOwner: 'core-a' });
  assert.equal(a.lock.heartbeat(), false, 'the old core learns it lost the lock');

  alive.add(222);
  now += leaseMs + 1;                               // core-b hung: alive but no heartbeat
  assert.throws(() => lockAs('core-c', 333).acquire(), /另一个任务中心核心正在使用/);
  assert.equal(b.lock.heartbeat(), true, 'a delayed core still owns the lock');
  alive.delete(222);
  assert.deepEqual(lockAs('core-c', 333).acquire(), { previousOwner: 'core-b' });
});

test('core lock: a same-host pid reused by an unrelated process is taken over; an unreadable start keeps the lock', t => {
  const { db } = openDatabase(tempDbPath(t));
  t.after(() => db.close());
  // Every core runs under this process's pid and it stays alive, as in a container where each core is PID 1.
  const pid = process.pid;
  const started = new Map([[pid, 'boot-a:100']]);
  const lockAs = owner => new CoreLock(db, owner, leaseMs, () => 10_000, () => true, pid => started.get(pid));

  assert.deepEqual(lockAs('core-a').acquire(), {});
  assert.equal(db.prepare('SELECT process_started FROM core_lock').get().process_started, 'boot-a:100');
  assert.throws(() => lockAs('core-b').acquire(), /另一个任务中心核心正在使用/, 'the same process still holds it');

  started.set(pid, 'boot-b:100');                     // rebooted or new container: same pid, different process
  assert.deepEqual(lockAs('core-b').acquire(), { previousOwner: 'core-a' });

  started.delete(pid);                                // start time unreadable: cannot prove reuse
  assert.throws(() => lockAs('core-c').acquire(), /另一个任务中心核心正在使用/);
  db.prepare('UPDATE core_lock SET process_started = NULL').run();
  started.set(pid, 'boot-c:100');                     // lock written by an older version without a start time
  assert.throws(() => lockAs('core-c').acquire(), /另一个任务中心核心正在使用/);
});

test('process start identity is readable for this process and missing for an absent pid', () => {
  assert.ok(processStartedAt(process.pid));
  assert.equal(processStartedAt(process.pid), processStartedAt(process.pid));
  assert.equal(processStartedAt(2 ** 22 + 12345), undefined);
});

test('migration v3 keeps existing work items and stages', t => {
  const path = tempDbPath(t);
  const legacy = new DatabaseSync(path);
  for (const migration of MIGRATIONS.filter(m => m.version <= 2)) legacy.exec(migration.sql);
  legacy.exec(`PRAGMA user_version = 2;
    INSERT INTO work_items VALUES ('w1', 'sandbox-a', 'standalone-test', 't', 'g', NULL, 'running', '2026-10-21T00:00:00.000Z', '2026-10-21T00:00:00.000Z');
    INSERT INTO stage_tasks (id, work_item_id, seq, stage_key, capability, status, owner, lease_expires_at, attempts, created_at, updated_at)
      VALUES ('s1', 'w1', 0, 'classify', 'classify', 'claimed', 'core-x', 1, 1, '2026-10-21T00:00:00.000Z', '2026-10-21T00:00:00.000Z');`);
  legacy.close();

  const { db, backupPath } = openDatabase(path);
  t.after(() => db.close());
  assert.ok(backupPath);
  const store = new TaskStore(db);
  assert.equal(store.getWorkItem('w1').status, 'running');
  assert.deepEqual(store.getStageTask('s1'), { ...store.getStageTask('s1'), owner: 'core-x', attempts: 1, status: 'claimed' });
  assert.equal(db.prepare('PRAGMA foreign_keys').get().foreign_keys, 1);
  assert.equal(store.markNeedsAttention('s1', 'core-x', 'r'), true);
});

test('an own claim whose lease lapsed without this core running it is recovered too', async t => {
  const { db } = openDatabase(tempDbPath(t));
  t.after(() => db.close());
  let now = 1_000;
  const store = new TaskStore(db, () => now);
  const [stage] = store.listStageTasks(publish(store, project.id).id);
  store.claimStage(stage.id, 'core-self', leaseMs);

  const runner = new TaskScheduler(store, createMockExecutor(1), [project], { agents: testAgents, owner: 'core-self', leaseMs, pollIntervalMs: 10 });
  await runner.tick();
  assert.equal(runner.running.length, 0, 'own unexpired claim is trusted');
  now += leaseMs + 1;
  await runner.runUntilIdle();
  assert.equal(store.getStageTask(stage.id).status, 'completed');
});

test('v20 and v21 upgrades preserve escalation references, ledger and pre-migration backups', t => {
 for (const version of [20,21]) {
  const path=tempDbPath(t);const legacy=new DatabaseSync(path);
  for (const migration of MIGRATIONS.filter(item=>item.version<=version)) legacy.exec(migration.sql);
  legacy.exec(`PRAGMA user_version=${version};
   INSERT INTO work_items (id,project_id,template,title,goal,status,created_at,updated_at) VALUES ('w','sandbox-a','standalone-test','title','goal','needs_attention','2026-01-01','2026-01-01');
   INSERT INTO stage_tasks (id,work_item_id,seq,stage_key,capability,status,attempts,created_at,updated_at) VALUES ('s','w',0,'test','test','needs_attention',1,'2026-01-01','2026-01-01');
   INSERT INTO escalations (id,project_id,work_item_id,stage_id,attempt,kind,subject,detail,status,created_at) VALUES ('e','sandbox-a','w','s',1,'network','example.test','detail','pending','2026-01-01');
   INSERT INTO model_usage (project_id,work_item_id,stage_id,provider,model,status_code,input_tokens,output_tokens,cache_read_tokens,cache_write_tokens,cost_micros,metering,created_at) VALUES ('sandbox-a','w','s','anthropic','m',200,5,2,3,4,123,'metered','2026-01-01');
   INSERT INTO model_blocks VALUES ('sandbox-a','anthropic','paused','2026-01-01');`);legacy.close();
  const {db,backupPath}=openDatabase(path);t.after(()=>db.close());assert.ok(backupPath && existsSync(backupPath));
  const backup=new DatabaseSync(backupPath);assert.equal(backup.prepare('PRAGMA user_version').get().user_version,version);assert.equal(backup.prepare('SELECT detail FROM escalations WHERE id=?').get('e').detail,'detail');backup.close();
  assert.equal(db.prepare('PRAGMA user_version').get().user_version,LATEST_SCHEMA_VERSION);
  const escalation=db.prepare('SELECT * FROM escalations WHERE id=?').get('e');assert.equal(escalation.work_item_id,'w');assert.equal(escalation.stage_id,'s');assert.equal(escalation.status,'pending');assert.equal(escalation.detail,'detail');
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(),[]);assert.deepEqual(new Set(db.prepare('PRAGMA foreign_key_list(escalations)').all().map(row=>row.table)),new Set(['work_items','stage_tasks']));
  const usage=db.prepare('SELECT cost_micros, connection_id, attempt, work_item_id, stage_id FROM model_usage WHERE project_id = ?').get('sandbox-a');assert.equal(usage.cost_micros,123);assert.equal(db.prepare('SELECT reason FROM model_blocks').get().reason,'paused');
  assert.equal(usage.connection_id,null);assert.equal(usage.attempt,null);assert.equal(usage.work_item_id,'w');assert.equal(usage.stage_id,'s');
 }
});
