import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
const execFileAsync = promisify(execFile);
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDatabase, LATEST_SCHEMA_VERSION } from '../src/task-center/db.ts';
import { LocalWorktreeManager } from '../src/task-center/local-worktrees.ts';
import { IntakeQueueService } from '../src/task-center/intake-queue.ts';
import { TaskStore } from '../src/task-center/store.ts';
import { AdminTokenStore } from '../src/task-center/auth.ts';
import { HostIdentityService } from '../src/task-center/host-identity.ts';
import { DelegationCoordinator } from '../src/task-center/delegation-coordinator.ts';
import { createCockpitDelegationCoordinator } from '../src/task-center/delegation-runtime.ts';
import { sendFileBoxRequest } from '../src/task-center/delegation-ipc.ts';
import { handleCollabMcpRpcRequest } from '../src/task-center/collab-mcp-server.ts';
import { isSafeYanshiCollabCommand } from '../src/task-center/delegation.ts';
import {
  evaluatePlanRiskGate,
  sanitizeDeliveryBranchName,
  validatePlanChallengeEvidence,
} from '../src/task-center/collaboration-v4.ts';
import { sanitizeCollaborationDefaultPolicy } from '../src/task-center/collaboration-defaults.ts';
import { createTaskCenterServer } from '../src/task-center/http.ts';
import { buildOpenApiDocument } from '../src/task-center/api-contract.ts';
import { extractCockpitPushCandidate } from '../src/task-center/push-relay.ts';
import { isDeviceAllowedRoute } from '../src/task-center/device-route-policy.ts';

const COLLAB_CLI = fileURLToPath(new URL('../scripts/cockpit/yanshi-collab.cjs', import.meta.url));

const route = (id, channel, accountId, model = 'a', agentId = 'codex', engine = agentId, tier = 1) => ({
  id, agentId, name: agentId, engine, model, tier,
  accountId, channel, accountLabel: accountId, routeLabel: channel,
});
const codexRoute = route('r-codex', 'official', 'acc-codex', 'gpt-5', 'local-codex', 'codex', 1);
const claudeRoute = route('r-claude', 'official', 'acc-claude', 'claude-sonnet', 'local-claude', 'claude-code', 1);
const execution = { stageAttempt: 1, inputSeq: 1, requestedModel: 'gpt-5', reportedModel: 'gpt-5' };
const cleanSuccess = (conclusion = '方案质疑通过，无阻塞问题') => ({
  sessionState: 'review',
  conclusion,
  execution,
});

