import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { stageLogPath } from '../src/task-center/stage-logs.ts';
import { processAlive } from '../src/task-center/process-identity.ts';
import { parseTaskCenterConfig } from '../src/task-center/config.ts';
import { openDatabase } from '../src/task-center/db.ts';
import { TaskStore } from '../src/task-center/store.ts';
import { AgentRegistry } from '../src/task-center/agents.ts';
import { TaskScheduler } from '../src/task-center/scheduler.ts';
import { LocalStageExecutor } from '../src/task-center/local-executor.ts';
import { AdminTokenStore } from '../src/task-center/auth.ts';
import { createTaskCenterServer } from '../src/task-center/http.ts';
import { CockpitSchema, SessionSchema, TaskEventSchema } from '../src/task-center/api-contract.ts';
import { parseCodexRolloutRounds, parseCodexSessionRounds } from '../src/task-center/codex-session.ts';
import { codexApprovalLine, codexEndedRequests, codexServerRequest } from '../src/task-center/codex-live.ts';
import { approvalDetail, AttemptInbox, checkAnswers, claudeApprovalRequest, questionsOf } from '../src/task-center/live-input.ts';
import { CODEX_THREAD_STATUS_PROMPT, SESSION_STATUS_PROMPT } from '../src/task-center/session.ts';

const lines = messages => messages.map(message => JSON.stringify(message)).join('\n');
const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
async function until(check, timeout = 20_000) {
  const deadline = Date.now() + timeout;
  for (;;) { const value = await check(); if (value) return value; if (Date.now() > deadline) throw new Error('Timed out waiting for Codex cockpit'); await new Promise(resolve => setTimeout(resolve, 25)); }
}

test('Codex live rounds correlate start/steer responses, retry once, and preserve complete tool values', () => {
  const entry = (seq, method, text, extra = {}) => ({ seq, method, text, at: '2026-11-21T00:00:00Z', line: JSON.stringify({ id: seq, method, params: { input: [{ type: 'text', text }], expectedTurnId: 't1' } }), ...extra });
  const entries = [entry(1, 'turn/start', '目标', { kind: 'prompt' }), entry(2, 'turn/steer', '补充'), entry(3, 'turn/steer', '竞态输入'), entry(4, 'turn/start', '竞态输入', { kind: 'retry', retryOf: 3 }), entry(5, 'turn/start', '尚未消费')];
  const longOutput = '完整工具输出\n'.repeat(5000);
  const log = lines([
    { id: 99, result: { thread: { turns: [{ id: 'old', items: [{ type: 'agentMessage', text: '历史' }] }] } } },
    { method: 'item/completed', params: { turnId: 'old', item: { id: 'old', type: 'agentMessage', text: '不重复导入历史' } } },
    { method: 'turn/started', params: { turn: { id: 't1' } } },
    { id: 1, result: { turn: { id: 't1' } } }, { id: 2, result: { turnId: 't1' } },
    { method: 'item/started', params: { turnId: 't1', item: { id: 'tool', type: 'commandExecution', command: 'cat README.md', cwd: '/fixture', commandActions: [{ type: 'read' }], status: 'inProgress' } } },
    { method: 'item/completed', params: { turnId: 't1', item: { id: 'tool', type: 'commandExecution', command: 'cat README.md', cwd: '/fixture', commandActions: [{ type: 'read' }], status: 'completed', aggregatedOutput: longOutput, exitCode: 0 } } },
    { method: 'item/completed', params: { turnId: 't1', item: { id: 'answer', type: 'agentMessage', text: '原轮完成\n状态：完成' } } },
    { method: 'turn/completed', params: { turn: { id: 't1', status: 'completed', durationMs: 1200 } } },
    { id: 3, error: { message: 'turn already completed' } },
    { id: 4, result: { turn: { id: 't2' } } }, { method: 'turn/started', params: { turn: { id: 't2' } } },
    { method: 'item/completed', params: { turnId: 't2', item: { id: 'answer-2', type: 'agentMessage', text: '需要哪个文件？\n状态：等你回答' } } },
    { method: 'turn/completed', params: { turn: { id: 't2', status: 'completed' } } },
  ]);
  const parsed = parseCodexSessionRounds(log, entries, 5);
  assert.deepEqual(parsed.rounds.map(round => round.inputs.map(input => input.seq)), [[1, 2], [3]]);
  assert.deepEqual(parsed.rounds.map(round => round.state), ['review', 'question']);
  assert.deepEqual(parsed.rounds[0].steps[0], { kind: 'read', id: 'tool', name: 'cat README.md', input: { command: 'cat README.md', cwd: '/fixture' }, output: longOutput, status: 'ok' });
  assert.equal(parsed.rounds[0].conclusion, '原轮完成');
  assert.equal(parsed.rounds[0].durationMs, 1200);
  assert.deepEqual(parsed.pendingInputs.map(input => input.seq), [5]);
});

