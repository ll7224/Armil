import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDatabase } from '../src/task-center/db.ts';
import { TaskStore } from '../src/task-center/store.ts';
import { TaskScheduler } from '../src/task-center/scheduler.ts';
import { AgentRegistry } from '../src/task-center/agents.ts';
import { RoutingExecutor, createMockExecutor } from '../src/task-center/executor.ts';
import { ModelAccessRegistry } from '../src/task-center/model-proxy.ts';
import { createEgressProxyServer, hostAllowed } from '../src/task-center/egress-proxy.ts';
import { AdminTokenStore } from '../src/task-center/auth.ts';
import { BudgetLedger } from '../src/task-center/budget.ts';
import { createTaskCenterServer } from '../src/task-center/http.ts';
import { EscalationSchema, WorkItemDetailSchema } from '../src/task-center/api-contract.ts';

const project = { id: 'demo', name: 'demo', workspaceDir: process.cwd(), maxConcurrency: 1, models: {}, egress: { allow: ['localhost', '*.allowed.test'] } };
const agents = new AgentRegistry([{
  id: 'coder', role: '程序员', capabilities: ['develop', 'test', 'product'], engine: 'claude-code', provider: 'anthropic',
  model: 'm', skills: [], projects: ['demo'], maxConcurrency: 1,
}], [project]);

function database(t, path) {
  const dir = path ? undefined : mkdtempSync(join(tmpdir(), 'escalation-'));
  if (dir) t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = path ?? join(dir, 'tc.db');
  const { db } = openDatabase(file);
  return { db, file, store: new TaskStore(db) };
}

const listen = async server => {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  return server.address().port;
};

/** 被认领中的单阶段工作项 + 该阶段的代理令牌 */
function runningStage(store, access) {
  const item = store.createWorkItem({ projectId: 'demo', template: 'product-analysis', title: 't', goal: 'g' });
  const [stage] = store.listStageTasks(item.id);
  store.claimStage(stage.id, 'core', 90_000, 'coder');
  const token = access.issue({ projectId: 'demo', workItemId: item.id, stageId: stage.id });
  return { item, stage, token };
}

/** 经代理发起 CONNECT，返回状态行与（成功时）隧道里取回的 HTTP 响应首行 */
function connectVia(proxyPort, target, token) {
  return new Promise((resolve, reject) => {
    const headers = token ? { 'proxy-authorization': `Basic ${Buffer.from(`agent-os:${token}`).toString('base64')}` } : {};
    const req = request({ host: '127.0.0.1', port: proxyPort, method: 'CONNECT', path: target, headers });
    req.on('connect', (res, socket) => {
      if (res.statusCode !== 200) {
        socket.destroy();
        return resolve({ status: res.statusCode });
      }
      socket.write(`GET / HTTP/1.1\r\nHost: ${target}\r\nConnection: close\r\n\r\n`);
      let data = '';
      socket.on('data', chunk => { data += chunk; });
      socket.on('end', () => resolve({ status: 200, firstLine: data.split('\r\n')[0], body: data.split('\r\n\r\n')[1] }));
    });
    req.on('error', reject);
    req.end();
  });
}

/** 启动依赖代理 + 一个本地目标服务器（扮演外网） */
async function egressHarness(t) {
  const { db, store } = database(t);
  t.after(() => db.close());
  const access = new ModelAccessRegistry();
  const pauses = [];
  const target = createServer((req, res) => res.end(`hello from ${req.headers.host}`));
  const targetPort = await listen(target);
  const proxy = createEgressProxyServer({
    store, access, projects: [project], allowedPorts: [80, 443, targetPort],
    onPause: (context, reason) => pauses.push({ context, reason }),
  });
  const proxyPort = await listen(proxy);
  t.after(() => { proxy.closeAllConnections(); proxy.close(); target.closeAllConnections(); target.close(); });
  return { db, store, access, pauses, proxyPort, targetPort };
}

