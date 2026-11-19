/**
 * 远端执行器 (Remote Stage Executor，D24)
 *
 * 调度器照常认领阶段、挑选 Agent，再经 MachinePool 把 CLI 阶段指派给一台在线、有空位的远端机器。
 * 远端只运行 Worker 守护进程，只向核心的 Worker 入口发 HTTPS：领取指派、心跳并上传日志、上传结果。
 *
 * 一次尝试：
 * 1. 核心照常在项目镜像上准备 worktree（与本机执行同一套分支与基准提交），把指派放进机器的待领队列；
 * 2. 守护进程领取后按「已有提交」拉取增量 git bundle，在自己的缓存镜像里建 worktree，起同样受限的容器；
 * 3. 心跳把日志批量带回，核心写入同一个日志文件、用同一个解析器解析，有输出才算活动（续租与静默超时照旧）；
 * 4. 结束后守护进程上传「基准提交..分支头」的 bundle 与退出码；核心校验后快进到自己的 worktree，再照常进入交付。
 *
 * 失联（超过租约时长没有心跳）、机器被吊销或尝试被中止时，这次尝试立即作废：调度器吊销临时令牌，
 * 之后该尝试的任何上传都按尝试标识拒收；研发等 CLI 阶段没有外部副作用，由调度器放回就绪重新指派。
 */
import { execFile } from 'node:child_process';
import { createWriteStream, existsSync, type WriteStream } from 'node:fs';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { AgentConfig, TaskCenterConfig } from './config.js';
import { attemptKey, attemptOutput, logLine, logParser, pinnedCommitMismatch, recoveryNote, stageLogPath, workerLaunch } from './docker-executor.js';
import { isShutdown, type InterruptedAttempt, type StageExecution, type StageExecutor, type StageResult, type StopPurpose } from './executor.js';
import { GIT_TEMP_DIR, importCandidate } from './worker-git.js';
import type { GitWorkspaces } from './git-workspace.js';
import type { MachineStatus, MachineStore, WorkerMachine } from './machines.js';
import type { MachinePlacement } from './scheduler.js';
import type { RemoteStopReceipt, StageTask, TaskStore } from './store.js';
import { workerCommand } from './worker-command.js';

/** 远端机器上的网关容器名：核心按它组装 Worker 的代理地址，守护进程用同名网关 */
export const REMOTE_GATEWAY_NAME = 'agent-os-gateway';
/** 守护进程打进结果 bundle 的引用：按尝试区分，同一镜像里并行的尝试互不干扰 */
export const resultRef = (key: string) => `refs/agent-os/results/${key}`;
/** 守护进程领取指派的间隔建议（毫秒） */
export const REMOTE_POLL_MS = 3_000;
/**
 * 守护进程在自检状态里声明的能力：能在确认容器停止后回执（PC-04）。
 * 没有声明的旧守护进程照常执行任务，但运行中纠正不能当作已退出，任务保持暂停等它升级。
 */
export const ISOLATED_GIT_CAPABILITY = 'isolated-git-v1';
export const LOG_BATCH_CAPABILITY = 'log-batch-v1';
export const STOP_RECEIPT_CAPABILITY = 'stop-receipt-v1';

/** 下发给守护进程的停止命令：确认容器停止、保留未提交文件后，带同一控制版本回执 */
export interface RemoteStopCommand {
  key: string;
  projectId: string;
  workItemId: string;
  controlVersion: number;
}

/** 上传的结果 bundle 上限 */
export const MAX_RESULT_BUNDLE_BYTES = 512 * 1024 * 1024;

/** 交给守护进程的容器规格：与本机执行相同的镜像、环境、命令与资源上限 */
export interface RemoteContainerSpec {
  image: string;
  env: Record<string, string>;
  command: string[];
  memory: string;
  cpus: string;
  /** Codex Worker 需要放行 bwrap 的 seccomp 规则，AppArmor 主机上另加专用规则（守护进程用自己仓库里的同一份文件、按自己的 Docker 判断） */
  codexSeccomp: boolean;
  labels: Record<string, string>;
}

