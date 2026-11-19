import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDatabase } from '../src/task-center/db.ts';
import { TaskStore } from '../src/task-center/store.ts';
import { TaskScheduler } from '../src/task-center/scheduler.ts';
import { AgentRegistry } from '../src/task-center/agents.ts';
import { RoutingExecutor, createMockExecutor } from '../src/task-center/executor.ts';
import { ReleaseGateExecutor, resolveInputs } from '../src/task-center/release-gate.ts';
import { inspectReleaseWorkflows, parseWorkflowTriggers, releaseGateViolation } from '../src/task-center/workflow-triggers.ts';
import { parseTaskCenterConfig } from '../src/task-center/config.ts';
import { AdminTokenStore } from '../src/task-center/auth.ts';
import { UsageLedger } from '../src/task-center/usage-ledger.ts';
import { createTaskCenterServer } from '../src/task-center/http.ts';
import { CodeHostError, DispatchNotSentError } from '../src/task-center/code-host.ts';
import { WorkItemDetailSchema } from '../src/task-center/api-contract.ts';

const DISPATCH_ONLY = `name: Release
on:
  workflow_dispatch:
    inputs:
      ref:
        required: true
jobs:
  release:
    runs-on: ubuntu-latest
`;
const CI = 'name: CI\non:\n  push:\n    branches: [main]\n  pull_request:\njobs: {}\n';

const merged = 'a'.repeat(40);
const pinned = `agent-os-release/${merged}`;
const blob = content => createHash('sha1').update(`blob ${Buffer.byteLength(content)}\0${content}`).digest('hex');

const project = {
  id: 'demo', name: 'demo', workspaceDir: process.cwd(), maxConcurrency: 1, models: {},
  repository: { owner: 'acme', repo: 'demo', baseBranch: 'main', mergeMethod: 'squash' },
  release: { workflow: 'release.yml', ref: 'main', environment: 'production', inputs: { ref: '{{mergedSha}}' }, reviewedCi: { 'ci.yml': blob(CI) }, verifyTimeoutMs: 600_000, pollIntervalMs: 1_000 },
};
const agents = new AgentRegistry([
  { id: 'worker', role: '程序员', capabilities: ['develop', 'test'], engine: 'claude-code', provider: 'anthropic', model: 'm', skills: [], projects: ['demo'], maxConcurrency: 1 },
], [project]);

/**
 * 假代码平台：仓库里有若干工作流文件；手动触发会产生一次运行，运行在被查询 N 次后结束。
 * 记录每次触发，用来断言「不会重复发布」。
 */
function fakeHost({ files = { '.github/workflows/release.yml': DISPATCH_ONLY, '.github/workflows/ci.yml': CI }, conclusion = 'success', pollsToFinish = 2 } = {}) {
  const dispatches = [];
  const runs = [];
  let clock = Date.parse('2026-10-23T08:00:00Z');
  /** 与 GitHub 一样，文件内容变了 blob sha 就变 */
  const workflowSha = path => blob(files[path] ?? '');
  return {
    files, dispatches, runs, main: merged, pins: new Map(),
    async branchHead() { return this.main; },
    async pinRelease(_repo, sha) { this.pins.set(`agent-os-release/${sha}`, sha); return `agent-os-release/${sha}`; },
    tick(ms) { clock += ms; },
    now: () => clock,
    async listWorkflows() { return Object.keys(files).map(path => ({ path, name: /name:\s*(.+)/.exec(files[path])?.[1] ?? path })); },
    async getWorkflowFile(_repo, path) { return files[path] === undefined ? undefined : { content: files[path], sha: workflowSha(path) }; },
    async dispatchWorkflow(_repo, workflow, ref, inputs) {
      dispatches.push({ workflow, ref, inputs });
      runs.push({ id: 100 + runs.length, attempt: 1, url: `https://github.example/actions/runs/${100 + runs.length}`, status: 'queued', conclusion: null, event: 'workflow_dispatch', path: `.github/workflows/${workflow}`, headBranch: ref, headSha: this.pins.get(ref) ?? this.main, createdAt: new Date(clock + 2_000).toISOString(), polls: 0 });
      return { runId: runs.at(-1).id };
    },
    async listDispatchRuns(_repo, _workflow, createdAfter) {
      return runs.filter(run => Date.parse(run.createdAt) >= Date.parse(createdAfter)).map(({ polls, ...run }) => run).reverse();
    },
    async deploymentReceipt(_repo, run, environment) { return environment === 'production' && run.conclusion === 'success' ? 47 : undefined; },
    async getWorkflowRun(_repo, id) {
      const run = runs.find(r => r.id === id);
      run.polls++;
      if (run.polls >= pollsToFinish) Object.assign(run, { status: 'completed', conclusion });
      else run.status = 'in_progress';
      const { polls, ...rest } = run;
      return rest;
    },
  };
}

