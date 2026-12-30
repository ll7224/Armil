import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDatabase } from '../src/task-center/db.ts';
import { TaskStore } from '../src/task-center/store.ts';
import { DelegationCoordinator } from '../src/task-center/delegation-coordinator.ts';
import { createCockpitDelegationCoordinator } from '../src/task-center/delegation-runtime.ts';
import { sendFileBoxRequest } from '../src/task-center/delegation-ipc.ts';
import { handleCollabMcpRpcRequest } from '../src/task-center/collab-mcp-server.ts';
import { choices, groupRoutes, summarizeChainExecution } from '../src/task-center/collaboration-v3.ts';
import { LocalStageExecutor } from '../src/task-center/local-executor.ts';
import { EngineAccountRegistry } from '../src/task-center/engine-account-registry.ts';
import { childExecution } from '../src/task-center/delegation-outcome.ts';
import { createClaudeReplayParser } from '../src/task-center/session.ts';
import { createCodexReplayParser } from '../src/task-center/codex-session.ts';
import { createAgyReplayParser } from '../src/task-center/agy-live.ts';
import { createPiRpcReplayParser, piPromptLine } from '../src/task-center/engines/drivers/pi-rpc-driver.ts';

const route = (id, channel, accountId, model = 'a', agentId = 'codex', tier = 1) => ({
  id, agentId, name: agentId, engine: agentId === 'alias' ? 'codex' : agentId, model, tier,
  accountId, channel, accountLabel: accountId, routeLabel: channel,
});
const relay = route('relay', 'xingchi', 'relay-1');
const sibling = route('sibling', 'xingchi', 'relay-2');
const official = route('official', 'official', 'official');
const second = route('second', 'official', 'second', 'b', 'claude');
const changedModel = route('new-model', 'xingchi', 'relay-1', 'b');
const finding = { evidence: 'src/index.ts:10', decision: 'adopted', reason: '已增加断言', verification: '边界测试通过' };
const approval = (d, action, ext) => ({ action, requestId: `${action}-${d.task.revision}`, revision: d.task.revision,
  runNo: d.task.runNo, attemptNo: d.task.attemptNo, ...ext });
const execution = { stageAttempt: 1, inputSeq: 1, requestedModel: 'a', reportedModel: 'a' };
const success = { sessionState: 'review', conclusion: '独立核对通过', execution };
const failure = (kind = 'client_not_allowed') => ({ sessionState: 'failed', faultKind: kind, error: kind,
  effectsClear: true, pendingApproval: false, execution: { stageAttempt: 1, inputSeq: 1, requestedModel: 'a' } });

/** 隔离 SQLite + File-Box；只模拟 Git、CLI 进程和父会话收件箱。 */
function fixture(t, policy = {}, routes = [relay, sibling, official, second], goal = '排查 Codex 的报错') {
  const dir = mkdtempSync(join(tmpdir(), 'armil-relay-'));
  const file = join(dir, 'center.db');
  let db = openDatabase(file).db;
  let store = new TaskStore(db);
  const parent = store.createWorkItem({ template: 'session', projectId: 'demo', title: goal, goal,
    collaboration: { enabled: true, version: 3, processEnabled: true, ...policy }, requestedAgents: { develop: 'main' } });
  const stageId = store.listStageTasks(parent.id)[0].id;
  const started = [], deliveries = [], stopped = [];
  const h = { tree: 'v1', running: false, pending: [], started, deliveries, stopped, routes, parent, stageId, store };
  const runtime = {
    listAgents: () => [...new Map(routes.map(r => [r.agentId, { id: r.agentId, engine: r.engine, name: r.name, projectIds: ['demo'], permissionMode: 'auto' }])).values()],
    listRoutes: () => h.routes,
    getParentContext: () => ({ parentStageId: stageId, parentAttempt: 1, parentRoundNumber: 1, parentAgentId: 'main', parentAgentLabel: '主会话',
      parentPermissionMode: h.permission ?? 'auto', worktree: dir, isRunningTurn: h.running, goalActive: h.goalActive }),
    captureWorktreeTree: () => h.tree,
    diffWorktreeFiles: (_w, a, b) => a === b ? [] : [{ path: 'index.ts' }],
    startChildSession: d => { store.claimStage(d.childStageId, 'fake', 30000, d.targetAgentId); started.push(d); },
    continueChildSession: d => { started.push(d); },
    syncChildPermissionMode: d => h.onSync?.(d),
    stopChildSession: async d => { stopped.push(d); await h.onStop?.(d); },
    inspectChildAfterRestart: d => h.inspect?.(d) ?? { alive: true },
    listChildPendingApprovals: () => h.pending,
    wakeParentSession: (_pid, _stage, text, ids, key) => {
      if (!deliveries.some(x => x.key === key)) deliveries.push({ text, ids, key });
      if (h.dropAck) throw new Error('lost ack');
    },
    notifyParentChanged: () => {}, longRunRemindMinutes: () => 30,
  };
  function open() {
    h.c = new DelegationCoordinator(store, runtime, dir);
    const { collabDir, nonce } = h.c.attachParentSession(parent.id, stageId, 1);
    h.ipc = { dir: collabDir, nonce, stageId, timeoutMs: 2000, pollMs: 5 };
  }
  open();
  h.c.bindCollaborationTurn(parent.id, 1, 1);
  h.c.beginUserChain(parent.id, goal);
  h.restart = async () => {
    h.c.stop(); db.close(); db = openDatabase(file).db; h.store = store = new TaskStore(db); open(); await h.c.reconcileOnStartup();
  };
  h.get = d => store.getDelegation(d.id);
  h.delegate = (params = {}) => sendFileBoxRequest(h.ipc, 'delegate', { to: 'codex', task: '核查变更', ...params });
  h.start = async params => {
    const res = await h.delegate(params);
    assert.equal(res.ok, true, res.error);
    return store.getDelegation(res.data.delegationId);
  };
  h.receipt = (d, findings = [finding]) => sendFileBoxRequest(h.ipc, 'receipt', {
    delegationId: d.id, revision: d.task.revision, runNo: d.task.runNo, attemptNo: d.task.attemptNo, findings,
  });
  h.settle = (d, outcome) => h.c.onChildRoundSettled(d.childStageId, outcome);
  h.gap = () => h.c.deliveryGap(parent.id, true);
  h.patch = delta => store.patchWorkItemCollaboration(parent.id, { version: 3, revision: h.c.effectivePolicy(parent.id).revision, ...delta }, 'admin');
  t.after(() => { h.c.stop(); db.close(); rmSync(dir, { recursive: true, force: true }); });
  return h;
}

test('route preview and chain creation each sample once, and never share across delivery', t => {
  const h = fixture(t);
  const samples = [];
  h.c.runtime.captureWorktreeTree = () => { samples.push(h.tree); return h.tree; };
  const text = '让 Codex 检查这次工作区变更';
  h.tree = 'before';
  const decision = h.c.previewTurnRouting(h.parent.id, text);
  assert.equal(decision.features.explicitNamedAgent, true);
  h.tree = 'after';
  const chain = h.c.beginUserChain(h.parent.id, text, { attempt: 1, roundNumber: 2 });
  assert.equal(h.store.getDelegationChain(chain).directive.initialTree, 'after');
  assert.deepEqual(samples, ['before', 'after']);
  const diffs = [];
  h.c.runtime.diffWorktreeFiles = (_dir, from, to) => { diffs.push([from, to]); return []; };
  h.tree = 'next';
  h.c.previewTurnRouting(h.parent.id, '继续');
  assert.deepEqual(diffs, [['after', 'next']]);
});

test('AC-04: same-channel accounts are skipped for this chain; an old success cannot settle the replacement', async t => {
  const h = fixture(t, {}, [relay, sibling, { ...official, effort: 'high' }, second]);
  const d = await h.start();
  await h.settle(d, failure());
  const next = h.get(d);
  assert.equal(next.task.route.id, 'official');
  assert.equal(next.targetEffort, 'high');
  assert.equal(h.store.getWorkItem(next.childWorkItemId).effort, 'high');
  assert.equal(h.store.delegationHistory(d.id)[0].targetEffort, undefined);
  assert.equal(next.task.origin, 'auto');
  assert.equal(h.deliveries.length, 0);
  await h.settle(d, success);
  assert.equal(h.get(d).status, 'running');
  await h.restart();
  const other = await h.start({ task: '另查数据通路' });
  assert.equal(other.task.route.id, 'official');
  await h.settle(next, success);
  assert.equal(h.deliveries.length, 0);
  await h.settle(other, success);
  assert.equal(h.deliveries.length, 1);
  assert.deepEqual(new Set(h.deliveries[0].ids), new Set([d.id, other.id]));
  assert.equal(h.store.delegationHistory(d.id)[0].faultKind, 'client_not_allowed');
  h.c.beginUserChain(h.parent.id, '另一条任务');
  assert.equal((await h.start()).task.route.id, 'relay');
});

test('AC-04: two recoveries are shared between account, model and engine; exhaustion returns only a failed auxiliary result', async t => {
  const h = fixture(t, {}, [relay, sibling, route('alt', 'xingchi', 'relay-2', 'b'), second]);
  const d = await h.start();
  await h.settle(d, failure('auth'));
  assert.equal(h.get(d).task.route.id, 'sibling');
  await h.settle(h.get(d), failure('model_unavailable'));
  assert.equal(h.get(d).task.route.id, 'alt');
  await h.settle(h.get(d), failure('quota'));
  assert.equal(h.started.length, 3);
  assert.equal(h.get(d).task.recoveries, 2);
  assert.equal(h.get(d).status, 'failed');
  assert.equal(h.deliveries.length, 1);
  assert.match(h.deliveries[0].text, /未完成/);
  assert.equal(h.c.buildCollaborationState(h.parent.id).activeChainUsed, 1);
});

test('AC-04: autonomous cross-agent fallback vs a named request and a locked reviewer', async t => {
  const auto = fixture(t, {}, [relay, route('weaker', 'new', 'x', 'b', 'other', 3), second]);
  const first = await auto.start({ origin: 'user' });
  await auto.settle(first, failure());
  assert.equal(auto.get(first).targetAgentId, 'claude');
  const named = fixture(t, {}, [relay, second], '请让 Codex 复核改动');
  const user = await named.start({ origin: 'auto' });
  await named.settle(user, failure());
  assert.equal(named.started.length, 1);
  assert.ok(named.get(user).task.hold);
  assert.equal(named.deliveries.length, 0);
  const strict = fixture(t, { strategy: 'verify', reviewers: [{ agentId: 'codex', model: 'a', routeLabel: 'xingchi' }] });
  const locked = await strict.start();
  await strict.settle(locked, failure());
  assert.ok(strict.get(locked).task.hold);
  assert.equal(strict.started.length, 1);
});

