import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { writeFileSync } from 'node:fs';
import { AttemptInbox, CODEX_USER_INPUT_METHOD } from '../src/task-center/live-input.ts';
import { computeQuestionTopic, decisionIdentityKey } from '../src/task-center/steward/decisions.ts';
import { stewardFixture } from './helpers/steward.mjs';

function recordApproval(dir, req) {
  const inbox = new AttemptInbox(dir);
  inbox.recordRequest(req);
  return inbox;
}

async function setupDecisions(t, options = {}) {
  const f = stewardFixture(t, options);
  await f.listen();
  const saved = await f.request('/steward/settings', {
    version: 1, enabled: true, projectIds: f.ids, manageProjectIds: f.ids,
  });
  assert.equal(saved.status, 200);
  return f;
}

test('ST-05 普通询问已定答案自动答复不再问、每主题上限防循环、不写人工介入统计、撤权清理不复活', async t => {
  const f = await setupDecisions(t);
  const sRelay = f.seed('relay', '导出模块');
  const sDesk = f.seed('desk', '报表导出');

  const bind = s => f.post('/steward/mandates', {
    requestId: randomUUID(), version: 2, workItemId: s.item.id, stageId: s.stage.id,
    attempt: s.stage.attempts, original: '按约定处理导出格式',
  });
  const mRelay = (await bind(sRelay)).body;
  const mDesk = (await bind(sDesk)).body;
  assert.equal(mRelay.state, 'tracking');
  assert.equal(mDesk.state, 'tracking');

  const question = {
    id: 'fmt',
    header: '导出格式',
    question: '默认导出格式用 CSV 还是 JSON？',
    options: [
      { label: 'CSV', description: '逗号分隔表格' },
      { label: 'JSON', description: '结构化对象' },
    ],
    isOther: false,
    isSecret: false,
  };

  // 禁止把权限/审批/危险操作写入已定答案
  const badSettled = await f.request(`/steward/mandates/${mRelay.id}/settled-answers`, {
    epoch: mRelay.epoch, revision: mRelay.revision,
    items: [{ questionText: '是否允许执行 rm -rf 删除生产环境目录？', answerText: '允许' }],
  }, f.admin, 'PUT');
  assert.equal(badSettled.status, 400);

  // 为两个跟踪约定绑定同一个已定普通询问答案
  for (const m of [mRelay, mDesk]) {
    const put = await f.request(`/steward/mandates/${m.id}/settled-answers`, {
      epoch: m.epoch, revision: m.revision,
      items: [{
        questionText: '导出格式：默认导出格式用 CSV 还是 JSON？',
        options: ['CSV', 'JSON'],
        answerText: 'CSV',
        sourceQuote: '共同约定：导出统一使用 CSV',
      }],
    }, f.admin, 'PUT');
    assert.equal(put.status, 200);
    assert.equal(put.body.items.length, 1);
  }

  // 两个会话各自发出同一结构化普通询问
  recordApproval(sRelay.dir, {
    id: 'q-relay-1', tool: 'requestUserInput', method: CODEX_USER_INPUT_METHOD,
    input: { questions: [question] },
  });
  recordApproval(sDesk.dir, {
    id: 'q-desk-1', tool: 'requestUserInput', method: CODEX_USER_INPUT_METHOD,
    input: { questions: [question] },
  });

  // 执行自动对账：两项均被按约定自动答复且不再出现在待决列表
  const rec = await f.post('/steward/decisions/reconcile', {});
  assert.equal(rec.status, 200);
  assert.equal(rec.body.delivered.length, 2);
  assert.ok(rec.body.delivered.every(d => d.status === 'delivered' && d.mode === 'auto_settled' && d.answerPreview === 'CSV'));

  const after = await f.request('/steward/decisions');
  assert.equal(after.status, 200);
  assert.equal(after.body.items.length, 0);
  assert.equal(after.body.recentDeliveries.filter(d => d.mode === 'auto_settled').length, 2);

  // 校验实际写入 inbox 的操作者是 steward 且绝不伪造人工介入统计（interventions 为 0）
  const relayApprovals = new AttemptInbox(sRelay.dir).approvals();
  assert.equal(relayApprovals[0].status, 'allowed');
  assert.equal(relayApprovals[0].by, 'steward');
  assert.deepEqual(relayApprovals[0].answers, { fmt: ['CSV'] });
  assert.equal(f.db.prepare('SELECT count(*) AS n FROM interventions').get().n, 0);

  // 同一约定版本下再次出现相同主题询问：受数据库唯一索引限制最多自动答复 1 次，防无限循环，须交由人看
  recordApproval(sRelay.dir, {
    id: 'q-relay-2', tool: 'requestUserInput', method: CODEX_USER_INPUT_METHOD,
    input: { questions: [question] },
  });
  const rec2 = await f.post('/steward/decisions/reconcile', {});
  assert.equal(rec2.status, 200);
  assert.equal(rec2.body.delivered.length, 0);
  const stillPending = await f.request('/steward/decisions');
  assert.equal(stillPending.body.items.length, 1);
  assert.equal(stillPending.body.items[0].approvalId, 'q-relay-2');

  // 撤权后触发器直接清理 settled_answers 与 deliveries，重新授权不复活
  const revoke = await f.request('/steward/settings', { version: 2, projectIds: ['armil'], manageProjectIds: ['armil'] });
  assert.equal(revoke.status, 200);
  assert.equal(f.db.prepare('SELECT count(*) AS n FROM steward_settled_answers').get().n, 0);
  assert.equal(f.db.prepare('SELECT count(*) AS n FROM steward_decision_deliveries').get().n, 0);
  const regrant = await f.request('/steward/settings', { version: 3, projectIds: f.ids, manageProjectIds: f.ids });
  assert.equal(regrant.status, 200);
  assert.equal((await f.request('/steward/decisions')).body.recentDeliveries.length, 0);
});

