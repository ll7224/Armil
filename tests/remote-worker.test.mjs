import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDatabase } from '../src/task-center/db.ts';
import { TaskStore } from '../src/task-center/store.ts';
import { fixtureGitReader } from './helpers/worker-git.mjs';
import { GitWorkspaces } from '../src/task-center/git-workspace.ts';
import { AgentRegistry } from '../src/task-center/agents.ts';
import { TaskScheduler } from '../src/task-center/scheduler.ts';
import { RoutingExecutor, createMockExecutor } from '../src/task-center/executor.ts';
import { ModelAccessRegistry } from '../src/task-center/model-proxy.ts';
import { MachineStore, JOIN_CODE_TTL_MS } from '../src/task-center/machines.ts';
import { PlacedCliExecutor, RemoteStageExecutor } from '../src/task-center/remote-executor.ts';
import { createWorkerEntryServer, MAX_WORKER_JSON_BYTES, proxyConnectOptions } from '../src/task-center/worker-entry.ts';
import { CoreError, DockerContainerRunner, WorkerDaemon } from '../src/task-center/worker-daemon.ts';
import { checkPlacements } from '../scripts/acceptance/invariants.ts';

const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
async function waitFor(check, what, timeoutMs = 20_000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`等待超时：${what}`);
    await sleep(25);
  }
}
const listen = server => new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));

test('machines: a join code works once within 10 minutes; credentials are stored hashed and stop working when revoked', () => {
  const { db } = openDatabase(':memory:');
  const clock = { now: Date.parse('2026-11-01T00:00:00Z') };
  const machines = new MachineStore(db, () => clock.now);
  const { code } = machines.createJoinCode({ name: '书房 Mac mini', maxConcurrency: 2, projects: ['demo'] });
  const { machine, credential } = machines.redeem(code);
  assert.deepEqual([machine.name, machine.maxConcurrency, machine.projects], ['书房 Mac mini', 2, ['demo']]);
  assert.throws(() => machines.redeem(code), /已被使用/);
  assert.equal(machines.authenticate(credential).id, machine.id);
  const stored = JSON.stringify(db.prepare('SELECT * FROM worker_machines').all()) + JSON.stringify(db.prepare('SELECT * FROM worker_join_codes').all());
  assert.ok(!stored.includes(credential) && !stored.includes(code), 'only hashes are stored');

  const late = machines.createJoinCode({ name: 'late', maxConcurrency: 1 });
  clock.now += JOIN_CODE_TTL_MS + 1;
  assert.throws(() => machines.redeem(late.code), /已过期/);
  assert.equal(machines.update(machine.id, { name: '书房', maxConcurrency: 1, projects: null }).projects, undefined);
  assert.ok(machines.revoke(machine.id));
  assert.equal(machines.authenticate(credential), undefined);
  assert.throws(() => machines.update(machine.id, { name: 'x', maxConcurrency: 1 }), /已吊销/);
  db.close();
});

test('token binding: a remote attempt token only works through that machine tunnel; local tokens never work through a tunnel', () => {
  const access = new ModelAccessRegistry();
  const remoteToken = access.issue({ projectId: 'p', machineId: 'm1' });
  const localToken = access.issue({ projectId: 'p' });
  access.bindOrigin('127.0.0.1', 50001, 'm1');
  access.bindOrigin('127.0.0.1', 50002, 'm2');
  const via = port => ({ remoteAddress: '::ffff:127.0.0.1', remotePort: port });
  assert.ok(access.resolve(remoteToken, via(50001)));
  assert.equal(access.resolve(remoteToken, via(50002)), undefined, 'another machine');
  assert.equal(access.resolve(remoteToken, via(40000)), undefined, 'not through a tunnel');
  assert.equal(access.resolve(localToken, via(50001)), undefined, 'local token through a tunnel');
  assert.ok(access.resolve(localToken, via(40000)));
  access.unbindOrigin('127.0.0.1', 50001);
  assert.equal(access.resolve(remoteToken, via(50001)), undefined);
});

/**
 * 不需要 Docker 的容器替身：在 worktree 里提交一个文件、输出 Claude 的结果行；hang 时一直等到被中止。
 * receipts 为 false 时模拟不支持停止回执的旧守护进程；scratch 为挂起前留下的未提交文件；
 * edit 为 true 时提交后再改动已跟踪的文件、不提交（守护进程应上报为未提交的改动）。
 */
function fakeRunner({ hang = false, file = 'export.js', receipts = true, scratch, edit = false } = {}) {
  const runs = [];
  const runner = {
    runs, readGit: fixtureGitReader,
    /** 确认过停止的尝试；stopFailure 设置时模拟 Docker 查询失败 */
    stopped: [],
    stopFailure: undefined,
    async check() { return undefined; },
    async run({ name, spec, mirror, worktree, onLine, signal }) {
      runs.push({ name, spec, mirror, worktree });
      onLine({ stream: 'stdout', text: JSON.stringify({ type: 'system', subtype: 'init', session_id: 's' }) });
      if (hang && scratch && runs.length === 1) writeFileSync(join(worktree, scratch), '还没提交的草稿\n');
      if (hang && runs.length === 1) {
        await new Promise((_resolve, reject) => {
          if (signal.aborted) return reject(new Error('aborted'));
          signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
        });
      }
      writeFileSync(join(worktree, file), 'export const x = 1;\n');
      git(worktree, 'add', '.');
      git(worktree, '-c', 'user.name=w', '-c', 'user.email=w@w', 'commit', '-q', '-m', '远端提交');
      if (edit) writeFileSync(join(worktree, file), 'export const x = 2;\n');
      onLine({ stream: 'stderr', text: 'warn: 示例' });
      onLine({ stream: 'stdout', text: JSON.stringify({ type: 'result', subtype: 'success', result: '远端完成导出', session_id: 's' }) });
      return 0;
    },
  };
  if (receipts) runner.ensureStopped = async key => { if (runner.stopFailure) throw new Error(runner.stopFailure); runner.stopped.push(key); };
  return runner;
}

