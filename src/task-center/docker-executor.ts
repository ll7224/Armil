/**
 * Docker 阶段执行器 (Docker Stage Executor)
 *
 * 每次执行尝试：
 * 1. 从核心镜像导出本次尝试的独立仓库；
 * 2. 以 `agent-os.attempt=<阶段id>-a<尝试次数>` 等标签后台启动容器，只挂载本次工作区与会话所需目录，
 *    环境变量里只有代理地址与临时令牌；
 * 3. 跟随容器日志：原样写入日志文件、解析 CLI 事件、每行都上报活动（用于续租与静默超时）；
 * 4. 容器退出后按退出码与 worktree 新提交得出结果，并删除容器（日志已落盘）。
 *
 * 核心停机时只断开日志跟随、不停容器；重启后按尝试记录找回容器：仍在运行则接回，已退出则回填结果。
 */
import { randomUUID } from 'node:crypto';
import { createWriteStream, existsSync, mkdirSync, realpathSync } from 'node:fs';
import { AttemptInbox, approvalDetail, checkAnswers, questionsOf, type ApprovalAnswers, CLAUDE_HOME_MOUNT, claudeApprovalLine, claudeApprovalRequest, claudeInterruptLine, claudeModeLine, claudeSessionExists, claudeUserLine, CONTROL_MOUNT, TurnTracker, type ApprovalResponder, type ApprovalView } from './live-input.js';
import { CODEX_HOME_MOUNT, codexApprovalLine, codexBusy, CodexDriver, codexEndedRequests, codexHandshake, codexInterrupt, codexSendText, codexServerRequest, codexSessionExists, codexTurnSignal, readCodexState, saveCodexPrompt } from './codex-live.js';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { gunzipSync } from 'node:zlib';
import { ClaudeAdapter } from '../cli/claude-adapter.js';
import { CodexAdapter } from '../cli/codex-adapter.js';
import { GeminiEventParser } from '../cli/gemini-parser.js';
import type { CliEvent } from '../cli/types.js';
import type { AgentConfig, AgentEngine, ModelRoute, TaskCenterConfig } from './config.js';
import { DockerCli } from './docker.js';
import { dockerGitReader } from './worker-git.js';
import {
  claudeCodeModelEnv,
  geminiModelEnv,
  isShutdown,
  isVerifyingStage,
  stagePrompt,
  type InterruptedAttempt,
  type StageExecution,
  type StageExecutor,
  type StageResult,
} from './executor.js';
import { GitWorkspaces, type AttemptWorkspace, type WorktreeCommit } from './git-workspace.js';
import type { StageTask, TakeoverSnapshot } from './store.js';
import { CODEX_COMMIT_NOTE, READ_ONLY_WORKER_PROMPT_SUFFIX, VERIFY_WORKER_PROMPT_SUFFIX, WORKER_PROMPT_SUFFIX, workerCommand, workerEnv } from './worker-command.js';

/** 审批被拒绝时交给 Agent 的说明（PC-07 第三片）：接管的人拒绝、交还时还在等、没人接管 */
const PERSON_DENIED = '接管的人拒绝了这一步。请换个做法，或停下来说明你需要什么。';
const HANDED_BACK_DENIED = '已交还总管，按工具白名单处理：不在白名单内的工具不执行。';
const UNATTENDED_DENIED = '没有人接管，按工具白名单处理：不在白名单内的工具不执行。';
/** 升级前启动的尝试（挂载共享 Git 镜像，或接管通道未隔离）：不接回、不回填，交给人处理 */
const LEGACY_ATTEMPT = '旧版尝试挂载了共享 Git 镜像，请停止旧容器并按 docs/deployment.md 迁移后重试';
/** Codex 交来的、Worker 用不到的服务端请求（向用户提问、MCP 询问等）：直接以错误回答，不让这一轮卡住等 */
const UNSUPPORTED_REQUEST = 'Agent OS 的 Worker 不支持这类请求';

/** 升级前的尝试记录：没有 Git 隔离，或打开了运行中输入却不是隔离的输入转发器 */
function isLegacy(record: AttemptRecord): boolean {
  return !record.gitIsolation || Boolean(record.controlDir && !record.privateRelay);
}

/** 运行中输入支持的引擎（PC-07）：Claude Code 的 stream-json、Codex 的 app-server */
function liveEngine(engine: AgentEngine): boolean {
  return engine === 'claude-code' || engine === 'codex';
}

/** 按引擎回答审批 */
function responderFor(engine: AgentEngine): ApprovalResponder {
  return engine === 'codex' ? codexApprovalLine : claudeApprovalLine;
}

/**
 * Codex Worker 的 seccomp 规则：Docker 默认规则加一条放行，供 Codex 内置的 bwrap 在容器里建 user namespace 沙箱。
 * 默认规则不允许无 CAP_SYS_ADMIN 的进程建命名空间，Codex 执行任何工具命令都会失败。
 * 由 docker 客户端在宿主机读取，src 与 dist 下的相对位置相同。
 */
export const CODEX_SECCOMP_PROFILE = fileURLToPath(new URL('../../docker/worker/seccomp-codex.json', import.meta.url));

/**
 * Codex Worker 的 AppArmor 规则名（#170）：启用 AppArmor 的 Linux 上容器默认套 docker-default，
 * 它的 `deny mount,` 让 bwrap 搭不起沙箱。规则文件在仓库 docker/worker/apparmor-codex，由管理员装进宿主机。
 */
