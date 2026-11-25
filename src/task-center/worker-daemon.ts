/**
 * 远端 Worker 守护进程 (Worker Daemon，D24)
 *
 * 运行在远端机器上，只向核心的 Worker 入口发 HTTPS，不开放任何对外端口：
 * - 定时领取指派、心跳上报运行中的尝试与新日志、按需拉取 / 上传 git bundle、上报退出码；
 * - 在本机监听两个端口给网关容器转发，每个连接经 Worker 入口的隧道（TLS + 机器凭证）回到核心的模型代理与依赖代理；
 * - Worker 容器与核心本机的完全相同：只接 --internal 内部网络，出站只能经网关回到核心的两个代理，
 *   环境里只有代理地址与该尝试的临时令牌。这台机器上没有模型 Key、代码平台凭证或项目配置里的密钥。
 *
 * 代码：每个项目一个缓存裸镜像（无远端配置），核心的提交以 refs/remotes/core/* 保存；每次尝试只挂载一份独立仓库，
 * 检出工作项分支 agent-os/<id>。结束后把「基准提交..HEAD」打成 bundle 上传，推送与开 PR 只由核心做。
 *
 * 运行中纠正（PC-04）：核心在领取指派与心跳的回复里下发停止命令。守护进程终止容器并确认它已停止，
 * 有未提交的文件就把整个 worktree 移到 recovery/<工作项>/<尝试>（不上传、不当成提交），
 * 回执先落盘再发给核心，守护进程重启后照样补报；确认不了停止（Docker 查询失败等）就不回执。
 */
import { execFile } from 'node:child_process';
import { createReadStream, createWriteStream, existsSync, readFileSync } from 'node:fs';
import { mkdir, readdir, readFile, realpath, rename, rm, stat, writeFile } from 'node:fs/promises';
import { request as httpRequest, type IncomingMessage, type RequestOptions } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { createServer, type Server, type Socket } from 'node:net';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import { pipeline } from 'node:stream/promises';
import { rootCertificates } from 'node:tls';
import { codexSecurityOpts } from './docker-executor.js';
import { DockerCli } from './docker.js';
import { GIT_TEMP_DIR, createWorkerRepo, dockerGitReader, inspectWorkerRepo, type ReadWorkerGit } from './worker-git.js';
import { ensureGateway } from './gateway.js';
import type { MachineStatus } from './machines.js';
import { REMOTE_GATEWAY_NAME, ISOLATED_GIT_CAPABILITY, LOG_BATCH_CAPABILITY, resultRef, STOP_RECEIPT_CAPABILITY, type RemoteAssignment, type RemoteContainerSpec, type RemoteLogLine, type RemoteStopCommand } from './remote-executor.js';
import type { RemoteStopReceipt } from './store.js';
import { MAX_WORKER_JSON_BYTES, MAX_WORKER_LOG_LINE_CHARS, TUNNEL_PROTOCOL } from './worker-entry.js';

/** 一次心跳最多带多少行日志；更多的留到下一次 */
const MAX_LINES_PER_HEARTBEAT = 5_000;
/** 核心暂时连不上时限制内存。发生截断的尝试不能以不完整的日志报告成功。 */
const MAX_BUFFERED_LINES = 50_000;
const MAX_BUFFERED_LOG_BYTES = 32 * 1024 * 1024;
const LOG_BYTES_PER_HEARTBEAT = MAX_WORKER_JSON_BYTES - 64 * 1024; // 预留状态、尝试标识与 JSON 外层

/** 守护进程启动容器的方式；测试中替换成不需要 Docker 的实现 */
export interface ContainerRunner {
  /** 自检 Docker、Worker 镜像与网关；可用时返回 undefined */
  check(): Promise<string | undefined>;
  /** 读取不受信任的 Git 元数据也在隔离容器中进行。 */
  readGit: ReadWorkerGit;
  /** 启动容器并跟随日志直到退出，返回退出码；signal 中止时终止并删除容器 */
  run(input: { name: string; spec: RemoteContainerSpec; worktree: string; onLine: (line: RemoteLogLine) => void; signal: AbortSignal }): Promise<number>;
  /**
   * 确认某次尝试的容器已停止（运行中纠正的停止回执用，PC-04）：仍在运行的先终止；查询或终止失败必须抛错，不能当作已停止。
   * 没有实现时守护进程不声明回执能力。
   */
  ensureStopped?(attemptKey: string): Promise<void>;
}

