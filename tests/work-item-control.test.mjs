import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDatabase } from '../src/task-center/db.ts';
import { TaskStore } from '../src/task-center/store.ts';
import { TaskScheduler } from '../src/task-center/scheduler.ts';
import { AgentRegistry } from '../src/task-center/agents.ts';
import { AdminTokenStore } from '../src/task-center/auth.ts';
import { BudgetLedger } from '../src/task-center/budget.ts';
import { createTaskCenterServer } from '../src/task-center/http.ts';
import { WorkItemDetailSchema, WorkItemEventsSchema } from '../src/task-center/api-contract.ts';
import { DockerStageExecutor } from '../src/task-center/docker-executor.ts';
import { RoutingExecutor } from '../src/task-center/executor.ts';
import { ProductFlowExecutor } from '../src/task-center/product.ts';
import { CoreClient } from '../desktop/src/api.ts';

/** 在临时数据目录写入某次尝试的执行记录，模拟容器曾经启动过 */
function attemptDir(t, stage = { id: 'stage', attempts: 1 }) {
  const dataDir = mkdtempSync(join(tmpdir(), 'item-control-data-'));
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  mkdirSync(join(dataDir, 'attempts', stage.id), { recursive: true });
  writeFileSync(join(dataDir, 'attempts', stage.id, `attempt-${stage.attempts}.json`), JSON.stringify({ container: `aos-${stage.id}` }));
  return dataDir;
}