export const CODEX_APPARMOR_PROFILE = 'agent-os-codex';
export const CODEX_APPARMOR_FILE = fileURLToPath(new URL('../../docker/worker/apparmor-codex', import.meta.url));

/**
 * Codex 容器的 --security-opt：总带 seccomp 规则；宿主机 Docker 启用了 AppArmor 时再换成专用 AppArmor 规则。
 * 本机执行器与远端守护进程共用，各按自己宿主机的 Docker 判断。
 */
export async function codexSecurityOpts(docker: Pick<DockerCli, 'appArmorEnabled'>): Promise<string[]> {
  return [`seccomp=${CODEX_SECCOMP_PROFILE}`, ...(await docker.appArmorEnabled?.() ? [`apparmor=${CODEX_APPARMOR_PROFILE}`] : [])];
}

/** 一次尝试的落盘记录：重启后靠它找回容器与 worktree */
export interface AttemptRecord {
  verifying?: boolean;
  privateRelay?: true;
  gitIsolation?: 1; // 缺省为曾挂载核心镜像的旧版记录
  container: string;
  engine: AgentEngine;
  worktree: string;
  mirror: string;
  branch: string;
  baseCommit: string;
  recoveryPaths?: string[];
  logPath: string;
  startedAt: string;
  /** 该尝试的模型代理令牌；接回运行中的容器时重新登记，文件权限仅限当前用户 */
  accessToken: string;
  /** 不含 Key；接回时沿用该尝试启动时的连接，旧记录缺省为项目上游 */
  connection?: ModelRoute;
  /** 运行中输入的控制目录（PC-07）；没有表示这次尝试不支持运行中输入 */
  controlDir?: string;
  /** Claude Code 的会话 id 与按工作项保存的会话目录（PC-07 第五片）；续接时沿用被续接那次的 id */
  sessionId?: string;
  claudeHome?: string;
  /** Codex 按工作项保存的会话目录；线程 id 由 app-server 给出，记在控制目录的 codex.json */
  codexHome?: string;
}

export interface DockerExecutorOptions {
  dataDir: string;
  worker: TaskCenterConfig['worker'];
  docker?: DockerCli;
  workspaces?: GitWorkspaces;
  /** 构造容器内命令；测试中替换成不调用模型的脚本 */
  commandFor?: typeof workerCommand;
}

/** 尝试标识：同时用作容器标签值与容器名后缀 */
export function attemptKey(stage: Pick<StageTask, 'id' | 'attempts'>): string {
  return `${stage.id}-a${stage.attempts}`;
}

/** 某阶段某次尝试的日志文件路径 */
export function stageLogPath(dataDir: string, stageId: string, attempt: number): string {
  return join(dataDir, 'logs', stageId, `attempt-${attempt}.log`);
}

/** 读取阶段日志（含已压缩的 .log.gz）；未指定尝试时取最近一次有日志的尝试 */
export async function readStageLog(dataDir: string, stage: Pick<StageTask, 'id' | 'attempts'>, attempt?: number): Promise<{ attempt: number; text: string } | undefined> {
  const candidates = attempt ? [attempt] : Array.from({ length: stage.attempts }, (_, i) => stage.attempts - i);
  for (const n of candidates) {
    const path = stageLogPath(dataDir, stage.id, n);
    if (existsSync(path)) return { attempt: n, text: await readFile(path, 'utf8') };
    if (existsSync(`${path}.gz`)) return { attempt: n, text: gunzipSync(await readFile(`${path}.gz`)).toString('utf8') };
  }
  return undefined;
}

/** 按引擎选择事件解析器：与宿主机路径共用同一套解析，保证事件语义一致 */
export function parserFor(engine: AgentEngine): (line: string) => CliEvent[] {
  if (engine === 'codex') {
    const adapter = new CodexAdapter();
    return line => adapter.parseEvents(line);
  }
  if (engine === 'gemini-cli') {
    // Gemini 的回复是增量片段，解析器需要累积文本，因此每次跟随日志都新建一个
    const parser = new GeminiEventParser();
    return line => parser.parseEvents(line);
  }
  const adapter = new ClaudeAdapter();
  return line => adapter.parseEvents(line);
}

/**
 * 开发模板的测试阶段必须检验已推送、已过 CI 的那个提交；分支上若多出别的提交，说明检验对象对不上，交给人判断。
 * @returns 对不上时给出待人处理的原因
 */
export function pinnedCommitMismatch(execution: Pick<StageExecution, 'workItem' | 'stage'>, workspace: Pick<AttemptWorkspace, 'baseCommit' | 'recoveryPaths'>): string | undefined {
  const { workItem, stage } = execution;
  const pinned = workItem.template === 'development' && stage.capability === 'test' ? workItem.pullRequest?.headSha : undefined;
  if (!pinned || workspace.baseCommit === pinned) return undefined;
  return `测试要检验的提交 ${pinned.slice(0, 8)} 与工作项分支当前提交 ${workspace.baseCommit.slice(0, 8)} 不一致${recoveryNote(workspace.recoveryPaths)}`;
}

/** 旧尝试未提交文件的保留位置说明；没有时为空串 */
export function recoveryNote(recoveryPaths: string[] | undefined): string {
  return recoveryPaths?.length ? `；旧尝试工作区保留于 ${recoveryPaths.join('、')}` : '';
}

