import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';
import { AttemptInbox } from '../src/task-center/live-input.ts';
import { SessionFollowUpQueueStore } from '../src/task-center/session-followup-queue.ts';
import { stageLogPath } from '../src/task-center/stage-logs.ts';
import { stewardFixture } from './helpers/steward.mjs';

async function waitForVerification(f, mandateId) {
  for (let i = 0; i < 200; i++) {
    const res = await f.request(`/steward/mandates/${mandateId}/evidence?fresh=1`);
    if (res.status === 200 && res.body.verdict !== 'running') return res.body;
    await pause(25);
  }
  assert.fail('受信检查未及时完成');
}

function writeSmokeTest(dir, body) {
  mkdirSync(join(dir, 'tests'), { recursive: true });
  writeFileSync(join(dir, 'tests', 'rework-smoke.test.mjs'), body);
}

function appendTurn(f, s, turnId, text, status = 'completed') {
  const log = stageLogPath(join(f.root, 'data'), s.stage.id, 1);
  const rows = [
    { method: 'turn/started', params: { turn: { id: turnId } } },
    ...(status === 'completed'
      ? [
        { method: 'item/completed', params: { turnId, item: { id: `ans-${turnId}`, type: 'agentMessage', text } } },
        { method: 'turn/completed', params: { turn: { id: turnId, status: 'completed' } } },
      ]
      : [{ method: 'item/agentMessage/delta', params: { turnId, itemId: `ans-${turnId}`, delta: text } }]),
  ];
  appendFileSync(log, rows.map(r => JSON.stringify(r) + '\n').join(''));
  f.local.notifySessionChange(s.stage.id, { immediate: true });
}

function ackLastInput(s) {
  const inbox = new AttemptInbox(s.dir);
  const last = inbox.inputs().at(-1);
  if (last) writeFileSync(join(s.dir, 'receipts', 'ack.json'), JSON.stringify({ seq: last.seq }));
  return last;
}

