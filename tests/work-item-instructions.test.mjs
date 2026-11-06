import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { MIGRATIONS, openDatabase } from '../src/task-center/db.ts';
import { TaskStore } from '../src/task-center/store.ts';
import { TaskScheduler } from '../src/task-center/scheduler.ts';
import { AgentRegistry } from '../src/task-center/agents.ts';
import { AdminTokenStore } from '../src/task-center/auth.ts';
import { UsageLedger } from '../src/task-center/usage-ledger.ts';
import { createTaskCenterServer } from '../src/task-center/http.ts';
import { TaskEventSchema, WorkItemDetailSchema, buildOpenApiDocument } from '../src/task-center/api-contract.ts';
import { ProductFlowExecutor } from '../src/task-center/product.ts';
import { PlacedCliExecutor } from '../src/task-center/remote-executor.ts';
import { assertCurrentAttempt } from '../src/task-center/delivery.ts';

/**
 * 可控执行器：第一次尝试一直运行到被中止（模拟正在改代码），之后的尝试立即完成；
 * 记录每次尝试的提示词输入、中止原因与确认退出的调用。
 */
function controllable(blocks = execution => execution.stage.attempts === 1 && execution.stage.stageKey === 'test') {
  const calls = [];
  const stops = [];
  let started;
  const running = new Promise(resolve => { started = resolve; });
  let failStop;
  const executor = {
    stopFailure: message => { failStop = message; },
    calls, stops, running,
    async run(execution) {
      const call = { stage: execution.stage.stageKey, attempt: execution.stage.attempts, briefing: execution.briefing ?? [] };
      calls.push(call);
      if (blocks(execution)) {
        started();
        await new Promise(resolve => execution.signal.addEventListener('abort', resolve, { once: true }));
        call.abortKind = execution.signal.reason?.kind;
        // 被中止后仍返回一个「结果」：迟到的结果不能推进工作项
        return { output: 'late result from the old direction' };
      }
      return { output: `done ${execution.stage.stageKey} #${execution.stage.attempts}` };
    },
    async inspectInterrupted() { calls.push({ inspected: true }); return { kind: 'reattach' }; },
    async ensureStopped(stage, _agent, purpose) {
      stops.push({ stageId: stage.id, attempt: stage.attempts, purpose });
      if (failStop) throw new Error(failStop);
    },
  };
  return executor;
}

function harness(t, { executor = controllable() } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'instructions-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'tc.db');
  const { db } = openDatabase(file);
  t.after(() => db.close());
  const store = new TaskStore(db);
  const project = { id: 'p', name: 'p', workspaceDir: dir, maxConcurrency: 1, models: {} };
  const agent = { id: 'worker', role: 'worker', capabilities: ['test', 'report', 'develop', 'classify'], engine: 'claude-code', provider: 'anthropic', model: 'm', skills: [], projects: ['p'], maxConcurrency: 1 };
  const registry = new AgentRegistry([agent], [project]);
  // ProductFlowExecutor 补充阶段输入（含追加要求），与核心的组装方式一致
  const wrapped = new ProductFlowExecutor(store, executor);
  const makeScheduler = (owner = 'core') => {
    const scheduler = new TaskScheduler(store, wrapped, [project], { owner, agents: registry, leaseMs: 90_000, pollIntervalMs: 20 });
    t.after(() => scheduler.stop());
    return scheduler;
  };
  const scheduler = makeScheduler();
  async function api() {
    const tokens = new AdminTokenStore(db);
    const token = tokens.issue();
    const server = createTaskCenterServer({ store, tokens, projects: [project], ledger: new UsageLedger(db), controls: scheduler });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    t.after(() => { server.closeAllConnections(); server.close(); });
    const url = `http://127.0.0.1:${server.address().port}/api/v1`;
    return (path, body) => fetch(`${url}${path}`, { method: body ? 'POST' : 'GET', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) });
  }
  return { db, file, store, scheduler, makeScheduler, executor, agent, api };
}

const instruction = (body = '不要改数据库结构', key = body, extra = {}) => ({ clientKey: key, expectedControlVersion: 1, body, mode: 'constraint', ...extra });
const statuses = (store, id) => store.listInstructions(id).map(i => i.status);

