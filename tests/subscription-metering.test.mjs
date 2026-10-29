// 订阅中转计量（D20 / GW-09）：项目授权、无本地额度、金额未知、429 转待人处理、迁移与审计。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDatabase, MIGRATIONS } from '../src/task-center/db.ts';
import { BudgetLedger } from '../src/task-center/budget.ts';
import { createModelProxyServer, ModelAccessRegistry, UPSTREAM_LIMIT_REASON } from '../src/task-center/model-proxy.ts';
import { AgentRegistry } from '../src/task-center/agents.ts';
import { TaskStore } from '../src/task-center/store.ts';
import { TaskScheduler } from '../src/task-center/scheduler.ts';
import { ProjectUsageSchema, TaskEventSchema } from '../src/task-center/api-contract.ts';
import { parseTaskCenterConfig } from '../src/task-center/config.ts';
import { SetupChangeSchema, SetupService } from '../src/task-center/setup.ts';
import { ConnectionDiagnostics } from '../src/task-center/connection-diagnostics.ts';

const KEY = 'relay-subscription-key';
const USAGE = { input_tokens: 100, output_tokens: 50, cache_read_input_tokens: 1000, cache_creation_input_tokens: 200 };

function tempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), 'subscription-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** 假中转：按请求体 scenario 返回成功、缺用量或 429，并记录收到的请求 */
async function fakeRelay(t) {
  const requests = [];
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    requests.push({ path: req.url, headers: req.headers, body });
    const json = (status, payload) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(payload)); };
    if (body.scenario === 'limited') return json(429, { type: 'error', error: { type: 'rate_limit_error', message: 'quota exceeded' } });
    if (body.scenario === 'no-usage') return json(200, { type: 'message', content: [{ type: 'text', text: 'OK' }] });
    return json(200, { type: 'message', stop_reason: 'end_turn', content: [{ type: 'text', text: 'OK' }], usage: USAGE });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  return { base: `http://127.0.0.1:${server.address().port}`, requests };
}

/** 两个项目：allowed 开启订阅计量且未配置美元预算，metered 未开启 */
async function proxyHarness(t, { globalLimitUsd } = {}) {
  const { db } = openDatabase(join(tempDir(t), 'tc.db'));
  t.after(() => db.close());
  const relay = await fakeRelay(t);
  const projects = [
    { id: 'allowed', name: 'A', workspaceDir: process.cwd(), maxConcurrency: 1, models: {}, subscriptionMetering: true },
    { id: 'metered', name: 'B', workspaceDir: process.cwd(), maxConcurrency: 1, models: {}, subscriptionMetering: false, budget: { limitUsd: 1 } },
  ];
  const config = { projects, pricing: [], budget: { globalLimitUsd }, reservation: { defaultMaxOutputTokens: 1000 } };
  const ledger = new BudgetLedger(db, config);
  const access = new ModelAccessRegistry();
  const pauses = [];
  const limits = [];
  const proxy = createModelProxyServer({ config, ledger, access, env: { RELAY_KEY: KEY },
    onPause: (context, reason, kind) => pauses.push({ context, reason, kind }),
    onUpstreamLimit: (context, reason) => limits.push({ stageId: context.stageId, reason }) });
  await new Promise(resolve => proxy.listen(0, '127.0.0.1', resolve));
  t.after(() => { proxy.closeAllConnections(); proxy.close(); });
  const connection = { connectionId: 'relay', provider: 'anthropic', upstream: { baseUrl: relay.base, apiKeyEnv: 'RELAY_KEY', headers: {} },
    prices: [], pricesLocked: true, allowedModels: ['unpriced-model'], billing: 'subscription' };
  const issue = (projectId, extra = {}) => access.issue({ projectId, workItemId: 'w', stageId: 's', attempt: 1, connection: { ...connection, ...extra } });
  const call = (token, scenario = 'ok', path = '/anthropic/v1/messages') => fetch(`http://127.0.0.1:${proxy.address().port}${path}`, {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-api-key': token, 'anthropic-version': '2023-06-01' },
    body: JSON.stringify({ model: 'unpriced-model', max_tokens: 100000, scenario, messages: [{ role: 'user', content: 'hi' }] }),
  });
  return { db, ledger, relay, pauses, limits, issue, call };
}

