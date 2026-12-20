/**
 * 本机 CLI 两级 Preflight 探测服务（EngineProbeService / CliScanner）。
 *
 * 架构不变量：
 * - 纯内存只读探测，绝不写 SQLite、绝不广播 SSE；
 * - Tier 1（`scanFast`）：纯文件系统 / PATH 存在性探测，零子进程（< 50ms 扫完 30+ 主流 Agent）；
 * - Tier 2（`scanOne` / `scan`）：
 *   1. 使用与发现/安装统一的 `ProbeEnv`（`buildProbeEnv`）执行 `--version`，避免 launchd 精简 PATH 下 `#!/usr/bin/env bun` 等包装脚本报 exit 127；
 *   2. 按引擎粒度 single-flight 合并并发探测，并按单调代际防止旧探测覆盖新探测；
 *   3. 按二进制指纹 `(realPath, mtimeMs, size, args)` 缓存版本结果：成功结果在二进制未变更前零子进程复用，失败/超时结果显式记录 `versionProbe` 状态并指数退避负缓存，二进制文件变更时立即失效重测；
 *   4. Codex 探测走异步 `readCodexBinaryVersionAsync`，不阻塞 Node 事件循环。
 */
import { execFile } from 'node:child_process';
import { accessSync, constants, existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, delimiter, dirname, isAbsolute, join } from 'node:path';
import { promisify } from 'node:util';
import { compareCodexSemver, readCodexBinaryVersionAsync } from './codex-bin.js';
import {
  agyOAuthTokenPath,
  createDefaultAgyAuthAdapter,
  type AgyAuthAdapter,
} from './agy-auth.js';
import { readClaudeBaseUrlHost, type SessionModelEngine } from './session-model.js';
import { BUILTIN_COCKPIT_ENGINES } from './engine-account-registry.js';
import {
  buildHostSearchDirEntries,
  buildProbeEnv,
  buildRuntimeEnvForBinary,
  clearHostSearchDirsCache,
  normalizeStableBinaryPath,
} from './probe-env.js';
import {
  ALL_BUILTIN_AGENT_SPECS,
  DEFAULT_AGENT_CATALOG,
  probeAcpHandshake,
  probePiRpcHandshake,
  type AgentCatalog,
  type AgentInstallHint,
  type AgentLaunchSpec,
  type DriverHandshakeResult,
  type EngineId,
  type EngineProtocol,
} from './engines/index.js';

const execFileAsync = promisify(execFile);

export type HostAuthKind = 'oauth' | 'relay' | 'api-key' | 'none';
export type CliVersionProbeStatus = 'ok' | 'timeout' | 'failed' | 'unparseable' | 'skipped';

export interface CliBinaryCandidate {
  path: string;
  realPath: string;
  source: 'path' | 'local-bin' | 'homebrew' | 'app-bundle' | 'custom';
  version?: string;
  versionProbe?: CliVersionProbeStatus;
  wrapper?: 'magpie';
}

export type CliInstallHint = AgentInstallHint;

export interface CliScanEntry {
  engine: SessionModelEngine;
  installed: boolean;
  candidates: CliBinaryCandidate[];
  selectedPath?: string;
  suggestedCommand?: string[];
  version?: string;
  /** 最近一次对选中二进制执行版本探测的结果分类，用于严格区分「未探测」与「探测超时/失败」 */
  versionProbe?: CliVersionProbeStatus;
  hostAuthDetected: HostAuthKind;
  installHint: CliInstallHint;
  scannedAt: string;
}

/** Tier 1 极速扫描条目（零子进程，用于 30+ 目录发现页瞬间点亮本机已装 CLI） */
export interface CliFastDetectEntry {
  engine: EngineId;
  installed: boolean;
  selectedPath?: string;
  suggestedCommand?: string[];
  hostAuthDetected: HostAuthKind;
  scannedAt: string;
}