test('ST-07 只漏测一项时仅要求补这项；失败才要求修复并保留已认可约束；稳定 clientMessageId 与崩溃对账不重发', async t => {
  const f = stewardFixture(t);
  await f.listen();
  const sRelay = f.seed('relay', '修审批重启重复', '已修好已答审批不再弹出。\n状态：完成');
  const relayDir = f.registry.getById('relay').workspaceDir;

  // 初始检查：用例 1 通过，用例 2 被 skip（漏测「未答审批」）
  writeSmokeTest(relayDir, `
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
test('已答不再问', () => { assert.equal(1 + 1, 2); });
test('未答仍可操作', (ctx) => {
  if (!existsSync('proof-unanswered.txt')) { ctx.skip('尚未补测'); return; }
  if (existsSync('broken-unanswered.txt')) { assert.equal(1, 2, '未答审批丢失'); }
});
`);

  await f.request('/steward/settings', { version: 1, enabled: true, projectIds: f.ids, manageProjectIds: f.ids });
  const ck = (await f.post('/steward/checks', {
    projectId: 'relay', name: '重启审批检查', baselineSource: 'working_tree', confirmWorkingTreeDiff: true,
    testFiles: ['tests/rework-smoke.test.mjs'],
    cases: [
      { id: 'c1', label: '已答不再问', file: 'tests/rework-smoke.test.mjs', casePath: ['已答不再问'] },
      { id: 'c2', label: '未答仍可操作', file: 'tests/rework-smoke.test.mjs', casePath: ['未答仍可操作'] },
    ],
  })).body;
  const m = (await f.post('/steward/mandates', {
    requestId: randomUUID(), version: 2, workItemId: sRelay.item.id, stageId: sRelay.stage.id,
    attempt: 1, original: '修好重启后审批重复弹出：已答不再问，未答仍可操作；不能改审批策略。',
  })).body;

  // 尚未运行检查前，不可盲目返工，必须返回 needs_verification
  const beforeVerify = await f.post(`/steward/mandates/${m.id}/rework`, {
    requestId: randomUUID(), epoch: m.epoch, revision: m.revision,
  });
  assert.equal(beforeVerify.status, 200);
  assert.equal(beforeVerify.body.dispatched, false);
  assert.equal(beforeVerify.body.view.status, 'needs_verification');

  // 运行受信检查：c1 通过、c2 skip -> 触发第 1 次定向补证
  await f.post(`/steward/mandates/${m.id}/verify`, { requestId: randomUUID(), epoch: m.epoch, revision: m.revision, checkId: ck.id });
  const ev1 = await waitForVerification(f, m.id);
  assert.equal(ev1.requirements.find(r => r.label === '已答不再问').status, 'verified');
  assert.equal(ev1.requirements.find(r => r.label === '未答仍可操作').status, 'unverified');

  const req1 = randomUUID();
  const rw1 = await f.post(`/steward/mandates/${m.id}/rework`, { requestId: req1, epoch: m.epoch, revision: m.revision });
  assert.equal(rw1.status, 200);
  assert.equal(rw1.body.dispatched, true);
  assert.equal(rw1.body.rework.mode, 'supplement_evidence');
  assert.equal(rw1.body.rework.attemptIndex, 1);

  const inbox1 = new AttemptInbox(sRelay.dir);
  const inboxInputs1 = inbox1.inputs();
  const sentPrompt1 = inboxInputs1.at(-1);
  const sentEntry1 = inbox1.entries().at(-1);
  assert.equal(sentPrompt1.actor, 'steward');
  assert.equal(sentEntry1.clientMessageId, rw1.body.rework.clientMessageId);
  assert.equal(sentEntry1.deliveryKey, rw1.body.rework.clientMessageId);
  assert.match(sentPrompt1.text, /定向补证/);
  assert.match(sentPrompt1.text, /未答仍可操作/);
  assert.match(sentPrompt1.text, /已实测通过的要求[\s\S]*已答不再问/);
  assert.match(sentPrompt1.text, /不能改审批策略/);
  // 绝不伪造人工介入记录
  assert.equal(f.db.prepare('SELECT count(*) AS n FROM interventions').get().n, 0);

  // 同 requestId 重放幂等，绝不二次写入 inbox
  const replay1 = await f.post(`/steward/mandates/${m.id}/rework`, { requestId: req1, epoch: m.epoch, revision: m.revision });
  assert.equal(replay1.status, 200);
  assert.equal(replay1.body.replayed, true);
  assert.equal(new AttemptInbox(sRelay.dir).inputs().length, inboxInputs1.length);

  // 模拟原会话完成补测但新版本出现断言失败 -> 回合落定、占位释放、再验出失败 -> 第 2 次返工切为 mode='fix'
  ackLastInput(sRelay);
  appendTurn(f, sRelay, 't2', '已补齐测试但发现失败。\n状态：完成');
  writeFileSync(join(relayDir, 'proof-unanswered.txt'), 'ok');
  writeFileSync(join(relayDir, 'broken-unanswered.txt'), 'fail');
  await f.post('/steward/rework/reconcile', {});
  assert.equal(f.db.prepare('SELECT count(*) AS n FROM steward_continuation_slots').get().n, 0);

  await f.post(`/steward/mandates/${m.id}/verify`, { requestId: randomUUID(), epoch: m.epoch, revision: m.revision, checkId: ck.id });
  const ev2 = await waitForVerification(f, m.id);
  assert.equal(ev2.verdict, 'failed');

  const rw2 = await f.post(`/steward/mandates/${m.id}/rework`, { requestId: randomUUID(), epoch: m.epoch, revision: m.revision });
  assert.equal(rw2.status, 200);
  assert.equal(rw2.body.dispatched, true);
  assert.equal(rw2.body.rework.mode, 'fix');
  assert.equal(rw2.body.rework.attemptIndex, 2);
  const sentPrompt2 = new AttemptInbox(sRelay.dir).inputs().at(-1);
  assert.match(sentPrompt2.text, /定向修复/);
  assert.match(sentPrompt2.text, /未答审批丢失/);
  assert.match(sentPrompt2.text, /已答不再问/);

  // 模拟核心在写 inbox 后崩溃（数据库仍为 pending）：启动对账必须回填 sent/settled，绝不重发
  f.db.prepare("UPDATE steward_reworks SET state = 'pending', input_seq = NULL WHERE id = ?").run(rw2.body.rework.id);
  f.db.prepare("UPDATE steward_actions SET state = 'pending' WHERE action_key = ?").run(rw2.body.rework.actionKey);
  const beforeRecCount = new AttemptInbox(sRelay.dir).inputs().length;
  ackLastInput(sRelay);
  appendTurn(f, sRelay, 't3', '已修好。\n状态：完成');
  const rec = await f.post('/steward/rework/reconcile', {});
  assert.equal(rec.status, 200);
  assert.equal(rec.body.backfilled, 1);
  assert.equal(new AttemptInbox(sRelay.dir).inputs().length, beforeRecCount);
  assert.equal(f.db.prepare('SELECT state FROM steward_reworks WHERE id = ?').get(rw2.body.rework.id).state, 'settled');
  assert.equal(f.db.prepare('SELECT count(*) AS n FROM steward_continuation_slots').get().n, 0);
});

