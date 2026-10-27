import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { openDatabase, MIGRATIONS } from '../src/task-center/db.ts';
import { BudgetLedger } from '../src/task-center/budget.ts';
import { TaskStore } from '../src/task-center/store.ts';
import { TaskScheduler } from '../src/task-center/scheduler.ts';
import { AgentRegistry } from '../src/task-center/agents.ts';

const agentA = { id: 'a', role: 'A', capabilities: ['test'], engine: 'direct', provider: 'anthropic', model: 'model-a', skills: [], projects: ['p'], maxConcurrency: 1 };
const agentB = { ...agentA, id: 'b', role: 'B', model: 'model-b' };
const usage = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };

function tempPath(t) {
  const dir = mkdtempSync(join(tmpdir(), 'retry-budget-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return join(dir, 'tc.db');
}

function project(limitUsd = 0.02) {
  return { id: 'p', name: 'p', workspaceDir: process.cwd(), maxConcurrency: 2, budget: { limitUsd }, models: {} };
}

function scheduler(store, ledger, p, agents, executor = { run: async () => ({ output: 'ok' }), inspectInterrupted: async () => ({ kind: 'restart' }) }) {
  return new TaskScheduler(store, executor, [p], {
    owner: 'core', agents: new AgentRegistry(agents, [p]), leaseMs: 90_000, pollIntervalMs: 10, globalConcurrency: 2,
    retryBlockedReason: (proj, agent, estimate) => ledger.retryBlockReason(proj.id, agent.provider, estimate),
  });
}

function block(store, estimate, reason = '预算不足') {
  const item = store.createWorkItem({ projectId: 'p', template: 'standalone-test', title: 'blocked', goal: 'g' });
  const [stage] = store.listStageTasks(item.id);
  store.claimStage(stage.id, 'old', 90_000, 'a');
  store.markNeedsAttention(stage.id, 'old', reason, estimate);
  return { item, stage: store.getStageTask(stage.id), input: { stageId: stage.id, attempt: 1 } };
}

const recorded = { provider: 'anthropic', model: 'actual-request-model', micros: 86_000, agentId: 'a', agentProvider: 'anthropic', agentModel: 'model-a', agentEngine: 'direct' };

test('project and global checks use integer micros including other in-flight reservations', t => {
  const { db } = openDatabase(tempPath(t));
  t.after(() => db.close());
  const p = project(0.5);
  const other = { ...project(1), id: 'q' };
  const ledger = new BudgetLedger(db, { projects: [p, other], budget: { globalLimitUsd: 0.1 } });
  ledger.settle(undefined, { projectId: 'q', provider: 'anthropic', model: 'm', statusCode: 200, usage, costMicros: 70_000, metering: 'metered' });
  const active = ledger.reserve('p', 10_000);
  assert.equal(active.ok, true);
  assert.equal(ledger.retryBlockReason('p', 'anthropic', { micros: 20_000 }), undefined, 'global balance exactly equals the estimate');
  assert.match(ledger.retryBlockReason('p', 'anthropic', { micros: 20_001 }), /全局预算不足.*\$0\.020001.*\$0\.02/);
  const otherActive = ledger.reserve('q', 1);
  assert.equal(otherActive.ok, true);
  assert.match(ledger.retryBlockReason('p', 'anthropic', { micros: 20_000 }), /全局预算不足/);
  ledger.settle(otherActive.id, { projectId: 'q', provider: 'anthropic', model: 'm', statusCode: 200, usage, costMicros: 0, metering: 'metered' });
  p.budget.limitUsd = 0.03;
  assert.equal(ledger.retryBlockReason('p', 'anthropic', { micros: 20_000 }), undefined, 'project balance exactly equals the estimate');
  assert.match(ledger.retryBlockReason('p', 'anthropic', { micros: 20_001 }), /项目预算不足.*\$0\.02/);
  p.budget.limitUsd = 0.01;
  assert.match(ledger.retryBlockReason('p', 'anthropic', { micros: 0, approximate: true }), /预算不足/, 'legacy zero cannot bypass the existing no-balance rule');
  ledger.block('p', 'anthropic', '无法计量');
  assert.match(ledger.retryBlockReason('p', 'anthropic', { micros: 1 }), /封禁/);
  ledger.unblock('p', 'anthropic');
  delete p.budget;
  assert.match(ledger.retryBlockReason('p', 'anthropic', { micros: 1 }), /未配置预算/);
});

test('manual retry waits for the other eligible agent instead of selecting the unaffordable one', async t => {
  const { db } = openDatabase(tempPath(t));
  t.after(() => db.close());
  const p = project();
  const ledger = new BudgetLedger(db, { projects: [p], budget: {} });
  const store = new TaskStore(db);
  let release;
  const picks = [];
  const executor = {
    async run({ workItem, agent }) {
      picks.push([workItem.title, agent.id]);
      if (workItem.title === 'busy') await new Promise(resolve => { release = resolve; });
      return { output: 'ok' };
    },
    inspectInterrupted: async () => ({ kind: 'restart' }),
  };
  const runner = scheduler(store, ledger, p, [agentB, agentA], executor);
  t.after(() => runner.stop());
  store.createWorkItem({ projectId: 'p', template: 'standalone-test', title: 'busy', goal: 'g' });
  await runner.tick();
  assert.deepEqual(picks, [['busy', 'b']]);
  const { item, stage, input } = block(store, recorded);
  assert.equal(runner.workItemControls(item.id).retry, true, 'B has no matching rejected request');
  await runner.controlWorkItem(item.id, 'retry', input, 'admin');
  await runner.tick();
  assert.equal(store.getStageTask(stage.id).status, 'ready', 'B is busy; A must not be used as a fallback');
  release();
  await runner.runUntilIdle();
  assert.ok(picks.some(([title, id]) => title === 'blocked' && id === 'b'));
});

test('an estimate does not leak across stages, later attempts, or changed agent configurations', async t => {
  const { db } = openDatabase(tempPath(t));
  t.after(() => db.close());
  const p = project();
  const ledger = new BudgetLedger(db, { projects: [p], budget: {} });
  const store = new TaskStore(db);
  const first = block(store, recorded);
  const second = block(store, undefined, '其他原因');
  const runner = scheduler(store, ledger, p, [agentA]);
  t.after(() => runner.stop());
  assert.equal(runner.workItemControls(first.item.id).retry, false);
  assert.equal(runner.workItemControls(second.item.id).retry, true);
  const changed = scheduler(store, ledger, p, [{ ...agentA, model: 'new-model' }]);
  t.after(() => changed.stop());
  assert.equal(changed.workItemControls(first.item.id).retry, true, 'a changed model has no known estimate');
  const changedEngine = scheduler(store, ledger, p, [{ ...agentA, engine: 'claude-code' }]);
  t.after(() => changedEngine.stop());
  assert.equal(changedEngine.workItemControls(first.item.id).retry, true, 'a changed engine has no known estimate');
  const twin = scheduler(store, ledger, p, [{ ...agentA, id: 'other-agent' }, agentA]);
  t.after(() => twin.stop());
  assert.equal(twin.workItemControls(first.item.id).retry, true, 'a different agent using the same model has no known estimate');
  p.budget.limitUsd = 0.1;
  await runner.controlWorkItem(first.item.id, 'retry', first.input, 'admin');
  store.claimStage(first.stage.id, 'other', 90_000, 'a');
  store.markNeedsAttention(first.stage.id, 'other', '新一轮其他原因');
  p.budget.limitUsd = 0.02;
  assert.equal(runner.workItemControls(first.item.id).retry, true, 'an old budget rejection must not block a later failure');
});

test('v17 blocked tasks retain an approximate legacy estimate after migration and manual retry', async t => {
  const path = tempPath(t);
  const legacy = new DatabaseSync(path);
  for (const migration of MIGRATIONS.filter(m => m.version <= 17)) legacy.exec(migration.sql);
  legacy.exec(`PRAGMA user_version = 17;
    INSERT INTO work_items (id, project_id, template, title, goal, status, created_at, updated_at)
      VALUES ('w', 'p', 'standalone-test', '预算演练', 'g', 'needs_attention', '2026-01-01', '2026-01-01');
    INSERT INTO stage_tasks (id, work_item_id, seq, stage_key, capability, status, attempts, agent_id, attention_reason, created_at, updated_at)
      VALUES ('s', 'w', 0, 'test', 'test', 'needs_attention', 2, 'a', '项目 p 预算已用尽（上限 $0.02，已用 $0.0000，本次预估 $0.0860）', '2026-01-01', '2026-01-01');`);
  legacy.close();
  const { db, backupPath } = openDatabase(path);
  t.after(() => db.close());
  assert.ok(backupPath && existsSync(backupPath));
  const backup = new DatabaseSync(backupPath, { readOnly: true });
  assert.equal(backup.prepare('PRAGMA user_version').get().user_version, 17);
  assert.match(backup.prepare('SELECT attention_reason FROM stage_tasks WHERE id = ?').get('s').attention_reason, /0\.0860/);
  backup.close();
  const p = project();
  const ledger = new BudgetLedger(db, { projects: [p], budget: {} });
  const store = new TaskStore(db);
  const runner = scheduler(store, ledger, p, [agentA]);
  t.after(() => runner.stop());
  assert.match(runner.workItemControls('w').reason, /上次预估约需 \$0\.086.*当前剩余 \$0\.02/);
  p.budget.limitUsd = 0.085949;
  assert.equal(runner.workItemControls('w').retry, false);
  p.budget.limitUsd = 0.08595;
  assert.equal(runner.workItemControls('w').retry, true, 'four-decimal rounding cannot prove that this balance is insufficient');
  await runner.controlWorkItem('w', 'retry', { stageId: 's', attempt: 2 }, 'admin');
  assert.deepEqual(store.retryBudgetEstimate(store.getStageTask('s')), { attempt: 2, legacyAgentId: 'a', micros: 86_000, approximate: true });
  p.budget.limitUsd = 0.02;
  await runner.tick();
  assert.equal(store.getStageTask('s').status, 'ready');
  assert.match(store.getStageTask('s').waitingReason, /上次预估约需/);
});

test('legacy global budget messages have no invented estimate', t => {
  const { db } = openDatabase(tempPath(t));
  t.after(() => db.close());
  const p = project();
  const ledger = new BudgetLedger(db, { projects: [p], budget: {} });
  const store = new TaskStore(db);
  const { item, stage } = block(store, undefined, '全局预算已用尽（上限 $1，已用 $0.9000）');
  const runner = scheduler(store, ledger, p, [agentA]);
  t.after(() => runner.stop());
  assert.equal(store.retryBudgetEstimate(stage), undefined);
  assert.equal(runner.workItemControls(item.id).retry, true);
});

test('a late proxy denial from a previous attempt cannot pause the current run', async t => {
  const { db } = openDatabase(tempPath(t));
  t.after(() => db.close());
  const p = project();
  const ledger = new BudgetLedger(db, { projects: [p], budget: {} });
  const store = new TaskStore(db);
  const previous = block(store, undefined, '先前失败');
  let finish;
  const runner = scheduler(store, ledger, p, [agentA], {
    run: async () => { await new Promise(resolve => { finish = resolve; }); return { output: 'ok' }; },
    inspectInterrupted: async () => ({ kind: 'restart' }),
  });
  t.after(() => runner.stop());
  await runner.controlWorkItem(previous.item.id, 'retry', previous.input, 'admin');
  await runner.tick();
  assert.equal(store.getStageTask(previous.stage.id).attempts, 2);
  assert.equal(runner.pauseStage(previous.stage.id, '旧请求被拒', { attempt: 1, estimate: recorded }), false);
  finish();
  await runner.runUntilIdle();
  assert.equal(store.getStageTask(previous.stage.id).status, 'completed');
});
