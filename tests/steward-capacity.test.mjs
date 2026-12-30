import assert from 'node:assert/strict';
import test from 'node:test';
import { canonicalizeDirectory } from '../src/task-center/project-registry.ts';
import { StewardCapacityService } from '../src/task-center/steward/capacity.ts';
import { StewardPreferences } from '../src/task-center/steward/settings.ts';
import { stewardFixture } from './helpers/steward.mjs';

test('ST-15 共享未确认风格先做一页样例、无关可自动核验并行、相似不同范围不误合并、用户明确优先与释放确定性推进', async t => {
  const f = stewardFixture(t);
  await f.listen();
  const preferences = new StewardPreferences(f.store, () => f.registry.activeCockpitProjects(), canonicalizeDirectory);

  await f.request('/steward/settings', {
    version: 1,
    enabled: true,
    projectIds: ['relay', 'desk'],
    manageProjectIds: ['relay', 'desk'],
  });

  const cap = new StewardCapacityService({
    store: f.store,
    preferences,
    hostId: () => 'host-cap-1',
    projects: () => f.registry.activeCockpitProjects(),
    canonicalDir: canonicalizeDirectory,
    quotaState: () => 'available',
    countManualSessions: () => 0,
    countPendingHumanDecisions: () => 0,
    countPendingSubjectiveReviews: () => 0,
  });

  const s0 = cap.getState();
  cap.patchPolicy({
    version: s0.policy.version,
    maxGlobalActive: 4,
    maxProjectActive: 3,
    maxPendingHumanDecisions: 4,
    maxPendingSubjectiveReviews: 2,
    reserveSlotsForManual: 1,
  });

  // 1) 三个页面依赖同一未确认风格（styleGroupKey='narrow-v1'）：只先放行第 1 页作样例，另两页暂缓，且不误合并相似但不同范围的页面
  const p1 = cap.enqueue({
    actionKey: 'cap-page-1',
    projectId: 'desk',
    title: '会话列表页窄窗样式',
    goal: '按未确认的新版极简紧凑风格重排会话列表页',
    scopeKey: 'page:list',
    styleGroupKey: 'narrow-v1',
    verificationMode: 'subjective_sample',
    priorityRank: 50,
  });
  assert.equal(p1.item.state, 'admitted_pilot');

  const p2 = cap.enqueue({
    actionKey: 'cap-page-2',
    projectId: 'desk',
    title: '会话详情页窄窗样式',
    goal: '按未确认的新版极简紧凑风格重排会话详情页',
    scopeKey: 'page:detail',
    styleGroupKey: 'narrow-v1',
    verificationMode: 'subjective_sample',
    priorityRank: 55,
  });
  assert.equal(p2.item.state, 'deferred_sample');
  assert.equal(p2.item.reuseRef, undefined); // 范围不同绝不错误合并

  const p3 = cap.enqueue({
    actionKey: 'cap-page-3',
    projectId: 'desk',
    title: '项目设置页窄窗样式',
    goal: '按未确认的新版极简紧凑风格重排项目设置页',
    scopeKey: 'page:settings',
    styleGroupKey: 'narrow-v1',
    verificationMode: 'subjective_sample',
    priorityRank: 40,
  });
  assert.equal(p3.item.state, 'deferred_sample');

  // 精确重复的相同范围才触发复用（零重复占位）
  const p1Dup = cap.enqueue({
    actionKey: 'cap-page-1-dup',
    projectId: 'desk',
    title: '会话列表页窄窗样式',
    goal: '按未确认的新版极简紧凑风格重排会话列表页',
    scopeKey: 'page:list',
    styleGroupKey: 'narrow-v1',
    verificationMode: 'subjective_sample',
  });
  assert.equal(p1Dup.item.state, 'reused');
  assert.equal(p1Dup.item.reuseRef, 'cap-page-1');

  // 2) 等待样例确认期间，无关的可自动核验工作照常放行
  const autoTask = cap.enqueue({
    actionKey: 'cap-auto-1',
    projectId: 'relay',
    title: '修复审批去重边界单测',
    goal: '补齐自动化回归测试并通过黑盒验证',
    verificationMode: 'auto_verifiable',
  });
  assert.equal(autoTask.item.state, 'admitted');

  // 3) 用户明确要求优先的一项直接放行，优先于排队中的普通项
  const userPri = cap.enqueue({
    actionKey: 'cap-user-priority',
    projectId: 'desk',
    title: '登录弹窗紧急改版',
    goal: '用户明确指定立刻先做登录弹窗',
    scopeKey: 'page:login-urgent',
    styleGroupKey: 'narrow-v1',
    verificationMode: 'subjective_sample',
    explicitUserPriority: true,
    priorityRank: 10,
  });
  assert.equal(userPri.item.state, 'admitted');

  // 4) 确认首项样例并释放槽位后，按优先级顺序确定性放行剩余两页，无饥饿无重复占位
  const rel1 = cap.releaseAndPromote({
    actionKey: 'cap-page-1',
    outcome: 'released',
    styleConfirmed: true,
  });
  assert.equal(rel1.releasedActionKey, 'cap-page-1');
  // p2 优先级 55 > p3 优先级 40，因此 p2 优先晋升；受 maxGlobalActive(4) - reserve(1) = 3 约束，现有 autoTask + userPri = 2，只能再进 1 个 (p2)
  assert.deepEqual(rel1.promoted.map(x => x.actionKey), ['cap-page-2']);

  // 再释放 autoTask：此时仍有 userPri + p2 两项主观审阅在途，恰好等于 maxPendingSubjectiveReviews(2)，p3 必须继续受主观 WIP 保护不被超额放行
  const rel2 = cap.releaseAndPromote({ actionKey: 'cap-auto-1', outcome: 'released' });
  assert.equal(rel2.promoted.length, 0);
  assert.equal(rel2.state.queue.find(x => x.actionKey === 'cap-page-3')?.state, 'deferred_wip');

  // 释放 p2 后主观审阅降到 1/2，p3 立即确定性推进，零饥饿、零重复占位
  const rel3 = cap.releaseAndPromote({ actionKey: 'cap-page-2', outcome: 'released', styleConfirmed: true });
  assert.equal(rel3.promoted.length, 1);
  assert.equal(rel3.promoted[0].actionKey, 'cap-page-3');
});

