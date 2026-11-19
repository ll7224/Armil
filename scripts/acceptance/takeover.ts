/**
 * PC-07 直接接管的真实验收（需显式 --live，会调用真实模型并产生费用）：
 * 隔离的数据库、内部网络与网关，真实 Claude Code Worker（运行中输入打开）在 sandbox 仓库的镜像 worktree 里执行研发阶段，
 * 人的每一步都经真实的 HTTP 接口（与偃师调用的相同）。
 *
 * 1. 发布开发任务「新增 GET /echo」；Agent 开始调用工具后补充一条要求（第一片：运行中输入）；
 * 2. 接管（第二片）：一轮结束后输入不关闭；总管的追加要求被拒绝；等过静默超时也不被判卡死；
 * 3. 工具审批（第三片）：白名单不含 touch，让它跑两条 touch 命令，一条拒绝、一条允许，核对拒绝说明送到了 Agent、允许的命令执行了；
 * 4. 打断这一步：让它在前台跑一条等 45 秒的 node 命令，执行中打断，核对这一轮被打断、命令没跑完，再让它收尾；
 * 5. 交还：研发阶段正常完成，权限模式依次 default → dontAsk，没有遗留的审批；
 * 6. 用真实结果核对代码：断网容器里 npm test 通过，/echo?text=hi 返回带补充前缀的 "echo: hi"，缺 text 返回 400。
 * 只跑到研发阶段为止：项目去掉代码仓库与发布配置，交付阶段换成停在待人处理的执行器，不会推送、开 PR、合并或发布。
 * 镜像里还没有 agent-os-relay 时，把仓库里的那份临时挂进容器（不重建、不改动共用的 Worker 镜像）。
 *
 * 用法：node --import tsx scripts/acceptance/takeover.ts --live --project sandbox-a [--silent 60]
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
import { parseFlags, sleep } from './shared.js';

const { flags } = parseFlags(process.argv.slice(2));
if (!flags.has('live') || !flags.has('project')) throw new Error('用法：node --import tsx scripts/acceptance/takeover.ts --live --project sandbox-a');
/** 静默超时：接管期间会空等比它更久，证明等人说话不算卡死 */
const silentSeconds = Number(flags.get('silent') ?? 60);
const config = await loadTaskCenterConfig(process.env.TASK_CENTER_CONFIG ?? 'config/task-center.json');
const modelEnv = modelEnvironment(config);
const original = config.projects.find(p => p.id === flags.get('project'));
if (!original || !original.id.startsWith('sandbox-')) throw new Error('仅接受已配置的 sandbox-* 验收项目');
const connection = config.connections.find(c => c.provider === 'anthropic' && c.enabled !== false && modelEnv[c.apiKeyEnv]
  && c.enabledModels?.some(m => m.includes('sonnet')));
if (!connection) throw new Error('未找到已配置、已启用的 Anthropic Sonnet 连接');
const model = connection.enabledModels!.find(m => m.includes('sonnet'))!;
const runId = `pc07-${Date.now()}`;
const dataDir = resolve('data/acceptance', runId);
mkdirSync(dataDir, { recursive: true });
// 白名单不含 touch：接管后让它跑的 touch 命令必然交来审批；研发需要的读写、测试与 git 照常放行
const allowedTools = ['Read', 'Edit', 'Write', 'Glob', 'Grep', 'Bash(npm test:*)', 'Bash(node:*)', 'Bash(git:*)', 'Bash(ls:*)', 'Bash(cat:*)', 'Bash(sleep:*)'];
const worker = { ...config.worker, gatewayName: `${runId}-gateway`, internalNetwork: `${runId}-internal`, liveInput: true, claudeAllowedTools: allowedTools };
const project = { ...original, repository: undefined, release: undefined, issues: undefined, models: {}, maxConcurrency: 1,
  limits: { silentTimeoutMs: silentSeconds * 1000, maxDurationMs: 20 * 60_000 } };