/**
 * 测试环境：工作项直接停在发布阶段之前（研发 / 交付 / CI / 测试 / 合并都用替身通过，合并替身写入 mergedSha）。
 */
function harness(t, { host = fakeHost(), dbPath, projectOverride } = {}) {
  const dir = dbPath ? undefined : mkdtempSync(join(tmpdir(), 'release-gate-'));
  if (dir) t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = dbPath ?? join(dir, 'tc.db');
  const { db } = openDatabase(file);
  const store = new TaskStore(db);
  const proj = { ...project, ...projectOverride };
  const pass = { run: async () => ({ output: '通过\nTEST_RESULT: PASS' }), inspectInterrupted: async () => ({ kind: 'restart' }) };
  const deliver = {
    async run({ workItem }) {
      store.setPullRequest(workItem.id, { number: 4, url: 'https://github.example/acme/demo/pull/4', branch: `agent-os/${workItem.id}`, headSha: 'head-1' });
      return { output: '推送 head-1' };
    },
    inspectInterrupted: async () => ({ kind: 'restart' }),
  };
  const merge = {
    async run({ workItem }) {
      store.setPullRequest(workItem.id, { ...store.getWorkItem(workItem.id).pullRequest, mergedSha: merged });
      return { output: 'PR #4 已合并' };
    },
    inspectInterrupted: async () => ({ kind: 'restart' }),
  };
  const release = new ReleaseGateExecutor({ store, codeHost: host, sleep: async ms => host.tick(ms), now: host.now });
  const scheduler = new TaskScheduler(store, new RoutingExecutor({ direct: createMockExecutor(1), cli: pass, core: { deliver, ci: pass, merge, release } }), [proj], {
    agents, owner: 'core', leaseMs: 90_000, pollIntervalMs: 10,
  });
  const publish = () => store.createWorkItem({ projectId: 'demo', template: 'development', title: '新增 /version', goal: '新增 GET /version' });
  return { db, file, store, host, scheduler, release, publish, project: proj };
}

const releaseStage = (store, item) => store.listStageTasks(item.id).find(s => s.stageKey === 'release');

test('trigger parser understands scalar, list, block and flow forms', () => {
  assert.deepEqual(parseWorkflowTriggers('on: push\n'), ['push']);
  assert.deepEqual(parseWorkflowTriggers('on: [push, "workflow_dispatch"]\n'), ['push', 'workflow_dispatch']);
  assert.deepEqual(parseWorkflowTriggers(DISPATCH_ONLY), ['workflow_dispatch']);
  assert.deepEqual(parseWorkflowTriggers(CI), ['push', 'pull_request']);
  assert.deepEqual(parseWorkflowTriggers('"on": { push: { branches: [main] }, workflow_dispatch: {} }\n'), ['push', 'workflow_dispatch']);
  assert.deepEqual(parseWorkflowTriggers('name: x\njobs: {}\n'), []);
});

test('release gate check: only a dispatch-only release workflow and no auto-deploy workflow is accepted', () => {
  const ok = { path: '.github/workflows/release.yml', triggers: ['workflow_dispatch'] };
  assert.equal(releaseGateViolation(ok, [{ path: '.github/workflows/ci.yml', name: 'CI', triggers: ['push', 'pull_request'], reviewed: true }]), undefined);
  assert.match(releaseGateViolation({ ...ok, triggers: ['push', 'workflow_dispatch'] }, []), /还会被 push 自动触发，合并后会直接发布/);
  assert.match(releaseGateViolation({ ...ok, triggers: ['push'] }, []), /不支持手动触发/);
  assert.match(releaseGateViolation({ ...ok, triggers: [] }, []), /无法确认发布工作流/);
  assert.match(
    releaseGateViolation(ok, [{ path: '.github/workflows/deploy.yml', name: 'Deploy to prod', triggers: ['push'] }]),
    /工作流「Deploy to prod」.*会在 push 时自动运行.*没有审批闸门/,
  );
  assert.deepEqual(resolveInputs({ ref: '{{mergedSha}}', env: 'prod' }, 'abc'), { ref: 'abc', env: 'prod' });
});

test('after merging the task waits for a release approval bound to the merged commit, environment and pipeline', async t => {
  const h = harness(t);
  t.after(() => h.db.close());
  const item = h.publish();
  await h.scheduler.runUntilIdle();

  const stage = releaseStage(h.store, item);
  assert.equal(stage.status, 'needs_attention');
  assert.match(stage.attentionReason, /等待发布审批：合并提交 aaaaaaaa → production/);
  const [gate] = h.store.listGates({ status: 'pending' });
  assert.equal(gate.gate, 'release');
  assert.deepEqual(gate.subject, {
    mergedSha: merged, environment: 'production', workflow: '.github/workflows/release.yml',
    workflowSha: gate.subject.workflowSha, ref: 'main', repo: { owner: 'acme', repo: 'demo' }, dispatchRef: pinned, inputs: { ref: merged }, prNumber: 4,
  });
  assert.match(gate.objectVersion, /^v2:[0-9a-f]{64}$/);
  assert.equal(h.host.dispatches.length, 0, 'nothing is released without approval');
});

