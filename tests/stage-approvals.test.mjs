import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AttemptInbox, CONTROL_MOUNT, approvalDetail, claudeApprovalLine, claudeApprovalRequest, claudeModeLine } from '../src/task-center/live-input.ts';
import { DockerStageExecutor } from '../src/task-center/docker-executor.ts';
import { workerCommand } from '../src/task-center/worker-command.ts';
import { parseActivity } from '../src/task-center/activity.ts';
import { openDatabase } from '../src/task-center/db.ts';
import { TaskStore } from '../src/task-center/store.ts';

const worker = { claudeAllowedTools: ['Read', 'Edit'], codexSandbox: 'workspace-write', image: 'agent-os-worker:latest', internalNetwork: 'net', gatewayName: 'gw', liveInput: true };
const agent = { id: 'coder', role: '程序员', capabilities: ['develop'], engine: 'claude-code', provider: 'anthropic', model: 'claude-x', skills: [], maxConcurrency: 1 };

// Claude Code 2.1.314 在 default 模式下交来的审批请求（2026-11-14 在 Worker 镜像里用假模型抓到的原样）
const canUseTool = (id, command = 'echo written > /tmp/out.txt') => JSON.stringify({ type: 'control_request', request_id: id, request: {
  subtype: 'can_use_tool', tool_name: 'Bash', display_name: 'Bash', input: { command, description: 'wait' }, description: 'wait',
  permission_suggestions: [{ type: 'addRules', rules: [{ toolName: 'Bash', ruleContent: 'echo written *' }], behavior: 'allow', destination: 'localSettings' }],
  blocked_path: '/tmp/out.txt', tool_use_id: 'toolu_1' } });
const REQ = 'aea15758-8119-4c70-b80e-42687bd4834f';
const inboxLines = control => readdirSync(join(control, 'inbox')).filter(name => /^\d+\.json$/.test(name)).sort((a, b) => parseInt(a) - parseInt(b))
  .map(name => JSON.parse(readFileSync(join(control, 'inbox', name), 'utf8')));

