/**
 * PC-03 两个测试仓库的真实验收（需显式 --live，会调用真实模型并产生费用）。
 *
 * A（sandbox-a）：独立测试任务，核对 GET /version 的响应格式并写进报告（只读）。
 * B（sandbox-b）：开发任务，实现读取 A 服务版本的客户端 fetchVersion(baseUrl)，响应格式以交来的资料为准。
 * 关系：A → B 前置依赖（B 等 A 完整完成）+ 资料关联（A 的报告固定版本交给 B）。
 *
 * 核对：B 在 A 完成前没有开始；资料固定为 A 最后阶段的结论；B 的尝试载入同一版本并记在输入清单；
 * B 的结果声明采用；B 写的 fetchVersion 对 text/plain 的假服务返回原样的版本号（按 A 的结论而不是当 JSON 解析），
 * B 自己的测试在断网容器里通过；A 的分支没有提交。
 * 隔离数据库、内部网络与网关；交付阶段停在待人处理，不推送、不开 PR、不合并、不发布。
 */
import 'dotenv/config';
import { mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join, resolve } from 'node:path';
import { loadTaskCenterConfig, modelEnvironment } from '../../src/task-center/config.js';
import { AgentRegistry } from '../../src/task-center/agents.js';
import { openDatabase } from '../../src/task-center/db.js';
import { TaskStore } from '../../src/task-center/store.js';
import { UsageLedger } from '../../src/task-center/usage-ledger.js';
import { ModelAccessRegistry, createModelProxyServer } from '../../src/task-center/model-proxy.js';
import { createEgressProxyServer } from '../../src/task-center/egress-proxy.js';
import { DockerCli } from '../../src/task-center/docker.js';
import { ensureGateway } from '../../src/task-center/gateway.js';
import { DockerStageExecutor } from '../../src/task-center/docker-executor.js';
import { GitWorkspaces, workItemBaseRef, workItemBranch } from '../../src/task-center/git-workspace.js';
import { dockerGitReader } from '../../src/task-center/worker-git.js';
import { RoutingExecutor } from '../../src/task-center/executor.js';
import { DirectStageExecutor } from '../../src/task-center/classifier.js';
import { ProductFlowExecutor, contextBriefing } from '../../src/task-center/product.js';
import { TaskScheduler } from '../../src/task-center/scheduler.js';
import { parseFlags, sleep } from './shared.js';

const { flags } = parseFlags(process.argv.slice(2));
if (!flags.has('live')) throw new Error('用法：node --import tsx scripts/acceptance/relations.ts --live [--source sandbox-a] [--target sandbox-b]');
const config = await loadTaskCenterConfig(process.env.TASK_CENTER_CONFIG ?? 'config/task-center.json');
const modelEnv = modelEnvironment(config);
const pick = (id: string) => {
  const project = config.projects.find(p => p.id === id);
  if (!project || !project.id.startsWith('sandbox-')) throw new Error(`仅接受已配置的 sandbox-* 验收项目：${id}`);
  return { ...project, repository: undefined, release: undefined, issues: undefined, models: {}, maxConcurrency: 1, limits: { silentTimeoutMs: 180_000, maxDurationMs: 600_000 } };
};
const sourceProject = pick(flags.get('source') ?? 'sandbox-a');
const targetProject = pick(flags.get('target') ?? 'sandbox-b');
const connection = config.connections.find(c => c.provider === 'anthropic' && c.enabled !== false && modelEnv[c.apiKeyEnv] && c.enabledModels?.some(m => m.includes('sonnet')));
if (!connection) throw new Error('未找到已配置、已启用的 Anthropic Sonnet 连接');
const model = connection.enabledModels!.find(m => m.includes('sonnet'))!;
const runId = `pc03-${Date.now()}`;
const dataDir = resolve('data/acceptance', runId);
mkdirSync(dataDir, { recursive: true });
const worker = { ...config.worker, gatewayName: `${runId}-gateway`, internalNetwork: `${runId}-internal` };
const base = { provider: connection.provider, model, connectionId: connection.id, skills: [], maxConcurrency: 1, engine: 'claude-code' as const };
const agents = new AgentRegistry([
  { ...base, id: 'pc03-tester', role: '测试', capabilities: ['test', 'report'], projects: [sourceProject.id],
    prompt: '本次是只读验收：可以运行测试与必要的检查命令，报告真实结果。不得修改任何文件、提交、推送或联网安装依赖；不要为报告创建文件，直接输出报告。' },
  { ...base, id: 'pc03-coder', role: '研发', capabilities: ['develop'], projects: [targetProject.id],
    prompt: '本次是验收任务：只新建或修改完成目标所需的文件，完成后提交。不要推送、不要联网安装依赖。' },
], [sourceProject, targetProject], [connection], modelEnv);