test('subscription calls run without a price or USD budget in an allowed project; cost is unknown, not $0', async t => {
  const h = await proxyHarness(t);
  const res = await h.call(h.issue('allowed'));
  assert.equal(res.status, 200);
  assert.equal(h.relay.requests[0].headers['x-api-key'], KEY);
  const summary = h.ledger.summary('allowed');
  assert.equal(summary.spentUsd, 0, 'subscription calls are not part of verified USD');
  assert.equal(summary.reservedUsd, 0);
  assert.deepEqual(summary.subscription, { calls: 1, unmeterableCalls: 0, inputTokens: 100, outputTokens: 50, cacheReadTokens: 1000, cacheWriteTokens: 200 });
  assert.equal(summary.global.subscription.calls, 1);
  const [row] = summary.recent;
  assert.equal(row.costUsd, null);
  assert.equal(row.billing, 'subscription');
  assert.equal(row.connectionId, 'relay');
  assert.equal(row.attempt, 1);
  assert.equal(h.db.prepare('SELECT cost_micros FROM model_usage').get().cost_micros, null, 'stored as NULL, not 0');
  assert.doesNotThrow(() => ProjectUsageSchema.parse(summary));
  assert.deepEqual(h.pauses, []);
});

test('a project without subscription metering rejects the call before it reaches the relay and pauses the stage', async t => {
  const h = await proxyHarness(t);
  const res = await h.call(h.issue('metered'));
  assert.equal(res.status, 403);
  assert.match((await res.json()).error.message, /未允许订阅计量/);
  assert.equal(h.relay.requests.length, 0);
  assert.deepEqual(h.pauses.map(pause => pause.kind), ['subscription_not_allowed']);
  assert.equal(h.ledger.summary('metered').recent.length, 0);
});

test('an in-flight attempt keeps the admission granted at claim time after the project switch is turned off', async t => {
  const h = await proxyHarness(t);
  assert.equal((await h.call(h.issue('metered', { subscriptionAdmitted: 'metered' }))).status, 200, 'reattached attempt keeps its snapshot');
  assert.equal((await h.call(h.issue('metered', { subscriptionAdmitted: 'allowed' }))).status, 403, 'a snapshot for another project does not transfer');
});

test('missing usage is marked unmeterable without blocking; count_tokens is not counted as a call', async t => {
  const h = await proxyHarness(t);
  const token = h.issue('allowed');
  assert.equal((await h.call(token, 'no-usage')).status, 200);
  assert.equal((await h.call(token, 'ok', '/anthropic/v1/messages/count_tokens')).status, 200);
  assert.equal((await h.call(token)).status, 200, 'later calls are not blocked');
  const summary = h.ledger.summary('allowed');
  assert.equal(summary.subscription.calls, 2);
  assert.equal(summary.subscription.unmeterableCalls, 1);
  assert.deepEqual(summary.blocks, []);
  assert.equal(h.ledger.blockReason('allowed', 'anthropic'), undefined);
  assert.deepEqual(h.pauses, []);
});

test('a relay 429 is reported to the scheduler and cleared by a later success; the proxy does not pause', async t => {
  const h = await proxyHarness(t);
  const token = h.issue('allowed');
  assert.equal((await h.call(token, 'limited')).status, 429, 'the 429 reaches the CLI so it can retry');
  assert.equal((await h.call(token)).status, 200);
  assert.deepEqual(h.limits, [{ stageId: 's', reason: UPSTREAM_LIMIT_REASON }, { stageId: 's', reason: undefined }]);
  assert.deepEqual(h.pauses, []);
});

test('subscription usage does not consume the global USD limit of metered projects', async t => {
  const h = await proxyHarness(t, { globalLimitUsd: 0.001 });
  for (let i = 0; i < 3; i++) assert.equal((await h.call(h.issue('allowed'))).status, 200);
  assert.equal(h.ledger.summary('metered').global.spentUsd, 0);
  assert.equal(h.ledger.reserve('metered', 900).ok, true, 'the full global USD headroom remains for metered calls');
});

