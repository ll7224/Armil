import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDatabase } from '../src/task-center/db.ts';
import { TaskStore } from '../src/task-center/store.ts';
import { TaskScheduler } from '../src/task-center/scheduler.ts';
import { AgentRegistry } from '../src/task-center/agents.ts';
import { RoutingExecutor, applyTestVerdict, createMockExecutor, stagePrompt, verificationChanges } from '../src/task-center/executor.ts';
import { CiCheckExecutor } from '../src/task-center/ci-check.ts';
import { summarizeChecks } from '../src/task-center/code-host.ts';
import { WorkItemDetailSchema } from '../src/task-center/api-contract.ts';

const project = {
  id: 'demo', name: 'demo', workspaceDir: process.cwd(), maxConcurrency: 1, models: {},
  repository: { owner: 'acme', repo: 'demo', baseBranch: 'main' },
  ci: { pollIntervalMs: 1_000, timeoutMs: 60_000, noChecksGraceMs: 5_000 },
};
const agents = new AgentRegistry([
  { id: 'coder', role: '程序员', capabilities: ['develop'], engine: 'claude-code', provider: 'anthropic', model: 'm', skills: [], projects: ['demo'], maxConcurrency: 1 },
  { id: 'tester', role: '测试员', capabilities: ['test'], engine: 'claude-code', provider: 'anthropic', model: 'm', skills: [], projects: ['demo'], maxConcurrency: 1 },
], [project]);

/**
 * 测试环境：
 * - 研发阶段（模拟 Worker）每轮产生一个新提交 sha-<轮次>；
 * - 交付阶段（替身）把该提交登记为草稿 PR 的头提交；
 * - CI 由 ciPlan 决定每个提交的结论；测试阶段由 testPlan 决定每轮的结论行；
 * - 时钟与等待都是虚拟的，轮询不会真的等待。
 */
/** testChanges(n)：第 n 次测试尝试对工作区的改动（Worker 执行器上报的 changes），缺省没有改动 */
function harness(t, { ciPlan = () => 'success', testPlan = () => 'TEST_RESULT: PASS', testChanges = () => undefined, maxRepairRounds = 2 } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'ci-repair-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { db } = openDatabase(join(dir, 'tc.db'));
  t.after(() => db.close());
  const store = new TaskStore(db);
  const log = [];
  let commits = 0;
  let now = 0;
  const prompts = [];

  const cli = {
    async run({ stage, workItem, agent }) {
      prompts.push({ stage: stage.stageKey, prompt: stagePrompt(workItem, stage, agent) });
      if (stage.stageKey === 'develop') {
        commits++;
        log.push(`develop→sha-${commits}`);
        return { output: `研发完成 sha-${commits}` };
      }
      const n = log.filter(entry => entry.startsWith('test')).length + 1;
      const verdict = testPlan(n);
      log.push(`test(${workItem.pullRequest?.headSha ?? '无 PR'}):${verdict}`);
      const changes = testChanges(n);
      return { output: `检验结果\n${verdict}`, ...(changes ? { changes } : {}) };
    },
    inspectInterrupted: async () => ({ kind: 'restart' }),
  };
  const deliver = {
    async run({ workItem }) {
      const headSha = `sha-${commits}`;
      store.setPullRequest(workItem.id, { number: 1, url: 'https://github.example/acme/demo/pull/1', branch: `agent-os/${workItem.id}`, headSha });
      log.push(`deliver(${headSha})`);
      return { output: `推送 ${headSha}` };
    },
    inspectInterrupted: async () => ({ kind: 'restart' }),
  };
  const ciCalls = [];
  const codeHost = {
    async ciStatus(_repo, sha) {
      ciCalls.push(sha);
      const plan = ciPlan(sha, ciCalls.filter(s => s === sha).length);
      if (plan === 'pending') return { state: 'pending', checks: [{ name: 'test', conclusion: 'pending' }] };
      if (plan === 'none') return { state: 'none', checks: [] };
      const conclusion = plan === 'failure' ? 'failure' : 'success';
      return summarizeChecks([
        { name: 'test', conclusion, url: `https://ci.example/${sha}` },
        { name: 'deploy-preview', conclusion: 'success', url: `https://preview.example/${sha}` },
      ]);
    },
  };
  const ci = new CiCheckExecutor({
    store, codeHost,
    sleep: async ms => { now += ms; },
    now: () => now,
  });
  /** 这组测试只关心 CI 与修复回环；合并门禁用一个直接通过的替身 */
  const passingMerge = { run: async () => ({ output: '已合并（测试替身）' }), inspectInterrupted: async () => ({ kind: 'restart' }) };
  const scheduler = new TaskScheduler(store, new RoutingExecutor({ direct: createMockExecutor(1), cli, core: { deliver, ci, merge: passingMerge, release: passingMerge } }), [project], {
    agents, owner: 'core', leaseMs: 90_000, pollIntervalMs: 10, maxRepairRounds,
  });
  const publish = () => store.createWorkItem({ projectId: 'demo', template: 'development', title: '修复登录', goal: '登录按钮可用' });
  return { store, scheduler, log, ciCalls, prompts, publish, codeHost };
}