/**
 * Worker 容器的环境变量与命令：环境里只有代理地址、临时令牌与固定模型的变量，经名为 gatewayName 的网关访问核心代理。
 * 本机与远端机器（D24）用同一份，保证两边的执行边界一致。
 */
export function workerLaunch(execution: StageExecution, worker: TaskCenterConfig['worker'], gatewayName: string, commandFor: typeof workerCommand = workerCommand, live = false,
  session?: { id: string; resume: boolean }): { env: Record<string, string>; command: string[]; prompt: string } {
  const { workItem, stage, agent, modelAccess } = execution;
  if (!modelAccess) throw new Error('Worker 需要经模型代理访问模型，但调度器未配置模型代理');
  if (agent.engine === 'gemini-cli' && !modelAccess.googleBaseUrl) throw new Error('Gemini CLI 需要经模型代理的 Gemini 入口访问模型，但调度器未配置该入口');
  const env = { ...workerEnv(modelAccess, gatewayName), ...claudeCodeModelEnv(agent), ...geminiModelEnv(agent) };
  // 产品阶段只读：不提交改动，方案与澄清由核心从输出中解析；开发任务的测试阶段只检验、不修改
  const suffix = stage.stageKey === 'product' ? READ_ONLY_WORKER_PROMPT_SUFFIX
    : isVerifyingStage(stage, workItem) ? VERIFY_WORKER_PROMPT_SUFFIX : WORKER_PROMPT_SUFFIX;
  // 要提交的阶段里，Codex 另有一条提交约定（见 CODEX_COMMIT_NOTE）
  const commitNote = agent.engine === 'codex' && suffix === WORKER_PROMPT_SUFFIX ? `\n${CODEX_COMMIT_NOTE}` : '';
  const prompt = stagePrompt(workItem, stage, agent, execution.approvals, execution.briefing) + suffix + commitNote;
  return { env, command: commandFor(agent, prompt, worker, env.OPENAI_BASE_URL, live, session), prompt };
}

/** 成功结束的尝试的输出：CLI 总结 + 本次尝试的提交列表（以及是否有未提交的改动） */
export function attemptOutput(input: { answer: string; branch: string; commits: WorktreeCommit[]; dirty: boolean; recoveryPaths?: string[] }): string {
  return [
    input.answer || '（CLI 没有返回总结）',
    '',
    input.commits.length > 0
      ? `分支 ${input.branch} 新增提交：\n${input.commits.map(commit => `- ${commit.sha.slice(0, 8)} ${commit.subject}`).join('\n')}`
      : `分支 ${input.branch} 本次没有新提交`,
    ...(input.dirty ? ['注意：worktree 中还有未提交的改动'] : []),
    ...(input.recoveryPaths?.length ? [`旧尝试工作区保留于：${input.recoveryPaths.join('、')}`] : []),
  ].join('\n');
}

/** 容器日志的一行：stdout 原样，stderr 带前缀，与本机日志文件格式一致 */
export function logLine(stream: 'stdout' | 'stderr', text: string): string {
  return stream === 'stderr' ? `[stderr] ${text}` : text;
}

/**
 * 按引擎解析容器日志：stdout 行交给 CLI 事件解析，返回最后一次 result 的总结与 CLI 报告的错误。
 * 本机跟随日志与远端上传的日志共用。
 * @param turns 运行中输入的 Claude Code / Codex 是多轮会话（PC-07）：每一轮结束时回调；被人打断的那一轮不算错误，
 *   之后成功的一轮清掉之前的错误，interrupted() 说明最后一轮是否被打断
 */
export function logParser(engine: AgentEngine, onEvent?: (event: CliEvent) => void, turns?: { onTurnEnd?: (turn: { ok: boolean; interrupted: boolean }) => void }): {
  line(stream: 'stdout' | 'stderr', text: string): void; answer(): string; cliError(): string | undefined; interrupted(): boolean;
} {
  const parse = parserFor(engine);
  const tracker = turns ? new TurnTracker(engine === 'codex' ? codexTurnSignal : undefined) : undefined;
  let answer = '';
  let cliError: string | undefined;
  return {
    line(stream, text) {
      if (stream !== 'stdout') return;
      const turn = tracker?.line(text);
      for (const event of parse(text)) {
        onEvent?.(event);
        if (event.type === 'result' && event.answer) answer = event.answer;
        if (event.type === 'error' && !turn?.interrupted) cliError = event.message;
      }
      if (turn?.ok) cliError = undefined;
      if (turn) turns?.onTurnEnd?.(turn);
    },
    answer: () => answer,
    cliError: () => cliError,
    interrupted: () => tracker?.interrupted() ?? false,
  };
}

export class DockerStageExecutor implements StageExecutor {
  private readonly docker: DockerCli;
  private readonly workspaces: GitWorkspaces;
  private readonly commandFor: typeof workerCommand;

  constructor(private readonly options: DockerExecutorOptions) {
    this.docker = options.docker ?? new DockerCli();
    this.workspaces = options.workspaces ?? new GitWorkspaces(options.dataDir, undefined, dockerGitReader(this.docker, options.worker.image));
    this.commandFor = options.commandFor ?? workerCommand;
  }