async function harness(t, { leaseMs = 3_000, localReady = false } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'remote-worker-'));
  /**
   * 收尾按创建的倒序执行：先停守护进程与调度器，再关服务与数据库，最后删目录。
   * 不能各自注册 t.after：node 按注册顺序执行，先删目录时守护进程可能还在写文件（ENOTEMPTY），
   * 一个收尾失败后其余的不再执行，留下的服务与定时器让测试进程无法退出（#134）。
   */
  const cleanups = [() => rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })];
  t.after(async () => {
    // 某项收尾失败也继续执行其余各项，最后再报出第一个错误
    const errors = [];
    for (const cleanup of cleanups.reverse()) {
      try { await cleanup(); } catch (error) { errors.push(error); }
    }
    if (errors.length) throw errors[0];
  });
  const source = join(root, 'source');
  execFileSync('git', ['init', '-q', '-b', 'main', source]);
  writeFileSync(join(source, 'README.md'), '# demo\n');
  git(source, 'add', '.');
  git(source, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'init');

  const { db } = openDatabase(join(root, 'tc.db'));
  cleanups.push(() => db.close());
  const store = new TaskStore(db);
  const dataDir = join(root, 'core');
  const workspaces = new GitWorkspaces(dataDir);
  const machines = new MachineStore(db);
  const access = new ModelAccessRegistry();
  const worker = { image: 'agent-os-worker:latest', internalNetwork: 'n', gatewayName: 'g', claudeAllowedTools: ['Read'], codexSandbox: 'workspace-write', memory: '1g', cpus: '1' };
  const remote = new RemoteStageExecutor({ dataDir, worker, workspaces, store, machines, leaseMs });
  remote.localCliReady = localReady;
  const project = { id: 'demo', name: 'demo', workspaceDir: source, maxConcurrency: 2, models: {}, baseRef: 'HEAD' };
  const agents = new AgentRegistry([
    { id: 'coder', role: '程序员', capabilities: ['develop'], engine: 'claude-code', provider: 'anthropic', model: 'm', skills: [], projects: ['demo'], maxConcurrency: 2 },
  ], [project]);
  const localRuns = [];
  const local = { async run(execution) { localRuns.push(execution.stage.id); return { output: '本机执行' }; }, async inspectInterrupted() { return { kind: 'restart' }; } };
  const stopAtDelivery = { async run() { return { output: '', needsAttention: '测试到交付为止' }; }, async inspectInterrupted() { return { kind: 'restart' }; } };
  const scheduler = new TaskScheduler(store, new RoutingExecutor({ direct: createMockExecutor(1), cli: new PlacedCliExecutor(local, remote), core: { deliver: stopAtDelivery, ci: stopAtDelivery, merge: stopAtDelivery, release: stopAtDelivery } }), [project], {
    agents, owner: 'core', leaseMs, pollIntervalMs: 50, globalConcurrency: 1, machines: remote,
    modelAccess: { registry: access, anthropicBaseUrl: 'http://127.0.0.1:7421/anthropic', openaiBaseUrl: 'http://127.0.0.1:7421/openai/v1' },
  });
  cleanups.push(() => scheduler.stop());

  // 假的模型代理：按连接来源核对令牌，回显结果
  const fakeProxy = createServer((req, res) => {
    const context = access.resolve(req.headers['x-api-key'], req.socket);
    res.writeHead(context ? 200 : 401, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ stageId: context?.stageId ?? null }));
  });
  const proxyPort = await listen(fakeProxy);
  cleanups.push(() => { fakeProxy.closeAllConnections(); fakeProxy.close(); });
  const entry = createWorkerEntryServer({ machines, remote, access, modelProxy: { host: '127.0.0.1', port: proxyPort }, egressProxy: { host: '127.0.0.1', port: proxyPort }, leaseMs });
  const entryPort = await listen(entry);
  cleanups.push(() => { entry.closeAllConnections(); entry.close(); });
  const coreUrl = `http://127.0.0.1:${entryPort}`;

  const joinMachine = async (name = '远端一号', projects) => {
    const { code } = machines.createJoinCode({ name, maxConcurrency: 1, ...(projects ? { projects } : {}) });
    const reply = await post(coreUrl, '/worker/v1/join', { code });
    return reply.body;
  };
  const daemon = (credential, runner, extra = {}) => {
    const d = new WorkerDaemon({ coreUrl, credential, dataDir: join(root, `daemon-${Math.random().toString(36).slice(2)}`), listenHost: '127.0.0.1', modelPort: 0, egressPort: 0,
      runner, version: 'test', pollMs: 50, heartbeatMs: 300, log: () => {}, ...extra });
    cleanups.push(() => d.stop());
    return d;
  };
  const publish = (extra = {}) => store.createWorkItem({ projectId: 'demo', template: 'development', title: '加导出', goal: '支持导出 CSV', ...extra });
  return { root, db, store, machines, remote, scheduler, access, coreUrl, join: joinMachine, daemon, publish, localRuns, workspaces, entry };
}

/** 发 JSON 请求，返回状态码与解析后的响应 */
function post(base, path, body, credential) {
  const payload = JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const req = request(new URL(path, base), { method: 'POST', headers: { 'content-type': 'application/json', ...(credential ? { authorization: `Bearer ${credential}` } : {}) } }, async res => {
      let text = '';
      for await (const chunk of res) text += chunk;
      resolve({ status: res.statusCode, body: text ? JSON.parse(text) : {} });
    });
    req.on('error', reject);
    req.end(payload);
  });
}

const develop = (store, item) => store.listStageTasks(item.id).find(stage => stage.stageKey === 'develop');

test('remote develop stage: the core assigns it to the machine, code goes there and back as bundles, logs are parsed, and delivery continues on the core', async t => {
  const h = await harness(t);
  const { credential, machineId } = await h.join();
  const runner = fakeRunner({ edit: true });
  const daemon = h.daemon(credential, runner);
  // 记下远端执行器交给调度器的结果，核对守护进程上报的改动
  const results = [];
  const run = h.remote.run.bind(h.remote);
  h.remote.run = async execution => { const result = await run(execution); results.push(result); return result; };
  await daemon.start();
  await waitFor(() => h.remote.anyOnline(), 'machine online');
  const item = h.publish();
  h.scheduler.start();

  await waitFor(() => develop(h.store, item).status === 'completed', 'develop completed');
  const stage = develop(h.store, item);
  assert.match(stage.result, /远端完成导出/);
  assert.match(stage.result, /新增提交：\n- [0-9a-f]{8} 远端提交/);
  assert.deepEqual(results[0].changes.commits.map(c => c.subject), ['远端提交']);
  assert.deepEqual(results[0].changes.modified, ['export.js'], 'uncommitted edits stay remote, but the daemon reports which tracked files changed');
  assert.deepEqual(h.localRuns, [], 'nothing ran on the core host');

  // 提交已经回到核心的分支上，交付照常在核心继续
  const branch = `agent-os/${item.id}`;
  const mirror = h.workspaces.mirrorPath('demo');
  assert.equal(git(mirror, 'log', '-1', '--format=%s', branch), '远端提交');
  assert.equal(git(mirror, 'show', `${branch}:export.js`), 'export const x = 1;');
  // 核对结果包的临时仓库建在核心私有的 git-tmp 里、用完即删，不留在工作项的 worktree 目录旁
  assert.deepEqual(readdirSync(join(h.root, 'core', 'git-tmp')), []);
  assert.ok(!readdirSync(h.workspaces.worktreeDir(item.id)).some(name => name.startsWith('.git-import-')));
  await waitFor(() => h.store.listStageTasks(item.id).find(s => s.stageKey === 'deliver')?.status === 'needs_attention', 'delivery reached on the core');

  // 容器规格与本机相同：代理地址指向远端网关、只带临时令牌；日志落盘在核心
  const { spec, worktree } = runner.runs[0];
  assert.equal(spec.env.ANTHROPIC_BASE_URL, 'http://agent-os-gateway:7421/anthropic');
  assert.match(spec.env.ANTHROPIC_API_KEY, /^aos_px_/);
  assert.equal(spec.env.ANTHROPIC_MODEL, 'm');
  assert.ok(!JSON.stringify(spec).includes(credential), 'the machine credential is not given to the container');
  assert.ok(worktree.includes('daemon-'));
  const log = readFileSync(join(h.root, 'core', 'logs', stage.id, 'attempt-1.log'), 'utf8');
  assert.match(log, /\[stderr\] warn: 示例/);
  assert.match(log, /"result":"远端完成导出"/);

  // 时间线与审计：派给机器、收下结果
  const events = h.store.listWorkItemEvents(item.id).filter(e => e.type === 'attempt.machine').map(e => [e.payload.action, e.payload.machineId, e.payload.attempt]);
  assert.deepEqual(events, [['assigned', machineId, 1], ['result', machineId, 1]]);
  assert.deepEqual(checkPlacements(h.store.listWorkItemEvents(item.id)), []);
});