test('Codex live and rollout parsers normalize auto-compaction events into a single compact step', () => {
  const entry = { seq: 1, method: 'turn/start', kind: 'prompt', text: '长任务', at: '2026-11-27T00:00:00Z', line: '{}' };
  const log = lines([
    { id: 1, result: { turn: { id: 't1' } } },
    { method: 'turn/started', params: { turn: { id: 't1' } } },
    { method: 'item/started', params: { turnId: 't1', item: { id: 'cmp-1', type: 'contextCompaction', status: 'inProgress' } } },
    { method: 'item/completed', params: { turnId: 't1', item: { id: 'cmp-1', type: 'contextCompaction', status: 'completed' } } },
    { method: 'thread/compacted', params: { turnId: 't1' } },
    { method: 'item/completed', params: { turnId: 't1', item: { id: 'ans', type: 'agentMessage', text: '已继续完成\n状态：完成' } } },
    { method: 'turn/completed', params: { turn: { id: 't1', status: 'completed' } } },
  ]);
  const parsed = parseCodexSessionRounds(log, [entry], 1);
  assert.equal(parsed.rounds.length, 1);
  assert.equal(parsed.rounds[0].steps.length, 1, 'thread/compacted immediately after contextCompaction item must not duplicate');
  assert.deepEqual(parsed.rounds[0].steps[0], { kind: 'compact', id: 'cmp-1', name: '上下文已自动压缩', status: 'ok' });

  const at = n => `2026-11-27T00:00:0${n}.000Z`;
  const rollout = lines([
    { timestamp: at(1), type: 'event_msg', payload: { type: 'task_started', turn_id: 'r1' } },
    { timestamp: at(1), type: 'event_msg', payload: { type: 'item_completed', item: { type: 'UserMessage', content: [{ type: 'text', text: '继续' }] } } },
    { timestamp: at(2), type: 'event_msg', payload: { type: 'context_compacted' } },
    { timestamp: at(3), type: 'event_msg', payload: { type: 'task_complete', last_agent_message: '结束\n状态：完成' } },
  ]);
  const rolloutRounds = parseCodexRolloutRounds(rollout, at(0), at(9));
  assert.equal(rolloutRounds[0].steps.length, 1);
  assert.equal(rolloutRounds[0].steps[0].kind, 'compact');

  // Settled turn merged with rollout log must not duplicate live + rollout compact steps
  const mergedRollout = lines([
    { timestamp: at(1), type: 'event_msg', payload: { type: 'task_started', turn_id: 't1' } },
    { timestamp: at(1), type: 'event_msg', payload: { type: 'item_completed', item: { type: 'UserMessage', content: [{ type: 'text', text: '长任务' }] } } },
    { timestamp: at(2), type: 'event_msg', payload: { type: 'context_compacted' } },
    { timestamp: at(3), type: 'event_msg', payload: { type: 'task_complete', last_agent_message: '已继续完成\n状态：完成' } },
  ]);
  const merged = parseCodexSessionRounds(log, [entry], 1, mergedRollout);
  assert.equal(merged.rounds[0].steps.filter(s => s.kind === 'compact').length, 1, 'live + rollout reconciliation deduplicates compact step');
});

test('Codex rollout imports the handoff window once, excluding context and duplicate item representations', () => {
  const row = (timestamp, type, payload) => ({ timestamp, type, payload });
  const event = (at, type, extra = {}) => row(at, 'event_msg', { type, ...extra });
  const at = n => `2026-11-21T00:00:0${n}.000Z`;
  const log = lines([
    event(at(0), 'task_started', { turn_id: 'old' }), event(at(0), 'item_completed', { item: { type: 'UserMessage', id: 'old-user', content: [{ type: 'text', text: '旧输入' }] } }),
    event(at(1), 'task_complete', { last_agent_message: '旧结论' }),
    event(at(2), 'task_started', { turn_id: 'terminal' }),
    row(at(2), 'response_item', { type: 'message', role: 'developer', content: [{ type: 'input_text', text: '内部配置' }] }),
    row(at(2), 'response_item', { type: 'message', role: 'user', content: [{ type: 'input_text', text: '重复用户表示' }] }),
    event(at(2), 'item_completed', { item: { type: 'UserMessage', id: 'terminal-user', content: [{ type: 'text', text: '终端继续' }] } }),
    row(at(3), 'response_item', { type: 'function_call', name: 'exec_command', call_id: 'call', arguments: JSON.stringify({ cmd: 'pnpm test' }) }),
    event(at(3), 'item_completed', { item: { type: 'CommandExecution', id: 'call', status: 'completed', aggregated_output: '全部通过', exit_code: 0 } }),
    row(at(3), 'response_item', { type: 'function_call_output', call_id: 'call', output: '全部通过\n完整输出' }),
    event(at(3), 'item_completed', { item: { type: 'UserMessage', id: 'steer-user', content: [{ type: 'text', text: '同一轮补充' }] } }),
    row(at(4), 'response_item', { type: 'message', role: 'assistant', id: 'answer', content: [{ type: 'output_text', text: '终端已完成\n状态：完成' }] }),
    event(at(4), 'item_completed', { item: { type: 'AgentMessage', id: 'answer', content: [{ type: 'Text', text: '终端已完成\n状态：完成' }] } }),
    event(at(4), 'task_complete', { last_agent_message: '终端已完成\n状态：完成' }),
    event(at(5), 'task_started', { turn_id: 'new-cockpit' }), event(at(5), 'item_completed', { item: { type: 'UserMessage', content: [{ type: 'text', text: '新驾驶舱输入' }] } }),
  ]);
  const rounds = parseCodexRolloutRounds(log, at(2), at(5));
  assert.equal(rounds.length, 1);
  assert.equal(rounds[0].source, 'terminal');
  assert.deepEqual(rounds[0].inputs.map(input => input.text), ['终端继续', '同一轮补充']);
  assert.equal(rounds[0].conclusion, '终端已完成');
  assert.equal(rounds[0].state, 'review');
  assert.deepEqual(rounds[0].steps, [{ kind: 'command', id: 'call', name: 'exec_command', input: { cmd: 'pnpm test' }, output: '全部通过\n完整输出', status: 'ok' }]);
});

test('completed Codex rounds recover policy-refused tools absent from live item notifications', () => {
  const entry = { seq: 1, at: '2026-11-21T00:00:00Z', method: 'turn/start', kind: 'prompt', text: '检查', line: '{}' };
  const live = lines([{ id: 1, result: { turn: { id: 't1' } } },
    { method: 'turn/started', params: { turn: { id: 't1' } } },
    { method: 'item/completed', params: { turnId: 't1', item: { id: 'answer', type: 'agentMessage', text: '已说明拒绝原因\n状态：完成' } } },
    { method: 'turn/completed', params: { turn: { id: 't1', status: 'completed' } } }]);
  const timestamp = '2026-11-21T00:00:00Z';
  const saved = lines([
    { type: 'event_msg', payload: { type: 'task_started', turn_id: 't1' } },
    { type: 'event_msg', payload: { type: 'item_completed', item: { type: 'UserMessage', content: [{ type: 'text', text: '检查' }] } } },
    { type: 'response_item', payload: { type: 'function_call', call_id: 'refused', name: 'exec_command', arguments: '{"cmd":"write outside"}' } },
    { type: 'response_item', payload: { type: 'function_call_output', call_id: 'refused', output: 'approval policy is Never; reject command' } },
    { type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: '已说明拒绝原因\n状态：完成' }] } },
    { type: 'event_msg', payload: { type: 'task_complete' } },
  ].map(row => ({ timestamp, ...row })));
  const parsed = parseCodexSessionRounds(live, [entry], 1, saved);
  assert.equal(parsed.rounds.length, 1);
  assert.equal(parsed.rounds[0].steps.length, 1);
  assert.deepEqual(parsed.rounds[0].steps[0].input, { cmd: 'write outside' });
  assert.equal(parsed.rounds[0].steps[0].output, 'approval policy is Never; reject command');
  assert.equal(parsed.rounds[0].steps[0].status, undefined);
  assert.equal(parsed.rounds[0].source, undefined);
});

