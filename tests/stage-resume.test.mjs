import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CLAUDE_HOME_MOUNT, CONTROL_MOUNT, claudeSessionExists } from '../src/task-center/live-input.ts';
import { DockerStageExecutor } from '../src/task-center/docker-executor.ts';
import { workerCommand } from '../src/task-center/worker-command.ts';
import { openDatabase } from '../src/task-center/db.ts';
import { TaskStore } from '../src/task-center/store.ts';
import { AgentRegistry } from '../src/task-center/agents.ts';
import { TaskScheduler } from '../src/task-center/scheduler.ts';
import { ModelAccessRegistry } from '../src/task-center/model-proxy.ts';

const worker = { claudeAllowedTools: ['Read'], codexSandbox: 'workspace-write', image: 'agent-os-worker:latest', internalNetwork: 'net', gatewayName: 'gw', liveInput: true };
const agent = { id: 'coder', role: '程序员', capabilities: ['product', 'develop'], engine: 'claude-code', provider: 'anthropic', model: 'claude-x', skills: [], maxConcurrency: 1 };
const SESSION = '85dc85fe-bc45-4683-b2dd-2edd976441af';

test('the live command names the session: a fresh attempt gets --session-id, a resumed one --resume with the same id', () => {
  const fresh = workerCommand(agent, 'p', worker, 'http://x', true, { id: SESSION, resume: false });
  assert.deepEqual(fresh.slice(fresh.indexOf('--session-id'), fresh.indexOf('--session-id') + 2), ['--session-id', SESSION]);
  assert.ok(!fresh.includes('--resume'));
  const resumed = workerCommand(agent, 'p', worker, 'http://x', true, { id: SESSION, resume: true });
  assert.deepEqual(resumed.slice(resumed.indexOf('--resume'), resumed.indexOf('--resume') + 2), ['--resume', SESSION]);
  assert.ok(!resumed.includes('--session-id'));
  assert.deepEqual(resumed.slice(resumed.indexOf('--permission-mode'), resumed.indexOf('--permission-mode') + 2), ['--permission-mode', 'dontAsk'], 'still dontAsk on the command line');
  assert.ok(!workerCommand(agent, 'p', worker, 'http://x').some(arg => arg === '--session-id' || arg === '--resume'), 'one-shot runs keep no session');
});

test('a session file is found under any project directory, the way Claude Code stores it per working directory', t => {
  const home = mkdtempSync(join(tmpdir(), 'claude-home-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  assert.equal(claudeSessionExists(home, SESSION), false);
  mkdirSync(join(home, 'projects', '-work-attempt-1'), { recursive: true });
  assert.equal(claudeSessionExists(home, SESSION), false);
  writeFileSync(join(home, 'projects', '-work-attempt-1', `${SESSION}.jsonl`), '{}\n');
  assert.equal(claudeSessionExists(home, SESSION), true);
});

function fakeDocker() {
  const runs = [];
  const procs = [];
  return {
    runs, procs,
    remove: async () => {}, kill: async () => {},
    runDetached: async spec => { runs.push(spec); return spec.name; },
    followLogs: () => { const proc = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough(), kill() {} }); procs.push(proc); return proc; },
    wait: async () => 0,
    finish(i) { const proc = procs[i]; proc.stdout.end(); proc.stderr.end(); setImmediate(() => proc.emit('close')); },
  };
}

function liveExecutor(t, options = {}) {
  const dataDir = mkdtempSync(join(tmpdir(), 'resume-exec-'));
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  const docker = fakeDocker();
  const workspaces = {
    prepareWorker: async (project, source, base, workItemId, key) => ({ worktree: join(dataDir, 'wt', key), mirror: join(dataDir, 'mirror'), branch: 'agent-os/w1', baseCommit: 'base1234' }),
    inspectWorker: async () => ({ commits: [], dirty: false, modified: [], containsBase: true }),
  };
  const executor = new DockerStageExecutor({ dataDir, worker: { ...worker, ...options.worker }, docker, workspaces });
  const run = stage => executor.run({ workItem: { id: 'w1', projectId: 'p', template: 'development', title: 't', goal: '给 /echo 加 HEAD' }, stage, agent,
    project: { id: 'p', workspaceDir: dataDir }, signal: new AbortController().signal,
    modelAccess: { token: ['attempt', 'token', String(stage.attempts)].join('-'), anthropicBaseUrl: 'http://127.0.0.1:7421/anthropic', openaiBaseUrl: 'http://127.0.0.1:7421/openai/v1' } });
  return { dataDir, docker, executor, run };
}
const record = (dataDir, attempt) => JSON.parse(readFileSync(join(dataDir, 'attempts', 'st1', `attempt-${attempt}.json`), 'utf8'));
const tick = () => new Promise(resolve => setTimeout(resolve, 30));
/** 等条件成立：执行器准备 worktree、跟随日志都是异步的，完整测试并发时固定等待不够（最多 5 秒） */
async function until(fn, what = '条件') {
  const deadline = Date.now() + 5000;
  for (;;) {
    const value = fn();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`等不到：${what}`);
    await new Promise(resolve => setTimeout(resolve, 10));
  }
}