const subscriptionConfig = (overrides = {}) => parseTaskCenterConfig({
  projects: [
    { id: 'allowed', name: 'A', workspaceDir: '.', subscriptionMetering: true },
    { id: 'metered', name: 'B', workspaceDir: '.', budget: { limitUsd: 1 } },
  ],
  connections: [{ id: 'relay', provider: 'anthropic', apiKeyEnv: 'RELAY_KEY', billing: 'subscription', ...overrides.connection }],
  agents: [{ id: 'coder', role: '程序员', capabilities: ['develop', 'test'], engine: 'claude-code', provider: 'anthropic', model: 'unpriced-model', connectionId: 'relay' }],
}, '/');

test('config: subscription connections accept unpriced models; metered connections still require a price', () => {
  assert.doesNotThrow(() => subscriptionConfig());
  assert.equal(subscriptionConfig().projects[1].subscriptionMetering, false, 'projects default to metered only');
  assert.equal(parseTaskCenterConfig({ projects: [{ id: 'p', name: 'p', workspaceDir: '.' }], connections: [{ id: 'c', provider: 'openai', apiKeyEnv: 'K' }] }, '/').connections[0].billing, 'metered');
  assert.throws(() => subscriptionConfig({ connection: { billing: 'metered' } }), /不在价格表中/);
});

test('agent registry: subscription agents are picked only in allowed projects and carry the billing snapshot', () => {
  const config = subscriptionConfig({ connection: { enabledModels: ['unpriced-model'] } });
  const registry = new AgentRegistry(config.agents, config.projects, config.connections, { RELAY_KEY: KEY }, []);
  const [agent] = config.agents;
  assert.equal(registry.connectionUnavailable(agent), undefined, 'no missing-price blocker for subscription models');
  assert.equal(registry.pick('develop', 'allowed', new Map()).kind, 'picked');
  const denied = registry.pick('develop', 'metered', new Map());
  assert.equal(denied.kind, 'none');
  assert.match(denied.reason, /未允许订阅计量/);
  assert.equal(registry.connectionFor(agent).billing, 'subscription');
  assert.equal(registry.isSubscription(agent), true);
});

/** 调度器 + 模拟执行器：执行器在运行中模拟代理回报的 429 / 恢复，再按 outcome 结束 */
function schedulerHarness(t, script, extra = {}) {
  const { db } = openDatabase(join(tempDir(t), 'tc.db'));
  t.after(() => db.close());
  const store = new TaskStore(db);
  const config = subscriptionConfig({ connection: { enabledModels: ['unpriced-model'] } });
  const agents = new AgentRegistry(config.agents, config.projects, config.connections, { RELAY_KEY: KEY }, []);
  let scheduler;
  const executor = {
    run: async ({ stage }) => script(reason => scheduler.noteUpstreamLimit(stage.id, stage.attempts, reason)),
    inspectInterrupted: async () => ({ kind: 'restart' }),
  };
  scheduler = new TaskScheduler(store, executor, config.projects, { owner: 'core', agents, leaseMs: 90_000, pollIntervalMs: 10, ...extra });
  const item = store.createWorkItem({ projectId: 'allowed', template: 'standalone-test', title: 't', goal: 'g' });
  return { store, scheduler, item };
}

test('a run that ends after an unrecovered 429 waits for a human instead of failing or retrying', async t => {
  const h = schedulerHarness(t, async note => { note(UPSTREAM_LIMIT_REASON); throw new Error('claude exited with code 1'); });
  await h.scheduler.runUntilIdle();
  const [stage] = h.store.listStageTasks(h.item.id);
  assert.equal(stage.status, 'needs_attention');
  assert.equal(stage.attentionReason, UPSTREAM_LIMIT_REASON);
  assert.equal(stage.attempts, 1, 'not retried automatically');
});

test('the scheduler records the admitted project in the attempt route snapshot', async t => {
  let route;
  const registry = { issue: context => { route = context.connection; return 'token'; }, revoke: () => {} };
  const h = schedulerHarness(t, async () => ({ output: 'done' }), { modelAccess: { registry, anthropicBaseUrl: 'http://p/anthropic', openaiBaseUrl: 'http://p/openai/v1' } });
  await h.scheduler.runUntilIdle();
  assert.equal(route.billing, 'subscription');
  assert.equal(route.subscriptionAdmitted, 'allowed');
});