function harness(t) {
  const root = mkdtempSync(join(tmpdir(), 'codex-cockpit-'));
  const source = join(root, 'source'); mkdirSync(source);
  git(source, 'init'); git(source, 'config', 'user.email', 'probe@example.invalid'); git(source, 'config', 'user.name', 'Codex probe');
  writeFileSync(join(source, 'README.md'), 'original\n'); git(source, 'add', '.'); git(source, 'commit', '-m', 'fixture');
  const home = join(root, 'home'); const codexHome = join(home, '.codex'); mkdirSync(codexHome, { recursive: true });
  const requests = join(root, 'requests.jsonl');
  const config = parseTaskCenterConfig({ executor: 'local', dataDir: join(root, 'data'), projects: [{ id: 'p', name: 'P', workspaceDir: source, maxConcurrency: 1 }],
    agents: [{ id: 'codex', role: 'Codex', capabilities: ['develop'], engine: 'codex', provider: 'openai', model: 'default', projects: ['p'] }] }, root);
  const { db } = openDatabase(join(root, 'core.db')); const store = new TaskStore(db);
  const agents = new AgentRegistry(config.agents, config.projects, [], {}, true);
  const options = { dataDir: config.dataDir, worktreeDir: join(root, 'worktrees'), codexCommand: [process.execPath, resolve('tests/fixtures/codex-app-server.cjs')], env: { HOME: home, CODEX_HOME: codexHome, CODEX_FIXTURE_REQUESTS: requests } };
  const local = new LocalStageExecutor(options);
  const item = store.createWorkItem({ projectId: 'p', template: 'session', title: 'Codex', goal: '完成一轮 Codex 工作', requestedAgents: { develop: 'codex' } });
  const stageId = store.listStageTasks(item.id)[0].id;
  const scheduler = new TaskScheduler(store, local, config.projects, { owner: 'codex-core', agents, leaseMs: 30_000, pollIntervalMs: 20, globalConcurrency: 1 });
  t.after(async () => { await scheduler.stop(); const stage = store.getStageTask(stageId); if (stage) await local.ensureStopped(stage).catch(() => {}); db.close(); rmSync(root, { recursive: true, force: true, maxRetries: 3 }); });
  return { root, config, codexHome, db, store, agents, options, local, item, stageId, scheduler,
    stage: () => store.getStageTask(stageId), session: () => local.session(store.getStageTask(stageId)), requests: () => readFileSync(requests, 'utf8').trim().split('\n').map(line => JSON.parse(line)) };
}

test('Codex cockpit supports rounds, permission decisions, full outputs, interrupt, question and acceptance', async t => {
  const h = harness(t); h.scheduler.start();
  await until(() => h.session().state === 'review');
  assert.equal(h.session().permissionMode, 'auto');
  const receipt = JSON.parse(readFileSync(join(h.config.dataDir, 'control', `${h.stageId}-a1`, 'receipts', 'state.json'), 'utf8'));
  await h.local.sendInput(h.stage(), '审批写文件', 'admin');
  const approval = await until(() => h.session().approvals.find(item => item.status === 'pending'));
  await h.local.decide(h.stage(), approval.id, true, 'admin');
  await until(() => h.session().rounds.length === 2 && h.session().state === 'review');
  assert.equal(readFileSync(join(h.session().worktree, 'approved-2.txt'), 'utf8'), 'executed');
  assert.ok(h.session().rounds[1].steps[0].output.length > 12_000);
  assert.equal(h.session().rounds[1].steps[0].status, 'ok');
  await h.local.sendInput(h.stage(), '审批拒绝', 'admin');
  const denied = await until(() => h.session().approvals.find(item => item.id !== approval.id && item.status === 'pending'));
  await h.local.decide(h.stage(), denied.id, false, 'admin', '这次不写入');
  await until(() => h.session().rounds.length === 3 && h.session().state === 'review');
  assert.equal(existsSync(join(h.session().worktree, 'approved-3.txt')), false);
  await h.local.sendInput(h.stage(), '长任务', 'admin');
  await until(() => h.session().rounds.length === 4 && h.session().state === 'running');
  await h.local.sendInput(h.stage(), '运行中补充', 'admin');
  await until(() => h.session().rounds[3].inputs.length === 2);
  await h.local.interrupt(h.stage(), 'admin');
  await until(() => h.session().state === 'interrupted');
  assert.ok(processAlive(receipt.pid));
  await h.local.sendInput(h.stage(), '先问一个问题', 'admin');
  await until(() => h.session().state === 'question');
  await h.local.sendInput(h.stage(), '回答问题并完成', 'admin');
  await until(() => h.session().state === 'review');
  assert.equal(h.session().rounds.length, 6);
  h.local.accept(h.stage());
  await until(() => h.store.getWorkItem(h.item.id).status === 'completed');
});