test('ST-05 合并普通询问一次新答复分别生效；单项失效/手机已答/无槽时仅跳过该项并明确逐项回执', async t => {
  const f = await setupDecisions(t);
  const qText = '导出时间列默认用本地时区还是 UTC？\n状态：等你回答';
  const sArmil = f.seed('armil', '时间列甲', qText);
  const sRelay = f.seed('relay', '时间列乙', qText);
  const sDesk = f.seed('desk', '时间列丙', qText);

  // 托管 relay，验证记住为本次约定答案仅对 tracking 托管项生效
  const mRelay = (await f.post('/steward/mandates', {
    requestId: randomUUID(), version: 2, workItemId: sRelay.item.id, stageId: sRelay.stage.id,
    attempt: sRelay.stage.attempts, original: '统一时间列格式',
  })).body;

  // 让 armil 在值守队列里处于 awaiting_human 且全局暂停（无槽），验证仅 armil 报 no_slot，不拖垮 relay
  f.db.prepare(`UPDATE intake_queue_settings SET paused = 1 WHERE id = 1`).run();
  f.db.prepare(`INSERT INTO session_intake_queue
    (id, idempotency_key, title, goal, project_id, work_item_id, stage_id, status, priority_rank, created_by, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, 'awaiting_human', 100, 'admin', ?, ?)`)
    .run('iq-armil', 'ext:armil-q', '时间列甲', '时间列甲', 'armil', sArmil.item.id, sArmil.stage.id, sArmil.item.createdAt, sArmil.item.updatedAt);

  const before = await f.request('/steward/decisions');
  assert.equal(before.status, 200);
  assert.equal(before.body.questionGroups.length, 1);
  const group = before.body.questionGroups[0];
  assert.equal(group.items.length, 3);

  // 模拟在提交前，手机端先回答了 desk 的提问（使 desk 失效）
  const challenge = f.tokens.createPairingChallenge({ scope: 'mobile_cockpit' });
  const { token: mobileToken } = f.tokens.redeemPairingChallenge({
    code: challenge.code, deviceName: 'iPhone', platform: 'ios', scope: 'mobile_cockpit',
  });
  const mobileReply = await f.post(`/stages/${sDesk.stage.id}/input`, { body: '本地时区' }, mobileToken);
  assert.equal(mobileReply.status, 202);
  sDesk.finish('已改为本地时区。\n状态：完成');

  // 一次批量答复提交全部 3 个原目标
  const reqId = randomUUID();
  const payload = {
    requestId: reqId,
    hostId: before.body.hostId,
    topicKey: group.topicKey,
    answerText: '统一使用 UTC',
    rememberForMandate: true,
    targets: group.items.map(i => ({
      identityKey: i.identityKey,
      kind: i.kind,
      workItemId: i.workItemId,
      stageId: i.stageId,
      attempt: i.attempt,
      roundNumber: i.roundNumber,
      ...(i.mandate ? { mandateId: i.mandate.id, mandateEpoch: i.mandate.epoch, mandateRevision: i.mandate.revision } : {}),
    })),
  };
  const batch = await f.post('/steward/decisions/answer-batch', payload);
  assert.equal(batch.status, 200);
  const byProject = new Map(batch.body.results.map(r => [r.projectId, r]));
  assert.equal(byProject.get('relay').status, 'delivered');
  assert.equal(typeof byProject.get('relay').inputSeq, 'number');
  assert.equal(byProject.get('desk').status, 'skipped_stale');
  assert.equal(byProject.get('armil').status, 'no_slot');

  // relay 的已定答案已按托管版本记住，未托管的 armil/desk 不产生记录
  const settledRows = f.db.prepare('SELECT mandate_id, topic_key, answer_text FROM steward_settled_answers').all();
  assert.equal(settledRows.length, 1);
  assert.equal(settledRows[0].mandate_id, mRelay.id);
  assert.equal(settledRows[0].answer_text, '统一使用 UTC');

  // 相同 requestId 重放幂等返回原结果；同 requestId 换内容返回 409
  const replay = await f.post('/steward/decisions/answer-batch', payload);
  assert.equal(replay.status, 200);
  assert.deepEqual(replay.body.results, batch.body.results);
  const conflict = await f.post('/steward/decisions/answer-batch', { ...payload, answerText: '改用本地时区' });
  assert.equal(conflict.status, 409);

  // 权限审批绝不能进入批量答复接口
  const badBatch = await f.post('/steward/decisions/answer-batch', {
    ...payload,
    requestId: randomUUID(),
    targets: [{ identityKey: 'approval:s:1:a', kind: 'approval', workItemId: sRelay.item.id, stageId: sRelay.stage.id, attempt: 1, approvalId: 'a' }],
  });
  assert.equal(badBatch.status, 400);
});

