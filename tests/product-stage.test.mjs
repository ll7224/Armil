import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDatabase } from '../src/task-center/db.ts';
import { TaskStore, planObjectVersion } from '../src/task-center/store.ts';
import { TaskScheduler } from '../src/task-center/scheduler.ts';
import { AgentRegistry } from '../src/task-center/agents.ts';
import { RoutingExecutor, createMockExecutor, stagePrompt } from '../src/task-center/executor.ts';
import { followUpFor } from '../src/task-center/classifier.ts';
import { ProductFlowExecutor, parseProductOutput, PLAN_SECTIONS } from '../src/task-center/product.ts';
import { AdminTokenStore } from '../src/task-center/auth.ts';
import { UsageLedger } from '../src/task-center/usage-ledger.ts';
import { createTaskCenterServer } from '../src/task-center/http.ts';
import { ProductArtifactSchema, TaskEventSchema, WorkItemDetailSchema } from '../src/task-center/api-contract.ts';

const projects = ['alpha', 'beta'].map(id => ({ id, name: id, workspaceDir: process.cwd(), maxConcurrency: 1, models: {} }));
const agents = new AgentRegistry([
  { id: 'classifier', role: '分类', capabilities: ['classify'], engine: 'direct', provider: 'anthropic', model: 'm', skills: [], maxConcurrency: 1, projects: ['alpha', 'beta'] },
  { id: 'pm', role: '产品', capabilities: ['product'], engine: 'codex', provider: 'openai', model: 'm', skills: [], maxConcurrency: 2, projects: ['alpha', 'beta'] },
  { id: 'dev', role: '程序员', capabilities: ['develop', 'test', 'report'], engine: 'claude-code', provider: 'anthropic', model: 'm', skills: [], maxConcurrency: 2, projects: ['alpha', 'beta'] },
], projects);

/** 按版本生成一份结构完整的方案 */
const plan = label => `PRODUCT_PLAN_BEGIN\n${PLAN_SECTIONS.map(name => `## ${name}\n${label}的${name}`).join('\n')}\nPRODUCT_PLAN_END`;

/**
 * 假的产品 Agent：没有澄清回答时先提问；有回答后出方案；被要求修改后按意见出新一版。
 * 记录每个阶段收到的完整提示词，用来检查研发阶段拿到的是哪一版方案。
 */
function fakeCli() {
  const prompts = [];
  return {
    prompts,
    async run({ workItem, stage, agent, approvals, briefing }) {
      const prompt = stagePrompt(workItem, stage, agent, approvals, briefing);
      prompts.push({ stage: stage.stageKey, prompt });
      if (stage.stageKey !== 'product') return { output: `${stage.stageKey} 完成` };
      if (!prompt.includes('答：')) return { output: '先确认两点\nPRODUCT_QUESTIONS_BEGIN\n- 面向哪些用户？\n- 需要导出 CSV 吗？\nPRODUCT_QUESTIONS_END' };
      if (prompt.includes('要求修改')) return { output: plan('第二版') };
      return { output: plan('第一版') };
    },
    inspectInterrupted: async () => ({ kind: 'restart' }),
  };
}

/** 测试环境：真实存储与调度器；分类用替身直接判为「含糊的新功能」 */
function harness(t, { globalConcurrency = 1 } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'product-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { db } = openDatabase(join(dir, 'tc.db'));
  t.after(() => db.close());
  const store = new TaskStore(db);
  const cli = fakeCli();
  const classify = {
    async run() {
      const classification = { taskType: 'feature', clarity: 'ambiguous', summary: '报表', reasoning: '范围不清', openQuestions: ['报表给谁看？'] };
      return { output: 'feature/ambiguous', followUp: followUpFor(classification) };
    },
    inspectInterrupted: async () => ({ kind: 'restart' }),
  };
  const executor = new ProductFlowExecutor(store, new RoutingExecutor({ direct: classify, cli }));
  const scheduler = new TaskScheduler(store, executor, projects, { agents, owner: 'core', leaseMs: 90_000, pollIntervalMs: 10, globalConcurrency });
  const productStage = id => store.listStageTasks(id).find(stage => stage.stageKey === 'product');
  return { db, store, cli, executor, scheduler, productStage };
}