test('approving triggers the release workflow once and backfills the run as verified', async t => {
  const h = harness(t);
  t.after(() => h.db.close());
  const item = h.publish();
  await h.scheduler.runUntilIdle();
  h.store.decideGate(h.store.listGates({ status: 'pending' })[0].id, 'approved', 'admin', '可以发布');
  await h.scheduler.runUntilIdle();

  assert.deepEqual(h.host.dispatches, [{ workflow: 'release.yml', ref: pinned, inputs: { ref: merged } }]);
  const stage = releaseStage(h.store, item);
  assert.equal(stage.status, 'completed');
  assert.match(stage.result, /已核验：发布到 production 成功（运行 https:\/\/github\.example\/actions\/runs\/100/);
  assert.equal(h.store.getWorkItem(item.id).status, 'completed');
  const [op] = h.store.listOperations(item.id, 'release');
  assert.deepEqual([op.status, op.result.runId, op.result.conclusion, op.result.headSha], ['done', 100, 'success', merged]);
});

test('restarting after the release was triggered never triggers it again', async t => {
  // 第一个核心：批准后触发了发布，但在找到运行 / 核验之前就崩溃了
  const host = fakeHost({ pollsToFinish: 3 });
  const first = harness(t, { host });
  const item = first.publish();
  await first.scheduler.runUntilIdle();
  const gate = first.store.listGates({ status: 'pending' })[0];
  first.store.decideGate(gate.id, 'approved', 'admin');
  const stage = releaseStage(first.store, item);
  first.store.claimStage(stage.id, 'core-1', 90_000, 'core-release');
  const original = host.getWorkflowRun;
  host.getWorkflowRun = async () => { throw new Error('模拟：回执已经落盘，核验中断'); };
  const stopped = await first.release.run({ workItem: first.store.getWorkItem(item.id), stage: first.store.getStageTask(stage.id), project, signal: new AbortController().signal });
  assert.match(stopped.needsAttention, /无法核验运行 100/);
  host.getWorkflowRun = original;
  assert.equal(host.dispatches.length, 1);
  assert.equal(first.store.listOperations(item.id, 'release')[0].status, 'pending');
  first.db.close();

  // 第二个核心：重启后接手这个认领，只核验那次运行，不再触发
  const second = harness(t, { host, dbPath: first.file });
  t.after(() => second.db.close());
  await second.scheduler.runUntilIdle();
  assert.equal(host.dispatches.length, 1, 'still exactly one release');
  assert.equal(releaseStage(second.store, item).status, 'completed');
  assert.match(releaseStage(second.store, item).result, /已核验/);

  // 再重跑一次（重复事件）：已核验的发布也不会再触发
  const rerun = await second.release.run({ workItem: second.store.getWorkItem(item.id), stage: releaseStage(second.store, item), project, signal: new AbortController().signal });
  assert.match(rerun.output, /已核验/);
  assert.equal(host.dispatches.length, 1);
});

test('a repository that releases automatically on merge is refused with the reason', async t => {
  const auto = fakeHost({ files: {
    '.github/workflows/release.yml': DISPATCH_ONLY,
    '.github/workflows/deploy.yml': 'name: Deploy production\non:\n  push:\n    branches: [main]\njobs: {}\n',
  } });
  const h = harness(t, { host: auto });
  t.after(() => h.db.close());
  const item = h.publish();
  await h.scheduler.runUntilIdle();
  const stage = releaseStage(h.store, item);
  assert.equal(stage.status, 'needs_attention');
  assert.match(stage.attentionReason, /发布配置被拒绝：工作流「Deploy production」（\.github\/workflows\/deploy\.yml）会在 push 时自动运行/);
  assert.deepEqual(h.store.listGates({ workItemId: item.id }), [], 'no approval is even offered');

  const pushRelease = harness(t, { host: fakeHost({ files: { '.github/workflows/release.yml': 'name: Release\non: [push, workflow_dispatch]\njobs: {}\n' } }) });
  t.after(() => pushRelease.db.close());
  const other = pushRelease.publish();
  await pushRelease.scheduler.runUntilIdle();
  assert.match(releaseStage(pushRelease.store, other).attentionReason, /还会被 push 自动触发/);
});

