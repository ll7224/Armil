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
import { accessSync, constants as fsConstants, existsSync, realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import { basename, delimiter, dirname, isAbsolute, join } from 'node:path';
import type { IPty } from 'node-pty';
import { AgentCatalog, DEFAULT_AGENT_CATALOG, type AgentLaunchSpec, type EngineId } from './engines/index.js';
import { EngineAccountError } from './engine-account-registry.js';
import { buildHostSearchDirs } from './probe-env.js';
import { withSystemProxyEnv } from './system-proxy.js';

export type InstallManagerKind = 'npm' | 'brew' | 'uv' | 'sh' | 'cli';
export type CliInstallStatus = 'running' | 'verifying' | 'succeeded' | 'failed' | 'cancelled';
export type CliInstallAction = 'install' | 'upgrade';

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
  action?: CliInstallAction;
  command: string;
  manager: InstallManagerKind;
  status: CliInstallStatus;
  stage: string;
  outputTail: string;
  exitCode?: number;
  error?: string;
  previousVersion?: string;
  targetVersion?: string;
  installedVersion?: string;
  selectedPath?: string;
  retiredSessions?: number;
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
  retiredSessions?: number;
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
const SAFE_UPGRADE_NPM_RE = /^npm install -g (?:(?:@[a-z0-9._-]+\/)?[a-z0-9][a-z0-9@._+-]*(?:\s+|$))+$/i;
const SAFE_UPGRADE_BREW_RE = /^brew upgrade (?:--cask )?[a-z0-9][a-z0-9@._+-]{0,63}$/i;
const SAFE_UPGRADE_UV_RE = /^uv tool upgrade [a-z0-9][a-z0-9._+-]{0,127}$/i;
const CODEX_STANDALONE_BIN_RE = /\/packages\/standalone\/(?:current|releases\/[^/]+)\/bin\/codex(?:\.exe)?$/i;

function isAllowedUpgradeCommand(
  command: string,
  spec: AgentLaunchSpec,
  verifiedBrewPackage?: string,
  verifiedStandaloneBinary?: string,
): boolean {
  const trimmed = command.trim();
  if (!trimmed) return false;
  if (trimmed === spec.meta.installHint.command?.trim()) return true;
  if (spec.meta.installHint.upgradeCommand && trimmed === spec.meta.installHint.upgradeCommand.trim()) return true;
  if (SHELL_META_RE.test(trimmed)) return false;
  if (spec.id === 'codex' && verifiedStandaloneBinary) {
    const cleanBin = verifiedStandaloneBinary.trim();
    if (cleanBin && !SHELL_META_RE.test(cleanBin)) {
      let resolvedBin = cleanBin;
      try { resolvedBin = realpathSync(cleanBin); } catch { /* mock path in tests */ }
      const standaloneOk = CODEX_STANDALONE_BIN_RE.test(cleanBin.replace(/\\/g, '/'))
        || CODEX_STANDALONE_BIN_RE.test(resolvedBin.replace(/\\/g, '/'));
      const expectedCmd = /\s/.test(cleanBin) ? `"${cleanBin}" update` : `${cleanBin} update`;
      if (standaloneOk && (trimmed === 'codex update' || trimmed === expectedCmd)) {
        return true;
      }
    }
  }
  if (SAFE_UPGRADE_NPM_RE.test(trimmed)) {
    const hintCmd = spec.meta.installHint.command?.trim() ?? '';
    if (!hintCmd.startsWith('npm install -g ')) return false;
    const stripTag = (p: string) => {
      const i = p.lastIndexOf('@');
      return i > 0 ? p.slice(0, i) : p;
    };
    const expected = hintCmd.slice('npm install -g '.length).trim().split(/\s+/).filter(t => t && !t.startsWith('-')).map(stripTag);
    const actual = trimmed.slice('npm install -g '.length).trim().split(/\s+/).filter(t => t && !t.startsWith('-')).map(stripTag);
    return expected.length > 0 && expected.length === actual.length && expected.every((pkg, idx) => pkg === actual[idx]);
  }
  if (SAFE_UPGRADE_UV_RE.test(trimmed)) {
    const hintCmd = spec.meta.installHint.command?.trim() ?? '';
    if (!hintCmd.startsWith('uv tool install ')) return false;
    const expectedPkg = hintCmd.slice('uv tool install '.length).trim().split(/\s+/).find(t => t && !t.startsWith('-'));
    const actualPkg = trimmed.slice('uv tool upgrade '.length).trim();
    return Boolean(expectedPkg) && expectedPkg === actualPkg;
  }
  if (SAFE_UPGRADE_BREW_RE.test(trimmed)) {
    const actualTarget = trimmed.replace(/^brew upgrade (?:--cask )?/i, '').trim();
    const hintCmd = spec.meta.installHint.command?.trim() ?? '';
    const presetTarget = hintCmd.startsWith('brew install ')
      ? hintCmd.slice('brew install '.length).trim().split(/\s+/).find(t => t && !t.startsWith('-'))
      : undefined;
    return Boolean(actualTarget) && (actualTarget === presetTarget || actualTarget === verifiedBrewPackage);
  }
  return false;
}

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

function collapseCarriageReturns(raw: string): string {
  return raw
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map(line => {
      if (!line.includes('\r')) return line;
      const frames = line.split('\r');
      for (let i = frames.length - 1; i >= 0; i--) {
        if (frames[i]!.length > 0) return frames[i]!;
      }
      return '';
    })
    .join('\n');
}

export function formatInstallOutputTail(raw: string): string {
  const safe = redactInstallOutput(collapseCarriageReturns(stripAnsi(raw))).trim();
  return safe.length > MAX_OUTPUT_CHARS ? safe.slice(-MAX_OUTPUT_CHARS) : safe;
}

function diagnoseInstallFailureMessage(verb: string, code: number, outputTail: string, manager: InstallManagerKind): string {
  const resumeHint = manager === 'brew' ? '（Homebrew 支持断点续传）' : '';
  if (/returned error:\s*(?:404|410)\b|HTTP\/[0-9.]+\s+(?:404|410)\b/i.test(outputTail)) {
    return `${verb}命令退出异常（exit ${code}）：上游安装包地址不存在（HTTP 404），可能该版本尚未同步或已下架，详情见下方日志`;
  }
  if (/returned error:\s*(?:403|451)\b|HTTP\/[0-9.]+\s+(?:403|451)\b/i.test(outputTail)) {
    return `${verb}命令退出异常（exit ${code}）：上游拒绝访问（HTTP 403），请确认系统代理已开启且出口地区可用，详情见下方日志`;
  }
  const serverErrMatch = /returned error:\s*(429|5\d\d)\b|HTTP\/[0-9.]+\s+(429|5\d\d)\b/i.exec(outputTail);
  if (serverErrMatch) {
    const httpCode = serverErrMatch[1] ?? serverErrMatch[2];
    return `${verb}命令退出异常（exit ${code}）：上游源服务暂时异常（HTTP ${httpCode}），请稍后重试，详情见下方日志`;
  }
  if (/SSL_ERROR_SYSCALL|SSL_connect|TLS handshake|curl:\s*\((?:35|56|52)\)|Connection reset by peer/i.test(outputTail)) {
    return `${verb}命令退出异常（exit ${code}）：TLS 握手或连接被中断，建议检查或切换代理节点后重试${resumeHint}，详情见下方日志`;
  }
  if (/curl:\s*\((?:28|18|7)\)|Operation timed out|Connection timed out|Failed to connect/i.test(outputTail)) {
    return `${verb}命令退出异常（exit ${code}）：网络连接或下载超时，建议检查网络或代理吞吐后重试${resumeHint}，详情见下方日志`;
  }
  if (/Download failed on Cask|Download failed:\s*https?:\/\//i.test(outputTail)) {
    return `${verb}命令退出异常（exit ${code}）：安装包下载失败${resumeHint}，请查看下方日志确认网络、代理或上游源状态`;
  }
  return `${verb}命令退出异常（exit ${code}），请查看下方日志`;
}

function isExecutableFile(path: string): boolean {
  try {
    accessSync(path, fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export function buildInstallSearchDirs(
  env: NodeJS.ProcessEnv = process.env,
  options: { prependDirs?: readonly string[] } = {},
): string[] {
  return buildHostSearchDirs(env, {
    includeExecDir: true,
    includeSystemFallback: true,
    ...(options.prependDirs?.length ? { prependDirs: options.prependDirs } : {}),
  });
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
        const pid = term.pid;
        try {
          if (typeof pid === 'number' && pid > 0) process.kill(-pid, 'SIGTERM');
        } catch { /* ignore */ }
        try { term.kill(); } catch { /* ignore */ }
        if (typeof pid === 'number' && pid > 0) {
          setTimeout(() => {
            try { process.kill(-pid, 'SIGKILL'); } catch { /* already exited */ }
          }, 1_500).unref();
        }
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
        const pid = child.pid;
        try {
          if (pid) process.kill(-pid, 'SIGTERM');
          else child.kill('SIGTERM');
        } catch {
          try { child.kill('SIGKILL'); } catch { /* ignore */ }
        }
        if (pid) {
          setTimeout(() => {
            try { process.kill(-pid, 'SIGKILL'); } catch { /* already exited */ }
          }, 1_500).unref();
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

  /** 启动受控白名单安装会话；若该引擎正在安装或升级中则幂等返回现有会话 */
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
    if (spec.meta.installHint?.manualOnly) {
      throw new EngineAccountError(400, `${spec.meta.displayName} 暂不支持应用内一键安装，请按官方文档手动安装`);
    }
    const command = spec.meta.installHint?.command?.trim();
    if (!command) {
      throw new EngineAccountError(400, `${spec.meta.displayName} 未声明官方安装命令`);
    }

    return this.launchSession({
      spec,
      action: 'install',
      command,
      onSucceeded: options.onSucceeded,
    });
  }

  /** 启动受控白名单升级会话；与同引擎安装/升级互斥，仅接受校验通过的官方升级命令 */
  startUpgrade(
    engine: EngineId,
    options: {
      command: string;
      previousVersion?: string;
      targetVersion?: string;
      verifiedBrewPackage?: string;
      verifiedStandaloneBinary?: string;
      verifiedNpmBinary?: string;
      preferredBinDir?: string;
      onSucceeded?: (engine: EngineId, ctx: { isCancelled: () => boolean }) => Promise<CliInstallVerifyResult>;
    },
  ): CliInstallSessionView {
    const existing = this.getActiveForEngine(engine);
    if (existing) return existing;

    const spec: AgentLaunchSpec | undefined = this.catalog.get(engine);
    if (!spec || spec.source === 'custom') {
      throw new EngineAccountError(404, `仅支持对内置目录中的官方 Agent 发起应用内升级：${engine}`);
    }
    if (spec.meta.installHint?.manualOnly) {
      throw new EngineAccountError(400, `${spec.meta.displayName} 暂不支持应用内一键升级，请按官方文档手动更新`);
    }
    const command = options.command?.trim();
    if (!command || !isAllowedUpgradeCommand(command, spec, options.verifiedBrewPackage, options.verifiedStandaloneBinary)) {
      throw new EngineAccountError(400, `${spec.meta.displayName} 的升级命令未通过安全白名单校验`);
    }
    if (options.verifiedNpmBinary !== undefined) {
      const cleanNpm = options.verifiedNpmBinary.trim();
      const base = basename(cleanNpm).toLowerCase();
      if (!cleanNpm || !isAbsolute(cleanNpm) || SHELL_META_RE.test(cleanNpm) || (base !== 'npm' && base !== 'npm.cmd')) {
        throw new EngineAccountError(400, `${spec.meta.displayName} 的目标 npm 路径未通过安全校验`);
      }
    }

    return this.launchSession({
      spec,
      action: 'upgrade',
      command,
      previousVersion: options.previousVersion,
      targetVersion: options.targetVersion,
      verifiedStandaloneBinary: options.verifiedStandaloneBinary,
      verifiedNpmBinary: options.verifiedNpmBinary,
      preferredBinDir: options.preferredBinDir,
      onSucceeded: options.onSucceeded,
    });
  }

  private launchSession(input: {
    spec: AgentLaunchSpec;
    action: CliInstallAction;
    command: string;
    previousVersion?: string;
    targetVersion?: string;
    verifiedStandaloneBinary?: string;
    verifiedNpmBinary?: string;
    preferredBinDir?: string;
    onSucceeded?: (engine: EngineId, ctx: { isCancelled: () => boolean }) => Promise<CliInstallVerifyResult>;
  }): CliInstallSessionView {
    const { spec, action, command } = input;
    const isUpgrade = action === 'upgrade';
    const verb = isUpgrade ? '升级' : '安装';

    const verifiedNpmBin = isUpgrade ? input.verifiedNpmBinary?.trim() : undefined;
    const preferredBinDir = input.preferredBinDir?.trim() || (verifiedNpmBin ? dirname(verifiedNpmBin) : undefined);
    const effectiveBaseEnv = preferredBinDir
      ? { ...this.baseEnv, PATH: [preferredBinDir, this.baseEnv.PATH ?? ''].filter(Boolean).join(delimiter) }
      : this.baseEnv;

    const standaloneBin = isUpgrade && spec.id === 'codex' ? input.verifiedStandaloneBinary?.trim() : undefined;
    const classified = classifyInstallCommand(command);

    // 严格同源 npm 锁定：当升级目标绑定了特定 Node 版本目录时，绝不静默回退到宿主其他版本的 npm
    let lockedNpmBin: string | undefined;
    let lockedNpmPrefix: string | undefined;
    if (isUpgrade && !standaloneBin && classified.manager === 'npm' && (verifiedNpmBin || preferredBinDir)) {
      const npmName = preferredBinDir && /^[A-Za-z]:[\\/]/.test(preferredBinDir) ? 'npm.cmd' : 'npm';
      lockedNpmBin = verifiedNpmBin || join(preferredBinDir!, npmName);
      const lockedDir = dirname(lockedNpmBin);
      const dirExists = existsSync(lockedDir);
      if ((!this.spawnRunner || dirExists) && !isExecutableFile(lockedNpmBin)) {
        throw new EngineAccountError(
          409,
          `当前 CLI 所属的 Node 环境缺少可执行 npm（${lockedNpmBin}），已阻止回退到其他版本 npm`,
        );
      }
      if (basename(lockedDir) === 'bin') {
        const candidatePrefix = dirname(lockedDir);
        if (!dirExists || existsSync(join(candidatePrefix, 'lib', 'node_modules'))) {
          lockedNpmPrefix = candidatePrefix;
        }
      }
    }

    const prereq = standaloneBin
      ? detectInstallPrereq(standaloneBin, effectiveBaseEnv)
      : lockedNpmBin
        ? { manager: 'npm' as const, binary: 'npm', available: true, binaryPath: lockedNpmBin, detail: 'npm 已就绪' }
        : detectInstallPrereq(command, effectiveBaseEnv);
    if (!this.spawnRunner && !prereq.available) {
      throw new EngineAccountError(409, prereq.detail);
    }

    const useShell = standaloneBin ? false : SHELL_META_RE.test(command);
    const parts = useShell || standaloneBin ? [] : splitSimpleCommand(command);
    const resolvedBin = standaloneBin
      ? standaloneBin
      : lockedNpmBin
        ? lockedNpmBin
        : (useShell ? '/bin/sh' : (prereq.binaryPath ?? parts[0] ?? prereq.binary));
    const args = standaloneBin
      ? ['update']
      : (useShell ? ['-c', command] : parts.slice(1));

    const searchPath = buildInstallSearchDirs(this.baseEnv, {
      ...(preferredBinDir ? { prependDirs: [preferredBinDir] } : {}),
    }).join(delimiter);
    // 升级 Homebrew 包时不默认注入 HOMEBREW_NO_AUTO_UPDATE=1，避免 brew 命中本地旧索引空跑退出 0；
    // 同时对 Homebrew 默认关闭并发静默下载队列（HOMEBREW_DOWNLOAD_CONCURRENCY=1），避免吞掉 curl 真实 stderr 与 20fps spinner 刷屏
    const homebrewEnv: NodeJS.ProcessEnv = {
      ...(isUpgrade && prereq.manager === 'brew'
        ? (this.baseEnv.HOMEBREW_NO_AUTO_UPDATE !== undefined ? { HOMEBREW_NO_AUTO_UPDATE: this.baseEnv.HOMEBREW_NO_AUTO_UPDATE } : {})
        : { HOMEBREW_NO_AUTO_UPDATE: this.baseEnv.HOMEBREW_NO_AUTO_UPDATE ?? '1' }),
      ...(prereq.manager === 'brew'
        ? { HOMEBREW_DOWNLOAD_CONCURRENCY: this.baseEnv.HOMEBREW_DOWNLOAD_CONCURRENCY ?? '1' }
        : {}),
    };
    const npmPrefixEnv: NodeJS.ProcessEnv = lockedNpmPrefix
      ? { npm_config_prefix: lockedNpmPrefix, NPM_CONFIG_PREFIX: lockedNpmPrefix }
      : {};
    const mergedEnv = withSystemProxyEnv({
      ...this.baseEnv,
      PATH: searchPath,
      CI: '1',
      NO_COLOR: '1',
      ...homebrewEnv,
      ...npmPrefixEnv,
    });

    const installId = `${isUpgrade ? 'upg' : 'inst'}_${randomUUID().slice(0, 12)}`;
    const nowIso = new Date().toISOString();
    const internal: InternalInstallSession = {
      rawOutput: `$ ${command}\n`,
      view: {
        installId,
        engine: spec.id,
        displayName: spec.meta.displayName,
        action,
        command,
        manager: prereq.manager,
        status: 'running',
        stage: `正在通过 ${prereq.binary} ${verb} ${spec.meta.displayName}…`,
        outputTail: `$ ${command}`,
        ...(input.previousVersion ? { previousVersion: input.previousVersion } : {}),
        ...(input.targetVersion ? { targetVersion: input.targetVersion } : {}),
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
      internal.view.stage = `${verb}失败`;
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
        finishWithError(`${verb}超时（>${Math.round(this.timeoutMs / 60_000)} 分钟），已中止进程`);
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
          finishWithError(
            diagnoseInstallFailureMessage(verb, code, internal.view.outputTail, prereq.manager),
            code,
          );
          return;
        }
        internal.view.status = 'verifying';
        internal.view.stage = isUpgrade
          ? '升级完成，正在校验新版本并回收旧进程…'
          : '安装完成，正在探测 CLI 并启用…';
        const verifier = input.onSucceeded ?? this.onSucceeded;
        if (!verifier) {
          internal.view.status = 'succeeded';
          internal.view.stage = isUpgrade ? '已完成升级' : '已完成安装并启用';
          internal.view.finishedAt = new Date().toISOString();
          return;
        }
        void verifier(spec.id, { isCancelled: () => internal.view.status === 'cancelled' }).then(result => {
          if (internal.view.status === 'cancelled') return;
          if (result.selectedPath) internal.view.selectedPath = result.selectedPath;
          if (result.version) internal.view.installedVersion = result.version;
          if (typeof result.retiredSessions === 'number') internal.view.retiredSessions = result.retiredSessions;
          internal.view.status = 'succeeded';
          if (isUpgrade) {
            const retiredHint = result.retiredSessions && result.retiredSessions > 0
              ? `，已回收 ${result.retiredSessions} 个旧版常驻进程`
              : '';
            if (result.note) {
              internal.view.stage = result.note;
            } else if (input.previousVersion && result.version && input.previousVersion !== result.version) {
              internal.view.stage = `已从 v${input.previousVersion} 升级至 v${result.version}${retiredHint}`;
            } else if (result.version) {
              internal.view.stage = `已完成升级（当前 v${result.version}）${retiredHint}`;
            } else {
              internal.view.stage = `升级命令已完成${retiredHint}`;
            }
          } else {
            internal.view.stage = result.installed
              ? (result.note || `已安装${result.version ? ` v${result.version}` : ''} 并自动启用`)
              : (result.note || '安装命令已退出 0，请点击「扫描本机」或在命令覆盖中指定路径');
          }
          internal.view.finishedAt = new Date().toISOString();
        }).catch(err => {
          finishWithError(`${verb}后自动校验失败：${err instanceof Error ? err.message : String(err)}`, 0);
        });
      });
    } catch (err) {
      finishWithError(`启动${verb}进程失败：${err instanceof Error ? err.message : String(err)}`);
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
      internal.view.stage = internal.view.action === 'upgrade' ? '已取消升级' : '已取消安装';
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