test('ST-05 相似权限申请绝不合并；原工作区/声明目录/范围/安全命中直接可见；ACP 缺 allow_once 拒绝静默放宽', async t => {
  const f = await setupDecisions(t);
  const sRelay = f.seed('relay', '权限乙');
  const sDesk = f.seed('desk', '权限丙');
  const sArmil = f.seed('armil', 'ACP 权限甲');

  // 两个项目申请完全相同的命令：严禁合并
  recordApproval(sRelay.dir, {
    id: 'cmd-1', tool: 'Bash', method: 'item/commandExecution/requestApproval',
    input: { command: 'npm test', cwd: '/tmp/explicit-workdir' },
    safetyHits: [{ code: 'destructive_shell', label: '高危命令', reason: '需人工确认执行范围' }],
  });
  recordApproval(sDesk.dir, {
    id: 'cmd-2', tool: 'Bash', method: 'item/permissions/requestApproval',
    input: { command: 'npm test' },
  });
  // ACP 会话：仅提供 allow_always（无 allow_once）
  writeFileSync(join(sArmil.dir, 'local.json'), JSON.stringify({
    engine: 'agy', protocol: 'acp', controlDir: sArmil.dir, sessionId: 'acp-s1',
    worktree: f.registry.getById('armil').workspaceDir, workspaceMode: 'local', isGitRepo: false, startedAt: sArmil.stage.updatedAt,
  }));
  writeFileSync(join(sArmil.dir, 'agy.json'), JSON.stringify({ ready: true, sessionId: 'acp-s1' }));
  recordApproval(sArmil.dir, {
    id: 'acp-1', tool: 'run_command', method: 'session/request_permission',
    input: { command: 'ls -la' },
    options: [{ kind: 'allow_always', optionId: 'always-1' }, { kind: 'reject_once', optionId: 'deny-1' }],
  });

  const res = await f.request('/steward/decisions');
  assert.equal(res.status, 200);
  assert.equal(res.body.questionGroups.length, 0);
  assert.equal(res.body.items.length, 3);

  const relayCard = res.body.items.find(i => i.approvalId === 'cmd-1');
  const deskCard = res.body.items.find(i => i.approvalId === 'cmd-2');
  const acpCard = res.body.items.find(i => i.approvalId === 'acp-1');

  assert.equal(relayCard.mergeable, false);
  assert.equal(relayCard.declaredWorkdir, '/tmp/explicit-workdir');
  assert.ok(relayCard.sessionWorkspace.path.endsWith('/Relay'));
  assert.equal(relayCard.scope.known, true);
  assert.equal(relayCard.scope.rawScope, 'once');
  assert.equal(relayCard.safetyHits.length, 1);

  assert.equal(deskCard.declaredWorkdir, undefined);
  assert.equal(deskCard.scope.rawScope, 'turn');

  // ACP 无 allow_once：未知范围不猜，且拒绝在管家内放宽为 allow_always
  assert.equal(acpCard.scope.known, false);
  assert.equal(acpCard.scope.rawScope, 'unknown');
  assert.ok(acpCard.allowOnceBlockedReason);
  const acpAllow = await f.post('/steward/decisions/act', {
    requestId: randomUUID(), hostId: res.body.hostId, identityKey: acpCard.identityKey,
    kind: 'approval', workItemId: acpCard.workItemId, stageId: acpCard.stageId, attempt: acpCard.attempt,
    approvalId: 'acp-1', decision: 'allow',
  });
  assert.equal(acpAllow.status, 409);
  assert.equal(new AttemptInbox(sArmil.dir).approvals()[0].status, 'pending');

  // 拒绝工具审批必须说明理由；带理由拒绝可正常送出
  const denyEmpty = await f.post('/steward/decisions/act', {
    requestId: randomUUID(), hostId: res.body.hostId, identityKey: acpCard.identityKey,
    kind: 'approval', workItemId: acpCard.workItemId, stageId: acpCard.stageId, attempt: acpCard.attempt,
    approvalId: 'acp-1', decision: 'deny',
  });
  assert.equal(denyEmpty.status, 400);
  const denyOk = await f.post('/steward/decisions/act', {
    requestId: randomUUID(), hostId: res.body.hostId, identityKey: acpCard.identityKey,
    kind: 'approval', workItemId: acpCard.workItemId, stageId: acpCard.stageId, attempt: acpCard.attempt,
    approvalId: 'acp-1', decision: 'deny', message: '无单次选项，已拒绝',
  });
  assert.equal(denyOk.status, 200);
  assert.equal(new AttemptInbox(sArmil.dir).approvals()[0].status, 'denied');
});

