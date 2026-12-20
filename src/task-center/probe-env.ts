/**
 * 本机 CLI 发现、版本探测、运行时子进程与受控安装共享的 PATH / 工具链目录唯一真源。
 *
 * 解决：
 * 1. launchd / GUI App 精简 PATH 或仅跑 `zsh -lc`（跳过 `~/.zshrc`）导致 `fnm` / `nvm` / `mise` /
 *    `asdf` / `nodenv` / `pnpm` / `yarn` / 自定义 `~/.npmrc` prefix 下全局 CLI 全部失明的问题；
 * 2. `fnm_multishells/<pid>_<ts>/bin` 临时路径不可持久化问题（自动归一化到稳定 `installation/bin`）；
 * 3. `#!/usr/bin/env node` / `bun` / `python3` 在运行时或 `--version` 探测时找不到配套解释器（exit 127 / ABI 错配）的问题；
 * 4. 打包版 `Armil.app` 内置 bundled Node 目录遮蔽用户版本管理器 Node / npm 的问题。
 */
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, delimiter, dirname, isAbsolute, join } from 'node:path';

export interface HostSearchDirOptions {
  platform?: NodeJS.Platform;
  /** 是否追加当前 Node 可执行文件所在目录（默认在未传自定义 env 时由调用方按需开启） */
  includeExecDir?: boolean;
  /** 是否在末尾追加 /usr/bin 与 /bin（用于子进程执行环境与安装器查找） */
  includeSystemFallback?: boolean;
  /** 是否将 ~/.local/bin 置于 PATH 之前（CLI 候选发现优先独立安装版；执行环境与安装器优先尊重显式 PATH） */
  preferLocalBin?: boolean;
  /** 优先前置的额外目录（例如多版本 Node 下目标 CLI 所在 bin 目录，确保 npm 升级与运行时同源） */
  prependDirs?: readonly string[];
  /** 跳过短 TTL 目录缓存（用于显式强制重扫） */
  bypassCache?: boolean;
}

export type HostSearchDirKind =
  | 'local-bin'
  | 'path'
  | 'version-manager'
  | 'package-manager'
  | 'homebrew'
  | 'system'
  | 'exec-dir';

export interface HostSearchDirEntry {
  dir: string;
  kind: HostSearchDirKind;
}

const TOOLCHAIN_CACHE_TTL_MS = 2_000;
const MAX_ENUMERATED_VERSIONS = 24;
const FNM_MULTISHELL_RE = /(?:^|[\\/])fnm_multishells(?:[\\/]|$)/;
const ARMIL_BUNDLED_RUNTIME_RE = /(?:^|\/)(?:Armil|偃师|agent[-_ ]?os)[^/]*\.app\/Contents\/Resources\/core\/bin(?:\/|$)/i;

interface ToolchainCacheItem {
  at: number;
  versionManagerDirs: string[];
  packageManagerDirs: string[];
}

const toolchainDirCache = new Map<string, ToolchainCacheItem>();

export function clearHostSearchDirsCache(): void {
  toolchainDirCache.clear();
}

function safeRealpath(target: string): string | undefined {
  try {
    return realpathSync(target);
  } catch {
    return undefined;
  }
}

function isExistingDir(target: string): boolean {
  try {
    return statSync(target).isDirectory();
  } catch {
    return false;
  }
}

function parseSemverTuple(raw: string): [number, number, number] | undefined {
  const match = /^v?(\d+)(?:\.(\d+))?(?:\.(\d+))?/.exec(raw.trim());
  if (!match) return undefined;
  return [
    Number.parseInt(match[1], 10),
    Number.parseInt(match[2] ?? '0', 10),
    Number.parseInt(match[3] ?? '0', 10),
  ];
}

function compareSemverDesc(a: string, b: string): number {
  const pa = parseSemverTuple(a);
  const pb = parseSemverTuple(b);
  if (pa && pb) {
    if (pb[0] !== pa[0]) return pb[0] - pa[0];
    if (pb[1] !== pa[1]) return pb[1] - pa[1];
    if (pb[2] !== pa[2]) return pb[2] - pa[2];
    return b.localeCompare(a);
  }
  if (pa) return -1;
  if (pb) return 1;
  return b.localeCompare(a);
}

function listAllSubdirsSemverDesc(parentDir: string): string[] {
  try {
    return readdirSync(parentDir, { withFileTypes: true })
      .filter(entry => entry.isDirectory() || entry.isSymbolicLink())
      .map(entry => entry.name)
      .sort(compareSemverDesc);
  } catch {
    return [];
  }
}