/** 守护进程领取到的一次指派 */
export interface RemoteAssignment {
  key: string;
  projectId: string;
  workItemId: string;
  stageId: string;
  attempt: number;
  branch: string;
  baseCommit: string;
  spec: RemoteContainerSpec;
}

/** 守护进程上传的一行日志 */
export interface RemoteLogLine {
  stream: 'stdout' | 'stderr';
  text: string;
}

/** 远端尝试的落盘记录：核心重启后据此知道该尝试曾派给哪台机器 */
interface RemoteAttemptRecord {
  machineId: string;
  worktree: string;
  branch: string;
  baseCommit: string;
  logPath: string;
  startedAt: string;
}

/** 正在进行的一次远端尝试（只在内存里；核心重启后这些尝试作废重跑） */
interface ActiveAttempt {
  assignment: RemoteAssignment;
  machineId: string;
  machineName: string;
  worktree: string;
  recoveryPaths?: string[];
  /** 守护进程是否已领取 */
  delivered: boolean;
  /** 最近一次收到该尝试心跳（或指派、领取）的时间 */
  lastContact: number;
  log: WriteStream;
  /** 日志文件已关闭（收下结果或作废后不再写入） */
  logClosed?: Promise<void>;
  lastBatch?: number;
  parser: ReturnType<typeof logParser>;
  onActivity?: () => void;
  /** 守护进程已上传结果 bundle 的路径 */
  bundlePath?: string;
  settle: (outcome: { result: StageResult } | { error: Error }) => void;
  settled: boolean;
  /** 已开始收下结果：之后的作废不再生效（结果先到、纠正后到，按「结果先完成」处理） */
  accepting?: boolean;
}

/** 远端相关的业务错误，携带 HTTP 状态码 */
export class RemoteError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

/** 执行 git；失败时带上 stderr */
function git(cwd: string, args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile('git', args, { cwd, maxBuffer: 16 * 1024 * 1024 }, (error, stdout, stderr) => {
      if (error) reject(new Error(`git ${args[0]} 失败：${String(stderr).trim() || error.message}`));
      else resolve(String(stdout).trim());
    });
  });
}

export interface RemoteExecutorOptions {
  dataDir: string;
  worker: TaskCenterConfig['worker'];
  workspaces: GitWorkspaces;
  store: TaskStore;
  machines: MachineStore;
  /** 超过这么久没有心跳视为失联（与租约相同，缺省 90 秒） */
  leaseMs: number;
  /** 构造容器内命令；测试中替换成不调用模型的脚本 */
  commandFor?: typeof workerCommand;
  now?: () => number;
}

/**
 * 机器池与远端执行器：实现调度器的 MachinePlacement，也是 Worker 入口背后的业务逻辑。
 */
export class RemoteStageExecutor implements StageExecutor, MachinePlacement {
  /** 尝试标识 → 正在进行的远端尝试 */
  private readonly active = new Map<string, ActiveAttempt>();
  /** 阶段 id → 调度器为它占用的机器（认领到执行结束） */
  private readonly reserved = new Map<string, string>();
  private readonly now: () => number;
  private readonly commandFor: typeof workerCommand;
  /** 本机 CLI 执行是否可用；由核心按 Docker 自检结果设置 */
  localCliReady = true;

  constructor(private readonly options: RemoteExecutorOptions) {
    this.now = options.now ?? Date.now;
    this.commandFor = options.commandFor ?? workerCommand;
  }

  // —— 机器池（调度器使用） ——

  private compatibleStatus(status: MachineStatus | undefined): MachineStatus | undefined {
    if (!status?.ready) return status;
    if (!status.capabilities?.includes(ISOLATED_GIT_CAPABILITY)) return { ...status, ready: false, reason: '请升级 Worker 守护进程以启用独立 Git 仓库' };
    if (!status.capabilities.includes(LOG_BATCH_CAPABILITY)) return { ...status, ready: false, reason: '请升级 Worker 守护进程以启用日志批次确认' };
    return status;
  }