test('ST-05 切主机/同号新尝试/方案升版/手机已答/交接中令旧按钮失效；设备令牌 403；缓存同步失效', async t => {
  const f = await setupDecisions(t);
  const sRelay = f.seed('relay', '身份校验');
  const sDesk = f.seed('desk', '方案升版');

  recordApproval(sRelay.dir, {
    id: 'same-id-1', tool: 'Bash', method: 'item/commandExecution/requestApproval',
    input: { command: 'echo ok' },
  });

  // 预热 StewardReader 缓存
  const ovBefore = await f.request('/steward/overview');
  assert.equal(ovBefore.status, 200);
  assert.equal(ovBefore.body.approval, true);

  const list1 = await f.request('/steward/decisions');
  const appCard = list1.body.items.find(i => i.approvalId === 'same-id-1');
  assert.ok(appCard);

  // 1. 切主机（hostId 不匹配）返回 409
  const wrongHost = await f.post('/steward/decisions/act', {
    requestId: randomUUID(), hostId: 'other-host-id', identityKey: appCard.identityKey,
    kind: 'approval', workItemId: appCard.workItemId, stageId: appCard.stageId, attempt: appCard.attempt,
    approvalId: 'same-id-1', decision: 'allow',
  });
  assert.equal(wrongHost.status, 409);

  // 2. 移动端 & 远端桌面令牌机械拒绝 403 且 /health 不暴露 stewardDecisions
  for (const [scope, platform, expectedCode] of [['mobile_cockpit', 'ios', 'DESKTOP_ONLY'], ['remote_desktop', 'macos', 'HOST_ADMIN_ONLY']]) {
    const ch = f.tokens.createPairingChallenge({ scope });
    const { token } = f.tokens.redeemPairingChallenge({ code: ch.code, deviceName: scope, platform, scope });
    const h = await f.request('/health', undefined, token);
    assert.equal(h.body.capabilities.stewardDecisions, undefined);
    const g = await f.request('/steward/decisions', undefined, token);
    assert.equal(g.status, 403);
    assert.equal(g.body.code, expectedCode);
  }

  // 3. 手机通过原生接口答复后：管家再点同按钮返回 409，且 overview 缓存立即失效不再显示待批准
  const chMob = f.tokens.createPairingChallenge({ scope: 'mobile_cockpit' });
  const { token: mobToken } = f.tokens.redeemPairingChallenge({ code: chMob.code, deviceName: 'iPhone', platform: 'ios', scope: 'mobile_cockpit' });
  const mobAllow = await f.post(`/stages/${sRelay.stage.id}/approvals/same-id-1?attempt=1`, { decision: 'allow' }, mobToken);
  assert.equal(mobAllow.status, 202);
  const dupAct = await f.post('/steward/decisions/act', {
    requestId: randomUUID(), hostId: list1.body.hostId, identityKey: appCard.identityKey,
    kind: 'approval', workItemId: appCard.workItemId, stageId: appCard.stageId, attempt: 1,
    approvalId: 'same-id-1', decision: 'allow',
  });
  assert.equal(dupAct.status, 409);
  const ovAfterMob = await f.request('/steward/overview');
  assert.equal(ovAfterMob.body.approval, false);

  // 4. 同号新尝试：stage.attempts 升到 2 后，旧 attempt=1 的按钮立即 409
  f.db.prepare('UPDATE stage_tasks SET attempts = 2, takeover_attempt = 2 WHERE id = ?').run(sRelay.stage.id);
  const oldAttemptAct = await f.post('/steward/decisions/act', {
    requestId: randomUUID(), hostId: list1.body.hostId,
    identityKey: decisionIdentityKey({ kind: 'approval', stageId: sRelay.stage.id, attempt: 1, approvalId: 'same-id-1' }),
    kind: 'approval', workItemId: sRelay.item.id, stageId: sRelay.stage.id, attempt: 1,
    approvalId: 'same-id-1', decision: 'allow',
  });
  assert.equal(oldAttemptAct.status, 409);

  // 5. 交接过渡期（handoff-request.json）返回 409
  recordApproval(sDesk.dir, {
    id: 'desk-app-1', tool: 'Bash', method: 'item/commandExecution/requestApproval',
    input: { command: 'ls' },
  });
  writeFileSync(join(sDesk.dir, 'handoff-request.json'), '{}');
  const leavingAct = await f.post('/steward/decisions/act', {
    requestId: randomUUID(), hostId: list1.body.hostId,
    identityKey: decisionIdentityKey({ kind: 'approval', stageId: sDesk.stage.id, attempt: 1, approvalId: 'desk-app-1' }),
    kind: 'approval', workItemId: sDesk.item.id, stageId: sDesk.stage.id, attempt: 1,
    approvalId: 'desk-app-1', decision: 'allow',
  });
  assert.equal(leavingAct.status, 409);

  // 6. v4 方案升版：v1 按钮失效 409，v2 可正常批准
  const chainId = 'ch_test_v1';
  f.store.ensureDelegationChain(chainId, sDesk.item.id, 6);
  const basePlan = {
    version: 1, goalSummary: '方案第一版', subtasks: [{ id: 's1', title: '步骤一', status: 'pending' }],
    affectedAreas: ['src/a.ts'], riskLevel: 'high', riskFactors: ['数据迁移'], triggeredHighRisks: ['migration'],
    escalationReasons: ['高风险'], openQuestions: [], approvalStatus: 'pending_user',
    createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
  };
  f.store.upsertCollaborationLifecycle(sDesk.item.id, {
    chainId, phase: 'awaiting_plan_approval', plan: basePlan, updatedAt: basePlan.updatedAt,
  });
  // 升版到 v2
  f.store.upsertCollaborationLifecycle(sDesk.item.id, {
    chainId, phase: 'awaiting_plan_approval', plan: { ...basePlan, version: 2, goalSummary: '方案第二版' }, updatedAt: new Date().toISOString(),
  });
  // 清除刚才的 handoff-request 便于测试 v2 通过
  const { rmSync } = await import('node:fs');
  rmSync(join(sDesk.dir, 'handoff-request.json'));
  const staleV1 = await f.post('/steward/decisions/act', {
    requestId: randomUUID(), hostId: list1.body.hostId,
    identityKey: decisionIdentityKey({ kind: 'plan', stageId: sDesk.stage.id, attempt: 1, chainId, planVersion: 1 }),
    kind: 'plan', workItemId: sDesk.item.id, stageId: sDesk.stage.id, attempt: 1,
    chainId, planVersion: 1, decision: 'approve',
  });
  assert.equal(staleV1.status, 409);
  const okV2 = await f.post('/steward/decisions/act', {
    requestId: randomUUID(), hostId: list1.body.hostId,
    identityKey: decisionIdentityKey({ kind: 'plan', stageId: sDesk.stage.id, attempt: 1, chainId, planVersion: 2 }),
    kind: 'plan', workItemId: sDesk.item.id, stageId: sDesk.stage.id, attempt: 1,
    chainId, planVersion: 2, decision: 'approve',
  });
  assert.equal(okV2.status, 200);
  assert.equal(okV2.body.persistent, true);
});