test('AC-04: policy, quota, pending tools, side effects and unverified snapshots fail closed', async t => {
  for (const scenario of ['forbidden', 'unknown', 'dirty', 'effects', 'approval', 'goal', 'stop', 'narrow']) {
    const h = fixture(t, {}, [relay, official]);
    const d = await h.start();
    const outcome = failure(scenario === 'forbidden' ? 'forbidden' : 'client_not_allowed');
    if (scenario === 'dirty') h.tree = 'changed';
    if (scenario === 'unknown') h.tree = undefined;
    if (scenario === 'effects') outcome.effectsClear = false;
    if (scenario === 'approval') h.pending.push({ delegationId: d.id });
    if (scenario === 'goal') h.goalActive = true;
    if (scenario === 'stop') h.onStop = () => { throw new Error('still alive'); };
    if (scenario === 'narrow') h.onStop = () => h.patch({ allowedAgentIds: [] });
    await h.settle(d, outcome);
    assert.equal(h.started.length, 1, scenario);
    if (scenario === 'stop') assert.equal(h.get(d).status, 'stop_unconfirmed');
    if (!['forbidden', 'narrow'].includes(scenario)) assert.equal(h.deliveries.length, 0, scenario);
  }
});

test('AC-04: takeover during stop survives restart and suppresses the relay and pending delivery', async t => {
  const h = fixture(t);
  const d = await h.start();
  h.onStop = async () => { await h.c.control(d.id, approval(h.get(d), 'takeover')); };
  await h.settle(d, failure());
  await h.restart();
  assert.equal(h.get(d).task.owner, 'user');
  assert.equal(h.started.length, 1);
  assert.equal(h.deliveries.length, 0);
  await assert.rejects(h.c.control(d.id, approval(h.get(d), 'return')), /可核实/);
  await h.c.control(d.id, approval(h.get(d), 'handback'));
  assert.equal(h.deliveries.length, 1);
});

test('AC-04: failed callback acknowledgement reuses the same inbox key after two restarts', async t => {
  const h = fixture(t);
  const d = await h.start();
  await h.settle(d, failure());
  h.dropAck = true;
  await assert.rejects(h.settle(h.get(d), success), /lost ack/);
  assert.equal(h.get(d).deliveredToParent, false);
  h.dropAck = false;
  await h.restart(); await h.restart();
  assert.equal(h.deliveries.length, 1);
  assert.equal(h.get(d).deliveredToParent, true);
  assert.equal(h.started.length, 2);
});

const verify = { strategy: 'verify', reviewers: [{ agentId: 'codex' }], strategyScope: 'session' };
const dual = { strategy: 'dual_review', reviewers: [{ agentId: 'codex' }, { agentId: 'claude' }], strategyScope: 'session' };
test('AC-05: delivered, pending, adopted without verification and handled are separate; the last state requires every finding', async t => {
  const h = fixture(t, verify);
  const d = await h.start();
  assert.equal((await h.receipt(d)).ok, false);
  await h.settle(d, success);
  assert.ok(h.gap());
  const first = h.get(d);
  const args = { delegationId: d.id, revision: first.task.revision, runNo: 1, attemptNo: 1,
    findings: [{ ...finding, decision: 'pending', verification: undefined }, { ...finding, evidence: 'spec:3', decision: 'rejected', reason: '协议已限制空值' }] };
  const rpc = await handleCollabMcpRpcRequest({ id: 1, method: 'tools/call', params: { name: 'collab_receipt', arguments: args } }, h.ipc);
  assert.equal(JSON.parse(rpc.result.content[0].text).data.handled, false);
  assert.match(h.gap(), /待处理/);
  assert.ok(h.c.buildCollaborationSummariesBatch([h.store.getWorkItem(h.parent.id)]).get(h.parent.id).deliveryGap);
  assert.equal((await h.receipt(first)).ok, false, 'stale revision');
  assert.equal((await sendFileBoxRequest(h.ipc, 'receipt', { ...args, action: 'waive' })).ok, false);
  assert.equal((await h.receipt(h.get(d), [{ ...finding, verification: undefined }])).data.handled, false);
  assert.ok(h.gap());
  assert.equal((await h.receipt(h.get(d))).data.handled, true);
  assert.equal(h.get(d).task.findings.length, 2);
  assert.equal(h.gap(), undefined);
  await h.restart();
  assert.equal(h.gap(), undefined);
  h.c.beginUserChain(h.parent.id, '核对新的输入要求');
  assert.ok(h.gap(), 'a different user instruction cannot borrow evidence from an older chain');
});

test('AC-05: no duplicate dispatch, unchanged recheck needs new evidence, old receipts cannot close a new run', async t => {
  const h = fixture(t, verify);
  const d = await h.start();
  await h.settle(d, success);
  await h.receipt(h.get(d));
  assert.equal(h.gap(), undefined);
  assert.equal((await h.delegate()).data.reused, true);
  assert.equal(h.started.length, 1);
  assert.equal((await h.delegate({ continueDelegationId: d.id })).code, 'NO_NEW_EVIDENCE');
  const prev = h.get(d);
  h.tree = 'v2';
  assert.ok(h.gap());
  const again = await h.start({ continueDelegationId: d.id, task: '复检修复部分', evidence: '新增样例 B' });
  assert.equal(again.id, d.id);
  assert.equal(again.task.runNo, 2);
  assert.equal(again.task.attemptNo, 1);
  assert.equal(again.task.recoveries, 0);
  assert.equal(again.task.findings, undefined);
  await h.settle(d, success);
  assert.equal(h.get(d).status, 'running', 'earlier input receipt is stale');
  await h.settle(again, { ...success, execution: { ...execution, inputSeq: 2 } });
  assert.equal((await h.receipt(prev)).ok, false);
  assert.equal((await h.receipt(h.get(d))).ok, true);
  assert.equal(h.gap(), undefined);
  assert.equal((await h.delegate({ continueDelegationId: d.id, evidence: '新增样例 B' })).code, 'NO_NEW_EVIDENCE');
  assert.equal(h.store.delegationHistory(d.id).length, 2);
  assert.equal(h.c.buildCollaborationState(h.parent.id).activeChainUsed, 2);
  assert.equal(h.deliveries.length, 2);
});

test('AC-05: 收口回执换了 evidence 措辞会追加新条目——响应列出仍卡住的原文 evidence，照抄后才收口，状态点名是哪个任务', async t => {
  const h = fixture(t);
  const d = await h.start();
  await h.settle(d, success);
  const pendingEvidence = 'Armil/App/AppState.swift, ArmilTests/SyncTests.swift';
  const first = await h.receipt(h.get(d), [{ decision: 'pending', evidence: pendingEvidence, reason: '已修复，发起复检 #4' }]);
  assert.equal(first.data.handled, false);
  assert.deepEqual(first.data.unresolved.map(f => [f.delegationId, f.decision, f.evidence]), [[d.id, 'pending', pendingEvidence]]);
  assert.match(first.data.nextAction, /逐字相同/);

  // 现场复现：收口时 evidence 多列了文件，回执被追加，旧的待处理条目原样保留
  const reworded = await h.receipt(h.get(d), [{ ...finding, evidence: `${pendingEvidence}, Armil/Core/APIClient.swift` }]);
  assert.equal(reworded.data.handled, false);
  assert.equal(reworded.data.deliveryGap, '还有待处理的发现');
  assert.deepEqual(reworded.data.unresolved.map(f => f.evidence), [pendingEvidence]);
  assert.equal(h.get(d).task.findings.length, 2);
  const state = h.c.buildCollaborationState(h.parent.id);
  assert.equal(state.deliveryGap, '还有待处理的发现');
  assert.deepEqual(state.deliveryGapDelegationIds, [d.id]);
  const sidebar = h.c.buildCollaborationSummariesBatch([h.store.getWorkItem(h.parent.id)]).get(h.parent.id);
  assert.deepEqual(sidebar.deliveryGapDelegationIds, [d.id]);

  // 照抄原 evidence 但漏写验证：换成「缺验证」缺口，仍点名同一任务
  const unverified = await h.receipt(h.get(d), [{ ...finding, evidence: pendingEvidence, verification: undefined }]);
  assert.deepEqual(unverified.data.unresolved.map(f => [f.decision, f.evidence]), [['adopted', pendingEvidence]]);
  assert.equal(h.c.buildCollaborationState(h.parent.id).deliveryGap, '已采用的发现尚缺验证依据');
  assert.deepEqual(h.c.buildCollaborationState(h.parent.id).deliveryGapDelegationIds, [d.id]);

  // 照抄原 evidence 并附验证：覆盖旧条目，缺口和点名一起消失
  const closed = await h.receipt(h.get(d), [{ ...finding, evidence: pendingEvidence }]);
  assert.equal(closed.data.handled, true);
  assert.equal(closed.data.unresolved, undefined);
  const after = h.c.buildCollaborationState(h.parent.id);
  assert.equal(after.deliveryGap, undefined);
  assert.equal(after.deliveryGapDelegationIds, undefined);
});

test('AC-05: 复检熔断时提醒主 Agent 原样收口待处理回执；用户解除后同一任务能再复检一轮，新一轮清掉旧回执', async t => {
  const h = fixture(t);
  const d = await h.start();
  await h.settle(d, success);
  for (let run = 1; run <= 3; run++) {
    await h.receipt(h.get(d), [{ decision: 'pending', evidence: `复检 ${run} 范围`, reason: '已修复，发起复检' }]);
    const next = await h.start({ continueDelegationId: d.id, task: `复检 #${run}`, evidence: `新证据 ${run}` });
    await h.settle(next, { ...success, execution: { ...execution, inputSeq: run + 1 } });
  }
  await h.receipt(h.get(d), [{ decision: 'pending', evidence: '复检 4 范围', reason: '已修复，发起复检 #4' }]);
  const blocked = await h.delegate({ continueDelegationId: d.id, task: '复检 #4', evidence: '新证据 4' });
  assert.equal(blocked.code, 'LOOP_DETECTED');
  assert.match(blocked.error, /解除循环熔断/);
  assert.match(blocked.error, /按原 evidence 逐字改写本任务的 1 条待处理发现/);
  assert.equal(h.c.buildCollaborationState(h.parent.id).blockedReason, 'loop_detected');

  await h.c.setAutoResumePaused(h.parent.id, false);
  const released = await h.start({ continueDelegationId: d.id, task: '复检 #4', evidence: '新证据 4' });
  assert.equal(released.task.runNo, 5);
  assert.equal(released.task.findings, undefined, '新一轮复检清掉上一轮的回执');
});

test('§3.2: 用户开了新链但还没委派时，时间线头部汇总回退到卡片所在的链，不再显示「全链共启动 0 次」', async t => {
  const h = fixture(t);
  const d = await h.start();
  await h.settle(d, success);
  await h.receipt(h.get(d));
  const oldChain = h.get(d).chainId;
  h.c.beginUserChain(h.parent.id, '补充边界校验并准备提交');
  const state = h.c.buildCollaborationState(h.parent.id);
  assert.notEqual(state.activeChainId, oldChain, '新消息开了新链');
  assert.equal(state.activeChainUsed, 0, '额度仍按当前链计算');
  assert.equal(state.activeChainSummary.chainId, oldChain);
  assert.equal(state.activeChainSummary.startedCount, 1);
  const sidebar = h.c.buildCollaborationSummariesBatch([h.store.getWorkItem(h.parent.id)]).get(h.parent.id);
  assert.deepEqual(sidebar.activeChainSummary, state.activeChainSummary);

  // 当前链一旦有了委派，头部就回到当前链
  h.tree = 'v2';
  const next = await h.start({ task: '核查推送前的改动' });
  assert.equal(next.chainId, state.activeChainId);
  assert.equal(h.c.buildCollaborationState(h.parent.id).activeChainSummary.chainId, state.activeChainId);
});

