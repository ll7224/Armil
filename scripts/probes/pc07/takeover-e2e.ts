// PC-07（#148）接管的端到端核实：真实的 DockerStageExecutor + 仓库里的 agent-os-relay + Worker 镜像里的 Claude Code，
// 断网、容器内假模型（fake-model.js）。不调用真实模型、不需要重建镜像（转发进程临时挂进去）。依次核对：
// 无人接管时白名单外的命令直接被拒绝（不来问）；接管后每一轮结束不关闭输入；白名单外的命令交给人审批，允许 / 拒绝生效；
// 打断这一步；交还后切回 dontAsk、正常结束；新容器里 --resume 接着这次会话（第五片）。CLI 升级后与 run.sh 一起重跑。
// 用法（仓库根目录）：npx tsx scripts/probes/pc07/takeover-e2e.ts [镜像]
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
const root = mkdtempSync(join(tmpdir(), 'pc07-takeover-'));
// 假模型与转发进程复制出来再挂进容器，不把仓库文件以可写方式交给容器
const probe = join(root, 'probe');
mkdirSync(probe);
copyFileSync(join(here, 'fake-model.js'), join(probe, 'fake-model.js'));
copyFileSync(join(here, '..', '..', '..', 'docker', 'worker', 'agent-os-relay'), join(probe, 'agent-os-relay'));
execFileSync('chmod', ['755', join(probe, 'agent-os-relay')]);

/** 真实 Docker，只改三处：断网、容器内起假模型、挂上转发进程 */
class ProbeDocker extends DockerCli {
  override runDetached(spec: RunSpec): Promise<string> {
    return super.runDetached({ ...spec, network: 'none',
      mounts: [...spec.mounts, { host: probe, container: '/probe' }, { host: join(probe, 'agent-os-relay'), container: '/usr/local/bin/agent-os-relay' }],
      // 假模型把每个请求记到挂载的探针目录，按容器分文件，宿主机上核对续接后的请求
      env: { ...spec.env, ANTHROPIC_BASE_URL: 'http://127.0.0.1:9001', LOG: `/probe/requests-${spec.name}.jsonl`, TOOL_CMD: 'sleep 5' },
      command: [...spec.command.slice(0, 3), 'sh', '-c', 'node /probe/fake-model.js >/dev/null 2>&1 & sleep 1; exec "$@"', 'sh', ...spec.command.slice(3)] });
  }
}

const repo = join(root, 'repo');
execFileSync('git', ['init', '-q', '-b', 'main', repo]);
writeFileSync(join(repo, 'README.md'), '# demo\n');
execFileSync('git', ['-C', repo, 'add', '.']);
execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'init']);

const dataDir = join(root, 'data');
// 白名单只放 Read 与 sleep：写文件在白名单外
const worker = { image, internalNetwork: 'none', gatewayName: 'gw', claudeAllowedTools: ['Read', 'Bash(sleep:*)'], codexSandbox: 'workspace-write', liveInput: true } as unknown as TaskCenterConfig['worker'];
const executor = new DockerStageExecutor({ dataDir, worker, docker: new ProbeDocker(), workspaces: new GitWorkspaces(dataDir, undefined, dockerGitReader(new DockerCli(), image)) });
const agent = { id: 'coder', role: '程序员', capabilities: ['develop'], engine: 'claude-code', provider: 'anthropic', model: 'claude-test', skills: [], maxConcurrency: 1 } as unknown as StageExecution['agent'];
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
const record = (id: string) => JSON.parse(readFileSync(join(dataDir, 'attempts', id, 'attempt-1.json'), 'utf8')) as { controlDir: string; worktree: string; logPath: string };

function attempt(id: string, goal: string) {
  const stage = { id, workItemId: id, seq: 0, stageKey: 'develop', capability: 'develop', status: 'claimed', attempts: 1, agentId: 'coder', createdAt: '', updatedAt: '' } as StageTask;
  const running = executor.run({ workItem: { id, projectId: 'p', template: 'development', title: id, goal }, stage, agent,
    project: { id: 'p', workspaceDir: repo, baseRef: 'HEAD' }, signal: new AbortController().signal, modelAccess: access } as unknown as StageExecution);
  return { stage, running };
}

console.log(`镜像 ${image}；中间文件在 ${root}`);
console.log(execFileSync('docker', ['run', '--rm', '--entrypoint', 'claude', image, '--version']).toString().trim());

// 1. 无人接管：白名单外的写文件被 dontAsk 直接拒绝，不交来审批
{
  const { stage, running } = await attempt('unattended', 'RUN-TOOL WRITE-A');
  const result = await running;
  check('无人接管：正常结束，没有交来审批请求', !result.needsAttention && (await executor.liveState(stage)).approvals.length === 0);
  check('无人接管：白名单外的写文件没有执行', !existsSync(join(record('unattended').worktree, 'approved-a.txt')));
}