const stage = (store, item, key) => store.listStageTasks(item.id).find(s => s.stageKey === key);

test('summarizeChecks: pending until every check finishes; skipped/neutral pass; a preview check exposes its URL', () => {
  assert.equal(summarizeChecks([]).state, 'none');
  assert.equal(summarizeChecks([{ name: 'a', conclusion: 'success' }, { name: 'b', conclusion: 'pending' }]).state, 'pending');
  assert.equal(summarizeChecks([{ name: 'a', conclusion: 'success' }, { name: 'b', conclusion: 'skipped' }, { name: 'c', conclusion: 'neutral' }]).state, 'success');
  assert.equal(summarizeChecks([{ name: 'a', conclusion: 'success' }, { name: 'b', conclusion: 'timed_out' }]).state, 'failure');
  assert.equal(summarizeChecks([{ name: 'Deploy Preview', conclusion: 'success', url: 'https://p' }]).previewUrl, 'https://p');
});

test('test verdicts: the last TEST_RESULT line decides; a missing verdict is never treated as a pass', () => {
  assert.equal(applyTestVerdict({ output: 'ok\nTEST_RESULT: PASS' }).rework, undefined);
  assert.equal(applyTestVerdict({ output: 'TEST_RESULT: PASS\n...\nTEST_RESULT: FAIL: 登录仍报 500' }).rework.reason, '测试未通过：登录仍报 500');
  assert.equal(applyTestVerdict({ output: 'TEST_RESULT：FAIL' }).rework, undefined, 'full-width colon after the key is not the format');
  assert.match(applyTestVerdict({ output: '看起来没问题' }).needsAttention, /没有给出 TEST_RESULT/);
});

test('CI results are backfilled to the ci stage, and the test agent checks the exact pushed commit and preview', async t => {
  const h = harness(t, { ciPlan: (_sha, n) => (n < 3 ? 'pending' : 'success') });
  const item = h.publish();
  await h.scheduler.runUntilIdle();

  assert.deepEqual(h.store.listStageTasks(item.id).map(s => `${s.stageKey}:${s.status}`), ['develop:completed', 'deliver:completed', 'ci:completed', 'test:completed', 'merge:completed', 'release:completed']);
  assert.equal(stage(h.store, item, 'ci').agentId, 'core-ci');
  assert.equal(stage(h.store, item, 'ci').result, 'CI 全部通过（提交 sha-1，2 项检查）；预览：https://preview.example/sha-1');
  assert.deepEqual(h.ciCalls, ['sha-1', 'sha-1', 'sha-1'], 'polled until the checks finished');
  const recorded = h.store.getCiResult(item.id, 'sha-1');
  assert.equal(recorded.state, 'success');
  assert.equal(h.store.getWorkItem(item.id).pullRequest.previewUrl, 'https://preview.example/sha-1');

  const testPrompt = h.prompts.find(p => p.stage === 'test').prompt;
  assert.match(testPrompt, /待检验的提交：sha-1/);
  assert.match(testPrompt, /预览环境：https:\/\/preview\.example\/sha-1/);
  assert.match(testPrompt, /TEST_RESULT: PASS，或 TEST_RESULT: FAIL/);
  assert.equal(h.store.getWorkItem(item.id).repairRounds, 0);
});