/** 用 Docker 运行 Worker 容器：与核心本机的 DockerStageExecutor 相同的网络、挂载与限制 */
export class DockerContainerRunner implements ContainerRunner {
  /**
   * @param options.gatewayName 网关容器名，缺省 agent-os-gateway；与核心在同一台主机时换一个名字，
   *   网关以别名 agent-os-gateway 接入守护进程自己的内部网络（也要换一个），不会改动核心的网关
   */
  constructor(private readonly options: { image: string; internalNetwork: string; modelPort: number; egressPort: number; gatewayName?: string; docker?: DockerCli }) {}

  private get docker(): DockerCli {
    return this.options.docker ?? (this.cached ??= new DockerCli());
  }
  private cached?: DockerCli;

  get readGit(): ReadWorkerGit { return dockerGitReader(this.docker, this.options.image); }

  async check(): Promise<string | undefined> {
    const gatewayName = this.options.gatewayName ?? REMOTE_GATEWAY_NAME;
    return await this.docker.unavailableReason(this.options.image) ?? await ensureGateway(this.docker, {
      worker: { image: this.options.image, internalNetwork: this.options.internalNetwork, gatewayName } as Parameters<typeof ensureGateway>[1]['worker'],
      modelProxy: { host: '127.0.0.1', port: this.options.modelPort },
      egressProxy: { host: '127.0.0.1', port: this.options.egressPort },
    }, gatewayName === REMOTE_GATEWAY_NAME ? {} : { alias: REMOTE_GATEWAY_NAME });
  }

  async ensureStopped(attemptKey: string): Promise<void> {
    // 按尝试标签查：findByLabel 查询失败会抛错（state() 把失败当成不存在，不能用来确认停止）
    const labels = { 'agent-os.managed': 'true', 'agent-os.attempt': attemptKey };
    const stopped = (state: string) => state === 'exited' || state === 'dead';
    for (const container of await this.docker.findByLabel(labels)) {
      if (stopped(container.state)) continue;
      const result = await this.docker.exec(container.state === 'created' ? ['rm', '--force', container.id] : ['kill', container.id]);
      if (result.code === 0) continue;
      // 查询之后容器自己退出或被别处终止（例如作废时 run 的终止），kill 会报 is not running / No such container：
      // 再查一次，已停止或已删除就不算失败，免得把已经停下的容器记成「停止未完成」
      const now = (await this.docker.findByLabel(labels)).find(c => c.id === container.id);
      if (!now || stopped(now.state)) continue;
      throw new Error(`无法终止容器 ${container.name}：${result.stderr.trim()}`);
    }
    if ((await this.docker.findByLabel(labels)).some(c => !stopped(c.state))) throw new Error('容器尚未停止');
  }

  async run(input: Parameters<ContainerRunner['run']>[0]): Promise<number> {
    const { name, spec, worktree, onLine, signal } = input;
    if (signal.aborted) throw new Error('尝试已作废，未启动容器');
    await this.docker.remove(name);
    const securityOpts = spec.codexSeccomp ? await codexSecurityOpts(this.docker) : undefined;
    signal.throwIfAborted();
    await this.docker.runDetached({
      // 用本机自检过的镜像：每台机器自己构建（Linux 上按本机用户的 uid），核心配置的镜像名在这里可能是旧镜像或不存在
      name, image: this.options.image, labels: spec.labels,
      mounts: [{ host: worktree, container: worktree }],
      workdir: worktree, network: this.options.internalNetwork, env: spec.env, command: spec.command,
      memory: spec.memory, cpus: spec.cpus,
      securityOpts,
    });
    const proc = this.docker.followLogs(name);
    /** 作废时的终止与删除；run 等它结束再返回，停止回执的 ensureStopped 不会与它抢着 kill 同一个容器 */
    let terminating: Promise<void> | undefined;
    const onAbort = () => {
      proc.kill();
      // 停止回执由 ensureStopped 按标签独立确认；在等待 docker logs 关闭前消费停止错误。
      terminating = this.docker.kill(name).then(() => this.docker.remove(name)).catch(() => undefined);
    };
    signal.addEventListener('abort', onAbort, { once: true });
    const stdout = createInterface({ input: proc.stdout });
    const stderr = createInterface({ input: proc.stderr });
    stdout.on('line', text => onLine({ stream: 'stdout', text }));
    stderr.on('line', text => onLine({ stream: 'stderr', text }));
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
    signal.removeEventListener('abort', onAbort);
    if (signal.aborted) {
      // 终止失败不在这里报：停止回执由 ensureStopped 按标签再确认
      await terminating;
      throw new Error('尝试已作废');
    }
    if (followError) throw new Error(`读取容器日志失败：${followError.message}`);
    const code = await this.docker.wait(name);
    await this.docker.remove(name);
    return code;
  }
}

