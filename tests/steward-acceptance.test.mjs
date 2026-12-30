import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { appendFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';
import { AttemptInbox } from '../src/task-center/live-input.ts';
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

function writeTestFile(dir, rel, body) {
  mkdirSync(join(dir, 'tests'), { recursive: true });
  writeFileSync(join(dir, rel), body);
}

function appendTurn(f, s, turnId, text) {
  const log = stageLogPath(join(f.root, 'data'), s.stage.id, 1);
  appendFileSync(log, [
    { method: 'turn/started', params: { turn: { id: turnId } } },
    { method: 'item/completed', params: { turnId, item: { id: `ans-${turnId}`, type: 'agentMessage', text } } },
    { method: 'turn/completed', params: { turn: { id: turnId, status: 'completed' } } },
  ].map(r => JSON.stringify(r) + '\n').join(''));
  f.local.notifySessionChange(s.stage.id, { immediate: true });
}

test('ST-08 可收窄代验授权、多事实门禁、活跃验收 202!=完成、保全回查与撤权不复活', async t => {
  const f = stewardFixture(t);
  await f.listen();
  const sRelay = f.seed('relay', '修审批重启重复', '已修好并跑通检查。\n状态：完成');
  const relayDir = f.registry.getById('relay').workspaceDir;

  // 1) 未授权 manage 时不能单独开 accept
  const badAuth = await f.request('/steward/settings', {
    version: 1, enabled: true, projectIds: ['relay'], manageProjectIds: [], acceptProjectIds: ['relay'],
  });
  assert.equal(badAuth.status, 400);

  await f.request('/steward/settings', { version: 1, enabled: true, projectIds: f.ids, manageProjectIds: ['relay'] });

  // 写入一个可黑盒通过的检查
  writeTestFile(relayDir, 'tests/acc-ok.test.mjs', `
import test from 'node:test';
import assert from 'node:assert/strict';
test('已答不再问', () => { assert.equal(1 + 1, 2); });
test('未答仍可操作', () => { assert.equal(2 + 2, 4); });
`);
  const ck = (await f.post('/steward/checks', {
    projectId: 'relay', name: '重启审批黑盒检查', baselineSource: 'working_tree', confirmWorkingTreeDiff: true,
    testFiles: ['tests/acc-ok.test.mjs'],
    cases: [
      { id: 'c1', label: '已答不再问', file: 'tests/acc-ok.test.mjs', casePath: ['已答不再问'] },
      { id: 'c2', label: '未答仍可操作', file: 'tests/acc-ok.test.mjs', casePath: ['未答仍可操作'] },
    ],
  })).body;
  const m = (await f.post('/steward/mandates', {
    requestId: randomUUID(), version: 2, workItemId: sRelay.item.id, stageId: sRelay.stage.id,
    attempt: 1, original: '已答不再问，未答仍可操作',
  })).body;

  // 仅 review 状态、未授权代验 -> 绝不可代验
  const noAuth = await f.post(`/steward/mandates/${m.id}/accept`, {
    requestId: randomUUID(), epoch: m.epoch, revision: m.revision,
  });
  assert.equal(noAuth.status, 403);

  // 开启 relay 代验授权，但尚未跑检查 -> blocked (not_verified)
  await f.request('/steward/settings', { version: 2, acceptProjectIds: ['relay'] });
  const beforeCheck = await f.post(`/steward/mandates/${m.id}/accept`, {
    requestId: randomUUID(), epoch: m.epoch, revision: m.revision,
  });
  assert.equal(beforeCheck.status, 200);
  assert.equal(beforeCheck.body.accepted, false);
  assert.equal(beforeCheck.body.view.blockedReason, 'not_verified');

  // 运行受信检查并全绿，但若存在主观项 -> 必须等待人工确认（subjective_requires_human）
  await f.request(`/steward/mandates/${m.id}/requirements`, {
    epoch: m.epoch, revision: m.revision,
    items: [
      { label: '已答不再问', kind: 'objective', checkId: ck.id, caseId: 'c1' },
      { label: '未答仍可操作', kind: 'objective', checkId: ck.id, caseId: 'c2' },
      { label: '视觉间距手感自然', kind: 'subjective' },
    ],
  }, f.admin, 'PUT');
  await f.post(`/steward/mandates/${m.id}/verify`, { requestId: randomUUID(), epoch: m.epoch, revision: m.revision, checkId: ck.id });
  await waitForVerification(f, m.id);
  const subjBlock = await f.post(`/steward/mandates/${m.id}/accept`, {
    requestId: randomUUID(), epoch: m.epoch, revision: m.revision,
  });
  assert.equal(subjBlock.body.accepted, false);
  assert.equal(subjBlock.body.view.blockedReason, 'subjective_requires_human');

  // 去掉主观项并重跑黑盒检查 -> 满足全部客观门槛；但若有活跃协作子任务 -> 必须拒绝且绝不杀子任务
  await f.request(`/steward/mandates/${m.id}/requirements`, {
    epoch: m.epoch, revision: m.revision,
    items: [
      { label: '已答不再问', kind: 'objective', checkId: ck.id, caseId: 'c1' },
      { label: '未答仍可操作', kind: 'objective', checkId: ck.id, caseId: 'c2' },
    ],
  }, f.admin, 'PUT');
  await f.post(`/steward/mandates/${m.id}/verify`, { requestId: randomUUID(), epoch: m.epoch, revision: m.revision, checkId: ck.id });
  const evOk = await waitForVerification(f, m.id);
  assert.equal(evOk.verdict, 'verified');

  // 注入一个活跃子任务：管家必须 fail-closed 拒绝，绝不停止子任务
  const child = f.seed('relay', '子任务', undefined, sRelay.item.id);
  const now = new Date().toISOString();
  f.db.prepare(`INSERT INTO session_delegations
    (id, parent_work_item_id, parent_stage_id, parent_attempt, parent_round_number, chain_id, chain_seq, depth,
     child_work_item_id, child_stage_id, target_agent_id, target_engine, effective_permission_mode,
     mode, title, instruction, client_request_id, status, created_at)
    VALUES ('del-1', ?, ?, 1, 1, 'ch-1', 1, 1, ?, ?, 'codex', 'codex', 'auto', 'readonly', '复核', '检查', 'cr-1', 'running', ?)`)
    .run(sRelay.item.id, sRelay.stage.id, child.item.id, child.stage.id, now);
  const delBlocked = await f.post(`/steward/mandates/${m.id}/accept`, {
    requestId: randomUUID(), epoch: m.epoch, revision: m.revision,
  });
  assert.equal(delBlocked.body.accepted, false);
  assert.equal(delBlocked.body.view.blockedReason, 'active_delegations');
  assert.equal(f.db.prepare("SELECT status FROM session_delegations WHERE id = 'del-1'").get().status, 'running');
  f.db.prepare("UPDATE session_delegations SET status = 'completed' WHERE id = 'del-1'").run();

  // 正式触发活跃会话管家代验：先保全摘要，写 local.json.acceptedBy='steward'，不伪造人工介入，202 落为 accepted（非 completed）
  const reqId = randomUUID();
  const acc1 = await f.post(`/steward/mandates/${m.id}/accept`, {
    requestId: reqId, epoch: m.epoch, revision: m.revision,
  });
  assert.equal(acc1.status, 200);
  assert.equal(acc1.body.accepted, true);
  assert.equal(acc1.body.completed, false, '活跃会话 202 仅受理关闭，0 退出完成前不可标 completed');
  assert.equal(acc1.body.record.actor, 'steward');
  assert.equal(acc1.body.record.outcome, 'accepted');
  assert.equal(acc1.body.view.status, 'accepting');
  assert.equal(acc1.body.view.stats.autoAccepted, 0);
  assert.equal(acc1.body.view.stats.acceptingInFlight, 1);
  assert.equal(f.db.prepare('SELECT count(*) AS n FROM interventions').get().n, 0, '绝不冒充人工介入');
  assert.equal(f.db.prepare('SELECT state FROM steward_mandates WHERE id = ?').get(m.id).state, 'tracking', 'P0-1：UserPriority 不得因 acceptedAt 误暂停托管');

  const localJson = JSON.parse(readFileSync(join(sRelay.dir, 'local.json'), 'utf8'));
  assert.equal(localJson.acceptedBy, 'steward');
  assert.equal(localJson.acceptedActionKey, acc1.body.record.actionKey);

  // 同 requestId 幂等重放
  const replay = await f.post(`/steward/mandates/${m.id}/accept`, {
    requestId: reqId, epoch: m.epoch, revision: m.revision,
  });
  assert.equal(replay.status, 200);
  assert.equal(replay.body.replayed, true);

  // 模拟进程 0 退出后 finishStage 完成：同事务升级为 completed、托管转为 released、autoAccepted = 1
  const finished = f.store.completeStage(sRelay.stage.id, 'fixture', '已修好并跑通检查。');
  assert.equal(finished, true);
  assert.equal(f.db.prepare('SELECT state FROM steward_mandates WHERE id = ?').get(m.id).state, 'released');

  // 模拟 Worktree 已卸载（删除工作区文件）后仍可完整回查保全的验收依据
  rmSync(relayDir, { recursive: true, force: true });
  mkdirSync(relayDir, { recursive: true });
  const afterUnload = await f.request(`/steward/mandates/${m.id}/acceptance`);
  assert.equal(afterUnload.status, 200);
  assert.equal(afterUnload.body.status, 'completed');
  assert.equal(afterUnload.body.latest.actor, 'steward');
  assert.equal(afterUnload.body.latest.preservedSummary.requirements.length, 2);
  assert.ok(afterUnload.body.latest.preservedSummary.evidenceIds.length >= 1);
  assert.equal(afterUnload.body.stats.autoAccepted, 1);
  assert.equal(afterUnload.body.stats.acceptingInFlight, 0);

  const listAll = await f.request('/steward/acceptances');
  assert.equal(listAll.status, 200);
  assert.equal(listAll.body.items.length, 1);
  assert.equal(listAll.body.stats.autoAccepted, 1);

  // 撤权 manage/read 后历史依据彻底不可见，重授权后不复活
  await f.request('/steward/settings', { version: 3, projectIds: ['armil'], manageProjectIds: [] });
  assert.equal((await f.request(`/steward/mandates/${m.id}/acceptance`)).status, 404);
  assert.equal((await f.request('/steward/acceptances')).body.items.length, 0);
  await f.request('/steward/settings', { version: 4, projectIds: f.ids, manageProjectIds: ['relay'], acceptProjectIds: ['relay'] });
  assert.equal((await f.request(`/steward/mandates/${m.id}/acceptance`)).status, 404);
  assert.equal((await f.request('/steward/acceptances')).body.items.length, 0);
});

test('ST-08 休眠会话验收、Worktree 已卸载阻断、非零退出/重启对账不卡死且绝不伪报完成', async t => {
  const f = stewardFixture(t);
  await f.listen();
  await f.request('/steward/settings', { version: 1, enabled: true, projectIds: f.ids, manageProjectIds: f.ids, acceptProjectIds: f.ids });

  const makeVerifiedCheck = async (projId, name) => {
    const dir = f.registry.getById(projId).workspaceDir;
    writeTestFile(dir, 'tests/parked-ok.test.mjs', `import test from 'node:test'; import assert from 'node:assert/strict'; test('必检', () => { assert.equal(1, 1); });`);
    return (await f.post('/steward/checks', {
      projectId: projId, name, baselineSource: 'working_tree', confirmWorkingTreeDiff: true,
      testFiles: ['tests/parked-ok.test.mjs'],
      cases: [{ id: 'c1', label: '必检', file: 'tests/parked-ok.test.mjs', casePath: ['必检'] }],
    })).body;
  };

  // 1) 休眠会话：先模拟 worktreeState='unloaded' -> 必须返回 worktree_unloaded 阻断
  const sParked = f.seed('desk', '休眠会话验收', '已完成。\n状态：完成');
  const ckD = await makeVerifiedCheck('desk', '丙检');
  const mParked = (await f.post('/steward/mandates', {
    requestId: randomUUID(), version: 2, workItemId: sParked.item.id, stageId: sParked.stage.id, attempt: 1, original: '休眠必检',
  })).body;
  await f.post(`/steward/mandates/${mParked.id}/verify`, { requestId: randomUUID(), epoch: mParked.epoch, revision: mParked.revision, checkId: ckD.id });
  await waitForVerification(f, mParked.id);

  // 将会话设为休眠态（needs_attention + local.json.parkedAt）
  const localPath = join(sParked.dir, 'local.json');
  const rec = JSON.parse(readFileSync(localPath, 'utf8'));
  writeFileSync(localPath, JSON.stringify({ ...rec, parkedAt: new Date().toISOString(), parkedReason: 'idle', worktreeState: 'unloaded' }));
  f.store.markNeedsAttention(sParked.stage.id, 'fixture', '空闲休眠');
  f.local.notifySessionChange(sParked.stage.id, { immediate: true });

  const unloadedRes = await f.post(`/steward/mandates/${mParked.id}/accept`, {
    requestId: randomUUID(), epoch: mParked.epoch, revision: mParked.revision,
  });
  assert.equal(unloadedRes.body.accepted, false);
  assert.equal(unloadedRes.body.view.blockedReason, 'worktree_unloaded');

  // 恢复挂载状态（mounted）后，休眠会话经共享服务原子提交 acceptParkedSession -> 立即 completed
  writeFileSync(localPath, JSON.stringify({ ...rec, parkedAt: new Date().toISOString(), parkedReason: 'idle', worktreeState: 'mounted' }));
  f.local.notifySessionChange(sParked.stage.id, { immediate: true });
  const parkedAcc = await f.post(`/steward/mandates/${mParked.id}/accept`, {
    requestId: randomUUID(), epoch: mParked.epoch, revision: mParked.revision,
  });
  assert.equal(parkedAcc.status, 200);
  assert.equal(parkedAcc.body.accepted, true, JSON.stringify(parkedAcc.body.view));
  assert.equal(parkedAcc.body.completed, true);
  assert.equal(parkedAcc.body.record.outcome, 'completed');
  assert.equal(f.store.getStageTask(sParked.stage.id).status, 'completed');
  assert.equal(f.db.prepare('SELECT count(*) AS n FROM interventions').get().n, 0);

  // 2) 活跃会话验收后落入 needs_attention（模拟非零退出） -> outcome 诚实变为 failed，绝不卡死在 accepted 或伪报 completed
  const sFail = f.seed('armil', '异常退出验收', '交卷。\n状态：完成');
  const ckA = await makeVerifiedCheck('armil', '甲检');
  const mFail = (await f.post('/steward/mandates', {
    requestId: randomUUID(), version: 2, workItemId: sFail.item.id, stageId: sFail.stage.id, attempt: 1, original: '甲必检',
  })).body;
  await f.post(`/steward/mandates/${mFail.id}/verify`, { requestId: randomUUID(), epoch: mFail.epoch, revision: mFail.revision, checkId: ckA.id });
  await waitForVerification(f, mFail.id);
  const accFail = await f.post(`/steward/mandates/${mFail.id}/accept`, {
    requestId: randomUUID(), epoch: mFail.epoch, revision: mFail.revision,
  });
  assert.equal(accFail.body.record.outcome, 'accepted');
  f.store.markNeedsAttention(sFail.stage.id, 'fixture', '退出码非 0');
  const recRow = f.db.prepare('SELECT outcome, error FROM steward_acceptances WHERE id = ?').get(accFail.body.record.id);
  assert.equal(recRow.outcome, 'failed');
  assert.match(recRow.error, /退出码非 0/);

  // 3) 崩溃恢复：pending 行已写磁盘 acceptedActionKey -> 对账回填为 accepted；未写磁盘 -> 取消 pending
  const sCrash = f.seed('relay', '崩溃恢复测试', '交卷。\n状态：完成');
  const mCrash = (await f.post('/steward/mandates', {
    requestId: randomUUID(), version: 2, workItemId: sCrash.item.id, stageId: sCrash.stage.id, attempt: 1, original: '崩溃必检',
  })).body;
  const crashActionKey = `steward:accept:${mCrash.id}:r1:e1:crash123`;
  const crashRec = JSON.parse(readFileSync(join(sCrash.dir, 'local.json'), 'utf8'));
  writeFileSync(join(sCrash.dir, 'local.json'), JSON.stringify({ ...crashRec, acceptedAt: new Date().toISOString(), acceptedBy: 'steward', acceptedActionKey: crashActionKey }));
  f.db.prepare("INSERT INTO steward_actions (action_key, mandate_id, epoch, revision, attempt, state) VALUES (?, ?, 1, 1, 1, 'pending')").run(crashActionKey, mCrash.id);
  f.db.prepare(`INSERT INTO steward_acceptances (
    id, mandate_id, project_id, read_generation, manage_generation, accept_generation,
    work_item_id, stage_id, attempt, round_number, mandate_epoch, mandate_revision,
    action_key, request_id, actor, outcome, created_at, updated_at
  ) VALUES ('acc-crash', ?, 'relay', 1, 1, 1, ?, ?, 1, 1, 1, 1, ?, 'req-crash', 'steward', 'pending', ?, ?)`)
    .run(mCrash.id, sCrash.item.id, sCrash.stage.id, crashActionKey, sCrash.item.createdAt, sCrash.item.updatedAt);
  const recOut = await f.post('/steward/acceptance/reconcile', {});
  assert.equal(recOut.status, 200);
  assert.equal(recOut.body.backfilled, 1);
  assert.equal(f.db.prepare("SELECT outcome FROM steward_acceptances WHERE id = 'acc-crash'").get().outcome, 'accepted');
});

test('ST-08 人工先结案如实标 human_accepted 不追写管家通过；原人类验收语义不变；移动端 403；端到端「补证一次→自动结案」', async t => {
  const f = stewardFixture(t);
  await f.listen();
  await f.request('/steward/settings', { version: 1, enabled: true, projectIds: f.ids, manageProjectIds: f.ids, acceptProjectIds: f.ids });

  // 1) 人工走原 POST /stages/:id/accept?attempt=1 验收 -> 语义完全不变（202、写 interventions、local.json.acceptedBy='human'）
  const sHuman = f.seed('armil', '人工自行验收', '已完成。\n状态：完成');
  const mHuman = (await f.post('/steward/mandates', {
    requestId: randomUUID(), version: 2, workItemId: sHuman.item.id, stageId: sHuman.stage.id, attempt: 1, original: '人工验收',
  })).body;
  const wrongAttempt = await f.post(`/stages/${sHuman.stage.id}/accept?attempt=99`, {});
  assert.equal(wrongAttempt.status, 409);
  const humanOk = await f.post(`/stages/${sHuman.stage.id}/accept?attempt=1`, {});
  assert.equal(humanOk.status, 202);
  assert.equal(humanOk.body.accepted, true);
  assert.equal(f.db.prepare("SELECT count(*) AS n FROM interventions WHERE stage_id = ? AND category = 'acceptance' AND actor = 'admin'").get(sHuman.stage.id).n, 1);
  assert.equal(JSON.parse(readFileSync(join(sHuman.dir, 'local.json'), 'utf8')).acceptedBy, 'human');

  // 管家视图与代验接口必须诚实报告 human_accepted，绝不追写 steward 验证通过
  const humanView = await f.request(`/steward/mandates/${mHuman.id}/acceptance`);
  assert.equal(humanView.status, 200);
  assert.equal(humanView.body.status, 'human_accepted');
  assert.equal(humanView.body.stats.autoAccepted, 0);

  // 2) 移动端令牌隔离：/health 不暴露 stewardAccept，所有代验路由 403
  const ch = f.tokens.createPairingChallenge({ scope: 'mobile_cockpit' });
  const { token: mobToken } = f.tokens.redeemPairingChallenge({ code: ch.code, deviceName: 'iPhone', platform: 'ios', scope: 'mobile_cockpit' });
  assert.equal((await f.request('/health', undefined, mobToken)).body.capabilities.stewardAccept, undefined);
  assert.equal((await f.request('/steward/acceptances', undefined, mobToken)).status, 403);
  assert.equal((await f.post(`/steward/mandates/${mHuman.id}/accept`, { requestId: randomUUID(), epoch: 1, revision: 1 }, mobToken)).status, 403);

  // 3) 里程碑串联：「交代一次、补证一次（ST-07）、重验通过（ST-06）、授权内自主结案（ST-08）」
  const sMilestone = f.seed('relay', '端到端里程碑任务', '已完成部分。\n状态：完成');
  const relayDir = f.registry.getById('relay').workspaceDir;
  writeTestFile(relayDir, 'tests/milestone.test.mjs', `
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
test('已答不再问', () => { assert.equal(1, 1); });
test('未答仍可操作', (ctx) => { if (!existsSync('proof-ready.txt')) ctx.skip('待补证'); });
`);
  const ck = (await f.post('/steward/checks', {
    projectId: 'relay', name: '里程碑黑盒检', baselineSource: 'working_tree', confirmWorkingTreeDiff: true,
    testFiles: ['tests/milestone.test.mjs'],
    cases: [
      { id: 'c1', label: '已答不再问', file: 'tests/milestone.test.mjs', casePath: ['已答不再问'] },
      { id: 'c2', label: '未答仍可操作', file: 'tests/milestone.test.mjs', casePath: ['未答仍可操作'] },
    ],
  })).body;
  const m = (await f.post('/steward/mandates', {
    requestId: randomUUID(), version: 2, workItemId: sMilestone.item.id, stageId: sMilestone.stage.id, attempt: 1, original: '已答不再问且未答仍可操作',
  })).body;

  // 第一轮：漏测 -> 不能结案 -> 定向补证 1 次
  await f.post(`/steward/mandates/${m.id}/verify`, { requestId: randomUUID(), epoch: m.epoch, revision: m.revision, checkId: ck.id });
  await waitForVerification(f, m.id);
  const blockedFirst = await f.post(`/steward/mandates/${m.id}/accept`, { requestId: randomUUID(), epoch: m.epoch, revision: m.revision });
  assert.equal(blockedFirst.body.accepted, false);
  const rw = await f.post(`/steward/mandates/${m.id}/rework`, { requestId: randomUUID(), epoch: m.epoch, revision: m.revision });
  assert.equal(rw.body.dispatched, true);
  assert.equal(rw.body.rework.mode, 'supplement_evidence');

  // 第二轮：补齐证据 -> 落定 -> 重验全绿 -> 管家自动结案 -> 0 退出完成 -> 自动动作计数准确
  const inbox = new AttemptInbox(sMilestone.dir);
  const lastIn = inbox.inputs().at(-1);
  writeFileSync(join(sMilestone.dir, 'receipts', 'ack.json'), JSON.stringify({ seq: lastIn.seq }));
  writeFileSync(join(relayDir, 'proof-ready.txt'), 'ok');
  appendTurn(f, sMilestone, 't2', '已补齐未答审批测试。\n状态：完成');
  await f.post('/steward/rework/reconcile', {});
  await f.post(`/steward/mandates/${m.id}/verify`, { requestId: randomUUID(), epoch: m.epoch, revision: m.revision, checkId: ck.id });
  const ev2 = await waitForVerification(f, m.id);
  assert.equal(ev2.verdict, 'verified');

  const acc2 = await f.post(`/steward/mandates/${m.id}/accept`, { requestId: randomUUID(), epoch: m.epoch, revision: m.revision });
  assert.equal(acc2.body.accepted, true);
  assert.equal(f.store.completeStage(sMilestone.stage.id, 'fixture', '已补齐未答审批测试。'), true);

  const finalView = await f.request(`/steward/mandates/${m.id}/acceptance`);
  assert.equal(finalView.body.status, 'completed');
  assert.equal(finalView.body.stats.autoReworked, 1);
  assert.equal(finalView.body.stats.autoAccepted, 1);
  // 人工介入数仅包含前面 sHuman 的 1 次，绝不包含 sMilestone 的管家返工与管家代验
  assert.equal(f.db.prepare('SELECT count(*) AS n FROM interventions WHERE work_item_id = ?').get(sMilestone.item.id).n, 0);
});

test('ST-08 红队回归：beforeCommit 树漂移 TOCTOU 拦截、onAcceptedRecorded 防触发器误取消、autoAnswered 撤权不复活与保全脱敏', async t => {
  const f = stewardFixture(t);
  await f.listen();
  await f.request('/steward/settings', { version: 1, enabled: true, projectIds: f.ids, manageProjectIds: ['relay'], acceptProjectIds: ['relay'] });
  const s = f.seed('relay', '红队防篡改', '已完成，令牌 Bearer eyJhbGciOiJIUzI1NiJ9.secretpayload123456 已验证。\n状态：完成');
  const dir = f.registry.getById('relay').workspaceDir;
  writeTestFile(dir, 'tests/rt-acc.test.mjs', `import test from 'node:test'; import assert from 'node:assert/strict'; test('通过', () => { assert.equal(1, 1); });`);
  const ck = (await f.post('/steward/checks', {
    projectId: 'relay', name: '红队黑盒检', baselineSource: 'working_tree', confirmWorkingTreeDiff: true,
    testFiles: ['tests/rt-acc.test.mjs'],
    cases: [{ id: 'c1', label: '通过', file: 'tests/rt-acc.test.mjs', casePath: ['通过'] }],
  })).body;
  const m = (await f.post('/steward/mandates', {
    requestId: randomUUID(), version: 2, workItemId: s.item.id, stageId: s.stage.id, attempt: 1, original: '通过',
  })).body;
  await f.post(`/steward/mandates/${m.id}/verify`, { requestId: randomUUID(), epoch: m.epoch, revision: m.revision, checkId: ck.id });
  await waitForVerification(f, m.id);

  // P1-1：模拟在锁外首次 getEvidence 返回 verified 之后、锁内 beforeCommit 重采之前工作区被写入新文件 -> 必须拦截 409，绝不验收脏工作区！
  const origDiff = f.local.diff.bind(f.local);
  let dirtyOnce = true;
  t.mock.method(f.local, 'diff', (...args) => {
    const out = origDiff(...args);
    if (dirtyOnce) {
      dirtyOnce = false;
      writeFileSync(join(dir, 'dirty-mid-accept.txt'), 'tampered');
    }
    return out;
  });
  const driftRes = await f.post(`/steward/mandates/${m.id}/accept`, { requestId: randomUUID(), epoch: m.epoch, revision: m.revision });
  assert.equal(driftRes.status, 409);
  assert.equal(JSON.parse(readFileSync(join(s.dir, 'local.json'), 'utf8')).acceptedAt, undefined, '工作区漂移绝不可落盘 acceptedAt');
  t.mock.restoreAll();

  // 重新验证脏工作区后再正常验收 -> onAcceptedRecorded 在 inbox.close 前已将 DB 标为 accepted，且 preservedSummary 脱敏 Bearer 令牌
  await f.post(`/steward/mandates/${m.id}/verify`, { requestId: randomUUID(), epoch: m.epoch, revision: m.revision, checkId: ck.id });
  await waitForVerification(f, m.id);
  const accOk = await f.post(`/steward/mandates/${m.id}/accept`, { requestId: randomUUID(), epoch: m.epoch, revision: m.revision });
  assert.equal(accOk.status, 200);
  assert.equal(accOk.body.record.outcome, 'accepted');
  assert.doesNotMatch(accOk.body.record.preservedSummary.conclusion, /secretpayload123456/);
  assert.match(accOk.body.record.preservedSummary.conclusion, /已脱敏令牌/);

  // P1-3：即使崩溃期间触发器把磁盘已落盘的记录误标 cancelled，对账按 acceptedActionKey 严格恢复为 completed
  f.store.completeStage(s.stage.id, 'fixture', '完成');
  f.db.prepare("UPDATE steward_acceptances SET outcome = 'cancelled', completed_at = NULL WHERE id = ?").run(accOk.body.record.id);
  const recRecover = await f.post('/steward/acceptance/reconcile', {});
  assert.equal(recRecover.body.completed, 1);
  assert.equal(f.db.prepare('SELECT outcome FROM steward_acceptances WHERE id = ?').get(accOk.body.record.id).outcome, 'completed');

  // P1-4：autoAnswered 必须绑定 read_generation + manage_generation，停用再启用绝不复活历史计数
  const rGen = f.db.prepare("SELECT generation FROM steward_access WHERE project_id='relay' AND purpose='read'").get().generation;
  const mGen = f.db.prepare("SELECT generation FROM steward_access WHERE project_id='relay' AND purpose='manage'").get().generation;
  f.db.prepare(`INSERT INTO steward_decision_deliveries
    (id, batch_id, request_id, identity_key, decision_kind, mode, project_id, read_generation, manage_generation, work_item_id, stage_id, attempt, topic_key, answer_preview, source_quote, status, reason, created_at)
    VALUES ('dd-1', 'b-1', 'req-dd-1', 'ik-1', 'text_question', 'auto_settled', 'relay', ?, ?, ?, ?, 1, 'tk-1', 'UTC', 'UTC', 'delivered', '', ?)`)
    .run(rGen, mGen, s.item.id, s.stage.id, s.item.createdAt);
  assert.equal((await f.request('/steward/acceptances')).body.stats.autoAnswered, 1);
  // 停用再启用（manage 新代次，read 不变）-> 旧 autoAnswered 必须为 0
  await f.request('/steward/settings', { version: 2, enabled: false });
  await f.request('/steward/settings', { version: 3, enabled: true, projectIds: f.ids, manageProjectIds: ['relay'], acceptProjectIds: ['relay'] });
  assert.equal((await f.request('/steward/acceptances')).body.stats.autoAnswered, 0);
});
