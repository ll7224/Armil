import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AttemptInbox, CONTROL_MOUNT, claudeInterruptLine, TurnTracker } from '../src/task-center/live-input.ts';
import { DockerStageExecutor, logParser } from '../src/task-center/docker-executor.ts';
import { GitWorkspaces } from '../src/task-center/git-workspace.ts';
import { openDatabase } from '../src/task-center/db.ts';
import { TaskStore } from '../src/task-center/store.ts';
import { AgentRegistry } from '../src/task-center/agents.ts';
import { TaskScheduler } from '../src/task-center/scheduler.ts';
import { ModelAccessRegistry } from '../src/task-center/model-proxy.ts';

const worker = { claudeAllowedTools: ['Read', 'Bash'], codexSandbox: 'workspace-write', image: 'agent-os-worker:latest', internalNetwork: 'net', gatewayName: 'gw', liveInput: true };
const agent = { id: 'coder', role: '程序员', capabilities: ['product', 'develop'], engine: 'claude-code', provider: 'anthropic', model: 'claude-x', skills: [], maxConcurrency: 1 };

// Claude Code 实际输出的几种行（2026-11-14 在 Worker 镜像里用假模型核实）
const line = event => JSON.stringify(event);
const interruptAck = seq => line({ type: 'control_response', response: { subtype: 'success', request_id: `interrupt-${seq}`, response: { still_queued: [] } } });
const interruptedTurn = line({ type: 'result', subtype: 'error_during_execution', is_error: true, result: '', session_id: 's' });
const okTurn = text => line({ type: 'result', subtype: 'success', is_error: false, result: text, session_id: 's' });
const failedTurn = line({ type: 'result', subtype: 'success', is_error: true, result: 'API Error: 500', session_id: 's' });

test('the interrupt request carries its input number, and a turn ended right after its acknowledgement counts as interrupted, not failed', () => {
  assert.deepEqual(JSON.parse(claudeInterruptLine(7)), { type: 'control_request', request_id: 'interrupt-7', request: { subtype: 'interrupt' } });
  const tracker = new TurnTracker();
  assert.equal(tracker.line(interruptAck(3)), undefined);
  assert.deepEqual(tracker.line(interruptedTurn), { ok: false, interrupted: true });
  assert.equal(tracker.interrupted(), true);
  assert.deepEqual(tracker.line(okTurn('继续做完了')), { ok: true, interrupted: false });
  assert.equal(tracker.interrupted(), false);
  assert.deepEqual(tracker.line(failedTurn), { ok: false, interrupted: false }, 'an error without a preceding interrupt is a real error');

  const turns = [];
  const parser = logParser('claude-code', undefined, { onTurnEnd: turn => turns.push(turn) });
  parser.line('stdout', interruptAck(3));
  parser.line('stdout', interruptedTurn);
  assert.equal(parser.cliError(), undefined, 'the interrupted turn is not a CLI error');
  assert.equal(parser.interrupted(), true);
  parser.line('stdout', failedTurn);
  assert.match(parser.cliError(), /API Error/);
  parser.line('stdout', okTurn('好了'));
  assert.equal(parser.cliError(), undefined, 'a later successful turn clears the earlier error');
  assert.equal(parser.answer(), '好了');
  assert.deepEqual(turns.map(t => t.interrupted), [true, false, false]);
  // 不是多轮会话时行为不变
  const single = logParser('claude-code');
  single.line('stdout', failedTurn);
  single.line('stdout', okTurn('x'));
  assert.match(single.cliError(), /API Error/);
});