test('changing the pipeline after approval voids the approval; a failed run needs a human', async t => {
  const h = harness(t);
  t.after(() => h.db.close());
  const item = h.publish();
  await h.scheduler.runUntilIdle();
  h.store.decideGate(h.store.listGates({ status: 'pending' })[0].id, 'approved', 'admin');
  // 批准之后有人改了发布工作流：流水线配置变了，旧批准作废
  h.host.files['.github/workflows/release.yml'] = DISPATCH_ONLY.replace('runs-on: ubuntu-latest', 'runs-on: ubuntu-24.04');
  await h.scheduler.runUntilIdle();
  assert.equal(h.host.dispatches.length, 0);
  assert.deepEqual(h.store.listGates({ workItemId: item.id }).map(g => g.status), ['superseded', 'pending']);

  const failing = harness(t, { host: fakeHost({ conclusion: 'failure' }) });
  t.after(() => failing.db.close());
  const other = failing.publish();
  await failing.scheduler.runUntilIdle();
  failing.store.decideGate(failing.store.listGates({ status: 'pending' })[0].id, 'approved', 'admin');
  await failing.scheduler.runUntilIdle();
  assert.match(releaseStage(failing.store, other).attentionReason, /发布运行结束但未成功（failure）/);
  assert.equal(failing.host.dispatches.length, 1);
  // 批准已经用掉：作废后阶段停在待人处理，不会反复核验，更不会再次触发
  assert.equal(failing.store.listGates({ workItemId: other.id })[0].status, 'superseded');
  await failing.scheduler.runUntilIdle();
  assert.equal(failing.host.dispatches.length, 1);
  assert.equal(releaseStage(failing.store, other).status, 'needs_attention');
});

test('without a release pipeline the task ends after merging; release gates do not accept request-changes', async t => {
  const h = harness(t, { projectOverride: { release: undefined } });
  t.after(() => h.db.close());
  const item = h.publish();
  await h.scheduler.runUntilIdle();
  assert.equal(releaseStage(h.store, item).result, '项目未配置发布流水线，合并后结束');
  assert.equal(h.store.getWorkItem(item.id).status, 'completed');

  const g = harness(t);
  t.after(() => g.db.close());
  g.publish();
  await g.scheduler.runUntilIdle();
  const tokens = new AdminTokenStore(g.db);
  const admin = tokens.issue();
  const server = createTaskCenterServer({ store: g.store, tokens, projects: [project], ledger: new UsageLedger(g.db) });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const gate = g.store.listGates({ status: 'pending' })[0];
  const res = await fetch(`http://127.0.0.1:${server.address().port}/api/v1/gates/${gate.id}/request-changes`, { method: 'POST', headers: { authorization: `Bearer ${admin}` } });
  assert.equal(res.status, 400);
  assert.match((await res.json()).error, /发布门禁不支持「要求修改」/);
});

test('config validates the release workflow name and fills defaults', () => {
  const config = parseTaskCenterConfig({ projects: [{ id: 'p', name: 'p', workspaceDir: '.', release: { workflow: 'release.yml' } }] }, '/');
  assert.deepEqual(config.projects[0].release, { workflow: 'release.yml', ref: 'main', environment: 'production', inputs: {}, verifyTimeoutMs: 3_600_000, pollIntervalMs: 15_000 });
  assert.throws(() => parseTaskCenterConfig({ projects: [{ id: 'p', name: 'p', workspaceDir: '.', release: { workflow: '../evil.yml' } }] }, '/'), /发布工作流应为/);
});

test('a pre-trigger problem after approval voids the approval instead of looping', async t => {
  const h = harness(t);
  t.after(() => h.db.close());
  const item = h.publish();
  await h.scheduler.runUntilIdle();
  h.store.decideGate(h.store.listGates({ status: 'pending' })[0].id, 'approved', 'admin');
  delete h.host.files['.github/workflows/release.yml'];
  await h.scheduler.runUntilIdle();
  assert.match(releaseStage(h.store, item).attentionReason, /发布工作流 \.github\/workflows\/release\.yml 在 a+ 上不存在/);
  assert.equal(h.store.listGates({ workItemId: item.id })[0].status, 'superseded');
  assert.equal(h.host.dispatches.length, 0);
});

test('manual retry rechecks an already-dispatched release without dispatching again', async t => {
  const h = harness(t, { host: fakeHost({ conclusion: 'failure' }) });
  t.after(() => h.db.close());
  const item = h.publish();
  await h.scheduler.runUntilIdle();
  h.store.decideGate(h.store.listGates({ status: 'pending' })[0].id, 'approved', 'admin');
  await h.scheduler.runUntilIdle();
  const stage = releaseStage(h.store, item);
  assert.equal(stage.status, 'needs_attention');
  assert.equal(h.host.dispatches.length, 1);
  const oldOperations = h.store.listOperations(item.id, 'release').map(op => op.key);
  await h.scheduler.controlWorkItem(item.id, 'retry', { stageId: stage.id, attempt: stage.attempts }, 'admin');
  await h.scheduler.runUntilIdle();
  assert.equal(h.host.dispatches.length, 1, 'recovery must not duplicate the release');
  assert.deepEqual(h.store.listOperations(item.id, 'release').map(op => op.key), oldOperations);
  assert.equal(releaseStage(h.store, item).status, 'needs_attention');
  assert.equal(releaseStage(h.store, item).attempts, stage.attempts + 1);
});

