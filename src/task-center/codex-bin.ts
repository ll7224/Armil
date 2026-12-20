/**
 * 本机 Codex CLI 可执行文件解析：
 * 当本机同时存在多个 Codex 安装（例如 nvm 全局旧版 npm `@openai/codex`、
 * 官方独立安装器 `~/.local/bin/codex`、以及 macOS ChatGPT.app 内置 Codex CLI）时，
 * 优先按 SemVer 选出版本最新的可执行文件，避免 `PATH` 顺序差异导致旧版 CLI
 * 无法解析新版写入 `~/.codex/config.toml` 的配置结构（如 `[features.async_compaction]`）。
 */
import { execFile, execFileSync } from 'node:child_process';
import { accessSync, constants, readFileSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, dirname, isAbsolute, join } from 'node:path';
import { promisify } from 'node:util';
import {
  buildHostSearchDirs,
  buildRuntimeEnvForBinary,
  normalizeStableBinaryPath,
} from './probe-env.js';

const execFileAsync = promisify(execFile);

export interface ResolveCodexBinaryOptions {
  platform?: NodeJS.Platform;
  /** 是否检查 macOS 桌面应用内置 Codex CLI；隔离测试传自定义 HOME 时默认关闭 */
  includeMacAppBundles?: boolean;
  /** 无法从静态包清单读出版本且存在多个候选时，是否允许调用 `--version` 比较 */
  allowSpawn?: boolean;
  /** 仅用于测试：替换 macOS 桌面应用候选路径 */
  macAppCandidates?: readonly string[];
}

interface ParsedSemver {
  major: number;
  minor: number;
  patch: number;
  prerelease: string[];
}

const DEFAULT_MAC_APP_CANDIDATES = [
  '/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex',
  '/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex',
  '/Applications/Codex.app/Contents/Resources/codex',
] as const;

const spawnVersionCache = new Map<string, string>();

function safeRealpath(target: string): string | undefined {
  try { return realpathSync(target); } catch { return undefined; }
}