function listSubdirsSemverDesc(parentDir: string): string[] {
  return listAllSubdirsSemverDesc(parentDir).slice(0, MAX_ENUMERATED_VERSIONS);
}

/**
 * 若目录为 fnm 的临时 multishell 目录（如 `$TMPDIR/fnm_multishells/<pid>_<ts>/bin`），
 * 将其解析为底层稳定的 `node-versions/vX.Y.Z/installation/bin` 路径，避免临时路径失效或落库死链。
 */
export function normalizeEphemeralBinDir(dir: string): string {
  const trimmed = dir.trim();
  if (!trimmed || !FNM_MULTISHELL_RE.test(trimmed)) return trimmed;
  const resolved = safeRealpath(trimmed);
  if (resolved && !FNM_MULTISHELL_RE.test(resolved) && isExistingDir(resolved)) {
    return resolved;
  }
  return trimmed;
}

/**
 * 若可执行文件路径位于 `fnm_multishells` 临时目录下，只解析其父目录（保留该版本 `bin/<name>` 入口名），
 * 避免直接 `realpath` 穿透到 `node_modules/.../cli.js`，同时确保落库路径长期有效。
 */
export function normalizeStableBinaryPath(binaryPath: string): string {
  const trimmed = binaryPath.trim();
  if (!trimmed || !FNM_MULTISHELL_RE.test(trimmed)) return trimmed;
  const binDir = dirname(trimmed);
  const stableDir = normalizeEphemeralBinDir(binDir);
  if (stableDir && stableDir !== binDir) {
    const candidate = join(stableDir, basename(trimmed));
    if (existsSync(candidate)) return candidate;
  }
  return trimmed;
}

/** 检测路径是否属于 fnm / nvm / mise / asdf / nodenv / volta / proto 等版本管理器 */
export function isVersionManagerPath(targetPath: string): boolean {
  const normalized = targetPath.replace(/\\/g, '/');
  return /(?:^|\/)(?:fnm|fnm_multishells|\.fnm|\.nvm|\.volta|\.asdf|\.nodenv|\.proto|\.pyenv|mise|n\/bin)(?:\/|$)/i.test(normalized);
}

/** 检测目录是否为打包版 Armil 自身内置的兜底 Node 运行时目录（仅后移自身内置运行时，绝不降低用户显式放入 PATH 的其他 .app 目录优先级） */
export function isBundledAppRuntimeDir(dir: string): boolean {
  return ARMIL_BUNDLED_RUNTIME_RE.test(dir.replace(/\\/g, '/'));
}

function pushExistingDir(out: string[], seen: Set<string>, dir: string | undefined): void {
  if (!dir) return;
  const clean = dir.trim();
  if (!clean || seen.has(clean)) return;
  if (!isExistingDir(clean)) return;
  seen.add(clean);
  out.push(clean);
}

function resolveNvmDefaultVersion(nvmRoot: string, installedVersions: readonly string[]): string | undefined {
  if (!installedVersions.length) return undefined;
  let ref = 'default';
  for (let depth = 0; depth < 6; depth++) {
    const aliasPath = join(nvmRoot, 'alias', ...ref.split('/'));
    let raw: string;
    try {
      raw = readFileSync(aliasPath, 'utf8').trim();
    } catch {
      break;
    }
    if (!raw) return undefined;
    if (raw === 'node' || raw === 'stable') return installedVersions[0];
    if (raw.startsWith('lts/')) {
      ref = raw;
      continue;
    }
    const clean = raw.replace(/^v/i, '');
    const exact = installedVersions.find(v => v.replace(/^v/i, '') === clean);
    if (exact) return exact;
    const prefix = installedVersions.find(v => {
      const bare = v.replace(/^v/i, '');
      return bare === clean || bare.startsWith(`${clean}.`);
    });
    if (prefix) return prefix;
    // 可能指向另一别名（如 default -> lts/* 或自定义 alias）
    if (raw === ref) break;
    ref = raw;
  }
  return undefined;
}

