import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AttemptInbox, CONTROL_MOUNT } from '../src/task-center/live-input.ts';
import { CODEX_HOME_MOUNT, codexApprovalLine, CodexDriver, codexServerRequest, codexSessionExists, readCodexState } from '../src/task-center/codex-live.ts';
import { workerCommand } from '../src/task-center/worker-command.ts';
import { DockerStageExecutor, logParser } from '../src/task-center/docker-executor.ts';
import { parseActivity } from '../src/task-center/activity.ts';
import { CodexAdapter } from '../src/cli/codex-adapter.ts';

const worker = { claudeAllowedTools: ['Read'], codexSandbox: 'workspace-write', image: 'agent-os-worker:latest', internalNetwork: 'net', gatewayName: 'gw', liveInput: true };
const agent = { id: 'coder', role: '程序员', capabilities: ['develop'], engine: 'codex', provider: 'openai', model: 'gpt-x', skills: [], maxConcurrency: 1 };

const THREAD = '01a1de63-8f1a-7801-abbb-ea17df7f1ff4';
/** app-server 的输出行（字段按 Codex 0.166.0 实际输出精简） */
const out = {
  threadReply: seq => ({ id: seq, result: { thread: { id: THREAD } } }),
  turnReply: (seq, turn) => ({ id: seq, result: { turn: { id: turn, status: 'inProgress' } } }),
  turnStarted: turn => ({ method: 'turn/started', params: { threadId: THREAD, turn: { id: turn, status: 'inProgress' } } }),
  turnCompleted: (turn, status = 'completed') => ({ method: 'turn/completed', params: { threadId: THREAD, turn: { id: turn, status, error: status === 'failed' ? { message: '上游 500' } : null } } }),
  command: (method, id, extra = {}) => ({ method, params: { threadId: THREAD, turnId: 't', item: { type: 'commandExecution', id, command: "/bin/bash -lc 'npm test'", status: 'inProgress', exitCode: null, ...extra } } }),
  message: text => ({ method: 'item/completed', params: { item: { type: 'agentMessage', id: 'm1', text } } }),
  approval: (id, command) => ({ method: 'item/commandExecution/requestApproval', id, params: { threadId: THREAD, turnId: 't2', itemId: 'call_9', command, cwd: '/w', reason: '要写仓库外的文件' } }),
};

/** inbox 里第 seq 条的协议消息 */
const line = (dir, seq) => JSON.parse(JSON.parse(readFileSync(join(dir, 'inbox', `${seq}.json`), 'utf8')).line);

test('a live Codex worker starts app-server through the relay; the prompt and permissions go through the protocol', () => {
  const live = workerCommand(agent, '提示词', worker, 'http://gw/openai/v1', true);
  assert.deepEqual(live.slice(0, 7), ['agent-os-relay', CONTROL_MOUNT, '--', 'codex', '--disable', 'plugins', 'app-server']);
  assert.ok(!live.includes('提示词'), 'the prompt is sent with turn/start, not on the command line');
  assert.ok(live.includes('otel.metrics_exporter="none"') && live.includes('model_providers.agent_os.base_url="http://gw/openai/v1"'));
  assert.ok(!live.some(arg => /dangerously|yolo|bypass|danger-full-access/.test(arg)));
  assert.deepEqual(workerCommand(agent, '提示词', worker, 'http://x').slice(0, 5), ['codex', '--disable', 'plugins', 'exec', '--json'], 'without live input Codex still runs exec');
});