  /** 机器是否在线：未吊销、最近联络在租约时长内、自检通过 */
  isOnline(machine: WorkerMachine): boolean {
    if (machine.revokedAt || !machine.lastSeenAt || !this.compatibleStatus(machine.status)?.ready) return false;
    return this.now() - Date.parse(machine.lastSeenAt) <= this.options.leaseMs;
  }

  /** 机器上被占用的位置数 */
  load(machineId: string): number {
    let count = 0;
    for (const id of this.reserved.values()) if (id === machineId) count++;
    return count;
  }

  /** 机器正在执行的尝试，供偃师「机器」页展示 */
  running(machineId: string): Array<{ stageId: string; workItemId: string; attempt: number }> {
    return [...this.active.values()].filter(item => item.machineId === machineId)
      .map(({ assignment }) => ({ stageId: assignment.stageId, workItemId: assignment.workItemId, attempt: assignment.attempt }));
  }

  /** 有空位、允许该项目的在线机器，按负载从低到高、添加顺序；绑定了机器时只看那一台 */
  private candidates(projectId: string, machineId?: string): WorkerMachine[] {
    return this.options.machines.list()
      .filter(machine => (!machineId || machine.id === machineId)
        && this.isOnline(machine) && (!machine.projects || machine.projects.includes(projectId)) && this.load(machine.id) < machine.maxConcurrency)
      .sort((a, b) => this.load(a.id) / a.maxConcurrency - this.load(b.id) / b.maxConcurrency);
  }

  canTake(projectId: string): boolean {
    return this.candidates(projectId).length > 0;
  }

  reserve(projectId: string, stageId: string, machineId?: string): string | undefined {
    const machine = this.candidates(projectId, machineId)[0];
    if (machine) this.reserved.set(stageId, machine.id);
    return machine?.id;
  }

  bindingReason(machineId: string, projectId: string): string | undefined {
    const machine = this.options.machines.get(machineId);
    if (!machine) return `指定的机器 ${machineId} 不存在`;
    if (machine.revokedAt) return `指定的机器「${machine.name}」已吊销`;
    if (machine.projects && !machine.projects.includes(projectId)) return `指定的机器「${machine.name}」不再允许执行项目 ${projectId}`;
    if (!this.isOnline(machine)) return machine.status && !machine.status.ready && machine.lastSeenAt
      ? `等待指定的机器「${machine.name}」自检通过：${machine.status.reason ?? '未就绪'}` : `等待指定的机器「${machine.name}」上线`;
    if (this.load(machine.id) >= machine.maxConcurrency) return `等待指定的机器「${machine.name}」空出位置`;
    return undefined;
  }

  release(stageId: string): void {
    this.reserved.delete(stageId);
  }

  localReady(): boolean {
    return this.localCliReady;
  }

  /** 是否有任何在线机器（本机 Docker 不可用时，CLI 阶段仍可派给远端） */
  anyOnline(): boolean {
    return this.options.machines.list().some(machine => this.isOnline(machine));
  }

  // —— 执行器（调度器使用） ——