test('AC-05: dual review uses two distinct real engines on the same tree; one valid report survives a retry', async t => {
  const h = fixture(t, dual, [relay, official, second]);
  const a = await h.start();
  const b = await h.start({ to: 'claude' });
  await h.settle(a, failure());
  await h.settle(b, success);
  assert.ok(h.gap());
  await h.settle(h.get(a), success);
  await h.receipt(h.get(a));
  assert.match(h.gap(), /2\/2/);
  await h.receipt(h.get(b));
  assert.equal(h.gap(), undefined);
  h.tree = 'v2';
  assert.ok(h.gap());
  const alias = fixture(t, { ...dual, reviewers: [{ agentId: 'codex' }, { agentId: 'alias' }] }, [relay, route('alias', 'elsewhere', 'y', 'b', 'alias')]);
  const one = await alias.start();
  const two = await alias.start({ to: 'alias' });
  await alias.settle(one, success); await alias.settle(two, success);
  await alias.receipt(alias.get(one)); await alias.receipt(alias.get(two));
  assert.match(alias.gap(), /2\/2/);
});

test('AC-05: a cancelled review does not count or silently waive; an explicit waiver is audited for this chain only', async t => {
  const h = fixture(t, dual);
  const first = await h.start();
  const missing = await h.start({ to: 'claude' });
  await h.settle(first, success);
  await h.c.control(missing.id, approval(missing, 'cancel'));
  await h.receipt(h.get(first));
  assert.match(h.gap(), /2\/2/);
  await assert.rejects(h.c.control(missing.id, approval(h.get(missing), 'waive')), /原因/);
  const cmd = approval(h.get(missing), 'waive', { reason: '本次仅验收第一份结论' });
  await h.c.control(missing.id, cmd);
  await h.c.control(missing.id, cmd);
  assert.equal(h.gap(), undefined);
  assert.equal(h.get(missing).status, 'cancelled');
  assert.equal(h.store.controlLog(missing.id).filter(e => e.command.action === 'waive').length, 1);
  await h.restart();
  assert.equal(h.gap(), undefined);
  h.c.beginUserChain(h.parent.id, '实现新版本');
  assert.match(h.gap(), /1\/2/);
});

test('AC-05: an exploratory result is not proof of the requested scope, but a processed verification on the same version is reusable', async t => {
  const h = fixture(t, { ...verify, reviewers: [{ agentId: 'codex', focus: '边界检查' }] });
  const read = await h.start({ intent: '探索', task: '只定位文档' });
  await h.settle(read, success); await h.receipt(h.get(read));
  assert.ok(h.gap());
  const check = await h.start({ intent: '验证', task: '执行边界检查', expected: '边界检查' });
  await h.settle(check, success); await h.receipt(h.get(check));
  assert.equal(h.gap(), undefined);
  assert.equal((await h.delegate({ task: '复核', expected: '边界检查' })).data.delegationId, check.id);
  assert.equal(h.started.length, 2);
});

test('AC-02: V3 one-turn policy patches honor the process switch and restore the explicit target after restart-safe binding', t => {
  const h = fixture(t, { processEnabled: true, strategy: 'auto' });
  const reviewers = [{ agentId: 'codex', model: 'a', focus: '边界' }];
  const armed = h.patch({
    enabled: false,
    strategy: 'verify',
    strategyScope: 'turn',
    reviewers,
    returnAfterTurn: { enabled: false, strategy: 'auto' },
  }).policy;
  assert.equal(armed.processEnabled, false, 'legacy enabled input maps to the independent V3 process switch when processEnabled is absent');
  assert.equal(armed.enabled, true, 'the required review remains active while process collaboration is off');
  assert.deepEqual(armed.returnAfterTurn, { enabled: false, strategy: 'auto' });

  h.c.bindCollaborationTurn(h.parent.id, 1, 1);
  const reverted = h.store.revertCollaborationAfterTurn(h.parent.id);
  assert.equal(reverted.reverted, true);
  assert.equal(reverted.policy.processEnabled, false);
  assert.equal(reverted.policy.enabled, false);
  assert.equal(reverted.policy.strategy, 'auto');
  assert.equal(reverted.policy.strategyScope, undefined);
  assert.equal(reverted.policy.turnBinding, undefined);
  assert.ok(reverted.policy.revision > armed.revision);
});

test('AC-04: retry backoff ignores late success; 2nd consecutive failure trips circuit, auto-readonly hands back while named/required holds', async t => {
  // 1) Autonomous readonly auxiliary task without side effects: 2nd failure stops auto-retry (circuit trips)
  //    AND automatically delivers the failure back to parent (3.0 Spec §5.1) instead of hovering forever.
  const h = fixture(t);
  const d = await h.start();
  const settlement = h.settle(d, failure('network'));
  await new Promise(resolve => setTimeout(resolve, 30));
  await h.settle(d, success);
  await settlement;
  assert.equal(h.get(d).task.attemptNo, 2);
  assert.equal(h.deliveries.length, 0);
  await h.settle(h.get(d), failure('network'));
  assert.equal(h.started.length, 2, 'circuit breaker must stop launching a 3rd attempt');
  assert.equal(h.get(d).task.hold, undefined, 'safe readonly autonomous failure should hand back without holding user');
  assert.equal(h.deliveries.length, 1, 'safe readonly autonomous failure should wake parent to continue independently');
  assert.match(h.deliveries[0].text, /请勿重复派发同一目标/);
  assert.equal(h.c.buildCollaborationState(h.parent.id).blockedReason, undefined);

  // 2) Named / required task: 2nd consecutive failure still holds for explicit user decision
  const named = fixture(t, { maxRecoveries: 2 }, [relay], '请让 Codex 复核改动');
  const nd = await named.start();
  await named.settle(nd, failure('network'));
  assert.equal(named.get(nd).task.attemptNo, 2);
  await named.settle(named.get(nd), failure('network'));
  assert.match(named.get(nd).task.hold, /连续失败/);
  assert.equal(named.started.length, 2);
  assert.equal(named.deliveries.length, 0);
  const blocked = named.c.buildCollaborationState(named.parent.id);
  assert.equal(blocked.blockedReason, 'consecutive_failures');
  assert.deepEqual(blocked.blockedDelegationIds, [nd.id]);
});

test('全量：自动写、复检、补派、自动接力和改派都跟随当前主会话', async t => {
  const h = fixture(t);
  h.permission = 'bypassPermissions';
  const first = await h.start({ mode: 'write' });
  assert.equal(first.status, 'running');
  await h.settle(first, success);
  const cont = await h.start({ continueDelegationId: first.id, evidence: '追加边界检查' });
  assert.equal(cont.status, 'running');
  assert.equal(h.started.length, 2);
  await h.settle(cont, { ...success, execution: { ...execution, inputSeq: 2 } });
  const manual = await h.c.dispatchManualDelegations(h.parent.id, { targetAgentId: 'codex', mode: 'write', task: '修改测试' });
  const d = manual.delegations[0];
  assert.equal(d.status, 'running');
  await h.c.control(d.id, approval(d, 'reassign', { routeId: 'second' }));
  assert.equal(h.get(d).status, 'running');
  assert.equal(h.started.length, 4);
  const relay = fixture(t);
  relay.permission = 'bypassPermissions';
  const w = await relay.start({ mode: 'write' });
  await relay.settle(w, failure());
  assert.equal(relay.get(w).task.attemptNo, 2);
  assert.equal(relay.started.length, 2);
});

test('切档：普通待写跨重启仅释放一次，停止期间降档不沿用授权', async t => {
  const h = fixture(t);
  h.permission = 'default';
  const d = await h.start({ mode: 'write' });
  assert.equal(d.startApprovalStatus, 'pending');
  await h.restart();
  h.permission = 'bypassPermissions';
  await Promise.all([1, 2].map(() => h.c.syncChildPermissionsFromParent(h.parent.id, h.permission)));
  assert.equal(h.started.length, 1);
  assert.equal(h.get(d).startApprovalStatus, undefined);
  h.onStop = () => { h.permission = 'auto'; };
  const changed = await h.c.control(d.id, approval(h.get(d), 'reassign', { routeId: 'second' }));
  assert.equal(changed.startApprovalStatus, 'pending');
  assert.equal(h.started.length, 1);
  await h.c.control(d.id, approval(changed, 'cancel'));
  h.permission = 'bypassPermissions';
  await h.c.syncChildPermissionsFromParent(h.parent.id, h.permission);
  assert.equal(h.started.length, 1);
});

test('全量不冲销指定的下一次、逐次、指定模型确认，也不接管用户控制的任务', async t => {
  for (const confirmation of ['next', 'always', 'model']) {
    const h = fixture(t, { confirmation, confirmModels: ['a'] });
    h.permission = 'bypassPermissions';
    const d = await h.start({ mode: 'write' });
    assert.equal(d.startApprovalStatus, 'pending', confirmation);
    await h.c.syncChildPermissionsFromParent(h.parent.id, h.permission);
    assert.equal(h.started.length, 0);
    await h.c.control(d.id, approval(d, 'reassign', { routeId: 'second' }));
    assert.equal(h.get(d).startApprovalStatus, 'pending');
  }
  const h = fixture(t);
  const d = await h.start({ mode: 'write' });
  await h.c.control(d.id, approval(d, 'takeover'));
  h.permission = 'bypassPermissions';
  await h.c.syncChildPermissionsFromParent(h.parent.id, h.permission);
  assert.equal(h.started.length, 0);
  await h.c.control(d.id, approval(h.get(d), 'handback'));
  assert.equal(h.started.length, 1);
});

test('全量下普通澄清交回主控，重复提问续接仍计入熔断', async t => {
  const h = fixture(t);
  h.permission = 'bypassPermissions';
  const d = await h.start();
  for (let i = 1; i <= 4; i++) {
    await h.settle(d, { sessionState: 'question', conclusion: '请选择执行方向', execution: { ...execution, inputSeq: i } });
    assert.equal(h.get(d).status, 'needs_clarification');
    assert.match(h.deliveries.at(-1).text, /不要转发普通选择题/);
    const result = await h.delegate({ continueDelegationId: d.id, task: '采用默认方案' });
    if (i < 4) assert.equal(result.ok, true, result.error);
    else assert.equal(result.code, 'LOOP_DETECTED');
  }
});

test('切全量过程中撤销或降档，等待中的启动不能复活', async t => {
  for (const cancel of [true, false]) {
    const h = fixture(t);
    const d = await h.start({ mode: 'write' });
    h.permission = 'bypassPermissions';
    h.onSync = async () => {
      h.onSync = undefined;
      if (cancel) await h.c.control(d.id, approval(d, 'cancel'));
      else {
        h.permission = 'default';
        await h.c.syncChildPermissionsFromParent(h.parent.id, h.permission);
      }
    };
    await h.c.syncChildPermissionsFromParent(h.parent.id, h.permission);
    assert.equal(h.started.length, 0);
    assert.equal(h.get(d).status, cancel ? 'cancelled' : 'waiting_approval');
  }
});

test('切档落库后进程退出：重启只补启动普通写入，不能覆盖已消费的预确认', async t => {
  for (const confirmation of ['never', 'next']) {
    const h = fixture(t, { confirmation });
    const d = await h.start({ mode: 'write' });
    h.permission = 'bypassPermissions';
    h.store.syncChildDelegationsPermissionMode(h.parent.id, h.permission);
    await h.restart();
    await h.c.reconcileOnStartup();
    assert.equal(h.started.length, confirmation === 'never' ? 1 : 0);
    assert.equal(h.get(d).status, confirmation === 'never' ? 'running' : 'waiting_approval');
  }
});