test('a fixable CI failure goes back to development once, is fixed, and passes the second time', async t => {
  const h = harness(t, { ciPlan: sha => (sha === 'sha-1' ? 'failure' : 'success') });
  const item = h.publish();
  await h.scheduler.runUntilIdle();

  assert.equal(h.store.getWorkItem(item.id).status, 'completed');
  assert.deepEqual(h.log, ['develop→sha-1', 'deliver(sha-1)', 'develop→sha-2', 'deliver(sha-2)', 'test(sha-2):TEST_RESULT: PASS']);
  const workItem = h.store.getWorkItem(item.id);
  assert.equal(workItem.repairRounds, 1);
  assert.match(workItem.reworkFeedback, /CI 未通过（提交 sha-1）：\n- test：failure（https:\/\/ci\.example\/sha-1）/);
  const secondDevelop = h.prompts.filter(p => p.stage === 'develop')[1].prompt;
  assert.match(secondDevelop, /这是第 1 轮修复，上一轮检验未通过：\nCI 未通过/, 'the failure is fed into the next development round');
  assert.equal(stage(h.store, item, 'develop').attempts, 2);
  assert.equal(stage(h.store, item, 'ci').status, 'completed');
});

test('a failing test also goes back to development and the fixed commit is retested', async t => {
  const h = harness(t, { testPlan: n => (n === 1 ? 'TEST_RESULT: FAIL: 点击登录仍报 500' : 'TEST_RESULT: PASS') });
  const item = h.publish();
  await h.scheduler.runUntilIdle();
  assert.equal(h.store.getWorkItem(item.id).status, 'completed');
  assert.deepEqual(h.log.filter(e => e.startsWith('test')), ['test(sha-1):TEST_RESULT: FAIL: 点击登录仍报 500', 'test(sha-2):TEST_RESULT: PASS']);
  assert.equal(h.store.getWorkItem(item.id).reworkFeedback, '测试未通过：点击登录仍报 500');
});

test('the third failure goes to a human instead of retrying; approving resets the count and continues', async t => {
  let fixedAfterApproval = false;
  const h = harness(t, { ciPlan: () => (fixedAfterApproval ? 'success' : 'failure') });
  const item = h.publish();
  await h.scheduler.runUntilIdle();

  // 研发 3 次（首次 + 2 轮自动修复），第 3 次 CI 失败后不再自动重试
  assert.equal(h.log.filter(e => e.startsWith('develop')).length, 3);
  const ci = stage(h.store, item, 'ci');
  assert.equal(ci.status, 'needs_attention');
  assert.match(ci.attentionReason, /已自动修复 2 轮仍未通过/);
  assert.equal(h.store.getWorkItem(item.id).status, 'needs_attention');
  const [escalation] = h.store.listEscalations({ status: 'pending' });
  assert.deepEqual([escalation.kind, escalation.subject], ['repair', '自动修复已达上限（2 轮），ci 阶段仍失败']);
  assert.match(escalation.detail, /CI 未通过（提交 sha-3）/);

  await h.scheduler.runUntilIdle();
  assert.equal(h.log.filter(e => e.startsWith('develop')).length, 3, 'nothing retries while waiting for a human');

  fixedAfterApproval = true;
  h.store.decideEscalation(escalation.id, 'approved', '再给一次机会，注意登录态缓存');
  assert.equal(h.store.getWorkItem(item.id).repairRounds, 0, 'approval resets the counter');
  assert.equal(stage(h.store, item, 'develop').status, 'ready');
  await h.scheduler.runUntilIdle();

  assert.equal(h.store.getWorkItem(item.id).status, 'completed');
  assert.equal(h.log.filter(e => e.startsWith('develop')).length, 4);
  assert.match(h.prompts.filter(p => p.stage === 'develop')[3].prompt, /管理员说明：再给一次机会，注意登录态缓存/);
});

