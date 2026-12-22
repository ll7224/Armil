import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { openDatabase, LATEST_SCHEMA_VERSION } from '../src/task-center/db.ts';
import { TaskStore } from '../src/task-center/store.ts';
import { AdminTokenStore } from '../src/task-center/auth.ts';
import { HostIdentityService } from '../src/task-center/host-identity.ts';
import { IntakeQueueService, matchProjectByHint, matchRoutingRule } from '../src/task-center/intake-queue.ts';
import { OutboundWebhookService, signWebhookPayload } from '../src/task-center/outbound-webhooks.ts';
import { createTaskCenterServer } from '../src/task-center/http.ts';
import { buildOpenApiDocument } from '../src/task-center/api-contract.ts';
import { isDeviceAllowedRoute } from '../src/task-center/device-route-policy.ts';

const execFileAsync = promisify(execFile);
const ENQUEUE_SCRIPT = fileURLToPath(new URL('../scripts/ops/enqueue.ts', import.meta.url));
const TSX_BIN = fileURLToPath(new URL('../node_modules/.bin/tsx', import.meta.url));

function makeProjects(baseDir) {
  return [
    {
      id: 'proj-web',
      name: 'Web Frontend',
      workspaceDir: join(baseDir, 'web-app'),
      repository: { platform: 'github', owner: 'acme', repo: 'web-frontend', defaultBranch: 'main' },
      maxConcurrency: 2,
    },
    {
      id: 'proj-api',
      name: 'Backend API',
      workspaceDir: join(baseDir, 'backend-service'),
      repository: { platform: 'gitlab', owner: 'team', repo: 'backend-api', defaultBranch: 'main' },
      maxConcurrency: 2,
    },
  ];
}