async function approveRelease(h) {
  const item = h.publish();
  await h.scheduler.runUntilIdle();
  const gate = h.store.listGates({ workItemId: item.id, status: 'pending' })[0];
  h.store.decideGate(gate.id, 'approved', 'admin');
  return item;
}

test('main advances to B: stop before pinning, or dispatch the pinned A if main moves inside dispatch', async t => {
  for (const race of [false, true]) {
    const host = fakeHost();
    const release = { ...project.release, inputs: {} };
    const h = harness(t, { host, projectOverride: { release } });
    t.after(() => h.db.close());
    const item = await approveRelease(h);
    const b = 'b'.repeat(40);
    if (!race) host.main = b;
    else {
      const dispatch = host.dispatchWorkflow.bind(host);
      host.dispatchWorkflow = (...args) => { host.main = b; return dispatch(...args); };
    }
    await h.scheduler.runUntilIdle();
    if (race) {
      assert.deepEqual(host.dispatches, [{ workflow: 'release.yml', ref: pinned, inputs: {} }]);
      assert.equal(host.runs[0].headSha, merged);
      assert.equal(releaseStage(h.store, item).status, 'completed');
    } else {
      assert.equal(host.dispatches.length, 0);
      assert.match(releaseStage(h.store, item).attentionReason, /发布来源 main 当前指向 bbbbbbbb，不再是本任务的合并提交 aaaaaaaa.*回退之后合入的改动.*请停止此任务/);
    }
  }
});

test('a successful neighboring run 41 cannot stand in for dispatched run 42', async t => {
  const host = fakeHost({ conclusion: 'failure', pollsToFinish: 1 });
  const h = harness(t, { host });
  t.after(() => h.db.close());
  const item = await approveRelease(h);
  const dispatch = host.dispatchWorkflow.bind(host);
  const reads = [];
  host.dispatchWorkflow = async (...args) => {
    assert.equal(h.store.listOperations(item.id, 'release')[0].status, 'pending');
    await dispatch(...args);
    Object.assign(host.runs[0], { id: 42, url: 'https://github.example/actions/runs/42' });
    host.runs.unshift({ ...host.runs[0], id: 41, status: 'completed', conclusion: 'success', createdAt: new Date(host.now()-5000).toISOString() });
    return { runId: 42 };
  };
  const get = host.getWorkflowRun.bind(host);
  host.getWorkflowRun = (...args) => { reads.push(args[1]); return get(...args); };
  await h.scheduler.runUntilIdle();
  assert.deepEqual(reads, [42]);
  assert.match(releaseStage(h.store, item).attentionReason, /failure.*42/);
  assert.equal(h.store.listOperations(item.id, 'release')[0].result.runId, 42);
});

test('lost receipt and legacy heuristic IDs survive restart as pending human verification', async t => {
  for (const legacy of [false, true]) {
    const host = fakeHost();
    const first = harness(t, { host });
    const item = await approveRelease(first);
    if (legacy) {
      first.store.recordOperation({ key: 'old', workItemId: item.id, kind: 'release', status: 'pending', result: { runId: 41, dispatchedAt: new Date().toISOString() } });
    } else {
      const dispatch = host.dispatchWorkflow.bind(host);
      host.dispatchWorkflow = async (...args) => { await dispatch(...args); throw new Error('回执连接中断'); };
    }
    await first.scheduler.runUntilIdle();
    first.db.close();
    const next = harness(t, { host, dbPath: first.file });
    t.after(() => next.db.close());
    let reads = 0;
    host.getWorkflowRun = () => { reads++; throw new Error('不应猜测'); };
    const stage = releaseStage(next.store, item);
    await next.scheduler.controlWorkItem(item.id, 'retry', { stageId: stage.id, attempt: stage.attempts }, 'admin');
    await next.scheduler.runUntilIdle();
    assert.equal(host.dispatches.length, legacy ? 0 : 1);
    assert.equal(reads, 0);
    assert.match(releaseStage(next.store, item).attentionReason, legacy ? /旧发布记录/ : /缺少可核验的派发回执/);
    assert.equal(next.store.listOperations(item.id, 'release')[0].status, 'pending');
  }
});

test('run receipt with mismatched commit or workflow stays pending', async t => {
  for (const mismatch of [{ headSha: 'b'.repeat(40) }, { path: '.github/workflows/ci.yml' }, { id: 41 }]) {
    const host = fakeHost({ pollsToFinish: 1 });
    const h = harness(t, { host });
    t.after(() => h.db.close());
    const item = await approveRelease(h);
    const get = host.getWorkflowRun.bind(host);
    host.getWorkflowRun = async (...args) => ({ ...await get(...args), ...mismatch });
    await h.scheduler.runUntilIdle();
    assert.match(releaseStage(h.store, item).attentionReason, /与审批不符/);
    assert.equal(h.store.listOperations(item.id, 'release')[0].status, 'pending');
  }
});

