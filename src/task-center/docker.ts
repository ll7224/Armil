/**
 * Docker 命令行封装 (Docker CLI)
 *
 * 只依赖兼容 Docker 的 `docker` 命令（Docker Desktop / OrbStack / Colima 均可），不绑定具体产品。
 * 所有调用都用 execFile / spawn 传参数数组，不经过 shell，避免拼接注入。
 */
import { execFile, spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';

/**
 * 自检的重试：Docker Desktop 偶尔对存在的镜像返回 No such image（完整测试并发时会连续十几秒），
 * 失败时间隔 2 秒重试，共 5 次再判定不可用。
 */
const IMAGE_CHECK_ATTEMPTS = 5;
const IMAGE_CHECK_DELAY_MS = 2_000;

/** docker 命令执行结果 */
export interface DockerResult {
  code: number;
  stdout: string;
  stderr: string;
}

/** 通过标签找到的容器 */
export interface LabeledContainer {
  id: string;
  name: string;
  /** docker 的状态：running / exited / created 等 */
  state: string;
}

/** docker run 的参数 */
export interface RunSpec {
  name: string;
  image: string;
  /** 容器标签；用于重启后按标签找回容器 */
  labels: Record<string, string>;
  /** 宿主路径 → 容器路径 的挂载，按用途选择读写权限 */
  mounts: Array<{ host: string; container: string; readOnly?: boolean }>;
  privateRelay?: boolean;
  workdir: string;
  env: Record<string, string>;
  /** 容器内执行的命令与参数 */
  command: string[];
  /** 接入的网络；Worker 只接入 --internal 内部网络 */
  network?: string;
  memory?: string;
  cpus?: string;
  /** 逐项转为 --security-opt；Codex Worker 用它指定自定义 seccomp 与 AppArmor 规则 */
  securityOpts?: string[];
}

export class DockerCli {
  /** @param binary docker 可执行文件，测试或特殊安装时可替换 */
  constructor(private readonly binary = 'docker', private readonly options: { retryDelayMs?: number } = {}) {}

  /** 执行一条 docker 命令并收集输出；不会因非零退出码抛错，由调用方判断 */
  exec(args: string[], timeoutMs = 60_000): Promise<DockerResult> {
    return new Promise(resolve => {
      execFile(this.binary, args, { timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024 }, (error, stdout, stderr) => {
        const code = error ? (typeof (error as { code?: unknown }).code === 'number' ? (error as { code: number }).code : 1) : 0;
        resolve({ code, stdout: String(stdout), stderr: String(stderr || (error && !stderr ? error.message : '')) });
      });
    });
  }

  /**
   * 自检：docker 命令与守护进程都可用、Worker 镜像已构建。
   * @returns 不可用的原因；可用时返回 undefined
   */
  async unavailableReason(image: string): Promise<string | undefined> {
    const version = await this.execWithRetry(['version', '--format', '{{.Server.Version}}']);
    if (version.code !== 0) {
      return `自动执行不可用：未检测到可用的 Docker（${(version.stderr || version.stdout).trim().split('\n')[0] || 'docker 命令不存在'}）`;
    }
    let inspect!: DockerResult;
    const retryDelayMs = this.options.retryDelayMs ?? IMAGE_CHECK_DELAY_MS;
    for (let attempt = 1; attempt <= IMAGE_CHECK_ATTEMPTS; attempt++) {
      if (attempt > 1) await new Promise(resolve => setTimeout(resolve, retryDelayMs));
      inspect = await this.exec(['image', 'inspect', image, '--format', '{{.Id}}'], 15_000);
      if (inspect.code === 0 || await this.listedImage(image)) return undefined;
    }
    // 带上 docker 的原始报错，便于区分「镜像确实没构建」与「Docker 一时查不到」
    const detail = (inspect.stderr || inspect.stdout).trim().split('\n')[0];
    return `自动执行不可用：Worker 镜像 ${image} 不存在，请先运行 pnpm center:worker-image${detail ? `（docker：${detail}）` : ''}`;
  }

  /** 宿主机 Docker 是否启用了 AppArmor（Ubuntu / Debian 等 Linux 常见，Docker Desktop 没有）；查到后缓存 */
  private appArmor?: boolean;

  /**
   * 宿主机 Docker 是否启用了 AppArmor：启用时容器默认套 docker-default，Codex 容器要换成专用规则。
   * docker info 失败时按未启用处理、不缓存，下次再查。
   */
  async appArmorEnabled(): Promise<boolean> {
    if (this.appArmor !== undefined) return this.appArmor;
    const info = await this.exec(['info', '--format', '{{json .SecurityOptions}}'], 15_000);
    if (info.code !== 0) return false;
    return this.appArmor = info.stdout.includes('name=apparmor');
  }

  /**
   * 用 docker image ls 确认镜像是否存在。Docker Desktop（containerd 镜像存储）有时对存在的镜像按标签 inspect
   * 持续返回 No such image，而 image ls 能列出、docker run 也能正常启动它；只要 ls 能列出就视为存在。
   */
  private async listedImage(image: string): Promise<boolean> {
    const listed = await this.exec(['image', 'ls', '--quiet', image], 15_000);
    return listed.code === 0 && listed.stdout.trim() !== '';
  }

  /**
   * 自检用：失败时间隔重试。Docker Desktop（containerd 镜像存储）偶尔会对存在的镜像返回 No such image，
   * 只查一次会把短暂抖动误判成「自动执行不可用」。
   */
  private async execWithRetry(args: string[], attempts = IMAGE_CHECK_ATTEMPTS, delayMs = this.options.retryDelayMs ?? IMAGE_CHECK_DELAY_MS): Promise<DockerResult> {
    let result = await this.exec(args, 15_000);
    for (let attempt = 1; attempt < attempts && result.code !== 0; attempt++) {
      await new Promise(resolve => setTimeout(resolve, delayMs));
      result = await this.exec(args, 15_000);
    }
    return result;
  }

  /** 以后台方式启动容器，返回容器 id；不加 --rm，以便结束后读取退出码 */
  async runDetached(spec: RunSpec): Promise<string> {
    const args = ['run', '-d', '--name', spec.name, '--workdir', spec.workdir];
    for (const [key, value] of Object.entries(spec.labels)) args.push('--label', `${key}=${value}`);
    for (const mount of spec.mounts) args.push('--volume', `${mount.host}:${mount.container}${mount.readOnly ? ":ro" : ""}`);
    for (const [key, value] of Object.entries(spec.env)) args.push('--env', `${key}=${value}`);
    if (spec.memory) args.push('--memory', spec.memory);
    if (spec.cpus) args.push('--cpus', spec.cpus);
    if (spec.network) args.push('--network', spec.network);
    for (const option of spec.securityOpts ?? []) args.push('--security-opt', option);
    if (spec.privateRelay) {
      if (spec.command[0] !== 'agent-os-relay' || spec.command[1] !== '/agent-os/control' || spec.command[2] !== '--' || !spec.command[3]) throw new Error('接管需要隔离输入转发器');
      args.push('--user', '0:0', '--cap-drop=ALL', '--cap-add=SETUID', '--cap-add=SETGID', '--cap-add=DAC_OVERRIDE', '--cap-add=KILL',
        '--security-opt=no-new-privileges', '--tmpfs', '/agent-os/control:mode=0700,uid=0,gid=0', '--entrypoint', '/usr/local/bin/node',
        spec.image, '/usr/local/lib/agent-os/relay.cjs', ...spec.command.slice(1));
    } else args.push(spec.image, ...spec.command);
    const result = await this.exec(args);
    if (result.code !== 0) {
      // 指定的 AppArmor 规则没载入时，runc 只报「unable to apply apparmor profile」，看不出缺的是哪条规则
      const appArmor = spec.securityOpts?.find(option => option.startsWith('apparmor='))?.slice('apparmor='.length);
      const hint = appArmor && /apparmor/i.test(result.stderr)
        ? `（宿主机还没载入 AppArmor 规则 ${appArmor}，安装方法见 docs/deployment.md「Linux 上的 Codex」）` : '';
      throw new Error(`启动容器失败${hint}：${result.stderr.trim()}`);
    }
    return result.stdout.trim();
  }

  /** 跟随容器日志（从头开始）；容器退出后进程自然结束 */
  followLogs(container: string): ChildProcessWithoutNullStreams {
    return spawn(this.binary, ['logs', '--follow', container], { stdio: ['pipe', 'pipe', 'pipe'] });
  }

  /** 等待容器退出并返回退出码；容器已退出时立即返回 */
  async wait(container: string): Promise<number> {
    const result = await this.exec(['wait', container], 24 * 60 * 60_000);
    if (result.code !== 0) throw new Error(`等待容器失败：${result.stderr.trim()}`);
    return Number(result.stdout.trim());
  }

  /** 强制停止容器（忽略容器已不存在的情况） */
  async kill(container: string): Promise<void> {
    await this.exec(['kill', container]);
  }

  /** 删除容器（忽略容器已不存在的情况） */
  async remove(container: string): Promise<void> {
    await this.exec(['rm', '--force', container]);
  }

  /** 查询容器状态；不存在返回 undefined */
  async state(container: string): Promise<{ state: string; exitCode: number } | undefined> {
    const result = await this.exec(['inspect', container, '--format', '{{.State.Status}} {{.State.ExitCode}}']);
    if (result.code !== 0) return undefined;
    const [state, exitCode] = result.stdout.trim().split(' ');
    return { state, exitCode: Number(exitCode) };
  }

  /** 按标签列出容器（含已退出的） */
  async findByLabel(labels: Record<string, string>): Promise<LabeledContainer[]> {
    const args = ['ps', '--all', '--format', '{{.ID}}\t{{.Names}}\t{{.State}}'];
    for (const [key, value] of Object.entries(labels)) args.push('--filter', `label=${key}=${value}`);
    const result = await this.exec(args);
    if (result.code !== 0) throw new Error(`查询容器失败：${result.stderr.trim()}`);
    return result.stdout.trim().split('\n').filter(Boolean).map(line => {
      const [id, name, state] = line.split('\t');
      return { id, name, state };
    });
  }
}
