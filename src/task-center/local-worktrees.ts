/**
 * 本机驾驶舱工作区与 Worktree 治理管理器（WT-01 / WT-02 核心接缝）。
 *
 * 职责：
 * - 统一管理本机会话的 Local / Worktree 双模式启动、路径校验、Git 状态探测；
 * - 新建 Worktree 按 `<worktreeDir>/<projectId>/<workItemId>` 分层存放，默认以 Detached HEAD 启动；
 * - 兼容既有平铺 `<worktreeDir>/<workItemId>` 与旧版自动 `agent-os/<id>` 分支的活跃会话；
 * - 支持 Worktree 快照冻结卸载（`refs/agent-os/archived/<workItemId>`）、原路径无损复水与会话内部 refs 清理；
 * - 硬隔离 Local 模式：绝不对 `project.workspaceDir` 执行 worktree 删除或分支清理。
 */
import { execFile, execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmdirSync, rmSync, statSync, unlinkSync, writeFileSync, type Dirent } from 'node:fs';
import { lstat, readdir } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import type { ProjectConfig } from './config.js';
import type { WorkItem } from './store.js';

export type SessionWorkspaceMode = 'local' | 'worktree';
export type WorktreeLifecycleState = 'mounted' | 'unloaded';
export type WorktreeUnloadReason = 'archive' | 'accept' | 'lru' | 'manual';

export const WORKTREE_PREFS_FILENAME = 'cockpit-worktree-prefs.json';
export const DEFAULT_WORKTREE_AUTO_CLEANUP = true;
export const DEFAULT_WORKTREE_MAX_RETAINED = 15;
export const MAX_WORKTREE_RETAINED = 200;
export const DEFAULT_WORKTREE_SETUP_HOOK_TIMEOUT_MS = 120_000;
export const DEFAULT_WORKTREE_CLEANUP_HOOK_TIMEOUT_MS = 60_000;

export type WorktreeHookKind = 'setup' | 'cleanup';

export type WorktreeHookResult =
  | { ok: true; skipped?: boolean }
  | { ok: false; error: string; timedOut?: boolean; exitCode?: number | null };

export interface LocalWorktreeManagerOptions {
  setupHookTimeoutMs?: number;
  cleanupHookTimeoutMs?: number;
}

export interface WorktreePolicySettings {
  autoCleanup: boolean;
  maxRetained: number;
}

export interface WorktreePrefsOverride {
  autoCleanup?: boolean;
  maxRetained?: number;
  updatedAt?: string;
}

export interface RefGcTargetInfo {
  exists: boolean;
  deleted?: boolean;
  closed?: boolean;
  closedAtMs?: number;
  activeStage?: boolean;
}

export interface RefGcReport {
  snapshotRefsRemoved: number;
  handoffRefsRemoved: number;
}

export interface RefGcScan {
  root: string;
  snapshots: string[];
  handoffs: Map<string, string>;
  objects: Map<string, string>;
}

export type WorktreeInventoryKind = 'active' | 'legacy_flat' | 'orphan' | 'legacy_branch';

export interface WorktreeInventoryItem {
  id: string;
  kind: WorktreeInventoryKind;
  projectId?: string;
  projectName?: string;
  workItemId?: string;
  title?: string;
  path?: string;
  branch?: string;
  userBranch?: string;
  changeStatus: WorktreeChangeStatus;
  sizeBytes?: number;
  pinned?: boolean;
  liveProcess?: boolean;
  externalProcess?: boolean;
  safeDefault: boolean;
  reason?: string;
}

export interface WorktreeInventorySessionHint {
  workItem: WorkItem;
  stageId?: string;
  controlDir?: string;
  record?: LocalWorkspaceRecord;
  liveProcess: boolean;
  externalProcess: boolean;
}

export interface WorktreeCleanupTarget {
  kind: WorktreeInventoryKind;
  projectId?: string;
  path?: string;
  branch?: string;
  workItemId?: string;
}

export interface WorktreeCleanupCleanedItem {
  kind: WorktreeInventoryKind;
  projectId?: string;
  path?: string;
  branch?: string;
  workItemId?: string;
  freedBytes: number;
}

export interface WorktreeCleanupSkippedItem {
  kind: WorktreeInventoryKind;
  projectId?: string;
  path?: string;
  branch?: string;
  workItemId?: string;
  reason: string;
}

export interface WorktreeCleanupResult {
  cleaned: WorktreeCleanupCleanedItem[];
  skipped: WorktreeCleanupSkippedItem[];
  freedBytes: number;
}

const DAY_MS = 86_400_000;

/** 本机驾驶舱 Worktree 全局策略运行时覆写文件路径（`<dataDir>/cockpit-worktree-prefs.json`） */
export function worktreePrefsPath(dataDir: string): string {
  return join(dataDir, WORKTREE_PREFS_FILENAME);
}

/** 读取运行时 Worktree 策略覆写；文件不存在时返回 undefined，格式非法时抛出清晰错误 */
export function readWorktreePrefs(dataDir: string): WorktreePrefsOverride | undefined {
  let raw: string;
  try {
    raw = readFileSync(worktreePrefsPath(dataDir), 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error(`Worktree 策略覆写文件格式无效：${WORKTREE_PREFS_FILENAME}`);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`Worktree 策略覆写文件格式无效：${WORKTREE_PREFS_FILENAME}`);
  }
  const obj = parsed as Record<string, unknown>;
  const result: WorktreePrefsOverride = {};
  if (obj.autoCleanup !== undefined) {
    if (typeof obj.autoCleanup !== 'boolean') throw new Error('worktreePrefs.autoCleanup 须为布尔值');
    result.autoCleanup = obj.autoCleanup;
  }
  if (obj.maxRetained !== undefined) {
    if (typeof obj.maxRetained !== 'number' || !Number.isInteger(obj.maxRetained) || obj.maxRetained < 0 || obj.maxRetained > MAX_WORKTREE_RETAINED) {
      throw new Error(`worktreePrefs.maxRetained 须为 0-${MAX_WORKTREE_RETAINED} 的整数`);
    }
    result.maxRetained = obj.maxRetained;
  }
  if (typeof obj.updatedAt === 'string') result.updatedAt = obj.updatedAt;
  return result;
}

/** 解析当前生效的全局 Worktree 回收策略（运行时覆写优先于配置文件默认值） */
export function resolveWorktreeSettings(
  dataDir: string,
  defaults?: Partial<WorktreePolicySettings>,
): WorktreePolicySettings {
  const baseAuto = defaults?.autoCleanup ?? DEFAULT_WORKTREE_AUTO_CLEANUP;
  const baseMax = defaults?.maxRetained ?? DEFAULT_WORKTREE_MAX_RETAINED;
  let override: WorktreePrefsOverride | undefined;
  try {
    override = readWorktreePrefs(dataDir);
  } catch {
    override = undefined;
  }
  return {
    autoCleanup: override?.autoCleanup ?? baseAuto,
    maxRetained: override?.maxRetained ?? baseMax,
  };
}