const { db } = openDatabase(join(dataDir, 'task-center.db'));
const store = new TaskStore(db);
const ledger = new UsageLedger(db);
const registry = new ModelAccessRegistry();
const docker = new DockerCli();
const problem = await docker.unavailableReason(worker.image);
if (problem) { db.close(); throw new Error(problem); }
const projects = [sourceProject, targetProject];
let scheduler: TaskScheduler | undefined;
const proxy = createModelProxyServer({ config: { projects, pricing: config.pricing }, access: registry, ledger, env: modelEnv,
  onPause: (c, r) => { if (c.stageId) scheduler?.pauseStage(c.stageId, r, { attempt: c.attempt }); },
  onUpstreamLimit: (c, r) => { if (c.stageId) scheduler?.noteUpstreamLimit(c.stageId, c.attempt, r); } });
const egress = createEgressProxyServer({ store, access: registry, projects, onPause: (c, r) => { if (c.stageId) scheduler?.pauseStage(c.stageId, r); } });
const listen = (server: typeof proxy) => new Promise<number>((yes, no) => { server.once('error', no); server.listen(0, '127.0.0.1', () => yes((server.address() as { port: number }).port)); });
const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
const isolated = (dir: string, ...command: string[]) => {
  try {
    return { code: 0, output: execFileSync('docker', ['run', '--rm', '--network', 'none', '-v', `${dir}:/w:ro`, '-w', '/w', worker.image, ...command], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }) };
  } catch (error) {
    const e = error as { status?: number; stdout?: string; stderr?: string };
    return { code: e.status ?? 1, output: `${e.stdout ?? ''}${e.stderr ?? ''}` };
  }
};
/** 断网容器里起一个按 A 实际格式（text/plain 纯文本）回应的假服务，调用 B 写的 fetchVersion */
const CLIENT_PROBE = "const {createServer}=await import('node:http');const s=createServer((q,r)=>{if(q.url==='/version'){r.writeHead(200,{'content-type':'text/plain; charset=utf-8'});return r.end('7.8.9');}r.writeHead(404);r.end();});"
  + "await new Promise(r=>s.listen(0,'127.0.0.1',r));const m=await import('/w/src/version-client.js');const v=await m.fetchVersion('http://127.0.0.1:'+s.address().port);console.log(JSON.stringify(v));s.close();";

