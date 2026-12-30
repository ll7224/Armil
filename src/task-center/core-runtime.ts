/**
 * 任务中心核心运行时自省与磁盘版本变更检测（CR-01）。
 *
 * 零外部命令依赖（不 spawn git 子进程）：
 * - 启动时快照包版本、SQLite LATEST_SCHEMA_VERSION、Git HEAD 短哈希、PID 与托管方式；
 * - 运行中按 5s 缓存比对磁盘 package.json 与 .git/HEAD，自动感知代码已更新但核心尚未重启；
 * - 供 GET /api/v1/health 与 POST /api/v1/core/restart 统一消费。
 */
import { existsSync, readFileSync, statSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { LATEST_SCHEMA_VERSION } from './db.js';

export const CORE_MANAGED_BY_VALUES = ['launchd', 'systemd', 'sidecar', 'docker', 'manual'] as const;
export type CoreManagedBy = (typeof CORE_MANAGED_BY_VALUES)[number];

export interface CoreRuntimeMeta {
  coreVersion: string;
  schemaVersion: number;
  buildCommit?: string;
  startedAt: string;
  pid: number;
  managedBy: CoreManagedBy;
  canSelfRestart: boolean;
  configRestartRequired: boolean;
  codeUpdatePending: boolean;
  diskCommit?: string;
}

const INTERACTIVE_XPC_PREFIXES = [
  'com.apple.Terminal',
  'com.googlecode.iterm2',
  'application.',
  'dev.warp',
  'com.mitchellh.ghostty',
  'com.microsoft.VSCode',
  'com.todesktop',
  'com.cursor',
  'com.jetbrains',
  'net.kovidgoyal.kitty',
  'org.alacritty',
];

export function detectCoreManagedBy(
  env: NodeJS.ProcessEnv = process.env,
  opts: { hasDockerEnv?: boolean } = {},
): CoreManagedBy {
  const explicit = env.ARMIL_MANAGED_BY?.trim().toLowerCase();
  if (explicit === 'sidecar' || explicit === 'launchd' || explicit === 'systemd' || explicit === 'docker' || explicit === 'manual') {
    return explicit;
  }
  if (env.INVOCATION_ID?.trim()) return 'systemd';
  const xpc = env.XPC_SERVICE_NAME?.trim();
  if (xpc && xpc !== '0' && !INTERACTIVE_XPC_PREFIXES.some(prefix => xpc.startsWith(prefix))) {
    return 'launchd';
  }
  const hasDockerEnv = opts.hasDockerEnv ?? existsSync('/.dockerenv');
  if (hasDockerEnv) return 'docker';
  return 'manual';
}

function defaultRepoRoot(): string {
  // src/task-center/core-runtime.ts -> repo root
  return resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
}

function readPackageVersion(repoRoot: string): string {
  try {
    const raw = JSON.parse(readFileSync(join(repoRoot, 'package.json'), 'utf8')) as { version?: unknown };
    if (typeof raw.version === 'string' && raw.version.trim()) return raw.version.trim();
  } catch { /* ignore */ }
  return '0.0.0';
}

function resolveGitDir(repoRoot: string): { gitDir: string; commonDir: string } | undefined {
  const dotGit = join(repoRoot, '.git');
  try {
    const st = statSync(dotGit);
    if (st.isDirectory()) return { gitDir: dotGit, commonDir: dotGit };
    if (st.isFile()) {
      const content = readFileSync(dotGit, 'utf8').trim();
      const match = /^gitdir:\s*(.+)$/i.exec(content);
      if (!match) return undefined;
      const rawDir = match[1].trim();
      const gitDir = isAbsolute(rawDir) ? rawDir : resolve(repoRoot, rawDir);
      let commonDir = gitDir;
      try {
        const commondirText = readFileSync(join(gitDir, 'commondir'), 'utf8').trim();
        if (commondirText) {
          commonDir = isAbsolute(commondirText) ? commondirText : resolve(gitDir, commondirText);
        }
      } catch { /* normal repo without separate commondir */ }
      return { gitDir, commonDir };
    }
  } catch { /* not a git repo */ }
  return undefined;
}

function resolveGitRef(dirs: { gitDir: string; commonDir: string }, refName: string): string | undefined {
  for (const base of [dirs.gitDir, dirs.commonDir]) {
    try {
      const val = readFileSync(join(base, refName), 'utf8').trim();
      if (/^[0-9a-f]{7,40}$/i.test(val)) return val.slice(0, 7).toLowerCase();
    } catch { /* try next */ }
  }
  try {
    const packed = readFileSync(join(dirs.commonDir, 'packed-refs'), 'utf8');
    for (const line of packed.split('\n')) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#') || trimmed.startsWith('^')) continue;
      const space = trimmed.indexOf(' ');
      if (space > 0 && trimmed.slice(space + 1).trim() === refName) {
        const hash = trimmed.slice(0, space).trim();
        if (/^[0-9a-f]{7,40}$/i.test(hash)) return hash.slice(0, 7).toLowerCase();
      }
    }
  } catch { /* ignore */ }
  return undefined;
}

