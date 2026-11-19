/**
 * PC-05 持续跟进的真实验收（需显式 --live，会调用真实模型并产生费用）。
 *
 * 隔离核心 + 真实协调 Agent（direct）+ 真实 Claude Code Worker：
 * - A（sandbox-a）独立测试，正常完成；B（sandbox-b）以前置依赖 + 资料关联接在 A 后，应自动接续；
 * - C 用指向 sandbox-a、单次执行时长上限 8 秒的项目副本，执行被暂停转为待人处理（没有具体决定可做），触发后台跟进；
 * - 一开始暂停协调：A 在暂停期间完成不应回流，恢复后恰好补齐一次；
 * - 出站通知器接一个只记录的通道，统计这期间会发出哪些通知（打扰量）。
 * 核对：B 无需「继续」自动完成；暂停零回流、恢复补齐一次；C 恰好一条跟进且含原因与推荐；
 * 协调 Agent 没有新建任务、关系或追加要求；通知只有需要决定的一条、没有重复。
 * 交付阶段不存在（全部是独立测试任务），不推送、不开 PR、不合并、不发布。
 */
import 'dotenv/config';
import { mkdirSync, writeFileSync } from 'node:fs';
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
import { DockerStageExecutor } from '../../src/task-center/docker-executor.js';
import { GitWorkspaces } from '../../src/task-center/git-workspace.js';
import { dockerGitReader } from '../../src/task-center/worker-git.js';
import { RoutingExecutor } from '../../src/task-center/executor.js';
import { DirectStageExecutor } from '../../src/task-center/classifier.js';
import { ProductFlowExecutor } from '../../src/task-center/product.js';
import { TaskScheduler } from '../../src/task-center/scheduler.js';
import { CoordinationService } from '../../src/task-center/coordination.js';
import { Notifier } from '../../src/task-center/notifier.js';
import { parseFlags, sleep } from './shared.js';

const { flags } = parseFlags(process.argv.slice(2));
if (!flags.has('live')) throw new Error('用法：node --import tsx scripts/acceptance/follow-up.ts --live');
const config = await loadTaskCenterConfig(process.env.TASK_CENTER_CONFIG ?? 'config/task-center.json');
const modelEnv = modelEnvironment(config);
const pick = (id: string) => {
  const project = config.projects.find(p => p.id === id);
  if (!project) throw new Error(`未配置验收项目：${id}`);
  return { ...project, repository: undefined, release: undefined, issues: undefined, models: {}, maxConcurrency: 1, limits: { silentTimeoutMs: 180_000, maxDurationMs: 600_000 } };
};
const a = pick('sandbox-a'), b = pick('sandbox-b');
// C：同一个 sandbox-a 仓库，但单次执行时长上限只有 8 秒——执行会被暂停，转为没有具体决定可做的待人处理
const short = { ...a, id: 'sandbox-a-short', name: '沙箱 A（短时限）', limits: { silentTimeoutMs: 180_000, maxDurationMs: 8_000 } };
const projects = [a, b, short];
const connection = config.connections.find(c => c.provider === 'anthropic' && c.enabled !== false && modelEnv[c.apiKeyEnv] && c.enabledModels?.some(m => m.includes('sonnet')));
if (!connection) throw new Error('未找到已配置、已启用的 Anthropic Sonnet 连接');
const model = connection.enabledModels!.find(m => m.includes('sonnet'))!;
const runId = `pc05-${Date.now()}`;
const dataDir = resolve('data/acceptance', runId);
mkdirSync(dataDir, { recursive: true });
const worker = { ...config.worker, gatewayName: `${runId}-gateway`, internalNetwork: `${runId}-internal` };
const base = { provider: connection.provider, model, connectionId: connection.id, skills: [], maxConcurrency: 1, projects: projects.map(p => p.id) };
const agents = new AgentRegistry([
  { ...base, id: 'pc05-coordinator', role: '研发协调员', engine: 'direct', capabilities: ['coordinate'] },
  { ...base, id: 'pc05-tester', role: '测试', engine: 'claude-code', capabilities: ['test', 'report'], maxConcurrency: 2,
    prompt: '本次是只读验收：可以运行测试与必要的检查命令，报告真实结果。不得修改任何文件、提交、推送或联网安装依赖；不要为报告创建文件，直接输出报告。' },
], projects, [connection], modelEnv);

const { db } = openDatabase(join(dataDir, 'task-center.db'));
const store = new TaskStore(db);
const ledger = new UsageLedger(db);
const registry = new ModelAccessRegistry();
const docker = new DockerCli();
const problem = await docker.unavailableReason(worker.image);
if (problem) { db.close(); throw new Error(problem); }
let scheduler: TaskScheduler | undefined;
const proxy = createModelProxyServer({ config: { projects, pricing: config.pricing }, access: registry, ledger, env: modelEnv,
  onPause: (c, r) => { if (c.stageId) scheduler?.pauseStage(c.stageId, r, { attempt: c.attempt }); },
  onUpstreamLimit: (c, r) => { if (c.stageId) scheduler?.noteUpstreamLimit(c.stageId, c.attempt, r); } });
