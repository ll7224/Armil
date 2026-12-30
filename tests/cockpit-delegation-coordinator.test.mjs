import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDatabase } from '../src/task-center/db.ts';
import { TaskStore } from '../src/task-center/store.ts';
import { DelegationCoordinator } from '../src/task-center/delegation-coordinator.ts';
import { childExecution, childTurnOutcome } from '../src/task-center/delegation-outcome.ts';
import { buildParentCollaborationHint, buildTurnCollaborationDirective } from '../src/task-center/delegation-briefing.ts';
import { sendFileBoxRequest } from '../src/task-center/delegation-ipc.ts';
import { isSafeYanshiCollabCommand } from '../src/task-center/delegation.ts';
import { handleCollabMcpRpcRequest } from '../src/task-center/collab-mcp-server.ts';
import { CollabBrainStore } from '../src/task-center/collab-brain-store.ts';

function createHarness() {
  const dir = mkdtempSync(join(tmpdir(), 'yanshi-cd02-'));
  const { db } = openDatabase(join(dir, 'center.db'));
  let nowMs = Date.parse('2026-12-04T10:00:00.000Z');
  const store = new TaskStore(db, () => nowMs);

  const startedChildren = [];
  const continuedChildren = [];
  const stoppedChildren = [];
  const syncedPermissions = [];
  const wokenParents = [];
  let parentRunningTurn = true;
  let parentPermissionMode = 'auto';
  let wakeShouldThrow = false;
  let currentTree = 'tree_base';
  let diffMap = new Map();
  let pendingApprovals = [];
  let restartInspectFn = null;

  const agents = [
    { id: 'local-agy', name: 'Antigravity', engine: 'agy', model: 'gemini-4', permissionMode: 'auto', projectIds: ['p1'] },
    { id: 'local-codex', name: 'Codex', engine: 'codex', model: 'gpt-5.3-codex', permissionMode: 'bypassPermissions', projectIds: ['p1'] },
    { id: 'local-claude', name: 'Claude', engine: 'claude-code', model: 'claude-opus', permissionMode: 'auto', projectIds: ['p1'] },
  ];

  const parent = store.createWorkItem({
    projectId: 'p1',
    template: 'session',
    title: '导出功能开发',
    goal: '实现导出功能并校验',
    requestedAgents: { develop: 'local-agy' },
    permissionMode: 'auto',
    collaboration: { enabled: true, maxDelegationsPerChain: 6, maxParallelReadonly: 3, longRunRemindMinutes: 30 },
  });
  const parentStage = store.listStageTasks(parent.id)[0];

  const runtime = {
    listAgents: () => agents,
    getParentContext: () => ({
      parentStageId: parentStage.id,
      parentAttempt: 1,
      parentRoundNumber: 1,
      parentAgentId: 'local-agy',
      parentAgentLabel: 'Antigravity',
      parentPermissionMode,
      worktree: join(dir, 'wt'),
      baseRef: 'tree_init',
      isRunningTurn: parentRunningTurn,
    }),
    captureWorktreeTree: () => currentTree,
    diffWorktreeFiles: (_wt, from, to) => diffMap.get(`${from}->${to}`) ?? [],
    buildParentContextBriefing: () => '【父会话背景摘要】已重构 auth.ts 与 session.ts',
    startChildSession: (d, wt, prompt) => { startedChildren.push({ d, wt, prompt }); },
    continueChildSession: (d, wt, prompt) => { continuedChildren.push({ d, wt, prompt }); },
    syncChildPermissionMode: (d, permissionMode) => { syncedPermissions.push({ delegationId: d.id, permissionMode }); },
    stopChildSession: (d, reason) => { stoppedChildren.push({ d, reason }); },
    wakeParentSession: (parentId, stageId, msg, ids) => {
      if (wakeShouldThrow) throw new Error('simulated wakeup transient error');
      wokenParents.push({ parentId, stageId, msg, ids });
    },
    listChildPendingApprovals: () => pendingApprovals,
    childLogPath: d => `/logs/${d.childStageId}.log`,
    inspectChildAfterRestart: d => (restartInspectFn ? restartInspectFn(d) : { alive: false }),
    notifyParentChanged: () => {},
    longRunRemindMinutes: () => 30,
  };

  const coordinator = new DelegationCoordinator(store, runtime, dir, () => nowMs);
  return {
    dir, db, store, parent, parentStage, coordinator,
    startedChildren, continuedChildren, stoppedChildren, syncedPermissions, wokenParents,
    setNow: ms => { nowMs = ms; },
    advanceMs: ms => { nowMs += ms; },
    setParentRunning: v => { parentRunningTurn = v; },
    setParentPermissionMode: m => { parentPermissionMode = m; },
    setWakeShouldThrow: v => { wakeShouldThrow = v; },
    setTree: t => { currentTree = t; },
    setDiff: (from, to, files) => { diffMap.set(`${from}->${to}`, files); },
    setApprovals: list => { pendingApprovals = list; },
    setRestartInspect: fn => { restartInspectFn = fn; },
    cleanup: () => { coordinator.stop(); db.close(); rmSync(dir, { recursive: true, force: true }); },
  };
}