  /** 手动控制必须等旧容器真正退出，包含核心重启遗留的尝试；日志与 worktree 保留。 */
  async ensureStopped(stage: StageTask): Promise<void> {
    // 执行记录先于 docker run 落盘，本次尝试没有记录说明从未启动过容器（例如准备 worktree 或核对提交时就受阻）；
    // 较早的尝试只有在容器已退出或已不存在时才会开启新尝试，因此无需查询 Docker，Docker 不可用时也能停止
    if (!(await this.loadRecord(stage))) return;
    const labels = { 'agent-os.managed': 'true', 'agent-os.stage': stage.id };
    const containers = await this.docker.findByLabel(labels);
    for (const container of containers) {
      if (container.state === 'exited' || container.state === 'dead') continue;
      // 已创建但没能启动的容器 stop 后仍是 created，从未执行过，直接删除
      const args = container.state === 'created' ? ['rm', '--force', container.id] : ['stop', '--time', '5', container.id];
      const result = await this.docker.exec(args);
      if (result.code !== 0) throw new Error(`无法停止旧容器：${(result.stderr ?? '').trim()}`);
    }
    if ((await this.docker.findByLabel(labels)).some(c => c.state !== 'exited' && c.state !== 'dead')) {
      throw new Error('旧容器尚未退出，请稍后重试');
    }
  }

  /** 新建 worktree 并启动容器，然后跟随到容器结束 */
  async run(execution: StageExecution): Promise<StageResult> {
    const { workItem, stage, project, agent, modelAccess } = execution;
    // 先校验能否组装命令（缺模型代理等），再准备 worktree
    // 运行中输入（PC-07）：配置打开时的 Claude Code 与 Codex
    const live = this.options.worker.liveInput && liveEngine(agent.engine);
    // 会话（PC-07 第五片）：Claude Code 的新会话由核心预先指定 id，接着会话时沿用被续接那次的 id，用 --resume 启动；
    // Codex 的线程 id 由 app-server 给出、记在被续接那次的控制目录里，接着会话时以 thread/resume 接上（第六片）
    if (stage.resumedFrom && !live) throw new Error('核心没有打开运行中输入（worker.liveInput），不能接着会话');
    const resumed = stage.resumedFrom ? await this.loadRecord({ id: stage.id, attempts: stage.resumedFrom }) : undefined;
    if (resumed?.controlDir && !resumed.privateRelay) throw new Error('旧接管记录无法确认，请重新执行');
    const resumedThread = agent.engine === 'codex' && resumed?.controlDir ? readCodexState(resumed.controlDir).threadId : undefined;
    if (stage.resumedFrom && !(agent.engine === 'codex' ? resumedThread : resumed?.sessionId)) throw new Error(`找不到第 ${stage.resumedFrom} 次执行的会话记录，不能接着这次会话`);
    const session = live && agent.engine === 'claude-code' ? { id: resumed?.sessionId ?? randomUUID(), resume: Boolean(resumed) } : undefined;
    const { env, command, prompt } = workerLaunch(execution, this.options.worker, this.options.worker.gatewayName, this.commandFor, live, session);
    const key = attemptKey(stage);
    execution.signal.throwIfAborted();
    const workspace = await this.workspaces.prepareWorker(project.id, project.workspaceDir, project.baseRef ?? 'HEAD', workItem.id, key);
    try {
    const mismatch = pinnedCommitMismatch(execution, workspace);
    if (mismatch) return { output: '', needsAttention: mismatch };
    const record: AttemptRecord = {
      container: `aos-${key}`,
      engine: agent.engine,
      gitIsolation: 1,
      ...(live ? { privateRelay: true as const } : {}),
      verifying: isVerifyingStage(stage, workItem),
      ...workspace,
      logPath: stageLogPath(this.options.dataDir, stage.id, stage.attempts),
      startedAt: new Date().toISOString(),
      accessToken: modelAccess!.token,
      ...(modelAccess!.connection ? { connection: modelAccess!.connection } : {}),
    };
    if (live && agent.engine === 'codex') {
      // Codex（app-server）：先握手、开线程，拿到线程 id 后由 CodexDriver 以 turn/start 发出任务提示词。
      // 接着会话：上下文都在线程里，不发任务提示词；一开始就由申请人接管，在新的 worktree 里接上线程，等人说话
      const controlDir = join(this.options.dataDir, 'control', key);
      const inbox = new AttemptInbox(controlDir);
      if (resumedThread) inbox.markTakenOver(stage.takeover?.by ?? 'admin');
      else saveCodexPrompt(controlDir, prompt);
      codexHandshake(inbox, { cwd: workspace.worktree, sandbox: this.options.worker.codexSandbox,
        approvalPolicy: resumedThread ? 'on-request' : 'never', ...(resumedThread ? { resume: resumedThread } : {}) });
      record.controlDir = realpathSync(controlDir);
      // 会话目录按工作项一份（记录含工具输出，只给当前用户），随 worktree 一起按保留期清理
      const codexHome = join(this.options.dataDir, 'sessions', workItem.id, 'codex');
      mkdirSync(codexHome, { recursive: true, mode: 0o700 });
      record.codexHome = realpathSync(codexHome);
    }
    if (live && session) {
      // 控制目录按尝试一份、只给当前用户；提示词是第 1 条输入。macOS 的 /var 是符号链接，按真实路径挂载
      const controlDir = join(this.options.dataDir, 'control', key);
      const inbox = new AttemptInbox(controlDir);
      if (session.resume) {
        // 接着会话：上下文都在会话里，不再发任务提示词；一开始就由申请人接管，切到 default 等人说话与审批
        inbox.markTakenOver(stage.takeover?.by ?? 'admin');
        inbox.send(seq => claudeModeLine(seq, 'default'), { actor: 'core', kind: 'mode' });
      } else {
        inbox.send(claudeUserLine(prompt), { actor: 'core', text: '（任务提示词）' });
      }
      record.controlDir = realpathSync(controlDir);
      // 会话目录按工作项一份（记录含工具输出，只给当前用户），随 worktree 一起按保留期清理
      const claudeHome = join(this.options.dataDir, 'sessions', workItem.id, 'claude');
      mkdirSync(claudeHome, { recursive: true, mode: 0o700 });
      record.claudeHome = realpathSync(claudeHome);
      record.sessionId = session.id;
    }
    // 先落盘记录再启动容器：即使核心在 docker run 之后立即崩溃，重启后也能按名字找到容器
    const securityOpts = agent.engine === 'codex' ? await codexSecurityOpts(this.docker) : undefined;
    execution.signal.throwIfAborted();
    await this.saveRecord(stage, record);
    await this.docker.remove(record.container);
    execution.signal.throwIfAborted();
    await this.docker.runDetached({
      privateRelay: record.privateRelay,
      name: record.container,
      image: this.options.worker.image,
      labels: {
        'agent-os.managed': 'true',
        'agent-os.attempt': key,
        'agent-os.stage': stage.id,
        'agent-os.work-item': workItem.id,
      },
      // 镜像和记录都在容器的挂载范围之外。
      mounts: [
        { host: workspace.worktree, container: workspace.worktree },
        ...(record.controlDir ? [
          { host: join(record.controlDir, 'inbox'), container: `${CONTROL_MOUNT}/inbox`, readOnly: true },
          { host: join(record.controlDir, 'receipts'), container: `${CONTROL_MOUNT}/receipts` },
          { host: fileURLToPath(new URL('../../docker/worker/agent-os-relay', import.meta.url)), container: '/usr/local/lib/agent-os/relay.cjs', readOnly: true },
        ] : []),
        ...(record.claudeHome ? [{ host: record.claudeHome, container: CLAUDE_HOME_MOUNT }] : []),
        ...(record.codexHome ? [{ host: record.codexHome, container: CODEX_HOME_MOUNT }] : []),
      ],
      workdir: workspace.worktree,
      // 只接入内部网络：没有外网路由，出站只能经网关到核心的模型代理与依赖代理
      network: this.options.worker.internalNetwork,
      env,
      command,
      memory: this.options.worker.memory,
      cpus: this.options.worker.cpus,
      securityOpts,
    });
    return await this.follow(execution, record);
    } catch (error) {
      if (workspace.recoveryPaths?.length) throw new Error(`${(error as Error).message}${recoveryNote(workspace.recoveryPaths)}`, { cause: error });
      throw error;
    }
  }

