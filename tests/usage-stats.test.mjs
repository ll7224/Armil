// 模型用量只统计、不限额（D21）：官方价折算、费用未知不记 $0、执行异常提醒、429 转待人处理、v24 → v25 迁移。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDatabase, MIGRATIONS } from '../src/task-center/db.ts';
import { UsageLedger } from '../src/task-center/usage-ledger.ts';
import { UsageAlerts } from '../src/task-center/usage-alerts.ts';
import { createModelProxyServer, ModelAccessRegistry, UPSTREAM_LIMIT_REASON } from '../src/task-center/model-proxy.ts';
import { AgentRegistry } from '../src/task-center/agents.ts';
import { TaskStore } from '../src/task-center/store.ts';
import { TaskScheduler } from '../src/task-center/scheduler.ts';
import { notificationFor } from '../src/task-center/notifier.ts';
import { ProjectUsageSchema, TaskEventSchema, UsageOverviewSchema } from '../src/task-center/api-contract.ts';
import { parseTaskCenterConfig } from '../src/task-center/config.ts';
import { SetupChangeSchema, SetupService } from '../src/task-center/setup.ts';
import { ConnectionDiagnostics } from '../src/task-center/connection-diagnostics.ts';

const KEY = 'relay-key';
/** 官方价：4 / 20 美元每百万 token，缓存读 0.2、缓存写 5 */
const pricing = [{ provider: 'anthropic', model: 'official-model', inputPerMTok: 4, outputPerMTok: 20, cacheReadPerMTok: 0.2, cacheWritePerMTok: 5 }];
/** 100×4 + 50×20 + 1000×0.2 + 200×5 = 2600 微美元 */
const USAGE = { input_tokens: 100, output_tokens: 50, cache_read_input_tokens: 1000, cache_creation_input_tokens: 200 };

function tempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), 'usage-stats-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** 假上游：按请求体 scenario 返回成功、缺用量、429 或指定用量 */
async function fakeUpstream(t) {
  const requests = [];
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    requests.push({ path: req.url, headers: req.headers, body });
    const json = (status, payload) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(payload)); };
    if (body.scenario === 'limited') return json(429, { type: 'error', error: { type: 'rate_limit_error', message: 'quota exceeded' } });
    if (body.scenario === 'no-usage') return json(200, { type: 'message', content: [{ type: 'text', text: 'OK' }] });
    if (body.scenario === 'huge') return json(200, { type: 'message', stop_reason: 'end_turn', content: [{ type: 'text', text: 'OK' }], usage: { input_tokens: 3_000_000, output_tokens: 0 } });
    return json(200, { type: 'message', stop_reason: 'end_turn', content: [{ type: 'text', text: 'OK' }], usage: USAGE });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  return { base: `http://127.0.0.1:${server.address().port}`, requests };
}

/** 代理 + 账本 + 提醒；项目没有任何预算配置 */
async function proxyHarness(t, alerts = { attemptCostUsd: 5, attemptTokens: 5_000_000 }) {
  const { db } = openDatabase(join(tempDir(t), 'tc.db'));
  t.after(() => db.close());
  const upstream = await fakeUpstream(t);
  const projects = [{ id: 'p', name: 'P', workspaceDir: process.cwd(), maxConcurrency: 1, models: {} }];
  const ledger = new UsageLedger(db);
  const store = new TaskStore(db);
  const usageAlerts = new UsageAlerts(ledger, store, alerts);
  const access = new ModelAccessRegistry();
  const pauses = [];
  const limits = [];
  const proxy = createModelProxyServer({ config: { projects, pricing }, ledger, access, env: { RELAY_KEY: KEY },
    onPause: (context, reason, kind) => pauses.push({ reason, kind }),
    onUpstreamLimit: (context, reason) => limits.push({ stageId: context.stageId, reason }),
    onRecorded: context => usageAlerts.check(context) });
  await new Promise(resolve => proxy.listen(0, '127.0.0.1', resolve));
  t.after(() => { proxy.closeAllConnections(); proxy.close(); });
  const item = store.createWorkItem({ projectId: 'p', template: 'standalone-test', title: '验收', goal: 'g' });
  const [stage] = store.listStageTasks(item.id);
  const connection = { connectionId: 'relay', provider: 'anthropic', upstream: { baseUrl: upstream.base, apiKeyEnv: 'RELAY_KEY', headers: {} } };
  const issue = (extra = {}) => access.issue({ projectId: 'p', workItemId: item.id, stageId: stage.id, attempt: 1, connection: { ...connection, ...extra } });
  const call = (token, model = 'official-model', scenario = 'ok', path = '/anthropic/v1/messages') => fetch(`http://127.0.0.1:${proxy.address().port}${path}`, {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-api-key': token, 'anthropic-version': '2023-06-01' },
    body: JSON.stringify({ model, max_tokens: 100000, scenario, messages: [{ role: 'user', content: 'hi' }] }),
  });
  return { db, ledger, store, upstream, pauses, limits, issue, call, item, stage };
}