test('AC-01: an interrupted child requires matching, delivered user cancellation; error quotes in answers are inert', () => {
  const round = { state: 'interrupted', inputs: [{ seq: 5 }], steps: [] };
  const view = { state: 'interrupted', rounds: [round] };
  const entries = [{ seq: 4, kind: 'interrupt', actor: 'admin' }, { seq: 6, kind: 'interrupt', actor: 'admin' }];
  assert.equal(childTurnOutcome(view, entries, 5).faultKind, 'process_fatal');
  assert.equal(childTurnOutcome(view, entries, 6).faultKind, 'user_cancelled');
  assert.equal(childTurnOutcome(view, [{ ...entries[1], actor: 'core' }], 6).sessionState, 'failed');
  assert.equal(childTurnOutcome({ state: 'review', rounds: [{ ...round, state: 'review', conclusion: '例：HTTP 403 client_not_allowed' }] }, [], 5).sessionState, 'review');
  const snapshot = childExecution(1, {
    engine: 'codex', requestedModel: 'next-turn', accountName: '开发 user@internal.example', accountRouteLabel: '中转 · 127.0.0.1:3425',
  }, { seq: 5, method: 'turn/start', line: JSON.stringify({ params: { model: 'asked', effort: 'high', input: ['private input'] } }) }, { reportedModel: 'reported' });
  assert.equal(snapshot.requestedModel, 'asked');
  assert.equal(snapshot.reportedModel, 'reported');
  assert.equal(snapshot.reportedEffort, undefined);
  assert.equal(snapshot.routeLabel, '中转');
  assert.doesNotMatch(JSON.stringify(snapshot), /private input|next-turn|internal.example|127\.0\.0\.1/);
  const settings = { engine: 'claude-code', requestedModel: 'next-turn', requestedEffort: 'low' };
  const frozen = childExecution(1, settings, { seq: 1, requestedModel: 'this-turn', requestedEffort: 'high' });
  assert.equal(frozen.requestedModel, 'this-turn');
  assert.equal(frozen.requestedEffort, 'high');
  assert.equal(childExecution(1, settings, { seq: 1 }).requestedModel, undefined, '缺少历史请求不能回填当前配置');
});

test('AC-01: concurrent stop holds the lock; restart retains the refusal even when the user also cancelled', async t => {
  const h = createHarness();
  t.after(h.cleanup);
  const { delegations: [d] } = await h.coordinator.dispatchManualDelegations(h.parent.id, { targetAgentId: 'local-codex' });
  const outcome = { sessionState: 'failed', faultKind: 'client_not_allowed', error: 'HTTP 403 · client_not_allowed' };
  h.coordinator.runtime.stopChildSession = async () => {
    await h.coordinator.onChildRoundSettled(d.childStageId, outcome);
    throw new Error('no receipt');
  };
  h.setParentRunning(false);
  await assert.rejects(h.coordinator.cancelDelegation(d.id), /STOP_UNCONFIRMED/);
  assert.equal(h.store.getDelegation(d.id).status, 'stop_unconfirmed');
  h.setRestartInspect(() => ({ alive: false, settled: outcome }));
  await h.coordinator.reconcileOnStartup();
  const stopped = h.store.getDelegation(d.id);
  assert.equal(stopped.status, 'cancelled');
  assert.equal(stopped.faultKind, outcome.faultKind);
  assert.match(stopped.error, /client_not_allowed/);
  assert.equal(h.wokenParents.length, 0);
});