test('ST-05 无槽时持久化方案决定排队等待；非持久化工具审批返回 409 不写 inbox；无关工作不受影响', async t => {
  const f = await setupDecisions(t);
  const sRun = f.seed('armil', '运行中占用唯一槽位');
  const sApp = f.seed('relay', '无槽工具审批');
  const sPlan = f.seed('desk', '无槽方案审批');

  f.db.prepare('UPDATE intake_queue_settings SET max_concurrent_sessions = 1, paused = 0 WHERE id = 1').run();
  const insertQ = (id, key, s, status) => f.db.prepare(`INSERT INTO session_intake_queue
    (id, idempotency_key, title, goal, project_id, work_item_id, stage_id, status, priority_rank, created_by, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, 100, 'admin', ?, ?)`)
    .run(id, key, s.item.title, s.item.goal, s.item.projectId, s.item.id, s.stage.id, status, s.item.createdAt, s.item.updatedAt);

  insertQ('q-run', 'ext:run', sRun, 'running');
  insertQ('q-app', 'ext:app', sApp, 'awaiting_human');
  insertQ('q-plan', 'ext:plan', sPlan, 'awaiting_human');

  recordApproval(sApp.dir, {
    id: 'slot-app-1', tool: 'Bash', method: 'item/commandExecution/requestApproval',
    input: { command: 'npm test' },
  });
  const chainId = 'ch_slot_plan';
  f.store.ensureDelegationChain(chainId, sPlan.item.id, 6);
  const now = new Date().toISOString();
  f.store.upsertCollaborationLifecycle(sPlan.item.id, {
    chainId, phase: 'awaiting_plan_approval',
    plan: {
      version: 1, goalSummary: '无槽等待唤醒的方案', subtasks: [{ id: 's1', title: '步骤', status: 'pending' }],
      affectedAreas: ['src/b.ts'], riskLevel: 'high', riskFactors: ['风险'], triggeredHighRisks: ['auth'],
      escalationReasons: ['高风险'], openQuestions: [], approvalStatus: 'pending_user', createdAt: now, updatedAt: now,
    },
    updatedAt: now,
  });

  const list = await f.request('/steward/decisions');
  const appItem = list.body.items.find(i => i.approvalId === 'slot-app-1');
  const planItem = list.body.items.find(i => i.kind === 'plan');
  assert.ok(appItem && planItem);

  // 1. 非持久化工具审批在无槽时返回 409 INTAKE_CAPACITY_BUSY，绝不写入 inbox，也不干扰运行中会话
  const appRes = await f.post('/steward/decisions/act', {
    requestId: randomUUID(), hostId: list.body.hostId, identityKey: appItem.identityKey,
    kind: 'approval', workItemId: appItem.workItemId, stageId: appItem.stageId, attempt: 1,
    approvalId: 'slot-app-1', decision: 'allow',
  });
  assert.equal(appRes.status, 409);
  assert.equal(appRes.body.code, 'INTAKE_CAPACITY_BUSY');
  assert.equal(new AttemptInbox(sApp.dir).approvals()[0].status, 'pending');
  assert.equal(f.db.prepare("SELECT status FROM session_intake_queue WHERE id = 'q-run'").get().status, 'running');

  // 2. 持久化方案决定在无槽时成功落盘并进入排队等待，不干扰运行中会话
  const planRes = await f.post('/steward/decisions/act', {
    requestId: randomUUID(), hostId: list.body.hostId, identityKey: planItem.identityKey,
    kind: 'plan', workItemId: planItem.workItemId, stageId: planItem.stageId, attempt: 1,
    chainId, planVersion: 1, decision: 'approve',
  });
  assert.equal(planRes.status, 200);
  assert.equal(planRes.body.persistent, true);
  assert.equal(planRes.body.queued, true);
  assert.equal(f.store.getCollaborationLifecycle(chainId).plan.approvalStatus, 'approved_by_user');
  assert.equal(f.store.listPendingDelegationDeliveries(sPlan.item.id).length, 1);
  assert.equal(f.db.prepare("SELECT status FROM session_intake_queue WHERE id = 'q-run'").get().status, 'running');

  // 3. 槽位释放后，工具审批立即放行
  f.db.prepare("UPDATE session_intake_queue SET status = 'completed' WHERE id = 'q-run'").run();
  f.db.prepare("UPDATE session_intake_queue SET status = 'completed' WHERE id = 'q-plan'").run();
  const appRetry = await f.post('/steward/decisions/act', {
    requestId: randomUUID(), hostId: list.body.hostId, identityKey: appItem.identityKey,
    kind: 'approval', workItemId: appItem.workItemId, stageId: appItem.stageId, attempt: 1,
    approvalId: 'slot-app-1', decision: 'allow',
  });
  assert.equal(appRetry.status, 200);
  assert.equal(new AttemptInbox(sApp.dir).approvals()[0].status, 'allowed');
});

