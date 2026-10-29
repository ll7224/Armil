// 发布任务时按阶段能力指定执行 Agent（#90）：只对各阶段第一次认领有效，手动重试的指定优先。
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
import { PublishAgentOptionsSchema, WorkItemDetailSchema } from '../src/task-center/api-contract.ts';
import { agentChoiceHtml, readAgentChoice } from '../desktop/src/agent-choice.ts';
import { buildTimeline } from '../desktop/src/timeline.ts';
import { followUpFor } from '../src/task-center/classifier.ts';

const base = { skills: [], projects: ['p'], maxConcurrency: 1 };
/** pm 排在前面：不指定时同等负载按配置顺序挑 pm */
const agentDefs = [
  { ...base, id: 'pm', role: '产品经理', capabilities: ['product'], engine: 'direct', provider: 'anthropic', model: 'claude-opus' },
  { ...base, id: 'codex', role: 'Codex', capabilities: ['product', 'test'], engine: 'direct', provider: 'openai', model: 'gpt-terra' },
  { ...base, id: 'tester', role: '测试', capabilities: ['test', 'report'], engine: 'direct', provider: 'anthropic', model: 'claude-sonnet' },
];
const project = { id: 'p', name: 'P', workspaceDir: process.cwd(), maxConcurrency: 2, models: {} };