test('ST-07 三种来源（手工、活动队列、已完成队列）在 maxConcurrentSessions=1 下共享容量且不篡改队列历史、不泄漏占位', async t => {
  const f = stewardFixture(t);
  await f.listen();
  assert.equal((await f.request('/intake/settings', { maxConcurrentSessions: 1, maxConcurrentPerProject: 1, paused: false })).status, 200);
  await f.request('/steward/settings', { version: 1, enabled: true, projectIds: f.ids, manageProjectIds: f.ids });

  const makeFailingCheck = async (projId, name) => {
    const dir = f.registry.getById(projId).workspaceDir;
    writeSmokeTest(dir, `import test from 'node:test'; import assert from 'node:assert/strict'; test('必检', () => { assert.equal(1, 2, 'boom'); });`);
    return (await f.post('/steward/checks', {
      projectId: projId, name, baselineSource: 'working_tree', confirmWorkingTreeDiff: true,
      testFiles: ['tests/rework-smoke.test.mjs'],
      cases: [{ id: 'c1', label: '必检', file: 'tests/rework-smoke.test.mjs', casePath: ['必检'] }],
    })).body;
  };

  // 1) 手工会话（从未入队）
  const sManual = f.seed('armil', '手工会话', '交卷。\n状态：完成');
  const ckA = await makeFailingCheck('armil', '甲检');
  const mManual = (await f.post('/steward/mandates', {
    requestId: randomUUID(), version: 2, workItemId: sManual.item.id, stageId: sManual.stage.id, attempt: 1, original: '甲要求',
  })).body;
  await f.post(`/steward/mandates/${mManual.id}/verify`, { requestId: randomUUID(), epoch: mManual.epoch, revision: mManual.revision, checkId: ckA.id });
  await waitForVerification(f, mManual.id);

  // 手工会话发起返工 -> 持有 active 续办占位
  const rwManual = await f.post(`/steward/mandates/${mManual.id}/rework`, { requestId: randomUUID(), epoch: mManual.epoch, revision: mManual.revision });
  assert.equal(rwManual.body.dispatched, true);
  assert.equal(f.db.prepare("SELECT state FROM steward_continuation_slots WHERE work_item_id = ?").get(sManual.item.id).state, 'active');

  // 让手工会话模拟正在运行新一轮：此时新入队的普通值守任务必须被 maxConcurrentSessions=1 挡在 queued
  ackLastInput(sManual);
  appendTurn(f, sManual, 't-run', '修复中…', 'running');
  const enq = await f.post('/intake/queue', { projectId: 'desk', title: '等待槽位的新任务', goal: '等待槽位的新任务' });
  assert.equal(enq.status, 201);
  assert.equal(enq.body.item.status, 'queued');

  // 关键并发防超限：运行中暂停托管绝不能删掉 active 占位导致并发变成 2！
  await f.post(`/steward/mandates/${mManual.id}/control`, {
    requestId: randomUUID(), action: 'pause', epoch: mManual.epoch, revision: mManual.revision,
  });
  assert.equal(f.db.prepare("SELECT state FROM steward_continuation_slots WHERE work_item_id = ?").get(sManual.item.id)?.state, 'active');
  assert.equal(f.db.prepare('SELECT status FROM session_intake_queue WHERE id = ?').get(enq.body.item.id).status, 'queued');

  // 回合落定后释放占位，排队中的新任务自动出队并进入 running
  appendTurn(f, sManual, 't-run', '修好了。\n状态：完成', 'completed');
  await f.post('/steward/rework/reconcile', {});
  assert.equal(f.db.prepare('SELECT count(*) AS n FROM steward_continuation_slots').get().n, 0);
  assert.equal(f.db.prepare('SELECT status FROM session_intake_queue WHERE id = ?').get(enq.body.item.id).status, 'running');

  // 2) 活动队列项（awaiting_human）与 3) 已完成队列项（completed）
  const sActiveQ = f.seed('relay', '活动队列会话', '交卷。\n状态：完成');
  const sDoneQ = f.seed('desk', '已完成队列会话', '交卷。\n状态：完成');
  const ckR = await makeFailingCheck('relay', '乙检');
  const ckD = await makeFailingCheck('desk', '丙检');
  const insertQ = (id, key, s, status) => f.db.prepare(`INSERT INTO session_intake_queue
    (id, idempotency_key, title, goal, project_id, work_item_id, stage_id, status, priority_rank, created_by, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, 100, 'admin', ?, ?)`)
    .run(id, key, s.item.title, s.item.goal, s.item.projectId, s.item.id, s.stage.id, status, s.item.createdAt, s.item.updatedAt);
  insertQ('iq-active', 'ext:active-q', sActiveQ, 'awaiting_human');
  insertQ('iq-done', 'ext:done-q', sDoneQ, 'completed');

  const mActive = (await f.post('/steward/mandates', {
    requestId: randomUUID(), version: 2, workItemId: sActiveQ.item.id, stageId: sActiveQ.stage.id, attempt: 1, original: '乙要求',
  })).body;
  const mDone = (await f.post('/steward/mandates', {
    requestId: randomUUID(), version: 2, workItemId: sDoneQ.item.id, stageId: sDoneQ.stage.id, attempt: 1, original: '丙要求',
  })).body;
  await f.post(`/steward/mandates/${mActive.id}/verify`, { requestId: randomUUID(), epoch: mActive.epoch, revision: mActive.revision, checkId: ckR.id });
  await waitForVerification(f, mActive.id);
  await f.post(`/steward/mandates/${mDone.id}/verify`, { requestId: randomUUID(), epoch: mDone.epoch, revision: mDone.revision, checkId: ckD.id });
  await waitForVerification(f, mDone.id);

  // 当前 enq 正在占用唯一槽位 -> 活动队列项与已完成队列项均被 no_slot 拦截，不写 inbox
  const blockedActive = await f.post(`/steward/mandates/${mActive.id}/rework`, { requestId: randomUUID(), epoch: mActive.epoch, revision: mActive.revision });
  assert.equal(blockedActive.body.dispatched, false);
  assert.equal(blockedActive.body.view.blockedReason, 'no_slot');
  const blockedDone = await f.post(`/steward/mandates/${mDone.id}/rework`, { requestId: randomUUID(), epoch: mDone.epoch, revision: mDone.revision });
  assert.equal(blockedDone.body.dispatched, false);
  assert.equal(blockedDone.body.view.blockedReason, 'no_slot');

  // 释放 enq 槽位 -> 先让活动队列项返工（晋升 awaiting_human -> running，不写 continuation_slots）
  f.db.prepare("UPDATE session_intake_queue SET status = 'completed' WHERE id = ?").run(enq.body.item.id);
  const okActive = await f.post(`/steward/mandates/${mActive.id}/rework`, { requestId: randomUUID(), epoch: mActive.epoch, revision: mActive.revision });
  assert.equal(okActive.body.dispatched, true);
  assert.equal(f.db.prepare("SELECT status FROM session_intake_queue WHERE id = 'iq-active'").get().status, 'running');
  assert.equal(f.db.prepare('SELECT count(*) AS n FROM steward_continuation_slots').get().n, 0);

  // 收口活动队列项后 -> 已完成队列项返工：绝不篡改 session_intake_queue='completed' 历史，走独立 continuation_slots
  f.db.prepare("UPDATE session_intake_queue SET status = 'completed' WHERE id = 'iq-active'").run();
  const okDone = await f.post(`/steward/mandates/${mDone.id}/rework`, { requestId: randomUUID(), epoch: mDone.epoch, revision: mDone.revision });
  assert.equal(okDone.body.dispatched, true);
  assert.equal(f.db.prepare("SELECT status FROM session_intake_queue WHERE id = 'iq-done'").get().status, 'completed');
  assert.equal(f.db.prepare("SELECT state FROM steward_continuation_slots WHERE work_item_id = ?").get(sDoneQ.item.id).state, 'active');

  // 回合落定后释放占位
  ackLastInput(sDoneQ);
  appendTurn(f, sDoneQ, 't-done', '修完了。\n状态：完成');
  await f.post('/steward/rework/reconcile', {});
  assert.equal(f.db.prepare('SELECT count(*) AS n FROM steward_continuation_slots').get().n, 0);
});