test('remote completion drains byte-bounded log packets and a lost reply does not append them twice', async t => {
  const h = await harness(t, { leaseMs: 12_000 });
  const { credential } = await h.join();
  const runner = fakeRunner();
  const run = runner.run.bind(runner);
  runner.run = async input => {
    for (let i = 0; i < 5_001; i++) input.onLine({ stream: 'stderr', text: `行号 ${i}` });
    for (let i = 0; i < 4; i++) input.onLine({ stream: 'stderr', text: `大日志 ${i} ${'字'.repeat(900_000)}` });
    return run(input);
  };
  const daemon = h.daemon(credential, runner);
  const json = daemon.json.bind(daemon);
  const packets = [];
  daemon.json = async (method, path, body) => {
    const hasLogs = path.endsWith('/heartbeat') && body.attempts.some(report => report.lines?.length);
    if (hasLogs) {
      assert.ok(Buffer.byteLength(JSON.stringify(body)) <= MAX_WORKER_JSON_BYTES);
      packets.push(body);
    }
    const reply = await json(method, path, body);
    if (hasLogs && packets.length === 1) throw new Error('核心收到第一批，客户端没收到回执');
    return reply;
  };
  await daemon.start();
  const item = h.publish();
  h.scheduler.start();
  await waitFor(() => develop(h.store, item).status === 'completed', 'large log delivered');
  const stage = develop(h.store, item);
  const log = readFileSync(join(h.root, 'core', 'logs', stage.id, 'attempt-1.log'), 'utf8');
  assert.ok(packets.length >= 4);
  assert.equal(packets[0], packets[1], 'network retry uses the same batch IDs and contents');
  assert.equal((log.match(/\[stderr\] 行号 /g) ?? []).length, 5_001);
  assert.equal((log.match(/\[stderr\] 大日志 /g) ?? []).length, 4);
  assert.equal((log.match(/远端完成导出/g) ?? []).length, 1);
  assert.match(stage.result, /远端完成导出/);
});

test('the core accepts a result only after its last log batch, and refuses non-contiguous batches without appending duplicates', async t => {
  const h = await harness(t);
  const { credential } = await h.join();
  const daemon = h.daemon(credential, fakeRunner({ hang: true }));
  await daemon.start();
  await waitFor(() => h.remote.anyOnline(), 'online');
  const item = h.publish();
  h.scheduler.start();
  await waitFor(() => daemon.attempts.length === 1, 'running remotely');
  const key = daemon.attempts[0];
  const stage = develop(h.store, item);
  const logPath = join(h.root, 'core', 'logs', stage.id, 'attempt-1.log');
  // 守护进程的第 1 批日志（init 行）已被核心收下
  await waitFor(() => existsSync(logPath) && readFileSync(logPath, 'utf8').includes('"subtype":"init"'), 'first batch delivered');
  const result = body => post(h.coreUrl, `/worker/v1/attempts/${key}/result`, body, credential);
  const beat = attempts => post(h.coreUrl, '/worker/v1/heartbeat', { attempts }, credential);

  // 结果声称的最后批次与核心收到的对不上：拒收，尝试仍在进行
  const early = await result({ exitCode: 0, lastBatch: 0 });
  assert.equal(early.status, 409);
  assert.match(early.body.error, /最后一个日志批次尚未确认/);
  assert.equal((await result({ exitCode: 0 })).status, 409, 'a result without lastBatch after logs were batched is refused too');
  // 跳过一批：拒收整个心跳；重发已收下的批次：忽略，不重复写入
  const gap = await beat([{ key, batch: 3, lines: [{ stream: 'stdout', text: '跳号的日志' }] }]);
  assert.equal(gap.status, 409);
  assert.match(gap.body.error, /日志批次不连续/);
  assert.equal((await beat([{ key, batch: 1, lines: [{ stream: 'stdout', text: '重发的日志' }] }])).status, 200);
  const log = readFileSync(logPath, 'utf8');
  assert.ok(!log.includes('跳号的日志') && !log.includes('重发的日志'));
  assert.equal(develop(h.store, item).status, 'claimed', 'refused uploads do not settle the attempt');
  assert.deepEqual(daemon.attempts, [key]);
});

test('a log batch the core keeps refusing abandons only that attempt; other attempts on the machine keep flowing', async t => {
  const h = await harness(t);
  const { code } = h.machines.createJoinCode({ name: '双路机器', maxConcurrency: 2 });
  const { credential } = (await post(h.coreUrl, '/worker/v1/join', { code })).body;
  const base = fakeRunner();
  const run = base.run.bind(base);
  // 两个尝试都先输出日志，等两边都有待发的日志再结束：之后的心跳包同时带着两个尝试的批次
  let emitted = 0;
  let victim;
  let mixed = 0;
  const runner = { ...base, async run(input) {
    input.onLine({ stream: 'stdout', text: `开始 ${input.name}` });
    emitted++;
    await waitFor(() => emitted >= 2, 'both attempts have logs');
    input.onLine({ stream: 'stdout', text: `两个尝试均已开始 ${input.name}` });
    await waitFor(() => mixed >= 1, 'a mixed log packet was refused');
    return run(input);
  } };
  const daemon = h.daemon(credential, runner);
  const errors = [];
  const remoteRun = h.remote.run.bind(h.remote);
  h.remote.run = async execution => {
    try { return await remoteRun(execution); } catch (error) { errors.push({ stageId: execution.stage.id, message: error.message }); throw error; }
  };
  // 核心对受害尝试的日志一律回 400（模拟格式被拒、过大等再发也不会成功的拒收）
  const json = daemon.json.bind(daemon);
  daemon.json = async (method, path, body) => {
    // Select the victim from an actual mixed packet before any of its logs are
    // accepted. Selecting after observing runner.runs races a completed upload.
    if (path.endsWith('/heartbeat') && !victim && body.attempts.length > 1) {
      victim = body.attempts.find(report => report.lines?.length)?.key;
    }
    if (path.endsWith('/heartbeat') && victim && body.attempts.some(r => r.key === victim && r.lines?.length)) {
      if (body.attempts.length > 1) mixed++;
      throw new CoreError(400, '请求格式错误：测试拒收');
    }
    return json(method, path, body);
  };
  await daemon.start();
  await waitFor(() => h.remote.anyOnline(), 'online');
  const [a, b] = [h.publish({ title: '甲' }), h.publish({ title: '乙' })];
  h.scheduler.start();
  await waitFor(() => mixed >= 1, 'a mixed log packet was refused');
  const victimItem = [a, b].find(item => develop(h.store, item).id === victim.replace(/-a1$/, ''));
  const otherItem = victimItem === a ? b : a;

  await waitFor(() => develop(h.store, otherItem).status === 'completed', 'the other attempt completed despite the refusals');
  await waitFor(() => errors.some(e => e.stageId === develop(h.store, victimItem).id), 'victim reported as failed');
  assert.ok(mixed >= 1, 'a packet carrying both attempts was refused at least once');
  const failure = errors.find(e => e.stageId === develop(h.store, victimItem).id);
  assert.match(failure.message, /核心拒收了这次尝试的日志.*测试拒收/);
  // 被拒收的批次连同之后的日志都丢弃了，没有写进核心的日志
  const victimLog = readFileSync(join(h.root, 'core', 'logs', develop(h.store, victimItem).id, 'attempt-1.log'), 'utf8');
  assert.ok(!victimLog.includes('远端完成导出'));
  assert.match(readFileSync(join(h.root, 'core', 'logs', develop(h.store, otherItem).id, 'attempt-1.log'), 'utf8'), /远端完成导出/);
  await waitFor(() => !daemon.attempts.includes(victim), 'victim attempt left the daemon');
});