  async run(execution: StageExecution): Promise<StageResult> {
    const { workItem, stage, project, agent, signal, machineId } = execution;
    if (!machineId) throw new Error('远端执行器需要调度器指派的机器');
    const machine = this.options.machines.get(machineId);
    if (!machine || machine.revokedAt) return { output: '', interrupted: `远端机器 ${machine?.name ?? machineId} 已吊销` };
    const { env, command } = workerLaunch(execution, this.options.worker, REMOTE_GATEWAY_NAME, this.commandFor);
    const key = attemptKey(stage);
    const workspace = await this.options.workspaces.prepare(project.id, project.workspaceDir, project.baseRef ?? 'HEAD', workItem.id, key);
    const mismatch = pinnedCommitMismatch(execution, workspace);
    if (mismatch) return { output: '', needsAttention: mismatch };

    const logPath = stageLogPath(this.options.dataDir, stage.id, stage.attempts);
    await this.saveRecord(stage, { machineId, worktree: workspace.worktree, branch: workspace.branch, baseCommit: workspace.baseCommit, logPath, startedAt: new Date(this.now()).toISOString() });
    await mkdir(dirname(logPath), { recursive: true });
    const assignment: RemoteAssignment = {
      key, projectId: project.id, workItemId: workItem.id, stageId: stage.id, attempt: stage.attempts,
      branch: workspace.branch, baseCommit: workspace.baseCommit,
      spec: {
        image: this.options.worker.image, env, command, memory: this.options.worker.memory, cpus: this.options.worker.cpus,
        codexSeccomp: agent.engine === 'codex',
        labels: { 'agent-os.managed': 'true', 'agent-os.attempt': key, 'agent-os.stage': stage.id, 'agent-os.work-item': workItem.id },
      },
    };
    this.event(assignment, machine, 'assigned');

    const outcome = await new Promise<{ result: StageResult } | { error: Error }>(settle => {
      const attempt: ActiveAttempt = {
        assignment, machineId, machineName: machine.name, worktree: workspace.worktree, recoveryPaths: workspace.recoveryPaths,
        delivered: false, lastContact: this.now(), log: createWriteStream(logPath, { flags: 'w' }),
        parser: logParser(agent.engine, execution.onEvent), onActivity: execution.onActivity, settled: false,
        settle: value => { if (!attempt.settled) { attempt.settled = true; settle(value); } },
      };
      this.active.set(key, attempt);
      // 失联与吊销检查：超过租约时长没有任何联络，或机器被吊销，立即作废
      const watch = setInterval(() => {
        const current = this.options.machines.get(machineId);
        if (!current || current.revokedAt) this.void(attempt, `远端机器 ${machine.name} 已被吊销`);
        else if (this.now() - attempt.lastContact > this.options.leaseMs) this.void(attempt, `远端机器 ${machine.name} 失联：超过 ${Math.round(this.options.leaseMs / 1000)} 秒没有心跳`);
      }, Math.max(20, Math.min(5_000, Math.floor(this.options.leaseMs / 6))));
      const onAbort = () => {
        const shutdown = isShutdown(signal);
        this.void(attempt, shutdown ? '核心停机' : (signal.reason as { message?: string } | undefined)?.message ?? '执行已中止', shutdown ? '核心停机，远端尝试作废' : '执行已中止');
      };
      signal.addEventListener('abort', onAbort, { once: true });
      const cleanup = () => { clearInterval(watch); signal.removeEventListener('abort', onAbort); };
      const settleOriginal = attempt.settle;
      attempt.settle = value => { cleanup(); settleOriginal(value); };
      if (signal.aborted) onAbort();
    });
    const attempt = this.active.get(key);
    this.active.delete(key);
    if (attempt) await closeLog(attempt);
    if ('error' in outcome) throw outcome.error;
    return outcome.result;
  }

  /**
   * 远端尝试中断（核心重启、租约过期）后一律重跑：没有外部副作用，守护进程下次心跳会被告知作废；
   * 没有远端记录的尝试不归本执行器判断。
   */
  async inspectInterrupted(): Promise<InterruptedAttempt> {
    return { kind: 'restart' };
  }