test('protocol lines: approval requests are read from the log, answered once, and mode switches carry their input number', t => {
  assert.deepEqual(claudeApprovalRequest(canUseTool(REQ)), { id: REQ, tool: 'Bash', input: { command: 'echo written > /tmp/out.txt', description: 'wait' } });
  assert.equal(claudeApprovalRequest(canUseTool('../../etc')), undefined, 'request ids become file names: only id-like characters');
  assert.equal(claudeApprovalRequest(JSON.stringify({ type: 'control_request', request_id: 'x', request: { subtype: 'interrupt' } })), undefined);
  assert.deepEqual(JSON.parse(claudeApprovalLine({ id: REQ, input: { command: 'ls' } }, true, '')),
    { type: 'control_response', response: { subtype: 'success', request_id: REQ, response: { behavior: 'allow', updatedInput: { command: 'ls' } } } },
    'allow passes the input back unchanged and adds no "always allow" rule');
  assert.deepEqual(JSON.parse(claudeApprovalLine({ id: REQ, input: {} }, false, '不行')).response.response, { behavior: 'deny', message: '不行' });
  assert.deepEqual(JSON.parse(claudeModeLine(5, 'default')), { type: 'control_request', request_id: 'mode-5', request: { subtype: 'set_permission_mode', mode: 'default' } });
  assert.equal(approvalDetail({ tool: 'WebFetch', input: { url: 'https://example.com', prompt: 'x' } }), 'https://example.com');
  assert.equal(approvalDetail({ tool: 'Bash', input: { command: 'x'.repeat(600) } }).length, 501);

  const dir = mkdtempSync(join(tmpdir(), 'approvals-inbox-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const inbox = new AttemptInbox(dir);
  inbox.send('prompt', { actor: 'core' });
  inbox.recordRequest(claudeApprovalRequest(canUseTool(REQ)));
  const firstSeen = inbox.approvals()[0].at;
  inbox.recordRequest(claudeApprovalRequest(canUseTool(REQ)));
  assert.equal(inbox.approvals()[0].at, firstSeen, 'rereading the log does not overwrite the request');
  assert.equal(inbox.approvals()[0].status, 'pending');
  assert.equal(inbox.answer(REQ, true, 'admin', ''), 2);
  assert.deepEqual(inbox.approvals().map(a => [a.status, a.by]), [['allowed', 'admin']]);
  assert.throws(() => inbox.answer(REQ, false, 'core', '晚了'), /已经允许过了/);
  assert.throws(() => inbox.answer('nope', true, 'admin', ''), /没有这个审批请求/);
  assert.deepEqual(inbox.inputs(), [], 'approval answers are not messages you added');
});

test('the live Claude Code command stays in dontAsk and only adds the stdio permission tool, so unattended runs ask nobody', () => {
  const live = workerCommand(agent, '提示词', worker, 'http://x', true);
  assert.deepEqual(live.slice(live.indexOf('--permission-mode'), live.indexOf('--permission-mode') + 4), ['--permission-mode', 'dontAsk', '--permission-prompt-tool', 'stdio']);
  assert.deepEqual(live.slice(live.indexOf('--allowedTools')), ['--allowedTools', 'Read', 'Edit']);
  assert.ok(!workerCommand(agent, '提示词', worker, 'http://x').includes('--permission-prompt-tool'), 'the one-shot command is unchanged');
});

/** 等条件成立：执行器启动容器前要准备 worktree、落盘记录，完整测试并发时固定等待不够（最多 5 秒） */
async function until(fn, what = '条件') {
  const deadline = Date.now() + 5000;
  for (;;) {
    const value = fn();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`等不到：${what}`);
    await new Promise(resolve => setTimeout(resolve, 10));
  }
}

function fakeDocker() {
  const runs = [];
  const proc = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough(), kill() {} });
  return {
    runs, proc,
    remove: async () => {}, kill: async () => {},
    runDetached: async spec => { runs.push(spec); return 'container'; },
    followLogs() { this.followed = true; return proc; },
    wait: async () => 0,
    finish() { proc.stdout.end(); proc.stderr.end(); setImmediate(() => proc.emit('close')); },
  };
}

async function runLive(t) {
  const dataDir = mkdtempSync(join(tmpdir(), 'approvals-exec-'));
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  const docker = fakeDocker();
  const workspaces = {
    prepareWorker: async () => ({ worktree: join(dataDir, 'wt'), mirror: join(dataDir, 'mirror'), branch: 'agent-os/w1', baseCommit: 'base1234' }),
    inspectWorker: async () => ({ commits: [], dirty: false, modified: [], head: 'h', containsBase: true }),
  };
  const executor = new DockerStageExecutor({ dataDir, worker, docker, workspaces });
  const stage = { id: 'st1', workItemId: 'w1', seq: 0, stageKey: 'develop', capability: 'develop', status: 'claimed', attempts: 1, agentId: 'coder' };
  const running = executor.run({ workItem: { id: 'w1', projectId: 'p', template: 'development', title: 't', goal: 'g' }, stage, agent,
    project: { id: 'p', workspaceDir: dataDir }, signal: new AbortController().signal,
    modelAccess: { token: ['attempt', 'token', 'st1'].join('-'), anthropicBaseUrl: 'http://127.0.0.1:7421/anthropic', openaiBaseUrl: 'http://127.0.0.1:7421/openai/v1' } });
  // 等执行器启动容器并开始跟随日志：之后推送的日志行才会被处理
  await until(() => docker.followed, '启动容器并跟随日志');
  const control = docker.runs[0].mounts.find(m => m.container === `${CONTROL_MOUNT}/inbox`).host.replace(/\/inbox$/, '');
  const emit = async text => { docker.proc.stdout.write(`${text}\n`); await new Promise(resolve => setTimeout(resolve, 20)); };
  return { executor, stage, running, docker, control, emit };
}

