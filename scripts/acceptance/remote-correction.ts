/**
 * PC-04 两台机器的真实验收（需显式 --live，会调用真实模型并产生费用）。
 *
 * 一个隔离的核心（独立数据库、模型代理、依赖代理、HTTP 的 Worker 入口），加两台机器：
 * - 机器 A：真实的守护进程，但它的容器执行器一被调用就报错，用来证明绑定到 B 的任务从不派给 A；
 * - 机器 B：真实 Docker 的守护进程，先以不支持停止回执的旧协议运行，再「升级」为支持回执的版本。
 *
 * 场景：开发任务绑定到 B → B 未上线时任务等待（A 在线也不接）→ B（旧协议）上线后执行 →
 * 第一次调用工具时追加「不要修改 package.json」→ 旧协议只能终止容器、不能回执，任务保持暂停并提示升级 →
 * B 断开后以新协议重连 → 补报停止回执（按尝试标签的真实 Docker 查询）→ 第 2 次尝试在 B 上完成研发 →
 * 核对放置记录、分支改动、断网容器里的 npm test 与 /version 行为。
 *
 * 两台机器跑在同一台主机上，各用独立的数据目录与凭证；B 用这次运行专属的内部网络与网关容器名（以别名
 * agent-os-gateway 接入）和空闲端口，不改动本机核心的网关，核心运行中也可以验收。结束后只删除这次运行自己建的网关与网络。
 * 只跑到研发阶段，不推送、不开 PR、不合并、不发布。
 */