function harness(t, run = async () => ({ output: 'ok' })) {
  const dir = mkdtempSync(join(tmpdir(), 'publish-agents-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { db } = openDatabase(join(dir, 'tc.db'));
  t.after(() => db.close());
  const store = new TaskStore(db);
  const runs = [];
  const executor = { run: async execution => { runs.push({ stage: execution.stage.stageKey, agent: execution.agent.id, attempt: execution.stage.attempts }); return run(execution); },
    inspectInterrupted: async () => ({ kind: 'restart' }) };
  const make = () => new TaskScheduler(store, executor, [project], { owner: 'core', agents: new AgentRegistry(agentDefs, [project]), leaseMs: 90_000, pollIntervalMs: 10, globalConcurrency: 2 });
  const scheduler = make();
  t.after(() => scheduler.stop());
  return { db, store, scheduler, make, runs };
}

test('without a choice the first eligible agent runs; with one, the chosen agent claims the first attempt', async t => {
  const h = harness(t);
  const auto = h.store.createWorkItem({ projectId: 'p', template: 'product-analysis', title: 'auto', goal: 'g' });
  const chosen = h.store.createWorkItem({ projectId: 'p', template: 'product-analysis', title: 'chosen', goal: 'g', requestedAgents: { product: 'codex' } });
  await h.scheduler.runUntilIdle();
  assert.equal(h.store.listStageTasks(auto.id)[0].agentId, 'pm');
  assert.equal(h.store.listStageTasks(chosen.id)[0].agentId, 'codex');
  assert.deepEqual(h.store.getWorkItem(chosen.id).requestedAgents, { product: 'codex' });
});

test('choices are per capability and survive a core restart before the first claim', async t => {
  const h = harness(t);
  const item = h.store.createWorkItem({ projectId: 'p', template: 'standalone-test', title: 't', goal: 'g', requestedAgents: { test: 'codex', report: 'tester' } });
  const restarted = h.make();
  t.after(() => restarted.stop());
  await restarted.runUntilIdle();
  assert.deepEqual(h.runs.map(run => [run.stage, run.agent]), [['test', 'codex'], ['report', 'tester']]);
  assert.equal(h.store.getWorkItem(item.id).status, 'completed');
});

test('without a template, the product stage appended after classification still honours the choice', async t => {
  const classifier = { ...base, id: 'classifier', role: '分类', capabilities: ['classify'], engine: 'direct', provider: 'anthropic', model: 'm' };
  const dir = mkdtempSync(join(tmpdir(), 'publish-agents-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { db } = openDatabase(join(dir, 'tc.db'));
  t.after(() => db.close());
  const store = new TaskStore(db);
  const runs = [];
  const classification = { taskType: 'analysis', clarity: 'ambiguous', summary: 's', reasoning: 'r', confidence: 0.9 };
  const executor = { inspectInterrupted: async () => ({ kind: 'restart' }), run: async ({ stage, agent }) => {
    runs.push([stage.stageKey, agent.id]);
    return stage.stageKey === 'classify' ? { output: 'classified', followUp: followUpFor(classification) } : { output: 'ok' };
  } };
  const scheduler = new TaskScheduler(store, executor, [project], { owner: 'core', agents: new AgentRegistry([classifier, ...agentDefs], [project]), leaseMs: 90_000, pollIntervalMs: 10 });
  t.after(() => scheduler.stop());
  const item = store.createWorkItem({ projectId: 'p', title: 't', goal: 'g', requestedAgents: { product: 'codex' } });
  await scheduler.runUntilIdle();
  assert.deepEqual(runs.slice(0, 2), [['classify', 'classifier'], ['product', 'codex']]);
  assert.equal(store.listStageTasks(item.id).find(stage => stage.stageKey === 'product').agentId, 'codex');
});

test('a busy chosen agent makes the stage wait instead of reassigning it', async t => {
  let release;
  const h = harness(t, async execution => {
    if (execution.workItem.title === 'holder') await new Promise(resolve => { release = resolve; });
    return { output: 'ok' };
  });
  const holder = h.store.createWorkItem({ projectId: 'p', template: 'product-analysis', title: 'holder', goal: 'g', requestedAgents: { product: 'codex' } });
  await h.scheduler.tick();
  const waiting = h.store.createWorkItem({ projectId: 'p', template: 'product-analysis', title: 'waiting', goal: 'g', requestedAgents: { product: 'codex' } });
  await h.scheduler.tick();
  const [stage] = h.store.listStageTasks(waiting.id);
  assert.equal(stage.status, 'ready');
  assert.match(stage.waitingReason, /等待指定 Agent codex 空闲/);
  assert.equal(h.store.listStageTasks(holder.id)[0].agentId, 'codex');
  release();
  await h.scheduler.runUntilIdle();
  assert.equal(h.store.listStageTasks(waiting.id)[0].agentId, 'codex');
});

test('the choice applies only to the first claim: a later manual retry without an agent picks automatically', async t => {
  let fail = true;
  const h = harness(t, async () => { if (fail) { fail = false; throw new Error('第一次失败'); } return { output: 'ok' }; });
  const item = h.store.createWorkItem({ projectId: 'p', template: 'product-analysis', title: 't', goal: 'g', requestedAgents: { product: 'codex' } });
  await h.scheduler.runUntilIdle();
  const [stage] = h.store.listStageTasks(item.id);
  assert.equal(stage.status, 'failed');
  assert.equal(stage.agentId, 'codex');
  await h.scheduler.controlWorkItem(item.id, 'retry', { stageId: stage.id, attempt: 1 }, 'admin');
  await h.scheduler.runUntilIdle();
  assert.deepEqual(h.runs.map(run => [run.agent, run.attempt]), [['codex', 1], ['pm', 2]], 'retry falls back to automatic selection');
});

test('a manual retry with an agent overrides the publish-time choice', async t => {
  let fail = true;
  const h = harness(t, async () => { if (fail) { fail = false; throw new Error('第一次失败'); } return { output: 'ok' }; });
  const item = h.store.createWorkItem({ projectId: 'p', template: 'product-analysis', title: 't', goal: 'g', requestedAgents: { product: 'codex' } });
  await h.scheduler.runUntilIdle();
  const [stage] = h.store.listStageTasks(item.id);
  await h.scheduler.controlWorkItem(item.id, 'retry', { stageId: stage.id, attempt: 1, agentId: 'pm' }, 'admin');
  await h.scheduler.runUntilIdle();
  assert.deepEqual(h.runs.map(run => run.agent), ['codex', 'pm']);
});

test('a chosen agent that loses eligibility leaves the stage waiting with a reason, never reassigned', async t => {
  const h = harness(t);
  const item = h.store.createWorkItem({ projectId: 'p', template: 'product-analysis', title: 't', goal: 'g', requestedAgents: { product: 'gone' } });
  await h.scheduler.tick();
  const [stage] = h.store.listStageTasks(item.id);
  assert.equal(stage.status, 'ready');
  assert.match(stage.waitingReason, /指定 Agent gone 不可用或不再具备阶段资格/);
  assert.equal(h.runs.length, 0);
});

test('HTTP: publish validates choices, exposes them, lists per-capability options and keeps the old contract', async t => {
  const h = harness(t);
  const tokens = new AdminTokenStore(h.db);
  const token = tokens.issue();
  const server = createTaskCenterServer({ store: h.store, tokens, projects: [project], ledger: new UsageLedger(h.db), controls: h.scheduler });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const url = path => `http://127.0.0.1:${server.address().port}${path}`;
  const auth = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };
  const publish = body => fetch(url('/api/v1/work-items'), { method: 'POST', headers: auth, body: JSON.stringify({ projectId: 'p', template: 'product-analysis', title: 't', goal: 'g', ...body }) });

  const bad = await publish({ agents: { product: 'tester' } });
  assert.equal(bad.status, 400);
  assert.match((await bad.json()).error, /tester 不能执行「product」阶段/);
  const ok = await publish({ agents: { product: 'codex' } });
  assert.equal(ok.status, 201);
  const detail = WorkItemDetailSchema.parse(await ok.json());
  assert.deepEqual(detail.requestedAgents, { product: 'codex' });
  const plain = await publish({});
  assert.equal(plain.status, 201);
  assert.equal((await plain.json()).requestedAgents, undefined);

  const options = PublishAgentOptionsSchema.parse(await (await fetch(url('/api/v1/projects/p/agent-options'), { headers: auth })).json());
  assert.deepEqual(options.options.map(option => [option.capability, option.agents.map(agent => agent.id)]),
    [['product', ['pm', 'codex']], ['test', ['codex', 'tester']], ['report', ['tester']]]);
  assert.equal((await fetch(url('/api/v1/projects/nope/agent-options'), { headers: auth })).status, 404);
  assert.equal((await fetch(url('/api/v1/projects/p/agent-options'))).status, 401);
});

test('desktop: the choice form lists only capabilities the task type passes through, and the timeline shows the choice', () => {
  const options = [
    { capability: 'product', agents: [{ id: 'pm', role: '产品经理', engine: 'claude-code', provider: 'anthropic', model: 'opus' }, { id: 'codex', role: 'Codex', engine: 'codex', provider: 'openai', model: 'terra', reason: '缺少 Key' }] },
    { capability: 'test', agents: [{ id: 'tester', role: '测试', engine: 'claude-code', provider: 'anthropic', model: 'sonnet' }] },
  ];
  const product = agentChoiceHtml(options, 'product-analysis');
  assert.match(product, /name="agent:product"/);
  assert.doesNotMatch(product, /name="agent:test"/);
  assert.match(product, /<option value="codex" disabled>[^<]*不可用：缺少 Key/);
  assert.match(product, /只对该阶段第一次执行有效/);
  assert.match(agentChoiceHtml(options, 'development'), /name="agent:test"/);
  assert.equal(agentChoiceHtml(options, 'standalone-test').includes('agent:product'), false);
  assert.equal(agentChoiceHtml([], ''), '', 'no section without eligible agents');

  const data = new Map([['agent:product', 'pm'], ['agent:test', 'tester']]);
  const form = { get: key => data.get(key) ?? null };
  assert.deepEqual(readAgentChoice(form, 'product-analysis'), { product: 'pm' }, 'choices for stages the type skips are dropped');

  const T = '2026-10-29T00:00:00.000Z';
  const workItem = { id: 'w', projectId: 'p', template: 'product-analysis', title: 't', goal: '目标', status: 'pending', requestedAgents: { product: 'codex' }, createdAt: T, updatedAt: T };
  const [entry] = buildTimeline([{ seq: 1, createdAt: T, type: 'work_item.created', payload: { workItem, stages: [] } }]);
  assert.match(entry.detail, /指定执行（仅首次）：产品 → codex/);
});