test('a 429 that the CLI recovered from does not change the outcome', async t => {
  const h = schedulerHarness(t, async note => { note(UPSTREAM_LIMIT_REASON); note(undefined); return { output: 'done' }; });
  await h.scheduler.runUntilIdle();
  assert.equal(h.store.listStageTasks(h.item.id)[0].status, 'completed');
});

test('v23 ledgers upgrade to v24 with amounts unchanged and the NULL-cost constraint enforced', async t => {
  const path = join(tempDir(t), 'tc.db');
  const legacy = new DatabaseSync(path);
  for (const migration of MIGRATIONS.filter(m => m.version <= 23)) legacy.exec(migration.sql);
  legacy.exec(`PRAGMA user_version = 23;
    INSERT INTO model_usage (project_id, provider, model, status_code, input_tokens, output_tokens, cost_micros, metering, created_at, connection_id, attempt)
      VALUES ('p', 'anthropic', 'm', 200, 10, 5, 1234, 'metered', '2026-01-01', 'relay', 2), ('p', 'openai', 'g', 200, 1, 1, 66, 'unmeterable', '2026-01-02', NULL, NULL);`);
  legacy.close();
  const { db, backupPath } = openDatabase(path);
  t.after(() => db.close());
  assert.ok(backupPath);
  const rows = db.prepare('SELECT id, cost_micros, metering, billing, connection_id, attempt FROM model_usage ORDER BY id').all();
  assert.deepEqual(rows.map(row => ({ ...row })), [
    { id: 1, cost_micros: 1234, metering: 'metered', billing: 'metered', connection_id: 'relay', attempt: 2 },
    { id: 2, cost_micros: 66, metering: 'unmeterable', billing: 'metered', connection_id: null, attempt: null },
  ]);
  const ledger = new BudgetLedger(db, { projects: [{ id: 'p', budget: { limitUsd: 1 } }], budget: {} });
  assert.equal(ledger.summary('p').spentUsd, 0.0013);
  assert.throws(() => db.prepare(`INSERT INTO model_usage (project_id, provider, model, status_code, cost_micros, metering, billing, created_at)
    VALUES ('p', 'anthropic', 'm', 200, NULL, 'metered', 'metered', 'x')`).run(), /CHECK/, 'metered rows must keep an amount');
  assert.throws(() => db.prepare(`INSERT INTO model_usage (project_id, provider, model, status_code, cost_micros, metering, billing, created_at)
    VALUES ('p', 'anthropic', 'm', 200, 0, 'metered', 'subscription', 'x')`).run(), /CHECK/, 'subscription rows cannot pretend to cost $0');
});

/** 桌面接入：计费方式与项目开关的影响确认与审计 */
function setupHarness(t) {
  const dir = tempDir(t);
  const source = { dataDir: join(dir, 'data'),
    projects: [{ id: 'p', name: '沙箱', workspaceDir: dir, budget: { limitUsd: 2 } }],
    connections: [{ id: 'relay', provider: 'anthropic', apiKeyEnv: 'RELAY_KEY', enabledModels: ['m'] }],
    agents: [{ id: 'coder', role: '程序员', capabilities: ['develop'], engine: 'claude-code', provider: 'anthropic', model: 'm', connectionId: 'relay' }],
    pricing: [{ provider: 'anthropic', model: 'm', inputPerMTok: 1, outputPerMTok: 2 }] };
  const path = join(dir, 'config.json');
  writeFileSync(path, JSON.stringify(source));
  const audits = [];
  const setup = new SetupService(path, parseTaskCenterConfig(source, process.cwd()), 'disabled', { RELAY_KEY: KEY }, undefined, () => false, change => audits.push(change));
  return { setup, audits };
}

const connectionChange = (revision, extra) => SetupChangeSchema.parse({ kind: 'connection', mode: 'edit', expectedId: 'relay', revision,
  connection: { id: 'relay', provider: 'anthropic', enabledModels: ['m'], billing: 'subscription' }, ...extra });