test('the Codex parser reads app-server notifications like exec events; interrupted turns and retried errors are not failures', () => {
  const adapter = new CodexAdapter();
  const parse = message => adapter.parseEvents(JSON.stringify(message));
  assert.deepEqual(parse({ method: 'thread/started', params: { thread: { id: THREAD } } }), [{ type: 'session', sessionId: THREAD }]);
  assert.deepEqual(parse(out.command('item/started', 'call_1')), [{ type: 'tool_start', toolUseId: 'call_1', toolName: 'Bash', label: '运行命令', detail: "/bin/bash -lc 'npm test'" }]);
  assert.deepEqual(parse(out.command('item/completed', 'call_1', { status: 'completed', exitCode: 1 })), [{ type: 'tool_end', toolUseId: 'call_1', failed: true }]);
  assert.deepEqual(parse(out.command('item/completed', 'call_2', { status: 'declined' })), [{ type: 'tool_end', toolUseId: 'call_2', failed: true }], 'a declined command did not run');
  assert.deepEqual(parse(out.message('做完了')), [{ type: 'result', answer: '做完了' }]);
  assert.deepEqual(parse(out.turnCompleted('t1', 'interrupted')), []);
  assert.deepEqual(parse(out.turnCompleted('t1', 'failed')), [{ type: 'error', message: '上游 500' }]);
  assert.deepEqual(parse({ method: 'error', params: { error: { message: '重试中' }, willRetry: true } }), []);
  assert.deepEqual(parse(out.approval(0, 'touch x')), [], 'server requests are handled by the protocol driver');
  assert.deepEqual(parse(out.threadReply(3)), []);

  const parser = logParser('codex', undefined, { onTurnEnd: () => {} });
  parser.line('stdout', JSON.stringify(out.turnStarted('t1')));
  parser.line('stdout', JSON.stringify(out.turnCompleted('t1', 'interrupted')));
  assert.equal(parser.interrupted(), true);
  assert.equal(parser.cliError(), undefined);
  const steps = parseActivity('codex', [out.turnStarted('t1'), out.command('item/started', 'call_1'), out.turnCompleted('t1', 'interrupted')].map(m => JSON.stringify(m)).join('\n'));
  assert.deepEqual(steps.map(step => step.kind), ['tool', 'interrupted']);
});

test('approval requests from Codex become cards; answers match the request id type and only allow once', () => {
  const request = codexServerRequest(JSON.stringify(out.approval(0, 'touch /etc/x')));
  assert.deepEqual([request.id, request.rpcId, request.tool, request.input.command], ['0', 0, '运行命令', 'touch /etc/x']);
  assert.deepEqual(JSON.parse(codexApprovalLine(request, true, '')), { id: 0, result: { decision: 'accept' } });
  assert.deepEqual(JSON.parse(codexApprovalLine(request, false, '')), { id: 0, result: { decision: 'decline' } });
  const files = codexServerRequest(JSON.stringify({ method: 'item/fileChange/requestApproval', id: 1, params: { itemId: 'fc1', threadId: THREAD, turnId: 't' } }), new Map([['fc1', ['a.txt', 'b.txt']]]));
  assert.deepEqual([files.tool, files.input.file_path], ['修改文件', 'a.txt、b.txt']);
  const permissions = codexServerRequest(JSON.stringify({ method: 'item/permissions/requestApproval', id: 2, params: { permissions: { network: { enabled: true } } } }));
  assert.deepEqual(JSON.parse(codexApprovalLine(permissions, true, '')).result, { permissions: { network: { enabled: true } }, scope: 'turn' });
  assert.deepEqual(JSON.parse(codexApprovalLine(permissions, false, '')).result, { permissions: {} });
  const ask = codexServerRequest(JSON.stringify({ method: 'item/tool/requestUserInput', id: 3, params: {} }));
  assert.equal(ask.unsupported, true);
  assert.equal(JSON.parse(codexApprovalLine(ask, false, '不支持')).error.message, '不支持');
});

/** 假的 Docker：记下 docker run 的参数，日志由测试逐行推送 */
function fakeDocker() {
  const runs = [];
  const proc = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough(), kill() {} });
  return {
    runs, proc,
    remove: async () => {}, kill: async () => {},
    runDetached: async spec => { runs.push(spec); return 'container'; },
    followLogs: () => proc,
    wait: async () => 0,
    emit(message) { proc.stdout.write(`${JSON.stringify(message)}\n`); },
    finish() { proc.stdout.end(); proc.stderr.end(); setImmediate(() => proc.emit('close')); },
  };
}