test('calls run without any budget; cost uses the official price table only, unknown models are NULL not $0', async t => {
  const h = await proxyHarness(t);
  const token = h.issue();
  assert.equal((await h.call(token)).status, 200);
  assert.equal((await h.call(token, 'relay-only-model')).status, 200, 'a model missing from the official table still runs');
  assert.equal(h.upstream.requests.length, 2);
  const summary = h.ledger.summary('p');
  assert.equal(summary.calls, 2);
  assert.equal(summary.costUsd, 0.0026);
  assert.deepEqual(summary.unpriced, { calls: 1, inputTokens: 100, outputTokens: 50, cacheReadTokens: 1000, cacheWriteTokens: 200 });
  assert.deepEqual(summary.recent.map(row => row.costUsd), [null, 0.0026]);
  assert.equal(summary.recent[0].connectionId, 'relay');
  assert.equal(summary.recent[0].attempt, 1);
  assert.deepEqual(h.db.prepare('SELECT cost_micros FROM model_usage ORDER BY id').all().map(row => row.cost_micros), [2600, null]);
  assert.doesNotThrow(() => ProjectUsageSchema.parse(summary));
  assert.deepEqual(h.pauses, []);
});

test('overview sums all tokens (priced or not) globally and per project', t => {
  const { db } = openDatabase(join(tempDir(t), 'tc.db'));
  t.after(() => db.close());
  const ledger = new UsageLedger(db);
  const usage = { inputTokens: 100, outputTokens: 50, cacheReadTokens: 1000, cacheWriteTokens: 200 };
  const base = { provider: 'anthropic', model: 'm', statusCode: 200, usage, metering: 'metered' };
  ledger.record({ ...base, projectId: 'a', costMicros: 2600 });
  ledger.record({ ...base, projectId: 'a', costMicros: null });
  ledger.record({ ...base, projectId: 'b', costMicros: 1000 });
  const overview = ledger.overview();
  assert.doesNotThrow(() => UsageOverviewSchema.parse(overview));
  assert.equal(overview.global.calls, 3);
  assert.equal(overview.global.costUsd, 0.0036);
  assert.deepEqual(overview.global.tokens, { inputTokens: 300, outputTokens: 150, cacheReadTokens: 3000, cacheWriteTokens: 600 });
  assert.deepEqual(overview.projects.map(project => [project.projectId, project.calls, project.costUsd, project.tokens.cacheReadTokens, project.unpriced.calls]),
    [['a', 2, 0.0026, 2000, 1], ['b', 1, 0.001, 1000, 0]]);
  assert.deepEqual(ledger.summary('a').tokens, overview.projects[0].tokens, 'project summary carries the same token totals');
});