test('SQLite v74 & v75 migrations create intake queue, auth constraints, routing rules, and webhook dedup tables cleanly', t => {
  const dir = mkdtempSync(join(tmpdir(), 'armil-v74-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { db } = openDatabase(join(dir, 'center.db'));
  t.after(() => db.close());
  assert.ok(LATEST_SCHEMA_VERSION >= 75);
  for (const name of [
    'intake_queue_settings',
    'intake_routing_rules',
    'session_intake_queue',
    'session_intake_auth_constraints',
    'outbound_webhooks',
    'outbound_webhook_deliveries',
    'outbound_webhook_dedup',
  ]) {
    const row = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name=?").get(name);
    assert.equal(row?.name, name);
  }
});

test('Project anchoring: projectId, projectMatch (name/dir/repo), routing rules, pending route, and idempotency', t => {
  const dir = mkdtempSync(join(tmpdir(), 'armil-iq-route-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { db } = openDatabase(join(dir, 'center.db'));
  t.after(() => db.close());
  const store = new TaskStore(db);
  const projects = makeProjects(dir);

  assert.equal(matchProjectByHint(projects, 'Web Frontend')?.id, 'proj-web');
  assert.equal(matchProjectByHint(projects, 'backend-service')?.id, 'proj-api');
  assert.equal(matchProjectByHint(projects, 'https://gitlab.example.com/team/backend-api.git')?.id, 'proj-api');

  const queue = new IntakeQueueService({
    db,
    store,
    listProjects: () => projects,
    listAgentIds: () => ['local-claude'],
  });
  queue.updateSettings({ paused: true });

  // Add routing rules (group -> proj-api, keyword -> proj-web)
  const ruleGroup = queue.upsertRoutingRule({
    label: '飞书后端群',
    matchKind: 'channel_group',
    matchValue: 'oc_backend_001',
    projectId: 'proj-api',
    deliveryAction: 'commit_branch',
    priority: 10,
  });
  const ruleKw = queue.upsertRoutingRule({
    label: '前端标签',
    matchKind: 'keyword',
    matchValue: '#frontend',
    projectId: 'proj-web',
    priority: 20,
  });
  assert.equal(matchRoutingRule([ruleGroup, ruleKw], { title: 't', goal: 'g', source: { groupId: 'oc_backend_001' } })?.id, ruleGroup.id);

  // Match via Feishu group rule + idempotency key
  const r1 = queue.enqueue({
    idempotencyKey: 'feishu:om_123',
    title: '修复订单超时',
    goal: '排查并修复订单支付回调超时问题',
    source: { channel: 'feishu', groupId: 'oc_backend_001', externalId: 'om_123' },
  }, 'bridge');
  assert.equal(r1.deduplicated, false);
  assert.equal(r1.item.projectId, 'proj-api');
  assert.equal(r1.item.status, 'queued');
  assert.equal(r1.item.collaboration?.lifecycleMode, 'full_cycle');

  // Duplicate idempotencyKey returns deduplicated=true
  const r1Dup = queue.enqueue({
    idempotencyKey: 'feishu:om_123',
    title: '重复投递',
    goal: '重复内容',
  });
  assert.equal(r1Dup.deduplicated, true);
  assert.equal(r1Dup.item.id, r1.item.id);

  // Match via keyword rule
  const r2 = queue.enqueue({
    title: '优化按钮样式 #frontend',
    goal: '调整暗色对比度',
  });
  assert.equal(r2.item.projectId, 'proj-web');

  // Unrouted fails without allowPendingRoute
  assert.throws(() => queue.enqueue({ title: '未知需求', goal: '没有项目提示' }), /无法自动锚定/);

  // Unrouted with allowPendingRoute enters needs_routing, then routeItem moves it to queued
  const r3 = queue.enqueue({ title: '待路由需求', goal: '稍后指派项目', allowPendingRoute: true });
  assert.equal(r3.item.status, 'needs_routing');
  const routed = queue.routeItem(r3.item.id, { projectId: 'proj-web' });
  assert.equal(routed.status, 'queued');
  assert.equal(routed.projectId, 'proj-web');

  const repo = { channel: 'gitlab', repo: 'https://gitlab.example.com/team/backend-api.git' };
  const fromRepo = { title: '处理 issue', goal: '核对需求', source: repo };
  assert.equal(queue.enqueue(fromRepo).item.projectId, 'proj-api', '无规则时支持仓库自动匹配');
  queue.upsertRoutingRule({ label: '仓库强审', matchKind: 'repo', matchValue: 'team/backend-api',
    projectId: 'proj-web', agentId: 'local-claude', planApprovalPolicy: 'always_ask', deliveryAction: 'ready_for_review' });
  const byRule = queue.enqueue(fromRepo).item;
  assert.equal(byRule.projectId, 'proj-web');
  assert.equal(byRule.collaboration.planApprovalPolicy, 'always_ask');
  assert.equal(byRule.collaboration.deliveryAction, 'ready_for_review');
  assert.equal(queue.enqueue({ ...fromRepo, projectId: 'proj-api' }).item.projectId, 'proj-api');
  assert.equal(queue.enqueue({ ...fromRepo, projectMatch: 'Backend API' }).item.projectId, 'proj-api');
});

test('Concurrency slots, awaiting_human slot release, full-cycle session sync, and autoKeepAwake lifecycle', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'armil-iq-conc-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { db } = openDatabase(join(dir, 'center.db'));
  t.after(() => db.close());
  const store = new TaskStore(db);
  const projects = makeProjects(dir);
  let nudges = 0;
  let keepAwakeEnabled = false;
  const keepAwake = {
    status: () => ({ enabled: keepAwakeEnabled }),
    setEnabled: next => { keepAwakeEnabled = next; },
  };
  const emitted = [];
  const webhooks = {
    dispatch: async evt => { emitted.push(evt); return []; },
  };

  const queue = new IntakeQueueService({
    db,
    store,
    listProjects: () => projects,
    listAgentIds: () => ['local-claude'],
    nudgeScheduler: () => { nudges += 1; },
    stopWorkItem: id => store.archiveSessionWorkItem(id, true, 'test'),
    webhooks,
    keepAwake,
  });
  queue.updateSettings({ maxConcurrentSessions: 1, maxConcurrentPerProject: 1, autoKeepAwake: true });

  // Task A dispatches immediately (creates real Cockpit session workItem + activates keepAwake)
  const a = queue.enqueue({ projectId: 'proj-web', title: '高风险需求 A', goal: '改数据库迁移', priority: 'high' });
  assert.equal(a.dispatched, true);
  assert.equal(a.item.status, 'running');
  assert.ok(a.item.workItemId);
  assert.equal(store.getWorkItem(a.item.workItemId)?.template, 'session');
  assert.equal(store.getWorkItem(a.item.workItemId)?.workspaceMode, 'worktree');
  assert.equal(keepAwakeEnabled, true);
  assert.equal(nudges, 1);

  // Task B stays queued because global concurrency = 1
  const b = queue.enqueue({ projectId: 'proj-api', title: '常规需求 B', goal: '加单测', priority: 'normal' });
  assert.equal(b.dispatched, false);
  assert.equal(b.item.status, 'queued');

  // Task A hits Phase 1 Risk Gate (awaiting_plan_approval) -> status=awaiting_human, emits session.needs_human,
  // AND frees the active execution slot so Task B immediately dispatches!
  const wiA = store.getWorkItem(a.item.workItemId);
  const pendingPlan = {
    workItem: wiA,
    stageId: a.item.stageId,
    stageStatus: 'claimed',
    sessionState: 'waiting',
    lifecycle: {
      chainId: 'ch_a',
      phase: 'awaiting_plan_approval',
      plan: {
        version: 1, goalSummary: '迁移表结构', subtasks: [], affectedAreas: [], riskLevel: 'high',
        riskFactors: [], triggeredHighRisks: ['db_migration'], openQuestions: [], approvalStatus: 'pending_user',
        escalationReasons: ['命中高风险范围：数据库迁移/结构变更'], submittedAt: '2026-12-21T00:00:00Z', updatedAt: '2026-12-21T00:00:00Z',
      },
      updatedAt: '2026-12-21T00:00:00Z',
    },
  };
  queue.syncSessionState(pendingPlan);
  assert.equal(queue.getItem(a.item.id)?.status, 'awaiting_human');
  assert.equal(queue.getItem(b.item.id)?.status, 'running');
  queue.syncSessionState({ ...pendingPlan, lifecycle: { ...pendingPlan.lifecycle, chainId: 'ch_a2' } });
  const approvals = emitted.filter(e => e.eventType === 'session.needs_human' && e.data.queueItemId === a.item.id);
  assert.deepEqual(approvals.map(e => [e.data.chainId, e.data.planVersion]), [['ch_a', 1], ['ch_a2', 1]]);
  assert.notEqual(approvals[0].eventKey, approvals[1].eventKey);
  assert.ok(emitted.some(e => e.eventType === 'queue.dispatched' && e.data.queueItemId === b.item.id));

  // Task B delivers -> completed + emits session.delivered
  const wiB = store.getWorkItem(queue.getItem(b.item.id).workItemId);
  queue.syncSessionState({
    workItem: wiB,
    stageId: queue.getItem(b.item.id).stageId,
    stageStatus: 'claimed',
    sessionState: 'review',
    lifecycle: {
      chainId: 'ch_b',
      phase: 'delivered',
      deliveryReport: {
        summary: '单测全部补齐通过',
        testCommands: [{ command: 'pnpm test', passed: true }],
        reviewDelegationIds: [],
        branchName: 'armil/add-tests',
        commitSha: '1234abc',
        readyForAccept: true,
        deliveredAt: '2026-12-21T01:00:00Z',
      },
      updatedAt: '2026-12-21T01:00:00Z',
    },
  });
  assert.equal(queue.getItem(b.item.id)?.status, 'completed');
  assert.equal(queue.getItem(b.item.id)?.deliveryReport?.branchName, 'armil/add-tests');
  assert.ok(emitted.some(e => e.eventType === 'session.delivered' && e.data.queueItemId === b.item.id));

  // Auto keep-awake turns back off when no running/queued items remain
  assert.equal(keepAwakeEnabled, false);

  // Cancel & retry flow
  await queue.cancelItem(a.item.id, '不再需要');
  assert.equal(queue.getItem(a.item.id)?.status, 'cancelled');
  const retried = queue.retryItem(a.item.id);
  assert.equal(retried.status, 'running');
  const retryPlan = { ...pendingPlan, workItem: store.getWorkItem(retried.workItemId), stageId: retried.stageId };
  queue.syncSessionState(retryPlan);
  queue.syncSessionState(retryPlan);
  const retryEvents = emitted.filter(e => e.eventType === 'session.needs_human' && e.data.workItemId === retried.workItemId);
  assert.equal(retryEvents.length, 2);
  assert.equal(retryEvents[0].eventKey, retryEvents[1].eventKey);
  assert.notEqual(retryEvents[0].eventKey, approvals[0].eventKey, '重试复用同一队列项、链与版本也应重新通知');

  // 归档事件先到，用户已重试。延迟完成的取消不能覆盖新会话。
  await assert.rejects(queue.cancelItem(retried.id, '旧请求', id => {
    store.archiveSessionWorkItem(id, true, 'test');
    queue.handleWorkItemClosed(id, 'archived');
    queue.retryItem(retried.id);
  }), /队列任务已变化/);
  const replacement = queue.getItem(retried.id);
  assert.equal(replacement.status, 'running');
  assert.notEqual(replacement.workItemId, retried.workItemId);
  assert.equal(store.getStageTask(replacement.stageId).status, 'ready');
});

test('idle waiting releases slots; manual input respects project capacity and rolls back failed sends', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'armil-iq-wait-'));
  const { db } = openDatabase(join(dir, 'center.db'));
  t.after(() => { db.close(); rmSync(dir, { recursive: true, force: true }); });
  const store = new TaskStore(db);
  const events = [];
  const queue = new IntakeQueueService({
    db, store, listProjects: () => makeProjects(dir), listAgentIds: () => ['local-claude'],
    webhooks: { dispatch: async event => events.push(event) },
  });
  queue.updateSettings({ maxConcurrentSessions: 2, maxConcurrentPerProject: 1 });
  const a = queue.enqueue({ projectId: 'proj-web', title: 'A', goal: 'A' }).item;
  const b = queue.enqueue({ projectId: 'proj-web', title: 'B', goal: 'B' }).item;
  const waiting = item => ({
    workItem: store.getWorkItem(item.workItemId), stageId: item.stageId,
    stageStatus: 'claimed', sessionState: 'waiting', roundNumber: 1,
  });
  for (const extra of [{ waitingForDelegations: true }, { activeGoal: true }, { stageStatus: 'ready' }]) {
    assert.equal(queue.syncSessionState({ ...waiting(a), ...extra }).status, 'running');
  }
  assert.equal(queue.syncSessionState(waiting(a)).status, 'awaiting_human');
  const activeB = queue.getItem(b.id);
  assert.equal(activeB.status, 'running');
  assert.ok(events.some(e => e.data.workItemId === a.workItemId && e.data.reason === 'waiting'));
  let sent = 0;
  const send = () => queue.withExecutionSlot(a.workItemId, async () => ++sent);
  await assert.rejects(send(), { status: 409, code: 'INTAKE_CAPACITY_BUSY' });
  assert.equal(sent, 0);
  assert.equal(queue.getItem(a.id).status, 'awaiting_human');
  queue.syncSessionState({ ...waiting(activeB), hibernated: true, stageStatus: 'needs_attention' });
  assert.equal(queue.counts().running, 0);
  await assert.rejects(queue.withExecutionSlot(a.workItemId, async () => {
    assert.equal(queue.counts().running, 1);
    throw new Error('发送失败');
  }), /发送失败/);
  assert.equal(queue.counts().running, 0);
  assert.equal(await send(), 1);
  assert.equal(queue.getItem(a.id).status, 'running');
  assert.equal(events.filter(e => e.eventType === 'queue.dispatched').length, 2);
  assert.equal(store.listWorkItems({ projectId: 'proj-web' }).length, 2);
});