test('product output parsing: plan, questions, the last block wins, incomplete output is rejected', () => {
  assert.deepEqual(parseProductOutput(`分析如下\n${plan('甲')}\n其余说明`), { kind: 'plan', content: PLAN_SECTIONS.map(name => `## ${name}\n甲的${name}`).join('\n') });
  assert.deepEqual(parseProductOutput('PRODUCT_QUESTIONS_BEGIN\n- 甲？\n2. 乙？\n无关的行\nPRODUCT_QUESTIONS_END'), { kind: 'clarify', questions: ['甲？', '乙？'], options: [null, null] });
  assert.equal(parseProductOutput(`${plan('草稿')}\n还是先问清楚：\nPRODUCT_QUESTIONS_BEGIN\n- 甲？\nPRODUCT_QUESTIONS_END`).kind, 'clarify');
  assert.match(parseProductOutput('PRODUCT_PLAN_BEGIN\n## 问题\nx\n## 方案\ny\nPRODUCT_PLAN_END').reason, /缺少必需章节：范围、验收条件/);
  assert.match(parseProductOutput('我觉得可以直接做').reason, /没有给出/);
  assert.match(parseProductOutput('PRODUCT_QUESTIONS_BEGIN\n没有列表\nPRODUCT_QUESTIONS_END').reason, /没有列出任何问题/);
});

test('ambiguous task: clarify, answer, plan v1, request changes, plan v2, approve; develop receives exactly v2', async t => {
  const { store, cli, scheduler, productStage } = harness(t);
  const item = store.createWorkItem({ projectId: 'alpha', title: '做个报表', goal: '老板想看数据' });

  await scheduler.runUntilIdle();
  let stage = productStage(item.id);
  assert.equal(stage.status, 'needs_attention');
  assert.match(stage.attentionReason, /待澄清：第 1 轮，2 个问题/);
  assert.equal(store.getWorkItem(item.id).status, 'needs_attention');
  // 分类时发现的疑问也带进了产品阶段
  assert.match(cli.prompts.find(p => p.stage === 'product').prompt, /分类时发现的疑问[\s\S]*报表给谁看？/);
  const [round] = store.listArtifacts({ kind: 'clarification', status: 'pending' });
  assert.deepEqual(round.questions, ['面向哪些用户？', '需要导出 CSV 吗？']);

  assert.equal(store.answerClarification(round.id, ['只有一个回答']), undefined, 'answer count must match');
  store.answerClarification(round.id, ['财务团队', '需要']);
  assert.equal(productStage(item.id).status, 'ready', 'answering puts the product stage back in the queue');
  await scheduler.runUntilIdle();
  assert.match(cli.prompts.filter(p => p.stage === 'product').at(-1).prompt, /问：面向哪些用户？\n答：财务团队/);
  stage = productStage(item.id);
  assert.match(stage.attentionReason, /待方案审核：第 1 版/);
  const [v1Gate] = store.listGates({ stageId: stage.id, status: 'pending' });
  assert.equal(v1Gate.gate, 'plan');
  assert.match(v1Gate.subject.content, /第一版的方案/);

  store.decideGate(v1Gate.id, 'changes_requested', 'admin', '范围只要月报');
  assert.equal(productStage(item.id).status, 'ready');
  await scheduler.runUntilIdle();
  assert.match(cli.prompts.filter(p => p.stage === 'product').at(-1).prompt, /被管理员要求修改：范围只要月报[\s\S]*第一版的方案/);
  const v2Gate = store.listGates({ stageId: stage.id, status: 'pending' })[0];
  assert.equal(v2Gate.subject.version, 2);
  assert.equal(store.decideGate(v1Gate.id, 'approved', 'admin'), undefined, 'the old version can no longer be approved');
  assert.equal(store.listArtifacts({ workItemId: item.id, kind: 'plan' }).length, 2);

  store.decideGate(v2Gate.id, 'approved', 'admin');
  stage = productStage(item.id);
  assert.equal(stage.status, 'completed');
  assert.match(stage.result, /第二版的方案/);
  const approved = store.getArtifact(store.getWorkItem(item.id).approvedPlanId);
  assert.equal(approved.version, 2);

  await scheduler.runUntilIdle();
  const develop = cli.prompts.find(p => p.stage === 'develop').prompt;
  assert.match(develop, /已批准的方案（第 2 版）[\s\S]*第二版的验收条件/);
  assert.ok(!develop.includes('第一版'), 'develop never sees the rejected version');
});