test('Codex requestUserInput parses into questions and answers with the native answers payload', () => {
  const line = JSON.stringify({ id: 7, method: 'item/tool/requestUserInput', params: { threadId: 't', turnId: 'u', itemId: 'i', isBlocking: true, questions: [
    { id: 'a', header: 'A', question: '选一个', options: [{ label: '甲', description: '第一项' }, { label: '' }], isOther: false },
    { id: 'b', header: '', question: '口令', options: null, isSecret: true },
    { header: '缺 id', question: '丢掉' },
  ] } });
  const request = codexServerRequest(line);
  assert.equal(request.unsupported, undefined);
  assert.equal(request.tool, '向你提问');
  assert.deepEqual(request.input.questions, [
    { id: 'a', header: 'A', question: '选一个', options: [{ label: '甲', description: '第一项' }] },
    { id: 'b', header: '', question: '口令', isSecret: true },
  ]);
  assert.deepEqual(JSON.parse(codexApprovalLine(request, true, '', { a: ['甲'], b: ['x'], extra: ['忽略'] })), { id: 7, result: { answers: { a: { answers: ['甲'] }, b: { answers: ['x'] } } } });
  assert.deepEqual(JSON.parse(codexApprovalLine(request, false, '跳过')), { id: 7, result: { answers: {} } });
  const empty = codexServerRequest(JSON.stringify({ id: 8, method: 'item/tool/requestUserInput', params: { questions: [] } }));
  assert.equal(empty.unsupported, true);
});

test('only Codex requestUserInput counts as a structured question; Claude AskUserQuestion stays a normal tool approval', () => {
  const claude = claudeApprovalRequest(JSON.stringify({ type: 'control_request', request_id: 'req-1', request: { subtype: 'can_use_tool', tool_name: 'AskUserQuestion',
    input: { questions: [{ question: '用哪个数据库？', header: '数据库', options: [{ label: 'SQLite', description: '本地' }], multiSelect: false }] } } }));
  assert.deepEqual(questionsOf(claude), [], 'Claude 的题没有 id、回答格式不同，不能当成 Codex 提问');
  assert.match(approvalDetail(claude), /"questions"/, '仍按普通工具审批显示参数');
  const codex = codexServerRequest(JSON.stringify({ id: 3, method: 'item/tool/requestUserInput', params: { turnId: 'turn-9', questions: [{ id: 'pw', header: '口令', question: '部署口令？', isSecret: true }, { id: 'n', header: '备注', question: '备注？', isOther: true }] } }));
  assert.equal(codex.turnId, 'turn-9');
  assert.equal(questionsOf(codex).length, 2);
  assert.deepEqual(checkAnswers(questionsOf(codex), { pw: ['  s3cret '], n: ['  备注  '] }), { pw: ['  s3cret '], n: ['备注'] }, '口令原样保留，其他回答去掉首尾空白');
  assert.throws(() => checkAnswers(questionsOf(codex), { pw: [''], n: ['x'] }), /请回答「口令」/);
});

test('pending Codex requests are cancelled when Codex resolves them or their turn ends, and cannot be answered afterwards', () => {
  assert.equal(codexEndedRequests(JSON.stringify({ method: 'item/agentMessage/delta', params: { delta: 'turn/completed' } })), undefined, '只认方法，不认正文里的字样');
  assert.deepEqual(codexEndedRequests(JSON.stringify({ method: 'serverRequest/resolved', params: { threadId: 't', requestId: 7 } })), { requestId: '7', reason: 'Codex 已撤回这个请求' });
  assert.deepEqual(codexEndedRequests(JSON.stringify({ method: 'turn/completed', params: { turn: { id: 'turn-1', status: 'interrupted' } } })), { turnId: 'turn-1', reason: '这一轮已结束，请求随之作废' });
  const inbox = new AttemptInbox(mkdtempSync(join(tmpdir(), 'codex-cancel-')));
  for (const [id, turnId] of [['1', 'turn-1'], ['2', 'turn-1'], ['3', 'turn-2'], ['4', 'turn-2']]) {
    inbox.recordRequest(codexServerRequest(JSON.stringify({ id: Number(id), method: 'item/commandExecution/requestApproval', params: { turnId, itemId: `c${id}`, command: `cmd ${id}` } })));
  }
  inbox.answer('2', true, 'admin', '', codexApprovalLine);
  assert.equal(inbox.cancelRequests({ turnId: 'turn-1' }, '这一轮已结束，请求随之作废'), 1, '已回答的不作废');
  assert.equal(inbox.cancelRequests({ turnId: 'turn-1' }, 'again'), 0, '重放时重复调用无副作用');
  assert.equal(inbox.cancelRequests({ requestId: '3' }, 'Codex 已撤回这个请求'), 1);
  assert.deepEqual(Object.fromEntries(inbox.approvals().map(request => [request.id, request.status])), { 1: 'cancelled', 2: 'allowed', 3: 'cancelled', 4: 'pending' });
  assert.throws(() => inbox.answer('1', true, 'admin', '', codexApprovalLine), /已经作废/);
  assert.equal(inbox.approvals().find(request => request.id === '1').cancelReason, '这一轮已结束，请求随之作废');
});