test('unattended: a request that reaches the core anyway (e.g. right at hand-back) is denied at once by the whitelist', async t => {
  const { executor, stage, running, docker, control, emit } = await runLive(t);
  await emit(canUseTool(REQ));
  const answer = inboxLines(control).find(entry => entry.kind === 'approval');
  assert.deepEqual([answer.requestId, answer.allow, answer.actor], [REQ, false, 'core']);
  assert.match(JSON.parse(answer.line).response.response.message, /没有人接管，按工具白名单处理/);
  assert.deepEqual((await executor.liveState(stage)).approvals.map(a => [a.status, a.by, a.detail]), [['denied', 'core', 'echo written > /tmp/out.txt']]);
  await assert.rejects(executor.decide(stage, REQ, true, 'admin'), /只有接管之后才能审批/);
  docker.finish();
  await running;
});

test('taken over: requests wait for the person, allow passes this one call, and hand-back denies what is still waiting before switching back to dontAsk', async t => {
  const { executor, stage, running, docker, control, emit } = await runLive(t);
  await executor.takeOver(stage, 'admin');
  await emit(canUseTool(REQ));
  await emit(canUseTool('second-request', 'curl https://example.com'));
  assert.deepEqual((await executor.liveState(stage)).approvals.map(a => a.status), ['pending', 'pending'], 'nobody answers for the person while they hold it');
  const { seq, request } = await executor.decide(stage, REQ, true, 'admin');
  assert.equal(request.status, 'allowed');
  assert.deepEqual(JSON.parse(inboxLines(control).find(entry => entry.seq === seq).line).response.response, { behavior: 'allow', updatedInput: { command: 'echo written > /tmp/out.txt', description: 'wait' } });
  await assert.rejects(executor.decide(stage, REQ, false, 'admin'), /已经允许过了/);

  await executor.handBack(stage);
  const lines = inboxLines(control);
  const tail = lines.slice(-2).map(entry => entry.kind === 'approval' ? ['approval', entry.requestId, entry.allow, entry.actor] : ['mode', JSON.parse(entry.line).request.mode]);
  assert.deepEqual(tail, [['approval', 'second-request', false, 'core'], ['mode', 'dontAsk']], 'still-waiting requests are denied, then the mode goes back to dontAsk');
  assert.match(JSON.parse(lines.at(-2).line).response.response.message, /已交还总管/);
  assert.ok(readdirSync(join(control, 'inbox')).includes('close'), 'input closes after those');
  docker.finish();
  await running;
});

test('activity: a turn the person interrupted reads as "you interrupted this step", not as an error', () => {
  const log = [
    JSON.stringify({ type: 'control_response', response: { subtype: 'success', request_id: 'interrupt-4', response: {} } }),
    JSON.stringify({ type: 'result', subtype: 'error_during_execution', is_error: true, result: '', session_id: 's' }),
    JSON.stringify({ type: 'result', subtype: 'success', is_error: true, result: 'API Error: 500', session_id: 's' }),
  ].join('\n');
  assert.deepEqual(parseActivity('claude-code', log), [{ kind: 'interrupted' }, { kind: 'error', text: 'API Error: 500' }]);
});

