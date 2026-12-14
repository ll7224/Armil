import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDatabase } from '../src/task-center/db.ts';
import { TaskStore } from '../src/task-center/store.ts';
import { normalizeCollaborationPolicy } from '../src/task-center/delegation.ts';
import { DelegationCoordinator } from '../src/task-center/delegation-coordinator.ts';
import { buildParentCollaborationHint, buildTurnCollaborationDirective } from '../src/task-center/delegation-briefing.ts';

function setupEnv() {
  const dir = mkdtempSync(join(tmpdir(), 'yanshi-collab-v2-scope-'));
  const { db } = openDatabase(join(dir, 'center.db'));
  let clock = Date.parse('2026-12-08T10:00:00.000Z');
  const store = new TaskStore(db, () => clock);
  const project = { id: 'proj-v2' };
  return {
    dir,
    db,
    store,
    project,
    tick(ms) { clock += ms; },
    now: () => clock,
    cleanup() {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

function createHarness(env, opts = {}) {
  let parentRunning = false;
  let parentRoundNumber = 1;
  let parentAttempt = 1;
  const wakeups = [];
  const notifications = [];
  const agents = [
    { id: 'claude', name: 'Claude', engine: 'claude-code', model: 'claude-opus-4-6', permissionMode: 'auto', projectIds: [env.project.id], ready: true },
    { id: 'codex', name: 'Codex', engine: 'codex', model: 'gpt-5.3-codex', permissionMode: 'auto', projectIds: [env.project.id], ready: true },
    { id: 'agy', name: 'Antigravity', engine: 'agy', model: 'gemini-3-pro', permissionMode: 'auto', projectIds: [env.project.id], ready: true },
  ];

  const parentWorkItem = env.store.createWorkItem({
    projectId: env.project.id,
    template: 'session',
    title: 'V2 单轮作用域测试会话',
    goal: '实现大功能并支持小修不触发兜底',
    requestedAgents: { develop: 'claude' },
    permissionMode: 'auto',
    ...(opts.collaboration ? { collaboration: opts.collaboration } : {}),
  });
  const parentWorkItemId = parentWorkItem.id;
  const parentStage = env.store.listStageTasks(parentWorkItemId)[0];

  const runtime = {
    listAgents: () => agents,
    getParentContext: (id) => {
      if (id !== parentWorkItemId) return undefined;
      return {
        parentStageId: parentStage.id,
        parentAttempt,
        parentRoundNumber,
        parentAgentId: 'claude',
        parentAgentLabel: 'Claude',
        parentPermissionMode: 'auto',
        worktree: env.dir,
        baseRef: 'base-tree',
        isRunningTurn: parentRunning,
        envReady: true,
      };
    },
    captureWorktreeTree: () => 'tree-1',
    diffWorktreeFiles: () => [],
    diffWorktreeFilesStrict: () => ({ ok: true, files: [] }),
    startChildSession: async () => {},
    continueChildSession: async () => {},
    stopChildSession: async () => {},
    wakeParentSession: async (pid, sid, message, ids, key) => {
      wakeups.push({ pid, sid, message, ids, key });
      parentRunning = true;
    },
    notifyParentChanged: (pid, sid) => {
      notifications.push({ pid, sid, policy: env.store.getWorkItem(pid)?.collaboration });
    },
    longRunRemindMinutes: () => 30,
  };

  const coordinator = new DelegationCoordinator(env.store, runtime, env.dir, env.now);
  return {
    parentWorkItemId,
    parentStage,
    coordinator,
    wakeups,
    notifications,
    setParentRunning(v) { parentRunning = v; },
    setRound(r) { parentRoundNumber = r; },
    setAttempt(a) { parentAttempt = a; },
  };
}

test('CD2-01: legacy policy without strategyScope normalizes to session, new PATCH verify/dual_review defaults to turn and preserves original returnAfterTurn', () => {
  // 老数据读库兼容：已有 verify 且无 strategyScope 应保持 session
  const legacy = normalizeCollaborationPolicy({
    enabled: true,
    strategy: 'verify',
    strategyActivatedAt: '2026-12-05T00:00:00.000Z',
  });
  assert.equal(legacy.strategyScope, 'session');
  assert.equal(legacy.returnAfterTurn, undefined);

  const env = setupEnv();
  try {
    // 1. 原本未开启协作 -> PATCH verify（未显式传 strategyScope）默认 turn，且 returnAfterTurn 记住 enabled=false
    const wi1 = env.store.createWorkItem({
      projectId: env.project.id,
      template: 'session',
      title: '原本关闭协作',
      goal: '测试',
    }).id;
    const p1 = env.store.patchWorkItemCollaboration(wi1, { enabled: true, strategy: 'verify' }, 'admin').policy;
    assert.equal(p1.strategy, 'verify');
    assert.equal(p1.strategyScope, 'turn');
    assert.deepEqual(p1.returnAfterTurn, { enabled: false, strategy: 'auto' });
    assert.equal(p1.turnBinding, undefined);

    // 2. 在本轮校验和本轮双核间来回点切，保留最原始的 returnAfterTurn（enabled: false）
    const p2 = env.store.patchWorkItemCollaboration(wi1, { strategy: 'dual_review' }, 'admin').policy;
    assert.equal(p2.strategy, 'dual_review');
    assert.equal(p2.strategyScope, 'turn');
    assert.deepEqual(p2.returnAfterTurn, { enabled: false, strategy: 'auto' });

    // 3. 显式切到 session（持续每轮），清除 returnAfterTurn 与 turnBinding
    const p3 = env.store.patchWorkItemCollaboration(wi1, { strategyScope: 'session' }, 'admin').policy;
    assert.equal(p3.strategyScope, 'session');
    assert.equal(p3.returnAfterTurn, undefined);
    assert.equal(p3.turnBinding, undefined);

    // 4. 在 session 模式下微调 reviewers 不会把 session 改回 turn
    const p4 = env.store.patchWorkItemCollaboration(wi1, {
      reviewers: [{ agentId: 'codex', model: 'gpt-5.3-codex', effort: 'xhigh' }],
    }, 'admin').policy;
    assert.equal(p4.strategyScope, 'session');

    // 5. 新建会话直接带 verify 且未显式指定 scope -> 默认 turn，回退到按需自主
    const wi2 = env.store.createWorkItem({
      projectId: env.project.id,
      template: 'session',
      title: '新建带校验',
      goal: '大功能',
      collaboration: { enabled: true, strategy: 'verify' },
    }).id;
    const createdPolicy = env.store.getWorkItem(wi2).collaboration;
    assert.equal(createdPolicy.strategy, 'verify');
    assert.equal(createdPolicy.strategyScope, 'turn');
    assert.deepEqual(createdPolicy.returnAfterTurn, { enabled: true, strategy: 'auto' });
  } finally {
    env.cleanup();
  }
});

test('AC-02: turning a persistent legacy review into a one-turn review restores the full prior review policy', () => {
  const env = setupEnv();
  try {
    const reviewers = [{ agentId: 'codex', model: 'gpt-5.3-codex', focus: '独立检查' }];
    const id = env.store.createWorkItem({
      projectId: env.project.id,
      template: 'session',
      title: '持续复核临时收窄为本轮',
      goal: '切换后继续保留持续复核',
      collaboration: { enabled: true, strategy: 'verify', strategyScope: 'session', reviewers },
    }).id;
    const turn = env.store.patchWorkItemCollaboration(id, { strategyScope: 'turn' }, 'admin').policy;
    assert.deepEqual(turn.returnAfterTurn, {
      enabled: true, strategy: 'verify', strategyScope: 'session', reviewers,
    });
    env.store.bindCollaborationTurn(id, { attempt: 1, roundNumber: 1 });
    const reverted = env.store.revertCollaborationAfterTurn(id);
    assert.equal(reverted.reverted, true);
    assert.equal(reverted.policy.strategy, 'verify');
    assert.equal(reverted.policy.strategyScope, 'session');
    assert.deepEqual(reverted.policy.reviewers, reviewers);
  } finally {
    env.cleanup();
  }
});

test('CD2-01: turn-scoped verify armed before send does NOT prematurely revert; reverts cleanly only after delegation callback loop finishes', async () => {
  const env = setupEnv();
  try {
    const h = createHarness(env, {
      collaboration: { enabled: true, strategy: 'auto' },
    });
    const attached = h.coordinator.attachParentSession(h.parentWorkItemId, h.parentStage.id, 1);

    // 用户在输入框点选「兜底校验」（默认仅本轮），尚未点发送
    const armed = env.store.patchWorkItemCollaboration(h.parentWorkItemId, {
      enabled: true,
      strategy: 'verify',
    }, 'admin').policy;
    assert.equal(armed.strategyScope, 'turn');
    assert.deepEqual(armed.returnAfterTurn, { enabled: true, strategy: 'auto' });
    assert.equal(armed.turnBinding, undefined);

    // 竞态 1：未发送消息前收到上一轮残留的 onParentRoundSettled -> 绝不提前回退
    h.setParentRunning(false);
    await h.coordinator.onParentRoundSettled(h.parentWorkItemId);
    assert.equal(env.store.getWorkItem(h.parentWorkItemId).collaboration.strategy, 'verify');
    assert.equal(env.store.getWorkItem(h.parentWorkItemId).collaboration.strategyScope, 'turn');

    // 用户发送第 2 轮大功能消息 -> 绑定 turnBinding
    h.setRound(2);
    h.setParentRunning(true);
    const bound = h.coordinator.bindCollaborationTurn(h.parentWorkItemId, 1, 2);
    assert.equal(bound.turnBinding.roundNumber, 2);

    // 主 Agent 发起只读兜底校验并结束当前段等待回传
    const delRes = await h.coordinator.handleIpcRequest(h.parentWorkItemId, {
      requestId: 'req-turn-1',
      nonce: attached.nonce,
      stageId: h.parentStage.id,
      action: 'delegate',
      params: { to: 'codex', mode: 'readonly', title: '大功能兜底校验', task: '检查边界' },
    });
    assert.equal(delRes.ok, true);
    const delegationId = delRes.data.delegationId;
    const childStageId = env.store.getDelegation(delegationId).childStageId;

    // 竞态 2：父轮停下等待活跃子任务时 -> 绝不提前回退
    h.setParentRunning(false);
    await h.coordinator.onParentRoundSettled(h.parentWorkItemId);
    assert.equal(env.store.getWorkItem(h.parentWorkItemId).collaboration.strategy, 'verify');
    assert.equal(env.store.getWorkItem(h.parentWorkItemId).collaboration.strategyScope, 'turn');

    // 子任务完成 -> 自动唤醒父会话（parentRunning 变 true），仍然在闭环中不回退
    await h.coordinator.onChildRoundSettled(childStageId, { sessionState: 'review', conclusion: '发现 1 个边界问题' });
    assert.equal(h.wakeups.length, 1);
    assert.equal(env.store.getWorkItem(h.parentWorkItemId).collaboration.strategy, 'verify');

    // 父会话修复完毕最终停轮（无活跃/未交付子任务）-> 原子还原为「按需自主」
    h.setParentRunning(false);
    await h.coordinator.onParentRoundSettled(h.parentWorkItemId);
    const reverted = env.store.getWorkItem(h.parentWorkItemId).collaboration;
    assert.equal(reverted.enabled, true);
    assert.equal(reverted.strategy, 'auto');
    assert.equal(reverted.strategyScope, undefined);
    assert.equal(reverted.returnAfterTurn, undefined);
    assert.equal(reverted.turnBinding, undefined);
  } finally {
    env.cleanup();
  }
});

test('CD2-01: unenabled session -> turn-scoped verify -> reverts back to disabled; mid-turn switch to session lock is never overwritten; restart reconciles idempotently', async () => {
  const env = setupEnv();
  try {
    // 场景 A：原本未开启 -> 临时开本轮校验 -> 绑定并跑完（甚至没建任何子任务）-> 还原回未开启
    const h1 = createHarness(env);
    env.store.patchWorkItemCollaboration(h1.parentWorkItemId, { enabled: true, strategy: 'verify' }, 'admin');
    h1.setParentRunning(true);
    h1.coordinator.bindCollaborationTurn(h1.parentWorkItemId, 1, 1);
    h1.setParentRunning(false);
    await h1.coordinator.onParentRoundSettled(h1.parentWorkItemId);
    const p1 = env.store.getWorkItem(h1.parentWorkItemId).collaboration;
    assert.equal(p1.enabled, false);
    assert.equal(p1.strategy, 'auto');

    // 场景 B：执行中用户主动改切为「持续每轮」-> 轮末绝不覆盖回退
    const h2 = createHarness(env, { collaboration: { enabled: true, strategy: 'auto' } });
    env.store.patchWorkItemCollaboration(h2.parentWorkItemId, { enabled: true, strategy: 'verify' }, 'admin');
    h2.setParentRunning(true);
    h2.coordinator.bindCollaborationTurn(h2.parentWorkItemId, 1, 2);
    env.store.patchWorkItemCollaboration(h2.parentWorkItemId, { strategyScope: 'session' }, 'admin');
    h2.setParentRunning(false);
    await h2.coordinator.onParentRoundSettled(h2.parentWorkItemId);
    const p2 = env.store.getWorkItem(h2.parentWorkItemId).collaboration;
    assert.equal(p2.enabled, true);
    assert.equal(p2.strategy, 'verify');
    assert.equal(p2.strategyScope, 'session');

    // 场景 C：核心重启恢复对无子任务的已绑定单轮会话幂等还原
    const h3 = createHarness(env, { collaboration: { enabled: true, strategy: 'auto' } });
    env.store.patchWorkItemCollaboration(h3.parentWorkItemId, { enabled: true, strategy: 'dual_review' }, 'admin');
    h3.coordinator.bindCollaborationTurn(h3.parentWorkItemId, 1, 3);
    h3.setParentRunning(false);
    // 模拟重启后直接执行 reconcileOnStartup
    await h3.coordinator.reconcileOnStartup();
    const p3 = env.store.getWorkItem(h3.parentWorkItemId).collaboration;
    assert.equal(p3.enabled, true);
    assert.equal(p3.strategy, 'auto');
    assert.equal(p3.turnBinding, undefined);

    // 场景 D：旧轮次异常中断未回退，新一轮用户发消息前 forceStaleBefore 兜底还原
    const h4 = createHarness(env, { collaboration: { enabled: true, strategy: 'auto' } });
    env.store.patchWorkItemCollaboration(h4.parentWorkItemId, { enabled: true, strategy: 'verify' }, 'admin');
    h4.coordinator.bindCollaborationTurn(h4.parentWorkItemId, 1, 2);
    h4.setParentRunning(true);
    const staleReverted = h4.coordinator.maybeRevertTurnScopedStrategy(h4.parentWorkItemId, {
      forceStaleBefore: { attempt: 1, roundNumber: 3 },
    });
    assert.equal(staleReverted, true);
    assert.equal(env.store.getWorkItem(h4.parentWorkItemId).collaboration.strategy, 'auto');
  } finally {
    env.cleanup();
  }
});