test('Codex cockpit shows requestUserInput as a question card, validates answers and never auto-answers it', async t => {
  const h = harness(t); h.scheduler.start();
  await until(() => h.session().state === 'review');
  await h.local.sendInput(h.stage(), '结构化提问', 'admin');
  const asked = await until(() => h.session().approvals.find(item => item.status === 'pending'));
  assert.equal(asked.tool, '向你提问');
  assert.equal(asked.questions.length, 2);
  assert.match(asked.detail, /目标：改哪个文件？/);
  await assert.rejects(h.local.decide(h.stage(), asked.id, true, 'admin', undefined, { target: ['README.md'] }), /请回答「补充」/);
  await assert.rejects(h.local.decide(h.stage(), asked.id, true, 'admin', undefined, { target: ['别的'], note: ['x'] }), /只能从给出的选项中选择/);
  await h.local.decide(h.stage(), asked.id, true, 'admin', undefined, { target: ['README.md'], note: [' 只改标题 '] });
  await until(() => h.session().rounds.length === 2 && h.session().state === 'review');
  assert.match(h.session().rounds[1].conclusion, /target=README\.md,note=只改标题/);
  const answered = h.session().approvals.find(item => item.id === asked.id);
  assert.equal(answered.status, 'allowed');
  assert.deepEqual(answered.answers, { target: ['README.md'], note: ['只改标题'] });
  assert.ok(SessionSchema.safeParse(h.session()).success);

  await h.local.setPermissionMode(h.stage(), 'bypassPermissions', 'admin');
  await h.local.sendInput(h.stage(), '结构化提问', 'admin');
  const again = await until(() => h.session().approvals.find(item => item.status === 'pending'));
  await new Promise(resolve => setTimeout(resolve, 200));
  assert.equal(h.session().approvals.find(item => item.id === again.id).status, 'pending', '全量放开也不能替人作答');
  await h.local.decide(h.stage(), again.id, false, 'admin');
  await until(() => h.session().rounds.length === 3 && h.session().state === 'review');
  assert.match(h.session().rounds[2].conclusion, /没有回答/);

  // 提问还在等的时候打断这一轮：卡片随这一轮结束作废，不再挡住验收
  await h.local.sendInput(h.stage(), '结构化提问', 'admin');
  const dropped = await until(() => h.session().approvals.find(item => item.status === 'pending'));
  await h.local.interrupt(h.stage(), 'admin');
  await until(() => h.session().state === 'interrupted');
  await until(() => h.session().approvals.find(item => item.id === dropped.id)?.status === 'cancelled');
  await assert.rejects(h.local.decide(h.stage(), dropped.id, true, 'admin', undefined, { target: ['README.md'], note: ['x'] }), /已经作废/);
  assert.ok(SessionSchema.safeParse(h.session()).success);
});

test('Codex new threads carry the status convention as developerInstructions; legacy threads keep the per-turn suffix after resume', async t => {
  const h = harness(t); h.scheduler.start();
  await until(() => h.session().state === 'review');
  await h.local.sendInput(h.stage(), '第二轮', 'admin');
  await until(() => h.session().rounds.length === 2 && h.session().state === 'review');
  const sent = h.requests();
  const start = sent.find(message => message.method === 'thread/start');
  assert.equal(start.params.developerInstructions, CODEX_THREAD_STATUS_PROMPT);
  assert.ok(start.params.developerInstructions.startsWith(SESSION_STATUS_PROMPT));
  const turnTexts = sent.filter(message => message.method === 'turn/start').map(message => message.params.input.map(block => block.text ?? '').join(''));
  assert.equal(turnTexts.length, 2);
  assert.ok(turnTexts.every(text => !text.includes(SESSION_STATUS_PROMPT)), '新线程的每轮消息不再拼状态约定');
  const record = JSON.parse(readFileSync(join(h.config.dataDir, 'control', `${h.stageId}-a1`, 'local.json'), 'utf8'));
  assert.equal(record.statusInThread, true);

  // 模拟升级前开的线程：交出后去掉标记再接回，resume 不带 developerInstructions，每轮照旧拼
  await h.local.escape(h.stage(), 'now', 'admin');
  await until(() => h.stage().status === 'needs_attention');
  const recordPath = join(h.config.dataDir, 'control', `${h.stageId}-a1`, 'local.json');
  const legacy = JSON.parse(readFileSync(recordPath, 'utf8')); delete legacy.statusInThread;
  writeFileSync(recordPath, JSON.stringify(legacy));
  await h.scheduler.controlWorkItem(h.item.id, 'resume', { stageId: h.stageId, attempt: 1 }, 'admin');
  await until(() => h.stage().attempts === 2 && h.stage().status === 'claimed' && h.session().sessionId);
  await until(async () => (await h.local.liveState(h.stage())).available);
  await h.local.sendInput(h.stage(), '旧线程第三轮', 'admin');
  await until(() => h.requests().some(message => message.method === 'turn/start' && JSON.stringify(message.params.input).includes('旧线程第三轮')));
  const resume = h.requests().find(message => message.method === 'thread/resume');
  assert.equal(resume.params.developerInstructions, undefined, 'resume 不带 developerInstructions（Codex 不会补上）');
  const legacyTurn = h.requests().find(message => message.method === 'turn/start' && JSON.stringify(message.params.input).includes('旧线程第三轮'));
  assert.ok(legacyTurn.params.input.map(block => block.text ?? '').join('').endsWith(SESSION_STATUS_PROMPT));
});

test('Codex core restart reattaches the same process and a rejected steer appears only in its retried turn', async t => {
  const h = harness(t); h.scheduler.start();
  await until(() => h.session().state === 'review');
  await h.local.sendInput(h.stage(), '长任务', 'admin');
  await until(() => h.session().rounds.length === 2 && h.session().state === 'running');
  const receiptPath = join(h.config.dataDir, 'control', `${h.stageId}-a1`, 'receipts', 'state.json');
  const pid = JSON.parse(readFileSync(receiptPath, 'utf8')).pid;
  await h.scheduler.stop(); assert.ok(processAlive(pid));
  const local = new LocalStageExecutor(h.options);
  const scheduler = new TaskScheduler(h.store, local, h.config.projects, { owner: 'codex-core-2', agents: h.agents, leaseMs: 30_000, pollIntervalMs: 20, globalConcurrency: 1 });
  try {
    scheduler.start(); await until(() => h.stage().owner === 'codex-core-2');
    assert.equal(h.stage().attempts, 1);
    await local.sendInput(h.stage(), '竞态：上一轮刚结束', 'admin');
    await until(() => local.session(h.stage()).rounds.length === 3 && local.session(h.stage()).state === 'review');
    const session = local.session(h.stage());
    assert.equal(JSON.parse(readFileSync(receiptPath, 'utf8')).pid, pid);
    assert.equal(session.rounds[1].inputs.length, 1);
    assert.equal(session.rounds[2].inputs.length, 1);
    assert.equal(session.rounds[2].inputs[0].text, '竞态：上一轮刚结束');
    assert.equal(h.requests().filter(request => request.method === 'initialize').length, 1);
  } finally { await scheduler.stop(); }
});

