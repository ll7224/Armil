import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDatabase } from '../src/task-center/db.ts';
import { TaskStore } from '../src/task-center/store.ts';
import { AdminTokenStore } from '../src/task-center/auth.ts';
import { UsageLedger } from '../src/task-center/usage-ledger.ts';
import { createTaskCenterServer } from '../src/task-center/http.ts';
import { ProgressSchema } from '../src/task-center/api-contract.ts';
import { buildProgress, progressSnapshot } from '../src/task-center/progress.ts';

const START = Date.parse('2026-11-10T00:00:00.000Z');
const minute = n => new Date(START + n * 60_000).toISOString();

/** 时钟可拨的存储：每一步把时间往前拨，事件时刻因此可预期 */
function harness(t) {
  const dir = mkdtempSync(join(tmpdir(), 'progress-'));
  const { db } = openDatabase(join(dir, 'tc.db'));
  t.after(() => { db.close(); rmSync(dir, { recursive: true, force: true }); });
  let clock = START;
  const store = new TaskStore(db, () => clock);
  return { db, store, at: n => { clock = START + n * 60_000; } };
}

/** 认领并完成某个阶段（按 stageKey 找） */
function run(store, item, key, agent, { at, finish, finishAt }) {
  const stage = store.listStageTasks(item.id).find(s => s.stageKey === key && s.status === 'ready');
  at();
  assert.ok(store.claimStage(stage.id, 'core', 60_000, agent), `claim ${key}`);
  if (finish) { finishAt(); assert.ok(store.completeStage(stage.id, 'core', 'ok')); }
  return stage;
}

const view = item => item.segments.map(s => [s.stageKey, s.state, s.startedAt, s.endedAt, ...(s.returned ? [s.returned] : [])]);

test('progress replays stage events: dwell per stage, rework goes back up with its reason, the open segment reaches now', t => {
  const { store, at } = harness(t);
  at(0);
  const item = store.createWorkItem({ projectId: 'p', template: 'development', title: '加 /echo', goal: 'g' });
  run(store, item, 'develop', 'coder', { at: () => at(10), finish: true, finishAt: () => at(70) });
  run(store, item, 'deliver', 'core-delivery', { at: () => at(71), finish: true, finishAt: () => at(72) });
  const ci = run(store, item, 'ci', 'core-ci', { at: () => at(73), finish: false });
  at(90);
  assert.equal(store.reworkFromStage(ci.id, 'core', 'CI 失败：lint', 2).kind, 'reworked');
  run(store, item, 'develop', 'coder', { at: () => at(100), finish: false });
  const progress = buildProgress(store.getWorkItem(item.id), store.listStageTasks(item.id), store.listProgressEvents(item.id).get(item.id));
  assert.equal(progress.incomplete, false);
  assert.deepEqual(view(progress), [
    ['develop', 'queued', minute(0), minute(10)],
    ['develop', 'running', minute(10), minute(70)],
    ['deliver', 'queued', minute(70), minute(71)],
    ['deliver', 'running', minute(71), minute(72)],
    ['ci', 'queued', minute(72), minute(73)],
    ['ci', 'running', minute(73), minute(90), 'CI 失败：lint'],
    ['develop', 'queued', minute(90), minute(100)],
    ['develop', 'running', minute(100), null],
  ]);
  assert.equal(progress.segments[1].agentId, 'coder');
  assert.equal(progress.segments.at(-1).attempt, 2, 'the rework is the second attempt at develop');
});

test('waiting for a person is its own red segment; completion ends with a done marker', t => {
  const { store, at } = harness(t);
  at(0);
  const item = store.createWorkItem({ projectId: 'p', template: 'standalone-test', title: '测一遍', goal: 'g' });
  const testStage = run(store, item, 'test', 'tester', { at: () => at(5), finish: false });
  at(20);
  assert.ok(store.markNeedsAttention(testStage.id, 'core', '上游 429：模型限流'));
  const waiting = buildProgress(store.getWorkItem(item.id), store.listStageTasks(item.id), store.listProgressEvents(item.id).get(item.id));
  assert.deepEqual(view(waiting).at(-1), ['test', 'waiting', minute(20), null]);
  assert.equal(waiting.reason, '上游 429：模型限流');
  // 管理员重试后完成全部阶段
  at(30);
  store.controlWorkItem(item.id, 'retry', { stageId: testStage.id, attempt: 1 }, 'admin');
  run(store, item, 'test', 'tester', { at: () => at(31), finish: true, finishAt: () => at(40) });
  run(store, item, 'report', 'tester', { at: () => at(41), finish: true, finishAt: () => at(45) });
  const done = buildProgress(store.getWorkItem(item.id), store.listStageTasks(item.id), store.listProgressEvents(item.id).get(item.id));
  assert.deepEqual(view(done).at(-1), ['done', 'done', minute(45), minute(45)]);
  assert.ok(view(done).some(([key, state, start, end]) => key === 'test' && state === 'waiting' && start === minute(20) && end === minute(30)));
});