test('overview since only counts calls at or after the given time (today\'s spend)', t => {
  const { db } = openDatabase(join(tempDir(t), 'tc.db'));
  t.after(() => db.close());
  const ledger = new UsageLedger(db);
  const usage = { inputTokens: 10, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0 };
  const base = { provider: 'anthropic', model: 'm', statusCode: 200, usage, metering: 'metered' };
  ledger.record({ ...base, projectId: 'a', costMicros: 1000 });
  ledger.record({ ...base, projectId: 'b', costMicros: 2000 });
  ledger.record({ ...base, projectId: null, costMicros: 4000, scope: 'coordination', conversationId: 'c', messageId: 'm', connectionId: 'k' });
  ledger.record({ ...base, projectId: 'a', costMicros: 8000 });
  // 前三条记到昨天，只有最后一条在「今天」
  db.prepare("UPDATE model_usage SET created_at = '2026-11-11T10:00:00.000Z' WHERE id <= 3").run();
  db.prepare("UPDATE model_usage SET created_at = '2026-11-12T01:00:00.000Z' WHERE id = 4").run();
  const today = ledger.overview('2026-11-11T16:00:00.000Z');
  assert.doesNotThrow(() => UsageOverviewSchema.parse(today));
  assert.equal(today.global.calls, 1);
  assert.equal(today.global.costUsd, 0.008);
  assert.equal(today.coordination.calls, 0);
  assert.deepEqual(today.projects.map(project => [project.projectId, project.costUsd]), [['a', 0.008]]);
  assert.equal(ledger.overview().global.calls, 4, 'without since everything is counted');
});

test('missing usage is only marked; count_tokens is not booked; nothing is ever blocked', async t => {
  const h = await proxyHarness(t);
  const token = h.issue();
  assert.equal((await h.call(token, 'official-model', 'no-usage')).status, 200);
  assert.equal((await h.call(token, 'official-model', 'ok', '/anthropic/v1/messages/count_tokens')).status, 200);
  assert.equal((await h.call(token)).status, 200, 'later calls are not blocked');
  const summary = h.ledger.summary('p');
  assert.equal(summary.calls, 2);
  assert.equal(summary.unmeterableCalls, 1);
  assert.deepEqual(h.pauses, []);
});

test('configuration problems still pause: a model outside the enabled catalog never reaches upstream', async t => {
  const h = await proxyHarness(t);
  const res = await h.call(h.issue({ allowedModels: ['official-model'] }), 'other-model');
  assert.equal(res.status, 403);
  assert.equal(h.upstream.requests.length, 0);
  assert.deepEqual(h.pauses.map(pause => pause.kind), ['model_not_enabled']);
});

test('a 429 is reported to the scheduler and cleared by a later success; the proxy does not pause', async t => {
  const h = await proxyHarness(t);
  const token = h.issue();
  assert.equal((await h.call(token, 'official-model', 'limited')).status, 429, 'the 429 reaches the CLI so it can retry');
  assert.equal((await h.call(token)).status, 200);
  assert.deepEqual(h.limits, [{ stageId: h.stage.id, reason: UPSTREAM_LIMIT_REASON }, { stageId: h.stage.id, reason: undefined }]);
  assert.deepEqual(h.pauses, []);
});

test('an attempt over the official-price threshold alerts once, without stopping further calls', async t => {
  const h = await proxyHarness(t, { attemptCostUsd: 0.005, attemptTokens: 5_000_000 });
  const token = h.issue();
  for (let i = 0; i < 4; i++) assert.equal((await h.call(token)).status, 200);
  const events = h.store.listEventsAfter(0).filter(event => event.type === 'attempt.usage_alert');
  assert.equal(events.length, 1, 'one alert per attempt');
  assert.match(events[0].payload.reason, /按官方价折算费用 \$0\.01，超过提醒阈值 \$0\.005/);
  assert.equal(events[0].payload.attempt, 1);
  assert.doesNotThrow(() => TaskEventSchema.parse(events[0]));
  assert.deepEqual(h.store.listWorkItemEvents(h.item.id).filter(event => event.type === 'attempt.usage_alert').length, 1, 'shown in the task timeline');
  const notice = notificationFor(events[0], h.store);
  assert.equal(notice.kind, 'budget');
  assert.equal(notice.key, `usage:${h.stage.id}:1`);
  assert.match(notice.body, /执行未中止/);
  assert.deepEqual(h.pauses, []);
});