test('a running attempt is blocked, aborted, confirmed exited, then restarted once with the new requirement loaded', async t => {
  const c = harness(t);
  const item = c.store.createWorkItem({ projectId: 'p', template: 'standalone-test', title: '修登录', goal: '修复登录失败' });
  c.scheduler.start();
  await c.executor.running;

  const received = c.scheduler.instructWorkItem(item.id, instruction(), 'admin');
  // 收下即阻挡：控制版本 +1、任务暂停；此时还没有任何「已生效」的说法
  assert.equal(received.status, 'pausing');
  assert.equal(received.controlVersion, 2);
  assert.equal(c.store.getWorkItem(item.id).pausedByInstruction, received.id);

  await c.scheduler.instructionsIdle();
  await c.scheduler.runUntilIdle();
  await c.scheduler.stop();

  const old = c.executor.calls.find(call => call.attempt === 1);
  assert.equal(old.abortKind, 'instruction');
  assert.deepEqual(c.executor.stops.map(s => s.purpose), ['instruction']);
  const restarted = c.executor.calls.find(call => call.stage === 'test' && call.attempt === 2);
  assert.ok(restarted.briefing.some(line => line.includes('第 2 版：不要改数据库结构')));
  assert.ok(restarted.briefing.some(line => line.includes('未提交的文件已移到恢复目录')));
  assert.equal(c.executor.calls.filter(call => call.stage === 'test').length, 2);

  const [done] = c.store.listInstructions(item.id);
  assert.equal(done.status, 'verified');
  assert.equal(done.inputRevision, 2);
  assert.equal(done.loadedAttempt, 2);
  assert.equal(done.stoppedAttempt, 1);
  assert.ok(done.exitConfirmedAt);
  const after = c.store.getWorkItem(item.id);
  assert.equal(after.status, 'completed');
  assert.equal(after.correctionCount, 1);
  assert.equal(after.pausedByInstruction, undefined);
  // 迟到的旧结果没有写进阶段；被纠正中止的尝试不计入故障重试
  const stage = c.store.listStageTasks(item.id)[0];
  assert.equal(stage.result, 'done test #2');
  assert.equal(stage.retryBase, 1);
  assert.equal(stage.inputRevision, 2);
  // 每一步都有事件：pausing → applied → loaded → verified
  const steps = c.store.listWorkItemEvents(item.id).filter(e => e.type === 'work_item.instruction').map(e => e.payload.instruction.status);
  assert.deepEqual(steps, ['pausing', 'applied', 'loaded', 'verified']);
  for (const event of c.store.listWorkItemEvents(item.id)) TaskEventSchema.parse(event);
});

test('late results after the block only leave history; claims stay blocked until the instruction is applied', t => {
  const c = harness(t);
  const item = c.store.createWorkItem({ projectId: 'p', template: 'standalone-test', title: 't', goal: 'g' });
  const stage = c.store.listStageTasks(item.id)[0];
  c.store.claimStage(stage.id, 'old-core', 90_000, 'worker');
  c.store.receiveInstruction(item.id, instruction(), 'admin');

  for (const write of [
    () => c.store.completeStage(stage.id, 'old-core', 'late'),
    () => c.store.failStage(stage.id, 'old-core', 'late failure'),
    () => c.store.markNeedsAttention(stage.id, 'old-core', 'late attention'),
    () => c.store.releaseStage(stage.id, 'old-core'),
  ]) assert.equal(write(), false);
  assert.equal(c.store.reworkFromStage(stage.id, 'old-core', 'late rework', 2).kind, 'not-owner');
  assert.equal(c.store.getStageTask(stage.id).status, 'claimed');
  assert.equal(c.store.getWorkItem(item.id).status, 'running');
  const stale = c.store.listWorkItemEvents(item.id).filter(e => e.type === 'stage_task.stale_result').map(e => e.payload.outcome);
  assert.deepEqual(stale, ['completed', 'failed', 'needs_attention', 'released', 'rework']);
  // 外部操作前的核对：旧尝试不能再推送 / 开 PR / 合并
  assert.throws(() => assertCurrentAttempt(c.store, stage), /已被取代/);

  c.store.settleInstructions(item.id);
  // 应用后才重新就绪；之前任何认领都不成功
  assert.equal(c.store.getStageTask(stage.id).status, 'ready');
  const claimed = c.store.claimStage(stage.id, 'core', 90_000, 'worker');
  assert.equal(claimed.attempts, 2);
  assert.equal(claimed.controlVersion, 2);
  assert.equal(assertCurrentAttempt(c.store, claimed), undefined);
});

