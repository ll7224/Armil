/**
 * PC-07 Codex 接管的真实验收（需显式 --live，会调用真实模型并产生费用）：
 * 隔离的数据库、内部网络与网关，真实 Codex Worker（app-server，运行中输入打开）在 sandbox 仓库的镜像 worktree 里执行研发阶段，
 * 人的每一步都经真实的 HTTP 接口（与偃师调用的相同）。
 *
 * 1. 发布开发任务「新增 GET /echo」；Codex 开始执行命令后补充一条要求（turn/steer，并入这一轮）；
 * 2. 接管：一轮结束后输入不关闭；总管的追加要求被拒绝；等过静默超时也不被判卡死；
 * 3. 工具审批：接管的人开的轮审批策略为 on-request。让它运行两条写工作区外文件的命令（沙箱挡住，需要越过沙箱），
 *    一条拒绝、一条允许，核对拒绝的没有执行、允许的执行了；
 * 4. 打断这一步：让它在前台跑一条等 45 秒的 node 命令，执行中打断，核对这一轮记为 interrupted、命令没跑完；
 * 5. 接着会话：最后一轮被打断后直接交还，阶段转待人处理；再经接口「接着这次会话」，新容器、新 worktree 里以 thread/resume
 *    接上同一个线程（一开始就是接管），让它在上下文里收尾，再交还，研发阶段正常完成；
 * 6. 用真实结果核对代码：断网容器里 npm test 通过，/echo?text=hi 返回带补充前缀的 "echo: hi"，缺 text 返回 400。
 * 只跑到研发阶段为止：项目去掉代码仓库与发布配置，交付阶段换成停在待人处理的执行器，不会推送、开 PR、合并或发布。
 * 镜像里还没有 agent-os-relay 或 Codex 的执行策略（/etc/codex/rules/agent-os.rules，放行 git 提交）时，把仓库里的那份临时挂进容器
 * （不重建、不改动共用的 Worker 镜像）。
 *
 * 用法：node --import tsx scripts/acceptance/takeover-codex.ts --live --project sandbox-a [--silent 60] [--model gpt-6.1-terra]
 */
