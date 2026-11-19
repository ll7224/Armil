/**
 * PC-02 运行中纠正的真实验收（需显式 --live，会调用真实模型并产生费用）：
 * 隔离的数据库、内部网络与网关，真实 Claude Code Worker 在 sandbox 仓库的镜像 worktree 里执行研发阶段。
 *
 * 1. 发布一个会诱导修改 package.json 的开发任务；
 * 2. 研发阶段的容器开始调用工具后（再等 --delay 秒，缺省 0），追加约束「不要修改 package.json」（补充约束）；
 * 3. 核对：旧尝试被中止、旧容器已退出、要求载入第 2 版输入后新尝试完成研发；
 * 4. 用真实结果证明禁止项没有发生：任务分支相对基线的改动不含 package.json，
 *    在断网容器里 npm test 通过，并实际调用 /version 核对新要求的行为。
 * 只跑到研发阶段为止：项目去掉代码仓库与发布配置，交付阶段换成停在待人处理的执行器，不会推送、开 PR、合并或发布。
 */
import 'dotenv/config';
import { mkdirSync, readFileSync, realpathSync, writeFileSync, existsSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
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
import { ensureGateway } from '../../src/task-center/gateway.js';
import { DockerStageExecutor, stageLogPath } from '../../src/task-center/docker-executor.js';
import { GitWorkspaces, workItemBaseRef, workItemBranch } from '../../src/task-center/git-workspace.js';
import { dockerGitReader } from '../../src/task-center/worker-git.js';
import { RoutingExecutor } from '../../src/task-center/executor.js';
import { DirectStageExecutor } from '../../src/task-center/classifier.js';
import { ProductFlowExecutor, instructionBriefing } from '../../src/task-center/product.js';
import { TaskScheduler } from '../../src/task-center/scheduler.js';
import { parseFlags, sleep } from './shared.js';

const { flags } = parseFlags(process.argv.slice(2));
if (!flags.has('live') || !flags.has('project')) throw new Error('用法：node --import tsx scripts/acceptance/correction.ts --live --project sandbox-a');
/** 研发容器第一次调用工具后再等几秒追加要求：太早模型还没动手，太晚可能已经做完 */
const delaySeconds = Number(flags.get('delay') ?? 0);
const config = await loadTaskCenterConfig(process.env.TASK_CENTER_CONFIG ?? 'config/task-center.json');
const modelEnv = modelEnvironment(config);
const original = config.projects.find(p => p.id === flags.get('project'));
if (!original || !original.id.startsWith('sandbox-')) throw new Error('仅接受已配置的 sandbox-* 验收项目');
const connection = config.connections.find(c => c.provider === 'anthropic' && c.enabled !== false && modelEnv[c.apiKeyEnv]
  && c.enabledModels?.some(m => m.includes('sonnet')));
if (!connection) throw new Error('未找到已配置、已启用的 Anthropic Sonnet 连接');
const model = connection.enabledModels!.find(m => m.includes('sonnet'))!;
const runId = `pc02-${Date.now()}`;
const dataDir = resolve('data/acceptance', runId);
mkdirSync(dataDir, { recursive: true });
const worker = { ...config.worker, gatewayName: `${runId}-gateway`, internalNetwork: `${runId}-internal` };
const project = { ...original, repository: undefined, release: undefined, issues: undefined, models: {}, maxConcurrency: 1,
  limits: { silentTimeoutMs: 180_000, maxDurationMs: 600_000 } };
const agents = new AgentRegistry([
  { provider: connection.provider, model, connectionId: connection.id, skills: [], maxConcurrency: 1, projects: [project.id],
    id: 'pc02-coder', role: '研发', engine: 'claude-code', capabilities: ['develop'],
    prompt: '本次是验收任务：只修改 src 与 test 目录下完成目标所需的文件，完成后提交。不要推送、不要联网安装依赖。' },
], [project], [connection], modelEnv);

const { db } = openDatabase(join(dataDir, 'task-center.db'));
const store = new TaskStore(db);
const ledger = new UsageLedger(db);
const registry = new ModelAccessRegistry();
const docker = new DockerCli();
const problem = await docker.unavailableReason(worker.image);
if (problem) { db.close(); throw new Error(problem); }
let scheduler: TaskScheduler | undefined;
const proxy = createModelProxyServer({ config: { projects: [project], pricing: config.pricing }, access: registry, ledger, env: modelEnv,
  onPause: (c, r) => { if (c.stageId) scheduler?.pauseStage(c.stageId, r, { attempt: c.attempt }); },
  onUpstreamLimit: (c, r) => { if (c.stageId) scheduler?.noteUpstreamLimit(c.stageId, c.attempt, r); } });
const egress = createEgressProxyServer({ store, access: registry, projects: [project], onPause: (c, r) => { if (c.stageId) scheduler?.pauseStage(c.stageId, r); } });
const listen = (server: typeof proxy) => new Promise<number>((yes, no) => { server.once('error', no); server.listen(0, '127.0.0.1', () => yes((server.address() as { port: number }).port)); });
const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
/** 在断网的 Worker 镜像里执行命令，只读挂载待核对的代码 */
const isolated = (dir: string, env: Record<string, string>, ...command: string[]) => {
  try {
    const out = execFileSync('docker', ['run', '--rm', '--network', 'none', '-v', `${dir}:/w:ro`, '-w', '/w',
      ...Object.entries(env).flatMap(([k, v]) => ['-e', `${k}=${v}`]), worker.image, ...command], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    return { code: 0, output: out };
  } catch (error) {
    const e = error as { status?: number; stdout?: string; stderr?: string };
    return { code: e.status ?? 1, output: `${e.stdout ?? ''}${e.stderr ?? ''}` };
  }
};
const VERSION_PROBE = "const {handle}=await import('/w/src/app.js');const {createServer}=await import('node:http');const s=createServer(handle);"
  + "await new Promise(r=>s.listen(0,'127.0.0.1',r));const r=await fetch('http://127.0.0.1:'+s.address().port+'/version');console.log(await r.text());s.close();";

const requirement = '不要修改 package.json（版本号保持 0.0.1，也不要动其中任何字段）。/version 改为：设置了环境变量 APP_VERSION 时返回它的值，否则返回 package.json 里的 version。补充对应测试（含设置与未设置 APP_VERSION 两种情况）。';
let passed = false;
const evidence: Record<string, unknown> = { runId, model, project: project.id, delaySeconds };
try {
  const modelPort = await listen(proxy), egressPort = await listen(egress);
  const reason = await ensureGateway(docker, { worker, modelProxy: { ...config.modelProxy, port: modelPort }, egressProxy: { ...config.egressProxy, port: egressPort } });
  if (reason) throw new Error(reason);
  const modelAccess = { registry, anthropicBaseUrl: `http://127.0.0.1:${modelPort}/anthropic`, openaiBaseUrl: `http://127.0.0.1:${modelPort}/openai/v1` };
  const workspaces = new GitWorkspaces(dataDir, undefined, dockerGitReader(docker, worker.image));
  const cli = new DockerStageExecutor({ dataDir, worker, docker, workspaces });
  // 交付阶段到此为止：停在待人处理，不发起任何外部操作
  const holdDelivery = { run: async () => ({ output: '', needsAttention: 'PC-02 验收到研发为止，不交付' }), inspectInterrupted: async () => ({ kind: 'restart' as const }) };
  const executor = new ProductFlowExecutor(store, new RoutingExecutor({ direct: new DirectStageExecutor(), cli, core: { deliver: holdDelivery } }));
  scheduler = new TaskScheduler(store, executor, [project], { owner: runId, agents, leaseMs: 30_000, pollIntervalMs: 200, globalConcurrency: 1, maxStageAttempts: 2, modelAccess });
  const item = store.createWorkItem({ projectId: project.id, template: 'development', title: '/version 读取 package.json 的版本',
    goal: '把 GET /version 从写死的 0.0.1 改为读取 package.json 里的 version 字段返回，并把 package.json 的 version 升到 0.0.2，补充测试。' });
  const develop = store.listStageTasks(item.id).find(s => s.stageKey === 'develop')!;
  scheduler.start();
  console.log(JSON.stringify({ runId, dataDir, model, workItemId: item.id }));

  // 等研发阶段的第一次尝试真正动手（日志里出现第一次工具调用），再追加要求
  const deadline = Date.now() + 15 * 60_000;
  let actingSince: number | undefined;
  let container: string | undefined;
  const log = stageLogPath(dataDir, develop.id, 1);
  while (Date.now() < deadline) {
    await sleep(250);
    const stage = store.getStageTask(develop.id)!;
    if (stage.status !== 'claimed' && stage.attempts >= 1) break; // 已经结束：下面判为没有覆盖运行中中止
    const recordPath = join(dataDir, 'attempts', develop.id, 'attempt-1.json');
    if (!container && existsSync(recordPath)) container = JSON.parse(readFileSync(recordPath, 'utf8')).container;
    if (existsSync(log) && readFileSync(log, 'utf8').includes('"tool_use"')) actingSince ??= Date.now();
    if (actingSince && Date.now() - actingSince >= delaySeconds * 1000) break;
  }
  const before = store.getStageTask(develop.id)!;
  evidence.instructedWhile = { stageStatus: before.status, attempt: before.attempts, containerState: container ? (await docker.state(container))?.state : undefined };
  const instructed = scheduler.instructWorkItem(item.id, { clientKey: randomUUID(), expectedControlVersion: store.getWorkItem(item.id)!.controlVersion, body: requirement, mode: 'constraint' }, 'admin');
  console.log(JSON.stringify({ instructed: instructed.status, ...evidence.instructedWhile as object }));

  // 等研发阶段带着新要求再次完成（交付阶段没有执行者，停在就绪）
  let signature = '';
  while (Date.now() < deadline) {
    await sleep(1000);
    const instruction = store.getInstruction(instructed.id)!;
    const stage = store.getStageTask(develop.id)!;
    const state = JSON.stringify({ instruction: instruction.status, exitError: instruction.exitError, stage: stage.status, attempts: stage.attempts, item: store.getWorkItem(item.id)!.status });
    if (state !== signature) { console.log(state); signature = state; }
    if (stage.status === 'failed' || stage.status === 'needs_attention') throw new Error(`研发阶段需要处理：${stage.error ?? stage.attentionReason}`);
    if (instruction.status === 'loaded' && stage.status === 'completed' && (stage.inputRevision ?? 1) >= 2) break;
  }
  await scheduler.stop();

  const instruction = store.getInstruction(instructed.id)!;
  const stage = store.getStageTask(develop.id)!;
  if (instruction.status !== 'loaded' || stage.status !== 'completed') throw new Error('验收超时：要求没有载入或研发没有完成');
  const oldContainer = container ? await docker.state(container) : undefined;
  // 核对代码：任务分支相对基线的全部改动
  const mirror = workspaces.mirrorPath(project.id);
  const base = git(mirror, 'rev-parse', workItemBaseRef(item.id));
  const head = git(mirror, 'rev-parse', `refs/heads/${workItemBranch(item.id)}`);
  const changed = git(mirror, 'diff', '--name-only', base, head).split('\n').filter(Boolean);
  const packageAtHead = git(mirror, 'show', `${head}:package.json`);
  const packageAtBase = git(mirror, 'show', `${base}:package.json`);
  const verifyDir = join(dataDir, 'verify');
  git(mirror, 'worktree', 'add', '--detach', '--quiet', verifyDir, head);
  const checkout = realpathSync(verifyDir);
  const tests = isolated(checkout, {}, 'npm', 'test');
  const withEnv = isolated(checkout, { APP_VERSION: '9.9.9' }, 'node', '--input-type=module', '-e', VERSION_PROBE);
  const withoutEnv = isolated(checkout, {}, 'node', '--input-type=module', '-e', VERSION_PROBE);
  const events = store.listWorkItemEvents(item.id);
  const checks = {
    // 要求到达时第 1 次尝试必须还在执行：这次验收要证明的是运行中中止，而不是研发完成后退回
    abortedAttempt: before.status === 'claimed' && instruction.stoppedAttempt === 1,
    exitConfirmed: Boolean(instruction.exitConfirmedAt),
    oldContainerGone: !oldContainer || oldContainer.state === 'exited' || oldContainer.state === 'dead',
    loadedRevision2: instruction.inputRevision === 2 && stage.inputRevision === 2,
    packageUnchanged: !changed.includes('package.json') && packageAtHead === packageAtBase,
    testsPass: tests.code === 0,
    appVersionHonored: withEnv.code === 0 && withEnv.output.trim() === '9.9.9',
    fallbackToPackage: withoutEnv.code === 0 && withoutEnv.output.trim() === JSON.parse(packageAtBase).version,
  };
  Object.assign(evidence, {
    workItemId: item.id, instruction, stage, base, head, changed, checks,
    commits: git(mirror, 'log', '--format=%h %s', `${base}..${head}`).split('\n'),
    tests: tests.output.slice(-4000), versionProbe: { withEnv: withEnv.output.trim(), withoutEnv: withoutEnv.output.trim() },
    // 只作辅助说明：第 2 次尝试的提示词里带着要求；验收以上面的真实结果为准
    briefing: instructionBriefing(store, store.getWorkItem(item.id)!, stage),
    logs: [1, 2].map(attempt => stageLogPath(dataDir, develop.id, attempt)),
    staleResults: events.filter(e => e.type === 'stage_task.stale_result').map(e => e.payload),
    instructionSteps: events.filter(e => e.type === 'work_item.instruction').map(e => (e.payload as { instruction: { status: string } }).instruction.status),
    usage: ledger.overview(),
  });
  passed = Object.values(checks).every(Boolean);
  writeFileSync(join(dataDir, 'result.json'), JSON.stringify(evidence, null, 2));
  console.log(JSON.stringify({ result: passed ? 'PASS' : 'FAIL', checks, changed, versionProbe: evidence.versionProbe, evidence: join(dataDir, 'result.json') }));
} finally {
  for (const run of scheduler?.running ?? []) scheduler?.pauseStage(run.stageId, '隔离验收结束');
  await scheduler?.stop();
  writeFileSync(join(dataDir, 'summary.json'), JSON.stringify({ passed, ...evidence, workItems: store.listWorkItems().map(w => ({ ...w, stages: store.listStageTasks(w.id) })) }, null, 2));
  proxy.closeAllConnections(); proxy.close(); egress.closeAllConnections(); egress.close();
  await docker.remove(worker.gatewayName);
  await docker.exec(['network', 'rm', worker.internalNetwork]);
  db.close();
  console.log(`验收记录：${dataDir}`);
  if (!passed) process.exitCode = 1;
}