function readNpmrcPrefix(home: string, env: NodeJS.ProcessEnv): string | undefined {
  const fromEnv = env.npm_config_prefix?.trim() || env.NPM_CONFIG_PREFIX?.trim();
  if (fromEnv) return fromEnv;
  const npmrcPath = env.NPM_CONFIG_USERCONFIG?.trim() || join(home, '.npmrc');
  try {
    const content = readFileSync(npmrcPath, 'utf8');
    const match = /^\s*prefix\s*=\s*(.+?)\s*$/m.exec(content);
    if (!match?.[1]) return undefined;
    let raw = match[1].trim();
    if ((raw.startsWith('"') && raw.endsWith('"')) || (raw.startsWith("'") && raw.endsWith("'"))) {
      raw = raw.slice(1, -1).trim();
    }
    if (!raw) return undefined;
    if (raw === '~') return home;
    if (raw.startsWith('~/')) return join(home, raw.slice(2));
    return isAbsolute(raw) ? raw : undefined;
  } catch {
    return undefined;
  }
}

function discoverToolchainDirs(
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
  home: string,
  bypassCache = false,
): { versionManagerDirs: string[]; packageManagerDirs: string[] } {
  const cacheKey = [
    platform,
    home,
    env.FNM_DIR ?? '',
    env.NVM_DIR ?? '',
    env.XDG_DATA_HOME ?? '',
    env.VOLTA_HOME ?? '',
    env.MISE_DATA_DIR ?? '',
    env.ASDF_DATA_DIR ?? '',
    env.NODENV_ROOT ?? '',
    env.N_PREFIX ?? '',
    env.PROTO_HOME ?? '',
    env.PYENV_ROOT ?? '',
    env.PNPM_HOME ?? '',
    env.BUN_INSTALL ?? '',
    env.CARGO_HOME ?? '',
    env.DENO_INSTALL ?? '',
    env.GOPATH ?? '',
    env.npm_config_prefix ?? '',
    env.NPM_CONFIG_PREFIX ?? '',
    env.NPM_CONFIG_USERCONFIG ?? '',
    env.LOCALAPPDATA ?? '',
    env.APPDATA ?? '',
  ].join('\0');

  const nowMs = Date.now();
  if (!bypassCache) {
    const cached = toolchainDirCache.get(cacheKey);
    if (cached && nowMs - cached.at < TOOLCHAIN_CACHE_TTL_MS) {
      return {
        versionManagerDirs: cached.versionManagerDirs,
        packageManagerDirs: cached.packageManagerDirs,
      };
    }
  }

  const versionManagerDirs: string[] = [];
  const vmSeen = new Set<string>();
  const packageManagerDirs: string[] = [];
  const pmSeen = new Set<string>();

  if (platform === 'win32') {
    const fnmRoots = [
      env.FNM_DIR,
      env.LOCALAPPDATA ? join(env.LOCALAPPDATA, 'fnm') : undefined,
      env.APPDATA ? join(env.APPDATA, 'fnm') : undefined,
      join(home, '.fnm'),
    ];
    for (const root of fnmRoots) {
      if (!root || !isExistingDir(root)) continue;
      pushExistingDir(versionManagerDirs, vmSeen, join(root, 'aliases', 'default'));
      for (const ver of listSubdirsSemverDesc(join(root, 'node-versions'))) {
        pushExistingDir(versionManagerDirs, vmSeen, join(root, 'node-versions', ver, 'installation'));
      }
    }
    pushExistingDir(versionManagerDirs, vmSeen, env.VOLTA_HOME ? join(env.VOLTA_HOME, 'bin') : join(home, '.volta', 'bin'));
    pushExistingDir(packageManagerDirs, pmSeen, env.PNPM_HOME);
    const npmPrefix = readNpmrcPrefix(home, env);
    if (npmPrefix) pushExistingDir(packageManagerDirs, pmSeen, npmPrefix);
    pushExistingDir(packageManagerDirs, pmSeen, env.APPDATA ? join(env.APPDATA, 'npm') : undefined);
  } else {
    const xdgDataHome = env.XDG_DATA_HOME?.trim() || join(home, '.local', 'share');

    // 1. fnm（macOS 默认 ~/Library/Application Support/fnm，其次 XDG / ~/.local/share/fnm / ~/.fnm）
    const fnmRoots = [
      env.FNM_DIR?.trim(),
      ...(platform === 'darwin' ? [join(home, 'Library', 'Application Support', 'fnm')] : []),
      join(xdgDataHome, 'fnm'),
      join(home, '.local', 'share', 'fnm'),
      join(home, '.fnm'),
    ];
    const visitedFnmRoots = new Set<string>();
    for (const root of fnmRoots) {
      if (!root) continue;
      const realRoot = safeRealpath(root) ?? root;
      if (visitedFnmRoots.has(realRoot) || !isExistingDir(root)) continue;
      visitedFnmRoots.add(realRoot);
      // 先放 aliases/default/bin（优先尊重用户默认版本）
      const defaultBin = join(root, 'aliases', 'default', 'bin');
      if (isExistingDir(defaultBin)) {
        const resolvedDefault = safeRealpath(defaultBin) ?? defaultBin;
        pushExistingDir(versionManagerDirs, vmSeen, resolvedDefault);
      }
      // 再按 SemVer 降序补充其余已装版本（解决 CLI 装在非 default 版本下的盲区）
      for (const ver of listSubdirsSemverDesc(join(root, 'node-versions'))) {
        pushExistingDir(versionManagerDirs, vmSeen, join(root, 'node-versions', ver, 'installation', 'bin'));
      }
    }

    // 2. nvm（先对全量版本解析 alias/default，再对剩余版本应用枚举上限，防止默认版本较旧且版本数 >24 时被截断遗漏）
    const nvmRoots = [env.NVM_DIR?.trim(), join(home, '.nvm')];
    const visitedNvmRoots = new Set<string>();
    for (const root of nvmRoots) {
      if (!root) continue;
      const realRoot = safeRealpath(root) ?? root;
      if (visitedNvmRoots.has(realRoot) || !isExistingDir(root)) continue;
      visitedNvmRoots.add(realRoot);
      const versionsDir = join(root, 'versions', 'node');
      const allVersions = listAllSubdirsSemverDesc(versionsDir);
      const defaultVer = resolveNvmDefaultVersion(root, allVersions);
      if (defaultVer) {
        pushExistingDir(versionManagerDirs, vmSeen, join(versionsDir, defaultVer, 'bin'));
      }
      let addedFallback = 0;
      for (const ver of allVersions) {
        if (ver === defaultVer) continue;
        if (addedFallback >= MAX_ENUMERATED_VERSIONS) break;
        pushExistingDir(versionManagerDirs, vmSeen, join(versionsDir, ver, 'bin'));
        addedFallback += 1;
      }
    }

    // 3. volta / mise / asdf / nodenv / n / proto / pyenv
    pushExistingDir(versionManagerDirs, vmSeen, env.VOLTA_HOME?.trim() ? join(env.VOLTA_HOME.trim(), 'bin') : join(home, '.volta', 'bin'));

    const miseRoots = [env.MISE_DATA_DIR?.trim(), join(xdgDataHome, 'mise'), join(home, '.local', 'share', 'mise')];
    const visitedMiseRoots = new Set<string>();
    for (const root of miseRoots) {
      if (!root) continue;
      const realRoot = safeRealpath(root) ?? root;
      if (visitedMiseRoots.has(realRoot) || !isExistingDir(root)) continue;
      visitedMiseRoots.add(realRoot);
      pushExistingDir(versionManagerDirs, vmSeen, join(root, 'shims'));
      for (const ver of listSubdirsSemverDesc(join(root, 'installs', 'node'))) {
        pushExistingDir(versionManagerDirs, vmSeen, join(root, 'installs', 'node', ver, 'bin'));
      }
    }

    const asdfRoot = env.ASDF_DATA_DIR?.trim() || join(home, '.asdf');
    if (isExistingDir(asdfRoot)) {
      pushExistingDir(versionManagerDirs, vmSeen, join(asdfRoot, 'shims'));
      for (const ver of listSubdirsSemverDesc(join(asdfRoot, 'installs', 'nodejs'))) {
        pushExistingDir(versionManagerDirs, vmSeen, join(asdfRoot, 'installs', 'nodejs', ver, 'bin'));
      }
    }

    const nodenvRoot = env.NODENV_ROOT?.trim() || join(home, '.nodenv');
    if (isExistingDir(nodenvRoot)) {
      pushExistingDir(versionManagerDirs, vmSeen, join(nodenvRoot, 'shims'));
      for (const ver of listSubdirsSemverDesc(join(nodenvRoot, 'versions'))) {
        pushExistingDir(versionManagerDirs, vmSeen, join(nodenvRoot, 'versions', ver, 'bin'));
      }
    }

    if (env.N_PREFIX?.trim()) pushExistingDir(versionManagerDirs, vmSeen, join(env.N_PREFIX.trim(), 'bin'));
    pushExistingDir(versionManagerDirs, vmSeen, join(home, 'n', 'bin'));

    const protoRoot = env.PROTO_HOME?.trim() || join(home, '.proto');
    if (isExistingDir(protoRoot)) {
      pushExistingDir(versionManagerDirs, vmSeen, join(protoRoot, 'shims'));
      pushExistingDir(versionManagerDirs, vmSeen, join(protoRoot, 'bin'));
    }

    const pyenvRoot = env.PYENV_ROOT?.trim() || join(home, '.pyenv');
    pushExistingDir(versionManagerDirs, vmSeen, join(pyenvRoot, 'shims'));

    // 4. 包管理器全局 Bin 目录（npmrc prefix / npm-global / pnpm / yarn / bun / cargo / deno / go）
    const npmPrefix = readNpmrcPrefix(home, env);
    if (npmPrefix) pushExistingDir(packageManagerDirs, pmSeen, join(npmPrefix, 'bin'));
    pushExistingDir(packageManagerDirs, pmSeen, join(home, '.npm-global', 'bin'));

    pushExistingDir(packageManagerDirs, pmSeen, env.PNPM_HOME?.trim());
    if (platform === 'darwin') {
      pushExistingDir(packageManagerDirs, pmSeen, join(home, 'Library', 'pnpm'));
    }
    pushExistingDir(packageManagerDirs, pmSeen, join(xdgDataHome, 'pnpm'));
    pushExistingDir(packageManagerDirs, pmSeen, join(home, '.local', 'share', 'pnpm'));

    pushExistingDir(packageManagerDirs, pmSeen, join(home, '.yarn', 'bin'));
    pushExistingDir(packageManagerDirs, pmSeen, join(home, '.config', 'yarn', 'global', 'node_modules', '.bin'));

    pushExistingDir(packageManagerDirs, pmSeen, env.BUN_INSTALL?.trim() ? join(env.BUN_INSTALL.trim(), 'bin') : join(home, '.bun', 'bin'));
    pushExistingDir(packageManagerDirs, pmSeen, env.CARGO_HOME?.trim() ? join(env.CARGO_HOME.trim(), 'bin') : join(home, '.cargo', 'bin'));
    pushExistingDir(packageManagerDirs, pmSeen, env.DENO_INSTALL?.trim() ? join(env.DENO_INSTALL.trim(), 'bin') : join(home, '.deno', 'bin'));
    pushExistingDir(packageManagerDirs, pmSeen, env.GOPATH?.trim() ? join(env.GOPATH.trim(), 'bin') : join(home, 'go', 'bin'));
  }

  toolchainDirCache.set(cacheKey, {
    at: nowMs,
    versionManagerDirs,
    packageManagerDirs,
  });
  while (toolchainDirCache.size > 32) {
    const oldest = toolchainDirCache.keys().next().value;
    if (oldest === undefined) break;
    toolchainDirCache.delete(oldest);
  }

  return { versionManagerDirs, packageManagerDirs };
}

