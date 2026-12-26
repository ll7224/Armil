import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { processAlive } from '../src/task-center/process-identity.ts';
import { parseTaskCenterConfig } from '../src/task-center/config.ts';
import { openDatabase } from '../src/task-center/db.ts';
import { TaskStore } from '../src/task-center/store.ts';
import { AgentRegistry } from '../src/task-center/agents.ts';
import { TaskScheduler } from '../src/task-center/scheduler.ts';
import { LocalStageExecutor } from '../src/task-center/local-executor.ts';
import { AdminTokenStore } from '../src/task-center/auth.ts';
import { createTaskCenterServer } from '../src/task-center/http.ts';
import { CockpitSchema } from '../src/task-center/api-contract.ts';
import { agyTranscriptLastStep, agyTranscriptPath, parseAgySessionRounds, parseAgyTranscriptRounds } from '../src/task-center/agy-live.ts';

const ndjson = records => records.map(record => JSON.stringify(record)).join('\n');

test('agy terminal transcript preserves tool steps and uses only the final planner response as its conclusion', () => {
  const record = (type, step_index, content, extra = {}) => ({ type, step_index, content, created_at: '2026-11-20T02:00:00Z', status: 'DONE', ...extra });
  const records = [
    record('USER_INPUT', 0, '<USER_REQUEST>检查并修改</USER_REQUEST>\n<ADDITIONAL_METADATA>隐藏元数据</ADDITIONAL_METADATA>'),
    record('PLANNER_RESPONSE', 1, '先读取文件。', { tool_calls: [{ name: 'read_file', args: { Path: 'README.md' } }] }),
    record('GENERIC', 2, '原始正文'),
    record('PLANNER_RESPONSE', 3, '现在修改。', { tool_calls: [{ name: 'write_file', args: { Path: 'README.md', Content: '修复后' } }] }),
    record('GENERIC', 4, 'Created file.'),
    record('SYSTEM_MESSAGE', 5, '内部说明不属于 Agent 回复'),
    record('PLANNER_RESPONSE', 6, '已修好。\n状态：完成'),
    record('USER_INPUT', 7, '没有 XML 标签的普通输入'),
    record('PLANNER_RESPONSE', 8, '这个文件应放在哪里？\n状态：等你回答'),
  ];
  const rounds = parseAgyTranscriptRounds(ndjson(records));
  assert.equal(agyTranscriptLastStep(ndjson(records)), 8);
  assert.equal(rounds.length, 2);
  assert.deepEqual(rounds.map(round => [round.state, round.source]), [['review', 'terminal'], ['question', 'terminal']]);
  assert.equal(rounds[0].inputs[0].text, '检查并修改');
  assert.equal(rounds[1].inputs[0].text, '没有 XML 标签的普通输入');
  assert.equal(rounds[0].conclusion, '已修好。');
  assert.deepEqual(rounds[0].steps.map(step => step.kind), ['text', 'read', 'text', 'edit']);
  assert.deepEqual(rounds[0].steps.filter(step => step.kind !== 'text').map(step => [step.input, step.output, step.status]), [
    [{ Path: 'README.md' }, '原始正文', 'ok'], [{ Path: 'README.md', Content: '修复后' }, 'Created file.', 'ok'],
  ]);
  assert.equal(rounds[1].conclusion, '这个文件应放在哪里？');
  assert.deepEqual(rounds[1].steps, [], 'the conclusion is not duplicated inside the collapsed process');
});

test('agy transcript windows exclude old rounds, untimed user messages, and new cockpit records', () => {
  const record = (type, step_index, created_at, content) => ({ type, step_index, created_at, content, status: 'DONE' });
  const records = [
    record('USER_INPUT', 0, '2026-11-20T02:00:00Z', '旧驾驶舱输入'),
    record('PLANNER_RESPONSE', 1, '2026-11-20T02:00:00Z', '旧结论\n状态：完成'),
    record('USER_INPUT', 2, '2026-11-20T02:00:00Z', '同秒终端输入'),
    record('PLANNER_RESPONSE', 3, '2026-11-20T02:00:01Z', '终端结论\n状态：完成'),
    record('USER_INPUT', 4, undefined, '没有时间戳'),
    record('PLANNER_RESPONSE', 5, '2026-11-20T02:00:02Z', '不能串到上一轮\n状态：等你回答'),
    record('USER_INPUT', 6, '2026-11-20T02:00:03Z', '恢复后的驾驶舱输入'),
    record('PLANNER_RESPONSE', 7, '2026-11-20T02:00:04Z', '驾驶舱结论\n状态：完成'),
  ];
  const log = `null\n[]\ninvalid\n${ndjson(records)}\n{"type":`;
  const rounds = parseAgyTranscriptRounds(log, { after: '2026-11-20T02:00:00.800Z', before: '2026-11-20T02:00:02.900Z', afterStep: 1, throughStep: 5 });
  assert.deepEqual(rounds.map(round => [round.inputs[0].text, round.conclusion]), [['同秒终端输入', '终端结论']]);
  const legacy = parseAgyTranscriptRounds(log, { after: '2026-11-20T02:00:00.800Z', before: '2026-11-20T02:00:03Z' });
  assert.deepEqual(legacy, [], 'unknown user timestamps do not fabricate a terminal round');
  assert.equal(agyTranscriptLastStep('null\n[]\ninvalid'), -1);
});