test('lost contact: no heartbeat for the lease voids the attempt, its late results are refused, and the stage is reassigned', async t => {
  const h = await harness(t, { leaseMs: 1_000 });
  const first = await h.join();
  // 上线但不启动定时心跳：领到指派后就「断网」
  const frozen = h.daemon(first.credential, fakeRunner({ hang: true }));
  await frozen.checkStatus();
  await frozen.pollOnce();
  const item = h.publish();
  h.scheduler.start();
  await waitFor(() => h.remote.running(first.machineId).length === 1, 'assigned to the frozen machine');
  await frozen.pollOnce();
  await waitFor(() => frozen.attempts.length === 1, 'frozen daemon picked it up');
  const key = frozen.attempts[0];

  await waitFor(() => h.store.listWorkItemEvents(item.id).some(e => e.type === 'attempt.machine' && e.payload.action === 'voided'), 'voided', 15_000);
  const voided = h.store.listWorkItemEvents(item.id).find(e => e.type === 'attempt.machine' && e.payload.action === 'voided');
  assert.match(voided.payload.reason, /失联/);
  // 作废后的上传一律拒收；下次心跳被告知终止容器
  assert.equal((await post(h.coreUrl, `/worker/v1/attempts/${key}/result`, { exitCode: 0 }, first.credential)).status, 409);
  // 「恢复网络」时自检不通过，避免这台机器又被指派
  frozen.status = { ready: false, reason: '测试：断网后不再接任务' };
  await frozen.heartbeat();
  await waitFor(() => frozen.attempts.length === 0, 'frozen container stopped');

  // 另一台机器上线后接手重跑
  const second = await h.join();
  const daemon = h.daemon(second.credential, fakeRunner());
  await daemon.start();
  await waitFor(() => develop(h.store, item).status === 'completed', 'rerun completed', 20_000);
  assert.equal(develop(h.store, item).attempts, 2);
  const actions = h.store.listWorkItemEvents(item.id).filter(e => e.type === 'attempt.machine').map(e => `${e.payload.attempt}:${e.payload.action}:${e.payload.machineId === first.machineId ? 'A' : 'B'}`);
  assert.deepEqual(actions, ['1:assigned:A', '1:voided:A', '2:assigned:B', '2:result:B']);
  assert.deepEqual(checkPlacements(h.store.listWorkItemEvents(item.id)), []);
});

test('revoking a machine voids its running attempt immediately and its credential stops working', async t => {
  const h = await harness(t);
  const { credential, machineId } = await h.join();
  const daemon = h.daemon(credential, fakeRunner({ hang: true }));
  await daemon.start();
  await waitFor(() => h.remote.anyOnline(), 'online');
  const item = h.publish();
  h.scheduler.start();
  await waitFor(() => daemon.attempts.length === 1, 'running remotely');
  h.machines.revoke(machineId);
  h.remote.revokeMachine(machineId);
  await waitFor(() => h.store.listWorkItemEvents(item.id).some(e => e.type === 'attempt.machine' && e.payload.action === 'voided'), 'voided');
  assert.equal((await post(h.coreUrl, '/worker/v1/poll', {}, credential)).status, 401);
  // 没有其他机器、本机也不可用：阶段放回就绪等待
  await waitFor(() => develop(h.store, item).status === 'ready', 'back to ready');
  assert.equal(h.remote.anyOnline(), false);
});

test('tunnel: the daemon forwards proxy traffic through the entry, and only the assigned machine can use an attempt token', async t => {
  const h = await harness(t);
  const { credential, machineId } = await h.join();
  const daemon = h.daemon(credential, fakeRunner(), { modelPort: 0 });
  await daemon.start();
  const port = daemon.tunnelPorts.model;
  const bound = h.access.issue({ projectId: 'demo', stageId: 's-remote', machineId });
  const other = h.access.issue({ projectId: 'demo', stageId: 's-other', machineId: 'someone-else' });
  const local = h.access.issue({ projectId: 'demo', stageId: 's-local' });
  const call = token => new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, path: '/anthropic/v1/messages', method: 'POST', headers: { 'x-api-key': token } }, async res => {
      let text = '';
      for await (const chunk of res) text += chunk;
      resolve({ status: res.statusCode, body: JSON.parse(text) });
    });
    req.on('error', reject);
    req.end('{}');
  });
  assert.deepEqual(await call(bound), { status: 200, body: { stageId: 's-remote' } });
  assert.equal((await call(other)).status, 401);
  assert.equal((await call(local)).status, 401);

  // 吊销后隧道断开，新的隧道也打不开
  h.machines.revoke(machineId);
  h.entry.dropMachine(machineId);
  await assert.rejects(call(bound));
});

test('audit: placements catch double assignment, results from the wrong machine and results after voiding', () => {
  const event = (seq, attempt, action, machineId) => ({ seq, type: 'attempt.machine', createdAt: '', payload: { workItemId: 'w', stageId: 's', attempt, machineId, machineName: machineId, action } });
  assert.deepEqual(checkPlacements([event(1, 1, 'assigned', 'A'), event(2, 1, 'result', 'A')]), []);
  const findings = checkPlacements([
    event(1, 1, 'assigned', 'A'), event(2, 1, 'assigned', 'B'),
    event(3, 2, 'assigned', 'A'), event(4, 2, 'result', 'B'),
    event(5, 3, 'assigned', 'A'), event(6, 3, 'voided', 'A'), event(7, 3, 'result', 'A'),
    event(8, 4, 'assigned', 'A'), event(9, 4, 'result', 'A'), event(10, 4, 'result', 'A'),
  ]).map(f => f.message);
  assert.equal(findings.length, 4);
  assert.match(findings[0], /第 1 次尝试先后派给 A 与 B/);
  assert.match(findings[1], /第 2 次尝试派给 A，却收下了 B 的结果/);
  assert.match(findings[2], /第 3 次尝试作废后又收下了结果/);
  assert.match(findings[3], /第 4 次尝试收下了 2 次结果/);
});

