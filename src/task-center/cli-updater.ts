/**
 * 已安装 Agent CLI 来源识别、远端版本检查与升级方案解析器。
 *
 * 设计与安全边界：
 * - 零子进程纯 HTTP 只读探测（npm registry / Homebrew Formulae & Casks API / PyPI），绝不执行外部代码；
 * - 15 分钟内存 TTL 缓存 + 并发上限控制，绝不阻塞核心冷启动或常规 /api/v1/cockpit 请求；
 * - 通过 selectedPath / realPath 识别本机真实安装来源（npm / pnpm / bun / brew formula / brew cask / uv / standalone / app-bundle / script / unknown），
 *   严禁跨渠道或来源不明时盲目覆盖安装（如 Homebrew / App Bundle / pnpm / bun / 旧迁移包绝不用 npm 装出双份阴影）。
 */
import { accessSync, constants as fsConstants, existsSync, readFileSync, realpathSync } from 'node:fs';
import { delimiter, dirname, isAbsolute, join } from 'node:path';
import {
  DEFAULT_AGENT_CATALOG,
  type AgentCatalog,
  type AgentInstallHint,
  type AgentLaunchSpec,
  type AgentVersionSource,
  type EngineId,
} from './engines/index.js';
import { detectInstallPrereq, resolveExecutableOnHost } from './cli-installer.js';
import { isVersionManagerPath, normalizeStableBinaryPath } from './probe-env.js';

export type CliInstallOrigin =
  | 'npm'
  | 'pnpm'
  | 'bun'
  | 'homebrew-formula'
  | 'homebrew-cask'
  | 'uv'
  | 'standalone'
  | 'app-bundle'
  | 'script'
  | 'custom'
  | 'unknown';

export type CliUpdateStatus =
  | 'up-to-date'
  | 'update-available'
  | 'unsupported'
  | 'error';

export interface CliUpgradePlan {
  installOrigin: CliInstallOrigin;
  originPackage?: string;
  /** 仅当本机来自已校验的 Homebrew Formula/Cask 时填充，供 CliInstallManager 纵深校验 */
  verifiedBrewPackage?: string;
  /** 仅当本机来自已校验的官方独立安装器（如 Codex ~/.codex/packages/standalone）时填充 */
  verifiedStandaloneBinary?: string;
  /** 同源升级时严格绑定的目标 npm 可执行文件绝对路径（防止跨版本回退到其他 Node 的 npm） */
  verifiedNpmBinary?: string;
  /** 同源升级时应前置到 PATH 的 bin 目录（如 fnm/nvm 多版本 Node 场景下绑定到目标 CLI 同版本的 npm） */
  preferredBinDir?: string;
  versionSource: AgentVersionSource;
  canUpgradeInApp: boolean;
  upgradeCommand?: string;
  reason?: string;
}

export interface CliUpdateCheckResult {
  engine: EngineId;
  status: CliUpdateStatus;
  installedVersion?: string;
  latestVersion?: string;
  installOrigin: CliInstallOrigin;
  originPackage?: string;
  canUpgradeInApp: boolean;
  upgradeCommand?: string;
  reason?: string;
  checkedAt: string;
}

export interface CliUpdateCheckCandidate {
  path: string;
  realPath?: string;
  version?: string;
}

export interface CliUpdateCheckTarget {
  engine: EngineId;
  installed: boolean;
  installedVersion?: string;
  selectedPath?: string;
  realPath?: string;
  candidates?: readonly CliUpdateCheckCandidate[];
  hasCustomCommand?: boolean;
}

export interface CliUpdateManagerOptions {
  catalog?: AgentCatalog;
  env?: NodeJS.ProcessEnv;
  cacheTtlMs?: number;
  timeoutMs?: number;
  maxConcurrency?: number;
  fetchFn?: typeof fetch;
  now?: () => number;
  /** 可选注入 Homebrew Cellar tap 读取器（便于单测，缺省读 INSTALL_RECEIPT.json） */
  readBrewTap?: (cellarVersionDir: string) => string | undefined;
}

const DEFAULT_CACHE_TTL_MS = 15 * 60_000;
const DEFAULT_TIMEOUT_MS = 5_000;
const DEFAULT_MAX_CONCURRENCY = 6;
const SAFE_PKG_NAME_RE = /^(?:@[a-z0-9._-]+\/)?[a-z0-9][a-z0-9@._+-]{0,127}$/i;
const SAFE_BREW_NAME_RE = /^[a-z0-9][a-z0-9@._+-]{0,63}$/i;
const CODEX_STANDALONE_RE = /\/packages\/standalone\/(?:current|releases\/[^/]+)\/bin\/codex(?:\.exe)?$/i;

function safeRealpath(target: string | undefined): string | undefined {
  if (!target?.trim()) return undefined;
  try {
    return realpathSync(target);
  } catch {
    return target;
  }
}

/** 读取 Homebrew Cellar/<formula>/<ver>/INSTALL_RECEIPT.json 里的 source.tap（缺省或无法读取时返回 undefined） */
export function readHomebrewCellarTap(cellarVersionDir: string): string | undefined {
  try {
    const raw = readFileSync(join(cellarVersionDir, 'INSTALL_RECEIPT.json'), 'utf8');
    const parsed = JSON.parse(raw) as { source?: { tap?: unknown } };
    return typeof parsed?.source?.tap === 'string' && parsed.source.tap.trim()
      ? parsed.source.tap.trim()
      : undefined;
  } catch {
    return undefined;
  }
}