test('unknown-price calls fall back to the token threshold; priced-only attempts never use it', async t => {
  const h = await proxyHarness(t, { attemptCostUsd: 1000, attemptTokens: 5_000_000 });
  const token = h.issue();
  assert.equal((await h.call(token, 'official-model', 'huge')).status, 200);
  assert.equal((await h.call(token, 'official-model', 'huge')).status, 200);
  assert.equal(h.store.listEventsAfter(0).filter(event => event.type === 'attempt.usage_alert').length, 0, '6M priced tokens stay under the $1000 cost threshold');
  assert.equal((await h.call(token, 'relay-only-model')).status, 200);
  const [alert] = h.store.listEventsAfter(0).filter(event => event.type === 'attempt.usage_alert');
  assert.match(alert.payload.reason, /1 次调用无法按官方价折算费用，token 合计 6,001,350/);
});

test('calls without a stage (diagnostics, scoring, discussion) never alert', async t => {
  const { db } = openDatabase(':memory:');
  t.after(() => db.close());
  const ledger = new UsageLedger(db);
  const alerts = new UsageAlerts(ledger, new TaskStore(db), { attemptCostUsd: 0.000001, attemptTokens: 1 });
  ledger.record({ projectId: 'p', provider: 'anthropic', model: 'm', statusCode: 200, usage: { inputTokens: 9, outputTokens: 9, cacheReadTokens: 0, cacheWriteTokens: 0 }, costMicros: 999, metering: 'metered' });
  assert.equal(alerts.check({ projectId: 'p' }), false);
});

const agentConfig = parseTaskCenterConfig({
  projects: [{ id: 'p', name: 'P', workspaceDir: '.', budget: { limitUsd: 0.01 }, subscriptionMetering: false }],
  connections: [{ id: 'relay', provider: 'anthropic', apiKeyEnv: 'RELAY_KEY', billing: 'subscription', pricing: [{ model: 'm', inputPerMTok: 9, outputPerMTok: 9 }], enabledModels: ['unpriced-model'] }],
  agents: [{ id: 'coder', role: '程序员', capabilities: ['develop', 'test'], engine: 'claude-code', provider: 'anthropic', model: 'unpriced-model', connectionId: 'relay' }],
  budget: { globalLimitUsd: 1 }, reservation: { defaultMaxOutputTokens: 1 },
}, '/');

test('config: retired budget, reservation, pricing and billing fields are ignored; unpriced agents validate', () => {
  assert.equal(agentConfig.projects[0].budget, undefined);
  assert.equal(agentConfig.projects[0].subscriptionMetering, undefined);
  assert.equal(agentConfig.connections[0].pricing, undefined);
  assert.equal(agentConfig.connections[0].billing, undefined);
  assert.equal(agentConfig.budget, undefined);
  assert.deepEqual(agentConfig.alerts, { attemptCostUsd: 5, attemptTokens: 5_000_000 });
  const registry = new AgentRegistry(agentConfig.agents, agentConfig.projects, agentConfig.connections, { RELAY_KEY: KEY });
  assert.equal(registry.connectionUnavailable(agentConfig.agents[0]), undefined, 'no missing-price blocker');
  assert.equal(registry.pick('develop', 'p', new Map()).kind, 'picked');
  assert.deepEqual(Object.keys(registry.connectionFor(agentConfig.agents[0])).sort(), ['allowedModels', 'connectionId', 'provider', 'upstream']);
});