test('Docker executor: each live attempt saves its session per work item; resuming starts with --resume, already taken over, without the task prompt', async t => {
  const { dataDir, docker, executor, run } = liveExecutor(t);
  const first = { id: 'st1', workItemId: 'w1', seq: 0, stageKey: 'develop', capability: 'develop', status: 'claimed', attempts: 1, agentId: 'coder' };
  const running = run(first);
  await until(() => docker.procs[0], '跟随第 1 次的日志');
  const one = record(dataDir, 1);
  assert.match(one.sessionId, /^[0-9a-f-]{36}$/);
  assert.equal(one.claudeHome, join(realpathSync(dataDir), 'sessions', 'w1', 'claude'));
  assert.equal(statSync(one.claudeHome).mode & 0o777, 0o700, 'session records hold tool output: only the core user can read them');
  assert.deepEqual(docker.runs[0].mounts.find(m => m.container === CLAUDE_HOME_MOUNT), { host: one.claudeHome, container: CLAUDE_HOME_MOUNT });
  assert.deepEqual(docker.runs[0].command.slice(docker.runs[0].command.indexOf('--session-id'), docker.runs[0].command.indexOf('--session-id') + 2), ['--session-id', one.sessionId]);
  docker.procs[0].stdout.write(`${JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: '做完了', session_id: one.sessionId })}\n`);
  await until(() => existsSync(join(one.controlDir, 'inbox', 'close')), '第 1 次关闭输入');
  docker.finish(0);
  await running;
  assert.deepEqual(await executor.resumeState(first), { available: false, reason: '会话记录已清理或没有写出，不能接着这次会话；可以重试' }, 'the CLI writes the session file; without it there is nothing to resume');
  mkdirSync(join(one.claudeHome, 'projects', '-wt-a1'), { recursive: true });
  writeFileSync(join(one.claudeHome, 'projects', '-wt-a1', `${one.sessionId}.jsonl`), '{}\n');
  assert.deepEqual(await executor.resumeState(first), { available: true });

  const second = { ...first, attempts: 2, resumedFrom: 1, takeover: { by: 'admin', at: new Date().toISOString() } };
  const resumed = run(second);
  await until(() => docker.procs[1], '跟随第 2 次的日志');
  const spec = docker.runs[1];
  assert.deepEqual(spec.command.slice(spec.command.indexOf('--resume'), spec.command.indexOf('--resume') + 2), ['--resume', one.sessionId]);
  assert.equal(record(dataDir, 2).sessionId, one.sessionId, 'resuming keeps the session id, so it can be resumed again');
  assert.deepEqual(spec.mounts.find(m => m.container === CLAUDE_HOME_MOUNT).host, one.claudeHome, 'the same work item session directory');
  const control = spec.mounts.find(m => m.container === `${CONTROL_MOUNT}/inbox`).host.replace(/\/inbox$/, '');
  const inbox = readdirSync(join(control, 'inbox')).filter(name => /^\d+\.json$/.test(name));
  assert.deepEqual(inbox, ['1.json'], 'no task prompt: the context is in the session, the person speaks first');
  assert.deepEqual(JSON.parse(JSON.parse(readFileSync(join(control, 'inbox', '1.json'), 'utf8')).line).request, { subtype: 'set_permission_mode', mode: 'default' });
  assert.ok(existsSync(join(control, 'takeover.json')), 'starts taken over');
  assert.equal((await executor.liveState(second)).available, true);
  docker.procs[1].stdout.write(`${JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: '接着做完了', session_id: one.sessionId })}\n`);
  await tick();
  assert.ok(!existsSync(join(control, 'inbox', 'close')), 'a turn ending does not close input while held');
  await executor.handBack(second).catch(() => {}); // 假工作区没有 baseline：只为结束这次执行
  docker.finish(1);
  await resumed.catch(() => {});
});