test('agy ACP separates transient API retry warnings from conclusion and preserves status line detection', () => {
  const log = [
    JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 's', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '⚠ API error (attempt 3): UNAVAILABLE (code 503): No capacity available\n\n' } } } }),
    JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 's', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '全量回归通过。\n状态：完成\n' } } } }),
    JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 's', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '⚠ API error (attempt 1): UNAVAILABLE (code 503): No capacity available' } } } }),
    JSON.stringify({ jsonrpc: '2.0', id: 1, result: { stopReason: 'end_turn' } }),
  ].join('\n');
  const entries = [{ seq: 1, at: '2026-11-23T10:00:00Z', kind: 'prompt', method: 'session/prompt', text: '跑测试', line: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'session/prompt', params: { sessionId: 's', prompt: [{ type: 'text', text: '跑测试' }] } }) }];
  const { rounds } = parseAgySessionRounds(log, entries, 1);
  assert.equal(rounds.length, 1);
  assert.equal(rounds[0].state, 'review');
  assert.equal(rounds[0].conclusion, '全量回归通过。');
  assert.deepEqual(rounds[0].steps.map(s => [s.name, s.status]), [['接口重试', 'failed'], ['接口重试', 'failed']]);
});

test('agy ACP surfaces post-end_turn background wakeups immediately and keeps boundaries across later prompts', () => {
  const prompt1Line = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'session/prompt', params: { sessionId: 's', prompt: [{ type: 'text', text: '跑测试' }] } });
  const prompt1 = { seq: 1, at: '2026-11-23T10:00:00Z', kind: 'prompt', method: 'session/prompt', text: '跑测试', line: prompt1Line, logOffset: 0 };
  const initialLines = [
    JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 's', update: { sessionUpdate: 'tool_call', toolCallId: 'bg-1', kind: 'execute', title: 'pnpm test', rawInput: { CommandLine: 'pnpm test', WaitMsBeforeAsync: 500 }, status: 'in_progress' } } }),
    JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 's', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '正在等待测试。\n状态：完成' } } } }),
    JSON.stringify({ jsonrpc: '2.0', id: 1, result: { stopReason: 'end_turn' } }),
  ];
  const initialLog = `${initialLines.join('\n')}\n`;
  let parsed = parseAgySessionRounds(initialLog, [prompt1], 1);
  assert.equal(parsed.rounds.length, 1);
  assert.equal(parsed.rounds[0].state, 'review');
  assert.equal(parsed.rounds[0].conclusion, '正在等待测试。');
  assert.equal(parsed.rounds[0].steps[0].status, 'running');

  // Trailing API retry warning alone after end_turn preserves state & records the warning step.
  const retryAfterTurn = `${initialLog}${JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 's', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '\n⚠ API error (attempt 1): UNAVAILABLE (code 503): No capacity available\n' } } } })}\n`;
  parsed = parseAgySessionRounds(retryAfterTurn, [prompt1], 1);
  assert.equal(parsed.rounds[0].state, 'review');
  assert.equal(parsed.rounds[0].conclusion, '正在等待测试。');
  assert.equal(parsed.rounds[0].steps.at(-1)?.name, '接口重试');

  // Background task completes and wakes up the agent with no follow-up user prompt yet.
  const wakeupLines = [
    JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 's', update: { sessionUpdate: 'tool_call_update', toolCallId: 'bg-1', status: 'completed', rawOutput: { output: 'tests 914 pass 913', exit_code: 0 } } } }),
    JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 's', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '全量回归已通过。\n状态：完成' } } } }),
  ];
  const afterWakeupLog = `${retryAfterTurn}${wakeupLines.join('\n')}\n`;
  parsed = parseAgySessionRounds(afterWakeupLog, [prompt1], 1);
  assert.equal(parsed.rounds.length, 1);
  assert.equal(parsed.rounds[0].state, 'review');
  assert.equal(parsed.rounds[0].conclusion, '全量回归已通过。');
  assert.equal(parsed.rounds[0].steps[0].status, 'ok');
  assert.match(parsed.rounds[0].steps[0].output, /tests 914 pass 913/);

  // A follow-up user prompt arriving after wakeup stays strictly in round 2 even on cold full reparse.
  const offsetOfPrompt2 = Buffer.byteLength(afterWakeupLog);
  const prompt2Line = JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'session/prompt', params: { sessionId: 's', prompt: [{ type: 'text', text: '继续' }] } });
  const prompt2 = { seq: 2, at: '2026-11-23T10:02:00Z', kind: 'prompt', method: 'session/prompt', text: '继续', line: prompt2Line, logOffset: offsetOfPrompt2 };
  const withPrompt2Log = `${afterWakeupLog}${JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 's', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '好的。\n状态：完成' } } } })}\n${JSON.stringify({ jsonrpc: '2.0', id: 2, result: { stopReason: 'end_turn' } })}\n`;
  parsed = parseAgySessionRounds(withPrompt2Log, [prompt1, prompt2], 2);
  assert.equal(parsed.rounds.length, 2);
  assert.equal(parsed.rounds[0].conclusion, '全量回归已通过。');
  assert.equal(parsed.rounds[0].steps[0].status, 'ok');
  assert.equal(parsed.rounds[1].conclusion, '好的。');
});

const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
async function until(fn, timeout = 30_000) {
  const deadline = Date.now() + timeout;
  for (;;) {
    const value = await fn();
    if (value) return value;
    if (Date.now() > deadline) throw new Error('Timed out waiting for agy cockpit state');
    await new Promise(resolve => setTimeout(resolve, 25));
  }
}

