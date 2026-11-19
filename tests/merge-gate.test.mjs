import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDatabase } from '../src/task-center/db.ts';
import { TaskStore } from '../src/task-center/store.ts';
import { TaskScheduler } from '../src/task-center/scheduler.ts';
import { AgentRegistry } from '../src/task-center/agents.ts';
import { RoutingExecutor, createMockExecutor } from '../src/task-center/executor.ts';
import { MergeGateExecutor } from '../src/task-center/merge-gate.ts';
import { CodeHostError } from '../src/task-center/code-host.ts';
import { AdminTokenStore } from '../src/task-center/auth.ts';
import { UsageLedger } from '../src/task-center/usage-ledger.ts';
import { createTaskCenterServer } from '../src/task-center/http.ts';
import { GateApprovalSchema, WorkItemDetailSchema } from '../src/task-center/api-contract.ts';
import { parseTaskCenterConfig } from '../src/task-center/config.ts';

const project = {
  id: 'demo', name: 'demo', workspaceDir: process.cwd(), maxConcurrency: 1, models: {},
  repository: { owner: 'acme', repo: 'demo', baseBranch: 'main', mergeMethod: 'squash', manualMerge: false },
};
const agents = new AgentRegistry([
  { id: 'worker', role: '程序员', capabilities: ['develop', 'test'], engine: 'claude-code', provider: 'anthropic', model: 'm', skills: [], projects: ['demo'], maxConcurrency: 1 },
], [project]);

/**
 * 假代码平台上的一个 PR：可以模拟流程外的新推送、关闭、合并失败；记录合并调用。
 */
function fakeHost() {
  const pr = { number: 7, url: 'https://github.example/acme/demo/pull/7', state: 'open', merged: false, draft: true, baseBranch: 'main', headSha: 'sha-1', nodeId: 'PR_7' };
  const calls = { ready: 0, merge: [] };
  let rejectNextMerge;
  return {
    pr, calls,
    async ciStatus(_repo, sha) { return { state: 'success', checks: [{ name: 'test', conclusion: 'success', url: `https://ci/${sha}` }] }; },
    rejectNextMerge(message) { rejectNextMerge = message; },
    async getPullRequest() { return { ...pr }; },
    async markReadyForReview(_repo, current) { if (current.draft) { calls.ready++; pr.draft = false; } },
    async mergePullRequest(_repo, number, expectedHeadSha, method) {
      calls.merge.push({ number, expectedHeadSha, method });
      if (rejectNextMerge) {
        const message = rejectNextMerge;
        rejectNextMerge = undefined;
        throw new CodeHostError(409, message);
      }
      // 与 GitHub 一致：期望的头提交与实际不符时拒绝合并
      if (expectedHeadSha !== pr.headSha) throw new CodeHostError(409, 'Head branch was modified. Review and try the merge again.');
      Object.assign(pr, { merged: true, state: 'closed', mergeCommitSha: `merge-of-${expectedHeadSha}` });
      return { sha: `merge-of-${expectedHeadSha}` };
    },
  };
}

/**
 * 测试环境：一个开发模板工作项，研发 / 交付 / CI / 测试都用替身直接通过，
 * 交付替身把 PR 登记为 host.pr 当前的头提交；合并门禁用真实的 MergeGateExecutor。
 */