function setup(t) {
  const dataDir = mkdtempSync(join(tmpdir(), 'codex-live-'));
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  const docker = fakeDocker();
  const workspaces = {
    prepareWorker: async () => ({ worktree: join(dataDir, 'wt'), mirror: join(dataDir, 'mirror'), branch: 'agent-os/w1', baseCommit: 'abc' }),
    inspectWorker: async () => ({ commits: [], dirty: false, modified: [], head: 'abc', containsBase: true }),
  };
  const executor = new DockerStageExecutor({ dataDir, worker, docker, workspaces });
  const stage = { id: 'st1', workItemId: 'w1', seq: 0, stageKey: 'develop', capability: 'develop', status: 'claimed', attempts: 1, agentId: 'coder' };
  const execution = { workItem: { id: 'w1', projectId: 'p', template: 'development', title: '加 HEAD', goal: '给 /echo 加 HEAD' }, stage, agent,
    project: { id: 'p', workspaceDir: dataDir }, signal: new AbortController().signal,
    modelAccess: { token: ['attempt', 'token', 'st1'].join('-'), anthropicBaseUrl: 'http://127.0.0.1:7421/anthropic', openaiBaseUrl: 'http://127.0.0.1:7421/openai/v1' } };
  return { dataDir, docker, executor, stage, execution };
}
/** 等条件成立：日志经 readline 异步处理，完整测试并发时固定等待不够（最多 5 秒） */
async function until(fn, what = '条件') {
  const deadline = Date.now() + 5000;
  for (;;) {
    const value = fn();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`等不到：${what}`);
    await new Promise(resolve => setTimeout(resolve, 10));
  }
}
/** 等容器「启动」，返回控制目录 */
const controlOf = docker => until(() => docker.runs[0], 'docker run').then(spec => spec.mounts.find(m => m.container === `${CONTROL_MOUNT}/inbox`).host.replace(/\/inbox$/, ''));
/** 推一行日志后，等核心处理到它（inbox 里出现第 seq 条，或控制目录里出现 file） */
const seqAt = (dir, seq) => until(() => existsSync(join(dir, 'inbox', `${seq}.json`)), `第 ${seq} 条输入`);
const fileAt = (dir, file) => until(() => existsSync(join(dir, file)), file);
const stateAt = (dir, test) => until(() => test(readCodexState(dir)), 'codex.json');

test('Docker executor (Codex): handshake, prompt after the thread starts, steer while running, and close once the turn ends', async t => {
  const { docker, executor, stage, execution } = setup(t);
  const running = executor.run(execution);
  const control = await controlOf(docker);
  const [spec] = docker.runs;
  assert.ok(spec.mounts.some(m => m.container === CODEX_HOME_MOUNT), 'the Codex session directory is saved per work item');
  assert.deepEqual([1, 2, 3].map(seq => line(control, seq).method), ['initialize', 'initialized', 'thread/start']);
  assert.deepEqual([line(control, 3).params.approvalPolicy, line(control, 3).params.sandbox], ['never', 'workspace-write']);
  await assert.rejects(executor.sendInput(stage, '太早了', 'admin'), /还没建立好/);

  docker.emit(out.threadReply(3));
  await seqAt(control, 4);
  const prompt = line(control, 4);
  assert.deepEqual([prompt.method, prompt.params.threadId, prompt.params.approvalPolicy], ['turn/start', THREAD, 'never']);
  assert.match(prompt.params.input[0].text, /给 \/echo 加 HEAD/);
  assert.match(prompt.params.input[0].text, /单独运行一条只含 git 的命令/, 'Codex is told to commit with a git-only command');
  docker.emit(out.turnReply(4, 't1'));
  docker.emit(out.turnStarted('t1'));
  await stateAt(control, state => state.turnId === 't1');
  assert.equal(await executor.sendInput(stage, '顺便补一条测试', 'admin'), 5);
  assert.deepEqual([line(control, 5).method, line(control, 5).params.expectedTurnId], ['turn/steer', 't1']);
  assert.deepEqual((await executor.liveState(stage)).inputs.map(i => [i.seq, i.text]), [[5, '顺便补一条测试']], 'the handshake and prompt are not listed as inputs');
  // 人能看到的过程里没有协议细节
  docker.emit(out.message('加好了'));
  docker.emit(out.turnCompleted('t1'));
  await fileAt(control, 'inbox/close');
  docker.finish();
  assert.match((await running).output, /加好了/);
});