function harness(t, extra = {}) {
  const root = mkdtempSync(join(tmpdir(), 'agy-cockpit-'));
  const home = join(root, 'home'); mkdirSync(home);
  const source = join(root, 'source'); mkdirSync(source);
  git(source, 'init'); git(source, 'config', 'user.email', 'probe@example.invalid'); git(source, 'config', 'user.name', 'agy probe');
  writeFileSync(join(source, 'README.md'), 'original\n'); git(source, 'add', '.'); git(source, 'commit', '-m', 'fixture');
  const config = parseTaskCenterConfig({ executor: 'local', dataDir: join(root, 'data'), projects: [{ id: 'p', name: 'P', workspaceDir: source, maxConcurrency: 1 }],
    agents: [{ id: 'agy', role: 'agy', capabilities: ['develop'], engine: 'agy', provider: 'google', model: extra.agentModel ?? 'default', projects: ['p'] }] }, root);
  const { db } = openDatabase(join(root, 'core.db'));
  const store = new TaskStore(db);
  const agents = new AgentRegistry(config.agents, config.projects, [], { GEMINI_API_KEY: 'fake-key' }, true);
  const localOptions = { dataDir: config.dataDir, worktreeDir: join(root, 'worktrees'),
    agyCommand: [process.execPath, resolve('tests/fixtures/agy-acp.cjs')], env: { HOME: home, GEMINI_API_KEY: 'fake-key' } };
  const local = new LocalStageExecutor(localOptions);
  const item = store.createWorkItem({ projectId: 'p', template: 'session', title: 'agy ACP', goal: '完成一轮 agy 工作',
    ...(extra.workItemModel ? { model: extra.workItemModel } : {}), requestedAgents: { develop: 'agy' } });
  const stageId = store.listStageTasks(item.id)[0].id;
  const scheduler = new TaskScheduler(store, local, config.projects, { owner: 'agy-core', agents, leaseMs: 30_000, pollIntervalMs: 20, globalConcurrency: 1 });
  t.after(async () => { await scheduler.stop(); const stage = store.getStageTask(stageId); if (stage) await local.ensureStopped(stage).catch(() => {}); db.close(); rmSync(root, { recursive: true, force: true, maxRetries: 3 }); });
  return { root, home, localOptions, config, db, store, agents, local, scheduler, item, stageId };
}

test('agy ACP cockpit creates rounds, answers permission, cancels one turn, and changes unified modes', async t => {
  const h = harness(t);
  h.scheduler.start();
  await until(() => h.local.session(h.store.getStageTask(h.stageId)).state === 'review');
  let session = h.local.session(h.store.getStageTask(h.stageId));
  assert.equal(session.permissionMode, 'auto');
  assert.equal(session.model.requested, 'default');
  assert.equal(session.model.value, 'gemini-acp-fixture');
  assert.equal(session.model.source, 'acp');
  assert.equal(session.model.switchable, true);
  assert.ok(session.model.options.some(opt => opt.value === 'gemini-4-neon'));
  assert.equal(session.rounds[0].state, 'review');
  assert.match(session.rounds[0].conclusion, /agy 第 1 轮完成/);
  assert.deepEqual(session.rounds[0].steps, [], 'the final reply is shown once as the conclusion');
  assert.ok(session.sessionId);

  await h.local.setPermissionMode(h.store.getStageTask(h.stageId), 'default', 'admin');
  await until(() => h.local.session(h.store.getStageTask(h.stageId)).permissionMode === 'default');
  await h.local.sendInput(h.store.getStageTask(h.stageId), '普通追加', 'admin');
  await until(() => h.local.session(h.store.getStageTask(h.stageId)).rounds.length === 2 && h.local.session(h.store.getStageTask(h.stageId)).state === 'review');
  session = h.local.session(h.store.getStageTask(h.stageId));
  assert.equal(session.model.value, 'gemini-acp-updated-fixture');
  assert.equal(session.model.source, 'acp');

  await h.local.sendInput(h.store.getStageTask(h.stageId), '审批写文件', 'admin');
  const approval = await until(() => h.local.session(h.store.getStageTask(h.stageId)).approvals.find(item => item.status === 'pending'));
  await h.local.decide(h.store.getStageTask(h.stageId), approval.id, true, 'admin');
  await until(() => existsSync(join(h.local.session(h.store.getStageTask(h.stageId)).worktree, 'approved-3.txt')));
  assert.equal(readFileSync(join(h.local.session(h.store.getStageTask(h.stageId)).worktree, 'approved-3.txt'), 'utf8'), 'executed');

  await h.local.sendInput(h.store.getStageTask(h.stageId), '审批拒绝', 'admin');
  const denied = await until(() => h.local.session(h.store.getStageTask(h.stageId)).approvals.find(item => item.id !== approval.id && item.status === 'pending'));
  await h.local.decide(h.store.getStageTask(h.stageId), denied.id, false, 'admin', '不允许写入');
  await until(() => h.local.session(h.store.getStageTask(h.stageId)).rounds.length === 4 && h.local.session(h.store.getStageTask(h.stageId)).state === 'review');
  assert.equal(existsSync(join(h.local.session(h.store.getStageTask(h.stageId)).worktree, 'approved-4.txt')), false);

  // 切到全量放开后，后续工具权限由宿主自动放行，不产生待审批卡片；切回逐项询问依然可恢复询问。
  const approvalsBeforeBypass = h.local.session(h.store.getStageTask(h.stageId)).approvals.length;
  await h.local.setPermissionMode(h.store.getStageTask(h.stageId), 'bypassPermissions', 'admin');
  await until(() => h.local.session(h.store.getStageTask(h.stageId)).permissionMode === 'bypassPermissions');
  await h.local.sendInput(h.store.getStageTask(h.stageId), '审批自动放行', 'admin');
  await until(() => h.local.session(h.store.getStageTask(h.stageId)).rounds.length === 5 && h.local.session(h.store.getStageTask(h.stageId)).state === 'review');
  assert.equal(readFileSync(join(h.local.session(h.store.getStageTask(h.stageId)).worktree, 'approved-5.txt'), 'utf8'), 'executed');
  assert.equal(h.local.session(h.store.getStageTask(h.stageId)).approvals.length, approvalsBeforeBypass);

  await h.local.setPermissionMode(h.store.getStageTask(h.stageId), 'default', 'admin');
  await until(() => h.local.session(h.store.getStageTask(h.stageId)).permissionMode === 'default');
  await h.local.sendInput(h.store.getStageTask(h.stageId), '切回询问后审批', 'admin');
  await until(() => h.local.session(h.store.getStageTask(h.stageId)).approvals.some(item => item.status === 'pending'));
  await h.local.setPermissionMode(h.store.getStageTask(h.stageId), 'bypassPermissions', 'admin');
  await until(() => h.local.session(h.store.getStageTask(h.stageId)).rounds.length === 6 && h.local.session(h.store.getStageTask(h.stageId)).state === 'review');
  assert.equal(readFileSync(join(h.local.session(h.store.getStageTask(h.stageId)).worktree, 'approved-6.txt'), 'utf8'), 'executed');

  await h.local.sendInput(h.store.getStageTask(h.stageId), '长任务', 'admin');
  await until(() => h.local.session(h.store.getStageTask(h.stageId)).state === 'running');
  const receipt = JSON.parse(readFileSync(join(h.config.dataDir, 'control', `${h.stageId}-a1`, 'receipts', 'state.json'), 'utf8'));
  await h.local.interrupt(h.store.getStageTask(h.stageId), 'admin');
  await until(() => h.local.session(h.store.getStageTask(h.stageId)).rounds.some(round => round.inputs.some(input => input.text.includes('长任务')) && round.state === 'interrupted'));
  assert.ok(processAlive(receipt.pid), 'ACP process remains alive after session/cancel');
  await h.local.sendInput(h.store.getStageTask(h.stageId), '取消后继续', 'admin');
  await until(() => h.local.session(h.store.getStageTask(h.stageId)).rounds.at(-1)?.state === 'review');
});