test('Docker executor refuses to resume without a saved session, and reports why resuming is unavailable', async t => {
  const off = liveExecutor(t, { worker: { liveInput: false } });
  assert.match((await off.executor.resumeState({ id: 'st1', attempts: 1 })).reason, /没有打开运行中输入/);
  await assert.rejects(off.run({ id: 'st1', workItemId: 'w1', seq: 0, stageKey: 'develop', capability: 'develop', status: 'claimed', attempts: 2, agentId: 'coder', resumedFrom: 1 }), /不能接着会话/);
  const on = liveExecutor(t);
  assert.match((await on.executor.resumeState({ id: 'st1', attempts: 1 })).reason, /没有保存会话/);
  await assert.rejects(on.run({ id: 'st1', workItemId: 'w1', seq: 0, stageKey: 'develop', capability: 'develop', status: 'claimed', attempts: 2, agentId: 'coder', resumedFrom: 1 }), /找不到第 1 次执行的会话记录/);
});

function openStore(t) {
  const dir = mkdtempSync(join(tmpdir(), 'resume-store-'));
  const { db } = openDatabase(join(dir, 'tc.db'));
  t.after(() => { db.close(); rmSync(dir, { recursive: true, force: true }); });
  return { dir, db, store: new TaskStore(db) };
}

test('store: resuming keeps the agent, and the next claim continues that attempt\'s session already taken over; the request is used once', t => {
  const { store } = openStore(t);
  const item = store.createWorkItem({ projectId: 'p', template: 'product-analysis', title: 't', goal: 'g' });
  const [stage] = store.listStageTasks(item.id);
  const first = store.claimStage(stage.id, 'core', 60_000, 'coder');
  store.markNeedsAttention(first, 'core', '接管期间最后一轮被打断后没有再继续');
  store.controlWorkItem(item.id, 'resume', { stageId: stage.id, attempt: 1 }, 'admin');
  const ready = store.getStageTask(stage.id);
  assert.deepEqual([ready.status, ready.retryAgentId, ready.resumeRequest], ['ready', 'coder', { attempt: 1, by: 'admin' }]);
  assert.equal(store.claimStage(stage.id, 'core', 60_000, 'other'), undefined, 'only the same agent can continue its session');
  const second = store.claimStage(stage.id, 'core', 60_000, 'coder');
  assert.deepEqual([second.attempts, second.resumedFrom, second.takeover?.by, second.resumeRequest], [2, 1, 'admin', undefined]);
  const steps = store.listEventsAfter(0).filter(e => e.type === 'stage_task.takeover').map(e => e.payload);
  assert.deepEqual(steps.map(s => [s.action, s.attempt, s.resumedFrom]), [['taken', 2, 1]]);
  const controlled = store.listEventsAfter(0).filter(e => e.type === 'work_item.controlled').map(e => e.payload);
  assert.deepEqual(controlled.map(c => [c.action, c.attempt, c.newAgentId]), [['resume', 1, 'coder']]);

  // 续接的这次又受阻后，普通重试是全新的会话：不再带 resumedFrom，也不自动接管
  store.markNeedsAttention(second, 'core', '又受阻了');
  store.controlWorkItem(item.id, 'retry', { stageId: stage.id, attempt: 2 }, 'admin');
  assert.equal(store.getStageTask(stage.id).resumeRequest, undefined);
  const plain = store.claimStage(stage.id, 'core', 60_000, 'coder');
  assert.deepEqual([plain.attempts, plain.resumedFrom, plain.takeover], [3, undefined, undefined]);

  const never = store.createWorkItem({ projectId: 'p', template: 'product-analysis', title: 't3', goal: 'g' });
  const [unrun] = store.listStageTasks(never.id);
  store.markNeedsAttention(store.claimStage(unrun.id, 'core', 60_000), 'core', 'x');
  assert.throws(() => store.controlWorkItem(never.id, 'resume', { stageId: unrun.id, attempt: 1 }, 'admin'), /没有可以接着的会话/);
});

