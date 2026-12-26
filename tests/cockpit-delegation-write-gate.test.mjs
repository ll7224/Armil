import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDatabase, LATEST_SCHEMA_VERSION } from '../src/task-center/db.ts';
import { TaskStore } from '../src/task-center/store.ts';
import { DelegationCoordinator } from '../src/task-center/delegation-coordinator.ts';
import { sendFileBoxRequest } from '../src/task-center/delegation-ipc.ts';

function setupHarness(parentPermissionMode = 'auto') {
  const dir = mkdtempSync(join(tmpdir(), 'yanshi-cd2-05-'));
  const { db } = openDatabase(join(dir, 'center.db'));
  let clock = Date.parse('2026-12-08T12:00:00.000Z');
  const store = new TaskStore(db, () => clock);
  const startedChildren = [];
  const continuedChildren = [];
  const wakeups = [];
  let parentRunning = true;

  const agents = [
    { id: 'local-agy', name: 'Antigravity', engine: 'agy', model: 'gemini-3-pro', permissionMode: 'auto', projectIds: ['p1'], ready: true },
    { id: 'local-codex', name: 'Codex', engine: 'codex', model: 'gpt-5.3-codex', permissionMode: 'auto', projectIds: ['p1'], ready: true },
  ];

  const parent = store.createWorkItem({
    projectId: 'p1',
    template: 'session',
    title: '红线 6 测试会话',
    goal: '测试自主可写委派门禁与循环熔断',
    requestedAgents: { develop: 'local-agy' },
    permissionMode: parentPermissionMode,
    collaboration: { enabled: true, strategy: 'auto', maxDelegationsPerChain: 10 },
  });
  const parentStage = store.listStageTasks(parent.id)[0];

  const coordinator = new DelegationCoordinator(store, {
    listAgents: () => agents,
    getParentContext: (pid) => pid === parent.id ? {
      parentStageId: parentStage.id,
      parentAttempt: 1,
      parentRoundNumber: 1,
      parentAgentId: 'local-agy',
      parentAgentLabel: 'Antigravity',
      parentPermissionMode,
      worktree: dir,
      baseRef: 'tree-base',
      isRunningTurn: parentRunning,
      envReady: true,
    } : undefined,
    captureWorktreeTree: () => 'tree-1',
    diffWorktreeFiles: () => [],
    diffWorktreeFilesStrict: () => ({ ok: true, files: [] }),
    startChildSession: async (d) => { startedChildren.push(d.id); },
    continueChildSession: async (d) => { continuedChildren.push(d.id); },
    stopChildSession: async () => {},
    wakeParentSession: async (pid, sid, msg, ids) => { wakeups.push({ pid, sid, msg, ids }); },
    listChildPendingApprovals: () => [],
    inspectChildAfterRestart: async () => ({ alive: false, settled: { sessionState: 'failed', error: 'unexpected exit' } }),
    notifyParentChanged: () => {},
    longRunRemindMinutes: () => 30,
  }, dir, () => clock);

  const attached = coordinator.attachParentSession(parent.id, parentStage.id, 1);

  return {
    dir,
    db,
    store,
    parent,
    parentStage,
    coordinator,
    attached,
    startedChildren,
    continuedChildren,
    wakeups,
    setParentRunning(v) { parentRunning = v; },
    tick(ms) { clock += ms; },
    cleanup() {
      coordinator.stop();
      db.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

test('全量：旧版自主写直接启动，仍独占工作区', async t => {
  const h = setupHarness('bypassPermissions');
  t.after(h.cleanup);
  const ipc = { dir: h.attached.collabDir, nonce: h.attached.nonce, stageId: h.attached.stageId };
  const write = await sendFileBoxRequest(ipc, 'delegate', { to: 'codex', mode: 'write', task: '更新测试' });
  assert.equal(write.data.status, 'running');
  assert.equal(write.data.awaitingUserApproval, undefined);
  assert.deepEqual(h.startedChildren, [write.data.delegationId]);
  assert.equal((await sendFileBoxRequest(ipc, 'delegate', { to: 'codex', task: '校验' })).code, 'WRITE_LOCKED');
});

test('CD2-05 Redline 6: autonomous write delegation parks in waiting_approval before launch, survives restart, and launches only after user approval', async () => {
  assert.ok(LATEST_SCHEMA_VERSION >= 65);
  const h = setupHarness();
  try {
    const res = await sendFileBoxRequest({
      dir: h.attached.collabDir,
      nonce: h.attached.nonce,
      stageId: h.attached.stageId,
    }, 'delegate', {
      to: 'codex',
      mode: 'write',
      title: '直接修改支付模块',
      reason: '需要并行修改 pay.ts',
      task: '重构 pay.ts 里的并发锁',
      files: ['src/pay.ts'],
    });
    assert.equal(res.ok, true);
    assert.equal(res.data.status, 'waiting_approval');
    assert.equal(res.data.awaitingUserApproval, true);
    const dlgId = res.data.delegationId;

    // 启动前子进程绝不被拉起，且隐藏子 stage 为 blocked
    assert.equal(h.startedChildren.length, 0);
    const stored = h.store.getDelegation(dlgId);
    assert.equal(stored.status, 'waiting_approval');
    assert.equal(stored.startApprovalStatus, 'pending');
    const childStage = h.store.getStageTask(stored.childStageId);
    assert.equal(childStage.status, 'blocked');

    // 协作状态中冒泡出 write_delegation 审批卡片
    const state = h.coordinator.buildCollaborationState(h.parent.id);
    assert.equal(state.pendingApprovals?.length, 1);
    assert.equal(state.pendingApprovals[0].kind, 'write_delegation');
    assert.equal(state.pendingApprovals[0].safetyHits?.[0]?.code, 'write_delegation');
    assert.match(state.pendingApprovals[0].detail, /src\/pay\.ts/);

    // 模拟核心重启：待确认的自主 write 委派必须保持 waiting_approval，绝不误判为退出失败
    await h.coordinator.reconcileOnStartup();
    assert.equal(h.store.getDelegation(dlgId).status, 'waiting_approval');
    assert.equal(h.store.getDelegation(dlgId).startApprovalStatus, 'pending');

    // 用户批准后，子阶段推进为 ready 并立即启动子会话
    const approved = await h.coordinator.resolveStartApproval(dlgId, true, '允许修改 pay.ts', 'admin');
    assert.equal(approved.startApprovalStatus, 'approved');
    assert.equal(approved.status, 'running');
    assert.deepEqual(h.startedChildren, [dlgId]);
    assert.equal(h.store.getStageTask(stored.childStageId).status, 'ready');
  } finally {
    h.cleanup();
  }
});

test('CD2-05 Redline 6: denying autonomous write delegation wakes parent cleanly without incrementing consecutiveFailures', async () => {
  const h = setupHarness();
  try {
    const res = await sendFileBoxRequest({
      dir: h.attached.collabDir,
      nonce: h.attached.nonce,
      stageId: h.attached.stageId,
    }, 'delegate', {
      to: 'codex',
      mode: 'write',
      title: '帮我直接改数据库代码',
      task: '修改 db.ts',
    });
    assert.equal(res.ok, true);
    const dlgId = res.data.delegationId;

    // 父会话已停轮等待审批结果
    h.setParentRunning(false);
    const denied = await h.coordinator.resolveStartApproval(dlgId, false, '这个改动你自己来写', 'admin');
    assert.equal(denied.status, 'failed');
    assert.equal(denied.startApprovalStatus, 'denied');
    assert.equal(denied.consecutiveFailures, 0, 'human denial must NOT increment consecutiveFailures');
    assert.match(denied.error, /这个改动你自己来写/);
    assert.equal(h.startedChildren.length, 0);
    // 温和回传给父 Agent
    assert.equal(h.wakeups.length, 1);
    assert.match(h.wakeups[0].msg, /用户拒绝了可写委派请求/);
    assert.equal(h.coordinator.buildCollaborationState(h.parent.id).blockedReason, undefined);
  } finally {
    h.cleanup();
  }
});

test('CD2-05 Redline 6: loop detector triggers blockedReason=loop_detected on repeated identical delegations or excessive --continue loops, and resets on user unlock / new chain', async () => {
  const h = setupHarness();
  try {
    // 1. 同一链内连续重复 2 次相同任务放行，第 3 次触发 LOOP_DETECTED
    for (let i = 1; i <= 2; i++) {
      const okRes = await sendFileBoxRequest({
        dir: h.attached.collabDir,
        nonce: h.attached.nonce,
        stageId: h.attached.stageId,
      }, 'delegate', {
        to: 'codex',
        mode: 'readonly',
        title: '重复审查任务',
        task: '检查同一段边界逻辑',
      });
      assert.equal(okRes.ok, true);
      const childStageId = h.store.getDelegation(okRes.data.delegationId).childStageId;
      await h.coordinator.onChildRoundSettled(childStageId, { sessionState: 'review', conclusion: 'ok' });
    }
    const loopRes = await sendFileBoxRequest({
      dir: h.attached.collabDir,
      nonce: h.attached.nonce,
      stageId: h.attached.stageId,
    }, 'delegate', {
      to: 'codex',
      mode: 'readonly',
      title: '重复审查任务',
      task: '检查同一段边界逻辑',
    });
    assert.equal(loopRes.ok, false);
    assert.equal(loopRes.code, 'LOOP_DETECTED');
    const blockedState = h.coordinator.buildCollaborationState(h.parent.id);
    assert.equal(blockedState.blockedReason, 'loop_detected');
    assert.match(blockedState.blockedDetail, /循环委派熔断/);

    // 用户解除熔断或开启新一轮链后恢复正常
    await h.coordinator.setAutoResumePaused(h.parent.id, false);
    assert.equal(h.coordinator.buildCollaborationState(h.parent.id).blockedReason, undefined);

    // 2. 开启新链测试单子任务连续 --continue 超过 3 次触发 LOOP_DETECTED
    h.coordinator.beginUserChain(h.parent.id);
    const first = await sendFileBoxRequest({
      dir: h.attached.collabDir,
      nonce: h.attached.nonce,
      stageId: h.attached.stageId,
    }, 'delegate', {
      to: 'codex',
      mode: 'readonly',
      title: '持续复检循环',
      task: '第 0 轮检查',
    });
    assert.equal(first.ok, true);
    const dId = first.data.delegationId;
    const cStageId = h.store.getDelegation(dId).childStageId;
    await h.coordinator.onChildRoundSettled(cStageId, { sessionState: 'review', conclusion: '仍有问题' });

    for (let run = 1; run <= 3; run++) {
      const cont = await sendFileBoxRequest({
        dir: h.attached.collabDir,
        nonce: h.attached.nonce,
        stageId: h.attached.stageId,
      }, 'delegate', {
        continueDelegationId: dId,
        task: `第 ${run} 次复检`,
      });
      assert.equal(cont.ok, true);
      await h.coordinator.onChildRoundSettled(cStageId, { sessionState: 'review', conclusion: '仍有问题' });
    }
    const cont4 = await sendFileBoxRequest({
      dir: h.attached.collabDir,
      nonce: h.attached.nonce,
      stageId: h.attached.stageId,
    }, 'delegate', {
      continueDelegationId: dId,
      task: '第 4 次复检应被循环熔断拦住',
    });
    assert.equal(cont4.ok, false);
    assert.equal(cont4.code, 'LOOP_DETECTED');
    assert.equal(h.coordinator.buildCollaborationState(h.parent.id).blockedReason, 'loop_detected');
  } finally {
    h.cleanup();
  }
});

test('CD2-05 Redline 6: 解除循环熔断只放行被拦下的那一次——复检与重复派发各多走一轮后仍会熔断，新消息不算放行', async () => {
  const h = setupHarness();
  const send = (op, body) => sendFileBoxRequest({ dir: h.attached.collabDir, nonce: h.attached.nonce, stageId: h.attached.stageId }, op, body);
  const settle = id => h.coordinator.onChildRoundSettled(h.store.getDelegation(id).childStageId, { sessionState: 'review', conclusion: '仍有问题' });
  // 主会话空闲：每轮结果立即送达，放行时没有待送达结果可顺带唤醒
  h.setParentRunning(false);
  try {
    const first = await send('delegate', { to: 'codex', mode: 'readonly', title: '持续复检', task: '首轮检查' });
    assert.equal(first.ok, true);
    const id = first.data.delegationId;
    await settle(id);
    for (let run = 1; run <= 3; run++) {
      const cont = await send('delegate', { continueDelegationId: id, task: `第 ${run} 次复检`, evidence: `证据 ${run}` });
      assert.equal(cont.ok, true, cont.error);
      await settle(id);
    }
    const blocked = await send('delegate', { continueDelegationId: id, task: '第 4 次复检', evidence: '证据 4' });
    assert.equal(blocked.code, 'LOOP_DETECTED');
    assert.match(blocked.error, /解除循环熔断/);

    // 用户只发新消息（开新链）不等于放行
    h.coordinator.beginUserChain(h.parent.id, '继续处理');
    assert.equal((await send('delegate', { continueDelegationId: id, task: '第 4 次复检', evidence: '证据 4' })).code, 'LOOP_DETECTED');

    // 停靠条「解除循环熔断」：提示消失，空闲主会话收到一次提醒，第 4 次复检真正启动
    const wakeupsBefore = h.wakeups.length;
    const state = await h.coordinator.setAutoResumePaused(h.parent.id, false);
    assert.equal(state.blockedReason, undefined);
    assert.equal(h.wakeups.length, wakeupsBefore + 1);
    assert.match(h.wakeups.at(-1).msg, /^\[循环熔断已解除\] 用户已放行子任务「持续复检」再复检一轮/);
    const released = await send('delegate', { continueDelegationId: id, task: '第 4 次复检', evidence: '证据 4' });
    assert.equal(released.ok, true, released.error);
    assert.equal(released.data.runNumber, 4);
    await settle(id);
    // 只放行一轮：第 5 次复检再次熔断
    assert.equal((await send('delegate', { continueDelegationId: id, task: '第 5 次复检', evidence: '证据 5' })).code, 'LOOP_DETECTED');

    // 同链重复派发同理：放行后第 3 次能派出，第 4 次再次熔断
    h.coordinator.beginUserChain(h.parent.id, '重复派发');
    const same = { to: 'codex', mode: 'readonly', title: '重复审查', task: '检查同一段边界逻辑' };
    for (let i = 0; i < 2; i++) {
      const r = await send('delegate', same);
      assert.equal(r.ok, true, r.error);
      await settle(r.data.delegationId);
    }
    assert.equal((await send('delegate', same)).code, 'LOOP_DETECTED');
    await h.coordinator.setAutoResumePaused(h.parent.id, false);
    assert.match(h.wakeups.at(-1).msg, /用户已放行重复派发「重复审查」一次/);
    const third = await send('delegate', same);
    assert.equal(third.ok, true, third.error);
    await settle(third.data.delegationId);
    assert.equal((await send('delegate', same)).code, 'LOOP_DETECTED');
  } finally {
    h.cleanup();
  }
});