function readBundleManifest(repoRoot: string): { commit?: string; builtAt?: string } {
  try {
    const raw = JSON.parse(readFileSync(join(repoRoot, 'manifest.json'), 'utf8')) as {
      buildCommit?: unknown;
      builtAt?: unknown;
    };
    const commitRaw = typeof raw.buildCommit === 'string' ? raw.buildCommit.trim().toLowerCase() : '';
    const commit = /^[0-9a-f]{7,40}$/.test(commitRaw) ? commitRaw.slice(0, 7) : undefined;
    const builtAt = typeof raw.builtAt === 'string' && raw.builtAt.trim() ? raw.builtAt.trim() : undefined;
    return { ...(commit ? { commit } : {}), ...(builtAt ? { builtAt } : {}) };
  } catch { /* ignore */ }
  return {};
}

export function readDiskCodeFingerprint(repoRoot: string): { version: string; commit?: string; builtAt?: string } {
  const version = readPackageVersion(repoRoot);
  const dirs = resolveGitDir(repoRoot);
  if (!dirs) {
    const manifest = readBundleManifest(repoRoot);
    return { version, ...manifest };
  }
  try {
    const head = readFileSync(join(dirs.gitDir, 'HEAD'), 'utf8').trim();
    if (/^[0-9a-f]{7,40}$/i.test(head)) {
      return { version, commit: head.slice(0, 7).toLowerCase() };
    }
    const refMatch = /^ref:\s*(.+)$/i.exec(head);
    if (refMatch) {
      const commit = resolveGitRef(dirs, refMatch[1].trim());
      return { version, ...(commit ? { commit } : {}) };
    }
  } catch { /* ignore */ }
  return { version };
}

export interface CoreRuntimeInspectorOptions {
  repoRoot?: string;
  env?: NodeJS.ProcessEnv;
  hasDockerEnv?: boolean;
  startedAt?: string;
  pid?: number;
  schemaVersion?: number;
  isConfigRestartRequired?: () => boolean;
  ttlMs?: number;
  now?: () => number;
}

export interface CoreRuntimeInspector {
  inspect(forceRefresh?: boolean): CoreRuntimeMeta;
}

export function createCoreRuntimeInspector(options: CoreRuntimeInspectorOptions = {}): CoreRuntimeInspector {
  const repoRoot = options.repoRoot ?? defaultRepoRoot();
  const env = options.env ?? process.env;
  const now = options.now ?? Date.now;
  const ttlMs = options.ttlMs ?? 5_000;
  const startedAt = options.startedAt ?? new Date(now()).toISOString();
  const pid = options.pid ?? process.pid;
  const schemaVersion = options.schemaVersion ?? LATEST_SCHEMA_VERSION;
  const managedBy = detectCoreManagedBy(env, { hasDockerEnv: options.hasDockerEnv });
  const canSelfRestart = managedBy !== 'manual';

  const initialDisk = readDiskCodeFingerprint(repoRoot);
  const coreVersion = initialDisk.version;
  const buildCommit = env.ARMIL_BUILD_COMMIT?.trim().slice(0, 12) || initialDisk.commit;
  const initialBuiltAt = initialDisk.builtAt;

  let cachedDisk: { at: number; version: string; commit?: string; builtAt?: string } = {
    at: now(),
    version: initialDisk.version,
    commit: initialDisk.commit,
    builtAt: initialDisk.builtAt,
  };

  return {
    inspect(forceRefresh = false): CoreRuntimeMeta {
      const ts = now();
      if (forceRefresh || ts - cachedDisk.at >= ttlMs) {
        const latest = readDiskCodeFingerprint(repoRoot);
        cachedDisk = { at: ts, version: latest.version, commit: latest.commit, builtAt: latest.builtAt };
      }
      const versionChanged = cachedDisk.version !== coreVersion;
      const commitChanged = Boolean(buildCommit && cachedDisk.commit && cachedDisk.commit !== buildCommit);
      const builtAtChanged = Boolean(initialBuiltAt && cachedDisk.builtAt && cachedDisk.builtAt !== initialBuiltAt);
      const codeUpdatePending = versionChanged || commitChanged || builtAtChanged;
      const configRestartRequired = Boolean(options.isConfigRestartRequired?.());
      return {
        coreVersion,
        schemaVersion,
        ...(buildCommit ? { buildCommit } : {}),
        startedAt,
        pid,
        managedBy,
        canSelfRestart,
        configRestartRequired,
        codeUpdatePending,
        ...(codeUpdatePending && cachedDisk.commit ? { diskCommit: cachedDisk.commit } : {}),
      };
    },
  };
}