test('admin API: machines are listed with online state, join codes come with the command, and settings validate projects', async t => {
  const { createTaskCenterHandler } = await import('../src/task-center/http.ts');
  const { AdminTokenStore } = await import('../src/task-center/auth.ts');
  const h = await harness(t);
  const tokens = new AdminTokenStore(h.db);
  const token = tokens.issue();
  const server = createServer(createTaskCenterHandler({ store: h.store, tokens, projects: [{ id: 'demo' }], ledger: {}, machines: { store: h.machines, remote: h.remote, entryUrl: h.coreUrl, onRevoke: id => h.entry.dropMachine(id) } }));
  const port = await listen(server);
  t.after(() => { server.closeAllConnections(); server.close(); });
  const api = (method, path, body) => new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, path, method, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' } }, async res => {
      let text = '';
      for await (const chunk of res) text += chunk;
      resolve({ status: res.statusCode, body: JSON.parse(text) });
    });
    req.on('error', reject);
    req.end(body ? JSON.stringify(body) : undefined);
  });
  assert.equal((await api('POST', '/api/v1/machines/join-codes', { name: 'x', maxConcurrency: 1, projects: ['nope'] })).status, 400);
  const created = await api('POST', '/api/v1/machines/join-codes', { name: '机房', maxConcurrency: 2 });
  assert.equal(created.status, 200);
  assert.equal(created.body.command, `pnpm worker join --core ${h.coreUrl} --code ${created.body.code}`);
  const joined = await post(h.coreUrl, '/worker/v1/join', { code: created.body.code });
  await post(h.coreUrl, '/worker/v1/poll', { status: { ready: true, version: 't' } }, joined.body.credential);
  const old = await api('GET', '/api/v1/machines');
  assert.equal(old.body.machines[0].online, false);
  assert.match(old.body.machines[0].status.reason, /升级/);
  await post(h.coreUrl, '/worker/v1/poll', { status: { ready: true, capabilities: ['isolated-git-v1', 'log-batch-v1'] } }, joined.body.credential);
  const listed = await api('GET', '/api/v1/machines');
  assert.deepEqual([listed.body.enabled, listed.body.machines[0].name, listed.body.machines[0].online], [true, '机房', true]);
  assert.ok(!JSON.stringify(listed.body).includes(joined.body.credential));
  const edited = await api('PUT', `/api/v1/machines/${joined.body.machineId}`, { name: '机房 2', maxConcurrency: 1, projects: ['demo'] });
  assert.deepEqual([edited.body.name, edited.body.projects], ['机房 2', ['demo']]);
  const revoked = await api('POST', `/api/v1/machines/${joined.body.machineId}/revoke`);
  assert.deepEqual([revoked.status, Boolean(revoked.body.revokedAt), revoked.body.online], [200, true, false]);
});

test('desktop machines page: states read clearly, revoked machines are separated, and the form reads project scope', async () => {
  const { machineState, machineList, readMachineForm } = await import('../desktop/src/ui/machines.ts');
  const now = Date.parse('2026-11-01T10:00:00Z');
  const base = { id: 'm1', name: '书房', maxConcurrency: 2, createdAt: '2026-11-01T00:00:00Z', running: [], online: false };
  assert.equal(machineState({ ...base, online: true, running: [{ stageId: 's', workItemId: 'w', attempt: 1 }] }, now).label, '在线 · 执行中 1/2');
  assert.equal(machineState(base, now).label, '等待守护进程首次连接');
  assert.equal(machineState({ ...base, lastSeenAt: '2026-11-01T09:58:00Z', status: { ready: false, reason: 'Worker 镜像不存在' } }, now).label, '自检未通过：Worker 镜像不存在');
  assert.equal(machineState({ ...base, lastSeenAt: '2026-11-01T09:00:00Z', status: { ready: true } }, now).label, '离线 · 最后联络 1 小时前');
  assert.equal(machineState({ ...base, revokedAt: '2026-11-01T09:00:00Z' }, now).tone, 'off');

  const html = machineList({ enabled: true, machines: [{ ...base, projects: ['demo'] }, { ...base, id: 'm2', name: '旧机器', revokedAt: 'x' }] }, [{ id: 'demo', name: '演示项目' }], undefined, now);
  assert.match(html, /演示项目/);
  assert.match(html, /已吊销<\/h2>.*旧机器/s);
  assert.match(machineList({ enabled: false, machines: [] }, []), /还没有配置 Worker 入口/);

  const form = data => ({ entries: data });
  const fake = values => {
    const map = new Map(Object.entries(values));
    globalThis.FormData = class { constructor() {} get(key) { const v = map.get(key); return Array.isArray(v) ? v[0] : v ?? null; } getAll(key) { const v = map.get(key); return Array.isArray(v) ? v : v === undefined ? [] : [v]; } };
    return form(values);
  };
  assert.deepEqual(readMachineForm(fake({ name: ' 机房 ', maxConcurrency: '3', machineProject: ['a', 'b'] })), { name: '机房', maxConcurrency: 3, projects: ['a', 'b'] });
  assert.deepEqual(readMachineForm(fake({ name: 'x', maxConcurrency: '1', allProjects: 'on', machineProject: ['a'] })), { name: 'x', maxConcurrency: 1, projects: null });
  delete globalThis.FormData;
});

// —— PC-04：远端尝试的运行中纠正 ——

const instruction = (item, body = '不要改数据库结构') => ({ clientKey: body, expectedControlVersion: item.controlVersion ?? 1, body, mode: 'constraint' });
const instructionOf = (store, item) => store.listInstructions(item.id)[0];

test('remote correction: the core voids the attempt, waits for the daemon receipt, keeps remote scratch files there, then restarts once', async t => {
  const h = await harness(t);
  const { credential, machineId } = await h.join();
  const runner = fakeRunner({ hang: true, scratch: 'draft.txt' });
  const daemon = h.daemon(credential, runner);
  await daemon.start();
  await waitFor(() => h.remote.anyOnline(), 'online');
  const item = h.publish();
  h.scheduler.start();
  await waitFor(() => runner.runs.length === 1, 'container running remotely');
  const key = daemon.attempts[0];

  h.scheduler.instructWorkItem(item.id, instruction(h.store.getWorkItem(item.id)), 'admin');
  // 回执之前：任务暂停，不报告已退出，新尝试不开始
  await waitFor(() => instructionOf(h.store, item).exitError, 'waiting for the receipt');
  assert.match(instructionOf(h.store, item).exitError, /等待它确认容器已停止|已通知/);
  assert.equal(develop(h.store, item).attempts, 1);
  // 守护进程领到停止命令：终止容器、保留未提交文件、回执；核心确认后才重新开始
  await waitFor(() => develop(h.store, item).status === 'completed', 'restarted and completed', 20_000);
  const done = instructionOf(h.store, item);
  assert.equal(done.status, 'loaded');
  assert.ok(done.exitConfirmedAt);
  assert.deepEqual(runner.stopped, [key]);
  assert.match(done.exitLocation, /远端机器「远端一号」已停止旧执行；未提交的文件保留在那台机器的 .*recovery.*（不是核心副本/);
  const recovered = /保留在那台机器的 (.+?)（/.exec(done.exitLocation)[1];
  assert.equal(readFileSync(join(recovered, 'draft.txt'), 'utf8'), '还没提交的草稿\n');
  // 核心分支只有第 2 次尝试的提交，远端的草稿没有被带回核心
  const mirror = h.workspaces.mirrorPath('demo');
  assert.equal(git(mirror, 'log', '-1', '--format=%s', `agent-os/${item.id}`), '远端提交');
  assert.throws(() => git(mirror, 'show', `agent-os/${item.id}:draft.txt`));
  assert.equal(develop(h.store, item).attempts, 2);
  const actions = h.store.listWorkItemEvents(item.id).filter(e => e.type === 'attempt.machine').map(e => `${e.payload.attempt}:${e.payload.action}`);
  assert.deepEqual(actions, ['1:assigned', '1:voided', '2:assigned', '2:result']);
  assert.deepEqual(checkPlacements(h.store.listWorkItemEvents(item.id)), []);
  assert.equal(h.store.getRemoteStop(key).machineId, machineId);
  // 作废尝试的结果永不收下
  assert.equal((await post(h.coreUrl, `/worker/v1/attempts/${key}/result`, { exitCode: 0 }, credential)).status, 409);
});