/** 根据 selectedPath / realPath 与配置识别本机已安装 CLI 的真实安装渠道（零子进程） */
export function detectInstallOrigin(input: {
  selectedPath?: string;
  realPath?: string;
  hasCustomCommand?: boolean;
  spec?: AgentLaunchSpec;
  readBrewTap?: (cellarVersionDir: string) => string | undefined;
}): { origin: CliInstallOrigin; packageName?: string; brewTap?: string; shimManager?: string } {
  if (input.hasCustomCommand) {
    return { origin: 'custom' };
  }
  const rawSelected = input.selectedPath?.trim() ?? '';
  const resolvedReal = input.realPath?.trim() || safeRealpath(rawSelected) || rawSelected;
  const normalizedSelected = rawSelected.replace(/\\/g, '/');
  const normalizedReal = resolvedReal.replace(/\\/g, '/');
  const combined = `${normalizedReal}\n${normalizedSelected}`;

  // 0. 版本管理器 Shim / 分发器必须最先拦截：
  // 例如 ~/.local/share/mise/shims/claude -> /opt/homebrew/Cellar/mise/.../bin/mise，
  // 若不先拦截会被误判为 Homebrew Formula `mise` 并生成 `brew upgrade mise`。
  // 注意：仅在入口路径（或非 node_modules 的真实路径）上匹配 `/shims/`，避免误伤 npm 包内部的 `node_modules/.../shims/cli.js`。
  const realInsideNodeModules = /\/node_modules\//.test(normalizedReal);
  const shimTarget = realInsideNodeModules ? normalizedSelected : combined;
  const shim = /\/(?:[^/\n]*(?:mise|asdf|nodenv|proto|pyenv|rbenv|jenv|vfox)[^/\n]*\/)?shims\/[^/\n]+$/im.exec(shimTarget);
  const dispatcher = /\/(mise|asdf|nodenv|proto|pyenv|rbenv|jenv|vfox|volta(?:-shim)?)(?:\.exe|\.cmd)?$/i.exec(normalizedReal);
  const voltaBin = /\/(?:\.volta|volta)\/bin\/[^/\n]+$/im.test(shimTarget);
  if (shim || dispatcher || voltaBin) {
    const rawMgr = (
      dispatcher?.[1]
      ?? /(mise|asdf|nodenv|proto|pyenv|rbenv|jenv|vfox)/i.exec(shim?.[0] ?? '')?.[1]
      ?? (voltaBin ? 'volta' : undefined)
    )?.toLowerCase();
    const manager = rawMgr === 'volta-shim' ? 'volta' : (rawMgr ?? '版本管理器');
    return { origin: 'unknown', shimManager: manager };
  }

  // 1. macOS App Bundle 内置二进制（如 ChatGPT.app / Codex.app / magpie.app）
  if (/(?:^|\/)Applications\/[^/]+\.app\//i.test(combined) || /\.app\/Contents\//i.test(combined)) {
    return { origin: 'app-bundle' };
  }

  // 2. Homebrew Formula（Cellar/<formula>/<ver>/...）
  const cellarMatch = /^((?:.*\/)?(?:opt\/homebrew|usr\/local)\/Cellar\/([^/]+)\/([^/]+))\//.exec(normalizedReal);
  if (cellarMatch?.[1] && cellarMatch[2] && SAFE_BREW_NAME_RE.test(cellarMatch[2])) {
    const reader = input.readBrewTap ?? readHomebrewCellarTap;
    const brewTap = reader(cellarMatch[1]);
    return {
      origin: 'homebrew-formula',
      packageName: cellarMatch[2],
      ...(brewTap ? { brewTap } : {}),
    };
  }

  // 3. Homebrew Cask（Caskroom/<cask>/...）
  const caskMatch = /(?:^|\/)(?:opt\/homebrew|usr\/local)\/Caskroom\/([^/]+)\//.exec(normalizedReal);
  if (caskMatch?.[1] && SAFE_BREW_NAME_RE.test(caskMatch[1])) {
    return { origin: 'homebrew-cask', packageName: caskMatch[1] };
  }

  // 4. Bun / pnpm 全局包必须先于 npm 识别，避免误用 npm 装出双份冲突
  if (/\/\.bun\/(?:bin|install\/global)\//.test(combined)) {
    const bunNm = /\/node_modules\/(@[^/]+\/[^/]+|[^/]+)\//.exec(normalizedReal);
    return {
      origin: 'bun',
      ...(bunNm?.[1] && SAFE_PKG_NAME_RE.test(bunNm[1]) ? { packageName: bunNm[1] } : {}),
    };
  }
  if (/\/(?:\.pnpm|pnpm\/global|Library\/pnpm)\//.test(combined)) {
    const pnpmNm = /\/node_modules\/(@[^/]+\/[^/]+|[^/]+)\//.exec(normalizedReal);
    return {
      origin: 'pnpm',
      ...(pnpmNm?.[1] && SAFE_PKG_NAME_RE.test(pnpmNm[1]) ? { packageName: pnpmNm[1] } : {}),
    };
  }

  // 5. npm / Node 全局包（node_modules/@scope/pkg 或 node_modules/pkg，或 fnm/nvm/volta/mise/asdf/nodenv/npm-global）
  const nmMatch = /\/node_modules\/(@[^/]+\/[^/]+|[^/]+)\//.exec(normalizedReal);
  if (nmMatch?.[1] && SAFE_PKG_NAME_RE.test(nmMatch[1])) {
    return { origin: 'npm', packageName: nmMatch[1] };
  }
  if (/\/(?:\.nvm|\.volta|\.npm-global|\.fnm|fnm\/(?:node-versions|aliases)|fnm_multishells|mise\/installs\/node|\.asdf\/installs\/nodejs|\.nodenv\/versions|lib\/node_modules)\//.test(combined)) {
    return { origin: 'npm' };
  }

  // 6. uv tool 安装目录
  const uvMatch = /\/\.local\/share\/uv\/tools\/([^/]+)\//.exec(normalizedReal);
  if (uvMatch?.[1] && SAFE_PKG_NAME_RE.test(uvMatch[1])) {
    return { origin: 'uv', packageName: uvMatch[1] };
  }

  // 6.5. Codex 官方独立安装器（~/.codex/packages/standalone/{current,releases/*}/bin/codex）
  if (
    (!input.spec || input.spec.id === 'codex')
    && (CODEX_STANDALONE_RE.test(normalizedReal) || CODEX_STANDALONE_RE.test(normalizedSelected))
  ) {
    return { origin: 'standalone' };
  }

  // 7. 官方 curl 脚本安装到 ~/.local/bin 等常规路径
  const hintCmd = input.spec?.meta.installHint.command?.trim() ?? '';
  if (hintCmd.startsWith('curl ') && rawSelected) {
    return { origin: 'script' };
  }

  return { origin: 'unknown' };
}

/** 剥离 npm 包名末尾的 @version / @tag（保留 @scope/ 前缀） */
function stripNpmTag(pkg: string): string {
  const clean = pkg.trim();
  const atIdx = clean.lastIndexOf('@');
  if (atIdx > 0) return clean.slice(0, atIdx);
  return clean;
}

/** 提取 `npm install -g <pkgs...>` 中声明的净包名列表 */
function extractNpmPresetPackages(command: string): string[] {
  const trimmed = command.trim();
  if (!trimmed.startsWith('npm install -g ')) return [];
  return trimmed
    .slice('npm install -g '.length)
    .trim()
    .split(/\s+/)
    .filter(tok => Boolean(tok) && !tok.startsWith('-'))
    .map(stripNpmTag)
    .filter(pkg => SAFE_PKG_NAME_RE.test(pkg));
}