test('切档写入主进程后核心退出：重启用主档位修正活跃委派，普通写仅启动一次', async t => {
  const h = fixture(t);
  const d = await h.start({ mode: 'write' });
  assert.equal(d.startApprovalStatus, 'pending');
  h.permission = 'bypassPermissions';
  await h.restart();
  assert.equal(h.get(d).effectivePermissionMode, h.permission);
  assert.equal(h.store.getWorkItem(d.childWorkItemId).permissionMode, h.permission);
  assert.equal(h.started.length, 1);
  h.permission = 'default';
  await h.restart();
  assert.equal(h.get(d).effectivePermissionMode, 'default');
  assert.equal(h.store.getWorkItem(d.childWorkItemId).permissionMode, 'default');
  assert.equal(h.started.length, 1);
});

for (const scope of ['单项', '级联']) {
  for (const timing of ['延迟', '立即成功', '立即失败']) {
    test(`复检同步期间${scope}取消，停机回执${timing}也不能启动复检`, async t => {
      const h = fixture(t);
      h.permission = 'bypassPermissions';
      const d = await h.start({ mode: 'write' });
      await h.settle(d, success);
      const stopped = Promise.withResolvers();
      h.onStop = () => stopped.promise;
      let cancelling;
      h.onSync = async () => {
        cancelling = scope === '单项' ? h.c.cancelDelegation(d.id) : h.c.cancelActiveDelegationsForParent(h.parent.id);
        if (timing === '立即失败') {
          cancelling = assert.rejects(cancelling, /STOP_UNCONFIRMED/);
          stopped.reject(new Error('未能确认停机'));
        } else if (timing === '立即成功') stopped.resolve();
        // 将权限同步安排在收到停机回执和取消状态持久化之间。
        await Promise.resolve();
      };
      const cont = await h.delegate({ continueDelegationId: d.id, evidence: '增量复检' });
      assert.equal(cont.ok, true, cont.error);
      if (timing === '延迟') stopped.resolve();
      await cancelling;
      assert.equal(h.get(d).status, timing === '立即失败' ? 'stop_unconfirmed' : 'cancelled');
      assert.equal(h.started.length, 1);
    });
  }
}

test('AC-04: a replacement writer needs fresh approval; denial is final and never replayed automatically', async t => {
  const h = fixture(t);
  const first = await h.start({ mode: 'write', task: '修改文件' });
  assert.equal(first.startApprovalStatus, 'pending');
  assert.equal(h.started.length, 0);
  await h.c.control(first.id, approval(first, 'approve'));
  assert.equal(h.started.length, 1);
  await h.settle(h.get(first), failure());
  const waiting = h.get(first);
  assert.equal(waiting.startApprovalStatus, 'pending');
  assert.equal(h.started.length, 1);
  assert.equal(h.store.getStageTask(waiting.childStageId).status, 'blocked');
  await h.restart();
  assert.equal(h.started.length, 1);
  await h.c.control(first.id, approval(waiting, 'deny'));
  assert.equal(h.get(first).startApprovalStatus, 'denied');
  assert.equal(h.get(first).task.recoveries, 0, 'denied before the call does not consume a recovery');
  assert.equal(h.get(first).task.recoveryReserved, undefined);
  assert.equal(h.started.length, 1);
  assert.equal((await h.delegate({ mode: 'write', task: '修改文件' })).ok, false);
});

test('AC-04: manual replacement neither resets recovery budget nor grants a new delivery; stale controls cannot replace it again', async t => {
  const h = fixture(t, { maxRecoveries: 1 }, [relay, official, second], '请让 Codex 复核改动');
  const d = await h.start();
  await h.settle(d, failure());
  await h.settle(h.get(d), failure('quota'));
  const held = h.get(d);
  assert.ok(held.task.hold);
  const cmd = approval(held, 'reassign', { routeId: 'second' });
  const result = await h.c.control(d.id, cmd);
  const repeat = await h.c.control(d.id, cmd);
  assert.equal(result.childStageId, repeat.childStageId);
  assert.equal(result.status, repeat.status);
  assert.equal(h.get(d).task.recoveries, 1);
  assert.equal(h.started.length, 3);
  await assert.rejects(h.c.control(d.id, { ...cmd, requestId: 'different' }), /已变化/);
  await h.settle(h.get(d), success);
  assert.equal(h.deliveries.length, 1);
  assert.equal(h.store.delegationHistory(d.id).length, 3);
});

test('AC-04: an interrupted stop is reconciled as a failure, not cancellation or success', async t => {
  const h = fixture(t);
  const d = await h.start();
  h.onStop = () => { throw new Error('unconfirmed'); };
  await h.settle(d, failure());
  h.inspect = () => ({ alive: false, settled: success });
  await h.restart();
  assert.equal(h.get(d).status, 'failed');
  assert.equal(h.get(d).faultKind, 'client_not_allowed');
  assert.equal(h.get(d).task.stopped, true);
  assert.equal(h.started.length, 1);
  assert.equal(h.deliveries.length, 0);
});

test('AC-04: route restrictions cover later work and fixed accounts are not silently rotated on failure', async t => {
  const h = fixture(t, {}, [relay, changedModel, sibling, official]);
  const d = await h.start();
  await h.settle(d, failure('model_unavailable'));
  assert.equal(h.get(d).task.route.id, 'official');
  assert.ok(h.c.routesForParent(h.parent.id).find(r => r.id === sibling.id).unavailable);
  assert.equal(h.c.routesForParent(h.parent.id).find(r => r.id === changedModel.id).unavailable, undefined);
  const next = await h.start({ task: '核对其他模型', model: 'b' });
  assert.equal(next.task.route.id, changedModel.id);
  const fixed = fixture(t, {}, [{ ...relay, fixedAccount: true }, { ...official, fixedAccount: true }]);
  const locked = await fixed.start();
  await fixed.settle(locked, failure());
  assert.equal(fixed.started.length, 1);
  assert.equal(fixed.get(locked).task.route.id, 'relay');
  assert.equal(fixed.get(locked).status, 'failed', 'a fixed account has no automatic route replacement');
});

test('AC-02: all six combinations keep process work independent from required read-only verification', async t => {
  for (const processEnabled of [false, true]) for (const policy of [{ strategy: 'auto' }, verify, dual]) {
    const h = fixture(t, { ...policy, processEnabled });
    const p = h.c.effectivePolicy(h.parent.id);
    assert.equal(p.enabled, processEnabled || policy.strategy !== 'auto');
    assert.equal((await h.delegate({ intent: '探索', task: '阅读日志' })).ok, processEnabled);
    if (!processEnabled) assert.equal((await h.delegate({ mode: 'write' })).ok, false);
    for (const reviewer of policy.reviewers ?? []) {
      const d = await h.start({ to: reviewer.agentId, intent: '验证' });
      assert.equal(d.task.origin, 'review');
      await h.settle(d, success);
    }
    for (const d of h.started.filter(d => d.task.origin === 'auto')) await h.settle(d, success);
    for (const d of h.started.filter(d => d.task.origin === 'review')) assert.equal((await h.receipt(h.get(d))).ok, true);
    assert.equal(h.gap(), undefined);
    assert.equal(h.c.effectivePolicy(h.parent.id).processEnabled, processEnabled);
  }
});

test('AC-02: a bound one-turn review waits for processing across restart and preserves a later process toggle', async t => {
  const h = fixture(t, { ...verify, strategyScope: 'turn', processEnabled: false });
  const d = await h.start();
  h.patch({ processEnabled: true });
  await h.settle(d, success);
  await h.restart();
  assert.equal(h.c.effectivePolicy(h.parent.id).strategy, 'verify');
  assert.equal((await h.receipt(h.get(d))).ok, true);
  await h.restart();
  const p = h.c.effectivePolicy(h.parent.id);
  assert.equal(p.strategy, 'auto');
  assert.equal(p.processEnabled, true);
  assert.equal(h.gap(), undefined);
  const persistent = fixture(t, verify, [relay], '状态怎么样');
  assert.equal(persistent.gap(), undefined);
  persistent.c.beginUserChain(persistent.parent.id, '修复渠道问题');
  assert.ok(persistent.gap());
});

test('AC-03: exclusions, empty sets and current authorization beat reviewers, CLI aliases, manual dispatch and stale writes', async t => {
  const h = fixture(t, { ...verify, excludedAgentIds: ['codex'] });
  for (const to of ['codex', 'gpt']) assert.equal((await h.delegate({ to })).ok, false);
  await assert.rejects(h.c.dispatchManualDelegations(h.parent.id, { targetAgentId: 'codex' }), /不可用/);
  h.patch({ excludedAgentIds: [], allowedAgentIds: [] });
  assert.deepEqual(h.c.resolveAllowedAgents(h.parent.id), []);
  assert.throws(() => h.store.patchWorkItemCollaboration(h.parent.id, { enabled: true }), /升级/);
  assert.throws(() => h.patch({ revision: 1, allowedAgentIds: null }), /刷新/);
  await h.restart();
  assert.equal((await h.delegate({ to: 'gpt' })).ok, false);
  h.patch({ allowedAgentIds: null, allowedRoutes: { codex: ['official'] }, confirmation: 'always' });
  const d = await h.start();
  assert.equal(d.task.route.id, 'official');
  h.patch({ allowedRoutes: { codex: [] } });
  await assert.rejects(h.c.control(d.id, approval(d, 'approve')), /授权/);
  assert.equal(h.started.length, 0);
  assert.equal((await h.delegate({ task: '绕过组合', model: 'a' })).ok, false);
});

test('AC-03: three concurrent requests claim next approval once; a denied request cannot reach the engine', async t => {
  const h = fixture(t, { confirmation: 'next' });
  const list = await Promise.all(['甲','乙','丙'].map(task => h.start({ task })));
  const pending = list.filter(d => d.startApprovalStatus === 'pending');
  assert.equal(pending.length, 1);
  assert.equal(h.started.length, 2);
  assert.equal(h.store.getStageTask(pending[0].childStageId).status, 'blocked');
  await h.c.control(pending[0].id, approval(pending[0], 'deny'));
  assert.equal(h.started.length, 2);
  assert.equal(h.c.effectivePolicy(h.parent.id).confirmation, 'never');
});

test('AC-03: a named model or relay ceiling cannot be bypassed by changing channel and model together', async t => {
  const alt = route('alt-channel', 'other', 'next', 'b');
  const h = fixture(t, { relayLimit: 2 }, [relay, alt]);
  await h.settle(await h.start(), failure());
  assert.equal(h.started.length, 1);
  const user = fixture(t, {}, [relay, alt], '请让 Codex 复核，模型 a，渠道 xingchi');
  const d = await user.start();
  assert.equal(d.task.locks.model, 'a');
  assert.equal(d.task.locks.routeLabel, 'xingchi');
  await user.settle(d, failure());
  assert.equal(user.started.length, 1);
});