  /** 接回仍在运行的容器：从头重放日志（覆盖日志文件），再跟随到结束 */
  async reattach(execution: StageExecution): Promise<StageResult> {
    const record = await this.loadRecord(execution.stage);
    if (!record) throw new Error('找不到该尝试的执行记录，无法接回');
    if (isLegacy(record)) throw new Error(LEGACY_ATTEMPT);
    return this.follow(execution, record);
  }

  /**
   * 核心重启后判断一次中断的尝试：
   * - 没有执行记录：容器还没启动，worktree 没有被改动过 → 可以重跑；
   * - 容器仍在运行 → 接回；
   * - 容器已退出 → 按退出码与提交回填结果；
   * - 容器已不存在 → 无法确认，交给人处理。
   */
  async inspectInterrupted(stage: StageTask, _project: unknown, agent?: AgentConfig): Promise<InterruptedAttempt> {
    const record = await this.loadRecord(stage);
    if (!record) return { kind: 'restart' };
    if (isLegacy(record)) return { kind: 'unknown', reason: await this.stopLegacy(stage) };
    const state = await this.docker.state(record.container);
    if (!state) return { kind: 'unknown', reason: `容器 ${record.container} 已不存在，无法确认执行结果，worktree 保留在 ${record.worktree}` };
    // 只检验的阶段需经 RoutingExecutor.judge 核对改动与 TEST_RESULT，退出容器的日志同样可接回。
    if (record.verifying || (state.state !== 'exited' && state.state !== 'dead')) return { kind: 'reattach' };
    try {
      const { output, needsAttention } = await this.collect(record, agent?.engine ?? record.engine);
      if (needsAttention) return { kind: 'unknown', reason: needsAttention };
      return { kind: 'completed', output };
    } catch (error) {
      return { kind: 'failed', error: (error as Error).message };
    }
  }

  /**
   * 升级前启动的旧版尝试：容器仍挂着可写的共享镜像与控制目录，不能让它继续运行到有人处理。
   * 按尝试标签停止容器（docker stop，不删除：容器日志、落盘日志与 worktree 都保留），再交给人处理。
   * @returns 待人处理的原因；停止失败或停止后仍在运行时写明，管理员据此手动处理
   */
  private async stopLegacy(stage: StageTask): Promise<string> {
    const labels = { 'agent-os.managed': 'true', 'agent-os.attempt': attemptKey(stage) };
    try {
      for (const container of await this.docker.findByLabel(labels)) {
        if (container.state === 'exited' || container.state === 'dead' || container.state === 'created') continue;
        const result = await this.docker.exec(['stop', '--time', '5', container.id]);
        if (result.code !== 0) throw new Error((result.stderr ?? '').trim() || `docker stop 退出码 ${result.code}`);
      }
      const running = (await this.docker.findByLabel(labels)).filter(c => c.state !== 'exited' && c.state !== 'dead' && c.state !== 'created');
      if (running.length) throw new Error(`容器 ${running.map(c => c.name).join('、')} 仍在运行`);
    } catch (error) {
      return `${LEGACY_ATTEMPT}；自动停止旧容器失败，容器可能仍在运行，请先手动停止：${(error as Error).message}`;
    }
    return '旧版尝试挂载了共享 Git 镜像，核心已停止旧容器（日志与 worktree 保留）；请按 docs/deployment.md 迁移后重试';
  }