test('an old daemon without stop receipts keeps the task paused with an upgrade hint, while its container is still terminated', async t => {
  const h = await harness(t);
  const { credential } = await h.join();
  const runner = fakeRunner({ hang: true, receipts: false });
  const daemon = h.daemon(credential, runner);
  await daemon.start();
  await waitFor(() => h.remote.anyOnline(), 'online');
  const item = h.publish();
  h.scheduler.start();
  await waitFor(() => runner.runs.length === 1, 'container running remotely');
  h.scheduler.instructWorkItem(item.id, instruction(h.store.getWorkItem(item.id)), 'admin');
  await waitFor(() => /不支持退出回执/.test(instructionOf(h.store, item).exitError ?? ''), 'upgrade hint');
  // 心跳仍让旧守护进程终止容器，但不能据此当作已退出
  await waitFor(() => daemon.attempts.length === 0, 'old container terminated');
  await sleep(400);
  assert.equal(instructionOf(h.store, item).status, 'pausing');
  assert.equal(develop(h.store, item).attempts, 1);
  assert.ok(h.store.getWorkItem(item.id).pausedByInstruction);
});

test('an offline machine shows waiting, and a restarted daemon still reports the stop; receipts must match machine, attempt and control version', async t => {
  const h = await harness(t);
  const { credential } = await h.join();
  const runner = fakeRunner({ hang: true });
  const first = h.daemon(credential, runner);
  await first.start();
  await waitFor(() => h.remote.anyOnline(), 'online');
  const item = h.publish();
  h.scheduler.start();
  await waitFor(() => runner.runs.length === 1, 'container running remotely');
  const key = first.attempts[0];
  // 守护进程停机（容器随之终止），机器离线
  await first.stop();
  h.scheduler.instructWorkItem(item.id, instruction(h.store.getWorkItem(item.id)), 'admin');
  await waitFor(() => /离线/.test(instructionOf(h.store, item).exitError ?? ''), 'offline is reported', 15_000);
  assert.equal(instructionOf(h.store, item).status, 'pausing');

  // 回执校验：不认识的尝试、错误的控制版本、别的机器都拒收
  const other = await h.join();
  assert.equal((await post(h.coreUrl, `/worker/v1/attempts/${key}/stopped`, { controlVersion: 2, dirty: false }, other.credential)).status, 404);
  assert.equal((await post(h.coreUrl, `/worker/v1/attempts/${key}/stopped`, { controlVersion: 9, dirty: false }, credential)).status, 409);
  assert.equal((await post(h.coreUrl, '/worker/v1/attempts/nope-a1/stopped', { controlVersion: 2, dirty: false }, credential)).status, 404);
  h.machines.revoke(other.machineId);

  // 同一台机器的守护进程重启：领到仍未回执的停止命令，确认容器已停止后补报
  const second = h.daemon(credential, runner, { dataDir: first.options.dataDir });
  await second.start();
  await waitFor(() => develop(h.store, item).status === 'completed', 'resumed after the receipt', 20_000);
  assert.ok(instructionOf(h.store, item).exitConfirmedAt);
  assert.match(instructionOf(h.store, item).exitLocation, /没有未提交的文件/);
  // 重复回执幂等，不再改动
  const confirmed = h.store.getRemoteStop(key).confirmedAt;
  assert.equal((await post(h.coreUrl, `/worker/v1/attempts/${key}/stopped`, { controlVersion: 2, dirty: false }, credential)).status, 200);
  assert.equal(h.store.getRemoteStop(key).confirmedAt, confirmed);
});

test('a failed Docker check on the daemon is not a receipt; stop requests survive a core restart', async t => {
  const h = await harness(t);
  const { credential, machineId } = await h.join();
  const runner = fakeRunner({ hang: true });
  runner.stopFailure = 'Docker 查询失败';
  const daemon = h.daemon(credential, runner);
  await daemon.start();
  await waitFor(() => h.remote.anyOnline(), 'online');
  const item = h.publish();
  h.scheduler.start();
  await waitFor(() => runner.runs.length === 1, 'container running remotely');
  const key = daemon.attempts[0];
  h.scheduler.instructWorkItem(item.id, instruction(h.store.getWorkItem(item.id)), 'admin');
  await waitFor(() => h.store.getRemoteStop(key), 'stop requested');
  await sleep(250);
  assert.equal(h.store.getRemoteStop(key).confirmedAt, undefined);
  assert.equal(instructionOf(h.store, item).status, 'pausing');
  // 核心重启：新的执行器实例照样下发这条停止命令
  const restarted = new RemoteStageExecutor({ dataDir: join(h.root, 'core'), worker: { image: 'i', internalNetwork: 'n', gatewayName: 'g', claudeAllowedTools: [], codexSandbox: 'workspace-write', memory: '1g', cpus: '1' },
    workspaces: h.workspaces, store: h.store, machines: h.machines, leaseMs: 3_000 });
  assert.deepEqual(restarted.stopsFor(h.machines.get(machineId)).map(s => s.key), [key]);
  runner.stopFailure = undefined;
  await waitFor(() => develop(h.store, item).status === 'completed', 'resumed once Docker answers', 20_000);
  assert.deepEqual(restarted.stopsFor(h.machines.get(machineId)), []);
});

test('blocked-task retry and stop on a remote attempt keep the original contract and do not wait for a receipt', async t => {
  const h = await harness(t);
  const { credential } = await h.join();
  const daemon = h.daemon(credential, fakeRunner({ hang: true }));
  await daemon.start();
  await waitFor(() => h.remote.anyOnline(), 'online');
  const item = h.publish();
  h.scheduler.start();
  await waitFor(() => daemon.attempts.length === 1, 'running remotely');
  const stage = develop(h.store, item);
  await h.remote.ensureStopped(stage, undefined, 'control');
  await h.remote.ensureStopped(stage);
  assert.equal(h.store.getRemoteStop(daemon.attempts[0]), undefined);
});

// —— PC-04：任务绑定机器 ——

const placements = (store, item) => store.listWorkItemEvents(item.id).filter(e => e.type === 'attempt.machine').map(e => `${e.payload.attempt}:${e.payload.action}:${e.payload.machineName}`);