test('AC-07: a supplement stays with the original owner; takeover survives restart and only a verified completion can be returned once', async t => {
  const h = fixture(t);
  const first = await h.start();
  h.c.onManualChildInput(first.childStageId, '也检查 403', 'draft-1');
  assert.equal(h.get(first).task.owner, 'agent');
  await h.c.control(first.id, approval(h.get(first), 'takeover'));
  await assert.rejects(h.c.control(first.id, approval(h.get(first), 'return')), /回传/);
  await h.restart();
  await h.settle(first, success);
  const held = h.get(first);
  assert.equal(held.task.owner, 'user');
  assert.equal(h.deliveries.length, 0);
  const cmd = approval(held, 'return');
  await h.c.control(first.id, cmd);
  await h.c.control(first.id, cmd);
  assert.equal(h.deliveries.length, 1);
  assert.match(h.deliveries[0].text, /也检查 403/);
  assert.equal(h.get(first).task.owner, 'agent');
});

test('AC-03: pending user locks survive a follow-up and restart, and a different manual task is not a substitute', async t => {
  const h = fixture(t, {}, [relay, second], '请让 Codex 复核改动');
  assert.match(h.gap(), /点名/);
  const id = h.c.currentChainId(h.parent.id);
  h.c.beginUserChain(h.parent.id, '进度怎么样');
  await h.restart();
  assert.equal(h.c.currentChainId(h.parent.id), id);
  assert.match(h.gap(), /点名/);
  assert.equal((await h.delegate({ to: 'claude' })).ok, false);
  const other = await h.c.dispatchManualDelegations(h.parent.id, { targetAgentId: 'claude', task: '复核其他内容' });
  await h.settle(other.delegations[0], success);
  assert.match(h.gap(), /点名/);
  const d = await h.start();
  assert.equal(d.task.origin, 'user');
  await h.settle(d, success);
  assert.equal(h.gap(), undefined);
  assert.notEqual(h.c.beginUserChain(h.parent.id, '接下来实现第二个功能'), id);
});

test('AC-03: a named review does not prevent the other required dual-engine slot; it cannot be silently replaced', async t => {
  const h = fixture(t, dual, [relay, second], '请让 Codex 复核改动');
  const other = await h.start({ to: 'claude' });
  await h.settle(other, success);
  assert.match(h.gap(), /点名/);
  const d = await h.start();
  await h.settle(d, success);
  await h.receipt(h.get(other)); await h.receipt(h.get(d));
  assert.equal(h.gap(), undefined);
});

test('AC-04: crash during stopping or relay backoff reconciles cleanly without deadlocking in running', async t => {
  // 1) Crashed while stopping=true and child still alive -> stop_unconfirmed (never wedged in running+stopping)
  const h1 = fixture(t);
  const d1 = await h1.start();
  h1.store.updateDelegation(d1.id, {
    status: 'running',
    faultKind: 'client_not_allowed',
    error: '403 client_not_allowed',
    task: { ...d1.task, revision: d1.task.revision + 1, stopping: true, hold: '正在核对接力条件' },
  });
  h1.inspect = () => ({ alive: true });
  await h1.restart();
  assert.equal(h1.get(d1).status, 'stop_unconfirmed');
  assert.equal(h1.get(d1).task.stopping, false);
  assert.match(h1.get(d1).task.hold ?? '', /停止未确认/);

  // 2) Next restart confirms child exited -> failed (preserves faultKind, clears stopping, ignores contradictory success)
  h1.inspect = () => ({ alive: false, settled: success });
  await h1.restart();
  assert.equal(h1.get(d1).status, 'failed');
  assert.equal(h1.get(d1).faultKind, 'client_not_allowed');
  assert.equal(h1.get(d1).task.stopping, false);
  assert.equal(h1.get(d1).task.stopped, true);
  assert.ok(h1.get(d1).task.hold);

  // 3) Crashed during network backoff after stop confirmed (status=running, stopped=true) -> failed with hold
  const h2 = fixture(t);
  const d2 = await h2.start();
  h2.store.updateDelegation(d2.id, {
    status: 'running',
    faultKind: 'network',
    error: 'timeout',
    task: { ...d2.task, revision: d2.task.revision + 1, stopping: false, stopped: true, hold: '正在核对接力条件' },
  });
  await h2.restart();
  assert.equal(h2.get(d2).status, 'failed');
  assert.equal(h2.get(d2).faultKind, 'network');
  assert.equal(h2.get(d2).task.stopped, true);
  assert.ok(h2.get(d2).task.hold);
});

test('AC-03: clause-level named agent locks even when excluded, and ordinary tool phrasing does not false-trigger', async t => {
  const h = fixture(t, { excludedAgentIds: ['codex'] }, [relay, second], '修完后，请让 Codex 复核改动');
  const chain = h.store.getLatestDelegationChain(h.parent.id);
  assert.equal(chain.directive.requested, true);
  assert.equal(chain.directive.locks.agentId, 'codex');
  assert.match(h.gap(), /点名/);
  assert.equal((await h.delegate({ to: 'claude' })).ok, false, 'claude cannot satisfy a user lock naming excluded codex');

  const normal = fixture(t, {}, [relay, second], '修完后，用 pytest 检查回归');
  assert.equal(normal.store.getLatestDelegationChain(normal.parent.id).directive.requested, false);
  assert.equal(normal.gap(), undefined);
});

test('AC-07: taken-over task supports multi-turn follow-up after round settlement and verifies fresh output before return', async t => {
  const h = fixture(t);
  const d = await h.start();
  await h.c.control(d.id, approval(h.get(d), 'takeover'));
  await h.settle(d, success);
  assert.equal(h.get(d).status, 'completed');
  assert.equal(h.get(d).task.owner, 'user');
  assert.equal(h.deliveries.length, 0);

  // User sends another follow-up directly to the taken-over sub-session after round 1 completed
  h.c.onManualChildInput(d.childStageId, '再补充核对边界 B', 'takeover-msg-2');
  const resumed = h.get(d);
  assert.equal(resumed.status, 'running');
  assert.equal(resumed.task.owner, 'user');
  assert.equal(resumed.conclusion, undefined);
  assert.equal(resumed.task.supplements.at(-1).text, '再补充核对边界 B');

  // Stale round-1 settlement must be ignored via previousInput
  await h.settle(resumed, success);
  assert.equal(h.get(d).status, 'running');

  // Fresh round-2 settlement completes and stays held for user until explicit return
  await h.settle(resumed, { ...success, conclusion: '边界 B 已核对通过', execution: { ...execution, inputSeq: 2 } });
  const completed = h.get(d);
  assert.equal(completed.status, 'completed');
  assert.equal(completed.task.owner, 'user');
  assert.equal(h.deliveries.length, 0);

  await h.c.control(d.id, approval(completed, 'return'));
  assert.equal(h.deliveries.length, 1);
  assert.match(h.deliveries[0].text, /边界 B 已核对通过/);
  assert.match(h.deliveries[0].text, /再补充核对边界 B/);
});

test('AC-02: V3 handoff sections carry unfinished constraints, in-flight work, and adopted findings without duplication', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'armil-handoff-v3-'));
  const { db } = openDatabase(join(dir, 'center.db'));
  const store = new TaskStore(db);
  t.after(() => { db.close(); rmSync(dir, { recursive: true, force: true }); });

  const parent = store.createWorkItem({
    template: 'session', projectId: 'demo', title: '主会话交接测试', goal: '请让 Codex 复核改动',
    collaboration: { enabled: true, version: 3, processEnabled: false, strategy: 'dual_review', strategyScope: 'session', reviewers: [{ agentId: 'codex' }, { agentId: 'claude' }] },
    requestedAgents: { develop: 'main' },
  });
  const parentStage = store.listStageTasks(parent.id)[0];

  let hooks;
  const fakeExecutor = {
    setDelegationHooks: h => { hooks = h; },
    workspaceContextForWorkItem: () => ({ worktree: dir }),
    session: () => ({ state: 'waiting', rounds: [{ number: 1, state: 'waiting', inputs: [], steps: [] }], pendingInputs: [], approvals: [], permissionMode: 'auto' }),
    hasLiveCollaborationEnv: () => ({ live: true, hasEnv: true, idle: true }),
    captureWorktreeTree: () => 'tree-v1',
    diffWorktreeTrees: () => [],
    diffWorktreeTreesStrict: () => [],
    liveState: async () => ({ available: true }),
    sendInput: async () => 1,
    isParked: () => false,
    collaborationRoutes: a => [{ id: `${a.id}|r1`, agentId: a.id, name: a.role, engine: a.engine, tier: 1, model: 'm1', accountLabel: '测试号', routeLabel: '官方', channel: 'native' }],
    processSettings: () => ({ delegationLongRunRemindMinutes: 30 }),
  };
  const coordinator = createCockpitDelegationCoordinator({
    store,
    executor: fakeExecutor,
    agents: [
      { id: 'codex', role: 'Codex', engine: 'codex', permissionMode: 'auto' },
      { id: 'claude', role: 'Claude', engine: 'claude-code', permissionMode: 'auto' },
    ],
    resolveAgentProjectIds: () => ['demo'],
    dataDir: dir,
  });
  t.after(() => coordinator.stop());

  const { collabDir, nonce } = coordinator.attachParentSession(parent.id, parentStage.id, 1);
  const ipc = { dir: collabDir, nonce, stageId: parentStage.id, timeoutMs: 2000, pollMs: 5 };
  coordinator.beginUserChain(parent.id, '请让 Codex 复核改动');

  // 1) Completed + adopted review from Codex
  const r1 = await sendFileBoxRequest(ipc, 'delegate', { to: 'codex', intent: '验证', task: '检查边界' });
  assert.equal(r1.ok, true, r1.error);
  const d1 = store.getDelegation(r1.data.delegationId);
  store.claimStage(d1.childStageId, 'fake', 30000, 'codex');
  await coordinator.onChildRoundSettled(d1.childStageId, { sessionState: 'review', conclusion: '发现一处边界', execution });
  const settled1 = store.getDelegation(d1.id);
  assert.equal(settled1.deliveredToParent, true);
  const rec = await sendFileBoxRequest(ipc, 'receipt', {
    delegationId: d1.id, revision: settled1.task.revision, runNo: 1, attemptNo: 1, findings: [finding],
  });
  assert.equal(rec.ok, true, rec.error);

  // 2) Second slot (Claude) still in-flight
  const r2 = await sendFileBoxRequest(ipc, 'delegate', { to: 'claude', intent: '验证', task: '架构复核' });
  assert.equal(r2.ok, true, r2.error);

  const sections = hooks.formatDelegationHandoffSections(parent.id);
  const byTitle = new Map(sections.map(s => [s.title, s.body]));
  assert.match(byTitle.get('未完成协作约束') ?? '', /未满足交付条件/);
  assert.match(byTitle.get('未完成协作约束') ?? '', /过程自主已关闭/);
  assert.match(byTitle.get('未完成协作约束') ?? '', /用户点名协作约束.*agentId=codex/);
  assert.match(byTitle.get('在途协作任务（请勿重复派发）') ?? '', /请勿重复派发/);
  assert.match(byTitle.get('在途协作任务（请勿重复派发）') ?? '', new RegExp(r2.data.delegationId));
  assert.match(byTitle.get('协作子任务摘要与已采纳结论') ?? '', /已采用\(src\/index\.ts:10: 已增加断言 · 验证：边界测试通过\)/);
});