test('ST-07 原会话正忙/Goal/待发用户输入/全局暂停/休眠/审批均不绕过控制；已结案不强开新会话，显式新授权关联原成果', async t => {
  const f = stewardFixture(t);
  await f.listen();
  await f.request('/steward/settings', { version: 1, enabled: true, projectIds: f.ids, manageProjectIds: f.ids });
  const s = f.seed('relay', '守卫验证', '交卷。\n状态：完成');
  const dir = f.registry.getById('relay').workspaceDir;
  writeSmokeTest(dir, `import test from 'node:test'; import assert from 'node:assert/strict'; test('必检', () => { assert.equal(1, 2); });`);
  const ck = (await f.post('/steward/checks', {
    projectId: 'relay', name: '守卫检', baselineSource: 'working_tree', confirmWorkingTreeDiff: true,
    testFiles: ['tests/rework-smoke.test.mjs'],
    cases: [{ id: 'c1', label: '必检', file: 'tests/rework-smoke.test.mjs', casePath: ['必检'] }],
  })).body;
  const m = (await f.post('/steward/mandates', {
    requestId: randomUUID(), version: 2, workItemId: s.item.id, stageId: s.stage.id, attempt: 1, original: '修好必检',
  })).body;
  await f.post(`/steward/mandates/${m.id}/verify`, { requestId: randomUUID(), epoch: m.epoch, revision: m.revision, checkId: ck.id });
  await waitForVerification(f, m.id);

  const tryRework = () => f.post(`/steward/mandates/${m.id}/rework`, { requestId: randomUUID(), epoch: m.epoch, revision: m.revision });

  // 1) 全局队列暂停
  assert.equal((await f.request('/intake/settings', { paused: true })).status, 200);
  let res = await tryRework();
  assert.equal(res.body.dispatched, false);
  assert.equal(res.body.view.blockedReason, 'queue_paused');
  assert.equal((await f.request('/intake/settings', { paused: false })).status, 200);

  // 2) 存在待发用户输入（follow-up queue）
  const fq = new SessionFollowUpQueueStore(f.db);
  const queued = fq.enqueue({ workItemId: s.item.id, stageId: s.stage.id, text: '用户排队的下一句话', actor: 'admin' }).row;
  res = await tryRework();
  assert.equal(res.body.dispatched, false);
  assert.equal(res.body.view.blockedReason, 'followup_queue_pending');
  fq.cancel(s.stage.id, queued.id);

  // 3) 存在待处理审批
  new AttemptInbox(s.dir).recordRequest({
    id: 'app-block-1', tool: 'Bash', method: 'item/commandExecution/requestApproval', input: { command: 'echo 1' },
  });
  f.local.notifySessionChange(s.stage.id, { immediate: true });
  res = await tryRework();
  assert.equal(res.body.dispatched, false);
  assert.equal(res.body.view.blockedReason, 'pending_decision');
  await f.local.decide(s.stage, 'app-block-1', true, 'admin');

  // 4) Goal 在续跑（active）
  s.goal('active');
  res = await tryRework();
  assert.equal(res.body.dispatched, false);
  assert.equal(res.body.view.blockedReason, 'goal_active');
  s.goal('cancelled');

  // 5) 休眠（isParked）绝不绕过休眠控制自动唤醒
  t.mock.method(f.local, 'isParked', () => true);
  res = await tryRework();
  assert.equal(res.body.dispatched, false);
  assert.equal(res.body.view.blockedReason, 'session_parked');
  t.mock.restoreAll();

  // 6) 原会话正忙（running）
  appendTurn(f, s, 't-busy', '正在运行…', 'running');
  res = await tryRework();
  assert.equal(res.body.dispatched, false);
  assert.equal(res.body.view.blockedReason, 'session_busy');
  appendTurn(f, s, 't-busy', '完毕。\n状态：完成', 'completed');

  // 以上 6 种阻断均不得消耗返工配额或写入 inbox
  assert.equal(f.db.prepare('SELECT count(*) AS n FROM steward_reworks').get().n, 0);

  // 7) 移动端/远端令牌一律 403 且不暴露 stewardRework
  const ch = f.tokens.createPairingChallenge({ scope: 'mobile_cockpit' });
  const { token: mobToken } = f.tokens.redeemPairingChallenge({ code: ch.code, deviceName: 'iPhone', platform: 'ios', scope: 'mobile_cockpit' });
  assert.equal((await f.request('/health', undefined, mobToken)).body.capabilities.stewardRework, undefined);
  assert.equal((await f.request(`/steward/mandates/${m.id}/rework`, undefined, mobToken)).status, 403);

  // 8) 已结案工作不强开新会话；显式 follow-up 无派发权返回 403，授权派发后创建关联新任务
  f.store.runInTransaction(() => {
    f.db.prepare("UPDATE work_items SET status = 'completed' WHERE id = ?").run(s.item.id);
    f.db.prepare("UPDATE stage_tasks SET status = 'completed' WHERE id = ?").run(s.stage.id);
  });
  const closedRework = await tryRework();
  assert.equal(closedRework.body.dispatched, false);
  assert.equal(closedRework.body.view.blockedReason, 'already_closed');

  const noDispatchPerm = await f.post('/steward/rework/follow-up', {
    requestId: randomUUID(), version: 2, sourceWorkItemId: s.item.id, instruction: '补充边界兼容',
  });
  assert.equal(noDispatchPerm.status, 403);

  // 授予 relay 派发权限并允许本地 git 目录（模拟 isGitRepo）后，显式新授权关联原成果
  t.mock.method(f.local, 'inspectProjectGit', () => ({ pathExists: true, isGitRepo: true, branches: [] }));
  await f.request('/steward/settings', {
    version: 2, dispatchProjectIds: ['relay'], dispatchPolicies: [{ projectId: 'relay', allowedEngines: ['codex'] }],
  });
  const followUpOk = await f.post('/steward/rework/follow-up', {
    requestId: randomUUID(), version: 3, sourceWorkItemId: s.item.id, instruction: '补充边界兼容',
  });
  assert.equal(followUpOk.status, 200);
  assert.equal(followUpOk.body.sourceWorkItemId, s.item.id);
  assert.match(followUpOk.body.message.text, new RegExp(s.item.id));
  assert.equal(followUpOk.body.message.dispatches?.length, 1, '已结案新授权修正必须真实产生派发记录而非滞留草稿');
  assert.equal(followUpOk.body.message.dispatches[0].projectId, 'relay');
});