function harness(t, { dbPath, configured = project } = {}) {
  const dir = dbPath ? undefined : mkdtempSync(join(tmpdir(), 'merge-gate-'));
  if (dir) t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = dbPath ?? join(dir, 'tc.db');
  const { db } = openDatabase(file);
  const store = new TaskStore(db);
  const host = fakeHost();
  const ran = [];
  const pass = name => ({ run: async ({ stage }) => { ran.push(stage.stageKey); return { output: `${name} 通过\nTEST_RESULT: PASS` }; }, inspectInterrupted: async () => ({ kind: 'restart' }) });
  const deliver = {
    async run({ workItem }) {
      ran.push('deliver');
      store.setPullRequest(workItem.id, { number: host.pr.number, url: host.pr.url, branch: `agent-os/${workItem.id}`, headSha: host.pr.headSha });
      return { output: `推送 ${host.pr.headSha}` };
    },
    inspectInterrupted: async () => ({ kind: 'restart' }),
  };
  const ci = {
    async run({ workItem }) {
      ran.push('ci');
      const sha = store.getWorkItem(workItem.id).pullRequest.headSha;
      store.recordCiResult({ workItemId: workItem.id, sha, state: 'success', checks: [{ name: 'test', conclusion: 'success', url: `https://ci/${sha}` }] });
      return { output: `CI 通过 ${sha}` };
    },
    inspectInterrupted: async () => ({ kind: 'restart' }),
  };
  const merge = new MergeGateExecutor({ store, codeHost: host });
  const scheduler = new TaskScheduler(store, new RoutingExecutor({ direct: createMockExecutor(1), cli: pass('测试'), core: { deliver, ci, merge, release: { run: async () => ({ output: '未配置发布（测试替身）' }), inspectInterrupted: async () => ({ kind: 'restart' }) } } }), [configured], {
    agents, owner: 'core', leaseMs: 90_000, pollIntervalMs: 10,
  });
  const publish = () => store.createWorkItem({ projectId: 'demo', template: 'development', title: '修复登录', goal: '登录按钮可用' });
  return { db, file, store, host, ran, scheduler, merge, publish };
}

const mergeStage = (store, item) => store.listStageTasks(item.id).find(s => s.stageKey === 'merge');