test('ST-15 手工会话优先、未知额度不假设无限、无节制基线对比与设备 403 隔离', async t => {
  const f = stewardFixture(t);
  const base = await f.listen();

  await f.request('/steward/settings', {
    version: 1,
    enabled: true,
    projectIds: ['relay', 'desk'],
    manageProjectIds: ['relay', 'desk'],
  });

  // 1) 未知额度下绝不假设无限：保守限流最多并发 1 项后台，第 2 项落 deferred_quota
  const st = (await f.request('/steward/capacity')).body;
  assert.equal(st.runtime.quotaAssumedUnlimited, false);
  const q1 = await f.post('/steward/capacity/enqueue', {
    actionKey: 'quota-1',
    projectId: 'relay',
    title: '任务 1',
    goal: '任务 1 目标',
    signals: { quotaState: 'unknown', manualSessionsActive: 0 },
  });
  assert.equal(q1.body.item.state, 'admitted');

  const q2 = await f.post('/steward/capacity/enqueue', {
    actionKey: 'quota-2',
    projectId: 'desk',
    title: '任务 2',
    goal: '任务 2 目标',
    signals: { quotaState: 'unknown', manualSessionsActive: 0 },
  });
  assert.equal(q2.body.item.state, 'deferred_quota');

  // 2) 手工会话活跃占满槽位时，后台任务明确让行（deferred_manual）
  const manualBlocked = await f.post('/steward/capacity/enqueue', {
    actionKey: 'manual-yield-1',
    projectId: 'relay',
    title: '后台整理任务',
    goal: '低优后台整理',
    signals: { quotaState: 'available', manualSessionsActive: 3 },
  });
  assert.equal(manualBlocked.body.item.state, 'deferred_manual');

  // 3) 同脚本与预算下与「无节制开工」对比：待人判断积压明显下降，且紧急与用户显式高优任务零遗漏
  const cmp = await f.post('/steward/capacity/compare', {
    candidates: [
      { id: 'c1', projectId: 'desk', title: '页面 1', goal: '样式 1', scopeKey: 'p1', styleGroupKey: 'g1', verificationMode: 'subjective_sample' },
      { id: 'c2', projectId: 'desk', title: '页面 2', goal: '样式 2', scopeKey: 'p2', styleGroupKey: 'g1', verificationMode: 'subjective_sample' },
      { id: 'c3', projectId: 'desk', title: '页面 3', goal: '样式 3', scopeKey: 'p3', styleGroupKey: 'g1', verificationMode: 'subjective_sample' },
      { id: 'c4', projectId: 'relay', title: '紧急线上止损', goal: '紧急修复故障', verificationMode: 'auto_verifiable', urgent: true },
      { id: 'c5', projectId: 'relay', title: '用户显式优先任务', goal: '必须完成', verificationMode: 'auto_verifiable', explicitUserPriority: true },
    ],
    signals: { quotaState: 'available', manualSessionsActive: 0 },
  });
  assert.equal(cmp.status, 200);
  assert.ok(cmp.body.capacityAware.peakPendingHumanDecisions < cmp.body.unthrottled.peakPendingHumanDecisions);
  assert.ok(cmp.body.capacityAware.humanBacklogReducedBy >= 2);
  assert.equal(cmp.body.capacityAware.missedCommittedOrUrgent, 0);

  // 4) 手机令牌访问容量调度接口返回 403
  const challenge = f.tokens.createPairingChallenge({ scope: 'mobile' });
  const mobile = f.tokens.redeemPairingChallenge({ code: challenge.code, deviceName: 'iPhone', platform: 'ios' });
  const mobileRes = await fetch(`${base}/api/v1/steward/capacity`, {
    headers: { authorization: `Bearer ${mobile.token}` },
  });
  assert.equal(mobileRes.status, 403);
});