/**
 * 构建带来源分类的本机 CLI 统一搜索目录列表（按优先级去重）。
 */
export function buildHostSearchDirEntries(
  env: NodeJS.ProcessEnv = process.env,
  options: HostSearchDirOptions = {},
): HostSearchDirEntry[] {
  const platform = options.platform ?? process.platform;
  const home = env.HOME || env.USERPROFILE || homedir();
  const pathVal = env.PATH ?? (platform === 'win32' ? (env.Path ?? env.path) : undefined) ?? '';
  const rawPath = pathVal
    .split(delimiter)
    .map(dir => normalizeEphemeralBinDir(dir))
    .filter(Boolean);
  const execDir = options.includeExecDir && process.execPath ? dirname(process.execPath) : '';
  const execIsBundled = Boolean(execDir && isBundledAppRuntimeDir(execDir));
  const { versionManagerDirs, packageManagerDirs } = discoverToolchainDirs(
    env,
    platform,
    home,
    Boolean(options.bypassCache),
  );

  const out: HostSearchDirEntry[] = [];
  const seen = new Set<string>();
  const push = (dir: string | undefined, kind: HostSearchDirKind) => {
    const clean = dir?.trim();
    if (!clean || seen.has(clean)) return;
    seen.add(clean);
    out.push({ dir: clean, kind });
  };

  for (const dir of options.prependDirs ?? []) {
    push(normalizeEphemeralBinDir(dir), 'path');
  }

  if (platform === 'win32') {
    for (const dir of rawPath) push(dir, 'path');
    for (const dir of versionManagerDirs) push(dir, 'version-manager');
    for (const dir of packageManagerDirs) push(dir, 'package-manager');
    if (execDir) push(execDir, 'exec-dir');
    return out;
  }

  const localBin = join(home, '.local', 'bin');
  if (options.preferLocalBin) push(localBin, 'local-bin');

  // 将 bundled runtime 从 rawPath 暂时后移，避免 Armil.app 内置 Node 遮蔽用户 fnm/nvm/Homebrew
  const deferredBundledFromPath: string[] = [];
  for (const dir of rawPath) {
    if (isBundledAppRuntimeDir(dir)) {
      deferredBundledFromPath.push(dir);
    } else {
      push(dir, 'path');
    }
  }

  if (execDir && !execIsBundled) push(execDir, 'exec-dir');
  if (!options.preferLocalBin) push(localBin, 'local-bin');

  for (const dir of versionManagerDirs) push(dir, 'version-manager');
  for (const dir of packageManagerDirs) push(dir, 'package-manager');

  // 保底常见静态目录（即便目录暂未创建也保留在执行环境 PATH，兼容单测断言）
  push(join(home, '.npm-global', 'bin'), 'package-manager');
  push(join(home, '.volta', 'bin'), 'version-manager');
  push(join(home, '.bun', 'bin'), 'package-manager');
  push(join(home, '.cargo', 'bin'), 'package-manager');

  push('/opt/homebrew/bin', 'homebrew');
  push('/opt/homebrew/sbin', 'homebrew');
  push('/usr/local/bin', 'homebrew');

  for (const dir of deferredBundledFromPath) push(dir, 'exec-dir');
  if (execDir && execIsBundled) push(execDir, 'exec-dir');

  if (options.includeSystemFallback) {
    push('/usr/bin', 'system');
    push('/bin', 'system');
  }

  return out;
}