test('agy ACP reloads the same session after the relay stops', async t => {
  const h = harness(t);
  h.scheduler.start();
  await until(() => h.local.session(h.store.getStageTask(h.stageId)).state === 'review');
  const before = h.local.session(h.store.getStageTask(h.stageId));
  const recordPath = join(h.config.dataDir, 'control', `${h.stageId}-a1`, 'local.json');
  const record = JSON.parse(readFileSync(recordPath, 'utf8'));
  assert.equal(record.engine, 'agy');
  assert.equal(before.sessionId, 'agy-fixture-session');
  assert.equal(before.model.value, 'gemini-acp-fixture');
  assert.equal(before.model.source, 'acp');
  const receipt = JSON.parse(readFileSync(join(h.config.dataDir, 'control', `${h.stageId}-a1`, 'receipts', 'state.json'), 'utf8'));
  process.kill(record.relayPid, 'SIGTERM');
  // needs_attention 可能先于旧进程退出；两者都已停止才满足安全续接的前提。
  await until(() => h.store.getStageTask(h.stageId).status === 'needs_attention'
    && !processAlive(record.relayPid) && !processAlive(receipt.pid));
  assert.deepEqual(await h.local.resumeState(h.store.getStageTask(h.stageId)), { available: true });
  await h.scheduler.controlWorkItem(h.item.id, 'resume', { stageId: h.stageId, attempt: 1 }, 'admin');
  await until(() => h.store.getStageTask(h.stageId).attempts === 2 && h.store.getStageTask(h.stageId).status === 'claimed');
  const resumed = h.store.getStageTask(h.stageId);
  assert.equal(h.local.session(resumed).sessionId, 'agy-fixture-session');
  await until(async () => (await h.local.liveState(resumed)).available);
  assert.equal(h.local.session(resumed).model.value, 'gemini-acp-fixture');
  assert.equal(h.local.session(resumed).model.source, 'acp');
  await h.local.sendInput(resumed, '恢复后继续', 'admin');
  await until(() => h.local.session(h.store.getStageTask(h.stageId)).rounds.length === 2 && h.local.session(h.store.getStageTask(h.stageId)).rounds.at(-1)?.state === 'review');
  assert.equal(h.local.session(h.store.getStageTask(h.stageId)).rounds.at(-1).inputs[0].text.includes('恢复后继续'), true);
});