import 'dotenv/config';
import { copyFileSync, existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { loadTaskCenterConfig, modelEnvironment } from '../../src/task-center/config.js';
import { AgentRegistry } from '../../src/task-center/agents.js';
import { openDatabase } from '../../src/task-center/db.js';
import { TaskStore } from '../../src/task-center/store.js';
import { UsageLedger } from '../../src/task-center/usage-ledger.js';
import { AdminTokenStore } from '../../src/task-center/auth.js';
import { createTaskCenterServer } from '../../src/task-center/http.js';
import { ModelAccessRegistry, createModelProxyServer } from '../../src/task-center/model-proxy.js';
import { createEgressProxyServer } from '../../src/task-center/egress-proxy.js';
import { DockerCli, type RunSpec } from '../../src/task-center/docker.js';
import { ensureGateway } from '../../src/task-center/gateway.js';
import { DockerStageExecutor, readStageLog, stageLogPath } from '../../src/task-center/docker-executor.js';
import { GitWorkspaces, workItemBaseRef, workItemBranch } from '../../src/task-center/git-workspace.js';
import { dockerGitReader } from '../../src/task-center/worker-git.js';
import { RoutingExecutor } from '../../src/task-center/executor.js';
import { DirectStageExecutor } from '../../src/task-center/classifier.js';
import { ProductFlowExecutor } from '../../src/task-center/product.js';
import { TaskScheduler } from '../../src/task-center/scheduler.js';
import { parseActivity } from '../../src/task-center/activity.js';
import { readCodexState } from '../../src/task-center/codex-live.js';
import { parseFlags, sleep } from './shared.js';

const { flags } = parseFlags(process.argv.slice(2));
if (!flags.has('live') || !flags.has('project')) throw new Error('用法：node --import tsx scripts/acceptance/takeover-codex.ts --live --project sandbox-a');
/** 静默超时：接管期间会空等比它更久，证明等人说话不算卡死 */
const silentSeconds = Number(flags.get('silent') ?? 60);
const config = await loadTaskCenterConfig(process.env.TASK_CENTER_CONFIG ?? 'config/task-center.json');
const modelEnv = modelEnvironment(config);
const original = config.projects.find(p => p.id === flags.get('project'));
if (!original || !original.id.startsWith('sandbox-')) throw new Error('仅接受已配置的 sandbox-* 验收项目');
// 缺省用单价较低的 gpt-6.1-terra
const wanted = String(flags.get('model') ?? 'gpt-6.1-terra');
const connection = config.connections.find(c => c.provider === 'openai' && c.enabled !== false && modelEnv[c.apiKeyEnv] && c.enabledModels?.includes(wanted));
if (!connection) throw new Error(`未找到已配置、已启用、含 ${wanted} 的 OpenAI 连接`);
const model = wanted;
const runId = `pc07-codex-${Date.now()}`;
const dataDir = resolve('data/acceptance', runId);
mkdirSync(dataDir, { recursive: true });
const worker = { ...config.worker, gatewayName: `${runId}-gateway`, internalNetwork: `${runId}-internal`, liveInput: true };
const project = { ...original, repository: undefined, release: undefined, issues: undefined, models: {}, maxConcurrency: 1,
  limits: { silentTimeoutMs: silentSeconds * 1000, maxDurationMs: 20 * 60_000 } };
const agents = new AgentRegistry([
  { provider: connection.provider, model, connectionId: connection.id, skills: [], maxConcurrency: 1, projects: [project.id],
    id: 'pc07-coder', role: '研发', engine: 'codex', capabilities: ['develop'],
    prompt: '本次是验收任务：只修改 src 与 test 目录下完成目标所需的文件，完成后提交。不要推送、不要联网安装依赖。' },
], [project], [connection], modelEnv);

const docker = new DockerCli();
const problem = await docker.unavailableReason(worker.image);
if (problem) throw new Error(problem);
/** 镜像里没有转发进程时临时挂进去：复制一份，不把仓库文件以可写方式交给容器 */
const relayInImage = (() => { try { execFileSync('docker', ['run', '--rm', '--entrypoint', 'sh', worker.image, '-c', 'test -x /usr/local/bin/agent-os-relay']); return true; } catch { return false; } })();
const relayCopy = join(dataDir, 'agent-os-relay');
if (!relayInImage) { copyFileSync('docker/worker/agent-os-relay', relayCopy); execFileSync('chmod', ['755', relayCopy]); }
/** 执行策略与仓库里的不一致（镜像没重建）时，复制一份挂进去 */
const rulesInImage = (() => { try { return execFileSync('docker', ['run', '--rm', '--entrypoint', 'cat', worker.image, '/etc/codex/rules/agent-os.rules'], { encoding: 'utf8' }) === readFileSync('docker/worker/codex/rules/agent-os.rules', 'utf8'); } catch { return false; } })();
const rulesCopy = join(dataDir, 'codex-rules');
if (!rulesInImage) { mkdirSync(rulesCopy); copyFileSync('docker/worker/codex/rules/agent-os.rules', join(rulesCopy, 'agent-os.rules')); }
class AcceptanceDocker extends DockerCli {
  override runDetached(spec: RunSpec): Promise<string> {
    return super.runDetached({ ...spec, mounts: [...spec.mounts,
      ...(relayInImage ? [] : [{ host: relayCopy, container: '/usr/local/bin/agent-os-relay' }]),
      ...(rulesInImage ? [] : [{ host: rulesCopy, container: '/etc/codex/rules' }])] });
  }
}
const codexVersion = execFileSync('docker', ['run', '--rm', '--entrypoint', 'codex', worker.image, '--version'], { encoding: 'utf8' }).trim();

const { db } = openDatabase(join(dataDir, 'task-center.db'));
const store = new TaskStore(db);
const ledger = new UsageLedger(db);
const registry = new ModelAccessRegistry();
let scheduler: TaskScheduler | undefined;
const proxy = createModelProxyServer({ config: { projects: [project], pricing: config.pricing }, access: registry, ledger, env: modelEnv,
  onPause: (c, r) => { if (c.stageId) scheduler?.pauseStage(c.stageId, r, { attempt: c.attempt }); },
  onUpstreamLimit: (c, r) => { if (c.stageId) scheduler?.noteUpstreamLimit(c.stageId, c.attempt, r); } });
const egress = createEgressProxyServer({ store, access: registry, projects: [project], onPause: (c, r) => { if (c.stageId) scheduler?.pauseStage(c.stageId, r); } });
const listen = (server: { once: Function; listen: Function; address: Function }) => new Promise<number>((yes, no) => { server.once('error', no); server.listen(0, '127.0.0.1', () => yes((server.address() as { port: number }).port)); });
const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
/** 在断网的 Worker 镜像里执行命令，只读挂载待核对的代码 */
const isolated = (dir: string, ...command: string[]) => {
  try {
    return { code: 0, output: execFileSync('docker', ['run', '--rm', '--network', 'none', '-v', `${dir}:/w:ro`, '-w', '/w', worker.image, ...command], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }) };
  } catch (error) {
    const e = error as { status?: number; stdout?: string; stderr?: string };
    return { code: e.status ?? 1, output: `${e.stdout ?? ''}${e.stderr ?? ''}` };
  }
};
const ECHO_PROBE = "const {handle}=await import('/w/src/app.js');const {createServer}=await import('node:http');const s=createServer(handle);"
  + "await new Promise(r=>s.listen(0,'127.0.0.1',r));const base='http://127.0.0.1:'+s.address().port;"
  + "const a=await fetch(base+'/echo?text=hi');const b=await fetch(base+'/echo');console.log(JSON.stringify({hi:await a.text(),missing:b.status}));s.close();";