  /**
   * 运行中输入的状态（PC-07）：这次尝试能否补充消息（也就是能否接管）、不能时的原因，人补充过的消息与送达情况，
   * 以及接管期间交来的审批请求与回答（第三片）。
   */
  async liveState(stage: StageTask): Promise<{ available: boolean; reason?: string; inputs: ReturnType<AttemptInbox['inputs']>; approvals: ApprovalView[] }> {
    const record = await this.loadRecord(stage);
    if (!record?.controlDir || !record.privateRelay) return { available: false, reason: this.options.worker.liveInput ? '这次执行启动时没有打开运行中输入（只支持本机执行的 Claude Code 与 Codex）' : '核心没有打开运行中输入（worker.liveInput）', inputs: [], approvals: [] };
    const inbox = new AttemptInbox(record.controlDir);
    const approvals = inbox.approvals().map(({ input, ...request }) => ({ ...request, ...(request.method === 'item/permissions/requestApproval' ? { scope: 'turn' as const } : {}), detail: approvalDetail({ tool: request.tool, input, method: request.method }),
      ...(questionsOf({ input, method: request.method }).length ? { questions: questionsOf({ input, method: request.method }) } : {}) }));
    if (stage.status !== 'claimed' || inbox.closed() || inbox.exited()) return { available: false, reason: '这次执行已经给出结论或已结束，补充的消息不会再送达', inputs: inbox.inputs(), approvals };
    return { available: true, inputs: inbox.inputs(), approvals };
  }

  /**
   * 给执行中的 Agent 补充一条消息：并入当前一轮，它做完当前这一步后看到。
   * Codex 在接管期间空闲时开新一轮（见 codex-live.ts 的 codexSendText）。
   * @returns 这条输入的序号
   */
  async sendInput(stage: StageTask, text: string, actor: string): Promise<number> {
    const { inbox, record } = await this.openLive(stage);
    if (record.engine === 'codex') return codexSendText(inbox, record.controlDir!, text, actor);
    return inbox.send(claudeUserLine(text), { actor, text });
  }

  /**
   * 人直接接管这次执行（PC-07 第二片）：之后每一轮结束都不关闭输入、等人说话，直到交还。
   * 与运行中输入同一条通道，所以条件相同：本机 Docker 执行的 Claude Code 或 Codex，且输入还开着。
   * Claude Code 接管时切到 default 权限模式（第三片）：白名单外的工具调用交给接管的人审批，而不是直接拒绝。
   * Codex 的审批策略按轮生效：正在跑的这一轮照旧，接管的人开的轮用 on-request（见 codex-live.ts）。
   */
  async takeOver(stage: StageTask, actor: string): Promise<void> {
    const { inbox, record } = await this.openLive(stage);
    inbox.markTakenOver(actor);
    if (record.engine !== 'codex') inbox.send(seq => claudeModeLine(seq, 'default'), { actor, kind: 'mode' });
  }

  /**
   * 打断当前这一步：正在跑的工具被拒绝、这一轮结束，进程不退出，等接管的人再说话。只在接管期间可用。
   * @returns 这条控制请求的输入序号
   */
  async interrupt(stage: StageTask, actor: string): Promise<number> {
    const { inbox, record } = await this.openLive(stage);
    if (!inbox.takenOver()) throw new Error('只有接管之后才能打断这一步');
    if (record.engine === 'codex') return codexInterrupt(inbox, record.controlDir!, actor);
    return inbox.send(claudeInterruptLine, { actor, kind: 'interrupt' });
  }

  /**
   * 回答一次审批（PC-07 第三片）：允许只放行这一次，拒绝时把说明交给 Agent。只在接管期间、请求还没回答时可用。
   * @returns 这条回答的输入序号与被回答的请求
   */
  async decide(stage: StageTask, requestId: string, allow: boolean, actor: string, message?: string, answers?: ApprovalAnswers): Promise<{ seq: number; request: ApprovalView }> {
    const { inbox, record } = await this.openLive(stage);
    if (!inbox.takenOver()) throw new Error('只有接管之后才能审批');
    const pending = inbox.approvals().find(candidate => candidate.id === requestId);
    const questions = pending ? questionsOf(pending) : [];
    if (answers && !questions.length) throw new Error('这个请求不是提问，不能带回答');
    const checked = allow && questions.length ? checkAnswers(questions, answers ?? {}) : undefined;
    const seq = inbox.answer(requestId, allow, actor, message?.trim() || PERSON_DENIED, responderFor(record.engine), checked);
    const request = (await this.liveState(stage)).approvals.find(candidate => candidate.id === requestId)!;
    return { seq, request };
  }