const agents = new AgentRegistry([
  { provider: connection.provider, model, connectionId: connection.id, skills: [], maxConcurrency: 1, projects: [project.id],
    id: 'pc07-coder', role: '研发', engine: 'claude-code', capabilities: ['develop'],
    prompt: '本次是验收任务：只修改 src 与 test 目录下完成目标所需的文件，完成后提交。不要推送、不要联网安装依赖。' },
], [project], [connection], modelEnv);

const docker = new DockerCli();
const problem = await docker.unavailableReason(worker.image);
if (problem) throw new Error(problem);
/** 镜像里没有转发进程时临时挂进去：复制一份，不把仓库文件以可写方式交给容器 */
const relayInImage = (() => { try { execFileSync('docker', ['run', '--rm', '--entrypoint', 'sh', worker.image, '-c', 'test -x /usr/local/bin/agent-os-relay']); return true; } catch { return false; } })();
const relayCopy = join(dataDir, 'agent-os-relay');
if (!relayInImage) { copyFileSync('docker/worker/agent-os-relay', relayCopy); execFileSync('chmod', ['755', relayCopy]); }
class AcceptanceDocker extends DockerCli {
  override runDetached(spec: RunSpec): Promise<string> {
    return super.runDetached(relayInImage ? spec : { ...spec, mounts: [...spec.mounts, { host: relayCopy, container: '/usr/local/bin/agent-os-relay' }] });
  }
}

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

