import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDatabase } from '../src/task-center/db.ts';
import { TaskStore } from '../src/task-center/store.ts';
import { AdminTokenStore } from '../src/task-center/auth.ts';
import { BudgetLedger } from '../src/task-center/budget.ts';
import { createTaskCenterServer } from '../src/task-center/http.ts';
import { WorkItemEventsSchema } from '../src/task-center/api-contract.ts';

const projects = [{ id: 'demo', name: 'demo', workspaceDir: process.cwd() }];

/** 两个工作项交错推进，各自留下阶段、越界请求与门禁事件 */
async function harness(t) {
  const dir = mkdtempSync(join(tmpdir(), 'item-events-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { db } = openDatabase(join(dir, 'tc.db'));
  t.after(() => db.close());
  const store = new TaskStore(db);
  const tokens = new AdminTokenStore(db);
  const admin = tokens.issue();
  const server = createTaskCenterServer({ store, tokens, projects, ledger: new BudgetLedger(db, { projects, budget: {} }) });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const api = path => fetch(`http://127.0.0.1:${server.address().port}${path}`, { headers: { authorization: `Bearer ${admin}` } });
  return { store, api, db };
}

test('a work item\'s event history holds only its own events, in order, ready for the task timeline', async t => {
  const { store, api } = await harness(t);
  const a = store.createWorkItem({ projectId: 'demo', template: 'product-analysis', title: 'A', goal: 'g' });
  const b = store.createWorkItem({ projectId: 'demo', template: 'product-analysis', title: 'B', goal: 'g' });
  const [stageA] = store.listStageTasks(a.id);
  const [stageB] = store.listStageTasks(b.id);
  store.claimStage(stageA.id, 'core', 90_000, 'pm');
  store.claimStage(stageB.id, 'core', 90_000, 'pm');
  store.openEscalation({ projectId: 'demo', workItemId: a.id, stageId: stageA.id, attempt: 1, kind: 'network', subject: 'example.com' });
  store.openGate({ projectId: 'demo', workItemId: a.id, stageId: stageA.id, gate: 'plan', subject: { version: 1 }, objectVersion: 'v1', evidence: {} });
  store.markNeedsAttention(stageB.id, 'core', '卡住了');

  const res = await api(`/api/v1/work-items/${a.id}/events`);
  assert.equal(res.status, 200);
  const body = WorkItemEventsSchema.parse(await res.json());
  assert.equal(body.truncated, false);
  assert.deepEqual(body.events.map(event => event.type), [
    'work_item.created', 'stage_task.updated', 'work_item.updated', 'escalation.updated', 'gate.updated',
  ]);
  assert.ok(body.events.every((event, i) => i === 0 || event.seq > body.events[i - 1].seq), 'ordered by seq');
  const mentionsB = body.events.some(event => JSON.stringify(event.payload).includes(b.id));
  assert.equal(mentionsB, false, 'events of other work items are excluded');

  assert.equal((await api('/api/v1/work-items/nope/events')).status, 404);
});

test('history whose creation event was pruned is flagged as truncated', async t => {
  const { store, api } = await harness(t);
  const a = store.createWorkItem({ projectId: 'demo', template: 'product-analysis', title: 'A', goal: 'g' });
  const [stage] = store.listStageTasks(a.id);
  store.claimStage(stage.id, 'core', 90_000, 'pm');
  store.markNeedsAttention(stage.id, 'core', '卡住了');
  store.pruneEvents(2);
  const body = WorkItemEventsSchema.parse(await (await api(`/api/v1/work-items/${a.id}/events`)).json());
  assert.equal(body.truncated, true);
  assert.ok(body.events.length > 0 && body.events[0].type !== 'work_item.created');
});


test('history keeps the latest 2000 events, in chronological order, and reports omitted history', async t => {
  const { store, api, db } = await harness(t);
  const a = store.createWorkItem({ projectId: 'demo', template: 'product-analysis', title: 'A', goal: 'g' });
  const insert = db.prepare('INSERT INTO events(type, payload, created_at) VALUES (?, ?, ?)');
  // A long-lived task can outgrow the response cap without hitting global retention.
  db.exec('BEGIN');
  for (let i = 0; i < 1999; i++) insert.run('work_item.updated', JSON.stringify({ workItem: a }), a.createdAt);
  db.exec('COMMIT');
  const full = WorkItemEventsSchema.parse(await (await api(`/api/v1/work-items/${a.id}/events`)).json());
  assert.equal(full.events.length, 2000);
  assert.equal(full.truncated, false, 'exactly the limit still includes all history');
  insert.run('work_item.updated', JSON.stringify({ workItem: { ...a, status: 'completed' } }), a.createdAt);
  const latest = store.latestEventSeq();
  store.createWorkItem({ projectId: 'demo', template: 'product-analysis', title: 'Other task', goal: 'g' });
  const body = WorkItemEventsSchema.parse(await (await api(`/api/v1/work-items/${a.id}/events`)).json());
  assert.equal(body.events.length, 2000);
  assert.equal(body.truncated, true);
  assert.equal(body.events.at(-1).seq, latest);
  assert.equal(body.events.at(-1).payload.workItem.status, 'completed');
  assert.ok(body.events.every((event, i) => i === 0 || event.seq > body.events[i - 1].seq));
});