  /**
   * 交还（PC-07 第二片）：先核对基线——这次尝试开始时的提交仍在分支历史里——再撤掉接管、关闭输入。
   * 还在等审批的请求一律拒绝，权限模式切回 dontAsk（第三片），与无人值守时一样。
   * CLI 做完手上这一轮（以及还没送达的消息）后正常退出，结论照常交给后续阶段。
   * Codex 一关闭 stdin 就退出、会丢掉正在跑的一轮：这时先不关，等这一轮结束由跟随日志的 CodexDriver 关闭。
   * @returns 交还时的现场：头提交、新增的提交与未提交的已跟踪文件
   * @throws 分支被改写（基线不在历史里）时拒绝交还，接管保持
   */
  async handBack(stage: StageTask): Promise<TakeoverSnapshot> {
    const record = await this.loadRecord(stage);
    if (!record?.controlDir) throw new Error('这次执行没有运行中输入，不能交还');
    if (isLegacy(record)) throw new Error(LEGACY_ATTEMPT);
    const { head, containsBase, commits, modified } = await this.workspaces.inspectWorker(record, false);
    if (!containsBase) throw new Error(`分支历史被改写，已不包含这次执行开始时的提交 ${record.baseCommit.slice(0, 8)}；不能直接交还，请停止任务后重新安排`);
    // 以下同步完成，不与跟随日志时的自动回答交错：拒绝还在等的审批、切回 dontAsk、撤掉接管、关闭输入
    const inbox = new AttemptInbox(record.controlDir);
    const codex = record.engine === 'codex';
    if (!inbox.closed()) {
      for (const request of inbox.approvals().filter(candidate => candidate.status === 'pending')) inbox.answer(request.id, false, 'core', HANDED_BACK_DENIED, responderFor(record.engine));
      if (!codex) inbox.send(seq => claudeModeLine(seq, 'dontAsk'), { actor: 'core', kind: 'mode' });
    }
    inbox.releaseTakeover();
    if (!codex || !codexBusy(inbox, readCodexState(record.controlDir))) inbox.close();
    return { head, commits, modified };
  }

  /**
   * 能否接着这次尝试的会话（PC-07 第五、六片）：本机执行、打开运行中输入时的 Claude Code 与 Codex 才保存会话，
   * 且会话记录还没被清理。阶段是否受阻、能否重试由调用方另行核对。
   */
  async resumeState(stage: StageTask): Promise<{ available: boolean; reason?: string }> {
    if (!this.options.worker.liveInput) return { available: false, reason: '核心没有打开运行中输入（worker.liveInput），没有保存会话' };
    const record = await this.loadRecord(stage);
    const unsaved = { available: false, reason: '这次执行没有保存会话（只有本机执行、打开运行中输入的 Claude Code 与 Codex 才保存）' };
    const cleaned = { available: false, reason: '会话记录已清理或没有写出，不能接着这次会话；可以重试' };
    if (record?.controlDir && !record.privateRelay) return { available: false, reason: '旧接管记录无法确认，请重新执行' };
    if (record?.engine === 'codex') {
      // 线程 id 在 thread/start（或上一次 thread/resume）的回复里，跟随日志时记进控制目录
      const threadId = record.controlDir ? readCodexState(record.controlDir).threadId : undefined;
      if (!record.codexHome || !threadId) return unsaved;
      return codexSessionExists(record.codexHome, threadId) ? { available: true } : cleaned;
    }
    if (!record?.sessionId || !record.claudeHome) return unsaved;
    if (!claudeSessionExists(record.claudeHome, record.sessionId)) return cleaned;
    return { available: true };
  }

  /** 这次尝试的控制目录与执行记录，输入仍开着时才给出；否则按 liveState 的原因拒绝 */
  private async openLive(stage: StageTask): Promise<{ inbox: AttemptInbox; record: AttemptRecord }> {
    const state = await this.liveState(stage);
    if (!state.available) throw new Error(state.reason ?? '这次执行不能补充消息');
    const record = (await this.loadRecord(stage))!;
    return { inbox: new AttemptInbox(record.controlDir!), record };
  }

  async previousAccessToken(stage: StageTask): Promise<string | undefined> {
    return (await this.loadRecord(stage))?.accessToken;
  }

  async previousModelAccess(stage: StageTask): Promise<{ token: string; connection?: ModelRoute } | undefined> {
    const record = await this.loadRecord(stage);
    return record?.accessToken ? { token: record.accessToken, connection: record.connection } : undefined;
  }