export interface CliScannerOptions {
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  timeoutMs?: number;
  cacheTtlMs?: number;
  /** 版本探测失败/超时后的负缓存基础退避时长（默认 60s，指数退避上限 30m） */
  negativeBackoffBaseMs?: number;
  now?: () => number;
  agyAuth?: AgyAuthAdapter;
  catalog?: AgentCatalog;
  includeMacAppBundles?: boolean;
  /** 是否追加当前 Node 可执行文件所在目录（默认仅在未传入自定义 env 时启用，避免测试泄漏宿主 PATH） */
  includeExecDir?: boolean;
  /** 仅用于测试：替换 macOS App bundle 候选路径 */
  macAgyMagpiePath?: string;
}

interface BinaryFingerprintCacheEntry {
  version?: string;
  status: CliVersionProbeStatus;
  at: number;
  failCount: number;
}

const DEFAULT_FALLBACK_INSTALL_HINT: CliInstallHint = {
  command: '',
  docsUrl: 'https://agentclientprotocol.com',
  note: '请先在本机安装对应 CLI 并确认可执行文件位于 PATH 中，或直接指定绝对路径',
};

export const CLI_INSTALL_HINTS: Record<string, CliInstallHint> = Object.fromEntries(
  ALL_BUILTIN_AGENT_SPECS.map(spec => [spec.id, spec.meta.installHint]),
);

export function installHintForEngine(engine: string, catalog: AgentCatalog = DEFAULT_AGENT_CATALOG): CliInstallHint {
  return catalog.get(engine)?.meta.installHint ?? CLI_INSTALL_HINTS[engine] ?? DEFAULT_FALLBACK_INSTALL_HINT;
}

const DEFAULT_SCAN_TIMEOUT_MS = 3_000;
const DEFAULT_CACHE_TTL_MS = 30_000;
const DEFAULT_NEGATIVE_BACKOFF_BASE_MS = 60_000;
const MAX_NEGATIVE_BACKOFF_MS = 30 * 60_000;
const MAGPIE_DEFAULT_PATH = '/Applications/magpie.app/Contents/MacOS/magpie';

const SHIM_DISPATCHER_REALPATH_RE = /\/(mise|asdf|nodenv|proto|pyenv|rbenv|jenv|vfox|volta(?:-shim)?)(?:\.exe|\.cmd)?$/i;

function safeRealpath(target: string): string | undefined {
  try { return realpathSync(target); } catch { return undefined; }
}

function binaryFingerprintKey(binPath: string, realPath: string, args: readonly string[]): string | undefined {
  try {
    const st = statSync(realPath);
    if (!st.isFile()) return undefined;
    return `${binPath}\0${realPath}:${st.mtimeMs}:${st.size}:${args.join('\0')}`;
  } catch {
    return undefined;
  }
}

function candidateProbeRank(candidate: CliBinaryCandidate, preferNonWrapper = false): number {
  const wrapperPenalty = preferNonWrapper && candidate.wrapper ? 1 : 0;
  if (candidate.versionProbe === 'ok') return wrapperPenalty;
  if (candidate.versionProbe === 'unparseable' || candidate.versionProbe === 'skipped') return 2 + wrapperPenalty;
  return 4 + wrapperPenalty;
}