test('allowlist patterns: exact hosts and *.domain subdomains, case-insensitive', () => {
  const rules = ['registry.npmjs.org', '*.pythonhosted.org'];
  assert.equal(hostAllowed('registry.npmjs.org', rules), true);
  assert.equal(hostAllowed('REGISTRY.npmjs.org', rules), true);
  assert.equal(hostAllowed('files.pythonhosted.org', rules), true);
  assert.equal(hostAllowed('pythonhosted.org', rules), false, '*.x does not match x itself');
  assert.equal(hostAllowed('evil-registry.npmjs.org.attacker.com', rules), false);
  assert.equal(hostAllowed('npmjs.org', rules), false);
});

test('CONNECT to an allowlisted host tunnels through; without a valid token the proxy asks for auth', async t => {
  const h = await egressHarness(t);
  const { token } = runningStage(h.store, h.access);
  const ok = await connectVia(h.proxyPort, `localhost:${h.targetPort}`, token);
  assert.equal(ok.status, 200);
  assert.equal(ok.firstLine, 'HTTP/1.1 200 OK');
  assert.equal(ok.body, `hello from localhost:${h.targetPort}`);
  assert.equal((await connectVia(h.proxyPort, `localhost:${h.targetPort}`, undefined)).status, 407);
  assert.equal((await connectVia(h.proxyPort, `localhost:${h.targetPort}`, 'aos_px_forged')).status, 407);
});

test('a denied host is refused, recorded, and opens exactly one escalation that pauses the stage', async t => {
  const h = await egressHarness(t);
  const { item, stage, token } = runningStage(h.store, h.access);
  assert.equal((await connectVia(h.proxyPort, 'evil.example:443', token)).status, 403);
  assert.equal((await connectVia(h.proxyPort, 'evil.example:443', token)).status, 403);
  assert.equal((await connectVia(h.proxyPort, `localhost:22`, token)).status, 403, 'ports outside the allowed set are refused');

  const denials = h.store.listNetworkDenials(item.id);
  assert.deepEqual(denials.map(d => [d.host, d.port, d.count, d.attempt]), [['evil.example', 443, 2, 1], ['localhost', 22, 1, 1]]);
  const escalations = h.store.listEscalations({ workItemId: item.id });
  assert.deepEqual(escalations.map(e => [e.kind, e.subject, e.status]), [['network', 'evil.example', 'pending'], ['network', 'localhost', 'pending']]);
  assert.equal(h.pauses.length, 2, 'one pause per new escalation, not per denied request');
  assert.equal(h.pauses[0].context.stageId, stage.id);
  assert.match(h.pauses[0].reason, /访问 evil\.example/);
});

test('plain HTTP requests are forwarded or refused by the same rules', async t => {
  const h = await egressHarness(t);
  const { token } = runningStage(h.store, h.access);
  const viaProxy = host => new Promise((resolve, reject) => {
    const req = request({
      host: '127.0.0.1', port: h.proxyPort, path: `http://${host}:${h.targetPort}/x`,
      headers: { host: `${host}:${h.targetPort}`, 'proxy-authorization': `Basic ${Buffer.from(`agent-os:${token}`).toString('base64')}` },
    }, res => {
      let body = '';
      res.on('data', chunk => { body += chunk; });
      res.on('end', () => resolve({ status: res.statusCode, body }));
    });
    req.on('error', reject);
    req.end();
  });
  assert.deepEqual(await viaProxy('localhost'), { status: 200, body: `hello from localhost:${h.targetPort}` });
  const denied = await viaProxy('127.0.0.1');
  assert.equal(denied.status, 403);
  assert.match(denied.body, /127\.0\.0\.1 不在项目 demo 的网络白名单中/);
});

test('an approved network escalation grants the host to the whole work item', async t => {
  const h = await egressHarness(t);
  const { item, stage, token } = runningStage(h.store, h.access);
  await connectVia(h.proxyPort, `127.0.0.1:${h.targetPort}`, token);
  const [escalation] = h.store.listEscalations({ workItemId: item.id });
  h.store.markNeedsAttention(stage.id, 'core', '等待批准');
  h.store.decideEscalation(escalation.id, 'approved', '本地调试服务');
  assert.equal(h.store.hasNetworkGrant(item.id, '127.0.0.1'), true);

  // 阶段重新认领后用新令牌访问：已获准
  h.store.claimStage(stage.id, 'core', 90_000, 'coder');
  const next = h.access.issue({ projectId: 'demo', workItemId: item.id, stageId: stage.id });
  assert.equal((await connectVia(h.proxyPort, `127.0.0.1:${h.targetPort}`, next)).status, 200);
});

