/**
 * 受控本机 CLI 安装编排器（Agent 接入中心「下载并启用」闭环）。
 *
 * 安全与稳定性边界：
 * - 严格白名单查表：仅执行 `AgentCatalog` 内置声明的官方 `installHint.command`，绝不接受前端传入任意 shell 命令；
 * - 仅允许桌面端管理员调用（移动端令牌由 http.ts `isDeviceAllowedRoute` 机械拦截 403 DESKTOP_ONLY）；
 * - 按 engine 串行防重入、自动剥离 ANSI 并脱敏日志、带超时保护与可取消控制；
 * - 优先使用 node-pty 流式捕获输出，不可用时自动降级 child_process.spawn；
 * - 安装退出码为 0 后通过 `onSucceeded` 回调触发自动扫描探测与启用。
 */
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { accessSync, constants as fsConstants } from 'node:fs';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import type { IPty } from 'node-pty';
import { AgentCatalog, DEFAULT_AGENT_CATALOG, type AgentLaunchSpec, type EngineId } from './engines/index.js';
import { EngineAccountError } from './engine-account-registry.js';
import { withSystemProxyEnv } from './system-proxy.js';

export type InstallManagerKind = 'npm' | 'brew' | 'uv' | 'sh' | 'cli';
export type CliInstallStatus = 'running' | 'verifying' | 'succeeded' | 'failed' | 'cancelled';

export interface InstallPrereqStatus {
  manager: InstallManagerKind;
  binary: string;
  available: boolean;
  binaryPath?: string;
  detail: string;
}

export interface CliInstallSessionView {
  installId: string;
  engine: EngineId;
  displayName: string;
  command: string;
  manager: InstallManagerKind;
  status: CliInstallStatus;
  stage: string;
  outputTail: string;
  exitCode?: number;
  error?: string;
  installedVersion?: string;
  selectedPath?: string;
  authHint?: { command?: string; note: string };
  startedAt: string;
  finishedAt?: string;
}

export interface CliInstallSpawnHandle {
  onData: (cb: (chunk: string) => void) => void;
  onExit: (cb: (exitCode: number) => void) => void;
  kill: () => void;
}

export interface CliInstallVerifyResult {
  installed: boolean;
  selectedPath?: string;
  version?: string;
  note?: string;
}

export interface CliInstallManagerOptions {
  catalog?: AgentCatalog;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  /** 可选自定义命令执行器（便于单元测试注入，避免触网） */
  spawnRunner?: (input: {
    engine: EngineId;
    command: string;
    binary: string;
    args: string[];
    useShell: boolean;
    env: NodeJS.ProcessEnv;
  }) => CliInstallSpawnHandle;
  /** 退出码 0 后的扫描探测与自动启用回调 */
  onSucceeded?: (engine: EngineId, ctx: { isCancelled: () => boolean }) => Promise<CliInstallVerifyResult>;
}

interface InternalInstallSession {
  view: CliInstallSessionView;
  handle?: CliInstallSpawnHandle;
  timer?: ReturnType<typeof setTimeout>;
  rawOutput: string;
}