test('a task bound to an offline machine waits with the reason; other machines and the core host stay idle until it comes online', async t => {
  const h = await harness(t, { localReady: true });
  const a = await h.join('远端一号');
  const b = await h.join('远端二号');
  const runnerA = fakeRunner();
  await h.daemon(a.credential, runnerA).start();
  await waitFor(() => h.remote.anyOnline(), 'machine A online');
  const item = h.publish({ machineId: b.machineId });
  const free = h.publish();
  h.scheduler.start();
  await waitFor(() => develop(h.store, item).waitingReason, 'waiting reason');
  assert.equal(develop(h.store, item).waitingReason, '等待指定的机器「远端二号」上线');
  // 没绑定的任务照常执行；绑定的任务不改到 A 或本机
  await waitFor(() => develop(h.store, free).status === 'completed', 'unbound task runs elsewhere');
  await sleep(300);
  assert.equal(develop(h.store, item).status, 'ready');
  assert.equal(develop(h.store, item).attempts, 0);
  assert.ok(!h.localRuns.includes(develop(h.store, item).id));

  const runnerB = fakeRunner();
  await h.daemon(b.credential, runnerB).start();
  await waitFor(() => develop(h.store, item).status === 'completed', 'runs on B once online', 20_000);
  assert.deepEqual(placements(h.store, item), ['1:assigned:远端二号', '1:result:远端二号']);
  assert.equal(runnerB.runs.length, 1);
});

test('after losing contact a bound task is rerun only on its machine, not on another online machine', async t => {
  const h = await harness(t, { leaseMs: 1_000 });
  const a = await h.join('远端一号');
  const b = await h.join('远端二号');
  const frozen = h.daemon(b.credential, fakeRunner({ hang: true }));
  await frozen.checkStatus();
  await frozen.pollOnce();
  await h.daemon(a.credential, fakeRunner()).start();
  const item = h.publish({ machineId: b.machineId });
  h.scheduler.start();
  await waitFor(() => h.remote.running(b.machineId).length === 1, 'assigned to B');
  await frozen.pollOnce();
  await waitFor(() => placements(h.store, item).includes('1:voided:远端二号'), 'voided after losing contact', 15_000);
  await waitFor(() => develop(h.store, item).status === 'ready' && develop(h.store, item).waitingReason, 'waiting again');
  await sleep(300);
  assert.equal(h.remote.running(a.machineId).length, 0);
  assert.match(develop(h.store, item).waitingReason, /远端二号/);
  // B 恢复：在 B 上重跑
  const back = h.daemon(b.credential, fakeRunner(), { dataDir: frozen.options.dataDir });
  await back.start();
  await waitFor(() => develop(h.store, item).status === 'completed', 'rerun on B', 20_000);
  assert.deepEqual(placements(h.store, item), ['1:assigned:远端二号', '1:voided:远端二号', '2:assigned:远端二号', '2:result:远端二号']);
  assert.deepEqual(checkPlacements(h.store.listWorkItemEvents(item.id)), []);
});

test('binding: revoked machines and project scope are reported; corrections keep the binding; publishing validates the machine', async t => {
  const { createTaskCenterHandler } = await import('../src/task-center/http.ts');
  const { AdminTokenStore } = await import('../src/task-center/auth.ts');
  const h = await harness(t);
  const b = await h.join('远端二号');
  const scoped = await h.join('别的项目', ['other']);
  assert.equal(h.remote.bindingReason(scoped.machineId, 'demo'), '指定的机器「别的项目」不再允许执行项目 demo');
  h.machines.revoke(b.machineId);
  assert.equal(h.remote.bindingReason(b.machineId, 'demo'), '指定的机器「远端二号」已吊销');
  assert.equal(h.remote.bindingReason('missing', 'demo'), '指定的机器 missing 不存在');

  const tokens = new AdminTokenStore(h.db);
  const token = tokens.issue();
  const server = createServer(createTaskCenterHandler({ store: h.store, tokens, projects: [{ id: 'demo' }], ledger: {}, machines: { store: h.machines, remote: h.remote, entryUrl: h.coreUrl } }));
  const port = await listen(server);
  t.after(() => { server.closeAllConnections(); server.close(); });
  const publish = machineId => new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, path: '/api/v1/work-items', method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' } }, async res => {
      let text = '';
      for await (const chunk of res) text += chunk;
      resolve({ status: res.statusCode, body: JSON.parse(text) });
    });
    req.on('error', reject);
    req.end(JSON.stringify({ projectId: 'demo', template: 'development', title: 't', goal: 'g', machineId }));
  });
  assert.equal((await publish('missing')).status, 400);
  assert.match((await publish(b.machineId)).body.error, /已吊销/);
  assert.match((await publish(scoped.machineId)).body.error, /不允许执行项目 demo/);
  const ok = await h.join('远端三号');
  const created = await publish(ok.machineId);
  assert.equal(created.status, 201);
  assert.equal(created.body.machineId, ok.machineId);

  // 已完成任务的纠正改建修正任务：沿用原任务绑定的机器
  const item = h.store.createWorkItem({ projectId: 'demo', template: 'standalone-test', title: 't', goal: 'g', machineId: ok.machineId });
  for (const stage of h.store.listStageTasks(item.id)) {
    const claim = h.store.claimStage(stage.id, 'core', 90_000);
    h.store.completeStage(claim, 'core', 'ok');
  }
  const { instruction } = h.store.receiveInstruction(item.id, { clientKey: 'k', expectedControlVersion: 1, body: '补充', mode: 'constraint' }, 'admin');
  assert.equal(h.store.getWorkItem(instruction.targetWorkItemId).machineId, ok.machineId);
});

test('desktop: the machine choice lists only usable machines for the project and the detail names the bound machine', async () => {
  const { machineChoiceHtml, boundMachineLabel } = await import('../desktop/src/ui/machines.ts');
  const now = Date.parse('2026-11-01T10:00:00Z');
  const base = { maxConcurrency: 1, createdAt: '2026-11-01T00:00:00Z', running: [], online: false };
  const data = { enabled: true, machines: [
    { ...base, id: 'a', name: '书房', online: true },
    { ...base, id: 'b', name: '机房', lastSeenAt: '2026-11-01T09:50:00Z' },
    { ...base, id: 'c', name: '旧机器', revokedAt: '2026-11-01T01:00:00Z' },
    { ...base, id: 'd', name: '只做 other', projects: ['other'] },
  ] };
  const html = machineChoiceHtml(data, 'demo', 'b', now);
  assert.match(html, /不指定：优先空闲的远端机器，其次本机/);
  assert.match(html, /只在「书房」上执行 · 在线 · 空闲/);
  assert.match(html, /<option value="b" selected>只在「机房」上执行 · 离线/);
  assert.doesNotMatch(html, /旧机器|只做 other/);
  assert.equal(machineChoiceHtml({ enabled: false, machines: data.machines }, 'demo'), '');
  assert.equal(boundMachineLabel(data, 'a', now), '书房（在线 · 空闲）');
  assert.equal(boundMachineLabel(undefined, 'x'), 'x');
});