  /**
   * 确认远端尝试已停止。
   * - 受阻任务的重试 / 停止：这次尝试已不在进行（核心只在内存里跟踪），之后的上传都会被拒收，不等物理退出（D24 原契约）；
   * - 运行中纠正（PC-04）：作废这次尝试并登记持久的停止命令，等那台机器回执「容器已停止」才算退出。
   *   离线、吊销、守护进程不支持回执时都不算退出：抛错说明原因，任务保持暂停，调度器之后再试。
   */
  async ensureStopped(stage?: StageTask, _agent?: AgentConfig, purpose?: StopPurpose): Promise<void> {
    if (!stage || purpose !== 'instruction') return;
    const record = await this.loadRecord(stage);
    if (!record) return;
    const key = attemptKey(stage);
    const active = this.active.get(key);
    // 先作废、拒收结果，再等回执：之后这次尝试的任何上传都按尝试标识拒收
    if (active && !active.settled) this.void(active, '管理员追加了执行要求，远端尝试作废');
    const item = this.options.store.getWorkItem(stage.workItemId)!;
    const request = this.options.store.requestRemoteStop({ attemptKey: key, machineId: record.machineId, projectId: item.projectId, workItemId: item.id,
      stageId: stage.id, attempt: stage.attempts, controlVersion: item.controlVersion, reason: '管理员追加了执行要求' });
    if (request.confirmedAt) return;
    const machine = this.options.machines.get(record.machineId);
    const name = machine?.name ?? record.machineId;
    if (!machine || machine.revokedAt) throw new Error(`远端机器「${name}」已吊销，无法确认旧执行已退出；任务保持暂停。确认那台机器上的容器已停止后，可以停止这个任务并重新发布`);
    if (!machine.status?.capabilities?.includes(STOP_RECEIPT_CAPABILITY))
      throw new Error(`远端机器「${name}」的守护进程${machine.status?.version ? `（${machine.status.version}）` : ''}不支持退出回执，请升级；在此之前任务保持暂停`);
    if (!this.isOnline(machine)) throw new Error(`远端机器「${name}」离线，等它恢复联络并确认旧执行已退出；任务保持暂停`);
    throw new Error(`已通知远端机器「${name}」停止旧执行，等待它确认容器已停止`);
  }

  /** 发给这台机器、还没回执的停止命令（领取指派与心跳时下发；核心重启后照常下发） */
  stopsFor(machine: WorkerMachine): RemoteStopCommand[] {
    return this.options.store.pendingRemoteStops(machine.id)
      .map(request => ({ key: request.attemptKey, projectId: request.projectId, workItemId: request.workItemId, controlVersion: request.controlVersion }));
  }

  /**
   * 收下停止回执（PC-04）：与结果上传是两条路径，只确认「这台机器上的这次尝试已停止」，不会让作废的结果重新有效。
   * 只接受原机器、原尝试与原控制版本；重复回执幂等。
   */
  confirmStopped(machine: WorkerMachine, key: string, receipt: RemoteStopReceipt): { confirmed: boolean } {
    const outcome = this.options.store.confirmRemoteStop(machine, key, receipt);
    if (outcome === 'unknown') throw new RemoteError(404, `没有发给这台机器的停止命令：${key}`);
    if (outcome === 'mismatch') throw new RemoteError(409, `停止回执的控制版本与命令不符：${key}`);
    return { confirmed: true };
  }

  /** 该阶段这次尝试是否派给过远端机器 */
  async isRemoteAttempt(stage: Pick<StageTask, 'id' | 'attempts'>): Promise<boolean> {
    return existsSync(this.recordPath(stage));
  }

  // —— Worker 入口（守护进程使用） ——

  /** 守护进程领取指派：返回派给它、还没领取的尝试；同时记下联络时间与自检结果 */
  poll(machine: WorkerMachine, status?: MachineStatus): RemoteAssignment[] {
    const current = this.compatibleStatus(status);
    this.options.machines.touch(machine.id, current);
    if (!current?.ready) return [];
    const delivered: RemoteAssignment[] = [];
    for (const attempt of this.active.values()) {
      if (attempt.machineId !== machine.id || attempt.delivered || attempt.settled) continue;
      attempt.delivered = true;
      attempt.lastContact = this.now();
      delivered.push(attempt.assignment);
    }
    return delivered;
  }