export interface WorkerDaemonOptions {
  /** 核心 Worker 入口地址，例如 https://core.example.ts.net:7443 */
  coreUrl: string;
  credential: string;
  /** 核心证书由内部 CA 签发时的 CA 文件（只追加信任，不跳过校验） */
  caFile?: string;
  /** 缓存镜像、worktree 与日志所在目录 */
  dataDir: string;
  /** 给网关转发的本机监听地址与端口 */
  listenHost: string;
  modelPort: number;
  egressPort: number;
  runner: ContainerRunner;
  version: string;
  /** 自检间隔（毫秒） */
  checkIntervalMs?: number;
  /** 领取与心跳间隔（毫秒）；缺省用核心建议的值，测试中调短 */
  pollMs?: number;
  heartbeatMs?: number;
  log?: (message: string) => void;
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

/** 核心返回的错误：带状态码，409 表示尝试已作废 */
export class CoreError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

/** 一次运行中的尝试 */
interface RunningAttempt {
  assignment: RemoteAssignment;
  abort: AbortController;
  /** 还没上报的日志 */
  lines: Array<{ line: RemoteLogLine; bytes: number }>;
  bufferedBytes: number;
  logIncomplete?: boolean;
  lastBatch: number;
  /** 执行结束（含被中止）时 resolve；停机时等它，保证不再有后台的 git 或文件操作 */
  done?: Promise<void>;
  /** 核心明确拒收这次尝试的日志（非 401 的 4xx）：容器已终止、待发日志已丢弃，只剩上报失败结果 */
  rejected?: string;
}

/**
 * 核心对心跳的明确拒收：同样的内容再发也不会成功（请求格式错误、过大、批次不连续等）。
 * 401 另行处理（机器凭证失效），408 / 429 与 5xx、网络错误都按暂时失败原样重试同一批次。
 */
function permanentRejection(error: unknown): error is CoreError {
  return error instanceof CoreError && error.status >= 400 && error.status < 500 && ![401, 408, 429].includes(error.status);
}

export class WorkerDaemon {
  private readonly running = new Map<string, RunningAttempt>();
  private readonly listeners: Server[] = [];
  /** 网关经本机端口打开的连接；停机时断开，否则监听服务关不掉 */
  private readonly clients = new Set<Socket>();
  private readonly timers: NodeJS.Timeout[] = [];
  private status: MachineStatus = { ready: false, reason: '正在自检' };
  private readonly ca?: string[];
  private stopped = false;
  private pollMs = 3_000;
  private heartbeatMs = 30_000;
  /** 同一项目的镜像操作串行，避免并行尝试同时 fetch 同一个仓库 */
  private readonly mirrorLocks = new Map<string, Promise<unknown>>();
  /** 正在处理的停止命令（尝试标识），同一命令同时只处理一次 */
  private readonly stopping = new Set<string>();

  constructor(private readonly options: WorkerDaemonOptions) {
    this.ca = options.caFile ? [...rootCertificates, readFileSync(options.caFile, 'utf8')] : undefined;
  }

  private log(message: string): void {
    (this.options.log ?? (text => console.log(`[worker] ${text}`)))(message);
  }

  /** 启动：先自检、打开隧道端口，再开始领取指派与心跳 */
  async start(): Promise<void> {
    await this.checkStatus();
    await Promise.all([
      this.listen(this.options.modelPort, 'model'),
      this.listen(this.options.egressPort, 'egress'),
    ]);
    const first = await this.pollOnce().catch(error => { this.log(`领取指派失败：${(error as Error).message}`); return undefined; });
    if (first) { this.pollMs = first.pollMs; this.heartbeatMs = first.heartbeatMs; }
    this.pollMs = this.options.pollMs ?? this.pollMs;
    this.heartbeatMs = this.options.heartbeatMs ?? this.heartbeatMs;
    this.timers.push(setInterval(() => void this.pollOnce().catch(error => this.log(`领取指派失败：${(error as Error).message}`)), this.pollMs));
    this.timers.push(setInterval(() => void this.heartbeat(), this.heartbeatMs));
    this.timers.push(setInterval(() => void this.checkStatus(), this.options.checkIntervalMs ?? 60_000));
  }

