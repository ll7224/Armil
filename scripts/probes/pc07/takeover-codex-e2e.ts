// PC-07（#148）Codex 接管的端到端核实：真实的 DockerStageExecutor + 仓库里的 agent-os-relay + Worker 镜像里的 Codex（app-server），
// 断网、容器内假模型（fake-model.js）。不调用真实模型、不需要重建镜像（转发进程与 Codex 的执行策略临时挂进去）。依次核对：
// 无人接管时能提交（执行策略放行 git）、补充的消息并入这一轮、要求越过沙箱的命令不来问也不执行；接管后一轮结束不关闭输入；
// 接管的人开的轮里越过沙箱的命令交给人审批，允许 / 拒绝生效；打断这一步；在一轮执行中交还，等它结束后才关闭输入、正常结束；
// 新容器、新 worktree 里以 thread/resume 接着这次会话（第六片），一开始就是接管，模型请求带着上一次的内容。
// CLI 升级后与 run.sh 一起重跑。用法（仓库根目录）：npx tsx scripts/probes/pc07/takeover-codex-e2e.ts [镜像]
import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseActivity } from '../../../src/task-center/activity.ts';
import { DockerCli, type RunSpec } from '../../../src/task-center/docker.ts';
import { DockerStageExecutor } from '../../../src/task-center/docker-executor.ts';
import { GitWorkspaces } from '../../../src/task-center/git-workspace.ts';
import { dockerGitReader } from '../../../src/task-center/worker-git.ts';
import type { TaskCenterConfig } from '../../../src/task-center/config.ts';
import type { StageExecution } from '../../../src/task-center/executor.ts';
import type { StageTask } from '../../../src/task-center/store.ts';

const here = dirname(fileURLToPath(import.meta.url));
const image = process.argv[2] ?? 'agent-os-worker:latest';
const root = mkdtempSync(join(tmpdir(), 'pc07-codex-'));
// 假模型与转发进程复制出来再挂进容器；escalate 是沙箱外、宿主机看得到的目录，越过沙箱的写入落在这里
const probe = join(root, 'probe');
const escalate = join(root, 'escalate');
mkdirSync(probe);
mkdirSync(escalate);
execFileSync('chmod', ['777', escalate]);
copyFileSync(join(here, 'fake-model.js'), join(probe, 'fake-model.js'));
copyFileSync(join(here, '..', '..', '..', 'docker', 'worker', 'agent-os-relay'), join(probe, 'agent-os-relay'));
execFileSync('chmod', ['755', join(probe, 'agent-os-relay')]);
/** Codex 的执行策略（镜像里在 /etc/codex/rules）：复制仓库里的这份挂进去，镜像没重建时也是新规则 */
const rules = join(probe, 'codex-rules');
mkdirSync(rules);
copyFileSync(join(here, '..', '..', '..', 'docker', 'worker', 'codex', 'rules', 'agent-os.rules'), join(rules, 'agent-os.rules'));

/** 真实 Docker，只改几处：断网、容器内起假模型、挂上转发进程与沙箱外的目录 */
class ProbeDocker extends DockerCli {
  override runDetached(spec: RunSpec): Promise<string> {
    // 模型提供方指向容器内的假模型
    const command = spec.command.map(arg => arg.replace(/base_url="[^"]*"/, 'base_url="http://127.0.0.1:9001/v1"'));
    return super.runDetached({ ...spec, network: 'none',
      mounts: [...spec.mounts, { host: probe, container: '/probe' }, { host: escalate, container: '/escalate' }, { host: join(probe, 'agent-os-relay'), container: '/usr/local/bin/agent-os-relay' },
        { host: rules, container: '/etc/codex/rules' }],
      // 名字里带 commit 的尝试让假模型提交一次，其余跑 sleep
      env: { ...spec.env, LOG: `/probe/requests-${spec.name}.jsonl`, ESCALATE_DIR: '/escalate',
        // 每一段都是放行的 git 子命令才越过沙箱；夹带别的命令（例如先 echo 改文件）整条仍在沙箱里
        TOOL_CMD: spec.name.includes('commit') ? 'git add -A && git commit -q --allow-empty -m probe-commit' : 'sleep 5' },
      command: [...spec.command.slice(0, 3), 'sh', '-c', 'node /probe/fake-model.js >/dev/null 2>&1 & sleep 1; exec "$@"', 'sh', ...command.slice(3)] });
  }
}

const repo = join(root, 'repo');
execFileSync('git', ['init', '-q', '-b', 'main', repo]);
writeFileSync(join(repo, 'README.md'), '# demo\n');
execFileSync('git', ['-C', repo, 'add', '.']);
execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'init']);

const dataDir = join(root, 'data');
const worker = { image, internalNetwork: 'none', gatewayName: 'gw', claudeAllowedTools: ['Read'], codexSandbox: 'workspace-write', liveInput: true } as unknown as TaskCenterConfig['worker'];
const executor = new DockerStageExecutor({ dataDir, worker, docker: new ProbeDocker(), workspaces: new GitWorkspaces(dataDir, undefined, dockerGitReader(new DockerCli(), image)) });
const agent = { id: 'coder', role: '程序员', capabilities: ['develop'], engine: 'codex', provider: 'openai', model: 'gpt-test', skills: [], maxConcurrency: 1 } as unknown as StageExecution['agent'];
const access = { token: ['probe', 'token'].join('-'), anthropicBaseUrl: 'http://127.0.0.1:7421/anthropic', openaiBaseUrl: 'http://127.0.0.1:7421/openai/v1' };