test('a paused task cannot be claimed by the scheduler or the blocked-task controls', async t => {
  const c = harness(t);
  const item = c.store.createWorkItem({ projectId: 'p', template: 'standalone-test', title: 't', goal: 'g' });
  c.store.receiveInstruction(item.id, instruction(), 'admin');
  const stage = c.store.listStageTasks(item.id)[0];
  assert.equal(c.store.claimStage(stage.id, 'core', 90_000, 'worker'), undefined);
  assert.deepEqual(c.store.listReadyStages('p'), []);
  assert.equal(c.store.claimNext('core', 90_000), undefined);
  assert.equal(c.scheduler.workItemControls(item.id), undefined);
});

test('an unconfirmed exit keeps the task paused with the reason, and no replacement attempt starts', async t => {
  const c = harness(t);
  const item = c.store.createWorkItem({ projectId: 'p', template: 'standalone-test', title: 't', goal: 'g' });
  c.scheduler.start();
  await c.executor.running;
  c.executor.stopFailure('Docker 查询失败');
  c.scheduler.instructWorkItem(item.id, instruction(), 'admin');
  await c.scheduler.instructionsIdle();

  const [pending] = c.store.listInstructions(item.id);
  assert.equal(pending.status, 'pausing');
  assert.equal(pending.exitError, 'Docker 查询失败');
  await c.scheduler.tick();
  await c.scheduler.instructionsIdle();
  assert.equal(c.executor.calls.filter(call => call.stage === 'test').length, 1);
  assert.ok(c.store.getWorkItem(item.id).pausedByInstruction);

  // 执行环境恢复后自动再试，确认退出后才重新开始
  c.executor.stopFailure(undefined);
  await c.scheduler.tick();
  await c.scheduler.instructionsIdle();
  await c.scheduler.runUntilIdle();
  const [applied] = c.store.listInstructions(item.id);
  assert.equal(applied.exitError, undefined);
  assert.equal(applied.status, 'verified');
});

test('conflicting writers get a readable 409; a retried request with the same key is idempotent', t => {
  const c = harness(t);
  const item = c.store.createWorkItem({ projectId: 'p', template: 'standalone-test', title: 't', goal: 'g' });
  const first = c.store.receiveInstruction(item.id, instruction('只改登录页', 'conversation-a'), 'admin');
  assert.equal(first.created, true);
  // 另一个对话基于同一控制版本发来不同要求：返回冲突，不覆盖
  assert.throws(() => c.store.receiveInstruction(item.id, instruction('顺便重构路由', 'conversation-b'), 'admin'), /已被其他操作更新（当前控制版本 2）/);
  const again = c.store.receiveInstruction(item.id, instruction('只改登录页', 'conversation-a'), 'admin');
  assert.equal(again.created, false);
  assert.equal(again.instruction.id, first.instruction.id);
  assert.throws(() => c.store.receiveInstruction(item.id, instruction('别的内容', 'conversation-a'), 'admin'), /相同发送键/);
  assert.deepEqual(c.store.listInstructions(item.id).map(i => i.body), ['只改登录页']);
});

test('restarting the core while pausing does not reattach the old attempt and creates exactly one new attempt', async t => {
  // 旧尝试由已崩溃的核心认领，这里没有需要阻塞的执行
  const c = harness(t, { executor: controllable(() => false) });
  const item = c.store.createWorkItem({ projectId: 'p', template: 'standalone-test', title: 't', goal: 'g' });
  const stage = c.store.listStageTasks(item.id)[0];
  // 旧核心认领后崩溃；新核心启动前指令已登记（阻挡已建立、尚未确认退出）
  c.store.claimStage(stage.id, 'dead-core', 90_000, 'worker');
  c.store.receiveInstruction(item.id, instruction(), 'admin');

  const restarted = c.makeScheduler('new-core');
  await restarted.tick();
  await restarted.instructionsIdle();
  await restarted.runUntilIdle();
  assert.equal(c.executor.calls.some(call => call.inspected), false);
  assert.deepEqual(c.executor.stops.map(s => [s.attempt, s.purpose]), [[1, 'instruction']]);
  assert.equal(c.store.getStageTask(stage.id).attempts, 2);
  assert.deepEqual(statuses(c.store, item.id), ['verified']);

  // 在「已应用、还没认领」时重启：只认领一次
  const second = c.store.createWorkItem({ projectId: 'p', template: 'standalone-test', title: 't2', goal: 'g' });
  c.store.receiveInstruction(second.id, instruction(), 'admin');
  c.store.settleInstructions(second.id);
  const another = c.makeScheduler('third-core');
  await another.runUntilIdle();
  assert.equal(c.store.listStageTasks(second.id)[0].attempts, 1);
  assert.deepEqual(statuses(c.store, second.id), ['verified']);
});