  /**
   * 停止：不再领取新指派，终止运行中的容器并等这些尝试真正结束（核心那边会因失联作废、重新指派），
   * 再断开网关连接、关闭监听端口。返回后守护进程不再有任何后台操作。
   */
  async stop(): Promise<void> {
    this.stopped = true;
    for (const timer of this.timers) clearInterval(timer);
    const running = [...this.running.values()];
    for (const attempt of running) attempt.abort.abort();
    // 容器终止通常几秒内完成；最多等 30 秒，避免守护进程因个别尝试卡住而无法退出
    await Promise.race([Promise.allSettled(running.map(attempt => attempt.done)), new Promise(resolve => setTimeout(resolve, 30_000).unref())]);
    for (const client of this.clients) client.destroy();
    await Promise.all(this.listeners.map(server => new Promise<void>(resolve => server.close(() => resolve()))));
  }

  /** 给网关转发的两个端口实际监听在哪（端口填 0 时由系统分配） */
  readonly tunnelPorts: { model?: number; egress?: number } = {};

  /** 当前运行中的尝试（供测试） */
  get attempts(): string[] {
    return [...this.running.keys()];
  }

  private async checkStatus(): Promise<void> {
    const reason = await this.options.runner.check().catch(error => (error as Error).message);
    this.status = { ready: !reason, ...(reason ? { reason: reason.slice(0, 2_000) } : {}), version: this.options.version, platform: `${process.platform}-${process.arch}`,
      // 能确认容器停止才声明回执能力；旧版本不声明，核心不会把它的纠正当作已退出
      capabilities: [ISOLATED_GIT_CAPABILITY, LOG_BATCH_CAPABILITY, ...(this.options.runner.ensureStopped ? [STOP_RECEIPT_CAPABILITY] : [])] };
    if (reason) this.log(`自检未通过：${reason}`);
  }

  /** 领取一次指派并启动 */
  async pollOnce(): Promise<{ pollMs: number; heartbeatMs: number }> {
    const reply = await this.json<{ assignments: RemoteAssignment[]; stops?: RemoteStopCommand[]; pollMs: number; heartbeatMs: number }>('POST', '/worker/v1/poll', { status: this.status });
    this.handleStops(reply.stops);
    for (const assignment of reply.assignments) {
      if (this.stopped || this.running.has(assignment.key)) continue;
      const attempt: RunningAttempt = { assignment, abort: new AbortController(), lines: [], bufferedBytes: 0, lastBatch: 0 };
      this.running.set(assignment.key, attempt);
      this.log(`开始执行 ${assignment.key}（项目 ${assignment.projectId}）`);
      attempt.done = this.execute(attempt).finally(() => { this.running.delete(assignment.key); });
    }
    return { pollMs: reply.pollMs, heartbeatMs: reply.heartbeatMs };
  }

  /** 心跳：带上各尝试的新日志；核心让停止的尝试立即终止 */
  private sending?: Promise<boolean>;
  private outbound?: { status: MachineStatus; attempts: Array<{ key: string; batch?: number; lines?: RemoteLogLine[] }> };
  private cursor = 0;

  heartbeat(): Promise<boolean> {
    return this.sending ??= this.sendHeartbeat().finally(() => { this.sending = undefined; });
  }

  private heartbeatPacket() {
    const running = [...this.running.values()].filter(attempt => !attempt.abort.signal.aborted);
    const attempts: NonNullable<WorkerDaemon['outbound']>['attempts'] = [];
    let bytes = LOG_BYTES_PER_HEARTBEAT;
    let linesLeft = MAX_LINES_PER_HEARTBEAT;
    for (let i = 0; i < running.length; i++) {
      const attempt = running[(this.cursor + i) % running.length];
      const report: typeof attempts[number] = { key: attempt.assignment.key };
      let count = 0;
      // 轮换先装载哪个尝试；即使本包没有它的日志，仍发送租约心跳。
      for (const row of attempt.lines) {
        if (row.bytes > bytes || linesLeft === 0) break;
        count++; linesLeft--; bytes -= row.bytes;
      }
      if (count > 0) {
        report.batch = attempt.lastBatch + 1;
        report.lines = attempt.lines.splice(0, count).map(row => { attempt.bufferedBytes -= row.bytes; return row.line; });
      }
      attempts.push(report);
    }
    if (running.length) this.cursor = (this.cursor + 1) % running.length;
    return { status: this.status, attempts };
  }

  private async sendHeartbeat(): Promise<boolean> {
    const packet = this.outbound ??= this.heartbeatPacket();
    try {
      this.accepted(packet.attempts, await this.postHeartbeat(packet));
      this.outbound = undefined;
      return true;
    } catch (error) {
      if (error instanceof CoreError && error.status === 401) {
        this.outbound = undefined;
        for (const attempt of this.running.values()) attempt.abort.abort();
      } else if (permanentRejection(error)) {
        return this.isolateRejected(packet, error);
      }
      this.log(`心跳失败：${(error as Error).message}`);
      return false;
    }
  }