/** 调度器 + 模拟执行器：执行器在运行中模拟代理回报的 429 / 恢复，再按脚本结束 */
function schedulerHarness(t, script) {
  const { db } = openDatabase(join(tempDir(t), 'tc.db'));
  t.after(() => db.close());
  const store = new TaskStore(db);
  const agents = new AgentRegistry(agentConfig.agents, agentConfig.projects, agentConfig.connections, { RELAY_KEY: KEY });
  let scheduler;
  const executor = {
    run: async ({ stage }) => script({ note: reason => scheduler.noteUpstreamLimit(stage.id, stage.attempts, reason), stage }),
    inspectInterrupted: async () => ({ kind: 'restart' }),
  };
  scheduler = new TaskScheduler(store, executor, agentConfig.projects, { owner: 'core', agents, leaseMs: 90_000, pollIntervalMs: 10 });
  const item = store.createWorkItem({ projectId: 'p', template: 'standalone-test', title: 't', goal: 'g' });
  return { store, scheduler, item };
}

test('a run that ends after an unrecovered 429 waits for a human instead of failing or retrying', async t => {
  const h = schedulerHarness(t, async ({ note }) => { note(UPSTREAM_LIMIT_REASON); throw new Error('claude exited with code 1'); });
  await h.scheduler.runUntilIdle();
  const [stage] = h.store.listStageTasks(h.item.id);
  assert.equal(stage.status, 'needs_attention');
  assert.equal(stage.attentionReason, UPSTREAM_LIMIT_REASON);
  assert.equal(stage.attempts, 1, 'not retried automatically');
});

test('a 429 that the CLI recovered from does not change the outcome', async t => {
  const h = schedulerHarness(t, async ({ note }) => { note(UPSTREAM_LIMIT_REASON); note(undefined); return { output: 'done' }; });
  await h.scheduler.runUntilIdle();
  assert.equal(h.store.listStageTasks(h.item.id)[0].status, 'completed');
});

test('a late proxy denial from a previous attempt cannot pause the current run', async t => {
  let finish;
  let calls = 0;
  const h = schedulerHarness(t, async () => {
    if (++calls === 1) throw new Error('先前失败');
    await new Promise(resolve => { finish = resolve; });
    return { output: 'ok' };
  });
  await h.scheduler.runUntilIdle();
  const [stage] = h.store.listStageTasks(h.item.id);
  h.store.db.prepare("UPDATE stage_tasks SET status = 'needs_attention' WHERE id = ?").run(stage.id);
  h.store.db.prepare("UPDATE work_items SET status = 'needs_attention' WHERE id = ?").run(h.item.id);
  await h.scheduler.controlWorkItem(h.item.id, 'retry', { stageId: stage.id, attempt: 1 }, 'admin');
  await h.scheduler.tick();
  assert.equal(h.store.getStageTask(stage.id).attempts, 2);
  assert.equal(h.scheduler.pauseStage(stage.id, '旧请求被拒', { attempt: 1 }), false);
  finish();
  await h.scheduler.runUntilIdle();
  assert.equal(h.store.getStageTask(stage.id).status, 'completed');
});

test('v24 ledgers upgrade to v25 with amounts and attribution unchanged; NULL keeps meaning unknown', async t => {
  const path = join(tempDir(t), 'tc.db');
  const legacy = new DatabaseSync(path);
  for (const migration of MIGRATIONS.filter(m => m.version <= 24)) legacy.exec(migration.sql);
  legacy.exec(`PRAGMA user_version = 24;
    INSERT INTO model_usage (project_id, provider, model, status_code, input_tokens, output_tokens, cost_micros, metering, created_at, connection_id, attempt, billing)
      VALUES ('p', 'anthropic', 'm', 200, 10, 5, 1234, 'metered', '2026-01-01', 'relay', 2, 'metered'),
             ('p', 'openai', 'g', 200, 7, 3, NULL, 'metered', '2026-01-02', 'sub', 1, 'subscription');
    INSERT INTO model_blocks (project_id, provider, reason, created_at) VALUES ('p', 'anthropic', '旧封禁', '2026-01-01');`);
  legacy.close();
  const { db, backupPath } = openDatabase(path);
  t.after(() => db.close());
  assert.ok(backupPath);
  assert.deepEqual(db.prepare('SELECT id, cost_micros, metering, connection_id, attempt FROM model_usage ORDER BY id').all().map(row => ({ ...row })), [
    { id: 1, cost_micros: 1234, metering: 'metered', connection_id: 'relay', attempt: 2 },
    { id: 2, cost_micros: null, metering: 'metered', connection_id: 'sub', attempt: 1 },
  ]);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM model_blocks').get().n, 1, 'old blocks are kept for audit but no longer read');
  const summary = new UsageLedger(db).summary('p');
  assert.equal(summary.costUsd, 0.001234);
  assert.equal(summary.unpriced.calls, 1);
});