function fixture(t, policy = {}, routes = [codexRoute, claudeRoute], goal = '实现全流程闭环需求', viaQueue = false) {
  const dir = mkdtempSync(join(tmpdir(), 'armil-v4-'));
  const file = join(dir, 'center.db');
  const { db } = openDatabase(file);
  const store = new TaskStore(db);
  const collaboration = {
    enabled: true, version: 3, processEnabled: true,
    lifecycleMode: 'full_cycle', lifecycleScope: 'session', ...policy,
  };
  const queue = viaQueue ? new IntakeQueueService({
    db, store, listProjects: () => [{ id: 'demo', name: 'Demo', workspaceDir: dir }],
    listAgentIds: () => ['local-claude'],
  }) : undefined;
  const parent = queue
    ? store.updateWorkItemCollaboration(queue.enqueue({ projectId: 'demo', title: goal, goal }).item.workItemId, collaboration)
    : store.createWorkItem({
      template: 'session', projectId: 'demo', title: goal, goal, collaboration,
      requestedAgents: { develop: 'local-claude' },
    });
  const stageId = store.listStageTasks(parent.id)[0].id;
  const started = [];
  const deliveries = [];
  const commitCalls = [];
  const h = { tree: 'tree-v1', running: false, routes, parent, stageId, store, db, dir, queue, started, deliveries, commitCalls };
  const runtime = {
    listAgents: () => [
      { id: 'local-claude', engine: 'claude-code', name: 'Claude', projectIds: ['demo'], permissionMode: 'auto' },
      ...routes
        .filter(r => r.agentId !== 'local-claude')
        .map(r => ({ id: r.agentId, engine: r.engine, name: r.name, projectIds: ['demo'], permissionMode: 'auto' })),
    ],
    listRoutes: () => h.routes,
    getParentContext: () => ({
      parentStageId: stageId,
      parentAttempt: 1,
      parentRoundNumber: 1,
      parentAgentId: 'local-claude',
      parentAgentLabel: 'Claude',
      parentPermissionMode: h.permission ?? 'auto',
      worktree: h.worktree ?? dir,
      baseRef: 'base-tree',
      isRunningTurn: h.running,
    }),
    captureWorktreeTree: () => h.tree,
    diffWorktreeFiles: (_w, a, b) => a === b ? [] : [{ path: 'src/demo.ts', status: 'M', additions: 10, deletions: 2 }],
    diffWorktreeFilesStrict: (_w, a, b) => a === b ? [] : [{ path: 'src/demo.ts', status: 'M', additions: 10, deletions: 2 }],
    startChildSession: d => { store.claimStage(d.childStageId, 'fake', 30000, d.targetAgentId); started.push(d); },
    continueChildSession: d => { started.push(d); },
    stopChildSession: async () => {},
    listChildPendingApprovals: () => [],
    wakeParentSession: (_pid, _stage, text, ids, key) => {
      if (h.failWake) throw new Error('模拟投递失败');
      if (!deliveries.some(x => x.key === key)) deliveries.push({ text, ids, key });
    },
    commitDeliveryToLocalBranch: (worktree, branchName, commitMessage) => {
      commitCalls.push({ worktree, branchName, commitMessage });
      if (h.realCommit) return h.realCommit(worktree, branchName, commitMessage);
      return { branchName, commitSha: 'abc1234', note: `已提交至本地分支 ${branchName}（未推送远端）` };
    },
    notifyParentChanged: () => {},
    longRunRemindMinutes: () => 30,
  };
  h.c = new DelegationCoordinator(store, runtime, dir);
  const { collabDir, nonce } = h.c.attachParentSession(parent.id, stageId, 1);
  h.ipc = { dir: collabDir, nonce, stageId, timeoutMs: 2500, pollMs: 5 };
  h.c.bindCollaborationTurn(parent.id, 1, 1);
  h.chainId = h.c.beginUserChain(parent.id, goal);
  t.after(() => {
    h.c.stop();
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return h;
}

const basePlan = (overrides = {}) => ({
  goalSummary: '新增配置导入与校验逻辑',
  architectureSummary: '在独立模块新增校验器并接入路由',
  subtasks: [
    { id: 'T1', title: '实现配置校验器', files: ['src/validator.ts'] },
    { id: 'T2', title: '接入接口并补齐单测', files: ['src/route.ts', 'tests/validator.test.mjs'] },
  ],
  affectedAreas: ['src/validator.ts', 'src/route.ts'],
  riskLevel: 'low',
  riskFactors: ['无数据库迁移'],
  triggeredHighRisks: [],
  openQuestions: [],
  challengeVerdict: 'approved',
  challengeSummary: 'Codex 红队复核认可边界处理',
  ...overrides,
});

test('SQLite v73 migration creates session_collaboration_lifecycles and cascades cleanly', t => {
  const dir = mkdtempSync(join(tmpdir(), 'armil-v73-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { db } = openDatabase(join(dir, 'center.db'));
  t.after(() => db.close());
  assert.ok(LATEST_SCHEMA_VERSION >= 73);
  const tbl = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='session_collaboration_lifecycles'").get();
  assert.equal(tbl?.name, 'session_collaboration_lifecycles');

  const store = new TaskStore(db);
  const parent = store.createWorkItem({ template: 'session', projectId: 'demo', title: 't', goal: 'g' });
  store.ensureDelegationChain('ch_1', parent.id, 6);
  const saved = store.upsertCollaborationLifecycle(parent.id, {
    chainId: 'ch_1',
    phase: 'analyze',
    updatedAt: new Date().toISOString(),
  }, 'core');
  assert.equal(saved.phase, 'analyze');
  assert.equal(store.getCollaborationLifecycle('ch_1')?.phase, 'analyze');
  assert.equal(store.listCollaborationLifecyclesByChainIds(['ch_1']).get('ch_1')?.phase, 'analyze');

  db.prepare('DELETE FROM session_collaboration_chains WHERE chain_id = ?').run('ch_1');
  assert.equal(store.getCollaborationLifecycle('ch_1'), undefined);
});

test('Risk Gate & Plan Challenge pure rules: low/medium auto-proceed, high/questions/blocking/triggers/always_ask pause', () => {
  const basePolicy = {
    enabled: true, version: 3, processEnabled: true, strategy: 'auto',
    lifecycleMode: 'full_cycle', planApprovalPolicy: 'auto_unless_high_risk',
    maxDelegationsPerChain: 6, maxParallelReadonly: 3, maxDepth: 1, longRunRemindMinutes: 30,
  };

  // Low/medium risk without questions or triggers -> auto_approved
  const lowGate = evaluatePlanRiskGate({ policy: basePolicy, params: basePlan({ riskLevel: 'medium' }), challengeVerdict: 'approved' });
  assert.equal(lowGate.approvalStatus, 'auto_approved');
  assert.equal(lowGate.nextPhase, 'execute');
  assert.equal(lowGate.escalationReasons.length, 0);

  // High risk -> pending_user
  const highGate = evaluatePlanRiskGate({ policy: basePolicy, params: basePlan({ riskLevel: 'high' }), challengeVerdict: 'approved' });
  assert.equal(highGate.approvalStatus, 'pending_user');
  assert.equal(highGate.nextPhase, 'awaiting_plan_approval');
  assert.ok(highGate.escalationReasons.some(r => r.includes('高风险')));

  // Open question -> pending_user
  const qGate = evaluatePlanRiskGate({
    policy: basePolicy,
    params: basePlan({ openQuestions: [{ id: 'Q1', question: '旧数据是否保留？', options: ['保留', '清理'] }] }),
    challengeVerdict: 'approved',
  });
  assert.equal(qGate.approvalStatus, 'pending_user');
  assert.ok(qGate.escalationReasons.some(r => r.includes('待确认问题')));

  // Triggered high risk (db_migration) -> pending_user even when riskLevel=low
  const trigGate = evaluatePlanRiskGate({
    policy: basePolicy,
    params: basePlan({ riskLevel: 'low', triggeredHighRisks: ['db_migration'] }),
    challengeVerdict: 'approved',
  });
  assert.equal(trigGate.approvalStatus, 'pending_user');
  assert.deepEqual(trigGate.triggeredHighRisks, ['db_migration']);

  // Wide refactor automatic detection (>= 10 affectedAreas)
  const wideGate = evaluatePlanRiskGate({
    policy: basePolicy,
    params: basePlan({ affectedAreas: Array.from({ length: 10 }, (_, i) => `src/m${i}.ts`) }),
    challengeVerdict: 'approved',
  });
  assert.equal(wideGate.approvalStatus, 'pending_user');
  assert.ok(wideGate.triggeredHighRisks.includes('wide_refactor'));

  // Blocking objection from challenger -> pending_user
  const objGate = evaluatePlanRiskGate({
    policy: basePolicy,
    params: basePlan({ challengeVerdict: 'blocking_objection' }),
    challengeVerdict: 'blocking_objection',
  });
  assert.equal(objGate.approvalStatus, 'pending_user');

  // always_ask policy escalates even low risk
  const askGate = evaluatePlanRiskGate({
    policy: { ...basePolicy, planApprovalPolicy: 'always_ask' },
    params: basePlan({ riskLevel: 'low' }),
    challengeVerdict: 'approved',
  });
  assert.equal(askGate.approvalStatus, 'pending_user');

  // Single-engine graceful fallback for plan challenge
  const singleEngine = validatePlanChallengeEvidence({
    policy: basePolicy,
    chainId: 'ch_1',
    delegations: [],
    parentEngine: 'claude-code',
    availableEngines: ['claude-code'],
  });
  assert.equal(singleEngine.ok, true);
  assert.equal(singleEngine.challengeVerdict, 'skipped_single_engine');
});

test('Full-cycle happy path via File-Box IPC & MCP: cross-engine challenge -> auto-approve -> plan_step -> deliver + local commit_branch (no push)', async t => {
  const h = fixture(t, { deliveryAction: 'commit_branch' });

  // 1. Submitting plan before cross-engine challenge fails with PLAN_CHALLENGE_REQUIRED
  const earlyPlan = await sendFileBoxRequest(h.ipc, 'plan', basePlan());
  assert.equal(earlyPlan.ok, false);
  assert.equal(earlyPlan.code, 'PLAN_CHALLENGE_REQUIRED');

  // 2. Delegate read-only cross-engine plan challenge to Codex and settle it cleanly
  const chalDel = await sendFileBoxRequest(h.ipc, 'delegate', {
    to: 'local-codex',
    mode: 'readonly',
    intent: '方案质疑',
    title: '方案质疑：配置校验器',
    task: '红队质疑拟定方案的边界与依赖',
  });
  assert.equal(chalDel.ok, true, chalDel.error);
  const chalRec = h.store.getDelegation(chalDel.data.delegationId);
  await h.c.onChildRoundSettled(chalRec.childStageId, cleanSuccess('无阻塞问题，建议补充空值单测'));

  // 3. Submit low-risk plan via stdio MCP handler -> auto-approves into execute!
  const mcpPlanRes = await handleCollabMcpRpcRequest({
    id: 1,
    method: 'tools/call',
    params: { name: 'collab_plan', arguments: basePlan() },
  }, h.ipc);
  const planPayload = JSON.parse(mcpPlanRes.result.content[0].text);
  assert.equal(planPayload.ok, true, planPayload.error);
  assert.equal(planPayload.data.gate, 'auto_approved');
  assert.equal(planPayload.data.phase, 'execute');
  assert.equal(planPayload.data.challengeVerdict, 'approved');

  // Cannot deliver while subtasks are incomplete
  const earlyDeliver = await sendFileBoxRequest(h.ipc, 'deliver', { summary: '提前交付' });
  assert.equal(earlyDeliver.ok, false);
  assert.equal(earlyDeliver.code, 'SUBTASKS_INCOMPLETE');
  assert.ok(h.c.deliveryGap(h.parent.id, true)?.includes('拆解子任务未完成'));

  // 4. Advance subtasks via MCP collab_plan_step; finishing all subtasks transitions to verify!
  const step1 = await handleCollabMcpRpcRequest({
    id: 2,
    method: 'tools/call',
    params: { name: 'collab_plan_step', arguments: { subtaskId: 'T1', status: 'done', verification: '单测通过' } },
  }, h.ipc);
  const step1Payload = JSON.parse(step1.result.content[0].text);
  assert.equal(step1Payload.data.phase, 'execute');
  assert.equal(step1Payload.data.doneCount, 1);

  const step2 = await sendFileBoxRequest(h.ipc, 'plan_step', { subtaskId: 'T2', status: 'done', verification: '集成测试通过' });
  assert.equal(step2.ok, true);
  assert.equal(step2.data.phase, 'verify');
  assert.ok(h.c.deliveryGap(h.parent.id, true)?.includes('deliver'));

  // Failing test command blocks delivery
  const failedDeliver = await sendFileBoxRequest(h.ipc, 'deliver', {
    summary: '实现完成',
    testCommands: [{ command: 'pnpm test', passed: false, summary: '1 fail' }],
  });
  assert.equal(failedDeliver.ok, false);
  assert.equal(failedDeliver.code, 'TESTS_FAILED');

  // 5. Deliver with passing test evidence -> transitions to delivered + local branch commit (no push)
  const deliverRes = await handleCollabMcpRpcRequest({
    id: 3,
    method: 'tools/call',
    params: {
      name: 'collab_deliver',
      arguments: {
        summary: '已完成配置校验器并全量回归通过',
        testCommands: [{ command: 'pnpm test', passed: true, summary: '12/12 pass' }],
        branchSlug: 'config-validator',
      },
    },
  }, h.ipc);
  const deliverPayload = JSON.parse(deliverRes.result.content[0].text);
  assert.equal(deliverPayload.ok, true, deliverPayload.error);
  assert.equal(deliverPayload.data.phase, 'delivered');
  assert.equal(deliverPayload.data.deliveryReport.branchName, 'armil/config-validator');
  assert.equal(deliverPayload.data.deliveryReport.commitSha, 'abc1234');
  assert.equal(h.commitCalls.length, 1);
  assert.equal(h.c.deliveryGap(h.parent.id, true), undefined);
});

test('High-risk escalation pauses, blocks write/plan-step, wakes parent on approve/request_changes, and allowPlanWriteDelegation works only for approved subtask', async t => {
  const h = fixture(t, { planChallengeRequired: false, allowPlanWriteDelegation: true });

  // Submit high-risk plan with open question -> awaiting_plan_approval
  const planRes = await sendFileBoxRequest(h.ipc, 'plan', basePlan({
    riskLevel: 'high',
    triggeredHighRisks: ['auth_security'],
    openQuestions: [{ id: 'Q1', question: '是否允许兼容旧令牌 24 小时？', options: ['兼容 24h', '立即失效'] }],
  }));
  assert.equal(planRes.ok, true);
  assert.equal(planRes.data.gate, 'awaiting_user_approval');
  assert.equal(planRes.data.phase, 'awaiting_plan_approval');

  // Blocked while awaiting approval
  const blockedStep = await sendFileBoxRequest(h.ipc, 'plan_step', { subtaskId: 'T1', status: 'in_progress' });
  assert.equal(blockedStep.ok, false);
  assert.equal(blockedStep.code, 'PLAN_NOT_APPROVED');

  const blockedWrite = await sendFileBoxRequest(h.ipc, 'delegate', {
    to: 'local-codex', mode: 'write', title: '尝试偷跑写代码', task: '修改 auth.ts', subtaskId: 'T1',
  });
  assert.equal(blockedWrite.ok, false);
  assert.equal(blockedWrite.code, 'PLAN_NOT_APPROVED');

  // Push Relay candidate generated when awaiting_plan_approval
  const state = h.c.buildCollaborationState(h.parent.id);
  const pushEvt = extractCockpitPushCandidate({
    workItemId: h.parent.id,
    stageId: h.stageId,
    attempt: 1,
    sessionState: 'waiting',
    pendingPlanApproval: {
      chainId: state.lifecycle.chainId,
      planVersion: state.lifecycle.plan.version,
      goalSummary: state.lifecycle.plan.goalSummary,
      riskLevel: state.lifecycle.plan.riskLevel,
      escalationReasons: state.lifecycle.plan.escalationReasons,
    },
  });
  assert.equal(pushEvt?.kind, 'approval');
  assert.ok(pushEvt?.summary?.includes('方案 v1'));

  // Request changes -> returns to analyze and wakes parent
  const chgState = await h.c.decidePlan(h.parent.id, { chainId: h.chainId, action: 'request_changes', planVersion: 1, note: '请拆小颗粒度' }, 'admin');
  assert.equal(chgState.lifecycle.phase, 'analyze');
  assert.equal(chgState.lifecycle.plan.approvalStatus, 'changes_requested');
  assert.ok(h.deliveries.at(-1)?.text.includes('请拆小颗粒度'));

  // Re-submit v2 -> awaiting_plan_approval -> user approves with answer
  const planV2 = await sendFileBoxRequest(h.ipc, 'plan', basePlan({
    riskLevel: 'high',
    openQuestions: [{ id: 'Q1', question: '是否允许兼容旧令牌 24 小时？' }],
  }));
  assert.equal(planV2.data.planVersion, 2);

  // Stale planVersion rejected with 409
  await assert.rejects(() => h.c.decidePlan(h.parent.id, { chainId: h.chainId, action: 'approve', planVersion: 1 }, 'admin'), /版本已变化/);

  const approvedState = await h.c.decidePlan(h.parent.id, {
    chainId: h.chainId,
    action: 'approve',
    planVersion: 2,
    answers: { Q1: '兼容 24h' },
    note: '注意加回归测试',
  }, 'mobile:iphone');
  assert.equal(approvedState.lifecycle.phase, 'execute');
  assert.equal(approvedState.lifecycle.plan.approvalStatus, 'approved_by_user');
  assert.equal(approvedState.lifecycle.plan.openQuestions[0].answer, '兼容 24h');
  assert.ok(h.deliveries.at(-1)?.text.includes('兼容 24h'));

  // allowPlanWriteDelegation: bound to valid approved subtaskId -> launches immediately without startApprovalStatus=pending
  const approvedWrite = await sendFileBoxRequest(h.ipc, 'delegate', {
    to: 'local-codex', mode: 'write', title: '实现 T1', task: '按方案 T1 实现', subtaskId: 'T1',
  });
  assert.equal(approvedWrite.ok, true, approvedWrite.error);
  assert.notEqual(approvedWrite.data.awaitingUserApproval, true);
  assert.equal(h.store.getDelegation(approvedWrite.data.delegationId).startApprovalStatus, undefined);

  // Settle first write delegation so write lock is free, then verify unbound write STILL requires start approval
  await h.c.onChildRoundSettled(h.store.getDelegation(approvedWrite.data.delegationId).childStageId, cleanSuccess('T1 写入完成'));
  const unboundWrite = await sendFileBoxRequest(h.ipc, 'delegate', {
    to: 'local-codex', mode: 'write', title: '未绑定子任务的写委派', task: '顺手改点别的',
  });
  assert.equal(unboundWrite.ok, true);
  assert.equal(unboundWrite.data.awaitingUserApproval, true);
});

test('全量：复检复用已批写入范围，跨版本、换文件或关闭开关仍等确认', async t => {
  for (const change of ['same', 'version', 'files', 'disabled']) {
    const h = fixture(t, { allowPlanWriteDelegation: change !== 'disabled', planChallengeRequired: false });
    h.permission = 'bypassPermissions';
    assert.equal((await sendFileBoxRequest(h.ipc, 'plan', basePlan())).ok, true);
    const w = await sendFileBoxRequest(h.ipc, 'delegate', {
      to: 'local-codex', mode: 'write', task: '实现校验器', subtaskId: 'T1', files: ['src/validator.ts'],
    });
    assert.equal(w.ok, true, w.error);
    if (change === 'disabled') {
      assert.equal(w.data.awaitingUserApproval, true);
      continue;
    }
    const d = h.store.getDelegation(w.data.delegationId);
    assert.equal(d.status, 'running');
    await h.c.onChildRoundSettled(d.childStageId, cleanSuccess('校验器已完成'));
    if (change === 'version') assert.equal((await sendFileBoxRequest(h.ipc, 'plan', basePlan({ goalSummary: '新方案' }))).ok, true);
    const next = await sendFileBoxRequest(h.ipc, 'delegate', { continueDelegationId: d.id, task: '增量复检', evidence: '新增样例',
      ...(change === 'files' ? { files: ['src/other.ts'] } : {}) });
    assert.equal(next.ok, true, next.error);
    await h.c.syncChildPermissionsFromParent(h.parent.id, h.permission);
    assert.equal(h.store.getDelegation(d.id).status, change === 'same' ? 'running' : 'waiting_approval', change);
    assert.equal(h.started.length, change === 'same' ? 2 : 1);
  }
});

const writeRequest = { to: 'local-codex', mode: 'write', task: '实现相同的校验要求', subtaskId: 'T1' };
const startApproval = d => ({ action: 'approve', requestId: 'approve-write', revision: d.task.revision, runNo: d.task.runNo, attemptNo: d.task.attemptNo });

test('写启动的预确认与方案授权分开，旧客户端不丢失写入范围', async t => {
  for (const version of [3, undefined]) {
    const h = fixture(t, { version, confirmation: 'always', planChallengeRequired: false, allowPlanWriteDelegation: true });
    h.permission = 'bypassPermissions';
    assert.equal((await sendFileBoxRequest(h.ipc, 'plan', basePlan())).ok, true);
    const res = await sendFileBoxRequest(h.ipc, 'delegate', writeRequest);
    assert.equal(res.ok, true, res.error);
    const d = h.store.getDelegation(res.data.delegationId);
    if (version) {
      assert.equal(d.startApprovalStatus, 'pending');
      await h.c.control(d.id, startApproval(d));
      await h.c.control(d.id, startApproval(d));
    } else assert.equal(d.task, undefined);
    assert.equal(h.started.length, 1);
    let hooks;
    const bridge = createCockpitDelegationCoordinator({
      store: h.store, dataDir: h.dir, agents: [], resolveAgentProjectIds: () => [],
      executor: { setDelegationHooks: value => { hooks = value; } },
    });
    t.after(() => bridge.stop());
    assert.deepEqual(hooks.childAuthority(d.childStageId).writeFiles, ['src/validator.ts']);
    assert.equal((await sendFileBoxRequest(h.ipc, 'plan', basePlan({ goalSummary: '改变方案' }))).ok, true);
    assert.equal(hooks.childAuthority(d.childStageId).permission, 'default');
  }
});

test('旧审批在新方案待批或换版后均被拒绝，控制日志和 revision 原子回滚', async t => {
  const h = fixture(t, { confirmation: 'always', planChallengeRequired: false, allowPlanWriteDelegation: true });
  h.permission = 'bypassPermissions';
  await sendFileBoxRequest(h.ipc, 'plan', basePlan());
  const w = await sendFileBoxRequest(h.ipc, 'delegate', writeRequest);
  const d = h.store.getDelegation(w.data.delegationId);
  const cmd = startApproval(d);
  const v2 = await sendFileBoxRequest(h.ipc, 'plan', basePlan({ riskLevel: 'high',
    subtasks: [{ id: 'T1', title: '范围变更', files: ['other.ts'] }] }));
  assert.equal(v2.data.gate, 'awaiting_user_approval');
  for (let attempt = 0; attempt < 2; attempt++) {
    await assert.rejects(h.c.control(d.id, cmd), /PLAN_NOT_APPROVED/);
    assert.equal(h.store.getDelegation(d.id).task.revision, d.task.revision);
    assert.equal(h.store.controlResult(d.id, cmd), undefined);
  }
  await h.c.decidePlan(h.parent.id, { chainId: h.chainId, action: 'approve', planVersion: 2 });
  await assert.rejects(h.c.control(d.id, cmd), /PLAN_CHANGED/);
  assert.equal(h.store.controlResult(d.id, cmd), undefined);
  assert.equal(h.started.length, 0);
});

test('同文案不能在方案待批时返回旧成功，也不能跨版本、子任务或文件集去重', async t => {
  for (const change of ['version', 'subtask', 'files']) {
    const h = fixture(t, { planChallengeRequired: false, allowPlanWriteDelegation: true });
    h.permission = 'bypassPermissions';
    await sendFileBoxRequest(h.ipc, 'plan', basePlan());
    const req = { ...writeRequest, subtaskId: 'T2', files: ['src/route.ts'] };
    const w = await sendFileBoxRequest(h.ipc, 'delegate', req);
    const d = h.store.getDelegation(w.data.delegationId);
    await h.c.onChildRoundSettled(d.childStageId, cleanSuccess());
    assert.equal((await sendFileBoxRequest(h.ipc, 'delegate', req)).data.reused, true);
    if (change === 'version') {
      await sendFileBoxRequest(h.ipc, 'plan', basePlan({ riskLevel: 'high' }));
      assert.equal((await sendFileBoxRequest(h.ipc, 'delegate', req)).code, 'PLAN_NOT_APPROVED');
      await h.c.decidePlan(h.parent.id, { chainId: h.chainId, action: 'approve', planVersion: 2 });
    } else if (change === 'files') req.files = ['tests/validator.test.mjs'];
    else Object.assign(req, { subtaskId: 'T1', files: ['src/validator.ts'] });
    const current = await sendFileBoxRequest(h.ipc, 'delegate', req);
    assert.equal(current.ok, true, current.error);
    assert.notEqual(current.data.delegationId, d.id, change);
    assert.equal(h.started.length, 2, change);
  }
});

test('Turn-scoped full_cycle reverts cleanly after delivery and defaults sanitize turn-scoped full_cycle', async t => {
  const h = fixture(t, { lifecycleScope: 'turn', planChallengeRequired: false });
  assert.equal(h.c.effectivePolicy(h.parent.id).lifecycleMode, 'full_cycle');
  assert.equal(h.c.effectivePolicy(h.parent.id).lifecycleScope, 'turn');
  assert.ok(h.c.effectivePolicy(h.parent.id).turnBinding);

  // Before delivery, turn-scoped full_cycle must NOT revert
  assert.equal(h.c.maybeRevertTurnScopedStrategy(h.parent.id), false);

  await sendFileBoxRequest(h.ipc, 'plan', basePlan({ subtasks: [{ id: 'T1', title: '单步改动' }] }));
  await sendFileBoxRequest(h.ipc, 'plan_step', { subtaskId: 'T1', status: 'done' });
  const delRes = await sendFileBoxRequest(h.ipc, 'deliver', {
    summary: '完成',
    testCommands: [{ command: 'pnpm test', passed: true }],
  });
  assert.equal(delRes.ok, true);

  // After parent turn settles, turn-scoped full_cycle reverts cleanly to standard
  await h.c.onParentRoundSettled(h.parent.id);
  const after = h.c.effectivePolicy(h.parent.id);
  assert.equal(after.lifecycleMode, 'standard');
  assert.equal(after.turnBinding, undefined);

  // collaboration-defaults strips turn-scoped full_cycle, preserves session-scoped full_cycle
  const sanitizedTurn = sanitizeCollaborationDefaultPolicy({
    enabled: true, version: 3, processEnabled: true, strategy: 'auto',
    lifecycleMode: 'full_cycle', lifecycleScope: 'turn', planApprovalPolicy: 'always_ask', deliveryAction: 'commit_branch',
  });
  assert.equal(sanitizedTurn.lifecycleMode, 'standard');
  assert.equal(sanitizedTurn.planApprovalPolicy, 'always_ask');
  assert.equal(sanitizedTurn.deliveryAction, 'commit_branch');

  const sanitizedSession = sanitizeCollaborationDefaultPolicy({
    enabled: true, version: 3, processEnabled: true, strategy: 'auto',
    lifecycleMode: 'full_cycle', lifecycleScope: 'session',
  });
  assert.equal(sanitizedSession.lifecycleMode, 'full_cycle');
  assert.equal(sanitizedSession.lifecycleScope, 'session');
});

test('CLI yanshi-collab plan / plan-step / deliver + isSafeYanshiCollabCommand allowlist', async t => {
  assert.equal(isSafeYanshiCollabCommand('yanshi-collab plan --plan-file plan.json'), true);
  assert.equal(isSafeYanshiCollabCommand('yanshi-collab plan-step --subtask T1 --status done'), true);
  assert.equal(isSafeYanshiCollabCommand('yanshi-collab deliver --summary "done"'), true);
  assert.equal(isSafeYanshiCollabCommand('yanshi-collab plan --goal "x"; rm -rf /'), false);
  assert.equal(sanitizeDeliveryBranchName('Feature / Auth Fix!!'), 'armil/feature-auth-fix');

  const h = fixture(t, { planChallengeRequired: false });
  const planFile = join(h.dir, 'plan.json');
  writeFileSync(planFile, JSON.stringify(basePlan({ subtasks: [{ id: 'T1', title: 'CLI 端到端' }] })));
  const env = {
    ...process.env,
    YANSHI_COLLAB_DIR: h.ipc.dir,
    YANSHI_COLLAB_NONCE: h.ipc.nonce,
    YANSHI_COLLAB_STAGE_ID: h.ipc.stageId,
  };
  const runCli = async args => {
    const { stdout } = await execFileAsync(process.execPath, [COLLAB_CLI, ...args], { cwd: h.dir, env, encoding: 'utf8' });
    return JSON.parse(stdout);
  };
  const r1 = await runCli(['plan', '--plan-file', planFile]);
  assert.equal(r1.ok, true);
  assert.equal(r1.data.phase, 'execute');

  const r2 = await runCli(['plan-step', '--subtask', 'T1', '--status', 'done', '--verification', 'cli ok']);
  assert.equal(r2.ok, true);
  assert.equal(r2.data.phase, 'verify');

  const r3 = await runCli(['deliver', '--summary', 'CLI 完成交付', '--tests', '[{"command":"node -v","passed":true}]']);
  assert.equal(r3.ok, true);
  assert.equal(r3.data.phase, 'delivered');
});

test('HTTP POST /api/v1/stages/:id/collaboration/plan-decision works for admin, mobile_cockpit, and remote_desktop + health exposes collaborationV4', async t => {
  assert.equal(isDeviceAllowedRoute('POST', '/api/v1/stages/st_1/collaboration/plan-decision', 'mobile_cockpit'), true);
  assert.equal(isDeviceAllowedRoute('POST', '/api/v1/stages/st_1/collaboration/plan-decision', 'remote_desktop'), true);
  const doc = buildOpenApiDocument('1.0.3');
  assert.ok(doc.paths['/api/v1/stages/{id}/collaboration/plan-decision']?.post);

  const h = fixture(t, { planChallengeRequired: false, planApprovalPolicy: 'always_ask' });
  const tokens = new AdminTokenStore(h.db);
  const adminToken = tokens.issue();
  const mobilePair = tokens.createPairingChallenge({ scope: 'mobile_cockpit' });
  const mobileToken = tokens.redeemPairingChallenge({ code: mobilePair.code, deviceName: 'iPhone', platform: 'ios', scope: 'mobile_cockpit' }).token;
  const remotePair = tokens.createPairingChallenge({ scope: 'remote_desktop' });
  const remoteToken = tokens.redeemPairingChallenge({ code: remotePair.code, deviceName: 'MacBook', platform: 'macos', scope: 'remote_desktop' }).token;

  await sendFileBoxRequest(h.ipc, 'plan', basePlan({ openQuestions: [{ id: 'Q1', question: '确认上线窗口？' }] }));

  const server = createTaskCenterServer({
    store: h.store,
    tokens,
    projects: [{ id: 'demo', name: 'Demo', workspaceDir: h.dir }],
    cockpit: {
      projectId: 'demo',
      projectIds: ['demo'],
      agents: [{ id: 'local-claude', role: 'Claude', engine: 'claude-code', projectIds: ['demo'] }],
      executor: {
        session: () => ({ stageId: h.stageId, attempt: 1, state: 'waiting', rounds: [], pendingInputs: [], permissionMode: 'auto', canAccept: false, approvals: [] }),
        sessionSnapshotForRuntime: () => ({ stageId: h.stageId, attempt: 1, state: 'waiting', rounds: [], pendingInputs: [], permissionMode: 'auto', canAccept: false, approvals: [] }),
        workspaceContextForWorkItem: () => ({ worktree: h.dir }),
        hasLiveCollaborationEnv: () => ({ live: false, hasEnv: true, idle: true }),
        notifySessionChange: () => {},
        subscribeSession: () => () => {},
      },
      delegationCoordinator: h.c,
    },
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const port = server.address().port;
  const baseUrl = `http://127.0.0.1:${port}`;

  // Health advertises collaborationV4
  const health = await (await fetch(`${baseUrl}/api/v1/health`)).json();
  assert.equal(health.capabilities.collaborationV4, true);

  for (const incomplete of [{ planVersion: 1 }, { chainId: h.chainId }]) {
    const invalid = await fetch(`${baseUrl}/api/v1/stages/${h.stageId}/collaboration/plan-decision`, {
      method: 'POST',
      headers: { authorization: `Bearer ${adminToken}`, 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'approve', ...incomplete }),
    });
    assert.equal(invalid.status, 400);
  }

  // Mobile token can request changes
  const mobRes = await fetch(`${baseUrl}/api/v1/stages/${h.stageId}/collaboration/plan-decision`, {
    method: 'POST',
    headers: { authorization: `Bearer ${mobileToken}`, 'content-type': 'application/json' },
    body: JSON.stringify({ chainId: h.chainId, action: 'request_changes', planVersion: 1, note: '手机端反馈：补充回滚方案' }),
  });
  assert.equal(mobRes.status, 200);
  const mobBody = await mobRes.json();
  assert.equal(mobBody.collaboration.lifecycle.phase, 'analyze');

  // Resubmit v2, approve via remote_desktop token
  await sendFileBoxRequest(h.ipc, 'plan', basePlan({ openQuestions: [{ id: 'Q1', question: '确认上线窗口？' }] }));
  const remRes = await fetch(`${baseUrl}/api/v1/stages/${h.stageId}/collaboration/plan-decision`, {
    method: 'POST',
    headers: { authorization: `Bearer ${remoteToken}`, 'content-type': 'application/json' },
    body: JSON.stringify({ chainId: h.chainId, action: 'approve', planVersion: 2, answers: { Q1: '今晚 22:00' } }),
  });
  assert.equal(remRes.status, 200);
  const remBody = await remRes.json();
  assert.equal(remBody.collaboration.lifecycle.phase, 'execute');
  assert.equal(remBody.collaboration.lifecycle.plan.openQuestions[0].answer, '今晚 22:00');

  // Admin rejects invalid state when already executing -> 409
  const badRes = await fetch(`${baseUrl}/api/v1/stages/${h.stageId}/collaboration/plan-decision`, {
    method: 'POST',
    headers: { authorization: `Bearer ${adminToken}`, 'content-type': 'application/json' },
    body: JSON.stringify({ chainId: h.chainId, action: 'approve', planVersion: 2 }),
  });
  assert.equal(badRes.status, 409);
});

test('approved intake plan waits for a global slot across restart and resumes the original session once', async t => {
  const h = fixture(t, { planChallengeRequired: false, planApprovalPolicy: 'always_ask' }, undefined, 'A', true);
  const { queue, parent, store } = h;
  queue.updateSettings({ maxConcurrentSessions: 1, maxConcurrentPerProject: 2 });
  const a = queue.getItemByWorkItemId(parent.id);
  const b = queue.enqueue({ projectId: 'demo', title: 'B', goal: 'B' }).item;
  assert.equal(b.status, 'queued');
  const tokens = new AdminTokenStore(h.db);
  const token = tokens.issue();
  const server = createTaskCenterServer({
    store, tokens, projects: [{ id: 'demo', name: 'Demo', workspaceDir: h.dir }],
    intake: { queue },
    cockpit: { projectId: 'demo', agents: [], executor: {}, delegationCoordinator: h.c },
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const plan = await sendFileBoxRequest(h.ipc, 'plan', basePlan());
  assert.equal(plan.ok, true);
  const snapshot = () => ({
    workItem: parent, stageId: h.stageId, stageStatus: 'claimed', sessionState: 'waiting',
    lifecycle: store.getCollaborationLifecycle(h.chainId),
  });
  queue.syncSessionState(snapshot());
  const activeB = queue.getItem(b.id);
  assert.equal(activeB.status, 'running');
  const res = await fetch(`http://127.0.0.1:${server.address().port}/api/v1/stages/${h.stageId}/collaboration/plan-decision`, {
    method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ chainId: h.chainId, action: 'approve', planVersion: 1 }),
  });
  assert.equal(res.status, 200, await res.text());
  assert.equal(snapshot().lifecycle.phase, 'execute');
  assert.equal(queue.getItem(a.id).status, 'queued');
  assert.throws(() => queue.routeItem(a.id, { projectId: 'demo' }), /尚未创建会话/);
  await h.c.reconcileOnStartup();
  queue.reconcileActiveItems(item => item.id === a.id ? snapshot() : undefined);
  assert.equal(queue.counts().running, 1);
  assert.equal(h.deliveries.length, 0);
  assert.equal(store.listPendingDelegationDeliveries(parent.id).length, 1);
  queue.updateSettings({ paused: true });
  queue.syncSessionState({ workItem: store.getWorkItem(activeB.workItemId), stageId: activeB.stageId,
    stageStatus: 'completed', sessionState: 'accepted' });
  assert.equal(h.deliveries.length, 0);
  assert.equal(queue.counts().running, 0);
  h.failWake = true;
  queue.updateSettings({ paused: false });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(queue.counts().running, 0, '投递失败不得一直持槽');
  assert.equal(store.listPendingDelegationDeliveries(parent.id).length, 1);
  h.failWake = false;
  await h.c.reconcileOnStartup();
  assert.equal(queue.getItem(a.id).status, 'running');
  assert.equal(queue.getItem(a.id).workItemId, parent.id);
  assert.equal(store.listWorkItems({ projectId: 'demo' }).length, 2);
  assert.equal(store.listPendingDelegationDeliveries(parent.id).length, 0);
  assert.equal(h.deliveries.length, 1);
  assert.equal(h.deliveries[0].key, `plan_decision:${h.chainId}:v1:approve`);

  // 队列已经收口，用户仍可在同一个驾驶舱会话发起新的独立协作链。
  for (const subtaskId of ['T1', 'T2']) {
    const step = await sendFileBoxRequest(h.ipc, 'plan_step', { subtaskId, status: 'done' });
    assert.equal(step.ok, true);
  }
  const delivered = await sendFileBoxRequest(h.ipc, 'deliver', {
    summary: 'A 已完成', testCommands: [{ command: 'pnpm test', passed: true }],
  });
  assert.equal(delivered.ok, true);
  assert.equal(queue.syncSessionState(snapshot()).status, 'completed');
  const nextChain = h.c.beginUserChain(parent.id, '新需求：实现消息提醒功能并补齐测试', { attempt: 1, roundNumber: 2 });
  assert.notEqual(nextChain, h.chainId);
  assert.equal((await sendFileBoxRequest(h.ipc, 'plan', basePlan())).ok, true);
  await h.c.decidePlan(parent.id, { chainId: nextChain, action: 'approve', planVersion: 1 });
  assert.equal(h.deliveries.length, 2);
  assert.equal(queue.getItem(a.id).status, 'completed');
});

test('plan decisions bind the displayed chain and version atomically with the wakeup', async t => {
  const h = fixture(t, { planChallengeRequired: false, planApprovalPolicy: 'always_ask' });
  const first = await sendFileBoxRequest(h.ipc, 'plan', basePlan());
  const chainId = h.c.beginUserChain(h.parent.id, '让 Codex 检查新的改动', { attempt: 1, roundNumber: 2 });
  const second = await sendFileBoxRequest(h.ipc, 'plan', basePlan({ goalSummary: '新方案' }));
  assert.notEqual(first.data.chainId, chainId);
  assert.equal(second.data.planVersion, first.data.planVersion);
  for (const action of ['approve', 'request_changes', 'reject']) {
    await assert.rejects(h.c.decidePlan(h.parent.id, { chainId: first.data.chainId, planVersion: 1, action }), /协作链已变化/);
  }
  assert.equal(h.store.getCollaborationLifecycle(chainId).phase, 'awaiting_plan_approval');
  assert.equal(h.store.getCollaborationLifecycle(first.data.chainId).phase, 'awaiting_plan_approval');
  assert.equal(h.deliveries.length, 0);
  const decision = { chainId, planVersion: 1, action: 'approve' };
  h.db.exec("CREATE TEMP TRIGGER fail_wake BEFORE INSERT ON session_delegation_deliveries BEGIN SELECT RAISE(ABORT,'wake failed'); END;");
  await assert.rejects(h.c.decidePlan(h.parent.id, decision), /wake failed/);
  assert.equal(h.store.getCollaborationLifecycle(chainId).phase, 'awaiting_plan_approval');
  assert.equal(h.store.listPendingDelegationDeliveries(h.parent.id).length, 0);
  h.db.exec('DROP TRIGGER fail_wake');
  const results = await Promise.allSettled([h.c.decidePlan(h.parent.id, decision), h.c.decidePlan(h.parent.id, decision)]);
  assert.deepEqual(results.map(r => r.status), ['fulfilled', 'rejected']);
  assert.equal(h.deliveries.length, 1);
});

test('a revised plan cannot reuse previous completion evidence or reopen a delivered chain', async t => {
  const h = fixture(t, { planChallengeRequired: false, deliveryAction: 'commit_branch' });
  const submit = title => sendFileBoxRequest(h.ipc, 'plan', basePlan({ subtasks: [{ id: 'T1', title }] }));
  const deliver = () => sendFileBoxRequest(h.ipc, 'deliver', {
    summary: 'verified', testCommands: [{ command: 'pnpm test', passed: true }],
  });
  const duplicate = await sendFileBoxRequest(h.ipc, 'plan', basePlan({
    subtasks: [{ id: 'T1', title: '更新文档' }, { id: 'T1', title: '迁移' }],
  }));
  assert.equal(duplicate.code, 'INVALID_PLAN');
  assert.equal((await submit('更新文档')).ok, true);
  assert.equal((await sendFileBoxRequest(h.ipc, 'plan_step', {
    subtaskId: 'T1', status: 'done', verification: '文档预览正常', note: '旧说明', delegationId: 'd_previous',
  })).ok, true);
  assert.equal((await submit('执行数据库迁移')).data.planVersion, 2);
  const step = h.store.getCollaborationLifecycle(h.chainId).plan.subtasks[0];
  assert.equal(step.status, 'pending');
  for (const field of ['verification', 'note', 'delegationId']) assert.equal(step[field], undefined);
  assert.equal((await deliver()).code, 'SUBTASKS_INCOMPLETE');
  await sendFileBoxRequest(h.ipc, 'plan_step', { subtaskId: 'T1', status: 'done', verification: '迁移成功' });
  assert.equal((await deliver()).ok, true);
  const delivered = h.store.getCollaborationLifecycle(h.chainId);
  assert.equal((await submit('重复提交')).code, 'ALREADY_DELIVERED');
  assert.equal((await deliver()).code, 'ALREADY_DELIVERED');
  assert.deepEqual(h.store.getCollaborationLifecycle(h.chainId), delivered);
  assert.equal(h.commitCalls.length, 1);
});

test('Bug-CB1: old chain failed/held delegation does NOT block new chain completed delegation wakeup', async t => {
  // Use standard mode (matching normal multi-turn sessions where each user turn creates a new chain)
  const h = fixture(t, { lifecycleMode: 'standard', planChallengeRequired: false });
  // Chain 1: create a delegation that ends up failed + held + owner='user' (undelivered)
  const oldDel = await sendFileBoxRequest(h.ipc, 'delegate', {
    to: 'local-codex',
    mode: 'readonly',
    title: '旧链失败复核',
    task: '模拟旧链失败挂起',
  });
  assert.equal(oldDel.ok, true);
  const oldRec = h.store.getDelegation(oldDel.data.delegationId);
  h.store.updateDelegation(oldRec.id, {
    status: 'failed',
    error: 'vm2api 400 duplicate_request_blocked',
    finishedAt: new Date().toISOString(),
    task: {
      ...oldRec.task,
      owner: 'user',
      hold: '副作用或审批状态未确认，请先核对',
      stopping: false,
    },
  });

  // Start a brand new chain (Chain 2) and complete a new review delegation cleanly
  const prevDeliveryCount = h.deliveries.length;
  h.c.beginUserChain(h.parent.id, '换模型重新复核');
  const newDel = await sendFileBoxRequest(h.ipc, 'delegate', {
    to: 'local-codex',
    mode: 'readonly',
    title: '新链复核',
    task: '新链完整复核',
    evidence: 'new-chain-retry',
  });
  assert.equal(newDel.ok, true, newDel.error);
  const newRec = h.store.getDelegation(newDel.data.delegationId);
  assert.notEqual(newRec.chainId, oldRec.chainId);

  await h.c.onChildRoundSettled(newRec.childStageId, cleanSuccess('新链复核结论已出'));

  // New chain delegation MUST be delivered to parent even though old chain still has held/user-owned failure!
  assert.equal(h.deliveries.length, prevDeliveryCount + 1);
  assert.ok(h.deliveries.at(-1).ids.includes(newRec.id));
  assert.equal(h.store.getDelegation(newRec.id)?.deliveredToParent, true);
  assert.equal(h.store.getDelegation(oldRec.id)?.deliveredToParent, false);
});

test('P0-03 & P1-05 & P1-09: changes_requested blocks plan-step/deliver, running-turn approve persists wakeup, challenge intent & verification enforced', async t => {
  const h = fixture(t, { planChallengeRequired: true, planApprovalPolicy: 'always_ask' });

  // P1-09a: generic readonly delegation CANNOT masquerade as explicit challengeDelegationId
  const genericDel = await sendFileBoxRequest(h.ipc, 'delegate', {
    to: 'local-codex',
    mode: 'readonly',
    intent: '探索',
    title: '普通代码查看',
    task: '看一下某个文件',
  });
  assert.equal(genericDel.ok, true);
  await h.c.onChildRoundSettled(h.store.getDelegation(genericDel.data.delegationId).childStageId, cleanSuccess('看完了'));
  const spoofPlan = await sendFileBoxRequest(h.ipc, 'plan', basePlan({ challengeDelegationId: genericDel.data.delegationId }));
  assert.equal(spoofPlan.ok, false);
  assert.equal(spoofPlan.code, 'INVALID_CHALLENGE_DELEGATION');

  // Proper plan challenge delegation succeeds
  const chalDel = await sendFileBoxRequest(h.ipc, 'delegate', {
    to: 'local-codex',
    mode: 'readonly',
    intent: '方案质疑',
    title: '方案质疑',
    task: '红队审视方案',
  });
  assert.equal(chalDel.ok, true);
  await h.c.onChildRoundSettled(h.store.getDelegation(chalDel.data.delegationId).childStageId, cleanSuccess('质疑通过'));

  const p1 = await sendFileBoxRequest(h.ipc, 'plan', basePlan({
    subtasks: [{ id: 'T1', title: '单步任务' }],
    challengeDelegationId: chalDel.data.delegationId,
  }));
  assert.equal(p1.ok, true);
  assert.equal(p1.data.phase, 'awaiting_plan_approval');

  // P0-03: after request_changes, plan-step and deliver MUST BOTH be blocked
  await h.c.decidePlan(h.parent.id, { chainId: h.chainId, action: 'request_changes', planVersion: 1, note: '需要调整方案' }, 'admin');
  const stepAfterChanges = await sendFileBoxRequest(h.ipc, 'plan_step', { subtaskId: 'T1', status: 'done' });
  assert.equal(stepAfterChanges.ok, false);
  assert.equal(stepAfterChanges.code, 'PLAN_NOT_APPROVED');
  const deliverAfterChanges = await sendFileBoxRequest(h.ipc, 'deliver', {
    summary: '试图绕过修改直接交付',
    testCommands: [{ command: 'pnpm test', passed: true }],
  });
  assert.equal(deliverAfterChanges.ok, false);
  assert.equal(deliverAfterChanges.code, 'PLAN_NOT_APPROVED');

  // P1-05: resubmit v2, user approves WHILE parent is still in running turn -> persisted, then delivered on turn end!
  const p2 = await sendFileBoxRequest(h.ipc, 'plan', basePlan({
    subtasks: [{ id: 'T1', title: '修订后单步任务' }],
    challengeDelegationId: chalDel.data.delegationId,
  }));
  assert.equal(p2.ok, true);
  assert.equal(p2.data.planVersion, 2);

  h.running = true;
  const deliveriesBeforeApprove = h.deliveries.length;
  await h.c.decidePlan(h.parent.id, { chainId: h.chainId, action: 'approve', planVersion: 2, note: '运行中批准' }, 'admin');
  assert.equal(h.deliveries.length, deliveriesBeforeApprove);
  assert.equal(h.store.listPendingDelegationDeliveries(h.parent.id).length, 1);

  h.running = false;
  await h.c.onParentRoundSettled(h.parent.id);
  assert.equal(h.deliveries.length, deliveriesBeforeApprove + 1);
  assert.ok(h.deliveries.at(-1).text.includes('运行中批准'));
  assert.equal(h.store.listPendingDelegationDeliveries(h.parent.id).length, 0);

  // P1-09b: deliver with empty testCommands and no verificationWaiverReason is blocked; with waiver succeeds
  await sendFileBoxRequest(h.ipc, 'plan_step', { subtaskId: 'T1', status: 'done' });
  const emptyDeliver = await sendFileBoxRequest(h.ipc, 'deliver', { summary: '无测试实证交付' });
  assert.equal(emptyDeliver.ok, false);
  assert.equal(emptyDeliver.code, 'VERIFICATION_REQUIRED');

  const waivedDeliver = await sendFileBoxRequest(h.ipc, 'deliver', {
    summary: '纯文档修订交付',
    verificationWaiverReason: '仅修改 Markdown 文档，无可执行测试目标',
  });
  assert.equal(waivedDeliver.ok, true, waivedDeliver.error);
  assert.equal(waivedDeliver.data.deliveryReport.verificationWaiverReason, '仅修改 Markdown 文档，无可执行测试目标');
});

test('P0-02: HTTP plan-decision enforces remotePermissionCap for device tokens on approve/request_changes while allowing reject', async t => {
  const h = fixture(t, { planChallengeRequired: false, planApprovalPolicy: 'always_ask' });
  const tokens = new AdminTokenStore(h.db);
  const hostIdentity = new HostIdentityService({ db: h.db });
  hostIdentity.ensure();
  hostIdentity.updateRemotePolicy({ permissionModeCap: 'auto' });
  const mobPair = tokens.createPairingChallenge({ scope: 'mobile_cockpit' });
  const mobToken = tokens.redeemPairingChallenge({ code: mobPair.code, deviceName: 'iPhone', platform: 'ios', scope: 'mobile_cockpit' }).token;

  await sendFileBoxRequest(h.ipc, 'plan', basePlan());

  const server = createTaskCenterServer({
    store: h.store,
    tokens,
    projects: [{ id: 'demo', name: 'Demo', workspaceDir: h.dir }],
    mobile: { hostIdentity },
    cockpit: {
      projectId: 'demo',
      projectIds: ['demo'],
      agents: [{ id: 'local-claude', role: 'Claude', engine: 'claude-code', projectIds: ['demo'] }],
      executor: {
        // Session runs at bypassPermissions while host remotePermissionCap is locked to 'auto'
        session: () => ({ stageId: h.stageId, attempt: 1, state: 'waiting', rounds: [], pendingInputs: [], permissionMode: 'bypassPermissions', canAccept: false, approvals: [] }),
        sessionSnapshotForRuntime: () => ({ stageId: h.stageId, attempt: 1, state: 'waiting', rounds: [], pendingInputs: [], permissionMode: 'bypassPermissions', canAccept: false, approvals: [] }),
        workspaceContextForWorkItem: () => ({ worktree: h.dir }),
        hasLiveCollaborationEnv: () => ({ live: false, hasEnv: true, idle: true }),
        notifySessionChange: () => {},
        subscribeSession: () => () => {},
      },
      delegationCoordinator: h.c,
    },
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  // Approve blocked with 403 because session exceeds remotePermissionCap
  const approveRes = await fetch(`${baseUrl}/api/v1/stages/${h.stageId}/collaboration/plan-decision`, {
    method: 'POST',
    headers: { authorization: `Bearer ${mobToken}`, 'content-type': 'application/json' },
    body: JSON.stringify({ chainId: h.chainId, action: 'approve', planVersion: 1 }),
  });
  assert.equal(approveRes.status, 403);

  // Reject is safe (does not wake high-privilege execution) and remains allowed
  const rejectRes = await fetch(`${baseUrl}/api/v1/stages/${h.stageId}/collaboration/plan-decision`, {
    method: 'POST',
    headers: { authorization: `Bearer ${mobToken}`, 'content-type': 'application/json' },
    body: JSON.stringify({ chainId: h.chainId, action: 'reject', planVersion: 1, note: '暂不执行' }),
  });
  assert.equal(rejectRes.status, 200);
});

test('P1-06: real git commitDeliveryToLocalBranch refuses non-isolated develop branch and cleanly commits in isolated git worktree', async t => {
  const baseDir = mkdtempSync(join(tmpdir(), 'armil-p106-git-'));
  t.after(() => rmSync(baseDir, { recursive: true, force: true }));
  const mainRepo = join(baseDir, 'repo');
  const worktrees = new LocalWorktreeManager(join(baseDir, 'worktrees'));
  const runGit = (cwd, args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

  execFileSync('git', ['init', '-b', 'main', mainRepo], { stdio: 'ignore' });
  runGit(mainRepo, ['config', 'user.email', 'test@armil.local']);
  runGit(mainRepo, ['config', 'user.name', 'Armil Test']);
  writeFileSync(join(mainRepo, 'README.md'), 'init\n');
  runGit(mainRepo, ['add', 'README.md']);
  runGit(mainRepo, ['commit', '-m', 'init']);
  runGit(mainRepo, ['checkout', '-b', 'develop']);

  const { db } = openDatabase(join(baseDir, 'center.db'));
  t.after(() => db.close());
  const store = new TaskStore(db);
  const parent = store.createWorkItem({
    template: 'session',
    projectId: 'demo',
    title: 'Local delivery branch guard',
    workspaceMode: 'worktree',
    goal: 'Test branch guard',
    collaboration: {
      enabled: true, version: 3, processEnabled: true,
      lifecycleMode: 'full_cycle', lifecycleScope: 'session',
      planChallengeRequired: false, deliveryAction: 'commit_branch',
    },
    requestedAgents: { develop: 'local-claude' },
  });
  const stageId = store.listStageTasks(parent.id)[0].id;
  store.claimStage(stageId, 'test', 30000, 'local-claude');
  const project = { id: parent.projectId, workspaceDir: mainRepo };
  const wtDir = worktrees.prepareForRun({ workItem: parent, project }).worktree;
  const other = worktrees.layeredPath(parent.projectId, 'other-session');
  runGit(mainRepo, ['worktree', 'add', '--detach', other, 'HEAD']);
  let activeWorktree = mainRepo;
  let projectDir = mainRepo;
  const coordinator = createCockpitDelegationCoordinator({
    store,
    dataDir: baseDir,
    projectWorkspaceDir: () => projectDir,
    agents: () => [{ id: 'local-claude', role: 'Claude', engine: 'claude-code', projectIds: ['demo'], permissionMode: 'auto' }],
    resolveAgentProjectIds: () => ['demo'],
    executor: {
      session: () => ({ stageId, attempt: 1, state: 'waiting', rounds: [], pendingInputs: [], permissionMode: 'auto', canAccept: false, approvals: [] }),
      sessionSnapshotForRuntime: () => ({ stageId, attempt: 1, state: 'waiting', rounds: [], pendingInputs: [], permissionMode: 'auto', canAccept: false, approvals: [] }),
      worktrees,
      workspaceContextForWorkItem: () => ({ worktree: activeWorktree, workspaceMode: activeWorktree === mainRepo ? 'local' : 'worktree' }),
      captureWorktreeTree: () => 'tree-1',
      diffWorktreeFiles: () => [],
      diffWorktreeFilesStrict: () => [],
      liveState: async () => ({ available: false }),
      isRunning: () => false,
      isParked: () => false,
      collaborationRoutes: () => [claudeRoute],
      hasLiveCollaborationEnv: () => ({ live: false, hasEnv: true, idle: true }),
      notifySessionChange: () => {},
      sendInput: async () => ({ seq: 1 }),
      setDelegationHooks: () => {},
    },
  });
  t.after(() => coordinator.stop());
  const { collabDir, nonce } = coordinator.attachParentSession(parent.id, stageId, 1);
  const ipc = { dir: collabDir, nonce, stageId, timeoutMs: 2500, pollMs: 5 };
  coordinator.beginUserChain(parent.id, 'Test branch guard');

  const planRes = await sendFileBoxRequest(ipc, 'plan', basePlan({ subtasks: [{ id: 'T1', title: '改动文件' }] }));
  assert.equal(planRes.ok, true, planRes.error);
  const stepRes = await sendFileBoxRequest(ipc, 'plan_step', { subtaskId: 'T1', status: 'done' });
  assert.equal(stepRes.ok, true, stepRes.error);

  // 1. Non-isolated main repo on `develop` branch MUST be rejected (protects user's local branch)
  writeFileSync(join(mainRepo, 'local-dirty.txt'), 'user wip\n');
  const localDeliver = await sendFileBoxRequest(ipc, 'deliver', {
    summary: '尝试主仓库提交',
    testCommands: [{ command: 'echo ok', passed: true }],
    branchSlug: 'guarded-change',
  });
  assert.equal(localDeliver.ok, false);
  assert.equal(localDeliver.code, 'LOCAL_COMMIT_FAILED');
  assert.equal(runGit(mainRepo, ['rev-parse', '--abbrev-ref', 'HEAD']), 'develop');

  // A branch prefix is not proof of ownership; unrelated staged work stays untouched.
  runGit(mainRepo, ['checkout', '-b', 'armil/previous-job']);
  runGit(mainRepo, ['add', 'local-dirty.txt']);
  const oldHead = runGit(mainRepo, ['rev-parse', 'HEAD']);
  const deliver = () => sendFileBoxRequest(ipc, 'deliver', {
    summary: 'test', testCommands: [{ command: 'echo ok', passed: true }], branchSlug: 'guarded-change',
  });
  assert.equal((await deliver()).code, 'LOCAL_COMMIT_FAILED');
  assert.equal(runGit(mainRepo, ['rev-parse', 'HEAD']), oldHead);
  assert.equal(runGit(mainRepo, ['diff', '--cached', '--name-only']), 'local-dirty.txt');
  runGit(mainRepo, ['checkout', 'develop']);
  activeWorktree = other;
  assert.equal((await deliver()).code, 'LOCAL_COMMIT_FAILED');
  activeWorktree = wtDir;
  projectDir = join(baseDir, 'different-repo');
  runGit(baseDir, ['init', '-b', 'main', projectDir]);
  assert.equal((await deliver()).code, 'LOCAL_COMMIT_FAILED');
  projectDir = mainRepo;

  // 2. Isolated git worktree cleanly branches to armil/guarded-change and commits locally
  activeWorktree = wtDir;
  writeFileSync(join(wtDir, 'feature.txt'), 'verified work\n');
  const wtDeliver = await sendFileBoxRequest(ipc, 'deliver', {
    summary: '隔离工作树安全交付',
    testCommands: [{ command: 'echo ok', passed: true }],
    branchSlug: 'guarded-change',
  });
  assert.equal(wtDeliver.ok, true, wtDeliver.error);
  assert.equal(wtDeliver.data.deliveryReport.branchName, 'armil/guarded-change');
  assert.equal(runGit(wtDir, ['rev-parse', '--abbrev-ref', 'HEAD']), 'armil/guarded-change');
  assert.equal(runGit(mainRepo, ['rev-parse', '--abbrev-ref', 'HEAD']), 'develop');
});
