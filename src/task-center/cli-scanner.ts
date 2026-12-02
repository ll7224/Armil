/**
 * 本机 CLI Preflight 扫描器（AP-02）。
 *
 * 借鉴 Orca installed-agent-detection 与仓库既有 codex-bin.ts：
 * - 统一探测 Claude Code、Codex 与 agy 的本机可执行文件候选路径、版本与宿主默认鉴权态；
 * - 严格只读、不返回明文凭证、单子进程超时 3s、带结果缓存；
 * - 支持按引擎子集扫描（后台跳过已禁用引擎，避免无谓子进程开销）。
 */
import { execFile } from 'node:child_process';
import { accessSync, constants, existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, isAbsolute, join } from 'node:path';
import { promisify } from 'node:util';
import { compareCodexSemver, readCodexBinaryVersion, resolveCodexBinary } from './codex-bin.js';
import {
  agyOAuthTokenPath,
  createDefaultAgyAuthAdapter,
  type AgyAuthAdapter,
} from './agy-auth.js';
import { readClaudeBaseUrlHost, type SessionModelEngine } from './session-model.js';
import { BUILTIN_COCKPIT_ENGINES } from './engine-account-registry.js';

const execFileAsync = promisify(execFile);

export type HostAuthKind = 'oauth' | 'relay' | 'api-key' | 'none';

export interface CliBinaryCandidate {
  path: string;
  realPath: string;
  source: 'path' | 'local-bin' | 'homebrew' | 'app-bundle' | 'custom';
  version?: string;
  wrapper?: 'magpie';
}

export interface CliInstallHint {
  command: string;
  docsUrl: string;
  note: string;
}

export interface CliScanEntry {
  engine: SessionModelEngine;
  installed: boolean;
  candidates: CliBinaryCandidate[];
  selectedPath?: string;
  suggestedCommand?: string[];
  version?: string;
  hostAuthDetected: HostAuthKind;
  installHint: CliInstallHint;
  scannedAt: string;
}

export interface CliScannerOptions {
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  timeoutMs?: number;
  cacheTtlMs?: number;
  agyAuth?: AgyAuthAdapter;
  includeMacAppBundles?: boolean;
  /** 仅用于测试：替换 macOS App bundle 候选路径 */
  macAgyMagpiePath?: string;
}

export const CLI_INSTALL_HINTS: Record<SessionModelEngine, CliInstallHint> = {
  'claude-code': {
    command: 'npm install -g @anthropic-ai/claude-code',
    docsUrl: 'https://docs.anthropic.com/en/docs/claude-code',
    note: '安装后可直接在偃师内点击「官方账号登录」，或先在终端运行 claude auth login',
  },
  codex: {
    command: 'npm install -g @openai/codex',
    docsUrl: 'https://github.com/openai/codex',
    note: '安装后可直接在偃师内点击「官方账号登录」，也支持配置中转或 API Key',
  },
  agy: {
    command: 'curl -fsSL https://antigravity.google/install.sh | sh',
    docsUrl: 'https://antigravity.google/docs/getting-started',
    note: '支持未修改的 agy acp 协议与个人 Google 账号登录，也支持 GEMINI_API_KEY',
  },
};

const DEFAULT_SCAN_TIMEOUT_MS = 3_000;
const DEFAULT_CACHE_TTL_MS = 30_000;
const MAGPIE_DEFAULT_PATH = '/Applications/magpie.app/Contents/MacOS/magpie';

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

function extractSemver(raw: string): string | undefined {
  const match = /\b(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)\b/.exec(raw);
  return match?.[1];
}

async function probeBinaryVersion(
  binPath: string,
  args: string[],
  env: NodeJS.ProcessEnv,
  timeoutMs: number,
): Promise<string | undefined> {
  try {
    const { stdout, stderr } = await execFileAsync(binPath, args, {
      env,
      timeout: timeoutMs,
      encoding: 'utf8',
      maxBuffer: 64 * 1024,
    });
    return extractSemver(`${stdout}\n${stderr}`);
  } catch {
    return undefined;
  }
}