test('Codex 子会话首次追平离线日志：跨块撤回与停轮先于自动应答，只回答仍有效的请求', async t => {
  const h = harness(t);
  h.scheduler.start();
  await until(() => h.session().state === 'review');
  await h.local.setPermissionMode(h.stage(), 'bypassPermissions', 'admin');
  await h.scheduler.stop();

  const control = join(h.config.dataDir, 'control', `${h.stageId}-a1`);
  const path = join(control, 'local.json');
  const record = JSON.parse(readFileSync(path, 'utf8'));
  writeFileSync(path, JSON.stringify({ ...record, isDelegationChild: true, delegationMode: 'readonly' }));
  const question = id => ({ id, method: 'item/tool/requestUserInput',
    params: { turnId: 'offline', questions: [{ id: 'q', question: '走哪个方向？' }] } });
  appendFileSync(stageLogPath(h.config.dataDir, h.stageId, 1), lines([
    question(8701),
    { id: 8702, method: 'item/commandExecution/requestApproval', params: { turnId: 'stopped', command: 'git status' } },
    { method: 'log', params: { text: ' '.repeat(270000) } },
    { method: 'serverRequest/resolved', params: { requestId: 8701 } },
    { method: 'turn/completed', params: { turn: { id: 'stopped', status: 'interrupted' } } },
    question(8703),
  ]) + '\n');

  const local = new LocalStageExecutor(h.options);
  const scheduler = new TaskScheduler(h.store, local, h.config.projects, {
    owner: 'codex-core-replay', agents: h.agents, leaseMs: 30_000, pollIntervalMs: 20, globalConcurrency: 1,
  });
  const inbox = new AttemptInbox(control);
  try {
    scheduler.start();
    await until(() => inbox.entries().some(e => e.requestId === '8703'));
    const sent = inbox.entries().filter(e => e.requestId?.startsWith('870'));
    assert.deepEqual(sent.map(e => [e.requestId, e.allow]), [['8703', false]]);
    assert.deepEqual(JSON.parse(sent[0].line).result, { answers: {} });
    assert.deepEqual(inbox.approvals(), []);
  } finally { await scheduler.stop(); }
});

test('Codex API changes policy for the next turn and records a mode event without counting intervention', async t => {
  const h = harness(t); const tokens = new AdminTokenStore(h.db); const token = tokens.issue();
  const server = createTaskCenterServer({ store: h.store, tokens, projects: h.config.projects, controls: h.scheduler, liveInput: h.local,
    cockpit: { executor: h.local, projectId: 'p', agents: h.config.agents }, engineOf: () => 'codex' });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); });
  const request = async (path, body) => { const response = await fetch(`http://127.0.0.1:${server.address().port}/api/v1${path}`, { method: body ? 'POST' : 'GET', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) }); return { status: response.status, body: await response.json() }; };
  const initial = await request('/cockpit'); CockpitSchema.parse(initial.body);
  assert.equal(initial.body.agents[0].permissionMode, 'auto');
  h.scheduler.start(); await until(() => h.session().state === 'review');
  const mode = await request(`/stages/${h.stageId}/permission-mode?attempt=1`, { mode: 'bypassPermissions' });
  assert.equal(mode.status, 202);
  const event = h.store.listEventsAfter(0).find(event => event.type === 'stage_task.permission_mode'); TaskEventSchema.parse(event);
  assert.deepEqual([event.payload.from, event.payload.to, event.payload.inputSeq], ['auto', 'bypassPermissions', undefined]);
  await h.local.sendInput(h.stage(), '审批在全量放开下自动执行', 'admin');
  await until(() => h.session().rounds.length === 2 && h.session().state === 'review');
  assert.equal(h.session().approvals.length, 0);
  assert.equal(readFileSync(join(h.session().worktree, 'approved-2.txt'), 'utf8'), 'executed');
  const lastTurnStart = h.requests().filter(request => request.method === 'turn/start').at(-1).params;
  assert.equal(lastTurnStart.approvalPolicy, 'never');
  assert.deepEqual(lastTurnStart.sandboxPolicy, { type: 'dangerFullAccess' });
  assert.equal((await request(`/stages/${h.stageId}/permission-mode?attempt=1`, { mode: 'plan' })).status, 400);
  const switched = await request(`/stages/${h.stageId}/model?attempt=1`, { model: 'gpt-5.4' });
  assert.equal(switched.status, 202);
  assert.equal(switched.body.model, 'gpt-5.4');
  assert.equal(switched.body.appliesNextTurn, true);
  assert.equal(switched.body.session.model.requested, 'gpt-5.4');
  assert.equal(switched.body.session.model.pending, true);
  const modelEvent = h.store.listEventsAfter(0).find(event => event.type === 'stage_task.model');
  assert.deepEqual([modelEvent.payload.from, modelEvent.payload.to], ['default', 'gpt-5.4']);
  assert.deepEqual((await request('/cockpit')).body.todayInterventions, initial.body.todayInterventions);
  assert.equal((await request(`/stages/${h.stageId}/permission-mode?attempt=1`, { mode: 'default' })).status, 202);
  await h.local.sendInput(h.stage(), '请求本轮权限', 'admin');
  const permissions = await until(() => h.session().approvals.find(approval => approval.status === 'pending'));
  const defaultTurnStart = h.requests().filter(request => request.method === 'turn/start').at(-1).params;
  assert.equal(defaultTurnStart.approvalPolicy, 'untrusted');
  assert.equal(defaultTurnStart.sandboxPolicy.type, 'workspaceWrite');
  assert.equal(permissions.scope, 'turn');
  const denied = await request(`/stages/${h.stageId}/approvals/${permissions.id}?attempt=1`, { decision: 'deny', message: '本轮不要联网' });
  assert.equal(denied.status, 202);
  assert.equal(denied.body.approval.scope, 'turn');
  assert.equal(h.db.prepare("SELECT reason FROM interventions WHERE subtype='tool_approval'").get().reason, '本轮不要联网');
  assert.equal((await request('/cockpit')).body.todayInterventions.called, 1);

  await h.local.sendInput(h.stage(), '审批切到全量放开并自动继续', 'admin');
  await until(() => h.session().approvals.some(approval => approval.status === 'pending'));
  assert.equal((await request(`/stages/${h.stageId}/permission-mode?attempt=1`, { mode: 'bypassPermissions' })).status, 202);
  await until(() => h.session().rounds.at(-1)?.state === 'review' && h.session().rounds.length === 4);
  assert.equal(readFileSync(join(h.session().worktree, 'approved-4.txt'), 'utf8'), 'executed');
});