/** 原子写入全局 Worktree 策略覆写（权限 0600），返回合并后的当前生效策略 */
export function writeWorktreePrefs(
  dataDir: string,
  patch: Partial<WorktreePolicySettings>,
  defaults?: Partial<WorktreePolicySettings>,
): WorktreePolicySettings {
  if (patch.autoCleanup !== undefined && typeof patch.autoCleanup !== 'boolean') {
    throw new Error('autoCleanup 须为布尔值');
  }
  if (patch.maxRetained !== undefined && (!Number.isInteger(patch.maxRetained) || patch.maxRetained < 0 || patch.maxRetained > MAX_WORKTREE_RETAINED)) {
    throw new Error(`maxRetained 须为 0-${MAX_WORKTREE_RETAINED} 的整数`);
  }
  const current = resolveWorktreeSettings(dataDir, defaults);
  const next: WorktreePolicySettings = {
    autoCleanup: patch.autoCleanup ?? current.autoCleanup,
    maxRetained: patch.maxRetained ?? current.maxRetained,
  };
  const payload: WorktreePrefsOverride = {
    autoCleanup: next.autoCleanup,
    maxRetained: next.maxRetained,
    updatedAt: new Date().toISOString(),
  };
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const target = worktreePrefsPath(dataDir);
  const tmp = `${target}.${randomUUID()}.tmp`;
  try {
    writeFileSync(tmp, `${JSON.stringify(payload, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
    renameSync(tmp, target);
  } catch (error) {
    try { unlinkSync(tmp); } catch { /* ignore */ }
    throw error;
  }
  return next;
}

export interface ProjectGitInfo {
  pathExists: boolean;
  isGitRepo: boolean;
  /** Git 仓库顶层真实路径；项目目录为仓库子目录时与 workspaceDir 不同 */
  gitRoot?: string;
  /** 相对 gitRoot 的 POSIX 子目录路径（位于仓库根时省略） */
  relativeSubdir?: string;
  currentBranch?: string;
  headSha?: string;
  branches: string[];
  /** 已脱敏的远端展示标识（如 github.com/owner/repo），绝不含凭证 */
  remoteLabel?: string;
}

export interface LocalProjectPathValidation {
  ok: boolean;
  resolvedPath?: string;
  canonicalDir?: string;
  suggestedName?: string;
  exists: boolean;
  isDirectory: boolean;
  error?: string;
}

export interface LocalWorkspaceRecord {
  workspaceMode?: SessionWorkspaceMode;
  worktree: string;
  /** Monorepo 子目录项目在 Worktree 里的实际执行工作目录（位于仓库根时等于 worktree） */
  sessionCwd?: string;
  /** 相对 Git 仓库根的 POSIX 子目录路径（Monorepo 子目录项目使用） */
  relativeSubdir?: string;
  isGitRepo?: boolean;
  branch?: string;
  userBranch?: string;
  legacyAutoBranch?: boolean;
  base?: string;
  worktreeState?: WorktreeLifecycleState;
  unloadedAt?: string;
  unloadReason?: WorktreeUnloadReason;
  archiveRef?: string;
  archiveHead?: string;
  archiveTree?: string;
  archiveDirty?: boolean;
  archiveDirtyFiles?: number;
  archiveUnmergedCommits?: number;
  appliedAt?: string;
  appliedToHead?: string;
  appliedTree?: string;
  rehydratedAt?: string;
  hookError?: string;
}

export type WorktreeChangeKind = 'clean' | 'merged' | 'dirty' | 'unmerged';

export interface WorktreeChangeStatus {
  kind: WorktreeChangeKind;
  dirtyFiles: number;
  unmergedCommits: number;
  applied?: boolean;
}

export type ApplyWorktreeResult =
  | {
    applied: true;
    conflict?: false;
    files: string[];
    appliedAt: string;
    appliedToHead: string;
    usedThreeWay?: boolean;
    nextRecord: LocalWorkspaceRecord;
  }
  | {
    applied: false;
    conflict: true;
    files: string[];
    message: string;
  }
  | {
    applied: false;
    conflict?: false;
    files: string[];
    reason: string;
  };

export interface CreateBranchResult {
  created: true;
  branch: string;
  commit: string;
  wipCommitCreated: boolean;
  nextRecord: LocalWorkspaceRecord;
}

export interface DiscardSnapshotResult {
  discarded: boolean;
  ref?: string;
  nextRecord: LocalWorkspaceRecord;
}

export interface PreparedSessionWorkspace {
  workspaceMode: SessionWorkspaceMode;
  worktree: string;
  sessionCwd?: string;
  relativeSubdir?: string;
  isGitRepo: boolean;
  branch?: string;
  userBranch?: string;
  legacyAutoBranch?: boolean;
  base?: string;
  worktreeState?: WorktreeLifecycleState;
  created?: boolean;
  rehydrated?: boolean;
  rehydratedRecord?: LocalWorkspaceRecord;
}

export interface WorktreeDeleteInfo {
  path: string;
  branch?: string;
  exists: boolean;
  branchExists: boolean;
  dirty: boolean;
  dirtyFiles: number;
  unmergedCommits: number;
  hasChanges: boolean;
  defaultRemove: boolean;
  reason?: string;
}

export interface ArchivedSnapshotDeleteInfo {
  ref: string;
  dirty: boolean;
  dirtyFiles: number;
  unmergedCommits: number;
  hasChanges: boolean;
}

export interface UnloadWorktreeResult {
  unloaded: boolean;
  alreadyUnloaded?: boolean;
  skippedReason?: string;
  snapshotSaved: boolean;
  archiveRef?: string;
  archiveHead?: string;
  archiveTree?: string;
  archiveDirty?: boolean;
  archiveDirtyFiles?: number;
  archiveUnmergedCommits?: number;
  branchRemoved: boolean;
  hookError?: string;
  nextRecord: LocalWorkspaceRecord;
}

export interface RehydrateWorktreeResult {
  rehydrated: boolean;
  alreadyMounted?: boolean;
  worktree: string;
  branch?: string;
  restoredDirty?: boolean;
  archivePreserved?: boolean;
  warning?: string;
  hookError?: string;
  nextRecord: LocalWorkspaceRecord;
}

const BASE_REF_PATTERN = /^[^\s\x00-\x1f\x7f]{1,200}$/;
const BRANCH_NAME_MAX = 200;

function hasUnsafeRemotePathSegment(rawPath: string): boolean {
  const withoutQuery = rawPath.split(/[?#]/, 1)[0] ?? '';
  if (withoutQuery.includes('\\')) return true;
  const trimmed = withoutQuery.replace(/^\/+|\/+$/g, '');
  if (!trimmed) return true;
  for (const seg of trimmed.split('/')) {
    if (!seg || seg === '.' || seg === '..') return true;
    try {
      const decoded = decodeURIComponent(seg);
      if (!decoded || decoded === '.' || decoded === '..' || decoded.includes('/') || decoded.includes('\\')) return true;
    } catch {
      return true;
    }
  }
  return false;
}

/**
 * 解析并脱敏 Git remote URL，用于 UI 展示（如 `github.com/owner/repo`、`gitlab.example.com/team/sub/app`）。
 * 严格剥离任何内嵌用户名、密码、PAT、query 参数与 fragment；无法识别的本地路径或非法地址返回 undefined。
 */
export function parseScrubbedRemoteLabel(rawUrl: string): string | undefined {
  const trimmed = rawUrl.trim();
  if (!trimmed || /[\r\n\0]/.test(trimmed)) return undefined;
  // 标准协议 URL（https:// / http:// / ssh:// / git://）
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)) {
    const afterScheme = trimmed.replace(/^[a-z][a-z0-9+.-]*:\/\//i, '');
    const slashIdx = afterScheme.indexOf('/');
    if (slashIdx < 0) return undefined;
    const rawPathPart = afterScheme.slice(slashIdx);
    if (hasUnsafeRemotePathSegment(rawPathPart)) return undefined;
    let parsed: URL;
    try {
      parsed = new URL(trimmed);
    } catch {
      return undefined;
    }
    const protocol = parsed.protocol.toLowerCase();
    if (!['https:', 'http:', 'ssh:', 'git:'].includes(protocol)) return undefined;
    const host = parsed.host.toLowerCase();
    const cleanPath = parsed.pathname.replace(/^\/+|\/+$/g, '').replace(/\.git$/i, '');
    if (!host || !cleanPath || cleanPath.split('/').some(seg => !seg || seg === '.' || seg === '..')) return undefined;
    return `${host}/${cleanPath}`;
  }
  // SCP 风格 SSH 地址（如 git@github.com:owner/repo.git 或 user:pass@gitlab.example.com:group/sub/app.git）
  const scp = /^(?:[^@/\s]+@)?([A-Za-z0-9.-]+):\/?([^\s?#]+)$/.exec(trimmed);
  if (scp) {
    const host = scp[1].toLowerCase();
    if (hasUnsafeRemotePathSegment(scp[2])) return undefined;
    const cleanPath = scp[2].replace(/^\/+|\/+$/g, '').replace(/\.git$/i, '');
    // 排除单字符盘符或无路径段的无效串
    if (host.length <= 1 || !cleanPath || cleanPath.split('/').some(seg => !seg || seg === '.' || seg === '..')) return undefined;
    return `${host}/${cleanPath}`;
  }
  return undefined;
}

/** 展开前导 `~` / `~/` 为本机用户主目录 */
export function expandHomePath(rawPath: string, homeDir: string = homedir()): string {
  const trimmed = rawPath.trim();
  if (trimmed === '~') return homeDir;
  if (trimmed.startsWith('~/')) return join(homeDir, trimmed.slice(2));
  return trimmed;
}

function nearestExistingRealPath(targetPath: string): string {
  let cursor = resolve(targetPath);
  const tail: string[] = [];
  while (!existsSync(cursor)) {
    const parent = dirname(cursor);
    if (parent === cursor) break;
    tail.unshift(basename(cursor));
    cursor = parent;
  }
  let base = cursor;
  try {
    if (existsSync(cursor)) base = realpathSync(cursor);
  } catch {
    base = cursor;
  }
  return tail.length ? join(base, ...tail) : base;
}

function pathsOverlapStatic(a: string, b: string): boolean {
  const ab = relative(a, b);
  if (!ab || (!ab.startsWith('..') && !isAbsolute(ab))) return true;
  const ba = relative(b, a);
  return !ba || (!ba.startsWith('..') && !isAbsolute(ba));
}

/**
 * 校验准备添加/重定位的本机项目目录（LP-02）：
 * - 支持展开前导 `~/`；必须为绝对路径、存在且为目录；
 * - 拒绝与偃师托管 `worktreeDir` 重叠（含上层 Git 根目录检查），防止套娃与清理误伤。
 */
export function validateLocalProjectPath(
  rawPath: string,
  worktreeDir: string,
  homeDir: string = homedir(),
): LocalProjectPathValidation {
  const trimmed = rawPath.trim();
  if (!trimmed || trimmed.includes('\0')) {
    return { ok: false, exists: false, isDirectory: false, error: '请填写有效的本地目录路径' };
  }
  const expanded = expandHomePath(trimmed, homeDir);
  if (!isAbsolute(expanded)) {
    return { ok: false, exists: false, isDirectory: false, error: '本地项目路径必须是绝对路径（支持以 ~/ 开头）' };
  }
  const resolvedPath = resolve(expanded);
  if (!existsSync(resolvedPath)) {
    return { ok: false, resolvedPath, exists: false, isDirectory: false, error: '该目录不存在，请检查路径后重试' };
  }
  let isDir = false;
  try {
    isDir = statSync(resolvedPath).isDirectory();
  } catch {
    isDir = false;
  }
  if (!isDir) {
    return { ok: false, resolvedPath, exists: true, isDirectory: false, error: '所选路径是文件而非文件夹，请选择项目目录' };
  }
  const canonicalDir = realpathSync(resolvedPath);
  const managedRoot = nearestExistingRealPath(worktreeDir);
  if (pathsOverlapStatic(canonicalDir, managedRoot)) {
    return {
      ok: false,
      resolvedPath,
      canonicalDir,
      exists: true,
      isDirectory: true,
      error: '不能将偃师托管的 Worktree 目录添加为项目，请选择原始本地项目文件夹',
    };
  }
  if (tryGit(canonicalDir, 'rev-parse', '--is-inside-work-tree') === 'true') {
    const rawTop = tryGit(canonicalDir, 'rev-parse', '--show-toplevel');
    if (rawTop) {
      const repoRoot = existsSync(rawTop) ? realpathSync(rawTop) : resolve(rawTop);
      if (pathsOverlapStatic(repoRoot, managedRoot)) {
        return {
          ok: false,
          resolvedPath,
          canonicalDir,
          exists: true,
          isDirectory: true,
          error: '不能将偃师托管的 Worktree 目录添加为项目，请选择原始本地项目文件夹',
        };
      }
    }
  }
  return {
    ok: true,
    resolvedPath,
    canonicalDir,
    suggestedName: basename(resolvedPath) || resolvedPath,
    exists: true,
    isDirectory: true,
  };
}

/** 为会话生成可读的默认分支名（`agent-os/<slug-or-shortId>`） */
export function suggestWorktreeBranchName(title: string, workItemId: string): string {
  const shortId = workItemId.slice(0, 6).toLowerCase();
  const slug = title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 36)
    .replace(/-+$/, '');
  return slug ? `agent-os/${slug}-${shortId}` : `agent-os/${shortId}`;
}

/** 从 `git apply --check` 的 stderr 解析出可能冲突的文件路径列表（作为 merge-tree 不可用时的兜底） */
function parseApplyConflictFiles(stderr: string, fallbackFiles: string[]): string[] {
  const found = new Set<string>();
  for (const line of stderr.split('\n')) {
    const trimmed = line.trim();
    const m1 = /^error:\s+patch failed:\s+(.+?):\d+$/.exec(trimmed);
    if (m1?.[1]) { found.add(m1[1]); continue; }
    const m2 = /^error:\s+(.+?):\s+(?:patch does not apply|already exists in working directory|No such file or directory|does not match index|file type changed)/i.exec(trimmed);
    if (m2?.[1]) { found.add(m2[1]); continue; }
    const m3 = /^error:\s+cannot apply binary patch to '(.+?)'/i.exec(trimmed);
    if (m3?.[1]) { found.add(m3[1]); continue; }
  }
  return found.size ? [...found] : fallbackFiles;
}

/** 从 `git merge-tree --write-tree --name-only -z` 冲突输出中提取精确文件路径清单 */
function parseMergeTreeConflictFiles(stdout: string): string[] {
  const tokens = stdout.split('\0');
  const files: string[] = [];
  for (let i = 1; i < tokens.length; i++) {
    const token = tokens[i];
    if (!token) break;
    files.push(token);
  }
  return files;
}
const snapshots = createRequire(import.meta.url)('../../scripts/cockpit/local-snapshots.cjs') as {
  captureTree(worktree: string, dir: string, ref?: string): { tree: string; head: string };
  diffFiles(worktree: string, base: string, tree: string): Array<{ status: string; path: string; additions: number; deletions: number; binary?: boolean }>;
};

const GIT_OBJECT_ID_PATTERN = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i;
const MAX_GIT_BUFFER = 32 * 1024 * 1024;
const GIT_ENV_STRIP_KEYS = [
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_COMMON_DIR',
  'GIT_INDEX_FILE',
  'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES',
  'GIT_NAMESPACE',
  'GIT_PREFIX',
  'GIT_SUPER_PREFIX',
] as const;

function cleanGitEnv(extra?: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of GIT_ENV_STRIP_KEYS) delete env[key];
  env.GIT_OPTIONAL_LOCKS = '0';
  if (extra) Object.assign(env, extra);
  return env;
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', ['-C', cwd, ...args], {
    encoding: 'utf8',
    env: cleanGitEnv(),
    stdio: ['ignore', 'pipe', 'pipe'],
    maxBuffer: MAX_GIT_BUFFER,
  }).trim();
}

function tryGit(cwd: string, ...args: string[]): string | undefined {
  try {
    return git(cwd, ...args);
  } catch {
    return undefined;
  }
}

/** 一次取回全部交接引用的对象、提交时间与说明；逐条 git show 的耗时随历史线性增长。 */
const HANDOFF_REF_FORMAT = '--format=%(refname)%00%(objectname)%00%(symref)%00%(committerdate:unix)%0a%(contents)%00';

function parseHandoffRefs(raw: string): Array<{ ref: string; oid: string; symref: string; meta: string }> {
  const fields = raw.split('\0');
  const refs = [];
  // 每条固定 4 段；for-each-ref 在记录之间另加换行，由 trim 去掉
  for (let i = 0; i + 3 < fields.length; i += 4) refs.push({ ref: fields[i].trim(), oid: fields[i + 1], symref: fields[i + 2], meta: fields[i + 3] });
  return refs;
}

/** 展示和巡检用的只读命令，沿用工作树环境隔离。失败不能作为允许删除的证据。 */
export function readGit(cwd: string, ...args: string[]): Promise<string | undefined> {
  const checkingRoot = args[0] === 'rev-parse' && args[1] === '--is-inside-work-tree';
  return new Promise(resolve => {
    execFile('git', ['-C', cwd, ...args], {
      encoding: 'utf8', env: cleanGitEnv(checkingRoot ? { LC_ALL: 'C' } : undefined), timeout: 5000, maxBuffer: MAX_GIT_BUFFER,
    }, (error, stdout, stderr) => {
      // 非仓库是确定的结果；命令超时、目录权限、配置损坏等无法用于判断工作区类型。
      if (checkingRoot && error?.code === 128 && (stderr.startsWith('fatal: not a git repository')
        || stdout.trim() === 'false')) return resolve('false');
      resolve(error ? undefined : stdout.trim());
    });
  });
}

const MAX_HOOK_CAPTURE_BYTES = 8 * 1024;
const MAX_HOOK_ERROR_EXCERPT = 400;

const HOOK_SECRET_KEY_PREFIXES = [
  'TASK_CENTER_',
  'FEISHU_',
  'GITLAB_',
  'GITHUB_',
  'AGENT_OS_CONNECTION_',
  'AGENT_OS_GITLAB_',
] as const;

const HOOK_SECRET_KEY_PATTERN = /(?:^|_)(?:API_KEY|SECRET|TOKEN|PASSWORD|PASSWD|PRIVATE_KEY|ACCESS_KEY|AUTH_KEY)$/i;

function sanitizeHookEnv(extra?: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined) continue;
    if ((GIT_ENV_STRIP_KEYS as readonly string[]).includes(key)) continue;
    if (HOOK_SECRET_KEY_PREFIXES.some(prefix => key.startsWith(prefix))) continue;
    if (HOOK_SECRET_KEY_PATTERN.test(key)) continue;
    env[key] = value;
  }
  if (extra) {
    for (const [key, value] of Object.entries(extra)) {
      if (value === undefined) delete env[key];
      else env[key] = value;
    }
  }
  return env;
}

function redactHookSecrets(text: string): string {
  return text
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]{8,}\b/gi, 'Bearer [REDACTED]')
    .replace(/\b(?:sk-(?:ant-|proj-)?|ghp_|gho_|ghu_|ghs_|ghr_|glpat-|xox[baprs]-)[A-Za-z0-9_-]{8,}\b/g, '[REDACTED]')
    .replace(/(\b(?:token|secret|password|passwd|api[_-]?key)\s*[=:]\s*)[^\s'"&;,]{4,}/gi, '$1[REDACTED]');
}

function formatHookTimeout(ms: number): string {
  if (ms >= 1000 && ms % 1000 === 0) return `${ms / 1000}s`;
  if (ms >= 1000) return `${(ms / 1000).toFixed(1)}s`;
  return `${ms}ms`;
}

function summarizeHookOutput(stderr: string, stdout: string): string {
  const combined = redactHookSecrets((stderr.trim() || stdout.trim()).replace(/\s+/g, ' ').trim());
  if (!combined) return '';
  return combined.length > MAX_HOOK_ERROR_EXCERPT ? `${combined.slice(0, MAX_HOOK_ERROR_EXCERPT)}…` : combined;
}

function killProcessGroup(pid: number | undefined, signal: NodeJS.Signals): void {
  if (!pid || pid <= 0) return;
  try {
    process.kill(-pid, signal);
  } catch {
    try { process.kill(pid, signal); } catch { /* already dead */ }
  }
}

export class LocalWorktreeManager {
  constructor(
    private readonly worktreeDir: string,
    private readonly options?: LocalWorktreeManagerOptions,
  ) {}

  /** 托管 worktree 根目录路径 */
  get managedRoot(): string {
    return this.worktreeDir;
  }

  /**
   * 异步执行项目级 Worktree 生命周期钩子（WT-05）：
   * - 未配置命令时直接 no-op（不启动任何 shell，不做任何隐式文件复制或软链）；
   * - 以独立进程组运行 `/bin/sh -c <command>`，传入 `AGENT_OS_WORKTREE` / `AGENT_OS_PROJECT_DIR` / `AGENT_OS_WORK_ITEM_ID`；
   * - 默认剥离核心密钥环境变量并对输出脱敏；
   * - 带硬超时（setup 默认 120s，cleanup 默认 60s）与外部 AbortSignal，超时/中止发送 SIGTERM 并升级 SIGKILL 彻底终止整个进程组；
   * - 永不抛出未捕获异常阻塞其他会话，失败时返回可诊断错误信息供写入 `local.json.hookError`。
   */
  async runLifecycleHook(params: {
    kind: WorktreeHookKind;
    command?: string;
    worktree: string;
    sessionCwd?: string;
    projectDir: string;
    workItemId: string;
    timeoutMs?: number;
    env?: NodeJS.ProcessEnv;
    signal?: AbortSignal;
  }): Promise<WorktreeHookResult> {
    const command = params.command?.trim();
    if (!command || !params.worktree || !existsSync(params.worktree)) {
      return { ok: true, skipped: true };
    }
    const label = params.kind === 'setup' ? 'setupCommand' : 'cleanupCommand';
    if (params.signal?.aborted) {
      return { ok: false, error: `Worktree ${label} 已中止` };
    }
    const defaultTimeout = params.kind === 'setup'
      ? (this.options?.setupHookTimeoutMs ?? DEFAULT_WORKTREE_SETUP_HOOK_TIMEOUT_MS)
      : (this.options?.cleanupHookTimeoutMs ?? DEFAULT_WORKTREE_CLEANUP_HOOK_TIMEOUT_MS);
    const rawTimeout = params.timeoutMs ?? defaultTimeout;
    const timeoutMs = Number.isFinite(rawTimeout) && rawTimeout > 0 ? rawTimeout : defaultTimeout;
    let worktree: string;
    let sessionCwd: string;
    let projectDir: string;
    try {
      worktree = realpathSync(params.worktree);
      sessionCwd = params.sessionCwd && existsSync(params.sessionCwd) ? realpathSync(params.sessionCwd) : worktree;
      projectDir = existsSync(params.projectDir) ? realpathSync(params.projectDir) : params.projectDir;
    } catch (error) {
      return { ok: false, error: `Worktree ${label} 无法解析工作目录：${(error as Error).message}` };
    }
    const env: NodeJS.ProcessEnv = {
      ...sanitizeHookEnv(params.env),
      AGENT_OS_WORKTREE: worktree,
      AGENT_OS_WORKTREE_CWD: sessionCwd,
      AGENT_OS_PROJECT_DIR: projectDir,
      AGENT_OS_WORK_ITEM_ID: params.workItemId,
    };

    return new Promise<WorktreeHookResult>(resolveHook => {
      let settled = false;
      let timedOut = false;
      let aborted = false;
      let stdoutBuf = '';
      let stderrBuf = '';
      let stdoutBytes = 0;
      let stderrBytes = 0;
      const stdoutDecoder = new StringDecoder('utf8');
      const stderrDecoder = new StringDecoder('utf8');
      let timeoutTimer: NodeJS.Timeout | undefined;
      let killTimer: NodeJS.Timeout | undefined;
      let forceResolveTimer: NodeJS.Timeout | undefined;
      let child: ReturnType<typeof spawn> | undefined;

      const clearTimers = () => {
        if (timeoutTimer) clearTimeout(timeoutTimer);
        if (killTimer) clearTimeout(killTimer);
        if (forceResolveTimer) clearTimeout(forceResolveTimer);
      };

      const onAbort = () => {
        if (settled || aborted) return;
        aborted = true;
        if (child?.pid) {
          killProcessGroup(child.pid, 'SIGTERM');
          killTimer = setTimeout(() => { killProcessGroup(child?.pid, 'SIGKILL'); }, 400);
          killTimer.unref?.();
          forceResolveTimer = setTimeout(() => {
            killProcessGroup(child?.pid, 'SIGKILL');
            finish({ ok: false, exitCode: null, error: `Worktree ${label} 已被取消` });
          }, 1_500);
          forceResolveTimer.unref?.();
        } else {
          finish({ ok: false, exitCode: null, error: `Worktree ${label} 已被取消` });
        }
      };

      const finish = (result: WorktreeHookResult) => {
        if (settled) return;
        settled = true;
        clearTimers();
        params.signal?.removeEventListener('abort', onAbort);
        if (timedOut || aborted) {
          try { child?.stdout?.destroy(); } catch { /* ignore */ }
          try { child?.stderr?.destroy(); } catch { /* ignore */ }
          try { child?.unref(); } catch { /* ignore */ }
        }
        resolveHook(result);
      };

      params.signal?.addEventListener('abort', onAbort, { once: true });

      const shell = process.platform === 'win32' ? (process.env.COMSPEC || 'cmd.exe') : '/bin/sh';
      const shellArgs = process.platform === 'win32' ? ['/d', '/s', '/c', command] : ['-c', command];
      try {
        child = spawn(shell, shellArgs, {
          cwd: sessionCwd,
          env,
          detached: process.platform !== 'win32',
          stdio: ['ignore', 'pipe', 'pipe'],
        });
      } catch (error) {
        finish({ ok: false, error: `Worktree ${label} 无法启动：${(error as Error).message}` });
        return;
      }

      child.stdout?.on('data', (chunk: Buffer) => {
        if (stdoutBytes >= MAX_HOOK_CAPTURE_BYTES) return;
        const remain = MAX_HOOK_CAPTURE_BYTES - stdoutBytes;
        const slice = chunk.length > remain ? chunk.subarray(0, remain) : chunk;
        stdoutBytes += slice.length;
        stdoutBuf += stdoutDecoder.write(slice);
      });
      child.stderr?.on('data', (chunk: Buffer) => {
        if (stderrBytes >= MAX_HOOK_CAPTURE_BYTES) return;
        const remain = MAX_HOOK_CAPTURE_BYTES - stderrBytes;
        const slice = chunk.length > remain ? chunk.subarray(0, remain) : chunk;
        stderrBytes += slice.length;
        stderrBuf += stderrDecoder.write(slice);
      });

      child.once('error', error => {
        finish({ ok: false, error: `Worktree ${label} 启动失败：${error.message}` });
      });

      child.once('close', (code, signal) => {
        stdoutBuf += stdoutDecoder.end();
        stderrBuf += stderrDecoder.end();
        if (aborted) {
          finish({ ok: false, exitCode: code, error: `Worktree ${label} 已被取消` });
          return;
        }
        if (timedOut) {
          const excerpt = summarizeHookOutput(stderrBuf, stdoutBuf);
          finish({
            ok: false,
            timedOut: true,
            exitCode: code,
            error: `Worktree ${label} 执行超时（>${formatHookTimeout(timeoutMs)}），已终止进程${excerpt ? `：${excerpt}` : ''}`,
          });
          return;
        }
        if (code === 0 && !signal) {
          finish({ ok: true });
          return;
        }
        const excerpt = summarizeHookOutput(stderrBuf, stdoutBuf);
        const reason = signal ? `收到信号 ${signal}` : `退出码 ${code ?? '未知'}`;
        finish({
          ok: false,
          exitCode: code,
          error: `Worktree ${label} 执行失败（${reason}）${excerpt ? `：${excerpt}` : ''}`,
        });
      });

      timeoutTimer = setTimeout(() => {
        timedOut = true;
        killProcessGroup(child?.pid, 'SIGTERM');
        killTimer = setTimeout(() => {
          killProcessGroup(child?.pid, 'SIGKILL');
        }, 400);
        killTimer.unref?.();
        forceResolveTimer = setTimeout(() => {
          killProcessGroup(child?.pid, 'SIGKILL');
          stdoutBuf += stdoutDecoder.end();
          stderrBuf += stderrDecoder.end();
          const excerpt = summarizeHookOutput(stderrBuf, stdoutBuf);
          finish({
            ok: false,
            timedOut: true,
            exitCode: null,
            error: `Worktree ${label} 执行超时（>${formatHookTimeout(timeoutMs)}），已强制终止进程${excerpt ? `：${excerpt}` : ''}`,
          });
        }, 1_500);
        forceResolveTimer.unref?.();
      }, timeoutMs);
      timeoutTimer.unref?.();
    });
  }

  /** 判定目录是否处于有效的 Git 工作树内 */
  isGitRepository(dir: string): boolean {
    if (!dir || !existsSync(dir)) return false;
    return tryGit(dir, 'rev-parse', '--is-inside-work-tree') === 'true';
  }

  /** 读取本机项目目录的 Git 概要：路径是否存在、是否 Git 仓库、仓库根、相对子目录、当前分支、HEAD、分支列表与脱敏 remote */
  inspectProjectGit(workspaceDir: string): ProjectGitInfo {
    if (!workspaceDir || !existsSync(workspaceDir)) {
      return { pathExists: false, isGitRepo: false, branches: [] };
    }
    let isDir = false;
    try {
      isDir = statSync(workspaceDir).isDirectory();
    } catch {
      isDir = false;
    }
    if (!isDir) {
      return { pathExists: false, isGitRepo: false, branches: [] };
    }
    if (!this.isGitRepository(workspaceDir)) {
      return { pathExists: true, isGitRepo: false, branches: [] };
    }
    const realDir = realpathSync(workspaceDir);
    const rawTop = tryGit(realDir, 'rev-parse', '--show-toplevel');
    const currentBranch = tryGit(realDir, 'branch', '--show-current') || undefined;
    const headSha = tryGit(realDir, 'rev-parse', '--verify', '--quiet', 'HEAD^{commit}') || undefined;
    const rawBranches = tryGit(realDir, 'for-each-ref', '--sort=-committerdate', '--format=%(refname:short)', 'refs/heads') ?? '';
    const rawRemoteUrl = tryGit(realDir, 'remote', 'get-url', 'origin')
      ?? (() => {
        const first = (tryGit(realDir, 'remote') ?? '').split('\n').map(s => s.trim()).find(Boolean);
        return first ? tryGit(realDir, 'remote', 'get-url', first) : undefined;
      })();
    return this.projectGitInfo(realDir, rawTop, currentBranch, headSha, rawBranches, rawRemoteUrl);
  }

  /** 同步操作与异步侧栏共用分支筛选、子目录映射及远端脱敏规则。 */
  projectGitInfo(realDir: string, rawTop: string | undefined, currentBranch: string | undefined,
    headSha: string | undefined, rawBranches: string, rawRemoteUrl: string | undefined): ProjectGitInfo {
    const gitRoot = rawTop ? (existsSync(rawTop) ? realpathSync(rawTop) : resolve(rawTop)) : realDir;
    const rawRel = relative(gitRoot, realDir).split('\\').join('/');
    const relativeSubdir = rawRel && rawRel !== '.' && !rawRel.startsWith('..') && !isAbsolute(rawRel) ? rawRel : undefined;
    const seen = new Set<string>();
    const branches: string[] = [];
    const pushBranch = (name: string | undefined) => {
      if (!name || seen.has(name)) return;
      seen.add(name);
      branches.push(name);
    };
    if (currentBranch) pushBranch(currentBranch);
    for (const line of rawBranches.split('\n')) {
      const name = line.trim();
      if (!name) continue;
      if (name.startsWith('agent-os/') && name !== currentBranch) continue;
      pushBranch(name);
      if (branches.length >= 100) break;
    }
    const remoteLabel = rawRemoteUrl ? parseScrubbedRemoteLabel(rawRemoteUrl) : undefined;
    return {
      pathExists: true,
      isGitRepo: true,
      gitRoot,
      ...(relativeSubdir ? { relativeSubdir } : {}),
      ...(currentBranch ? { currentBranch } : {}),
      ...(headSha ? { headSha } : {}),
      branches,
      ...(remoteLabel ? { remoteLabel } : {}),
    };
  }

  /** 校验用户指定的 Worktree 起始基准分支/提交，返回解析出的 commit SHA */
  validateBaseRef(workspaceDir: string, baseRef: string): string {
    const trimmed = baseRef.trim();
    if (!trimmed || !BASE_REF_PATTERN.test(trimmed) || trimmed.startsWith('-') || trimmed.includes('..') || trimmed.includes('@{')) {
      throw new Error(`基准分支或提交格式无效：${baseRef}`);
    }
    if (!this.isGitRepository(workspaceDir)) {
      throw new Error('当前项目目录不是 Git 仓库，无法校验基准分支');
    }
    const sha = tryGit(workspaceDir, 'rev-parse', '--verify', '--quiet', `${trimmed}^{commit}`);
    if (!sha) throw new Error(`项目仓库中找不到基准分支或提交：${trimmed}`);
    return sha;
  }

  /** 解析会话实际工作区模式：显式记录优先，存量 NULL 会话工作项保持 worktree 兼容 */
  resolveEffectiveMode(workItem: Pick<WorkItem, 'workspaceMode' | 'sessionSource'>, record?: Pick<LocalWorkspaceRecord, 'workspaceMode'>): SessionWorkspaceMode {
    if (record?.workspaceMode) return record.workspaceMode;
    if (workItem.workspaceMode) return workItem.workspaceMode;
    return 'worktree';
  }

  /** 解析 Git 工作树顶级目录的规范化真实路径（支持项目目录为仓库子目录的场景） */
  private gitRepoRoot(dir: string): string {
    const top = git(dir, 'rev-parse', '--show-toplevel');
    return existsSync(top) ? realpathSync(top) : resolve(top);
  }

  /** 解析项目目录相对其 Git 仓库顶层的 POSIX 子目录路径（位于仓库根时返回 undefined） */
  private resolveRelativeSubdir(sourceDir: string): string | undefined {
    if (!this.isGitRepository(sourceDir)) return undefined;
    const realSource = realpathSync(sourceDir);
    const repoRoot = this.gitRepoRoot(realSource);
    const rel = relative(repoRoot, realSource).split('\\').join('/');
    return rel && rel !== '.' && !rel.startsWith('..') && !isAbsolute(rel) ? rel : undefined;
  }

  /** 为 Monorepo 子目录 Worktree 计算安全有效的执行目录（子目录在所选提交中不存在或符号链接逃逸时回退到 worktree 根） */
  private resolveWorktreeSessionCwd(worktreeRoot: string, relativeSubdir?: string): string {
    const realRoot = realpathSync(worktreeRoot);
    if (!relativeSubdir) return realRoot;
    const candidate = join(realRoot, relativeSubdir);
    try {
      if (existsSync(candidate) && statSync(candidate).isDirectory()) {
        const realCandidate = realpathSync(candidate);
        const rel = relative(realRoot, realCandidate);
        if (!rel.startsWith('..') && !isAbsolute(rel)) return realCandidate;
      }
    } catch { /* fallback to worktree root */ }
    return realRoot;
  }

  /** 将可能尚不存在的目标路径按最近已存在的祖先 realpath 规范化（防止父目录符号链接逃逸与 macOS /var 别名误判） */
  private resolveRealPathWithNearestAncestor(targetPath: string): string {
    let cursor = resolve(targetPath);
    const tail: string[] = [];
    while (!existsSync(cursor)) {
      const parent = dirname(cursor);
      if (parent === cursor) break;
      tail.unshift(basename(cursor));
      cursor = parent;
    }
    let base: string;
    try {
      base = existsSync(cursor) ? realpathSync(cursor) : cursor;
    } catch {
      base = cursor;
    }
    return tail.length ? join(base, ...tail) : base;
  }

  private pathsOverlap(a: string, b: string): boolean {
    const ab = relative(a, b);
    if (!ab || (!ab.startsWith('..') && !isAbsolute(ab))) return true;
    const ba = relative(b, a);
    return !ba || (!ba.startsWith('..') && !isAbsolute(ba));
  }

  /** 校验托管 worktree 根目录与目标项目仓库互不包含（含 Git 顶层目录与双向包含检查） */
  ensureManagedRootOutside(projectWorkspaceDir: string): string {
    const source = realpathSync(projectWorkspaceDir);
    mkdirSync(this.worktreeDir, { recursive: true, mode: 0o700 });
    const root = realpathSync(this.worktreeDir);
    if (this.pathsOverlap(source, root)) {
      throw new Error('本机会话 worktree 根目录必须在项目仓库之外，且不能包含项目目录');
    }
    const repoTop = tryGit(source, 'rev-parse', '--show-toplevel');
    if (repoTop) {
      const repoRoot = existsSync(repoTop) ? realpathSync(repoTop) : resolve(repoTop);
      if (this.pathsOverlap(repoRoot, root)) {
        throw new Error('本机会话 worktree 根目录必须在项目 Git 仓库之外，且不能包含项目仓库');
      }
    }
    return root;
  }

  /** 按项目分层的托管 worktree 确定性路径（`<worktreeDir>/<projectId>/<workItemId>`） */
  layeredPath(projectId: string, workItemId: string): string {
    if (!projectId || projectId.includes('/') || projectId.includes('\\') || projectId === '..' || projectId === '.') {
      throw new Error(`项目标识无效：${projectId}`);
    }
    if (!workItemId || workItemId.includes('/') || workItemId.includes('\\') || workItemId === '..' || workItemId === '.') {
      throw new Error(`工作项标识无效：${workItemId}`);
    }
    const root = existsSync(this.worktreeDir) ? realpathSync(this.worktreeDir) : this.worktreeDir;
    return join(root, projectId, workItemId);
  }

  /** 历史平铺路径（`<worktreeDir>/<workItemId>`），用于兼容存量会话 */
  legacyFlatPath(workItemId: string): string {
    const root = existsSync(this.worktreeDir) ? realpathSync(this.worktreeDir) : this.worktreeDir;
    return join(root, workItemId);
  }

  /** 判断目标路径是否严格位于托管 worktree 根目录内（解析最近已存在祖先 realpath，防止符号链接逃逸） */
  isInsideManagedRoot(targetPath: string): boolean {
    if (!targetPath) return false;
    const root = this.resolveRealPathWithNearestAncestor(this.worktreeDir);
    const resolved = this.resolveRealPathWithNearestAncestor(targetPath);
    const rel = relative(root, resolved);
    return Boolean(rel) && !rel.startsWith('..') && !isAbsolute(rel);
  }

  /** 判断已卸载的 Worktree 记录是否具备在原路径复水的前提 */
  canRehydrate(record: LocalWorkspaceRecord): { available: boolean; reason?: string } {
    if ((record.workspaceMode ?? 'worktree') === 'local') return { available: true };
    if (!this.isInsideManagedRoot(record.worktree)) {
      return { available: false, reason: '原 worktree 路径不在配置的本机 worktree 目录内，无法自动恢复' };
    }
    if (!record.userBranch && !record.branch && !record.archiveHead && !record.base) {
      return { available: false, reason: '会话缺少可恢复的分支、归档快照或基线提交' };
    }
    return { available: true };
  }

  /** 归档快照的内部 Git 引用名 */
  archiveRefName(workItemId: string): string {
    return `refs/agent-os/archived/${workItemId}`;
  }

  private deleteGitRef(repoDir: string, refName: string): boolean {
    if (!refName.startsWith('refs/agent-os/')) {
      throw new Error(`拒绝删除非内部受管 Git 引用：${refName}`);
    }
    if (!tryGit(repoDir, 'rev-parse', '--verify', '--quiet', refName)) return false;
    git(repoDir, 'update-ref', '-d', refName);
    return true;
  }

  /** 计算指定提交相对主仓库当前 HEAD / project.baseRef / 会话起点的未合并提交数 */
  private countUnmergedCommits(sourceDir: string, headSha: string, baseSha?: string, projectBaseRef?: string): number {
    if (baseSha && headSha === baseSha) return 0;
    const baseShas: string[] = [];
    const seen = new Set<string>();
    for (const candidate of new Set(['HEAD', projectBaseRef])) {
      if (!candidate) continue;
      const resolved = tryGit(sourceDir, 'rev-parse', '--verify', '--quiet', `${candidate}^{commit}`);
      // 已经是主仓库可达的提交，不需要再启动 rev-list 对同一对象做差集。
      if (resolved === headSha) return 0;
      if (resolved && !seen.has(resolved)) {
        seen.add(resolved);
        baseShas.push(resolved);
      }
    }
    if (baseShas.length) {
      const count = git(sourceDir, 'rev-list', '--count', headSha, '--not', ...baseShas, '--');
      return Number(count) || 0;
    }
    if (baseSha) {
      const count = git(sourceDir, 'rev-list', '--count', `${baseSha}..${headSha}`, '--');
      return Number(count) || 0;
    }
    return 1;
  }

  private pruneEmptyProjectDir(worktreePath: string): void {
    const parent = dirname(worktreePath);
    if (!existsSync(this.worktreeDir) || !existsSync(parent)) return;
    try {
      const rootReal = realpathSync(this.worktreeDir);
      const parentReal = realpathSync(parent);
      if (parentReal === rootReal || !this.isInsideManagedRoot(parentReal)) return;
      // 使用原子 rmdirSync，避免与并发创建的同项目新 worktree 产生 TOCTOU 误删
      rmdirSync(parentReal);
    } catch { /* non-empty or already removed */ }
  }

  private stripArchiveFields(record: LocalWorkspaceRecord): LocalWorkspaceRecord {
    const next: LocalWorkspaceRecord = { ...record };
    delete next.archiveRef;
    delete next.archiveHead;
    delete next.archiveTree;
    delete next.archiveDirty;
    delete next.archiveDirtyFiles;
    delete next.archiveUnmergedCommits;
    return next;
  }

  /** 分支前缀不代表所有权。提交前同时核对会话记录、托管路径和项目 Git 身份。 */
  assertDeliveryWorktree(item: WorkItem, record: LocalWorkspaceRecord, projectDir: string): void {
    if (item.workspaceMode === 'local' || record.workspaceMode !== 'worktree' || record.worktreeState === 'unloaded') {
      throw new Error('自动提交仅支持当前会话的隔离 Worktree');
    }
    const path = realpathSync(record.worktree);
    if (path !== this.layeredPath(item.projectId, item.id) && path !== this.legacyFlatPath(item.id)) {
      throw new Error('工作区路径不属于当前会话');
    }
    this.assertMountedWorktree(record);
    const common = this.gitCommonDir(path);
    const gitDir = git(path, 'rev-parse', '--absolute-git-dir');
    if (!common || realpathSync(gitDir) === common || common !== this.gitCommonDir(projectDir)
      || path === realpathSync(this.gitRepoRoot(projectDir))) {
      throw new Error('工作区不是当前项目的独立 Git Worktree');
    }
  }

  /** 核验续接/交接前工作目录完好：Local 模式校验项目主目录，Worktree 模式校验托管目录与分支 */
  assertMountedWorktree(record: LocalWorkspaceRecord, projectWorkspaceDir?: string): void {
    const mode: SessionWorkspaceMode = record.workspaceMode ?? 'worktree';
    if (mode === 'local') {
      if (!existsSync(record.worktree)) throw new Error('项目本地目录已不存在，无法续接');
      if (projectWorkspaceDir && existsSync(projectWorkspaceDir)) {
        if (realpathSync(record.worktree) !== realpathSync(projectWorkspaceDir)) {
          throw new Error('续接本地目录与项目配置不一致，请人工检查');
        }
      }
      return;
    }
    if (!existsSync(record.worktree)) throw new Error('续接 worktree 目录已不存在');
    const root = realpathSync(this.worktreeDir);
    const worktree = realpathSync(record.worktree);
    const child = relative(root, worktree);
    if (!child || child.startsWith('..') || isAbsolute(child)) {
      throw new Error('续接 worktree 不在配置的本机 worktree 目录内');
    }
    const toplevel = tryGit(worktree, 'rev-parse', '--show-toplevel');
    if (!toplevel || (existsSync(toplevel) ? realpathSync(toplevel) : resolve(toplevel)) !== worktree) {
      throw new Error('续接目录不是 Git worktree');
    }
    if (record.branch) {
      const currentBranch = tryGit(worktree, 'branch', '--show-current') ?? '';
      if (currentBranch !== record.branch) {
        throw new Error('续接 worktree 当前分支已变化，请人工检查');
      }
    }
  }

  /**
   * 冻结并卸载 Worktree 磁盘目录（WT-02）：
   * - Local 模式直接返回 no-op；已卸载幂等返回；
   * - 检测到外部终端占用时，自动触发跳过并保留目录，手动触发抛出错误；
   * - 有未提交改动或未合并提交时写入内部引用 `refs/agent-os/archived/<workItemId>`，零改动/已合入不写快照；
   * - 严格保留用户显式创建的 `userBranch`，仅清理旧版自动创建的 `agent-os/<uuid>` 分支。
   */
  unloadWorktree(params: {
    workItem: WorkItem;
    project: ProjectConfig;
    record: LocalWorkspaceRecord;
    controlDir: string;
    reason: WorktreeUnloadReason;
    externalProcess: boolean;
    strictExternal?: boolean;
  }): UnloadWorktreeResult {
    const { workItem, project, record, controlDir, reason, externalProcess, strictExternal = false } = params;
    const mode = this.resolveEffectiveMode(workItem, record);
    if (mode === 'local') {
      return { unloaded: false, skippedReason: 'local', snapshotSaved: false, branchRemoved: false, nextRecord: record };
    }
    const exists = existsSync(record.worktree);
    if (record.worktreeState === 'unloaded' && !exists) {
      return {
        unloaded: false,
        alreadyUnloaded: true,
        snapshotSaved: Boolean(record.archiveRef),
        ...(record.archiveRef ? { archiveRef: record.archiveRef } : {}),
        ...(record.archiveHead ? { archiveHead: record.archiveHead } : {}),
        ...(record.archiveTree ? { archiveTree: record.archiveTree } : {}),
        ...(record.archiveDirty !== undefined ? { archiveDirty: record.archiveDirty } : {}),
        ...(record.archiveDirtyFiles !== undefined ? { archiveDirtyFiles: record.archiveDirtyFiles } : {}),
        ...(record.archiveUnmergedCommits !== undefined ? { archiveUnmergedCommits: record.archiveUnmergedCommits } : {}),
        branchRemoved: false,
        nextRecord: record,
      };
    }
    if (externalProcess) {
      const msg = '检测到外部终端正在使用该 worktree，已跳过目录卸载';
      if (strictExternal) throw new Error('检测到外部终端仍在运行该会话进程，请先关闭终端后再卸载工作区');
      return { unloaded: false, skippedReason: msg, snapshotSaved: false, branchRemoved: false, nextRecord: record };
    }
    if (exists && !this.isInsideManagedRoot(record.worktree)) {
      const msg = 'worktree 不在配置的本机目录内，无法卸载';
      if (strictExternal) throw new Error(msg);
      return { unloaded: false, skippedReason: msg, snapshotSaved: false, branchRemoved: false, nextRecord: record };
    }

    const source = existsSync(project.workspaceDir) ? realpathSync(project.workspaceDir) : project.workspaceDir;
    const refName = this.archiveRefName(workItem.id);
    let snapshotSaved = false;
    let mergedHead: string | undefined;
    let archiveHead: string | undefined;
    let archiveTree: string | undefined;
    let archiveDirty = false;
    let archiveDirtyFiles = 0;
    let archiveUnmergedCommits = 0;

    if (exists && this.isGitRepository(source)) {
      const targetPath = realpathSync(record.worktree);
      const repoRoot = this.gitRepoRoot(source);
      if (targetPath === source || targetPath === repoRoot) {
        throw new Error('拒绝卸载指向项目主仓库目录的工作区');
      }
      // 严禁吞掉 git status / rev-parse 异常（如 ENOBUFS 或锁冲突），查询失败直接中止卸载以防静默丢改动
      const status = git(targetPath, 'status', '--porcelain', '-uall');
      const rawDirtyFiles = status ? status.split('\n').filter(Boolean).length : 0;
      const headSha = git(targetPath, 'rev-parse', '--verify', 'HEAD^{commit}');
      const unmergedCommits = this.countUnmergedCommits(source, headSha, record.base, project.baseRef);

      if (rawDirtyFiles > 0 || unmergedCommits > 0) {
        mkdirSync(controlDir, { recursive: true, mode: 0o700 });
        const captured = snapshots.captureTree(targetPath, controlDir);
        const headTree = tryGit(targetPath, 'rev-parse', '--verify', '--quiet', `${captured.head}^{tree}`);
        const actualDirty = Boolean(headTree ? captured.tree !== headTree : rawDirtyFiles > 0);
        const diffCount = actualDirty ? snapshots.diffFiles(targetPath, captured.head, captured.tree).length : 0;
        const dirtyFiles = actualDirty ? Math.max(diffCount, rawDirtyFiles, 1) : 0;

        if (actualDirty || unmergedCommits > 0) {
          const at = new Date().toISOString();
          const message = [
            'Agent OS archived worktree snapshot',
            '',
            `WorkItem: ${workItem.id}`,
            `Head: ${captured.head}`,
            `Tree: ${captured.tree}`,
            `Dirty: ${actualDirty ? 'true' : 'false'}`,
            `Reason: ${reason}`,
          ].join('\n');
          const commitSha = execFileSync('git', ['-C', source, 'commit-tree', '--no-gpg-sign', captured.tree, '-p', captured.head], {
            input: `${message}\n`,
            encoding: 'utf8',
            env: cleanGitEnv({
              GIT_AUTHOR_NAME: 'Agent OS snapshot',
              GIT_AUTHOR_EMAIL: 'snapshot@agent-os.invalid',
              GIT_COMMITTER_NAME: 'Agent OS snapshot',
              GIT_COMMITTER_EMAIL: 'snapshot@agent-os.invalid',
              GIT_AUTHOR_DATE: at,
              GIT_COMMITTER_DATE: at,
            }),
            stdio: ['pipe', 'pipe', 'pipe'],
            maxBuffer: MAX_GIT_BUFFER,
          }).trim();
          git(source, 'update-ref', refName, commitSha);
          snapshotSaved = true;
          archiveHead = captured.head;
          archiveTree = captured.tree;
          archiveDirty = actualDirty;
          archiveDirtyFiles = dirtyFiles;
          archiveUnmergedCommits = unmergedCommits;
        } else {
          if (headSha && record.base && headSha !== record.base) mergedHead = headSha;
          this.deleteGitRef(source, refName);
        }
      } else {
        if (headSha && record.base && headSha !== record.base) mergedHead = headSha;
        this.deleteGitRef(source, refName);
      }

      try {
        git(source, 'worktree', 'remove', '--force', '--', targetPath);
      } catch {
        rmSync(targetPath, { recursive: true, force: true });
        tryGit(source, 'worktree', 'prune');
      }
      this.pruneEmptyProjectDir(targetPath);
    } else if (this.isGitRepository(source)) {
      // 目录已不存在于磁盘：若原分支尚有未合并提交，锚定到归档引用以防后续删除旧自动分支丢失提交
      tryGit(source, 'worktree', 'prune');
      const branchHead = record.branch ? tryGit(source, 'rev-parse', '--verify', '--quiet', `refs/heads/${record.branch}^{commit}`) : undefined;
      if (branchHead) {
        const unmergedCommits = this.countUnmergedCommits(source, branchHead, record.base, project.baseRef);
        if (unmergedCommits > 0) {
          const tree = git(source, 'rev-parse', `${branchHead}^{tree}`);
          git(source, 'update-ref', refName, branchHead);
          snapshotSaved = true;
          archiveHead = branchHead;
          archiveTree = tree;
          archiveDirty = false;
          archiveDirtyFiles = 0;
          archiveUnmergedCommits = unmergedCommits;
        } else {
          this.deleteGitRef(source, refName);
        }
      } else if (record.archiveRef && tryGit(source, 'rev-parse', '--verify', '--quiet', `${record.archiveRef}^{commit}`)) {
        snapshotSaved = true;
        archiveHead = record.archiveHead;
        archiveTree = record.archiveTree;
        archiveDirty = Boolean(record.archiveDirty);
        archiveDirtyFiles = record.archiveDirtyFiles ?? 0;
        archiveUnmergedCommits = record.archiveUnmergedCommits ?? 0;
      } else {
        this.deleteGitRef(source, refName);
      }
    }

    let branchRemoved = false;
    let nextRecord: LocalWorkspaceRecord = this.stripArchiveFields({
      ...record,
      workspaceMode: 'worktree',
      worktreeState: 'unloaded',
      unloadedAt: new Date().toISOString(),
      unloadReason: reason,
    });
    if (snapshotSaved && archiveHead && archiveTree) {
      nextRecord = {
        ...nextRecord,
        archiveRef: refName,
        archiveHead,
        archiveTree,
        archiveDirty,
        archiveDirtyFiles,
        archiveUnmergedCommits,
      };
    } else if (mergedHead) {
      nextRecord = {
        ...nextRecord,
        archiveHead: mergedHead,
      };
    }

    // 保留用户显式创建的 userBranch；仅清理旧版自动 agent-os/* 分支（未合并提交已受 archiveRef 锚定）
    if (record.branch && record.branch.startsWith('agent-os/') && !record.userBranch && this.isGitRepository(source)) {
      if (tryGit(source, 'rev-parse', '--verify', '--quiet', `refs/heads/${record.branch}`)) {
        git(source, 'branch', '-D', '--', record.branch);
        branchRemoved = true;
      }
      delete nextRecord.branch;
      delete nextRecord.legacyAutoBranch;
    }

    return {
      unloaded: true,
      snapshotSaved,
      ...(snapshotSaved ? {
        archiveRef: refName,
        archiveHead,
        archiveTree,
        archiveDirty,
        archiveDirtyFiles,
        archiveUnmergedCommits,
      } : {}),
      branchRemoved,
      nextRecord,
    };
  }

  /**
   * 原路径无损复水（WT-02）：
   * - 在原 `record.worktree` 路径重建 worktree（确保三引擎原生 cwd 绑定 100% 一致）；
   * - 按 `userBranch → branch → archiveHead → base` 优先级检出；
   * - 若卸载时存在未提交改动，通过独立临时 index 执行 `read-tree HEAD` + `read-tree --reset -u <archiveTree>` 精确还原修改、新增与删除，
   *   同时保持真实 `.git/index` 对齐 `HEAD`，兼容 CRLF / `.gitattributes` 仓库；
   * - 若还原失败则回滚新建目录，防止二次重试静默丢失 `archiveDirty`；
   * - 若 `userBranch` 期间前进导致跳过还原未提交改动，则保留 `archiveRef` 与归档元数据不丢数据。
   */
  rehydrateWorktree(params: {
    workItem: WorkItem;
    project: ProjectConfig;
    record: LocalWorkspaceRecord;
    controlDir: string;
  }): RehydrateWorktreeResult {
    const { workItem, project, record, controlDir } = params;
    const mode = this.resolveEffectiveMode(workItem, record);
    const source = realpathSync(project.workspaceDir);
    if (mode === 'local') {
      if (!existsSync(source)) throw new Error('项目本地目录已不存在');
      return { rehydrated: false, alreadyMounted: true, worktree: source, nextRecord: record };
    }
    if (!this.isGitRepository(source)) {
      throw new Error('当前项目目录不是 Git 仓库，无法恢复 Worktree');
    }
    this.ensureManagedRootOutside(source);
    if (!this.isInsideManagedRoot(record.worktree)) {
      throw new Error('原 worktree 路径不在配置的本机 worktree 目录内，拒绝恢复');
    }

    if (existsSync(record.worktree)) {
      this.assertMountedWorktree({ ...record, workspaceMode: 'worktree' }, source);
      const nextRecord = this.stripArchiveFields({ ...record, workspaceMode: 'worktree', worktreeState: 'mounted' });
      delete nextRecord.unloadedAt;
      delete nextRecord.unloadReason;
      return {
        rehydrated: false,
        alreadyMounted: true,
        worktree: realpathSync(record.worktree),
        ...(nextRecord.branch ? { branch: nextRecord.branch } : {}),
        nextRecord,
      };
    }

    const targetPath = record.worktree;
    mkdirSync(dirname(targetPath), { recursive: true, mode: 0o700 });
    tryGit(source, 'worktree', 'prune');

    let checkedOutBranch: string | undefined;
    if (record.userBranch && tryGit(source, 'rev-parse', '--verify', '--quiet', `refs/heads/${record.userBranch}`)) {
      git(source, 'worktree', 'add', '--', targetPath, record.userBranch);
      checkedOutBranch = record.userBranch;
    } else if (record.branch && tryGit(source, 'rev-parse', '--verify', '--quiet', `refs/heads/${record.branch}`)) {
      git(source, 'worktree', 'add', '--', targetPath, record.branch);
      checkedOutBranch = record.branch;
    } else if (record.archiveHead && tryGit(source, 'rev-parse', '--verify', '--quiet', `${record.archiveHead}^{commit}`)) {
      git(source, 'worktree', 'add', '--detach', '--', targetPath, record.archiveHead);
    } else if (record.base && tryGit(source, 'rev-parse', '--verify', '--quiet', `${record.base}^{commit}`)) {
      git(source, 'worktree', 'add', '--detach', '--', targetPath, record.base);
    } else {
      throw new Error('无法恢复工作区：找不到原始分支、归档快照或基线提交');
    }

    const resolvedWorktree = realpathSync(targetPath);
    let restoredDirty = false;
    let archivePreserved = false;
    let warning: string | undefined;
    const hasDirtySnapshot = Boolean(record.archiveDirty && record.archiveTree && tryGit(source, 'cat-file', '-t', record.archiveTree) === 'tree');
    if (hasDirtySnapshot) {
      const currentHead = git(resolvedWorktree, 'rev-parse', 'HEAD');
      // 仅当检出的 HEAD 与冻结时 HEAD 一致（未被外部在 userBranch 上追加新提交）时还原未提交工作树
      if (!record.archiveHead || currentHead === record.archiveHead) {
        mkdirSync(controlDir, { recursive: true, mode: 0o700 });
        const tempIndex = join(controlDir, `rehydrate-index-${randomUUID()}`);
        const env = cleanGitEnv({ GIT_INDEX_FILE: tempIndex, GIT_OPTIONAL_LOCKS: '0' });
        try {
          execFileSync('git', ['-C', resolvedWorktree, 'read-tree', 'HEAD'], { env, stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: MAX_GIT_BUFFER });
          execFileSync('git', ['-C', resolvedWorktree, 'read-tree', '--reset', '-u', record.archiveTree!], { env, stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: MAX_GIT_BUFFER });
          restoredDirty = true;
        } catch (error) {
          // 还原未提交改动失败时回滚新建目录，保留 archiveRef 与 unloaded 状态以便安全重试
          try { git(source, 'worktree', 'remove', '--force', '--', resolvedWorktree); }
          catch { rmSync(resolvedWorktree, { recursive: true, force: true }); tryGit(source, 'worktree', 'prune'); }
          this.pruneEmptyProjectDir(resolvedWorktree);
          throw error;
        } finally {
          rmSync(tempIndex, { force: true });
          rmSync(`${tempIndex}.lock`, { force: true });
        }
      } else {
        // userBranch 在卸载期间已产生新提交：跳过覆写工作区，同时保留 archiveRef 与归档元数据防止永久丢失未提交改动
        archivePreserved = true;
        warning = '分支在卸载期间有新提交，已跳过覆盖未提交改动并保留原归档快照引用';
      }
    } else if (record.archiveDirty) {
      archivePreserved = true;
      warning = '归档快照树对象不可读，已保留原归档快照引用，请人工检查';
    }

    // 仅在未提交改动已完整恢复（或原本无脏改动）时清理已消费的归档快照引用
    if (!archivePreserved) {
      this.deleteGitRef(source, record.archiveRef ?? this.archiveRefName(workItem.id));
    }

    const relativeSubdir = record.relativeSubdir ?? this.resolveRelativeSubdir(source);
    const sessionCwd = this.resolveWorktreeSessionCwd(resolvedWorktree, relativeSubdir);
    const baseNext: LocalWorkspaceRecord = {
      ...record,
      workspaceMode: 'worktree',
      worktree: resolvedWorktree,
      sessionCwd,
      ...(relativeSubdir ? { relativeSubdir } : {}),
      worktreeState: 'mounted',
      rehydratedAt: new Date().toISOString(),
    };
    const nextRecord: LocalWorkspaceRecord = archivePreserved ? baseNext : this.stripArchiveFields(baseNext);
    delete nextRecord.unloadedAt;
    delete nextRecord.unloadReason;
    if (checkedOutBranch) {
      nextRecord.branch = checkedOutBranch;
    } else {
      delete nextRecord.branch;
      delete nextRecord.legacyAutoBranch;
    }

    return {
      rehydrated: true,
      worktree: resolvedWorktree,
      ...(checkedOutBranch ? { branch: checkedOutBranch } : {}),
      ...(restoredDirty ? { restoredDirty: true } : {}),
      ...(archivePreserved ? { archivePreserved: true } : {}),
      ...(warning ? { warning } : {}),
      nextRecord,
    };
  }

  /**
   * 统一判定 Worktree 的四态改动状态（WT-03，挂载态与已卸载归档快照统一口径）：
   * - `clean`：零改动（无未提交改动且 HEAD 与起点一致）；
   * - `merged`：已合入（无未提交改动且全部提交已可达主仓库 HEAD/主分支，或最新改动已成功 Apply 且无新变化）；
   * - `dirty`：有未提交改动（含未跟踪非忽略文件，可伴随未合并提交）；
   * - `unmerged`：工作区干净，但存在尚未合入主仓库的提交。
   */
  inspectChangeStatus(params: {
    workItem: Pick<WorkItem, 'id' | 'workspaceMode' | 'sessionSource'>;
    project: Pick<ProjectConfig, 'workspaceDir' | 'baseRef'>;
    record: LocalWorkspaceRecord;
    controlDir?: string;
  }): WorktreeChangeStatus | undefined {
    const { workItem, project, record, controlDir } = params;
    const mode = this.resolveEffectiveMode(workItem, record);
    if (mode === 'local' || record.isGitRepo === false) return undefined;
    if (!project.workspaceDir || !this.isGitRepository(project.workspaceDir)) return undefined;
    const source = realpathSync(project.workspaceDir);
    const mounted = Boolean(record.worktree && record.worktreeState !== 'unloaded' && existsSync(record.worktree));

    if (mounted) {
      const targetPath = realpathSync(record.worktree);
      const status = tryGit(targetPath, 'status', '--porcelain', '-uall');
      const headSha = tryGit(targetPath, 'rev-parse', '--verify', '--quiet', 'HEAD^{commit}');
      const unmergedCommits = headSha ? this.countUnmergedCommits(source, headSha, record.base, project.baseRef) : 0;
      // status 失败（如 ENOBUFS 或索引锁损坏）按 dirty 保守处理，避免误判为 clean
      if (status === undefined) {
        return { kind: 'dirty', dirtyFiles: 1, unmergedCommits };
      }
      const dirtyFiles = status ? status.split('\n').filter(Boolean).length : 0;

      if (dirtyFiles === 0 && unmergedCommits === 0) {
        if (headSha && record.base && headSha !== record.base) {
          return { kind: 'merged', dirtyFiles: 0, unmergedCommits: 0 };
        }
        return { kind: 'clean', dirtyFiles: 0, unmergedCommits: 0 };
      }

      if (record.appliedTree) {
        let liveTree: string | undefined;
        if (dirtyFiles === 0 && headSha) {
          liveTree = tryGit(targetPath, 'rev-parse', '--verify', '--quiet', `${headSha}^{tree}`);
        } else if (controlDir) {
          try {
            mkdirSync(controlDir, { recursive: true, mode: 0o700 });
            liveTree = snapshots.captureTree(targetPath, controlDir).tree;
          } catch { /* fallback to dirty/unmerged */ }
        }
        if (liveTree && liveTree === record.appliedTree) {
          return { kind: 'merged', dirtyFiles, unmergedCommits, applied: true };
        }
      }

      if (dirtyFiles > 0) return { kind: 'dirty', dirtyFiles, unmergedCommits };
      return { kind: 'unmerged', dirtyFiles: 0, unmergedCommits };
    }

    // 已卸载态：优先检查 archiveRef，其次 userBranch，最后检查已合入/已应用/零改动
    const refName = record.archiveRef ?? this.archiveRefName(workItem.id);
    const refCommit = tryGit(source, 'rev-parse', '--verify', '--quiet', `${refName}^{commit}`);
    if (refCommit) {
      const headSha = record.archiveHead && tryGit(source, 'rev-parse', '--verify', '--quiet', `${record.archiveHead}^{commit}`)
        ? record.archiveHead
        : (tryGit(source, 'rev-parse', '--verify', '--quiet', `${refCommit}^1^{commit}`) ?? refCommit);
      const treeSha = record.archiveTree && tryGit(source, 'cat-file', '-t', record.archiveTree) === 'tree'
        ? record.archiveTree
        : tryGit(source, 'rev-parse', '--verify', '--quiet', `${refCommit}^{tree}`);
      const headTree = tryGit(source, 'rev-parse', '--verify', '--quiet', `${headSha}^{tree}`);
      const dirty = record.archiveDirty !== undefined
        ? Boolean(record.archiveDirty)
        : Boolean(treeSha && headTree && treeSha !== headTree);
      const dirtyFiles = dirty
        ? Math.max(treeSha ? snapshots.diffFiles(source, headSha, treeSha).length : 0, record.archiveDirtyFiles ?? 1, 1)
        : 0;
      const unmergedCommits = this.countUnmergedCommits(source, headSha, record.base, project.baseRef);

      if (record.appliedTree && treeSha && treeSha === record.appliedTree) {
        return { kind: 'merged', dirtyFiles, unmergedCommits, applied: true };
      }
      if (dirty) return { kind: 'dirty', dirtyFiles, unmergedCommits };
      if (unmergedCommits > 0) return { kind: 'unmerged', dirtyFiles: 0, unmergedCommits };
      if (record.base && headSha !== record.base) return { kind: 'merged', dirtyFiles: 0, unmergedCommits: 0 };
      return { kind: 'clean', dirtyFiles: 0, unmergedCommits: 0 };
    }

    if (record.userBranch) {
      const branchHead = tryGit(source, 'rev-parse', '--verify', '--quiet', `refs/heads/${record.userBranch}^{commit}`);
      if (branchHead) {
        const branchTree = tryGit(source, 'rev-parse', '--verify', '--quiet', `${branchHead}^{tree}`);
        const unmergedCommits = this.countUnmergedCommits(source, branchHead, record.base, project.baseRef);
        if (record.appliedTree && branchTree && branchTree === record.appliedTree) {
          return { kind: 'merged', dirtyFiles: 0, unmergedCommits, applied: true };
        }
        if (unmergedCommits > 0) return { kind: 'unmerged', dirtyFiles: 0, unmergedCommits };
        if (record.base && branchHead !== record.base) return { kind: 'merged', dirtyFiles: 0, unmergedCommits: 0 };
        return { kind: 'clean', dirtyFiles: 0, unmergedCommits: 0 };
      }
    }

    if (record.appliedAt) return { kind: 'merged', dirtyFiles: 0, unmergedCommits: 0, applied: true };
    if (record.archiveHead && record.base && record.archiveHead !== record.base) {
      const headExists = Boolean(tryGit(source, 'rev-parse', '--verify', '--quiet', `${record.archiveHead}^{commit}`));
      if (headExists) {
        const unmergedCommits = this.countUnmergedCommits(source, record.archiveHead, record.base, project.baseRef);
        if (unmergedCommits > 0) return { kind: 'unmerged', dirtyFiles: 0, unmergedCommits };
        return { kind: 'merged', dirtyFiles: 0, unmergedCommits: 0 };
      }
    }
    return { kind: 'clean', dirtyFiles: 0, unmergedCommits: 0 };
  }

  /**
   * 安全地将 Worktree（挂载态实时树或已卸载归档快照树）的改动以 Patch 方式应用到主仓库工作区（WT-03）：
   * - 保持未提交状态，不改写主仓库提交历史或分支指针，不污染 `.git/index`；
   * - 优先直接工作区 `--check`，若上下文偏移则利用临时 index + `git merge-tree --write-tree` 做零副作用三方预检；
   * - 任何行级/二进制/文件碰撞冲突均零破坏拒绝并返回精确冲突文件清单。
   */
  applyToLocal(params: {
    workItem: WorkItem;
    project: ProjectConfig;
    record: LocalWorkspaceRecord;
    controlDir: string;
  }): ApplyWorktreeResult {
    const { workItem, project, record, controlDir } = params;
    const mode = this.resolveEffectiveMode(workItem, record);
    if (mode === 'local') throw new Error('本地模式会话已在主仓库目录中，无需应用回本地');
    if (record.isGitRepo === false) throw new Error('当前项目目录不是 Git 仓库，无法应用改动');
    if (!project.workspaceDir || !this.isGitRepository(project.workspaceDir)) {
      throw new Error('项目主仓库目录不存在或不是 Git 仓库');
    }
    const source = realpathSync(project.workspaceDir);
    // 始终基于主仓库顶级目录执行 diff / apply / merge-tree / captureTree，防止子目录项目静默跳过补丁路径
    const repoRoot = this.gitRepoRoot(source);
    if (!record.base || !tryGit(repoRoot, 'rev-parse', '--verify', '--quiet', `${record.base}^{commit}`)) {
      throw new Error('缺少有效的会话基线提交，无法计算应用补丁');
    }

    let targetTree: string | undefined;
    const mounted = Boolean(record.worktree && record.worktreeState !== 'unloaded' && existsSync(record.worktree));
    if (mounted) {
      mkdirSync(controlDir, { recursive: true, mode: 0o700 });
      targetTree = snapshots.captureTree(realpathSync(record.worktree), controlDir).tree;
    } else {
      const refName = record.archiveRef ?? this.archiveRefName(workItem.id);
      if (record.archiveTree && tryGit(repoRoot, 'cat-file', '-t', record.archiveTree) === 'tree') {
        targetTree = record.archiveTree;
      } else {
        targetTree = tryGit(repoRoot, 'rev-parse', '--verify', '--quiet', `${refName}^{tree}`)
          ?? (record.userBranch ? tryGit(repoRoot, 'rev-parse', '--verify', '--quiet', `refs/heads/${record.userBranch}^{tree}`) : undefined)
          ?? (record.archiveHead ? tryGit(repoRoot, 'rev-parse', '--verify', '--quiet', `${record.archiveHead}^{tree}`) : undefined);
      }
    }

    if (!targetTree) {
      return { applied: false, files: [], reason: '当前没有可应用的改动' };
    }
    const baseTree = git(repoRoot, 'rev-parse', `${record.base}^{tree}`);
    if (baseTree === targetTree) {
      return { applied: false, files: [], reason: '当前没有可应用的改动' };
    }
    const changedFiles = snapshots.diffFiles(repoRoot, record.base, targetTree).map(file => file.path);
    if (!changedFiles.length) {
      return { applied: false, files: [], reason: '当前没有可应用的改动' };
    }

    const diffSafeConfig = [
      '-c', 'diff.noprefix=false',
      '-c', 'diff.mnemonicPrefix=false',
      '-c', 'diff.relative=false',
      '-c', 'diff.submodule=short',
    ];
    const patchBuf = execFileSync(
      'git',
      ['-C', repoRoot, ...diffSafeConfig, '--literal-pathspecs', 'diff', '--binary', '--no-color', '--no-ext-diff', '--no-textconv', '--no-renames', record.base, targetTree, '--'],
      { env: cleanGitEnv(), maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] },
    );
    if (!patchBuf.length) {
      return { applied: false, files: [], reason: '当前没有可应用的改动' };
    }

    const checkApply = (patch: Buffer): { ok: true } | { ok: false; stderr: string } => {
      try {
        execFileSync('git', ['-C', repoRoot, 'apply', '--whitespace=nowarn', '-p1', '--check'], {
          input: patch,
          encoding: 'utf8',
          env: cleanGitEnv(),
          stdio: ['pipe', 'pipe', 'pipe'],
        });
        return { ok: true };
      } catch (error) {
        const stderr = String((error as { stderr?: Buffer | string }).stderr ?? '');
        return { ok: false, stderr };
      }
    };

    let usedThreeWay = false;
    let appliedFiles = changedFiles;
    const directCheck = checkApply(patchBuf);
    if (directCheck.ok) {
      execFileSync('git', ['-C', repoRoot, 'apply', '--whitespace=nowarn', '-p1'], {
        input: patchBuf,
        env: cleanGitEnv(),
        stdio: ['pipe', 'pipe', 'pipe'],
      });
    } else {
      // 零副作用三方预检：捕获主仓库当前工作树（不触碰真实 .git/index）并用 merge-tree 在对象库内做三方合并检查
      mkdirSync(controlDir, { recursive: true, mode: 0o700 });
      const mainCaptured = snapshots.captureTree(repoRoot, controlDir);
      let mergedTree: string | undefined;
      let conflictFiles: string[] | undefined;
      try {
        const out = execFileSync(
          'git',
          ['-C', repoRoot, 'merge-tree', '--write-tree', '--name-only', '-z', `--merge-base=${record.base}`, mainCaptured.tree, targetTree],
          { encoding: 'utf8', env: cleanGitEnv(), stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: MAX_GIT_BUFFER },
        );
        mergedTree = out.split('\0')[0]?.trim();
      } catch (error) {
        const err = error as { status?: number; stdout?: string | Buffer };
        if (err.status === 1 && err.stdout !== undefined) {
          const parsed = parseMergeTreeConflictFiles(String(err.stdout));
          conflictFiles = parsed.length ? parsed : parseApplyConflictFiles(directCheck.stderr, changedFiles);
        } else {
          conflictFiles = parseApplyConflictFiles(directCheck.stderr, changedFiles);
        }
      }

      if (conflictFiles || !mergedTree) {
        const files = conflictFiles?.length ? conflictFiles : parseApplyConflictFiles(directCheck.stderr, changedFiles);
        return {
          applied: false,
          conflict: true,
          files,
          message: '与主仓库当前改动存在冲突，未改动主仓库；建议先「创建分支」后在终端合并',
        };
      }

      const deltaPatch = execFileSync(
        'git',
        ['-C', repoRoot, ...diffSafeConfig, '--literal-pathspecs', 'diff', '--binary', '--no-color', '--no-ext-diff', '--no-textconv', '--no-renames', mainCaptured.tree, mergedTree, '--'],
        { env: cleanGitEnv(), maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] },
      );
      if (deltaPatch.length > 0) {
        const deltaCheck = checkApply(deltaPatch);
        if (!deltaCheck.ok) {
          return {
            applied: false,
            conflict: true,
            files: parseApplyConflictFiles(deltaCheck.stderr, changedFiles),
            message: '与主仓库当前工作区存在冲突，未改动主仓库；建议先「创建分支」后在终端合并',
          };
        }
        execFileSync('git', ['-C', repoRoot, 'apply', '--whitespace=nowarn', '-p1'], {
          input: deltaPatch,
          env: cleanGitEnv(),
          stdio: ['pipe', 'pipe', 'pipe'],
        });
      } else {
        appliedFiles = [];
      }
      usedThreeWay = true;
    }

    const appliedAt = new Date().toISOString();
    const appliedToHead = git(repoRoot, 'rev-parse', 'HEAD');
    const nextRecord: LocalWorkspaceRecord = {
      ...record,
      appliedAt,
      appliedToHead,
      appliedTree: targetTree,
    };
    return {
      applied: true,
      files: appliedFiles,
      appliedAt,
      appliedToHead,
      ...(usedThreeWay ? { usedThreeWay: true } : {}),
      nextRecord,
    };
  }

  /**
   * 为 Worktree 会话创建具名本地分支（WT-03）：
   * - 校验合法 Git 分支名与重名冲突；
   * - 挂载态直接执行 `git switch -c <name>`，保留工作区未提交改动；
   * - 已卸载态若含未提交改动（`archiveDirty`），自动在分支顶部封装一笔 `wip: snapshot from #<shortId>` 提交，不强制重建磁盘目录；
   * - 记录 `userBranch`（后续卸载目录时严格保留该具名分支）。
   */
  createBranch(params: {
    workItem: WorkItem;
    project: ProjectConfig;
    record: LocalWorkspaceRecord;
    branchName: string;
  }): CreateBranchResult {
    const { workItem, project, record, branchName } = params;
    const mode = this.resolveEffectiveMode(workItem, record);
    if (mode === 'local') throw new Error('本地模式会话不支持创建 Worktree 分支');
    if (record.isGitRepo === false) throw new Error('当前项目目录不是 Git 仓库，无法创建分支');
    if (!project.workspaceDir || !this.isGitRepository(project.workspaceDir)) {
      throw new Error('项目主仓库目录不存在或不是 Git 仓库');
    }

    const name = branchName.trim();
    if (
      !name
      || name.length > BRANCH_NAME_MAX
      || name.startsWith('-')
      || name === 'HEAD'
      || name.includes('@{')
      || name.startsWith('refs/')
    ) {
      throw new Error('分支名称格式无效');
    }
    const source = realpathSync(project.workspaceDir);
    try {
      execFileSync('git', ['-C', source, 'check-ref-format', `refs/heads/${name}`], {
        encoding: 'utf8',
        env: cleanGitEnv(),
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch {
      throw new Error(`分支名称不符合 Git 规范：${name}`);
    }
    if (tryGit(source, 'rev-parse', '--verify', '--quiet', `refs/heads/${name}`)) {
      throw new Error(`本地分支 ${name} 已存在，请换一个分支名`);
    }

    const mounted = Boolean(record.worktree && record.worktreeState !== 'unloaded' && existsSync(record.worktree));
    if (mounted) {
      const targetPath = realpathSync(record.worktree);
      git(targetPath, 'switch', '-c', name);
      const commit = git(targetPath, 'rev-parse', 'HEAD');
      const nextRecord: LocalWorkspaceRecord = {
        ...record,
        branch: name,
        userBranch: name,
        legacyAutoBranch: false,
      };
      return { created: true, branch: name, commit, wipCommitCreated: false, nextRecord };
    }

    // 已卸载态：在主仓库直接建分支，有未提交脏树时封装顶部 WIP 提交
    const refName = record.archiveRef ?? this.archiveRefName(workItem.id);
    const refCommit = tryGit(source, 'rev-parse', '--verify', '--quiet', `${refName}^{commit}`);
    const baseCommit = (record.archiveHead && tryGit(source, 'rev-parse', '--verify', '--quiet', `${record.archiveHead}^{commit}`) ? record.archiveHead : undefined)
      ?? (refCommit ? (tryGit(source, 'rev-parse', '--verify', '--quiet', `${refCommit}^1^{commit}`) ?? refCommit) : undefined)
      ?? (record.userBranch ? tryGit(source, 'rev-parse', '--verify', '--quiet', `refs/heads/${record.userBranch}^{commit}`) : undefined)
      ?? (record.branch ? tryGit(source, 'rev-parse', '--verify', '--quiet', `refs/heads/${record.branch}^{commit}`) : undefined)
      ?? (record.base && tryGit(source, 'rev-parse', '--verify', '--quiet', `${record.base}^{commit}`) ? record.base : undefined);
    if (!baseCommit) {
      throw new Error('无法创建分支：找不到可用的归档快照或基线提交');
    }

    const treeSha = record.archiveTree && tryGit(source, 'cat-file', '-t', record.archiveTree) === 'tree'
      ? record.archiveTree
      : (refCommit ? tryGit(source, 'rev-parse', '--verify', '--quiet', `${refCommit}^{tree}`) : undefined);
    const baseTree = tryGit(source, 'rev-parse', '--verify', '--quiet', `${baseCommit}^{tree}`);
    const needWipCommit = Boolean(record.archiveDirty && treeSha && treeSha !== baseTree);

    let commit = baseCommit;
    let wipCommitCreated = false;
    if (needWipCommit && treeSha) {
      const shortId = workItem.id.slice(0, 6).toUpperCase();
      const at = new Date().toISOString();
      commit = execFileSync('git', ['-C', source, 'commit-tree', '--no-gpg-sign', treeSha, '-p', baseCommit], {
        input: `wip: snapshot from #${shortId}\n`,
        encoding: 'utf8',
        env: cleanGitEnv({
          GIT_AUTHOR_NAME: 'Agent OS snapshot',
          GIT_AUTHOR_EMAIL: 'snapshot@agent-os.invalid',
          GIT_COMMITTER_NAME: 'Agent OS snapshot',
          GIT_COMMITTER_EMAIL: 'snapshot@agent-os.invalid',
          GIT_AUTHOR_DATE: at,
          GIT_COMMITTER_DATE: at,
        }),
        stdio: ['pipe', 'pipe', 'pipe'],
        maxBuffer: MAX_GIT_BUFFER,
      }).trim();
      wipCommitCreated = true;
    }

    git(source, 'branch', '--', name, commit);
    // 已由用户具名分支锚定提交与树，清理冗余的临时归档引用
    this.deleteGitRef(source, refName);

    const nextRecord: LocalWorkspaceRecord = {
      ...record,
      branch: name,
      userBranch: name,
      legacyAutoBranch: false,
      archiveHead: commit,
      ...(treeSha ? { archiveTree: treeSha } : {}),
      archiveDirty: false,
      archiveDirtyFiles: 0,
    };
    delete nextRecord.archiveRef;
    return { created: true, branch: name, commit, wipCommitCreated, nextRecord };
  }

  /** 显式丢弃已卸载 Worktree 的未合入归档快照 `refs/agent-os/archived/<workItemId>`（WT-03） */
  discardArchivedSnapshot(params: {
    workItem: WorkItem;
    project: ProjectConfig;
    record: LocalWorkspaceRecord;
  }): DiscardSnapshotResult {
    const { workItem, project, record } = params;
    const mode = this.resolveEffectiveMode(workItem, record);
    if (mode === 'local') throw new Error('本地模式会话不存在归档快照');
    const mounted = Boolean(record.worktree && record.worktreeState !== 'unloaded' && existsSync(record.worktree));
    if (mounted) throw new Error('工作区目录仍在磁盘上，请先卸载后再丢弃归档快照');
    if (!project.workspaceDir || !this.isGitRepository(project.workspaceDir)) {
      throw new Error('项目主仓库目录不存在或不是 Git 仓库');
    }
    const source = realpathSync(project.workspaceDir);
    const refName = record.archiveRef ?? this.archiveRefName(workItem.id);
    const removed = this.deleteGitRef(source, refName);
    const hadMeta = Boolean(record.archiveRef || record.archiveTree || record.archiveDirty);
    const nextRecord = this.stripArchiveFields(record);
    return {
      discarded: removed || hadMeta,
      ...(removed || record.archiveRef ? { ref: refName } : {}),
      nextRecord,
    };
  }

  /** 为本机会话启动或续接准备目录（Local 直接使用项目目录；Worktree 按项目分层建 Detached HEAD；已卸载时自动原路径复水） */
  prepareForRun(params: {
    workItem: WorkItem;
    project: ProjectConfig;
    previous?: LocalWorkspaceRecord;
    controlDir?: string;
  }): PreparedSessionWorkspace {
    const { workItem, project, previous, controlDir } = params;
    const source = realpathSync(project.workspaceDir);
    if (previous) {
      const mode = this.resolveEffectiveMode(workItem, previous);
      let activePrevious = previous;
      let rehydrated = false;
      if (mode === 'worktree' && previous.worktreeState === 'unloaded' && !existsSync(previous.worktree)) {
        const result = this.rehydrateWorktree({
          workItem,
          project,
          record: previous,
          controlDir: controlDir ?? dirname(previous.worktree),
        });
        activePrevious = result.nextRecord;
        rehydrated = result.rehydrated;
      }
      this.assertMountedWorktree({ ...activePrevious, workspaceMode: mode }, source);
      const resolvedWorktree = realpathSync(activePrevious.worktree);
      const isGitRepo = activePrevious.isGitRepo ?? this.isGitRepository(resolvedWorktree);
      const base = activePrevious.base ?? (isGitRepo ? tryGit(resolvedWorktree, 'rev-parse', '--verify', '--quiet', 'HEAD^{commit}') : undefined);
      const currentBranch = mode === 'local'
        ? (isGitRepo ? (tryGit(resolvedWorktree, 'branch', '--show-current') || undefined) : undefined)
        : activePrevious.branch;
      const relativeSubdir = activePrevious.relativeSubdir ?? (isGitRepo ? this.resolveRelativeSubdir(source) : undefined);
      const sessionCwd = mode === 'worktree'
        ? this.resolveWorktreeSessionCwd(resolvedWorktree, relativeSubdir)
        : resolvedWorktree;
      return {
        workspaceMode: mode,
        worktree: resolvedWorktree,
        sessionCwd,
        ...(relativeSubdir ? { relativeSubdir } : {}),
        isGitRepo,
        ...(currentBranch ? { branch: currentBranch } : {}),
        ...(activePrevious.userBranch ? { userBranch: activePrevious.userBranch } : {}),
        ...(activePrevious.legacyAutoBranch ? { legacyAutoBranch: true } : {}),
        ...(base ? { base } : {}),
        ...(mode === 'worktree' ? { worktreeState: 'mounted' as const } : {}),
        ...(rehydrated ? { rehydrated: true, rehydratedRecord: activePrevious } : {}),
      };
    }

    const mode: SessionWorkspaceMode = workItem.sessionSource ? 'worktree' : this.resolveEffectiveMode(workItem);
    if (mode === 'local') {
      const isGitRepo = this.isGitRepository(source);
      const base = isGitRepo ? tryGit(source, 'rev-parse', '--verify', '--quiet', 'HEAD^{commit}') : undefined;
      const branch = isGitRepo ? (tryGit(source, 'branch', '--show-current') || undefined) : undefined;
      const relativeSubdir = isGitRepo ? this.resolveRelativeSubdir(source) : undefined;
      return {
        workspaceMode: 'local',
        worktree: source,
        sessionCwd: source,
        ...(relativeSubdir ? { relativeSubdir } : {}),
        isGitRepo,
        ...(branch ? { branch } : {}),
        ...(base ? { base } : {}),
      };
    }

    // Worktree 模式：校验 Git 仓库、按项目分层建目录、以 Detached HEAD 启动（支持 Monorepo 子目录，不预建 agent-os/<uuid> 分支）
    if (!this.isGitRepository(source)) {
      throw new Error('当前项目目录不是 Git 仓库，无法创建 Worktree，请使用本地模式');
    }
    const repoRoot = this.gitRepoRoot(source);
    const relativeSubdir = this.resolveRelativeSubdir(source);
    const root = this.ensureManagedRootOutside(source);
    const projectRoot = join(root, project.id);
    mkdirSync(projectRoot, { recursive: true, mode: 0o700 });
    const worktree = join(projectRoot, workItem.id);

    if (workItem.sessionSource?.commit && !GIT_OBJECT_ID_PATTERN.test(workItem.sessionSource.commit)) {
      throw new Error('来源快照提交哈希无效');
    }
    const startCommit = workItem.sessionSource?.commit
      ?? (workItem.workspaceBaseRef ? this.validateBaseRef(source, workItem.workspaceBaseRef) : undefined)
      ?? tryGit(source, 'rev-parse', '--verify', '--quiet', 'HEAD^{commit}');
    if (!startCommit) {
      throw new Error('项目仓库还没有任何提交，请先提交一次或使用本地模式');
    }
    const created = !existsSync(worktree);
    if (created) {
      git(repoRoot, 'worktree', 'add', '--detach', '--', worktree, startCommit);
    }
    const resolvedWorktree = realpathSync(worktree);
    const sessionCwd = this.resolveWorktreeSessionCwd(resolvedWorktree, relativeSubdir);
    const base = git(resolvedWorktree, 'rev-parse', 'HEAD');
    return {
      workspaceMode: 'worktree',
      worktree: resolvedWorktree,
      sessionCwd,
      ...(relativeSubdir ? { relativeSubdir } : {}),
      isGitRepo: true,
      base,
      worktreeState: 'mounted',
      ...(created ? { created: true } : {}),
    };
  }

  /** 检查已卸载 Worktree 的归档快照是否仍有未合入代码（供删除预检标红预警） */
  inspectArchivedSnapshot(
    workItem: WorkItem,
    project: ProjectConfig,
    record?: LocalWorkspaceRecord,
  ): ArchivedSnapshotDeleteInfo | undefined {
    const mode = this.resolveEffectiveMode(workItem, record);
    if (mode === 'local') return undefined;
    const refName = record?.archiveRef ?? this.archiveRefName(workItem.id);
    const source = existsSync(project.workspaceDir) ? realpathSync(project.workspaceDir) : project.workspaceDir;
    if (!this.isGitRepository(source)) return undefined;
    const refCommit = tryGit(source, 'rev-parse', '--verify', '--quiet', `${refName}^{commit}`);
    if (!refCommit) return undefined;

    const headSha = record?.archiveHead && tryGit(source, 'rev-parse', '--verify', '--quiet', `${record.archiveHead}^{commit}`)
      ? record.archiveHead
      : (tryGit(source, 'rev-parse', '--verify', '--quiet', `${refCommit}^1^{commit}`) ?? refCommit);
    const treeSha = record?.archiveTree && tryGit(source, 'cat-file', '-t', record.archiveTree) === 'tree'
      ? record.archiveTree
      : tryGit(source, 'rev-parse', '--verify', '--quiet', `${refCommit}^{tree}`);
    const headTree = tryGit(source, 'rev-parse', '--verify', '--quiet', `${headSha}^{tree}`);
    const dirty = record?.archiveDirty !== undefined
      ? Boolean(record.archiveDirty)
      : Boolean(treeSha && headTree && treeSha !== headTree);
    const dirtyFiles = dirty
      ? (treeSha ? Math.max(snapshots.diffFiles(source, headSha, treeSha).length, record?.archiveDirtyFiles ?? 1) : Math.max(record?.archiveDirtyFiles ?? 1, 1))
      : 0;
    const unmergedCommits = this.countUnmergedCommits(source, headSha, record?.base, project.baseRef);
    return {
      ref: refName,
      dirty,
      dirtyFiles,
      unmergedCommits,
      hasChanges: dirty || unmergedCommits > 0,
    };
  }

  /** 删除会话时清理主仓库 `.git` 中关联的 `refs/agent-os/archived/<workItemId>` 与该阶段全部 `refs/agent-os/snapshots/<stageId>-a<n>` 引用 */
  cleanupSessionRefs(
    projectWorkspaceDir: string,
    workItemId: string,
    stageId: string,
  ): { archiveRefRemoved: boolean; snapshotRefsRemoved: number } {
    if (!this.isGitRepository(projectWorkspaceDir)) {
      return { archiveRefRemoved: false, snapshotRefsRemoved: 0 };
    }
    const source = realpathSync(projectWorkspaceDir);
    const archiveRefRemoved = this.deleteGitRef(source, this.archiveRefName(workItemId));
    let snapshotRefsRemoved = 0;
    const rawRefs = tryGit(source, 'for-each-ref', '--format=%(refname)', 'refs/agent-os/snapshots') ?? '';
    const prefix = `refs/agent-os/snapshots/${stageId}-a`;
    for (const line of rawRefs.split('\n')) {
      const ref = line.trim();
      if (!ref || !ref.startsWith(prefix)) continue;
      const tail = ref.slice(prefix.length);
      if (!/^\d+\//.test(tail)) continue;
      if (this.deleteGitRef(source, ref)) snapshotRefsRemoved++;
    }
    return { archiveRefRemoved, snapshotRefsRemoved };
  }

  async scanGitRefs(dir: string): Promise<RefGcScan | undefined> {
    if (!dir || !existsSync(dir)) return;
    const root = realpathSync(dir);
    const list = await readGit(root, 'for-each-ref', '--format=%(refname)%09%(objectname)%09%(symref)', 'refs/agent-os/snapshots');
    const handoffs = await readGit(root, 'for-each-ref', HANDOFF_REF_FORMAT, 'refs/agent-os/handoffs');
    // 大部分仓库没有候选；只有非空的列表才需要额外确认工作区资格。
    if ((!list && !handoffs) || await readGit(root, 'rev-parse', '--is-inside-work-tree') !== 'true') return;
    const scan: RefGcScan = { root, snapshots: [], handoffs: new Map(), objects: new Map() };
    for (const line of (list ?? '').split('\n')) {
      const [ref, oid, symref] = line.split('\t');
      if (!ref || symref || !GIT_OBJECT_ID_PATTERN.test(oid)) continue;
      scan.snapshots.push(ref);
      scan.objects.set(ref, oid);
    }
    for (const { ref, oid, symref, meta } of parseHandoffRefs(handoffs ?? '')) {
      if (symref || !GIT_OBJECT_ID_PATTERN.test(oid)) continue;
      scan.handoffs.set(ref, meta);
      scan.objects.set(ref, oid);
    }
    return scan;
  }

  private deleteGitRefsBatch(repoDir: string, refs: readonly string[], scanned?: Map<string, string>): number {
    const valid = refs.filter(ref => ref.startsWith('refs/agent-os/') && (!scanned || scanned.has(ref)));
    if (!valid.length) return 0;
    try {
      // -z 格式里旧对象 ID 留空也要占一个 NUL，少写会让整批失败。
      // 异步扫描期间可能已生成同名新引用。删除必须比较旧对象，批量失败回退也不能无条件删除。
      const input = valid.map(ref => `delete ${ref}\0${scanned?.get(ref) ?? ''}\0`).join('');
      execFileSync('git', ['-C', repoDir, 'update-ref', '--no-deref', '--stdin', '-z'], {
        input,
        env: cleanGitEnv(),
        stdio: ['pipe', 'pipe', 'pipe'],
        maxBuffer: MAX_GIT_BUFFER,
      });
      return valid.length;
    } catch {
      let removed = 0;
      for (const ref of valid) {
        try {
          if (scanned) {
            git(repoDir, 'update-ref', '--no-deref', '-d', ref, scanned.get(ref)!);
            removed++;
          } else if (this.deleteGitRef(repoDir, ref)) removed++;
        } catch { /* isolate per-ref failure */ }
      }
      return removed;
    }
  }

  /**
   * 分级清理主仓库 `.git` 中的内部引用（WT-04）：
   * - `refs/agent-os/snapshots/<stageId>-a<n>/<name>`：所属会话已删除，或已归档/结束超过 `logDays` 且阶段未在运行时回收；
   * - `refs/agent-os/handoffs/<requestId>`：当来源会话与全部下游会话均已不存在、已删除或已归档/结束超过 `logDays` 时回收；
   *   若尚无下游记录（可能正处于入库窗口），额外要求引用提交时间超过宽限期（≥1h）；
   * - **绝不按天数删除 `refs/agent-os/archived/<workItemId>`**（未合入归档快照仅由复水、显式丢弃或删除会话移除）。
   */
  pruneGitRefs(params: {
    projectWorkspaceDir: string;
    scan?: RefGcScan;
    nowMs: number;
    logDays: number;
    resolveStage: (stageId: string) => RefGcTargetInfo;
    resolveHandoff: (requestId: string, sourceStageId?: string) => {
      source?: RefGcTargetInfo;
      downstreams: RefGcTargetInfo[];
    };
  }): RefGcReport {
    const { projectWorkspaceDir, nowMs, logDays, resolveStage, resolveHandoff } = params;
    const scan = params.scan;
    if (scan ? realpathSync(projectWorkspaceDir) !== scan.root : !this.isGitRepository(projectWorkspaceDir)) {
      return { snapshotRefsRemoved: 0, handoffRefsRemoved: 0 };
    }
    const source = realpathSync(projectWorkspaceDir);
    const cutoffMs = Math.max(0, logDays) * DAY_MS;
    const orphanHandoffGraceMs = 3_600_000;
    const isCleared = (info: RefGcTargetInfo | undefined, treatMissingAsCleared: boolean): boolean => {
      if (!info || !info.exists) return treatMissingAsCleared;
      if (info.deleted) return true;
      if (info.activeStage) return false;
      return Boolean(info.closed && info.closedAtMs !== undefined && nowMs - info.closedAtMs > cutoffMs);
    };

    const snapshotsToDelete: string[] = [];
    const stageCache = new Map<string, RefGcTargetInfo>();
    const snapshots = scan?.snapshots ?? (tryGit(source, 'for-each-ref', '--format=%(refname)', 'refs/agent-os/snapshots') ?? '').split('\n');
    for (const line of snapshots) {
      const ref = line.trim();
      if (!ref) continue;
      const match = /^refs\/agent-os\/snapshots\/(.+)-a(\d+)\/[^/]+$/.exec(ref);
      if (!match) continue;
      const stageId = match[1];
      let info = stageCache.get(stageId);
      if (!info) {
        try {
          info = resolveStage(stageId);
        } catch {
          continue;
        }
        stageCache.set(stageId, info);
      }
      if (isCleared(info, false)) {
        snapshotsToDelete.push(ref);
      }
    }

    const handoffsToDelete: string[] = [];
    const handoffs = scan?.handoffs ?? new Map(parseHandoffRefs(
      tryGit(source, 'for-each-ref', HANDOFF_REF_FORMAT, 'refs/agent-os/handoffs') ?? '').map(({ ref, meta }) => [ref, meta]));
    for (const [ref, meta] of handoffs) {
      const match = /^refs\/agent-os\/handoffs\/([^/]+)$/.exec(ref);
      if (!match) continue;
      const requestId = match[1];
      try {
        const firstNl = meta.indexOf('\n');
        // 引用不指向提交时没有提交时间，按「时间未知」处理，不能当成 1970 年的旧引用删掉
        const commitSec = Number((firstNl >= 0 ? meta.slice(0, firstNl) : meta).trim() || NaN);
        const body = firstNl >= 0 ? meta.slice(firstNl + 1) : '';
        if (!body.trim()) continue;
        const srcMatch = /^Source:\s+(\S+)\s+attempt\s+\d+/m.exec(body);
        const resolved = resolveHandoff(requestId, srcMatch?.[1]);
        if (resolved.downstreams.length === 0) {
          // 尚未观察到下游工作项时要求提交时间已超过宽限期，防止删除在途 handoff 引用
          if (!Number.isFinite(commitSec) || nowMs - commitSec * 1000 <= orphanHandoffGraceMs) continue;
        }
        if (isCleared(resolved.source, true) && resolved.downstreams.every(item => isCleared(item, true))) {
          handoffsToDelete.push(ref);
        }
      } catch {
        // isolate per-ref error
      }
    }

    const snapshotRefsRemoved = this.deleteGitRefsBatch(source, snapshotsToDelete, scan?.objects);
    const handoffRefsRemoved = this.deleteGitRefsBatch(source, handoffsToDelete, scan?.objects);
    return { snapshotRefsRemoved, handoffRefsRemoved };
  }

  private resolveDeleteTarget(
    workItem: WorkItem,
    project: ProjectConfig,
    record?: LocalWorkspaceRecord,
  ): { path: string; branch?: string; insideRoot: boolean } {
    const rootExists = existsSync(this.worktreeDir);
    const root = rootExists ? realpathSync(this.worktreeDir) : this.worktreeDir;
    const legacyFlat = join(root, workItem.id);
    const layered = join(root, project.id, workItem.id);
    const rawPath = record?.worktree ?? (existsSync(legacyFlat) ? legacyFlat : layered);
    const targetPath = existsSync(rawPath) ? realpathSync(rawPath) : rawPath;
    // 无论 worktreeDir 是否已创建，均严格校验目标位于托管根目录内
    const insideRoot = this.isInsideManagedRoot(targetPath);

    let branch = record?.branch;
    if (!branch && !record) {
      const legacyBranch = `agent-os/${workItem.id}`;
      const source = existsSync(project.workspaceDir) ? realpathSync(project.workspaceDir) : project.workspaceDir;
      if (tryGit(source, 'rev-parse', '--verify', '--quiet', `refs/heads/${legacyBranch}`)) {
        branch = legacyBranch;
      }
    }
    return { path: targetPath, ...(branch ? { branch } : {}), insideRoot };
  }

  /** 删除预检：Local 模式返回 undefined（永不提供删除主目录）；Worktree 模式同时兼容 Detached HEAD 与旧版具名分支 */
  inspectDeleteWorktree(
    workItem: WorkItem,
    project: ProjectConfig,
    record: LocalWorkspaceRecord | undefined,
    externalProcess: boolean,
  ): WorktreeDeleteInfo | undefined {
    const mode = this.resolveEffectiveMode(workItem, record);
    if (mode === 'local') return undefined;

    const target = this.resolveDeleteTarget(workItem, project, record);
    const exists = existsSync(target.path);
    const source = existsSync(project.workspaceDir) ? realpathSync(project.workspaceDir) : project.workspaceDir;
    const branchExists = Boolean(target.branch && tryGit(source, 'rev-parse', '--verify', '--quiet', `refs/heads/${target.branch}`));
    const removableBranchExists = branchExists && Boolean(target.branch?.startsWith('agent-os/') && !record?.userBranch);

    if (!exists && !removableBranchExists) return undefined;
    if (exists && !target.insideRoot) {
      return {
        path: target.path,
        ...(target.branch ? { branch: target.branch } : {}),
        exists,
        branchExists,
        dirty: false,
        dirtyFiles: 0,
        unmergedCommits: 0,
        hasChanges: true,
        defaultRemove: false,
        reason: 'worktree 不在配置的本机目录内，不支持自动清理',
      };
    }

    let dirtyFiles = 0;
    let unmergedCommits = 0;
    let reason: string | undefined;
    if (exists) {
      try {
        const status = git(target.path, 'status', '--porcelain', '-uall');
        dirtyFiles = status ? status.split('\n').filter(Boolean).length : 0;
      } catch (error) {
        reason = `无法检查 worktree 改动：${(error as Error).message}`;
      }
    }

    // 无论具名分支还是 Detached HEAD，均准确统计相对主仓库 / 会话起点的未合并提交数
    const commitTarget = branchExists && target.branch
      ? `refs/heads/${target.branch}`
      : exists
        ? tryGit(target.path, 'rev-parse', '--verify', '--quiet', 'HEAD^{commit}')
        : undefined;
    if (commitTarget) {
      try {
        const headSha = git(source, 'rev-parse', commitTarget);
        unmergedCommits = this.countUnmergedCommits(source, headSha, record?.base, project.baseRef);
      } catch (error) {
        reason = reason ?? `无法检查分支合并状态：${(error as Error).message}`;
      }
    }

    const dirty = dirtyFiles > 0;
    const hasChanges = dirty || unmergedCommits > 0 || Boolean(reason);
    const defaultRemove = !hasChanges && !externalProcess;
    return {
      path: target.path,
      ...(target.branch ? { branch: target.branch } : {}),
      exists,
      branchExists,
      dirty,
      dirtyFiles,
      unmergedCommits,
      hasChanges,
      defaultRemove,
      ...(reason ? { reason } : {}),
    };
  }

  /** 删除 Worktree 目录与旧版自动 agent-os/* 分支；Local 模式硬禁止任何目录/分支删除 */
  removeWorktree(
    workItem: WorkItem,
    project: ProjectConfig,
    record?: LocalWorkspaceRecord,
  ): { worktreeRemoved: boolean; branchRemoved: boolean } {
    const mode = this.resolveEffectiveMode(workItem, record);
    if (mode === 'local') {
      return { worktreeRemoved: false, branchRemoved: false };
    }

    let worktreeRemoved = false;
    let branchRemoved = false;
    const target = this.resolveDeleteTarget(workItem, project, record);
    const source = existsSync(project.workspaceDir) ? realpathSync(project.workspaceDir) : project.workspaceDir;

    if (existsSync(target.path)) {
      if (!target.insideRoot) throw new Error('worktree 不在配置的本机目录内，拒绝自动清理');
      const targetReal = realpathSync(target.path);
      const repoTop = this.isGitRepository(source) ? tryGit(source, 'rev-parse', '--show-toplevel') : undefined;
      const repoRoot = repoTop && existsSync(repoTop) ? realpathSync(repoTop) : undefined;
      if (targetReal === source || (repoRoot && targetReal === repoRoot)) {
        throw new Error('目标指向项目主仓库目录，拒绝清理');
      }
      try {
        git(source, 'worktree', 'remove', '--force', '--', targetReal);
        worktreeRemoved = true;
      } catch {
        rmSync(targetReal, { recursive: true, force: true });
        tryGit(source, 'worktree', 'prune');
        worktreeRemoved = !existsSync(targetReal);
      }
      this.pruneEmptyProjectDir(targetReal);
    }

    if (target.branch && target.branch.startsWith('agent-os/') && !record?.userBranch) {
      if (tryGit(source, 'rev-parse', '--verify', '--quiet', `refs/heads/${target.branch}`)) {
        git(source, 'branch', '-D', '--', target.branch);
        branchRemoved = true;
      }
    }

    return { worktreeRemoved, branchRemoved };
  }

  /** 解析指定 Git 目录的规范化 git-common-dir（用于把任意 worktree 或孤儿目录准确归属回其项目仓库） */
  private gitCommonDir(dir: string): string | undefined {
    if (!dir || !existsSync(dir)) return undefined;
    const raw = tryGit(dir, 'rev-parse', '--git-common-dir');
    if (!raw) return undefined;
    const full = isAbsolute(raw) ? raw : resolve(dir, raw);
    return existsSync(full) ? realpathSync(full) : full;
  }

  /** 异步计算目录磁盘占用字节数（有限入口上限与异步 I/O，不阻塞事件循环） */
  private async computeDirectorySizeBytes(dirPath: string): Promise<number> {
    if (!dirPath || !existsSync(dirPath)) return 0;
    let total = 0;
    const queue: string[] = [dirPath];
    let visited = 0;
    const MAX_ENTRIES = 100_000;
    while (queue.length > 0 && visited < MAX_ENTRIES) {
      const current = queue.pop()!;
      let entries;
      try {
        entries = await readdir(current, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const entry of entries) {
        visited++;
        if (visited > MAX_ENTRIES) break;
        const full = join(current, entry.name);
        if (entry.isSymbolicLink()) {
          try { total += (await lstat(full)).size; } catch { /* ignore */ }
        } else if (entry.isDirectory()) {
          queue.push(full);
        } else {
          try { total += (await lstat(full)).size; } catch { /* ignore */ }
        }
      }
    }
    return total;
  }

  /** 判定分支名是否属于旧版受管自动分支（`agent-os/<uuid>` 或关联会话的非 userBranch `agent-os/*` 分支） */
  isManagedLegacyBranch(branchName: string, userBranches: ReadonlySet<string>, knownLegacyBranches?: ReadonlySet<string>): boolean {
    if (!branchName.startsWith('agent-os/')) return false;
    if (userBranches.has(branchName)) return false;
    if (knownLegacyBranches?.has(branchName)) return true;
    return /^agent-os\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(branchName);
  }

  private inspectDiskWorktreeChangeStatus(
    worktreePath: string,
    project: ProjectConfig | undefined,
    session?: WorktreeInventorySessionHint,
  ): { changeStatus: WorktreeChangeStatus; branch?: string } {
    const exists = existsSync(worktreePath);
    if (!exists) {
      return { changeStatus: { kind: 'clean', dirtyFiles: 0, unmergedCommits: 0 } };
    }
    const isWtGit = this.isGitRepository(worktreePath);
    if (!isWtGit) {
      // 非 Git 孤儿目录：只要包含任意文件就标为 dirty 以防误删
      let count = 0;
      try { count = readdirSync(worktreePath).length; } catch { count = 1; }
      return {
        changeStatus: count > 0
          ? { kind: 'dirty', dirtyFiles: count, unmergedCommits: 0 }
          : { kind: 'clean', dirtyFiles: 0, unmergedCommits: 0 },
      };
    }
    const branch = tryGit(worktreePath, 'branch', '--show-current') || undefined;
    if (session?.record && project) {
      const computed = this.inspectChangeStatus({
        workItem: session.workItem,
        project,
        record: { ...session.record, worktree: worktreePath, workspaceMode: 'worktree', worktreeState: 'mounted' },
        ...(session.controlDir ? { controlDir: session.controlDir } : {}),
      });
      if (computed) return { changeStatus: computed, branch: branch ?? session.record.branch };
    }
    const status = tryGit(worktreePath, 'status', '--porcelain', '-uall');
    const headSha = tryGit(worktreePath, 'rev-parse', '--verify', '--quiet', 'HEAD^{commit}');
    const source = project?.workspaceDir && existsSync(project.workspaceDir) && this.isGitRepository(project.workspaceDir)
      ? realpathSync(project.workspaceDir)
      : undefined;
    const unmergedCommits = headSha && source
      ? this.countUnmergedCommits(source, headSha, session?.record?.base, project?.baseRef)
      : 0;
    // status 失败（如 ENOBUFS 或锁冲突）保守按 dirty 处理，禁止误判为 clean
    if (status === undefined) {
      return { changeStatus: { kind: 'dirty', dirtyFiles: 1, unmergedCommits }, branch };
    }
    const dirtyFiles = status ? status.split('\n').filter(Boolean).length : 0;
    if (dirtyFiles > 0) return { changeStatus: { kind: 'dirty', dirtyFiles, unmergedCommits }, branch };
    if (unmergedCommits > 0) return { changeStatus: { kind: 'unmerged', dirtyFiles: 0, unmergedCommits }, branch };
    const mainHead = source ? tryGit(source, 'rev-parse', '--verify', '--quiet', 'HEAD^{commit}') : undefined;
    const kind: WorktreeChangeKind = headSha && mainHead && headSha !== mainHead ? 'merged' : 'clean';
    return { changeStatus: { kind, dirtyFiles: 0, unmergedCommits: 0 }, branch };
  }

  /** 解析指定仓库 `git worktree list --porcelain` 中位于托管根目录内的全部 worktree 条目 */
  private listRegisteredManagedWorktrees(repoDir: string): Array<{ path: string; branch?: string; prunable?: boolean }> {
    if (!this.isGitRepository(repoDir)) return [];
    const raw = tryGit(repoDir, 'worktree', 'list', '--porcelain') ?? '';
    if (!raw) return [];
    const mainReal = this.gitRepoRoot(repoDir);
    const entries: Array<{ path: string; branch?: string; prunable?: boolean }> = [];
    let current: { path?: string; branch?: string; prunable?: boolean } = {};
    const flush = () => {
      if (current.path) {
        const normalized = existsSync(current.path) ? realpathSync(current.path) : this.resolveRealPathWithNearestAncestor(current.path);
        if (normalized !== mainReal && this.isInsideManagedRoot(normalized)) {
          entries.push({ path: normalized, ...(current.branch ? { branch: current.branch } : {}), ...(current.prunable ? { prunable: true } : {}) });
        }
      }
      current = {};
    };
    for (const line of raw.split('\n')) {
      if (!line.trim()) { flush(); continue; }
      if (line.startsWith('worktree ')) current.path = line.slice('worktree '.length).trim();
      else if (line.startsWith('branch refs/heads/')) current.branch = line.slice('branch refs/heads/'.length).trim();
      else if (line.startsWith('prunable')) current.prunable = true;
    }
    flush();
    return entries;
  }

  /**
   * 异步盘点四类 Worktree 与历史遗留分支（WT-06）：
   * ① `active`：关联现有数据库会话的分层托管 worktree；
   * ② `legacy_flat`：旧版平铺 `<worktreeDir>/<uuid>` 目录（无论原会话是否存在）；
   * ③ `orphan`：分层目录或 `git worktree list` 中登记、但数据库已无对应会话的孤儿 worktree；
   * ④ `legacy_branch`：主仓库历史 `agent-os/<uuid>` 本地分支（绝不包含用户具名 `userBranch`）。
   */
  async inventoryWorktrees(params: {
    projects: readonly ProjectConfig[];
    sessions: readonly WorktreeInventorySessionHint[];
    projectId?: string;
    includeSizes?: boolean;
  }): Promise<WorktreeInventoryItem[]> {
    const { projects, sessions, projectId, includeSizes = true } = params;
    const projectsById = new Map(projects.map(p => [p.id, p]));
    const projectByCommonDir = new Map<string, ProjectConfig>();
    const repoKeyByProjectId = new Map<string, string>();
    for (const project of projects) {
      let common: string | undefined;
      if (project.workspaceDir && existsSync(project.workspaceDir)) {
        common = this.gitCommonDir(project.workspaceDir);
        if (common && !projectByCommonDir.has(common)) projectByCommonDir.set(common, project);
      }
      repoKeyByProjectId.set(project.id, common ?? project.id);
    }
    const repoKeyOf = (pid?: string, commonDir?: string): string | undefined =>
      commonDir ?? (pid ? repoKeyByProjectId.get(pid) ?? pid : undefined);

    const sessionByWorkItemId = new Map<string, WorktreeInventorySessionHint>();
    const sessionByPath = new Map<string, WorktreeInventorySessionHint>();
    const sessionByBranch = new Map<string, WorktreeInventorySessionHint>();
    const userBranchesByRepo = new Map<string, Set<string>>();
    const legacyBranchesByRepo = new Map<string, Set<string>>();
    for (const entry of sessions) {
      sessionByWorkItemId.set(entry.workItem.id, entry);
      const rKey = repoKeyOf(entry.workItem.projectId) ?? entry.workItem.projectId;
      if (entry.record?.worktree) {
        const norm = existsSync(entry.record.worktree) ? realpathSync(entry.record.worktree) : this.resolveRealPathWithNearestAncestor(entry.record.worktree);
        sessionByPath.set(norm, entry);
      }
      if (entry.record?.userBranch) {
        let set = userBranchesByRepo.get(rKey);
        if (!set) { set = new Set(); userBranchesByRepo.set(rKey, set); }
        set.add(entry.record.userBranch);
      }
      if (entry.record?.branch && entry.record.branch.startsWith('agent-os/') && !entry.record.userBranch) {
        let set = legacyBranchesByRepo.get(rKey);
        if (!set) { set = new Set(); legacyBranchesByRepo.set(rKey, set); }
        set.add(entry.record.branch);
        sessionByBranch.set(`${rKey}:${entry.record.branch}`, entry);
      }
    }

    const items: WorktreeInventoryItem[] = [];
    const seenPaths = new Set<string>();
    const mountedBranchesByRepo = new Map<string, Set<string>>();
    const recordMountedBranch = (rKey: string | undefined, branch: string | undefined) => {
      if (!rKey || !branch) return;
      let set = mountedBranchesByRepo.get(rKey);
      if (!set) { set = new Set(); mountedBranchesByRepo.set(rKey, set); }
      set.add(branch);
    };

    const addDiskEntry = (kind: 'active' | 'legacy_flat' | 'orphan', fullPath: string, hintProject?: ProjectConfig, session?: WorktreeInventorySessionHint, registeredBranch?: string) => {
      const normalized = existsSync(fullPath) ? realpathSync(fullPath) : this.resolveRealPathWithNearestAncestor(fullPath);
      if (seenPaths.has(normalized)) return;
      seenPaths.add(normalized);

      const commonDir = existsSync(normalized) ? this.gitCommonDir(normalized) : undefined;
      const project = hintProject
        ?? (session ? projectsById.get(session.workItem.projectId) : undefined)
        ?? (commonDir ? projectByCommonDir.get(commonDir) : undefined);
      const resolvedProjectId = project?.id ?? session?.workItem.projectId;
      const rKey = repoKeyOf(resolvedProjectId, commonDir);

      const { changeStatus, branch: detectedBranch } = this.inspectDiskWorktreeChangeStatus(normalized, project, session);
      const branch = detectedBranch ?? registeredBranch ?? session?.record?.branch;
      // 即使按 projectId 过滤，仍先记录跨项目共享仓库中正在检出的分支，避免误判该分支可删
      recordMountedBranch(rKey, branch);
      if (projectId && resolvedProjectId !== projectId) return;

      const liveProcess = Boolean(session?.liveProcess);
      const externalProcess = Boolean(session?.externalProcess);
      const pinned = Boolean(session?.workItem.worktreePinned);
      const isDirtyOrUnmerged = changeStatus.kind === 'dirty' || changeStatus.kind === 'unmerged';
      const safeDefault = !isDirtyOrUnmerged && !liveProcess && !externalProcess && !pinned;
      let reason: string | undefined;
      if (liveProcess) reason = '会话正在运行中，不可清理';
      else if (externalProcess) reason = '检测到外部终端占用，不可清理';
      else if (pinned) reason = '已锁定（豁免自动清理）';
      else if (changeStatus.kind === 'dirty') reason = `含 ${changeStatus.dirtyFiles} 个未提交改动`;
      else if (changeStatus.kind === 'unmerged') reason = `含 ${changeStatus.unmergedCommits} 个未合并提交`;
      else if (kind === 'orphan') reason = '数据库已无对应会话';
      else if (kind === 'legacy_flat' && !session) reason = '历史平铺目录（原会话已删除）';

      items.push({
        id: `${kind}:${resolvedProjectId ?? ''}:${normalized}`,
        kind,
        ...(resolvedProjectId ? { projectId: resolvedProjectId } : {}),
        ...(project?.name ? { projectName: project.name } : {}),
        ...(session ? { workItemId: session.workItem.id, title: session.workItem.title } : {}),
        path: normalized,
        ...(branch ? { branch } : {}),
        ...(session?.record?.userBranch ? { userBranch: session.record.userBranch } : {}),
        changeStatus,
        ...(pinned ? { pinned: true } : {}),
        ...(liveProcess ? { liveProcess: true } : {}),
        ...(externalProcess ? { externalProcess: true } : {}),
        safeDefault,
        ...(reason ? { reason } : {}),
      });
    };

    // 1. 扫描托管根目录磁盘结构（区分项目分层目录与历史平铺目录）
    if (existsSync(this.worktreeDir)) {
      const root = realpathSync(this.worktreeDir);
      let topEntries: Dirent[] = [];
      try { topEntries = readdirSync(root, { withFileTypes: true }); } catch { topEntries = []; }
      for (const entry of topEntries) {
        if (!entry.isDirectory()) continue;
        const entryPath = join(root, entry.name);
        const directSession = sessionByPath.get(entryPath) ?? sessionByWorkItemId.get(entry.name);
        const hasDotGit = existsSync(join(entryPath, '.git'));
        const matchedProject = !hasDotGit ? projectsById.get(entry.name) : undefined;

        if (matchedProject) {
          // 项目分层目录 `<worktreeDir>/<projectId>/<workItemId>`
          let children: Dirent[] = [];
          try { children = readdirSync(entryPath, { withFileTypes: true }); } catch { children = []; }
          for (const child of children) {
            if (!child.isDirectory()) continue;
            const childPath = join(entryPath, child.name);
            const session = sessionByPath.get(childPath) ?? sessionByWorkItemId.get(child.name);
            addDiskEntry(session ? 'active' : 'orphan', childPath, matchedProject, session);
          }
        } else if (hasDotGit || directSession) {
          // 历史平铺 worktree `<worktreeDir>/<uuid>`（无论原会话是否存在）
          addDiskEntry('legacy_flat', entryPath, undefined, directSession);
        } else {
          // 既不是当前已配置项目目录，也不含 .git：检查其内部是否有残留孤儿 worktree 子目录，否则整体视为孤儿目录
          let subEntries: Dirent[] = [];
          try { subEntries = readdirSync(entryPath, { withFileTypes: true }); } catch { subEntries = []; }
          const subDirs = subEntries.filter(sub => sub.isDirectory() && existsSync(join(entryPath, sub.name, '.git')));
          if (subDirs.length > 0) {
            for (const sub of subDirs) {
              const subPath = join(entryPath, sub.name);
              const session = sessionByPath.get(subPath) ?? sessionByWorkItemId.get(sub.name);
              addDiskEntry(session ? 'active' : 'orphan', subPath, undefined, session);
            }
          } else {
            addDiskEntry('orphan', entryPath, undefined, undefined);
          }
        }
      }
    }

    // 2. 补充扫描各项目仓库 `git worktree list --porcelain` 中登记但在磁盘未发现或遗漏的托管项
    const targetProjects = projectId ? projects.filter(p => p.id === projectId) : projects;
    const seenRepos = new Set<string>();
    for (const project of targetProjects) {
      if (!project.workspaceDir || !existsSync(project.workspaceDir) || !this.isGitRepository(project.workspaceDir)) continue;
      const repoReal = realpathSync(project.workspaceDir);
      const rKey = repoKeyOf(project.id) ?? repoReal;
      if (seenRepos.has(rKey)) continue;
      seenRepos.add(rKey);

      for (const wt of this.listRegisteredManagedWorktrees(repoReal)) {
        if (seenPaths.has(wt.path)) continue;
        const session = sessionByPath.get(wt.path);
        const rel = existsSync(this.worktreeDir) ? relative(realpathSync(this.worktreeDir), wt.path) : '';
        const depth = rel ? rel.split(/[\\/]/).filter(Boolean).length : 2;
        const kind: 'active' | 'legacy_flat' | 'orphan' = depth === 1 ? 'legacy_flat' : session ? 'active' : 'orphan';
        addDiskEntry(kind, wt.path, project, session, wt.branch);
      }

      // 3. 扫描主仓库历史 `agent-os/<uuid>` 本地分支（按规范 gitCommonDir 汇总 userBranch / knownLegacy / mountedBranches）
      const userBranches = userBranchesByRepo.get(rKey) ?? new Set<string>();
      const knownLegacy = legacyBranchesByRepo.get(rKey);
      const currentMainBranch = tryGit(repoReal, 'branch', '--show-current') || undefined;
      const mainHeadSha = tryGit(repoReal, 'rev-parse', '--verify', '--quiet', 'HEAD^{commit}');
      const mountedBranches = mountedBranchesByRepo.get(rKey) ?? new Set<string>();
      const rawRefs = tryGit(repoReal, 'for-each-ref', '--format=%(refname:short)\t%(objectname)', 'refs/heads/agent-os') ?? '';
      for (const line of rawRefs.split('\n')) {
        if (!line.trim()) continue;
        const [branchName, commitSha] = line.split('\t');
        if (!branchName || !commitSha) continue;
        if (branchName === currentMainBranch) continue;
        if (!this.isManagedLegacyBranch(branchName, userBranches, knownLegacy)) continue;

        const linkedWorkItemId = branchName.slice('agent-os/'.length);
        const session = sessionByBranch.get(`${rKey}:${branchName}`) ?? sessionByWorkItemId.get(linkedWorkItemId);
        const unmergedCommits = this.countUnmergedCommits(repoReal, commitSha, session?.record?.base, project.baseRef);
        const changeStatus: WorktreeChangeStatus = unmergedCommits > 0
          ? { kind: 'unmerged', dirtyFiles: 0, unmergedCommits }
          : (mainHeadSha && commitSha === mainHeadSha)
            ? { kind: 'clean', dirtyFiles: 0, unmergedCommits: 0 }
            : { kind: 'merged', dirtyFiles: 0, unmergedCommits: 0 };

        const checkedOutInWorktree = mountedBranches.has(branchName);
        const liveProcess = Boolean(session?.liveProcess);
        const externalProcess = Boolean(session?.externalProcess);
        const pinned = Boolean(session?.workItem.worktreePinned);
        const safeDefault = changeStatus.kind !== 'unmerged' && !liveProcess && !externalProcess && !pinned && !checkedOutInWorktree;
        let reason: string | undefined;
        if (liveProcess) reason = '关联会话正在运行中';
        else if (externalProcess) reason = '关联会话被外部终端占用';
        else if (checkedOutInWorktree) reason = '分支正被某个 worktree 检出，请先清理对应目录';
        else if (unmergedCommits > 0) reason = `有 ${unmergedCommits} 个未合并提交`;

        items.push({
          id: `legacy_branch:${project.id}:${branchName}`,
          kind: 'legacy_branch',
          projectId: project.id,
          projectName: project.name,
          ...(session ? { workItemId: session.workItem.id, title: session.workItem.title } : {}),
          branch: branchName,
          changeStatus,
          ...(pinned ? { pinned: true } : {}),
          ...(liveProcess ? { liveProcess: true } : {}),
          ...(externalProcess ? { externalProcess: true } : {}),
          safeDefault,
          ...(reason ? { reason } : {}),
        });
      }
    }

    // 4. 异步限并发计算各磁盘目录体积（不阻塞事件循环，不拖慢主轮询）
    if (includeSizes) {
      const diskItems = items.filter(item => item.path && existsSync(item.path));
      const CONCURRENCY = 4;
      for (let i = 0; i < diskItems.length; i += CONCURRENCY) {
        const batch = diskItems.slice(i, i + CONCURRENCY);
        await Promise.all(batch.map(async item => {
          item.sizeBytes = await this.computeDirectorySizeBytes(item.path!);
        }));
      }
    }

    const kindRank: Record<WorktreeInventoryKind, number> = {
      legacy_flat: 0,
      orphan: 1,
      legacy_branch: 2,
      active: 3,
    };
    items.sort((a, b) =>
      (a.projectId ?? '').localeCompare(b.projectId ?? '')
      || kindRank[a.kind] - kindRank[b.kind]
      || (a.path ?? a.branch ?? '').localeCompare(b.path ?? b.branch ?? ''),
    );
    return items;
  }

  /**
   * 批量安全清理勾选的存量 Worktree、孤儿目录与遗留 `agent-os/*` 分支（WT-06）：
   * - 服务端严格二次校验每条目标：路径层级限于托管根目录下的具体 worktree（深度 1 或 2，非项目容器、非子目录、非符号链接、不与任何活跃 worktree 存在祖先/子孙包含关系）；
   * - 会话关联目标通过 `runExclusive` 加独占锁并在锁内复检进程与改动状态；
   * - 分支必须为受管遗留分支且非 userBranch、未合并提交须显式 `forceDirty: true`；
   * - 清理结束后对涉及的每个项目仓库自动执行 `git worktree prune`。
   */
  async cleanupWorktrees(params: {
    targets: readonly WorktreeCleanupTarget[];
    forceDirty?: boolean;
    projects: readonly ProjectConfig[];
    sessions: readonly WorktreeInventorySessionHint[];
    runExclusive?: <T>(
      workItemId: string,
      stageId: string | undefined,
      stopActive: boolean,
      reason: string,
      work: () => Promise<T> | T,
    ) => Promise<T>;
    refreshSession?: (workItemId: string) => WorktreeInventorySessionHint | undefined;
    onSessionDirectoryRemoved?: (info: {
      workItemId: string;
      project: ProjectConfig;
      record: LocalWorkspaceRecord | undefined;
      removedPath: string;
      branchRemoved: boolean;
      headSha?: string;
      hadDirtyOrUnmerged: boolean;
      forceDirty: boolean;
    }) => Promise<void> | void;
    runCleanupHook?: (project: ProjectConfig, worktreePath: string, workItemId: string) => Promise<void>;
  }): Promise<WorktreeCleanupResult> {
    const {
      targets,
      forceDirty = false,
      projects,
      sessions,
      runExclusive,
      refreshSession,
      onSessionDirectoryRemoved,
      runCleanupHook,
    } = params;
    const projectsById = new Map(projects.map(p => [p.id, p]));
    const projectByCommonDir = new Map<string, ProjectConfig>();
    const repoKeyByProjectId = new Map<string, string>();
    const protectedProjectRoots: string[] = [];
    for (const project of projects) {
      let common: string | undefined;
      if (project.workspaceDir && existsSync(project.workspaceDir)) {
        const wsReal = realpathSync(project.workspaceDir);
        protectedProjectRoots.push(wsReal);
        if (this.isGitRepository(wsReal)) {
          const top = tryGit(wsReal, 'rev-parse', '--show-toplevel');
          if (top) protectedProjectRoots.push(existsSync(top) ? realpathSync(top) : resolve(top));
          common = this.gitCommonDir(wsReal);
          if (common && !projectByCommonDir.has(common)) projectByCommonDir.set(common, project);
        }
      }
      repoKeyByProjectId.set(project.id, common ?? project.id);
    }
    const repoKeyOf = (pid?: string, commonDir?: string): string | undefined =>
      commonDir ?? (pid ? repoKeyByProjectId.get(pid) ?? pid : undefined);

    const sessionByWorkItemId = new Map<string, WorktreeInventorySessionHint>();
    const sessionByPath = new Map<string, WorktreeInventorySessionHint>();
    const sessionByBranch = new Map<string, WorktreeInventorySessionHint>();
    const userBranchesByRepo = new Map<string, Set<string>>();
    const legacyBranchesByRepo = new Map<string, Set<string>>();
    for (const entry of sessions) {
      sessionByWorkItemId.set(entry.workItem.id, entry);
      const rKey = repoKeyOf(entry.workItem.projectId) ?? entry.workItem.projectId;
      if (entry.record?.worktree) {
        const norm = existsSync(entry.record.worktree) ? realpathSync(entry.record.worktree) : this.resolveRealPathWithNearestAncestor(entry.record.worktree);
        sessionByPath.set(norm, entry);
      }
      if (entry.record?.userBranch) {
        let set = userBranchesByRepo.get(rKey);
        if (!set) { set = new Set(); userBranchesByRepo.set(rKey, set); }
        set.add(entry.record.userBranch);
      }
      if (entry.record?.branch && entry.record.branch.startsWith('agent-os/') && !entry.record.userBranch) {
        let set = legacyBranchesByRepo.get(rKey);
        if (!set) { set = new Set(); legacyBranchesByRepo.set(rKey, set); }
        set.add(entry.record.branch);
        sessionByBranch.set(`${rKey}:${entry.record.branch}`, entry);
      }
    }

    // 先处理目录清理，再处理遗留分支清理，确保同批次选中的「旧平铺目录 + 对应分支」可以一并清干净
    const orderedTargets = [...targets].sort((a, b) => (a.kind === 'legacy_branch' ? 1 : 0) - (b.kind === 'legacy_branch' ? 1 : 0));
    const cleaned: WorktreeCleanupCleanedItem[] = [];
    const skipped: WorktreeCleanupSkippedItem[] = [];
    const reposToPrune = new Set<string>();
    let totalFreedBytes = 0;

    const withSessionLock = async (
      session: WorktreeInventorySessionHint | undefined,
      target: WorktreeCleanupTarget,
      work: (liveSession: WorktreeInventorySessionHint | undefined) => Promise<void>,
    ): Promise<void> => {
      if (!session || !runExclusive) {
        await work(session);
        return;
      }
      try {
        await runExclusive(session.workItem.id, session.stageId, false, '清理工作区', async () => {
          const fresh = refreshSession ? (refreshSession(session.workItem.id) ?? session) : session;
          await work(fresh);
        });
      } catch (error) {
        skipped.push({ ...target, reason: (error as Error).message || '正在处理该会话，请稍后重试' });
      }
    };

    for (const target of orderedTargets) {
      if (target.kind === 'legacy_branch') {
        const branch = target.branch?.trim();
        const project = target.projectId ? projectsById.get(target.projectId) : undefined;
        if (!branch || !project?.workspaceDir || !existsSync(project.workspaceDir) || !this.isGitRepository(project.workspaceDir)) {
          skipped.push({ ...target, reason: '缺少有效的项目仓库或分支名称' });
          continue;
        }
        const source = realpathSync(project.workspaceDir);
        const rKey = repoKeyOf(project.id) ?? project.id;
        const userBranches = userBranchesByRepo.get(rKey) ?? new Set<string>();
        const knownLegacy = legacyBranchesByRepo.get(rKey);
        if (!this.isManagedLegacyBranch(branch, userBranches, knownLegacy)) {
          skipped.push({ ...target, reason: '非受管历史分支或属于用户具名分支，已拒绝删除' });
          continue;
        }
        const currentMainBranch = tryGit(source, 'branch', '--show-current') || undefined;
        if (currentMainBranch === branch) {
          skipped.push({ ...target, reason: '主仓库当前正检出该分支，已拒绝删除' });
          continue;
        }
        const linkedWorkItemId = target.workItemId ?? branch.slice('agent-os/'.length);
        const initialSession = sessionByBranch.get(`${rKey}:${branch}`) ?? sessionByWorkItemId.get(linkedWorkItemId);

        await withSessionLock(initialSession, target, async liveSession => {
          if (liveSession?.liveProcess) {
            skipped.push({ ...target, reason: '关联会话正在运行中，已拒绝删除' });
            return;
          }
          if (liveSession?.externalProcess) {
            skipped.push({ ...target, reason: '关联会话正被外部终端占用，已拒绝删除' });
            return;
          }
          const commitSha = tryGit(source, 'rev-parse', '--verify', '--quiet', `refs/heads/${branch}^{commit}`);
          if (!commitSha) {
            skipped.push({ ...target, reason: '分支已不存在' });
            return;
          }
          const stillCheckedOut = this.listRegisteredManagedWorktrees(source).some(wt => wt.branch === branch && existsSync(wt.path));
          if (stillCheckedOut) {
            skipped.push({ ...target, reason: '分支正被现存 worktree 目录检出，请先清理该目录' });
            return;
          }
          const unmergedCommits = this.countUnmergedCommits(source, commitSha, liveSession?.record?.base, project.baseRef);
          if (unmergedCommits > 0 && !forceDirty) {
            skipped.push({ ...target, reason: `分支包含 ${unmergedCommits} 个未合并提交，需显式确认强制清理` });
            return;
          }
          try {
            git(source, 'branch', '-D', '--', branch);
            reposToPrune.add(source);
            cleaned.push({ kind: 'legacy_branch', projectId: project.id, branch, ...(liveSession ? { workItemId: liveSession.workItem.id } : {}), freedBytes: 0 });
          } catch (error) {
            skipped.push({ ...target, reason: `删除分支失败：${(error as Error).message}` });
          }
        });
        continue;
      }

      // 磁盘 Worktree 目录清理（active / legacy_flat / orphan）
      const rawPath = target.path?.trim();
      if (!rawPath) {
        skipped.push({ ...target, reason: '缺少目标目录路径' });
        continue;
      }
      // 拒绝符号链接叶节点，防止通过 symlink 绕过目录边界
      let isSymlink = false;
      try { isSymlink = lstatSync(rawPath).isSymbolicLink(); } catch { isSymlink = false; }
      if (isSymlink) {
        skipped.push({ ...target, reason: '目标路径为符号链接，已拒绝清理' });
        continue;
      }
      if (!this.isInsideManagedRoot(rawPath)) {
        skipped.push({ ...target, reason: '路径不在配置的托管 worktree 根目录内，已拒绝清理' });
        continue;
      }
      const normalized = existsSync(rawPath) ? realpathSync(rawPath) : this.resolveRealPathWithNearestAncestor(rawPath);
      const rootReal = this.resolveRealPathWithNearestAncestor(this.worktreeDir);
      if (normalized === rootReal) {
        skipped.push({ ...target, reason: '拒绝清理托管根目录本身' });
        continue;
      }
      const relFromRoot = relative(rootReal, normalized);
      const segments = relFromRoot ? relFromRoot.split(/[\\/]/).filter(Boolean) : [];
      if (segments.length < 1 || segments.length > 2) {
        skipped.push({ ...target, reason: '目标路径层级不是有效的托管 worktree 目录，已拒绝清理' });
        continue;
      }
      if (segments.length === 1) {
        if (projectsById.has(segments[0])) {
          skipped.push({ ...target, reason: '拒绝清理项目分层根目录，请逐项选择具体 worktree 目录' });
          continue;
        }
        if (existsSync(normalized) && !existsSync(join(normalized, '.git'))) {
          let hasNestedWorktree = false;
          try {
            hasNestedWorktree = readdirSync(normalized, { withFileTypes: true })
              .some(sub => sub.isDirectory() && existsSync(join(normalized, sub.name, '.git')));
          } catch {
            hasNestedWorktree = true;
          }
          if (hasNestedWorktree) {
            skipped.push({ ...target, reason: '目标目录包含子 worktree，请逐项选择具体子目录清理' });
            continue;
          }
        }
      }
      // 防止误删任何项目的主仓库目录或与其重叠的目录
      if (protectedProjectRoots.some(root => this.pathsOverlap(root, normalized))) {
        skipped.push({ ...target, reason: '目标指向或包含项目主仓库目录，已拒绝清理' });
        continue;
      }
      // 若目标是 Git 仓库内路径，必须精确等于 Git worktree 根目录（防止删除运行中 worktree 的子目录如 src/）
      const existsInitial = existsSync(normalized);
      if (existsInitial && this.isGitRepository(normalized)) {
        const top = tryGit(normalized, 'rev-parse', '--show-toplevel');
        const topReal = top && existsSync(top) ? realpathSync(top) : undefined;
        if (!topReal || topReal !== normalized) {
          skipped.push({ ...target, reason: '目标路径是 Git worktree 的子目录而非根目录，已拒绝清理' });
          continue;
        }
      }
      // 禁止删除任何已知会话工作区的祖先或子目录
      let overlapsOtherSession = false;
      for (const knownPath of sessionByPath.keys()) {
        if (knownPath === normalized) continue;
        if (this.pathsOverlap(knownPath, normalized)) {
          overlapsOtherSession = true;
          break;
        }
      }
      if (overlapsOtherSession) {
        skipped.push({ ...target, reason: '目标路径与受管会话 worktree 存在目录包含关系，已拒绝清理' });
        continue;
      }

      // 严格按目录路径绑定会话，禁止用无关的 target.workItemId 覆盖其他会话或 Local 会话记录
      const pathSession = sessionByPath.get(normalized);
      const basenameCandidate = !pathSession ? sessionByWorkItemId.get(basename(normalized)) : undefined;
      const basenameMatchesPath = Boolean(
        basenameCandidate
        && this.resolveEffectiveMode(basenameCandidate.workItem, basenameCandidate.record) === 'worktree'
        && (
          !basenameCandidate.record?.worktree
          || this.resolveRealPathWithNearestAncestor(basenameCandidate.record.worktree) === normalized
        ),
      );
      const initialSession = pathSession ?? (basenameMatchesPath ? basenameCandidate : undefined);
      if (target.workItemId) {
        if (initialSession && initialSession.workItem.id !== target.workItemId) {
          skipped.push({ ...target, reason: '指定的会话标识与目标 worktree 目录不匹配，已拒绝清理' });
          continue;
        }
        if (!initialSession) {
          const hinted = sessionByWorkItemId.get(target.workItemId);
          if (hinted) {
            const hintedMode = this.resolveEffectiveMode(hinted.workItem, hinted.record);
            const hintedPath = hinted.record?.worktree ? this.resolveRealPathWithNearestAncestor(hinted.record.worktree) : undefined;
            if (hintedMode !== 'worktree' || (hintedPath && hintedPath !== normalized)) {
              skipped.push({ ...target, reason: '指定的会话标识与目标 worktree 目录不匹配，已拒绝清理' });
              continue;
            }
          }
        }
      }

      const commonDir = existsInitial ? this.gitCommonDir(normalized) : undefined;
      const project = (initialSession ? projectsById.get(initialSession.workItem.projectId) : undefined)
        ?? (commonDir ? projectByCommonDir.get(commonDir) : undefined)
        ?? (target.projectId ? projectsById.get(target.projectId) : undefined);

      await withSessionLock(initialSession, target, async liveSession => {
        if (liveSession?.liveProcess) {
          skipped.push({ ...target, reason: '关联会话正在运行中，已拒绝清理' });
          return;
        }
        if (liveSession?.externalProcess) {
          skipped.push({ ...target, reason: '检测到外部终端正在使用该目录，已拒绝清理' });
          return;
        }

        const exists = existsSync(normalized);
        const { changeStatus, branch: detectedBranch } = this.inspectDiskWorktreeChangeStatus(normalized, project, liveSession);
        const isDirtyOrUnmerged = changeStatus.kind === 'dirty' || changeStatus.kind === 'unmerged';
        if (isDirtyOrUnmerged && !forceDirty) {
          const detail = changeStatus.kind === 'dirty'
            ? `含 ${changeStatus.dirtyFiles} 个未提交改动`
            : `含 ${changeStatus.unmergedCommits} 个未合并提交`;
          skipped.push({ ...target, reason: `目录${detail}，需显式确认强制清理` });
          return;
        }

        const headSha = exists && this.isGitRepository(normalized)
          ? tryGit(normalized, 'rev-parse', '--verify', '--quiet', 'HEAD^{commit}')
          : undefined;
        const sizeBytes = exists ? await this.computeDirectorySizeBytes(normalized) : 0;
        if (exists && project && liveSession && runCleanupHook) {
          try { await runCleanupHook(project, normalized, liveSession.workItem.id); } catch { /* best-effort */ }
        }

        const source = project?.workspaceDir && existsSync(project.workspaceDir) && this.isGitRepository(project.workspaceDir)
          ? realpathSync(project.workspaceDir)
          : undefined;
        if (exists) {
          if (source) {
            try {
              git(source, 'worktree', 'remove', '--force', '--', normalized);
            } catch {
              rmSync(normalized, { recursive: true, force: true });
            }
            reposToPrune.add(source);
          } else {
            rmSync(normalized, { recursive: true, force: true });
          }
          this.pruneEmptyProjectDir(normalized);
        } else if (source) {
          reposToPrune.add(source);
        }

        // 若该目录检出了旧版自动分支（非 userBranch），确认无未合并提交（或已显式 forceDirty）后再安全删除
        let branchRemoved = false;
        const candidateBranch = detectedBranch ?? liveSession?.record?.branch;
        if (source && candidateBranch && project) {
          const rKey = repoKeyOf(project.id, commonDir) ?? project.id;
          const userBranches = userBranchesByRepo.get(rKey) ?? new Set<string>();
          const knownLegacy = legacyBranchesByRepo.get(rKey);
          const branchCommit = this.isManagedLegacyBranch(candidateBranch, userBranches, knownLegacy)
            ? tryGit(source, 'rev-parse', '--verify', '--quiet', `refs/heads/${candidateBranch}^{commit}`)
            : undefined;
          if (branchCommit) {
            const branchUnmerged = this.countUnmergedCommits(source, branchCommit, liveSession?.record?.base, project.baseRef);
            if (branchUnmerged === 0 || forceDirty) {
              try {
                git(source, 'branch', '-D', '--', candidateBranch);
                branchRemoved = true;
              } catch { /* ignore if checked out elsewhere */ }
            }
          }
        }

        // 若用户显式 forceDirty 清除了带脏改动/未合并提交的工作区，同时清除关联过期 archiveRef 以免后续显示误导性残留快照
        if (liveSession && source && forceDirty && isDirtyOrUnmerged) {
          try {
            this.deleteGitRef(source, liveSession.record?.archiveRef ?? this.archiveRefName(liveSession.workItem.id));
          } catch { /* ignore */ }
        }

        if (liveSession && project && onSessionDirectoryRemoved) {
          await onSessionDirectoryRemoved({
            workItemId: liveSession.workItem.id,
            project,
            record: liveSession.record,
            removedPath: normalized,
            branchRemoved,
            ...(headSha ? { headSha } : {}),
            hadDirtyOrUnmerged: isDirtyOrUnmerged,
            forceDirty,
          });
        }

        totalFreedBytes += sizeBytes;
        cleaned.push({
          kind: target.kind,
          ...(project?.id ? { projectId: project.id } : target.projectId ? { projectId: target.projectId } : {}),
          path: normalized,
          ...(branchRemoved && candidateBranch ? { branch: candidateBranch } : {}),
          ...(liveSession ? { workItemId: liveSession.workItem.id } : {}),
          freedBytes: sizeBytes,
        });
      });
    }

    for (const repo of reposToPrune) {
      tryGit(repo, 'worktree', 'prune');
    }

    return { cleaned, skipped, freedBytes: totalFreedBytes };
  }
}
