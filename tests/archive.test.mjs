import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer, request } from 'node:http';
import { openDatabase } from '../src/task-center/db.ts';
import { TaskStore } from '../src/task-center/store.ts';
import { AdminTokenStore } from '../src/task-center/auth.ts';
import { createTaskCenterHandler } from '../src/task-center/http.ts';
import { TaskEventSchema, WorkItemArchiveResultSchema, buildOpenApiDocument } from '../src/task-center/api-contract.ts';
import { applyEvent, fromSnapshot } from '../desktop/src/board.ts';
import { buildTimeline } from '../desktop/src/timeline.ts';
import { archivableIn, isEnded, splitArchived } from '../desktop/src/archive.ts';

/** 一个库里放三种任务：已完成、已失败（停止）、进行中 */
function seed() {
  const { db } = openDatabase(':memory:');
  const store = new TaskStore(db);
  // 不指定模板：只有「分类」一个阶段
  const make = title => store.createWorkItem({ projectId: 'demo', title, goal: title });
  const finish = (item, outcome) => {
    const [classify] = store.listStageTasks(item.id);
    store.claimStage(classify.id, 'core', 60_000);
    if (outcome === 'complete') store.completeStage(classify.id, 'core', '分类完成');
    else store.failStage(classify.id, 'core', '分类失败');
  };
  const done = make('已完成的');
  finish(done, 'complete');
  const stopped = make('失败的');
  finish(stopped, 'fail');
  const running = make('进行中的');
  return { db, store, done: store.getWorkItem(done.id), stopped: store.getWorkItem(stopped.id), running };
}

test('archive: only ended tasks can be archived; it hides them without changing status, and restoring brings them back', () => {
  const { db, store, done, stopped, running } = seed();
  assert.equal(done.status, 'completed');
  assert.equal(stopped.status, 'failed');
  const before = store.latestEventSeq();

  const result = store.archiveWorkItems([done.id, stopped.id, running.id, 'nope', done.id], true, 'admin');
  assert.deepEqual(result.changed.map(item => item.id), [done.id, stopped.id]);
  assert.deepEqual(result.skipped, [{ id: running.id, reason: '任务还没结束，不能归档' }, { id: 'nope', reason: '任务不存在' }]);
  const archived = store.getWorkItem(done.id);
  assert.ok(archived.archivedAt);
  assert.deepEqual([archived.status, archived.endedAt], ['completed', done.endedAt], 'status and the retention clock are unchanged');

  // 每个任务一条 work_item.updated（看板据此收起）与一条 work_item.archived（时间线记下操作人），都符合接口契约
  const events = store.listEventsAfter(before);
  assert.deepEqual(events.map(e => e.type), ['work_item.updated', 'work_item.archived', 'work_item.updated', 'work_item.archived']);
  for (const event of events) TaskEventSchema.parse(event);
  assert.deepEqual(events[1].payload, { workItemId: done.id, archived: true, actor: 'admin' });
  assert.equal(store.listWorkItemEvents(done.id).at(-1).type, 'work_item.archived', 'it shows up in the task history');

  // 重复归档不产生事件；取消归档恢复
  assert.deepEqual(store.archiveWorkItems([done.id], true, 'admin'), { changed: [], skipped: [{ id: done.id, reason: '已经归档' }] });
  const restored = store.archiveWorkItems([done.id], false, 'admin');
  assert.equal(restored.changed[0].archivedAt, undefined);
  assert.deepEqual(store.archiveWorkItems([done.id], false, 'admin').skipped, [{ id: done.id, reason: '没有归档' }]);

  // 快照照常包含已归档的任务（偃师默认收起，可以展开），重启后也保留
  const snapshot = store.snapshot();
  assert.equal(snapshot.workItems.find(item => item.id === stopped.id).archivedAt, store.getWorkItem(stopped.id).archivedAt);
  db.close();
});

test('archive HTTP: validates the request, reports skipped tasks, and is described in OpenAPI', async t => {
  const { db, store, done, running } = seed();
  t.after(() => db.close());
  const tokens = new AdminTokenStore(db);
  const token = tokens.issue();
  const server = createServer(createTaskCenterHandler({ store, tokens, projects: [{ id: 'demo' }], ledger: {} }));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const post = body => new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port: server.address().port, path: '/api/v1/work-items/archive', method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' } }, async res => {
      let text = '';
      for await (const chunk of res) text += chunk;
      resolve({ status: res.statusCode, body: JSON.parse(text) });
    });
    req.on('error', reject);
    req.end(JSON.stringify(body));
  });
  assert.equal((await post({ ids: [], archived: true })).status, 400);
  assert.equal((await post({ ids: [done.id] })).status, 400);
  const reply = await post({ ids: [done.id, running.id], archived: true });
  assert.equal(reply.status, 200);
  WorkItemArchiveResultSchema.parse(reply.body);
  assert.deepEqual([reply.body.changed.map(i => i.id), reply.body.skipped.map(i => i.id)], [[done.id], [running.id]]);
  assert.ok(buildOpenApiDocument('t').paths['/api/v1/work-items/archive'].post);
});

test('desktop: the board keeps archived tasks, lists split them off, bulk archive picks unarchived ended tasks, and the timeline names who did it', () => {
  const { db, store, done, stopped, running } = seed();
  const board0 = fromSnapshot(store.snapshot());
  const seq = store.latestEventSeq();
  store.archiveWorkItems([done.id], true, 'admin');
  const board = store.listEventsAfter(seq).reduce(applyEvent, board0);
  const items = [...board.items.values()];
  assert.ok(board.items.get(done.id).archivedAt);
  assert.equal(board.items.get(done.id).stages.length, 1, 'stages are kept when the item is archived');

  const { active, archived } = splitArchived(items);
  assert.deepEqual(archived.map(i => i.id), [done.id]);
  assert.deepEqual(active.map(i => i.id).sort(), [stopped.id, running.id].sort());
  assert.deepEqual(archivableIn(items, 'failed').map(i => i.id), [stopped.id]);
  assert.deepEqual(archivableIn(items, 'completed'), [], 'already archived');
  assert.deepEqual(archivableIn(items, 'running'), [], 'unfinished tasks are never archived');
  assert.deepEqual([isEnded({ status: 'failed' }), isEnded({ status: 'needs_attention' })], [true, false]);

  store.archiveWorkItems([done.id], false, 'admin');
  const entries = buildTimeline(store.listWorkItemEvents(done.id)).map(entry => `${entry.actor}：${entry.text}`);
  assert.deepEqual(entries.slice(-2), ['你：归档了任务', '你：取消了归档']);
  db.close();
});
