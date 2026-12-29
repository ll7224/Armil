import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDatabase, LATEST_SCHEMA_VERSION } from '../src/task-center/db.ts';
import { TaskStore } from '../src/task-center/store.ts';
import { DelegationCoordinator } from '../src/task-center/delegation-coordinator.ts';
import { createCockpitDelegationCoordinator } from '../src/task-center/delegation-runtime.ts';
import { sendFileBoxRequest } from '../src/task-center/delegation-ipc.ts';
import { AttemptInbox, claudeUserLine } from '../src/task-center/live-input.ts';

function setupEnv() {
  const dir = mkdtempSync(join(tmpdir(), 'yanshi-dlg-reliability-'));
  const dbPath = join(dir, 'center.sqlite');
  const { db } = openDatabase(dbPath);
  const store = new TaskStore(db);
  const parent = store.createWorkItem({
    projectId: 'p1',
    template: 'session',
    title: '可靠性验证父会话',
    goal: '验证停机确认、重启回传与监听释放',
    requestedAgents: { develop: 'local-claude' },
    permissionMode: 'auto',
    workspaceMode: 'worktree',
    collaboration: { enabled: true, maxDelegationsPerChain: 6, maxParallelReadonly: 3, longRunRemindMinutes: 30 },
  }, 'admin');
  const parentStage = store.listStageTasks(parent.id)[0];
  return { dir, dbPath, db, store, parent, parentStage };
}

test('运行时以主会话实时授权为准，子任务镜像和旧式只读工作项都不能锁死或抬高档位', t => {
  const { dir, db, store, parent, parentStage } = setupEnv();
  let permission = 'auto';
  let hooks;
  const coordinator = createCockpitDelegationCoordinator({
    store, dataDir: dir, agents: [], resolveAgentProjectIds: () => ['p1'],
    executor: {
      setDelegationHooks(value) { hooks = value; },
      sessionPermissionMode(stage) {
        assert.equal(stage.id, parentStage.id);
        return permission;
      },
    },
  });
  t.after(() => { coordinator.stop(); db.close(); rmSync(dir, { recursive: true, force: true }); });
  const { delegation } = store.createDelegationAtomic({
    id: 'd_test', parentWorkItemId: parent.id, parentStageId: parentStage.id, parentAttempt: 1, parentRoundNumber: 1,
    chainId: 'chain_test', maxLimit: 2, maxParallelReadonly: 2, targetAgentId: 'reviewer', targetEngine: 'codex',
    effectivePermissionMode: 'auto', mode: 'readonly', title: '复核', instruction: '验证', clientRequestId: 'test',
    actor: 'agent:claude', childGoalPrompt: '复核',
  });
  const legacy = store.createWorkItem({
    projectId: 'p1', template: 'session', title: 'legacy', goal: '验证', parentWorkItemId: parent.id,
    permissionMode: 'bypassPermissions',
  });
  const legacyStage = store.listStageTasks(legacy.id)[0];
  for (permission of ['bypassPermissions', 'default', 'auto']) {
    assert.equal(hooks.childAuthority(delegation.childStageId).permission, permission);
    assert.equal(hooks.childAuthority(legacyStage.id).permission, permission);
  }
  assert.equal(store.getDelegation(delegation.id).effectivePermissionMode, 'auto', '审批查询不需要先写回 SQLite');
  store.syncChildDelegationsPermissionMode(parent.id, 'bypassPermissions');
  permission = undefined;
  assert.equal(hooks.childAuthority(delegation.childStageId).permission, 'auto', '主进程无记录时回退主工作项，不信任子任务旧高档');
});