test('a correction after delivery returns to develop without counting a repair round and supersedes old approvals', async t => {
  const c = harness(t);
  const item = c.store.createWorkItem({ projectId: 'p', template: 'development', title: '加导出', goal: '导出 CSV' });
  const [develop, deliver, ci, testStage, merge] = c.store.listStageTasks(item.id);
  for (const stage of [develop, deliver, ci, testStage]) {
    c.store.claimStage(stage.id, 'core', 90_000, 'worker');
    c.store.completeStage(stage.id, 'core', 'ok');
  }
  c.store.claimStage(merge.id, 'core', 90_000, 'worker');
  const { gate } = c.store.openGate({ projectId: 'p', workItemId: item.id, stageId: merge.id, gate: 'merge', subject: { prNumber: 1, prUrl: 'u', headSha: 'abc' }, objectVersion: 'abc', evidence: {} });
  c.store.markNeedsAttention(merge.id, 'core', '等待合并审批');

  // 只看重启位置：直接在 store 层确认退出并应用，不让调度器接着执行
  c.store.receiveInstruction(item.id, instruction('导出不要包含手机号'), 'admin');
  c.store.settleInstructions(item.id);
  const stages = c.store.listStageTasks(item.id);
  assert.deepEqual(stages.map(s => s.status), ['ready', 'blocked', 'blocked', 'blocked', 'blocked', 'blocked']);
  assert.equal(c.store.getGate(gate.id).status, 'superseded');
  const after = c.store.getWorkItem(item.id);
  assert.equal(after.repairRounds, 0);
  assert.equal(after.correctionCount, 1);
  assert.equal(after.status, 'running');
  assert.deepEqual(statuses(c.store, item.id), ['applied']);
});

test('a merged task is not rolled back: the correction becomes a linked task and the original keeps its control version', async t => {
  const c = harness(t);
  const item = c.store.createWorkItem({ projectId: 'p', template: 'development', title: '加导出', goal: '导出 CSV' });
  const stages = c.store.listStageTasks(item.id);
  for (const stage of stages.slice(0, 5)) {
    c.store.claimStage(stage.id, 'core', 90_000, 'worker');
    c.store.completeStage(stage.id, 'core', 'ok');
  }
  c.store.claimStage(stages[5].id, 'core', 90_000, 'worker');
  const { instruction: created } = c.store.receiveInstruction(item.id, instruction('导出加上时区'), 'admin');
  assert.notEqual(created.targetWorkItemId, item.id);
  assert.equal(created.status, 'applied');
  const original = c.store.getWorkItem(item.id);
  assert.equal(original.controlVersion, 1);
  assert.equal(original.pausedByInstruction, undefined);
  // 原任务的发布阶段照常完成
  assert.equal(c.store.completeStage(stages[5].id, 'core', 'released'), true);
  const correction = c.store.getWorkItem(created.targetWorkItemId);
  assert.equal(correction.correctsWorkItemId, item.id);
  assert.match(correction.goal, /修正要求：导出加上时区/);
  c.store.claimStage(c.store.listStageTasks(correction.id)[0].id, 'core', 90_000, 'worker');
  assert.equal(c.store.getInstruction(created.id).status, 'loaded');
});

test('a replan waits for approval after the old attempt exits; rejection resumes without the requirement', async t => {
  const c = harness(t);
  const item = c.store.createWorkItem({ projectId: 'p', template: 'standalone-test', title: 't', goal: 'g' });
  c.scheduler.start();
  await c.executor.running;
  const plan = c.scheduler.instructWorkItem(item.id, instruction('改用 GraphQL', 'replan', { mode: 'replan' }), 'admin');
  await c.scheduler.instructionsIdle();
  assert.equal(c.store.getInstruction(plan.id).status, 'awaiting_approval');
  await c.scheduler.tick();
  assert.equal(c.executor.calls.filter(call => call.stage === 'test').length, 1);

  c.scheduler.decideInstruction(item.id, plan.id, 'rejected', '范围太大', 'admin');
  await c.scheduler.runUntilIdle();
  await c.scheduler.stop();
  const rejected = c.store.getInstruction(plan.id);
  assert.equal(rejected.status, 'rejected');
  assert.equal(rejected.decisionNote, '范围太大');
  const rerun = c.executor.calls.find(call => call.stage === 'test' && call.attempt === 2);
  assert.equal(rerun.briefing.some(line => line.includes('GraphQL')), false);
  assert.equal(c.store.getWorkItem(item.id).correctionCount, 0);
  assert.throws(() => c.store.decideInstruction(item.id, plan.id, 'approved', undefined, 'admin'), /不需要审批/);
});