test('AC-01: restart preserves a structured rejection and never delivers a second callback', async t => {
  const h = createHarness();
  t.after(h.cleanup);
  const { delegations: [d] } = await h.coordinator.dispatchManualDelegations(h.parent.id, { targetAgentId: 'local-codex' });
  const error = { kind: 'client_not_allowed', summary: '渠道拒绝当前客户端', detail: 'HTTP 403 · client_not_allowed' };
  const settled = childTurnOutcome({ state: 'waiting', rounds: [{ state: 'waiting', inputs: [], steps: [], error }] }, [], 0, '进程已退出');
  h.setRestartInspect(() => ({ alive: false, settled }));
  h.setParentRunning(false);
  const restarted = new DelegationCoordinator(h.store, h.coordinator.runtime, h.dir);
  t.after(() => restarted.stop());
  await restarted.reconcileOnStartup();
  await restarted.reconcileOnStartup();
  await restarted.onChildRoundSettled(d.childStageId, { sessionState: 'review', conclusion: '迟到的成功' });
  const stored = h.store.getDelegation(d.id);
  assert.equal(stored.status, 'failed');
  assert.equal(stored.faultKind, error.kind);
  assert.equal(h.wokenParents.length, 1);
  assert.match(h.wokenParents[0].msg, /执行失败.*403.*client_not_allowed/);
  assert.doesNotMatch(h.wokenParents[0].msg, /已取消|迟到的成功/);
});