test('an approval of an older plan stops counting once the plan changes', async t => {
  const { store, scheduler, productStage } = harness(t);
  const item = store.createWorkItem({ projectId: 'alpha', template: 'product-analysis', title: '分析', goal: '看看' });
  const stage = productStage(item.id);
  // 一个已死的核心执行到一半：方案第 1 版已经提交、管理员也批准了，但阶段还没来得及转为待审核
  store.claimStage(stage.id, 'dead-core', 1, 'pm');
  const { gate: v1 } = store.submitPlan({ projectId: 'alpha', workItemId: item.id, stageId: stage.id, attempt: 1, content: '旧方案' });
  store.decideGate(v1.id, 'approved', 'admin');
  assert.equal(productStage(item.id).status, 'claimed', 'the decision waits until the stage pauses');
  // 新核心核对中断的认领 → 重跑；重跑前先有一轮澄清已回答，产品 Agent 给出了不同的方案
  const round = store.submitClarification({ projectId: 'alpha', workItemId: item.id, stageId: stage.id, attempt: 0, questions: ['q'] });
  store.answerClarification(round.id, ['a']);

  await scheduler.runUntilIdle();
  assert.equal(store.getGate(v1.id).status, 'superseded', 'the approval of the old version is void');
  assert.match(store.getGate(v1.id).decisionNote, /审批对象已变化/);
  const current = productStage(item.id);
  assert.equal(current.status, 'needs_attention');
  assert.match(current.attentionReason, /第 2 版/);
  assert.equal(store.getWorkItem(item.id).approvedPlanId, undefined);
});

test('waiting for review takes no concurrency and does not block other projects', async t => {
  const { store, scheduler, productStage } = harness(t, { globalConcurrency: 1 });
  const waiting = store.createWorkItem({ projectId: 'alpha', template: 'product-analysis', title: '含糊需求', goal: '?' });
  await scheduler.runUntilIdle();
  assert.equal(productStage(waiting.id).status, 'needs_attention');
  assert.equal(scheduler.running.length, 0);

  const other = store.createWorkItem({ projectId: 'beta', template: 'standalone-test', title: '回归', goal: '跑一遍' });
  const same = store.createWorkItem({ projectId: 'alpha', template: 'standalone-test', title: '同项目', goal: '跑一遍' });
  await scheduler.runUntilIdle();
  assert.equal(store.getWorkItem(other.id).status, 'completed');
  assert.equal(store.getWorkItem(same.id).status, 'completed', 'the waiting stage does not hold the project slot either');
  assert.equal(productStage(waiting.id).status, 'needs_attention');
});

test('rejecting a plan fails the work item; a product-analysis item completes with the approved plan', async t => {
  const { store, scheduler, productStage } = harness(t);
  const answerAll = () => {
    for (const round of store.listArtifacts({ kind: 'clarification', status: 'pending' })) store.answerClarification(round.id, round.questions.map(() => '随意'));
  };
  const [rejected, accepted] = ['甲', '乙'].map(title => store.createWorkItem({ projectId: 'alpha', template: 'product-analysis', title, goal: 'g' }));
  await scheduler.runUntilIdle();
  answerAll();
  await scheduler.runUntilIdle();
  const gateOf = id => store.listGates({ workItemId: id, status: 'pending' })[0];
  store.decideGate(gateOf(rejected.id).id, 'rejected', 'admin', '不做了');
  store.decideGate(gateOf(accepted.id).id, 'approved', 'admin');
  assert.equal(store.getWorkItem(rejected.id).status, 'failed');
  assert.equal(productStage(rejected.id).error, '方案审核被拒绝：不做了');
  assert.equal(store.getWorkItem(accepted.id).status, 'completed');
});