import 'dotenv/config';
import { mkdirSync, readFileSync, realpathSync, writeFileSync, existsSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { createServer as createNetServer } from 'node:net';
import { join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { loadTaskCenterConfig, modelEnvironment } from '../../src/task-center/config.js';
import { AgentRegistry } from '../../src/task-center/agents.js';
import { openDatabase } from '../../src/task-center/db.js';
import { TaskStore } from '../../src/task-center/store.js';
import { UsageLedger } from '../../src/task-center/usage-ledger.js';
import { ModelAccessRegistry, createModelProxyServer } from '../../src/task-center/model-proxy.js';
import { createEgressProxyServer } from '../../src/task-center/egress-proxy.js';
import { DockerCli } from '../../src/task-center/docker.js';
import { attemptKey, stageLogPath } from '../../src/task-center/docker-executor.js';
import { GitWorkspaces, workItemBaseRef, workItemBranch } from '../../src/task-center/git-workspace.js';
import { dockerGitReader } from '../../src/task-center/worker-git.js';
import { RoutingExecutor } from '../../src/task-center/executor.js';
import { DirectStageExecutor } from '../../src/task-center/classifier.js';
import { ProductFlowExecutor } from '../../src/task-center/product.js';
import { TaskScheduler } from '../../src/task-center/scheduler.js';
import { MachineStore } from '../../src/task-center/machines.js';
import { PlacedCliExecutor, RemoteStageExecutor } from '../../src/task-center/remote-executor.js';
import { createWorkerEntryServer } from '../../src/task-center/worker-entry.js';
import { DockerContainerRunner, WorkerDaemon, type ContainerRunner } from '../../src/task-center/worker-daemon.js';
import { parseFlags, sleep } from './shared.js';

const { flags } = parseFlags(process.argv.slice(2));
if (!flags.has('live') || !flags.has('project')) throw new Error('用法：node --import tsx scripts/acceptance/remote-correction.ts --live --project sandbox-a');
const config = await loadTaskCenterConfig(process.env.TASK_CENTER_CONFIG ?? 'config/task-center.json');
const modelEnv = modelEnvironment(config);
const original = config.projects.find(p => p.id === flags.get('project'));
if (!original || !original.id.startsWith('sandbox-')) throw new Error('仅接受已配置的 sandbox-* 验收项目');
const connection = config.connections.find(c => c.provider === 'anthropic' && c.enabled !== false && modelEnv[c.apiKeyEnv]
  && c.enabledModels?.some(m => m.includes('sonnet')));
if (!connection) throw new Error('未找到已配置、已启用的 Anthropic Sonnet 连接');
const model = connection.enabledModels!.find(m => m.includes('sonnet'))!;

/** 取一个空闲端口：B 的网关转发到这两个端口（网关在 B 启动前建好，端口要先定下来） */
const freePort = () => new Promise<number>((yes, no) => {
  const probe = createNetServer().once('error', no).listen(0, '127.0.0.1', () => {
    const { port } = probe.address() as { port: number };
    probe.close(() => yes(port));
  });
});
const GATEWAY_PORTS = { model: await freePort(), egress: await freePort() };

const runId = `pc04-${Date.now()}`;
/** B 专属的内部网络与网关容器名：不碰本机核心的 agent-os-internal / agent-os-gateway */
const B_NETWORK = `${runId}-internal`, B_GATEWAY = `${runId}-gateway`;
const dataDir = resolve('data/acceptance', runId);
mkdirSync(dataDir, { recursive: true });
const project = { ...original, repository: undefined, release: undefined, issues: undefined, models: {}, maxConcurrency: 1,
  limits: { silentTimeoutMs: 180_000, maxDurationMs: 600_000 } };
const agents = new AgentRegistry([
  { provider: connection.provider, model, connectionId: connection.id, skills: [], maxConcurrency: 1, projects: [project.id],
    id: 'pc04-coder', role: '研发', engine: 'claude-code', capabilities: ['develop'],
    prompt: '本次是验收任务：只修改 src 与 test 目录下完成目标所需的文件，完成后提交。不要推送、不要联网安装依赖。' },
], [project], [connection], modelEnv);
const leaseMs = 30_000;
const { db } = openDatabase(join(dataDir, 'task-center.db'));
const store = new TaskStore(db);
const ledger = new UsageLedger(db);
const registry = new ModelAccessRegistry();
const machines = new MachineStore(db);
const workspaces = new GitWorkspaces(dataDir, undefined, dockerGitReader(new DockerCli(), config.worker.image));
const docker = new DockerCli();
const problem = await docker.unavailableReason(config.worker.image);
if (problem) { db.close(); throw new Error(problem); }
const remote = new RemoteStageExecutor({ dataDir, worker: config.worker, workspaces, store, machines, leaseMs });
remote.localCliReady = false;
let scheduler: TaskScheduler | undefined;
const proxy = createModelProxyServer({ config: { projects: [project], pricing: config.pricing }, access: registry, ledger, env: modelEnv,
  onPause: (c, r) => { if (c.stageId) scheduler?.pauseStage(c.stageId, r, { attempt: c.attempt }); },
  onUpstreamLimit: (c, r) => { if (c.stageId) scheduler?.noteUpstreamLimit(c.stageId, c.attempt, r); } });
const egress = createEgressProxyServer({ store, access: registry, projects: [project], onPause: (c, r) => { if (c.stageId) scheduler?.pauseStage(c.stageId, r); } });
const listen = (server: { once: Function; listen: Function; address: () => unknown }) => new Promise<number>((yes, no) => {
  server.once('error', no); server.listen(0, '127.0.0.1', () => yes((server.address() as { port: number }).port));
});
const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
const isolated = (dir: string, env: Record<string, string>, ...command: string[]) => {
  try {
    return { code: 0, output: execFileSync('docker', ['run', '--rm', '--network', 'none', '-v', `${dir}:/w:ro`, '-w', '/w',
      ...Object.entries(env).flatMap(([k, v]) => ['-e', `${k}=${v}`]), config.worker.image, ...command], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }) };
  } catch (error) {
    const e = error as { status?: number; stdout?: string; stderr?: string };
    return { code: e.status ?? 1, output: `${e.stdout ?? ''}${e.stderr ?? ''}` };
  }
};
const VERSION_PROBE = "const {handle}=await import('/w/src/app.js');const {createServer}=await import('node:http');const s=createServer(handle);"
  + "await new Promise(r=>s.listen(0,'127.0.0.1',r));const r=await fetch('http://127.0.0.1:'+s.address().port+'/version');console.log(await r.text());s.close();";
const requirement = '不要修改 package.json（版本号保持 0.0.1，也不要动其中任何字段）。/version 改为：设置了环境变量 APP_VERSION 时返回它的值，否则返回 package.json 里的 version。补充对应测试（含设置与未设置 APP_VERSION 两种情况）。';
const daemons: WorkerDaemon[] = [];
let entry: ReturnType<typeof createWorkerEntryServer> | undefined;
let passed = false;
const evidence: Record<string, unknown> = { runId, model, project: project.id };
const step = (name: string, detail: Record<string, unknown> = {}) => { console.log(JSON.stringify({ step: name, ...detail })); (evidence.steps as unknown[] ?? (evidence.steps = [])).push({ name, at: new Date().toISOString(), ...detail }); };
try {
  const modelPort = await listen(proxy), egressPort = await listen(egress);
  entry = createWorkerEntryServer({ machines, remote, access: registry, modelProxy: { host: '127.0.0.1', port: modelPort }, egressProxy: { host: '127.0.0.1', port: egressPort }, leaseMs });
  const coreUrl = `http://127.0.0.1:${await listen(entry)}`;
  const joinMachine = (name: string) => machines.redeem(machines.createJoinCode({ name, maxConcurrency: 1 }).code);
  const a = joinMachine('机器 A'), b = joinMachine('机器 B');
  const daemon = (credential: string, dir: string, runner: ContainerRunner, ports = { model: 0, egress: 0 }) => {
    const d = new WorkerDaemon({ coreUrl, credential, dataDir: join(dataDir, dir), listenHost: '127.0.0.1', modelPort: ports.model, egressPort: ports.egress,
      runner, version: dir, pollMs: 1_000, heartbeatMs: 1_000, log: message => console.log(`[${dir}] ${message}`) });
    daemons.push(d);
    return d;
  };
  // 机器 A：在线，但绑定到 B 的任务不应派给它
  const neverRun: ContainerRunner = { async readGit() { throw new Error('未执行尝试'); }, async check() { return undefined; }, async run() { throw new Error('机器 A 不应执行绑定到机器 B 的任务'); }, async ensureStopped() {} };
  await daemon(a.credential, 'machine-a', neverRun).start();

  const modelAccess = { registry, anthropicBaseUrl: `http://127.0.0.1:${modelPort}/anthropic`, openaiBaseUrl: `http://127.0.0.1:${modelPort}/openai/v1` };
  const holdDelivery = { run: async () => ({ output: '', needsAttention: 'PC-04 验收到研发为止，不交付' }), inspectInterrupted: async () => ({ kind: 'restart' as const }) };
  const noLocal = { run: async () => { throw new Error('本机不应执行：任务绑定了机器 B'); }, inspectInterrupted: async () => ({ kind: 'restart' as const }) };
  const executor = new ProductFlowExecutor(store, new RoutingExecutor({ direct: new DirectStageExecutor(), cli: new PlacedCliExecutor(noLocal, remote), core: { deliver: holdDelivery } }));
  scheduler = new TaskScheduler(store, executor, [project], { owner: runId, agents, leaseMs, pollIntervalMs: 200, globalConcurrency: 1, maxStageAttempts: 3, machines: remote, modelAccess });

  // 1. 绑定到 B；B 还没上线：等待，A 在线也不接
  const item = store.createWorkItem({ projectId: project.id, template: 'development', title: '/version 读取 package.json 的版本', machineId: b.machine.id,
    goal: '把 GET /version 从写死的 0.0.1 改为读取 package.json 里的 version 字段返回，并把 package.json 的 version 升到 0.0.2，补充测试。' });
  const develop = store.listStageTasks(item.id).find(s => s.stageKey === 'develop')!;
  scheduler.start();
  console.log(JSON.stringify({ runId, dataDir, model, workItemId: item.id, machineA: a.machine.id, machineB: b.machine.id }));
  await sleep(8_000);
  const waiting = store.getStageTask(develop.id)!;
  step('bound-waiting', { status: waiting.status, attempts: waiting.attempts, waitingReason: waiting.waitingReason, aOnline: remote.isOnline(machines.get(a.machine.id)!) });
  if (waiting.attempts !== 0 || !waiting.waitingReason?.includes('机器 B')) throw new Error('绑定到离线机器的任务没有等待');

  // 2. B 以旧协议上线（容器执行器没有停止回执）
  const real = () => new DockerContainerRunner({ image: config.worker.image, internalNetwork: B_NETWORK, gatewayName: B_GATEWAY, modelPort: GATEWAY_PORTS.model, egressPort: GATEWAY_PORTS.egress, docker });
  const legacy = real();
  const oldB = daemon(b.credential, 'machine-b', { check: () => legacy.check(), run: input => legacy.run(input), readGit: legacy.readGit }, GATEWAY_PORTS);
  await oldB.start();
  const log = stageLogPath(dataDir, develop.id, 1);
  const deadline = Date.now() + 15 * 60_000;
  while (Date.now() < deadline) {
    await sleep(250);
    const stage = store.getStageTask(develop.id)!;
    if (stage.status !== 'claimed' && stage.attempts >= 1) throw new Error('第 1 次尝试在追加要求前已结束，未覆盖运行中纠正；请重跑');
    if (existsSync(log) && readFileSync(log, 'utf8').includes('"tool_use"')) break;
  }
  const key = attemptKey(store.getStageTask(develop.id)!);
  step('running-on-old-B', { attempt: 1, key, running: (await docker.findByLabel({ 'agent-os.attempt': key })).map(c => c.state) });

  // 3. 追加要求：旧协议只能终止容器，不能回执；任务保持暂停并提示升级
  const instructed = scheduler.instructWorkItem(item.id, { clientKey: randomUUID(), expectedControlVersion: store.getWorkItem(item.id)!.controlVersion, body: requirement, mode: 'constraint' }, 'admin');
  while (Date.now() < deadline && !/不支持退出回执/.test(store.getInstruction(instructed.id)!.exitError ?? '')) await sleep(250);
  for (let i = 0; i < 40 && (await docker.findByLabel({ 'agent-os.attempt': key })).some(c => c.state === 'running'); i++) await sleep(250);
  await sleep(3_000);
  const paused = store.getInstruction(instructed.id)!;
  step('old-protocol-paused', { status: paused.status, exitError: paused.exitError, attempts: store.getStageTask(develop.id)!.attempts,
    containers: (await docker.findByLabel({ 'agent-os.attempt': key })).map(c => c.state) });
  if (paused.status !== 'pausing' || store.getStageTask(develop.id)!.attempts !== 1) throw new Error('旧协议下任务没有保持暂停');

  // 4. B 断开后以新协议重连：补报停止回执，第 2 次尝试在 B 上完成
  await oldB.stop();
  step('old-B-disconnected');
  const upgraded = real();
  await daemon(b.credential, 'machine-b', upgraded, GATEWAY_PORTS).start();
  let signature = '';
  while (Date.now() < deadline) {
    await sleep(1_000);
    const instruction = store.getInstruction(instructed.id)!;
    const stage = store.getStageTask(develop.id)!;
    const state = JSON.stringify({ instruction: instruction.status, exitError: instruction.exitError, stage: stage.status, attempts: stage.attempts });
    if (state !== signature) { console.log(state); signature = state; }
    if (stage.status === 'failed' || stage.status === 'needs_attention') throw new Error(`研发阶段需要处理：${stage.error ?? stage.attentionReason}`);
    if (instruction.status === 'loaded' && stage.status === 'completed' && (stage.inputRevision ?? 1) >= 2) break;
  }
  await scheduler.stop();

  const instruction = store.getInstruction(instructed.id)!;
  const stage = store.getStageTask(develop.id)!;
  if (instruction.status !== 'loaded' || stage.status !== 'completed') throw new Error('验收超时：要求没有载入或研发没有完成');
  const stop = store.getRemoteStop(key)!;
  const mirror = workspaces.mirrorPath(project.id);
  const base = git(mirror, 'rev-parse', workItemBaseRef(item.id));
  const head = git(mirror, 'rev-parse', `refs/heads/${workItemBranch(item.id)}`);
  const changed = git(mirror, 'diff', '--name-only', base, head).split('\n').filter(Boolean);
  const packageAtBase = git(mirror, 'show', `${base}:package.json`);
  const verifyDir = join(dataDir, 'verify');
  git(mirror, 'worktree', 'add', '--detach', '--quiet', verifyDir, head);
  const checkout = realpathSync(verifyDir);
  const tests = isolated(checkout, {}, 'npm', 'test');
  const withEnv = isolated(checkout, { APP_VERSION: '9.9.9' }, 'node', '--input-type=module', '-e', VERSION_PROBE);
  const withoutEnv = isolated(checkout, {}, 'node', '--input-type=module', '-e', VERSION_PROBE);
  const events = store.listWorkItemEvents(item.id);
  const placementLog = events.filter(e => e.type === 'attempt.machine').map(e => e.payload as { attempt: number; action: string; machineId: string });
  const checks = {
    waitedForBoundMachine: (evidence.steps as Array<{ name: string; attempts?: number }>)[0].attempts === 0,
    onlyMachineB: placementLog.length > 0 && placementLog.every(p => p.machineId === b.machine.id),
    oldProtocolKeptPaused: /不支持退出回执/.test(paused.exitError ?? ''),
    receiptFromB: Boolean(stop.confirmedAt) && stop.machineId === b.machine.id && stop.controlVersion === instruction.controlVersion,
    oldContainerStopped: !(await docker.findByLabel({ 'agent-os.attempt': key })).some(c => c.state === 'running'),
    exitConfirmed: Boolean(instruction.exitConfirmedAt) && instruction.stoppedAttempt === 1,
    loadedRevision2: instruction.inputRevision === 2 && stage.inputRevision === 2,
    packageUnchanged: !changed.includes('package.json') && git(mirror, 'show', `${head}:package.json`) === packageAtBase,
    testsPass: tests.code === 0,
    appVersionHonored: withEnv.code === 0 && withEnv.output.trim() === '9.9.9',
    fallbackToPackage: withoutEnv.code === 0 && withoutEnv.output.trim() === JSON.parse(packageAtBase).version,
  };
  Object.assign(evidence, {
    workItemId: item.id, machines: { a: a.machine.id, b: b.machine.id }, instruction, stage, stop, placements: placementLog, base, head, changed, checks,
    commits: git(mirror, 'log', '--format=%h %s', `${base}..${head}`).split('\n'),
    tests: tests.output.slice(-4000), versionProbe: { withEnv: withEnv.output.trim(), withoutEnv: withoutEnv.output.trim() },
    instructionSteps: events.filter(e => e.type === 'work_item.instruction').map(e => (e.payload as { instruction: { status: string; exitError?: string } }).instruction).map(i => `${i.status}${i.exitError ? `：${i.exitError}` : ''}`),
    usage: ledger.overview(),
  });
  passed = Object.values(checks).every(Boolean);
  writeFileSync(join(dataDir, 'result.json'), JSON.stringify(evidence, null, 2));
  console.log(JSON.stringify({ result: passed ? 'PASS' : 'FAIL', checks, changed, versionProbe: evidence.versionProbe, evidence: join(dataDir, 'result.json') }));
} finally {
  for (const run of scheduler?.running ?? []) scheduler?.pauseStage(run.stageId, '隔离验收结束');
  await scheduler?.stop();
  for (const d of daemons) await d.stop().catch(() => undefined);
  writeFileSync(join(dataDir, 'summary.json'), JSON.stringify({ passed, ...evidence, workItems: store.listWorkItems().map(w => ({ ...w, stages: store.listStageTasks(w.id) })) }, null, 2));
  entry?.closeAllConnections(); entry?.close();
  proxy.closeAllConnections(); proxy.close(); egress.closeAllConnections(); egress.close();
  // 只删除这次运行自己建的网关与网络
  await docker.remove(B_GATEWAY);
  await docker.exec(['network', 'rm', B_NETWORK]);
  db.close();
  console.log(`验收记录：${dataDir}`);
  if (!passed) process.exitCode = 1;
}
