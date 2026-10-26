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
import { parseWorkflowTriggers, releaseGateViolation } from '../src/task-center/workflow-triggers.ts';
import { parseTaskCenterConfig } from '../src/task-center/config.ts';
import { AdminTokenStore } from '../src/task-center/auth.ts';
import { BudgetLedger } from '../src/task-center/budget.ts';
import { createTaskCenterServer } from '../src/task-center/http.ts';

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

const project = {
  id: 'demo', name: 'demo', workspaceDir: process.cwd(), maxConcurrency: 1, models: {},
  repository: { owner: 'acme', repo: 'demo', baseBranch: 'main', mergeMethod: 'squash' },
  release: { workflow: 'release.yml', ref: 'main', environment: 'production', inputs: { ref: '{{mergedSha}}' }, verifyTimeoutMs: 600_000, pollIntervalMs: 1_000 },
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
  const workflowSha = path => `blob-${createHash('sha1').update(files[path] ?? '').digest('hex').slice(0, 10)}`;
  return {
    files, dispatches, runs,
    tick(ms) { clock += ms; },
    now: () => clock,
    async listWorkflows() { return Object.keys(files).map(path => ({ path, name: /name:\s*(.+)/.exec(files[path])?.[1] ?? path })); },
    async getWorkflowFile(_repo, path) { return files[path] === undefined ? undefined : { content: files[path], sha: workflowSha(path) }; },
    async dispatchWorkflow(_repo, workflow, ref, inputs) {
      dispatches.push({ workflow, ref, inputs });
      runs.push({ id: 100 + runs.length, url: `https://github.example/actions/runs/${100 + runs.length}`, status: 'queued', conclusion: null, headSha: inputs.ref ?? 'main-head', createdAt: new Date(clock + 2_000).toISOString(), polls: 0 });
    },
    async listDispatchRuns(_repo, _workflow, createdAfter) {
      return runs.filter(run => Date.parse(run.createdAt) >= Date.parse(createdAfter)).map(({ polls, ...run }) => run).reverse();
    },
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
      store.setPullRequest(workItem.id, { ...store.getWorkItem(workItem.id).pullRequest, mergedSha: 'merged-1' });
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
  assert.equal(releaseGateViolation(ok, [{ path: '.github/workflows/ci.yml', name: 'CI', triggers: ['push', 'pull_request'] }]), undefined);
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
  assert.match(stage.attentionReason, /等待发布审批：合并提交 merged-1 → production/);
  const [gate] = h.store.listGates({ status: 'pending' });
  assert.equal(gate.gate, 'release');
  assert.deepEqual(gate.subject, {
    mergedSha: 'merged-1', environment: 'production', workflow: '.github/workflows/release.yml',
    workflowSha: gate.subject.workflowSha, ref: 'main', inputs: { ref: 'merged-1' }, prNumber: 4,
  });
  assert.match(gate.objectVersion, /^merged-1\|production\|blob-[0-9a-f]{10}\|[0-9a-f]{12}$/);
  assert.equal(h.host.dispatches.length, 0, 'nothing is released without approval');
});

test('approving triggers the release workflow once and backfills the run as verified', async t => {
  const h = harness(t);
  t.after(() => h.db.close());
  const item = h.publish();
  await h.scheduler.runUntilIdle();
  h.store.decideGate(h.store.listGates({ status: 'pending' })[0].id, 'approved', 'admin', '可以发布');
  await h.scheduler.runUntilIdle();

  assert.deepEqual(h.host.dispatches, [{ workflow: 'release.yml', ref: 'main', inputs: { ref: 'merged-1' } }]);
  const stage = releaseStage(h.store, item);
  assert.equal(stage.status, 'completed');
  assert.match(stage.result, /已核验：发布到 production 成功（运行 https:\/\/github\.example\/actions\/runs\/100/);
  assert.equal(h.store.getWorkItem(item.id).status, 'completed');
  const [op] = h.store.listOperations(item.id, 'release');
  assert.deepEqual([op.status, op.result.runId, op.result.conclusion, op.result.headSha], ['done', 100, 'success', 'merged-1']);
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
  const original = host.listDispatchRuns;
  host.listDispatchRuns = async () => { throw new Error('模拟：触发后核心崩溃'); };
  await assert.rejects(first.release.run({ workItem: first.store.getWorkItem(item.id), stage: first.store.getStageTask(stage.id), project, signal: new AbortController().signal }));
  host.listDispatchRuns = original;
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
  const server = createTaskCenterServer({ store: g.store, tokens, projects: [project], ledger: new BudgetLedger(g.db, { projects: [project], budget: {} }) });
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
  assert.match(releaseStage(h.store, item).attentionReason, /发布工作流 \.github\/workflows\/release\.yml 在 main 上不存在/);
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