test('a product stage that finished while the core was down still goes through review', async t => {
  const { store, productStage } = harness(t);
  const item = store.createWorkItem({ projectId: 'alpha', template: 'product-analysis', title: '分析', goal: 'g' });
  const stage = store.claimStage(productStage(item.id).id, 'dead-core', 1, 'pm');
  const inner = { run: async () => ({ output: '' }), inspectInterrupted: async () => ({ kind: 'completed', output: plan('停机期间') }) };
  const verdict = await new ProductFlowExecutor(store, inner).inspectInterrupted(stage, projects[0]);
  assert.equal(verdict.kind, 'unknown');
  assert.match(verdict.reason, /待方案审核：第 1 版/);
  store.markNeedsAttention(stage.id, 'dead-core', verdict.reason);
  store.decideGate(store.listGates({ stageId: stage.id })[0].id, 'approved', 'admin');
  assert.equal(store.getWorkItem(item.id).status, 'completed');
});

test('the mock CLI produces a reviewable plan', async t => {
  const { store, productStage } = harness(t);
  const scheduler = new TaskScheduler(store, new ProductFlowExecutor(store, new RoutingExecutor({ direct: createMockExecutor(1), cli: createMockExecutor(1) })), projects, {
    agents, owner: 'core', leaseMs: 90_000, pollIntervalMs: 10,
  });
  const item = store.createWorkItem({ projectId: 'alpha', template: 'product-analysis', title: '分析', goal: 'g' });
  await scheduler.runUntilIdle();
  assert.match(productStage(item.id).attentionReason, /待方案审核/);
});

test('HTTP: list and answer clarifications, review plans, artifacts in the detail and the event stream', async t => {
  const { db, store, scheduler } = harness(t);
  const tokens = new AdminTokenStore(db);
  const token = tokens.issue();
  const server = createTaskCenterServer({ store, tokens, projects, ledger: new UsageLedger(db) });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }));
  const base = `http://127.0.0.1:${server.address().port}/api/v1`;
  const call = async (path, init = {}) => {
    const res = await fetch(`${base}${path}`, { ...init, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' } });
    return { status: res.status, body: await res.json().catch(() => undefined) };
  };

  const item = store.createWorkItem({ projectId: 'alpha', template: 'product-analysis', title: '分析', goal: 'g' });
  await scheduler.runUntilIdle();
  const { body: { clarifications } } = await call('/clarifications?status=pending');
  assert.equal(clarifications.length, 1);
  ProductArtifactSchema.parse(clarifications[0]);
  const path = `/clarifications/${clarifications[0].id}/answer`;
  assert.equal((await call(path, { method: 'POST', body: JSON.stringify({ answers: ['只有一个'] }) })).status, 400);
  assert.equal((await call(path, { method: 'POST', body: JSON.stringify({ answers: ['财务', ' '] }) })).status, 400);
  const answered = await call(path, { method: 'POST', body: JSON.stringify({ answers: ['财务', '要'] }) });
  assert.equal(answered.status, 200);
  assert.deepEqual(answered.body.answers, ['财务', '要']);
  assert.equal((await call(path, { method: 'POST', body: JSON.stringify({ answers: ['财务', '要'] }) })).status, 409);
  assert.equal((await call('/clarifications/nope/answer', { method: 'POST', body: '{}' })).status, 404);

  await scheduler.runUntilIdle();
  const { body: { gates } } = await call('/gates?status=pending');
  assert.equal(gates[0].gate, 'plan');
  assert.equal(gates[0].objectVersion, planObjectVersion({ version: 1, content: gates[0].subject.content }));
  assert.equal((await call(`/gates/${gates[0].id}/request-changes`, { method: 'POST', body: JSON.stringify({ note: '再细一点' }) })).status, 200);
  await scheduler.runUntilIdle();

  const detail = WorkItemDetailSchema.parse((await call(`/work-items/${item.id}`)).body);
  assert.deepEqual(detail.artifacts.map(a => [a.kind, a.version, a.status]), [['clarification', 1, 'answered'], ['plan', 1, 'submitted'], ['plan', 2, 'submitted']]);
  const events = store.listEventsAfter(0, 1000).filter(event => event.type === 'artifact.updated');
  assert.ok(events.length >= 4);
  for (const event of events) TaskEventSchema.parse(event);
});
