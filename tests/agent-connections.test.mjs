import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseTaskCenterConfig } from '../src/task-center/config.ts';
import { AgentRegistry } from '../src/task-center/agents.ts';
import { openDatabase } from '../src/task-center/db.ts';
import { TaskStore } from '../src/task-center/store.ts';
import { TaskScheduler } from '../src/task-center/scheduler.ts';
import { DockerStageExecutor } from '../src/task-center/docker-executor.ts';
import { RoutingExecutor } from '../src/task-center/executor.ts';
import { ProductFlowExecutor } from '../src/task-center/product.ts';
import { BudgetLedger } from '../src/task-center/budget.ts';
import { ModelAccessRegistry, createModelProxyServer } from '../src/task-center/model-proxy.ts';
import { IssueIntake } from '../src/task-center/intake.ts';
import { DirectStageExecutor } from '../src/task-center/classifier.ts';

const price = { provider: 'anthropic', model: 'm', inputPerMTok: 2, outputPerMTok: 5 };
const connA = { id: 'a', provider: 'anthropic', baseUrl: 'https://a.example', apiKeyEnv: 'KEY_A', auth: 'bearer', headers: { 'x-route': 'a' } };
const connB = { id: 'b', provider: 'anthropic', baseUrl: 'https://b.example', apiKeyEnv: 'KEY_B', auth: 'x-api-key', headers: { 'x-route': 'b' } };
const project = { id: 'p', name: 'P', workspaceDir: '.', budget: { limitUsd: 1 }, models: { anthropic: { baseUrl: 'https://legacy.example', apiKeyEnv: 'KEY_LEGACY' } } };
const classifier = { id: 'classify', role: 'classifier', engine: 'direct', provider: 'anthropic', model: 'm', capabilities: ['classify'], connectionId: 'a' };
const configFor = (overrides = {}) => parseTaskCenterConfig({ pricing: [price], projects: [project], connections: [connA, connB], agents: [classifier], ...overrides }, process.cwd());
const env = { KEY_A: 'fake-secret-a', KEY_B: 'fake-secret-b', KEY_LEGACY: 'fake-secret-legacy' };