function collectCandidates(
  binName: string,
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
  extras: Array<{ path: string; source: CliBinaryCandidate['source']; wrapper?: 'magpie' }> = [],
): Array<{ path: string; realPath: string; source: CliBinaryCandidate['source']; wrapper?: 'magpie' }> {
  const home = env.HOME || homedir();
  const raw: Array<{ path: string; source: CliBinaryCandidate['source']; wrapper?: 'magpie' }> = [];
  const names = platform === 'win32' ? [`${binName}.exe`, `${binName}.cmd`, binName] : [binName];

  if (platform !== 'win32') {
    for (const name of names) raw.push({ path: join(home, '.local', 'bin', name), source: 'local-bin' });
  }
  const pathEnv = env.PATH ?? '';
  for (const dir of pathEnv.split(delimiter)) {
    const clean = dir.trim();
    if (!clean) continue;
    for (const name of names) raw.push({ path: join(clean, name), source: 'path' });
  }
  if (platform !== 'win32') {
    for (const dir of ['/opt/homebrew/bin', '/usr/local/bin']) {
      for (const name of names) raw.push({ path: join(dir, name), source: 'homebrew' });
    }
  }
  raw.push(...extras);

  const seenReal = new Set<string>();
  const out: Array<{ path: string; realPath: string; source: CliBinaryCandidate['source']; wrapper?: 'magpie' }> = [];
  for (const item of raw) {
    if (!item.path || !isExecutableFile(item.path, platform)) continue;
    const realPath = safeRealpath(item.path) ?? item.path;
    if (seenReal.has(realPath)) continue;
    seenReal.add(realPath);
    out.push({ ...item, realPath });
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

export function suggestedCommandForCandidate(engine: SessionModelEngine, candidate: CliBinaryCandidate): string[] {
  if (engine === 'codex') return [candidate.path, 'app-server'];
  if (engine === 'agy') {
    return candidate.wrapper === 'magpie'
      ? [candidate.path, 'agy', 'run', 'acp']
      : [candidate.path, 'acp'];
  }
  return [candidate.path];
}

export class CliScanner {
  private readonly env: NodeJS.ProcessEnv;
  private readonly platform: NodeJS.Platform;
  private readonly timeoutMs: number;
  private readonly cacheTtlMs: number;
  private readonly agyAuth: AgyAuthAdapter;
  private readonly includeMacAppBundles?: boolean;
  private readonly macAgyMagpiePath: string;
  private readonly cache = new Map<SessionModelEngine, { entry: CliScanEntry; at: number }>();

  constructor(options: CliScannerOptions = {}) {
    this.env = options.env ?? process.env;
    this.platform = options.platform ?? process.platform;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_SCAN_TIMEOUT_MS;
    this.cacheTtlMs = options.cacheTtlMs ?? DEFAULT_CACHE_TTL_MS;
    this.agyAuth = options.agyAuth ?? createDefaultAgyAuthAdapter();
    this.includeMacAppBundles = options.includeMacAppBundles;
    this.macAgyMagpiePath = options.macAgyMagpiePath ?? MAGPIE_DEFAULT_PATH;
  }

  getCached(engine: SessionModelEngine): CliScanEntry | undefined {
    return this.cache.get(engine)?.entry;
  }

  async scanOne(engine: SessionModelEngine, options: { force?: boolean } = {}): Promise<CliScanEntry> {
    const now = Date.now();
    const cached = this.cache.get(engine);
    if (!options.force && cached && now - cached.at < this.cacheTtlMs) {
      return cached.entry;
    }

    let candidates: CliBinaryCandidate[] = [];
    let selected: CliBinaryCandidate | undefined;
    let hostAuthDetected: HostAuthKind = 'none';

    if (engine === 'claude-code') {
      const found = collectCandidates('claude', this.env, this.platform);
      candidates = await Promise.all(found.map(async item => ({
        ...item,
        ...(await probeBinaryVersion(item.path, ['--version'], this.env, this.timeoutMs).then(v => (v ? { version: v } : {}))),
      })));
      selected = candidates[0];
      hostAuthDetected = detectHostClaudeAuth(this.env);
    } else if (engine === 'codex') {
      const preferred = resolveCodexBinary(this.env, {
        platform: this.platform,
        includeMacAppBundles: this.includeMacAppBundles,
        allowSpawn: true,
      });
      const macApps = this.platform === 'darwin' && this.includeMacAppBundles !== false
        ? [
          { path: '/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex', source: 'app-bundle' as const },
          { path: '/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex', source: 'app-bundle' as const },
          { path: '/Applications/Codex.app/Contents/Resources/codex', source: 'app-bundle' as const },
        ]
        : [];
      const found = collectCandidates('codex', this.env, this.platform, macApps);
      candidates = found.map(item => {
        const version = readCodexBinaryVersion(item.path, { allowSpawn: true });
        return { ...item, ...(version ? { version } : {}) };
      });
      candidates.sort((a, b) => {
        if (a.version && b.version) {
          const cmp = compareCodexSemver(b.version, a.version);
          if (cmp !== 0) return cmp;
        } else if (a.version) return -1;
        else if (b.version) return 1;
        return 0;
      });
      selected = candidates.find(c => c.path === preferred || c.realPath === safeRealpath(preferred)) ?? candidates[0];
      hostAuthDetected = detectHostCodexAuth(this.env);
    } else {
      const magpieExtras = this.platform === 'darwin' && this.includeMacAppBundles !== false && this.macAgyMagpiePath
        ? [{ path: this.macAgyMagpiePath, source: 'app-bundle' as const, wrapper: 'magpie' as const }]
        : [];
      const found = collectCandidates('agy', this.env, this.platform, magpieExtras);
      candidates = await Promise.all(found.map(async item => {
        const versionArgs = item.wrapper === 'magpie' ? ['agy', 'run', '--version'] : ['--version'];
        const version = await probeBinaryVersion(item.path, versionArgs, this.env, this.timeoutMs);
        return { ...item, ...(version ? { version } : {}) };
      }));
      // 优先选择原生 agy 二进制，找不到原生时再回落 Magpie 包装
      selected = candidates.find(c => !c.wrapper) ?? candidates[0];
      hostAuthDetected = await detectHostAgyAuth(this.env, this.agyAuth);
    }

    const entry: CliScanEntry = {
      engine,
      installed: Boolean(selected),
      candidates,
      ...(selected ? {
        selectedPath: selected.path,
        suggestedCommand: suggestedCommandForCandidate(engine, selected),
        ...(selected.version ? { version: selected.version } : {}),
      } : {}),
      hostAuthDetected,
      installHint: CLI_INSTALL_HINTS[engine],
      scannedAt: new Date(now).toISOString(),
    };
    this.cache.set(engine, { entry, at: now });
    return entry;
  }

  /** 扫描指定引擎子集（不传则扫描全部三家）；后台任务只传 enabledEngines 跳过禁用引擎 */
  async scan(engines: readonly SessionModelEngine[] = BUILTIN_COCKPIT_ENGINES, options: { force?: boolean } = {}): Promise<CliScanEntry[]> {
    const unique = [...new Set(engines)];
    return Promise.all(unique.map(engine => this.scanOne(engine, options)));
  }

  /** 校验用户自定义命令或二进制路径是否可执行并返回版本号 */
  async testCommand(
    engine: SessionModelEngine,
    command: readonly string[],
    customEnv?: Record<string, string>,
  ): Promise<{ ok: boolean; binaryPath?: string; version?: string; message: string }> {
    const bin = command[0]?.trim();
    if (!bin) return { ok: false, message: '命令不能为空' };
    const mergedEnv = { ...this.env, ...(customEnv ?? {}) };
    let resolvedBin = bin;
    if (isAbsolute(bin)) {
      if (!isExecutableFile(bin, this.platform)) {
        return { ok: false, message: `找不到可执行文件：${bin}` };
      }
    } else {
      const found = collectCandidates(bin, mergedEnv, this.platform)[0];
      if (!found) return { ok: false, message: `在 PATH 中找不到可执行文件：${bin}` };
      resolvedBin = found.path;
    }
    const versionArgs = engine === 'agy' && /magpie/i.test(resolvedBin)
      ? ['agy', 'run', '--version']
      : ['--version'];
    const version = await probeBinaryVersion(resolvedBin, versionArgs, mergedEnv, this.timeoutMs);
    if (!version) {
      return {
        ok: true,
        binaryPath: resolvedBin,
        message: `已找到可执行文件 ${resolvedBin}（未读出版本号，仍可用于启动）`,
      };
    }
    return {
      ok: true,
      binaryPath: resolvedBin,
      version,
      message: `检测通过：${resolvedBin} (v${version})`,
    };
  }
}