test('agy core restart retains the running ACP process and exposes queued input until its own turn', async t => {
  const h = harness(t);
  h.scheduler.start();
  await until(() => h.local.session(h.store.getStageTask(h.stageId)).state === 'review');
  await h.local.sendInput(h.store.getStageTask(h.stageId), '长任务：重启期间继续', 'admin');
  await until(() => h.local.session(h.store.getStageTask(h.stageId)).rounds.at(-1)?.state === 'running');
  const receiptPath = join(h.config.dataDir, 'control', `${h.stageId}-a1`, 'receipts', 'state.json');
  const originalPid = JSON.parse(readFileSync(receiptPath, 'utf8')).pid;
  await h.scheduler.stop();
  assert.ok(processAlive(originalPid));
  const local = new LocalStageExecutor(h.localOptions);
  const scheduler = new TaskScheduler(h.store, local, h.config.projects, { owner: 'agy-core-restarted', agents: h.agents, leaseMs: 30_000, pollIntervalMs: 20, globalConcurrency: 1 });
  try {
    scheduler.start();
    await until(() => h.store.getStageTask(h.stageId).owner === 'agy-core-restarted');
    const stage = h.store.getStageTask(h.stageId);
    assert.equal(stage.attempts, 1);
    assert.equal(JSON.parse(readFileSync(receiptPath, 'utf8')).pid, originalPid);
    await local.sendInput(stage, '排队等待下一轮', 'admin');
    const queued = local.session(stage);
    assert.equal(queued.state, 'running');
    assert.equal(queued.canAccept, false);
    assert.equal(queued.pendingInputs.at(-1)?.text, '排队等待下一轮');
    await local.interrupt(stage, 'admin');
    await until(() => local.session(h.store.getStageTask(h.stageId)).rounds.length === 3 && local.session(h.store.getStageTask(h.stageId)).state === 'review');
    const session = local.session(h.store.getStageTask(h.stageId));
    assert.deepEqual(session.rounds.map(round => round.state), ['review', 'interrupted', 'review']);
    assert.equal(session.rounds[2].inputs[0].text, '排队等待下一轮');
    assert.deepEqual(session.pendingInputs, []);
    local.accept(h.store.getStageTask(h.stageId));
    await until(() => h.store.getWorkItem(h.item.id).status === 'completed');
  } finally { await scheduler.stop(); }
});

test('agy escape imports terminal steps once across same-second handoff and resume boundaries', async t => {
  const h = harness(t);
  h.scheduler.start();
  await until(() => h.local.session(h.store.getStageTask(h.stageId)).state === 'review');
  const stage = h.store.getStageTask(h.stageId);
  const before = h.local.session(stage);
  const transcript = agyTranscriptPath(h.home, before.sessionId);
  mkdirSync(resolve(transcript, '..'), { recursive: true });
  const at = new Date(Math.floor(Date.now() / 1000) * 1000).toISOString().replace('.000Z', 'Z');
  const record = (type, step_index, content) => ({ type, step_index, content, created_at: at, status: 'DONE' });
  const records = [record('USER_INPUT', 0, '旧驾驶舱输入'), record('PLANNER_RESPONSE', 1, '旧结论\n状态：完成')];
  writeFileSync(transcript, `${ndjson(records)}\n`);
  const escaped = await h.local.escape(stage, 'now', 'admin');
  assert.equal(escaped.pending, false);
  assert.match(escaped.command, /agy --conversation agy-fixture-session/);
  await until(() => h.store.getStageTask(h.stageId).status === 'needs_attention');
  const controlDir = join(h.config.dataDir, 'control', `${h.stageId}-a1`);
  const handedOff = JSON.parse(readFileSync(join(controlDir, 'local.json'), 'utf8'));
  assert.equal(handedOff.handoffTranscriptStep, 1);
  records.push(record('USER_INPUT', 2, '<USER_REQUEST>终端继续</USER_REQUEST>'), record('PLANNER_RESPONSE', 3, '继续需要确认\n状态：等你回答'),
    record('USER_INPUT', 4, '终端继续'), record('PLANNER_RESPONSE', 5, '终端完成\n状态：完成'));
  writeFileSync(transcript, `${ndjson(records)}\n`);
  assert.deepEqual(h.local.session(h.store.getStageTask(h.stageId)).rounds.map(round => round.source ?? 'cockpit'), ['cockpit', 'terminal', 'terminal']);
  // This inert process only reproduces the argv of the supported terminal escape
  // command. It never opens a model, transcript, or conversation database.
  const external = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)', '--', 'agy', '--conversation', before.sessionId], { stdio: 'ignore' });
  const externalExited = new Promise(resolve => external.once('exit', resolve));
  t.after(async () => { if (!external.killed) external.kill('SIGTERM'); await externalExited; });
  await new Promise((resolve, reject) => { external.once('spawn', resolve); external.once('error', reject); });
  const blocked = await h.local.resumeState(h.store.getStageTask(h.stageId));
  assert.equal(blocked.available, false);
  assert.match(blocked.reason, /仍在终端/);
  external.kill('SIGTERM');
  await externalExited;
  await h.scheduler.controlWorkItem(h.item.id, 'resume', { stageId: h.stageId, attempt: 1 }, 'admin');
  await until(() => h.store.getStageTask(h.stageId).attempts === 2 && h.store.getStageTask(h.stageId).status === 'claimed');
  await until(async () => (await h.local.liveState(h.store.getStageTask(h.stageId))).available);
  const resumedRecord = JSON.parse(readFileSync(join(h.config.dataDir, 'control', `${h.stageId}-a2`, 'local.json'), 'utf8'));
  assert.equal(resumedRecord.resumedTranscriptStep, 5);
  records.push(record('USER_INPUT', 6, '接回后写入 transcript 的驾驶舱输入'), record('PLANNER_RESPONSE', 7, '不得再次补读\n状态：完成'));
  writeFileSync(transcript, `${ndjson(records)}\n`);
  await h.local.sendInput(h.store.getStageTask(h.stageId), '驾驶舱继续', 'admin');
  await until(() => h.local.session(h.store.getStageTask(h.stageId)).rounds.length === 4 && h.local.session(h.store.getStageTask(h.stageId)).state === 'review');
  const session = h.local.session(h.store.getStageTask(h.stageId));
  assert.deepEqual(session.rounds.map(round => round.source ?? 'cockpit'), ['cockpit', 'terminal', 'terminal', 'cockpit']);
  assert.deepEqual(session.rounds.slice(1, 3).map(round => round.inputs[0].text), ['终端继续', '终端继续'], 'identical inputs in the same second remain two separate rounds');
  assert.equal(session.rounds[2].conclusion, '终端完成');
  assert.equal(session.rounds.at(-1).inputs[0].text, '驾驶舱继续');
  assert.equal(session.worktree, before.worktree);
  assert.equal(session.sessionId, before.sessionId);
});