const egress = createEgressProxyServer({ store, access: registry, projects, onPause: (c, r) => { if (c.stageId) scheduler?.pauseStage(c.stageId, r); } });
const listen = (server: typeof proxy) => new Promise<number>((yes, no) => { server.once('error', no); server.listen(0, '127.0.0.1', () => yes((server.address() as { port: number }).port)); });
/** 只记录的通知通道：统计打扰量，不真的发出去 */
const sent: Array<{ kind: string; title: string; key?: string }> = [];
const channel = { id: 'record', async notify(event: { kind: string; title: string }) { sent.push({ kind: event.kind, title: event.title }); return undefined; } };

let coordination: CoordinationService | undefined;
let notifier: Notifier | undefined;
let passed = false;
const evidence: Record<string, unknown> = { runId, model };
const mark = (name: string, detail: Record<string, unknown> = {}) => { console.log(JSON.stringify({ step: name, ...detail })); ((evidence.steps ??= []) as unknown[]).push({ name, at: new Date().toISOString(), ...detail }); };
try {
  const modelPort = await listen(proxy), egressPort = await listen(egress);
  const reason = await ensureGateway(docker, { worker, modelProxy: { ...config.modelProxy, port: modelPort }, egressProxy: { ...config.egressProxy, port: egressPort } });
  if (reason) throw new Error(reason);
  const modelAccess = { registry, anthropicBaseUrl: `http://127.0.0.1:${modelPort}/anthropic`, openaiBaseUrl: `http://127.0.0.1:${modelPort}/openai/v1` };
  const cli = new DockerStageExecutor({ dataDir, worker, docker, workspaces: new GitWorkspaces(dataDir, undefined, dockerGitReader(docker, worker.image)) });
  const executor = new ProductFlowExecutor(store, new RoutingExecutor({ direct: new DirectStageExecutor(), cli, core: {} }));
  scheduler = new TaskScheduler(store, executor, projects, { owner: runId, agents, leaseMs: 30_000, pollIntervalMs: 200, globalConcurrency: 2, maxStageAttempts: 2, modelAccess });
  coordination = new CoordinationService({ db, store, agents, projects, modelAccess });
  notifier = new Notifier({ store, projects, route: { channel, kinds: ['decision', 'failed', 'budget', 'released'], targetFor: () => ({ idType: 'chat_id', id: 'record' }) } });

  const taskA = store.createWorkItem({ projectId: a.id, template: 'standalone-test', title: 'A 核对 /ping', goal: '在当前仓库核对 GET /ping 的状态码与正文，可以运行 npm test。在报告里写清楚结果。只读，不改代码。' });
  const taskB = store.createWorkItem({ projectId: b.id, template: 'standalone-test', title: 'B 记录 A 的结论', goal: '根据交给你的资料，说明 sandbox-a 的 /ping 返回什么，并检查当前仓库的 README 是否提到了它。只读，不改代码。' });
  const taskC = store.createWorkItem({ projectId: short.id, template: 'standalone-test', title: 'C 跑全部测试（短时限）', goal: '在当前仓库运行 npm test 并逐条说明每个测试在验证什么。只读，不改代码。' });
  const ids = projects.map(p => p.id);
  store.createRelation({ kind: 'depends_on', sourceWorkItemId: taskA.id, targetWorkItemId: taskB.id, reason: 'B 要用 A 的结论' }, 'admin', 'admin', ids);
  store.createRelation({ kind: 'context', sourceWorkItemId: taskA.id, targetWorkItemId: taskB.id, reason: 'B 要用 A 的结论' }, 'admin', 'admin', ids);
  const conversation = coordination.create({ title: 'PC-05 持续跟进验收', agentId: 'pc05-coordinator', projectIds: ids, workItemIds: [taskA.id, taskB.id, taskC.id] });
  coordination.start(); notifier.start();
  coordination.pause('admin', '验收：先暂停，确认暂停期间任务中心照常运行');
  scheduler.start();
  console.log(JSON.stringify({ runId, dataDir, model, conversation: conversation.id, a: taskA.id, b: taskB.id, c: taskC.id }));

  const deadline = Date.now() + 20 * 60_000;
  const view = () => coordination!.history(conversation.id).messages;
  // 1. 暂停期间 A 完成：任务中心照常推进，对话零回流、零推理
  while (Date.now() < deadline && store.getWorkItem(taskA.id)!.status !== 'completed') {
    await sleep(1_000);
    if (store.getWorkItem(taskA.id)!.status === 'failed') throw new Error('A 失败了，见运行记录');
  }
  await coordination.idle();
  const duringPause = { messages: view().length, coordinationCalls: ledger.overview().coordination?.calls ?? 0, aStatus: store.getWorkItem(taskA.id)!.status };
  mark('paused-while-a-completed', duringPause);
  // 2. 恢复：恰好补齐一次
  coordination.resume();
  await coordination.idle();
  const afterResume = view().filter(m => m.role === 'system').map(m => m.body);
  mark('resumed', { system: afterResume });
  // 3. 发一条讨论消息：用户消息由同一个槽位处理，不被后台跟进挡住
  const asked = coordination.post(conversation.id, { body: '现在三个任务各自进展如何？', clientKey: randomUUID(), intent: 'discuss' });
  // 4. 等 B 自动接续完成、C 被暂停并得到后台跟进
  let signature = '';
  while (Date.now() < deadline) {
    await sleep(1_000);
    const state = { a: store.getWorkItem(taskA.id)!.status, b: store.getWorkItem(taskB.id)!.status, c: store.getWorkItem(taskC.id)!.status,
      followups: coordination.followups(conversation.id).map(f => f.status), asked: view().find(m => m.id === asked.id)?.status };
    const now = JSON.stringify(state);
    if (now !== signature) { console.log(now); signature = now; }
    if (state.b === 'failed' || state.b === 'needs_attention') throw new Error(`B 需要处理：${JSON.stringify(store.listStageTasks(taskB.id).map(s => s.error ?? s.attentionReason))}`);
    if (state.b === 'completed' && state.c === 'needs_attention' && state.followups.includes('done') && state.asked === 'replied') break;
  }
  await scheduler.stop();
  await coordination.idle();
  await notifier.kick();

  const messages = view();
  const followupMessages = messages.filter(m => m.role === 'agent' && m.body.startsWith('【跟进】'));
  const notifications = store.listNotifications({}).map(n => ({ key: n.key, kind: n.kind, title: n.title }));
  const followups = coordination.followups(conversation.id);
  const checks = {
    pausedNoBackflow: duringPause.messages === 0 && duringPause.coordinationCalls === 0 && duringPause.aStatus === 'completed',
    resumeCaughtUpOnce: afterResume.filter(body => body.includes('「A 核对 /ping」已完成')).length === 1,
    bContinuedWithoutUser: store.getWorkItem(taskB.id)!.status === 'completed' && !messages.some(m => m.role === 'admin' && /继续/.test(m.body)),
    bReceivedContext: store.listRelations(taskB.id).some(r => r.kind === 'context' && r.delivered),
    cOneFollowup: followups.filter(f => f.workItemId === taskC.id).length === 1 && followupMessages.length === 1,
    followupExplains: followupMessages.length === 1 && /原因/.test(followupMessages[0].body) && /推荐|建议/.test(followupMessages[0].body),
    readOnly: store.listWorkItems().length === 3 && store.listRelations(taskB.id).length === 2 && store.listInstructions(taskC.id).length === 0,
    userAnswered: messages.find(m => m.id === asked.id)?.status === 'replied',
    onlyDecisionNotifications: notifications.length > 0 && notifications.every(n => n.kind === 'decision') && new Set(notifications.map(n => n.key)).size === notifications.length,
  };
  Object.assign(evidence, {
    conversation: conversation.id, tasks: { a: taskA.id, b: taskB.id, c: taskC.id },
    stages: Object.fromEntries([taskA, taskB, taskC].map(w => [w.title, store.listStageTasks(w.id).map(s => ({ key: s.stageKey, status: s.status, attempts: s.attempts, reason: s.attentionReason ?? s.error }))])),
    messages: messages.map(m => ({ seq: m.seq, role: m.role, status: m.status, body: m.body.slice(0, 1500) })),
    followups, notifications, sentToChannel: sent,
    interruptions: { notifications: notifications.length, conversation: { system: messages.filter(m => m.role === 'system').length, followups: followupMessages.length,
      replies: messages.filter(m => m.role === 'agent' && !m.body.startsWith('【跟进】')).length } },
    interventions: coordination.interventions(conversation.id), checks, usage: ledger.overview(),
  });
  passed = Object.values(checks).every(Boolean);
  writeFileSync(join(dataDir, 'result.json'), JSON.stringify(evidence, null, 2));
  console.log(JSON.stringify({ result: passed ? 'PASS' : 'FAIL', checks, interruptions: evidence.interruptions, evidence: join(dataDir, 'result.json') }));
} finally {
  for (const run of scheduler?.running ?? []) scheduler?.pauseStage(run.stageId, '隔离验收结束');
  await scheduler?.stop();
  await coordination?.stop();
  notifier?.stop();
  writeFileSync(join(dataDir, 'summary.json'), JSON.stringify({ passed, ...evidence }, null, 2));
  proxy.closeAllConnections(); proxy.close(); egress.closeAllConnections(); egress.close();
  await docker.remove(worker.gatewayName);
  await docker.exec(['network', 'rm', worker.internalNetwork]);
  db.close();
  console.log(`验收记录：${dataDir}`);
  if (!passed) process.exitCode = 1;
}