  /**
   * 心跳：守护进程报告正在运行的尝试并带上新日志。
   * @returns 应当停止的尝试（已作废或核心不认识的，例如核心重启前的尝试）
   */
  heartbeat(machine: WorkerMachine, attempts: Array<{ key: string; batch?: number; lines?: RemoteLogLine[] }>, status?: MachineStatus): { cancel: string[] } {
    this.options.machines.touch(machine.id, this.compatibleStatus(status));
    // 停止命令里的尝试也列进 cancel：不支持回执的旧守护进程至少会终止容器
    const cancel: string[] = this.options.store.pendingRemoteStops(machine.id).map(request => request.attemptKey);
    for (const report of attempts) {
      if (cancel.includes(report.key)) continue;
      const attempt = this.active.get(report.key);
      if (!attempt || attempt.machineId !== machine.id || attempt.settled || attempt.logClosed) { cancel.push(report.key); continue; }
      attempt.lastContact = this.now();
      if (report.batch !== undefined) {
        if (report.batch <= (attempt.lastBatch ?? 0)) continue;
        if (report.batch !== (attempt.lastBatch ?? 0) + 1) throw new RemoteError(409, '日志批次不连续');
        attempt.lastBatch = report.batch;
      }
      for (const { stream, text } of report.lines ?? []) {
        attempt.log.write(`${logLine(stream, text)}\n`);
        attempt.parser.line(stream, text);
      }
      if (report.lines?.length) attempt.onActivity?.();
    }
    return { cancel };
  }

  /**
   * 生成给守护进程的增量 bundle：分支 agent-os/<id> 去掉守护进程已有的提交。
   * @returns bundle 文件路径；守护进程已有全部提交时为 undefined
   */
  async bundleFor(machine: WorkerMachine, key: string, haves: string[]): Promise<string | undefined> {
    const attempt = this.owned(machine, key);
    attempt.lastContact = this.now();
    const known: string[] = [];
    for (const sha of haves.filter(value => /^[0-9a-f]{40}$/.test(value)).slice(0, 500)) {
      // 只排除核心也认识的提交；不认识的提交写进 bundle 命令会报错
      if (await git(attempt.worktree, ['cat-file', '-e', `${sha}^{commit}`]).then(() => true, () => false)) known.push(sha);
    }
    const path = join(this.attemptDir(attempt.assignment), `base-${attempt.assignment.attempt}.bundle`);
    await mkdir(dirname(path), { recursive: true });
    try {
      await git(attempt.worktree, ['bundle', 'create', path, `refs/heads/${attempt.assignment.branch}`, ...known.map(sha => `^${sha}`)]);
      return path;
    } catch (error) {
      if (/empty bundle/i.test((error as Error).message)) return undefined;
      throw error;
    }
  }

  /** 结果 bundle 的保存位置；守护进程上传前先核对尝试仍然有效 */
  resultBundlePath(machine: WorkerMachine, key: string): string {
    const attempt = this.owned(machine, key);
    attempt.lastContact = this.now();
    return join(this.attemptDir(attempt.assignment), `result-${attempt.assignment.attempt}.bundle`);
  }

  /** 结果 bundle 已完整写入 */
  bundleUploaded(machine: WorkerMachine, key: string, path: string): void {
    this.owned(machine, key).bundlePath = path;
  }