  private postHeartbeat(packet: NonNullable<WorkerDaemon['outbound']>) {
    return this.json<{ cancel: string[]; stops?: RemoteStopCommand[] }>('POST', '/worker/v1/heartbeat', packet);
  }

  /** 核心收下了这些报告：确认日志批次，处理停止命令与要终止的尝试 */
  private accepted(reports: NonNullable<WorkerDaemon['outbound']>['attempts'], reply: { cancel: string[]; stops?: RemoteStopCommand[] }): void {
    for (const report of reports) {
      const attempt = this.running.get(report.key);
      if (attempt && report.batch !== undefined) attempt.lastBatch = report.batch;
    }
    this.handleStops(reply.stops);
    for (const key of reply.cancel) this.running.get(key)?.abort.abort();
  }

  /**
   * 整包心跳被核心明确拒收：拆成每个尝试单独发一次，找出被拒收的尝试只放弃它，其余尝试的日志与租约照常送达。
   * 不拆的话同一包会一直重发、一直被拒，这台机器上全部尝试的心跳都会停住、最终因失联被作废。
   * 拆开的过程中遇到网络错误或 5xx 就停下，没发出的报告留作下一次心跳原样重发（批次号不变）。
   */
  private async isolateRejected(packet: NonNullable<WorkerDaemon['outbound']>, error: CoreError): Promise<boolean> {
    this.log(`心跳被核心拒收（${error.status}）：${error.message}，逐个尝试重发`);
    const pending: typeof packet.attempts = [];
    let retry = false;
    for (const report of packet.attempts) {
      if (retry) { pending.push(report); continue; }
      // 只有一个尝试时不必再发一遍
      const single = packet.attempts.length === 1 ? error : await this.postHeartbeat({ status: packet.status, attempts: [report] })
        .then(reply => { this.accepted([report], reply); return undefined; }, (failure: unknown) => failure);
      if (single === undefined) continue;
      if (single instanceof CoreError && single.status === 401) {
        this.outbound = undefined;
        for (const attempt of this.running.values()) attempt.abort.abort();
        this.log(`心跳失败：${single.message}`);
        return false;
      }
      if (permanentRejection(single)) this.abandon(report.key, `${single.message}（${single.status}）`);
      else { retry = true; pending.push(report); this.log(`心跳失败：${(single as Error).message}`); }
    }
    this.outbound = pending.length ? { status: packet.status, attempts: pending } : undefined;
    return !retry;
  }

  /**
   * 放弃一次被核心拒收日志的尝试：丢弃待发的日志、终止容器；execute 随后以失败上报结果（带最后确认的批次号），
   * 核心按失败结束这次尝试，而不是等租约过期。
   */
  private abandon(key: string, reason: string): void {
    const attempt = this.running.get(key);
    if (!attempt || attempt.rejected) return;
    attempt.rejected = reason;
    attempt.lines = [];
    attempt.bufferedBytes = 0;
    this.log(`核心拒收 ${key} 的日志，放弃这次尝试：${reason}`);
    attempt.abort.abort();
  }

  /** 处理核心下发的停止命令；核心在收到回执前会一直下发，这里按尝试去重 */
  private handleStops(stops: RemoteStopCommand[] = []): void {
    for (const stop of stops) {
      if (this.stopping.has(stop.key)) continue;
      this.stopping.add(stop.key);
      void this.stopAndReceipt(stop).finally(() => this.stopping.delete(stop.key));
    }
  }

  private receiptPath(key: string): string {
    return join(this.options.dataDir, 'receipts', `${key}.json`);
  }

  /**
   * 停止一次尝试并回执：已有落盘的同版本回执就直接重发（守护进程重启、上次发送失败）；
   * 核心明确拒收（不认识或版本不符）时删除回执，不再重试。
   */
  private async stopAndReceipt(stop: RemoteStopCommand): Promise<void> {
    const path = this.receiptPath(stop.key);
    try {
      const saved = existsSync(path) ? JSON.parse(await readFile(path, 'utf8')) as RemoteStopReceipt : undefined;
      const receipt = saved?.controlVersion === stop.controlVersion ? saved : await this.stopAttempt(stop);
      if (!receipt) return;
      await this.json('POST', `/worker/v1/attempts/${stop.key}/stopped`, receipt);
      this.log(`已回执 ${stop.key} 停止${receipt.recoveryPath ? `，未提交的文件保留在 ${receipt.recoveryPath}` : ''}`);
      await rm(path, { force: true });
    } catch (error) {
      if (error instanceof CoreError && (error.status === 404 || error.status === 409)) await rm(path, { force: true });
      this.log(`停止 ${stop.key} 未完成：${(error as Error).message}`);
    }
  }