test('Codex escape resumes the same worktree and imports only terminal rounds in the handoff window', async t => {
  const h = harness(t); h.scheduler.start(); await until(() => h.session().state === 'review');
  const before = h.session();
  const escaped = await h.local.escape(h.stage(), 'now', 'admin');
  assert.match(escaped.command, /codex resume codex-fixture-thread/);
  await until(() => h.stage().status === 'needs_attention');
  const file = join(h.codexHome, 'sessions', '2026', '11', '21', 'rollout-2026-11-21T00-00-00-codex-fixture-thread.jsonl');
  const timestamp = new Date().toISOString();
  const additions = [
    { type: 'event_msg', payload: { type: 'task_started', turn_id: 'terminal' } },
    { type: 'event_msg', payload: { type: 'item_completed', item: { type: 'UserMessage', id: 'terminal-user', content: [{ type: 'text', text: '在终端继续' }] } } },
    { type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: '终端已完成\n状态：完成' }] } },
    { type: 'event_msg', payload: { type: 'task_complete', last_agent_message: '终端已完成\n状态：完成' } },
  ].map(row => ({ timestamp, ...row }));
  writeFileSync(file, `${readFileSync(file, 'utf8')}${lines(additions)}\n`);
  await h.scheduler.controlWorkItem(h.item.id, 'resume', { stageId: h.stageId, attempt: 1 }, 'admin');
  await until(() => h.stage().attempts === 2 && h.stage().status === 'claimed');
  await until(async () => (await h.local.liveState(h.stage())).available);
  await h.local.sendInput(h.stage(), '驾驶舱继续', 'admin');
  await until(() => h.session().rounds.length === 3 && h.session().state === 'review');
  const session = h.session();
  assert.deepEqual(session.rounds.map(round => round.source ?? 'cockpit'), ['cockpit', 'terminal', 'cockpit']);
  assert.equal(session.rounds[1].inputs[0].text, '在终端继续');
  assert.equal(session.rounds[1].conclusion, '终端已完成');
  assert.equal(session.worktree, before.worktree);
  assert.equal(session.sessionId, before.sessionId);
  assert.equal(h.requests().filter(request => request.method === 'thread/resume').at(-1).params.threadId, before.sessionId);
});

test('Codex native writer refusal leaves an external owner alive and allows retry after it exits', async t => {
  const h = harness(t); h.scheduler.start(); await until(() => h.session().state === 'review');
  const original = h.session();
  await h.local.escape(h.stage(), 'now', 'admin');
  await until(() => h.stage().status === 'needs_attention');
  const owner = spawn(process.execPath, [resolve('tests/fixtures/codex-app-server.cjs')], { cwd: original.worktree, env: { ...process.env, ...h.options.env }, stdio: ['pipe', 'pipe', 'ignore'] });
  const exited = new Promise(resolve => owner.once('exit', resolve));
  let output = ''; owner.stdout.on('data', chunk => { output += chunk; });
  try {
    owner.stdin.write(`${JSON.stringify({ id: 1, method: 'thread/resume', params: { threadId: original.sessionId, cwd: original.worktree, approvalPolicy: 'on-request' } })}\n`);
    await until(() => output.split('\n').some(line => { try { return JSON.parse(line).id === 1 && JSON.parse(line).result?.thread.id === original.sessionId; } catch { return false; } }));
    await h.scheduler.controlWorkItem(h.item.id, 'resume', { stageId: h.stageId, attempt: 1 }, 'admin');
    await until(() => h.stage().attempts === 2 && h.stage().status === 'needs_attention');
    assert.match(h.stage().attentionReason, /already has an active writer/);
    assert.ok(processAlive(owner.pid), 'a rejected cockpit resume never kills another writer');
    assert.equal(h.requests().filter(request => request.method === 'turn/start').length, 1, 'failed resume sends no new prompt');
    owner.stdin.write(`${JSON.stringify({ id: 2, method: 'turn/start', params: { input: [{ type: 'text', text: '接回被拒后在终端继续' }] } })}\n`);
    await until(() => output.split('\n').some(line => { try { return JSON.parse(line).method === 'turn/completed'; } catch { return false; } }));
    owner.stdin.end(); await exited;
    await h.scheduler.controlWorkItem(h.item.id, 'resume', { stageId: h.stageId, attempt: 2 }, 'admin');
    await until(() => h.stage().attempts === 3 && h.stage().status === 'claimed');
    await until(async () => (await h.local.liveState(h.stage())).available);
    await h.local.sendInput(h.stage(), '所有权释放后继续', 'admin');
    await until(() => h.session().state === 'review');
    const session = h.session();
    assert.equal(session.sessionId, original.sessionId);
    assert.equal(session.rounds.length, 3);
    assert.deepEqual(session.rounds.map(round => round.source ?? 'cockpit'), ['cockpit', 'terminal', 'cockpit']);
    assert.equal(session.rounds[1].inputs[0].text, '接回被拒后在终端继续');
  } finally { if (owner.exitCode === null && owner.signalCode === null) owner.kill('SIGTERM'); await exited; }
});