test('agy resume refuses an external ACP process holding the conversation database', { skip: process.platform !== 'darwin' }, async t => {
  const h = harness(t);
  h.scheduler.start();
  await until(() => h.local.session(h.store.getStageTask(h.stageId)).state === 'review');
  const stage = h.store.getStageTask(h.stageId);
  await h.local.escape(stage, 'now', 'admin');
  await until(() => h.store.getStageTask(h.stageId).status === 'needs_attention');
  const databaseDir = join(h.home, '.gemini', 'antigravity-cli', 'conversations');
  mkdirSync(databaseDir, { recursive: true });
  const database = join(databaseDir, `${h.local.session(h.store.getStageTask(h.stageId)).sessionId}.db`);
  writeFileSync(database, 'fixture database');
  const holder = spawn(process.execPath, ['-e', 'const fs = require("node:fs"); const fd = fs.openSync(process.argv[1], "r+"); setInterval(() => {}, 1000);', database], { stdio: 'ignore' });
  const holderExited = new Promise(resolve => holder.once('exit', resolve));
  t.after(async () => { if (holder.exitCode === null) holder.kill('SIGTERM'); await holderExited; });
  await until(() => processAlive(holder.pid));
  const blocked = await h.local.resumeState(h.store.getStageTask(h.stageId));
  assert.equal(blocked.available, false);
  assert.match(blocked.reason, /数据库仍被其他进程打开/);
  holder.kill('SIGTERM');
  await holderExited;
  assert.deepEqual(await h.local.resumeState(h.store.getStageTask(h.stageId)), { available: true });
});

test('agy resume ignores read-only database readers such as the Antigravity hub language server, but not a writable sidecar handle', { skip: process.platform !== 'darwin' }, async t => {
  // 2026-11-26：Antigravity 桌面 App 的 language_server（--subclient_type hub）以只读方式（lsof 的 FD 为 12r）
  // 打开全部 agy 会话数据库，驾驶舱因此把所有休眠 / 中断的 agy 会话都判成「不能续接」，输入框被禁用。
  const h = harness(t);
  h.scheduler.start();
  await until(() => h.local.session(h.store.getStageTask(h.stageId)).state === 'review');
  await h.local.escape(h.store.getStageTask(h.stageId), 'now', 'admin');
  await until(() => h.store.getStageTask(h.stageId).status === 'needs_attention');
  const stage = h.store.getStageTask(h.stageId);
  const databaseDir = join(h.home, '.gemini', 'antigravity-cli', 'conversations');
  mkdirSync(databaseDir, { recursive: true });
  const sid = h.local.session(stage).sessionId;
  const database = join(databaseDir, `${sid}.db`); const shm = join(databaseDir, `${sid}.db-shm`);
  writeFileSync(database, 'fixture database'); writeFileSync(shm, 'fixture shm');
  // 同一个进程：先只读打开 .db；收到 SIGUSR1 后再以可写方式打开 .db-shm
  const holder = spawn(process.execPath, ['-e', `const fs = require("node:fs"); fs.openSync(process.argv[1], "r"); process.on("SIGUSR1", () => { fs.openSync(process.argv[2], "r+"); console.log("writable"); }); console.log("ready"); setInterval(() => {}, 1000);`, database, shm], { stdio: ['ignore', 'pipe', 'ignore'] });
  let output = ''; holder.stdout.on('data', bytes => { output += bytes; });
  const holderExited = new Promise(resolve => holder.once('exit', resolve));
  t.after(async () => { if (holder.exitCode === null) holder.kill('SIGTERM'); await holderExited; });
  await until(() => output.includes('ready'));
  assert.deepEqual(await h.local.resumeState(stage), { available: true }, 'a read-only reader cannot write the conversation');
  const view = new LocalStageExecutor({ ...h.localOptions, resumeViewCacheTtlMs: 30 });
  view.session(stage);
  await until(() => view.session(stage).resume?.available === true);
  holder.kill('SIGUSR1');
  await until(() => output.includes('writable'));
  const blocked = await h.local.resumeState(stage);
  assert.equal(blocked.available, false, 'the same process with a writable sidecar is still a writer');
  assert.match(blocked.reason, /数据库仍被其他进程打开/);
  await until(() => view.session(stage).resume?.available === false);
});