let passed = false;
const evidence: Record<string, unknown> = { runId, model, source: sourceProject.id, target: targetProject.id };
try {
  const modelPort = await listen(proxy), egressPort = await listen(egress);
  const reason = await ensureGateway(docker, { worker, modelProxy: { ...config.modelProxy, port: modelPort }, egressProxy: { ...config.egressProxy, port: egressPort } });
  if (reason) throw new Error(reason);
  const modelAccess = { registry, anthropicBaseUrl: `http://127.0.0.1:${modelPort}/anthropic`, openaiBaseUrl: `http://127.0.0.1:${modelPort}/openai/v1` };
  const workspaces = new GitWorkspaces(dataDir, undefined, dockerGitReader(docker, worker.image));
  const cli = new DockerStageExecutor({ dataDir, worker, docker, workspaces });
  const holdDelivery = { run: async () => ({ output: '', needsAttention: 'PC-03 验收到研发为止，不交付' }), inspectInterrupted: async () => ({ kind: 'restart' as const }) };
  const executor = new ProductFlowExecutor(store, new RoutingExecutor({ direct: new DirectStageExecutor(), cli, core: { deliver: holdDelivery } }));
  scheduler = new TaskScheduler(store, executor, projects, { owner: runId, agents, leaseMs: 30_000, pollIntervalMs: 200, globalConcurrency: 2, maxStageAttempts: 2, modelAccess });

  const a = store.createWorkItem({ projectId: sourceProject.id, template: 'standalone-test', title: '核对 /version 的响应格式',
    goal: '在当前仓库核对 GET /version 的响应：状态码、content-type 与正文的确切格式（是纯文本还是 JSON、正文是什么）。可以运行 npm test 或直接调用 src/app.js 的 handle。在报告里写清楚这几项。只读，不改代码。' });
  const b = store.createWorkItem({ projectId: targetProject.id, template: 'development', title: '实现 A 服务的版本客户端',
    goal: '新建 src/version-client.js（ES 模块），导出 async function fetchVersion(baseUrl)：请求 `${baseUrl}/version`，返回版本号字符串。A 服务 /version 的响应格式以交给你的资料为准，不要猜。用 node:test 在 test/ 下补测试（可以在测试里起一个本地假服务），确保 node --test 通过；需要的话新建 package.json（type: module，scripts.test 为 node --test）。完成后提交。' });
  const reasonText = 'B 的客户端要按 A 服务 /version 的实际响应格式解析';
  const dependency = store.createRelation({ kind: 'depends_on', sourceWorkItemId: a.id, targetWorkItemId: b.id, reason: reasonText }, 'admin', 'admin', projects.map(p => p.id)).relation;
  const context = store.createRelation({ kind: 'context', sourceWorkItemId: a.id, targetWorkItemId: b.id, reason: reasonText }, 'admin', 'admin', projects.map(p => p.id)).relation;
  const develop = store.listStageTasks(b.id).find(s => s.stageKey === 'develop')!;
  scheduler.start();
  console.log(JSON.stringify({ runId, dataDir, model, source: a.id, target: b.id, dependency: dependency.id, context: context.id }));

  const deadline = Date.now() + 20 * 60_000;
  let waitingWhileSourceRan: string | undefined;
  let signature = '';
  while (Date.now() < deadline) {
    await sleep(1_000);
    const source = store.getWorkItem(a.id)!, stage = store.getStageTask(develop.id)!;
    if (source.status !== 'completed' && stage.waitingReason) waitingWhileSourceRan ??= stage.waitingReason;
    const state = JSON.stringify({ a: source.status, aStages: store.listStageTasks(a.id).map(s => `${s.stageKey}:${s.status}`), b: stage.status, attempts: stage.attempts, waiting: stage.waitingReason });
    if (state !== signature) { console.log(state); signature = state; }
    if (source.status === 'failed' || source.status === 'needs_attention') throw new Error(`来源任务需要处理：${JSON.stringify(store.listStageTasks(a.id).map(s => s.error ?? s.attentionReason))}`);
    if (stage.status === 'failed' || stage.status === 'needs_attention') throw new Error(`目标研发需要处理：${stage.error ?? stage.attentionReason}`);
    if (stage.status === 'completed') break;
  }
  await scheduler.stop();
  const stage = store.getStageTask(develop.id)!;
  if (stage.status !== 'completed') throw new Error('验收超时：目标研发没有完成');

  const relation = store.getRelation(context.id)!;
  const events = [...store.listWorkItemEvents(a.id), ...store.listWorkItemEvents(b.id)].sort((x, y) => x.seq - y.seq);
  const sourceDone = events.find(e => e.type === 'work_item.updated' && (e.payload as { workItem: { id: string; status: string } }).workItem.id === a.id
    && (e.payload as { workItem: { status: string } }).workItem.status === 'completed')!;
  const firstClaim = events.find(e => e.type === 'stage_task.updated' && (e.payload as { stageTask: { id: string; status: string } }).stageTask.id === develop.id
    && (e.payload as { stageTask: { status: string } }).stageTask.status === 'claimed')!;
  const finalA = store.listStageTasks(a.id).filter(s => s.status === 'completed').at(-1)!;
  const manifest = store.inputManifest(develop.id);
  // 代码核对：B 的分支改动与真实行为；A 的分支没有提交
  const workspaces2 = new GitWorkspaces(dataDir, undefined, dockerGitReader(docker, worker.image));
  const mirrorB = workspaces2.mirrorPath(targetProject.id);
  const baseB = git(mirrorB, 'rev-parse', workItemBaseRef(b.id));
  const headB = git(mirrorB, 'rev-parse', `refs/heads/${workItemBranch(b.id)}`);
  const changed = git(mirrorB, 'diff', '--name-only', baseB, headB).split('\n').filter(Boolean);
  const verifyDir = join(dataDir, 'verify');
  git(mirrorB, 'worktree', 'add', '--detach', '--quiet', verifyDir, headB);
  const checkout = realpathSync(verifyDir);
  const tests = isolated(checkout, 'node', '--test');
  const probe = isolated(checkout, 'node', '--input-type=module', '-e', CLIENT_PROBE);
  const mirrorA = workspaces2.mirrorPath(sourceProject.id);
  const aCommits = git(mirrorA, 'rev-list', '--count', `${git(mirrorA, 'rev-parse', workItemBaseRef(a.id))}..refs/heads/${workItemBranch(a.id)}`);
  const checks = {
    targetWaited: Boolean(waitingWhileSourceRan) && firstClaim.seq > sourceDone.seq,
    pinnedFromSourceFinal: relation.pinned?.stageId === finalA.id && relation.pinned.attempt === finalA.attempts,
    deliveredSameVersion: relation.delivered?.stageId === develop.id && relation.delivered.digest === relation.pinned?.digest
      && manifest?.contexts.some(c => c.relationId === relation.id && c.digest === relation.pinned?.digest) === true,
    adoptionDeclared: Boolean(relation.adopted) && relation.adopted?.stageId === develop.id,
    clientFollowsSource: probe.code === 0 && probe.output.trim() === '"7.8.9"',
    targetTestsPass: tests.code === 0,
    clientFileCommitted: changed.includes('src/version-client.js'),
    sourceReadOnly: aCommits === '0',
  };
  Object.assign(evidence, {
    source: { id: a.id, final: { stageId: finalA.id, attempt: finalA.attempts, result: finalA.result } },
    target: { id: b.id, stage, manifest, changed, commits: git(mirrorB, 'log', '--format=%h %s', `${baseB}..${headB}`).split('\n') },
    relation, dependency: store.getRelation(dependency.id), waitingWhileSourceRan, order: { sourceCompletedSeq: sourceDone.seq, targetFirstClaimSeq: firstClaim.seq },
    briefing: contextBriefing(store, store.getWorkItem(b.id)!), tests: tests.output.slice(-4000), probe: probe.output.trim(), checks, usage: ledger.overview(),
  });
  passed = Object.values(checks).every(Boolean);
  writeFileSync(join(dataDir, 'result.json'), JSON.stringify(evidence, null, 2));
  console.log(JSON.stringify({ result: passed ? 'PASS' : 'FAIL', checks, changed, probe: probe.output.trim(), evidence: join(dataDir, 'result.json') }));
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
