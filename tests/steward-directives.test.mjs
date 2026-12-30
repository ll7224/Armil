import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import { canonicalizeDirectory } from '../src/task-center/project-registry.ts';
import { IntakeQueueService } from '../src/task-center/intake-queue.ts';
import { OutboundWebhookService } from '../src/task-center/outbound-webhooks.ts';
import { StewardDirectiveService, checkActiveDirectiveBlock } from '../src/task-center/steward/directives.ts';
import { StewardDispatchService } from '../src/task-center/steward/dispatch.ts';
import { StewardPreferences } from '../src/task-center/steward/settings.ts';
import { stewardFixture } from './helpers/steward.mjs';
import { AttemptInbox } from '../src/task-center/live-input.ts';

async function managedSession(t) {
  const f = stewardFixture(t);
  await f.listen();
  const settings = await f.request('/steward/settings', {
    version: 1, enabled: true, projectIds: f.ids, manageProjectIds: ['armil'],
  });
  assert.equal(settings.status, 200);
  const { stage, item, dir } = f.seed('armil', '新增导出功能');
  f.store.updateWorkItemCollaboration(item.id, { version: 3, enabled: true, processEnabled: true });
  const bound = await f.post('/steward/mandates', {
    requestId: randomUUID(), version: 2, workItemId: item.id, stageId: stage.id,
    attempt: stage.attempts, original: '新增导出功能',
  });
  assert.equal(bound.status, 200);
  const correct = () => f.post('/steward/directives', {
    requestId: randomUUID(), projectId: 'armil', rawText: '本周只修稳定性',
  });
  return { f, stage, mandate: bound.body, correct, inbox: new AttemptInbox(dir) };
}

test('人工发送等待协作预览时，排在同一输入锁后的纠偏不能越过人工接手', { timeout: 10000 }, async t => {
  const { f, stage, mandate, correct, inbox } = await managedSession(t);
  const entered = Promise.withResolvers(), release = Promise.withResolvers();
  f.local.previewRoutingTree = async () => { entered.resolve(); await release.promise; };
  const human = f.post('/stages/' + stage.id + '/input', { body: '我先处理' });
  await Promise.race([entered.promise, human.then(() => assert.fail('应先进入路由预览'))]);
  // 登记事务结束、投递排到输入锁后才放行路由预览，不依赖定时器。
  const planned = Promise.withResolvers();
  const record = f.store.recordStewardChanged.bind(f.store);
  t.mock.method(f.store, 'recordStewardChanged', area => {
    record(area);
    if (area === 'directives') planned.resolve();
  });
  const pending = correct();
  try {
    await Promise.race([planned.promise, pending.then(() => assert.fail('应先登记纠偏目标'))]);
    assert.ok(f.db.prepare('SELECT 1 FROM steward_directive_targets WHERE target_id=?').get(mandate.id));
  } finally { release.resolve(); }
  assert.equal((await human).status, 202);
  const result = await pending;
  assert.equal(result.status, 201);
  assert.deepEqual(inbox.inputs().map(x => x.text), ['我先处理']);
  assert.equal(result.body.directive.targets[0].deliveryStatus, 'skipped_human_owned');
  assert.equal((await f.request('/steward/mandates/' + mandate.id)).body.state, 'paused');
});

test('已取得锁的纠偏在输入箱写入前仍须尊重收回；未撤权时正常送达', { timeout: 10000 }, async t => {
  const { f, mandate, correct, inbox } = await managedSession(t);
  const first = await correct();
  assert.equal(first.body.directive.targets[0].deliveryStatus, 'applied');
  const before = inbox.entries();
  assert.equal(before.at(-1).actor, 'steward');
  const entered = Promise.withResolvers(), release = Promise.withResolvers();
  const live = f.local.liveState.bind(f.local);
  f.local.liveState = async stage => { entered.resolve(); await release.promise; return live(stage); };
  const pending = correct();
  await Promise.race([entered.promise, pending.then(() => assert.fail('应先进入输入检查'))]);
  try {
    const revoked = await f.post('/steward/mandates/' + mandate.id + '/control', {
      requestId: randomUUID(), action: 'release', epoch: mandate.epoch, revision: mandate.revision,
    });
    assert.equal(revoked.status, 200);
  } finally { release.resolve(); }
  const result = await pending;
  assert.deepEqual(inbox.entries(), before);
  assert.equal(result.body.directive.targets[0].deliveryStatus, 'skipped_human_owned');
});