test('pruned history is marked incomplete and still ends at the current database state', t => {
  const { store, at } = harness(t);
  at(0);
  const item = store.createWorkItem({ projectId: 'p', template: 'development', title: 't', goal: 'g' });
  run(store, item, 'develop', 'coder', { at: () => at(10), finish: true, finishAt: () => at(20) });
  run(store, item, 'deliver', 'core-delivery', { at: () => at(30), finish: false });
  // 只留下最后两条事件：创建、研发都已被清理
  store.pruneEvents(2);
  const progress = buildProgress(store.getWorkItem(item.id), store.listStageTasks(item.id), store.listProgressEvents(item.id).get(item.id) ?? []);
  assert.equal(progress.incomplete, true);
  assert.equal(progress.segments.some(s => s.stageKey === 'develop'), false, 'nothing is invented before the first event we still have');
  assert.deepEqual(view(progress).at(-1).slice(0, 2), ['deliver', 'running']);
  assert.equal(view(progress).at(-1)[3], null);
  // 没有任何事件时也只画当前一段
  store.pruneEvents(0);
  const bare = buildProgress(store.getWorkItem(item.id), store.listStageTasks(item.id), []);
  assert.deepEqual(view(bare).map(s => s.slice(0, 2)), [['deliver', 'running']]);
});

test('GET /api/v1/progress: recent and unfinished items only, relations among them, one item on request', async t => {
  const { db, store, at } = harness(t);
  at(0);
  const old = store.createWorkItem({ projectId: 'p', template: 'standalone-test', title: '旧的', goal: 'g' });
  const fresh = store.createWorkItem({ projectId: 'p', template: 'standalone-test', title: '新的', goal: 'g' });
  const other = store.createWorkItem({ projectId: 'q', template: 'standalone-test', title: '另一个项目', goal: 'g' });
  // 「旧的」很久以前就完成了
  db.prepare("UPDATE work_items SET status = 'completed', updated_at = ? WHERE id = ?").run('2026-10-01T00:00:00.000Z', old.id);
  store.createRelation({ kind: 'depends_on', sourceWorkItemId: other.id, targetWorkItemId: fresh.id, reason: '先做另一个' }, 'admin', 'admin', ['p', 'q']);
  const tokens = new AdminTokenStore(db);
  const token = tokens.issue();
  const projects = [{ id: 'p', name: 'P', workspaceDir: process.cwd(), maxConcurrency: 1, models: {} }, { id: 'q', name: 'Q', workspaceDir: process.cwd(), maxConcurrency: 1, models: {} }];
  const server = createTaskCenterServer({ store, tokens, projects, ledger: new UsageLedger(db) });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const get = async query => {
    const res = await fetch(`http://127.0.0.1:${server.address().port}/api/v1/progress${query}`, { headers: { authorization: `Bearer ${token}` } });
    return { status: res.status, body: await res.json() };
  };
  const all = await get('?since=2026-11-01T00:00:00.000Z');
  assert.equal(all.status, 200);
  assert.doesNotThrow(() => ProgressSchema.parse(all.body));
  assert.deepEqual(all.body.items.map(item => item.title).sort(), ['另一个项目', '新的']);
  assert.deepEqual(all.body.relations.map(r => [r.sourceWorkItemId, r.targetWorkItemId, r.kind]), [[other.id, fresh.id, 'depends_on']]);
  assert.deepEqual((await get('?project=q')).body.items.map(item => item.id), [other.id]);
  const one = await get(`?workItemId=${old.id}`);
  assert.deepEqual(one.body.items.map(item => item.id), [old.id], 'a single item comes back even when it is old');
  assert.equal((await get('?since=yesterday')).status, 400);
  assert.equal((await get('?project=none')).status, 404);
  // 快照函数本身只看配置里的项目
  assert.deepEqual(progressSnapshot(store, { since: minute(0), projectIds: new Set(['p']) }).items.map(item => item.id), [fresh.id]);
});