test('an approved replan is loaded with its own input revision', async t => {
  const c = harness(t, { executor: controllable(() => false) });
  const item = c.store.createWorkItem({ projectId: 'p', template: 'standalone-test', title: 't', goal: 'g' });
  const { instruction: plan } = c.store.receiveInstruction(item.id, instruction('改测 API', 'r', { mode: 'replan' }), 'admin');
  c.store.settleInstructions(item.id);
  assert.equal(c.store.getInstruction(plan.id).status, 'awaiting_approval');
  assert.ok(c.store.getWorkItem(item.id).pausedByInstruction);
  c.store.decideInstruction(item.id, plan.id, 'approved', undefined, 'admin');
  assert.equal(c.store.getWorkItem(item.id).pausedByInstruction, undefined);
  await c.scheduler.runUntilIdle();
  assert.equal(c.store.getInstruction(plan.id).inputRevision, 2);
  assert.ok(c.executor.calls[0].briefing.some(line => line.includes('第 2 版：改测 API')));
});

test('remote attempts are confirmed by the remote executor with the correction purpose, never by the local one', async () => {
  // PC-04：远端尝试的退出确认交给远端执行器（等守护进程回执），用途原样传过去
  const purposes = [];
  const remote = { isRemoteAttempt: async () => true, ensureStopped: async (_stage, _agent, purpose) => { purposes.push(purpose); } };
  const local = { ensureStopped: async () => { throw new Error('should not reach local'); } };
  const placed = new PlacedCliExecutor(local, remote);
  const stage = { id: 's', attempts: 1 };
  await placed.ensureStopped(stage, undefined, 'instruction');
  await placed.ensureStopped(stage, undefined, 'control');
  assert.deepEqual(purposes, ['instruction', 'control']);
});

test('stopping a task while a correction is pending supersedes its open instructions', t => {
  const c = harness(t);
  const item = c.store.createWorkItem({ projectId: 'p', template: 'standalone-test', title: 't', goal: 'g' });
  const stage = c.store.listStageTasks(item.id)[0];
  c.store.claimStage(stage.id, 'core', 90_000, 'worker');
  const { gate } = c.store.openGate({ projectId: 'p', workItemId: item.id, stageId: stage.id, gate: 'merge', subject: { prNumber: 1, prUrl: 'u', headSha: 'abc' }, objectVersion: 'abc', evidence: {} });
  c.store.markNeedsAttention(stage.id, 'core', '等待合并审批');
  const { instruction: created } = c.store.receiveInstruction(item.id, instruction(), 'admin');
  // 暂停期间管理员拒绝了门禁：任务停止，指令不再生效
  c.store.decideGate(gate.id, 'rejected', 'admin');
  assert.equal(c.store.getInstruction(created.id).status, 'superseded');
  const stopped = c.store.getWorkItem(item.id);
  assert.equal(stopped.pausedByInstruction, undefined);
  assert.ok(stopped.stoppedAt);
  assert.throws(() => c.store.receiveInstruction(item.id, instruction('再改', 'k2', { expectedControlVersion: 2 }), 'admin'), /已停止/);
});