test('a completed workflow stays pending until that run deploys to the approved environment', async t => {
  const host = fakeHost({ pollsToFinish: 1 });
  host.deploymentReceipt = async () => undefined;
  const h = harness(t, { host });
  t.after(() => h.db.close());
  const item = await approveRelease(h);
  await h.scheduler.runUntilIdle();
  const stage = releaseStage(h.store, item);
  const [op] = h.store.listOperations(item.id, 'release');
  assert.equal(op.status, 'pending');
  assert.equal(op.result.conclusion, 'success');
  assert.equal(op.result.verifiedAt, undefined);
  assert.match(stage.attentionReason, /等待 production.*部署回执/);
  host.deploymentReceipt = async () => 47;
  await h.scheduler.controlWorkItem(item.id, 'retry', { stageId: stage.id, attempt: stage.attempts }, 'admin');
  await h.scheduler.runUntilIdle();
  assert.equal(releaseStage(h.store, item).status, 'completed');
  assert.equal(host.dispatches.length, 1);
});

test('an explicit dispatch rejection can be corrected, but needs a new approval', async t => {
  const host = fakeHost();
  const dispatch = host.dispatchWorkflow.bind(host);
  host.dispatchWorkflow = async () => { throw new CodeHostError(422, '配置输入无效'); };
  const h = harness(t, { host });
  t.after(() => h.db.close());
  const item = await approveRelease(h);
  await h.scheduler.runUntilIdle();
  const stage = releaseStage(h.store, item);
  assert.match(stage.attentionReason, /平台拒绝派发（422）/);
  assert.equal(h.store.listOperations(item.id, 'release')[0].result.dispatchRejected, 422);

  host.dispatchWorkflow = dispatch;
  await h.scheduler.controlWorkItem(item.id, 'retry', { stageId: stage.id, attempt: stage.attempts }, 'admin');
  await h.scheduler.runUntilIdle();
  assert.equal(host.dispatches.length, 0);
  const [approval] = h.store.listGates({ workItemId: item.id, status: 'pending' });
  h.store.decideGate(approval.id, 'approved', 'admin');
  await h.scheduler.runUntilIdle();
  assert.equal(host.dispatches.length, 1);
  assert.equal(releaseStage(h.store, item).status, 'completed');
});