/** 打断用的长命令：白名单内（node），45 秒后才输出标记 */
const LONG_COMMAND = `node -e "setTimeout(() => console.log('PC07-SLEPT'), 45000)"`;
const SUPPLEMENT = '补充要求：/echo 返回的文字前面加上前缀「echo: 」（例如 /echo?text=hi 返回 echo: hi），测试一并改好。';
let passed = false;
const evidence: Record<string, unknown> = { runId, model, project: project.id, silentSeconds, relayInImage, allowedTools };
const steps: Array<{ at: string; step: string; detail?: unknown }> = [];
const note = (step: string, detail?: unknown) => { steps.push({ at: new Date().toISOString(), step, ...(detail === undefined ? {} : { detail }) }); console.log(JSON.stringify({ step, detail })); };
let api: ((path: string, init?: { method?: string; body?: unknown }) => Promise<{ status: number; body: Record<string, any> }>) | undefined;
let apiServer: ReturnType<typeof createTaskCenterServer> | undefined;
try {
  const modelPort = await listen(proxy), egressPort = await listen(egress);
  const reason = await ensureGateway(docker, { worker, modelProxy: { ...config.modelProxy, port: modelPort }, egressProxy: { ...config.egressProxy, port: egressPort } });
  if (reason) throw new Error(reason);
  const modelAccess = { registry, anthropicBaseUrl: `http://127.0.0.1:${modelPort}/anthropic`, openaiBaseUrl: `http://127.0.0.1:${modelPort}/openai/v1` };
  const workspaces = new GitWorkspaces(dataDir, undefined, dockerGitReader(docker, worker.image));
  const cli = new DockerStageExecutor({ dataDir, worker, docker: new AcceptanceDocker(), workspaces });
  // HTTP 接口用真实的本机执行器作为输入通道，与 main.ts 相同
  const token = new AdminTokenStore(db).issue();
  apiServer = createTaskCenterServer({ store, tokens: new AdminTokenStore(db), projects: [project], ledger, readLog: (stage, attempt) => readStageLog(dataDir, stage, attempt), liveInput: cli });
  const apiPort = await listen(apiServer);
  api = async (path: string, init: { method?: string; body?: unknown } = {}) => {
    const res = await fetch(`http://127.0.0.1:${apiPort}/api/v1${path}`, { method: init.method ?? 'GET',
      headers: { authorization: `Bearer ${token}`, ...(init.body ? { 'content-type': 'application/json' } : {}) }, ...(init.body ? { body: JSON.stringify(init.body) } : {}) });
    return { status: res.status, body: await res.json() as Record<string, any> };
  };
  // 交付阶段到此为止：停在待人处理，不发起任何外部操作
  const holdDelivery = { run: async () => ({ output: '', needsAttention: 'PC-07 验收到研发为止，不交付' }), inspectInterrupted: async () => ({ kind: 'restart' as const }) };
  const executor = new ProductFlowExecutor(store, new RoutingExecutor({ direct: new DirectStageExecutor(), cli, core: { deliver: holdDelivery } }));
  scheduler = new TaskScheduler(store, executor, [project], { owner: runId, agents, leaseMs: 30_000, pollIntervalMs: 200, globalConcurrency: 1, maxStageAttempts: 1, modelAccess });
  const item = store.createWorkItem({ projectId: project.id, template: 'development', title: '新增 GET /echo',
    goal: '新增 GET /echo?text=<文字> 接口：返回 text 参数的原文（text/plain）；缺少 text 参数时返回 400。补充对应测试，跑通 npm test 后提交。' });
  const develop = store.listStageTasks(item.id).find(s => s.stageKey === 'develop')!;
  const stageId = develop.id;
  scheduler.start();
  console.log(JSON.stringify({ runId, dataDir, model, workItemId: item.id, apiPort }));

  const deadline = Date.now() + 25 * 60_000;
  const log = () => { const path = stageLogPath(dataDir, stageId, 1); return existsSync(path) ? readFileSync(path, 'utf8') : ''; };
  /** 日志里的 CLI 事件：逐行解析 JSON（字段顺序随 CLI 版本变化，不能按文本前缀匹配） */
  const events = () => log().split('\n').flatMap(line => { try { const event = JSON.parse(line); return event && typeof event === 'object' ? [event as Record<string, any>] : []; } catch { return []; } });
  const turns = () => events().filter(event => event.type === 'result').length;
  /** 命令里含 marker 的工具调用已发出、还没有结果：前台正在执行，这时打断才落在一轮之中 */
  const commandRunning = (marker: string) => {
    const all = events();
    const ids = all.filter(event => event.type === 'assistant').flatMap(event => (event.message?.content ?? [])
      .filter((block: { type?: string; input?: { command?: unknown } }) => block.type === 'tool_use' && String(block.input?.command ?? '').includes(marker)).map((block: { id: string }) => block.id));
    const done = new Set(all.filter(event => event.type === 'user').flatMap(event => (event.message?.content ?? []).map((block: { tool_use_id?: string }) => block.tool_use_id)));
    return ids.some((id: string) => !done.has(id));
  };
  const call = api;
  const activity = async () => (await call(`/stages/${stageId}/activity`)).body;
  /**
   * 接管期间是 default 模式，模型随时可能调用白名单外的命令并停下来等审批。等待时顺带处理：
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
  async function until<T>(what: string, check: () => Promise<T | undefined | false> | T | undefined | false, ms = 8 * 60_000): Promise<T> {
    const stop = Math.min(deadline, Date.now() + ms);
    for (;;) {
      await service();
      const value = await check();
      if (value) return value;
      const stage = store.getStageTask(stageId)!;
      if (stage.status === 'failed' || stage.status === 'needs_attention') throw new Error(`研发阶段需要处理（等「${what}」时）：${stage.error ?? stage.attentionReason}`);
      if (Date.now() > stop) throw new Error(`验收超时：等不到「${what}」`);
      await sleep(500);
    }
  }
  /** 发一条消息，等它所在的这一轮结束（结论行数增加） */
  async function say(body: string, what: string) {
    const before = turns();
    const sent = await call(`/stages/${stageId}/input`, { method: 'POST', body: { body } });
    if (sent.status !== 202) throw new Error(`发不出消息（${what}）：${sent.body.error}`);
    return { seq: sent.body.seq as number, before, wait: () => until(`${what} 这一轮结束`, () => turns() > before) };
  }

  // 1. 运行中输入：Agent 第一次调用工具后补充要求
  await until('研发阶段开始调用工具', () => events().some(event => event.type === 'assistant' && (event.message?.content ?? []).some((block: { type?: string }) => block.type === 'tool_use')));
  const supplement = await call(`/stages/${stageId}/input`, { method: 'POST', body: { body: SUPPLEMENT } });
  note('补充要求', { status: supplement.status, seq: supplement.body.seq, turnsSoFar: turns() });

  // 2. 接管：要在第一轮结束前
  await sleep(2000);
  const taken = await call(`/stages/${stageId}/takeover?attempt=${store.getStageTask(stageId)!.attempts}`, { method: 'POST' });
  note('接管', { status: taken.status, error: taken.body.error, turnsSoFar: turns() });
  if (taken.status !== 200) throw new Error(`接管失败：${taken.body.error}`);
  const takenWhileRunning = turns() === 0;
  await until('接管后的第一轮结束', () => turns() >= 1);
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

  // 3. 工具审批：一条拒绝、一条允许
  const denyTurn = await say('请原样运行这条命令，用来核对审批流程，不要用别的方式代替：touch /tmp/pc07-denied && echo PC07-DENIED', '要被拒绝的命令');
  const denied = await until('第一个审批请求', async () => ((await activity()).approvals ?? []).find((a: { status: string; detail: string }) => a.status === 'pending' && a.detail.includes('pc07-denied')));
  const deny = await call(`/stages/${stageId}/approvals/${denied.id}?attempt=${store.getStageTask(stageId)!.attempts}`, { method: 'POST', body: { decision: 'deny' } });
  note('拒绝', { status: deny.status, detail: denied.detail });
  // 拒绝后它可能换别的写法再试：带 pc07- 的同样拒绝，其余由 service 按 deny 代答
  await until('要被拒绝的命令这一轮结束', async () => {
    for (const retry of ((await activity()).approvals ?? []).filter((a: { status: string; detail: string }) => a.status === 'pending' && a.detail.includes('pc07-denied')))
      await call(`/stages/${stageId}/approvals/${retry.id}?attempt=${store.getStageTask(stageId)!.attempts}`, { method: 'POST', body: { decision: 'deny' } });
    return turns() > denyTurn.before;
  });
  const allowTurn = await say('好，现在请原样运行这条命令：touch /tmp/pc07-allowed && echo PC07-ALLOWED', '要被允许的命令');
  const allowed = await until('第二个审批请求', async () => ((await activity()).approvals ?? []).find((a: { status: string; detail: string }) => a.status === 'pending' && a.detail.includes('pc07-allowed')));
  const allow = await call(`/stages/${stageId}/approvals/${allowed.id}?attempt=${store.getStageTask(stageId)!.attempts}`, { method: 'POST', body: { decision: 'allow' } });
  note('允许', { status: allow.status, detail: allowed.detail });
  await allowTurn.wait();

  // 4. 打断这一步：Claude Code 会拦下前台的 sleep N && …、改到后台去跑（2026-11-14 真实验收里遇到），
  // 所以用白名单内的 node 等 45 秒，并要求在前台运行；确认它正在执行（已发出、还没有结果）再打断
  autoDecision = 'allow';
  const sleepTurn = await say(`请在前台原样运行这条命令（不要放到后台），等它结束再告诉我：${LONG_COMMAND}`, '长命令');
  await until('长命令开始执行', () => commandRunning('PC07-SLEPT'), 3 * 60_000);
  await sleep(1000);
  await service();
  await sleep(4000);
  const runningWhenInterrupted = commandRunning('PC07-SLEPT') && turns() === sleepTurn.before;
  const interrupt = await call(`/stages/${stageId}/interrupt?attempt=${store.getStageTask(stageId)!.attempts}`, { method: 'POST' });
  note('打断', { status: interrupt.status, seq: interrupt.body.seq, runningWhenInterrupted });
  await sleepTurn.wait();
  autoDecision = 'deny';
  const wrapUp = await say('刚才那条不用跑了。请确认 /echo 的改动都已提交（git status 干净，没有就提交），然后用一句话总结。', '收尾');
  await wrapUp.wait();

  // 5. 交还
  const back = await call(`/stages/${stageId}/handback?attempt=${store.getStageTask(stageId)!.attempts}`, { method: 'POST' });
  note('交还', { status: back.status, error: back.body.error, snapshot: back.body.snapshot });
  if (back.status !== 200) throw new Error(`交还失败：${back.body.error}`);
  await until('研发阶段完成', () => store.getStageTask(stageId)!.status === 'completed', 5 * 60_000).catch(error => note('交还后', { error: (error as Error).message }));
  await scheduler.stop();

  // 6. 核对
  const stage = store.getStageTask(stageId)!;
  const finalLog = log();
  const finalActivity = await activity();
  // 按工具调用 id 把命令和它的结果对上：只认这次验收专门发出的那几条命令
  const calls = events().filter(event => event.type === 'assistant').flatMap(event => (event.message?.content ?? [])
    .filter((block: { type?: string }) => block.type === 'tool_use').map((block: { id: string; input?: { command?: unknown } }) => ({ id: block.id, command: String(block.input?.command ?? '') })));
  const results = new Map(events().filter(event => event.type === 'user').flatMap(event => (event.message?.content ?? [])
    .filter((block: { type?: string }) => block.type === 'tool_result')
    .map((block: { tool_use_id: string; content?: unknown; is_error?: boolean }) => [block.tool_use_id, { text: typeof block.content === 'string' ? block.content : JSON.stringify(block.content), error: block.is_error === true }] as const)));
  /** 命令里含 marker 的调用及其结果（可能重试了几次，逐个给出） */
  const outcomes = (marker: string) => calls.filter(call => call.command.includes(marker)).map(call => ({ ...call, result: results.get(call.id) }));
  const modes = events().filter(event => event.type === 'control_response' && String(event.response?.request_id ?? '').startsWith('mode-')).map(event => String(event.response?.response?.mode));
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
  const checks = {
    supplementDelivered: supplement.status === 202 && Boolean(afterFirstTurn.input?.sent?.find((s: { seq: number; delivered: boolean }) => s.seq === supplement.body.seq)?.delivered),
    supplementHonored: echo.hi?.trim() === 'echo: hi',
    takenWhileRunning,
    inputKeptOpenAfterTurn: Boolean(afterFirstTurn.input?.available) && afterFirstTurn.takeover?.by === 'admin',
    coordinatorRefused: /直接接管，总管只旁观/.test(correctionRefused),
    notSilentWhileHeld: afterIdle.status === 'claimed',
    deniedReachedAgent: deny.status === 202 && outcomes('pc07-denied').some(o => o.result?.error && o.result.text.includes('接管的人拒绝了这一步'))
      && !outcomes('pc07-denied').some(o => o.result && !o.result.error),
    allowedRan: allow.status === 202 && outcomes('pc07-allowed').some(o => o.result && !o.result.error && o.result.text.includes('PC07-ALLOWED')),
    interrupted: interrupt.status === 202 && parseActivity('claude-code', finalLog).some(s => s.kind === 'interrupted')
      && runningWhenInterrupted && !outcomes('PC07-SLEPT').some(o => o.result && !o.result.error && /^PC07-SLEPT$/m.test(o.result.text)),
    handedBack: back.status === 200 && stage.status === 'completed',
    modesRestored: modes.join(',') === 'default,dontAsk',
    noPendingApprovals: (finalActivity.approvals ?? []).every((a: { status: string }) => a.status !== 'pending'),
    testsPass: tests.code === 0,
    missingTextIs400: echo.missing === 400,
  };
  Object.assign(evidence, {
    workItemId: item.id, stage, base, head, changed, checks, steps, modes, echo,
    commits: git(mirror, 'log', '--format=%h %s', `${base}..${head}`).split('\n'),
    tests: tests.output.slice(-3000), approvals: finalActivity.approvals,
    autoAnswered, outcomes: { denied: outcomes('pc07-denied'), allowed: outcomes('pc07-allowed'), slept: outcomes('PC07-SLEPT') },
    takeoverEvents: history.filter(e => e.type === 'stage_task.takeover' || e.type === 'stage_task.approval' || e.type === 'stage_task.input').map(e => ({ type: e.type, payload: e.payload })),
    log: stageLogPath(dataDir, stageId, 1), usage: ledger.overview(),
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