  /**
   * 终止并确认容器已停止，保留未提交的文件，写下回执。确认不了停止（不支持或 Docker 查询失败）时不回执。
   * 有未提交（含未跟踪、忽略）文件时，整个 worktree 移到 recovery/<工作项>/<尝试>/worktree，
   * 之后同一工作项的新尝试清理 worktrees/ 目录时不会删到它。
   */
  private async stopAttempt(stop: RemoteStopCommand): Promise<RemoteStopReceipt | undefined> {
    const ensureStopped = this.options.runner.ensureStopped?.bind(this.options.runner);
    if (!ensureStopped) return undefined;
    const running = this.running.get(stop.key);
    if (running) { running.abort.abort(); await running.done; }
    await ensureStopped(stop.key);
    const worktree = join(this.options.dataDir, 'worktrees', stop.workItemId, stop.key);
    let dirty = false;
    let head: string | undefined;
    let recoveryPath: string | undefined;
    const recovery = join(this.options.dataDir, 'recovery', stop.workItemId, stop.key);
    await this.withMirror(stop.projectId, async () => {
      if (existsSync(join(recovery, 'worktree'))) {
        dirty = true;
        recoveryPath = join(recovery, 'worktree');
      } else if (existsSync(worktree)) {
        try {
          const snapshot = await this.options.runner.readGit(worktree, '', '');
          head = snapshot.head;
          dirty = snapshot.preserve;
        } catch { dirty = true; } // 无法识别的旧布局也完整保留。
        if (!dirty) return;
        await mkdir(recovery, { recursive: true, mode: 0o700 });
        recoveryPath = join(recovery, 'worktree');
        await rename(worktree, recoveryPath);
        await writeFile(join(recovery, 'recovery.json'), `${JSON.stringify({ key: stop.key, workItemId: stop.workItemId, head, originalWorktree: worktree, preservedWorktree: recoveryPath, createdAt: new Date().toISOString() }, null, 2)}\n`, { mode: 0o600 });
      }
    });
    const receipt: RemoteStopReceipt = { controlVersion: stop.controlVersion, dirty, ...(recoveryPath ? { recoveryPath } : {}), ...(head ? { head } : {}) };
    const path = this.receiptPath(stop.key);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, JSON.stringify(receipt), { mode: 0o600 });
    return receipt;
  }

  private buffer(attempt: RunningAttempt, line: RemoteLogLine): void {
    const bytes = Buffer.byteLength(JSON.stringify(line)) + 1;
    if (line.text.length > MAX_WORKER_LOG_LINE_CHARS || bytes > LOG_BYTES_PER_HEARTBEAT
      || attempt.lines.length >= MAX_BUFFERED_LINES || attempt.bufferedBytes + bytes > MAX_BUFFERED_LOG_BYTES) {
      attempt.logIncomplete = true;
      return;
    }
    attempt.lines.push({ line, bytes });
    attempt.bufferedBytes += bytes;
  }

  /** 执行一次尝试：同步代码 → 运行容器 → 上传结果 */
  private async execute(attempt: RunningAttempt): Promise<void> {
    const { assignment, abort } = attempt;
    let result: { exitCode: number; dirty?: boolean; modified?: string[]; error?: string };
    /** 被中止且不是因为核心拒收日志（作废、停机）：什么都不再上报 */
    const dropped = () => abort.signal.aborted && !attempt.rejected;
    try {
      const { mirror, worktree } = await this.prepare(assignment);
      // 准备代码期间被作废或停机：不再启动容器（中止信号已经发过，容器收不到）
      if (abort.signal.aborted) throw new Error('尝试已中止');
      const exitCode = await this.options.runner.run({
        name: `aos-${assignment.key}`, spec: assignment.spec, worktree, signal: abort.signal,
        onLine: line => this.buffer(attempt, line),
      });
      // 把容器退出前的最后几行日志先送到，再上报结果
      const state = await inspectWorkerRepo(this.options.runner.readGit, join(this.options.dataDir, GIT_TEMP_DIR), mirror, worktree, assignment.baseCommit);
      if (!state.containsBase) throw new Error('远端工作区历史已改写，请核对基准提交');
      if (exitCode === 0 && !attempt.logIncomplete && state.head !== assignment.baseCommit) await this.uploadBundle(assignment, mirror, state.head);
      result = { exitCode, dirty: state.dirty, modified: state.modified.filter(p => p.length <= 4_096).slice(0, 1_000) };
    } catch (error) {
      if (dropped()) return;
      result = { exitCode: -1, error: `远端执行失败：${(error as Error).message}` };
    }
    while (!abort.signal.aborted && (attempt.lines.length || this.outbound?.attempts.some(report => report.key === assignment.key && report.batch !== undefined))) {
      if (!await this.heartbeat()) await new Promise(resolve => setTimeout(resolve, Math.min(this.heartbeatMs, 1000)));
    }
    if (dropped()) return;
    try {
      if (attempt.rejected) result = { exitCode: -1, error: `核心拒收了这次尝试的日志，已终止容器：${attempt.rejected}` };
      else if (attempt.logIncomplete) result.error = '远端日志超出缓冲或单行上限，结论不完整；请减少输出后重试';
      await this.json('POST', `/worker/v1/attempts/${assignment.key}/result`, { ...result, lastBatch: attempt.lastBatch });
      this.log(`已上报 ${assignment.key}（退出码 ${result.exitCode}）`);
    } catch (error) {
      this.log(`上报 ${assignment.key} 失败：${(error as Error).message}`);
    }
  }