test('an administrator can attach the verified original run after losing the reply, without dispatching again', async t => {
  const host = fakeHost({ pollsToFinish: 1 });
  const dispatch = host.dispatchWorkflow.bind(host);
  host.dispatchWorkflow = async (...args) => { await dispatch(...args); throw new Error('连接中断'); };
  const h = harness(t, { host });
  t.after(() => h.db.close());
  const item = await approveRelease(h);
  await h.scheduler.runUntilIdle();
  const tokens = new AdminTokenStore(h.db), token = tokens.issue();
  const server = createTaskCenterServer({ store: h.store, tokens, projects: [project], ledger: new UsageLedger(h.db), controls: h.scheduler, releaseRecovery: h.release });
  t.after(() => { server.closeAllConnections(); server.close(); });
  await new Promise((resolve, reject) => server.on('error', reject).listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${server.address().port}/api/v1/work-items/${item.id}`;
  const headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };
  const detail = WorkItemDetailSchema.parse(await (await fetch(url, { headers })).json());
  const { stageId, attempt, operationKey, environment } = detail.missingReleaseReceipt;
  assert.equal(environment, 'production');
  const body = { stageId, attempt, operationKey, runId: 100, note: '已在 Actions 核对原运行' };
  const attach = (input = body, auth = headers) => fetch(`${url}/release-receipt`, { method: 'POST', headers: auth, body: JSON.stringify(input) });
  assert.equal((await attach(body, { 'content-type': 'application/json' })).status, 401);
  assert.equal((await attach({ ...body, attempt: attempt + 1 })).status, 409);
  const wrongKey = await attach({ ...body, operationKey: `${operationKey}:other` });
  assert.equal(wrongKey.status, 409);
  assert.match((await wrongKey.json()).error, /发布意图与当前受阻阶段不符/);
  // 运行的工作流或分支与意图不符：不能关联
  for (const mismatch of [{ path: '.github/workflows/ci.yml' }, { headBranch: 'main' }]) {
    const original = { ...host.runs[0] };
    Object.assign(host.runs[0], mismatch);
    const res = await attach();
    assert.equal(res.status, 409);
    assert.match((await res.json()).error, /归属、工作流、版本或创建时间与发布意图不符/);
    Object.assign(host.runs[0], original);
  }
  // 早于派发时间超过允许的时钟偏差（60 秒）：不能关联；稍早于派发（两边时钟有偏差）可以
  host.runs[0].createdAt = '2026-10-23T07:58:59Z';
  assert.equal((await attach()).status, 409);
  host.runs[0].createdAt = '2026-10-23T07:59:30Z';
  const receipt = host.deploymentReceipt;
  host.deploymentReceipt = async () => undefined;
  assert.equal((await attach()).status, 409);
  host.deploymentReceipt = receipt;
  const attached = await attach();
  assert.equal(attached.status, 200, await attached.clone().text());
  assert.equal((await attached.json()).missingReleaseReceipt, undefined);
  assert.equal((await attach()).status, 200, 'lost reply can be retried safely');
  assert.equal((await attach({ ...body, runId: 101 })).status, 409, 'cannot replace the original run');
  const op = h.store.getOperation(operationKey);
  assert.equal(op.status, 'pending');
  assert.deepEqual([op.result.runId, op.result.receiptAttached.actor, op.result.receiptAttached.note], [100, 'admin', body.note]);
  await h.scheduler.controlWorkItem(item.id, 'retry', { stageId, attempt }, 'admin');
  await h.scheduler.runUntilIdle();
  assert.equal(host.dispatches.length, 1);
  assert.equal(releaseStage(h.store, item).status, 'completed');
  assert.equal(h.store.getOperation(operationKey).result.deploymentId, 47);
});

test('only a dispatch-approved SHA can be forwarded to checkout in a reusable release job', async () => {
  const dir = '.github/workflows/';
  const target = dir + 'release.yml';
  const call = dir + 'deploy.yml';
  const workflow = (ref) => JSON.stringify({ on: 'workflow_dispatch', jobs: { release: { uses: `./${call}`, with: { revision: ref } } } });
  const host = fakeHost({ files: {
    [target]: workflow('${{ github.event.inputs.ref }}'),
    [call]: JSON.stringify({ on: 'workflow_call', jobs: { deploy: { steps: [{ uses: 'actions/checkout@v4', with: { ref: '${{ inputs.revision }}' } }] } } }),
  } });
  const check = () => inspectReleaseWorkflows(host, {}, merged, project.release);
  assert.equal((await check()).path, target);
  host.files[target] = workflow('main');
  await assert.rejects(check(), /checkout.ref/);
  host.files[target] = workflow('${{ github.sha }}');
  host.files[dir + 'ci.yml'] = JSON.stringify({ on: 'push', jobs: { ci: { uses: `./${call}` } } });
  const ci = { ...project.release, reviewedCi: { 'ci.yml': blob(host.files[dir + 'ci.yml']) } };
  await assert.rejects(inspectReleaseWorkflows(host, {}, merged, ci), /deploy.yml.*workflow_call/);
});

test('a dispatch that was certainly never sent is recorded like a rejection and needs a new approval', async t => {
  const host = fakeHost({ pollsToFinish: 1 });
  const dispatch = host.dispatchWorkflow.bind(host);
  host.dispatchWorkflow = async () => { throw new DispatchNotSentError('没取到 GitHub App 安装令牌，派发请求没有发出：网络不可用'); };
  const h = harness(t, { host });
  t.after(() => h.db.close());
  const item = await approveRelease(h);
  await h.scheduler.runUntilIdle();
  const stage = releaseStage(h.store, item);
  assert.match(stage.attentionReason, /派发请求没有发出.*重新审批/);
  const [op] = h.store.listOperations(item.id, 'release');
  assert.deepEqual([op.status, op.result.dispatchRejected], ['done', 'not_sent']);
  assert.equal(h.store.listGates({ workItemId: item.id })[0].status, 'superseded');

  host.dispatchWorkflow = dispatch;
  await h.scheduler.controlWorkItem(item.id, 'retry', { stageId: stage.id, attempt: stage.attempts }, 'admin');
  await h.scheduler.runUntilIdle();
  assert.equal(host.dispatches.length, 0, 'the old approval is never reused');
  h.store.decideGate(h.store.listGates({ workItemId: item.id, status: 'pending' })[0].id, 'approved', 'admin');
  await h.scheduler.runUntilIdle();
  assert.equal(host.dispatches.length, 1);
  assert.equal(releaseStage(h.store, item).status, 'completed');
});

test('an administrator can confirm that an unknown dispatch never ran; retry then needs a new approval', async t => {
  const host = fakeHost({ pollsToFinish: 1 });
  const dispatch = host.dispatchWorkflow.bind(host);
  // 结果未知：请求可能已发出，核心不能自己判断
  host.dispatchWorkflow = async () => { throw new CodeHostError(502, '网关错误'); };
  const h = harness(t, { host });
  t.after(() => h.db.close());
  const item = await approveRelease(h);
  await h.scheduler.runUntilIdle();
  assert.match(releaseStage(h.store, item).attentionReason, /未取得派发回执/);
  const tokens = new AdminTokenStore(h.db), token = tokens.issue();
  const server = createTaskCenterServer({ store: h.store, tokens, projects: [project], ledger: new UsageLedger(h.db), controls: h.scheduler, releaseRecovery: h.release });
  t.after(() => { server.closeAllConnections(); server.close(); });
  await new Promise((resolve, reject) => server.on('error', reject).listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${server.address().port}/api/v1/work-items/${item.id}`;
  const headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };
  const { stageId, attempt, operationKey } = WorkItemDetailSchema.parse(await (await fetch(url, { headers })).json()).missingReleaseReceipt;
  const body = { stageId, attempt, operationKey, runId: null, note: 'Actions 里这段时间没有 release.yml 的运行' };
  const confirm = (input = body) => fetch(`${url}/release-receipt`, { method: 'POST', headers, body: JSON.stringify(input) });
  assert.equal((await confirm({ ...body, note: '  ' })).status, 400, 'a note is required');
  assert.equal((await confirm({ ...body, operationKey: `${operationKey}:other` })).status, 409);
  assert.equal((await confirm({ ...body, attempt: attempt + 1 })).status, 409);
  const confirmed = await confirm();
  assert.equal(confirmed.status, 200, await confirmed.clone().text());
  assert.equal((await confirmed.json()).missingReleaseReceipt, undefined);
  assert.equal((await confirm()).status, 200, 'lost reply can be retried safely');
  assert.equal((await confirm({ ...body, runId: 100 })).status, 409, 'cannot attach a run after confirming none exists');
  const op = h.store.getOperation(operationKey);
  assert.deepEqual([op.status, op.result.dispatchRejected, op.result.runId], ['done', 'confirmed_not_dispatched', undefined]);
  assert.deepEqual([op.result.dispatchAbsentConfirmed.actor, op.result.dispatchAbsentConfirmed.note, op.result.dispatchAbsentConfirmed.attempt], ['admin', body.note, attempt]);
  assert.match(releaseStage(h.store, item).attentionReason, /没有对应的 Actions 运行.*重新开出发布审批/);
  assert.equal(h.store.listGates({ workItemId: item.id, status: 'approved' }).length, 0);

  host.dispatchWorkflow = dispatch;
  await h.scheduler.controlWorkItem(item.id, 'retry', { stageId, attempt }, 'admin');
  await h.scheduler.runUntilIdle();
  assert.equal(host.dispatches.length, 0, 'retry never re-dispatches under the old approval');
  const [fresh] = h.store.listGates({ workItemId: item.id, status: 'pending' });
  assert.ok(fresh);
  h.store.decideGate(fresh.id, 'approved', 'admin');
  await h.scheduler.runUntilIdle();
  assert.equal(host.dispatches.length, 1);
  assert.equal(releaseStage(h.store, item).status, 'completed');
});