  /**
   * 收下结果：校验 bundle、快进到核心的 worktree，按退出码得出阶段结果。
   * 作废、不属于这台机器或已收下过的尝试一律拒收（409），保证不会双重完成。
   */
  async submitResult(machine: WorkerMachine, key: string, result: { exitCode: number; dirty?: boolean; modified?: string[]; error?: string; lastBatch?: number }): Promise<void> {
    const attempt = this.owned(machine, key);
    if (attempt.logClosed) throw new RemoteError(409, `尝试 ${key} 正在结算`);
    if ((result.lastBatch !== undefined || attempt.lastBatch !== undefined) && result.lastBatch !== (attempt.lastBatch ?? 0)) {
      throw new RemoteError(409, `尝试 ${key} 的最后一个日志批次尚未确认`);
    }
    const { assignment } = attempt;
    // 先停止失联检查的计时，再做可能较慢的导入
    attempt.lastContact = Number.POSITIVE_INFINITY;
    try {
      // 关日志、读 bundle 期间可能被作废；作废之后不再收下（见 importBundle 在合并前的再次核对）
      await closeLog(attempt);
      if (attempt.settled) throw new RemoteError(409, `尝试 ${key} 已作废`);
      const cliError = attempt.parser.cliError();
      if (result.exitCode !== 0 || cliError || result.error) {
        const reason = result.error ?? `容器以退出码 ${result.exitCode} 结束${cliError ? `：${cliError}` : ''}`;
        this.event(assignment, machine, 'result');
        attempt.settle({ error: new Error(`${reason}（远端机器 ${machine.name}，日志：${stageLogPath(this.options.dataDir, assignment.stageId, assignment.attempt)}）`) });
        return;
      }
      if (attempt.bundlePath) await this.importBundle(attempt, attempt.bundlePath);
      const commits = await this.options.workspaces.commitsSince(attempt.worktree, assignment.baseCommit);
      this.event(assignment, machine, 'result');
      // 未提交的改动留在远端机器上，由守护进程上报改动的已跟踪文件；旧版守护进程不报时为 undefined
      attempt.settle({ result: { output: attemptOutput({ answer: attempt.parser.answer(), branch: assignment.branch, commits, dirty: Boolean(result.dirty), recoveryPaths: attempt.recoveryPaths }), changes: { commits, modified: result.modified } } });
    } catch (error) {
      // 已作废的尝试：原样拒收（409），不改变已作废的结局
      if (error instanceof RemoteError) throw error;
      attempt.settle({ error: new Error(`远端结果无法导入：${(error as Error).message}${recoveryNote(attempt.recoveryPaths)}`) });
      throw new RemoteError(422, (error as Error).message);
    }
  }

  /** 机器被吊销：它的尝试立即作废（调度器随即吊销临时令牌） */
  revokeMachine(machineId: string): void {
    for (const attempt of this.active.values()) {
      if (attempt.machineId === machineId) this.void(attempt, `远端机器 ${attempt.machineName} 已被吊销`);
    }
  }

  // —— 内部 ——

  /** 找到属于这台机器、仍然有效的尝试；否则 409 */
  private owned(machine: WorkerMachine, key: string): ActiveAttempt {
    const attempt = this.active.get(key);
    if (!attempt || attempt.machineId !== machine.id || attempt.settled) throw new RemoteError(409, `尝试 ${key} 已作废或不属于这台机器`);
    return attempt;
  }

  /**
   * 作废一次尝试：以 interrupted 结束，由调度器放回就绪重新指派。
   * @param errorMessage 设置时按错误结束（核心停机时保留认领、由下一个核心核对；被中止时由调度器按原因处理）
   */
  private void(attempt: ActiveAttempt, reason: string, errorMessage?: string): void {
    if (attempt.settled || attempt.accepting) return;
    const machine = this.options.machines.get(attempt.machineId);
    this.event(attempt.assignment, machine ?? { id: attempt.machineId, name: attempt.machineName }, 'voided', reason);
    attempt.settle(errorMessage ? { error: new Error(errorMessage) } : { result: { output: '', interrupted: reason } });
  }

  /** 校验并导入结果 bundle：只接受从基准提交快进的历史。核对用的临时仓库建在数据目录的 git-tmp，不在 worktree 旁边 */
  private async importBundle(attempt: ActiveAttempt, path: string): Promise<void> {
    const { assignment, worktree } = attempt;
    try {
      const { head, containsBase } = await importCandidate(join(this.options.dataDir, GIT_TEMP_DIR), worktree, path, resultRef(assignment.key), assignment.baseCommit);
      if (!containsBase) throw new Error(`远端提交 ${head.slice(0, 8)} 不是从基准提交 ${assignment.baseCommit.slice(0, 8)} 延续下来的`);
      // 合并进核心 worktree 之前最后核对一次：导入途中被作废（如运行中纠正）的结果永不导入；
      // 核对通过即占住这次结果，之后的作废不再生效
      if (attempt.settled) throw new RemoteError(409, `尝试 ${assignment.key} 已作废，结果不导入`);
      attempt.accepting = true;
      await git(worktree, ['merge', '--ff-only', '--quiet', head]);
    } finally {
      await rm(path, { force: true });
    }
  }