test('agents can ask for an escalation themselves', async t => {
  const h = await egressHarness(t);
  const { item, token } = runningStage(h.store, h.access);
  const post = (body, auth = `Bearer ${token}`) => fetch(`http://127.0.0.1:${h.proxyPort}/agent-os/escalations`, {
    method: 'POST', headers: { authorization: auth, 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
  const res = await post({ summary: '需要读取生产只读副本', detail: '复现线上数据问题' });
  assert.equal(res.status, 202);
  assert.match(await res.text(), /等待管理员批准/);
  const [escalation] = h.store.listEscalations({ workItemId: item.id });
  assert.deepEqual([escalation.kind, escalation.subject, escalation.detail], ['agent', '需要读取生产只读副本', '复现线上数据问题']);
  await new Promise(resolve => setTimeout(resolve, 1_200));
  assert.match(h.pauses[0].reason, /需要读取生产只读副本/, 'paused shortly after the reply is sent');
  assert.equal((await post({ summary: 'x' }, 'Bearer aos_px_forged')).status, 401);
  assert.equal((await post({})).status, 400);
});

/** 调度器 + 执行器：第一次执行时开越界请求并暂停，记录每次执行收到的 approvals */
function pausingHarness(t, store) {
  const runs = [];
  let scheduler;
  const cli = {
    async run({ stage, workItem, signal, approvals }) {
      runs.push({ attempt: stage.attempts, approvals });
      if (runs.length === 1) {
        const { created } = store.openEscalation({
          projectId: 'demo', workItemId: workItem.id, stageId: stage.id, attempt: stage.attempts,
          kind: 'network', subject: 'example.com', detail: '不在白名单',
        });
        if (created) scheduler.pauseStage(stage.id, '等待批准越界请求：访问 example.com');
        if (signal.aborted) throw new Error('aborted');
        await new Promise((_, reject) => signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true }));
      }
      return { output: '完成' };
    },
    inspectInterrupted: async () => ({ kind: 'restart' }),
  };
  scheduler = new TaskScheduler(store, new RoutingExecutor({ direct: createMockExecutor(1), cli }), [project], {
    agents, owner: 'core', leaseMs: 90_000, pollIntervalMs: 10,
  });
  return { scheduler, runs };
}

test('approve: the paused stage frees its slot, then reruns with the approval in its prompt', async t => {
  const { db, store } = database(t);
  t.after(() => db.close());
  const { scheduler, runs } = pausingHarness(t, store);
  const item = store.createWorkItem({ projectId: 'demo', template: 'product-analysis', title: 't', goal: 'g' });
  await scheduler.runUntilIdle();

  const [stage] = store.listStageTasks(item.id);
  assert.equal(stage.status, 'needs_attention');
  assert.equal(store.getWorkItem(item.id).status, 'needs_attention');
  assert.equal(scheduler.running.length, 0, 'a paused stage does not hold a concurrency slot');

  const [escalation] = store.listEscalations({ status: 'pending' });
  store.decideEscalation(escalation.id, 'approved', '只读访问');
  assert.equal(store.getStageTask(stage.id).status, 'ready');
  assert.equal(store.getWorkItem(item.id).status, 'running');

  await scheduler.runUntilIdle();
  assert.equal(store.getStageTask(stage.id).status, 'completed');
  assert.deepEqual(runs, [{ attempt: 1, approvals: [] }, { attempt: 2, approvals: ['访问 example.com（只读访问）'] }]);
});

test('reject: the task stops and the other pending requests of that attempt are closed too', async t => {
  const { db, store } = database(t);
  t.after(() => db.close());
  const { scheduler } = pausingHarness(t, store);
  const item = store.createWorkItem({ projectId: 'demo', template: 'product-analysis', title: 't', goal: 'g' });
  await scheduler.runUntilIdle();
  const [stage] = store.listStageTasks(item.id);
  store.openEscalation({ projectId: 'demo', workItemId: item.id, stageId: stage.id, attempt: 1, kind: 'agent', subject: '另一个申请' });

  // 两条请求可能在同一毫秒内创建：按事项取，不依赖列表顺序
  const network = store.listEscalations({ status: 'pending' }).find(e => e.subject === 'example.com');
  store.decideEscalation(network.id, 'rejected', '不允许访问外部站点');
  const failed = store.getStageTask(stage.id);
  assert.equal(failed.status, 'failed');
  assert.equal(failed.error, '越界请求被拒绝：example.com（不允许访问外部站点）');
  assert.equal(store.getWorkItem(item.id).status, 'failed');
  assert.deepEqual(store.listEscalations({ workItemId: item.id }).map(e => [e.subject, e.status]), [['example.com', 'rejected'], ['另一个申请', 'rejected']]);
  await scheduler.runUntilIdle();
  assert.equal(store.getStageTask(stage.id).status, 'failed', 'nothing reruns');
});

test('a decision made before the pause lands still takes effect', t => {
  const { db, store } = database(t);
  t.after(() => db.close());
  const item = store.createWorkItem({ projectId: 'demo', template: 'product-analysis', title: 't', goal: 'g' });
  const [stage] = store.listStageTasks(item.id);
  store.claimStage(stage.id, 'core', 90_000);
  const { escalation } = store.openEscalation({ projectId: 'demo', workItemId: item.id, stageId: stage.id, attempt: 1, kind: 'agent', subject: 's' });
  store.decideEscalation(escalation.id, 'approved');
  assert.equal(store.getStageTask(stage.id).status, 'claimed', 'still claimed while the container is being stopped');
  store.markNeedsAttention(stage.id, 'core', '等待批准');
  assert.equal(store.getStageTask(stage.id).status, 'ready', 'settled straight to ready');
});

test('pending escalations survive a core restart and are served by the API with decisions', async t => {
  const first = database(t);
  const item = first.store.createWorkItem({ projectId: 'demo', template: 'product-analysis', title: 't', goal: 'g' });
  const [stage] = first.store.listStageTasks(item.id);
  first.store.claimStage(stage.id, 'core', 90_000);
  first.store.recordNetworkDenial(stage.id, 1, 'example.com', 443);
  const { escalation } = first.store.openEscalation({ projectId: 'demo', workItemId: item.id, stageId: stage.id, attempt: 1, kind: 'network', subject: 'example.com' });
  first.store.markNeedsAttention(stage.id, 'core', '等待批准越界请求：访问 example.com');
  first.db.close();

  const second = database(t, first.file);
  t.after(() => second.db.close());
  const tokens = new AdminTokenStore(second.db);
  const admin = tokens.issue();
  const server = createTaskCenterServer({ store: second.store, tokens, projects: [project], ledger: new BudgetLedger(second.db, { projects: [project], budget: {} }) });
  const port = await listen(server);
  t.after(() => { server.closeAllConnections(); server.close(); });
  const api = (path, init = {}) => fetch(`http://127.0.0.1:${port}${path}`, { ...init, headers: { authorization: `Bearer ${admin}`, ...init.headers } });

  const pending = (await (await api('/api/v1/escalations?status=pending')).json()).escalations;
  assert.deepEqual(pending.map(e => EscalationSchema.parse(e).id), [escalation.id]);
  const detail = WorkItemDetailSchema.parse(await (await api(`/api/v1/work-items/${item.id}`)).json());
  assert.deepEqual(detail.networkDenials.map(d => d.host), ['example.com']);
  assert.equal(detail.escalations[0].status, 'pending');

  const approved = await api(`/api/v1/escalations/${escalation.id}/approve`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ note: '同意' }) });
  assert.equal(approved.status, 200);
  assert.equal(EscalationSchema.parse(await approved.json()).decisionNote, '同意');
  assert.equal((await api(`/api/v1/escalations/${escalation.id}/reject`, { method: 'POST' })).status, 409);
  assert.equal((await api('/api/v1/escalations/nope/approve', { method: 'POST' })).status, 404);
  assert.equal(second.store.getStageTask(stage.id).status, 'ready');
});