const DEFAULT_INSTALL_TIMEOUT_MS = 10 * 60_000;
const MAX_OUTPUT_CHARS = 24_000;
const MAX_RETAINED_SESSIONS = 30;
const OSC_ESCAPE_RE = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g;
const ANSI_ESCAPE_RE = /\x1b\[[0-9;?]*[ -/]*[@-~]/g;
const SHELL_META_RE = /[|&;<>`$()]/;

function stripAnsi(raw: string): string {
  return raw
    .replace(OSC_ESCAPE_RE, '')
    .replace(ANSI_ESCAPE_RE, '')
    .replace(/\x07/g, '');
}

function redactInstallOutput(raw: string): string {
  return raw
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer ***')
    .replace(/\b(?:sk|rk|pk|ak|ghp|gho|glpat|npm_|AIza)[A-Za-z0-9_-]{8,}\b/g, '***')
    .replace(/((?:api[_-]?key|token|secret|password|authorization)\s*[:=]\s*)(["']?)[^\s"',;}{]+(\2)/gi, '$1$2***$3');
}

function formatInstallOutputTail(raw: string): string {
  const safe = redactInstallOutput(stripAnsi(raw).replace(/\r\n?/g, '\n')).trim();
  return safe.length > MAX_OUTPUT_CHARS ? safe.slice(-MAX_OUTPUT_CHARS) : safe;
}

function isExecutableFile(path: string): boolean {
  try {
    accessSync(path, fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export function buildInstallSearchDirs(env: NodeJS.ProcessEnv = process.env): string[] {
  const home = env.HOME || homedir();
  const rawPath = (env.PATH ?? '').split(delimiter).filter(Boolean);
  const execDir = process.execPath ? dirname(process.execPath) : '';
  const extra = [
    execDir,
    '/opt/homebrew/bin',
    '/opt/homebrew/sbin',
    '/usr/local/bin',
    join(home, '.local', 'bin'),
    join(home, '.cargo', 'bin'),
    join(home, '.npm-global', 'bin'),
    join(home, '.volta', 'bin'),
    join(home, '.bun', 'bin'),
    '/usr/bin',
    '/bin',
  ].filter(Boolean);
  return [...new Set([...rawPath, ...extra])];
}

export function resolveExecutableOnHost(binary: string, env: NodeJS.ProcessEnv = process.env): string | undefined {
  const clean = binary.trim();
  if (!clean) return undefined;
  if (clean.includes('/')) return isExecutableFile(clean) ? clean : undefined;
  for (const dir of buildInstallSearchDirs(env)) {
    const candidate = join(dir, clean);
    if (isExecutableFile(candidate)) return candidate;
  }
  return undefined;
}

export function classifyInstallCommand(command: string): { manager: InstallManagerKind; binary: string } {
  const trimmed = command.trim();
  const firstToken = trimmed.split(/\s+/)[0] ?? '';
  if (firstToken === 'npm' || firstToken === 'npx') return { manager: 'npm', binary: firstToken };
  if (firstToken === 'brew') return { manager: 'brew', binary: 'brew' };
  if (firstToken === 'uv' || firstToken === 'uvx') return { manager: 'uv', binary: firstToken };
  if (firstToken === 'curl') return { manager: 'sh', binary: 'curl' };
  return { manager: 'cli', binary: firstToken || 'sh' };
}

export function detectInstallPrereq(
  command: string,
  env: NodeJS.ProcessEnv = process.env,
  cache?: Map<string, string | null>,
): InstallPrereqStatus {
  const { manager, binary } = classifyInstallCommand(command);
  let resolved: string | undefined;
  if (cache?.has(binary)) {
    resolved = cache.get(binary) ?? undefined;
  } else {
    resolved = resolveExecutableOnHost(binary, env);
    cache?.set(binary, resolved ?? null);
  }
  const available = Boolean(resolved);
  const detail = available
    ? `${binary} 已就绪`
    : manager === 'brew'
      ? '未检测到 Homebrew（brew），请先安装 Homebrew'
      : manager === 'uv'
        ? '未检测到 uv，请先安装 uv（brew install uv）'
        : manager === 'npm'
          ? '未检测到 npm，请先安装 Node.js / npm'
          : `未检测到 ${binary}，请确认本机已安装`;
  return {
    manager,
    binary,
    available,
    ...(resolved ? { binaryPath: resolved } : {}),
    detail,
  };
}

function splitSimpleCommand(raw: string): string[] {
  const out: string[] = [];
  let cur = '';
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (quote) {
      if (ch === quote) quote = null;
      else cur += ch;
      continue;
    }
    if (ch === '"' || ch === "'") { quote = ch; continue; }
    if (/\s/.test(ch)) {
      if (cur) { out.push(cur); cur = ''; }
      continue;
    }
    cur += ch;
  }
  if (cur) out.push(cur);
  return out;
}

function defaultSpawnInstall(input: {
  command: string;
  binary: string;
  args: string[];
  useShell: boolean;
  env: NodeJS.ProcessEnv;
}): CliInstallSpawnHandle {
  const execBin = input.useShell ? '/bin/sh' : input.binary;
  const execArgs = input.useShell ? ['-c', input.command] : input.args;

  // Prefer node-pty for unbuffered progress output; fall back to child_process.spawn
  try {
    const req = createRequire(import.meta.url);
    const pty = req('node-pty') as typeof import('node-pty');
    const term: IPty = pty.spawn(execBin, execArgs, {
      name: 'xterm-256color',
      cols: 120,
      rows: 32,
      cwd: input.env.HOME || homedir(),
      env: input.env as Record<string, string>,
    });
    return {
      onData: cb => { term.onData(cb); },
      onExit: cb => { term.onExit(({ exitCode }) => cb(typeof exitCode === 'number' ? exitCode : 1)); },
      kill: () => {
        try {
          if (typeof term.pid === 'number' && term.pid > 0) process.kill(-term.pid, 'SIGTERM');
        } catch { /* ignore */ }
        try { term.kill(); } catch { /* ignore */ }
      },
    };
  } catch {
    const child = spawn(execBin, execArgs, {
      cwd: input.env.HOME || homedir(),
      env: input.env,
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: true,
    });
    const dataListeners: Array<(chunk: string) => void> = [];
    const exitListeners: Array<(code: number) => void> = [];
    let exited = false;
    const emitData = (buf: Buffer | string) => {
      const str = typeof buf === 'string' ? buf : buf.toString('utf8');
      for (const cb of dataListeners) cb(str);
    };
    const emitExit = (code: number) => {
      if (exited) return;
      exited = true;
      for (const cb of exitListeners) cb(code);
    };
    child.stdout?.on('data', emitData);
    child.stderr?.on('data', emitData);
    child.on('error', err => {
      emitData(`${err.message}\n`);
      emitExit(1);
    });
    child.on('close', code => emitExit(typeof code === 'number' ? code : 1));
    return {
      onData: cb => { dataListeners.push(cb); },
      onExit: cb => { exitListeners.push(cb); },
      kill: () => {
        try {
          if (child.pid) process.kill(-child.pid, 'SIGTERM');
          else child.kill('SIGTERM');
        } catch {
          try { child.kill('SIGKILL'); } catch { /* ignore */ }
        }
      },
    };
  }
}

export class CliInstallManager {
  private readonly catalog: AgentCatalog;
  private readonly baseEnv: NodeJS.ProcessEnv;
  private readonly timeoutMs: number;
  private readonly spawnRunner?: CliInstallManagerOptions['spawnRunner'];
  private readonly onSucceeded?: CliInstallManagerOptions['onSucceeded'];
  private readonly sessions = new Map<string, InternalInstallSession>();

  constructor(options: CliInstallManagerOptions = {}) {
    this.catalog = options.catalog ?? DEFAULT_AGENT_CATALOG;
    this.baseEnv = options.env ?? process.env;
    this.timeoutMs = Math.max(5_000, Math.min(options.timeoutMs ?? DEFAULT_INSTALL_TIMEOUT_MS, 30 * 60_000));
    this.spawnRunner = options.spawnRunner;
    this.onSucceeded = options.onSucceeded;
  }

  /** 查找当前正在安装中的指定引擎会话 */
  getActiveForEngine(engine: EngineId): CliInstallSessionView | undefined {
    for (const entry of this.sessions.values()) {
      if (entry.view.engine === engine && (entry.view.status === 'running' || entry.view.status === 'verifying')) {
        return { ...entry.view };
      }
    }
    return undefined;
  }

  /** 返回当前所有正在运行或验证中的安装会话（供 catalog 附加状态） */
  listActive(): CliInstallSessionView[] {
    const out: CliInstallSessionView[] = [];
    for (const entry of this.sessions.values()) {
      if (entry.view.status === 'running' || entry.view.status === 'verifying') {
        out.push({ ...entry.view });
      }
    }
    return out;
  }

  getSession(installId: string): CliInstallSessionView | undefined {
    const entry = this.sessions.get(installId);
    return entry ? { ...entry.view } : undefined;
  }

  private pruneOldSessions(): void {
    if (this.sessions.size <= MAX_RETAINED_SESSIONS) return;
    const finished = [...this.sessions.entries()]
      .filter(([, s]) => s.view.status !== 'running' && s.view.status !== 'verifying')
      .sort((a, b) => Date.parse(a[1].view.startedAt) - Date.parse(b[1].view.startedAt));
    while (this.sessions.size > MAX_RETAINED_SESSIONS && finished.length) {
      const [oldestId] = finished.shift()!;
      this.sessions.delete(oldestId);
    }
  }

  /** 启动受控白名单安装会话；若该引擎正在安装中则幂等返回现有会话 */
  startInstall(
    engine: EngineId,
    options: { onSucceeded?: (engine: EngineId, ctx: { isCancelled: () => boolean }) => Promise<CliInstallVerifyResult> } = {},
  ): CliInstallSessionView {
    const existing = this.getActiveForEngine(engine);
    if (existing) return existing;

    const spec: AgentLaunchSpec | undefined = this.catalog.get(engine);
    if (!spec || spec.source === 'custom') {
      throw new EngineAccountError(404, `仅支持对内置目录中的官方 Agent 发起应用内安装：${engine}`);
    }
    const command = spec.meta.installHint?.command?.trim();
    if (!command) {
      throw new EngineAccountError(400, `${spec.meta.displayName} 未声明官方安装命令`);
    }

    const prereq = detectInstallPrereq(command, this.baseEnv);
    if (!this.spawnRunner && !prereq.available) {
      throw new EngineAccountError(409, prereq.detail);
    }

    const useShell = SHELL_META_RE.test(command);
    const parts = useShell ? [] : splitSimpleCommand(command);
    const resolvedBin = useShell ? '/bin/sh' : (prereq.binaryPath ?? parts[0] ?? prereq.binary);
    const args = useShell ? ['-c', command] : parts.slice(1);

    const searchPath = buildInstallSearchDirs(this.baseEnv).join(delimiter);
    const mergedEnv = withSystemProxyEnv({
      ...this.baseEnv,
      PATH: searchPath,
      CI: '1',
      NO_COLOR: '1',
      HOMEBREW_NO_AUTO_UPDATE: this.baseEnv.HOMEBREW_NO_AUTO_UPDATE ?? '1',
    });

    const installId = `inst_${randomUUID().slice(0, 12)}`;
    const nowIso = new Date().toISOString();
    const internal: InternalInstallSession = {
      rawOutput: `$ ${command}\n`,
      view: {
        installId,
        engine: spec.id,
        displayName: spec.meta.displayName,
        command,
        manager: prereq.manager,
        status: 'running',
        stage: `正在通过 ${prereq.binary} 安装 ${spec.meta.displayName}…`,
        outputTail: `$ ${command}`,
        ...(spec.meta.authHint ? { authHint: spec.meta.authHint } : {}),
        startedAt: nowIso,
      },
    };
    this.sessions.set(installId, internal);
    this.pruneOldSessions();

    const finishWithError = (message: string, exitCode?: number) => {
      if (internal.timer) { clearTimeout(internal.timer); internal.timer = undefined; }
      if (internal.view.status === 'cancelled' || internal.view.status === 'succeeded') return;
      internal.view.status = 'failed';
      internal.view.stage = '安装失败';
      internal.view.error = message;
      if (exitCode !== undefined) internal.view.exitCode = exitCode;
      internal.view.finishedAt = new Date().toISOString();
      internal.handle = undefined;
    };

    try {
      const handle = this.spawnRunner
        ? this.spawnRunner({
          engine: spec.id,
          command,
          binary: resolvedBin,
          args,
          useShell,
          env: mergedEnv,
        })
        : defaultSpawnInstall({
          command,
          binary: resolvedBin,
          args,
          useShell,
          env: mergedEnv,
        });
      internal.handle = handle;

      internal.timer = setTimeout(() => {
        if (internal.view.status !== 'running') return;
        try { internal.handle?.kill(); } catch { /* ignore */ }
        finishWithError(`安装超时（>${Math.round(this.timeoutMs / 60_000)} 分钟），已中止进程`);
      }, this.timeoutMs);

      handle.onData(chunk => {
        if (internal.view.status !== 'running') return;
        internal.rawOutput += chunk;
        if (internal.rawOutput.length > MAX_OUTPUT_CHARS * 2) {
          internal.rawOutput = internal.rawOutput.slice(-MAX_OUTPUT_CHARS * 2);
        }
        internal.view.outputTail = formatInstallOutputTail(internal.rawOutput);
      });

      handle.onExit(code => {
        if (internal.timer) { clearTimeout(internal.timer); internal.timer = undefined; }
        internal.handle = undefined;
        if (internal.view.status === 'cancelled') return;
        internal.view.exitCode = code;
        if (code !== 0) {
          finishWithError(`安装命令退出异常（exit ${code}），请查看下方日志`, code);
          return;
        }
        internal.view.status = 'verifying';
        internal.view.stage = '安装完成，正在探测 CLI 并启用…';
        const verifier = options.onSucceeded ?? this.onSucceeded;
        if (!verifier) {
          internal.view.status = 'succeeded';
          internal.view.stage = '已完成安装并启用';
          internal.view.finishedAt = new Date().toISOString();
          return;
        }
        void verifier(spec.id, { isCancelled: () => internal.view.status === 'cancelled' }).then(result => {
          if (internal.view.status === 'cancelled') return;
          if (result.selectedPath) internal.view.selectedPath = result.selectedPath;
          if (result.version) internal.view.installedVersion = result.version;
          internal.view.status = 'succeeded';
          internal.view.stage = result.installed
            ? `已安装${result.version ? ` v${result.version}` : ''} 并自动启用`
            : (result.note || '安装命令已退出 0，请点击「扫描本机」或在命令覆盖中指定路径');
          internal.view.finishedAt = new Date().toISOString();
        }).catch(err => {
          finishWithError(`安装后自动探测启用失败：${err instanceof Error ? err.message : String(err)}`, 0);
        });
      });
    } catch (err) {
      finishWithError(`启动安装进程失败：${err instanceof Error ? err.message : String(err)}`);
    }

    return { ...internal.view };
  }

  cancelInstall(installId: string): CliInstallSessionView {
    const internal = this.sessions.get(installId);
    if (!internal) {
      throw new EngineAccountError(404, `安装会话不存在：${installId}`);
    }
    if (internal.view.status === 'running' || internal.view.status === 'verifying') {
      if (internal.timer) { clearTimeout(internal.timer); internal.timer = undefined; }
      internal.view.status = 'cancelled';
      internal.view.stage = '已取消安装';
      internal.view.finishedAt = new Date().toISOString();
      try { internal.handle?.kill(); } catch { /* ignore */ }
      internal.handle = undefined;
    }
    return { ...internal.view };
  }

  stopAll(): void {
    for (const internal of this.sessions.values()) {
      if (internal.timer) { clearTimeout(internal.timer); internal.timer = undefined; }
      try { internal.handle?.kill(); } catch { /* ignore */ }
      internal.handle = undefined;
    }
  }
}