test('reviewed CI may only call reusable workflows from elsewhere when pinned to a full commit SHA', async () => {
  const dir = '.github/workflows/';
  const host = fakeHost({ files: { [dir + 'release.yml']: DISPATCH_ONLY, [dir + 'ci.yml']: CI } });
  const check = () => inspectReleaseWorkflows(host, {}, merged, { ...project.release, reviewedCi: { 'ci.yml': blob(host.files[dir + 'ci.yml']), 'lib.yml': blob(host.files[dir + 'lib.yml'] ?? '') } });
  for (const uses of ['acme/shared/.github/workflows/build.yml@main', 'acme/demo/.github/workflows/deploy.yml@v1', `acme/shared/.github/workflows/build.yml@${'c'.repeat(39)}`]) {
    host.files[dir + 'ci.yml'] = JSON.stringify({ on: 'push', jobs: { build: { uses } } });
    await assert.rejects(check(), new RegExp(`ci\\.yml 调用了外部复用工作流 ${uses.replaceAll('.', '\\.')}.*40 位提交 SHA`));
  }
  host.files[dir + 'ci.yml'] = JSON.stringify({ on: 'push', jobs: { build: { uses: `acme/shared/.github/workflows/build.yml@${'c'.repeat(40)}` } } });
  assert.equal((await check()).path, dir + 'release.yml');
  // 经本地复用工作流间接调用同样要固定
  host.files[dir + 'ci.yml'] = JSON.stringify({ on: 'push', jobs: { build: { uses: `./${dir}lib.yml` } } });
  host.files[dir + 'lib.yml'] = JSON.stringify({ on: 'workflow_call', jobs: { build: { uses: 'acme/shared/.github/workflows/build.yml@main' } } });
  await assert.rejects(check(), /lib\.yml 调用了外部复用工作流/);
  // 自动入口调不到的 workflow_call 工作流不受此限制
  host.files[dir + 'ci.yml'] = CI;
  assert.equal((await check()).path, dir + 'release.yml');
});