function selectBestCandidate(
  candidates: readonly CliBinaryCandidate[],
  options: { preferNonWrapper?: boolean } = {},
): CliBinaryCandidate | undefined {
  if (candidates.length <= 1) return candidates[0];
  let best = candidates[0];
  let bestRank = candidateProbeRank(best!, options.preferNonWrapper);
  for (let i = 1; i < candidates.length; i++) {
    const cur = candidates[i]!;
    const rank = candidateProbeRank(cur, options.preferNonWrapper);
    if (rank < bestRank) {
      best = cur;
      bestRank = rank;
    }
  }
  return best;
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

function extractSemver(raw: string): string | undefined {
  const match = /\b(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)\b/.exec(raw);
  return match?.[1];
}

async function execVersionProbe(
  binPath: string,
  args: readonly string[],
  env: NodeJS.ProcessEnv,
  timeoutMs: number,
): Promise<{ version?: string; status: CliVersionProbeStatus }> {
  try {
    const { stdout, stderr } = await execFileAsync(binPath, [...args], {
      env,
      timeout: timeoutMs,
      encoding: 'utf8',
      maxBuffer: 64 * 1024,
    });
    const version = extractSemver(`${stdout}\n${stderr}`);
    return version ? { version, status: 'ok' } : { status: 'unparseable' };
  } catch (err) {
    const e = err as NodeJS.ErrnoException & { killed?: boolean; signal?: string };
    const isTimeout = Boolean(e?.killed || e?.signal === 'SIGTERM' || e?.code === 'ETIMEDOUT');
    return { status: isTimeout ? 'timeout' : 'failed' };
  }
}

function collectCandidates(
  binNames: string | readonly string[],
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
  extras: Array<{ path: string; source: CliBinaryCandidate['source']; wrapper?: 'magpie' }> = [],
  options: { includeExecDir?: boolean; bypassCache?: boolean } = {},
): Array<{ path: string; realPath: string; source: CliBinaryCandidate['source']; wrapper?: 'magpie' }> {
  const list = typeof binNames === 'string' ? [binNames] : binNames;
  const raw: Array<{ path: string; source: CliBinaryCandidate['source']; wrapper?: 'magpie' }> = [];
  const dirEntries = buildHostSearchDirEntries(env, {
    platform,
    includeExecDir: options.includeExecDir,
    preferLocalBin: true,
    bypassCache: options.bypassCache,
  });

  for (const binName of list) {
    if (!binName) continue;
    if (isAbsolute(binName)) {
      raw.push({ path: binName, source: 'custom' });
      continue;
    }
    const names = platform === 'win32' ? [`${binName}.exe`, `${binName}.cmd`, binName] : [binName];
    for (const entry of dirEntries) {
      const source: CliBinaryCandidate['source'] = entry.kind === 'path'
        ? 'path'
        : entry.kind === 'homebrew'
          ? 'homebrew'
          : 'local-bin';
      for (const name of names) raw.push({ path: join(entry.dir, name), source });
    }
  }
  raw.push(...extras);

  const seenReal = new Set<string>();
  const out: Array<{ path: string; realPath: string; source: CliBinaryCandidate['source']; wrapper?: 'magpie' }> = [];
  for (const item of raw) {
    if (!item.path || !isExecutableFile(item.path, platform)) continue;
    const stablePath = normalizeStableBinaryPath(item.path);
    const effectivePath = isExecutableFile(stablePath, platform) ? stablePath : item.path;
    const realPath = safeRealpath(effectivePath) ?? effectivePath;
    const normReal = realPath.replace(/\\/g, '/');
    const dedupKey = SHIM_DISPATCHER_REALPATH_RE.test(normReal)
      ? `${basename(effectivePath).toLowerCase()}\0${realPath}`
      : realPath;
    if (seenReal.has(dedupKey)) continue;
    seenReal.add(dedupKey);
    out.push({ ...item, path: effectivePath, realPath });
  }
  return out;
}

function detectHostClaudeAuth(env: NodeJS.ProcessEnv): HostAuthKind {
  const host = readClaudeBaseUrlHost(env);
  if (host && host !== 'api.anthropic.com') return 'relay';
  if (env.ANTHROPIC_API_KEY?.trim() || env.ANTHROPIC_AUTH_TOKEN?.trim()) return 'api-key';
  const dir = env.CLAUDE_CONFIG_DIR || join(env.HOME || homedir(), '.claude');
  const settingsPath = join(dir, 'settings.json');
  try {
    const parsed = JSON.parse(readFileSync(settingsPath, 'utf8')) as { env?: Record<string, unknown>; apiKeyHelper?: unknown };
    if (parsed?.env?.ANTHROPIC_BASE_URL) return 'relay';
    if (parsed?.env?.ANTHROPIC_API_KEY || parsed?.env?.ANTHROPIC_AUTH_TOKEN || parsed?.apiKeyHelper) return 'api-key';
  } catch { /* ignore */ }
  if (existsSync(join(dir, '.credentials.json')) || existsSync(join(env.HOME || homedir(), '.claude.json'))) {
    return 'oauth';
  }
  return 'none';
}

function detectHostCodexAuth(env: NodeJS.ProcessEnv): HostAuthKind {
  if (env.OPENAI_BASE_URL?.trim() && !/api\.openai\.com|chatgpt\.com/i.test(env.OPENAI_BASE_URL)) return 'relay';
  const codexHome = env.CODEX_HOME || join(env.HOME || homedir(), '.codex');
  try {
    const toml = readFileSync(join(codexHome, 'config.toml'), 'utf8');
    if (/^\s*base_url\s*=\s*["'](?!https?:\/\/(?:api\.openai\.com|chatgpt\.com))/m.test(toml)) return 'relay';
    if (/^\s*model_provider\s*=\s*["'](?!openai["'])/m.test(toml)) return 'relay';
  } catch { /* ignore */ }
  if (existsSync(join(codexHome, 'auth.json'))) return 'oauth';
  if (env.OPENAI_API_KEY?.trim()) return 'api-key';
  return 'none';
}

async function detectHostAgyAuth(env: NodeJS.ProcessEnv, adapter: AgyAuthAdapter): Promise<HostAuthKind> {
  if (env.GEMINI_API_KEY?.trim()) return 'api-key';
  const home = env.HOME || homedir();
  if (existsSync(agyOAuthTokenPath(home))) return 'oauth';
  const meta = await adapter.readMetadataFingerprint(env);
  if (meta && /gemini\/antigravity:(?!-)|gemini\/jetski-cli:(?!-)|jetski-cli:(?!-)|antigravity:(?!-)/.test(meta)) {
    return 'oauth';
  }
  return 'none';
}

/** 面向任意 Preset / 自定义引擎的纯文件系统 + 环境变量只读鉴权探测（零子进程） */
function detectGenericHostAuth(spec: AgentLaunchSpec | undefined, env: NodeJS.ProcessEnv): HostAuthKind {
  const hints = spec?.detect.hostAuthHints;
  if (!hints) return 'none';
  if (hints.relayEnvVars?.some(key => Boolean(env[key]?.trim()))) return 'relay';
  if (hints.envVars?.some(key => Boolean(env[key]?.trim()))) return 'api-key';
  const home = env.HOME || homedir();
  if (hints.configPaths?.some(rel => existsSync(join(home, rel)))) return 'oauth';
  return 'none';
}

export function suggestedCommandForCandidate(
  engine: SessionModelEngine,
  candidate: CliBinaryCandidate,
  catalog: AgentCatalog = DEFAULT_AGENT_CATALOG,
): string[] {
  return catalog.suggestedCommandFor(engine, candidate.path, candidate.wrapper);
}

export class CliScanner {
  private readonly env: NodeJS.ProcessEnv;
  private readonly platform: NodeJS.Platform;
  private readonly timeoutMs: number;
  private readonly cacheTtlMs: number;
  private readonly negativeBackoffBaseMs: number;
  private readonly now: () => number;
  private readonly agyAuth: AgyAuthAdapter;
  private readonly catalog: AgentCatalog;
  private readonly includeMacAppBundles?: boolean;
  private readonly includeExecDir: boolean;
  private readonly macAgyMagpiePath: string;
  private readonly cache = new Map<SessionModelEngine, { entry: CliScanEntry; at: number }>();
  private readonly versionCache = new Map<string, BinaryFingerprintCacheEntry>();
  private readonly inFlight = new Map<SessionModelEngine, { promise: Promise<CliScanEntry>; force: boolean; gen: number }>();
  private readonly scanGen = new Map<SessionModelEngine, number>();

  constructor(options: CliScannerOptions = {}) {
    this.env = options.env ?? process.env;
    this.platform = options.platform ?? process.platform;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_SCAN_TIMEOUT_MS;
    this.cacheTtlMs = options.cacheTtlMs ?? DEFAULT_CACHE_TTL_MS;
    this.negativeBackoffBaseMs = Math.max(500, options.negativeBackoffBaseMs ?? DEFAULT_NEGATIVE_BACKOFF_BASE_MS);
    this.now = options.now ?? Date.now;
    this.agyAuth = options.agyAuth ?? createDefaultAgyAuthAdapter();
    this.catalog = options.catalog ?? DEFAULT_AGENT_CATALOG;
    this.includeMacAppBundles = options.includeMacAppBundles;
    this.includeExecDir = options.includeExecDir ?? (options.env === undefined);
    this.macAgyMagpiePath = options.macAgyMagpiePath ?? MAGPIE_DEFAULT_PATH;
  }

  getCached(engine: SessionModelEngine): CliScanEntry | undefined {
    return this.cache.get(engine)?.entry;
  }

  invalidate(engine?: SessionModelEngine): void {
    clearHostSearchDirsCache();
    if (engine) {
      this.cache.delete(engine);
    } else {
      this.cache.clear();
      this.versionCache.clear();
    }
  }

  private probeEnv(baseEnv: NodeJS.ProcessEnv = this.env, binaryPath?: string): NodeJS.ProcessEnv {
    return binaryPath
      ? buildRuntimeEnvForBinary(binaryPath, baseEnv, {
        platform: this.platform,
        includeExecDir: this.includeExecDir,
      })
      : buildProbeEnv(baseEnv, {
        platform: this.platform,
        includeExecDir: this.includeExecDir,
      });
  }

  private negativeBackoffMs(failCount: number): number {
    const exp = Math.min(8, Math.max(0, failCount - 1));
    return Math.min(MAX_NEGATIVE_BACKOFF_MS, this.negativeBackoffBaseMs * (2 ** exp));
  }

  private async probeBinaryVersionCached(
    binPath: string,
    realPath: string,
    args: readonly string[],
    options: { force?: boolean; env?: NodeJS.ProcessEnv } = {},
  ): Promise<{ version?: string; status: CliVersionProbeStatus }> {
    const nowMs = this.now();
    const fpKey = binaryFingerprintKey(binPath, realPath, args);
    const cached = fpKey ? this.versionCache.get(fpKey) : undefined;
    if (!options.force && cached) {
      if (cached.status === 'ok') {
        return { version: cached.version, status: 'ok' };
      }
      if (nowMs - cached.at < this.negativeBackoffMs(cached.failCount)) {
        return { status: cached.status };
      }
    }

    const result = await execVersionProbe(binPath, args, this.probeEnv(options.env ?? this.env, binPath), this.timeoutMs);
    if (fpKey) {
      const failCount = result.status === 'ok' ? 0 : (cached?.failCount ?? 0) + 1;
      const argsSuffix = `:${args.join('\0')}`;
      const pathPrefix = `${binPath}\0${realPath}:`;
      for (const existingKey of this.versionCache.keys()) {
        if (existingKey !== fpKey && existingKey.startsWith(pathPrefix) && existingKey.endsWith(argsSuffix)) {
          this.versionCache.delete(existingKey);
        }
      }
      this.versionCache.set(fpKey, {
        ...(result.version ? { version: result.version } : {}),
        status: result.status,
        at: this.now(),
        failCount,
      });
      while (this.versionCache.size > 256) {
        const oldest = this.versionCache.keys().next().value;
        if (oldest === undefined) break;
        this.versionCache.delete(oldest);
      }
    }
    return result;
  }

  /**
   * Tier 1 极速静态发现：仅查 PATH 与预设路径的文件存在性与宿主只读线索，零子进程。
   * 用于 30+ Agent 目录页毫秒级展示“本机已发现 · 未启用”。
   */
  scanOneFast(spec: AgentLaunchSpec): CliFastDetectEntry {
    const nowIso = new Date(this.now()).toISOString();
    const extras: Array<{ path: string; source: CliBinaryCandidate['source']; wrapper?: 'magpie' }> = [];
    if (this.platform === 'darwin' && this.includeMacAppBundles !== false) {
      if (spec.id === 'agy' && this.macAgyMagpiePath) {
        extras.push({ path: this.macAgyMagpiePath, source: 'app-bundle', wrapper: 'magpie' });
      } else {
        for (const p of spec.detect.extraPaths ?? []) {
          extras.push({ path: p, source: 'app-bundle' });
        }
      }
    }
    const candidates = collectCandidates(spec.detect.binaries, this.env, this.platform, extras, { includeExecDir: this.includeExecDir });
    const selected = spec.id === 'agy'
      ? (candidates.find(c => !c.wrapper) ?? candidates[0])
      : candidates[0];
    let hostAuthDetected: HostAuthKind = 'none';
    if (spec.id === 'claude-code') hostAuthDetected = detectHostClaudeAuth(this.env);
    else if (spec.id === 'codex') hostAuthDetected = detectHostCodexAuth(this.env);
    else if (spec.id === 'agy') {
      const home = this.env.HOME || homedir();
      hostAuthDetected = this.env.GEMINI_API_KEY?.trim()
        ? 'api-key'
        : existsSync(agyOAuthTokenPath(home))
          ? 'oauth'
          : 'none';
    } else {
      hostAuthDetected = detectGenericHostAuth(spec, this.env);
    }
    return {
      engine: spec.id,
      installed: Boolean(selected),
      ...(selected ? {
        selectedPath: selected.path,
        suggestedCommand: suggestedCommandForCandidate(spec.id, selected, this.catalog),
      } : {}),
      hostAuthDetected,
      scannedAt: nowIso,
    };
  }

  /** Tier 1 批量极速扫描：全目录 30+ Agent 均在毫秒级返回 */
  scanFast(specs: readonly AgentLaunchSpec[] = this.catalog.listAll()): CliFastDetectEntry[] {
    return specs.map(spec => this.scanOneFast(spec));
  }

  /** Tier 2 深度懒探测：单飞合并、二进制指纹缓存、失败指数退避负缓存，绝不写库或广播事件 */
  async scanOne(engine: SessionModelEngine, options: { force?: boolean } = {}): Promise<CliScanEntry> {
    const force = Boolean(options.force);
    const nowMs = this.now();
    const cached = this.cache.get(engine);
    if (!force && cached && nowMs - cached.at < this.cacheTtlMs) {
      return cached.entry;
    }

    const active = this.inFlight.get(engine);
    // 非 force 并发请求复用在途单飞；force 扫描（如升级后验证或显式重扫）始终开启新代际，避免拿到升级前启动的旧结果
    if (active && !force) {
      return active.promise;
    }

    const gen = (this.scanGen.get(engine) ?? 0) + 1;
    this.scanGen.set(engine, gen);

    const run = this.executeScanOne(engine, { force }).then(entry => {
      if (this.scanGen.get(engine) === gen) {
        this.cache.set(engine, { entry, at: this.now() });
      }
      return entry;
    }).finally(() => {
      if (this.inFlight.get(engine)?.gen === gen) {
        this.inFlight.delete(engine);
      }
    });

    this.inFlight.set(engine, { promise: run, force, gen });
    return run;
  }

  private async executeScanOne(engine: SessionModelEngine, options: { force: boolean }): Promise<CliScanEntry> {
    let candidates: CliBinaryCandidate[] = [];
    let selected: CliBinaryCandidate | undefined;
    let hostAuthDetected: HostAuthKind = 'none';
    const spec = this.catalog.get(engine);

    if (engine === 'claude-code') {
      const found = collectCandidates('claude', this.env, this.platform, [], { includeExecDir: this.includeExecDir, bypassCache: options.force });
      candidates = await Promise.all(found.map(async item => {
        const probe = await this.probeBinaryVersionCached(item.path, item.realPath, ['--version'], { force: options.force });
        return {
          ...item,
          ...(probe.version ? { version: probe.version } : {}),
          versionProbe: probe.status,
        };
      }));
      selected = selectBestCandidate(candidates);
      hostAuthDetected = detectHostClaudeAuth(this.env);
    } else if (engine === 'codex') {
      const home = this.env.HOME || homedir();
      const codexHome = this.env.CODEX_HOME || join(home, '.codex');
      const standaloneExtra = this.platform === 'win32'
        ? [{ path: join(codexHome, 'packages', 'standalone', 'current', 'bin', 'codex.exe'), source: 'local-bin' as const }]
        : [{ path: join(codexHome, 'packages', 'standalone', 'current', 'bin', 'codex'), source: 'local-bin' as const }];
      const macApps = this.platform === 'darwin' && this.includeMacAppBundles !== false
        ? [
          { path: '/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex', source: 'app-bundle' as const },
          { path: '/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex', source: 'app-bundle' as const },
          { path: '/Applications/Codex.app/Contents/Resources/codex', source: 'app-bundle' as const },
        ]
        : [];
      const found = collectCandidates('codex', this.env, this.platform, [...standaloneExtra, ...macApps], { includeExecDir: this.includeExecDir, bypassCache: options.force });
      candidates = await Promise.all(found.map(async item => {
        const staticProbe = await readCodexBinaryVersionAsync(item.path, { allowSpawn: false });
        const probe = staticProbe.status === 'ok'
          ? staticProbe
          : await this.probeBinaryVersionCached(item.path, item.realPath, ['--version'], { force: options.force });
        return {
          ...item,
          ...(probe.version ? { version: probe.version } : {}),
          versionProbe: probe.status,
        };
      }));
      candidates.sort((a, b) => {
        if (a.version && b.version) {
          const cmp = compareCodexSemver(b.version, a.version);
          if (cmp !== 0) return cmp;
        } else if (a.version) return -1;
        else if (b.version) return 1;
        return candidateProbeRank(a) - candidateProbeRank(b);
      });
      selected = candidates[0];
      hostAuthDetected = detectHostCodexAuth(this.env);
    } else if (engine === 'agy') {
      const magpieExtras = this.platform === 'darwin' && this.includeMacAppBundles !== false && this.macAgyMagpiePath
        ? [{ path: this.macAgyMagpiePath, source: 'app-bundle' as const, wrapper: 'magpie' as const }]
        : [];
      const found = collectCandidates('agy', this.env, this.platform, magpieExtras, { includeExecDir: this.includeExecDir, bypassCache: options.force });
      candidates = await Promise.all(found.map(async item => {
        const versionArgs = item.wrapper === 'magpie' ? ['agy', 'run', '--version'] : ['--version'];
        const probe = await this.probeBinaryVersionCached(item.path, item.realPath, versionArgs, { force: options.force });
        return {
          ...item,
          ...(probe.version ? { version: probe.version } : {}),
          versionProbe: probe.status,
        };
      }));
      // 优先选择探测成功的原生 agy 二进制，找不到可用原生时再回落可用的 Magpie 包装
      selected = selectBestCandidate(candidates, { preferNonWrapper: true });
      hostAuthDetected = await detectHostAgyAuth(this.env, this.agyAuth);
    } else {
      const binaries = spec?.detect.binaries ?? [engine];
      const extras = this.platform === 'darwin' && this.includeMacAppBundles !== false
        ? (spec?.detect.extraPaths ?? []).map(path => ({ path, source: 'app-bundle' as const }))
        : [];
      const found = collectCandidates(binaries, this.env, this.platform, extras, { includeExecDir: this.includeExecDir, bypassCache: options.force });
      const versionArgs = spec?.detect.versionArgs ?? ['--version'];
      candidates = await Promise.all(found.map(async item => {
        const probe = await this.probeBinaryVersionCached(item.path, item.realPath, versionArgs, { force: options.force });
        return {
          ...item,
          ...(probe.version ? { version: probe.version } : {}),
          versionProbe: probe.status,
        };
      }));
      selected = selectBestCandidate(candidates);
      hostAuthDetected = detectGenericHostAuth(spec, this.env);
    }

    return {
      engine,
      installed: Boolean(selected),
      candidates,
      ...(selected ? {
        selectedPath: selected.path,
        suggestedCommand: suggestedCommandForCandidate(engine, selected, this.catalog),
        ...(selected.version ? { version: selected.version } : {}),
        ...(selected.versionProbe ? { versionProbe: selected.versionProbe } : {}),
      } : {}),
      hostAuthDetected,
      installHint: installHintForEngine(engine, this.catalog),
      scannedAt: new Date(this.now()).toISOString(),
    };
  }

  /** 扫描指定引擎子集（不传则默认扫描老三家）；后台任务只传 enabledEngines 跳过禁用引擎 */
  async scan(engines: readonly SessionModelEngine[] = BUILTIN_COCKPIT_ENGINES, options: { force?: boolean } = {}): Promise<CliScanEntry[]> {
    const unique = [...new Set(engines)];
    return Promise.all(unique.map(engine => this.scanOne(engine, options)));
  }

  /** 校验用户自定义命令或二进制路径是否可执行并返回版本号（ACP / Pi-RPC 可选执行现场握手验证） */
  async testCommand(
    engine: SessionModelEngine,
    command: readonly string[],
    customEnv?: Record<string, string>,
    options: { handshakeProbe?: boolean; protocol?: EngineProtocol } = {},
  ): Promise<{ ok: boolean; binaryPath?: string; version?: string; message: string; handshake?: DriverHandshakeResult }> {
    const bin = command[0]?.trim();
    if (!bin) return { ok: false, message: '命令不能为空' };
    const mergedEnv = this.probeEnv({ ...this.env, ...(customEnv ?? {}) });
    let resolvedBin = bin;
    if (isAbsolute(bin)) {
      if (!isExecutableFile(bin, this.platform)) {
        return { ok: false, message: `找不到可执行文件：${bin}` };
      }
      resolvedBin = normalizeStableBinaryPath(bin);
    } else {
      const found = collectCandidates(bin, mergedEnv, this.platform, [], { includeExecDir: this.includeExecDir })[0];
      if (!found) return { ok: false, message: `在 PATH 中找不到可执行文件：${bin}` };
      resolvedBin = found.path;
    }
    const execEnv = this.probeEnv({ ...this.env, ...(customEnv ?? {}) }, resolvedBin);
    const spec = this.catalog.get(engine);
    const effectiveProtocol = options.protocol ?? spec?.protocol ?? 'acp';
    if (options.handshakeProbe && effectiveProtocol === 'pi-rpc') {
      const handshake = await probePiRpcHandshake({
        command: [resolvedBin, ...command.slice(1)],
        env: execEnv,
        timeoutMs: this.timeoutMs,
      });
      return {
        ok: handshake.ok,
        binaryPath: resolvedBin,
        ...(handshake.agentVersion ? { version: handshake.agentVersion } : {}),
        message: handshake.message,
        handshake,
      };
    }
    if (options.handshakeProbe && effectiveProtocol === 'acp') {
      const handshake = await probeAcpHandshake({
        command: [resolvedBin, ...command.slice(1)],
        env: execEnv,
        timeoutMs: this.timeoutMs,
        preferredVersion: spec?.quirks?.acpProtocolVersion,
      });
      return {
        ok: handshake.ok,
        binaryPath: resolvedBin,
        ...(handshake.agentVersion ? { version: handshake.agentVersion } : {}),
        message: handshake.message,
        handshake,
      };
    }
    const versionArgs = engine === 'agy' && /magpie/i.test(resolvedBin)
      ? ['agy', 'run', '--version']
      : (spec?.detect.versionArgs ?? ['--version']);
    const probe = await execVersionProbe(resolvedBin, versionArgs, execEnv, this.timeoutMs);
    if (!probe.version) {
      return {
        ok: true,
        binaryPath: resolvedBin,
        message: `已找到可执行文件 ${resolvedBin}（未读出版本号，仍可用于启动）`,
      };
    }
    return {
      ok: true,
      binaryPath: resolvedBin,
      version: probe.version,
      message: `检测通过：${resolvedBin} (v${probe.version})`,
    };
  }
}

export type EngineProbeService = CliScanner;
