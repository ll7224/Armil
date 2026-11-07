import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDatabase } from '../src/task-center/db.ts';
import { TaskStore } from '../src/task-center/store.ts';
import { TaskScheduler } from '../src/task-center/scheduler.ts';
import { AgentRegistry } from '../src/task-center/agents.ts';
import { AdminTokenStore } from '../src/task-center/auth.ts';
import { UsageLedger } from '../src/task-center/usage-ledger.ts';
import { createTaskCenterServer } from '../src/task-center/http.ts';
import { TaskEventSchema, WorkItemDetailSchema, WorkItemRelationSchema, buildOpenApiDocument } from '../src/task-center/api-contract.ts';
import { ProductFlowExecutor, contextBriefing } from '../src/task-center/product.ts';
import { notificationFor } from '../src/task-center/notifier.ts';
import { conclusionStage, relationState } from '../src/task-center/work-item-relations.ts';

/**
 * 两个项目 a、b 与一个执行器：按任务标题给出结果；gate 里的标题要等放行才结束；
 * 目标任务的结果里按 adopt 写 CONTEXT_USED 声明；记录每次尝试拿到的阶段输入。
 */
function harness(t) {
  const dir = mkdtempSync(join(tmpdir(), 'relations-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { db } = openDatabase(join(dir, 'tc.db'));
  t.after(() => db.close());
  const store = new TaskStore(db);
  const projects = ['a', 'b'].map(id => ({ id, name: id, workspaceDir: dir, maxConcurrency: 2, models: {} }));
  const agent = { id: 'worker', role: 'worker', capabilities: ['test', 'report'], engine: 'claude-code', provider: 'anthropic', model: 'm', skills: [], projects: ['a', 'b'], maxConcurrency: 4 };
  const runs = [];
  const gates = new Map();
  const results = new Map();
  const inner = {
    async run(execution) {
      const { workItem, stage, briefing = [] } = execution;
      runs.push({ title: workItem.title, stage: stage.stageKey, attempt: stage.attempts, briefing });
      if (gates.has(workItem.title)) await gates.get(workItem.title).promise;
      const fail = results.get(`${workItem.title}:fail`);
      if (fail) throw new Error(fail);
      return { output: results.get(workItem.title)?.(execution) ?? `${workItem.title} ${stage.stageKey} 完成` };
    },
    async inspectInterrupted() { return { kind: 'restart' }; },
    async ensureStopped() {},
  };
  const scheduler = new TaskScheduler(store, new ProductFlowExecutor(store, inner), projects, {
    owner: 'core', agents: new AgentRegistry([agent], projects), leaseMs: 90_000, pollIntervalMs: 20, globalConcurrency: 4 });
  t.after(() => scheduler.stop());
  const gate = title => { let release; const promise = new Promise(resolve => { release = resolve; }); gates.set(title, { promise, release }); return () => { gates.delete(title); release(); }; };
  const publish = (projectId, title) => store.createWorkItem({ projectId, template: 'standalone-test', title, goal: `${title} 的目标` });
  const relate = (kind, source, target, extra = {}) => store.createRelation({ kind, sourceWorkItemId: source.id, targetWorkItemId: target.id, reason: `${source.title} → ${target.title}`, ...extra }, 'admin', 'admin', ['a', 'b']).relation;
  async function api() {
    const tokens = new AdminTokenStore(db);
    const token = tokens.issue();
    const server = createTaskCenterServer({ store, tokens, projects, ledger: new UsageLedger(db), controls: scheduler });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    t.after(() => { server.closeAllConnections(); server.close(); });
    const url = `http://127.0.0.1:${server.address().port}/api/v1`;
    return (path, body) => fetch(`${url}${path}`, { method: body ? 'POST' : 'GET', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) });
  }
  return { db, store, scheduler, runs, results, gate, publish, relate, api };
}

const stageOf = (store, item) => store.listStageTasks(item.id)[0];

test('a fixed-version conclusion from project A reaches a task in project B, and adoption is recorded only from its own result', async t => {
  const h = harness(t);
  const source = h.publish('a', 'A 产出接口约定');
  h.results.set('A 产出接口约定', () => '/version 返回纯文本版本号，例如 0.0.1');
  await h.scheduler.runUntilIdle();
  assert.equal(h.store.getWorkItem(source.id).status, 'completed');

  const target = h.publish('b', 'B 对接接口');
  const relation = h.relate('context', source, target);
  const pinned = h.store.getRelation(relation.id).pinned;
  assert.match(pinned.summary, /出处：项目 a（a）的任务「A 产出接口约定」，report 阶段第 1 次尝试/);
  assert.equal(pinned.stageId, h.store.listStageTasks(source.id).at(-1).id);
  h.results.set('B 对接接口', execution => execution.stage.stageKey === 'test' ? `按约定解析纯文本版本号\nCONTEXT_USED: ${relation.id}` : '报告：已对接');
  await h.scheduler.runUntilIdle();

  const run = h.runs.find(r => r.title === 'B 对接接口' && r.stage === 'test');
  assert.ok(run.briefing.some(line => line.includes(`【资料 ${relation.id}】`)));
  assert.ok(run.briefing.some(line => line.includes('/version 返回纯文本版本号')));
  const done = h.store.getRelation(relation.id);
  assert.equal(done.delivered.attempt, 1);
  assert.equal(done.delivered.digest, pinned.digest);
  assert.equal(done.adopted.evidence, `CONTEXT_USED: ${relation.id}`);
  assert.equal(done.adopted.stageId, stageOf(h.store, target).id);
  // 输入清单：这次尝试的输入版本与载入的资料版本
  assert.deepEqual(h.store.inputManifest(stageOf(h.store, target).id).contexts.map(c => [c.relationId, c.digest]), [[relation.id, pinned.digest]]);
  // 报告阶段也收到了同一份资料，但没有声明采用，不会改写已采用的记录
  assert.equal(relationState(done, h.store.getWorkItem(source.id)), '已采用（第 1 次尝试）');
  for (const event of h.store.listWorkItemEvents(target.id)) TaskEventSchema.parse(event);
});

test('depends_on across projects blocks the later task until the earlier one fully completes; unrelated tasks keep running', async t => {
  const h = harness(t);
  const release = h.gate('A 迁移数据');
  const source = h.publish('a', 'A 迁移数据');
  const target = h.publish('b', 'B 用新数据');
  const unrelated = h.publish('b', 'C 不相关');
  h.relate('depends_on', source, target);
  h.scheduler.start();
  await waitFor(() => h.store.getWorkItem(unrelated.id).status === 'completed', 'unrelated C completes');
  assert.equal(stageOf(h.store, target).attempts, 0);
  assert.equal(stageOf(h.store, target).waitingReason, '等待前置任务「A 迁移数据」（项目 a）完成');
  release();
  await waitFor(() => h.store.getWorkItem(target.id).status === 'completed', 'B continues after A completes');
  const order = h.runs.map(r => `${r.title}:${r.stage}`);
  assert.ok(order.lastIndexOf('A 迁移数据:report') < order.indexOf('B 用新数据:test'));
});

test('cycles across projects and through old same-project dependencies are refused', t => {
  const h = harness(t);
  const a = h.publish('a', 'A'), b = h.publish('b', 'B'), c = h.publish('a', 'C');
  h.relate('depends_on', a, b);
  assert.throws(() => h.relate('depends_on', b, a), /循环依赖/);
  // 旧的同项目依赖也算进环：C 依赖 A（旧数组），A 再依赖 C 会成环
  h.db.prepare('UPDATE work_items SET dependencies = ? WHERE id = ?').run(JSON.stringify([a.id]), c.id);
  assert.throws(() => h.relate('depends_on', c, a), /循环依赖/);
  assert.throws(() => h.relate('depends_on', a, a), /自己/);
  assert.throws(() => h.relate('depends_on', a, b), /已有相同的关系/);
});

test('a failed or stopped prerequisite stops the dependent from starting, with a clear reason', async t => {
  const h = harness(t);
  const source = h.publish('a', 'A 失败');
  const target = h.publish('b', 'B 等 A');
  h.relate('depends_on', source, target);
  h.results.set('A 失败:fail', '编译失败');
  await h.scheduler.runUntilIdle();
  await h.scheduler.tick();
  assert.equal(h.store.getWorkItem(source.id).status, 'failed');
  const stage = stageOf(h.store, target);
  assert.equal(stage.status, 'needs_attention');
  assert.equal(stage.attentionReason, '等待前置任务「A 失败」（项目 a）：已失败，后置工作不会启动');
  assert.equal(h.runs.some(r => r.title === 'B 等 A'), false);
  assert.match(h.scheduler.workItemControls(target.id)?.reason ?? h.store.retryBlockReason(stage), /已失败/);
});

test('a changed source never silently replaces a loaded version; each consumer keeps its own delivery state', async t => {
  const h = harness(t);
  const source = h.publish('a', 'A 结论');
  h.results.set('A 结论', () => '第一版结论');
  await h.scheduler.runUntilIdle();
  const loaded = h.publish('b', 'B 已载入');
  const waiting = h.publish('b', 'C 未开始');
  const first = h.relate('context', source, loaded);
  const second = h.relate('context', source, waiting);
  h.store.claimStage(stageOf(h.store, loaded).id, 'core', 90_000, 'worker');
  const v1 = h.store.getRelation(first.id).pinned.digest;
  assert.equal(h.store.getRelation(first.id).delivered.digest, v1);

  // 来源重新完成并给出不同的结论（模拟：最后阶段重跑）
  const last = h.store.listStageTasks(source.id).at(-1);
  h.db.prepare("UPDATE stage_tasks SET status='ready', result=NULL WHERE id=?").run(last.id);
  h.db.prepare("UPDATE work_items SET status='running' WHERE id=?").run(source.id);
  const again = h.store.claimStage(last.id, 'core', 90_000, 'worker');
  h.store.completeStage(again, 'core', '第二版结论：字段改名');

  const kept = h.store.getRelation(first.id);
  assert.equal(kept.pinned.digest, v1, 'the loaded consumer keeps the version it loaded');
  assert.ok(kept.sourceChangedAt);
  const replaced = h.store.getRelation(second.id);
  assert.notEqual(replaced.pinned.digest, v1, 'the consumer that has not loaded yet gets the new version');
  assert.match(replaced.pinned.summary, /第二版结论/);
  assert.equal(replaced.delivered, undefined);
  const keys = h.store.listEventsAfter(0).map(e => notificationFor(e, h.store)).filter(Boolean).map(n => n.key);
  assert.ok(keys.includes(`relation-changed:${first.id}`));
  assert.ok(!keys.includes(`relation-changed:${second.id}`));
});

test('references cannot cross the authorized projects, and secrets or chat history never enter the summary', async t => {
  const h = harness(t);
  const source = h.publish('a', 'A 带密钥');
  // 运行时拼出的假令牌：符合打码规则，但不是真的凭证
  const fakeToken = 'ghp_' + 'x'.repeat(36);
  h.results.set('A 带密钥', () => `结论：token ${fakeToken} 已轮换`);
  h.store.postDiscussion?.(source.id, '只在讨论区出现的私聊内容');
  await h.scheduler.runUntilIdle();
  const target = h.publish('b', 'B');
  assert.throws(() => h.store.createRelation({ kind: 'context', sourceWorkItemId: source.id, targetWorkItemId: target.id, reason: 'r' }, 'admin', 'admin', ['b']), /授权的项目/);
  assert.throws(() => h.store.createRelation({ kind: 'context', sourceWorkItemId: source.id, targetWorkItemId: target.id, reason: 'r' }, 'coordination', 'admin', ['a', 'b']), /必须附依据/);
  const relation = h.relate('context', source, target);
  const summary = h.store.getRelation(relation.id).pinned.summary;
  assert.ok(!summary.includes(fakeToken));
  assert.match(summary, /token ghp_\*\*\*\* 已轮换/);
  assert.doesNotMatch(summary, /私聊/);
  const briefing = contextBriefing(h.store, h.store.getWorkItem(target.id)).join('\n');
  assert.ok(!briefing.includes(fakeToken));
  assert.doesNotMatch(briefing, /私聊/);
});

test('adding a prerequisite to a task that already started goes through the running correction', t => {
  const h = harness(t);
  const source = h.publish('a', 'A');
  const target = h.publish('b', 'B 已开始');
  h.store.claimStage(stageOf(h.store, target).id, 'core', 90_000, 'worker');
  const relation = h.relate('depends_on', source, target);
  const [instruction] = h.store.listInstructions(target.id);
  assert.equal(instruction.clientKey, `relation:${relation.id}`);
  assert.equal(instruction.status, 'pausing');
  assert.match(instruction.body, /新增前置任务「A」（项目 a）/);
  assert.ok(h.store.getWorkItem(target.id).pausedByInstruction);
  // 旧尝试退出后重新就绪，再按依赖等待
  h.store.settleInstructions(target.id);
  assert.equal(h.store.claimStage(stageOf(h.store, target).id, 'core', 90_000, 'worker'), undefined);
  assert.match(h.store.dependencyReason(target.id), /等待前置任务「A」/);
});

test('relations that affect commitments wait for approval and do not block; removing a prerequisite releases the target', async t => {
  const h = harness(t);
  const source = h.publish('a', 'A');
  const target = h.publish('b', 'B');
  const pending = h.relate('depends_on', source, target, { affectsCommitments: true });
  assert.equal(pending.status, 'awaiting_decision');
  assert.equal(h.store.dependencyReason(target.id), undefined);
  assert.ok(h.store.listEventsAfter(0).map(e => notificationFor(e, h.store)).filter(Boolean).some(n => n.key === `relation:${pending.id}`));
  h.store.decideRelation(pending.id, 'approved', undefined, 'admin');
  assert.match(h.store.dependencyReason(target.id), /等待前置任务「A」/);
  assert.throws(() => h.store.decideRelation(pending.id, 'approved', undefined, 'admin'), /不需要决定/);
  h.store.removeRelation(pending.id, '不再需要', 'admin');
  assert.equal(h.store.dependencyReason(target.id), undefined);
  assert.equal(relationState(h.store.getRelation(pending.id)), '已移除：不再需要（admin）');
  assert.throws(() => h.store.removeRelation(pending.id, 'x', 'admin'), /已不再生效/);
});

test('HTTP: relations are created, listed for the inbox, decided and shown in both task details', async t => {
  const h = harness(t);
  const request = await h.api();
  const source = h.publish('a', 'A'), target = h.publish('b', 'B');
  const body = { kind: 'depends_on', sourceWorkItemId: source.id, targetWorkItemId: target.id, reason: '先迁移数据', affectsCommitments: true };
  const created = await request('/work-item-relations', body);
  assert.equal(created.status, 201);
  const relation = WorkItemRelationSchema.parse(await created.json());
  assert.equal((await request('/work-item-relations', body)).status, 409);
  assert.equal((await request('/work-item-relations', { ...body, targetWorkItemId: 'missing' })).status, 404);
  assert.deepEqual((await (await request('/work-item-relations')).json()).relations.map(r => r.id), [relation.id]);
  assert.equal((await request(`/work-item-relations/${relation.id}/decision`, { decision: 'approved' })).status, 200);
  for (const id of [source.id, target.id]) {
    const detail = WorkItemDetailSchema.parse(await (await request(`/work-items/${id}`)).json());
    assert.deepEqual(detail.relations.map(r => [r.id, r.status]), [[relation.id, 'active']]);
  }
  assert.equal((await request(`/work-item-relations/${relation.id}/remove`, { reason: '取消' })).status, 200);
  const doc = buildOpenApiDocument('test');
  for (const path of ['/api/v1/work-item-relations', '/api/v1/work-item-relations/{id}/decision', '/api/v1/work-item-relations/{id}/remove']) assert.ok(doc.paths[path]);
});

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
async function waitFor(check, what, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await check()) return;
    if (Date.now() > deadline) throw new Error(`等待超时：${what}`);
    await sleep(20);
  }
}

test('the pinned conclusion comes from the last stage an agent ran, not from core delivery, merge or release steps', () => {
  const stage = (capability, result, status = 'completed') => ({ id: capability, stageKey: capability, capability, status, attempts: 1, result });
  // 开发任务：发布阶段的结果只有「发布成功」，响应格式写在研发 / 测试的结果里
  const development = [stage('classify', 'feature/clear'), stage('develop', '/health 返回 {ok, uptime}'), stage('deliver', '已推送并开草稿 PR'),
    stage('ci', 'CI 全部通过'), stage('test', '格式：ok 布尔、uptime 整数秒'), stage('merge', 'PR #7 已合并'), stage('release', '已核验：发布到 production 成功')];
  assert.equal(conclusionStage(development).capability, 'test');
  // 没有 Agent 阶段的结果时退回最后一个完成的阶段；没有完成的阶段时为空
  assert.equal(conclusionStage([stage('deliver', '已推送'), stage('merge', '已合并')]).capability, 'merge');
  assert.equal(conclusionStage([stage('develop', 'x', 'failed')]), undefined);
});