function isExecutableFile(target: string, platform: NodeJS.Platform): boolean {
  try {
    const st = statSync(target);
    if (!st.isFile()) return false;
    if (platform !== 'win32') accessSync(target, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function parseSemver(raw?: string): ParsedSemver | undefined {
  if (!raw) return undefined;
  const match = /(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?/.exec(raw.trim());
  if (!match) return undefined;
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease: match[4] ? match[4].split('.').filter(Boolean) : [],
  };
}

/** 遵循 SemVer 2.0.0 比较两个 Codex 版本号（正式版 > 同版本号预发布版） */
export function compareCodexSemver(a: string, b: string): number {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (!pa && !pb) return 0;
  if (!pa) return -1;
  if (!pb) return 1;
  if (pa.major !== pb.major) return pa.major - pb.major;
  if (pa.minor !== pb.minor) return pa.minor - pb.minor;
  if (pa.patch !== pb.patch) return pa.patch - pb.patch;
  if (pa.prerelease.length === 0 && pb.prerelease.length === 0) return 0;
  if (pa.prerelease.length === 0) return 1;
  if (pb.prerelease.length === 0) return -1;
  const len = Math.max(pa.prerelease.length, pb.prerelease.length);
  for (let i = 0; i < len; i++) {
    const ia = pa.prerelease[i];
    const ib = pb.prerelease[i];
    if (ia === undefined) return -1;
    if (ib === undefined) return 1;
    if (ia === ib) continue;
    const na = /^\d+$/.test(ia) ? Number(ia) : undefined;
    const nb = /^\d+$/.test(ib) ? Number(ib) : undefined;
    if (na !== undefined && nb !== undefined) return na - nb;
    if (na !== undefined) return -1;
    if (nb !== undefined) return 1;
    return ia < ib ? -1 : 1;
  }
  return 0;
}

function readJsonVersion(file: string, requirePackageName?: string): string | undefined {
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as { name?: unknown; version?: unknown };
    if (requirePackageName && parsed?.name !== requirePackageName) return undefined;
    return typeof parsed?.version === 'string' && parseSemver(parsed.version) ? parsed.version.trim() : undefined;
  } catch {
    return undefined;
  }
}

function readStaticCodexVersion(candidatePath: string, realPath: string): string | undefined {
  const dirs = new Set([dirname(realPath), dirname(candidatePath)]);
  for (const binDir of dirs) {
    // 独立安装器（~/.codex/packages/standalone/current/bin/codex）或 ChatGPT.app codex-cli/bin/codex
    const pkg1 = readJsonVersion(join(binDir, '..', 'codex-package.json'));
    if (pkg1) return pkg1;
    // ChatGPT.app codex-cli/CodexCLI.app/Contents/MacOS/codex
    const pkg3 = readJsonVersion(join(binDir, '..', '..', '..', 'codex-package.json'));
    if (pkg3) return pkg3;
    // npm 全局安装 @openai/codex/bin/codex.js
    const npmPkg = readJsonVersion(join(binDir, '..', 'package.json'), '@openai/codex');
    if (npmPkg) return npmPkg;
  }
  return undefined;
}

/** 读取某个 codex 可执行文件的版本号：优先静态包清单（零子进程），必要时回落 `--version` 并仅缓存成功版本指纹。 */
export function readCodexBinaryVersion(
  candidatePath: string,
  opts: { allowSpawn?: boolean; env?: NodeJS.ProcessEnv; platform?: NodeJS.Platform; includeExecDir?: boolean } = {},
): string | undefined {
  const realPath = safeRealpath(candidatePath) ?? candidatePath;
  let st;
  try { st = statSync(realPath); } catch { return undefined; }

  const staticVersion = readStaticCodexVersion(candidatePath, realPath);
  if (staticVersion) return staticVersion;
  if (opts.allowSpawn === false) return undefined;

  const cacheKey = `${candidatePath}\0${realPath}:${st.mtimeMs}:${st.size}`;
  const cached = spawnVersionCache.get(cacheKey);
  if (cached) return cached;

  let version: string | undefined;
  try {
    const out = execFileSync(candidatePath, ['--version'], {
      env: buildRuntimeEnvForBinary(candidatePath, opts.env ?? process.env, {
        platform: opts.platform,
        includeExecDir: opts.includeExecDir,
      }),
      timeout: 1_500,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    const match = /\b(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)\b/.exec(out);
    if (match?.[1]) version = match[1];
  } catch { /* ignore failing or non-codex binary; never cache transient failures */ }

  if (version) {
    spawnVersionCache.set(cacheKey, version);
  }
  return version;
}

/** 异步读取 Codex 二进制版本：优先静态包清单（零子进程），必要时异步执行 `--version` 并仅缓存成功版本指纹（不永久缓存瞬时超时/失败）。 */
export async function readCodexBinaryVersionAsync(
  candidatePath: string,
  opts: { allowSpawn?: boolean; force?: boolean; env?: NodeJS.ProcessEnv; platform?: NodeJS.Platform; includeExecDir?: boolean; timeoutMs?: number } = {},
): Promise<{ version?: string; status: 'ok' | 'timeout' | 'failed' | 'unparseable' | 'skipped' }> {
  const realPath = safeRealpath(candidatePath) ?? candidatePath;
  let st;
  try { st = statSync(realPath); } catch { return { status: 'failed' }; }

  const staticVersion = readStaticCodexVersion(candidatePath, realPath);
  if (staticVersion) return { version: staticVersion, status: 'ok' };
  if (opts.allowSpawn === false) return { status: 'skipped' };

  const cacheKey = `${candidatePath}\0${realPath}:${st.mtimeMs}:${st.size}`;
  if (!opts.force) {
    const cached = spawnVersionCache.get(cacheKey);
    if (cached) return { version: cached, status: 'ok' };
  }

  try {
    const { stdout, stderr } = await execFileAsync(candidatePath, ['--version'], {
      env: buildRuntimeEnvForBinary(candidatePath, opts.env ?? process.env, { platform: opts.platform, includeExecDir: opts.includeExecDir }),
      timeout: opts.timeoutMs ?? 1_500,
      encoding: 'utf8',
      maxBuffer: 64 * 1024,
    });
    const match = /\b(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)\b/.exec(`${stdout}\n${stderr}`);
    if (match?.[1]) {
      spawnVersionCache.set(cacheKey, match[1]);
      return { version: match[1], status: 'ok' };
    }
    return { status: 'unparseable' };
  } catch (err) {
    const e = err as NodeJS.ErrnoException & { killed?: boolean; signal?: string };
    const isTimeout = Boolean(e?.killed || e?.signal === 'SIGTERM' || e?.code === 'ETIMEDOUT');
    return { status: isTimeout ? 'timeout' : 'failed' };
  }
}

function shouldIncludeMacAppBundles(
  env: NodeJS.ProcessEnv | undefined,
  platform: NodeJS.Platform,
  explicit?: boolean,
): boolean {
  if (explicit !== undefined) return explicit;
  if (platform !== 'darwin') return false;
  if (!env || env === process.env) return true;
  if (!env.HOME) return false;
  const hostHome = safeRealpath(homedir()) ?? homedir();
  const envHome = safeRealpath(env.HOME) ?? env.HOME;
  return envHome === hostHome;
}

/**
 * 解析本机应使用的 `codex` 可执行文件路径。
 * - 若只发现 0/1 个可执行文件，直接返回（零子进程开销）；
 * - 若发现多个不同安装（如旧版 nvm npm 全局包 + 新版独立安装器 / 桌面端内置 CLI），按 SemVer 选最新版。
 */
export function resolveCodexBinary(
  env?: NodeJS.ProcessEnv,
  opts: ResolveCodexBinaryOptions = {},
): string {
  const effectiveEnv = env ?? process.env;
  const platform = opts.platform ?? process.platform;
  const home = effectiveEnv.HOME || homedir();
  const codexHome = effectiveEnv.CODEX_HOME || join(home, '.codex');
  const includeMacApps = shouldIncludeMacAppBundles(env, platform, opts.includeMacAppBundles);

  const rawCandidates: Array<{ path: string; tier: number; order: number }> = [];
  let order = 0;
  const push = (candidate: string, tier: number) => {
    if (!candidate) return;
    rawCandidates.push({ path: candidate, tier, order: order++ });
  };

  // Tier 0：官方独立安装器入口（~/.local/bin/codex 与 $CODEX_HOME/packages/standalone/current/bin/codex）
  if (platform !== 'win32') {
    push(join(home, '.local', 'bin', 'codex'), 0);
    push(join(codexHome, 'packages', 'standalone', 'current', 'bin', 'codex'), 0);
  } else {
    push(join(codexHome, 'packages', 'standalone', 'current', 'bin', 'codex.exe'), 0);
  }

  // Tier 1：当前环境变量 PATH + 版本/包管理器统一搜索目录（fnm / nvm / mise / asdf / volta / pnpm / Homebrew 等）
  const binNames = platform === 'win32' ? ['codex.exe', 'codex.cmd', 'codex'] : ['codex'];
  const searchDirs = buildHostSearchDirs(effectiveEnv, {
    platform,
    includeExecDir: false,
    includeSystemFallback: false,
  });
  for (const cleanDir of searchDirs) {
    if (!cleanDir) continue;
    for (const name of binNames) push(join(cleanDir, name), 1);
  }

  // Tier 2：macOS 桌面端内置 Codex CLI（仅宿主 HOME 场景默认启用，防止污染隔离测试）
  if (includeMacApps) {
    for (const candidate of opts.macAppCandidates ?? DEFAULT_MAC_APP_CANDIDATES) {
      push(candidate, 2);
    }
  }

  // 过滤为真实存在的可执行文件，并按 realpath 去重（保留最先出现、优先级更高的入口路径）
  const seenReal = new Set<string>();
  const unique: Array<{ path: string; realPath: string; tier: number; order: number }> = [];
  for (const item of rawCandidates) {
    if (!isExecutableFile(item.path, platform)) continue;
    const stablePath = normalizeStableBinaryPath(item.path);
    const effectivePath = isExecutableFile(stablePath, platform) ? stablePath : item.path;
    const realPath = safeRealpath(effectivePath) ?? effectivePath;
    if (seenReal.has(realPath)) continue;
    seenReal.add(realPath);
    unique.push({ ...item, path: effectivePath, realPath });
  }

  if (unique.length === 0) return 'codex';
  if (unique.length === 1) return unique[0].path;

  const scored = unique.map(item => ({
    ...item,
    version: readCodexBinaryVersion(item.path, {
      allowSpawn: opts.allowSpawn,
      env: effectiveEnv,
      platform,
    }),
  }));

  scored.sort((a, b) => {
    if (a.version && b.version) {
      const cmp = compareCodexSemver(b.version, a.version);
      if (cmp !== 0) return cmp;
    } else if (a.version && !b.version) {
      return -1;
    } else if (!a.version && b.version) {
      return 1;
    }
    if (a.tier !== b.tier) return a.tier - b.tier;
    return a.order - b.order;
  });

  return scored[0].path;
}

/** 返回本机默认的 Codex app-server 启动命令 */
export function resolveDefaultCodexCommand(
  env?: NodeJS.ProcessEnv,
  opts?: ResolveCodexBinaryOptions,
): string[] {
  return [resolveCodexBinary(env, opts), 'app-server'];
}

/**
 * 解析调用方传入的 `codexCommand`：
 * - 未传时使用本机最新 `codex` + `app-server`；
 * - 显式指定了自定义路径或非 bare `codex`（如测试 fixture `[node, script]` 或 `/custom/codex`）时原样保留；
 * - 若首项为未限定路径的 `'codex'`（例如旧配置显式写了 `["codex", "app-server"]`），自动解析为本机最新 `codex` 路径。
 */
export function resolveCodexCommand(
  command: readonly string[] | undefined,
  env?: NodeJS.ProcessEnv,
  opts?: ResolveCodexBinaryOptions,
): string[] {
  if (!command?.length) return resolveDefaultCodexCommand(env, opts);
  const [bin, ...rest] = command;
  if (bin === 'codex' && !isAbsolute(bin)) {
    return [resolveCodexBinary(env, opts), ...rest];
  }
  return [...command];
}