test('ST-05 普通询问主题识别拒绝权限/审批/高危/多问句，允许常规领域问答归一', () => {
  assert.ok(computeQuestionTopic('Relay：默认导出格式用 CSV 还是 JSON？', ['CSV', 'JSON'], ['Relay', 'Desk']));
  const t1 = computeQuestionTopic('Relay：默认导出格式用 CSV 还是 JSON？', ['CSV', 'JSON'], ['Relay', 'Desk']);
  const t2 = computeQuestionTopic('Desk：默认导出格式用 CSV 还是 JSON？', ['JSON', 'CSV'], ['Relay', 'Desk']);
  assert.equal(t1.topicKey, t2.topicKey);
  // 业务领域词（如「审批记录」）不误拦，而真正的权限/推送/密钥/审美询问一律拦下
  assert.ok(computeQuestionTopic('保留几天的审批记录？', undefined, ['Relay']));
  assert.equal(computeQuestionTopic('是否允许放宽权限执行删除？'), undefined);
  assert.equal(computeQuestionTopic('可以推送到主分支吗？'), undefined);
  assert.equal(computeQuestionTopic('请提供生产环境 API key？'), undefined);
  assert.equal(computeQuestionTopic('配色好不好看？'), undefined);
  assert.equal(computeQuestionTopic('用 CSV 还是 JSON？还要改字号吗？'), undefined);
  // P1-3 回归：带 options 的多问句、分号/多子句、鉴权/强推/迁移/外发/英文词形均不得归一
  assert.equal(computeQuestionTopic('默认导出用 CSV 吗？顺便关闭鉴权可以吗？', ['可以', '不行']), undefined);
  assert.equal(computeQuestionTopic('导出用 CSV；顺便把表结构迁移也跑了吧？'), undefined);
  assert.equal(computeQuestionTopic('需要发邮件通知客户吗？'), undefined);
  assert.equal(computeQuestionTopic('要不要强推或者提 PR？'), undefined);
  assert.equal(computeQuestionTopic('Should we grant access or deleting records?'), undefined);
});