  private event(assignment: RemoteAssignment, machine: Pick<WorkerMachine, 'id' | 'name'>, action: 'assigned' | 'result' | 'voided', reason?: string): void {
    this.options.store.recordAttemptMachine({
      workItemId: assignment.workItemId, stageId: assignment.stageId, attempt: assignment.attempt,
      machineId: machine.id, machineName: machine.name, action, ...(reason ? { reason } : {}),
    });
  }

  private attemptDir(assignment: Pick<RemoteAssignment, 'stageId'>): string {
    return join(this.options.dataDir, 'remote-attempts', assignment.stageId);
  }

  private recordPath(stage: Pick<StageTask, 'id' | 'attempts'>): string {
    return join(this.options.dataDir, 'remote-attempts', stage.id, `attempt-${stage.attempts}.json`);
  }

  private async loadRecord(stage: Pick<StageTask, 'id' | 'attempts'>): Promise<RemoteAttemptRecord | undefined> {
    const path = this.recordPath(stage);
    return existsSync(path) ? JSON.parse(await readFile(path, 'utf8')) as RemoteAttemptRecord : undefined;
  }

  private async saveRecord(stage: StageTask, record: RemoteAttemptRecord): Promise<void> {
    const path = this.recordPath(stage);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, JSON.stringify(record, null, 2), { mode: 0o600 });
  }

}

/** 关闭尝试的日志文件；多次调用只关闭一次 */
function closeLog(attempt: ActiveAttempt): Promise<void> {
  attempt.logClosed ??= new Promise<void>(resolve => attempt.log.end(() => resolve()));
  return attempt.logClosed;
}

/**
 * CLI 阶段的执行器：调度器指派了机器就交给远端执行器，否则在本机执行；
 * 核对中断与确认退出时，按该尝试是否派给过远端机器分派。
 */
export class PlacedCliExecutor implements StageExecutor {
  constructor(private readonly local: StageExecutor, private readonly remote: RemoteStageExecutor) {}

  run(execution: StageExecution): Promise<StageResult> {
    return execution.machineId ? this.remote.run(execution) : this.local.run(execution);
  }

  async inspectInterrupted(stage: StageTask, project: Parameters<StageExecutor['inspectInterrupted']>[1], agent?: AgentConfig): Promise<InterruptedAttempt> {
    return (await this.remote.isRemoteAttempt(stage)) ? this.remote.inspectInterrupted() : this.local.inspectInterrupted(stage, project, agent);
  }

  async ensureStopped(stage: StageTask, agent?: AgentConfig, purpose?: StopPurpose): Promise<void> {
    // 远端作废不等于物理退出：运行中纠正要等那台机器回执，见 RemoteStageExecutor.ensureStopped
    if (await this.remote.isRemoteAttempt(stage)) return this.remote.ensureStopped(stage, agent, purpose);
    return this.local.ensureStopped?.(stage, agent, purpose);
  }

  reattach(execution: StageExecution): Promise<StageResult> {
    if (!this.local.reattach) throw new Error('本机执行器不支持接回');
    return this.local.reattach(execution);
  }

  async previousAccessToken(stage: StageTask, agent: AgentConfig): Promise<string | undefined> {
    return this.local.previousAccessToken?.(stage, agent);
  }

  async previousModelAccess(stage: StageTask, agent: AgentConfig): ReturnType<NonNullable<StageExecutor['previousModelAccess']>> {
    return this.local.previousModelAccess?.(stage, agent);
  }
}