  /**
   * 准备代码：拉取核心的增量 bundle 进缓存镜像，再为这次尝试新建 worktree。
   * 同一工作项旧尝试的 worktree 先移除（一条分支同时只能有一个 worktree）。
   */
  private async prepare(assignment: RemoteAssignment): Promise<{ mirror: string; worktree: string }> {
    const mirror = join(this.options.dataDir, 'isolated-mirrors', `${assignment.projectId}.git`);
    const itemDir = join(this.options.dataDir, 'worktrees', assignment.workItemId);
    const worktree = join(itemDir, assignment.key);
    await this.withMirror(assignment.projectId, async () => {
      if (!existsSync(mirror)) {
        await mkdir(mirror, { recursive: true });
        await git(mirror, ['init', '--quiet', '--bare']);
      }
      if (!(await git(mirror, ['cat-file', '-e', `${assignment.baseCommit}^{commit}`]).then(() => true, () => false))) {
        const haves = (await git(mirror, ['for-each-ref', '--format=%(objectname)'])).split('\n').filter(Boolean);
        const bundle = join(this.options.dataDir, 'bundles', `${assignment.key}-base.bundle`);
        await mkdir(join(this.options.dataDir, 'bundles'), { recursive: true });
        const received = await this.download(`/worker/v1/attempts/${assignment.key}/bundle?have=${[...new Set(haves)].join(',')}`, bundle);
        if (received) {
          try {
            await git(mirror, ['bundle', 'verify', '--quiet', bundle]);
            await git(mirror, ['fetch', '--quiet', '--no-tags', bundle, '+refs/heads/*:refs/remotes/core/*']);
          } finally {
            await rm(bundle, { force: true });
          }
        }
        await git(mirror, ['cat-file', '-e', `${assignment.baseCommit}^{commit}`]).catch(() => {
          throw new Error(`拿不到基准提交 ${assignment.baseCommit.slice(0, 8)}`);
        });
      }
      await mkdir(itemDir, { recursive: true });
      for (const old of await readdir(itemDir)) {
        const previous = join(itemDir, old);
        const snapshot = await this.options.runner.readGit(previous, '', '').catch(() => undefined);
        // 被忽略的文件（node_modules 等）可以重新生成，只为未提交的改动保留旧目录
        if (snapshot && !snapshot.dirty && snapshot.head === assignment.baseCommit) {
          await rm(previous, { recursive: true, force: true });
        } else {
          const recovery = join(this.options.dataDir, 'recovery', assignment.workItemId, old);
          await mkdir(recovery, { recursive: true, mode: 0o700 });
          await rename(previous, join(recovery, 'worktree'));
        }
      }
      await createWorkerRepo(worktree, mirror, assignment.branch, assignment.baseCommit);
    });
    return { mirror: await realpath(mirror), worktree: await realpath(worktree) };
  }