function harness(t, { executor: supplied, budgetCheck = false, extraAgents = [], externalRuns = () => [], globalConcurrency = 1 } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'item-control-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'tc.db');
  const { db } = openDatabase(file);
  t.after(() => db.close());
  const store = new TaskStore(db);
  const project = { id: 'p', name: 'p', workspaceDir: dir, maxConcurrency: 1, budget: { limitUsd: 1 }, models: {} };
  const agent = { id: 'tester', role: 'tester', capabilities: ['test', 'report', 'product'], engine: 'claude-code', provider: 'anthropic', model: 'm', skills: [], projects: ['p'], maxConcurrency: 1 };
  const registry = new AgentRegistry([agent, ...extraAgents], [project]);
  const ledger = new BudgetLedger(db, { projects: [project], budget: {} });
  const executor = supplied ?? { run: async () => ({ output: 'ok' }), inspectInterrupted: async () => ({ kind: 'restart' }) };
  const makeScheduler = () => new TaskScheduler(store, executor, [project], {
    owner: 'core', agents: registry, leaseMs: 90_000, pollIntervalMs: 20, externalRuns, globalConcurrency,
    ...(budgetCheck ? { retryBlockedReason: (p, a) => ledger.retryBlockReason(p.id, a.provider) } : {}),
  });
  const scheduler = makeScheduler();
  t.after(() => scheduler.stop());
  function blocked({ failed = false, template = 'standalone-test' } = {}) {
    const item = store.createWorkItem({ projectId: 'p', template, title: 'blocked', goal: 'g' });
    const stage = store.listStageTasks(item.id)[0];
    store.claimStage(stage.id, 'old-core', 90_000, agent.id);
    if (failed) store.failStage(stage.id, 'old-core', 'exit 137');
    else store.markNeedsAttention(stage.id, 'old-core', '需要人工处理');
    return { item, stage: store.getStageTask(stage.id), input: { stageId: stage.id, attempt: 1, note: '已处理原因' } };
  }
  async function api() {
    const tokens = new AdminTokenStore(db);
    const token = tokens.issue();
    const server = createTaskCenterServer({ store, tokens, projects: [project], ledger, controls: scheduler });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    t.after(() => { server.closeAllConnections(); server.close(); });
    const url = `http://127.0.0.1:${server.address().port}`;
    const request = (path, body, auth = true) => fetch(`${url}/api/v1${path}`, { method: body ? 'POST' : 'GET', headers: { ...(auth ? { authorization: `Bearer ${token}` } : {}), 'content-type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) });
    return { request, client: new CoreClient(url, token) };
  }
  return { db, file, store, scheduler, makeScheduler, project, ledger, blocked, api };
}

test('retry preserves task/history, is version-bound, and a restarted scheduler creates only one new attempt', async t => {
  const c = harness(t);
  const { item, stage, input } = c.blocked();
  const { client, request } = await c.api();
  assert.equal((await client.workItem(item.id)).controls.retry, true);
  const detail = WorkItemDetailSchema.parse(await client.controlWorkItem(item.id, 'retry', input));
  assert.equal(detail.id, item.id);
  assert.equal(detail.status, 'running');
  assert.equal(detail.stages[0].attempts, 1);
  assert.equal((await request(`/work-items/${item.id}/retry`, input)).status, 409);
  const events = WorkItemEventsSchema.parse(await client.workItemEvents(item.id)).events;
  assert.equal(events.filter(e => e.type === 'work_item.controlled').length, 1);
  assert.deepEqual(events.at(-1).payload, { workItemId: item.id, stageId: stage.id, attempt: 1, action: 'retry', actor: 'admin', note: input.note });
  const restarted = c.makeScheduler();
  await restarted.runUntilIdle();
  await restarted.stop();
  assert.equal(c.store.getStageTask(stage.id).attempts, 2);
  assert.equal(c.store.getWorkItem(item.id).status, 'completed');
  assert.equal(c.store.listWorkItems().length, 1);
});

test('specified retry persists and claims only the chosen Agent after restart and busy wait', async t => {
  const codex = { id:'codex',role:'Codex',capabilities:['test','report'],engine:'codex',provider:'openai',model:'new',skills:[],projects:['p'],maxConcurrency:1 };
  let busy = true; const observed = [];
  const c = harness(t, { extraAgents:[codex], globalConcurrency:2, externalRuns:()=>busy ? [{projectId:'p',agentId:'codex'}] : [],
    executor:{run:async ({agent})=>{observed.push(agent.id);return {output:'ok'}},inspectInterrupted:async()=>({kind:'restart'})} });
  c.project.maxConcurrency=2;
  const {item,stage,input}=c.blocked(); const {client}=await c.api();
  const controls=(await client.workItem(item.id)).controls;
  assert.ok(controls.agents.some(agent=>agent.id==='codex' && !agent.reason));
  const detail=WorkItemDetailSchema.parse(await client.controlWorkItem(item.id,'retry',{...input,agentId:'codex'}));
  assert.equal(detail.stages[0].agentId,'tester'); assert.equal(detail.stages[0].retryAgentId,'codex');
  assert.equal(c.store.claimStage(stage.id,'competitor',90000,'tester'),undefined);
  const reopened=openDatabase(c.file).db;assert.equal(new TaskStore(reopened).getStageTask(stage.id).retryAgentId,'codex');reopened.close();
  const restarted=c.makeScheduler();await restarted.tick();
  assert.equal(c.store.getStageTask(stage.id).retryAgentId,'codex');assert.match(c.store.getStageTask(stage.id).waitingReason,/等待指定 Agent/);assert.deepEqual(observed,[]);
  codex.model='changed-after-restart';
  busy=false; await restarted.runUntilIdle();await restarted.stop();
  assert.equal(observed[0],'codex');assert.equal(c.store.getStageTask(stage.id).retryAgentId,undefined);
  const event=WorkItemEventsSchema.parse(await client.workItemEvents(item.id)).events.find(e=>e.type==='work_item.controlled');
  assert.equal(event.payload.oldAgentId,'tester');assert.equal(event.payload.newAgentId,'codex');assert.deepEqual(event.payload.route,{engine:'codex',provider:'openai',model:'new'});
  const claimed=WorkItemEventsSchema.parse(await client.workItemEvents(item.id)).events.find(e=>e.type==='stage_task.updated' && e.payload.route);
  assert.equal(claimed.payload.stageTask.attempts,2);assert.equal(claimed.payload.route.model,'changed-after-restart');
});

test('specified retry refuses an ineligible Agent and checks the selected Agent budget', async t => {
  const codex={id:'codex',role:'Codex',capabilities:['test'],engine:'codex',provider:'openai',model:'new',skills:[],projects:['p'],maxConcurrency:1};
  const c=harness(t,{extraAgents:[codex],budgetCheck:true});const {item,stage,input}=c.blocked();
  await assert.rejects(c.scheduler.controlWorkItem(item.id,'retry',{...input,agentId:'unknown'},'admin'),/不具备/);
  c.ledger.block('p','openai','missing usage');
  assert.match(c.scheduler.workItemControls(item.id).agents.find(agent=>agent.id==='codex').reason,/封禁/);
  await assert.rejects(c.scheduler.controlWorkItem(item.id,'retry',{...input,agentId:'codex'},'admin'),/封禁/);
  assert.equal(c.store.getStageTask(stage.id).status,'needs_attention');
  await assert.rejects(c.scheduler.controlWorkItem(item.id,'stop',{...input,agentId:'codex'},'admin'),/不能指定/);
});

test('a manual retry restarts the automatic retry budget: the next interruption is inspected, not parked', async t => {
  const inspected = [];
  const c = harness(t, { executor: { run: async () => ({ output: 'ok' }), inspectInterrupted: async stage => { inspected.push(stage.attempts); return { kind: 'completed', output: '容器已完成' }; } } });
  const { item, stage } = c.blocked();
  // The stage already used up the automatic retries (default cap 3) before the admin stepped in.
  c.db.prepare('UPDATE stage_tasks SET attempts = 3 WHERE id = ?').run(stage.id);
  await c.scheduler.controlWorkItem(item.id, 'retry', { stageId: stage.id, attempt: 3 }, 'admin');
  assert.equal(c.store.getStageTask(stage.id).retryBase, 3);
  // The retried attempt runs on a core that then dies, leaving its claim behind.
  c.store.claimStage(stage.id, 'old-core', 90_000, 'tester');
  assert.equal(c.store.getStageTask(stage.id).attempts, 4);
  await c.scheduler.tick();
  assert.deepEqual(inspected, [4]);
  assert.equal(c.store.getStageTask(stage.id).status, 'completed');
  assert.equal(c.store.getStageTask(stage.id).result, '容器已完成');
});

test('after a manual retry the cap counts only attempts since that retry', async t => {
  const c = harness(t);
  const { item, stage } = c.blocked();
  c.db.prepare('UPDATE stage_tasks SET attempts = 3 WHERE id = ?').run(stage.id);
  await c.scheduler.controlWorkItem(item.id, 'retry', { stageId: stage.id, attempt: 3 }, 'admin');
  c.db.prepare('UPDATE stage_tasks SET attempts = 5 WHERE id = ?').run(stage.id);
  c.store.claimStage(stage.id, 'old-core', 90_000, 'tester');
  await c.scheduler.tick();
  assert.equal(c.store.getStageTask(stage.id).status, 'needs_attention');
  assert.match(c.store.getStageTask(stage.id).attentionReason, /已中断 3 次（自上次手动重试起），超过自动重试上限 3/);
});

test('retry waits for old execution, serializes simultaneous requests and rejects changed attempts', async t => {
  let finish;
  const c = harness(t, { executor: { run: async () => ({ output: 'ok' }), inspectInterrupted: async () => ({ kind: 'restart' }), ensureStopped: () => new Promise(resolve => { finish = resolve; }) } });
  const { item, stage, input } = c.blocked();
  const first = c.scheduler.controlWorkItem(item.id, 'retry', input, 'admin');
  assert.equal(c.store.getStageTask(stage.id).status, 'needs_attention');
  await assert.rejects(c.scheduler.controlWorkItem(item.id, 'retry', input, 'admin'), /正在处理/);
  await c.scheduler.tick();
  assert.equal(c.store.getStageTask(stage.id).attempts, 1);
  finish();
  await first;
  assert.equal(c.store.getStageTask(stage.id).status, 'ready');
  c.store.claimStage(stage.id, 'other', 90000, 'tester');
  c.store.markNeedsAttention(stage.id, 'other', '另一轮受阻');
  await assert.rejects(c.scheduler.controlWorkItem(item.id, 'stop', input, 'admin'), /已变化/);
});

test('stop failure leaves task blocked; budget/usage blocks cannot be bypassed by retry', async t => {
  const c = harness(t, { budgetCheck: true, executor: { run: async () => ({ output: 'ok' }), inspectInterrupted: async () => ({ kind: 'restart' }), ensureStopped: async () => { throw new Error('Docker unavailable'); } } });
  const { item, stage, input } = c.blocked();
  c.ledger.block('p', 'anthropic', '无法计量');
  assert.equal(c.scheduler.workItemControls(item.id).retry, false);
  await assert.rejects(c.scheduler.controlWorkItem(item.id, 'retry', input, 'admin'), /封禁/);
  c.ledger.unblock('p', 'anthropic');
  c.project.budget.limitUsd = 0;
  await assert.rejects(c.scheduler.controlWorkItem(item.id, 'retry', input, 'admin'), /预算不足/);
  await assert.rejects(c.scheduler.controlWorkItem(item.id, 'stop', input, 'admin'), /旧执行未确认退出/);
  assert.equal(c.store.getStageTask(stage.id).status, 'needs_attention');
});

test('an attempt that never started a container stops without querying Docker', async t => {
  const docker = { findByLabel: async () => { throw new Error('daemon down'); }, exec: async () => { throw new Error('must not run docker'); } };
  const worker = new DockerStageExecutor({ dataDir: attemptDir(t, { id: 'other', attempts: 1 }), worker: {}, docker });
  await worker.ensureStopped({ id: 'stage', attempts: 1 });
  await worker.ensureStopped({ id: 'stage', attempts: 0 });
  await assert.rejects(worker.ensureStopped({ id: 'other', attempts: 1 }), /daemon down/);
});

test('an unconfirmed worker exit is reported in controls and cleared once confirmed', async t => {
  let fail = true;
  const c = harness(t, { executor: { run: async () => ({ output: 'ok' }), inspectInterrupted: async () => ({ kind: 'restart' }), ensureStopped: async () => { if (fail) throw new Error('查询容器失败：daemon down'); } } });
  const { item, input } = c.blocked();
  await assert.rejects(c.scheduler.controlWorkItem(item.id, 'stop', input, 'admin'), /旧执行未确认退出.*恢复 Docker 后再操作/);
  const controls = c.scheduler.workItemControls(item.id);
  assert.equal(controls.stop, true, 'the button stays usable so the admin can try again after Docker recovers');
  assert.equal(controls.retry, true);
  assert.equal(controls.exitUnconfirmed, '查询容器失败：daemon down');
  const { client } = await c.api();
  assert.equal(WorkItemDetailSchema.parse(await client.workItem(item.id)).controls.exitUnconfirmed, '查询容器失败：daemon down');
  fail = false;
  await c.scheduler.controlWorkItem(item.id, 'stop', input, 'admin');
  assert.ok(c.store.getWorkItem(item.id).stoppedAt);
});

test('pending gates/escalations/clarification cannot be bypassed; stop closes pending decisions', async t => {
  for (const kind of ['gate', 'escalation', 'clarification']) {
    const c = harness(t);
    const { item, stage, input } = c.blocked({ template: 'product-analysis' });
    const base = { projectId: 'p', workItemId: item.id, stageId: stage.id, attempt: 1 };
    if (kind === 'gate') c.store.openGate({ ...base, gate: 'plan', subject: {}, objectVersion: 'v1', evidence: {} });
    if (kind === 'escalation') c.store.openEscalation({ ...base, kind: 'network', subject: 'example.com' });
    if (kind === 'clarification') c.store.submitClarification({ ...base, questions: ['why?'], content: 'why?' });
    await assert.rejects(c.scheduler.controlWorkItem(item.id, 'retry', input, 'admin'), /先处理|先回答/);
    await c.scheduler.controlWorkItem(item.id, 'stop', input, 'admin');
    assert.ok(c.store.getWorkItem(item.id).stoppedAt);
    assert.equal(c.store.listGates({ workItemId: item.id, status: 'pending' }).length, 0);
    assert.equal(c.store.listEscalations({ workItemId: item.id, status: 'pending' }).length, 0);
    assert.ok(!c.store.listArtifacts({ workItemId: item.id }).some(a => a.status === 'pending'));
    await assert.rejects(c.scheduler.controlWorkItem(item.id, 'retry', input, 'admin'), /不在可处理/);
  }
});

test('stop fails current/downstream stages, persists through reopening, cannot be claimed and is audited once', async t => {
  const c = harness(t);
  const { item, stage, input } = c.blocked({ failed: true });
  const { client, request } = await c.api();
  const stopped = await client.controlWorkItem(item.id, 'stop', input);
  assert.ok(stopped.stoppedAt);
  assert.match(stopped.stopReason, /已处理原因/);
  assert.ok(stopped.stages.every(s => s.status === 'failed'));
  assert.equal(c.store.claimStage(stage.id, 'stale', 90000), undefined);
  assert.equal((await request(`/work-items/${item.id}/stop`, input)).status, 409);
  const reopened = openDatabase(c.file).db;
  assert.ok(new TaskStore(reopened).getWorkItem(item.id).stoppedAt);
  reopened.close();
  assert.equal((await client.workItemEvents(item.id)).events.filter(e => e.type === 'work_item.controlled').length, 1);
});

test('HTTP requires auth, validates body, rejects stale state and exposes OpenAPI contracts', async t => {
  const c = harness(t);
  const { item, input } = c.blocked();
  const { request } = await c.api();
  assert.equal((await request(`/work-items/${item.id}/retry`, input, false)).status, 401);
  assert.equal((await request(`/work-items/${item.id}/retry`, { ...input, attempt: -1 })).status, 400);
  assert.equal((await request('/work-items/missing/stop', input)).status, 404);
  assert.equal((await request(`/work-items/${item.id}/retry`, { ...input, stageId: 'wrong' })).status, 409);
  const doc = await (await request('/openapi.json')).json();
  assert.ok(doc.paths['/api/v1/work-items/{id}/retry']);
  assert.ok(doc.paths['/api/v1/work-items/{id}/stop']);
  assert.ok(doc.components.schemas.WorkItemControl);
});

test('tasks already in cleanup cannot resume but can stop', async t => {
  const c = harness(t);
  const { item, input } = c.blocked({ failed: true });
  c.store.scheduleCleanup({ workItemId: item.id, kind: 'remove_worktrees', dueAt: new Date().toISOString() });
  await assert.rejects(c.scheduler.controlWorkItem(item.id, 'retry', input, 'admin'), /清理流程/);
  await c.scheduler.controlWorkItem(item.id, 'stop', input, 'admin');
  assert.ok(c.store.getWorkItem(item.id).stoppedAt);
});

test('a failed task keeps retry while its worktree removal is only scheduled, and retry revokes it', async t => {
  const c = harness(t);
  const { item, input } = c.blocked({ failed: true });
  const later = new Date(Date.now() + 3 * 86_400_000).toISOString();
  c.store.scheduleCleanup({ workItemId: item.id, kind: 'remove_worktrees', dueAt: later });
  c.store.recordDiffSummary({ workItemId: item.id, branch: 'agent-os/x', base: 'a', head: 'b', commits: [], files: [], stat: '' });
  assert.equal(c.scheduler.workItemControls(item.id).retry, true);
  await c.scheduler.controlWorkItem(item.id, 'retry', input, 'admin');
  assert.equal(c.store.getWorkItem(item.id).status, 'running');
  assert.deepEqual(c.store.listCleanups({ workItemId: item.id }), []);
  assert.equal(c.store.getDiffSummary(item.id), undefined);
});

test('Docker removes a container that was created but never started instead of waiting for it to exit', async t => {
  const calls = [];
  let containers = [{ id: 'old', state: 'created' }];
  const docker = {
    findByLabel: async () => containers,
    exec: async args => { calls.push(args); if (args[0] === 'rm') containers = []; return { code: 0 }; },
  };
  await new DockerStageExecutor({ dataDir: attemptDir(t), worker: {}, docker }).ensureStopped({ id: 'stage', attempts: 1 });
  assert.deepEqual(calls, [['rm', '--force', 'old']]);
});

test('Docker confirms only labeled old containers stopped and propagates daemon errors through wrappers', async t => {
  const calls = [];
  let state = 'running';
  const docker = {
    findByLabel: async labels => { calls.push(labels); return [{ id: 'old', state }]; },
    exec: async args => { calls.push(args); state = 'exited'; return { code: 0 }; },
  };
  const worker = new DockerStageExecutor({ dataDir: attemptDir(t), worker: {}, docker });
  const wrapped = new ProductFlowExecutor({}, new RoutingExecutor({ cli: worker, direct: worker }));
  await wrapped.ensureStopped({ id: 'stage', attempts: 1 });
  assert.deepEqual(calls[0], { 'agent-os.managed': 'true', 'agent-os.stage': 'stage' });
  assert.deepEqual(calls[1], ['stop', '--time', '5', 'old']);
  docker.findByLabel = async () => { throw new Error('daemon down'); };
  await assert.rejects(wrapped.ensureStopped({ id: 'stage', attempts: 1 }), /daemon down/);
});

test('core and direct controls do not require Docker; a budget change during exit confirmation is rechecked', async t => {
  const routing = new RoutingExecutor({ cli: { ensureStopped: async () => { throw new Error('must not query Docker'); } }, direct: {} });
  await routing.ensureStopped({ id: 'core-stage' }, { engine: 'core' });
  await routing.ensureStopped({ id: 'direct-stage' }, { engine: 'direct' });
  let finish;
  const c = harness(t, { budgetCheck: true, executor: { ensureStopped: () => new Promise(resolve => { finish = resolve; }) } });
  const { item, input } = c.blocked();
  const operation = c.scheduler.controlWorkItem(item.id, 'retry', input, 'admin');
  c.ledger.block('p', 'anthropic', '计量缺失');
  finish();
  await assert.rejects(operation, /封禁/);
  assert.equal(c.store.getWorkItem(item.id).status, 'needs_attention');
});