  /** 跟随容器日志直到容器退出；被中止时，停机则脱离，其他原因则终止容器 */
  private async follow(execution: StageExecution, record: AttemptRecord): Promise<StageResult> {
    const { signal, onEvent, onActivity } = execution;
    await mkdir(dirname(record.logPath), { recursive: true });
    const log = createWriteStream(record.logPath, { flags: 'w' });
    // 运行中输入：每一轮结束（成功或出错）时关闭 stdin，让 CLI 正常退出（之后再补充的输入不会送达，接口据此拒绝）；
    // 有人接管时（PC-07）不关闭，等人说话，交还时再关闭
    const inbox = record.controlDir ? new AttemptInbox(record.controlDir) : undefined;
    // Codex（app-server）：握手、发提示词与关闭输入由协议驱动按日志决定，只在空闲时关闭（关闭即退出）
    const codex = inbox && record.engine === 'codex' ? new CodexDriver(inbox, record.controlDir!) : undefined;
    const parser = logParser(record.engine, onEvent, inbox ? { onTurnEnd: () => { if (!codex && !inbox.takenOver()) inbox.close(); } } : undefined);
    const respond = responderFor(record.engine);
    // 审批请求（PC-07 第三片）：记下来给接管的人看；没人接管时（例如交还那一刻刚交来的）按白名单立即拒绝。
    // Codex 交来的、Worker 用不到的请求不论是否接管都直接拒绝。核心重启后重读日志：已回答的不再回答，输入已关闭的也不再写
    const onApproval = (text: string) => {
      // Codex 撤回请求或这一轮结束：还没回答的审批 / 提问随之作废，接管的人不再看到等不来回答的卡片
      const ended = inbox && codex ? codexEndedRequests(text) : undefined;
      if (ended) inbox!.cancelRequests(ended, ended.reason);
      const request = inbox && (codex ? codexServerRequest(text, codex.fileChanges) : claudeApprovalRequest(text));
      if (!request) return;
      inbox.recordRequest(request);
      if (inbox.takenOver() && !request.unsupported) return;
      try { inbox.answer(request.id, false, 'core', request.unsupported ? UNSUPPORTED_REQUEST : UNATTENDED_DENIED, respond); } catch { /* 已回答或输入已关闭 */ }
    };

    const proc = this.docker.followLogs(record.container);
    let terminated: Promise<{ failure: unknown } | undefined> | undefined;
    const onAbort = () => {
      proc.kill();
      // 停机：只断开跟随，容器继续运行等待接回；其他原因：终止并删除容器（日志已落盘）
      if (!isShutdown(signal)) terminated = this.docker.kill(record.container).then(() => this.docker.remove(record.container))
        .then(() => undefined, failure => ({ failure }));
    };
    signal.addEventListener('abort', onAbort, { once: true });

    const stdout = createInterface({ input: proc.stdout });
    stdout.on('line', line => {
      log.write(`${logLine('stdout', line)}\n`);
      onActivity?.();
      if (codex?.line(line)) inbox!.close();
      parser.line('stdout', line);
      onApproval(line);
    });
    const stderr = createInterface({ input: proc.stderr });
    stderr.on('line', line => {
      log.write(`${logLine('stderr', line)}\n`);
      onActivity?.();
    });

    let followError: Error | undefined;
    const closed = new Promise<void>(resolve => {
      let done = false;
      const settle = () => { if (!done) { done = true; resolve(); } };
      proc.once('error', error => { followError = error; settle(); });
      proc.once('close', settle);
    });
    if (signal.aborted) onAbort();
    await closed;
    stdout.close();
    stderr.close();
    const termination = await terminated;
    signal.removeEventListener('abort', onAbort);
    await new Promise<void>(resolve => log.end(() => resolve()));
    if (termination) throw new Error(`无法停止容器：${String(termination.failure)}`);
    if (signal.aborted) throw new Error(isShutdown(signal) ? '核心停机，已脱离容器' : '执行已中止');
    if (followError) throw new Error(`读取容器日志失败：${followError.message}`);

    const exitCode = await this.docker.wait(record.container);
    return this.finish(record, exitCode, parser.answer(), parser.cliError() ?? codex?.fatal(), parser.interrupted());
  }

  /** 读取已退出容器的完整日志并得出结果（核心重启后回填用） */
  private async collect(record: AttemptRecord, engine: AgentEngine): Promise<StageResult> {
    const abort = new AbortController();
    return this.follow({ signal: abort.signal } as StageExecution, { ...record, engine });
  }

  /**
   * 根据退出码得出阶段结果，并删除容器。
   * 成功时输出 = CLI 总结 + 本次尝试的提交列表（以及是否有未提交的改动）。
   * @param interrupted 最后一轮被接管的人打断、之后没有再继续（CLI 因此以非零退出）：不算失败，转待人处理
   */
  private async finish(record: AttemptRecord, exitCode: number, answer: string, cliError?: string, interrupted = false): Promise<StageResult> {
    if (!interrupted && (exitCode !== 0 || cliError)) {
      await this.docker.remove(record.container);
      throw new Error(`容器以退出码 ${exitCode} 结束${cliError ? `：${cliError}` : ''}（日志：${record.logPath}）`);
    }
    let state: Awaited<ReturnType<GitWorkspaces['inspectWorker']>>;
    // 核对失败也删除已退出的容器；仓库留给下次尝试收尾
    try { state = await this.workspaces.inspectWorker(record, true); }
    finally { await this.docker.remove(record.container); }
    const { commits, dirty, modified } = state;
    const output = attemptOutput({ answer, branch: record.branch, commits, dirty, recoveryPaths: record.recoveryPaths });
    if (interrupted) return { output, changes: { commits, modified }, needsAttention: '接管期间最后一轮被打断后没有再继续，这次执行没有得出结论；请重试或停止任务' };
    return { output, changes: { commits, modified } };
  }

  private recordPath(stage: Pick<StageTask, 'id' | 'attempts'>): string {
    return join(this.options.dataDir, 'attempts', stage.id, `attempt-${stage.attempts}.json`);
  }

  private async saveRecord(stage: StageTask, record: AttemptRecord): Promise<void> {
    const path = this.recordPath(stage);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, JSON.stringify(record, null, 2), { mode: 0o600 });
  }

  private async loadRecord(stage: Pick<StageTask, 'id' | 'attempts'>): Promise<AttemptRecord | undefined> {
    const path = this.recordPath(stage);
    if (!existsSync(path)) return undefined;
    return JSON.parse(await readFile(path, 'utf8')) as AttemptRecord;
  }
}