test('OutboundWebhookService enforces SSRF guard, signs HMAC-SHA256, retries on 500, dedups delivered eventKey, and masks secret', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'armil-wh-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { db } = openDatabase(join(dir, 'center.db'));
  t.after(() => db.close());

  // Default service blocks loopback & http URLs (SSRF)
  const strictWh = new OutboundWebhookService({ db, allowLoopbackHttp: false });
  assert.throws(() => strictWh.create({ label: 'bad', url: 'http://127.0.0.1:9999/cb' }), /https/i);
  assert.throws(() => strictWh.create({ label: 'bad2', url: 'https://192.168.1.5/cb' }), /私网|内网/);

  // Real local receiver that fails once with 500 then succeeds with 200
  const received = [];
  let hits = 0;
  const receiver = createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const raw = Buffer.concat(chunks).toString('utf8');
    hits += 1;
    received.push({ headers: req.headers, raw });
    if (hits === 1) {
      res.writeHead(500).end('transient error');
      return;
    }
    res.writeHead(200).end('ok');
  });
  await new Promise(resolve => receiver.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => receiver.close(resolve)));
  const port = receiver.address().port;

  const wh = new OutboundWebhookService({
    db,
    allowLoopbackHttp: true,
    retryDelaysMs: [0, 10, 10],
  });
  const created = wh.create({
    label: '本地测试桥接',
    url: `http://127.0.0.1:${port}/callback`,
    secret: 'super-secret-key-9988',
    events: ['session.delivered'],
  });
  assert.equal(created.hasSecret, true);
  assert.equal(created.secretPreview, '••••9988');
  assert.equal('secret' in created, false);

  const res1 = await wh.dispatch({
    eventType: 'session.delivered',
    eventKey: 'delivered:iq_1',
    data: { queueItemId: 'iq_1', summary: 'done' },
  });
  assert.equal(res1.length, 1);
  assert.equal(res1[0].status, 'delivered');
  assert.equal(res1[0].attempts, 2);
  assert.equal(hits, 2);

  // Verify HMAC-SHA256 signature on received request
  const lastReq = received.at(-1);
  assert.equal(lastReq.headers['x-armil-event'], 'session.delivered');
  assert.equal(lastReq.headers['x-armil-signature'], signWebhookPayload('super-secret-key-9988', lastReq.raw));

  // Duplicate eventKey is idempotently skipped
  const resDup = await wh.dispatch({
    eventType: 'session.delivered',
    eventKey: 'delivered:iq_1',
    data: { queueItemId: 'iq_1', summary: 'done' },
  });
  assert.equal(resDup.length, 0);
  assert.equal(hits, 2);
  assert.equal(wh.listDeliveries(10).length, 1);
});