test('an interrupt sent while idle (between turns) does not make the next turn\'s real error look interrupted', () => {
  // 2026-11-14 真实验收的顺序：上一轮结束 → 打断的回应（空闲时）→ 下一轮的 system/init → 这一轮真的出错
  const init = JSON.stringify({ type: 'system', subtype: 'init', session_id: 's' });
  const tracker = new TurnTracker();
  tracker.line(okTurn('上一轮'));
  tracker.line(interruptAck(10));
  tracker.line(init);
  assert.deepEqual(tracker.line(failedTurn), { ok: false, interrupted: false });
  // 一轮之中打断：init 在前、回应在后，仍认得出来
  tracker.line(init);
  tracker.line(interruptAck(11));
  assert.deepEqual(tracker.line(interruptedTurn), { ok: false, interrupted: true });
  // result 行的字段顺序随 CLI 版本变化（真实的 2.1.x 以 duration_api_ms 开头），按字段判断
  const reordered = JSON.stringify({ duration_api_ms: 1, type: 'result', subtype: 'success', is_error: false, result: 'ok' });
  assert.deepEqual(new TurnTracker().line(reordered), { ok: true, interrupted: false });
});

test('the inbox marks a takeover, refuses it once input is closed, and keeps interrupts out of the messages you added', t => {
  const dir = mkdtempSync(join(tmpdir(), 'takeover-inbox-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const inbox = new AttemptInbox(dir);
  inbox.send('prompt', { actor: 'core' });
  inbox.markTakenOver('admin');
  assert.equal(inbox.takenOver(), true);
  assert.equal(inbox.send(claudeInterruptLine, { actor: 'admin', kind: 'interrupt' }), 2);
  assert.equal(JSON.parse(JSON.parse(readFileSync(join(dir, 'inbox', '2.json'), 'utf8')).line).request_id, 'interrupt-2');
  inbox.send('{"type":"user"}', { actor: 'admin', text: '换个做法' });
  assert.deepEqual(inbox.inputs().map(i => [i.seq, i.text]), [[3, '换个做法']]);
  inbox.releaseTakeover();
  assert.equal(inbox.takenOver(), false);
  inbox.close();
  assert.throws(() => inbox.markTakenOver('admin'), /接管没有生效/);
  assert.equal(inbox.takenOver(), false, 'the marker is withdrawn');
});

test('git baseline: the attempt start commit is still in history after new commits, not after a rewrite', async t => {
  const { fixtureGitReader } = await import('./helpers/worker-git.mjs');
  const repo = mkdtempSync(join(tmpdir(), 'takeover-git-'));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { encoding: 'utf8' }).trim();
  git('init', '-q', '-b', 'main');
  writeFileSync(join(repo, 'a.txt'), '1\n'); git('add', '.'); git('commit', '-q', '-m', 'base');
  const workspaces = new GitWorkspaces(join(repo, 'data'), undefined, fixtureGitReader);
  const workspace = await workspaces.prepareWorker('p', repo, 'HEAD', 'w', 'a1');
  writeFileSync(join(repo, 'a.txt'), '2\n'); git('commit', '-q', '-am', 'more');
  execFileSync('git', ['-C', workspace.worktree, 'pull', '--ff-only', repo, 'main']);
  const { head, containsBase } = await workspaces.inspectWorker(workspace, false);
  assert.deepEqual({ head, containsBase }, { head: git('rev-parse', 'HEAD'), containsBase: true });
  const fromWorktree = (...args) => execFileSync('git', ['-C', workspace.worktree, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args]);
  fromWorktree('checkout', '-q', '--orphan', 'other'); fromWorktree('commit', '-q', '-m', 'rewritten');
  assert.equal((await workspaces.inspectWorker(workspace, false)).containsBase, false);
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

/** 假的 Docker：记下 docker run 的参数，日志由测试逐行推送，退出码可设 */
function fakeDocker() {
  const runs = [];
  const proc = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough(), kill() {} });
  return {
    runs, proc, exitCode: 0,
    remove: async () => {}, kill: async () => {},
    runDetached: async spec => { runs.push(spec); return 'container'; },
    followLogs() { this.followed = true; return proc; },
    async wait() { return this.exitCode; },
    finish() { proc.stdout.end(); proc.stderr.end(); setImmediate(() => proc.emit('close')); },
  };
}

/** 本机 Docker 执行器 + 假容器：返回执行器、阶段、跑起来的 Promise 与控制目录 */
async function runLive(t, { baseline = { head: 'head1234', containsBase: true } } = {}) {
  const dataDir = mkdtempSync(join(tmpdir(), 'takeover-exec-'));
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  const docker = fakeDocker();
  const workspaces = {
    prepareWorker: async () => ({ worktree: join(dataDir, 'wt'), mirror: join(dataDir, 'mirror'), branch: 'agent-os/w1', baseCommit: 'base1234' }),
    inspectWorker: async () => ({ ...baseline, commits: [{ sha: 'c1', subject: '加 HEAD' }], dirty: true, modified: ['src/echo.ts'] }),
  };
  const executor = new DockerStageExecutor({ dataDir, worker, docker, workspaces });
  const stage = { id: 'st1', workItemId: 'w1', seq: 0, stageKey: 'develop', capability: 'develop', status: 'claimed', attempts: 1, agentId: 'coder' };
  const running = executor.run({ workItem: { id: 'w1', projectId: 'p', template: 'development', title: '加 HEAD', goal: '给 /echo 加 HEAD' }, stage, agent,
    project: { id: 'p', workspaceDir: dataDir }, signal: new AbortController().signal,
    modelAccess: { token: ['attempt', 'token', 'st1'].join('-'), anthropicBaseUrl: 'http://127.0.0.1:7421/anthropic', openaiBaseUrl: 'http://127.0.0.1:7421/openai/v1' } });
  // 等执行器启动容器并开始跟随日志：之后推送的日志行才会被处理
  await until(() => docker.followed, '启动容器并跟随日志');
  const control = docker.runs[0].mounts.find(m => m.container === `${CONTROL_MOUNT}/inbox`).host.replace(/\/inbox$/, '');
  const emit = async text => { docker.proc.stdout.write(`${text}\n`); await new Promise(resolve => setTimeout(resolve, 20)); };
  return { executor, stage, running, docker, control, emit };
}

test('without a takeover, a turn that ends in error also closes input instead of waiting for the silent timeout', async t => {
  const { running, docker, control, emit } = await runLive(t);
  await emit(failedTurn);
  assert.ok(existsSync(join(control, 'inbox', 'close')));
  docker.exitCode = 1;
  docker.finish();
  await assert.rejects(running, /API Error/);
});

test('Docker executor: a takeover keeps input open across turns, interrupts only while held, and hands back after checking the baseline', async t => {
  const { executor, stage, running, docker, control, emit } = await runLive(t);
  await assert.rejects(executor.interrupt(stage, 'admin'), /只有接管之后/);
  await executor.takeOver(stage, 'admin');
  // 接管时切到 default 权限模式（第三片），是第 2 条输入
  assert.deepEqual(JSON.parse(JSON.parse(readFileSync(join(control, 'inbox', '2.json'), 'utf8')).line).request, { subtype: 'set_permission_mode', mode: 'default' });
  await emit(okTurn('第一轮做完了'));
  assert.ok(!existsSync(join(control, 'inbox', 'close')), 'a finished turn does not end a taken-over session');
  assert.equal((await executor.liveState(stage)).available, true);
  assert.equal(await executor.sendInput(stage, '再加一条 HEAD 的测试', 'admin'), 3);
  assert.equal(await executor.interrupt(stage, 'admin'), 4);
  assert.equal(JSON.parse(JSON.parse(readFileSync(join(control, 'inbox', '4.json'), 'utf8')).line).request.subtype, 'interrupt');
  await emit(interruptAck(4));
  await emit(interruptedTurn);
  assert.ok(!existsSync(join(control, 'inbox', 'close')));
  await emit(okTurn('按你说的改好了'));
  const snapshot = await executor.handBack(stage);
  assert.deepEqual(snapshot, { head: 'head1234', commits: [{ sha: 'c1', subject: '加 HEAD' }], modified: ['src/echo.ts'] });
  assert.ok(existsSync(join(control, 'inbox', 'close')), 'handing back closes input so the CLI finishes');
  assert.ok(!existsSync(join(control, 'takeover.json')));
  docker.finish();
  const result = await running;
  assert.match(result.output, /按你说的改好了/);
  assert.equal(result.needsAttention, undefined);
});

test('handing back after an interrupt with nothing more asks a human instead of failing; a rewritten branch cannot be handed back', async t => {
  const interrupted = await runLive(t);
  await interrupted.executor.takeOver(interrupted.stage, 'admin');
  await interrupted.executor.interrupt(interrupted.stage, 'admin');
  await interrupted.emit(interruptAck(3));
  await interrupted.emit(interruptedTurn);
  await interrupted.executor.handBack(interrupted.stage);
  interrupted.docker.exitCode = 1; // CLI 在被打断的一轮之后收到 EOF 以 1 退出（已核实）
  interrupted.docker.finish();
  const result = await interrupted.running;
  assert.match(result.needsAttention, /最后一轮被打断后没有再继续/);

  const rewritten = await runLive(t, { baseline: { head: 'other', containsBase: false } });
  await rewritten.executor.takeOver(rewritten.stage, 'admin');
  await assert.rejects(rewritten.executor.handBack(rewritten.stage), /分支历史被改写.*base1234/);
  assert.ok(existsSync(join(rewritten.control, 'takeover.json')), 'the takeover stays when hand-back is refused');
  assert.ok(!existsSync(join(rewritten.control, 'inbox', 'close')));
  rewritten.docker.finish();
  await rewritten.running.catch(() => {});
});

function openStore(t) {
  const dir = mkdtempSync(join(tmpdir(), 'takeover-store-'));
  const { db } = openDatabase(join(dir, 'tc.db'));
  t.after(() => { db.close(); rmSync(dir, { recursive: true, force: true }); });
  return { dir, db, store: new TaskStore(db) };
}

test('store: a takeover belongs to one attempt, is idempotent for the same person, blocks running corrections, and every takeover has an end', t => {
  const { store } = openStore(t);
  const item = store.createWorkItem({ projectId: 'p', template: 'development', title: '加 HEAD', goal: 'g' });
  const develop = store.listStageTasks(item.id)[0];
  assert.throws(() => store.takeOver(develop.id, 1, 'admin'), /已经结束或换了一次尝试/, 'a stage that is not running cannot be taken over');
  const claimed = store.claimStage(develop.id, 'core', 60_000, 'coder');
  const held = store.takeOver(develop.id, claimed.attempts, 'admin');
  assert.equal(held.takeover.by, 'admin');
  assert.equal(store.takeOver(develop.id, claimed.attempts, 'admin').takeover.at, held.takeover.at, 'same person again returns the same takeover');
  assert.throws(() => store.takeOver(develop.id, claimed.attempts, 'feishu:someone'), /已由 admin 接管/);
  const events = () => store.listEventsAfter(0).filter(e => e.type === 'stage_task.takeover').map(e => e.payload.action);
  assert.deepEqual(events(), ['taken']);

  const current = store.getWorkItem(item.id);
  assert.throws(() => store.receiveInstruction(item.id, { clientKey: 'k1', body: '换个做法', mode: 'constraint', expectedControlVersion: current.controlVersion }, 'coordinator'),
    /正由 admin 直接接管，总管只旁观/);
  assert.equal(store.getWorkItem(item.id).controlVersion, current.controlVersion, 'the attempt stays current: its result will still count');

  store.recordTakeoverInterrupt(held, 4, 'admin');
  const snapshot = { head: 'abc', commits: [], modified: ['a.ts'] };
  assert.equal(store.endTakeover(develop.id, claimed.attempts, 'admin', 'handed_back', { snapshot }).takeover, undefined);
  assert.deepEqual(events(), ['taken', 'interrupted', 'handed_back']);
  assert.deepEqual(store.listEventsAfter(0).filter(e => e.type === 'stage_task.takeover').at(-1).payload.snapshot, snapshot);

  // 接管只对那次尝试有效：尝试结束后自然失效
  store.takeOver(develop.id, claimed.attempts, 'admin');
  store.failStage(store.getStageTask(develop.id), 'core', '容器以退出码 1 结束');
  assert.equal(store.getStageTask(develop.id).takeover, undefined);
});

test('HTTP: take over, interrupt and hand back through the executor; refusals say why; activity and events match the contract', async t => {
  const { dir, db, store } = openStore(t);
  const { AdminTokenStore } = await import('../src/task-center/auth.ts');
  const { UsageLedger } = await import('../src/task-center/usage-ledger.ts');
  const { createTaskCenterServer } = await import('../src/task-center/http.ts');
  const { StageActivitySchema, TaskEventSchema, buildOpenApiDocument } = await import('../src/task-center/api-contract.ts');
  const item = store.createWorkItem({ projectId: 'p', template: 'development', title: '加 HEAD', goal: 'g' });
  const develop = store.listStageTasks(item.id)[0];
  store.claimStage(develop.id, 'core', 60_000, 'coder');
  const calls = [];
  let markFails = false, rewritten = false;
  const liveInput = {
    liveState: async () => ({ available: true, inputs: [] }),
    sendInput: async () => 2,
    takeOver: async (stage, actor) => { calls.push(['takeOver', actor]); if (markFails) throw new Error('这次执行刚好给出结论、已经结束输入，接管没有生效'); },
    interrupt: async () => { calls.push(['interrupt']); return 5; },
    handBack: async () => { calls.push(['handBack']); if (rewritten) throw new Error('分支历史被改写'); return { head: 'h', commits: [{ sha: 'c', subject: 's' }], modified: [] }; },
  };
  const token = new AdminTokenStore(db).issue();
  const server = createTaskCenterServer({ store, tokens: new AdminTokenStore(db), projects: [{ id: 'p', name: 'P', workspaceDir: dir, maxConcurrency: 1, models: {} }], ledger: new UsageLedger(db),
    readLog: async () => ({ attempt: 1, text: '' }), liveInput });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}/api/v1/stages/${develop.id}`;
  const headers = { authorization: `Bearer ${token}` };
  const post = async (action, attempt = '1') => { const res = await fetch(`${base}/${action}${attempt === null ? '' : `?attempt=${attempt}`}`, { method: 'POST', headers }); return { status: res.status, body: await res.json() }; };
  const activity = async () => StageActivitySchema.parse(await (await fetch(`${base}/activity`, { headers })).json());

  assert.deepEqual((await activity()).takeover, { available: true });
  // 尝试号过期（页面停在旧的一次执行）或没带：一律 409，不接管、不调用执行器
  for (const attempt of ['2', '0', null]) {
    const stale = await post('takeover', attempt);
    assert.equal(stale.status, 409);
    assert.match(stale.body.error, /执行尝试已变化/);
  }
  assert.equal(store.getStageTask(develop.id).takeover, undefined, 'a stale takeover does not take over');
  assert.deepEqual(calls, []);
  const notHeld = await post('interrupt');
  assert.equal(notHeld.status, 409);
  assert.match(notHeld.body.error, /先接管/);

  markFails = true;
  const missed = await post('takeover');
  assert.equal(missed.status, 409);
  assert.equal(store.getStageTask(develop.id).takeover, undefined, 'a takeover that did not take effect is withdrawn');
  markFails = false;

  const taken = await post('takeover');
  assert.equal(taken.status, 200);
  assert.equal(taken.body.stageTask.takeover.by, 'admin');
  assert.equal((await activity()).takeover.by, 'admin');
  for (const action of ['interrupt', 'handback']) {
    const stale = await post(action, '2');
    assert.equal(stale.status, 409, `a stale ${action} is refused`);
    assert.match(stale.body.error, /执行尝试已变化/);
  }
  assert.deepEqual(calls, [['takeOver', 'admin'], ['takeOver', 'admin']], 'stale interrupt / hand-back never reach the executor');
  assert.equal(store.getStageTask(develop.id).takeover.by, 'admin', 'still held after stale requests');
  assert.deepEqual(await post('interrupt'), { status: 202, body: { seq: 5 } });
  rewritten = true;
  const refused = await post('handback');
  assert.equal(refused.status, 409);
  assert.match(refused.body.error, /改写/);
  assert.equal(store.getStageTask(develop.id).takeover.by, 'admin', 'still held after a refused hand-back');
  rewritten = false;
  const back = await post('handback');
  assert.equal(back.status, 200);
  assert.equal(back.body.stageTask.takeover, undefined);
  assert.deepEqual(back.body.snapshot.commits, [{ sha: 'c', subject: 's' }]);
  assert.deepEqual(calls.map(c => c[0]), ['takeOver', 'takeOver', 'interrupt', 'handBack', 'handBack']);

  const steps = store.listEventsAfter(0).filter(e => e.type === 'stage_task.takeover');
  assert.deepEqual(steps.map(e => e.payload.action), ['taken', 'cancelled', 'taken', 'interrupted', 'handed_back']);
  for (const event of [...steps, ...store.listEventsAfter(0).filter(e => e.type === 'stage_task.updated')]) assert.doesNotThrow(() => TaskEventSchema.parse(event));
  const paths = buildOpenApiDocument('test').paths;
  for (const action of ['takeover', 'interrupt', 'handback']) assert.ok(paths[`/api/v1/stages/{id}/${action}`].post);
});

test('scheduler: while a person holds the takeover, waiting for them is neither silence nor counted toward the duration limit', async t => {
  const { dir, store } = openStore(t);
  const project = { id: 'demo', name: 'demo', workspaceDir: dir, maxConcurrency: 1, models: {}, limits: { silentTimeoutMs: 200, maxDurationMs: 400 } };
  let finish;
  const executor = {
    run: ({ signal }) => new Promise((resolve, reject) => {
      finish = () => resolve({ output: '交还后做完了' });
      signal.addEventListener('abort', () => reject(new Error(String(signal.reason?.message ?? '中止'))), { once: true });
    }),
    inspectInterrupted: async () => ({ kind: 'restart' }),
  };
  const scheduler = new TaskScheduler(store, executor, [project], {
    agents: new AgentRegistry([{ ...agent, projects: ['demo'] }], [project]), owner: 'core', leaseMs: 90_000, pollIntervalMs: 10,
    modelAccess: { registry: new ModelAccessRegistry(), anthropicBaseUrl: 'http://unused/anthropic', openaiBaseUrl: 'http://unused/openai/v1' },
  });
  const item = store.createWorkItem({ projectId: 'demo', template: 'product-analysis', title: '写个 hello', goal: 'g' });
  const idle = scheduler.runUntilIdle();
  const until = async check => { for (let i = 0; i < 200 && !check(); i++) await new Promise(r => setTimeout(r, 10)); assert.ok(check()); };
  await until(() => finish);
  const stage = store.listStageTasks(item.id)[0];
  store.takeOver(stage.id, store.getStageTask(stage.id).attempts, 'admin');
  // 远超静默超时与时长上限
  await new Promise(resolve => setTimeout(resolve, 700));
  assert.equal(store.getStageTask(stage.id).status, 'claimed', 'not aborted for silence or paused for duration while held');
  store.endTakeover(stage.id, store.getStageTask(stage.id).attempts, 'admin', 'handed_back');
  finish();
  await idle;
  const done = store.getStageTask(stage.id);
  assert.notEqual(done.status, 'failed');
  assert.doesNotMatch(`${done.error ?? ''}${done.attentionReason ?? ''}`, /静默超时|时长上限/);
});