test('P1 #2: stop failure keeps write delegation lock as stop_unconfirmed and blocks new tasks, reassign, and cascade cancel until confirmed', async () => {
  const { dir, db, store, parent, parentStage } = setupEnv();
  let failStop = true;
  const started = [];
  const coordinator = new DelegationCoordinator(store, {
    listAgents: () => [
      { id: 'local-claude', name: 'Claude', engine: 'claude-code', permissionMode: 'auto', projectIds: ['p1'], ready: true },
      { id: 'codex', name: 'Codex', engine: 'codex', permissionMode: 'auto', projectIds: ['p1'], ready: true },
    ],
    getParentContext: () => ({
      parentStageId: parentStage.id,
      parentAttempt: 1,
      parentRoundNumber: 1,
      parentAgentId: 'local-claude',
      parentAgentLabel: 'Claude',
      parentPermissionMode: 'auto',
      worktree: dir,
      isRunningTurn: false,
    }),
    captureWorktreeTree: () => 'tree-1',
    diffWorktreeFiles: () => [],
    startChildSession: d => { started.push(d); },
    continueChildSession: () => {},
    stopChildSession: async () => {
      if (failStop) throw new Error('unable to verify child PID exit');
    },
    wakeParentSession: () => {},
    listChildPendingApprovals: () => [],
    notifyParentChanged: () => {},
    longRunRemindMinutes: () => 30,
  }, dir);

  try {
    assert.ok(LATEST_SCHEMA_VERSION >= 62);
    const ipc = coordinator.attachParentSession(parent.id, parentStage.id, 1);

    const created = await sendFileBoxRequest({ dir: ipc.collabDir, nonce: ipc.nonce, stageId: ipc.stageId }, 'delegate', {
      to: 'codex',
      mode: 'write',
      task: '写入共享工作区改动',
    });
    assert.equal(created.ok, true);
    const dlgId = created.data.delegationId;
    // CD2-05 红线 6：自主 write 委派先经用户批准后才启动进入运行态
    await coordinator.resolveStartApproval(dlgId, true, '批准写任务', 'admin');

    // 1. Cancel fails stop confirmation -> status becomes stop_unconfirmed, lock stays held
    await assert.rejects(
      coordinator.cancelDelegation(dlgId, '用户取消'),
      /STOP_UNCONFIRMED/,
    );
    const afterFail = store.getDelegation(dlgId);
    assert.equal(afterFail?.status, 'stop_unconfirmed');
    assert.equal(store.listActiveDelegations(parent.id).length, 1);
    assert.equal(coordinator.buildCollaborationState(parent.id).blockedReason, 'stop_unconfirmed');

    // 2. While stop_unconfirmed, neither write nor readonly delegation is allowed
    const blockedWrite = await sendFileBoxRequest({ dir: ipc.collabDir, nonce: ipc.nonce, stageId: ipc.stageId }, 'delegate', {
      to: 'local-claude',
      mode: 'write',
      task: '试图并发写',
    });
    assert.equal(blockedWrite.ok, false);
    assert.equal(blockedWrite.code, 'WRITE_LOCKED');

    const blockedRead = await sendFileBoxRequest({ dir: ipc.collabDir, nonce: ipc.nonce, stageId: ipc.stageId }, 'delegate', {
      to: 'local-claude',
      mode: 'readonly',
      task: '试图在未确认停机时读',
    });
    assert.equal(blockedRead.ok, false);
    assert.equal(blockedRead.code, 'WRITE_LOCKED');

    // 3. Reassign and parent cascade cancel (archive/delete guard) must also reject while unconfirmed
    await assert.rejects(coordinator.reassignDelegation(dlgId, 'local-claude'), /409|仅限流暂停|改派/);
    await assert.rejects(coordinator.cancelActiveDelegationsForParent(parent.id, '归档前停止'), /STOP_UNCONFIRMED/);
    assert.equal(store.listActiveDelegations(parent.id).length, 1);

    // 4. Once stop succeeds, retry cancel confirms exit -> transitions to cancelled and releases lock
    failStop = false;
    const cancelled = await coordinator.cancelDelegation(dlgId, '确认停止');
    assert.equal(cancelled.status, 'cancelled');
    assert.equal(store.listActiveDelegations(parent.id).length, 0);

    const nextAllowed = await sendFileBoxRequest({ dir: ipc.collabDir, nonce: ipc.nonce, stageId: ipc.stageId }, 'delegate', {
      to: 'local-claude',
      mode: 'write',
      task: '停机确认后允许新写任务',
    });
    assert.equal(nextAllowed.ok, true);
  } finally {
    coordinator.stop();
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('P1 #2 runtime bridge: ensureStopped failure is not swallowed and child work item stays active', async () => {
  const { dir, db, store, parent, parentStage } = setupEnv();
  const fakeExecutor = {
    workspaceContextForWorkItem: () => ({ worktree: dir, isGitRepo: false, workspaceMode: 'local' }),
    session: () => ({ rounds: [], approvals: [], state: 'review', permissionMode: 'auto' }),
    hasLiveCollaborationEnv: () => ({ live: true, hasEnv: true, idle: false }),
    captureWorktreeTree: () => undefined,
    diffWorktreeTrees: () => [],
    liveState: async () => ({ available: false, inputs: [], approvals: [] }),
    interrupt: async () => {},
    ensureStopped: async () => { throw new Error('pid 4242 still alive after SIGKILL'); },
    processSettings: () => ({ delegationLongRunRemindMinutes: 30 }),
    notifySessionChange: () => {},
    isParked: () => false,
    sendInput: async () => 1,
    syncChildPermissionMode: async () => {},
  };
  const coordinator = createCockpitDelegationCoordinator({
    store,
    executor: fakeExecutor,
    agents: [
      { id: 'local-claude', role: 'Claude', engine: 'claude-code', permissionMode: 'auto' },
      { id: 'codex', role: 'Codex', engine: 'codex', permissionMode: 'auto' },
    ],
    resolveAgentProjectIds: () => ['p1'],
    dataDir: dir,
  });

  try {
    const ipc = coordinator.attachParentSession(parent.id, parentStage.id, 1);
    const created = await sendFileBoxRequest({ dir: ipc.collabDir, nonce: ipc.nonce, stageId: ipc.stageId }, 'delegate', {
      to: 'codex',
      mode: 'write',
      task: '测试运行时停机失败',
    });
    assert.equal(created.ok, true);
    const dlgId = created.data.delegationId;
    await coordinator.resolveStartApproval(dlgId, true, '批准写任务', 'admin');
    const childWorkItemId = store.getDelegation(dlgId).childWorkItemId;

    await assert.rejects(
      coordinator.cancelDelegation(dlgId, '取消'),
      /STOP_UNCONFIRMED.*pid 4242 still alive/,
    );
    assert.equal(store.getDelegation(dlgId)?.status, 'stop_unconfirmed');
    assert.notEqual(store.getWorkItem(childWorkItemId)?.status, 'cancelled', 'must not mark child work item cancelled when stop failed');
  } finally {
    coordinator.stop();
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('P1 #3: restart recovery delivers pending callback batch with zero loss and zero duplicate across both crash boundaries', async () => {
  const { dir, dbPath, db, store, parent, parentStage } = setupEnv();
  const parentInboxDir = join(dir, 'parent-inbox');
  const inbox = new AttemptInbox(parentInboxDir);

  let crashBeforeWrite = false;
  let crashAfterWriteBeforeConfirm = false;
  const makeCoordinator = (targetStore) => new DelegationCoordinator(targetStore, {
    listAgents: () => [
      { id: 'local-claude', name: 'Claude', engine: 'claude-code', permissionMode: 'auto', projectIds: ['p1'], ready: true },
      { id: 'codex', name: 'Codex', engine: 'codex', permissionMode: 'auto', projectIds: ['p1'], ready: true },
    ],
    getParentContext: () => ({
      parentStageId: parentStage.id,
      parentAttempt: 1,
      parentRoundNumber: 1,
      parentAgentId: 'local-claude',
      parentAgentLabel: 'Claude',
      parentPermissionMode: 'auto',
      worktree: dir,
      isRunningTurn: false,
    }),
    captureWorktreeTree: () => 'tree-1',
    diffWorktreeFiles: () => [],
    startChildSession: () => {},
    continueChildSession: () => {},
    stopChildSession: () => {},
    wakeParentSession: (_parentId, _stageId, message, _ids, deliveryKey) => {
      if (crashBeforeWrite) {
        throw new Error('simulated core crash before writing inbox');
      }
      inbox.send(claudeUserLine(message), { text: message, actor: 'core', ...(deliveryKey ? { deliveryKey } : {}) });
      if (crashAfterWriteBeforeConfirm) {
        throw new Error('simulated core crash after inbox write before DB confirm');
      }
    },
    listChildPendingApprovals: () => [],
    notifyParentChanged: () => {},
    longRunRemindMinutes: () => 30,
  }, dir);

  const c1 = makeCoordinator(store);
  try {
    const ipc = c1.attachParentSession(parent.id, parentStage.id, 1);
    const created = await sendFileBoxRequest({ dir: ipc.collabDir, nonce: ipc.nonce, stageId: ipc.stageId }, 'delegate', {
      to: 'codex',
      mode: 'readonly',
      task: '验证断点回传',
    });
    assert.equal(created.ok, true);
    const d1 = store.getDelegation(created.data.delegationId);

    // Crash Boundary A: batch persisted in SQLite, crash happens BEFORE writing parent inbox
    crashBeforeWrite = true;
    await assert.rejects(
      c1.onChildRoundSettled(d1.childStageId, { sessionState: 'review', conclusion: '结论 A' }),
      /crash before writing inbox/,
    );
    assert.equal(store.getDelegation(d1.id)?.deliveredToParent, false);
    assert.equal(store.listPendingDelegationDeliveries(parent.id).length, 1);
    assert.equal(inbox.entries().length, 0);

    // Restart coordinator #2 from same SQLite DB -> Crash Boundary B: writes inbox, crashes BEFORE SQLite confirm
    c1.stop();
    db.close();

    const reopened1 = openDatabase(dbPath);
    const store2 = new TaskStore(reopened1.db);
    const c2 = makeCoordinator(store2);
    crashBeforeWrite = false;
    crashAfterWriteBeforeConfirm = true;
    await assert.rejects(
      c2.reconcileOnStartup(),
      /crash after inbox write before DB confirm/,
    );
    assert.equal(inbox.entries().length, 1, 'parent inbox received the message exactly once');
    assert.equal(store2.getDelegation(d1.id)?.deliveredToParent, false, 'DB not yet confirmed');
    assert.equal(store2.listPendingDelegationDeliveries(parent.id).length, 1);

    // Restart coordinator #3 -> retries with same deliveryKey -> inbox deduplicates (still 1 entry!) and DB confirms delivered
    c2.stop();
    reopened1.db.close();

    const reopened2 = openDatabase(dbPath);
    const store3 = new TaskStore(reopened2.db);
    const c3 = makeCoordinator(store3);
    crashAfterWriteBeforeConfirm = false;
    await c3.reconcileOnStartup();

    assert.equal(inbox.entries().length, 1, 'idempotent retry must NOT duplicate message in parent inbox');
    assert.equal(store3.getDelegation(d1.id)?.deliveredToParent, true, 'DB confirmed delivered after receipt');
    assert.equal(store3.listPendingDelegationDeliveries(parent.id).length, 0);
    c3.stop();
    reopened2.db.close();
  } finally {
    c1.stop();
    try { db.close(); } catch {}
    rmSync(dir, { recursive: true, force: true });
  }
});

test('P1 #4: detaching parent session stops File-Box polling, respects attempt ownership, and honors longRunRemindMinutes=0', async () => {
  const { dir, db, store, parent, parentStage } = setupEnv();
  const coordinator = new DelegationCoordinator(store, {
    listAgents: () => [
      { id: 'local-claude', name: 'Claude', engine: 'claude-code', permissionMode: 'auto', projectIds: ['p1'], ready: true },
      { id: 'codex', name: 'Codex', engine: 'codex', permissionMode: 'auto', projectIds: ['p1'], ready: true },
    ],
    getParentContext: () => ({
      parentStageId: parentStage.id,
      parentAttempt: 1,
      parentRoundNumber: 1,
      parentAgentId: 'local-claude',
      parentAgentLabel: 'Claude',
      parentPermissionMode: 'auto',
      worktree: dir,
      isRunningTurn: false,
    }),
    captureWorktreeTree: () => 'tree-1',
    diffWorktreeFiles: () => [],
    startChildSession: () => {},
    continueChildSession: () => {},
    stopChildSession: () => {},
    wakeParentSession: () => {},
    listChildPendingApprovals: () => [],
    notifyParentChanged: () => {},
    longRunRemindMinutes: () => 30,
  }, dir);

  try {
    const ipc1 = coordinator.attachParentSession(parent.id, parentStage.id, 1);
    assert.equal(coordinator.isParentSessionAttached(parentStage.id, 1), true);

    // Upgrade to attempt 2; detaching stale attempt 1 must NOT detach attempt 2
    const ipc2 = coordinator.attachParentSession(parent.id, parentStage.id, 2);
    assert.equal(coordinator.isParentSessionAttached(parentStage.id, 2), true);
    coordinator.detachParentSession(parentStage.id, 1);
    assert.equal(coordinator.isParentSessionAttached(parentStage.id, 2), true, 'stale attempt detach must not stop newer attempt watcher');

    // Detaching attempt 2 stops polling immediately (request written afterwards is not processed)
    coordinator.detachParentSession(parentStage.id, 2);
    assert.equal(coordinator.isParentSessionAttached(parentStage.id), false);
    const resp = await sendFileBoxRequest({ dir: ipc2.collabDir, nonce: ipc2.nonce, stageId: ipc2.stageId, timeoutMs: 250 }, 'status', {});
    assert.equal(resp.ok, false, 'detached watcher must not answer File-Box requests');
    assert.equal(existsSync(ipc1.collabDir), true);

    // Verify per-session longRunRemindMinutes = 0 disables reminder instead of falling back to global 30m
    store.updateWorkItemCollaboration(parent.id, { enabled: true, longRunRemindMinutes: 0 });
    const ipc3 = coordinator.attachParentSession(parent.id, parentStage.id, 3);
    const created = await sendFileBoxRequest({ dir: ipc3.collabDir, nonce: ipc3.nonce, stageId: ipc3.stageId }, 'delegate', {
      to: 'codex',
      mode: 'readonly',
      task: '关闭长时提醒测试',
    });
    assert.equal(created.ok, true);
    store.updateDelegation(created.data.delegationId, {
      status: 'running',
      startedAt: new Date(Date.now() - 120 * 60_000).toISOString(),
    });
    const reminded = coordinator.sweepLongRunning();
    assert.equal(reminded.length, 0, 'session longRunRemindMinutes=0 must suppress reminder');
  } finally {
    coordinator.stop();
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