test('gateway: a daemon next to a core uses its own gateway name and joins its network under the agent-os-gateway alias', async () => {
  const { ensureGateway } = await import('../src/task-center/gateway.ts');
  const calls = [];
  let networks = {};
  const fake = { async exec(args) {
    calls.push(args);
    const ok = stdout => ({ code: 0, stderr: '', stdout });
    if (args[0] === 'container') return { code: 1, stdout: '', stderr: 'no such' };
    if (args[0] === 'run') { networks = {}; return ok('gateway-id'); }
    if (args[0] === 'inspect') return ok(JSON.stringify(networks));
    if (args[1] === 'inspect') return ok('true');
    if (args[1] === 'connect') networks['worker-net'] = { Aliases: args[2] === '--alias' ? [args[3]] : [] };
    return ok('');
  }, async remove() { assert.fail('a different core gateway must be untouched'); } };
  const config = { worker: { image: 'img', internalNetwork: 'worker-net', gatewayName: 'worker-gateway' }, modelProxy: { port: 17421 }, egressProxy: { port: 17422 } };
  assert.equal(await ensureGateway(fake, config, { alias: 'agent-os-gateway' }), undefined);
  assert.deepEqual(calls.find(args => args[0] === 'network' && args[1] === 'connect'), ['network', 'connect', '--alias', 'agent-os-gateway', 'worker-net', 'gateway-id']);
  assert.ok(calls.find(args => args[0] === 'run').includes('agent-os.gateway-config=17421:17422:img:agent-os-gateway'));
  // 不带别名时标签与旧版本相同：已有网关不会因升级重建
  calls.length = 0;
  await ensureGateway(fake, config);
  assert.ok(calls.find(args => args[0] === 'run').includes('agent-os.gateway-config=17421:17422:img'));
  assert.deepEqual(calls.find(args => args[0] === 'network' && args[1] === 'connect'), ['network', 'connect', 'worker-net', 'gateway-id']);
});

test('gateway: refuse an unrelated name, then recover a managed gateway whose first network connection failed', async () => {
  const { ensureGateway } = await import('../src/task-center/gateway.ts');
  const config = { worker: { image: 'img', internalNetwork: 'worker-net', gatewayName: 'gateway' }, modelProxy: { port: 17421 }, egressProxy: { port: 17422 } };
  let managed = false, joined = false, tries = 0;
  const fake = { async exec(args) {
    if (args[0] === 'container') return { code: 0, stdout: JSON.stringify({ Id: 'existing-id', State: { Running: true }, Config: { Labels: managed ? {
      'agent-os.managed': 'true', 'agent-os.role': 'gateway', 'agent-os.gateway-config': '17421:17422:img',
    } : {} } }) };
    if (args[0] === 'inspect') return { code: 0, stdout: JSON.stringify(joined ? { 'worker-net': {} } : {}) };
    if (args[1] === 'inspect') return { code: 0, stdout: 'true' };
    assert.deepEqual(args, ['network', 'connect', 'worker-net', 'existing-id']);
    if (++tries === 1) return { code: 1, stderr: 'temporary Docker error' };
    joined = true;
    return { code: 0 };
  }, async remove() { assert.fail('must not remove an unrelated or recoverable container'); } };
  assert.match(await ensureGateway(fake, config), /已被占用/);
  assert.equal(tries, 0);
  managed = true;
  assert.match(await ensureGateway(fake, config), /接入内部网络/);
  assert.equal(await ensureGateway(fake, config), undefined);
  assert.equal(tries, 2);
});

test('tunnel: connecting to a proxy on a non-loopback host address uses a loopback source so NAT cannot rewrite it', () => {
  // Linux 上 Docker 的 `-s 172.17.0.0/16 ! -o docker0 -j MASQUERADE` 会把核心连自己 172.17.0.1 的来源改成主机主地址，
  // 代理按「对端地址:端口」查不到隧道登记的来源，远端尝试的令牌一律 401；从 127.0.0.1 出发则不受影响
  assert.deepEqual(proxyConnectOptions('172.17.0.1', 7421), { host: '172.17.0.1', port: 7421, localAddress: '127.0.0.1' });
  assert.deepEqual(proxyConnectOptions('127.0.0.1', 7421), { host: '127.0.0.1', port: 7421 });
  assert.deepEqual(proxyConnectOptions('0.0.0.0', 7421), { host: '127.0.0.1', port: 7421 });
  assert.deepEqual(proxyConnectOptions('::', 7421), { host: '::1', port: 7421 });
  assert.deepEqual(proxyConnectOptions('localhost', 7421), { host: 'localhost', port: 7421 });
});

test('stopping a container that already stopped between the query and the kill is not a failure; one still running is', async () => {
  // PC-06：作废先停掉了容器，停止回执再 kill 时 Docker 报 is not running，守护进程误记「停止未完成」
  const states = [];
  const docker = {
    async findByLabel() { return [{ id: 'c1', name: 'aos-k', state: states.shift() ?? 'exited' }]; },
    async exec() { return { code: 1, stdout: '', stderr: 'Error response from daemon: container c1 is not running' }; },
  };
  const runner = new DockerContainerRunner({ image: 'i', internalNetwork: 'n', modelPort: 1, egressPort: 2, docker });
  states.push('running', 'exited');
  await runner.ensureStopped('k');
  const gone = new DockerContainerRunner({ image: 'i', internalNetwork: 'n', modelPort: 1, egressPort: 2,
    docker: { ...docker, findByLabel: async () => (states.shift() === 'running' ? [{ id: 'c1', name: 'aos-k', state: 'running' }] : []) } });
  states.push('running', 'gone', 'gone');
  await gone.ensureStopped('k');
  states.push('running', 'running');
  await assert.rejects(runner.ensureStopped('k'), /无法终止容器 aos-k：.*is not running/);
});

test('a voided run returns only after its own kill and removal finished', async () => {
  const calls = [];
  let finishKill;
  const proc = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough(), kill() { this.stdout.end(); this.stderr.end(); setImmediate(() => this.emit('close')); } });
  const docker = {
    async remove(name) { calls.push(`rm ${name}`); },
    async runDetached() {},
    followLogs() { return proc; },
    kill(name) { calls.push(`kill ${name}`); return new Promise(resolve => { finishKill = resolve; }); },
  };
  const runner = new DockerContainerRunner({ image: 'i', internalNetwork: 'n', modelPort: 1, egressPort: 2, docker });
  const abort = new AbortController();
  const spec = { labels: {}, env: {}, command: ['true'], memory: '1g', cpus: '1' };
  let settled = false;
  const running = runner.run({ name: 'aos-k', spec, mirror: '/m', worktree: '/w', onLine() {}, signal: abort.signal }).catch(error => { settled = true; return error; });
  await new Promise(resolve => setImmediate(resolve));
  abort.abort();
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(settled, false, 'still waiting for docker kill');
  finishKill();
  assert.match((await running).message, /已作废/);
  assert.deepEqual(calls, ['rm aos-k', 'kill aos-k', 'rm aos-k']);
});

test('daemon runs attempts with its own worker image, not the image name configured on the core', async () => {
  // 每台机器自己构建镜像（Linux 上还按本机用户的 uid），自检的也是本机镜像；核心配置的镜像名在别的机器上可能是旧镜像或不存在
  let started;
  const docker = { async remove() {}, async runDetached(spec) { started = spec; throw new Error('stop after recording'); } };
  const runner = new DockerContainerRunner({ image: 'agent-os-worker:pc06', internalNetwork: 'n', modelPort: 7431, egressPort: 7432, docker });
  const spec = { image: 'agent-os-worker:latest', labels: {}, env: {}, command: ['true'], memory: '1g', cpus: '1' };
  await assert.rejects(runner.run({ name: 'aos-x', spec, mirror: '/m', worktree: '/w', onLine() {}, signal: new AbortController().signal }), /stop after recording/);
  assert.equal(started.image, 'agent-os-worker:pc06');
  assert.deepEqual(started.mounts, [{ host: '/w', container: '/w' }]);
});