/** 桌面接入：旧版桌面端仍可发送退役字段，被接受并丢弃 */
test('setup ignores retired fields from older desktop clients and no longer shows budgets or pricing', t => {
  const dir = tempDir(t);
  const source = { dataDir: join(dir, 'data'), projects: [{ id: 'p', name: '沙箱', workspaceDir: dir, budget: { limitUsd: 2 } }],
    connections: [{ id: 'relay', provider: 'anthropic', apiKeyEnv: 'RELAY_KEY', enabledModels: ['m'], pricing: [{ model: 'm', inputPerMTok: 1, outputPerMTok: 2 }] }] };
  const path = join(dir, 'config.json');
  writeFileSync(path, JSON.stringify(source));
  const setup = new SetupService(path, parseTaskCenterConfig(source, process.cwd()), 'disabled', { RELAY_KEY: KEY });
  const view = setup.view();
  assert.equal('limitUsd' in view.projects[0], false);
  assert.equal('pricing' in view.connections[0], false);
  const project = setup.save(SetupChangeSchema.parse({ kind: 'project', mode: 'edit', expectedId: 'p', revision: view.revision, confirmImpact: true,
    project: { id: 'p', name: '沙箱 2', workspaceDir: dir, limitUsd: 50, subscriptionMetering: true, repositoryUrl: '', baseBranch: 'main' } }));
  assert.equal(project.projects[0].name, '沙箱 2');
  const connection = setup.save(SetupChangeSchema.parse({ kind: 'connection', mode: 'edit', expectedId: 'relay', revision: project.revision,
    connection: { id: 'relay', provider: 'anthropic', billing: 'subscription', pricing: [{ model: 'm', inputPerMTok: 1, outputPerMTok: 2 }] } }));
  assert.equal('billing' in connection.connections[0], false);
});

test('supplier diagnostics run unpriced models and book them with unknown cost', async t => {
  const upstream = await fakeUpstream(t);
  const { db } = openDatabase(join(tempDir(t), 'tc.db'));
  t.after(() => db.close());
  const ledger = new UsageLedger(db);
  const connection = { id: 'relay', provider: 'anthropic', baseUrl: upstream.base, apiKeyEnv: 'RELAY_KEY', headers: {}, enabled: true };
  const diagnostics = new ConnectionDiagnostics({ setup: { resolveConnectionDraft: () => ({ connection, apiKey: KEY }) }, ledger,
    config: { projects: [{ id: 'p', name: 'P', workspaceDir: '.', models: {} }], pricing } });
  const result = await diagnostics.run({ action: 'probe', mode: 'edit', expectedId: 'relay', revision: 'r', projectId: 'p', models: ['relay-only-model', 'official-model'],
    connection: { id: 'relay', provider: 'anthropic' } });
  assert.deepEqual(result.results.map(item => [item.ok, item.costUsd]), [[true, undefined], [true, 0.0026]]);
  assert.match(result.results[0].message, /不在官方价格表中，费用记为未知/);
  assert.deepEqual(ledger.summary('p').recent.map(row => row.costUsd), [0.0026, null]);
});