test('rejecting the repair escalation stops the task', async t => {
  const h = harness(t, { ciPlan: () => 'failure', maxRepairRounds: 0 });
  const item = h.publish();
  await h.scheduler.runUntilIdle();
  assert.equal(h.log.filter(e => e.startsWith('develop')).length, 1, 'with a limit of 0 the first failure goes straight to a human');
  const [escalation] = h.store.listEscalations({ status: 'pending' });
  h.store.decideEscalation(escalation.id, 'rejected', '需求要重新评估');
  assert.equal(h.store.getWorkItem(item.id).status, 'failed');
  assert.equal(stage(h.store, item, 'ci').status, 'failed');
});

test('duplicate delivery preserves CI, but a platform rerun refreshes the same SHA without rewriting old stage history', async t => {
  const h = harness(t, { ciPlan: (_sha, n) => n === 2 ? 'failure' : 'success' });
  const item = h.publish();
  await h.scheduler.runUntilIdle();
  const ci = stage(h.store, item, 'ci');
  const recorded = h.store.getCiResult(item.id, 'sha-1');

  // 同一提交又收到一条相反的结论：保存的仍是第一次的结论
  const again = h.store.recordCiResult({ workItemId: item.id, sha: 'sha-1', state: 'failure', checks: [{ name: 'test', conclusion: 'failure' }] });
  assert.deepEqual(again, recorded);

  // 平台重跑同一提交，第一次变成失败，第二次恢复成功；历史阶段结论仍保留。
  const calls = h.ciCalls.length;
  const executor = new CiCheckExecutor({ store: h.store, codeHost: h.codeHost, sleep: async () => {} });
  const check = () => executor.run({ workItem: h.store.getWorkItem(item.id), stage: ci, project, signal: new AbortController().signal });
  assert.match((await check()).rework.reason, /CI 未通过/);
  assert.equal(h.store.getCiResult(item.id, 'sha-1').state, 'failure');
  assert.equal((await check()).rework, undefined);
  assert.equal(h.store.getCiResult(item.id, 'sha-1').state, 'success');
  assert.equal(h.ciCalls.length, calls + 2);
  assert.equal(h.store.completeStage(ci.id, 'core', 'late'), false, 'a completed stage cannot be overwritten');
  assert.equal(stage(h.store, item, 'ci').result, ci.result);
});

test('no checks after the grace period means the repository has no CI; waiting too long goes to a human', async t => {
  const none = harness(t, { ciPlan: () => 'none' });
  const item = none.publish();
  await none.scheduler.runUntilIdle();
  assert.equal(stage(none.store, item, 'ci').result, '仓库没有 CI 检查，放行（提交 sha-1）');
  assert.equal(none.store.getWorkItem(item.id).status, 'completed');

  const stuck = harness(t, { ciPlan: () => 'pending' });
  const waiting = stuck.publish();
  await stuck.scheduler.runUntilIdle();
  assert.match(stage(stuck.store, waiting, 'ci').attentionReason, /等待 CI 超过 1 分钟仍无结论/);
});

test('a test agent that changed code gets no verdict: the stage waits for a human, and a clean retry passes', async t => {
  const h = harness(t, {
    testPlan: n => (n === 1 ? 'TEST_RESULT: FAIL: 登录仍报 500' : 'TEST_RESULT: PASS'),
    testChanges: n => (n === 1 ? { commits: [], modified: ['src/app.js'] } : { commits: [], modified: [] }),
  });
  const item = h.publish();
  await h.scheduler.runUntilIdle();

  const verifying = stage(h.store, item, 'test');
  assert.equal(verifying.status, 'needs_attention');
  assert.match(verifying.attentionReason, /测试阶段改动了代码，这次的测试结论不作数/);
  assert.match(verifying.attentionReason, /未提交的改动 src\/app\.js/);
  assert.equal(h.store.getWorkItem(item.id).repairRounds, 0, 'the FAIL from a tampered run does not send the task back to development');
  assert.equal(stage(h.store, item, 'develop').attempts, 1);
  assert.equal(stage(h.store, item, 'merge').status, 'blocked');

  h.store.controlWorkItem(item.id, 'retry', { stageId: verifying.id, attempt: verifying.attempts }, 'admin');
  await h.scheduler.runUntilIdle();
  assert.equal(stage(h.store, item, 'test').status, 'completed');
  assert.equal(h.store.getWorkItem(item.id).status, 'completed');
});