test('scheduler: a resumed attempt runs on this machine even when remote machines have room, keeps the agent, and starts taken over', async t => {
  const { dir, store } = openStore(t);
  const project = { id: 'demo', name: 'demo', workspaceDir: dir, maxConcurrency: 1, models: {} };
  const executions = [];
  const executor = {
    run: async execution => { executions.push(execution); return executions.length === 1 ? { output: '', needsAttention: '接管期间最后一轮被打断后没有再继续' } : { output: '接着做完了' }; },
    inspectInterrupted: async () => ({ kind: 'restart' }),
    ensureStopped: async () => {},
  };
  const reserved = [];
  const machines = { reserve: (projectId, stageId) => { reserved.push(stageId); return 'm1'; }, bindingReason: () => undefined, release: () => {}, canTake: () => true, localReady: () => true };
  const scheduler = new TaskScheduler(store, executor, [project], {
    agents: new AgentRegistry([{ ...agent, projects: ['demo'] }], [project]), owner: 'core', leaseMs: 90_000, pollIntervalMs: 10, machines,
    modelAccess: { registry: new ModelAccessRegistry(), anthropicBaseUrl: 'http://unused/anthropic', openaiBaseUrl: 'http://unused/openai/v1' },
  });
  const item = store.createWorkItem({ projectId: 'demo', template: 'product-analysis', title: 't', goal: 'g' });
  await scheduler.runUntilIdle();
  const [stage] = store.listStageTasks(item.id);
  assert.equal(store.getStageTask(stage.id).status, 'needs_attention');
  assert.equal(reserved.length, 1, 'the first attempt went to the remote machine');
  await assert.rejects(scheduler.controlWorkItem(item.id, 'resume', { stageId: stage.id, attempt: 1, agentId: 'someone-else' }, 'admin'), /只能沿用原来的 Agent/);
  await scheduler.controlWorkItem(item.id, 'resume', { stageId: stage.id, attempt: 1 }, 'admin');
  await scheduler.runUntilIdle();
  assert.equal(reserved.length, 1, 'the resumed attempt was not offered to remote machines');
  assert.deepEqual([executions[1].stage.resumedFrom, executions[1].stage.takeover?.by, executions[1].agent.id, executions[1].machineId], [1, 'admin', 'coder', undefined]);

});

test('HTTP: activity says whether a blocked attempt can be resumed; resume is refused with the reason or passed to task control', async t => {
  const { dir, db, store } = openStore(t);
  const { AdminTokenStore } = await import('../src/task-center/auth.ts');
  const { UsageLedger } = await import('../src/task-center/usage-ledger.ts');
  const { createTaskCenterServer } = await import('../src/task-center/http.ts');
  const { StageActivitySchema, buildOpenApiDocument } = await import('../src/task-center/api-contract.ts');
  const item = store.createWorkItem({ projectId: 'p', template: 'product-analysis', title: 't', goal: 'g' });
  const [stage] = store.listStageTasks(item.id);
  store.markNeedsAttention(store.claimStage(stage.id, 'core', 60_000, 'coder'), 'core', '被打断后没有再继续');
  let resumable = { available: false, reason: '会话记录已清理或没有写出，不能接着这次会话；可以重试' };
  const controlled = [];
  const liveInput = { liveState: async () => ({ available: false, reason: '这次执行已经给出结论或已结束', inputs: [], approvals: [] }), resumeState: async () => resumable };
  const controls = { controlWorkItem: async (id, action, input, actor) => { controlled.push([id, action, input.stageId, actor]); }, workItemControls: () => undefined };
  const token = new AdminTokenStore(db).issue();
  const server = createTaskCenterServer({ store, tokens: new AdminTokenStore(db), projects: [{ id: 'p', name: 'P', workspaceDir: dir, maxConcurrency: 1, models: {} }], ledger: new UsageLedger(db),
    readLog: async () => ({ attempt: 1, text: '' }), liveInput, controls });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}/api/v1`;
  const headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };
  const activity = async () => StageActivitySchema.parse(await (await fetch(`${base}/stages/${stage.id}/activity`, { headers })).json());
  assert.deepEqual((await activity()).resume, resumable);
  const refused = await fetch(`${base}/work-items/${item.id}/resume`, { method: 'POST', headers, body: JSON.stringify({ stageId: stage.id, attempt: 1 }) });
  assert.equal(refused.status, 409);
  assert.match((await refused.json()).error, /会话记录已清理/);
  assert.deepEqual(controlled, []);
  resumable = { available: true };
  assert.deepEqual((await activity()).resume, { available: true });
  const ok = await fetch(`${base}/work-items/${item.id}/resume`, { method: 'POST', headers, body: JSON.stringify({ stageId: stage.id, attempt: 1 }) });
  assert.equal(ok.status, 200);
  assert.deepEqual(controlled, [[item.id, 'resume', stage.id, 'admin']]);
  assert.ok(buildOpenApiDocument('test').paths['/api/v1/work-items/{id}/resume'].post);
});