test('Spec §3.2: chain execution summary aggregates launches and usage across auto-relay, recheck, manual reassign and excludes unstarted attempts', async t => {
  const h = fixture(t);
  // 1) Spec §3.2 example: 1 task fails attempt 1 -> auto-relays to attempt 2 -> --continue recheck (run 2)
  let d = await h.start({ to: 'codex', task: '检查边界' });
  await h.settle(d, {
    sessionState: 'failed',
    faultKind: 'client_not_allowed',
    error: 'client_not_allowed',
    effectsClear: true,
    pendingApproval: false,
    execution: { stageAttempt: 1, inputSeq: 1, requestedModel: 'a', inputTokens: 1200, outputTokens: 80, durationMs: 2400 },
  });
  d = h.get(d);
  assert.equal(d.task.attemptNo, 2);
  assert.equal(d.task.recoveries, 1);
  await h.settle(d, {
    sessionState: 'review',
    conclusion: '发现一处边界',
    execution: { stageAttempt: 1, inputSeq: 1, requestedModel: 'a', reportedModel: 'a', inputTokens: 2400, outputTokens: 320, durationMs: 3600 },
  });
  d = h.get(d);
  assert.equal(d.deliveredToParent, true);

  // Recheck (--continue) on changed tree with unknown usage (engine reports no tokens)
  h.tree = 'v2';
  const cont = await h.delegate({ continueDelegationId: d.id, task: '复检修复后边界' });
  assert.equal(cont.ok, true, cont.error);
  d = h.get(d);
  assert.equal(d.task.runNo, 2);
  assert.equal(d.task.recoveries, 0);
  await h.settle(d, {
    sessionState: 'review',
    conclusion: '复检通过',
    execution: { stageAttempt: 1, inputSeq: 2, requestedModel: 'a', reportedModel: 'a' },
  });

  const state = h.c.buildCollaborationState(h.parent.id);
  assert.deepEqual(state.activeChainSummary, {
    chainId: d.chainId,
    used: 2,
    limit: 6,
    startedCount: 3,
    usage: { inputTokens: 3600, outputTokens: 400, measuredAttempts: 2, unknownAttempts: 1 },
  });

  // 2) Denied preconfirmation attempt must NOT count toward startedCount or usage
  const h2 = fixture(t, { confirmation: 'always' });
  const pd = await h2.start({ to: 'codex', task: '待确认检查' });
  assert.equal(pd.startApprovalStatus, 'pending');
  assert.equal(h2.c.buildChainSummary(h2.parent.id, pd.chainId)?.startedCount, 0);
  await h2.c.control(pd.id, approval(pd, 'deny', { reason: '暂不启动' }), 'admin');
  assert.deepEqual(h2.c.buildChainSummary(h2.parent.id, pd.chainId), {
    chainId: pd.chainId,
    used: 1,
    limit: 6,
    startedCount: 0,
    usage: { measuredAttempts: 0, unknownAttempts: 0 },
  });

  // 3) Manual reassign counts toward startedCount, does NOT reset recoveries, and keeps all-unknown usage undefined (never 0)
  const h3 = fixture(t, {}, [relay, sibling, official, second], '请用 Codex 排查慢查询');
  let d3 = await h3.start({ to: 'codex', task: '排查慢查询' });
  await h3.settle(d3, failure('client_not_allowed'));
  d3 = h3.get(d3);
  assert.equal(d3.task.recoveries, 1);
  // Second failure (non-retryable forbidden) holds for user; user manually reassigns
  await h3.settle(d3, {
    sessionState: 'failed',
    faultKind: 'forbidden',
    error: 'forbidden',
    effectsClear: true,
    pendingApproval: false,
    execution: { stageAttempt: 1, inputSeq: 1, requestedModel: 'a' },
  });
  d3 = h3.get(d3);
  assert.equal(d3.task.recoveries, 1);
  await h3.c.control(d3.id, approval(d3, 'reassign', { routeId: second.id }), 'admin');
  d3 = h3.get(d3);
  assert.equal(d3.task.recoveries, 1, 'manual reassign must NOT reset auto-recovery count');
  assert.equal(d3.task.attemptNo, 3);
  await h3.settle(d3, {
    sessionState: 'review',
    conclusion: '改派后完成',
    execution: { stageAttempt: 1, inputSeq: 1, requestedModel: 'b', reportedModel: 'b' },
  });
  const s3 = h3.c.buildChainSummary(h3.parent.id, d3.chainId);
  assert.deepEqual(s3, {
    chainId: d3.chainId,
    used: 1,
    limit: 6,
    startedCount: 3,
    usage: { measuredAttempts: 0, unknownAttempts: 3 },
  });
  assert.equal(s3.usage.inputTokens, undefined);
  assert.equal(s3.usage.outputTokens, undefined);

  // 4) Pure helper deduplicates archived & current records and ignores records from other chains
  const pure = summarizeChainExecution(
    { chainId: 'c1', usedCount: 1, maxLimit: 6 },
    [
      { id: 'd1', chainId: 'c1', childStageId: 's1', task: { runNo: 1, attemptNo: 1, startedCount: 2 }, execution: { stageAttempt: 1, inputSeq: 1, inputTokens: 100, outputTokens: 50 } },
      { id: 'd9', chainId: 'other', childStageId: 's9', task: { runNo: 1, attemptNo: 1, startedCount: 1 }, execution: { stageAttempt: 1, inputSeq: 1, inputTokens: 9999, outputTokens: 9999 } },
    ],
    [
      { id: 'd1', chainId: 'c1', childStageId: 's1', task: { runNo: 1, attemptNo: 1, startedCount: 2 }, execution: { stageAttempt: 1, inputSeq: 1, inputTokens: 100, outputTokens: 50 } },
    ],
  );
  assert.equal(pure.startedCount, 2, 'extra unarchived takeover turn counted once without double-counting duplicate attempt');
  assert.deepEqual(pure.usage, { inputTokens: 100, outputTokens: 50, measuredAttempts: 1, unknownAttempts: 1 });
});

test('Spec §3.2: engine replay parsers capture per-round input/output tokens and childExecution omits absent metrics', () => {
  const at = '2026-12-14T08:00:00.000Z';

  const allRounds = (parser, entries, acked) => [...parser.stableRounds, ...parser.tailRounds(entries, acked)];

  // Claude
  const claude = createClaudeReplayParser();
  const claudeEntries = [{ seq: 1, kind: 'prompt', text: 'check', at }];
  claude.feedLines([
    JSON.stringify({ type: 'user', message: { role: 'user', content: 'check' } }),
    JSON.stringify({ type: 'assistant', message: { id: 'msg_1', model: 'claude-sonnet-4', content: [{ type: 'text', text: 'ok' }], usage: { input_tokens: 100, cache_read_input_tokens: 900, cache_creation_input_tokens: 200, output_tokens: 60 } } }),
    JSON.stringify({ type: 'result', subtype: 'success', is_error: false, duration_ms: 1800, result: 'ok', usage: { input_tokens: 100, cache_read_input_tokens: 900, cache_creation_input_tokens: 200, output_tokens: 60 } }),
  ], claudeEntries, 1);
  const claudeRound = allRounds(claude, claudeEntries, 1)[0];
  assert.equal(claudeRound.inputTokens, 1200);
  assert.equal(claudeRound.outputTokens, 60);
  const claudeExec = childExecution(1, { engine: 'claude-code', accountName: '测试号', accountRouteLabel: '官方' }, { seq: 1, text: 'check', at, requestedModel: 'claude-sonnet-4' }, claudeRound);
  assert.equal(claudeExec.inputTokens, 1200);
  assert.equal(claudeExec.outputTokens, 60);
  assert.equal(claudeExec.durationMs, 1800);

  // Codex
  const codex = createCodexReplayParser();
  const codexReqLine = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'turn/start', params: { model: 'gpt-5', effort: 'high' } });
  const codexEntries = [{ seq: 1, kind: 'prompt', method: 'turn/start', text: 'check', line: codexReqLine, at }];
  codex.feedFullLines([
    JSON.stringify({ jsonrpc: '2.0', id: 1, result: { turn: { id: 't1' } } }),
    JSON.stringify({ jsonrpc: '2.0', method: 'turn/started', params: { turn: { id: 't1', status: 'inProgress' } } }),
    JSON.stringify({ jsonrpc: '2.0', method: 'thread/tokenUsage/updated', params: { turnId: 't1', tokenUsage: { total: { inputTokens: 3200, outputTokens: 450 }, last: { inputTokens: 3200, outputTokens: 450 } } } }),
    JSON.stringify({ jsonrpc: '2.0', method: 'turn/completed', params: { turn: { id: 't1', status: 'completed', durationMs: 2500 } } }),
  ], codexEntries, 1);
  const codexRound = allRounds(codex, codexEntries, 1)[0];
  assert.equal(codexRound.inputTokens, 3200);
  assert.equal(codexRound.outputTokens, 450);

  // agy
  const agy = createAgyReplayParser();
  const agyEntries = [{
    seq: 1, kind: 'prompt', method: 'session/prompt', text: 'check', at, delivered: true,
    line: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'session/prompt', params: { sessionId: 's1', prompt: [{ type: 'text', text: 'check' }] } }),
  }];
  agy.feedLines([
    JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 's1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ok' } } } }),
    JSON.stringify({ jsonrpc: '2.0', id: 1, result: { stopReason: 'end_turn', durationMs: 1400, usage: { inputTokens: 500, cachedReadTokens: 1500, outputTokens: 210 } } }),
  ], agyEntries, 1);
  const agyRound = allRounds(agy, agyEntries, 1)[0];
  assert.equal(agyRound.inputTokens, 2000);
  assert.equal(agyRound.outputTokens, 210);

  // Pi-RPC
  const pi = createPiRpcReplayParser();
  const piEntries = [{ seq: 1, kind: 'prompt', method: 'prompt', text: 'check', at, delivered: true, line: piPromptLine(1, 'check') }];
  pi.feedLines([
    JSON.stringify({ type: 'agent_start' }),
    JSON.stringify({ type: 'message_end', message: { role: 'assistant', model: 'pi-m1', stopReason: 'toolUse', content: [{ type: 'text', text: 'step1' }], usage: { input: 300, cacheRead: 200, output: 40 } } }),
    JSON.stringify({ type: 'message_end', message: { role: 'assistant', model: 'pi-m1', stopReason: 'stop', content: [{ type: 'text', text: 'done' }], usage: { input: 400, output: 60 } } }),
    JSON.stringify({ type: 'agent_end', messages: [{ role: 'assistant', stopReason: 'stop' }] }),
  ], piEntries, 1);
  const piRound = allRounds(pi, piEntries, 1)[0];
  assert.equal(piRound.inputTokens, 900);
  assert.equal(piRound.outputTokens, 100);

  // Absent usage must remain undefined, never 0
  const unknownExec = childExecution(1, { engine: 'claude-code' }, { seq: 1, text: 'check', at }, { number: 1, inputs: [], steps: [], state: 'review' });
  assert.equal(unknownExec.inputTokens, undefined);
  assert.equal(unknownExec.outputTokens, undefined);
  assert.equal(unknownExec.durationMs, undefined);
});

