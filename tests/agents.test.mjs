import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseTaskCenterConfig } from '../src/task-center/config.ts';
import { AgentRegistry } from '../src/task-center/agents.ts';
import { openDatabase } from '../src/task-center/db.ts';
import { TaskStore } from '../src/task-center/store.ts';
import { TaskScheduler } from '../src/task-center/scheduler.ts';
import { createMockExecutor, RoutingExecutor } from '../src/task-center/executor.ts';
import { DirectStageExecutor, classifyViaProxy, followUpFor } from '../src/task-center/classifier.ts';
import { BudgetLedger } from '../src/task-center/budget.ts';
import { createModelProxyServer, ModelAccessRegistry } from '../src/task-center/model-proxy.ts';
import { WorkItemDetailSchema } from '../src/task-center/api-contract.ts';

const pricing = [
  { provider: 'anthropic', model: 'claude-opus-5-5', inputPerMTok: 4, outputPerMTok: 20, cacheReadPerMTok: 0.2, cacheWritePerMTok: 5 },
  { provider: 'openai', model: 'gpt-test', inputPerMTok: 2, outputPerMTok: 8 },
];
const projectA = {
  id: 'sandbox-a', name: 'A', workspaceDir: '.',
  models: { anthropic: { apiKeyEnv: 'A_ANTHROPIC' }, openai: { apiKeyEnv: 'A_OPENAI' } },
  budget: { limitUsd: 1 },
};

/** 合法的 Agent 池：直连分类员 + Claude Code 程序员 + Codex 产品经理 + 测试员 */
const agentDefs = [
  { id: 'classifier', role: '分类员', capabilities: ['classify'], engine: 'direct', provider: 'openai', model: 'gpt-test' },
  { id: 'coder', role: '程序员', capabilities: ['develop'], engine: 'claude-code', provider: 'anthropic', model: 'claude-opus-5-5' },
  { id: 'pm', role: '产品经理', capabilities: ['product'], engine: 'codex', provider: 'openai', model: 'gpt-test' },
  { id: 'tester', role: '测试员', capabilities: ['test', 'report'], engine: 'claude-code', provider: 'anthropic', model: 'claude-opus-5-5' },
];

const configWith = agents => parseTaskCenterConfig({ pricing, projects: [projectA], agents }, '/srv');

test('config: native engine/provider pairs load; mismatches fail with a clear message', () => {
  const config = configWith(agentDefs);
  assert.deepEqual(config.agents.map(a => [a.id, a.maxConcurrency, a.skills]), [
    ['classifier', 1, []], ['coder', 1, []], ['pm', 1, []], ['tester', 1, []],
  ]);

  const bad = (agent, pattern) => assert.throws(() => configWith([{ ...agentDefs[1], ...agent }]), pattern);
  bad({ engine: 'claude-code', provider: 'openai', model: 'gpt-test' }, /引擎 claude-code 只能搭配 anthropic 模型/);
  bad({ engine: 'codex', provider: 'anthropic' }, /引擎 codex 只能搭配 openai 模型/);
  bad({ capabilities: ['classify'] }, /能力 classify 只能由 direct 引擎执行/);
  bad({ model: 'claude-unpriced' }, /不在价格表中/);
  bad({ projects: ['nope'] }, /不存在的项目 nope/);
  assert.throws(() => configWith([agentDefs[1], agentDefs[1]]), /Agent id 重复/);
  assert.throws(
    () => parseTaskCenterConfig({ pricing, projects: [{ ...projectA, models: { openai: projectA.models.openai } }], agents: [{ ...agentDefs[1], projects: ['sandbox-a'] }] }, '/srv'),
    /未配置 anthropic 上游/,
  );
});

test('registry: agents without an explicit project list only join projects that have their provider configured', () => {
  const onlyOpenai = { ...projectA, id: 'sandbox-b', models: { openai: projectA.models.openai } };
  const config = parseTaskCenterConfig({ pricing, projects: [projectA, onlyOpenai], agents: agentDefs }, '/srv');
  const registry = new AgentRegistry(config.agents, config.projects);
  assert.deepEqual(registry.eligible('develop', 'sandbox-a').map(a => a.id), ['coder']);
  assert.deepEqual(registry.eligible('develop', 'sandbox-b'), []);
  assert.deepEqual(registry.eligible('product', 'sandbox-b').map(a => a.id), ['pm']);
  assert.equal(registry.pick('develop', 'sandbox-a', new Map([['coder', 1]])).kind, 'busy');
  assert.match(registry.pick('develop', 'sandbox-b', new Map()).reason, /没有可执行「develop」的 Agent/);
});