  /** 把「基准提交..HEAD」打成 bundle 上传 */
  private async uploadBundle(assignment: RemoteAssignment, mirror: string, head: string): Promise<void> {
    const ref = resultRef(assignment.key);
    const bundle = join(this.options.dataDir, 'bundles', `${assignment.key}-result.bundle`);
    await mkdir(join(this.options.dataDir, 'bundles'), { recursive: true });
    await this.withMirror(assignment.projectId, async () => {
      await git(mirror, ['update-ref', ref, head]);
      await git(mirror, ['bundle', 'create', bundle, ref, `^${assignment.baseCommit}`]);
    });
    try {
      const { size } = await stat(bundle);
      await this.send('PUT', `/worker/v1/attempts/${assignment.key}/bundle`, { 'content-type': 'application/octet-stream', 'content-length': String(size) }, createReadStream(bundle));
    } finally {
      await rm(bundle, { force: true });
      await git(mirror, ['update-ref', '-d', ref]).catch(() => undefined);
    }
  }

  private withMirror<T>(projectId: string, task: () => Promise<T>): Promise<T> {
    const previous = this.mirrorLocks.get(projectId) ?? Promise.resolve();
    const next = previous.then(task, task);
    this.mirrorLocks.set(projectId, next.catch(() => undefined));
    return next;
  }

  // —— 与核心通信 ——

  private requestOptions(method: string, path: string, headers: Record<string, string> = {}): { url: URL; options: RequestOptions } {
    const url = new URL(path, `${this.options.coreUrl.replace(/\/+$/, '')}/`);
    return {
      url,
      options: {
        method,
        headers: { authorization: `Bearer ${this.options.credential}`, ...headers },
        ...(this.ca && url.protocol === 'https:' ? { ca: this.ca } : {}),
        timeout: 120_000,
      },
    };
  }

  /** 发请求；body 为可读流时原样上传 */
  private send(method: string, path: string, headers: Record<string, string>, body?: string | NodeJS.ReadableStream): Promise<IncomingMessage> {
    const { url, options } = this.requestOptions(method, path, headers);
    const send = url.protocol === 'https:' ? httpsRequest : httpRequest;
    return new Promise((resolve, reject) => {
      const req = send(url, options, async res => {
        if ((res.statusCode ?? 0) >= 400) {
          let text = '';
          try { for await (const chunk of res) text += chunk; } catch (error) { return reject(error); }
          let message = text;
          try { message = (JSON.parse(text) as { error?: string }).error ?? text; } catch { /* 原样展示 */ }
          return reject(new CoreError(res.statusCode ?? 0, message || `核心返回 ${res.statusCode}`));
        }
        resolve(res);
      });
      req.on('timeout', () => req.destroy(new Error('请求超时')));
      req.on('error', reject);
      if (body === undefined) req.end();
      else if (typeof body === 'string') req.end(body);
      else body.pipe(req);
    });
  }

  private async json<T = unknown>(method: string, path: string, body: unknown): Promise<T> {
    const payload = JSON.stringify(body);
    const res = await this.send(method, path, { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(payload)) }, payload);
    let text = '';
    for await (const chunk of res) text += chunk;
    return (text ? JSON.parse(text) : {}) as T;
  }

  /** 下载到文件；204（没有需要的内容）时返回 false */
  private async download(path: string, target: string): Promise<boolean> {
    const res = await this.send('GET', path, {});
    if (res.statusCode === 204) { res.resume(); return false; }
    await pipeline(res, createWriteStream(target, { mode: 0o600 }));
    return true;
  }

  /** 在本机监听给网关转发的端口：每个连接经隧道回到核心对应的代理 */
  private listen(port: number, target: 'model' | 'egress'): Promise<void> {
    const server = createServer(client => this.tunnel(client, target));
    this.listeners.push(server);
    return new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, this.options.listenHost, () => {
        server.off('error', reject);
        this.tunnelPorts[target] = (server.address() as { port: number }).port;
        resolve();
      });
    });
  }

  private tunnel(client: Socket, target: 'model' | 'egress'): void {
    this.clients.add(client);
    client.once('close', () => this.clients.delete(client));
    client.pause();
    const { url, options } = this.requestOptions('GET', `/worker/v1/tunnel/${target}`, { connection: 'Upgrade', upgrade: TUNNEL_PROTOCOL });
    const send = url.protocol === 'https:' ? httpsRequest : httpRequest;
    const req = send(url, { ...options, timeout: 30_000 });
    req.on('upgrade', (_res, upstream, head) => {
      if (head.length) client.write(head);
      upstream.pipe(client).pipe(upstream);
      client.resume();
      const close = () => { upstream.destroy(); client.destroy(); };
      upstream.on('error', close);
      client.on('error', close);
      upstream.on('close', close);
      client.on('close', close);
    });
    req.on('response', res => { res.resume(); client.destroy(); });
    req.on('timeout', () => req.destroy());
    req.on('error', () => client.destroy());
    client.on('error', () => req.destroy());
    req.end();
  }
}