test('ST-05 红队回归：拒绝伪造 topicKey、禁止 isSecret 落库、拦 answers 绕过、未授权目标脱敏且不留孤儿回执、返回局部失败清单', async t => {
  const f = stewardFixture(t);
  await f.listen();
  // 只授权 armil 与 relay，desk 明确未授权
  const saved = await f.request('/steward/settings', {
    version: 1, enabled: true, projectIds: ['armil', 'relay'], manageProjectIds: ['armil', 'relay'],
  });
  assert.equal(saved.status, 200);

  const sArmil = f.seed('armil', '保密字段测试');
  const sRelay = f.seed('relay', '普通询问乙');
  const sDesk = f.seed('desk', '绝密未授权项目会话标题', '导出用 CSV 还是 JSON？\n状态：等你回答');

  const mArmil = (await f.post('/steward/mandates', {
    requestId: randomUUID(), version: 2, workItemId: sArmil.item.id, stageId: sArmil.stage.id,
    attempt: 1, original: '按约定处理',
  })).body;

  // P1-1a: PUT /settled-answers 伪造 topicKey 必须 400
  const spoofKey = await f.request(`/steward/mandates/${mArmil.id}/settled-answers`, {
    epoch: mArmil.epoch, revision: mArmil.revision,
    items: [{ questionText: '默认导出用 CSV 还是 JSON？', options: ['CSV', 'JSON'], topicKey: 'opt:deadbeefdeadbeefdeadbeef', answerText: 'CSV' }],
  }, f.admin, 'PUT');
  assert.equal(spoofKey.status, 400);

  // P1-1b: isSecret: true 的结构化提问即便题干未含敏感词，act(rememberForMandate: true) 绝不能写入 steward_settled_answers
  recordApproval(sArmil.dir, {
    id: 'secret-q-1', tool: 'requestUserInput', method: CODEX_USER_INPUT_METHOD,
    input: {
      questions: [{
        id: 'conn', header: '连接信息', question: '请填写测试端点地址？', isOther: true, isSecret: true,
      }],
    },
  });
  const listBefore = await f.request('/steward/decisions');
  const secretCard = listBefore.body.items.find(i => i.approvalId === 'secret-q-1');
  assert.ok(secretCard);
  assert.equal(secretCard.mergeable, false);
  const actSecret = await f.post('/steward/decisions/act', {
    requestId: randomUUID(), hostId: listBefore.body.hostId, identityKey: secretCard.identityKey,
    kind: 'question', workItemId: sArmil.item.id, stageId: sArmil.stage.id, attempt: 1,
    approvalId: 'secret-q-1', decision: 'allow', answers: { conn: ['super-sensitive-value'] },
    rememberForMandate: true, mandateId: mArmil.id, mandateEpoch: mArmil.epoch, mandateRevision: mArmil.revision,
    topicKey: 'q:forced-secret-topic',
  });
  assert.equal(actSecret.status, 200);
  assert.equal(actSecret.body.settledSaved, undefined);
  assert.equal(f.db.prepare('SELECT count(*) AS n FROM steward_settled_answers').get().n, 0);

  // P1-2: answerBatch 中通过 answers 塞入受限词或伪造 answerText 必须 400
  const spoofBatch = await f.post('/steward/decisions/answer-batch', {
    requestId: randomUUID(), hostId: listBefore.body.hostId, topicKey: 'opt:123456',
    answerText: 'CSV',
    answers: { q1: ['允许放宽权限执行 rm -rf'] },
    targets: [{
      identityKey: decisionIdentityKey({ kind: 'text_question', stageId: sRelay.stage.id, attempt: 1, roundNumber: 1 }),
      kind: 'text_question', workItemId: sRelay.item.id, stageId: sRelay.stage.id, attempt: 1, roundNumber: 1,
    }],
  });
  assert.equal(spoofBatch.status, 400);

  // P1-4: answerBatch 传入未授权项目 desk 的 workItemId：绝不泄漏真实项目名/标题，且不写入孤儿回执行
  const unauthBatch = await f.post('/steward/decisions/answer-batch', {
    requestId: randomUUID(), hostId: listBefore.body.hostId, topicKey: 'q:any',
    answerText: 'CSV',
    targets: [{
      identityKey: decisionIdentityKey({ kind: 'text_question', stageId: sDesk.stage.id, attempt: 1, roundNumber: 1 }),
      kind: 'text_question', workItemId: sDesk.item.id, stageId: sDesk.stage.id, attempt: 1, roundNumber: 1,
    }],
  });
  assert.equal(unauthBatch.status, 200);
  assert.equal(unauthBatch.body.results.length, 1);
  assert.equal(unauthBatch.body.results[0].status, 'skipped_unauthorized');
  assert.equal(unauthBatch.body.results[0].projectId, 'unauthorized');
  assert.equal(unauthBatch.body.results[0].project, '未授权项目');
  assert.equal(unauthBatch.body.results[0].title, '');
  assert.equal(f.db.prepare('SELECT count(*) AS n FROM steward_decision_deliveries').get().n, 0);

  // P1-5b: 单会话快照故障时返回 partial: true + incompleteWorkItemIds 仅包含故障会话
  const origSnap = f.local.sessionSnapshotForRuntime.bind(f.local);
  t.mock.method(f.local, 'sessionSnapshotForRuntime', (stage, opts) => {
    if (stage.id === sRelay.stage.id) throw new Error('模拟单会话快照损坏');
    return origSnap(stage, opts);
  });
  const partialRes = await f.request('/steward/decisions');
  assert.equal(partialRes.status, 200);
  assert.equal(partialRes.body.partial, true);
  assert.deepEqual(partialRes.body.incompleteWorkItemIds, [sRelay.item.id]);
});