test('collaborationRoutes: canonical effort order, no undefined leak, modelPrefs filter, and choices() group stability', t => {
  const dir = mkdtempSync(join(tmpdir(), 'armil-collab-routes-'));
  const { db } = openDatabase(join(dir, 'center.db'));
  t.after(() => { db.close(); rmSync(dir, { recursive: true, force: true }); });

  const engineAccounts = new EngineAccountRegistry({ db, dataDir: dir });
  const acct = engineAccounts.ensureHostDefaultAccount('claude-code', {
    routeKind: 'relay',
    routeLabel: '中转 · vm2api',
    status: 'ready',
  });
  engineAccounts.updateModelPrefs('claude-code', {
    hiddenModels: ['vm2api/claude-hidden-1'],
    modelOrder: ['vm2api/claude-fable-5-2[1m]', 'vm2api/claude-haiku-5-5[1m]', 'vm2api/claude-no-default-effort'],
  });

  const modelCatalog = {
    catalogForAgent: () => ({
      resolvedDefaultModel: 'vm2api/claude-fable-5-2[1m]',
      options: [],
    }),
    accountCatalog: () => ({
      probedAt: '2026-12-15T08:00:00.000Z',
      routeLabel: '中转 · vm2api',
      detectedDefault: 'vm2api/claude-fable-5-2[1m]',
      options: [
        {
          value: 'vm2api/claude-hidden-1',
          label: 'claude-hidden-1',
          defaultEffort: 'high',
          supportedEfforts: ['low', 'medium', 'high'],
        },
        {
          value: 'vm2api/claude-haiku-5-5[1m]',
          label: 'claude-haiku-5-5[1m]',
          defaultEffort: 'high',
          supportedEfforts: ['xhigh', 'low', 'high', 'medium'],
        },
        {
          value: 'vm2api/claude-fable-5-2[1m]',
          label: 'claude-fable-5-2[1m]',
          defaultEffort: 'high',
          supportedEfforts: ['max', 'low', 'xhigh', 'high', 'medium'],
        },
        {
          value: 'vm2api/claude-no-default-effort',
          label: 'claude-no-default-effort',
          supportedEfforts: ['high', 'low', 'medium'],
        },
      ],
    }),
  };

  const executor = new LocalStageExecutor({
    dataDir: dir,
    worktreeDir: dir,
    engineAccounts,
    modelCatalog,
  });

  const routes = executor.collaborationRoutes({
    id: 'claude',
    role: 'Claude',
    engine: 'claude-code',
    permissionMode: 'auto',
  }, 'demo');

  // Hidden model excluded; remaining 3 models follow modelOrder
  const groups = groupRoutes(routes);
  assert.deepEqual(groups.map(g => g.model), [
    'vm2api/claude-fable-5-2[1m]',
    'vm2api/claude-haiku-5-5[1m]',
    'vm2api/claude-no-default-effort',
  ]);
  assert.equal(groups.every(g => g.accountId === acct.id), true);

  // Strict canonical effort ordering with zero undefined leaks and defaultEffort flag set
  assert.deepEqual(groups[0].routes.map(r => r.effort), ['low', 'medium', 'high', 'xhigh', 'max']);
  assert.equal(groups[0].routes.find(r => r.defaultEffort)?.effort, 'high');
  assert.deepEqual(groups[1].routes.map(r => r.effort), ['low', 'medium', 'high', 'xhigh']);
  assert.equal(groups[1].routes.find(r => r.defaultEffort)?.effort, 'high');
  assert.deepEqual(groups[2].routes.map(r => r.effort), ['low', 'medium', 'high']);
  assert.equal(groups[2].routes.every(r => r.effort !== undefined), true);
  assert.equal(groups[2].routes.find(r => r.defaultEffort)?.effort, 'high');

  // choices() picks fable · high by default, and respects fable · medium when user narrows fable in allowedRoutes
  const defaultTop = choices({ version: 3, processEnabled: true }, routes)[0];
  assert.equal(defaultTop.model, 'vm2api/claude-fable-5-2[1m]');
  assert.equal(defaultTop.effort, 'high');

  const fableMedium = groups[0].routes.find(r => r.effort === 'medium');
  const customizedIds = [fableMedium.id, ...groups[1].routes.map(r => r.id), ...groups[2].routes.map(r => r.id)];
  const customTop = choices({ version: 3, processEnabled: true, allowedRoutes: { claude: customizedIds } }, routes)[0];
  assert.equal(customTop.model, 'vm2api/claude-fable-5-2[1m]', 'later model defaultEffort must NOT hijack earlier model');
  assert.equal(customTop.effort, 'medium');
});

test('reviewEvidence: non-Codex reviewer locked effort falls back to requestedEffort while Codex still requires reportedEffort', async t => {
  const claudeFableMed = {
    id: 'claude-fable-med', agentId: 'claude', name: 'Claude', engine: 'claude-code', tier: 1,
    model: 'vm2api/claude-fable-5-2[1m]', effort: 'medium',
    accountId: 'acc1', channel: 'relay:vm2api', accountLabel: '本机默认', routeLabel: '中转 · vm2api',
  };
  const codexHigh = {
    id: 'codex-high', agentId: 'codex', name: 'Codex', engine: 'codex', tier: 1,
    model: 'gpt-5', effort: 'high',
    accountId: 'acc2', channel: 'native', accountLabel: '工作号', routeLabel: '官方渠道',
  };

  // 1) Claude reviewer with effort='medium' passes when requestedEffort='medium' and reportedEffort is absent
  const hClaude = fixture(t, {
    strategy: 'verify',
    strategyScope: 'session',
    reviewers: [{ agentId: 'claude', model: 'vm2api/claude-fable-5-2[1m]', effort: 'medium' }],
  }, [claudeFableMed]);
  const dClaude = await hClaude.start({ to: 'claude', intent: '验证' });
  await hClaude.settle(dClaude, {
    sessionState: 'review',
    conclusion: '独立核对通过',
    execution: {
      stageAttempt: 1,
      inputSeq: 1,
      requestedModel: 'vm2api/claude-fable-5-2[1m]',
      requestedEffort: 'medium',
      reportedModel: 'vm2api/claude-fable-5-2[1m]',
    },
  });
  await hClaude.receipt(hClaude.get(dClaude));
  assert.equal(hClaude.gap(), undefined, 'Claude reviewer should not deadlock when CLI omits reportedEffort');

  // 2) Claude reviewer with mismatched requestedEffort still fails deliveryGap
  const hClaudeMismatch = fixture(t, {
    strategy: 'verify',
    strategyScope: 'session',
    reviewers: [{ agentId: 'claude', model: 'vm2api/claude-fable-5-2[1m]', effort: 'medium' }],
  }, [claudeFableMed]);
  const dClaudeMismatch = await hClaudeMismatch.start({ to: 'claude', intent: '验证' });
  await hClaudeMismatch.settle(dClaudeMismatch, {
    sessionState: 'review',
    conclusion: '独立核对通过',
    execution: {
      stageAttempt: 1,
      inputSeq: 1,
      requestedModel: 'vm2api/claude-fable-5-2[1m]',
      requestedEffort: 'low',
      reportedModel: 'vm2api/claude-fable-5-2[1m]',
    },
  });
  await hClaudeMismatch.receipt(hClaudeMismatch.get(dClaudeMismatch));
  assert.ok(hClaudeMismatch.gap(), 'mismatched requestedEffort on Claude reviewer must still fail verification');

  // 3) Codex reviewer still requires reportedEffort === slot.effort
  const hCodex = fixture(t, {
    strategy: 'verify',
    strategyScope: 'session',
    reviewers: [{ agentId: 'codex', model: 'gpt-5', effort: 'high' }],
  }, [codexHigh]);
  const dCodex = await hCodex.start({ to: 'codex', intent: '验证' });
  await hCodex.settle(dCodex, {
    sessionState: 'review',
    conclusion: '独立核对通过',
    execution: {
      stageAttempt: 1,
      inputSeq: 1,
      requestedModel: 'gpt-5',
      requestedEffort: 'high',
      reportedModel: 'gpt-5',
      reportedEffort: 'low',
    },
  });
  await hCodex.receipt(hCodex.get(dCodex));
  assert.ok(hCodex.gap(), 'Codex reviewer with mismatched reportedEffort must fail verification');
});