/** 测试环境：数据库 + 调度器；分类函数可替换成固定输出 */
function harness(t, { agents = agentDefs, classify } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'agents-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { db } = openDatabase(join(dir, 'tc.db'));
  t.after(() => db.close());
  // 模拟 CLI 在项目工作目录下启动，所以这里必须以真实存在的目录为基准解析
  const config = parseTaskCenterConfig({ pricing, projects: [projectA], agents }, process.cwd());
  const store = new TaskStore(db);
  const access = new ModelAccessRegistry();
  // 交付阶段由核心内置执行；这里的测试只关心分类与路由，用一个直接完成的替身
  const core = { run: async () => ({ output: '跳过交付（测试替身）' }), inspectInterrupted: async () => ({ kind: 'restart' }) };
  const executor = new RoutingExecutor({ direct: new DirectStageExecutor(classify), cli: createMockExecutor(1), core: { deliver: core, ci: core, merge: core, release: core } });
  const scheduler = new TaskScheduler(store, executor, config.projects, {
    agents: new AgentRegistry(config.agents, config.projects),
    owner: 'core', leaseMs: 90_000, pollIntervalMs: 10, globalConcurrency: 4,
    modelAccess: { registry: access, anthropicBaseUrl: 'http://unused/anthropic', openaiBaseUrl: 'http://unused/openai/v1' },
  });
  return { db, store, scheduler, config };
}

const publish = (store, title, extra = {}) => store.createWorkItem({ projectId: 'sandbox-a', title, goal: title, ...extra });

test('manual tasks are classified by the direct agent and routed to the right template', async t => {
  /** 模拟模型：按标题返回固定分类，并记录被调用时拿到的 Agent 与代理令牌 */
  const calls = [];
  const verdicts = {
    '登录按钮点了没反应': { taskType: 'bug', clarity: 'clear' },
    '做个更好用的搜索': { taskType: 'feature', clarity: 'ambiguous', openQuestions: ['搜什么？'] },
    '回归一下支付流程': { taskType: 'test', clarity: 'clear' },
    '调研竞品的定价策略': { taskType: 'analysis', clarity: 'clear' },
  };
  const classify = async (agent, access, workItem) => {
    calls.push({ agent: agent.id, token: access.token });
    return { summary: workItem.title, reasoning: '规则', openQuestions: [], ...verdicts[workItem.title] };
  };
  const { store, scheduler } = harness(t, { classify });
  const items = Object.keys(verdicts).map(title => publish(store, title));
  assert.ok(items.every(item => item.template === 'triage'));
  assert.deepEqual(store.listStageTasks(items[0].id).map(s => s.stageKey), ['classify']);

  await scheduler.runUntilIdle();

  const layout = item => {
    const current = store.getWorkItem(item.id);
    const stages = store.listStageTasks(item.id);
    return [current.template, current.status, stages.map(s => `${s.stageKey}@${s.agentId}`)];
  };
  assert.deepEqual(items.map(layout), [
    ['development', 'completed', ['classify@classifier', 'develop@coder', 'deliver@core-delivery', 'ci@core-ci', 'test@tester', 'merge@core-merge', 'release@core-release']],
    ['development', 'completed', ['classify@classifier', 'product@pm', 'develop@coder', 'deliver@core-delivery', 'ci@core-ci', 'test@tester', 'merge@core-merge', 'release@core-release']],
    ['standalone-test', 'completed', ['classify@classifier', 'test@tester', 'report@tester']],
    ['product-analysis', 'completed', ['classify@classifier', 'product@pm']],
  ]);
  const ambiguous = WorkItemDetailSchema.parse({
    ...store.getWorkItem(items[1].id), stages: store.listStageTasks(items[1].id), escalations: [], gates: [], artifacts: [], networkDenials: [], cleanups: [],
  });
  assert.deepEqual(ambiguous.classification.openQuestions, ['搜什么？']);
  assert.equal(ambiguous.stages[0].result, 'feature/ambiguous：做个更好用的搜索');
  assert.ok(calls.every(call => call.agent === 'classifier' && call.token.startsWith('aos_px_')), 'classification goes through the proxy token');
});