test('HTTP /api/v1/intake/* + RBAC (admin vs mobile vs remote_desktop) + CLI pnpm center:enqueue end-to-end', async t => {
  assert.equal(isDeviceAllowedRoute('POST', '/api/v1/intake/queue', 'mobile_cockpit'), true);
  assert.equal(isDeviceAllowedRoute('POST', '/api/v1/intake/webhooks', 'mobile_cockpit'), false);
  assert.equal(isDeviceAllowedRoute('POST', '/api/v1/intake/webhooks', 'remote_desktop'), false);
  assert.equal(isDeviceAllowedRoute('PUT', '/api/v1/intake/routes', 'mobile_cockpit'), false);

  const doc = buildOpenApiDocument('1.0.3');
  assert.ok(doc.paths['/api/v1/intake/queue']?.post);
  assert.ok(doc.paths['/api/v1/intake/webhooks']?.post);

  const dir = mkdtempSync(join(tmpdir(), 'armil-iq-http-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { db } = openDatabase(join(dir, 'center.db'));
  t.after(() => db.close());
  const store = new TaskStore(db);
  const tokens = new AdminTokenStore(db);
  const adminToken = tokens.issue();
  const mobPair = tokens.createPairingChallenge({ scope: 'mobile_cockpit' });
  const mobToken = tokens.redeemPairingChallenge({ code: mobPair.code, deviceName: 'iPhone', platform: 'ios', scope: 'mobile_cockpit' }).token;
  const projects = makeProjects(dir);

  const server = createTaskCenterServer({
    store,
    tokens,
    projects,
    cockpit: {
      projectId: 'proj-web',
      projectIds: ['proj-web', 'proj-api'],
      agents: [{ id: 'local-claude', role: 'Claude', engine: 'claude-code', projectIds: ['proj-web', 'proj-api'] }],
      executor: {
        session: () => ({ stageId: 'st', attempt: 1, state: 'waiting', rounds: [], pendingInputs: [], permissionMode: 'auto', canAccept: false, approvals: [] }),
        sessionSnapshotForRuntime: () => ({ stageId: 'st', attempt: 1, state: 'waiting', rounds: [], pendingInputs: [], permissionMode: 'auto', canAccept: false, approvals: [] }),
        workspaceContextForWorkItem: () => ({ worktree: dir }),
        hasLiveCollaborationEnv: () => ({ live: false, hasEnv: true, idle: true }),
        notifySessionChange: () => {},
        subscribeSession: () => () => {},
      },
    },
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  // Health capabilities
  const health = await (await fetch(`${baseUrl}/api/v1/health`)).json();
  assert.equal(health.capabilities.intakeQueue, true);
  assert.equal(health.capabilities.outboundWebhooks, true);

  // Mobile cannot mutate webhooks (403 DESKTOP_ONLY) or routing rules
  const mobWh = await fetch(`${baseUrl}/api/v1/intake/webhooks`, {
    method: 'POST',
    headers: { authorization: `Bearer ${mobToken}`, 'content-type': 'application/json' },
    body: JSON.stringify({ label: 'evil', url: 'https://example.com/hook' }),
  });
  assert.equal(mobWh.status, 403);

  // Admin creates routing rule
  const putRule = await fetch(`${baseUrl}/api/v1/intake/routes`, {
    method: 'PUT',
    headers: { authorization: `Bearer ${adminToken}`, 'content-type': 'application/json' },
    body: JSON.stringify({ label: '飞书前端群', matchKind: 'channel_group', matchValue: 'oc_web', projectId: 'proj-web' }),
  });
  assert.equal(putRule.status, 200);

  // Mobile can enqueue & list queue
  const mobEnq = await fetch(`${baseUrl}/api/v1/intake/queue`, {
    method: 'POST',
    headers: { authorization: `Bearer ${mobToken}`, 'content-type': 'application/json', 'x-idempotency-key': 'mob-1' },
    body: JSON.stringify({ title: '手机远程派单', goal: '修复登录页布局', source: { channel: 'feishu', groupId: 'oc_web' } }),
  });
  assert.equal(mobEnq.status, 201);
  const mobBody = await mobEnq.json();
  assert.equal(mobBody.item.projectId, 'proj-web');
  assert.equal(mobBody.item.status, 'running');

  // CLI scripts/ops/enqueue.ts end-to-end
  const { stdout } = await execFileAsync(TSX_BIN, [
    ENQUEUE_SCRIPT,
    '--url', baseUrl,
    '--project', 'Backend API',
    '--title', 'CLI 夜间重构任务',
    '--goal', '优化 SQLite 索引并补单测',
    '--idempotency-key', 'cli-job-1',
  ], {
    env: { ...process.env, ARMIL_ADMIN_TOKEN: adminToken },
    encoding: 'utf8',
  });
  const cliResult = JSON.parse(stdout);
  assert.equal(cliResult.item.projectId, 'proj-api');
  assert.equal(cliResult.deduplicated, false);

  const { stdout: statusOut } = await execFileAsync(TSX_BIN, [
    ENQUEUE_SCRIPT,
    '--url', baseUrl,
    '--status',
  ], {
    env: { ...process.env, ARMIL_ADMIN_TOKEN: adminToken },
    encoding: 'utf8',
  });
  const statusJson = JSON.parse(statusOut);
  assert.equal(statusJson.items.length, 2);
});

test('P0-01/P1-02/P1-03/P1-04/P1-07/P1-08: re-entrancy guard, startup reconcile, inherited strategy, review stall, unique approval keys, and fail-closed cancel', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'armil-iq-hardening-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { db } = openDatabase(join(dir, 'center.db'));
  t.after(() => db.close());
  const store = new TaskStore(db);
  const projects = makeProjects(dir);
  const emitted = [];
  const webhooks = { dispatch: async evt => { emitted.push(evt); return []; } };
  let failStop = false;

  // P1-03: configure project collaboration default with verify + reviewer
  store.saveCollaborationDefault({
    version: 3,
    enabled: true,
    processEnabled: true,
    strategy: 'verify',
    strategyScope: 'session',
    reviewers: [{ agentId: 'local-codex', focus: '安全复核' }],
  }, { scope: 'project', projectId: 'proj-web', actor: 'admin' });

  const queue = new IntakeQueueService({
    db,
    store,
    listProjects: () => projects,
    listAgentIds: () => ['local-claude'],
    webhooks,
    stopWorkItem: async id => {
      if (failStop) throw new Error('session busy');
      store.archiveSessionWorkItem(id, true, 'test');
    },
  });
  queue.updateSettings({ maxConcurrentSessions: 2, maxConcurrentPerProject: 2 });

  // Enqueue A -> inherits strategy: 'verify' & reviewers (NOT overwritten with 'auto')
  const a = queue.enqueue({ projectId: 'proj-web', title: '任务 A', goal: 'A' });
  assert.equal(a.dispatched, true);
  const wiA = store.getWorkItem(a.item.workItemId);
  assert.equal(wiA.collaboration?.strategy, 'verify');
  assert.equal(wiA.collaboration?.reviewers?.[0]?.agentId, 'local-codex');

  // Move A to awaiting_human via first tool approval
  queue.syncSessionState({
    workItem: wiA,
    stageId: a.item.stageId,
    stageStatus: 'claimed',
    sessionState: 'waiting',
    hasPendingApproval: true,
    pendingApprovalId: 'app_001',
    roundNumber: 1,
  });
  assert.equal(queue.getItem(a.item.id)?.status, 'awaiting_human');

  // P0-01: register a synchronous store.onEvents listener that re-syncs A (which is awaiting_human)
  // while B is being dispatched; MUST NOT recurse or create duplicate work items!
  const unsub = store.onEvents(() => {
    const curA = queue.getItem(a.item.id);
    if (curA?.status === 'awaiting_human') {
      queue.syncSessionState({
        workItem: wiA,
        stageId: curA.stageId,
        stageStatus: 'claimed',
        sessionState: 'waiting',
        hasPendingApproval: true,
        pendingApprovalId: 'app_001',
        roundNumber: 1,
      });
    }
  });
  t.after(unsub);

  const b = queue.enqueue({ projectId: 'proj-web', title: '任务 B', goal: 'B', lifecycleMode: 'standard' });
  assert.equal(b.dispatched, true);
  const webSessions = store.listWorkItems({ projectId: 'proj-web' });
  assert.equal(webSessions.length, 2);

  // P1-07: second tool approval on A generates a DISTINCT eventKey
  queue.syncSessionState({
    workItem: wiA,
    stageId: a.item.stageId,
    stageStatus: 'claimed',
    sessionState: 'waiting',
    hasPendingApproval: true,
    pendingApprovalId: 'app_002',
    roundNumber: 2,
  });
  const needHumanKeys = emitted.filter(e => e.eventType === 'session.needs_human' && e.data.queueItemId === a.item.id).map(e => e.eventKey);
  assert.ok(needHumanKeys.includes(`needs_human:${a.item.id}:${wiA.id}:approval:app_001`));
  assert.ok(needHumanKeys.includes(`needs_human:${a.item.id}:${wiA.id}:approval:app_002`));

  // P1-04: standard mode with deliveryGap does NOT falsely complete; transitions to awaiting_human
  const wiB = store.getWorkItem(b.item.workItemId);
  queue.syncSessionState({
    workItem: wiB,
    stageId: b.item.stageId,
    stageStatus: 'claimed',
    sessionState: 'review',
    deliveryGap: '缺少当前版本的独立复核 1/1',
    roundNumber: 1,
  });
  assert.equal(queue.getItem(b.item.id)?.status, 'awaiting_human');

  // P1-04: full_cycle stopped in review without deliver also transitions to awaiting_human (does not leak running slot)
  const c = queue.enqueue({ projectId: 'proj-api', title: '任务 C', goal: 'C', lifecycleMode: 'full_cycle' });
  assert.equal(c.item.status, 'running');
  const wiC = store.getWorkItem(c.item.workItemId);
  queue.syncSessionState({
    workItem: wiC,
    stageId: c.item.stageId,
    stageStatus: 'claimed',
    sessionState: 'review',
    roundNumber: 1,
  });
  assert.equal(queue.getItem(c.item.id)?.status, 'awaiting_human');

  // P1-08: cancelItem MUST NOT mark cancelled when stopWorkItem fails
  queue.syncSessionState({ workItem: wiC, stageId: c.item.stageId, stageStatus: 'claimed', sessionState: 'running' });
  assert.equal(queue.getItem(c.item.id)?.status, 'running');
  failStop = true;
  await assert.rejects(() => queue.cancelItem(c.item.id, '取消测试'), /停止关联会话失败/);
  assert.equal(queue.getItem(c.item.id)?.status, 'running');
  failStop = false;
  await assert.rejects(queue.cancelItem(c.item.id, '无效停止', () => {}), /尚未停止并归档/);
  assert.equal(queue.getItem(c.item.id).status, 'running');

  // P0-3c: retryItem with conflicting active idempotencyKey throws 409 instead of 500
  const d1 = queue.enqueue({ projectId: 'proj-api', idempotencyKey: 'dup-key', title: 'D1', goal: 'D1' });
  await queue.cancelItem(d1.item.id);
  const d2 = queue.enqueue({ projectId: 'proj-api', idempotencyKey: 'dup-key', title: 'D2', goal: 'D2' });
  assert.equal(d2.deduplicated, false);
  assert.throws(() => queue.retryItem(d1.item.id), /同幂等键/);

  // P1-02: reconcileActiveItems closes deleted/archived sessions and dispatches waiting queued items
  queue.updateSettings({ maxConcurrentSessions: 1, maxConcurrentPerProject: 1 });
  const waitingItem = queue.enqueue({ projectId: 'proj-api', title: '重启后待出队', goal: 'queued' });
  assert.equal(waitingItem.item.status, 'queued');
  queue.reconcileActiveItems(item => (item.id === c.item.id || item.id === d2.item.id ? 'deleted' : undefined));
  assert.equal(queue.getItem(c.item.id)?.status, 'cancelled');
  assert.equal(queue.getItem(waitingItem.item.id)?.status, 'running');
});

test('P0-02: mobile_cockpit enqueue enforces remotePermissionCap both explicitly (403) and implicitly (capped WorkItem)', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'armil-iq-cap-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { db } = openDatabase(join(dir, 'center.db'));
  t.after(() => db.close());
  const store = new TaskStore(db);
  const tokens = new AdminTokenStore(db);
  const hostIdentity = new HostIdentityService({ db });
  hostIdentity.ensure();
  hostIdentity.updateRemotePolicy({ permissionModeCap: 'auto' });
  const mobPair = tokens.createPairingChallenge({ scope: 'mobile_cockpit' });
  const mobToken = tokens.redeemPairingChallenge({ code: mobPair.code, deviceName: 'iPhone', platform: 'ios', scope: 'mobile_cockpit' }).token;
  const projects = makeProjects(dir);

  const server = createTaskCenterServer({
    store,
    tokens,
    projects,
    mobile: { hostIdentity },
    cockpit: {
      projectId: 'proj-web',
      projectIds: ['proj-web'],
      // Agent default is high-privilege bypassPermissions while host remotePermissionCap is locked to 'auto'
      agents: [{ id: 'local-claude', role: 'Claude', engine: 'claude-code', permissionMode: 'bypassPermissions', projectIds: ['proj-web'] }],
      executor: {
        session: () => ({ stageId: 'st', attempt: 1, state: 'waiting', rounds: [], pendingInputs: [], permissionMode: 'auto', canAccept: false, approvals: [] }),
        sessionSnapshotForRuntime: () => ({ stageId: 'st', attempt: 1, state: 'waiting', rounds: [], pendingInputs: [], permissionMode: 'auto', canAccept: false, approvals: [] }),
        workspaceContextForWorkItem: () => ({ worktree: dir }),
        hasLiveCollaborationEnv: () => ({ live: false, hasEnv: true, idle: true }),
        notifySessionChange: () => {},
        subscribeSession: () => () => {},
      },
    },
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  // Explicit bypassPermissions from mobile -> 403 DESKTOP_ONLY
  const badRes = await fetch(`${baseUrl}/api/v1/intake/queue`, {
    method: 'POST',
    headers: { authorization: `Bearer ${mobToken}`, 'content-type': 'application/json' },
    body: JSON.stringify({ projectId: 'proj-web', title: '越权入队', goal: 'g', permissionMode: 'bypassPermissions' }),
  });
  assert.equal(badRes.status, 403);

  // Implicit permissionMode from mobile -> capped down to 'auto' on dispatched WorkItem (NOT bypassPermissions)
  const okRes = await fetch(`${baseUrl}/api/v1/intake/queue`, {
    method: 'POST',
    headers: { authorization: `Bearer ${mobToken}`, 'content-type': 'application/json' },
    body: JSON.stringify({ projectId: 'proj-web', title: '受控入队', goal: 'g' }),
  });
  assert.equal(okRes.status, 201);
  const okBody = await okRes.json();
  const createdWi = store.getWorkItem(okBody.item.workItemId);
  assert.equal(createdWi?.permissionMode, 'auto');

  // P2-6: mobile_cockpit cannot force workspaceMode='local' or relax high-risk queue defaults (403 DESKTOP_ONLY)
  const mobLocalEnq = await fetch(`${baseUrl}/api/v1/intake/queue`, {
    method: 'POST',
    headers: { authorization: `Bearer ${mobToken}`, 'content-type': 'application/json' },
    body: JSON.stringify({ projectId: 'proj-web', title: '本地模式入队', goal: 'g', workspaceMode: 'local' }),
  });
  assert.equal(mobLocalEnq.status, 403);

  const mobLocalDefault = await fetch(`${baseUrl}/api/v1/intake/settings`, {
    method: 'PATCH',
    headers: { authorization: `Bearer ${mobToken}`, 'content-type': 'application/json' },
    body: JSON.stringify({ defaultWorkspaceMode: 'local' }),
  });
  assert.equal(mobLocalDefault.status, 403);

  // Mobile CAN tighten to always_ask & toggle pause, then CANNOT relax back to auto_unless_high_risk
  const mobTighten = await fetch(`${baseUrl}/api/v1/intake/settings`, {
    method: 'PATCH',
    headers: { authorization: `Bearer ${mobToken}`, 'content-type': 'application/json' },
    body: JSON.stringify({ paused: true, defaultPlanApprovalPolicy: 'always_ask', defaultDeliveryAction: 'ready_for_review' }),
  });
  assert.equal(mobTighten.status, 200);

  const mobRelax = await fetch(`${baseUrl}/api/v1/intake/settings`, {
    method: 'PATCH',
    headers: { authorization: `Bearer ${mobToken}`, 'content-type': 'application/json' },
    body: JSON.stringify({ defaultPlanApprovalPolicy: 'auto_unless_high_risk' }),
  });
  assert.equal(mobRelax.status, 403);

  const mobAutoCommit = await fetch(`${baseUrl}/api/v1/intake/settings`, {
    method: 'PATCH',
    headers: { authorization: `Bearer ${mobToken}`, 'content-type': 'application/json' },
    body: JSON.stringify({ defaultDeliveryAction: 'commit_branch' }),
  });
  assert.equal(mobAutoCommit.status, 403);
});

test('mobile queue policy follows effective defaults, route and retry authorization through dispatch', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'armil-iq-mobile-'));
  const { db } = openDatabase(join(dir, 'center.db'));
  const store = new TaskStore(db);
  const tokens = new AdminTokenStore(db);
  const admin = tokens.issue();
  const device = scope => tokens.redeemPairingChallenge({
    code: tokens.createPairingChallenge({ scope }).code, scope, deviceName: 'test',
    platform: scope === 'mobile_cockpit' ? 'ios' : 'macos',
  }).token;
  const mobile = device('mobile_cockpit');
  const remote = device('remote_desktop');
  const hostIdentity = new HostIdentityService({ db });
  hostIdentity.ensure();
  hostIdentity.updateRemotePolicy({ permissionModeCap: 'auto' });
  const projects = makeProjects(dir);
  const server = createTaskCenterServer({
    store, tokens, projects, mobile: { hostIdentity },
    cockpit: {
      projectId: 'proj-web', projectIds: projects.map(p => p.id), dataDir: dir,
      agents: [{ id: 'local-claude', role: 'Claude', engine: 'claude-code', permissionMode: 'bypassPermissions' }],
      executor: { setDelegationHooks() {}, notifySessionChange() {}, workspaceContextForWorkItem: () => undefined },
    },
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    await new Promise(resolve => server.close(resolve));
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const call = async (token, path, body, status = 200, method = 'POST') => {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api/v1/${path}`, {
      method, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    const result = await response.json();
    assert.equal(response.status, status, `${path}: ${result.error ?? response.status}`);
    return result;
  };
  const settings = (token, body, status) => call(token, 'intake/settings', body, status, 'PATCH');
  const enqueue = async (token, body, status = 201) => (await call(token, 'intake/queue', {
    projectId: 'proj-web', title: 'test', goal: 'g', ...body,
  }, status)).item;
  const action = (token, item, op, body, status) => call(token, `intake/queue/${item.id}/${op}`, body, status);
  await settings(admin, { defaultWorkspaceMode: 'local', defaultPlanApprovalPolicy: 'always_ask',
    defaultDeliveryAction: 'ready_for_review', maxConcurrentSessions: 6, maxConcurrentPerProject: 4, autoKeepAwake: false });
  await settings(mobile, { defaultLifecycleMode: 'standard' }, 403);
  for (const change of [{ lifecycleMode: 'standard' }, { planApprovalPolicy: 'auto_unless_high_risk' },
    { deliveryAction: 'commit_branch' }, { workspaceMode: 'local' }]) {
    await enqueue(mobile, change, 403);
  }
  const first = await enqueue(mobile, {});
  const wi = store.getWorkItem(first.workItemId);
  assert.equal(wi.workspaceMode, 'worktree');
  assert.equal(wi.collaboration.planApprovalPolicy, 'always_ask');
  assert.equal(wi.collaboration.deliveryAction, 'ready_for_review');
  for (const change of [{ lifecycleMode: 'standard' }, { lifecycleScope: 'turn' }, { planChallengeRequired: false },
    { allowPlanWriteDelegation: true }, { highRiskTriggers: [] }, { deliveryAction: 'commit_branch' },
    { planApprovalPolicy: 'auto_unless_high_risk' }]) {
    await call(mobile, `stages/${first.stageId}/collaboration`, {
      version: 3, revision: wi.collaboration.revision, ...change,
    }, 403, 'PATCH');
  }
  assert.equal(store.getWorkItem(first.workItemId).collaboration.revision, wi.collaboration.revision);
  await call(mobile, `stages/${first.stageId}/collaboration`, {
    version: 3, revision: wi.collaboration.revision, planChallengeRequired: true,
  }, 200, 'PATCH');
  await settings(admin, { paused: true, defaultWorkspaceMode: 'worktree' });
  await call(admin, 'intake/routes', { label: 'rule', matchKind: 'channel_group', matchValue: 'mobile',
    projectId: 'proj-web', workspaceMode: 'local' }, 200, 'PUT');
  const ruled = await enqueue(mobile, { projectId: undefined, source: { groupId: 'mobile' } });
  assert.equal(ruled.workspaceMode, 'worktree');
  const privileged = await enqueue(admin, { permissionMode: 'bypassPermissions' });
  const route = { projectId: 'proj-api' };
  for (const token of [mobile, remote]) await action(token, privileged, 'route', route, 403);
  await action(admin, privileged, 'cancel', {});
  for (const token of [mobile, remote]) await action(token, privileged, 'retry', {}, 403);
  const reassigned = await enqueue(admin, {});
  await action(mobile, reassigned, 'route', route);
  await action(admin, reassigned, 'route', route);
  const retry = await enqueue(admin, {});
  await action(admin, retry, 'cancel', {});
  await action(remote, retry, 'retry', {});
  const local = await enqueue(admin, { workspaceMode: 'local' });
  await action(mobile, local, 'route', route, 403);
  await action(admin, local, 'cancel', {});
  await action(mobile, local, 'retry', {}, 403);
  hostIdentity.updateRemotePolicy({ permissionModeCap: 'default' });
  await settings(admin, { paused: false });
  const { items } = await call(admin, 'intake/queue', undefined, 200, 'GET');
  const after = task => items.find(i => i.id === task.id);
  assert.equal(after(privileged).status, 'cancelled');
  assert.equal(after(privileged).projectId, 'proj-web');
  assert.equal(after(reassigned).projectId, 'proj-api');
  for (const task of [reassigned, retry, ruled]) {
    assert.equal(store.getWorkItem(after(task).workItemId).permissionMode, 'default');
  }
});

test('P2-5: CLI scripts/ops/enqueue.ts handles non-JSON gateway HTML errors cleanly', async t => {
  const htmlSrv = createServer((_req, res) => {
    res.writeHead(502, { 'content-type': 'text/html' }).end('<html><body>502 Bad Gateway</body></html>');
  });
  await new Promise(resolve => htmlSrv.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => htmlSrv.close(resolve)));
  const url = `http://127.0.0.1:${htmlSrv.address().port}`;

  await assert.rejects(
    execFileAsync(TSX_BIN, [ENQUEUE_SCRIPT, '--url', url, '--status'], {
      env: { ...process.env, ARMIL_ADMIN_TOKEN: 'dummy-token' },
      encoding: 'utf8',
    }),
    err => /非 JSON 响应（HTTP 502）/.test(String(err.stderr || err.message)),
  );
});

test('P1-01 & P1-07: OutboundWebhookService blocks DNS rebinding to private IP and prevents concurrent/post-prune duplicate delivery', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'armil-wh-ssrf-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { db } = openDatabase(join(dir, 'center.db'));
  t.after(() => db.close());

  let fetchCalled = 0;
  const rebindWh = new OutboundWebhookService({
    db,
    allowLoopbackHttp: false,
    retryDelaysMs: [0, 10, 10],
    resolveHost: async () => [{ address: '10.0.0.8', family: 4 }],
    fetchImpl: async () => {
      fetchCalled += 1;
      return new Response('ok', { status: 200 });
    },
  });
  rebindWh.create({ label: 'rebind', url: 'https://evil-rebind.example.com/hook', events: ['session.delivered'] });
  const blocked = await rebindWh.dispatch({
    eventType: 'session.delivered',
    eventKey: 'rebind:1',
    data: { summary: 'x' },
  });
  assert.equal(blocked.length, 1);
  assert.equal(blocked[0].status, 'failed');
  assert.equal(blocked[0].attempts, 1);
  assert.equal(fetchCalled, 0);

  // Concurrent dispatch dedup + survives clearing delivery audit table
  let sendCount = 0;
  const dedupWh = new OutboundWebhookService({
    db,
    allowLoopbackHttp: false,
    retryDelaysMs: [0],
    resolveHost: async () => [{ address: '93.184.216.34', family: 4 }],
    fetchImpl: async () => {
      sendCount += 1;
      await new Promise(r => setTimeout(r, 20));
      return new Response('ok', { status: 200 });
    },
  });
  dedupWh.delete(rebindWh.list()[0].id);
  dedupWh.create({ label: 'pub', url: 'https://hooks.example.com/cb', events: ['session.delivered'] });
  const [rA, rB] = await Promise.all([
    dedupWh.dispatch({ eventType: 'session.delivered', eventKey: 'conc:1', data: { ok: true } }),
    dedupWh.dispatch({ eventType: 'session.delivered', eventKey: 'conc:1', data: { ok: true } }),
  ]);
  assert.equal(sendCount, 1);
  assert.equal(rA.length + rB.length, 1);

  // Even after delivery display history is pruned, outbound_webhook_dedup still prevents duplicate send
  db.exec('DELETE FROM outbound_webhook_deliveries');
  const rC = await dedupWh.dispatch({ eventType: 'session.delivered', eventKey: 'conc:1', data: { ok: true } });
  assert.equal(rC.length, 0);
  assert.equal(sendCount, 1);
});