/** 为 npm 包名追加 @latest（保留已有明确标签或 scoped 前缀） */
export function appendNpmLatestTag(pkg: string): string {
  const clean = pkg.trim();
  if (!clean) return clean;
  const atIdx = clean.lastIndexOf('@');
  if (atIdx > 0) return clean;
  return `${clean}@latest`;
}

/** 将 `npm install -g a b` 转换为 `npm install -g a@latest b@latest` */
export function buildNpmUpgradeCommand(installCommand: string): string | undefined {
  const trimmed = installCommand.trim();
  if (!trimmed.startsWith('npm install -g ')) return undefined;
  const pkgs = trimmed
    .slice('npm install -g '.length)
    .trim()
    .split(/\s+/)
    .filter(tok => Boolean(tok) && !tok.startsWith('-'));
  if (!pkgs.length || !pkgs.every(pkg => SAFE_PKG_NAME_RE.test(stripNpmTag(pkg)))) return undefined;
  return `npm install -g ${pkgs.map(appendNpmLatestTag).join(' ')}`;
}

/** 解析 brew install 命令，提取 formula / cask 名称与类型 */
function parseBrewInstallCommand(command: string): { isCask: boolean; target: string } | undefined {
  const trimmed = command.trim();
  if (!trimmed.startsWith('brew install ')) return undefined;
  const tokens = trimmed.slice('brew install '.length).trim().split(/\s+/).filter(Boolean);
  let isCask = false;
  let target = '';
  for (const tok of tokens) {
    if (tok === '--cask') {
      isCask = true;
      continue;
    }
    if (tok.startsWith('-')) continue;
    target = tok;
    break;
  }
  if (!target || target.includes('/') || !SAFE_BREW_NAME_RE.test(target)) return undefined;
  return { isCask, target };
}

/** 从预设的 AgentInstallHint 自动推导远端版本检查源 */
export function inferVersionSourceFromCommand(hint: AgentInstallHint): AgentVersionSource {
  if (hint.versionSource) return hint.versionSource;
  if (hint.manualOnly) return { kind: 'unsupported' };
  const trimmed = hint.command.trim();
  if (trimmed.startsWith('npm install -g ')) {
    const first = extractNpmPresetPackages(trimmed)[0];
    if (first) return { kind: 'npm', package: first };
  }
  const brew = parseBrewInstallCommand(trimmed);
  if (brew) {
    return brew.isCask
      ? { kind: 'brew-cask', name: brew.target }
      : { kind: 'brew-formula', name: brew.target };
  }
  if (trimmed.startsWith('uv tool install ')) {
    const first = trimmed.slice('uv tool install '.length).trim().split(/\s+/).find(t => t && !t.startsWith('-'));
    if (first && SAFE_PKG_NAME_RE.test(first)) return { kind: 'pypi', package: first };
  }
  return { kind: 'unsupported' };
}