test('agy session() polling avoids synchronous lsof event-loop stalls while catching wal-only DB holders and keeping resumeState() fresh', { skip: process.platform !== 'darwin' }, async t => {
  const h = harness(t);
  h.scheduler.start();
  await until(() => h.local.session(h.store.getStageTask(h.stageId)).state === 'review');
  const stage = h.store.getStageTask(h.stageId);
  await h.local.escape(stage, 'now', 'admin');
  await until(() => h.store.getStageTask(h.stageId).status === 'needs_attention');

  const settledStage = h.store.getStageTask(h.stageId);
  const sid = h.local.session(settledStage).sessionId;
  const databaseDir = join(h.home, '.gemini', 'antigravity-cli', 'conversations');
  mkdirSync(databaseDir, { recursive: true });
  const dbPath = join(databaseDir, `${sid}.db`);
  const walPath = join(databaseDir, `${sid}.db-wal`);
  const shmPath = join(databaseDir, `${sid}.db-shm`);
  writeFileSync(dbPath, 'fixture db');
  writeFileSync(walPath, 'fixture wal');
  writeFileSync(shmPath, 'fixture shm');

  // 1. Repeated session() polling (like 1.5s cockpit snapshots) must stay non-blocking (< 150ms for 20 polls),
  // rather than blocking the event loop on 20 * 3 synchronous lsof calls (~10-20s).
  const start = performance.now();
  for (let i = 0; i < 20; i++) h.local.session(settledStage);
  const elapsedMs = performance.now() - start;
  assert.ok(elapsedMs < 150, `20 session() polls took ${elapsedMs.toFixed(1)}ms; expected non-blocking < 150ms`);

  // 2. Holding ONLY .db-wal (while .db and .db-shm are unopened, so multi-file lsof exits 1 with stdout PID)
  // must STILL be detected by fresh resumeState() immediately AND by session()'s own async background refresh.
  const walHolder = spawn(process.execPath, ['-e', 'const fs = require("node:fs"); const fd = fs.openSync(process.argv[1], "r+"); setInterval(() => {}, 1000);', walPath], { stdio: 'ignore' });
  const walExited = new Promise(resolve => walHolder.once('exit', resolve));
  t.after(async () => { if (walHolder.exitCode === null) walHolder.kill('SIGTERM'); await walExited; });
  await until(() => processAlive(walHolder.pid));

  const shortTtlLocal = new LocalStageExecutor({ ...h.localOptions, resumeViewCacheTtlMs: 30 });
  const coldPollStart = performance.now();
  shortTtlLocal.session(settledStage);
  assert.ok(performance.now() - coldPollStart < 150, 'cold session() view must not block synchronously on lsof');
  await until(() => {
    const view = shortTtlLocal.session(settledStage);
    return view.resume?.available === false && /数据库仍被其他进程打开/.test(view.resume.reason ?? '');
  });

  const blocked = await h.local.resumeState(settledStage);
  assert.equal(blocked.available, false, 'fresh resumeState() must detect a holder on .db-wal even when .db is unopened');
  assert.match(blocked.reason, /数据库仍被其他进程打开/);

  // session() view reflects the updated resume state without synchronous lsof blocking
  assert.equal(h.local.session(settledStage).resume?.available, false);

  walHolder.kill('SIGTERM');
  await walExited;
  await until(() => shortTtlLocal.session(settledStage).resume?.available === true);
  assert.deepEqual(await h.local.resumeState(settledStage), { available: true });
  assert.equal(h.local.session(settledStage).resume?.available, true);
});

test('agy running escape keeps the learned session id and changed permission mode after interrupting', async t => {
  const h = harness(t);
  h.scheduler.start();
  await until(() => h.local.session(h.store.getStageTask(h.stageId)).state === 'review');
  await h.local.setPermissionMode(h.store.getStageTask(h.stageId), 'bypassPermissions', 'admin');
  await until(() => h.local.session(h.store.getStageTask(h.stageId)).permissionMode === 'bypassPermissions');
  await h.local.sendInput(h.store.getStageTask(h.stageId), '长任务：打断后交出', 'admin');
  await until(() => h.local.session(h.store.getStageTask(h.stageId)).rounds.at(-1)?.state === 'running');
  const result = await h.local.escape(h.store.getStageTask(h.stageId), 'interrupt', 'admin');
  assert.equal(result.pending, true);
  await until(() => h.store.getStageTask(h.stageId).status === 'needs_attention');
  const session = h.local.session(h.store.getStageTask(h.stageId));
  assert.equal(session.state, 'elsewhere');
  assert.equal(session.sessionId, 'agy-fixture-session');
  assert.equal(session.permissionMode, 'bypassPermissions');
  assert.equal(session.rounds.at(-1).state, 'interrupted');
  assert.match(session.handoff.command, /agy --conversation agy-fixture-session/);
  const dir = join(h.config.dataDir, 'control', `${h.stageId}-a1`);
  const record = JSON.parse(readFileSync(join(dir, 'local.json'), 'utf8'));
  const receipt = JSON.parse(readFileSync(join(dir, 'receipts', 'state.json'), 'utf8'));
  assert.equal(record.handoffTranscriptStep, -1);
  assert.equal(processAlive(record.relayPid), false);
  assert.equal(processAlive(receipt.pid), false);
});

