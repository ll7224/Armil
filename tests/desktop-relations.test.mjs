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
import { CoreClient } from '../desktop/src/api.ts';
import { fromSnapshot } from '../desktop/src/board.ts';
import { toDecisions } from '../desktop/src/decisions.ts';
import { orderGroups } from '../desktop/src/lobby.ts';
import { buildTimeline } from '../desktop/src/timeline.ts';
import { relationCandidates, relationDirection, relationLabel, relationRequest } from '../desktop/src/relations.ts';
import { plate, relationSection } from '../desktop/src/ui/detail.ts';

/** 真实核心 + 桌面 API 客户端，两个项目 */
async function core(t) {
  const dir = mkdtempSync(join(tmpdir(), 'desktop-relations-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { db } = openDatabase(join(dir, 'tc.db'));
  t.after(() => db.close());
  const store = new TaskStore(db);
  const projects = ['a', 'b'].map(id => ({ id, name: id, workspaceDir: dir, maxConcurrency: 1, models: {} }));
  const tokens = new AdminTokenStore(db);
  const token = tokens.issue();
  const server = createTaskCenterServer({ store, tokens, projects, ledger: new UsageLedger(db) });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  return { store, client: new CoreClient(`http://127.0.0.1:${server.address().port}`, token) };
}

const form = extra => ({ choice: 'wait-for', other: '', reason: '', affects: false, clientKey: 'k', ...extra });

test('the desktop registers a cross-project prerequisite, shows both ends, and removes it with an in-page confirmation', async t => {
  const c = await core(t);
  const a = c.store.createWorkItem({ projectId: 'a', template: 'standalone-test', title: 'A 迁移', goal: 'g' });
  const b = c.store.createWorkItem({ projectId: 'b', template: 'standalone-test', title: 'B 使用', goal: 'g' });
  // 从 B 的详情选「这个任务等它完成」：B 是目标、A 是来源
  const request = relationRequest('wait-for', b.id, a.id);
  assert.deepEqual(request, { kind: 'depends_on', sourceWorkItemId: a.id, targetWorkItemId: b.id });
  assert.deepEqual(relationRequest('give-to', b.id, a.id), { kind: 'context', sourceWorkItemId: b.id, targetWorkItemId: a.id });
  assert.equal(relationRequest('wait-for', b.id, b.id), undefined);
  const relation = await c.client.createRelation({ ...request, reason: 'B 读 A 新增的表', clientKey: 'k1' });
  assert.equal(relation.status, 'active');
  // 同键重试幂等；会成环的反向依赖给出可读原因
  assert.equal((await c.client.createRelation({ ...request, reason: 'B 读 A 新增的表', clientKey: 'k1' })).id, relation.id);
  await assert.rejects(c.client.createRelation({ kind: 'depends_on', sourceWorkItemId: b.id, targetWorkItemId: a.id, reason: 'x' }), /循环依赖/);

  const board = fromSnapshot(await c.client.snapshot());
  const bDetail = await c.client.workItem(b.id);
  const aDetail = await c.client.workItem(a.id);
  assert.equal(relationDirection(bDetail.relations[0], b.id, board.items.get(a.id)), '等「A 迁移」（项目 a）完成');
  assert.equal(relationDirection(aDetail.relations[0], a.id, board.items.get(b.id)), '「B 使用」（项目 b）等这个任务完成');
  assert.equal(relationLabel(bDetail.relations[0], board.items.get(a.id)), '等待前置完成');
  assert.deepEqual(relationCandidates([...board.items.values()], b.id).map(item => item.id), [a.id]);
  const html = relationSection(bDetail, board.items, form(), false);
  assert.match(html, /等「A 迁移」（项目 a）完成/);
  assert.match(html, /data-relation-remove=/);
  assert.match(html, /data-relation-form/);
  assert.doesNotMatch(relationSection(bDetail, board.items, form(), true), /data-relation-form|data-relation-remove=/);
  // 第一次点击只展开确认
  assert.match(relationSection(bDetail, board.items, form({ confirmRemove: relation.id }), false), /data-relation-remove-confirm/);

  await c.client.removeRelation(relation.id, '不再需要');
  const texts = buildTimeline((await c.client.workItemEvents(a.id)).events).map(entry => entry.text);
  assert.ok(texts.includes('登记了前置依赖'));
  assert.ok(texts.includes('移除了前置依赖'));
});

test('a relation that affects commitments waits in the inbox and is decided from the plate', async t => {
  const c = await core(t);
  const a = c.store.createWorkItem({ projectId: 'a', template: 'standalone-test', title: 'A', goal: 'g' });
  const b = c.store.createWorkItem({ projectId: 'b', template: 'standalone-test', title: 'B', goal: 'g' });
  await c.client.createRelation({ kind: 'depends_on', sourceWorkItemId: a.id, targetWorkItemId: b.id, reason: '推迟 B 的交付', affectsCommitments: true });
  const board = fromSnapshot(await c.client.snapshot());
  const decisions = toDecisions(await c.client.pendingDecisions(), board);
  const decision = decisions.find(d => d.kind === 'relation');
  assert.equal(decision.title, '关系安排：「B」等「A」完成');
  assert.equal(decision.workItemId, b.id);
  assert.deepEqual(orderGroups(decisions, board, { plans: [], suggestions: [] }, { callsign: id => id, projectName: id => id }).map(group => group.key), ['relation']);
  const rendered = plate(decision, {}, false, 0);
  assert.match(rendered, /data-act="approve"/);
  assert.match(rendered, /data-act="reject"/);
  const decided = await c.client.decideRelation(decision.id, 'rejected', '交付不能推迟');
  assert.equal(decided.status, 'rejected');
  assert.deepEqual((await c.client.pendingDecisions()).relations, []);
  const texts = buildTimeline((await c.client.workItemEvents(b.id)).events).map(entry => entry.text);
  assert.ok(texts.includes('提出前置依赖，会改变目标、优先级或交付承诺，等你批准'));
  assert.ok(texts.includes('拒绝了前置依赖'));
});

test('context relations show delivered and adopted separately, and a changed source is flagged without replacement', () => {
  const base = { id: 'r', kind: 'context', sourceWorkItemId: 'a', targetWorkItemId: 'b', reason: 'x', origin: 'admin', actor: 'admin', status: 'active', createdAt: 't', updatedAt: 't' };
  assert.equal(relationLabel(base, { status: 'running' }), '等待来源任务完成');
  assert.equal(relationLabel(base, { status: 'failed' }), '来源任务没有完成，没有可送达的结论');
  const pinned = { ...base, pinned: { stageId: 's', attempt: 1, digest: 'd1', summary: 'S', at: 't' } };
  assert.equal(relationLabel(pinned), '结论已固定，等目标下一次尝试载入');
  const delivered = { ...pinned, delivered: { stageId: 't', attempt: 2, inputRevision: 1, digest: 'd1', at: 't' } };
  assert.equal(relationLabel(delivered), '已送达第 2 次尝试，尚未声明采用');
  assert.equal(relationLabel({ ...delivered, adopted: { stageId: 't', attempt: 2, evidence: 'CONTEXT_USED: r', at: 't' }, sourceChangedAt: 't2' }), '已采用（第 2 次尝试）；来源之后已更新');
  const entries = buildTimeline([
    { seq: 1, createdAt: 't', type: 'work_item.relation', payload: { relation: base } },
    { seq: 2, createdAt: 't', type: 'work_item.relation', payload: { relation: pinned } },
    { seq: 3, createdAt: 't', type: 'work_item.relation', payload: { relation: delivered } },
    { seq: 4, createdAt: 't', type: 'work_item.relation', payload: { relation: { ...delivered, sourceChangedAt: 't2' } } },
  ]).map(entry => entry.text);
  assert.deepEqual(entries, ['登记了资料关联', '来源结论已固定（版本 d1）', '资料已送达第 2 次尝试（版本 d1）', '来源有了新结论，已载入的版本没有被替换']);
});