test('Docker executor (Codex): take over, approvals on the turns the person starts, interrupt, and hand back after the running turn', async t => {
  const { docker, executor, stage, execution } = setup(t);
  const running = executor.run(execution);
  const control = await controlOf(docker);
  docker.emit(out.threadReply(3));
  docker.emit(out.turnReply(4, 't1'));
  docker.emit(out.turnStarted('t1'));
  await stateAt(control, state => state.turnId === 't1');

  await executor.takeOver(stage, 'admin');
  assert.equal(new AttemptInbox(control).lastSeq(), 4, 'Codex has no mode switch: approval policy applies per turn');
  docker.emit(out.turnCompleted('t1'));
  await stateAt(control, state => state.settledStartSeq === 4 && !state.turnId);
  assert.ok(!existsSync(join(control, 'inbox', 'close')), 'taken over: input stays open between turns');

  // 空闲时说话：开新一轮，接管的人开的轮越过沙箱时要问人
  assert.equal(await executor.sendInput(stage, '把配置也改了', 'admin'), 5);
  assert.deepEqual([line(control, 5).method, line(control, 5).params.approvalPolicy], ['turn/start', 'on-request']);
  docker.emit(out.turnReply(5, 't2'));
  docker.emit(out.turnStarted('t2'));
  docker.emit(out.approval(0, "/bin/bash -lc 'touch /etc/agent'"));
  await fileAt(control, 'approvals/0.json');
  const [card] = (await executor.liveState(stage)).approvals;
  assert.deepEqual([card.id, card.status, card.detail], ['0', 'pending', "/bin/bash -lc 'touch /etc/agent'"]);
  await executor.decide(stage, '0', true, 'admin');
  assert.deepEqual(line(control, 6), { id: 0, result: { decision: 'accept' } });
  // 用不到的服务端请求由核心直接拒绝，接管期间也一样
  docker.emit({ method: 'item/tool/requestUserInput', id: 1, params: {} });
  await seqAt(control, 7);
  assert.equal(line(control, 7).error.code, -32601);

  await executor.interrupt(stage, 'admin');
  assert.deepEqual([line(control, 8).method, line(control, 8).params.turnId], ['turn/interrupt', 't2']);
  docker.emit(out.turnCompleted('t2', 'interrupted'));
  await stateAt(control, state => state.settledStartSeq === 5 && !state.turnId);
  await assert.rejects(executor.interrupt(stage, 'admin'), /没有正在进行的一轮/);

  // 再开一轮，在它跑的时候交还：还有一轮在跑，先不关（关闭 stdin 时 Codex 立即退出）
  await executor.sendInput(stage, '收尾', 'admin');
  docker.emit(out.turnReply(9, 't3'));
  docker.emit(out.turnStarted('t3'));
  docker.emit(out.approval(2, "/bin/bash -lc 'curl example.com'"));
  await fileAt(control, 'approvals/2.json');
  await executor.handBack(stage);
  assert.ok(!existsSync(join(control, 'inbox', 'close')), 'a turn is running: hand back does not close yet');
  assert.deepEqual(line(control, 10), { id: 2, result: { decision: 'decline' } }, 'pending approvals are declined on hand back');
  docker.emit(out.message('收好了'));
  docker.emit(out.turnCompleted('t3'));
  await fileAt(control, 'inbox/close');
  docker.finish();
  const result = await running;
  assert.equal(result.needsAttention, undefined);
  assert.match(result.output, /收好了/);
});

