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
import { AdminTokenStore } from '../src/task-center/auth.ts';
import { WorkItemDetailSchema, SnapshotSchema, TaskEventSchema, ResetEventSchema } from '../src/task-center/api-contract.ts';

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
  let { store, server, token } = serve(t, db);
  let base = await listen(server);

  const created = await fetch(`${base}/api/v1/work-items`, authed(token, {
    method: 'POST',
    body: JSON.stringify({ projectId: project.id, title: '冒烟测试', goal: '确认首页可访问' }),
  }));
  assert.equal(created.status, 201);
  const body = WorkItemDetailSchema.parse(await created.json());
  const { id, template, stages } = body;
  assert.equal(template, 'standalone-test');
  assert.equal(stages.length, 3);

  const runner = scheduler(store);
  while (await runner.runOnce());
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
  assert.deepEqual(fetched.stages.map(s => s.status), ['completed', 'completed', 'completed']);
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
  await runner.runOnce();
  const snapshot = SnapshotSchema.parse(await (await fetch(`${base}/api/v1/snapshot`, authed(token))).json());
  assert.equal(snapshot.seq, store.latestEventSeq());

  while (await runner.runOnce());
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
      item.stages = item.stages.map(stage => stage.id === event.payload.stageTask.id ? event.payload.stageTask : stage);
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
  while (await runner.runOnce());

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

test('config refuses remote listening without TLS', () => {
  assert.throws(
    () => parseTaskCenterConfig({ listen: { host: '0.0.0.0' }, projects: [project] }, process.cwd()),
    /必须配置 listen\.tls/,
  );
  const withTls = parseTaskCenterConfig({ listen: { host: '0.0.0.0', tls: { certPath: 'c.pem', keyPath: 'k.pem' } }, projects: [project] }, '/srv');
  assert.equal(withTls.listen.tls.certPath, '/srv/c.pem');
  assert.equal(parseTaskCenterConfig({ projects: [project] }, process.cwd()).listen.host, '127.0.0.1');
});