const checks: Array<[string, boolean]> = [];
const check = (name: string, ok: boolean) => { checks.push([name, ok]); console.log(`${ok ? '✅' : '❌'} ${name}`); };
const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
async function until<T>(what: string, fn: () => Promise<T | undefined | false> | T | undefined | false, ms = 30_000): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = await fn();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`等不到：${what}`);
    await wait(200);
  }
}
/** 尝试记录：先于 docker run 落盘，刚开始执行时可能还没写出 */
const record = (id: string) => until('尝试记录', () => { const file = join(dataDir, 'attempts', id, 'attempt-1.json');
  return existsSync(file) && JSON.parse(readFileSync(file, 'utf8')) as { controlDir: string; logPath: string; container: string }; });
/** 日志里某种通知 / 条目出现的次数 */
const count = (log: string, test: (message: { method?: string; params?: { item?: { type?: string; status?: string }; turn?: { status?: string } } }) => boolean) =>
  log.split('\n').filter(line => { try { return test(JSON.parse(line)); } catch { return false; } }).length;
const requestsOf = (container: string) => { const file = join(probe, `requests-${container}.jsonl`); return existsSync(file) ? readFileSync(file, 'utf8') : ''; };

function attempt(id: string, goal: string) {
  const stage = { id, workItemId: id, seq: 0, stageKey: 'develop', capability: 'develop', status: 'claimed', attempts: 1, agentId: 'coder', createdAt: '', updatedAt: '' } as StageTask;
  const running = executor.run({ workItem: { id, projectId: 'p', template: 'development', title: id, goal }, stage, agent,
    project: { id: 'p', workspaceDir: repo, baseRef: 'HEAD' }, signal: new AbortController().signal, modelAccess: access } as unknown as StageExecution);
  return { stage, running };
}
/** 等这次尝试有一轮在跑（控制目录里的 codex.json 记着正在进行的一轮） */
const turnRunning = (controlDir: string) => until('一轮开始', () => { try { return Boolean(JSON.parse(readFileSync(join(controlDir, 'codex.json'), 'utf8')).turnId); } catch { return false; } });
/** 等命令开始执行：这时补充的消息只能并入这一轮、在命令结果之后被模型看到 */
const commandRunning = (logPath: string, n = 1) => until('命令开始', () => existsSync(logPath)
  && count(readFileSync(logPath, 'utf8'), m => m.method === 'item/started' && m.params?.item?.type === 'commandExecution') >= n);

console.log(`镜像 ${image}；中间文件在 ${root}`);
console.log(execFileSync('docker', ['run', '--rm', '--entrypoint', 'codex', image, '--version']).toString().trim());

// 0. 无人接管时能提交：Codex 沙箱把 .git 设成只读，执行策略只放行 git add / commit 等
{
  const { running } = await attempt('unattended-commit', 'RUN-TOOL COMMIT');
  const result = await running;
  check('无人接管：git add && git commit 提交成功（执行策略放行）', /probe-commit/.test(result.output));
}

// 1. 无人接管：执行中补充的消息并入这一轮；要求越过沙箱的写入不来问（never），也没有写出
{
  const { stage, running } = await attempt('unattended', 'RUN-TOOL SLEEP');
  const { container, logPath } = await record('unattended');
  await commandRunning(logPath);
  await executor.sendInput(stage, 'STEER-2 顺便说一声', 'admin');
  const result = await running;
  const steered = requestsOf(container).split('\n').filter(line => line.includes('STEER-2'));
  check('无人接管：补充的消息并入这一轮（在命令结果之后），正常结束', !result.needsAttention && steered.some(line => line.includes('function_call_output'))
    && count(readFileSync(logPath, 'utf8'), m => m.method === 'turn/completed') === 1);
  const escalated = attempt('unattended-escalate', 'RUN-TOOL WRITE-A');
  await escalated.running.catch(() => undefined);
  check('无人接管：越过沙箱的写入不交来审批、没有写出', (await executor.liveState(escalated.stage)).approvals.length === 0 && !existsSync(join(escalate, 'approved-a.txt')));
}

// 2. 接管：先跑一轮 sleep，趁这时接管
const { stage, running } = await attempt('takeover', 'RUN-TOOL SLEEP');
const { controlDir, logPath } = await record('takeover');
await commandRunning(logPath);
await executor.takeOver(stage, 'admin');
await until('第一轮结束', () => count(readFileSync(logPath, 'utf8'), m => m.method === 'turn/completed') >= 1);
await wait(500);
check('接管后一轮结束也不关闭输入', (await executor.liveState(stage)).available && !existsSync(join(controlDir, 'inbox', 'close')));