/** 基于预设定义与本机真实安装路径，推导安全、不冲突的升级方案 */
export function resolveUpgradePlan(input: {
  spec?: AgentLaunchSpec;
  selectedPath?: string;
  realPath?: string;
  candidates?: readonly CliUpdateCheckCandidate[];
  hasCustomCommand?: boolean;
  env?: NodeJS.ProcessEnv;
  readBrewTap?: (cellarVersionDir: string) => string | undefined;
}): CliUpgradePlan {
  const env = input.env ?? process.env;
  const spec = input.spec;
  const { origin, packageName, brewTap, shimManager } = detectInstallOrigin({
    selectedPath: input.selectedPath,
    realPath: input.realPath,
    hasCustomCommand: input.hasCustomCommand,
    spec,
    readBrewTap: input.readBrewTap,
  });

  if (!spec || spec.source === 'custom') {
    return {
      installOrigin: origin === 'unknown' ? 'custom' : origin,
      versionSource: { kind: 'unsupported' },
      canUpgradeInApp: false,
      reason: '自定义引擎请通过本机终端手动更新',
    };
  }

  if (input.hasCustomCommand) {
    return {
      installOrigin: 'custom',
      versionSource: inferVersionSourceFromCommand(spec.meta.installHint),
      canUpgradeInApp: false,
      reason: '当前启用了自定义启动命令覆盖，请在终端自行更新对应二进制',
    };
  }

  const hint = spec.meta.installHint;
  const presetVersionSource = inferVersionSourceFromCommand(hint);

  if (shimManager) {
    return {
      installOrigin: 'unknown',
      versionSource: presetVersionSource,
      canUpgradeInApp: false,
      reason: `当前 CLI 通过 ${shimManager} shim 托管，请在终端使用对应版本环境更新以避免跨版本冲突`,
    };
  }

  if (hint.manualOnly) {
    return {
      installOrigin: origin,
      ...(packageName ? { originPackage: packageName } : {}),
      versionSource: { kind: 'unsupported' },
      canUpgradeInApp: false,
      reason: '该 Agent 为官网桌面应用或源码安装，请参考官方文档手动更新',
    };
  }

  if (origin === 'app-bundle') {
    // Codex 运行时会按 SemVer 自动优先选用版本号更高的可执行文件：
    // 若本机除 ChatGPT.app / Codex.app 外已存在可安全升级的 npm / Homebrew 候选，直接同源升级该候选即可无冲突切至新版。
    if (spec.id === 'codex' && input.candidates?.length) {
      for (const cand of input.candidates) {
        if (!cand.path || cand.path === input.selectedPath) continue;
        const altPlan = resolveUpgradePlan({
          spec,
          selectedPath: cand.path,
          realPath: cand.realPath,
          hasCustomCommand: false,
          env,
          readBrewTap: input.readBrewTap,
        });
        if (altPlan.canUpgradeInApp && altPlan.upgradeCommand) {
          return altPlan;
        }
      }
    }
    const appMatch = /(?:^|\/)([^/]+\.app)\/Contents\//i.exec((input.realPath ?? input.selectedPath ?? '').replace(/\\/g, '/'));
    const appLabel = appMatch?.[1];
    return {
      installOrigin: 'app-bundle',
      versionSource: presetVersionSource,
      canUpgradeInApp: false,
      reason: appLabel
        ? `当前 CLI 来自桌面应用 ${appLabel} 内置二进制，请在对应桌面应用内更新`
        : '当前 CLI 来自本机桌面应用内置二进制，请在对应桌面应用内更新',
    };
  }

  // pnpm / bun 全局安装：禁止用 npm 覆盖，防止装出双份冲突（仅提供同源手动命令供复制）
  if (origin === 'pnpm' || origin === 'bun') {
    const manualUpgradeCommand = packageName
      ? `${origin} add -g ${appendNpmLatestTag(packageName)}`
      : undefined;
    return {
      installOrigin: origin,
      ...(packageName ? { originPackage: packageName } : {}),
      versionSource: presetVersionSource,
      canUpgradeInApp: false,
      ...(manualUpgradeCommand ? { upgradeCommand: manualUpgradeCommand } : {}),
      reason: `当前 CLI 通过 ${origin} 全局安装，请使用 ${origin} 手动更新以避免双份冲突`,
    };
  }

  // 同源优先：Homebrew Formula（检查 INSTALL_RECEIPT.json 的 tap，非 homebrew/core 不误查 core API）
  if (origin === 'homebrew-formula' && packageName) {
    const isThirdPartyTap = Boolean(brewTap && brewTap !== 'homebrew/core');
    if (isThirdPartyTap) {
      return {
        installOrigin: origin,
        originPackage: packageName,
        versionSource: { kind: 'unsupported' },
        canUpgradeInApp: false,
        upgradeCommand: `brew upgrade ${packageName}`,
        reason: `当前 CLI 来自第三方 Homebrew Tap（${brewTap}），请在终端手动运行 brew upgrade`,
      };
    }
    const upgradeCommand = `brew upgrade ${packageName}`;
    const prereq = detectInstallPrereq(upgradeCommand, env);
    return {
      installOrigin: origin,
      originPackage: packageName,
      verifiedBrewPackage: packageName,
      versionSource: { kind: 'brew-formula', name: packageName },
      canUpgradeInApp: prereq.available,
      upgradeCommand,
      ...(!prereq.available ? { reason: prereq.detail } : {}),
    };
  }

  // 同源优先：Homebrew Cask
  if (origin === 'homebrew-cask' && packageName) {
    const upgradeCommand = `brew upgrade --cask ${packageName}`;
    const prereq = detectInstallPrereq(upgradeCommand, env);
    return {
      installOrigin: origin,
      originPackage: packageName,
      verifiedBrewPackage: packageName,
      versionSource: { kind: 'brew-cask', name: packageName },
      canUpgradeInApp: prereq.available,
      upgradeCommand,
      ...(!prereq.available ? { reason: prereq.detail } : {}),
    };
  }

  // 同源优先：Codex 官方独立安装器（~/.codex/packages/standalone/... -> codex update）
  if (origin === 'standalone' && spec.id === 'codex') {
    const rawSelected = input.selectedPath?.trim() ?? '';
    const resolvedSelected = safeRealpath(rawSelected) ?? '';
    const rawReal = input.realPath?.trim() || resolvedSelected || rawSelected;
    const selectedMatchesOnDisk = Boolean(
      rawSelected
      && (CODEX_STANDALONE_RE.test(rawSelected.replace(/\\/g, '/')) || CODEX_STANDALONE_RE.test(resolvedSelected.replace(/\\/g, '/'))),
    );
    const verifiedBin = selectedMatchesOnDisk ? rawSelected : rawReal;
    if (
      verifiedBin
      && !/[|&;<>`$()]/.test(verifiedBin)
      && (CODEX_STANDALONE_RE.test(rawReal.replace(/\\/g, '/')) || CODEX_STANDALONE_RE.test(verifiedBin.replace(/\\/g, '/')))
    ) {
      const resolvedOnPath = resolveExecutableOnHost('codex', env);
      const pathMatchesStandalone = Boolean(
        resolvedOnPath && safeRealpath(resolvedOnPath) === (safeRealpath(verifiedBin) ?? rawReal),
      );
      const upgradeCommand = pathMatchesStandalone
        ? 'codex update'
        : (/\s/.test(verifiedBin) ? `"${verifiedBin}" update` : `${verifiedBin} update`);
      return {
        installOrigin: 'standalone',
        verifiedStandaloneBinary: verifiedBin,
        versionSource: presetVersionSource,
        canUpgradeInApp: true,
        upgradeCommand,
      };
    }
  }

  const cmd = hint.command.trim();
  const presetNpmPkgs = extractNpmPresetPackages(cmd);
  const presetIsNpm = presetNpmPkgs.length > 0;
  const presetBrew = parseBrewInstallCommand(cmd);
  const presetIsUv = cmd.startsWith('uv tool install ');
  const presetIsCurl = cmd.startsWith('curl ');

  // 跨渠道冲突或 npm 迁包冲突检查（避免 EEXIST / 装出双份 / 拿旧包版本比新包最新）
  if (origin === 'npm') {
    if (!presetIsNpm) {
      const manualNpmCmd = packageName ? `npm install -g ${appendNpmLatestTag(packageName)}` : undefined;
      return {
        installOrigin: 'npm',
        ...(packageName ? { originPackage: packageName } : {}),
        versionSource: presetVersionSource,
        canUpgradeInApp: false,
        ...(manualNpmCmd ? { upgradeCommand: manualNpmCmd } : {}),
        reason: '当前 CLI 通过 npm 安装，与最新官方安装渠道不一致，请手动更新以避免双份冲突',
      };
    }
    if (packageName && !presetNpmPkgs.includes(packageName)) {
      return {
        installOrigin: 'npm',
        originPackage: packageName,
        versionSource: { kind: 'unsupported' },
        canUpgradeInApp: false,
        reason: `当前本机安装的是旧包或非对应包（${packageName}），上游已迁移至 ${presetNpmPkgs[0]}，请先卸载旧包后重装`,
      };
    }
  }

  if (origin === 'uv' && !presetIsUv) {
    return {
      installOrigin: 'uv',
      ...(packageName ? { originPackage: packageName } : {}),
      versionSource: { kind: 'unsupported' },
      canUpgradeInApp: false,
      reason: '当前 CLI 通过旧版 uv 渠道安装，与最新官方安装渠道不一致，建议卸载旧版后按新命令重装',
    };
  }

  // 无法确认本机安装来源时（如原生独立二进制 ~/.local/share/claude/versions/...），仅 curl 脚本预设允许复跑，
  // npm/brew/uv 预设一律拦截应用内覆盖升级，防止装出第二份阴影二进制
  if (origin === 'unknown' && !presetIsCurl) {
    const claudeNativeHint = spec.id === 'claude-code' && /\/\.local\/(?:bin\/claude|share\/claude\/versions\/)/.test(`${input.realPath ?? ''}\n${input.selectedPath ?? ''}`);
    return {
      installOrigin: 'unknown',
      versionSource: presetVersionSource,
      canUpgradeInApp: false,
      ...(claudeNativeHint ? { upgradeCommand: 'claude update' } : {}),
      reason: claudeNativeHint
        ? '当前 Claude Code 为原生独立安装版，请在终端运行 claude update 升级'
        : '无法确认本机 CLI 的安装来源，为避免装出双份冲突，请按原安装渠道手动更新',
    };
  }

  // 同源校验通过后推导白名单升级命令
  let upgradeCommand: string | undefined = hint.upgradeCommand?.trim() || undefined;
  if (!upgradeCommand) {
    if (presetIsNpm) {
      upgradeCommand = buildNpmUpgradeCommand(cmd);
    } else if (presetBrew) {
      upgradeCommand = presetBrew.isCask
        ? `brew upgrade --cask ${presetBrew.target}`
        : `brew upgrade ${presetBrew.target}`;
    } else if (presetIsUv) {
      const pkg = cmd.slice('uv tool install '.length).trim().split(/\s+/).find(t => t && !t.startsWith('-'));
      if (pkg && SAFE_PKG_NAME_RE.test(pkg)) upgradeCommand = `uv tool upgrade ${pkg}`;
    } else if (presetIsCurl) {
      upgradeCommand = cmd;
    }
  }

  if (!upgradeCommand) {
    return {
      installOrigin: origin,
      ...(packageName ? { originPackage: packageName } : {}),
      versionSource: presetVersionSource,
      canUpgradeInApp: false,
      reason: '暂无法为该 Agent 自动推导安全升级命令，请手动更新',
    };
  }

  let preferredBinDir: string | undefined;
  let verifiedNpmBinary: string | undefined;
  if (origin === 'npm') {
    const rawSel = input.selectedPath?.trim() ?? '';
    const stableSel = rawSel && isAbsolute(rawSel) ? normalizeStableBinaryPath(rawSel) : '';
    const resolvedReal = input.realPath?.trim() || safeRealpath(stableSel || rawSel) || stableSel || rawSel;
    const normReal = resolvedReal.replace(/\\/g, '/');

    // 优先从真实包路径 `<prefix>/lib/node_modules/<pkg>/...` 反推所属 Node 安装目录 `<prefix>/bin`
    // （解决 `~/.local/bin/gemini -> .../fnm/.../v22/installation/lib/node_modules/...` 且 `~/.local/bin` 另有 npm 的错绑问题）
    const posixPrefixMatch = /^(.*)\/lib\/node_modules\/(?:@[^/]+\/[^/]+|[^/]+)(?:\/|$)/.exec(normReal);
    const winPrefixMatch = !posixPrefixMatch && /^[A-Za-z]:\//.test(normReal)
      ? /^(.*)\/node_modules\/(?:@[^/]+\/[^/]+|[^/]+)(?:\/|$)/.exec(normReal)
      : null;
    const owningPrefix = posixPrefixMatch?.[1] ?? winPrefixMatch?.[1];
    const isWinPath = Boolean(winPrefixMatch) || /^[A-Za-z]:[\\/]/.test(resolvedReal);
    const owningBinDir = owningPrefix
      ? (winPrefixMatch ? owningPrefix : `${owningPrefix}/bin`)
      : (stableSel ? dirname(stableSel) : undefined);

    if (owningBinDir) {
      const npmName = isWinPath ? 'npm.cmd' : 'npm';
      const nodeName = isWinPath ? 'node.exe' : 'node';
      const isExec = (p: string): boolean => {
        try {
          accessSync(p, fsConstants.X_OK);
          return true;
        } catch {
          return false;
        }
      };
      const expectedNpm = join(owningBinDir, npmName);
      const hasSiblingNpm = isExec(expectedNpm);
      const hasSiblingNode = isExec(join(owningBinDir, nodeName));
      const normOwningBin = owningBinDir.replace(/\\/g, '/');
      const isManagedNodeRuntime = isVersionManagerPath(normOwningBin)
        || /\/node-versions\/[^/]+\/installation(?:\/bin)?$/i.test(normOwningBin)
        || /\/versions\/node\/[^/]+(?:\/bin)?$/i.test(normOwningBin)
        || /\/installs\/node(?:js)?\/[^/]+(?:\/bin)?$/i.test(normOwningBin)
        || hasSiblingNode
        || hasSiblingNpm;
      const targetExistsOnDisk = existsSync(owningBinDir)
        || Boolean(stableSel && existsSync(stableSel))
        || Boolean(resolvedReal && existsSync(resolvedReal));

      if (isManagedNodeRuntime) {
        if (targetExistsOnDisk && !hasSiblingNpm) {
          return {
            installOrigin: origin,
            ...(packageName ? { originPackage: packageName } : {}),
            preferredBinDir: owningBinDir,
            versionSource: presetVersionSource,
            canUpgradeInApp: false,
            upgradeCommand,
            reason: `当前 CLI 所属的 Node 环境缺少可执行 npm（${expectedNpm}），已阻止跨版本回退到其他 npm，请在该环境中修复 npm 或手动更新`,
          };
        }
        preferredBinDir = owningBinDir;
        if (hasSiblingNpm || isVersionManagerPath(normOwningBin)) {
          verifiedNpmBinary = expectedNpm;
        }
      }
    }
  }
  const prereqEnv = preferredBinDir
    ? { ...env, PATH: [preferredBinDir, env.PATH ?? ''].filter(Boolean).join(delimiter) }
    : env;
  const prereq = detectInstallPrereq(upgradeCommand, prereqEnv);
  return {
    installOrigin: origin,
    ...(packageName ? { originPackage: packageName } : {}),
    ...(preferredBinDir ? { preferredBinDir } : {}),
    ...(verifiedNpmBinary ? { verifiedNpmBinary } : {}),
    versionSource: presetVersionSource,
    canUpgradeInApp: prereq.available,
    upgradeCommand,
    ...(!prereq.available ? { reason: prereq.detail } : {}),
  };
}

interface ParsedVersion {
  nums: number[];
  pre?: string[];
}

function parseComparableVersion(raw: string): ParsedVersion | null {
  const cleaned = raw.trim().replace(/^v/i, '').split(',')[0]?.split('+')[0]?.trim() ?? '';
  if (!cleaned) return null;
  const dashIdx = cleaned.indexOf('-');
  const corePart = dashIdx >= 0 ? cleaned.slice(0, dashIdx) : cleaned;
  const prePart = dashIdx >= 0 ? cleaned.slice(dashIdx + 1) : undefined;
  if (!/^\d+(?:\.\d+){1,3}$/.test(corePart)) return null;
  const nums = corePart.split('.').map(n => Number.parseInt(n, 10));
  if (nums.some(n => !Number.isFinite(n))) return null;
  const pre = prePart ? prePart.split('.').filter(Boolean) : undefined;
  return { nums, ...(pre?.length ? { pre } : {}) };
}

/**
 * 通用 CLI 版本比较：返回 <0 表示 current 较旧、0 表示一致、>0 表示 current 较新、null 表示格式无法自动比对。
 * 支持 2～4 段版本号、日期版本号（如 2026.12.12）、Homebrew 逗号构建号与 SemVer prerelease。
 */
export function compareCliVersion(current: string, latest: string): number | null {
  const aTrim = current.trim().replace(/^v/i, '');
  const bTrim = latest.trim().replace(/^v/i, '');
  if (!aTrim || !bTrim) return null;
  if (aTrim === bTrim) return 0;

  const pa = parseComparableVersion(aTrim);
  const pb = parseComparableVersion(bTrim);
  if (!pa || !pb) return null;

  const maxLen = Math.max(pa.nums.length, pb.nums.length);
  for (let i = 0; i < maxLen; i++) {
    const na = pa.nums[i] ?? 0;
    const nb = pb.nums[i] ?? 0;
    if (na !== nb) return na - nb;
  }

  if (!pa.pre && !pb.pre) return 0;
  if (pa.pre && !pb.pre) return -1;
  if (!pa.pre && pb.pre) return 1;

  const preA = pa.pre!;
  const preB = pb.pre!;
  const maxPre = Math.max(preA.length, preB.length);
  for (let i = 0; i < maxPre; i++) {
    const sa = preA[i];
    const sb = preB[i];
    if (sa === undefined) return -1;
    if (sb === undefined) return 1;
    if (sa === sb) continue;
    const da = /^\d+$/.test(sa);
    const db = /^\d+$/.test(sb);
    if (da && db) return Number.parseInt(sa, 10) - Number.parseInt(sb, 10);
    if (da) return -1;
    if (db) return 1;
    return sa < sb ? -1 : 1;
  }
  return 0;
}

async function fetchLatestFromSource(
  source: AgentVersionSource,
  fetchFn: typeof fetch,
  timeoutMs: number,
): Promise<{ ok: true; latestVersion: string } | { ok: false; unsupported?: boolean; error: string }> {
  if (source.kind === 'unsupported') {
    return { ok: false, unsupported: true, error: '该安装方式暂不提供公开远端版本接口' };
  }

  let url: string;
  if (source.kind === 'npm') {
    const encoded = source.package.startsWith('@')
      ? `@${encodeURIComponent(source.package.slice(1))}`
      : encodeURIComponent(source.package);
    url = `https://registry.npmjs.org/${encoded}/latest`;
  } else if (source.kind === 'brew-formula') {
    url = `https://formulae.brew.sh/api/formula/${encodeURIComponent(source.name)}.json`;
  } else if (source.kind === 'brew-cask') {
    url = `https://formulae.brew.sh/api/cask/${encodeURIComponent(source.name)}.json`;
  } else {
    url = `https://pypi.org/pypi/${encodeURIComponent(source.package)}/json`;
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetchFn(url, {
      method: 'GET',
      headers: { accept: 'application/json', 'user-agent': 'armil-cli-updater/1.0' },
      signal: controller.signal,
    });
    if (!res.ok) {
      return { ok: false, error: `上游源返回 HTTP ${res.status}` };
    }
    const body = await res.json() as Record<string, unknown>;
    let rawVersion: unknown;
    if (source.kind === 'npm') {
      rawVersion = body.version;
    } else if (source.kind === 'brew-formula') {
      rawVersion = (body.versions as Record<string, unknown> | undefined)?.stable;
    } else if (source.kind === 'brew-cask') {
      rawVersion = body.version;
    } else {
      rawVersion = (body.info as Record<string, unknown> | undefined)?.version;
    }
    const latestVersion = typeof rawVersion === 'string' ? rawVersion.trim().replace(/^v/i, '') : '';
    if (!latestVersion) {
      return { ok: false, error: '上游源响应缺少版本字段' };
    }
    return { ok: true, latestVersion };
  } catch (err) {
    const msg = err instanceof Error && err.name === 'AbortError'
      ? '检查更新超时'
      : (err instanceof Error ? err.message : String(err));
    return { ok: false, error: msg };
  } finally {
    clearTimeout(timer);
  }
}

const DEFAULT_ERROR_RETRY_MS = 60_000;

export function versionSourceKey(source: AgentVersionSource): string | undefined {
  if (source.kind === 'unsupported') return undefined;
  if (source.kind === 'npm') return `npm:${source.package}`;
  if (source.kind === 'brew-formula') return `brew-formula:${source.name}`;
  if (source.kind === 'brew-cask') return `brew-cask:${source.name}`;
  return `pypi:${source.package}`;
}

export type RemoteVersionRecord =
  | { ok: true; latestVersion: string; checkedAt: string; at: number; ttlMs: number }
  | { ok: false; unsupported?: boolean; error: string; checkedAt: string; at: number; ttlMs: number };

/**
 * 远端版本事实缓存：严格只缓存「上游包 → 最新版本 / 错误」的远端事实，
 * 绝不混入本机安装来源或升级命令推导；自带按 sourceKey 的 single-flight 并发合并与显式错误短 TTL。
 */
export class RemoteVersionCache {
  private readonly cache = new Map<string, RemoteVersionRecord>();
  private readonly inFlight = new Map<string, { promise: Promise<RemoteVersionRecord>; force: boolean }>();
  private readonly cacheTtlMs: number;
  private readonly errorRetryMs: number;
  private readonly timeoutMs: number;
  private readonly fetchFn: typeof fetch;
  private readonly now: () => number;
  private lastCheckedAt?: string;

  constructor(options: {
    cacheTtlMs?: number;
    errorRetryMs?: number;
    timeoutMs?: number;
    fetchFn?: typeof fetch;
    now?: () => number;
  } = {}) {
    this.cacheTtlMs = Math.max(1_000, options.cacheTtlMs ?? DEFAULT_CACHE_TTL_MS);
    this.errorRetryMs = Math.max(1_000, Math.min(options.errorRetryMs ?? DEFAULT_ERROR_RETRY_MS, this.cacheTtlMs));
    this.timeoutMs = Math.max(500, Math.min(options.timeoutMs ?? DEFAULT_TIMEOUT_MS, 20_000));
    this.fetchFn = options.fetchFn ?? fetch;
    this.now = options.now ?? Date.now;
  }

  get(source: AgentVersionSource): RemoteVersionRecord | undefined {
    const key = versionSourceKey(source);
    if (!key) return undefined;
    const entry = this.cache.get(key);
    if (!entry) return undefined;
    if (this.now() - entry.at >= entry.ttlMs) return undefined;
    return entry;
  }

  getLastCheckedAt(): string | undefined {
    return this.lastCheckedAt;
  }

  invalidate(source?: AgentVersionSource): void {
    if (!source) {
      this.cache.clear();
      return;
    }
    const key = versionSourceKey(source);
    if (key) this.cache.delete(key);
  }

  async fetch(source: AgentVersionSource, options: { force?: boolean } = {}): Promise<RemoteVersionRecord> {
    const key = versionSourceKey(source);
    const nowMs = this.now();
    const checkedAt = new Date(nowMs).toISOString();
    if (!key) {
      return {
        ok: false,
        unsupported: true,
        error: '该安装方式暂不提供公开远端版本接口',
        checkedAt,
        at: nowMs,
        ttlMs: this.cacheTtlMs,
      };
    }

    const force = Boolean(options.force);
    if (!force) {
      const cached = this.get(source);
      if (cached) return cached;
    }

    const active = this.inFlight.get(key);
    if (active && (!force || active.force)) {
      return active.promise;
    }

    const run = fetchLatestFromSource(source, this.fetchFn, this.timeoutMs).then(fetched => {
      const doneMs = this.now();
      const doneIso = new Date(doneMs).toISOString();
      this.lastCheckedAt = doneIso;
      const record: RemoteVersionRecord = fetched.ok
        ? {
          ok: true,
          latestVersion: fetched.latestVersion,
          checkedAt: doneIso,
          at: doneMs,
          ttlMs: this.cacheTtlMs,
        }
        : {
          ok: false,
          ...(fetched.unsupported ? { unsupported: true } : {}),
          error: fetched.error,
          checkedAt: doneIso,
          at: doneMs,
          ttlMs: fetched.unsupported ? this.cacheTtlMs : this.errorRetryMs,
        };
      this.cache.set(key, record);
      return record;
    }).finally(() => {
      if (this.inFlight.get(key)?.promise === run) {
        this.inFlight.delete(key);
      }
    });

    this.inFlight.set(key, { promise: run, force });
    return run;
  }
}

export class CliUpdateManager {
  private readonly catalog: AgentCatalog;
  private readonly env: NodeJS.ProcessEnv;
  private readonly cacheTtlMs: number;
  private readonly maxConcurrency: number;
  private readonly now: () => number;
  private readonly readBrewTap?: (cellarVersionDir: string) => string | undefined;
  readonly remoteCache: RemoteVersionCache;
  /** 记录最近一次检查过的引擎元数据，供不支持远端源的引擎回显与向后兼容 getCached(engine, match) */
  private readonly lastCheckedByEngine = new Map<EngineId, {
    result: CliUpdateCheckResult;
    at: number;
    hasCustomCommand: boolean;
    sourceKey?: string;
  }>();

  constructor(options: CliUpdateManagerOptions = {}) {
    this.catalog = options.catalog ?? DEFAULT_AGENT_CATALOG;
    this.env = options.env ?? process.env;
    this.cacheTtlMs = Math.max(1_000, options.cacheTtlMs ?? DEFAULT_CACHE_TTL_MS);
    this.maxConcurrency = Math.max(1, Math.min(options.maxConcurrency ?? DEFAULT_MAX_CONCURRENCY, 12));
    this.now = options.now ?? Date.now;
    this.readBrewTap = options.readBrewTap;
    this.remoteCache = new RemoteVersionCache({
      cacheTtlMs: this.cacheTtlMs,
      timeoutMs: options.timeoutMs,
      fetchFn: options.fetchFn,
      now: this.now,
    });
  }

  getLastCheckedAt(): string | undefined {
    let latest = this.remoteCache.getLastCheckedAt();
    for (const entry of this.lastCheckedByEngine.values()) {
      if (!latest || entry.result.checkedAt > latest) latest = entry.result.checkedAt;
    }
    return latest;
  }

  /** 将远端缓存事实与实时本机升级方案纯函数组合为 CliUpdateCheckResult（零缓存污染，切换渠道立即生效） */
  private combinePlanAndRemote(
    target: CliUpdateCheckTarget,
    plan: CliUpgradePlan,
    remote: RemoteVersionRecord,
  ): CliUpdateCheckResult {
    const normalizedInputVer = target.installedVersion?.trim().replace(/^v/i, '') || undefined;
    if (!remote.ok) {
      return {
        engine: target.engine,
        status: remote.unsupported ? 'unsupported' : 'error',
        ...(normalizedInputVer ? { installedVersion: normalizedInputVer } : {}),
        installOrigin: plan.installOrigin,
        ...(plan.originPackage ? { originPackage: plan.originPackage } : {}),
        canUpgradeInApp: plan.canUpgradeInApp,
        ...(plan.upgradeCommand ? { upgradeCommand: plan.upgradeCommand } : {}),
        reason: plan.reason ?? remote.error,
        checkedAt: remote.checkedAt,
      };
    }

    const latestVersion = remote.latestVersion;
    let status: CliUpdateStatus;
    let reason = plan.reason;
    if (!normalizedInputVer) {
      status = 'unsupported';
      reason = reason ?? `远端最新 v${latestVersion}（未能读出本机版本号）`;
    } else {
      const cmp = compareCliVersion(normalizedInputVer, latestVersion);
      if (cmp === null) {
        status = 'unsupported';
        reason = reason ?? `本机 ${normalizedInputVer} / 远端 ${latestVersion}（版本格式无法自动比对）`;
      } else if (cmp < 0) {
        status = 'update-available';
      } else {
        status = 'up-to-date';
      }
    }

    return {
      engine: target.engine,
      status,
      ...(normalizedInputVer ? { installedVersion: normalizedInputVer } : {}),
      latestVersion,
      installOrigin: plan.installOrigin,
      ...(plan.originPackage ? { originPackage: plan.originPackage } : {}),
      canUpgradeInApp: plan.canUpgradeInApp,
      ...(plan.upgradeCommand ? { upgradeCommand: plan.upgradeCommand } : {}),
      ...(reason ? { reason } : {}),
      checkedAt: remote.checkedAt,
    };
  }

  /**
   * 推荐读路径：按当前实时的本机目标（selectedPath / realPath / candidates / installedVersion / hasCustomCommand）
   * 实时推导升级方案，并与 RemoteVersionCache 中的远端事实纯组合；
   * 用户切换安装渠道或升级本地版本后，无需等 15 分钟即可立刻看到正确的 installOrigin / upgradeCommand。
   */
  projectCached(target: CliUpdateCheckTarget): CliUpdateCheckResult | undefined {
    if (!target.installed) return undefined;
    const plan = this.resolvePlanForTarget(target);
    const normalizedInputVer = target.installedVersion?.trim().replace(/^v/i, '') || undefined;
    if (plan.versionSource.kind === 'unsupported') {
      const meta = this.lastCheckedByEngine.get(target.engine);
      if (!meta || this.now() - meta.at >= this.cacheTtlMs) return undefined;
      return {
        engine: target.engine,
        status: 'unsupported',
        ...(normalizedInputVer ? { installedVersion: normalizedInputVer } : {}),
        installOrigin: plan.installOrigin,
        ...(plan.originPackage ? { originPackage: plan.originPackage } : {}),
        canUpgradeInApp: plan.canUpgradeInApp,
        ...(plan.upgradeCommand ? { upgradeCommand: plan.upgradeCommand } : {}),
        reason: plan.reason ?? (plan.canUpgradeInApp ? '官方脚本安装方式不提供版本比对，可直接重新运行官方脚本更新' : '暂不支持自动检查版本'),
        checkedAt: meta.result.checkedAt,
      };
    }

    const remote = this.remoteCache.get(plan.versionSource);
    if (!remote) return undefined;
    return this.combinePlanAndRemote(target, plan, remote);
  }

  /** 读取未过期且与当前本机版本/自定义命令状态一致的缓存结果（保留供已有单测与轻量调用兼容） */
  getCached(
    engine: EngineId,
    match?: { installedVersion?: string; hasCustomCommand?: boolean },
  ): CliUpdateCheckResult | undefined {
    const entry = this.lastCheckedByEngine.get(engine);
    if (!entry) return undefined;
    if (this.now() - entry.at >= this.cacheTtlMs) return undefined;
    if (match?.hasCustomCommand !== undefined && entry.hasCustomCommand !== match.hasCustomCommand) {
      return undefined;
    }
    const normalizedVer = match?.installedVersion?.trim().replace(/^v/i, '') || undefined;
    if (normalizedVer && entry.result.installedVersion && entry.result.installedVersion !== normalizedVer) {
      return undefined;
    }
    return { ...entry.result };
  }

  listCached(): CliUpdateCheckResult[] {
    const out: CliUpdateCheckResult[] = [];
    const nowMs = this.now();
    for (const entry of this.lastCheckedByEngine.values()) {
      if (nowMs - entry.at < this.cacheTtlMs) out.push({ ...entry.result });
    }
    return out;
  }

  invalidate(engine?: EngineId): void {
    if (engine) {
      const prev = this.lastCheckedByEngine.get(engine);
      this.lastCheckedByEngine.delete(engine);
      if (prev?.sourceKey) {
        const spec = this.catalog.get(engine);
        if (spec) this.remoteCache.invalidate(inferVersionSourceFromCommand(spec.meta.installHint));
      }
    } else {
      this.lastCheckedByEngine.clear();
      this.remoteCache.invalidate();
    }
  }

  resolvePlanForTarget(target: CliUpdateCheckTarget): CliUpgradePlan {
    const spec = this.catalog.get(target.engine);
    return resolveUpgradePlan({
      spec,
      selectedPath: target.selectedPath,
      realPath: target.realPath,
      candidates: target.candidates,
      hasCustomCommand: target.hasCustomCommand,
      env: this.env,
      readBrewTap: this.readBrewTap,
    });
  }

  async checkOne(
    target: CliUpdateCheckTarget,
    options: { force?: boolean } = {},
  ): Promise<CliUpdateCheckResult> {
    const nowMs = this.now();
    const normalizedInputVer = target.installedVersion?.trim().replace(/^v/i, '') || undefined;
    const hasCustomCommand = Boolean(target.hasCustomCommand);
    const checkedAt = new Date(nowMs).toISOString();
    const plan = this.resolvePlanForTarget(target);

    if (!target.installed) {
      return {
        engine: target.engine,
        status: 'unsupported',
        installOrigin: plan.installOrigin,
        canUpgradeInApp: false,
        reason: '本机尚未安装该 CLI',
        checkedAt,
      };
    }

    if (plan.versionSource.kind === 'unsupported') {
      const result: CliUpdateCheckResult = {
        engine: target.engine,
        status: 'unsupported',
        ...(normalizedInputVer ? { installedVersion: normalizedInputVer } : {}),
        installOrigin: plan.installOrigin,
        ...(plan.originPackage ? { originPackage: plan.originPackage } : {}),
        canUpgradeInApp: plan.canUpgradeInApp,
        ...(plan.upgradeCommand ? { upgradeCommand: plan.upgradeCommand } : {}),
        reason: plan.reason ?? (plan.canUpgradeInApp ? '官方脚本安装方式不提供版本比对，可直接重新运行官方脚本更新' : '暂不支持自动检查版本'),
        checkedAt,
      };
      this.lastCheckedByEngine.set(target.engine, { result, at: nowMs, hasCustomCommand });
      return { ...result };
    }

    const remote = await this.remoteCache.fetch(plan.versionSource, { force: options.force });
    const result = this.combinePlanAndRemote(target, plan, remote);
    this.lastCheckedByEngine.set(target.engine, {
      result,
      at: remote.at,
      hasCustomCommand,
      sourceKey: versionSourceKey(plan.versionSource),
    });
    return { ...result };
  }

  async checkMany(
    targets: readonly CliUpdateCheckTarget[],
    options: { force?: boolean } = {},
  ): Promise<CliUpdateCheckResult[]> {
    const results = new Array<CliUpdateCheckResult>(targets.length);
    let cursor = 0;
    const workerCount = Math.min(this.maxConcurrency, targets.length);
    await Promise.all(Array.from({ length: workerCount }, async () => {
      while (true) {
        const idx = cursor++;
        if (idx >= targets.length) break;
        results[idx] = await this.checkOne(targets[idx]!, options);
      }
    }));
    return results;
  }
}