test('agy cockpit API exposes ACP modes and records an engine-valid mode change', async t => {
  const h = harness(t);
  const tokens = new AdminTokenStore(h.db);
  const token = tokens.issue();
  const server = createTaskCenterServer({ store: h.store, tokens, projects: h.config.projects, controls: h.scheduler, liveInput: h.local,
    cockpit: { executor: h.local, projectId: 'p', agents: h.config.agents }, engineOf: id => h.config.agents.find(agent => agent.id === id)?.engine });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); });
  const request = async (path, body) => {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api/v1${path}`, {
      method: body === undefined ? 'GET' : 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { status: response.status, body: await response.json() };
  };
  const initial = await request('/cockpit');
  CockpitSchema.parse(initial.body);
  assert.deepEqual([initial.body.agents[0].engine, initial.body.agents[0].permissionMode], ['agy', 'auto']);

  h.scheduler.start();
  await until(async () => (await h.local.liveState(h.store.getStageTask(h.stageId))).available);
  const live = await request('/cockpit');
  CockpitSchema.parse(live.body);
  assert.equal(live.body.items[0].session.model.value, 'gemini-acp-fixture');
  assert.equal(live.body.items[0].session.model.source, 'acp');
  const changed = await request(`/stages/${h.stageId}/permission-mode?attempt=1`, { mode: 'bypassPermissions' });
  assert.equal(changed.status, 202);
  assert.equal(changed.body.permissionMode, 'bypassPermissions');
  await until(() => h.local.session(h.store.getStageTask(h.stageId)).permissionMode === 'bypassPermissions');
  const modeEvent = h.store.listEventsAfter(0).find(event => event.type === 'stage_task.permission_mode');
  assert.deepEqual([modeEvent.payload.from, modeEvent.payload.to], ['auto', 'bypassPermissions']);

  const backToAsk = await request(`/stages/${h.stageId}/permission-mode?attempt=1`, { mode: 'default' });
  assert.equal(backToAsk.status, 202);
  assert.equal(backToAsk.body.permissionMode, 'default');

  const invalid = await request(`/stages/${h.stageId}/permission-mode?attempt=1`, { mode: 'dontAsk' });
  assert.equal(invalid.status, 400);

  const switched = await request(`/stages/${h.stageId}/model?attempt=1`, { model: 'gemini-4-neon' });
  assert.equal(switched.status, 202, JSON.stringify(switched.body));
  assert.equal(switched.body.model, 'gemini-4-neon');
  await until(() => h.local.session(h.store.getStageTask(h.stageId)).model.value === 'gemini-4-neon');
  const badModel = await request(`/stages/${h.stageId}/model?attempt=1`, { model: 'nonexistent-agy-model' });
  assert.equal(badModel.status, 400);
});

test('agy ACP applies initial workItem model, switches live, and surfaces -32602 errors non-fatally', async t => {
  const h = harness(t, { workItemModel: 'gemini-4-neon' });
  h.scheduler.start();
  await until(() => h.local.session(h.store.getStageTask(h.stageId)).state === 'review');
  let session = h.local.session(h.store.getStageTask(h.stageId));
  assert.equal(session.model.requested, 'gemini-4-neon');
  assert.equal(session.model.value, 'gemini-4-neon');
  assert.equal(session.model.error, undefined);

  await h.local.setModel(h.store.getStageTask(h.stageId), 'claude-opus-5-5', 'admin');
  await until(() => h.local.session(h.store.getStageTask(h.stageId)).model.value === 'claude-opus-5-5' && !h.local.session(h.store.getStageTask(h.stageId)).model.pending);
  session = h.local.session(h.store.getStageTask(h.stageId));
  assert.equal(session.model.requested, 'claude-opus-5-5');
  assert.equal(session.model.value, 'claude-opus-5-5');

  await h.local.setModel(h.store.getStageTask(h.stageId), 'broken-acp-model', 'admin');
  await until(() => h.local.session(h.store.getStageTask(h.stageId)).model.error);
  session = h.local.session(h.store.getStageTask(h.stageId));
  assert.match(session.model.error, /Unknown model ID/);
  assert.equal(session.model.requested, 'claude-opus-5-5');
  assert.equal(session.model.value, 'claude-opus-5-5');
  assert.equal(session.model.pending, undefined);

  await h.local.sendInput(h.store.getStageTask(h.stageId), '出错后继续', 'admin');
  await until(() => h.local.session(h.store.getStageTask(h.stageId)).rounds.length === 2 && h.local.session(h.store.getStageTask(h.stageId)).state === 'review');
});

test('agy ACP falls back cleanly when initial configured model is unsupported', async t => {
  const h = harness(t, { agentModel: 'gemini-test' });
  h.scheduler.start();
  await until(() => h.local.session(h.store.getStageTask(h.stageId)).state === 'review');
  const session = h.local.session(h.store.getStageTask(h.stageId));
  assert.equal(session.model.value, 'gemini-acp-fixture');
  assert.equal(session.model.requested, 'gemini-acp-fixture');
  assert.match(session.model.error, /不支持模型 gemini-test/);
});

test('agy ACP cockpit proactively reports background wakeups before any follow-up user input', async t => {
  const h = harness(t);
  h.scheduler.start();
  await until(() => h.local.session(h.store.getStageTask(h.stageId)).state === 'review');
  await h.local.sendInput(h.store.getStageTask(h.stageId), '后台唤醒', 'admin');
  await until(() => {
    const round = h.local.session(h.store.getStageTask(h.stageId)).rounds[1];
    return round?.state === 'review' && round.conclusion === '后台测试已完成，全部通过。';
  });
  let session = h.local.session(h.store.getStageTask(h.stageId));
  assert.equal(session.rounds[1].steps.some(step => step.name === '接口重试' && step.status === 'failed'), true);
  assert.equal(session.rounds[1].steps.some(step => step.id.startsWith('agy-bg-') && step.status === 'ok'), true);

  await h.local.sendInput(h.store.getStageTask(h.stageId), '普通追加', 'admin');
  await until(() => h.local.session(h.store.getStageTask(h.stageId)).rounds.length === 3 && h.local.session(h.store.getStageTask(h.stageId)).state === 'review');
  session = h.local.session(h.store.getStageTask(h.stageId));
  assert.equal(session.rounds[1].conclusion, '后台测试已完成，全部通过。');
  assert.match(session.rounds[2].conclusion, /agy 第 3 轮完成/);
});