// 3. 接管的人开的轮：越过沙箱要问人。允许这一次
await executor.sendInput(stage, 'RUN-TOOL WRITE-A', 'admin');
const first = await until('第一个审批请求', async () => (await executor.liveState(stage)).approvals.find(a => a.status === 'pending'));
check(`越过沙箱的命令交来审批：${first.tool} · ${first.detail}`, first.detail.includes('approved-a.txt'));
await executor.decide(stage, first.id, true, 'admin');
check('允许后命令执行了', await until('approved-a.txt', () => existsSync(join(escalate, 'approved-a.txt')), 20_000));

// 4. 拒绝
await until('上一轮结束', () => count(readFileSync(logPath, 'utf8'), m => m.method === 'turn/completed') >= 2);
await executor.sendInput(stage, 'RUN-TOOL WRITE-B', 'admin');
const second = await until('第二个审批请求', async () => (await executor.liveState(stage)).approvals.find(a => a.status === 'pending'));
await executor.decide(stage, second.id, false, 'admin');
await until('被拒绝的命令记为 declined', () => count(readFileSync(logPath, 'utf8'), m => m.method === 'item/completed' && m.params?.item?.type === 'commandExecution' && m.params.item.status === 'declined') >= 1);
check('拒绝后命令没有执行', !existsSync(join(escalate, 'denied-b.txt')));

// 5. 打断这一步
await until('上一轮结束', () => count(readFileSync(logPath, 'utf8'), m => m.method === 'turn/completed') >= 3);
const commandsBefore = count(readFileSync(logPath, 'utf8'), m => m.method === 'item/started' && m.params?.item?.type === 'commandExecution');
await executor.sendInput(stage, 'RUN-TOOL SLEEP', 'admin');
await commandRunning(logPath, commandsBefore + 1);
await executor.interrupt(stage, 'admin');
await until('被打断的一轮结束', () => count(readFileSync(logPath, 'utf8'), m => m.method === 'turn/completed' && m.params?.turn?.status === 'interrupted') >= 1);
check('打断后进程还在、输入还开着', (await executor.liveState(stage)).available);

// 6. 再开一轮，在它跑的时候交还：等这一轮结束才关闭输入，正常结束
await executor.sendInput(stage, 'RUN-TOOL SLEEP 收尾', 'admin');
await turnRunning(controlDir);
await executor.handBack(stage);
check('交还时一轮还在跑：先不关闭输入', !existsSync(join(controlDir, 'inbox', 'close')));
const result = await running;
const log = readFileSync(logPath, 'utf8');
check('交还后这一轮做完才结束（不是失败、不是待人处理）', !result.needsAttention && count(log, m => m.method === 'turn/completed' && m.params?.turn?.status === 'completed') === 4);
check('活动里有「你打断了这一步」', parseActivity('codex', log).some(step => step.kind === 'interrupted'));

// 7. 接着这次会话：新容器、新 worktree，以 thread/resume 接上第 1 次的线程，一开始就是接管
check('第 1 次执行的会话已保存，可以接着', (await executor.resumeState(stage)).available);
const resumedStage = { ...stage, attempts: 2, resumedFrom: 1, takeover: { by: 'admin', at: new Date().toISOString() } } as StageTask;
const resumedRun = executor.run({ workItem: { id: 'takeover', projectId: 'p', template: 'development', title: 'takeover', goal: 'RUN-TOOL SLEEP' }, stage: resumedStage, agent,
  project: { id: 'p', workspaceDir: repo, baseRef: 'HEAD' }, signal: new AbortController().signal, modelAccess: access } as unknown as StageExecution);
const resumedFile = join(dataDir, 'attempts', 'takeover', 'attempt-2.json');
const resumedRecord = await until('续接的尝试记录', () => existsSync(resumedFile) && JSON.parse(readFileSync(resumedFile, 'utf8')) as { controlDir: string; logPath: string; container: string });
const threadOf = (dir: string) => { try { return JSON.parse(readFileSync(join(dir, 'codex.json'), 'utf8')).threadId as string | undefined; } catch { return undefined; } };
await until('续接的线程接上', () => threadOf(resumedRecord.controlDir));
check('续接沿用同一个线程', threadOf(resumedRecord.controlDir) === threadOf(controlDir));
await executor.sendInput(resumedStage, 'CONTINUE-CHECK 接着上次的做', 'admin');
const resumedRequest = await until('续接后的模型请求', () => requestsOf(resumedRecord.container).split('\n').find(line => line.includes('CONTINUE-CHECK')));
check('续接后发给模型的请求带着上一次会话的内容', resumedRequest.includes('RUN-TOOL SLEEP 收尾') && resumedRequest.includes('approved-a.txt'));
await until('续接的这一轮结束', () => existsSync(resumedRecord.logPath) && count(readFileSync(resumedRecord.logPath, 'utf8'), m => m.method === 'turn/completed') >= 1);
await executor.handBack(resumedStage);
const resumedResult = await resumedRun;
check('续接的这次交还后正常结束', !resumedResult.needsAttention);

console.log(checks.every(([, ok]) => ok) ? '\n全部通过' : '\n有未通过的核对');
process.exitCode = checks.every(([, ok]) => ok) ? 0 : 1;