test('the failure reason names the request the admin rejected, not one closed alongside it', t => {
  const { db, store } = database(t);
  t.after(() => db.close());
  const item = store.createWorkItem({ projectId: 'demo', template: 'product-analysis', title: 't', goal: 'g' });
  const [stage] = store.listStageTasks(item.id);
  store.claimStage(stage.id, 'core', 90_000);
  for (const subject of ['a.example', 'b.example', 'c.example']) {
    store.openEscalation({ projectId: 'demo', workItemId: item.id, stageId: stage.id, attempt: 1, kind: 'network', subject });
  }
  store.markNeedsAttention(stage.id, 'core', '等待批准');
  const middle = store.listEscalations({ status: 'pending' }).find(e => e.subject === 'b.example');
  store.decideEscalation(middle.id, 'rejected', '这个不行');
  assert.equal(store.getStageTask(stage.id).error, '越界请求被拒绝：b.example（这个不行）');
  assert.deepEqual(store.listEscalations({ stageId: stage.id }).map(e => e.subject), ['a.example', 'b.example', 'c.example'], 'listed in creation order');
});

test('loopback false alarm is auditable and resumes only when other requests are resolved, without a network grant', async t => {
  const { db, store } = database(t);
  t.after(() => db.close());
  const { item, stage } = runningStage(store, new ModelAccessRegistry());
  const loop = store.openEscalation({ projectId: 'demo', workItemId: item.id, stageId: stage.id, attempt: 1, kind: 'network', subject: 'localhost' }).escalation;
  const other = store.openEscalation({ projectId: 'demo', workItemId: item.id, stageId: stage.id, attempt: 1, kind: 'network', subject: 'example.com' }).escalation;
  const fake = store.openEscalation({ projectId: 'demo', workItemId: item.id, stageId: stage.id, attempt: 1, kind: 'agent', subject: 'localhost' }).escalation;
  assert.equal(store.dismissLoopbackEscalation(loop.id, '路由已修复'), undefined, 'cannot resume while claimed');
  store.markNeedsAttention(stage.id, 'core', '等待批准');
  assert.equal(store.dismissLoopbackEscalation(loop.id, '  '), undefined);
  assert.equal(store.dismissLoopbackEscalation(other.id, '误报'), undefined);
  assert.equal(store.dismissLoopbackEscalation(fake.id, '误报'), undefined);
  const result = store.dismissLoopbackEscalation(loop.id, ' 回环路由已修复 ');
  assert.equal(EscalationSchema.parse(result).status, 'dismissed');
  assert.equal(result.decisionNote, '回环路由已修复');
  assert.ok(result.decidedAt);
  assert.equal(store.hasNetworkGrant(item.id, 'localhost'), false);
  assert.equal(store.getStageTask(stage.id).status, 'needs_attention');
  store.decideEscalation(other.id, 'approved');
  store.decideEscalation(fake.id, 'approved');
  assert.equal(store.getStageTask(stage.id).status, 'ready');
  assert.equal(store.getWorkItem(item.id).status, 'running');
  assert.equal(store.dismissLoopbackEscalation(loop.id, '再次处理'), undefined);
});

