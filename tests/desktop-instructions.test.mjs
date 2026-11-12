import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDatabase } from '../src/task-center/db.ts';
import { TaskStore } from '../src/task-center/store.ts';
import { AdminTokenStore } from '../src/task-center/auth.ts';
import { UsageLedger } from '../src/task-center/usage-ledger.ts';
import { createTaskCenterServer } from '../src/task-center/http.ts';
import { TaskScheduler } from '../src/task-center/scheduler.ts';
import { AgentRegistry } from '../src/task-center/agents.ts';
import { CoreClient } from '../desktop/src/api.ts';
import { fromSnapshot, toCard } from '../desktop/src/board.ts';
import { toDecisions } from '../desktop/src/decisions.ts';
import { orderGroups } from '../desktop/src/lobby.ts';
import { buildTimeline } from '../desktop/src/timeline.ts';
import { canInstruct, instructionProgress, newInstructionDraft, pausedNote } from '../desktop/src/instructions.ts';
import { instructionSection, plate } from '../desktop/src/ui/detail.ts';

/** 真实核心 + 桌面 API 客户端：任务正在执行，调度器只用来接收要求，不实际执行 */
async function core(t, { ensureStopped = async () => {} } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'desktop-instructions-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { db } = openDatabase(join(dir, 'tc.db'));
  t.after(() => db.close());
  const store = new TaskStore(db);
  const project = { id: 'p', name: '项目', workspaceDir: dir, maxConcurrency: 1, models: {} };
  const registry = new AgentRegistry([], [project]);
  const executor = { run: async () => ({ output: 'ok' }), inspectInterrupted: async () => ({ kind: 'restart' }), ensureStopped };
  const scheduler = new TaskScheduler(store, executor, [project], { owner: 'core', agents: registry, leaseMs: 90_000, pollIntervalMs: 20 });
  t.after(() => scheduler.stop());
  const tokens = new AdminTokenStore(db);
  const token = tokens.issue();
  const server = createTaskCenterServer({ store, tokens, projects: [project], ledger: new UsageLedger(db), controls: scheduler });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  return { store, scheduler, client: new CoreClient(`http://127.0.0.1:${server.address().port}`, token) };
}

function running(store) {
  const item = store.createWorkItem({ projectId: 'p', template: 'standalone-test', title: '修登录', goal: 'g' });
  store.claimStage(store.listStageTasks(item.id)[0].id, 'core', 90_000);
  return item;
}

test('the desktop client sends a correction with its idempotency key and shows each recorded step', async t => {
  // 确认退出先挂起：断言完「暂停中」再放行
  let exited;
  const exit = new Promise(resolve => { exited = resolve; });
  const c = await core(t, { ensureStopped: () => exit });
  const item = running(c.store);
  const draft = { ...newInstructionDraft(() => 'key-1'), body: '不要改数据库结构' };
  const sent = await c.client.instructWorkItem(item.id, { clientKey: draft.clientKey, expectedControlVersion: 1, body: draft.body, mode: draft.mode });
  assert.equal(sent.instruction.status, 'pausing');
  // 网络重试沿用同一个键：不会产生第二条要求
  const again = await c.client.instructWorkItem(item.id, { clientKey: 'key-1', expectedControlVersion: 1, body: draft.body, mode: 'constraint' });
  assert.equal(again.instruction.id, sent.instruction.id);
  // 另一个窗口基于旧版本发送：可读的冲突
  await assert.rejects(c.client.instructWorkItem(item.id, { clientKey: 'key-2', expectedControlVersion: 1, body: '别的', mode: 'constraint' }), /控制版本 2/);

  const detail = await c.client.workItem(item.id);
  assert.equal(detail.controlVersion, 2);
  assert.equal(pausedNote(detail, detail.instructions), '暂停中：正在应用追加的要求');
  assert.match(instructionProgress(detail.instructions[0], item.id), /确认前不会开始新的尝试/);
  const html = instructionSection(detail, { draft: newInstructionDraft(() => 'k') }, false);
  assert.match(html, /正在暂停旧执行/);
  assert.match(html, /data-instruction-form/);
  assert.doesNotMatch(instructionSection(detail, { draft: newInstructionDraft(() => 'k') }, true), /data-instruction-form/);
  const card = toCard(fromSnapshot(await c.client.snapshot()).items.get(item.id));
  assert.equal(card.next, '暂停中：正在应用追加的要求');

  exited();
  await c.scheduler.instructionsIdle();
  c.store.claimStage(c.store.listStageTasks(item.id)[0].id, 'core', 90_000);
  const history = (await c.client.workItemEvents(item.id)).events;
  const texts = buildTimeline(history).map(entry => entry.text);
  assert.ok(texts.includes('追加了要求（补充约束），旧方向已挡住'));
  assert.ok(texts.includes('旧执行已退出，载入第 2 版输入'));
  assert.ok(texts.includes('第 2 次尝试带着第 2 版要求开始（尚未完成）'));
});

test('a replan waiting for approval appears in the inbox and is decided from the plate', async t => {
  const c = await core(t);
  const item = running(c.store);
  await c.client.instructWorkItem(item.id, { clientKey: 'r', expectedControlVersion: 1, body: '改用 GraphQL', mode: 'replan' });
  await c.scheduler.instructionsIdle();
  const board = fromSnapshot(await c.client.snapshot());
  const decisions = toDecisions(await c.client.pendingDecisions(), board);
  const decision = decisions.find(d => d.kind === 'instruction');
  assert.equal(decision.workItemTitle, '修登录');
  assert.match(decision.title, /改变方案：改用 GraphQL/);
  assert.deepEqual(orderGroups(decisions, board, { plans: [], suggestions: [] }, { callsign: id => id, projectName: id => id }).map(group => group.key), ['instruction']);
  const rendered = plate(decision, {}, false, 0);
  assert.match(rendered, /data-act="approve"/);
  assert.match(rendered, /data-act="reject"/);

  const decided = await c.client.decideInstruction(item.id, decision.id, 'rejected', '范围太大');
  assert.equal(decided.instructions[0].status, 'rejected');
  assert.match(instructionProgress(decided.instructions[0], item.id), /按原要求继续/);
  assert.deepEqual((await c.client.pendingDecisions()).instructions, []);
  const texts = buildTimeline((await c.client.workItemEvents(item.id)).events).map(entry => entry.text);
  assert.ok(texts.includes('旧执行已停止，改变方案等你批准'));
  assert.ok(texts.includes('拒绝了改变方案，按原要求继续'));
});

test('stopped tasks and corrections waiting on their source cannot take new requirements', () => {
  assert.equal(canInstruct({ stoppedAt: 'x' }), false);
  assert.equal(canInstruct({ pausedByInstruction: 'from-original' }, []), false);
  assert.equal(canInstruct({ pausedByInstruction: 'own' }, [{ id: 'own' }]), true);
  assert.equal(canInstruct({}), true);
});

test('stale results are shown as history only', () => {
  const entries = buildTimeline([
    { seq: 1, createdAt: 't', type: 'work_item.created', payload: { workItem: { id: 'w', title: 't', goal: 'g' }, stages: [{ id: 's', stageKey: 'test', status: 'ready', attempts: 0 }] } },
    { seq: 2, createdAt: 't', type: 'stage_task.stale_result', payload: { workItemId: 'w', stageId: 's', attempt: 1, outcome: 'completed', detail: 'late' } },
  ]);
  assert.equal(entries.at(-1).text, '阶段 测试 第 1 次执行的迟到结果已作废（只留作记录）');
  assert.equal(entries.at(-1).tone, 'quiet');
});