const projectChange = (revision, extra) => SetupChangeSchema.parse({ kind: 'project', mode: 'edit', expectedId: 'p', revision,
  project: { id: 'p', name: '沙箱', workspaceDir: '.', limitUsd: 2, repositoryUrl: '', baseBranch: 'main', subscriptionMetering: true }, ...extra });

test('setup: switching billing or the project switch requires confirmation and writes an audit record', t => {
  const h = setupHarness(t);
  const view = h.setup.view();
  assert.equal(view.connections[0].billing, 'metered');
  assert.equal(view.projects[0].subscriptionMetering, false);

  assert.throws(() => h.setup.save(connectionChange(view.revision)), /影响 Agent：程序员；项目：沙箱/);
  assert.deepEqual(h.audits, [], 'nothing recorded without confirmation');
  const saved = h.setup.save(connectionChange(view.revision, { confirmImpact: true }));
  assert.equal(saved.connections[0].billing, 'subscription');
  assert.deepEqual(h.audits.at(-1), { scope: 'connection', id: 'relay', from: 'metered', to: 'subscription', affectedAgents: ['coder'], affectedProjects: ['p'] });

  assert.throws(() => h.setup.save(projectChange(saved.revision)), /中转 Key 的上限保证/);
  const enabled = h.setup.save(projectChange(saved.revision, { confirmImpact: true }));
  assert.equal(enabled.projects[0].subscriptionMetering, true);
  assert.deepEqual(h.audits.at(-1), { scope: 'project', id: 'p', from: false, to: true, affectedAgents: ['coder'], affectedProjects: ['p'] });

  // 不改计费字段的编辑不需要确认，也不记审计
  const edited = h.setup.save(SetupChangeSchema.parse({ kind: 'project', mode: 'edit', expectedId: 'p', revision: enabled.revision,
    project: { id: 'p', name: '沙箱 2', workspaceDir: '.', limitUsd: 3, repositoryUrl: '', baseBranch: 'main' } }));
  assert.equal(edited.projects[0].subscriptionMetering, true, 'an older client without the field keeps the switch');
  assert.equal(h.audits.length, 2);
});

test('the billing audit event is part of the event stream contract', () => {
  const { db } = openDatabase(':memory:');
  const store = new TaskStore(db);
  store.recordBillingChange({ actor: 'admin', scope: 'project', id: 'p', from: false, to: true, affectedAgents: [], affectedProjects: ['p'] });
  const [event] = store.listEventsAfter(0);
  assert.equal(event.type, 'setup.billing_changed');
  assert.doesNotThrow(() => TaskEventSchema.parse(event));
  db.close();
});

test('supplier diagnostics follow the same admission: not allowed, then unpriced call booked with unknown cost', async t => {
  const relay = await fakeRelay(t);
  const { db } = openDatabase(join(tempDir(t), 'tc.db'));
  t.after(() => db.close());
  const projects = [{ id: 'allowed', name: 'A', workspaceDir: '.', models: {}, subscriptionMetering: true }, { id: 'metered', name: 'B', workspaceDir: '.', models: {} }];
  const ledger = new BudgetLedger(db, { projects, budget: {} });
  const connection = { id: 'relay', provider: 'anthropic', baseUrl: relay.base, apiKeyEnv: 'RELAY_KEY', headers: {}, pricing: [], enabled: true, billing: 'subscription' };
  const setup = { resolveConnectionDraft: () => ({ connection, apiKey: KEY }) };
  const diagnostics = new ConnectionDiagnostics({ setup, ledger, config: { projects, pricing: [] } });
  const probe = projectId => diagnostics.run({ action: 'probe', mode: 'edit', expectedId: 'relay', revision: 'r', projectId, models: ['unpriced-model'],
    connection: { id: 'relay', provider: 'anthropic' } });
  const denied = await probe('metered');
  assert.equal(denied.results[0].kind, 'not_allowed');
  assert.equal(relay.requests.length, 0);
  const allowed = await probe('allowed');
  assert.equal(allowed.results[0].ok, true, allowed.results[0].message);
  assert.equal(allowed.results[0].costUsd, undefined);
  assert.equal(ledger.summary('allowed').subscription.calls, 1);
  assert.equal(ledger.summary('allowed').recent[0].costUsd, null);
});