test('administrator API validates and records loopback dismissal', async t => {
  const { db, store } = database(t); t.after(() => db.close());
  const { item, stage } = runningStage(store, new ModelAccessRegistry());
  const loop = store.openEscalation({ projectId: 'demo', workItemId: item.id, stageId: stage.id, attempt: 1, kind: 'network', subject: '127.0.0.1' }).escalation;
  store.markNeedsAttention(stage.id, 'core', '等待批准');
  const tokens = new AdminTokenStore(db); const admin = tokens.issue();
  const server = createTaskCenterServer({ store, tokens, projects: [project], ledger: new BudgetLedger(db, { projects: [project], budget: {} }) });
  const port = await listen(server); t.after(() => { server.closeAllConnections(); server.close(); });
  const url = `http://127.0.0.1:${port}/api/v1/escalations/${loop.id}/dismiss-loopback`;
  const post = (token, note) => fetch(url, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify({ note }) });
  assert.equal((await post('invalid', '修复')).status, 401);
  assert.equal((await post(admin, '')).status, 400);
  const response = await post(admin, '回环路由已修复');
  assert.equal(response.status, 200); assert.equal((await response.json()).status, 'dismissed');
  assert.equal(store.hasNetworkGrant(item.id, '127.0.0.1'), false);
  assert.equal(store.getStageTask(stage.id).status, 'ready');
  assert.equal((await post(admin, '重复')).status, 409);
});