// 2. 接管：先跑白名单内的 sleep，趁这时接管
const { stage, running } = await attempt('takeover', 'RUN-TOOL SLEEP');
await until('输入通道就绪', async () => (await executor.liveState(stage)).available);
await wait(1500);
await executor.takeOver(stage, 'admin');
const { controlDir, worktree, logPath } = record('takeover');
await wait(6000);
check('接管后一轮结束也不关闭输入', (await executor.liveState(stage)).available && !existsSync(join(controlDir, 'inbox', 'close')));

// 3. 允许这一次
await executor.sendInput(stage, 'RUN-TOOL WRITE-A', 'admin');
const first = await until('第一个审批请求', async () => (await executor.liveState(stage)).approvals.find(a => a.status === 'pending'));
check(`接管后白名单外的命令交来审批：${first.tool} · ${first.detail}`, first.detail.includes('approved-a.txt'));
await executor.decide(stage, first.id, true, 'admin');
check('允许后命令执行了', await until('approved-a.txt', () => existsSync(join(worktree, 'approved-a.txt')), 20_000));

// 4. 拒绝
await executor.sendInput(stage, 'RUN-TOOL WRITE-B', 'admin');
const second = await until('第二个审批请求', async () => (await executor.liveState(stage)).approvals.find(a => a.status === 'pending'));
await executor.decide(stage, second.id, false, 'admin');
await wait(3000);
check('拒绝后命令没有执行', !existsSync(join(worktree, 'denied-b.txt')));

// 5. 打断这一步：再跑一次 sleep，中途打断，然后再说一句让它完成一轮
await executor.sendInput(stage, 'RUN-TOOL SLEEP', 'admin');
await wait(2500);
await executor.interrupt(stage, 'admin');
await wait(1500);
await executor.sendInput(stage, '好了，收尾吧', 'admin');
await wait(3000);

// 6. 交还：切回 dontAsk、关闭输入，CLI 正常结束
await executor.handBack(stage);
const result = await running;
const log = readFileSync(logPath, 'utf8');
check('交还后正常结束（不是失败、不是待人处理）', !result.needsAttention);
check('活动里有「你打断了这一步」', parseActivity('claude-code', log).some(step => step.kind === 'interrupted'));
// 按字段读，不按文本：字段顺序随 CLI 版本变化
const modesIn = (text: string) => text.split('\n').flatMap(line => { try { const e = JSON.parse(line); return e.type === 'control_response' && String(e.response?.request_id ?? '').startsWith('mode-') ? [String(e.response?.response?.mode)] : []; } catch { return []; } });
const modes = modesIn(log);
check(`CLI 确认的权限模式依次为 ${modes.join(' → ')}`, modes.join(',') === 'default,dontAsk');

// 7. 接着这次会话（第五片）：新容器、新 worktree，用 --resume 接上第 1 次的会话，一开始就是接管
check('第 1 次执行的会话已保存，可以接着', (await executor.resumeState(stage)).available);
const resumedStage = { ...stage, attempts: 2, resumedFrom: 1, takeover: { by: 'admin', at: new Date().toISOString() } } as StageTask;
const resumedRun = executor.run({ workItem: { id: 'takeover', projectId: 'p', template: 'development', title: 'takeover', goal: 'RUN-TOOL SLEEP' }, stage: resumedStage, agent,
  project: { id: 'p', workspaceDir: repo, baseRef: 'HEAD' }, signal: new AbortController().signal, modelAccess: access } as unknown as StageExecution);
await until('续接的输入通道就绪', async () => (await executor.liveState(resumedStage)).available);
const resumedRecord = JSON.parse(readFileSync(join(dataDir, 'attempts', 'takeover', 'attempt-2.json'), 'utf8')) as { container: string; logPath: string; sessionId: string };
check('续接沿用同一个会话 id', resumedRecord.sessionId === JSON.parse(readFileSync(join(dataDir, 'attempts', 'takeover', 'attempt-1.json'), 'utf8')).sessionId);
await executor.sendInput(resumedStage, 'CONTINUE-CHECK 接着上次的做', 'admin');
const requests = join(probe, `requests-${resumedRecord.container}.jsonl`);
const resumedRequest = await until('续接后的模型请求', () => existsSync(requests) && readFileSync(requests, 'utf8').split('\n').find(line => line.includes('CONTINUE-CHECK')));
check('续接后发给模型的请求带着上一次会话的内容', resumedRequest.includes('好了，收尾吧') && resumedRequest.includes('approved-a.txt'));
await wait(2000);
await executor.handBack(resumedStage);
const resumedResult = await resumedRun;
check('续接的这次交还后正常结束', !resumedResult.needsAttention && modesIn(readFileSync(resumedRecord.logPath, 'utf8')).join(',') === 'default,dontAsk');

console.log(checks.every(([, ok]) => ok) ? '\n全部通过' : '\n有未通过的核对');
process.exitCode = checks.every(([, ok]) => ok) ? 0 : 1;