test('verification changes: commits and tracked edits void the verdict; untracked-only or unknown do not', () => {
  assert.equal(verificationChanges(undefined), undefined);
  assert.equal(verificationChanges({ commits: [], modified: [] }), undefined);
  assert.equal(verificationChanges({ commits: [] }), undefined, 'an old daemon that does not report edits only gets its commits checked');
  const committed = verificationChanges({ commits: [{ sha: 'abcdef1234567890', subject: '顺手修了登录' }] });
  assert.match(committed, /新增提交 abcdef12 顺手修了登录，已留在工作项分支上，重试测试会因分支与待检验的提交不一致再次停住/);
  assert.match(committed, /追加执行要求（退回研发）/);
  const many = verificationChanges({ commits: [], modified: Array.from({ length: 12 }, (_, i) => `f${i}.js`) });
  assert.match(many, /f9\.js 等 12 项/);
  assert.doesNotMatch(many, /f10\.js/);
});

test('only the development test stage gets the verify-only worker rules', async () => {
  const { workerLaunch } = await import('../src/task-center/docker-executor.ts');
  const { VERIFY_WORKER_PROMPT_SUFFIX, WORKER_PROMPT_SUFFIX } = await import('../src/task-center/worker-command.ts');
  const agent = { id: 'a', role: '测试', capabilities: ['test', 'develop'], engine: 'claude-code', provider: 'anthropic', model: 'm', skills: [], maxConcurrency: 1 };
  const modelAccess = { anthropicBaseUrl: 'http://127.0.0.1:7421/anthropic', openaiBaseUrl: 'http://127.0.0.1:7421/openai/v1', token: 't' };
  const promptOf = (template, capability) => {
    let prompt;
    workerLaunch({ workItem: { template, title: 't', goal: 'g' }, stage: { stageKey: capability, capability }, agent, modelAccess }, {}, 'gw', (_agent, p) => { prompt = p; return []; });
    return prompt;
  };
  assert.ok(promptOf('development', 'test').endsWith(VERIFY_WORKER_PROMPT_SUFFIX));
  assert.match(VERIFY_WORKER_PROMPT_SUFFIX, /不要 git commit/);
  assert.match(VERIFY_WORKER_PROMPT_SUFFIX, /\/tmp/);
  assert.ok(promptOf('development', 'develop').endsWith(WORKER_PROMPT_SUFFIX));
  assert.ok(promptOf('test', 'test').endsWith(WORKER_PROMPT_SUFFIX), 'a standalone test task may still write and commit tests');
});

test('standalone test failures are the report itself, not a rework', async t => {
  const h = harness(t, { testPlan: () => 'TEST_RESULT: FAIL: 支付流程第 3 步卡住' });
  const item = h.store.createWorkItem({ projectId: 'demo', template: 'standalone-test', title: '回归支付', goal: '回归支付流程' });
  // 独立测试模板不要求结论行；即使模拟输出里有 FAIL，也只是测试报告
  await h.scheduler.runUntilIdle();
  assert.equal(stage(h.store, item, 'test').status, 'completed');
  assert.equal(h.store.getWorkItem(item.id).repairRounds, 0);
});

test('work item details expose repair rounds, feedback and the preview URL', async t => {
  const h = harness(t, { ciPlan: sha => (sha === 'sha-1' ? 'failure' : 'success') });
  const item = h.publish();
  await h.scheduler.runUntilIdle();
  const detail = WorkItemDetailSchema.parse({ ...h.store.getWorkItem(item.id), stages: h.store.listStageTasks(item.id), escalations: [], gates: [], artifacts: [], networkDenials: [], cleanups: [] });
  assert.equal(detail.repairRounds, 1);
  assert.match(detail.reworkFeedback, /CI 未通过/);
  assert.equal(detail.pullRequest.previewUrl, 'https://preview.example/sha-2');
});
