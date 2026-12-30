import assert from 'node:assert/strict';
import test from 'node:test';
import { canonicalizeDirectory } from '../src/task-center/project-registry.ts';
import { IntakeQueueService } from '../src/task-center/intake-queue.ts';
import { OutboundWebhookService } from '../src/task-center/outbound-webhooks.ts';
import { StewardCapacityService } from '../src/task-center/steward/capacity.ts';
import { StewardCharterService } from '../src/task-center/steward/charters.ts';
import { StewardDispatchService } from '../src/task-center/steward/dispatch.ts';
import { StewardPreferences } from '../src/task-center/steward/settings.ts';
import { stewardFixture } from './helpers/steward.mjs';

test('ST-16 长期托管：普通完成不升级、一层直派零项目负责人、静默零模型调用、复用/越界只给建议、不接手手开会话、过期/撤权重启不复燃与跨日评估', async t => {
  const f = stewardFixture(t);
  const base = await f.listen();
  const preferences = new StewardPreferences(f.store, () => f.registry.activeCockpitProjects(), canonicalizeDirectory);

  const projects = f.registry.activeCockpitProjects();
  const agents = [
    { id: 'codex-1', role: 'codex', engine: 'codex', model: 'mock', provider: 'openai', capabilities: ['develop'], projects: ['relay', 'desk'], maxConcurrency: 4, permissionMode: 'auto' },
  ];

  // 启用管家并授予 relay 读+管+派发
  await f.request('/steward/settings', {
    version: 1,
    enabled: true,
    projectIds: ['relay', 'desk'],
    manageProjectIds: ['relay'],
    dispatchProjectIds: ['relay'],
    dispatchPolicies: [{ projectId: 'relay', allowedEngines: ['codex'], allowedWebhooks: [] }],
  });

  // 0) 普通目标完成绝不自动产生长期托管职责
  const initialCharters = (await f.request('/steward/charters')).body.items;
  assert.equal(initialCharters.length, 0);

  let fakeNow = Date.parse('2026-12-30T08:00:00.000Z');
  const webhooks = new OutboundWebhookService({ db: f.db, fetchImpl: async () => { throw new Error('offline'); } });
  const queue = new IntakeQueueService({ db: f.db, store: f.store, webhooks, listProjects: () => projects, listEligibleAgents: () => agents });
  queue.updateSettings({ paused: false, maxConcurrentSessions: 4, maxConcurrentPerProject: 4 });
  const dispatch = new StewardDispatchService({ store: f.store, preferences, queue, projects: () => projects, isGitRepo: () => true });
  t.after(() => dispatch.dispose());

  const capacity = new StewardCapacityService({
    store: f.store,
    preferences,
    hostId: () => 'host-charter-1',
    projects: () => projects,
    canonicalDir: canonicalizeDirectory,
    quotaState: () => 'available',
    now: () => fakeNow,
  });

  const makeCharterSvc = () => new StewardCharterService({
    store: f.store,
    preferences,
    dispatch,
    capacity,
    hostId: () => 'host-charter-1',
    projects: () => projects,
    canonicalDir: canonicalizeDirectory,
    now: () => fakeNow,
  });
  const charters = makeCharterSvc();

  // 1) 显式为项目乙(relay)开启长期托管（2 天有效期，仅允许稳定性回归修复）
  const ch = charters.create({
    projectId: 'relay',
    scopeSummary: '只守护项目乙测试稳定性，不主动加新功能',
    allowedWorkKinds: ['stability'],
    excludedWorkKinds: ['new_feature'],
    maxDispatchesPerDay: 2,
    maxActiveGoals: 2,
    expiresAt: '2027-01-01T00:00:00.000Z',
    exitConditions: ['到期自动失效'],
  });
  assert.equal(ch.state, 'active');
  assert.equal(ch.metrics.projectManagerSessions, 0);

  // 2) Day 1 无新事件 / 普通目标达成 -> noop，零模型调用，零新派发
  const idle1 = charters.evaluateEvent(ch.id, { eventKey: 'd1-idle-1', eventKind: 'idle_tick', detail: '例行巡检无异常' });
  assert.equal(idle1.event.decision, 'noop');
  assert.equal(idle1.event.modelCalls, 0);
  const done1 = charters.evaluateEvent(ch.id, { eventKey: 'd1-done-1', eventKind: 'goal_completed', detail: '前序任务达成即停' });
  assert.equal(done1.event.decision, 'noop');
  assert.equal(done1.event.modelCalls, 0);

  // 3) 用户手开会话事件 -> 绝不接手
  const manualEvt = charters.evaluateEvent(ch.id, {
    eventKey: 'd1-manual-1',
    eventKind: 'manual_session_event',
    title: '用户自己打开的调试会话',
  });
  assert.equal(manualEvt.event.decision, 'skipped_manual_session');

  // 4) 授权范围内出现新回归 -> 经 ST-04 一层直派产生一次真实顶层会话（零项目负责人中间层）
  const reg1 = charters.evaluateEvent(ch.id, {
    eventKey: 'd1-reg-1',
    eventKind: 'regression',
    fingerprint: 'fp-login-crash-42',
    title: '修复登录态过期后偶发崩溃回归',
    detail: 'CI 夜间回归捕获 NPE 崩溃',
    workKind: 'stability',
    critical: true,
  });
  assert.equal(reg1.event.decision, 'dispatched');
  assert.ok(reg1.event.dispatchActionKey);
  assert.ok(reg1.event.workItemId);
  const createdWi = f.store.getWorkItem(reg1.event.workItemId);
  assert.equal(createdWi.template, 'session');
  assert.equal(createdWi.parentWorkItemId, undefined); // 严格顶层一层直派，零项目负责人会话

  // 5) 同一回归重复上报（不同 eventKey 但同 fingerprint）-> dedup_skip，只修一次！
  const reg1Dup = charters.evaluateEvent(ch.id, {
    eventKey: 'd1-reg-1-repeat',
    eventKind: 'regression',
    fingerprint: 'fp-login-crash-42',
    title: '修复登录态过期后偶发崩溃回归',
    workKind: 'stability',
    critical: true,
  });
  assert.equal(reg1Dup.event.decision, 'dedup_skip');
  assert.equal(reg1Dup.event.workItemId, undefined);

  // 6) 发现重复建设 -> 仅给复用建议，不开新会话
  const dupWork = charters.evaluateEvent(ch.id, {
    eventKey: 'd1-dup-work',
    eventKind: 'duplicate_work',
    title: '另一处也在封装类似重试工具',
    detail: '可直接复用现有 retry helper',
    reuseRef: 'src/retry.ts',
  });
  assert.equal(dupWork.event.decision, 'suggest_reuse');
  assert.equal(dupWork.suggestion?.kind, 'reuse');
  assert.equal(dupWork.suggestion?.reuseRef, 'src/retry.ts');

  // 7) 发现越界机会（新功能）-> 只给建议，绝不越权开工
  const oos = charters.evaluateEvent(ch.id, {
    eventKey: 'd1-oos-1',
    eventKind: 'out_of_scope_opportunity',
    title: '新增多租户计费报表功能',
    workKind: 'new_feature',
    detail: '属于新功能，超出稳定性守护职责',
  });
  assert.equal(oos.event.decision, 'suggest_only');
  assert.equal(oos.suggestion?.kind, 'out_of_scope');

  // 8) Day 2 跨日回放：另一条新回归在预算内正常直派，再多两条触发日预算封顶
  fakeNow = Date.parse('2026-12-31T09:00:00.000Z');
  // 完结 Day 1 的 work_item 以腾出 active 槽位
  f.db.prepare("UPDATE work_items SET status = 'completed' WHERE id = ?").run(reg1.event.workItemId);
  const reg2 = charters.evaluateEvent(ch.id, {
    eventKey: 'd2-reg-1',
    eventKind: 'regression',
    fingerprint: 'fp-sse-leak-99',
    title: '修复断线重连后 SSE 句柄泄漏',
    workKind: 'stability',
    critical: true,
  });
  assert.equal(reg2.event.decision, 'dispatched');
  f.db.prepare("UPDATE work_items SET status = 'completed' WHERE id = ?").run(reg2.event.workItemId);

  const reg3 = charters.evaluateEvent(ch.id, {
    eventKey: 'd2-reg-2',
    eventKind: 'regression',
    fingerprint: 'fp-timeout-101',
    title: '修复回调超时未释放',
    workKind: 'stability',
  });
  assert.equal(reg3.event.decision, 'dispatched');
  f.db.prepare("UPDATE work_items SET status = 'completed' WHERE id = ?").run(reg3.event.workItemId);

  // Day 2 第 3 条超出 maxDispatchesPerDay(2) -> blocked_budget
  const reg4 = charters.evaluateEvent(ch.id, {
    eventKey: 'd2-reg-3-over-budget',
    eventKind: 'regression',
    fingerprint: 'fp-minor-102',
    title: '修复次要告警',
    workKind: 'stability',
  });
  assert.equal(reg4.event.decision, 'blocked_budget');

  // 核对跨日评估指标（有价值主动 / 无意义忙活 / 关键遗漏 / 额外重复派发 / 模型空转 / 项目负责人会话）
  const beforeExpiry = charters.get(ch.id);
  assert.equal(beforeExpiry.metrics.usefulProactive, 5); // 3 次真实回归修复 + 1 复用建议 + 1 越界建议
  assert.equal(beforeExpiry.metrics.meaninglessBusywork, 0);
  assert.equal(beforeExpiry.metrics.missedCritical, 0);
  assert.equal(beforeExpiry.metrics.extraDispatches, 0);
  assert.equal(beforeExpiry.metrics.modelCalls, 0);
  assert.equal(beforeExpiry.metrics.projectManagerSessions, 0);

  // 9) 过期后重启新实例并重放旧事件/来新事件 -> 绝不再开工
  fakeNow = Date.parse('2027-01-02T00:00:00.000Z');
  const restarted = makeCharterSvc();
  const afterExpiryEvt = restarted.evaluateEvent(ch.id, {
    eventKey: 'd4-reg-after-expiry',
    eventKind: 'regression',
    fingerprint: 'fp-new-after-expiry',
    title: '过期后的新回归',
    workKind: 'stability',
  });
  assert.equal(afterExpiryEvt.event.decision, 'blocked_expired');
  assert.equal(afterExpiryEvt.charter.state, 'expired');

  // 10) HTTP 路由与手机设备 403 隔离
  const httpCreate = await f.post('/steward/charters', {
    projectId: 'relay',
    scopeSummary: 'HTTP 创建的长期托管',
  });
  assert.equal(httpCreate.status, 201);
  const httpCharterId = httpCreate.body.id;
  // 撤回派发授权后，职责自动失效且不再接受恢复或开工
  const curS = (await f.request('/steward/settings')).body;
  await f.request('/steward/settings', {
    version: curS.version,
    enabled: true,
    projectIds: ['relay', 'desk'],
    manageProjectIds: ['relay'],
    dispatchProjectIds: [],
    dispatchPolicies: [],
  });
  const afterGrantRevoke = (await f.request(`/steward/charters/${encodeURIComponent(httpCharterId)}`)).body;
  assert.equal(afterGrantRevoke.state, 'revoked');

  const challenge = f.tokens.createPairingChallenge({ scope: 'mobile' });
  const mobile = f.tokens.redeemPairingChallenge({ code: challenge.code, deviceName: 'iPhone', platform: 'ios' });
  const mobileRes = await fetch(`${base}/api/v1/steward/charters`, {
    headers: { authorization: `Bearer ${mobile.token}` },
  });
  assert.equal(mobileRes.status, 403);
});