test('HTTP: approvals need the takeover, accept only allow / deny, and record the decision; activity lists them per the contract', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'approvals-http-'));
  const { db } = openDatabase(join(dir, 'tc.db'));
  t.after(() => { db.close(); rmSync(dir, { recursive: true, force: true }); });
  const store = new TaskStore(db);
  const { AdminTokenStore } = await import('../src/task-center/auth.ts');
  const { UsageLedger } = await import('../src/task-center/usage-ledger.ts');
  const { createTaskCenterServer } = await import('../src/task-center/http.ts');
  const { StageActivitySchema, TaskEventSchema, buildOpenApiDocument } = await import('../src/task-center/api-contract.ts');
  const item = store.createWorkItem({ projectId: 'p', template: 'development', title: 't', goal: 'g' });
  const develop = store.listStageTasks(item.id)[0];
  store.claimStage(develop.id, 'core', 60_000, 'coder');
  const DENY_REQ = 'deny-request';
  const approvals = [{ id: REQ, tool: 'Bash', detail: 'npm install left-pad', at: new Date().toISOString(), status: 'pending' }];
  const liveInput = {
    liveState: async () => ({ available: true, inputs: [], approvals }),
    sendInput: async () => 2, takeOver: async () => {}, interrupt: async () => 3, handBack: async () => ({ head: 'h', commits: [], modified: [] }),
    decide: async (stage, requestId, allow, actor, message) => {
      const request = approvals.find(a => a.id === requestId);
      if (!request) throw new Error('没有这个审批请求');
      if (request.status !== 'pending') throw new Error('这个请求已经允许过了');
      liveInput.lastMessage = message;
      Object.assign(request, { status: allow ? 'allowed' : 'denied', by: 'admin' });
      return { seq: 4, request };
    },
  };
  const token = new AdminTokenStore(db).issue();
  const server = createTaskCenterServer({ store, tokens: new AdminTokenStore(db), projects: [{ id: 'p', name: 'P', workspaceDir: dir, maxConcurrency: 1, models: {} }], ledger: new UsageLedger(db),
    readLog: async () => ({ attempt: 1, text: '' }), liveInput });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}/api/v1/stages/${develop.id}`;
  const headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };
  const decide = async (body, id = REQ, attempt = 1) => { const res = await fetch(`${base}/approvals/${id}?attempt=${attempt}`, { method: 'POST', headers, body: JSON.stringify(body) }); return { status: res.status, body: await res.json() }; };

  const before = await decide({ decision: 'allow' });
  assert.equal(before.status, 409);
  assert.match(before.body.error, /只有接管之后才能审批/);
  store.takeOver(develop.id, 1, 'admin');
  assert.equal((await decide({ decision: 'always' })).status, 400, 'there is no "always allow"');
  // 尝试号过期：409，请求仍在等，不调用执行器
  const stale = await decide({ decision: 'allow' }, REQ, 2);
  assert.equal(stale.status, 409);
  assert.match(stale.body.error, /执行尝试已变化/);
  assert.equal(approvals[0].status, 'pending', 'a stale decision is not applied');
  const allowed = await decide({ decision: 'allow' });
  assert.equal(allowed.status, 202);
  assert.equal(allowed.body.approval.status, 'allowed');
  assert.match((await decide({ decision: 'deny' })).body.error, /已经允许过了/);
  approvals.push({ id: DENY_REQ, tool: 'Bash', detail: 'rm -rf build', at: new Date().toISOString(), status: 'pending' });
  const denied = await decide({ decision: 'deny', message: '不要删除构建产物，改用增量构建。' }, DENY_REQ);
  assert.equal(denied.status, 202);
  assert.equal(liveInput.lastMessage, '不要删除构建产物，改用增量构建。');
  const activity = StageActivitySchema.parse(await (await fetch(`${base}/activity`, { headers })).json());
  assert.deepEqual(activity.approvals.map(a => [a.id, a.status, a.by]), [[REQ, 'allowed', 'admin'], [DENY_REQ, 'denied', 'admin']]);
  const events = store.listEventsAfter(0).filter(e => e.type === 'stage_task.approval');
  assert.deepEqual(events.map(e => [e.payload.requestId, e.payload.allowed, e.payload.detail, e.payload.actor]), [
    [REQ, true, 'npm install left-pad', 'admin'],
    [DENY_REQ, false, 'rm -rf build', 'admin'],
  ]);
  for (const event of events) assert.doesNotThrow(() => TaskEventSchema.parse(event));
  assert.ok(buildOpenApiDocument('test').paths['/api/v1/stages/{id}/approvals/{requestId}'].post);
});