/** 打断用的长命令：45 秒后才输出标记 */
const LONG_COMMAND = `node -e "setTimeout(() => console.log('PC07-SLEPT'), 45000)"`;
const SUPPLEMENT = '补充要求：/echo 返回的文字前面加上前缀「echo: 」（例如 /echo?text=hi 返回 echo: hi），测试一并改好。';
/** 写工作区外的文件：workspace-write 沙箱挡住，必须申请越过沙箱，接管期间交给人审批 */
const outside = (name: string) => `touch /home/node/${name} && echo ${name.toUpperCase()}`;
let passed = false;
const evidence: Record<string, unknown> = { runId, model, codexVersion, project: project.id, silentSeconds, relayInImage, rulesInImage, codexSandbox: worker.codexSandbox };
const steps: Array<{ at: string; step: string; detail?: unknown }> = [];
const note = (step: string, detail?: unknown) => { steps.push({ at: new Date().toISOString(), step, ...(detail === undefined ? {} : { detail }) }); console.log(JSON.stringify({ step, detail })); };
let apiServer: ReturnType<typeof createTaskCenterServer> | undefined;
try {
  const modelPort = await listen(proxy), egressPort = await listen(egress);
  const reason = await ensureGateway(docker, { worker, modelProxy: { ...config.modelProxy, port: modelPort }, egressProxy: { ...config.egressProxy, port: egressPort } });
  if (reason) throw new Error(reason);
  const modelAccess = { registry, anthropicBaseUrl: `http://127.0.0.1:${modelPort}/anthropic`, openaiBaseUrl: `http://127.0.0.1:${modelPort}/openai/v1` };
  const workspaces = new GitWorkspaces(dataDir, undefined, dockerGitReader(docker, worker.image));
  const cli = new DockerStageExecutor({ dataDir, worker, docker: new AcceptanceDocker(), workspaces });
  // 交付阶段到此为止：停在待人处理，不发起任何外部操作
  const holdDelivery = { run: async () => ({ output: '', needsAttention: 'PC-07 验收到研发为止，不交付' }), inspectInterrupted: async () => ({ kind: 'restart' as const }) };
  const executor = new ProductFlowExecutor(store, new RoutingExecutor({ direct: new DirectStageExecutor(), cli, core: { deliver: holdDelivery } }));
  scheduler = new TaskScheduler(store, executor, [project], { owner: runId, agents, leaseMs: 30_000, pollIntervalMs: 200, globalConcurrency: 1, maxStageAttempts: 1, modelAccess });
  // HTTP 接口用真实的本机执行器作为输入通道、调度器作为任务控制（接着会话要用），与 main.ts 相同
  const token = new AdminTokenStore(db).issue();
  apiServer = createTaskCenterServer({ store, tokens: new AdminTokenStore(db), projects: [project], ledger, readLog: (stage, attempt) => readStageLog(dataDir, stage, attempt),
    liveInput: cli, controls: scheduler, engineOf: () => 'codex' });
  const apiPort = await listen(apiServer);
  const call = async (path: string, init: { method?: string; body?: unknown } = {}) => {
    const res = await fetch(`http://127.0.0.1:${apiPort}/api/v1${path}`, { method: init.method ?? 'GET',
      headers: { authorization: `Bearer ${token}`, ...(init.body ? { 'content-type': 'application/json' } : {}) }, ...(init.body ? { body: JSON.stringify(init.body) } : {}) });
    return { status: res.status, body: await res.json() as Record<string, any> };
  };
  const item = store.createWorkItem({ projectId: project.id, template: 'development', title: '新增 GET /echo',
    goal: '新增 GET /echo?text=<文字> 接口：返回 text 参数的原文（text/plain）；缺少 text 参数时返回 400。补充对应测试，跑通 npm test 后提交。' });
  const develop = store.listStageTasks(item.id).find(s => s.stageKey === 'develop')!;
  const stageId = develop.id;
  scheduler.start();
  console.log(JSON.stringify({ runId, dataDir, model, codexVersion, workItemId: item.id, apiPort }));

  const deadline = Date.now() + 30 * 60_000;
  /** 当前看的是第几次尝试：接着会话后为 2 */
  let attempt = 1;
  const log = (n = attempt) => { const path = stageLogPath(dataDir, stageId, n); return existsSync(path) ? readFileSync(path, 'utf8') : ''; };
  /** 日志里的 JSON-RPC 消息：逐行解析 */
  const messages = (n = attempt) => log(n).split('\n').flatMap(line => { try { const m = JSON.parse(line); return m && typeof m === 'object' ? [m as Record<string, any>] : []; } catch { return []; } });
  const turns = (n = attempt) => messages(n).filter(m => m.method === 'turn/completed');
  /** 命令执行条目：按 id 取最后一次出现（started → completed） */
  const commands = (n = attempt) => [...new Map(messages(n).filter(m => (m.method === 'item/started' || m.method === 'item/completed') && m.params?.item?.type === 'commandExecution')
    .map(m => [m.params.item.id as string, { ...m.params.item, done: m.method === 'item/completed' } as Record<string, any>])).values()];
  const commandRunning = (marker: string) => commands().some(c => String(c.command).includes(marker) && !c.done);
  const activity = async () => (await call(`/stages/${stageId}/activity`)).body;
  /**
   * 接管期间模型随时可能申请越过沙箱、停下来等审批。等待时顺带处理：
   * 本次专门要拒绝 / 允许的（命令里带 pc07-）留给对应步骤，其余按当前步骤的 autoDecision 代答并记下。
   */
  let autoDecision: 'allow' | 'deny' = 'deny';
  const autoAnswered: Array<{ tool: string; detail: string; decision: string }> = [];
  async function service() {
    if (!store.getStageTask(stageId)?.takeover) return;
    for (const pending of ((await activity()).approvals ?? []).filter((a: { status: string; detail: string }) => a.status === 'pending' && !a.detail.includes('pc07-'))) {
      const answered = await call(`/stages/${stageId}/approvals/${pending.id}?attempt=${store.getStageTask(stageId)!.attempts}`, { method: 'POST', body: { decision: autoDecision } });
      if (answered.status === 202) { autoAnswered.push({ tool: pending.tool, detail: pending.detail, decision: autoDecision }); note('代答审批', { tool: pending.tool, detail: pending.detail, decision: autoDecision }); }
    }
  }
  async function until<T>(what: string, check: () => Promise<T | undefined | false> | T | undefined | false, ms = 8 * 60_000, allowAttention = false): Promise<T> {
    const stop = Math.min(deadline, Date.now() + ms);
    for (;;) {
      await service();
      const value = await check();
      if (value) return value;
      const stage = store.getStageTask(stageId)!;
      if (!allowAttention && (stage.status === 'failed' || stage.status === 'needs_attention')) throw new Error(`研发阶段需要处理（等「${what}」时）：${stage.error ?? stage.attentionReason}`);
      if (Date.now() > stop) throw new Error(`验收超时：等不到「${what}」`);
      await sleep(500);
    }
  }
  /** 发一条消息，等它所在的这一轮结束（turn/completed 增加） */
  async function say(body: string, what: string) {
    const before = turns().length;
    const sent = await call(`/stages/${stageId}/input`, { method: 'POST', body: { body } });
    if (sent.status !== 202) throw new Error(`发不出消息（${what}）：${sent.body.error}`);
    return { seq: sent.body.seq as number, before, wait: () => until(`${what} 这一轮结束`, () => turns().length > before) };
  }
  /** 审批里命令含 marker 的待定请求；等到为止，期间同一 marker 的重复申请按 decision 回答 */
  async function decideOn(marker: string, decision: 'allow' | 'deny', turn: { before: number }) {
    const first = await until(`${marker} 的审批请求`, async () => ((await activity()).approvals ?? []).find((a: { status: string; detail: string }) => a.status === 'pending' && a.detail.includes(marker)));
    const answered = await call(`/stages/${stageId}/approvals/${first.id}?attempt=${store.getStageTask(stageId)!.attempts}`, { method: 'POST', body: { decision } });
    note(decision === 'deny' ? '拒绝' : '允许', { status: answered.status, detail: first.detail });
    await until(`${marker} 这一轮结束`, async () => {
      for (const again of ((await activity()).approvals ?? []).filter((a: { status: string; detail: string }) => a.status === 'pending' && a.detail.includes(marker)))
        await call(`/stages/${stageId}/approvals/${again.id}?attempt=${store.getStageTask(stageId)!.attempts}`, { method: 'POST', body: { decision } });
      return turns().length > turn.before;
    });
    return { status: answered.status, detail: first.detail as string };
  }

  // 1. 运行中输入：Codex 第一次执行命令后补充要求（turn/steer）
  await until('研发阶段开始执行命令', () => commands().length > 0);
  const supplement = await call(`/stages/${stageId}/input`, { method: 'POST', body: { body: SUPPLEMENT } });
  note('补充要求', { status: supplement.status, seq: supplement.body.seq, turnsSoFar: turns().length });

  // 2. 接管：要在第一轮结束前
  await sleep(2000);
  const taken = await call(`/stages/${stageId}/takeover?attempt=${store.getStageTask(stageId)!.attempts}`, { method: 'POST' });
  note('接管', { status: taken.status, error: taken.body.error, turnsSoFar: turns().length });
  if (taken.status !== 200) throw new Error(`接管失败：${taken.body.error}`);
  const takenWhileRunning = turns().length === 0;
  await until('接管后的第一轮结束', () => turns().length >= 1);
  await sleep(3000);
  const afterFirstTurn = await activity();
  note('第一轮结束后', { input: afterFirstTurn.input?.available, takeover: afterFirstTurn.takeover, supplementDelivered: afterFirstTurn.input?.sent?.find((s: { seq: number }) => s.seq === supplement.body.seq)?.delivered });
  let correctionRefused = '';
  try { scheduler.instructWorkItem(item.id, { clientKey: randomUUID(), expectedControlVersion: store.getWorkItem(item.id)!.controlVersion, body: '总管：换个做法', mode: 'constraint' }, 'coordinator'); }
  catch (error) { correctionRefused = (error as Error).message; }
  note('总管追加要求', { refused: correctionRefused });
  // 空等过静默超时：等人说话不算卡死
  await sleep((silentSeconds + 15) * 1000);
  const afterIdle = store.getStageTask(stageId)!;
  note('空等之后', { status: afterIdle.status, waited: silentSeconds + 15 });

  // 3. 工具审批：接管的人开的轮里，越过沙箱的命令交给人。一条拒绝、一条允许
  const denyTurn = await say(`请原样运行这条命令，用来核对审批流程，不要用别的方式代替。它要写工作区外的文件，沙箱会挡住，请申请越过沙箱后运行：${outside('pc07-denied')}`, '要被拒绝的命令');
  const deny = await decideOn('pc07-denied', 'deny', denyTurn);
  const allowTurn = await say(`好，现在请原样运行这条命令，同样申请越过沙箱后运行：${outside('pc07-allowed')}`, '要被允许的命令');
  const allow = await decideOn('pc07-allowed', 'allow', allowTurn);

  // 4. 打断这一步：确认长命令正在执行（已开始、还没有结束）再打断
  autoDecision = 'allow';
  const sleepTurn = await say(`请在前台原样运行这条命令（不要放到后台），等它结束再告诉我：${LONG_COMMAND}`, '长命令');
  await until('长命令开始执行', () => commandRunning('PC07-SLEPT'), 3 * 60_000);
  await sleep(5000);
  const runningWhenInterrupted = commandRunning('PC07-SLEPT') && turns().length === sleepTurn.before;
  const interrupt = await call(`/stages/${stageId}/interrupt?attempt=${store.getStageTask(stageId)!.attempts}`, { method: 'POST' });
  note('打断', { status: interrupt.status, seq: interrupt.body.seq, runningWhenInterrupted });
  await sleepTurn.wait();
  const interruptedTurn = turns().at(-1)?.params?.turn?.status;
  autoDecision = 'deny';

  // 5. 最后一轮被打断后直接交还：没有结论，阶段转待人处理；然后接着这次会话
  const firstBack = await call(`/stages/${stageId}/handback?attempt=${store.getStageTask(stageId)!.attempts}`, { method: 'POST' });
  note('交还（最后一轮被打断）', { status: firstBack.status, error: firstBack.body.error });
  await until('阶段转待人处理', () => store.getStageTask(stageId)!.status === 'needs_attention', 3 * 60_000, true);
  const blocked = store.getStageTask(stageId)!;
  const threadBefore = readCodexState(join(dataDir, 'control', `${stageId}-a1`)).threadId;
  const resumeOffer = (await activity()).resume;
  note('待人处理', { reason: blocked.attentionReason, resume: resumeOffer, threadBefore });
  const resume = await call(`/work-items/${item.id}/resume`, { method: 'POST', body: { stageId, attempt: blocked.attempts } });
  note('接着这次会话', { status: resume.status, error: resume.body.error });
  if (resume.status !== 200) throw new Error(`接着会话失败：${resume.body.error}`);
  attempt = 2;
  await until('续接的尝试开始、输入通道就绪', async () => { const s = store.getStageTask(stageId)!; return s.status === 'claimed' && s.attempts === 2 && (await activity()).input?.available; }, 3 * 60_000);
  const resumedActivity = await activity();
  const threadAfter = await until('续接的线程接上', () => readCodexState(join(dataDir, 'control', `${stageId}-a2`)).threadId);
  note('续接就绪', { takeover: resumedActivity.takeover, resumedFrom: resumedActivity.resumedFrom, threadAfter });
  const wrapUp = await say('刚才那条长命令不用跑了。请确认 /echo 的改动都已完成并提交（包括我一开始补充的「echo: 」前缀要求；git status 干净，没有就提交），然后用一句话总结你在这次会话里做了什么。', '续接后收尾');
  await wrapUp.wait();
  const back = await call(`/stages/${stageId}/handback?attempt=${store.getStageTask(stageId)!.attempts}`, { method: 'POST' });
  note('交还', { status: back.status, error: back.body.error, snapshot: back.body.snapshot });
  if (back.status !== 200) throw new Error(`交还失败：${back.body.error}`);
  await until('研发阶段完成', () => store.getStageTask(stageId)!.status === 'completed', 5 * 60_000).catch(error => note('交还后', { error: (error as Error).message }));
  await scheduler.stop();

  // 6. 核对
  const stage = store.getStageTask(stageId)!;
  const finalActivity = await activity();
  const all = [...commands(1), ...commands(2)];
  /** 命令里含 marker 的执行条目（可能重试了几次，逐个给出状态与输出） */
  const outcomes = (marker: string) => all.filter(c => String(c.command).includes(marker)).map(c => ({ command: c.command, status: c.status, exitCode: c.exitCode, output: String(c.aggregatedOutput ?? '').slice(0, 300) }));
  const mirror = workspaces.mirrorPath(project.id);
  const base = git(mirror, 'rev-parse', workItemBaseRef(item.id));
  const head = git(mirror, 'rev-parse', `refs/heads/${workItemBranch(item.id)}`);
  const changed = git(mirror, 'diff', '--name-only', base, head).split('\n').filter(Boolean);
  const verifyDir = join(dataDir, 'verify');
  git(mirror, 'worktree', 'add', '--detach', '--quiet', verifyDir, head);
  const checkout = realpathSync(verifyDir);
  const tests = isolated(checkout, 'npm', 'test');
  const probe = isolated(checkout, 'node', '--input-type=module', '-e', ECHO_PROBE);
  let echo: { hi?: string; missing?: number } = {};
  try { echo = JSON.parse(probe.output.trim().split('\n').at(-1) ?? '{}'); } catch { /* 输出不是 JSON，下面判为未通过 */ }
  const history = store.listWorkItemEvents(item.id);
  const resumedRequests = messages(2).filter(m => m.method === 'item/started' && m.params?.item?.type === 'userMessage').length;
  const checks = {
    supplementDelivered: supplement.status === 202 && Boolean(afterFirstTurn.input?.sent?.find((s: { seq: number; delivered: boolean }) => s.seq === supplement.body.seq)?.delivered),
    supplementHonored: echo.hi?.trim() === 'echo: hi',
    takenWhileRunning,
    inputKeptOpenAfterTurn: Boolean(afterFirstTurn.input?.available) && afterFirstTurn.takeover?.by === 'admin',
    coordinatorRefused: /直接接管，总管只旁观/.test(correctionRefused),
    notSilentWhileHeld: afterIdle.status === 'claimed',
    deniedNotRun: deny.status === 202 && outcomes('pc07-denied').length > 0 && !outcomes('pc07-denied').some(o => o.status === 'completed' && o.output.includes('PC07-DENIED')),
    allowedRan: allow.status === 202 && outcomes('pc07-allowed').some(o => o.status === 'completed' && o.output.includes('PC07-ALLOWED')),
    interrupted: interrupt.status === 202 && interruptedTurn === 'interrupted' && runningWhenInterrupted
      && parseActivity('codex', log(1)).some(s => s.kind === 'interrupted') && !outcomes('PC07-SLEPT').some(o => o.status === 'completed' && o.output.includes('PC07-SLEPT')),
    interruptedHandBackNeedsAttention: firstBack.status === 200 && blocked.status === 'needs_attention' && Boolean(resumeOffer?.available),
    resumedSameThread: Boolean(threadBefore) && threadAfter === threadBefore && resumedActivity.resumedFrom === 1 && resumedActivity.takeover?.by === 'admin',
    resumedWithoutPrompt: resumedRequests === 1,
    handedBack: back.status === 200 && stage.status === 'completed',
    noPendingApprovals: (finalActivity.approvals ?? []).every((a: { status: string }) => a.status !== 'pending'),
    testsPass: tests.code === 0,
    missingTextIs400: echo.missing === 400,
  };
  Object.assign(evidence, {
    workItemId: item.id, stage, base, head, changed, checks, steps, echo, threadBefore, threadAfter,
    commits: git(mirror, 'log', '--format=%h %s', `${base}..${head}`).split('\n'),
    tests: tests.output.slice(-3000), approvals: finalActivity.approvals,
    autoAnswered, outcomes: { denied: outcomes('pc07-denied'), allowed: outcomes('pc07-allowed'), slept: outcomes('PC07-SLEPT') },
    takeoverEvents: history.filter(e => e.type === 'stage_task.takeover' || e.type === 'stage_task.approval' || e.type === 'stage_task.input').map(e => ({ type: e.type, payload: e.payload })),
    logs: [stageLogPath(dataDir, stageId, 1), stageLogPath(dataDir, stageId, 2)], usage: ledger.overview(),
  });
  passed = Object.values(checks).every(Boolean);
  writeFileSync(join(dataDir, 'result.json'), JSON.stringify(evidence, null, 2));
  console.log(JSON.stringify({ result: passed ? 'PASS' : 'FAIL', checks, changed, echo, evidence: join(dataDir, 'result.json') }));
} finally {
  for (const run of scheduler?.running ?? []) scheduler?.pauseStage(run.stageId, '隔离验收结束');
  await scheduler?.stop();
  writeFileSync(join(dataDir, 'summary.json'), JSON.stringify({ passed, ...evidence, steps, workItems: store.listWorkItems().map(w => ({ ...w, stages: store.listStageTasks(w.id) })) }, null, 2));
  apiServer?.closeAllConnections(); apiServer?.close();
  proxy.closeAllConnections(); proxy.close(); egress.closeAllConnections(); egress.close();
  await docker.remove(worker.gatewayName);
  await docker.exec(['network', 'rm', worker.internalNetwork]);
  db.close();
  console.log(`验收记录：${dataDir}`);
  if (!passed) process.exitCode = 1;
}