test('ST-14 一次纠偏多项工作各自落地：阻止新功能派发与验收、稳定性照常、甲普通会话与丙样例零干扰、人工优先与旧版防倒退', async t => {
  const f = stewardFixture(t);
  const base = await f.listen();
  const preferences = new StewardPreferences(f.store, () => f.registry.activeCockpitProjects(), canonicalizeDirectory);

  const projects = f.registry.activeCockpitProjects();
  const agents = [
    { id: 'codex-1', role: 'codex', engine: 'codex', model: 'mock', provider: 'openai', capabilities: ['develop'], projects: ['armil', 'relay', 'desk'], maxConcurrency: 4, permissionMode: 'auto' },
  ];
  // 授权乙(relay)和丙(desk)读+管+派发；甲(armil)不托管，作为普通会话基线
  const s1 = await f.request('/steward/settings', {
    version: 1,
    enabled: true,
    projectIds: ['armil', 'relay', 'desk'],
    manageProjectIds: ['relay', 'desk'],
    dispatchProjectIds: ['relay', 'desk'],
    dispatchPolicies: [
      { projectId: 'relay', allowedEngines: ['codex'], allowedWebhooks: [] },
      { projectId: 'desk', allowedEngines: ['codex'], allowedWebhooks: [] },
    ],
  });
  assert.equal(s1.status, 200);

  // 造工作项与托管关系：
  // 1) 甲(armil) 普通会话（非托管）
  const wiA = f.store.createWorkItem({ projectId: 'armil', template: 'session', title: '甲新增功能面板', goal: '给甲新增统计面板' });
  // 2) 乙(relay) 已批准的稳定性修复托管项（应继续照常）
  const wiBStab = f.store.createWorkItem({ projectId: 'relay', template: 'session', title: '修复重启后审批重复弹出崩溃', goal: '稳定性修复' });
  const stBStab = f.store.listStageTasks(wiBStab.id)[0];
  // 3) 乙(relay) 新增功能托管项 1（活跃，待送达）
  const wiBFeat1 = f.store.createWorkItem({ projectId: 'relay', template: 'session', title: '新增营销看板功能', goal: '开发新功能看板' });
  const stBFeat1 = f.store.listStageTasks(wiBFeat1.id)[0];
  // 4) 乙(relay) 新增功能托管项 2（模拟失联目标，不能阻塞 1）
  const wiBFeat2 = f.store.createWorkItem({ projectId: 'relay', template: 'session', title: '新增插件市场功能', goal: '开发插件市场新功能' });
  const stBFeat2 = f.store.listStageTasks(wiBFeat2.id)[0];
  // 5) 乙(relay) 新增功能托管项 3（用户亲自接手，绝不收自动指令）
  const wiBHuman = f.store.createWorkItem({ projectId: 'relay', template: 'session', title: '新增导出功能', goal: '开发新导出功能' });
  const stBHuman = f.store.listStageTasks(wiBHuman.id)[0];
  // 6) 丙(desk) 窄窗列表样例托管项（完全不受乙纠偏影响）
  const wiC = f.store.createWorkItem({ projectId: 'desk', template: 'session', title: '丙窄窗列表样式样例', goal: '新增窄窗样例' });
  const stC = f.store.listStageTasks(wiC.id)[0];

  const relayManageGen = preferences.generation('relay', 'manage');
  const deskManageGen = preferences.generation('desk', 'manage');
  const nowIso = new Date().toISOString();
  const insertMandate = (id, projectId, wiId, stId, gen, original) => {
    f.db.prepare("INSERT INTO steward_mandates VALUES(?,?,?,?,?,1,1,'tracking','',?)").run(id, projectId, wiId, stId, gen, nowIso);
    f.db.prepare('INSERT INTO steward_contracts VALUES(?,1,?,?)').run(id, original, nowIso);
  };
  insertMandate('m-b-stab', 'relay', wiBStab.id, stBStab.id, relayManageGen, '修复重启后审批重复弹出崩溃');
  insertMandate('m-b-feat-1', 'relay', wiBFeat1.id, stBFeat1.id, relayManageGen, '新增营销看板功能');
  insertMandate('m-b-feat-2', 'relay', wiBFeat2.id, stBFeat2.id, relayManageGen, '新增插件市场功能');
  insertMandate('m-b-human', 'relay', wiBHuman.id, stBHuman.id, relayManageGen, '新增导出功能');
  insertMandate('m-c-sample', 'desk', wiC.id, stC.id, deskManageGen, '新增窄窗样式样例');

  // 造一条乙(relay)正在排队的「新增功能」派发单 + 独立 ST-04 dispatch 服务验证联动
  const webhooks = new OutboundWebhookService({ db: f.db, fetchImpl: async () => { throw new Error('offline'); } });
  const queue = new IntakeQueueService({ db: f.db, store: f.store, webhooks, listProjects: () => projects, listEligibleAgents: () => agents });
  queue.updateSettings({ paused: true, maxConcurrentSessions: 4, maxConcurrentPerProject: 4 });
  const dispatch = new StewardDispatchService({ store: f.store, preferences, queue, projects: () => projects, isGitRepo: () => true });
  t.after(() => dispatch.dispose());

  const queuedFeatKey = dispatch.reserve('msg-1', { kind: 'draft', inference: '', shared: [], parts: [] }, {
    projectId: 'relay', source: 'Relay 新增高级图表功能', kind: 'draft', dispatchable: true,
  });
  dispatch.flushPending([queuedFeatKey]);
  assert.equal(f.db.prepare('SELECT state FROM steward_dispatches WHERE action_key = ?').get(queuedFeatKey).state, 'queued');

  const delivered = [];
  const directiveSvc = new StewardDirectiveService({
    store: f.store,
    preferences,
    hostId: () => 'host-dir-1',
    projects: () => projects,
    canonicalDir: canonicalizeDirectory,
    userBusy: id => id === wiBHuman.id,
    cancelBlockedDispatch: (key, reason) => { dispatch.cancelBlockedDispatch(key, reason); },
    deliverToMandate: async target => {
      if (target.mandateId === 'm-b-feat-2') {
        throw new Error('CONNECTION_LOST');
      }
      delivered.push(target);
      return { ok: true, detail: '已送达目标会话' };
    },
  });

  // 下发纠偏：「乙这周只修稳定性」
  const reqId = randomUUID();
  const created = await directiveSvc.create({
    requestId: reqId,
    projectId: 'relay',
    rawText: '乙这周只修稳定性',
  });
  assert.equal(created.replayed, false);
  const dir = created.directive;
  assert.equal(dir.version, 1);
  assert.deepEqual(dir.allowedWorkKinds, ['stability']);
  assert.deepEqual(dir.blockedWorkKinds, ['new_feature']);

  // 逐目标核对：
  const byId = new Map(dir.targets.map(x => [x.targetId, x]));
  // 1) 稳定性修复 -> skipped_unaffected（照常运行，不被发停工通知）
  assert.equal(byId.get('m-b-stab')?.deliveryStatus, 'skipped_unaffected');
  // 2) 新增功能 1 -> applied（即使 2 失联也不阻塞 1）
  assert.equal(byId.get('m-b-feat-1')?.deliveryStatus, 'applied');
  // 3) 新增功能 2 -> needs_human（失联单独标需人工处理）
  assert.equal(byId.get('m-b-feat-2')?.deliveryStatus, 'needs_human');
  // 4) 用户亲自接手的托管项 -> skipped_human_owned（零自动发送！）
  assert.equal(byId.get('m-b-human')?.deliveryStatus, 'skipped_human_owned');
  // 5) 排队中的新增功能派发 -> blocked_target，且 ST-04 账本与队列行同步中止
  assert.equal(byId.get(queuedFeatKey)?.deliveryStatus, 'blocked_target');
  assert.equal(f.db.prepare('SELECT state FROM steward_dispatches WHERE action_key = ?').get(queuedFeatKey).state, 'blocked');
  assert.equal(f.db.prepare('SELECT status FROM session_intake_queue WHERE idempotency_key = ?').get(queuedFeatKey).status, 'cancelled');
  // 6) 甲(armil) 与 丙(desk) 完全不在目标集合中
  assert.equal(dir.targets.some(x => x.projectId !== 'relay'), false);
  assert.equal(delivered.length, 1);
  assert.equal(delivered[0].mandateId, 'm-b-feat-1');

  // 校验 ST-04 / ST-08 实时联动拦截：新功能被拦截，稳定性修复与项目甲/丙均不受拦
  assert.ok(checkActiveDirectiveBlock(f.db, 'relay', '新增报表导出功能'));
  assert.equal(checkActiveDirectiveBlock(f.db, 'relay', '修复审批崩溃问题'), undefined);
  assert.equal(checkActiveDirectiveBlock(f.db, 'armil', '新增报表导出功能'), undefined);
  assert.equal(checkActiveDirectiveBlock(f.db, 'desk', '新增窄窗样例'), undefined);

  // ST-04 再尝试为乙派发新增功能 -> 直接落 blocked；派发稳定性修复 -> pending
  const blockedNew = dispatch.reserve('msg-2', { kind: 'draft', inference: '', shared: [], parts: [] }, {
    projectId: 'relay', source: 'Relay 新增付费订阅页面功能', kind: 'draft', dispatchable: true,
  });
  assert.equal(f.db.prepare('SELECT state FROM steward_dispatches WHERE action_key = ?').get(blockedNew).state, 'blocked');
  const allowedStab = dispatch.reserve('msg-3', { kind: 'draft', inference: '', shared: [], parts: [] }, {
    projectId: 'relay', source: 'Relay 修复登录超时崩溃', kind: 'draft', dispatchable: true,
  });
  assert.equal(f.db.prepare('SELECT state FROM steward_dispatches WHERE action_key = ?').get(allowedStab).state, 'pending');

  // 同一句纠正重放（同 requestId）-> 幂等返回原记录，不重复发送！
  const replay = await directiveSvc.create({
    requestId: reqId,
    projectId: 'relay',
    rawText: '乙这周只修稳定性',
  });
  assert.equal(replay.replayed, true);
  assert.equal(delivered.length, 1);

  // 升级到 v2 后，旧版 v1 晚到重投被 409 拒绝、不推进
  const revised = await directiveSvc.patch(dir.id, {
    version: 1,
    action: 'revise',
    rawText: '乙这周只做设计原型，暂停开发',
  });
  assert.equal(revised.version, 2);
  await assert.rejects(() => directiveSvc.apply(dir.id, { expectedVersion: 1 }), { status: 409 });

  // HTTP 路由与设备令牌隔离验证
  const httpRes = await f.post('/steward/directives', {
    requestId: randomUUID(),
    projectId: 'desk',
    rawText: '丙这周只修稳定性',
  });
  assert.equal(httpRes.status, 201);
  assert.equal(httpRes.body.directive.projectId, 'desk');

  const challenge = f.tokens.createPairingChallenge({ scope: 'mobile' });
  const mobile = f.tokens.redeemPairingChallenge({ code: challenge.code, deviceName: 'iPhone', platform: 'ios' });
  const mobileRes = await fetch(`${base}/api/v1/steward/directives`, {
    headers: { authorization: `Bearer ${mobile.token}` },
  });
  assert.equal(mobileRes.status, 403);
});