test('claims made before the v34 migration keep working with the default control version', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'instructions-migration-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'db');
  const old = new DatabaseSync(path);
  for (const m of MIGRATIONS.filter(m => m.version <= 33)) old.exec(m.sql);
  old.exec('PRAGMA user_version=33');
  // 按旧表结构直接写入：新代码的插入语句会带上后来新增的列
  const item = { id: 'legacy-item' }, stage = { id: 'legacy-stage' };
  old.prepare("INSERT INTO work_items (id, project_id, template, title, goal, status, created_at, updated_at) VALUES (?, 'p', 'standalone-test', '旧任务', 'g', 'running', '2026-01-01', '2026-01-01')").run(item.id);
  old.prepare("INSERT INTO stage_tasks (id, work_item_id, seq, stage_key, capability, status, owner, attempts, lease_expires_at, created_at, updated_at) VALUES (?, ?, 0, 'test', 'test', 'claimed', 'core', 1, ?, '2026-01-01', '2026-01-01')")
    .run(stage.id, item.id, Date.now() + 90_000);
  old.close();
  const { db, backupPath } = openDatabase(path);
  t.after(() => db.close());
  assert.ok(backupPath);
  const store = new TaskStore(db);
  const migrated = store.getWorkItem(item.id);
  assert.equal(migrated.correctionCount, 0);
  assert.equal(store.getStageTask(stage.id).controlVersion, undefined);
  assert.deepEqual(store.listInstructions(item.id), []);
  assert.equal(store.completeStage(stage.id, 'core', 'ok'), true);
});

test('HTTP: posting an instruction returns 202 with the detail; conflicts are 409; decisions use the instruction id', async t => {
  const c = harness(t, { executor: controllable(() => false) });
  const request = await c.api();
  const item = c.store.createWorkItem({ projectId: 'p', template: 'standalone-test', title: 't', goal: 'g' });
  const path = `/work-items/${item.id}/instructions`;
  assert.equal((await request(path, { body: 'x' })).status, 400);
  const accepted = await request(path, instruction('只改登录', 'k1', { mode: 'replan' }));
  assert.equal(accepted.status, 202);
  const body = await accepted.json();
  assert.equal(body.instruction.mode, 'replan');
  WorkItemDetailSchema.parse(body.workItem);
  assert.equal(body.workItem.instructions.length, 1);
  const conflict = await request(path, instruction('别的', 'k2'));
  assert.equal(conflict.status, 409);
  assert.match((await conflict.json()).error, /控制版本 2/);
  assert.equal((await request(`/work-items/missing/instructions`, instruction())).status, 404);
  await c.scheduler.instructionsIdle();
  const decided = await request(`${path}/${body.instruction.id}/decision`, { decision: 'approved' });
  assert.equal(decided.status, 200);
  const detail = WorkItemDetailSchema.parse(await decided.json());
  // 批准后调度器可能已经认领：已应用或已载入都说明要求以第 2 版生效
  assert.ok(['applied', 'loaded'].includes(detail.instructions[0].status));
  assert.equal(detail.instructions[0].inputRevision, 2);
  assert.equal((await request(`${path}/${body.instruction.id}/decision`, { decision: 'approved' })).status, 409);
  const doc = buildOpenApiDocument('test');
  assert.ok(doc.paths['/api/v1/work-items/{id}/instructions'].post);
  assert.ok(doc.paths['/api/v1/work-items/{id}/instructions/{instructionId}/decision'].post);
});

test('old attempt identity cannot borrow a new claim even with the same owner', t => {
  const c = harness(t);
  const item = c.store.createWorkItem({ projectId: 'p', template: 'standalone-test', title: 't', goal: 'g' });
  const old = c.store.claimStage(c.store.listStageTasks(item.id)[0].id, 'core', 90_000, 'worker');
  c.store.receiveInstruction(item.id, instruction(), 'admin');
  c.store.settleInstructions(item.id);
  const current = c.store.claimStage(old.id, 'core', 90_000, 'worker');
  assert.throws(() => assertCurrentAttempt(c.store, old), /取代/);
  assert.doesNotThrow(() => assertCurrentAttempt(c.store, current));
  for (const ref of [old, old.id]) {
    assert.equal(c.store.completeStage(ref, 'core', 'OLD RESULT'), false);
    assert.equal(c.store.failStage(ref, 'core', 'old failure'), false);
    assert.equal(c.store.markNeedsAttention(ref, 'core', 'old attention'), false);
    assert.equal(c.store.releaseStage(ref, 'core'), false);
    assert.equal(c.store.reworkFromStage(ref, 'core', 'old rework', 2).kind, 'not-owner');
  }
  assert.equal(c.store.getStageTask(old.id).status, 'claimed');
  const events = c.store.listWorkItemEvents(item.id).filter(e => e.type === 'stage_task.stale_result');
  assert.ok(events.slice(0, 5).every(e => e.payload.attempt === old.attempts));
  assert.equal(c.store.completeStage(current, 'core', 'new result'), true);
});