test('Codex terminal history ends at successful acquisition, after the attempt has already started', t => {
  const root = mkdtempSync(join(tmpdir(), 'codex-terminal-boundary-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dataDir = join(root, 'data');
  const codexHome = join(root, '.codex');
  const saved = join(codexHome, 'sessions', '2026', '11', '21', 'rollout-fixture-thread.jsonl');
  mkdirSync(join(codexHome, 'sessions', '2026', '11', '21'), { recursive: true });
  const at = n => `2026-11-21T01:00:0${n}.000Z`;
  writeFileSync(saved, lines([4, 5, 6].flatMap(n => [
    { type: 'event_msg', payload: { type: 'task_started', turn_id: `terminal-${n}` } },
    { type: 'event_msg', payload: { type: 'item_completed', item: { type: 'UserMessage', content: [{ type: 'text', text: '新尝试开始后，接回成功前的最后一轮' }] } } },
    { type: 'event_msg', payload: { type: 'task_complete', last_agent_message: '终端完成\n状态：完成' } },
  ].map(row => ({ timestamp: at(n), ...row })))));
  for (let attempt = 1; attempt <= 3; attempt++) {
    const dir = join(dataDir, 'control', `boundary-a${attempt}`);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'local.json'), JSON.stringify({ engine: 'codex', sessionId: 'thread', worktree: join(root, 'worktree'),
      branch: 'fixture', base: 'fixture', startedAt: at(attempt), controlDir: dir,
      ...(attempt === 1 ? { handedOffAt: at(1) } : { resumedFrom: attempt - 1 }) }));
    writeFileSync(join(dir, 'codex.json'), JSON.stringify({ settledStartSeq: 0,
      ...(attempt === 2 ? {} : { threadId: 'thread', sessionPath: saved, acquiredAt: at(attempt === 3 ? 5 : 1) }) }));
  }
  const local = new LocalStageExecutor({ dataDir, worktreeDir: join(root, 'worktrees'), env: { CODEX_HOME: codexHome } });
  const rounds = local.session({ id: 'boundary', attempts: 3, status: 'claimed' }).rounds;
  assert.equal(rounds.length, 1);
  assert.equal(rounds[0].source, 'terminal');
  assert.equal(rounds[0].conclusion, '终端完成');
});

test('Codex cockpit passes initial model on thread/start, applies switched model on next turn, and resets to initialModel on default', async t => {
  const root = mkdtempSync(join(tmpdir(), 'codex-model-cockpit-'));
  const source = join(root, 'source'); mkdirSync(source);
  git(source, 'init'); git(source, 'config', 'user.email', 'probe@example.invalid'); git(source, 'config', 'user.name', 'Codex probe');
  writeFileSync(join(source, 'README.md'), 'original\n'); git(source, 'add', '.'); git(source, 'commit', '-m', 'fixture');
  const home = join(root, 'home'); const codexHome = join(home, '.codex'); mkdirSync(codexHome, { recursive: true });
  const requests = join(root, 'requests.jsonl');
  const config = parseTaskCenterConfig({ executor: 'local', dataDir: join(root, 'data'), projects: [{ id: 'p', name: 'P', workspaceDir: source, maxConcurrency: 1 }],
    agents: [{ id: 'codex', role: 'Codex', capabilities: ['develop'], engine: 'codex', provider: 'openai', model: 'default', projects: ['p'] }] }, root);
  const { db } = openDatabase(join(root, 'core.db')); const store = new TaskStore(db);
  const agents = new AgentRegistry(config.agents, config.projects, [], {}, true);
  const local = new LocalStageExecutor({ dataDir: config.dataDir, worktreeDir: join(root, 'worktrees'),
    codexCommand: [process.execPath, resolve('tests/fixtures/codex-app-server.cjs')], env: { HOME: home, CODEX_HOME: codexHome, CODEX_FIXTURE_REQUESTS: requests } });
  const item = store.createWorkItem({ projectId: 'p', template: 'session', title: 'Codex 模型', goal: '第一轮模型', model: 'gpt-6.2-sol', requestedAgents: { develop: 'codex' } });
  const stageId = store.listStageTasks(item.id)[0].id;
  const scheduler = new TaskScheduler(store, local, config.projects, { owner: 'codex-model-core', agents, leaseMs: 30_000, pollIntervalMs: 20, globalConcurrency: 1 });
  const stage = () => store.getStageTask(stageId);
  const readRequests = () => readFileSync(requests, 'utf8').trim().split('\n').map(line => JSON.parse(line));
  t.after(async () => { await scheduler.stop(); await local.ensureStopped(stage()).catch(() => {}); db.close(); rmSync(root, { recursive: true, force: true, maxRetries: 3 }); });

  scheduler.start();
  await until(() => local.session(stage()).state === 'review');
  const startReq = readRequests().find(r => r.method === 'thread/start');
  assert.equal(startReq.params.model, 'gpt-6.2-sol');
  let session = local.session(stage());
  assert.equal(session.model.requested, 'gpt-6.2-sol');
  assert.equal(session.model.value, 'gpt-6.2-sol');
  assert.equal(session.model.source, 'codex');
  assert.equal(session.model.appliesNextTurn, true);
  assert.equal(session.model.pending, undefined);

  const switched = await local.setModel(stage(), 'gpt-5.4', 'admin');
  assert.deepEqual(switched, { from: 'gpt-6.2-sol', to: 'gpt-5.4', appliesNextTurn: true });
  session = local.session(stage());
  assert.equal(session.model.requested, 'gpt-5.4');
  assert.equal(session.model.value, 'gpt-6.2-sol');
  assert.equal(session.model.pending, true);

  await local.sendInput(stage(), '第二轮切模型', 'admin');
  await until(() => local.session(stage()).rounds.length === 2 && local.session(stage()).state === 'review');
  const turn2Req = readRequests().filter(r => r.method === 'turn/start').at(-1);
  assert.equal(turn2Req.params.model, 'gpt-5.4');
  session = local.session(stage());
  assert.equal(session.model.value, 'gpt-5.4');
  assert.equal(session.model.pending, undefined);

  await local.setModel(stage(), 'default', 'admin');
  await local.sendInput(stage(), '第三轮回默认', 'admin');
  await until(() => local.session(stage()).rounds.length === 3 && local.session(stage()).state === 'review');
  const turn3Req = readRequests().filter(r => r.method === 'turn/start').at(-1);
  assert.equal(turn3Req.params.model, 'gpt-6.2-sol');
  assert.equal(local.session(stage()).model.value, 'gpt-6.2-sol');
});