test('after tests pass the task waits for a merge approval bound to the PR head commit and its evidence', async t => {
  const h = harness(t);
  t.after(() => h.db.close());
  const item = h.publish();
  await h.scheduler.runUntilIdle();

  const stage = mergeStage(h.store, item);
  assert.equal(stage.status, 'needs_attention');
  assert.match(stage.attentionReason, /等待合并审批：PR #7（提交 sha-1/);
  assert.equal(h.store.getWorkItem(item.id).status, 'needs_attention');
  const [gate] = h.store.listGates({ status: 'pending' });
  assert.deepEqual([gate.gate, gate.subject], ['merge', { repo: {owner: 'acme', repo: 'demo'}, baseBranch: 'main', prNumber: 7, prUrl: h.host.pr.url, headSha: 'sha-1' }]);
  assert.deepEqual(gate.evidence.ci, { sha: 'sha-1', state: 'success', checks: [{ name: 'test', conclusion: 'success', url: 'https://ci/sha-1' }] });
  assert.equal(gate.evidence.test.status, 'completed');
  assert.match(gate.evidence.test.result, /测试 通过/);
  assert.equal(h.host.calls.merge.length, 0, 'nothing is merged without approval');
});

test('approving merges the PR with the approved head commit and records the full decision', async t => {
  const h = harness(t);
  t.after(() => h.db.close());
  const item = h.publish();
  await h.scheduler.runUntilIdle();
  const [gate] = h.store.listGates({ status: 'pending' });

  const decided = h.store.decideGate(gate.id, 'approved', 'admin', '代码看过了');
  assert.deepEqual([decided.status, decided.decidedBy, decided.decisionNote, decided.objectVersion], ['approved', 'admin', '代码看过了', gate.objectVersion]);
  assert.ok(decided.decidedAt);
  assert.equal(mergeStage(h.store, item).status, 'ready');
  await h.scheduler.runUntilIdle();

  assert.equal(h.store.getWorkItem(item.id).status, 'completed');
  assert.equal(h.host.calls.ready, 1, 'the draft is marked ready for review before merging');
  assert.deepEqual(h.host.calls.merge, [{ number: 7, expectedHeadSha: 'sha-1', method: 'squash' }]);
  assert.equal(h.store.getWorkItem(item.id).pullRequest.mergedSha, 'merge-of-sha-1');
  assert.match(mergeStage(h.store, item).result, /PR #7 已合并（头提交 sha-1 → 合并提交 merge-of）/);
  const stage = mergeStage(h.store, item);
  const op = h.store.getOperation(`${item.id}:${stage.id}:${stage.attempts}:merge`);
  assert.deepEqual([op.status, op.result.mergedSha, op.result.gateId], ['done', 'merge-of-sha-1', gate.id]);
});

test('a new push after approval voids the old approval and asks again for the new head commit', async t => {
  const h = harness(t);
  t.after(() => h.db.close());
  const item = h.publish();
  await h.scheduler.runUntilIdle();
  const [first] = h.store.listGates({ status: 'pending' });
  h.store.decideGate(first.id, 'approved', 'admin');

  // 批准之后、合并之前，有人在流程之外往 PR 推了新提交
  h.host.pr.headSha = 'sha-2';
  await h.scheduler.runUntilIdle();

  assert.equal(h.host.calls.merge.length, 0, 'the approved sha-1 is not merged once the head moved');
  const gates = h.store.listGates({ workItemId: item.id });
  assert.deepEqual(gates.map(g => [g.subject.headSha, g.status]), [['sha-1', 'superseded'], ['sha-2', 'pending']]);
  assert.match(gates[0].decisionNote, /审批对象已变化.*旧批准作废/);
  assert.equal(gates[1].evidence.ci.state, 'unknown', 'the new head has no CI evidence from this system');
  assert.equal(h.store.getWorkItem(item.id).pullRequest.headSha, 'sha-2');
  assert.equal(mergeStage(h.store, item).status, 'needs_attention');

  h.store.decideGate(gates[1].id, 'approved', 'admin', '新提交也看过了');
  await h.scheduler.runUntilIdle();
  assert.deepEqual(h.host.calls.merge.map(c => c.expectedHeadSha), ['sha-2']);
  assert.equal(h.store.getWorkItem(item.id).status, 'completed');
});

test('a push racing the merge is refused by the platform and becomes a visible reason, never a blind merge', async t => {
  const h = harness(t);
  t.after(() => h.db.close());
  const item = h.publish();
  await h.scheduler.runUntilIdle();
  h.store.decideGate(h.store.listGates({ status: 'pending' })[0].id, 'approved', 'admin');
  h.host.rejectNextMerge('Head branch was modified. Review and try the merge again.');
  await h.scheduler.runUntilIdle();
  assert.equal(mergeStage(h.store, item).status, 'needs_attention');
  assert.match(mergeStage(h.store, item).attentionReason, /合并失败，需要处理后重新审批.*Head branch was modified/);
  assert.equal(h.host.pr.merged, false);
  assert.equal(h.host.calls.merge.length, 1, 'the failed merge is not retried on its own');

  // 失败的批准作废，按同一提交重新等待审批，证据里带着失败原因；再次批准后合并成功
  const gates = h.store.listGates({ workItemId: item.id });
  assert.deepEqual(gates.map(g => [g.subject.headSha, g.status]), [['sha-1', 'superseded'], ['sha-1', 'pending']]);
  assert.match(gates[0].decisionNote, /合并失败，批准作废/);
  assert.match(gates[1].evidence.mergeError, /Head branch was modified/);
  h.store.decideGate(gates[1].id, 'approved', 'admin', '冲突已解决');
  await h.scheduler.runUntilIdle();
  assert.equal(h.store.getWorkItem(item.id).status, 'completed');
});

test('a pending approval survives a core restart and never auto-approves with time', async t => {
  const first = harness(t);
  const item = first.publish();
  await first.scheduler.runUntilIdle();
  const [gate] = first.store.listGates({ status: 'pending' });
  first.db.close();

  const second = harness(t, { dbPath: first.file });
  t.after(() => second.db.close());
  second.host.pr.headSha = 'sha-1';
  // 重启后反复调度（相当于等了很久），审批仍是待定，不会自动通过或合并
  for (let i = 0; i < 5; i++) await second.scheduler.tick();
  assert.equal(second.store.getGate(gate.id).status, 'pending');
  assert.equal(mergeStage(second.store, item).status, 'needs_attention');
  assert.equal(second.host.calls.merge.length, 0);
});

test('request changes sends the task back to development without counting a repair round', async t => {
  const h = harness(t);
  t.after(() => h.db.close());
  const item = h.publish();
  await h.scheduler.runUntilIdle();
  h.ran.length = 0;
  h.store.decideGate(h.store.listGates({ status: 'pending' })[0].id, 'changes_requested', 'admin', '按钮文案改成「登录」');

  const workItem = h.store.getWorkItem(item.id);
  assert.equal(workItem.reworkFeedback, '管理员要求修改：按钮文案改成「登录」');
  assert.equal(workItem.repairRounds, 0);
  h.host.pr.headSha = 'sha-2';
  await h.scheduler.runUntilIdle();
  assert.deepEqual(h.ran, ['develop', 'deliver', 'ci', 'test'], 'the whole pipeline runs again');
  assert.deepEqual(h.store.listGates({ workItemId: item.id }).map(g => [g.subject.headSha, g.status]), [['sha-1', 'changes_requested'], ['sha-2', 'pending']]);
});

test('reject and stop both end the task with the reason, and a decided gate cannot be decided again', async t => {
  for (const [decision, pattern] of [['rejected', /合并审批被拒绝：方向不对/], ['stopped', /管理员停止了任务：方向不对/]]) {
    const h = harness(t);
    t.after(() => h.db.close());
    const item = h.publish();
    await h.scheduler.runUntilIdle();
    const [gate] = h.store.listGates({ status: 'pending' });
    h.store.decideGate(gate.id, decision, 'admin', '方向不对');
    assert.equal(h.store.getWorkItem(item.id).status, 'failed');
    assert.match(mergeStage(h.store, item).error, pattern);
    assert.equal(h.store.decideGate(gate.id, 'approved', 'admin'), undefined);
    assert.equal(h.host.calls.merge.length, 0);
  }
});

test('a merge interrupted after its bookkeeping started is superseded once a later attempt merges (#43)', async t => {
  const h = harness(t);
  t.after(() => h.db.close());
  const item = h.publish();
  await h.scheduler.runUntilIdle();
  const [gate] = h.store.listGates({ status: 'pending' });
  h.store.decideGate(gate.id, 'approved', 'admin');
  // 模拟上一次尝试写下「准备合并」后核心被杀：留下第 1 次尝试的待确认记录
  const stage = mergeStage(h.store, item);
  const staleKey = `${item.id}:${stage.id}:1:merge`;
  h.store.recordOperation({ key: staleKey, workItemId: item.id, kind: 'merge', status: 'pending', result: { headSha: 'sha-1', gateId: gate.id } });
  await h.scheduler.runUntilIdle();

  assert.equal(h.store.getWorkItem(item.id).status, 'completed');
  const merges = h.store.listOperations(item.id, 'merge');
  assert.deepEqual(merges.filter(op => op.status === 'pending'), []);
  const done = merges.find(op => op.key !== staleKey);
  assert.equal(h.store.getOperation(staleKey).result.supersededBy, done.key);
  assert.equal(done.result.mergedSha, 'merge-of-sha-1');
  assert.equal(h.host.calls.merge.length, 1);
});

test('a PR already merged when the stage reruns is recorded, not merged twice; a closed PR needs a human', async t => {
  const h = harness(t);
  t.after(() => h.db.close());
  const item = h.publish();
  await h.scheduler.runUntilIdle();
  // 例如核心在合并成功后、记账前崩溃：平台上已合并
  Object.assign(h.host.pr, { merged: true, state: 'closed', mergeCommitSha: 'merged-elsewhere' });
  h.store.decideGate(h.store.listGates({ status: 'pending' })[0].id, 'approved', 'admin');
  await h.scheduler.runUntilIdle();
  assert.equal(h.host.calls.merge.length, 0);
  assert.equal(h.store.getWorkItem(item.id).pullRequest.mergedSha, 'merged-elsewhere');
  assert.equal(h.store.getWorkItem(item.id).status, 'completed');

  const closed = harness(t);
  t.after(() => closed.db.close());
  const other = closed.publish();
  closed.host.pr.state = 'closed';
  await closed.scheduler.runUntilIdle();
  assert.match(mergeStage(closed.store, other).attentionReason, /PR #7 已在流程之外被关闭/);
});

test('gates API: list pending, decide with a note, 409 on repeats, decisions visible in work item details', async t => {
  const h = harness(t);
  t.after(() => h.db.close());
  const item = h.publish();
  await h.scheduler.runUntilIdle();
  const tokens = new AdminTokenStore(h.db);
  const admin = tokens.issue();
  const server = createTaskCenterServer({ store: h.store, tokens, projects: [project], ledger: new UsageLedger(h.db) });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const api = (path, init = {}) => fetch(`${base}${path}`, { ...init, headers: { authorization: `Bearer ${admin}`, 'content-type': 'application/json', ...init.headers } });

  const { gates } = await (await api('/api/v1/gates?status=pending')).json();
  const gate = GateApprovalSchema.parse(gates[0]);
  assert.equal((await api('/api/v1/gates?status=bogus')).status, 400);

  const approved = await api(`/api/v1/gates/${gate.id}/approve`, { method: 'POST', body: JSON.stringify({ note: '可以合并' }) });
  assert.equal(approved.status, 200);
  const body = GateApprovalSchema.parse(await approved.json());
  assert.deepEqual([body.status, body.decidedBy, body.decisionNote], ['approved', 'admin', '可以合并']);
  const again = await api(`/api/v1/gates/${gate.id}/stop`, { method: 'POST' });
  assert.equal(again.status, 409);
  assert.match((await again.json()).error, /已批准/);
  assert.equal((await api('/api/v1/gates/nope/approve', { method: 'POST' })).status, 404);

  await h.scheduler.runUntilIdle();
  const detail = WorkItemDetailSchema.parse(await (await api(`/api/v1/work-items/${item.id}`)).json());
  assert.equal(detail.gates[0].status, 'approved');
  assert.equal(detail.pullRequest.mergedSha, 'merge-of-sha-1');
  assert.equal(detail.status, 'completed');
});

test('a PR closed after approval voids the approval instead of looping', async t => {
  const h = harness(t);
  t.after(() => h.db.close());
  const item = h.publish();
  await h.scheduler.runUntilIdle();
  h.store.decideGate(h.store.listGates({ status: 'pending' })[0].id, 'approved', 'admin');
  h.host.pr.state = 'closed';
  await h.scheduler.runUntilIdle();
  assert.match(mergeStage(h.store, item).attentionReason, /已在流程之外被关闭/);
  assert.equal(h.store.listGates({ workItemId: item.id })[0].status, 'superseded');
});

const correction = { clientKey: 'correction', expectedControlVersion: 1, body: '不要修改数据库结构', mode: 'constraint' };

async function approvedMerge(h) {
  const item = h.publish();
  await h.scheduler.runUntilIdle();
  const gate = h.store.listGates({ workItemId: item.id, status: 'pending' })[0];
  h.store.decideGate(gate.id, 'approved', 'admin');
  return item;
}

test('retargeting before or during mark-ready voids the approval without merging', async t => {
  for (const during of [false, true]) {
    const h = harness(t);
    t.after(() => h.db.close());
    const item = await approvedMerge(h);
    if (during) h.host.markReadyForReview = async () => { h.host.pr.baseBranch = 'maintenance'; };
    else h.host.pr.baseBranch = 'maintenance';
    await h.scheduler.runUntilIdle();
    assert.equal(h.host.calls.merge.length, 0);
    assert.equal(h.store.listGates({ workItemId: item.id })[0].status, 'superseded');
    assert.match(mergeStage(h.store, item).attentionReason, /目标/);
  }
});

test('unconfigured merge mode makes no platform writes and only backfills a manual merge to the intended target', async t => {
  const { projects: [configured] } = parseTaskCenterConfig({ projects: [{ ...project, repository: { owner: 'acme', repo: 'demo' } }] }, process.cwd());
  assert.equal(configured.repository.manualMerge, true);
  const h = harness(t, { configured });
  t.after(() => h.db.close());
  const item = h.publish();
  await h.scheduler.runUntilIdle();
  let stage = mergeStage(h.store, item);
  assert.match(stage.attentionReason, /手动合并 PR #7 到 main/);
  assert.equal(h.store.listGates({ workItemId: item.id }).length, 0);
  Object.assign(h.host.pr, { merged: true, state: 'closed', baseBranch: 'maintenance', mergeCommitSha: 'elsewhere' });
  await h.scheduler.controlWorkItem(item.id, 'retry', { stageId: stage.id, attempt: stage.attempts }, 'admin');
  await h.scheduler.runUntilIdle();
  stage = mergeStage(h.store, item);
  assert.match(stage.attentionReason, /目标分支不符/);
  assert.equal(h.store.getWorkItem(item.id).pullRequest.mergedSha, undefined);
  Object.assign(h.host.pr, { baseBranch: 'main', mergeCommitSha: 'verified' });
  await h.scheduler.controlWorkItem(item.id, 'retry', { stageId: stage.id, attempt: stage.attempts }, 'admin');
  await h.scheduler.runUntilIdle();
  stage = mergeStage(h.store, item);
  assert.equal(stage.status, 'completed');
  const { headSha, mergedSha } = h.store.getWorkItem(item.id).pullRequest;
  assert.deepEqual([headSha, mergedSha], ['sha-1', 'verified']);
  assert.deepEqual(h.host.calls, { ready: 0, merge: [] });
});

test('a manual merge of an untested head is not backfilled, neither by a retry nor by correction reconciliation', async t => {
  const { projects: [configured] } = parseTaskCenterConfig({ projects: [{ ...project, repository: { owner: 'acme', repo: 'demo' } }] }, process.cwd());
  const h = harness(t, { configured });
  t.after(() => h.db.close());
  const item = h.publish();
  await h.scheduler.runUntilIdle();
  let stage = mergeStage(h.store, item);
  // 流程之外往 PR 推了未经本系统 CI 与测试的提交，再在平台上合并
  Object.assign(h.host.pr, { merged: true, state: 'closed', headSha: 'untested', mergeCommitSha: 'merged-untested' });
  await h.scheduler.controlWorkItem(item.id, 'retry', { stageId: stage.id, attempt: stage.attempts }, 'admin');
  await h.scheduler.runUntilIdle();
  stage = mergeStage(h.store, item);
  assert.equal(stage.status, 'needs_attention');
  assert.match(stage.attentionReason, /头提交 untested 没有通过本系统的 CI 与测试核对/);
  assert.equal(h.store.getWorkItem(item.id).pullRequest.mergedSha, undefined);
  await assert.rejects(h.merge.reconcileInstruction(stage, configured), /没有通过本系统的 CI 与测试核对/);
  assert.equal(h.store.getWorkItem(item.id).pullRequest.mergedSha, undefined);

  // 本系统 CI 核对过、但结论为失败的提交同样不能回填
  h.store.recordCiResult({ workItemId: item.id, sha: 'untested', state: 'failure', checks: [] });
  await assert.rejects(h.merge.reconcileInstruction(stage, configured), /没有通过本系统的 CI 与测试核对/);
});

test('an approved out-of-band head merged by the core before a crash is still backfilled', async t => {
  const h = harness(t);
  t.after(() => h.db.close());
  const item = h.publish();
  await h.scheduler.runUntilIdle();
  const stage = mergeStage(h.store, item);
  // 核心按批准发起合并前登记了头提交（管理员批准的流程外推送），合并后、记账前崩溃
  h.store.recordOperation({ key: `${item.id}:${stage.id}:${stage.attempts}:merge`, workItemId: item.id, kind: 'merge', status: 'pending',
    result: { headSha: 'approved-push', baseBranch: 'main', gateId: 'gate-x' } });
  Object.assign(h.host.pr, { merged: true, state: 'closed', headSha: 'approved-push', mergeCommitSha: 'merged-approved' });
  await h.merge.reconcileInstruction(stage, project);
  assert.equal(h.store.getWorkItem(item.id).pullRequest.mergedSha, 'merged-approved');
});

test('an unavailable PR supersedes an approval and leaves the task blocked instead of rearming it', async t => {
  const h = harness(t);
  t.after(() => h.db.close());
  const item = await approvedMerge(h);
  let reads = 0;
  h.host.getPullRequest = async () => { reads++; throw new CodeHostError(503, 'platform unavailable'); };
  await h.scheduler.runUntilIdle();
  assert.equal(reads, 1);
  assert.match(mergeStage(h.store, item).attentionReason, /无法核对 PR #7/);
  assert.equal(h.store.listGates({ workItemId: item.id })[0].status, 'superseded');
  assert.deepEqual(h.host.calls, { ready: 0, merge: [] });
});

test('same-SHA CI failure is saved as the current result without rewriting approved evidence', async t => {
  const h = harness(t);
  t.after(() => h.db.close());
  const item = await approvedMerge(h);
  h.host.ciStatus = async () => ({ state: 'failure', checks: [{ name: 'test', id: 'rerun', conclusion: 'failure' }] });
  await h.scheduler.runUntilIdle();
  assert.equal(h.store.getCiResult(item.id, 'sha-1').state, 'failure');
  const [gate] = h.store.listGates({ workItemId: item.id });
  assert.equal(gate.status, 'superseded');
  assert.equal(gate.evidence.ci.state, 'success');
  assert.equal(h.host.calls.merge.length, 0);
});

test('replacement CI evidence on the same SHA cannot reuse an approval', async t => {
  const h = harness(t);
  t.after(() => h.db.close());
  const item = await approvedMerge(h);
  h.host.ciStatus = async () => ({ state: 'success', checks: [{ name: 'test', id: 'rerun-2', conclusion: 'success' }] });
  await h.scheduler.runUntilIdle();
  const [old, replacement] = h.store.listGates({ workItemId: item.id });
  assert.deepEqual([old.status, replacement.status], ['superseded', 'pending']);
  assert.equal(replacement.subject.headSha, old.subject.headSha);
  assert.equal(old.evidence.ci.checks[0].id, undefined);
  assert.equal(replacement.evidence.ci.checks[0].id, 'rerun-2');
  assert.equal(h.host.calls.merge.length, 0);
});

test('correction during mark-ready prevents the subsequent merge request', async t => {
  const h = harness(t);
  t.after(() => h.db.close());
  const item = await approvedMerge(h);
  h.host.markReadyForReview = async () => { h.store.receiveInstruction(item.id, correction, 'admin'); };
  const stage = h.store.claimStage(mergeStage(h.store, item).id, 'core', 90_000);
  await assert.rejects(h.merge.run({ workItem: h.store.getWorkItem(item.id), stage, project, signal: new AbortController().signal }), /取代/);
  assert.equal(h.host.calls.merge.length, 0);
});

test('an in-flight merge is reconciled before correction, original release continues exactly once', async t => {
  const h = harness(t);
  t.after(() => h.db.close());
  const item = await approvedMerge(h);
  const merge = h.host.mergePullRequest.bind(h.host);
  h.host.mergePullRequest = async (...args) => {
    h.scheduler.instructWorkItem(item.id, correction, 'admin');
    return merge(...args);
  };
  await h.scheduler.runUntilIdle();
  await h.scheduler.instructionsIdle();
  await h.scheduler.runUntilIdle();
  const original = h.store.getWorkItem(item.id);
  assert.equal(original.status, 'completed');
  assert.equal(mergeStage(h.store, item).attempts, 2); // one approval wait, one actual merge
  assert.equal(h.store.listStageTasks(item.id)[0].attempts, 1); // never roll back develop
  assert.equal(h.host.calls.merge.length, 1);
  const received = h.store.listInstructions(item.id)[0];
  assert.notEqual(received.targetWorkItemId, item.id);
  assert.equal(h.store.getWorkItem(received.targetWorkItemId).correctsWorkItemId, item.id);
  assert.ok(received.exitConfirmedAt);
});

test('restart with unknown merge outcome stays paused on query failure and reconciles on retry', async t => {
  const h = harness(t);
  t.after(() => h.db.close());
  const item = await approvedMerge(h);
  const stage = h.store.claimStage(mergeStage(h.store, item).id, 'old-core', 90_000);
  h.store.recordOperation({ key: `${item.id}:${stage.id}:${stage.attempts}:merge`, workItemId: item.id, kind: 'merge', status: 'pending' });
  Object.assign(h.host.pr, { merged: true, state: 'closed', mergeCommitSha: 'already-merged' });
  h.store.receiveInstruction(item.id, correction, 'admin');
  const read = h.host.getPullRequest.bind(h.host);
  h.host.getPullRequest = async () => { throw new Error('query failed'); };
  await h.scheduler.tick();
  await h.scheduler.instructionsIdle();
  assert.ok(h.store.getWorkItem(item.id).pausedByInstruction);
  assert.match(h.store.listInstructions(item.id)[0].exitError, /query failed/);
  assert.equal(h.store.listStageTasks(item.id)[0].attempts, 1);
  h.host.getPullRequest = read;
  await h.scheduler.tick();
  await h.scheduler.instructionsIdle();
  await h.scheduler.runUntilIdle();
  assert.equal(h.store.getWorkItem(item.id).status, 'completed');
  assert.equal(h.store.getWorkItem(item.id).pullRequest.mergedSha, 'already-merged');
  assert.equal(h.host.calls.merge.length, 0);
  assert.notEqual(h.store.listInstructions(item.id)[0].targetWorkItemId, item.id);
  await h.scheduler.tick();
  await h.scheduler.instructionsIdle();
  assert.equal(h.store.listWorkItems().filter(w => w.correctsWorkItemId === item.id).length, 1);
});

test('release-enabled merges inspect the complete merge candidate before calling merge', async t => {
  const releaseFile = 'name: Release\non: workflow_dispatch\njobs:\n  deploy:\n    steps: [{uses: actions/checkout@v4}]\n';
  for (const scenario of ['safe', 'new-workflow', 'changed-release', 'missing-file', 'indeterminate', 'moved-candidate', 'unreviewed-ci']) {
    const h = harness(t);
    t.after(() => h.db.close());
    const item = await approvedMerge(h);
    const { host } = h;
    const candidate = 'candidate-sha';
    host.pr.mergeCandidate = { sha: candidate, baseSha: 'base-sha', baseBranch: 'main' };
    host.verifyMergeCandidate = async () => candidate;
    const files = { '.github/workflows/release.yml': releaseFile };
    if (scenario === 'changed-release') files['.github/workflows/release.yml'] = releaseFile.replace('workflow_dispatch', '[workflow_dispatch, push]');
    if (scenario === 'new-workflow') files['.github/workflows/ops.yml'] = 'name: Deploy\n"on": { "push": {} }\n';
    if (scenario === 'unreviewed-ci') files['.github/workflows/ci.yml'] = 'name: CI\non: push\n';
    if (scenario === 'indeterminate') files['.github/workflows/ci.yml'] = 'on: [push\n';
    if (scenario === 'missing-file') files['.github/workflows/unknown.yml'] = undefined;
    host.listWorkflows = async (_repo, ref) => { assert.equal(ref, candidate); return Object.keys(files).map(path => ({ path, name: path })); };
    host.getWorkflowFile = async (_repo, path, ref) => {
      assert.equal(ref, candidate);
      if (scenario === 'moved-candidate') host.pr.mergeCandidate = { ...host.pr.mergeCandidate, sha: 'new-sha' };
      return files[path] && { content: files[path], sha: 'blob' };
    };
    const stage = h.store.claimStage(mergeStage(h.store, item).id, 'core', 90_000);
    const result = await h.merge.run({ workItem: h.store.getWorkItem(item.id), stage, project: { ...project, release: { workflow: 'release.yml' } }, signal: new AbortController().signal });
    assert.equal(host.calls.merge.length, scenario === 'safe' ? 1 : 0, scenario);
    if (scenario !== 'safe') {
      assert.equal(host.calls.ready, scenario === 'moved-candidate' ? 1 : 0);
      assert.match(result.needsAttention, scenario === 'moved-candidate' ? /合并候选已变化/ : /合并前发布检查未通过/);
      assert.equal(h.store.listGates({ stageId: stage.id, status: 'approved' }).length, 0);
    }
  }
});