function database(t) {
  const dir = mkdtempSync(join(tmpdir(), 'agent-connections-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const db = openDatabase(join(dir, 'db')).db;
  t.after(() => db.close());
  return { dir, db };
}

async function proxy(t, config, db, registry) {
  const calls = [];
  const ledger = new BudgetLedger(db, config);
  const server = createModelProxyServer({ config, ledger, access: registry, env,
    fetchImpl: async (url, init) => { calls.push({ url, headers: Object.fromEntries(init.headers.entries()) }); return new Response(JSON.stringify({ usage: { input_tokens: 10, output_tokens: 5 }, content: [] }), { status: 200, headers: { 'content-type': 'application/json' } }); },
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const call = (token, path = '/anthropic/v1/messages', model = 'm') => fetch(`http://127.0.0.1:${server.address().port}${path}`, {
    method: 'POST', headers: { 'x-api-key': token, 'content-type': 'application/json' }, body: JSON.stringify({ model, max_tokens: 10, messages: [] }),
  });
  return { calls, ledger, call };
}

test('connection definitions validate reference, provider, uniqueness and prohibit inline key; legacy config remains valid', () => {
  const config = configFor({ projects: [{ ...project, models: {} }] });
  assert.equal(config.agents[0].connectionId, 'a');
  assert.equal(config.connections.length, 2);
  assert.doesNotThrow(() => configFor({ connections: [], agents: [{ ...classifier, connectionId: undefined, projects: ['p'] }] }));
  assert.throws(() => configFor({ agents: [{ ...classifier, connectionId: 'missing' }] }), /不存在的连接/);
  assert.throws(() => configFor({ connections: [connA, connA] }), /连接 id 重复/);
  assert.throws(() => configFor({ connections: [{ ...connA, provider: 'openai' }] }), /厂商.*不一致/);
  assert.throws(() => configFor({ connections: [{ ...connA, apiKey: 'not-allowed' }] }), /apiKey/);
  assert.throws(() => configFor({ connections: [{ ...connA, headers: { Authorization: 'bad' } }] }), /不能在 headers 中配置/);
  assert.throws(() => configFor({ connections: [{ ...connA, baseUrl: 'https://user:password@a.example' }] }), /不含凭证/);
  assert.throws(() => configFor({ connections: [{ ...connA, baseUrl: 'https://a.example?token=secret' }] }), /查询参数/);
  const localPrice = { model: 'connection-only', inputPerMTok: 7, outputPerMTok: 8 };
  assert.doesNotThrow(() => configFor({ connections: [{ ...connA, pricing: [localPrice] }], agents: [{ ...classifier, model: 'connection-only' }] }));
  assert.throws(() => configFor({ connections: [{ ...connA, pricing: [localPrice, localPrice] }] }), /模型价格重复/);
  assert.throws(() => configFor({ agents: [{ ...classifier, projects: ['unknown'] }] }), /不存在的项目/);
});

test('connection-specific prices are used for both reservation and project settlement', async t => {
  const { db } = database(t);
  const localPrice = { model: 'm', inputPerMTok: 20, outputPerMTok: 50 };
  const config = configFor({ connections: [{ ...connA, pricing: [localPrice] }, connB] });
  const registry = new ModelAccessRegistry();
  const agents = new AgentRegistry(config.agents, config.projects, config.connections, env);
  const token = registry.issue({ projectId: 'p', connection: agents.connectionFor(config.agents[0]) });
  const p = await proxy(t, config, db, registry);
  assert.equal((await p.call(token)).status, 200);
  assert.equal(p.ledger.summary('p').spentUsd, (10 * 20 + 5 * 50) / 1e6);
  config.projects[0].budget.limitUsd = 0.0007;
  assert.equal((await p.call(token)).status, 403, 'higher per-connection reservation exceeds remaining balance');
  assert.equal(p.calls.length, 1);
});

test('explicit catalog admits only enabled selected models while legacy routes retain their contract', async t => {
  const { db } = database(t);
  const config = configFor({ pricing: [price, { ...price, model: 'other' }], connections: [{ ...connA, enabledModels: [' m ', 'm', 'other'] }, connB] });
  assert.deepEqual(config.connections[0].enabledModels, ['m', 'other']);
  const agents = new AgentRegistry(config.agents, config.projects, config.connections, env, config.pricing);
  assert.equal(agents.connectionUnavailable(config.agents[0]), undefined);
  assert.deepEqual(agents.connectionFor(config.agents[0]).allowedModels, ['m']);
  const registry = new ModelAccessRegistry(); const token = registry.issue({ projectId: 'p', connection: agents.connectionFor(config.agents[0]) });
  const p = await proxy(t, config, db, registry);
  assert.equal((await p.call(token)).status, 200);
  assert.equal((await p.call(token, undefined, 'other')).status, 403);
  assert.equal(p.calls.length, 1, 'a priced but unselected model is not sent upstream');
  assert.match(agents.connectionUnavailable({ ...config.agents[0], model: 'missing' }), /未启用/);
  const disabled = new AgentRegistry(config.agents, config.projects, [{ ...config.connections[0], enabled: false }], env, config.pricing);
  assert.match(disabled.connectionUnavailable(config.agents[0]), /停用/);
});

test('new catalog route snapshots the effective global price across a core restart', async t => {
  const {db}=database(t);
  const original=configFor({connections:[{...connA,enabledModels:['m']}],pricing:[price]});
  const agent=new AgentRegistry(original.agents,original.projects,original.connections,env,original.pricing);
  const snapshot=agent.connectionFor(original.agents[0]);
  assert.equal(snapshot.pricesLocked,true);assert.equal(snapshot.prices[0].inputPerMTok,2);
  const updated=configFor({connections:[{...connA,enabledModels:['m']}],pricing:[{...price,inputPerMTok:20,outputPerMTok:50}]});
  const registry=new ModelAccessRegistry();const token=registry.issue({projectId:'p',connection:snapshot});
  const p=await proxy(t,updated,db,registry);assert.equal((await p.call(token)).status,200);
  assert.equal(p.ledger.summary('p').spentUsd,(10*2+5*5)/1e6);
  const absent={...snapshot,prices:[]};const denied=registry.issue({projectId:'p',connection:absent});
  assert.equal((await p.call(denied)).status,403);assert.equal(p.calls.length,1);
});

test('only connected agents with a present key participate; old project-based agents keep their original contract', () => {
  const config = configFor({ projects: [project, { ...project, id: 'other', models: {} }], agents: [classifier, { ...classifier, id: 'b-agent', connectionId: 'b' }, { ...classifier, id: 'legacy', connectionId: undefined }] });
  const agents = new AgentRegistry(config.agents, config.projects, config.connections, { KEY_B: 'test' });
  assert.deepEqual(agents.eligible('classify', 'other').map(a => a.id), ['classify', 'b-agent']);
  assert.equal(agents.pick('classify', 'p', new Map()).agent.id, 'b-agent');
  assert.equal(agents.pick('classify', 'p', new Map([['b-agent', 1]])).agent.id, 'legacy', 'legacy agent was not given a new key precondition');
  const missingOnly = new AgentRegistry([config.agents[0]], config.projects, config.connections, {});
  assert.match(missingOnly.pick('classify', 'p', new Map()).reason, /连接 a 缺少环境变量 KEY_A/);
});

test('a missing connection key leaves work visible and lets another scorer handle candidates', async t => {
  const { db } = database(t);
  const config = configFor({ agents: [classifier, { ...classifier, id: 'scorer-a', capabilities: ['score'] }, { ...classifier, id: 'scorer-b', capabilities: ['score'], connectionId: 'b' }], projects: [{ ...project, repository: { owner: 'x', repo: 'y' }, issues: { shadow: { enabled: false } } }] });
  const store = new TaskStore(db);
  const agents = new AgentRegistry(config.agents, config.projects, config.connections, { KEY_B: 'fake' });
  const registry = new ModelAccessRegistry();
  const scheduler = new TaskScheduler(store, { run: async () => assert.fail('missing key must not start'), inspectInterrupted: async () => ({ kind: 'restart' }) }, config.projects, { owner: 'core', agents, leaseMs: 90000, pollIntervalMs: 100 });
  t.after(() => scheduler.stop());
  const item = store.createWorkItem({ projectId: 'p', title: 't', goal: 'g' });
  await scheduler.tick();
  const [stage] = store.listStageTasks(item.id);
  assert.equal(stage.status, 'ready');
  assert.match(stage.waitingReason, /连接 a 缺少环境变量 KEY_A/);
  const host = { repositoryId: async () => 'repo', listIssuesUpdatedSince: async () => [{ number: 1, url: 'https://example.com/1', title: 't', body: 'b', labels: [], author: 'alice', state: 'open', updatedAt: '2026-01-01T00:00:00.000Z' }], userRole: async () => 'admin' };
  let chosen;
  const score = async agent => { chosen = agent.id; return { score: 10, summary: 's', reasoning: 'r', taskType: 'test', clarity: 'clear', risk: 'low', riskNotes: '', openQuestions: [] }; };
  const intake = new IssueIntake({ store, codeHost: host, projects: config.projects, agents, score,
    modelAccess: { registry, anthropicBaseUrl: 'http://proxy/anthropic', openaiBaseUrl: 'http://proxy/openai/v1' } });
  await intake.syncProject('p');
  assert.equal(chosen, 'scorer-b');
  assert.equal(store.listCandidates()[0].status, 'suggested');
});

test('a blocked stage reevaluates its old estimate when the same connection configuration changes', async t => {
  const { db } = database(t);
  const config = configFor({ agents: [{ ...classifier, capabilities: ['test'] }], projects: [{ ...project, budget: { limitUsd: 0.02 } }] });
  const originalAgents = new AgentRegistry(config.agents, config.projects, config.connections, env);
  const store = new TaskStore(db);
  const item = store.createWorkItem({ projectId: 'p', template: 'standalone-test', title: 't', goal: 'g' });
  const [stage] = store.listStageTasks(item.id);
  store.claimStage(stage.id, 'old', 90000, classifier.id);
  store.markNeedsAttention(stage.id, 'old', '预算不足', { provider: 'anthropic', model: 'm', micros: 86000, agentId: classifier.id, agentProvider: 'anthropic', agentModel: 'm', agentEngine: 'direct', agentConnection: originalAgents.connectionFor(config.agents[0]) });
  const ledger = new BudgetLedger(db, config);
  const make = agents => new TaskScheduler(store, { run: async () => ({ output: 'ok' }), inspectInterrupted: async () => ({ kind: 'restart' }) }, config.projects, { owner: 'new', agents, leaseMs: 90000, pollIntervalMs: 100, retryBlockedReason: (p, a, estimate) => ledger.retryBlockReason(p.id, a.provider, estimate) });
  const before = make(originalAgents);
  assert.equal(before.workItemControls(item.id).retry, false);
  const renamed = new AgentRegistry(config.agents, config.projects, config.connections.map(c => c.id === 'a' ? { ...c, name: '新名称' } : c), env);
  assert.deepEqual(renamed.connectionFor(config.agents[0]), originalAgents.connectionFor(config.agents[0]));
  assert.equal(make(renamed).workItemControls(item.id).retry, false, 'display name does not invalidate the earlier budget estimate');
  const changed = new AgentRegistry(config.agents, config.projects, config.connections.map(c => c.id === 'a' ? { ...c, baseUrl: 'https://changed.example' } : c), env);
  assert.equal(make(changed).workItemControls(item.id).retry, true);
});

test('same project routes each token to its own connection while legacy traffic and project metering remain intact', async t => {
  const { db } = database(t);
  const config = configFor();
  const registry = new ModelAccessRegistry();
  const agents = new AgentRegistry(config.agents, config.projects, config.connections, env);
  const a = registry.issue({ projectId: 'p', workItemId:'work', stageId:'stage', attempt:2, connection: agents.connectionFor(config.agents[0]) });
  const b = registry.issue({ projectId: 'p', connection: agents.connectionFor({ ...config.agents[0], connectionId: 'b' }) });
  const legacy = registry.issue({ projectId: 'p' });
  const p = await proxy(t, config, db, registry);
  for (const token of [a, b, legacy]) assert.equal((await p.call(token)).status, 200);
  assert.deepEqual(p.calls.map(c => [c.url, c.headers.authorization, c.headers['x-api-key'], c.headers['x-route']]), [
    ['https://a.example/v1/messages', 'Bearer fake-secret-a', undefined, 'a'],
    ['https://b.example/v1/messages', undefined, 'fake-secret-b', 'b'],
    ['https://legacy.example/v1/messages', undefined, 'fake-secret-legacy', undefined],
  ]);
  assert.equal(p.ledger.summary('p').recent.length, 3);
  assert.deepEqual(p.ledger.summary('p').recent.map(row=>[row.connectionId,row.attempt]), [[undefined,undefined],['b',undefined],['a',2]]);
  assert.ok(p.ledger.summary('p').spentUsd > 0);
  assert.equal((await p.call(a, '/openai/v1/responses')).status, 403, 'token cannot fall back to another provider');
  assert.equal(p.calls.length, 3);
  const missing = registry.issue({ projectId: 'p', connection: { connectionId: 'missing', provider: 'anthropic', upstream: { apiKeyEnv: 'UNSET', headers: {} } } });
  assert.equal((await p.call(missing)).status, 403, 'missing key must not fall back to the project credential');
  assert.equal(p.calls.length, 3);
  assert.ok(!JSON.stringify(p.ledger.summary('p')).includes('fake-secret'));
});

test('scheduler and issue scoring bind the selected agent connection to their temporary token', async t => {
  const { db } = database(t);
  const config = configFor({ agents: [classifier, { ...classifier, id: 'scorer', capabilities: ['score'], connectionId: 'b' }], projects: [{ ...project, repository: { owner: 'x', repo: 'y' }, issues: { shadow: { enabled: false } } }] });
  const agents = new AgentRegistry(config.agents, config.projects, config.connections, env);
  const registry = new ModelAccessRegistry();
  const store = new TaskStore(db);
  const seen = [];
  const executor = { run: async ({ modelAccess }) => { seen.push(registry.resolve(modelAccess.token)); return { output: 'ok' }; }, inspectInterrupted: async () => ({ kind: 'restart' }) };
  const scheduler = new TaskScheduler(store, executor, config.projects, { owner: 'core', agents, leaseMs: 90000, pollIntervalMs: 100,
    modelAccess: { registry, anthropicBaseUrl: 'http://proxy/anthropic', openaiBaseUrl: 'http://proxy/openai/v1' } });
  t.after(() => scheduler.stop());
  store.createWorkItem({ projectId: 'p', title: 'classify', goal: 'g' });
  await scheduler.runUntilIdle();
  assert.equal(seen[0].connection.connectionId, 'a');
  assert.equal(seen[0].projectId, 'p');
  const host = { repositoryId: async () => 'repo', listIssuesUpdatedSince: async () => [{ number: 1, url: 'https://example.com/1', title: 't', body: 'b', labels: [], author: 'alice', state: 'open', updatedAt: '2026-01-01T00:00:00.000Z' }], userRole: async () => 'admin' };
  const intake = new IssueIntake({ store, codeHost: host, projects: config.projects, agents,
    modelAccess: { registry, anthropicBaseUrl: 'http://proxy/anthropic', openaiBaseUrl: 'http://proxy/openai/v1' },
    score: async (_agent, access) => { seen.push(registry.resolve(access.token)); return { score: 10, summary: 's', reasoning: 'r', taskType: 'test', clarity: 'clear', risk: 'low', riskNotes: '', openQuestions: [] }; } });
  await intake.syncProject('p');
  assert.equal(seen[1].connection.connectionId, 'b');
  assert.equal(seen[1].projectId, 'p');
});

test('real classification and scoring SDK calls use different connections and charge the same project', async t => {
  const { db } = database(t);
  const config = configFor({ agents: [classifier, { ...classifier, id: 'scorer', capabilities: ['score'], connectionId: 'b' }], projects: [{ ...project, models: {}, repository: { owner: 'x', repo: 'y' }, issues: { shadow: { enabled: false } } }] });
  const agents = new AgentRegistry(config.agents, config.projects, config.connections, env);
  const registry = new ModelAccessRegistry();
  const ledger = new BudgetLedger(db, config);
  const requests = [];
  const server = createModelProxyServer({ config, ledger, access: registry, env, fetchImpl: async (url, init) => {
    const input = JSON.parse(Buffer.from(init.body).toString());
    requests.push({ url, authorization: init.headers.get('authorization'), key: init.headers.get('x-api-key') });
    const scoring = input.system.includes('需求评估员');
    const value = scoring
      ? { score: 30, summary: 's', reasoning: 'r', taskType: 'test', clarity: 'clear', risk: 'low', riskNotes: '', openQuestions: [] }
      : { taskType: 'test', clarity: 'clear', summary: 's', reasoning: 'r', openQuestions: [] };
    return new Response(JSON.stringify({ id: 'msg_1', type: 'message', role: 'assistant', model: 'm', content: [{ type: 'text', text: JSON.stringify(value) }], stop_reason: 'end_turn', usage: { input_tokens: 10, output_tokens: 5 } }), { headers: { 'content-type': 'application/json' } });
  } });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const origin = `http://127.0.0.1:${server.address().port}`;
  const store = new TaskStore(db);
  const scheduler = new TaskScheduler(store, new DirectStageExecutor(), config.projects, { owner: 'core', agents, leaseMs: 90000, pollIntervalMs: 100,
    modelAccess: { registry, anthropicBaseUrl: `${origin}/anthropic`, openaiBaseUrl: `${origin}/openai/v1` } });
  t.after(() => scheduler.stop());
  const item = store.createWorkItem({ projectId: 'p', title: 'classify', goal: 'g' });
  await scheduler.runUntilIdle();
  assert.equal(store.getWorkItem(item.id).classification.taskType, 'test');
  const host = { repositoryId: async () => 'repo', listIssuesUpdatedSince: async () => [{ number: 1, url: 'https://example.com/1', title: 't', body: 'b', labels: [], author: 'alice', state: 'open', updatedAt: '2026-01-01T00:00:00.000Z' }], userRole: async () => 'admin' };
  const intake = new IssueIntake({ store, codeHost: host, projects: config.projects, agents,
    modelAccess: { registry, anthropicBaseUrl: `${origin}/anthropic`, openaiBaseUrl: `${origin}/openai/v1` } });
  await intake.syncProject('p');
  assert.equal(store.listCandidates()[0].status, 'suggested');
  assert.deepEqual(requests, [
    { url: 'https://a.example/v1/messages', authorization: 'Bearer fake-secret-a', key: null },
    { url: 'https://b.example/v1/messages', authorization: null, key: 'fake-secret-b' },
  ]);
  assert.equal(ledger.summary('p').recent.length, 2);
  assert.ok(ledger.summary('p').recent.every(row => row.projectId === 'p'));
});

test('worker records and restores the original connection without storing API keys', async t => {
  const { dir } = database(t);
  const registry = new AgentRegistry(configFor().agents, configFor().projects, configFor().connections, env);
  const route = registry.connectionFor(configFor().agents[0]);
  const stage = { id: 'stage', attempts: 1, stageKey: 'develop', capability: 'develop' };
  const workspace = { worktree: dir, mirror: dir, branch: 'branch', baseCommit: 'base' };
  const worker = new DockerStageExecutor({ dataDir: dir, worker: { gatewayName: 'gw', memory: '1g', cpus: '1', internalNetwork: 'net', image: 'img' },
    workspaces: { prepare: async () => workspace }, docker: { remove: async () => {}, runDetached: async () => { throw new Error('stop after recording'); } }, commandFor: () => [] });
  await assert.rejects(worker.run({ stage, workItem: { id: 'w', template: 'development', title: 't', goal: 'g' }, project: { id: 'p', workspaceDir: dir }, agent: { ...classifier, engine: 'claude-code' }, modelAccess: { token: 'test-token', anthropicBaseUrl: 'http://proxy/anthropic', openaiBaseUrl: 'http://proxy/openai/v1', connection: route } }), /stop after recording/);
  const json = readFileSync(join(dir, 'attempts', 'stage', 'attempt-1.json'), 'utf8');
  assert.ok(!json.includes('fake-secret'));
  assert.deepEqual(await worker.previousModelAccess(stage), { token: 'test-token', connection: route });
  const routing = new ProductFlowExecutor({}, new RoutingExecutor({ direct: worker, cli: worker }));
  assert.deepEqual(await routing.previousModelAccess(stage, { ...classifier, engine: 'claude-code' }), { token: 'test-token', connection: route });
});

test('reattachment keeps the saved route even after Agent configuration changes; old records keep project routing', async t => {
  for (const oldConnection of [true, false]) {
    const { db } = database(t);
    const config = configFor({ agents: [{ ...classifier, connectionId: 'b' }] });
    const agents = new AgentRegistry(config.agents, config.projects, config.connections, env);
    const original = new AgentRegistry([{ ...config.agents[0], connectionId: 'a' }], config.projects, config.connections, env).connectionFor({ ...config.agents[0], connectionId: 'a' });
    const store = new TaskStore(db);
    const registry = new ModelAccessRegistry();
    const item = store.createWorkItem({ projectId: 'p', title: 'test', goal: 'g' });
    const [stage] = store.listStageTasks(item.id);
    store.claimStage(stage.id, 'old-core', 90000, 'classify');
    let restored;
    const executor = { run: async () => ({ output: 'unexpected' }), inspectInterrupted: async () => ({ kind: 'reattach' }),
      previousModelAccess: async () => ({ token: 'old-token', ...(oldConnection ? { connection: original } : {}) }),
      reattach: async ({ modelAccess }) => { restored = registry.resolve(modelAccess.token); return { output: 'ok' }; } };
    const scheduler = new TaskScheduler(store, executor, config.projects, { owner: 'new-core', agents, leaseMs: 90000, pollIntervalMs: 100,
      modelAccess: { registry, anthropicBaseUrl: 'http://proxy/anthropic', openaiBaseUrl: 'http://proxy/openai/v1' } });
    await scheduler.runUntilIdle();
    await scheduler.stop();
    assert.equal(restored.connection?.connectionId, oldConnection ? 'a' : undefined);
    assert.equal(store.getStageTask(stage.id).attempts, 1);
  }
});

test('reattachment without a saved token issues a new token bound to the current agent connection', async t => {
  const { db } = database(t);
  const config = configFor({ agents: [{ ...classifier, connectionId: 'b' }] });
  const agents = new AgentRegistry(config.agents, config.projects, config.connections, env);
  const store = new TaskStore(db);
  const registry = new ModelAccessRegistry();
  const item = store.createWorkItem({ projectId: 'p', title: 'test', goal: 'g' });
  const [stage] = store.listStageTasks(item.id);
  store.claimStage(stage.id, 'old-core', 90000, 'classify');
  let restored;
  const executor = { run: async () => ({ output: 'unexpected' }), inspectInterrupted: async () => ({ kind: 'reattach' }),
    previousModelAccess: async () => undefined,
    reattach: async ({ modelAccess }) => { restored = registry.resolve(modelAccess.token); return { output: 'ok' }; } };
  const scheduler = new TaskScheduler(store, executor, config.projects, { owner: 'new-core', agents, leaseMs: 90000, pollIntervalMs: 100,
    modelAccess: { registry, anthropicBaseUrl: 'http://proxy/anthropic', openaiBaseUrl: 'http://proxy/openai/v1' } });
  await scheduler.runUntilIdle();
  await scheduler.stop();
  assert.equal(restored.connection?.connectionId, 'b');
});

test('preflight probes the agent connection instead of an unused project upstream', async t => {
  const { dir } = database(t);
  const requests = [];
  const upstream = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    requests.push({ auth: req.headers.authorization, body: JSON.parse(Buffer.concat(chunks).toString()) });
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ usage: { input_tokens: 1, output_tokens: 1 } }));
  });
  await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve));
  t.after(() => { upstream.closeAllConnections(); upstream.close(); });
  const input = { dataDir: join(dir, 'data'), pricing: [price], connections: [{ ...connA, baseUrl: `http://127.0.0.1:${upstream.address().port}` }, { ...connB, apiKeyEnv: 'KEY_OUTSIDE' }],
    projects: [
      { ...project, models: { anthropic: { apiKeyEnv: 'UNUSED_LEGACY_KEY' } }, repository: { owner: 'x', repo: 'a' }, release: { workflow: 'release.yml' } },
      { ...project, id: 'q', models: { anthropic: { apiKeyEnv: 'UNUSED_LEGACY_KEY' } }, repository: { owner: 'x', repo: 'b' }, issues: {} },
      { ...project, id: 'outside', models: {} },
    ], agents: [{ ...classifier, capabilities: ['classify', 'score'] }, { ...classifier, id: 'outside-agent', connectionId: 'b', projects: ['outside'] }] };
  const file = join(dir, 'config.json');
  writeFileSync(file, JSON.stringify(input));
  const child = spawn(process.execPath, ['--import', 'tsx', 'scripts/acceptance/preflight.ts', '--probe'], {
    cwd: process.cwd(), env: { PATH: process.env.PATH, HOME: dir, DOTENV_CONFIG_PATH: join(dir, 'missing.env'), TASK_CENTER_CONFIG: file, KEY_A: 'probe-key' },
  });
  let output = '';
  child.stdout.on('data', chunk => { output += chunk; });
  child.stderr.on('data', chunk => { output += chunk; });
  await new Promise(resolve => child.on('close', resolve));
  assert.match(output, /项目 p 经连接 a 调用 anthropic\/m：用量/);
  assert.match(output, /项目 q 经连接 a 调用 anthropic\/m：用量/);
  assert.equal(requests.length, 2);
  assert.ok(!output.includes('KEY_OUTSIDE'), 'unrelated project connection is not a preflight prerequisite');
  assert.ok(!output.includes('UNUSED_LEGACY_KEY'), 'an explicitly selected connection does not require the unused project credential');
  assert.ok(requests.every(req => req.auth === 'Bearer probe-key' && req.body.model === 'm'));
  assert.ok(!output.includes('probe-key'));
});