test('Codex driver: a rejected steer is sent again as a new turn; replaying the log after a restart neither resends nor closes early', t => {
  const dir = mkdtempSync(join(tmpdir(), 'codex-driver-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const inbox = new AttemptInbox(dir);
  inbox.send(seq => JSON.stringify({ id: seq, method: 'thread/start', params: {} }), { kind: 'protocol', method: 'thread/start' });
  const log = [];
  const feed = (driver, message) => { log.push(JSON.stringify(message)); return driver.line(JSON.stringify(message)); };
  const driver = new CodexDriver(inbox, dir);
  feed(driver, out.threadReply(1));
  assert.equal(inbox.entries().length, 1, 'no saved prompt (resuming a session): nothing is sent');
  feed(driver, out.turnStarted('t0'));
  inbox.markTakenOver('admin');
  // 人发 steer 时这一轮刚好结束：Codex 拒绝，接管期间改为开新一轮
  inbox.send(seq => JSON.stringify({ id: seq, method: 'turn/steer', params: {} }), { actor: 'admin', text: '再看看', method: 'turn/steer' });
  assert.equal(feed(driver, out.turnCompleted('t0')), false, 'taken over: keep input open');
  feed(driver, { id: 2, error: { code: -32600, message: 'no active turn to steer' } });
  const retry = inbox.entries().at(-1);
  assert.deepEqual([retry.kind, retry.retryOf, retry.method, retry.text], ['retry', 2, 'turn/start', '再看看']);
  feed(driver, out.turnReply(retry.seq, 't1'));
  feed(driver, out.turnStarted('t1'));
  assert.equal(readCodexState(dir).turnId, 't1');
  inbox.releaseTakeover();
  // 核心重启：新的驱动从头重放日志；t0 的结束不能把输入关掉（之后还有在路上的 t1），也不再重发
  const replay = new CodexDriver(inbox, dir);
  const closes = log.map(text => replay.line(text));
  assert.deepEqual(closes, closes.map(() => false));
  assert.equal(inbox.entries().filter(entry => entry.kind === 'retry').length, 1);
  assert.equal(feed(replay, out.turnCompleted('t1')), true, 'the latest turn ended with nobody in control: close now');
});

test('Codex driver persists successful acquisition time and preserves it when replaying a resumed thread', t => {
  const dir = mkdtempSync(join(tmpdir(), 'codex-acquired-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const inbox = new AttemptInbox(dir);
  inbox.send(seq => JSON.stringify({ id: seq, method: 'thread/resume', params: { threadId: THREAD } }), { kind: 'protocol', method: 'thread/resume' });
  const driver = new CodexDriver(inbox, dir);
  const started = Date.now();
  driver.line(JSON.stringify(out.threadReply(1)));
  const state = readCodexState(dir);
  assert.equal(state.threadId, THREAD);
  assert.ok(Date.parse(state.acquiredAt) >= started);
  const acquiredAt = '2026-11-20T20:01:02.345Z';
  writeFileSync(join(dir, 'codex.json'), JSON.stringify({ ...state, acquiredAt }));
  const replay = new CodexDriver(inbox, dir);
  replay.line(JSON.stringify(out.threadReply(1)));
  assert.equal(readCodexState(dir).acquiredAt, acquiredAt);
  replay.line(JSON.stringify(out.turnStarted('next')));
  assert.equal(readCodexState(dir).acquiredAt, acquiredAt);
});

test('Docker executor (Codex): a thread that cannot start fails the attempt with the reason', async t => {
  const { docker, executor, execution } = setup(t);
  const running = executor.run(execution);
  const control = await controlOf(docker);
  docker.emit({ id: 3, error: { code: -32600, message: 'model provider unavailable' } });
  await fileAt(control, 'inbox/close');
  docker.finish();
  await assert.rejects(running, /Codex 没能开始会话：model provider unavailable/);
});

test('codexSessionExists finds the rollout file of the thread under the dated session folders', t => {
  const home = mkdtempSync(join(tmpdir(), 'codex-home-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  assert.equal(codexSessionExists(home, THREAD), false);
  const day = join(home, 'sessions', '2026', '11', '15');
  mkdirSync(day, { recursive: true });
  writeFileSync(join(day, 'rollout-2026-11-15T09-31-08-other-thread.jsonl'), '{}\n');
  assert.equal(codexSessionExists(home, THREAD), false);
  writeFileSync(join(day, `rollout-2026-11-15T09-31-08-${THREAD}.jsonl`), '{}\n');
  assert.equal(codexSessionExists(home, THREAD), true);
  rmSync(join(day, `rollout-2026-11-15T09-31-08-${THREAD}.jsonl`));
  writeFileSync(join(day, `rollout-2026-11-15T09-31-08-${THREAD}_01234567-89ab-cdef-0123-456789abcdef.jsonl`), '{}\n');
  assert.equal(codexSessionExists(home, THREAD), true, 'revert rollouts retain the thread id before the rollout suffix');
});

test('Docker executor (Codex): resuming reconnects the saved thread in the new worktree, already taken over, without the task prompt', async t => {
  const { docker, executor, stage, execution } = setup(t);
  // 第 1 次：拿到线程 id，正常结束
  const first = executor.run(execution);
  const control1 = await controlOf(docker);
  docker.emit(out.threadReply(3));
  await seqAt(control1, 4);
  docker.emit(out.turnReply(4, 't1'));
  docker.emit(out.turnStarted('t1'));
  docker.emit(out.turnCompleted('t1'));
  await fileAt(control1, 'inbox/close');
  docker.finish();
  await first;
  assert.deepEqual(await executor.resumeState(stage), { available: false, reason: '会话记录已清理或没有写出，不能接着这次会话；可以重试' }, 'Codex writes the rollout file; without it there is nothing to resume');
  const home = docker.runs[0].mounts.find(m => m.container === CODEX_HOME_MOUNT).host;
  mkdirSync(join(home, 'sessions', '2026', '11', '15'), { recursive: true });
  writeFileSync(join(home, 'sessions', '2026', '11', '15', `rollout-x-${THREAD}.jsonl`), '{}\n');
  assert.deepEqual(await executor.resumeState(stage), { available: true });

  // 第 2 次：接着第 1 次的线程
  const proc2 = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough(), kill() {} });
  docker.followLogs = () => proc2;
  const second = { ...stage, attempts: 2, resumedFrom: 1, takeover: { by: 'admin', at: new Date().toISOString() } };
  const resumed = executor.run({ ...execution, stage: second });
  await until(() => docker.runs[1], '第 2 次 docker run');
  const spec = docker.runs[1];
  const control2 = spec.mounts.find(m => m.container === `${CONTROL_MOUNT}/inbox`).host.replace(/\/inbox$/, '');
  assert.equal(spec.mounts.find(m => m.container === CODEX_HOME_MOUNT).host, home, 'the same work item session directory');
  const resume = line(control2, 3);
  assert.deepEqual([resume.method, resume.params.threadId, resume.params.approvalPolicy], ['thread/resume', THREAD, 'on-request']);
  assert.ok(existsSync(join(control2, 'takeover.json')), 'starts taken over');
  proc2.stdout.write(`${JSON.stringify(out.threadReply(3))}\n`);
  await stateAt(control2, state => state.threadId === THREAD);
  assert.equal(new AttemptInbox(control2).lastSeq(), 3, 'no task prompt: the context is in the thread, the person speaks first');
  assert.equal(await executor.sendInput(second, '接着做', 'admin'), 4);
  assert.deepEqual([line(control2, 4).method, line(control2, 4).params.approvalPolicy], ['turn/start', 'on-request']);
  proc2.stdout.write(`${JSON.stringify(out.turnReply(4, 't2'))}\n${JSON.stringify(out.turnStarted('t2'))}\n${JSON.stringify(out.turnCompleted('t2'))}\n`);
  await stateAt(control2, state => state.settledStartSeq === 4);
  assert.ok(!existsSync(join(control2, 'inbox', 'close')), 'a turn ending does not close input while held');
  assert.deepEqual(await executor.resumeState(second), { available: true }, 'the resumed attempt can be resumed again: the thread id is recorded again');
  await executor.handBack(second);
  assert.ok(existsSync(join(control2, 'inbox', 'close')));
  proc2.stdout.end(); proc2.stderr.end(); setImmediate(() => proc2.emit('close'));
  assert.equal((await resumed).needsAttention, undefined);
});

test('the Codex exec policy in the Worker image only lets git staging, commits and read-only queries past the sandbox', () => {
  const rules = readFileSync(new URL('../docker/worker/codex/rules/agent-os.rules', import.meta.url), 'utf8');
  const patterns = [...rules.matchAll(/^prefix_rule\(pattern = (\[[^\]]*\]), decision = "(\w+)"\)$/gm)].map(([, pattern, decision]) => [JSON.parse(pattern), decision]);
  const ruleLines = rules.split('\n').filter(line => line.trim() && !line.startsWith('#'));
  assert.equal(patterns.length, ruleLines.length, 'every rule line is a plain prefix_rule');
  assert.deepEqual(patterns.map(([pattern]) => pattern.join(' ')).sort(),
    ['git add', 'git commit', 'git diff', 'git log', 'git mv', 'git rev-parse', 'git rm', 'git show', 'git status']);
  assert.ok(patterns.every(([, decision]) => decision === 'allow'));
  const dockerfile = readFileSync(new URL('../docker/worker/Dockerfile', import.meta.url), 'utf8');
  assert.match(dockerfile, /^COPY codex\/ \/etc\/codex\/$/m, 'installed as the system-level policy');
});