test('ST-07 同一失败无新证据立即止损；不同失败最多 2 次并汇报最后缺口/已尝试/建议；撤权不可见不复活', async t => {
  const f = stewardFixture(t);
  await f.listen();
  await f.request('/steward/settings', { version: 1, enabled: true, projectIds: f.ids, manageProjectIds: f.ids });
  const s = f.seed('relay', '止损验证', '交卷。\n状态：完成');
  const dir = f.registry.getById('relay').workspaceDir;

  writeSmokeTest(dir, `
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
const stage = existsSync('stage.txt') ? readFileSync('stage.txt', 'utf8').trim() : '1';
test('要求A', () => { if (stage === '1') assert.equal(1, 2, '错误A'); });
test('要求B', () => { if (stage === '2') assert.equal(1, 2, '错误B'); });
test('要求C', () => { if (stage === '3') assert.equal(1, 2, '错误C'); });
`);
  const ck = (await f.post('/steward/checks', {
    projectId: 'relay', name: '止损检', baselineSource: 'working_tree', confirmWorkingTreeDiff: true,
    testFiles: ['tests/rework-smoke.test.mjs'],
    cases: [
      { id: 'a', label: '要求A', file: 'tests/rework-smoke.test.mjs', casePath: ['要求A'] },
      { id: 'b', label: '要求B', file: 'tests/rework-smoke.test.mjs', casePath: ['要求B'] },
      { id: 'c', label: '要求C', file: 'tests/rework-smoke.test.mjs', casePath: ['要求C'] },
    ],
  })).body;
  const m = (await f.post('/steward/mandates', {
    requestId: randomUUID(), version: 2, workItemId: s.item.id, stageId: s.stage.id, attempt: 1, original: '全绿要求',
  })).body;

  // 阶段 1：错误A -> 发出第 1 次返工
  await f.post(`/steward/mandates/${m.id}/verify`, { requestId: randomUUID(), epoch: m.epoch, revision: m.revision, checkId: ck.id });
  await waitForVerification(f, m.id);
  const r1 = await f.post(`/steward/mandates/${m.id}/rework`, { requestId: randomUUID(), epoch: m.epoch, revision: m.revision });
  assert.equal(r1.body.dispatched, true);
  assert.equal(r1.body.rework.attemptIndex, 1);

  // 回合结束但代码未变（仍是错误A，无新证据） -> 立即止损（绝不发第 2 次！）
  ackLastInput(s);
  appendTurn(f, s, 't2', '试了一下没改代码。\n状态：完成');
  await f.post('/steward/rework/reconcile', {});
  const sameStop = await f.post(`/steward/mandates/${m.id}/rework`, { requestId: randomUUID(), epoch: m.epoch, revision: m.revision });
  assert.equal(sameStop.body.dispatched, false);
  assert.equal(sameStop.body.view.status, 'stopped_same_failure');
  assert.equal(sameStop.body.view.usedAttempts, 1);
  assert.match(sameStop.body.view.recommendation, /立即止损/);
  assert.match(sameStop.body.view.recommendation, /错误A/);

  // 即便改了无关文件并重跑检查，只要仍是完全相同的失败且没有新增通过项 -> 依然立即止损
  writeFileSync(join(dir, 'noop.txt'), 'touch');
  await f.post(`/steward/mandates/${m.id}/verify`, { requestId: randomUUID(), epoch: m.epoch, revision: m.revision, checkId: ck.id });
  await waitForVerification(f, m.id);
  const sameAfterNoop = await f.post(`/steward/mandates/${m.id}/rework`, { requestId: randomUUID(), epoch: m.epoch, revision: m.revision });
  assert.equal(sameAfterNoop.body.dispatched, false);
  assert.equal(sameAfterNoop.body.view.status, 'stopped_same_failure');
  assert.equal(sameAfterNoop.body.view.usedAttempts, 1);

  // 阶段 2：代码改到 stage=2（要求A通过，变为新失败错误B） -> 发出第 2 次返工
  writeFileSync(join(dir, 'stage.txt'), '2');
  await f.post(`/steward/mandates/${m.id}/verify`, { requestId: randomUUID(), epoch: m.epoch, revision: m.revision, checkId: ck.id });
  await waitForVerification(f, m.id);
  const r2 = await f.post(`/steward/mandates/${m.id}/rework`, { requestId: randomUUID(), epoch: m.epoch, revision: m.revision });
  assert.equal(r2.body.dispatched, true);
  assert.equal(r2.body.rework.attemptIndex, 2);

  // 阶段 3：代码改到 stage=3（变为新失败错误C），但已达默认 2 次上限 -> stopped_max_attempts
  ackLastInput(s);
  appendTurn(f, s, 't3', '修了B但C挂了。\n状态：完成');
  await f.post('/steward/rework/reconcile', {});
  writeFileSync(join(dir, 'stage.txt'), '3');
  await f.post(`/steward/mandates/${m.id}/verify`, { requestId: randomUUID(), epoch: m.epoch, revision: m.revision, checkId: ck.id });
  await waitForVerification(f, m.id);
  const maxStop = await f.post(`/steward/mandates/${m.id}/rework`, { requestId: randomUUID(), epoch: m.epoch, revision: m.revision });
  assert.equal(maxStop.body.dispatched, false);
  assert.equal(maxStop.body.view.status, 'stopped_max_attempts');
  assert.equal(maxStop.body.view.usedAttempts, 2);
  assert.equal(maxStop.body.view.maxAttempts, 2);
  assert.equal(maxStop.body.view.attemptedActions.length, 2);
  assert.match(maxStop.body.view.recommendation, /上限.*2\/2/);
  assert.match(maxStop.body.view.recommendation, /错误C/);

  // 撤权后不可见，重授权后不复活旧返工状态，但不可变历史行保留用于审计
  await f.request('/steward/settings', { version: 2, projectIds: ['armil'], manageProjectIds: ['armil'] });
  assert.equal((await f.request(`/steward/mandates/${m.id}/rework`)).status, 404);
  assert.equal(f.db.prepare('SELECT count(*) AS n FROM steward_reworks').get().n, 2);
  await f.request('/steward/settings', { version: 3, projectIds: f.ids, manageProjectIds: f.ids });
  assert.equal((await f.request(`/steward/mandates/${m.id}/rework`)).status, 404);
});