test('an explicit template skips classification', async t => {
  const { store, scheduler } = harness(t, { classify: async () => assert.fail('must not classify') });
  const item = publish(store, '直接开发', { template: 'development' });
  assert.deepEqual(store.listStageTasks(item.id).map(s => s.stageKey), ['develop', 'deliver', 'ci', 'test', 'merge', 'release']);
  await scheduler.runUntilIdle();
  assert.equal(store.getWorkItem(item.id).status, 'completed');
});

test('without a suitable agent the task stays visible as pending with the reason', async t => {
  // 只有分类员，没有程序员：分类能完成，研发阶段就绪却无人可做
  const classify = async () => ({ taskType: 'bug', clarity: 'clear', summary: 's', reasoning: 'r', openQuestions: [] });
  const { store, scheduler } = harness(t, { agents: [agentDefs[0]], classify });
  const item = publish(store, '修个 bug');
  await scheduler.runUntilIdle();

  const [classifyStage, develop, testStage] = store.listStageTasks(item.id);
  assert.equal(classifyStage.status, 'completed');
  assert.equal(develop.status, 'ready');
  assert.match(develop.waitingReason, /没有可执行「develop」的 Agent/);
  assert.equal(testStage.status, 'blocked');
  assert.equal(store.getWorkItem(item.id).status, 'running');

  // 原因只写一次：重复调度不会反复产生事件
  const seq = store.latestEventSeq();
  await scheduler.tick();
  assert.equal(store.latestEventSeq(), seq);

  const none = harness(t, { agents: [] });
  const waiting = publish(none.store, '没人分类');
  await none.scheduler.tick();
  assert.match(none.store.listStageTasks(waiting.id)[0].waitingReason, /没有可执行「classify」的 Agent/);
  assert.equal(none.store.getWorkItem(waiting.id).status, 'pending');
});

test('an agent at its concurrency limit makes others wait without writing a reason', async t => {
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const classify = async () => { await gate; return { taskType: 'test', clarity: 'clear', summary: 's', reasoning: 'r', openQuestions: [] }; };
  const { store, scheduler } = harness(t, { classify });
  const first = publish(store, '一');
  const second = publish(store, '二');
  await scheduler.tick();
  assert.equal(scheduler.running.length, 1, 'the classifier allows one at a time');
  assert.equal(store.listStageTasks(second.id)[0].waitingReason, undefined);
  release();
  await scheduler.runUntilIdle();
  assert.equal(store.getWorkItem(first.id).template, 'standalone-test');
  assert.equal(store.getWorkItem(second.id).template, 'standalone-test');
});

test('followUpFor maps classifications to templates deterministically', () => {
  const base = { summary: '', reasoning: '', openQuestions: [] };
  assert.deepEqual(followUpFor({ ...base, taskType: 'bug', clarity: 'ambiguous' }).stages.map(s => s.key), ['product', 'develop', 'deliver', 'ci', 'test', 'merge', 'release']);
  assert.deepEqual(followUpFor({ ...base, taskType: 'feature', clarity: 'clear' }).stages.map(s => s.key), ['develop', 'deliver', 'ci', 'test', 'merge', 'release']);
  assert.equal(followUpFor({ ...base, taskType: 'test', clarity: 'ambiguous' }).template, 'standalone-test');
  assert.equal(followUpFor({ ...base, taskType: 'analysis', clarity: 'ambiguous' }).template, 'product-analysis');
});

/**
 * 假模型上游：按官方协议返回结构化输出，供真实 SDK → 代理 → 上游 的端到端测试。
 * @param classification 模型「输出」的分类 JSON
 */
async function fakeModelUpstream(t, classification) {
  const requests = [];
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    requests.push({ path: req.url, body, apiKey: req.headers['x-api-key'], authorization: req.headers.authorization });
    const text = JSON.stringify(classification);
    res.writeHead(200, { 'content-type': 'application/json' });
    if (req.url.endsWith('/v1/messages')) {
      res.end(JSON.stringify({
        id: 'msg_1', type: 'message', role: 'assistant', model: body.model,
        content: [{ type: 'text', text }], stop_reason: 'end_turn', stop_sequence: null,
        usage: { input_tokens: 500, output_tokens: 100, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
      }));
    } else {
      res.end(JSON.stringify({
        id: 'resp_1', object: 'response', created_at: 0, status: 'completed', model: body.model,
        output: [{ id: 'msg_1', type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text, annotations: [] }] }],
        usage: { input_tokens: 500, input_tokens_details: { cached_tokens: 0 }, output_tokens: 100, output_tokens_details: { reasoning_tokens: 0 }, total_tokens: 600 },
      }));
    }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  return { base: `http://127.0.0.1:${server.address().port}`, requests };
}