/**
 * 构建本机 CLI 工具链统一搜索目录列表（按优先级去重）。
 */
export function buildHostSearchDirs(
  env: NodeJS.ProcessEnv = process.env,
  options: HostSearchDirOptions = {},
): string[] {
  return buildHostSearchDirEntries(env, options).map(item => item.dir);
}

/**
 * 构建 CLI 探测子进程（`--version` / 握手测试等）的统一执行环境：
 * 保持原始环境变量不变，将 PATH 扩充为与二进制发现一致的搜索目录（并兜底 /usr/bin:/bin），
 * 使 launchd 精简 PATH 下 `#!/usr/bin/env node` / `bun` / `python3` 等包装脚本也能正常执行。
 */
export function buildProbeEnv(
  env: NodeJS.ProcessEnv = process.env,
  options: Omit<HostSearchDirOptions, 'includeSystemFallback'> = {},
): NodeJS.ProcessEnv {
  const platform = options.platform ?? process.platform;
  const searchDirs = buildHostSearchDirs(env, {
    platform,
    includeExecDir: options.includeExecDir,
    preferLocalBin: options.preferLocalBin,
    prependDirs: options.prependDirs,
    bypassCache: options.bypassCache,
    includeSystemFallback: true,
  });
  return {
    ...env,
    PATH: searchDirs.join(delimiter),
  };
}

/**
 * 为即将运行的特定 CLI 可执行文件构建运行时环境：
 * 若 `binaryPath` 为绝对路径（例如 `.../fnm/node-versions/v22.14.0/installation/bin/claude`），
 * 将其所在 bin 目录前置到子进程 `PATH` 中，并补齐完整宿主工具链目录，
 * 保证 `#!/usr/bin/env node` 等 shebang 永远精确命中同版本解释器，不发生 exit 127 或 ABI 错配。
 */
export function buildRuntimeEnvForBinary(
  binaryPath: string | undefined,
  env: NodeJS.ProcessEnv = process.env,
  options: Omit<HostSearchDirOptions, 'includeSystemFallback' | 'prependDirs'> = {},
): NodeJS.ProcessEnv {
  const prependDirs: string[] = [];
  const trimmed = binaryPath?.trim();
  if (trimmed && isAbsolute(trimmed)) {
    const stableBinDir = normalizeEphemeralBinDir(dirname(trimmed));
    if (stableBinDir) prependDirs.push(stableBinDir);
  }
  return buildProbeEnv(env, {
    ...options,
    prependDirs,
  });
}