test('ST-07 红队回归：全局暂停 TOCTOU、预写取消不锁死重发、运行期对账不误杀在途、queue_promoted 崩溃回滚、getView 撤权不写库与未授权项目零泄露', async t => {
  const f = stewardFixture(t);
  await f.listen();
  assert.equal((await f.request('/intake/settings', { maxConcurrentSessions: 1, maxConcurrentPerProject: 1, paused: false })).status, 200);
  await f.request('/steward/settings', { version: 1, enabled: true, projectIds: ['relay'], manageProjectIds: ['relay'] });

  const sRelay = f.seed('relay', '红队并发守卫', '交卷。\n状态：完成');
  const sDeskUnauth = f.seed('desk', '未授权项目会话', '进行中');
  const dir = f.registry.getById('relay').workspaceDir;
  writeSmokeTest(dir, `import test from 'node:test'; import assert from 'node:assert/strict'; test('必检', () => { assert.equal(1, 2, 'boom'); });`);
  const ck = (await f.post('/steward/checks', {
    projectId: 'relay', name: '红队检', baselineSource: 'working_tree', confirmWorkingTreeDiff: true,
    testFiles: ['tests/rework-smoke.test.mjs'],
    cases: [{ id: 'c1', label: '必检', file: 'tests/rework-smoke.test.mjs', casePath: ['必检'] }],
  })).body;
  const m = (await f.post('/steward/mandates', {
    requestId: randomUUID(), version: 2, workItemId: sRelay.item.id, stageId: sRelay.stage.id, attempt: 1, original: '修好红队必检',
  })).body;
  await f.post(`/steward/mandates/${m.id}/verify`, { requestId: randomUUID(), epoch: m.epoch, revision: m.revision, checkId: ck.id });
  await waitForVerification(f, m.id);

  // P1-5 未授权项目 follow-up 必须先报 403，绝不先暴露原会话是否结案
  const unauthFollow = await f.post('/steward/rework/follow-up', {
    requestId: randomUUID(), version: 2, sourceWorkItemId: sDeskUnauth.item.id, instruction: '探测是否结案',
  });
  assert.equal(unauthFollow.status, 403);

  // P1-1 + P1-2：在 sendInput 内部 await liveState 空窗期全局暂停 -> assertBeforeWrite 拦截并返回 409，随后解除暂停用新 requestId 仍可正常触发（绝不锁死 actionKey）
  const origLiveState = f.local.liveState.bind(f.local);
  let pauseOnSend = true;
  let calls = 0;
  t.mock.method(f.local, 'liveState', async stage => {
    calls++;
    const res = await origLiveState(stage);
    // 第 2 次调用在 sendInput 内部（assertBeforeWrite 之前）
    if (pauseOnSend && calls === 2) {
      pauseOnSend = false;
      await f.request('/intake/settings', { paused: true });
    }
    return res;
  });
  const blockedMidFlight = await f.post(`/steward/mandates/${m.id}/rework`, { requestId: randomUUID(), epoch: m.epoch, revision: m.revision });
  assert.equal(blockedMidFlight.status, 409);
  assert.equal(new AttemptInbox(sRelay.dir).inputs().length, 0, '全局暂停 TOCTOU 绝不可写入 inbox');
  assert.equal(f.db.prepare('SELECT count(*) AS n FROM steward_continuation_slots').get().n, 0);

  // 恢复全局暂停后，同一缺口使用新 requestId 必须能成功发起第 1 次返工（P1-2 不锁死）
  t.mock.restoreAll();
  assert.equal((await f.request('/intake/settings', { paused: false })).status, 200);

  // P1-3 链路 A：模拟在途 await liveState 期间并发调 POST /steward/rework/reconcile -> 绝不误杀本在途 pending
  let reconcileDuringSend = true;
  let calls2 = 0;
  let reconcileRes;
  t.mock.method(f.local, 'liveState', async stage => {
    calls2++;
    const res = await origLiveState(stage);
    if (reconcileDuringSend && calls2 === 2) {
      reconcileDuringSend = false;
      reconcileRes = await f.post('/steward/rework/reconcile', {});
    }
    return res;
  });
  const okAfterCancel = await f.post(`/steward/mandates/${m.id}/rework`, { requestId: randomUUID(), epoch: m.epoch, revision: m.revision });
  assert.equal(okAfterCancel.status, 200);
  assert.equal(okAfterCancel.body.dispatched, true);
  assert.equal(okAfterCancel.body.rework.attemptIndex, 1);
  assert.equal(reconcileRes.status, 200);
  assert.equal(reconcileRes.body.cancelled, 0, '运行期 /rework/reconcile 不得误杀在途 pending');
  t.mock.restoreAll();

  // P1-3 链路 B：queue_promoted 崩溃前未写 inbox -> 对账必须取消 pending 并把队列行回滚为 awaiting_human
  f.db.prepare(`INSERT INTO session_intake_queue
    (id, idempotency_key, title, goal, project_id, work_item_id, stage_id, status, priority_rank, created_by, created_at, updated_at)
    VALUES ('iq-crash', 'ext:crash-q', ?, ?, 'relay', ?, ?, 'running', 100, 'admin', ?, ?)`)
    .run(sRelay.item.title, sRelay.item.goal, sRelay.item.id, sRelay.stage.id, sRelay.item.createdAt, sRelay.item.updatedAt);
  const crashKey = `steward:rework:${m.id}:r1:a2:crashsim`;
  f.db.prepare("INSERT INTO steward_actions (action_key, mandate_id, epoch, revision, attempt, state) VALUES (?, ?, ?, ?, 1, 'pending')")
    .run(crashKey, m.id, m.epoch, m.revision);
  f.db.prepare(`INSERT INTO steward_reworks (
    id, mandate_id, project_id, read_generation, access_generation, work_item_id, stage_id,
    attempt, round_number, epoch, mandate_revision, attempt_index, max_attempts,
    action_key, client_message_id, request_id, mode, slot_source, queue_item_id, target_summary,
    target_requirements_json, preserved_constraints_json, failure_fingerprint, evidence_fingerprint,
    artifact_version, per_check_versions_json, triggered_evidence_ids_json, prompt_text,
    state, error, created_at, updated_at
  ) VALUES ('rw-crash', ?, 'relay', 1, 1, ?, ?, 1, 1, ?, ?, 2, 2, ?, ?, 'req-crash', 'fix', 'queue_promoted', 'iq-crash', '必检',
    '["必检"]', '[]', 'fp-c', 'efp-c', 'av-c', '{}', '[]', 'fix', 'pending', '', ?, ?)`)
    .run(m.id, sRelay.item.id, sRelay.stage.id, m.epoch, m.revision, crashKey, crashKey, sRelay.item.createdAt, sRelay.item.updatedAt);
  const recCrash = await f.post('/steward/rework/reconcile', {});
  assert.equal(recCrash.status, 200);
  assert.equal(recCrash.body.cancelled, 1);
  assert.equal(f.db.prepare("SELECT status FROM session_intake_queue WHERE id = 'iq-crash'").get().status, 'awaiting_human');

  // P1-4：getView 异步 await 期间撤权 -> 必须返回 403 且绝不回写 steward_rework_status
  let revokeInGetView = true;
  t.mock.method(f.local, 'liveState', async stage => {
    const res = await origLiveState(stage);
    if (revokeInGetView) {
      revokeInGetView = false;
      await f.request('/steward/settings', { version: 2, projectIds: [], manageProjectIds: [] });
    }
    return res;
  });
  const beforeStatusAt = f.db.prepare('SELECT updated_at FROM steward_rework_status WHERE mandate_id = ?').get(m.id)?.updated_at;
  const revokedView = await f.request(`/steward/mandates/${m.id}/rework`);
  assert.equal(revokedView.status, 403);
  const afterStatusAt = f.db.prepare('SELECT updated_at FROM steward_rework_status WHERE mandate_id = ?').get(m.id)?.updated_at;
  assert.equal(afterStatusAt, beforeStatusAt, 'getView 撤权后绝不可覆写 steward_rework_status');
});