test('Perf: sessionSnapshotForRuntime reuses sessionCache without eviction, collaborationRoutesForAgents batches registry reads, TaskScheduler.nudge coalesces ticks, and config stat cache invalidates on change', async t => {
  const { mkdirSync, unlinkSync, writeFileSync } = await import('node:fs');
  const { TaskScheduler } = await import('../src/task-center/scheduler.ts');
  const { readClaudeConfiguredDefault, readCodexConfiguredDefault } = await import('../src/task-center/session-model.ts');

  const dir = mkdtempSync(join(tmpdir(), 'collab-perf-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { db } = openDatabase(join(dir, 'task-center.sqlite'));
  t.after(() => db.close());
  const registry = new EngineAccountRegistry({ db, dataDir: dir });

  // 1) collaborationRoutesForAgents batches listEngines/listAccounts/listProjectPolicies to 1 call each
  let listEnginesCalls = 0;
  let listAccountsCalls = 0;
  let listPoliciesCalls = 0;
  const origListEngines = registry.listEngines.bind(registry);
  const origListAccounts = registry.listAccounts.bind(registry);
  const origListPolicies = registry.listProjectPolicies.bind(registry);
  registry.listEngines = (...args) => { listEnginesCalls++; return origListEngines(...args); };
  registry.listAccounts = (...args) => { listAccountsCalls++; return origListAccounts(...args); };
  registry.listProjectPolicies = (...args) => { listPoliciesCalls++; return origListPolicies(...args); };

  const fakeCatalog = {
    catalogForAgent: ({ engine }) => ({
      defaultModel: engine === 'codex' ? 'gpt-5' : 'claude-haiku-5-5',
      resolvedDefaultModel: engine === 'codex' ? 'gpt-5' : 'claude-haiku-5-5',
      allowCustom: true,
      options: [
        {
          value: engine === 'codex' ? 'gpt-5' : 'claude-haiku-5-5',
          label: engine === 'codex' ? 'GPT-5' : 'Haiku',
          source: 'cli',
          defaultEffort: 'high',
          supportedEfforts: ['high', 'low', 'medium'],
        },
      ],
    }),
    accountCatalog: () => undefined,
  };
  const executor = new LocalStageExecutor({ dataDir: dir, engineAccounts: registry, modelCatalog: fakeCatalog });

  const routes = executor.collaborationRoutesForAgents([
    { id: 'claude', role: 'Claude', engine: 'claude-code', models: ['claude-haiku-5-5'], capabilities: ['develop'] },
    { id: 'codex', role: 'Codex', engine: 'codex', models: ['gpt-5'], capabilities: ['develop'] },
  ], 'p1');
  assert.equal(listEnginesCalls, 1, 'listEngines should be fetched once across all agents');
  assert.equal(listAccountsCalls, 1, 'listAccounts should be fetched once across all agents');
  assert.equal(listPoliciesCalls, 1, 'listProjectPolicies should be fetched once across all agents');
  assert.deepEqual(routes.filter(r => r.agentId === 'claude').map(r => r.effort), ['low', 'medium', 'high']);
  assert.equal(routes.find(r => r.agentId === 'claude' && r.effort === 'high')?.defaultEffort, true);

  // 2) sessionSnapshotForRuntime hits the sessionCache entry populated with workspaceMeta without thrashing
  const stage = {
    id: 'st-cache-1', workItemId: 'wi-cache-1', stage: 'develop', status: 'claimed',
    attempts: 1, maxAttempts: 3, agentId: 'claude', createdAt: '2026-12-14T00:00:00.000Z', updatedAt: '2026-12-14T00:00:00.000Z',
  };
  const wsMeta = { mode: 'local', projectWorkspaceDir: dir, projectBaseRef: 'HEAD' };
  const full1 = executor.session(stage, 'auto', 'claude-haiku-5-5', 'high', wsMeta, 'default');
  const snap = executor.sessionSnapshotForRuntime(stage);
  const full2 = executor.session(stage, 'auto', 'claude-haiku-5-5', 'high', wsMeta, 'default');
  assert.equal(snap, full1, 'sessionSnapshotForRuntime must reuse cached full view when baseSignature matches');
  assert.equal(full2, full1, 'subsequent session() with workspaceMeta must remain a cache hit without eviction');

  // Calling sessionSnapshotForRuntime first on an uncached stage must not break sessionSidebarSummary
  const stage2 = {
    id: 'st-cache-2', workItemId: 'wi-cache-2', stage: 'develop', status: 'claimed',
    attempts: 1, maxAttempts: 3, agentId: 'claude', createdAt: '2026-12-14T00:00:00.000Z', updatedAt: '2026-12-14T00:00:00.000Z',
  };
  const snap2 = executor.sessionSnapshotForRuntime(stage2);
  const summary2 = executor.sessionSidebarSummary(stage2);
  assert.equal(snap2.stageId, 'st-cache-2');
  assert.equal(summary2.summaryOnly, true);

  // 3) TaskScheduler.nudge coalesces multiple calls into a single immediate microtask tick
  const store = new TaskStore(db);
  let ticks = 0;
  const scheduler = new TaskScheduler(store, { run: async () => ({ outcome: 'completed', summary: '' }) }, () => [], {
    owner: 'test', agents: new Map(), pollIntervalMs: 60_000,
  });
  scheduler.tick = async () => { ticks++; };
  scheduler.nudge();
  scheduler.nudge();
  scheduler.nudge();
  assert.equal(ticks, 0);
  await new Promise(resolve => queueMicrotask(resolve));
  assert.equal(ticks, 1, 'multiple rapid nudges should coalesce into one immediate tick');

  // 4) session-model config stat cache updates when file changes or is removed
  const claudeDir = join(dir, 'claude-home');
  const codexDir = join(dir, 'codex-home');
  mkdirSync(claudeDir, { recursive: true });
  mkdirSync(codexDir, { recursive: true });
  const claudeSettings = join(claudeDir, 'settings.json');
  const codexConfig = join(codexDir, 'config.toml');
  writeFileSync(claudeSettings, JSON.stringify({ model: 'claude-sonnet-4' }));
  writeFileSync(codexConfig, 'model = "gpt-5.1"\n');
  assert.equal(readClaudeConfiguredDefault({ CLAUDE_CONFIG_DIR: claudeDir }), 'claude-sonnet-4');
  assert.equal(readCodexConfiguredDefault({ CODEX_HOME: codexDir, HOME: dir }), 'gpt-5.1');
  writeFileSync(claudeSettings, JSON.stringify({ model: 'claude-opus-4-updated' }));
  writeFileSync(codexConfig, 'model = "gpt-5.4-updated"\n');
  assert.equal(readClaudeConfiguredDefault({ CLAUDE_CONFIG_DIR: claudeDir }), 'claude-opus-4-updated');
  assert.equal(readCodexConfiguredDefault({ CODEX_HOME: codexDir, HOME: dir }), 'gpt-5.4-updated');
  unlinkSync(claudeSettings);
  unlinkSync(codexConfig);
  assert.equal(readClaudeConfiguredDefault({ CLAUDE_CONFIG_DIR: claudeDir }), undefined);
  assert.equal(readCodexConfiguredDefault({ CODEX_HOME: codexDir, HOME: dir }), undefined);
});

test('Attention & dismissal: waive/dismiss clears consecutive_failures, quota exhaustion, limit_reached, loop_detected, and cross-chain zombies while preserving safety redlines', async t => {
  // 1) Explicit waive on a 2x-failed required review clears BOTH deliveryGap AND consecutive_failures (state + summary + future wakeups)
  const h1 = fixture(t, { ...verify, reviewers: [{ agentId: 'codex' }], maxRecoveries: 2 }, [relay]);
  const rev = await h1.start({ task: '终检回归', expected: '边界检查' });
  await h1.settle(rev, failure('network'));
  await h1.settle(h1.get(rev), failure('network'));
  assert.equal(h1.c.buildCollaborationState(h1.parent.id).blockedReason, 'consecutive_failures');
  assert.equal(h1.c.buildCollaborationSummary(h1.parent.id).blockedReason, 'consecutive_failures');

  await h1.c.control(rev.id, approval(h1.get(rev), 'waive', { reason: '连续失败两次，本次跳过复核' }));
  assert.equal(h1.get(rev).deliveredToParent, true, 'waive must close undelivered state on terminal failures');
  assert.equal(h1.c.buildCollaborationState(h1.parent.id).blockedReason, undefined);
  assert.equal(h1.c.buildCollaborationSummary(h1.parent.id).blockedReason, undefined);
  assert.equal(h1.gap(), undefined);
  // Subsequent new subtask in same session must wake parent normally (not blocked by waived historical failure)
  const fresh = await h1.start({ intent: '探索', task: '后续排查' });
  await h1.settle(fresh, success);
  assert.equal(h1.deliveries.length, 1);

  // 2) Quota exhaustion on required review surfaces as blockedReason='rate_limited' and one-click dismiss audits waive + wakes parent
  const h2 = fixture(t, { ...verify, reviewers: [{ agentId: 'codex' }], maxRecoveries: 2 }, [relay]);
  const qd = await h2.start({ task: '额度耗尽复核', expected: '复核' });
  await h2.settle(qd, failure('quota'));
  const qState = h2.c.buildCollaborationState(h2.parent.id);
  assert.equal(qState.blockedReason, 'rate_limited');
  assert.deepEqual(qState.blockedDelegationIds, [qd.id]);
  const afterQuotaDismiss = await h2.c.dismissCollaborationBlock(h2.parent.id, { kind: 'rate_limited', resumeParent: true }, 'admin');
  assert.equal(afterQuotaDismiss.blockedReason, undefined);
  assert.equal(afterQuotaDismiss.deliveryGap, undefined);
  assert.equal(h2.get(qd).task.waived, true);
  assert.equal(h2.store.controlLog(qd.id).some(e => e.command.action === 'waive' && /额度不足/.test(e.command.reason ?? '')), true);
  assert.equal(h2.deliveries.length, 1, 'dismiss with resumeParent=true wakes idle parent with honest notice');
  assert.match(h2.deliveries[0].text, /协作已放弃/);
  await h2.restart();
  assert.equal(h2.c.buildCollaborationState(h2.parent.id).blockedReason, undefined);

  // 3) limit_reached dismiss persists across restart; extending limit re-arms future limit_reached
  const h3 = fixture(t, { maxDelegationsPerChain: 1 }, [relay]);
  const ld = await h3.start({ task: '单次任务' });
  await h3.settle(ld, success);
  await h3.receipt(h3.get(ld));
  assert.equal(h3.c.buildCollaborationState(h3.parent.id).blockedReason, 'limit_reached');
  const afterLimitDismiss = await h3.c.dismissCollaborationBlock(h3.parent.id, { kind: 'limit_reached' }, 'admin');
  assert.equal(afterLimitDismiss.blockedReason, undefined);
  await h3.restart();
  assert.equal(h3.c.buildCollaborationState(h3.parent.id).blockedReason, undefined, 'acknowledgedLimit must survive core restart');
  await h3.c.extendChainLimit(h3.parent.id, 1, false);
  const ld2 = await h3.start({ task: '追加后的任务' });
  await h3.settle(ld2, success);
  await h3.receipt(h3.get(ld2));
  assert.equal(h3.c.buildCollaborationState(h3.parent.id).blockedReason, 'limit_reached', 'hitting newly extended limit alerts again');

  // 4) loop_detected dismiss clears dock block WITHOUT releasing the loop guard key
  const h4 = fixture(t, { maxDelegationsPerChain: 10 }, [relay]);
  const rd = await h4.start({ task: '循环复检目标' });
  await h4.settle(rd, success);
  await h4.receipt(h4.get(rd));
  for (let i = 1; i <= 3; i++) {
    const r = await h4.delegate({ continueDelegationId: rd.id, task: `复检 ${i}`, evidence: `ev-${i}` });
    assert.equal(r.ok, true, r.error);
    await h4.settle(h4.get(rd), { ...success, execution: { ...execution, inputSeq: i + 1 } });
    await h4.receipt(h4.get(rd));
  }
  const tripped = await h4.delegate({ continueDelegationId: rd.id, task: '复检 4', evidence: 'ev-4' });
  assert.equal(tripped.ok, false);
  assert.equal(tripped.code, 'LOOP_DETECTED');
  assert.equal(h4.c.buildCollaborationState(h4.parent.id).blockedReason, 'loop_detected');
  const afterLoopDismiss = await h4.c.dismissCollaborationBlock(h4.parent.id, { kind: 'loop_detected' }, 'admin');
  assert.equal(afterLoopDismiss.blockedReason, undefined);
  const stillBlocked = await h4.delegate({ continueDelegationId: rd.id, task: '复检 4 重试', evidence: 'ev-4b' });
  assert.equal(stillBlocked.ok, false, 'stopping loop must NOT release the loop key');
  assert.equal(stillBlocked.code, 'LOOP_DETECTED');

  // 5) Cross-chain isolation: starting a new user chain (0/6) must NOT carry over old-chain consecutive_failures
  const h5 = fixture(t, { maxRecoveries: 2 }, [relay], '请让 Codex 检查');
  const oldFail = await h5.start({ task: '旧链失败项' });
  await h5.settle(oldFail, failure('network'));
  await h5.settle(h5.get(oldFail), failure('network'));
  assert.equal(h5.c.buildCollaborationState(h5.parent.id).blockedReason, 'consecutive_failures');
  h5.c.beginUserChain(h5.parent.id, '请让 Claude 实现全新模块');
  const newChainState = h5.c.buildCollaborationState(h5.parent.id);
  assert.equal(newChainState.activeChainUsed, 0);
  assert.equal(newChainState.blockedReason, undefined, 'new chain (0/6) must not inherit old-chain consecutive_failures dock block');

  // 6) Safety redline: dismiss must reject pending write approval and stop_unconfirmed
  const h6 = fixture(t, {}, [relay]);
  const wd = await h6.start({ mode: 'write', task: '需要批准的写入' });
  assert.equal(wd.startApprovalStatus, 'pending');
  await assert.rejects(
    h6.c.dismissCollaborationBlock(h6.parent.id, { delegationIds: [wd.id] }, 'admin'),
    /批准或拒绝/,
  );
  h6.store.updateDelegation(wd.id, { status: 'stop_unconfirmed', startApprovalStatus: null, error: '残留进程' });
  await assert.rejects(
    h6.c.dismissCollaborationBlock(h6.parent.id, { delegationIds: [wd.id] }, 'admin'),
    /停止未确认/,
  );
});