for (const phase of ['merged', 'completed']) for (const decision of ['approved', 'rejected']) {
  test(`${phase} replan blocks its linked task until ${decision}, preserving original release`, t => {
    const c = harness(t);
    const item = c.store.createWorkItem({ projectId: 'p', template: 'development', title: 't', goal: 'g' });
    for (const stage of c.store.listStageTasks(item.id).slice(0, phase === 'merged' ? 5 : 6)) {
      const claim = c.store.claimStage(stage.id, 'core', 90_000, 'worker');
      c.store.completeStage(claim, 'core', 'done');
    }
    const received = c.store.receiveInstruction(item.id, instruction('改用 GraphQL', 'replan', { mode: 'replan' }), 'admin').instruction;
    assert.equal(received.status, 'awaiting_approval');
    assert.equal(received.inputRevision, undefined);
    const first = c.store.listStageTasks(received.targetWorkItemId)[0];
    assert.equal(c.store.claimStage(first.id, 'core', 90_000, 'worker'), undefined);
    assert.throws(() => c.store.receiveInstruction(received.targetWorkItemId, instruction('补充约束'), 'admin'), /等待来源要求/);
    assert.equal(c.store.getWorkItem(item.id).pausedByInstruction, undefined);
    assert.equal(c.store.receiveInstruction(item.id, instruction('改用 GraphQL', 'replan', { mode: 'replan' }), 'admin').instruction.id, received.id);
    c.store.decideInstruction(item.id, received.id, decision, undefined, 'admin');
    const claimed = c.store.claimStage(first.id, 'core', 90_000, 'worker');
    assert.equal(!!claimed, decision === 'approved');
    assert.equal(c.store.getInstruction(received.id).status, decision === 'approved' ? 'loaded' : 'rejected');
    if (phase === 'merged') {
      const release = c.store.listStageTasks(item.id)[5];
      assert.ok(c.store.claimStage(release.id, 'core', 90_000, 'worker'));
    }
  });
}

test('notifications: a replan awaiting approval and an unconfirmed exit each become one decision notification', async t => {
  const { notificationFor } = await import('../src/task-center/notifier.ts');
  const c = harness(t);
  const item = c.store.createWorkItem({ projectId: 'p', template: 'standalone-test', title: '修登录', goal: 'g' });
  const { instruction: plan } = c.store.receiveInstruction(item.id, instruction('改用 GraphQL', 'r', { mode: 'replan' }), 'admin');
  c.store.noteInstructionExit(item.id, 'Docker 查询失败');
  c.store.noteInstructionExit(item.id, 'Docker 查询失败');
  c.store.settleInstructions(item.id);
  const notes = c.store.listEventsAfter(0).map(event => notificationFor(event, c.store)).filter(Boolean);
  const keys = notes.map(n => n.key);
  assert.ok(keys.includes(`instruction:${plan.id}`));
  // 事件发生时已不再 pausing：按数据库当前状态判断，不再提醒退出问题
  assert.ok(!keys.includes(`instruction-exit:${plan.id}`));
  assert.equal(notes.find(n => n.key === `instruction:${plan.id}`).kind, 'decision');

  const other = c.store.createWorkItem({ projectId: 'p', template: 'standalone-test', title: '另一个', goal: 'g' });
  const { instruction: stuck } = c.store.receiveInstruction(other.id, instruction(), 'admin');
  const seq = c.store.latestEventSeq();
  c.store.noteInstructionExit(other.id, 'Docker 查询失败');
  const exit = c.store.listEventsAfter(seq).map(event => notificationFor(event, c.store)).filter(Boolean);
  assert.deepEqual(exit.map(n => n.key), [`instruction-exit:${stuck.id}`]);
});

test('HTTP: pending replans are listed for the inbox', async t => {
  const c = harness(t, { executor: controllable(() => false) });
  const request = await c.api();
  const item = c.store.createWorkItem({ projectId: 'p', template: 'standalone-test', title: 't', goal: 'g' });
  const { instruction: plan } = c.store.receiveInstruction(item.id, instruction('改用 GraphQL', 'r', { mode: 'replan' }), 'admin');
  assert.deepEqual((await (await request('/instructions')).json()).instructions, []);
  c.store.settleInstructions(item.id);
  const listed = (await (await request('/instructions')).json()).instructions;
  assert.deepEqual(listed.map(i => i.id), [plan.id]);
  assert.equal((await request('/instructions?status=nope')).status, 400);
});