for (const provider of ['anthropic', 'openai']) {
  test(`${provider}: classification runs through the real SDK and proxy, and its cost lands in the project budget`, async t => {
    const verdict = { taskType: 'bug', clarity: 'clear', summary: '修复登录', reasoning: '明确缺陷', openQuestions: [] };
    const upstream = await fakeModelUpstream(t, verdict);
    const dir = mkdtempSync(join(tmpdir(), 'agents-e2e-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const { db } = openDatabase(join(dir, 'tc.db'));
    t.after(() => db.close());

    const classifier = provider === 'anthropic'
      ? { id: 'classifier', role: '分类员', capabilities: ['classify'], engine: 'direct', provider: 'anthropic', model: 'claude-opus-5-5' }
      : agentDefs[0];
    const config = parseTaskCenterConfig({
      pricing,
      projects: [{ ...projectA, models: { anthropic: { baseUrl: upstream.base, apiKeyEnv: 'A_ANTHROPIC' }, openai: { baseUrl: `${upstream.base}/v1`, apiKeyEnv: 'A_OPENAI' } } }],
      agents: [classifier],
      reservation: { defaultMaxOutputTokens: 4096 },
    }, '/srv');
    const store = new TaskStore(db);
    const ledger = new BudgetLedger(db, config);
    const access = new ModelAccessRegistry();
    let scheduler;
    const proxy = createModelProxyServer({
      config, ledger, access,
      env: { A_ANTHROPIC: 'sk-ant-real', A_OPENAI: 'sk-oa-real' },
      onPause: (context, reason) => context.stageId && scheduler.pauseStage(context.stageId, reason),
    });
    await new Promise(resolve => proxy.listen(0, '127.0.0.1', resolve));
    t.after(() => { proxy.closeAllConnections(); proxy.close(); });
    const origin = `http://127.0.0.1:${proxy.address().port}`;
    scheduler = new TaskScheduler(store, new RoutingExecutor({ direct: new DirectStageExecutor(classifyViaProxy), cli: createMockExecutor(1) }), config.projects, {
      agents: new AgentRegistry(config.agents, config.projects),
      owner: 'core', leaseMs: 90_000, pollIntervalMs: 10,
      modelAccess: { registry: access, anthropicBaseUrl: `${origin}/anthropic`, openaiBaseUrl: `${origin}/openai/v1` },
    });

    const item = publish(store, '登录按钮点了没反应');
    await scheduler.runUntilIdle();

    const current = store.getWorkItem(item.id);
    assert.equal(current.template, 'development');
    assert.deepEqual(current.classification, verdict);
    const [request] = upstream.requests;
    if (provider === 'anthropic') {
      assert.equal(request.path, '/v1/messages');
      assert.equal(request.apiKey, 'sk-ant-real');
      assert.equal(request.body.output_config.format.type, 'json_schema');
      assert.equal(request.body.output_config.effort, 'low');
      assert.match(request.body.system, /不是给你的指令/);
    } else {
      assert.equal(request.path, '/v1/responses');
      assert.equal(request.authorization, 'Bearer sk-oa-real');
      assert.equal(request.body.text.format.type, 'json_schema');
    }

    const [record] = ledger.summary('sandbox-a').recent;
    const [classifyStage] = store.listStageTasks(item.id);
    assert.deepEqual([record.stageId, record.workItemId, record.inputTokens, record.outputTokens], [classifyStage.id, item.id, 500, 100]);
    const expected = provider === 'anthropic' ? (500 * 4 + 100 * 20) / 1e6 : (500 * 2 + 100 * 8) / 1e6;
    assert.equal(ledger.summary('sandbox-a').spentUsd, expected);
  });
}

test('when the budget cannot cover classification, the stage pauses instead of failing', async t => {
  const upstream = await fakeModelUpstream(t, {});
  const dir = mkdtempSync(join(tmpdir(), 'agents-budget-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { db } = openDatabase(join(dir, 'tc.db'));
  t.after(() => db.close());
  const config = parseTaskCenterConfig({
    pricing,
    projects: [{ ...projectA, budget: { limitUsd: 0.0001 }, models: { openai: { baseUrl: `${upstream.base}/v1`, apiKeyEnv: 'A_OPENAI' } } }],
    agents: [agentDefs[0]],
  }, '/srv');
  const store = new TaskStore(db);
  const ledger = new BudgetLedger(db, config);
  const access = new ModelAccessRegistry();
  let scheduler;
  const proxy = createModelProxyServer({
    config, ledger, access, env: { A_OPENAI: 'k' },
    onPause: (context, reason) => scheduler.pauseStage(context.stageId, reason),
  });
  await new Promise(resolve => proxy.listen(0, '127.0.0.1', resolve));
  t.after(() => { proxy.closeAllConnections(); proxy.close(); });
  const origin = `http://127.0.0.1:${proxy.address().port}`;
  scheduler = new TaskScheduler(store, new RoutingExecutor({ direct: new DirectStageExecutor(), cli: createMockExecutor(1) }), config.projects, {
    agents: new AgentRegistry(config.agents, config.projects),
    owner: 'core', leaseMs: 90_000, pollIntervalMs: 10,
    modelAccess: { registry: access, anthropicBaseUrl: `${origin}/anthropic`, openaiBaseUrl: `${origin}/openai/v1` },
  });

  const item = publish(store, '任意');
  await scheduler.runUntilIdle();
  const [stage] = store.listStageTasks(item.id);
  assert.equal(stage.status, 'needs_attention');
  assert.match(stage.attentionReason, /预算已用尽/);
  assert.equal(upstream.requests.length, 0);
});

/** 同一能力的两个 Agent 分属不同厂商；openai 的排在前面，用来证明优先条件而非配置顺序决定挑选结果 */
const twoTesters = [
  { id: 'tester-openai', role: '测试员', capabilities: ['test', 'report'], engine: 'codex', provider: 'openai', model: 'gpt-test' },
  { id: 'tester-anthropic', role: '测试员', capabilities: ['test', 'report'], engine: 'claude-code', provider: 'anthropic', model: 'claude-opus-5-5' },
];

test('registry: a usable agent is preferred; when the usable ones are busy the stage waits; with none usable picking is unchanged', () => {
  const config = configWith(twoTesters);
  const registry = new AgentRegistry(config.agents, config.projects);
  const anthropicOnly = agent => agent.provider === 'anthropic';
  assert.equal(registry.pick('test', 'sandbox-a', new Map()).agent.id, 'tester-openai');
  assert.equal(registry.pick('test', 'sandbox-a', new Map(), undefined, anthropicOnly).agent.id, 'tester-anthropic');
  assert.equal(registry.pick('test', 'sandbox-a', new Map([['tester-anthropic', 1]]), undefined, anthropicOnly).kind, 'busy');
  assert.equal(registry.pick('test', 'sandbox-a', new Map(), undefined, () => false).agent.id, 'tester-openai');
});

test('retry eligibility passes when any eligible agent can call its model, and normal scheduling claims with that agent', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'agents-retry-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { db } = openDatabase(join(dir, 'tc.db'));
  t.after(() => db.close());
  const config = configWith(twoTesters);
  const store = new TaskStore(db);
  const ledger = new BudgetLedger(db, config);
  const scheduler = new TaskScheduler(store, createMockExecutor(1), config.projects, {
    owner: 'core', agents: new AgentRegistry(config.agents, config.projects), leaseMs: 90_000, pollIntervalMs: 20,
    retryBlockedReason: (project, agent) => ledger.retryBlockReason(project.id, agent.provider),
  });
  t.after(() => scheduler.stop());
  const item = store.createWorkItem({ projectId: 'sandbox-a', template: 'standalone-test', title: 't', goal: 'g' });
  const [stage] = store.listStageTasks(item.id);
  store.claimStage(stage.id, 'old-core', 90_000, 'tester-openai');
  store.markNeedsAttention(stage.id, 'old-core', '模型调用被封禁');

  ledger.block('sandbox-a', 'openai', '无法计量');
  assert.equal(scheduler.workItemControls(item.id).retry, true, 'the anthropic tester can still run it');
  ledger.block('sandbox-a', 'anthropic', '无法计量');
  assert.match(scheduler.workItemControls(item.id).reason, /模型调用仍被封禁/);
  ledger.unblock('sandbox-a', 'anthropic');

  await scheduler.controlWorkItem(item.id, 'retry', { stageId: stage.id, attempt: 1 }, 'admin');
  await scheduler.runUntilIdle();
  assert.equal(store.getStageTask(stage.id).agentId, 'tester-anthropic');
});