test('CD-02: end-to-end single delegation -> barrier wakeup -> --continue recheck -> permission cap & readonly breach detection', async () => {
  const h = createHarness();
  try {
    const ipc = h.coordinator.attachParentSession(h.parent.id, h.parentStage.id, 1);

    // 1. Parent (agy, auto) delegates readonly review to Codex (default bypassPermissions -> capped to auto!)
    const res1 = await sendFileBoxRequest({ dir: ipc.collabDir, nonce: ipc.nonce, stageId: ipc.stageId }, 'delegate', {
      to: 'codex',
      title: '兜底校验导出逻辑',
      task: '检查边界和内存占用',
      mode: 'readonly',
      files: ['src/export.ts'],
    });
    assert.equal(res1.ok, true);
    const d1Id = res1.data.delegationId;
    assert.equal(res1.data.effectivePermissionMode, 'auto', 'child bypassPermissions must be capped to parent auto');
    assert.equal(h.startedChildren.length, 1);
    assert.match(h.startedChildren[0].prompt, /只读硬约束/);

    // 2. Child finishes while parent is STILL running turn 1 -> must NOT wake parent early!
    h.setTree('tree_breach');
    h.setDiff('tree_base', 'tree_breach', [{ status: 'M', path: 'src/export.ts', additions: 2, deletions: 1 }]);
    const d1 = h.store.getDelegation(d1Id);
    await h.coordinator.onChildRoundSettled(d1.childStageId, {
      sessionState: 'review',
      conclusion: '发现 2 个边界缺陷',
    });
    assert.equal(h.wokenParents.length, 0, 'must wait for parent turn to end');
    const settled = h.store.getDelegation(d1Id);
    assert.deepEqual(settled.readonlyBreachFiles, ['src/export.ts']);

    // 3. Parent finishes turn 1 -> barrier triggers wakeup ONCE with readonly breach alert!
    h.setParentRunning(false);
    await h.coordinator.onParentRoundSettled(h.parent.id);
    assert.equal(h.wokenParents.length, 1);
    assert.match(h.wokenParents[0].msg, /只读越权告警/);
    assert.match(h.wokenParents[0].msg, /发现 2 个边界缺陷/);

    // Duplicate call is strictly idempotent
    await h.coordinator.onParentRoundSettled(h.parent.id);
    assert.equal(h.wokenParents.length, 1);

    // 4. Parent fixes code and calls --continue d1Id for re-verification
    h.setParentRunning(true);
    h.setTree('tree_fixed');
    h.setDiff('tree_breach', 'tree_fixed', [{ status: 'M', path: 'src/export.ts', additions: 5, deletions: 2 }]);
    const res2 = await sendFileBoxRequest({ dir: ipc.collabDir, nonce: ipc.nonce, stageId: ipc.stageId }, 'delegate', {
      continueDelegationId: d1Id,
      task: '我已修复 2 个缺陷，请复检',
    });
    assert.equal(res2.ok, true);
    assert.equal(res2.data.continued, true);
    assert.equal(res2.data.runNumber, 1);
    assert.equal(h.continuedChildren.length, 1);
    assert.match(h.continuedChildren[0].prompt, /协作复检 #1/);
    assert.match(h.continuedChildren[0].prompt, /src\/export\.ts/);

    h.setParentRunning(false);
    await h.coordinator.onParentRoundSettled(h.parent.id);
    assert.equal(h.wokenParents.length, 1, 'child still running, do not wake');

    await h.coordinator.onChildRoundSettled(d1.childStageId, {
      sessionState: 'review',
      conclusion: '复检全部通过',
    });
    assert.equal(h.wokenParents.length, 2);
    assert.match(h.wokenParents[1].msg, /复检 #1/);
    assert.match(h.wokenParents[1].msg, /复检全部通过/);
  } finally {
    h.cleanup();
  }
});

test('CD-02: parallel readonly barrier (3 children), 4th rejected, needs_clarification routed to parent, failure streak 2 blocks', async () => {
  const h = createHarness();
  try {
    const ipc = h.coordinator.attachParentSession(h.parent.id, h.parentStage.id, 1);

    // Fan out 3 parallel readonly delegations (Codex + Claude + agy clean eyes)
    const r1 = await sendFileBoxRequest({ dir: ipc.collabDir, nonce: ipc.nonce, stageId: ipc.stageId }, 'delegate', { to: 'codex', task: '审边界' });
    const r2 = await sendFileBoxRequest({ dir: ipc.collabDir, nonce: ipc.nonce, stageId: ipc.stageId }, 'delegate', { to: 'claude', task: '审架构' });
    const r3 = await sendFileBoxRequest({ dir: ipc.collabDir, nonce: ipc.nonce, stageId: ipc.stageId }, 'delegate', { to: 'agy', task: '独立复核' });
    assert.equal(r1.ok && r2.ok && r3.ok, true);

    // 4th concurrent readonly rejected
    const r4 = await sendFileBoxRequest({ dir: ipc.collabDir, nonce: ipc.nonce, stageId: ipc.stageId }, 'delegate', { to: 'codex', task: '超并发' });
    assert.equal(r4.ok, false);
    assert.equal(r4.code, 'CONCURRENCY_LIMIT');

    h.setParentRunning(false);
    await h.coordinator.onParentRoundSettled(h.parent.id);

    // Finish #1 (normal) & #2 (question -> needs_clarification routed to parent, NOT human!)
    await h.coordinator.onChildRoundSettled(h.store.getDelegation(r1.data.delegationId).childStageId, { sessionState: 'review', conclusion: 'Codex OK' });
    await h.coordinator.onChildRoundSettled(h.store.getDelegation(r2.data.delegationId).childStageId, { sessionState: 'question', conclusion: '旧接口还要兼容吗？' });
    assert.equal(h.wokenParents.length, 0, 'barrier waits for all 3');
    assert.equal(h.store.getDelegation(r2.data.delegationId).status, 'needs_clarification');

    // Finish #3 -> single aggregated wakeup with all 3 results
    await h.coordinator.onChildRoundSettled(h.store.getDelegation(r3.data.delegationId).childStageId, { sessionState: 'review', conclusion: 'agy OK' });
    assert.equal(h.wokenParents.length, 1);
    assert.equal(h.wokenParents[0].ids.length, 3);
    assert.match(h.wokenParents[0].msg, /3 个子任务已全部结束/);
    assert.match(h.wokenParents[0].msg, /提出澄清问题/);

    // Failure #1 -> delivered back to parent for autonomous retry/reassign
    h.setParentRunning(false);
    const f1 = await sendFileBoxRequest({ dir: ipc.collabDir, nonce: ipc.nonce, stageId: ipc.stageId }, 'delegate', { to: 'codex', task: '跑单测' });
    await h.coordinator.onChildRoundSettled(h.store.getDelegation(f1.data.delegationId).childStageId, { sessionState: 'failed', error: 'timeout 1' });
    assert.equal(h.wokenParents.length, 2, '1st failure wakes parent to decide retry/reassign');

    // Failure #2 on same target -> consecutiveFailures=2 blocks auto-wakeup & enters needs-user state!
    const f2 = await sendFileBoxRequest({ dir: ipc.collabDir, nonce: ipc.nonce, stageId: ipc.stageId }, 'delegate', { to: 'codex', task: '再跑单测' });
    await h.coordinator.onChildRoundSettled(h.store.getDelegation(f2.data.delegationId).childStageId, { sessionState: 'failed', error: 'timeout 2' });
    assert.equal(h.wokenParents.length, 2, '2nd consecutive failure must block auto-wakeup');
    const state = h.coordinator.buildCollaborationState(h.parent.id);
    assert.equal(state.blockedReason, 'consecutive_failures');
  } finally {
    h.cleanup();
  }
});

test('CD-02: pause auto-resume, long-running soft remind (30m), reassign on 429, and restart idempotent reconcile', async () => {
  const h = createHarness();
  try {
    const ipc = h.coordinator.attachParentSession(h.parent.id, h.parentStage.id, 1);
    const r1 = await sendFileBoxRequest({ dir: ipc.collabDir, nonce: ipc.nonce, stageId: ipc.stageId }, 'delegate', { to: 'codex', task: '大仓库全量校验' });
    const d1 = h.store.getDelegation(r1.data.delegationId);

    // Pause auto-resume before child ends
    await h.coordinator.setAutoResumePaused(h.parent.id, true);

    // Advance 31 minutes -> soft reminder fires once, process NOT stopped
    h.advanceMs(31 * 60_000);
    const reminded = h.coordinator.sweepLongRunning();
    assert.equal(reminded.length, 1);
    assert.ok(reminded[0].longRunRemindedAt);
    assert.equal(h.stoppedChildren.length, 0, 'long running never hard-kills');
    assert.equal(h.coordinator.sweepLongRunning().length, 0, 'reminds only once');

    // Child completes while paused -> must NOT wake parent yet
    h.setParentRunning(false);
    await h.coordinator.onChildRoundSettled(d1.childStageId, { sessionState: 'review', conclusion: '审查完成' });
    assert.equal(h.wokenParents.length, 0);

    // User resumes -> immediately wakes parent once
    await h.coordinator.setAutoResumePaused(h.parent.id, false);
    assert.equal(h.wokenParents.length, 1);

    // Rate limited -> reassign to Claude
    const r2 = await sendFileBoxRequest({ dir: ipc.collabDir, nonce: ipc.nonce, stageId: ipc.stageId }, 'delegate', { to: 'codex', task: '被限流任务' });
    const d2 = h.store.getDelegation(r2.data.delegationId);
    h.coordinator.onChildRateLimited(d2.childStageId, '429 quota exceeded');
    assert.equal(h.coordinator.buildCollaborationState(h.parent.id).blockedReason, 'rate_limited');
    const reassigned = await h.coordinator.reassignDelegation(d2.id, 'local-claude');
    assert.equal(reassigned.targetAgentId, 'local-claude');
    assert.equal(h.store.getDelegation(d2.id).status, 'cancelled');

    // Simulate core restart while reassigned child finished during downtime -> reconcile wakes parent exactly once!
    h.setRestartInspect(d => d.id === reassigned.id ? { alive: false, settled: { sessionState: 'review', conclusion: 'Claude 接替校验通过' } } : { alive: false });
    const coordinator2 = new DelegationCoordinator(h.store, {
      ...h.coordinator['runtime'],
    }, h.dir);
    await coordinator2.reconcileOnStartup();
    assert.equal(h.wokenParents.length, 2);
    assert.match(h.wokenParents[1].msg, /Claude 接替校验通过/);
    await coordinator2.reconcileOnStartup();
    assert.equal(h.wokenParents.length, 2, 'restart reconcile is strictly idempotent');
    coordinator2.stop();
  } finally {
    h.cleanup();
  }
});

test('Review regressions: wakeup failure rollback, --include-context on delegate & reassign, --continue permission re-cap, cross-chain pause, and manual child follow-up', async () => {
  const h = createHarness();
  try {
    const ipc = h.coordinator.attachParentSession(h.parent.id, h.parentStage.id, 1);

    // 1. --include-context attaches parent context briefing on initial delegate AND on reassign
    const rCtx = await sendFileBoxRequest({ dir: ipc.collabDir, nonce: ipc.nonce, stageId: ipc.stageId }, 'delegate', {
      to: 'codex',
      task: '结合上下文审查 auth',
      includeContext: true,
    });
    assert.equal(rCtx.ok, true);
    assert.match(h.startedChildren[0].prompt, /父会话背景摘要/);
    const dCtx = h.store.getDelegation(rCtx.data.delegationId);
    h.coordinator.onChildRateLimited(dCtx.childStageId, '429');
    const reassigned = await h.coordinator.reassignDelegation(dCtx.id, 'local-claude');
    assert.match(h.startedChildren[1].prompt, /父会话背景摘要/, 'reassign must preserve --include-context briefing');

    // 2. Wakeup delivery failure rolls back delivered_to_parent = 0 so subsequent retry succeeds!
    h.setParentRunning(false);
    h.setWakeShouldThrow(true);
    await assert.rejects(
      h.coordinator.onChildRoundSettled(reassigned.childStageId, { sessionState: 'review', conclusion: '上下文审查通过' }),
      /simulated wakeup transient error/,
    );
    assert.equal(h.store.getDelegation(reassigned.id)?.deliveredToParent, false, 'must roll back deliveredToParent on wake error');

    h.setWakeShouldThrow(false);
    const woke = await h.coordinator.maybeWakeParent(h.parent.id);
    assert.equal(woke, true);
    assert.equal(h.wokenParents.length, 1);
    assert.equal(h.store.getDelegation(reassigned.id)?.deliveredToParent, true);

    // 3. Manual follow-up in Workbench updates conclusion & diff WITHOUT spuriously re-waking parent
    h.coordinator.onManualChildInput(reassigned.childStageId);
    assert.equal(h.store.getDelegation(reassigned.id)?.status, 'running');
    assert.equal(h.store.getDelegation(reassigned.id)?.deliveredToParent, true);
    await h.coordinator.onChildRoundSettled(reassigned.childStageId, { sessionState: 'review', conclusion: '追问补充结论：无遗漏' });
    assert.equal(h.store.getDelegation(reassigned.id)?.conclusion, '追问补充结论：无遗漏');
    assert.equal(h.wokenParents.length, 1, 'manual side-chat must not spuriously re-wake parent');

    // 4. Parent downgrades permission to default -> --continue re-caps child effectivePermissionMode to default!
    h.setParentPermissionMode('default');
    const rCont = await sendFileBoxRequest({ dir: ipc.collabDir, nonce: ipc.nonce, stageId: ipc.stageId }, 'delegate', {
      continueDelegationId: reassigned.id,
      task: '降权后复检',
    });
    assert.equal(rCont.ok, true);
    assert.equal(h.store.getDelegation(reassigned.id)?.effectivePermissionMode, 'default');

    // 5. Pause before beginUserChain rotates chain -> unpausing still wakes undelivered delegation from previous chain!
    await h.coordinator.setAutoResumePaused(h.parent.id, true);
    await h.coordinator.onChildRoundSettled(reassigned.childStageId, { sessionState: 'review', conclusion: '跨链暂停后完成' });
    assert.equal(h.wokenParents.length, 1);
    h.coordinator.beginUserChain(h.parent.id);
    assert.equal(h.coordinator.buildCollaborationState(h.parent.id).autoResumePaused, true, 'must reflect undelivered paused chain');
    await h.coordinator.setAutoResumePaused(h.parent.id, false);
    assert.equal(h.wokenParents.length, 2, 'unpausing must unpause undelivered chain and wake parent');
  } finally {
    h.cleanup();
  }
});

test('B+C backend: SOTA reviewer model/effort auto-applies on delegate, strategy briefing embeds exact flags, and dispatchManualDelegations runs dual_review with configured SOTA models', async () => {
  const h = createHarness();
  try {
    const { store, coordinator, parent, parentStage, startedChildren } = h;
    store.updateWorkItemCollaboration(parent.id, {
      enabled: true,
      strategy: 'dual_review',
      reviewers: [
        { agentId: 'local-codex', model: 'gpt-5.3-codex', effort: 'xhigh', focus: '边界与回归' },
        { agentId: 'local-claude', model: 'claude-opus-4-6', effort: 'max', focus: '架构与简洁性' },
      ],
      maxDelegationsPerChain: 6,
      maxParallelReadonly: 3,
      maxDepth: 1,
      longRunRemindMinutes: 30,
    });

    const policy = coordinator.effectivePolicy(parent.id);
    const allowed = coordinator.resolveAllowedAgents(parent.id);
    const hint = buildParentCollaborationHint(policy, allowed);
    assert.match(hint, /双引擎并行复核/);
    assert.match(hint, /--to local-codex --model gpt-5\.3-codex --effort xhigh/);
    assert.match(hint, /--to local-claude --model claude-opus-4-6 --effort max/);

    const turnDir = buildTurnCollaborationDirective(policy, allowed);
    assert.ok(turnDir && /双引擎并行复核/.test(turnDir));

    // 1. Agent delegates via File-Box WITHOUT specifying --model or --effort -> coordinator auto-applies configured SOTA model & effort!
    const attached = coordinator.attachParentSession(parent.id, parentStage.id, 1);
    const res = await sendFileBoxRequest({
      dir: attached.collabDir,
      nonce: attached.nonce,
      stageId: parentStage.id,
    }, 'delegate', {
      to: 'local-codex',
      title: '自动继承 SOTA 模型校验',
      task: '核查边界条件',
      mode: 'readonly',
    });
    assert.equal(res.ok, true);
    assert.equal(res.data.targetModel, 'gpt-5.3-codex');
    assert.equal(res.data.targetEffort, 'xhigh');
    const createdChild = store.getWorkItem(store.getDelegation(res.data.delegationId).childWorkItemId);
    assert.equal(createdChild.model, 'gpt-5.3-codex');
    assert.equal(createdChild.effort, 'xhigh');

    // Finish first child so dual_review manual dispatch can launch 2 concurrent children cleanly
    await coordinator.onChildRoundSettled(store.getDelegation(res.data.delegationId).childStageId, {
      sessionState: 'review',
      conclusion: '首轮核查完毕',
    });

    // 2. Manual dual_review preset dispatch launches both configured SOTA reviewers in parallel!
    const dispatched = await coordinator.dispatchManualDelegations(parent.id, {
      preset: 'dual_review',
      roundNumber: 2,
    });
    assert.equal(dispatched.delegations.length, 2);
    assert.equal(dispatched.delegations[0].targetAgentId, 'local-codex');
    assert.equal(dispatched.delegations[0].targetModel, 'gpt-5.3-codex');
    assert.equal(dispatched.delegations[0].targetEffort, 'xhigh');
    assert.equal(dispatched.delegations[1].targetAgentId, 'local-claude');
    assert.equal(dispatched.delegations[1].targetModel, 'claude-opus-4-6');
    assert.equal(dispatched.delegations[1].targetEffort, 'max');
    assert.equal(startedChildren.length, 3);
  } finally {
    h.cleanup();
  }
});

test('Subtask permissions strictly follow parent permission mode on delegate, --continue, manual dispatch, and live parent switch', async () => {
  const h = createHarness();
  try {
    const { store, coordinator, parent, parentStage, syncedPermissions } = h;
    const attached = coordinator.attachParentSession(parent.id, parentStage.id, 1);

    // 1. Parent is in bypassPermissions while local-claude default is auto -> child MUST inherit bypassPermissions (no silent downgrade!)
    h.setParentPermissionMode('bypassPermissions');
    const delRes = await sendFileBoxRequest({
      dir: attached.collabDir,
      nonce: attached.nonce,
      stageId: parentStage.id,
    }, 'delegate', {
      to: 'local-claude',
      title: '跟随主会话全量放开校验',
      task: '只读核查测试覆盖',
      mode: 'readonly',
    });
    assert.equal(delRes.ok, true);
    const d1 = store.getDelegation(delRes.data.delegationId);
    assert.equal(d1.effectivePermissionMode, 'bypassPermissions', 'child must follow parent bypassPermissions instead of downgrading to agent default auto');
    assert.equal(store.getWorkItem(d1.childWorkItemId).permissionMode, 'bypassPermissions');

    // 2. Parent switches down to default -> syncChildPermissionsFromParent propagates immediately to DB & runtime
    h.setParentPermissionMode('default');
    const syncedCount = await coordinator.syncChildPermissionsFromParent(parent.id, 'default');
    assert.equal(syncedCount, 1);
    assert.equal(store.getDelegation(d1.id).effectivePermissionMode, 'default');
    assert.equal(store.getWorkItem(d1.childWorkItemId).permissionMode, 'default');
    assert.deepEqual(syncedPermissions.at(-1), { delegationId: d1.id, permissionMode: 'default' });

    // 3. Finish child, upgrade parent back to bypassPermissions, then --continue -> child upgrades to bypassPermissions & syncs runtime before launch!
    await coordinator.onChildRoundSettled(d1.childStageId, { sessionState: 'review', conclusion: '首轮完成' });
    h.setParentPermissionMode('bypassPermissions');
    const contRes = await sendFileBoxRequest({
      dir: attached.collabDir,
      nonce: attached.nonce,
      stageId: parentStage.id,
    }, 'delegate', {
      continueDelegationId: d1.id,
      task: '第二轮复检',
    });
    assert.equal(contRes.ok, true);
    assert.equal(store.getDelegation(d1.id).effectivePermissionMode, 'bypassPermissions');
    assert.equal(store.getWorkItem(d1.childWorkItemId).permissionMode, 'bypassPermissions');
    assert.deepEqual(syncedPermissions.at(-1), { delegationId: d1.id, permissionMode: 'bypassPermissions' });

    // 4. Manual dispatch also follows parent bypassPermissions even for agent with default auto
    await coordinator.onChildRoundSettled(d1.childStageId, { sessionState: 'review', conclusion: '复检通过' });
    const manual = await coordinator.dispatchManualDelegations(parent.id, {
      targetAgentId: 'local-claude',
      mode: 'readonly',
      title: '手动补派跟随权限',
    });
    assert.equal(manual.delegations[0].effectivePermissionMode, 'bypassPermissions');
  } finally {
    h.cleanup();
  }
});

test('Autonomous decision chain: collab_decide MCP/IPC, enriched collab_agents stats, auto-capture on delegate, and non-blocking L3', async () => {
  const h = createHarness();
  try {
    const { db, store, coordinator, parent, parentStage } = h;
    const brain = new CollabBrainStore(db);
    brain.upsertRouteStat({
      statKey: 'p1|feature|codex|gpt-5.3-codex|acc1',
      scope: 'project',
      projectId: 'p1',
      taskKind: 'feature',
      engine: 'codex',
      model: 'gpt-5.3-codex',
      accountId: 'acc1',
      sampleCount: 12,
      ewmaHitRate: 0.88,
      ewmaReliability: 0.96,
      ewmaLatencyMs: 24500,
      authBlockStreak: 0,
      updatedAt: '2026-12-04T09:59:00.000Z',
    });
    coordinator.setBrainStore(brain);
    const attached = coordinator.attachParentSession(parent.id, parentStage.id, 1);

    // 1. Unified autonomous session (lifecycleMode !== 'full_cycle') routed to L3 MUST NOT auto-create blocking lifecycle row
    const l3ChainId = coordinator.beginUserChain(parent.id, '大型架构重构，涉及多个子系统拆分', { attempt: 1, roundNumber: 1 });
    assert.equal(store.getCollaborationLifecycle(l3ChainId), undefined, 'normal unified autonomous session must not hijack L3 into blocking lifecycle');

    // 2. isSafeYanshiCollabCommand allows `yanshi-collab decide`
    assert.equal(isSafeYanshiCollabCommand('yanshi-collab decide --stage assess --decision "直接实现" --rationale "改动范围小"'), true);

    // 3. collab_agents returns enriched capability, isCurrentParent, context, and historical brain stats
    const agentsRes = await sendFileBoxRequest({
      dir: attached.collabDir,
      nonce: attached.nonce,
      stageId: parentStage.id,
    }, 'agents');
    assert.equal(agentsRes.ok, true);
    const codexAgent = agentsRes.data.agents.find(a => a.id === 'local-codex');
    const agyAgent = agentsRes.data.agents.find(a => a.id === 'local-agy');
    assert.equal(agyAgent.isCurrentParent, true);
    assert.equal(codexAgent.isCurrentParent, false);
    assert.equal(codexAgent.stats.samples, 12);
    assert.equal(codexAgent.stats.hitRate, 0.88);
    assert.equal(codexAgent.stats.reliability, 0.96);
    assert.equal(agentsRes.data.context.parentAgentId, 'local-agy');

    // 4. collab_decide via MCP records model-driven decision with auto-enriched agent metadata
    const mcpDecide = await handleCollabMcpRpcRequest({
      id: 'dec-1',
      method: 'tools/call',
      params: {
        name: 'collab_decide',
        arguments: {
          stage: 'assess',
          complexity: 'complex',
          decision: '主 Agent 负责核心状态机实现，委派 Codex 做只读边界与回归复核',
          rationale: '涉及多模块重构且 Codex 在本项目历史复核命中率 88%、可靠性 96%',
          agentChoices: [
            { agentId: 'local-codex', role: '边界与回归审查', reason: '历史命中率 88%，擅长边界排查', selected: true },
            { agentId: 'local-claude', reason: '当前任务无需双路并行，避免冗余耗时', selected: false },
          ],
          evidence: ['src/task-center/db.ts', 'codex 命中率 88% (12 样本)'],
        },
      },
    }, { dir: attached.collabDir, nonce: attached.nonce, stageId: parentStage.id });
    assert.notEqual(mcpDecide.result.isError, true);
    const parsedDec = JSON.parse(mcpDecide.result.content[0].text);
    assert.equal(parsedDec.ok, true);
    assert.equal(parsedDec.data.decision.source, 'model');
    assert.equal(parsedDec.data.decision.agentChoices[0].agentName, 'Codex');
    assert.equal(parsedDec.data.decision.agentChoices[0].engine, 'codex');

    // 5. delegate automatically captures a linked 'delegate' decision node
    const delRes = await sendFileBoxRequest({
      dir: attached.collabDir,
      nonce: attached.nonce,
      stageId: parentStage.id,
    }, 'delegate', {
      to: 'local-codex',
      title: '边界与并发回归核验',
      reason: '核心状态机改动需独立视角核查竞态',
      task: '只读核验边界与回归风险',
      mode: 'readonly',
      files: ['src/task-center/store.ts'],
    });
    assert.equal(delRes.ok, true);
    const state = coordinator.buildCollaborationState(parent.id);
    assert.equal(state.decisions.length, 2);
    assert.equal(state.decisions[0].stage, 'assess');
    assert.equal(state.decisions[1].stage, 'delegate');
    assert.equal(state.decisions[1].source, 'auto');
    assert.equal(state.decisions[1].delegationId, delRes.data.delegationId);
    assert.equal(state.decisions[1].agentChoices[0].agentId, 'local-codex');
    assert.deepEqual(state.decisions[1].evidence, ['src/task-center/store.ts']);
  } finally {
    h.cleanup();
  }
});
