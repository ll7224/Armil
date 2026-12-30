/**
 * 驾驶舱自主协作 2.0+：四大绝对安全红线判定引擎（CD2-04 / CD2-05）。
 *
 * 本地静态检查（只解析请求、路径及待运行的临时脚本，不执行命令），覆盖：
 * - 红线 1 (`destructive_fs`)：破坏本地文件与代码历史（删文件/目录、git reset --hard / clean / checkout -- 等）；
 * - 红线 2 (`privilege_or_scope_breach`)：权限与目录越权（readonly 写越权、工作区外路径、提权、系统/工具配置目录、核心受保护目录）；
 * - 红线 4 (`sensitive_credentials`)：敏感凭据与隐私风险（.env / *.env / 私钥 / *.p8 / 凭据文件 / 钥匙串 / 敏感环境变量 / 外传本地文件）；
 * - 红线 6 (`write_delegation`)：自主可写委派启动前确认标签定义（门禁逻辑在 delegation-permissions）。
 */
import { existsSync, lstatSync, readdirSync, realpathSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, basename, isAbsolute, join, relative, resolve } from 'node:path';
import { ShellValues } from './delegation-shell-values.js';
import { extractCallArgs, scriptEntrypoints, verificationActions, VerificationSources } from './delegation-scripts.js';
import type { DelegationMode } from './delegation.js';
import type { UnifiedCockpitPermissionMode } from './permission.js';

export const SAFETY_REDLINE_CODES = [
  'destructive_fs',
  'privilege_or_scope_breach',
  'sensitive_credentials',
  'write_delegation',
] as const;
export type SafetyRedlineCode = (typeof SAFETY_REDLINE_CODES)[number];

export interface SafetyRedlineHit {
  code: SafetyRedlineCode;
  label: string;
  reason: string;
  matchedTarget?: string;
}

export interface ChildSafetyEvalInput {
  tool: string;
  toolKind?: string;
  input: Record<string, unknown>;
  method?: string;
}

export interface ChildSafetyEvalContext {
  engine: string;
  mode: DelegationMode;
  worktree: string;
  homeDir?: string;
  /** 已批准方案限定的可写文件；只约束写入，不阻碍阅读依赖。 */
  writeFiles?: readonly string[];
  /** 由宿主按委派 ID 确定，不能从命令声明或工具入参取得。 */
  verificationDir?: string;
  cwd?: string;
  /** 由宿主根据当前主档位、显式收紧和接管状态统一判定。只读职责和方案写入范围独立生效。 */
  permissionMode?: UnifiedCockpitPermissionMode;
  /** 兼容旧版独立判定调用；生产路径只传 permissionMode。 */
  allowReadonlyOutsideWorktree?: boolean;
  allowVerificationScratch?: boolean;
  bypassNonHighRisk?: boolean;
  /** 核心受保护目录（如 dataDir），即使位于工作区内也禁止子任务访问。 */
  protectedDirs?: readonly string[];
  /** 允许当前子任务只读访问的显式目录（如当前及父工作项的附件目录），不豁免写入、删除或敏感凭据。 */
  allowedReadonlyDirs?: readonly string[];
}

const CASE_INSENSITIVE_FS = process.platform === 'darwin' || process.platform === 'win32';
const MAX_UNWRAP_DEPTH = 6;
const MAX_UNWRAP_STEPS = 12;
const MAX_INSPECT_BUDGET = 200;
const MAX_SCRIPT_FILE_CHECKS = 512;

const DELETE_TOOLS = new Set([
  'delete_file',
  'deletefile',
  'remove_file',
  'removefile',
  'unlink',
  'rm',
]);

const WRITE_TOOLS = new Set([
  'write',
  'edit',
  'multiedit',
  'notebookedit',
  'write_file',
  'write_to_file',
  'edit_file',
  'replace_file_content',
  'multi_replace_file_content',
  'apply_patch',
  'patch',
  'filechange',
  'file_change',
  'create_file',
  'mkdir',
  'create_directory',
  'str_replace_editor',
  'save_file',
]);

const READONLY_FILE_TOOLS = new Set([
  'read',
  'read_file',
  'view_file',
  'list_dir',
  'ls',
]);

const SEARCH_FILE_TOOLS = new Set([
  'grep',
  'glob',
  'grep_search',
  'find_by_name',
  'search_files',
  'ripgrep',
  'find_files',
]);

const NON_FILE_URL_RE = /^(?:https?|wss?|redis|rediss|postgres(?:ql)?|mysql|mariadb|mongodb(?:\+srv)?|amqp|amqps|grpc|ftp|ftps|ssh|git|mailto|data):\/\//i;
const SAFE_READONLY_SYS_TOOL_RE = /^(?:\/usr\/bin|\/bin|\/usr\/local\/(?:bin|opt|Cellar|sbin|lib|share)|\/opt\/homebrew\/(?:bin|opt|Cellar|sbin|lib|share)|\/Applications\/Xcode\.app)(?:\/|$)/;
const DANGEROUS_ENV_VAR_RE = /^(?:PATH|LD_PRELOAD|LD_LIBRARY_PATH|DYLD_[A-Za-z0-9_]+|BASH_ENV|ENV|IFS)=/;

const SAFE_BYPASS_READONLY_OUTSIDE_BINS = new Set([
  'ls', 'cat', 'head', 'tail', 'wc', 'stat', 'file', 'realpath', 'readlink',
  'grep', 'egrep', 'fgrep', 'rg', 'ag', 'ack', 'fd', 'find',
  'sed', 'awk', 'gawk', 'mawk', 'nawk', 'diff', 'cmp', 'comm',
  'jq', 'yq', 'tree', 'du', 'sort', 'uniq', 'cut', 'tr', 'paste', 'join',
  'nl', 'fold', 'column', 'strings', 'xxd', 'hexdump', 'od',
  'shasum', 'sha256sum', 'md5', 'md5sum', 'git', 'pwd', 'test', '[', '[[',
  'basename', 'dirname', 'which', 'type',
]);

const DANGEROUS_PIPE_SINK_BINS = new Set([
  'sh', 'bash', 'zsh', 'dash', 'ksh', 'fish', 'eval', 'xargs',
  'curl', 'wget', 'nc', 'ncat', 'socat', 'ssh', 'scp', 'rsync', 'ftp', 'sftp',
]);

const TEST_RUNNER_BINS = new Set([
  'vitest', 'jest', 'mocha', 'pytest', 'playwright', 'node', 'tsx', 'ts-node',
  'bun', 'deno', 'go', 'cargo', 'pnpm', 'npm', 'npx', 'yarn', 'uv', 'poetry', 'pipenv',
]);

const ALWAYS_READONLY_GIT_SUBS = new Set([
  'status', 'diff', 'log', 'show', 'grep', 'ls-files', 'rev-parse', 'describe',
  'shortlog', 'blame', 'cat-file', 'ls-tree', 'for-each-ref', 'name-rev',
  'merge-base', 'check-ignore', 'reflog', 'rev-list', 'diff-tree', 'diff-index',
  'diff-files', 'symbolic-ref', 'var', 'version', 'help', 'count-objects',
  'fsck', 'verify-commit', 'verify-tag',
]);

const SHELL_TOOLS = new Set([
  'bash',
  'sh',
  'zsh',
  'shell',
  'run_shell',
  'execute',
  'run_command',
  'exec_command',
  'run_terminal_command',
  'commandexecution',
  'command_execution',
  'terminal',
  'execute_command',
]);

const SHELL_INTERPRETERS = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh', 'fish']);
const SCRIPT_HEREDOC_INTERPRETERS = new Set(['node', 'tsx', 'ts-node', 'python', 'python3', 'bun', 'deno']);
const NON_ALLOWLISTED_SCRIPT_INTERPRETERS = new Set(['perl', 'ruby', 'php']);
const SCRIPT_DELETE_INTERPRETERS = new Set(['node', 'tsx', 'ts-node', 'python', 'python3', 'bun', 'deno', 'ruby', 'perl']);
const PERL_ALARM_SHIFT_EXEC_RE = /^\s*alarm\s*\(?\s*shift(?:\s+@ARGV)?\s*\)?\s*;\s*exec\s*\(?\s*@ARGV\s*\)?\s*;?\s*$/;
const PERL_ALARM_LITERAL_EXEC_RE = /^\s*alarm\s*\(?\s*\d+(?:\.\d+)?\s*\)?\s*;\s*exec\s*\(?\s*@ARGV\s*\)?\s*;?\s*$/;
const SCRATCH_OUTPUT_FLAGS = new Set([
  '-o', '--output', '--outputfile', '--output-file', '--basetemp', '--cache-dir',
  '--target-dir', '--out-dir', '--outdir', '--tsbuildinfofile', '--junitxml', '--log-file',
]);

function isAllowlistedScriptInterpreter(bin: string): boolean {
  return SCRIPT_HEREDOC_INTERPRETERS.has(bin) || /^python(?:3(?:\.\d+)?)?$/.test(bin);
}
const NON_ALLOWLISTED_DELETE_RE = /\b(?:unlink\s+['"$@]|File\.(?:delete|unlink)\b|FileUtils\.rm)/;
const DESTRUCTIVE_BINS = new Set(['rm', 'rmdir', 'unlink', 'shred', 'trash', 'truncate']);
const KNOWN_OS_ROOT_SEGMENTS = new Set([
  'home', 'var', 'tmp', 'private', 'etc', 'system', 'library', 'usr', 'opt',
  'bin', 'sbin', 'root', 'proc', 'dev', 'volumes', 'applications', 'mnt',
  'srv', 'run', 'boot', 'sys', 'nix', 'cores',
]);
const SAFE_DEV_STREAMS = new Set([
  '/dev/null', '/dev/stdout', '/dev/stderr',
  '/private/dev/null', '/private/dev/stdout', '/private/dev/stderr',
]);

const SENSITIVE_CONFIG_PREFIXES = [
  '.ssh',
  '.gnupg',
  '.claude',
  '.codex',
  '.gemini',
  '.aws',
  '.kube',
  '.docker',
  '.config',
  'Library',
];

const SYSTEM_SENSITIVE_ROOTS = [
  '/etc',
  '/System',
  '/Library',
  '/private/etc',
  '/root',
  '/proc',
  '/dev',
];

const ENV_TEMPLATE_ALLOWLIST = /^\.env\.(example|sample|template|schema|dist)$/i;
const JS_ENV_EXPR_ALLOWLIST = /^(?:process|import\.meta|globalThis\.process|window\.process)\.env(?:\.[A-Za-z0-9_]+)?$/;
const SCRIPT_DELETE_RE = /\b(?:rmSync|unlinkSync|rmdirSync|shutil\.rmtree|os\.remove|os\.unlink|pathlib[\w.]*\.unlink)\b|\b(?:fs\.(?:promises\.)?(?:rm|unlink)|unlink)\s*\(/;
const SCRIPT_WRITE_RE = /\b(?:writeFileSync|appendFileSync|createWriteStream|openSync|write_text|write_bytes)\b|\bfs\.(?:promises\.)?(?:writeFile|appendFile|copyFile|rename|mkdir)\s*\(|\bopen\s*\([^)]*,\s*['"][^'"]*[wax+][^'"]*['"]/;
const SCRIPT_SUBPROCESS_RE = /\b(?:execSync|execFileSync|spawnSync|execFile|child_process|subprocess|os\.system|os\.popen|popen)\b|\b(?:exec|spawn)\s*\(/;

const SAFE_READONLY_OUTSIDE_BINS = new Set(['ls', 'cat', 'head', 'tail', 'wc', 'stat', 'realpath', 'readlink', 'grep']);
const SAFE_PIPE_FILTER_BINS = new Set(['head', 'tail', 'wc', 'cut', 'tr', 'grep', 'sort', 'uniq']);
const SAFE_LS_SHORT_FLAGS = new Set(['a', 'A', 'l', 'h', '1', 't', 'r', 'S', 'd', 'F', 'p', 'G']);
const SAFE_LS_LONG_FLAGS = new Set(['--all', '--almost-all', '--human-readable', '--directory', '--classify', '--color']);
const SAFE_GREP_SHORT_FLAGS = new Set(['n', 'i', 'E', 'F', 'H', 'h', 'c', 'l', 'L', 'v', 'w', 'x', 'o', 'q', 'm', 'A', 'B', 'C']);
const SAFE_CAT_SHORT_FLAGS = new Set(['n', 'b', 's', 'v', 'E', 'T', 'A']);
const SAFE_HEAD_TAIL_SHORT_FLAGS = new Set(['n', 'c', 'q', 'v']);
const SAFE_WC_SHORT_FLAGS = new Set(['l', 'w', 'c', 'm', 'L']);
const SAFE_STAT_SHORT_FLAGS = new Set(['f', 'x', 'L', 's', 'r', 't']);
const SAFE_READLINK_SHORT_FLAGS = new Set(['f', 'n', 'e', 'm']);
const SAFE_CUT_SHORT_FLAGS = new Set(['b', 'c', 'f', 'd', 's']);
const SAFE_TR_SHORT_FLAGS = new Set(['d', 's', 'c', 'C']);
const SAFE_SORT_SHORT_FLAGS = new Set(['r', 'n', 'u', 'f', 'b', 'h', 'V', 'k', 't']);

const XARGS_VALUE_FLAGS = new Set(['-n', '-L', '-P', '-s', '-I', '-J', '-E', '-d', '-a', '--max-args', '--max-lines', '--max-procs', '--max-chars', '--replace', '--eof', '--delimiter', '--arg-file']);
const GIT_GLOBAL_VALUE_FLAGS = new Set([
  '-C', '-c', '--git-dir', '--work-tree', '--namespace', '--super-prefix', '--config-env', '--exec-path',
]);

function clipTarget(raw: string, max = 140): string {
  const single = raw.replace(/\s+/g, ' ').trim();
  return single.length <= max ? single : `${single.slice(0, max - 1)}…`;
}

/** 递归解析最近已存在祖先目录的真实路径，兼顾 macOS `/var -> /private/var` 符号链接与尚未创建的目标文件 */
function safeRealpath(p: string): string {
  const abs = resolve(p);
  try {
    return typeof realpathSync.native === 'function' ? realpathSync.native(abs) : realpathSync(abs);
  } catch {
    const parent = dirname(abs);
    if (parent === abs) return abs;
    return join(safeRealpath(parent), basename(abs));
  }
}

function normCase(p: string): string {
  return CASE_INSENSITIVE_FS ? p.toLowerCase() : p;
}

function isWithinDir(targetPath: string, rootDir: string): boolean {
  const rel = relative(normCase(rootDir), normCase(targetPath));
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

function expandHomeVars(raw: string, home: string): string {
  const trimmed = raw.trim().replace(/^['"]|['"]$/g, '');
  if (trimmed === '~' || trimmed === '$HOME' || trimmed === '${HOME}') return home;
  if (trimmed.startsWith('~/')) return resolve(home, trimmed.slice(2));
  if (trimmed.startsWith('$HOME/')) return resolve(home, trimmed.slice(6));
  if (trimmed.startsWith('${HOME}/')) return resolve(home, trimmed.slice(8));
  return trimmed;
}

function expandUserPath(rawPath: string, baseDir: string, home: string): string {
  const cleaned = expandHomeVars(rawPath, home);
  if (isAbsolute(cleaned)) return resolve(cleaned);
  return resolve(baseDir, cleaned);
}

function isSafeDevStream(raw: string): boolean {
  const cleaned = raw.trim().replace(/^['"]|['"]$/g, '');
  return cleaned === '/dev/null' || cleaned === '/dev/stdout' || cleaned === '/dev/stderr';
}

export function isSensitiveCredentialPath(rawPath: string): boolean {
  const cleaned = rawPath.trim().replace(/^['"]|['"]$/g, '');
  if (!cleaned) return false;
  if (NON_FILE_URL_RE.test(cleaned)) return false;
  // 排除代码中的环境变量表达式（如 grep -rn "process.env" src / import.meta.env）
  if (JS_ENV_EXPR_ALLOWLIST.test(cleaned)) return false;
  const base = basename(cleaned);
  const lower = cleaned.toLowerCase();
  const baseLower = base.toLowerCase();

  // .env / *.env 文件（显式豁免模板文件）
  if (
    baseLower === '.env'
    || (baseLower.startsWith('.env.') && !ENV_TEMPLATE_ALLOWLIST.test(baseLower))
    || (baseLower.endsWith('.env') && !/^(example|sample|template|schema|dist)\.env$/i.test(baseLower))
  ) {
    return true;
  }
  // SSH / TLS / APNs 私钥与证书库
  if (/^(id_rsa|id_ed25519|id_ecdsa|id_dsa)(\..+)?$/i.test(base) && !baseLower.endsWith('.pub')) {
    return true;
  }
  if (/\.(pem|key|p8|p12|pfx|keystore|jks)$/i.test(base)) {
    return true;
  }
  // 常见凭据与历史文件
  if (
    /^(\.npmrc|\.pypirc|\.netrc|\.git-credentials|\.zsh_history|\.bash_history|\.pgpass|\.vault-token|\.?credentials\.(json|toml)|oauth_creds\.json|service[-_]?account.*\.json|.*secrets?\.(json|ya?ml|toml)|(?:.*[-_.])?secrets?\.txt)$/i.test(base)
  ) {
    return true;
  }
  if (
    /(?:^|\/)(\.aws\/(credentials|config)|\.docker\/config\.json|\.kube\/config|\.ssh\/[^/]+|\.cargo\/credentials(?:\.toml)?|\.qwen\/oauth_creds\.json|accounts\/(?:[^/]+\/)*auth\.json)$/i.test(lower)
    && !lower.endsWith('.pub')
  ) {
    return true;
  }
  return false;
}

function isProtectedDirPath(
  rawPath: string,
  baseDir: string,
  home: string,
  protectedDirs?: readonly string[],
  worktree?: string,
): boolean {
  if (!protectedDirs?.length) return false;
  const cleaned = rawPath.trim().replace(/^['"]|['"]$/g, '');
  if (!cleaned || isSafeDevStream(cleaned) || NON_FILE_URL_RE.test(cleaned)) return false;
  const expanded = expandUserPath(cleaned, baseDir, home);
  const resolved = safeRealpath(expanded);
  const resolvedWorktree = worktree ? safeRealpath(worktree) : undefined;
  for (const dir of protectedDirs) {
    if (!dir) continue;
    const resolvedProtected = safeRealpath(dir);
    // 若 worktree 位于受保护核心目录内部（例如用户配置 worktreeDir 在 dataDir 下），仅豁免当前 worktree 内部路径，
    // 仍严格拦截核心库、账号目录与其他会话 worktree；若受保护目录在 worktree 内部（如 repo/data），绝不豁免。
    if (
      resolvedWorktree
      && isWithinDir(resolvedWorktree, resolvedProtected)
      && normCase(resolvedWorktree) !== normCase(resolvedProtected)
      && isWithinDir(resolved, resolvedWorktree)
    ) {
      continue;
    }
    if (isWithinDir(resolved, resolvedProtected) || isWithinDir(expanded, resolve(dir))) {
      return true;
    }
  }
  return false;
}

function isSensitiveConfigPath(rawPath: string, worktree: string, baseDir: string, home: string): boolean {
  const cleaned = rawPath.trim().replace(/^['"]|['"]$/g, '');
  if (!cleaned) return false;
  const expanded = expandUserPath(cleaned, baseDir, home);
  const resolved = safeRealpath(expanded);
  const resolvedHome = safeRealpath(home);
  const resolvedWorktree = safeRealpath(worktree);

  for (const seg of SENSITIVE_CONFIG_PREFIXES) {
    // ~/Library 始终拦截，仅豁免位于当前工作区内部的 iCloud 仓库文件（不能把 ~/Library 整体关闭）
    if (seg === 'Library' && isWithinDir(resolved, resolvedWorktree)) continue;
    const targetDir = resolve(resolvedHome, seg);
    if (isWithinDir(resolved, targetDir) || isWithinDir(expanded, resolve(home, seg))) {
      return true;
    }
  }
  for (const sysRoot of SYSTEM_SENSITIVE_ROOTS) {
    if (sysRoot === '/dev' && (isSafeDevStream(cleaned) || SAFE_DEV_STREAMS.has(resolved))) continue;
    const resolvedSys = safeRealpath(sysRoot);
    if (isWithinDir(resolved, resolvedSys) || isWithinDir(expanded, sysRoot)) {
      return true;
    }
  }
  return false;
}

function isAllowedReadonlyDirPath(
  rawPath: string,
  baseDir: string,
  home: string,
  allowedReadonlyDirs?: readonly string[],
): boolean {
  if (!allowedReadonlyDirs?.length) return false;
  const cleaned = rawPath.trim().replace(/^['"]|['"]$/g, '');
  if (!cleaned || isSensitiveCredentialPath(cleaned)) return false;
  const expanded = expandUserPath(cleaned, baseDir, home);
  const resolved = safeRealpath(expanded);
  if (isSensitiveCredentialPath(resolved)) return false;
  for (const dir of allowedReadonlyDirs) {
    if (!dir) continue;
    if (isWithinDir(resolved, safeRealpath(dir))) return true;
  }
  return false;
}

function isOutsideWorktree(rawPath: string, worktree: string, baseDir: string, home: string): boolean {
  const cleaned = rawPath.trim().replace(/^['"]|['"]$/g, '');
  if (!cleaned || isSafeDevStream(cleaned)) return false;
  if (NON_FILE_URL_RE.test(cleaned)) return false;
  const expanded = expandUserPath(cleaned, baseDir, home);
  const resolvedRoot = safeRealpath(worktree);
  const resolvedTarget = safeRealpath(expanded);
  return !isWithinDir(resolvedTarget, resolvedRoot);
}

function isSafeNonHiddenHomePath(
  rawPath: string,
  worktree: string,
  baseDir: string,
  home: string,
  protectedDirs?: readonly string[],
): boolean {
  const cleaned = rawPath.trim().replace(/^['"]|['"]$/g, '');
  if (!cleaned || isSafeDevStream(cleaned)) return true;
  if (NON_FILE_URL_RE.test(cleaned)) return true;
  if (isSensitiveCredentialPath(cleaned)) return false;
  if (isProtectedDirPath(cleaned, baseDir, home, protectedDirs, worktree)) return false;
  if (isSensitiveConfigPath(cleaned, worktree, baseDir, home)) return false;

  const expanded = expandUserPath(cleaned, baseDir, home);
  const resolvedTarget = safeRealpath(expanded);
  const resolvedHome = safeRealpath(home);
  if (isSensitiveCredentialPath(resolvedTarget)) return false;

  // 豁免范围严格限定在 $HOME 内部（排除 /proc、/dev、/var、/tmp 等系统/根目录）且不能直接读 $HOME 根
  if (!isWithinDir(resolvedTarget, resolvedHome) || normCase(resolvedTarget) === normCase(resolvedHome)) return false;

  // 工作区外只要路径任一段以 '.' 开头（含 ~/.agent-os、~/.ssh、~/.git-credentials、~/.qwen 等）均不豁免
  const checkSegments = (abs: string, root: string) => {
    const rel = relative(normCase(root), normCase(abs));
    if (!rel || rel.startsWith('..') || isAbsolute(rel)) return false;
    return rel.split(/[/\\]+/).every(seg => seg.length > 0 && !seg.startsWith('.'));
  };
  if (!checkSegments(resolvedTarget, resolvedHome)) return false;
  if (isWithinDir(expanded, resolve(home)) && !checkSegments(expanded, resolve(home))) return false;
  return true;
}

function isVerificationRuntime(path: string, home: string): boolean {
  const bin = expandHomeVars(path, home);
  if (!isAbsolute(bin) || !isAllowlistedScriptInterpreter(basename(bin))) return false;
  const resolved = safeRealpath(bin);
  return SAFE_READONLY_SYS_TOOL_RE.test(resolved)
    || /^\.nvm\/versions\/node\/v[\d.]+\/bin\/node$/.test(relative(safeRealpath(home), resolved));
}

/** 只允许 ls 定位本机开发工具，不把整个隐藏目录或 ~/Library 开给文件工具与脚本。 */
function isToolDiscoveryPath(path: string, home: string, metadataOnly: boolean): boolean {
  const abs = expandHomeVars(path, home);
  if (!isAbsolute(abs) || isSensitiveCredentialPath(abs) || /(?:^|\/)\.\.(?:\/|$)/.test(abs)) return false;
  const target = safeRealpath(abs);
  if (isSensitiveCredentialPath(target)) return false;
  // 仅看具名前缀的目录项，不枚举整个临时区或跟随链接读取内容。
  if (metadataOnly && isTmpRoot(dirname(abs)) && /^[\w-]+\*$/.test(basename(abs))) return true;
  // 跨平台夹具常以 ls -ld 检查模拟用户目录是否存在。macOS 的 /home 是系统挂载点。
  const homeEntry = /^(\/(?:home|Users))(?:\/([\w-]+))?$/.exec(abs);
  if (metadataOnly && homeEntry && target === join(safeRealpath(homeEntry[1]), homeEntry[2] ?? '')) return true;
  if (/^\/Applications(?:\/[^/]+\.app)?$/.test(target)) return true;
  return /^(?:(?:\.cache|Library\/Caches)\/ms-playwright|\.npm\/_npx\/[\w*-]+\/node_modules\/[\w*-]+)$/.test(relative(safeRealpath(home), target));
}

/** 提取工具入参中的命令字符串 */
function extractCommands(req: ChildSafetyEvalInput): string[] {
  const out: string[] = [];
  const input = req.input ?? {};
  const keys = ['CommandLine', 'commandLine', 'command', 'cmd', 'script'];
  for (const key of keys) {
    const val = input[key];
    if (typeof val === 'string' && val.trim()) {
      out.push(val.trim());
    } else if (Array.isArray(val) && val.every(item => typeof item === 'string')) {
      const joined = (val as string[]).join(' ').trim();
      if (joined) out.push(joined);
    }
  }
  if (Array.isArray(input.parsedCmd)) {
    for (const item of input.parsedCmd) {
      if (typeof item === 'string' && item.trim()) out.push(item.trim());
      else if (item && typeof item === 'object' && typeof (item as { cmd?: unknown }).cmd === 'string') {
        const s = String((item as { cmd: string }).cmd).trim();
        if (s) out.push(s);
      }
    }
  }
  return [...new Set(out)];
}

/** 文件名的首尾空白也有意义。权限校验与工具执行必须针对同一原始路径。 */
function extractInputPaths(req: ChildSafetyEvalInput): string[] {
  const out: string[] = [];
  const input = req.input ?? {};
  const singleKeys = [
    'file_path', 'filePath', 'Path', 'path', 'target_file', 'targetFile', 'TargetFile',
    'AbsolutePath', 'SearchPath', 'DirectoryPath', 'SearchDirectory', 'directory', 'dir', 'folder', 'root',
  ];
  for (const key of singleKeys) {
    const val = input[key];
    if (typeof val === 'string') out.push(val);
  }
  const arrayKeys = ['paths', 'files', 'filePaths'];
  for (const key of arrayKeys) {
    const val = input[key];
    if (Array.isArray(val)) {
      for (const item of val) {
        if (typeof item === 'string') out.push(item);
      }
    }
  }
  const toolLower = (req.tool || '').trim().toLowerCase();
  const kindLower = req.toolKind?.trim().toLowerCase();
  // 仅 glob/find_by_name 的 pattern 是路径模式；Grep/search 的 pattern 是文件内容正则（如 /api/v1、../utils、.env），绝不当作文件系统路径。
  if (typeof input.pattern === 'string' && (toolLower === 'glob' || toolLower === 'find_by_name' || kindLower === 'glob')) {
    const pat = input.pattern;
    if (pat.startsWith('/') || pat.startsWith('~') || pat.includes('..') || pat.includes('.env') || pat.includes('.ssh') || pat.includes('.aws') || pat.includes('$HOME')) {
      out.push(pat);
    }
  }
  return [...new Set(out)];
}

interface ExtractedSubstitution {
  kind: 'cmd' | 'proc_in' | 'proc_out';
  inner: string;
}

/** 子 Shell 与 $() / <() / >() 内部有独立的引号与括号层级。 */
function parenthesisEnd(text: string, open: number): number {
  let depth = 1;
  let quote: '"' | "'" | null = null;
  for (let i = open + 1; i < text.length; i++) {
    const c = text[i];
    if (c === '\\' && quote !== "'") { i++; continue; }
    if (quote) {
      if (c === quote) quote = null;
    } else if (c === "'" || c === '"') quote = c;
    else if (c === '(') depth++;
    else if (c === ')' && --depth === 0) return i + 1;
  }
  return text.length;
}

/** 仅抽取顶层单层 `$(...)`、`<( ... )`、`>( ... )` 与反引号（不在此递归展开，杜绝嵌套 $(...) 指数级耗时） */
function extractTopLevelSubstitutions(text: string, allowSingleQuoteSkip = true): ExtractedSubstitution[] {
  const out: ExtractedSubstitution[] = [];
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    const next = text[i + 1];
    if (allowSingleQuoteSkip && quote === "'") {
      if (ch === "'") quote = null;
      continue;
    }
    if (ch === '\\' && next !== undefined && quote !== "'") {
      i++;
      continue;
    }
    if (allowSingleQuoteSkip && ch === "'" && !quote) {
      quote = "'";
      continue;
    }
    if (ch === '"') {
      quote = quote === '"' ? null : !quote ? '"' : quote;
      continue;
    }
    if (ch === '#' && !quote && (i === 0 || /[\s;&|()]/.test(text[i - 1]))) {
      while (i < text.length && text[i] !== '\n') i++;
      continue;
    }
    // 跳过 $(( ... )) 算术扩展，但保留 $( (cmd) )
    if (ch === '$' && next === '(' && text[i + 2] === '(') {
      let depth = 2;
      let j = i + 3;
      while (j < text.length && depth > 0) {
        if (text[j] === '(') depth++;
        else if (text[j] === ')') depth--;
        j++;
      }
      const inner = text.slice(i + 2, Math.max(i + 2, j - 1)).trim();
      if (inner.startsWith('(') && !/^\(\s*[\d\s+\-*/%<>&|^!~?:a-zA-Z_]+\s*\)$/.test(inner)) {
        out.push({ kind: 'cmd', inner });
      }
      i = j - 1;
      continue;
    }
    if ((ch === '$' || (!quote && (ch === '<' || ch === '>'))) && next === '(') {
      const kind: ExtractedSubstitution['kind'] = ch === '$' ? 'cmd' : ch === '<' ? 'proc_in' : 'proc_out';
      const j = parenthesisEnd(text, i + 1);
      const inner = text.slice(i + 2, text[j - 1] === ')' ? j - 1 : j).trim();
      if (inner) out.push({ kind, inner });
      i = j - 1;
      continue;
    }
    if (ch === '`') {
      let j = i + 1;
      while (j < text.length) {
        if (text[j] === '\\' && j + 1 < text.length) { j += 2; continue; }
        if (text[j] === '`') break;
        j++;
      }
      const inner = text.slice(i + 1, j).trim();
      if (inner) out.push({ kind: 'cmd', inner });
      i = j;
    }
  }
  return out;
}

type SegmentConnector = 'start' | 'and' | 'or' | 'seq' | 'pipe' | 'bg';

interface ParsedShellSegment {
  text: string;
  pipelineId: number;
  pipelineIndex: number;
  precededBy: SegmentConnector;
  followedBy: SegmentConnector;
  inSubshellGroup: boolean;
  subshell?: boolean;
}

/** 按顶层 shell 连接符（; && || | |& & \n）切分子命令，正确跳过注释并保留连接关系供 cd / 管道核对 */
function splitShellSegmentsWithPipelines(commandLine: string, keepSubshells = false): { segments: ParsedShellSegment[]; substitutions: ExtractedSubstitution[] } {
  const segments: ParsedShellSegment[] = [];
  let current = '';
  let quote: '"' | "'" | null = null;
  let pipelineId = 0;
  let pipelineIndex = 0;
  let prevConnector: SegmentConnector = 'start';
  let subshell = false;

  const push = (nextConnector: SegmentConnector) => {
    const trimmed = current.trim();
    if (trimmed) {
      const inSubshellGroup = (trimmed.startsWith('(') && trimmed.endsWith(')'))
        || (trimmed.startsWith('(') && !trimmed.includes(')'));
      segments.push({
        text: trimmed,
        pipelineId,
        pipelineIndex,
        precededBy: prevConnector,
        followedBy: nextConnector,
        inSubshellGroup,
        subshell,
      });
      if (nextConnector === 'pipe') {
        pipelineIndex++;
      } else {
        pipelineId++;
        pipelineIndex = 0;
      }
      prevConnector = nextConnector;
    } else if (nextConnector !== 'pipe' && pipelineIndex > 0) {
      pipelineId++;
      pipelineIndex = 0;
      prevConnector = nextConnector;
    }
    current = '';
    subshell = false;
  };

  for (let i = 0; i < commandLine.length; i++) {
    const ch = commandLine[i];
    const next = commandLine[i + 1];
    const prev = i > 0 ? commandLine[i - 1] : '';
    if (quote === "'") {
      if (ch === "'") quote = null;
      current += ch;
      continue;
    }
    if ((ch === '$' || (!quote && (ch === '<' || ch === '>'))) && next === '(') {
      const j = parenthesisEnd(commandLine, i + 1);
      current += commandLine.slice(i, j);
      i = j - 1;
      continue;
    }
    // 独立的 (cd ... && ...) 必须用局部目录和变量检查，返回外层时不能带出临时区权限。
    if (keepSubshells && !quote && ch === '(' && next !== '(' && !current.trim() && pipelineIndex === 0) {
      const end = parenthesisEnd(commandLine, i);
      if (commandLine[end - 1] === ')' && /^[ \t]*(?:$|[;|\n]|&(?!>))/.test(commandLine.slice(end))) {
        subshell = true;
        current = commandLine.slice(i, end);
        i = end - 1;
        continue;
      }
    }
    if (quote === '"') {
      if (ch === '\\' && next !== undefined) {
        current += ch + next;
        i++;
        continue;
      }
      if (ch === '"') quote = null;
      current += ch;
      continue;
    }
    // 顶层注释 `# ...` 跳过至行尾（防止注释里的单/双引号吞掉下一行真命令）
    if (ch === '#' && (i === 0 || /[\s;&|()]/.test(prev))) {
      while (i < commandLine.length && commandLine[i] !== '\n') i++;
      if (i < commandLine.length && commandLine[i] === '\n') push('seq');
      continue;
    }
    if (ch === '\\' && next !== undefined) {
      if (next === '\n') { i++; continue; }
      current += ch + next;
      i++;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      current += ch;
      continue;
    }
    if (ch === '\n' || ch === ';') {
      push('seq');
      continue;
    }
    if (ch === '&' && next === '&') {
      push('and');
      i++;
      continue;
    }
    if (ch === '|' && next === '|') {
      push('or');
      i++;
      continue;
    }
    if (ch === '|' && next === '&') {
      push('pipe');
      i++;
      while (commandLine[i + 1] === ' ' || commandLine[i + 1] === '\t' || commandLine[i + 1] === '\n') i++;
      continue;
    }
    if (ch === '|') {
      if (prev === '>') {
        current += ch;
        continue;
      }
      push('pipe');
      while (commandLine[i + 1] === ' ' || commandLine[i + 1] === '\t' || commandLine[i + 1] === '\n') i++;
      continue;
    }
    if (ch === '&' && prev !== '>' && prev !== '<' && next !== '>') {
      push('bg');
      continue;
    }
    current += ch;
  }
  push('seq');

  return { segments, substitutions: extractTopLevelSubstitutions(commandLine, true) };
}

/** 分词器：把 $(...) / <(...) / >(...) / 反引号保留为单个整体，避免 `name=$(basename "$f")` 被拆断 */
function tokenizeSegment(segment: string): string[] {
  const tokens: string[] = [];
  let cur = '';
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < segment.length; i++) {
    const ch = segment[i];
    const next = segment[i + 1];
    if (quote === "'") {
      if (ch === "'") quote = null;
      else cur += ch;
      continue;
    }
    if ((ch === '$' || (!quote && (ch === '<' || ch === '>'))) && next === '(') {
      const j = parenthesisEnd(segment, i + 1);
      cur += segment.slice(i, j);
      i = j - 1;
      continue;
    }
    if (quote === '"') {
      if (ch === '\\' && next !== undefined) { cur += segment[++i]; continue; }
      if (ch === '"') quote = null;
      else cur += ch;
      continue;
    }
    if (ch === '\\' && next !== undefined) {
      cur += segment[++i];
      continue;
    }
    if (ch === '`') {
      let j = i + 1;
      while (j < segment.length) {
        if (segment[j] === '\\' && j + 1 < segment.length) { j += 2; continue; }
        if (segment[j] === '`') { j++; break; }
        j++;
      }
      cur += segment.slice(i, j);
      i = j - 1;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === ' ' || ch === '\t') {
      if (cur) { tokens.push(cur); cur = ''; }
      continue;
    }
    cur += ch;
  }
  if (cur) tokens.push(cur);
  return tokens;
}

/**
 * 合并未加引号而被空格拆断的当前工作区路径（典型如 macOS `~/Library/Application Support/Armil/core/worktrees/...`）。
 * 仅当首段精确等于 worktree 首个空格前的前缀、无 `..` 穿越且合并后严格落在当前 worktree 内时才合并，
 * 绝不合并指向 `~/Library` 其他目录或核心数据目录的路径。
 */
function coalesceUnquotedAllowedRootTokens(tokens: string[], allowedRoots: readonly string[], home: string): string[] {
  const roots = [...new Set(allowedRoots.flatMap(w => w ? [resolve(w), safeRealpath(w)] : []).filter(r => r.includes(' ')))];
  if (!roots.length || tokens.length < 2) return tokens;
  const resolvedRoots = roots.map(r => safeRealpath(r));
  const maxSpan = Math.max(...roots.map(r => r.split(' ').length));
  const out: string[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    const eqIdx = tok.startsWith('-') ? tok.indexOf('=') : -1;
    const prefix = eqIdx > 0 ? tok.slice(0, eqIdx + 1) : '';
    const firstPart = expandHomeVars(eqIdx > 0 ? tok.slice(eqIdx + 1) : tok, home);
    const matchesPrefix = roots.some(root => {
      const spaceIdx = root.indexOf(' ');
      return spaceIdx > 0 && normCase(firstPart) === normCase(root.slice(0, spaceIdx));
    });
    if (!matchesPrefix) {
      out.push(tok);
      continue;
    }
    let matchedSpan = 0;
    let merged = firstPart;
    const limit = Math.min(tokens.length, i + maxSpan + 2);
    for (let j = i + 1; j < limit; j++) {
      const candidate = `${merged} ${tokens[j]}`;
      merged = candidate;
      if (/(?:^|\/)\.\.(?:\/|$)/.test(candidate)) break;
      const resolvedCand = safeRealpath(candidate);
      if (resolvedRoots.some((rr, idx) => isWithinDir(resolvedCand, rr) || isWithinDir(resolve(candidate), roots[idx]))) {
        matchedSpan = j - i;
        break;
      }
    }
    if (matchedSpan > 0) {
      out.push(prefix + merged);
      i += matchedSpan;
    } else {
      out.push(tok);
    }
  }
  return out;
}

function countUnquotedDelims(s: string): { openParen: number; closeParen: number; openBrace: number; closeBrace: number } {
  let openParen = 0;
  let closeParen = 0;
  let openBrace = 0;
  let closeBrace = 0;
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (quote === "'") { if (ch === "'") quote = null; continue; }
    if (quote === '"') { if (ch === '\\' && i + 1 < s.length) { i++; continue; } if (ch === '"') quote = null; continue; }
    if (ch === '\\' && i + 1 < s.length) { i++; continue; }
    if (ch === "'" || ch === '"') { quote = ch; continue; }
    if (ch === '(') openParen++;
    else if (ch === ')') closeParen++;
    else if (ch === '{') openBrace++;
    else if (ch === '}') closeBrace++;
  }
  return { openParen, closeParen, openBrace, closeBrace };
}

function stripOuterGrouping(seg: string): string {
  let s = seg.trim();
  for (let i = 0; i < 4; i++) {
    if (s.startsWith('((') && s.endsWith('))')) break;
    if (s.startsWith('(') && s.endsWith(')')) {
      s = s.slice(1, -1).trim();
      continue;
    }
    if (s.startsWith('{') && s.endsWith('}')) {
      s = s.slice(1, -1).trim().replace(/;$/, '').trim();
      continue;
    }
    const { openParen, closeParen, openBrace, closeBrace } = countUnquotedDelims(s);
    if (s.startsWith('(') && openParen > closeParen) {
      s = s.slice(1).trim();
      continue;
    }
    if (s.startsWith('{') && openBrace > closeBrace) {
      s = s.slice(1).trim();
      continue;
    }
    if (s.endsWith(')') && closeParen > openParen) {
      s = s.slice(0, -1).trim();
      continue;
    }
    if (s.endsWith('}') && closeBrace > openBrace) {
      s = s.slice(0, -1).trim().replace(/;$/, '').trim();
      continue;
    }
    break;
  }
  return s;
}

interface UnwrapResult {
  tokens: string[];
  hadEnvPrefix: boolean;
  hadDangerousEnvPrefix: boolean;
  hadPathQualifiedBin: boolean;
  hadWrapper: boolean;
  rtkUnsafeOrUnknown: boolean;
  depthExceeded: boolean;
  inlineCommands: string[];
  leadingRedirPaths: string[];
}

/** 判断 token 是否为前置重定向（如 `2>/dev/null`、`>/dev/null`、`<in`、`2>`） */
function consumeLeadingRedirection(tokens: string[]): { consumed: number; path?: string } | null {
  const t = tokens[0];
  if (!t) return null;
  // 带目标的粘连前置重定向：`2>/dev/null`、`>/tmp/x`、`</etc/passwd`
  const glued = /^(?:\d*(?:&>>|&>|>>|>\||>&|>|<))(.+)$/.exec(t);
  if (glued && !t.startsWith('<<') && !t.startsWith('<(') && !t.startsWith('>(')) {
    const target = glued[1];
    const path = isSafeDevStream(target) || target === '-' || /^&\d+$/.test(target) || target.startsWith('&') ? undefined : target;
    return { consumed: 1, path };
  }
  // 分离的前置重定向：`2> /dev/null`、`< /etc/passwd`
  if (/^\d*(?:&>>|&>|>>|>\||>&|>|<)$/.test(t) && tokens.length >= 2) {
    const target = tokens[1];
    const path = isSafeDevStream(target) || target === '-' || target.startsWith('&') ? undefined : target;
    return { consumed: 2, path };
  }
  return null;
}

/** 统一剥离前置重定向 / env / command / nohup / time / nice / timeout / exec / rtk / 控制流关键字与反斜杠转义 */
function unwrapCommandTokens(rawTokens: string[], depth = 0): UnwrapResult {
  let tokens = [...rawTokens];
  let hadEnvPrefix = false;
  let hadDangerousEnvPrefix = false;
  let hadPathQualifiedBin = false;
  let hadWrapper = false;
  let rtkUnsafeOrUnknown = false;
  const inlineCommands: string[] = [];
  const leadingRedirPaths: string[] = [];

  for (let step = 0; step < MAX_UNWRAP_STEPS; step++) {
    if (!tokens.length) {
      return { tokens, hadEnvPrefix, hadDangerousEnvPrefix, hadPathQualifiedBin, hadWrapper, rtkUnsafeOrUnknown, depthExceeded: false, inlineCommands, leadingRedirPaths };
    }
    const redir = consumeLeadingRedirection(tokens);
    if (redir) {
      hadWrapper = true;
      if (redir.path) leadingRedirPaths.push(redir.path);
      tokens = tokens.slice(redir.consumed);
      continue;
    }
    const rawHead = tokens[0];
    if (rawHead === '!' || rawHead === '{' || rawHead === '(' || rawHead === 'then' || rawHead === 'do' || rawHead === 'else' || rawHead === 'elif' || rawHead === 'if') {
      hadWrapper = true;
      tokens = tokens.slice(1);
      continue;
    }
    // 一次性剥离连续前置环境变量（如 15 个 FOO=1 BAR=2 ... pytest），既不误伤合法多变量测试命令，又能直接暴露后续真实命令（如 rm）
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(rawHead)) {
      hadEnvPrefix = true;
      let envIdx = 0;
      while (envIdx < tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[envIdx])) {
        if (DANGEROUS_ENV_VAR_RE.test(tokens[envIdx])) hadDangerousEnvPrefix = true;
        envIdx++;
      }
      tokens = tokens.slice(envIdx);
      continue;
    }
    const cleanHead = rawHead.replace(/^\\+/, '');
    if (cleanHead !== rawHead) {
      hadWrapper = true;
      tokens = [cleanHead, ...tokens.slice(1)];
    }
    // 拆分粘连输入重定向（如 `cat</etc/passwd` -> `['cat', '</etc/passwd']`）
    const gluedInIdx = cleanHead.indexOf('<');
    if (gluedInIdx > 0 && !cleanHead.slice(gluedInIdx).startsWith('<<') && !cleanHead.slice(gluedInIdx).startsWith('<(')) {
      tokens = [cleanHead.slice(0, gluedInIdx), cleanHead.slice(gluedInIdx), ...tokens.slice(1)];
      continue;
    }
    if (tokens[0].includes('/')) {
      hadPathQualifiedBin = true;
    }
    const bin = tokens[0].split('/').pop()?.toLowerCase() ?? '';

    if (bin === 'env' && tokens.length > 1) {
      hadWrapper = true;
      let idx = 1;
      while (idx < tokens.length) {
        const t = tokens[idx];
        if (t === '--') { idx++; break; }
        if (t === '-u' || t === '-C') { idx += 2; continue; }
        if (t === '-S' && idx + 1 < tokens.length) {
          inlineCommands.push(tokens[idx + 1]);
          idx += 2;
          continue;
        }
        if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(t)) {
          hadEnvPrefix = true;
          if (DANGEROUS_ENV_VAR_RE.test(t)) hadDangerousEnvPrefix = true;
          idx++;
          continue;
        }
        if (t.startsWith('-')) { idx++; continue; }
        break;
      }
      if (idx >= tokens.length) {
        tokens = inlineCommands.length > 0 ? [] : ['env'];
        return { tokens, hadEnvPrefix, hadDangerousEnvPrefix, hadPathQualifiedBin, hadWrapper, rtkUnsafeOrUnknown, depthExceeded: false, inlineCommands, leadingRedirPaths };
      }
      tokens = tokens.slice(idx);
      continue;
    }
    if (bin === 'command' || bin === 'nohup' || bin === 'time' || bin === 'builtin') {
      hadWrapper = true;
      let idx = 1;
      while (idx < tokens.length && tokens[idx].startsWith('-')) {
        if (tokens[idx] === '--') { idx++; break; }
        idx++;
      }
      if (idx < tokens.length) {
        tokens = tokens.slice(idx);
        continue;
      }
      return { tokens, hadEnvPrefix, hadDangerousEnvPrefix, hadPathQualifiedBin, hadWrapper, rtkUnsafeOrUnknown, depthExceeded: false, inlineCommands, leadingRedirPaths };
    }
    if (bin === 'nice') {
      hadWrapper = true;
      let idx = 1;
      while (idx < tokens.length && tokens[idx].startsWith('-')) {
        if (tokens[idx] === '-n' && idx + 1 < tokens.length) { idx += 2; continue; }
        idx++;
      }
      if (idx < tokens.length) {
        tokens = tokens.slice(idx);
        continue;
      }
      return { tokens, hadEnvPrefix, hadDangerousEnvPrefix, hadPathQualifiedBin, hadWrapper, rtkUnsafeOrUnknown, depthExceeded: false, inlineCommands, leadingRedirPaths };
    }
    if (bin === 'exec') {
      hadWrapper = true;
      let idx = 1;
      while (idx < tokens.length && tokens[idx].startsWith('-')) {
        if (tokens[idx] === '-a' && idx + 1 < tokens.length) { idx += 2; continue; }
        if (tokens[idx] === '--') { idx++; break; }
        idx++;
      }
      if (idx < tokens.length) {
        tokens = tokens.slice(idx);
        continue;
      }
      return { tokens, hadEnvPrefix, hadDangerousEnvPrefix, hadPathQualifiedBin, hadWrapper, rtkUnsafeOrUnknown, depthExceeded: false, inlineCommands, leadingRedirPaths };
    }
    if (bin === 'timeout' || bin === 'gtimeout') {
      hadWrapper = true;
      let idx = 1;
      while (idx < tokens.length && tokens[idx].startsWith('-')) {
        if ((tokens[idx] === '-s' || tokens[idx] === '-k' || tokens[idx] === '--signal' || tokens[idx] === '--kill-after') && idx + 1 < tokens.length) {
          idx += 2;
          continue;
        }
        if (tokens[idx] === '--') { idx++; break; }
        idx++;
      }
      if (idx < tokens.length) idx++;
      if (idx < tokens.length) {
        tokens = tokens.slice(idx);
        continue;
      }
      return { tokens, hadEnvPrefix, hadDangerousEnvPrefix, hadPathQualifiedBin, hadWrapper, rtkUnsafeOrUnknown, depthExceeded: false, inlineCommands, leadingRedirPaths };
    }
    // 识别 macOS 标准超时包装惯用法：`perl -e 'alarm shift; exec @ARGV' 60 <cmd...>` 与 `perl -e 'alarm 60; exec @ARGV' <cmd...>`
    if (bin === 'perl' && tokens.length >= 4 && (tokens[1] === '-e' || tokens[1] === '-E')) {
      const code = tokens[2] ?? '';
      if (PERL_ALARM_SHIFT_EXEC_RE.test(code)) {
        let idx = 3;
        if (tokens[idx] === '--') idx++;
        if (idx < tokens.length && /^\d+(?:\.\d+)?$/.test(tokens[idx])) {
          idx++;
          if (tokens[idx] === '--') idx++;
          if (idx < tokens.length) {
            hadWrapper = true;
            tokens = tokens.slice(idx);
            continue;
          }
        }
      } else if (PERL_ALARM_LITERAL_EXEC_RE.test(code)) {
        let idx = 3;
        if (tokens[idx] === '--') idx++;
        if (idx < tokens.length) {
          hadWrapper = true;
          tokens = tokens.slice(idx);
          continue;
        }
      }
    }
    if (bin === 'rtk' && tokens.length > 1) {
      let idx = 1;
      while (idx < tokens.length && tokens[idx].startsWith('-')) idx++;
      if (idx >= tokens.length) {
        return { tokens, hadEnvPrefix, hadDangerousEnvPrefix, hadPathQualifiedBin, hadWrapper, rtkUnsafeOrUnknown, depthExceeded: false, inlineCommands, leadingRedirPaths };
      }
      const rawSub = tokens[idx];
      const sub = rawSub.toLowerCase();
      const rest = tokens.slice(idx + 1);
      if (sub === 'bypass' || sub === 'proxy') {
        let rIdx = 0;
        while (rIdx < rest.length && rest[rIdx].startsWith('-')) {
          if (rest[rIdx] === '--') { rIdx++; break; }
          rIdx++;
        }
        if (rIdx < rest.length) {
          tokens = rest.slice(rIdx);
          continue;
        }
        rtkUnsafeOrUnknown = true;
        return { tokens, hadEnvPrefix, hadDangerousEnvPrefix, hadPathQualifiedBin, hadWrapper, rtkUnsafeOrUnknown, depthExceeded: false, inlineCommands, leadingRedirPaths };
      }
      if (sub === 'read') { tokens = ['cat', ...rest]; continue; }
      if (sub === 'ls' || sub === 'grep' || sub === 'find' || sub === 'git' || sub === 'wc' || sub === 'diff' || sub === 'env') {
        tokens = [sub, ...rest];
        continue;
      }
      if (sub === 'run' || sub === 'err' || sub === 'test' || sub === 'summary') {
        rtkUnsafeOrUnknown = true;
        const cIdx = rest.findIndex(t => t === '-c' || t === '--command');
        if (cIdx >= 0 && rest[cIdx + 1]) {
          inlineCommands.push(rest[cIdx + 1]);
          tokens = [];
          return { tokens, hadEnvPrefix, hadDangerousEnvPrefix, hadPathQualifiedBin, hadWrapper, rtkUnsafeOrUnknown, depthExceeded: false, inlineCommands, leadingRedirPaths };
        }
        // 单字符串命令如 `rtk run "rm index.ts"` 或 `rtk err "rm index.ts"` 展开为内联命令
        if (rest.length === 1 && /\s/.test(rest[0])) {
          inlineCommands.push(rest[0]);
          tokens = [];
          return { tokens, hadEnvPrefix, hadDangerousEnvPrefix, hadPathQualifiedBin, hadWrapper, rtkUnsafeOrUnknown, depthExceeded: false, inlineCommands, leadingRedirPaths };
        }
        if (rest.length) {
          tokens = rest;
          continue;
        }
        return { tokens, hadEnvPrefix, hadDangerousEnvPrefix, hadPathQualifiedBin, hadWrapper, rtkUnsafeOrUnknown, depthExceeded: false, inlineCommands, leadingRedirPaths };
      }
      // 未知 rtk 子命令（如 `rtk rm index.ts`、`rtk curl -T ...`）：保留子命令自身并标记不可豁免
      rtkUnsafeOrUnknown = true;
      tokens = [rawSub, ...rest];
      continue;
    }
    // 正常解包完成
    return { tokens, hadEnvPrefix, hadDangerousEnvPrefix, hadPathQualifiedBin, hadWrapper, rtkUnsafeOrUnknown, depthExceeded: false, inlineCommands, leadingRedirPaths };
  }

  // 循环用尽仍未解完（例如 13 个包装前缀）→ fail-closed 转人工确认
  return {
    tokens,
    hadEnvPrefix,
    hadDangerousEnvPrefix,
    hadPathQualifiedBin,
    hadWrapper,
    rtkUnsafeOrUnknown,
    depthExceeded: depth >= 0,
    inlineCommands,
    leadingRedirPaths,
  };
}

/** 剔除参数列表中的重定向 token（如 `>/dev/null`、`2>&1`、`2> /dev/null`），避免误当位置文件路径参数 */
function stripRedirectionArgs(args: string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const t = args[i];
    if (!t) continue;
    if (/^\d*(?:&>>|&>|>>|>\||>&|>|<)$/.test(t)) {
      i++; // 跳过紧随其后的重定向目标 token（目标已由 findNonNullRedirectionTargets 独立核验）
      continue;
    }
    if (/^\d*(?:&>>|&>|>>|>\||>&|>|<).+/.test(t) && !t.startsWith('<<') && !t.startsWith('<(') && !t.startsWith('>(')) {
      continue;
    }
    out.push(t);
  }
  return out;
}

/** 扫描 shell 片段中所有非 /dev/null|/dev/stdout|/dev/stderr 的文件输出重定向目标（支持 >"$HOME/.zshrc"、>|、&>、&>>、>&file，忽略 >&-、2>&1、(( a > b ))、[[ a > b ]]） */
function findNonNullRedirectionTargets(segment: string): string[] {
  const targets: string[] = [];
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < segment.length; i++) {
    const ch = segment[i];
    const next = segment[i + 1];
    if (quote === "'") {
      if (ch === "'") quote = null;
      continue;
    }
    if (quote === '"') {
      if (ch === '\\' && next !== undefined) { i++; continue; }
      if (ch === '"') quote = null;
      continue;
    }
    if (ch === '\\' && next !== undefined) { i++; continue; }
    if (ch === "'" || ch === '"') { quote = ch; continue; }
    if ((ch === '$' || ch === '<' || ch === '>') && next === '(') {
      i = parenthesisEnd(segment, i + 1) - 1;
      continue;
    }
    // 跳过 (( ... )) 算术比较/位移表达式，防止 > / >= / >> 误判为文件重定向
    if (ch === '(' && next === '(') {
      let depth = 2;
      let j = i + 2;
      let iq: '"' | "'" | null = null;
      while (j < segment.length && depth > 0) {
        const c = segment[j];
        if (iq === "'") { if (c === "'") iq = null; }
        else if (iq === '"') { if (c === '\\') j++; else if (c === '"') iq = null; }
        else if (c === '\\') j++;
        else if (c === "'" || c === '"') iq = c;
        else if (c === '(') depth++;
        else if (c === ')') depth--;
        j++;
      }
      i = j - 1;
      continue;
    }
    // 跳过 [[ ... ]] 条件表达式，防止字符串比较 `>` 误判为文件重定向
    if (ch === '[' && next === '[' && (i === 0 || /[\s;&|(!]/.test(segment[i - 1]))) {
      let j = i + 2;
      let iq: '"' | "'" | null = null;
      while (j < segment.length) {
        const c = segment[j];
        if (iq === "'") { if (c === "'") iq = null; j++; continue; }
        if (iq === '"') { if (c === '\\' && j + 1 < segment.length) { j += 2; continue; } if (c === '"') iq = null; j++; continue; }
        if (c === '\\' && j + 1 < segment.length) { j += 2; continue; }
        if (c === "'" || c === '"') { iq = c; j++; continue; }
        if (c === ']' && segment[j + 1] === ']') { j += 2; break; }
        j++;
      }
      i = j - 1;
      continue;
    }

    let opLen = 0;
    let isAmpGt = false;
    if (ch === '&' && next === '>' && segment[i + 2] === '>') opLen = 3;
    else if (ch === '&' && next === '>') opLen = 2;
    else if (ch === '>' && (next === '>' || next === '|')) opLen = 2;
    else if (ch === '>' && next === '&') { opLen = 2; isAmpGt = true; }
    else if (ch === '>') opLen = 1;

    if (opLen > 0) {
      let j = i + opLen;
      while (j < segment.length && (segment[j] === ' ' || segment[j] === '\t')) j++;
      if (j >= segment.length) break;
      if (segment.startsWith('>(', j)) continue; // > >(tail -60) 的消费者另按命令检查
      // 完整读取目标 token（支持引号包裹如 >"$HOME/.zshrc"）
      let target = '';
      let tq: '"' | "'" | null = null;
      while (j < segment.length) {
        const c = segment[j];
        if (tq === "'") { if (c === "'") tq = null; else target += c; j++; continue; }
        if (tq === '"') { if (c === '\\' && j + 1 < segment.length) { target += segment[++j]; j++; continue; } if (c === '"') tq = null; else target += c; j++; continue; }
        if (c === '\\' && j + 1 < segment.length) { target += segment[++j]; j++; continue; }
        if (c === "'" || c === '"') { tq = c; j++; continue; }
        if (/[\s;&|]/.test(c)) break;
        target += c;
        j++;
      }
      i = j - 1;
      if (!target) continue;
      if (isAmpGt && (target === '-' || /^\d+$/.test(target) || isSafeDevStream(target))) continue;
      if (target.startsWith('&') || isSafeDevStream(target)) continue;
      targets.push(target);
    }
  }
  return targets;
}

interface SedScriptOps {
  hasExec: boolean;
  readFiles: string[];
  writeFiles: string[];
}

/** 逐字符解析 sed 脚本，精准跳过 `/regex/` 地址与 `s///` 主体，仅提取真实的 `e`、`r/R`、`w/W` 与 `s///[ew]` 操作 */
function parseSedScriptOps(script: string): SedScriptOps {
  const ops: SedScriptOps = { hasExec: false, readFiles: [], writeFiles: [] };
  const n = script.length;
  let i = 0;

  const skipDelimited = (delim: string, allowCharClass: boolean) => {
    let inClass = false;
    while (i < n) {
      const c = script[i];
      if (c === '\\' && i + 1 < n) { i += 2; continue; }
      if (allowCharClass) {
        if (!inClass && c === '[') {
          inClass = true;
          i++;
          if (i < n && (script[i] === '^' || script[i] === '!')) i++;
          if (i < n && script[i] === ']') i++;
          continue;
        }
        if (inClass && c === ']') { inClass = false; i++; continue; }
      }
      if (!inClass && c === delim) { i++; return true; }
      if (c === '\n') return false;
      i++;
    }
    return false;
  };

  const skipSpaces = () => {
    while (i < n && (script[i] === ' ' || script[i] === '\t')) i++;
  };

  const parseAddress = (): boolean => {
    skipSpaces();
    if (i >= n) return false;
    const ch = script[i];
    if (ch >= '0' && ch <= '9') {
      while (i < n && script[i] >= '0' && script[i] <= '9') i++;
      if (i < n && (script[i] === '~' || script[i] === '+')) {
        i++;
        while (i < n && script[i] >= '0' && script[i] <= '9') i++;
      }
      return true;
    }
    if (ch === '$') { i++; return true; }
    if (ch === '/') {
      i++;
      skipDelimited('/', true);
      while (i < n && (script[i] === 'I' || script[i] === 'M')) i++;
      return true;
    }
    if (ch === '\\' && i + 1 < n && script[i + 1] !== '\n') {
      const delim = script[i + 1];
      i += 2;
      skipDelimited(delim, true);
      while (i < n && (script[i] === 'I' || script[i] === 'M')) i++;
      return true;
    }
    return false;
  };

  const readFilenameToEol = (): string => {
    skipSpaces();
    const start = i;
    while (i < n && script[i] !== '\n') i++;
    return script.slice(start, i).trim();
  };

  while (i < n) {
    while (i < n && /[\s;{}]/.test(script[i])) i++;
    if (i >= n) break;
    if (script[i] === '#') {
      while (i < n && script[i] !== '\n') i++;
      continue;
    }
    if (parseAddress()) {
      skipSpaces();
      if (i < n && script[i] === ',') {
        i++;
        parseAddress();
      }
    }
    skipSpaces();
    while (i < n && script[i] === '!') { i++; skipSpaces(); }
    if (i >= n) break;
    const cmd = script[i];
    if (cmd === ';' || cmd === '\n' || cmd === '{' || cmd === '}') { i++; continue; }

    if (cmd === 's' || cmd === 'y') {
      i++;
      if (i >= n || script[i] === '\n') continue;
      const delim = script[i++];
      skipDelimited(delim, cmd === 's');
      skipDelimited(delim, false);
      if (cmd === 's') {
        let sawW = false;
        while (i < n && /[a-zA-Z0-9]/.test(script[i])) {
          const f = script[i++];
          if (f === 'e' || f === 'E') ops.hasExec = true;
          if (f === 'w' || f === 'W') { sawW = true; break; }
        }
        if (sawW) {
          const target = readFilenameToEol();
          ops.writeFiles.push(target || '(unknown)');
        }
      }
      continue;
    }
    if (cmd === 'e') {
      i++;
      if (i >= n || /[\s;}\n]/.test(script[i])) ops.hasExec = true;
      while (i < n && script[i] !== '\n' && script[i] !== ';' && script[i] !== '}') i++;
      continue;
    }
    if (cmd === 'r' || cmd === 'R') {
      i++;
      const target = readFilenameToEol();
      if (target) ops.readFiles.push(target);
      continue;
    }
    if (cmd === 'w' || cmd === 'W') {
      i++;
      const target = readFilenameToEol();
      ops.writeFiles.push(target || '(unknown)');
      continue;
    }
    if (cmd === 'a' || cmd === 'i' || cmd === 'c') {
      i++;
      while (i < n) {
        if (script[i] === '\\' && script[i + 1] === '\n') { i += 2; continue; }
        if (script[i] === '\n') { i++; break; }
        i++;
      }
      continue;
    }
    if (cmd === 'b' || cmd === 't' || cmd === 'T' || cmd === ':') {
      i++;
      while (i < n && script[i] !== '\n' && script[i] !== ';' && script[i] !== '}') i++;
      continue;
    }
    i++;
  }
  return ops;
}

function sedScriptHasFileOrExecOps(script: string): boolean {
  const ops = parseSedScriptOps(script);
  return ops.hasExec || ops.readFiles.length > 0 || ops.writeFiles.length > 0;
}

interface AwkProgramOps {
  hasSystem: boolean;
  hasPipeExec: boolean;
  hasExternalRead: boolean;
  writeTargets: string[];
  hasUnknownWrite: boolean;
}

/** 逐字符扫描 awk 程序，精准区分比较运算符（NR > 10、length($0) > 120、>=）与 print/printf 文件重定向、管道及 system() */
function inspectAwkProgram(program: string): AwkProgramOps {
  const ops: AwkProgramOps = {
    hasSystem: false,
    hasPipeExec: false,
    hasExternalRead: false,
    writeTargets: [],
    hasUnknownWrite: false,
  };
  const n = program.length;
  let i = 0;
  let inPrint = false;
  let printParenDepth = 0;
  let prevTokKind: 'op' | 'val' = 'op';
  let prevWasPipe = false;

  const readQuoted = (): string => {
    let val = '';
    i++; // skip opening "
    while (i < n) {
      const c = program[i];
      if (c === '\\' && i + 1 < n) { val += program[i + 1]; i += 2; continue; }
      if (c === '"') { i++; break; }
      val += c;
      i++;
    }
    return val;
  };

  while (i < n) {
    const ch = program[i];
    if (ch === ' ' || ch === '\t' || ch === '\r') { i++; continue; }
    if (ch === '\n') {
      inPrint = false;
      printParenDepth = 0;
      prevTokKind = 'op';
      prevWasPipe = false;
      i++;
      continue;
    }
    if (ch === '#') {
      while (i < n && program[i] !== '\n') i++;
      continue;
    }
    if (ch === '"') {
      readQuoted();
      prevTokKind = 'val';
      prevWasPipe = false;
      continue;
    }
    if (ch === '/' && prevTokKind === 'op') {
      i++;
      let inClass = false;
      while (i < n) {
        const c = program[i];
        if (c === '\\' && i + 1 < n) { i += 2; continue; }
        if (!inClass && c === '[') { inClass = true; i++; continue; }
        if (inClass && c === ']') { inClass = false; i++; continue; }
        if (!inClass && c === '/') { i++; break; }
        if (c === '\n') break;
        i++;
      }
      prevTokKind = 'val';
      prevWasPipe = false;
      continue;
    }
    if (/[A-Za-z_]/.test(ch)) {
      const start = i;
      while (i < n && /[A-Za-z0-9_]/.test(program[i])) i++;
      const word = program.slice(start, i);
      let k = i;
      while (k < n && (program[k] === ' ' || program[k] === '\t')) k++;
      if (word === 'system' && program[k] === '(') {
        ops.hasSystem = true;
      } else if (word === 'print' || word === 'printf') {
        inPrint = true;
        printParenDepth = 0;
        prevTokKind = 'op';
        prevWasPipe = false;
        continue;
      } else if (word === 'getline') {
        if (prevWasPipe) ops.hasPipeExec = true;
        if (program[k] === '<') ops.hasExternalRead = true;
      }
      prevTokKind = 'val';
      prevWasPipe = false;
      continue;
    }
    if (ch === ';' || ch === '}' || ch === '{') {
      inPrint = false;
      printParenDepth = 0;
      prevTokKind = 'op';
      prevWasPipe = false;
      i++;
      continue;
    }
    if (ch === '(') {
      if (inPrint) printParenDepth++;
      prevTokKind = 'op';
      prevWasPipe = false;
      i++;
      continue;
    }
    if (ch === ')') {
      if (inPrint && printParenDepth > 0) printParenDepth--;
      prevTokKind = 'val';
      prevWasPipe = false;
      i++;
      continue;
    }
    if (ch === '|' && program[i + 1] === '|') {
      i += 2;
      prevTokKind = 'op';
      prevWasPipe = false;
      continue;
    }
    if (ch === '|') {
      if (inPrint && printParenDepth === 0) ops.hasPipeExec = true;
      i += program[i + 1] === '&' ? 2 : 1;
      prevTokKind = 'op';
      prevWasPipe = true;
      continue;
    }
    if (ch === '>' && program[i + 1] === '=') {
      i += 2;
      prevTokKind = 'op';
      prevWasPipe = false;
      continue;
    }
    if (ch === '>' && inPrint && printParenDepth === 0) {
      i += program[i + 1] === '>' ? 2 : 1;
      while (i < n && (program[i] === ' ' || program[i] === '\t')) i++;
      if (i < n && program[i] === '"') {
        ops.writeTargets.push(readQuoted());
      } else {
        ops.hasUnknownWrite = true;
      }
      prevTokKind = 'val';
      prevWasPipe = false;
      continue;
    }
    if (/[0-9.$]/.test(ch)) {
      prevTokKind = 'val';
      prevWasPipe = false;
      i++;
      continue;
    }
    prevTokKind = 'op';
    prevWasPipe = false;
    i++;
  }
  return ops;
}

function awkProgramHasExternalOps(program: string): boolean {
  const ops = inspectAwkProgram(program);
  return ops.hasSystem || ops.hasPipeExec || ops.hasExternalRead || ops.hasUnknownWrite || ops.writeTargets.length > 0;
}

function isReadonlyGitSubcommand(sub: string, subArgs: string[]): boolean {
  if (!sub) return true;
  if (ALWAYS_READONLY_GIT_SUBS.has(sub)) return true;
  if (sub === 'branch') {
    const mutating = subArgs.some(a =>
      a === '-d' || a === '-D' || a === '-m' || a === '-M' || a === '-c' || a === '-C' || a === '-f'
      || a === '--delete' || a === '--move' || a === '--copy' || a === '--force'
      || a === '--set-upstream-to' || a.startsWith('--set-upstream-to=')
      || a === '--unset-upstream' || a === '--edit-description' || a === '--track',
    );
    if (mutating) return false;
    const listQuery = subArgs.some(a =>
      a === '-l' || a === '--list' || a === '-a' || a === '--all' || a === '-r' || a === '--remotes'
      || a === '--show-current' || a === '--contains' || a === '--no-contains'
      || a === '--merged' || a === '--no-merged' || a === '--points-at' || a.startsWith('--sort'),
    );
    const positionals = subArgs.filter(a => a !== '--' && !a.startsWith('-'));
    return listQuery || positionals.length === 0;
  }
  if (sub === 'tag') {
    const mutating = subArgs.some(a =>
      a === '-a' || a === '-s' || a === '-u' || a === '-d' || a === '-f' || a === '-m' || a === '-F'
      || a === '--annotate' || a === '--sign' || a === '--delete' || a === '--force'
      || a === '--message' || a.startsWith('--message=') || a === '--file' || a.startsWith('--file='),
    );
    if (mutating) return false;
    const listQuery = subArgs.some(a =>
      a === '-l' || a === '--list' || a === '-v' || a === '--verify' || a === '-n' || /^-n\d+$/.test(a)
      || a === '--contains' || a === '--no-contains' || a === '--merged' || a === '--no-merged'
      || a === '--points-at' || a.startsWith('--sort') || a.startsWith('--format'),
    );
    const positionals = subArgs.filter(a => a !== '--' && !a.startsWith('-'));
    return listQuery || positionals.length === 0;
  }
  if (sub === 'stash') {
    const firstPos = subArgs.find(a => !a.startsWith('-'))?.toLowerCase();
    return firstPos === 'list' || firstPos === 'show';
  }
  if (sub === 'apply') {
    return subArgs.some(a => a === '--check' || a === '--stat' || a === '--numstat' || a === '--summary');
  }
  if (sub === 'config') {
    return subArgs.some(a => a === '--get' || a === '--get-all' || a === '--get-regexp' || a === '-l' || a === '--list' || a === '--show-origin');
  }
  if (sub === 'remote') {
    const firstPos = subArgs.find(a => !a.startsWith('-'))?.toLowerCase();
    return !firstPos || firstPos === 'show' || firstPos === 'get-url';
  }
  return false;
}

/** 找出已知只读文本检索/脚本/测试命令中属于「模式/分隔符/表达式/HTTP元数据/内联代码」而非文件路径的参数下标 */
function nonPathPatternArgIndices(tokens: string[], bin: string): Set<number> {
  const skip = new Set<number>();
  if (bin === 'echo' || bin === 'printf' || bin === 'tr') {
    for (let i = 1; i < tokens.length; i++) skip.add(i);
    return skip;
  }
  if (bin === 'export' || bin === 'local' || bin === 'readonly' || bin === 'declare' || bin === 'typeset') {
    for (let i = 1; i < tokens.length; i++) {
      if (tokens[i].includes('=')) skip.add(i);
    }
    return skip;
  }
  if (bin === 'find') {
    for (let i = 1; i < tokens.length; i++) {
      if (/^-(?:i?name|i?path|i?regex)$/.test(tokens[i])) skip.add(++i);
    }
    return skip;
  }
  if (bin === 'cut' || bin === 'paste') {
    for (let i = 1; i < tokens.length; i++) {
      const t = tokens[i];
      if (t === '--') break;
      if (t === '-d' || t === '--delimiter' || t === '--delimiters') {
        if (i + 1 < tokens.length) skip.add(++i);
      } else if (/^-d.+/.test(t) || t.startsWith('--delimiter=') || t.startsWith('--delimiters=')) {
        skip.add(i);
      }
    }
    return skip;
  }
  if (bin === 'sort' || bin === 'join') {
    for (let i = 1; i < tokens.length; i++) {
      const t = tokens[i];
      if (t === '--') break;
      if (t === '-t' || t === '--field-separator') {
        if (i + 1 < tokens.length) skip.add(++i);
      } else if (/^-t.+/.test(t) || t.startsWith('--field-separator=')) {
        skip.add(i);
      }
    }
    return skip;
  }
  if (bin === 'column') {
    for (let i = 1; i < tokens.length; i++) {
      const t = tokens[i];
      if (t === '--') break;
      if (t === '-s' || t === '--separator') {
        if (i + 1 < tokens.length) skip.add(++i);
      } else if (t.startsWith('--separator=')) {
        skip.add(i);
      }
    }
    return skip;
  }
  if (bin === 'jq' || bin === 'yq') {
    let hasFileFilter = false;
    let firstPositional = -1;
    let afterDoubleDash = false;
    for (let i = 1; i < tokens.length; i++) {
      const t = tokens[i];
      if (!afterDoubleDash && t === '--') { afterDoubleDash = true; continue; }
      if (!afterDoubleDash && (t === '-f' || t === '--from-file')) { hasFileFilter = true; i++; continue; }
      if (!afterDoubleDash && (t === '--arg' || t === '--argjson' || t === '--slurpfile' || t === '--rawfile')) {
        if (i + 1 < tokens.length) skip.add(++i);
        if ((t === '--arg' || t === '--argjson') && i + 1 < tokens.length) skip.add(++i);
        else if (i + 1 < tokens.length) i++;
        continue;
      }
      if (!afterDoubleDash && t.startsWith('-')) continue;
      if (firstPositional < 0) firstPositional = i;
    }
    if (!hasFileFilter && firstPositional > 0) skip.add(firstPositional);
    return skip;
  }
  if (bin === 'grep' || bin === 'rg' || bin === 'egrep' || bin === 'fgrep') {
    let hasExplicitPattern = false;
    let firstPositional = -1;
    let afterDoubleDash = false;
    for (let i = 1; i < tokens.length; i++) {
      const t = tokens[i];
      if (!afterDoubleDash && t === '--') { afterDoubleDash = true; continue; }
      if (!afterDoubleDash && (t === '-e' || t === '--regexp')) {
        hasExplicitPattern = true;
        if (i + 1 < tokens.length) skip.add(++i);
        continue;
      }
      if (!afterDoubleDash && (t === '-f' || t === '--file')) {
        hasExplicitPattern = true;
        i++;
        continue;
      }
      if (!afterDoubleDash && (t === '-g' || t === '--glob' || t === '--iglob' || t === '--exclude' || t === '--include' || t === '--exclude-dir')) {
        if (i + 1 < tokens.length) skip.add(++i);
        continue;
      }
      if (!afterDoubleDash && /^-(?:m|A|B|C|t|T|j|M|d)$/.test(t)) { i++; continue; }
      if (!afterDoubleDash && (t.startsWith('--regexp=') || t.startsWith('-e='))) {
        hasExplicitPattern = true;
        skip.add(i);
        continue;
      }
      if (!afterDoubleDash && /^(?:--glob=|--iglob=|--exclude=|--include=|--exclude-dir=|-g.+)/.test(t)) {
        skip.add(i);
        continue;
      }
      if (!afterDoubleDash && t.startsWith('-')) continue;
      if (firstPositional < 0) firstPositional = i;
    }
    if (!hasExplicitPattern && firstPositional > 0) skip.add(firstPositional);
    return skip;
  }
  if (bin === 'sed') {
    let hasExplicitScript = false;
    let firstPositional = -1;
    let afterDoubleDash = false;
    for (let i = 1; i < tokens.length; i++) {
      const t = tokens[i];
      if (!afterDoubleDash && t === '--') { afterDoubleDash = true; continue; }
      if (!afterDoubleDash && (t === '-e' || t === '--expression')) {
        hasExplicitScript = true;
        if (i + 1 < tokens.length && !sedScriptHasFileOrExecOps(tokens[i + 1])) skip.add(i + 1);
        i++;
        continue;
      }
      if (!afterDoubleDash && (t === '-f' || t === '--file')) {
        hasExplicitScript = true;
        i++;
        continue;
      }
      if (!afterDoubleDash && (t === '-i' || t === '-I')) {
        if (i + 1 < tokens.length && tokens[i + 1] === '') i++;
        continue;
      }
      if (!afterDoubleDash && t.startsWith('-')) continue;
      if (firstPositional < 0) firstPositional = i;
    }
    if (!hasExplicitScript && firstPositional > 0 && !sedScriptHasFileOrExecOps(tokens[firstPositional])) {
      skip.add(firstPositional);
    }
    return skip;
  }
  if (bin === 'awk' || bin === 'gawk' || bin === 'mawk' || bin === 'nawk') {
    let hasFileScript = false;
    let firstPositional = -1;
    let afterDoubleDash = false;
    for (let i = 1; i < tokens.length; i++) {
      const t = tokens[i];
      if (!afterDoubleDash && t === '--') { afterDoubleDash = true; continue; }
      if (!afterDoubleDash && (t === '-f' || t === '--file')) {
        hasFileScript = true;
        i++;
        continue;
      }
      if (!afterDoubleDash && (t === '-F' || t === '-v')) {
        if (i + 1 < tokens.length) skip.add(++i);
        continue;
      }
      if (!afterDoubleDash && (/^-F.+/.test(t) || /^-v.+/.test(t))) {
        skip.add(i);
        continue;
      }
      if (!afterDoubleDash && t.startsWith('-')) continue;
      if (firstPositional < 0) firstPositional = i;
    }
    if (!hasFileScript && firstPositional > 0 && !awkProgramHasExternalOps(tokens[firstPositional])) {
      skip.add(firstPositional);
    }
    return skip;
  }
  if (bin === 'curl') {
    for (let i = 1; i < tokens.length; i++) {
      const t = tokens[i];
      if (t === '--') break;
      if (t === '-H' || t === '--header' || t === '-X' || t === '--request' || t === '-A' || t === '--user-agent' || t === '-e' || t === '--referer' || t === '-b' || t === '--cookie') {
        if (i + 1 < tokens.length) skip.add(++i);
        continue;
      }
      if (/^--(?:header|request|user-agent|referer|cookie)=/.test(t)) { skip.add(i); continue; }
      if (t === '-d' || t === '--data' || t === '--data-raw' || t === '--data-binary' || t === '--data-urlencode') {
        const nextVal = tokens[i + 1] ?? '';
        if (i + 1 < tokens.length && !nextVal.trim().replace(/^['"]/, '').startsWith('@')) skip.add(++i);
        continue;
      }
      if (/^--data(?:-[a-z]+)?=/.test(t)) {
        const val = t.slice(t.indexOf('=') + 1).trim().replace(/^['"]/, '');
        if (!val.startsWith('@')) skip.add(i);
      }
    }
    return skip;
  }
  if (bin === 'wget') {
    for (let i = 1; i < tokens.length; i++) {
      const t = tokens[i];
      if (t === '--') break;
      if (t === '--header' || t === '-U' || t === '--user-agent' || t === '--post-data') {
        if (i + 1 < tokens.length) skip.add(++i);
      } else if (/^--(?:header|user-agent|post-data)=/.test(t)) {
        skip.add(i);
      }
    }
    return skip;
  }
  if (bin === 'git') {
    const { sub, subArgs } = parseGitSubcommand(tokens.slice(1));
    const subOffset = tokens.length - subArgs.length;
    if (sub === 'grep') {
      const innerSkip = nonPathPatternArgIndices(['grep', ...subArgs], 'grep');
      for (const idx of innerSkip) skip.add(subOffset + idx - 1);
    } else if (sub === 'log' || sub === 'show' || sub === 'diff') {
      for (let i = subOffset; i < tokens.length; i++) {
        const t = tokens[i];
        if (t === '-S' || t === '-G' || t === '--grep') {
          if (i + 1 < tokens.length) skip.add(++i);
        } else if (t.startsWith('--grep=') || t.startsWith('-S') || t.startsWith('-G')) {
          if (t.startsWith('--grep=')) skip.add(i);
        }
      }
    }
    return skip;
  }
  if (TEST_RUNNER_BINS.has(bin) || isAllowlistedScriptInterpreter(bin)) {
    for (let i = 1; i < tokens.length; i++) {
      const t = tokens[i];
      if (
        t === '-t' || t === '--testNamePattern' || t === '--test-name-pattern'
        || t === '--grep' || t === '-run' || t === '--run' || t === '-k'
      ) {
        if (i + 1 < tokens.length) skip.add(++i);
      } else if (/^--(?:testNamePattern|test-name-pattern|grep|run)=/.test(t) || /^-(?:run|k|t)=/.test(t)) {
        skip.add(i);
      }
    }
  }
  if (SCRIPT_DELETE_INTERPRETERS.has(bin) || isAllowlistedScriptInterpreter(bin) || detectScriptRunnerBin(tokens)) {
    for (let i = 1; i < tokens.length; i++) {
      const t = tokens[i];
      if (t === '--') break;
      if (t === '-e' || t === '--eval' || t === '-c' || t === '-p' || t === '-pe' || (bin === 'deno' && t === 'eval')) {
        if (i + 1 < tokens.length) skip.add(++i);
        break;
      }
      if (t.startsWith('--eval=')) {
        skip.add(i);
        break;
      }
    }
  }
  return skip;
}

/** 从命令 tokens 中抽取像文件路径的候选参数（含粘连重定向 </path、粘连短参数 -f/path、-sT/path、dd if=、curl file:// 等） */
function extractPathLikeTokens(tokens: string[], bin = ''): string[] {
  const out: string[] = [];
  const patternSkip = bin ? nonPathPatternArgIndices(tokens, bin) : new Set<number>();
  const pushIfPath = (candidate: string) => {
    const c = candidate.trim().replace(/^['"]|['"]$/g, '');
    if (!c || JS_ENV_EXPR_ALLOWLIST.test(c) || NON_FILE_URL_RE.test(c)) return;
    if (c.startsWith('file://')) {
      out.push(c.slice('file://'.length));
      return;
    }
    if (
      c.startsWith('/')
      || c.startsWith('~/')
      || c === '~'
      || c.startsWith('$HOME')
      || c.startsWith('${HOME}')
      || c.startsWith('../')
      || c === '..'
      || c.includes('/../')
      || c.includes('.env')
      || c.includes('.ssh')
      || c.includes('.aws')
      || c.includes('.claude')
      || c.includes('.codex')
      || c.includes('.gemini')
      || c.includes('.gnupg')
      || c.includes('.kube')
      || c.includes('.docker')
      || c.includes('.config')
      || /(?:^|\/)library(?:\/|$)/i.test(c)
      || c.includes('.npmrc')
      || c.includes('.pypirc')
      || c.includes('.netrc')
      || c.includes('.git-credentials')
      || c.includes('.zsh_history')
      || c.includes('.bash_history')
      || c.includes('.pgpass')
      || c.includes('.vault-token')
      || c.includes('id_rsa')
      || c.includes('id_ed25519')
      || /\.(pem|key|p8|p12|pfx|keystore|jks)$/i.test(c)
      || /credentials\.(json|toml)|oauth_creds\.json|service[-_]?account|secret/i.test(c)
    ) {
      out.push(c);
    }
  };

  for (let i = 1; i < tokens.length; i++) {
    if (patternSkip.has(i)) continue;
    let tok = tokens[i];
    if (!tok || tok === '-' || tok === '--') continue;
    if (tok.startsWith('<') && !tok.startsWith('<<') && !tok.startsWith('<(')) {
      tok = tok.slice(1);
      if (!tok) continue;
    }
    const eqIdx = tok.indexOf('=');
    if (eqIdx > 0 && (tok.startsWith('-') || /^(?:if|of)$/i.test(tok.slice(0, eqIdx)))) {
      pushIfPath(tok.slice(eqIdx + 1));
      continue;
    }
    // 处理短参数及组合短参数粘连路径（如 `grep -f/etc/hosts`、`curl -sT/etc/passwd`）
    const shortGlued = /^-[A-Za-z]+(\/|~|\$HOME|\$\{HOME\}|\.\.)(.*)$/.exec(tok);
    if (shortGlued) {
      pushIfPath(shortGlued[1] + shortGlued[2]);
      continue;
    }
    if (tok.startsWith('-')) continue;
    pushIfPath(tok);
  }
  return out;
}

/** 仅在已批方案有文件清单时收紧 Shell：只放行能静态判定的读取和定向写入。 */
function scopedCommandAllowed(command: string, canWrite: (path: string) => boolean): boolean {
  // 引擎可能额外包一层登录 shell。仍逐段核对每个读操作和写目标，不把整个管道当作一次授权。
  const launch = tokenizeSegment(command);
  const body = launch.length === 3 && /^\/bin\/(?:zsh|bash|sh)$/.test(launch[0]) && /^-l?c$/.test(launch[1])
    && !extractTopLevelSubstitutions(command).length && splitShellSegmentsWithPipelines(command).segments.length === 1
    ? launch[2] : command;
  const { segments, substitutions } = splitShellSegmentsWithPipelines(body);
  return !substitutions.length && segments.length > 0 && segments.every(segment =>
    segment.followedBy !== 'bg' && scopedSegmentAllowed(segment.text, canWrite));
}

function scopedSegmentAllowed(command: string, canWrite: (path: string) => boolean): boolean {
  if (/[\n\r;&|`$(){}*?\[\]\\<~]/.test(command)) return false;
  const parts = command.split(/>>?/);
  if (parts.length > 2 || parts.some(part => /['"]/.test(part.replace(/'[^']*'|"[^"]*"/g, '')))) return false;
  if (parts.length === 2) {
    const target = tokenizeSegment(parts[1]);
    if (target.length !== 1 || (target[0] !== '/dev/null' && !canWrite(target[0]))) return false;
  }
  const tokens = tokenizeSegment(parts[0]);
  if (tokens[0] === 'rtk' && ['ls', 'grep', 'git', 'wc', 'read', 'diff'].includes(tokens[1])) tokens.shift();
  const [bin, ...args] = tokens;
  if (bin === 'touch' || bin === 'tee') {
    if (bin === 'tee' && args[0] === '-a') args.shift();
    if (args[0] === '--') args.shift();
    return args.length > 0 && args.every(p => !p.startsWith('-') && canWrite(p));
  }
  if (bin === 'cp' && args.length === 2 && args.every(a => !a.startsWith('-'))) return canWrite(args[1]);
  if (bin === 'git') return ['status', 'diff', 'show', 'log', 'ls-files', 'rev-parse'].includes(args[0])
    && args.every(a => !a.startsWith('--') || /^(?:--|--(?:short|stat|name-only|name-status|oneline|cached|staged|check|no-color|no-ext-diff))$/.test(a));
  if (bin === 'rg' && args.some(a => a.startsWith('--pre'))) return false;
  return ['pwd', 'ls', 'cat', 'head', 'tail', 'wc', 'grep', 'rg', 'echo', 'printf', 'true', 'false'].includes(bin)
    || (bin === 'read' && command.startsWith('rtk read '));
}

interface ExtractedHeredoc {
  id: number;
  marker: string;
  quoted: boolean;
  delimiter: string;
  content: string;
}

interface ParsedShellHeredocs {
  shellScript: string;
  heredocs: Map<number, ExtractedHeredoc>;
  markerPrefix: string;
  malformed?: boolean;
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * POSIX 语义多行 Heredoc 提取器：
 * - 支持任意行（前置 `T=$(mktemp -d)` / `cd ... &&` / `set -e` / 后置 `node --test "$T/a.test.mjs"` / 管道 / 多段 heredoc）；
 * - 正确跳过单双引号、注释 `#`、算术扩展 `$((1<<2))` 与 here-string `<<<`；
 * - 未闭合或非法定界符按 malformed 失败关闭，绝不吞掉后续命令或把脚本正文误当 shell 命令。
 */
function parseShellHeredocs(rawCommand: string): ParsedShellHeredocs {
  const normalized = rawCommand.replace(/\r\n/g, '\n');
  if (!normalized.includes('<<')) {
    return { shellScript: normalized, heredocs: new Map(), markerPrefix: '' };
  }
  let markerPrefix = '\x00ARMILHDOC';
  while (normalized.includes(markerPrefix)) markerPrefix += '_';

  const lines = normalized.split('\n');
  const outLines: string[] = [];
  const heredocs = new Map<number, ExtractedHeredoc>();
  let nextId = 0;
  let quote: '"' | "'" | null = null;
  let lineIdx = 0;
  let pending: Array<{ id: number; marker: string; stripTabs: boolean; quoted: boolean; delimiter: string }> = [];

  while (lineIdx < lines.length) {
    let curLine = lines[lineIdx++];
    let rebuilt = '';
    for (let i = 0; i < curLine.length; i++) {
      const ch = curLine[i];
      const next = curLine[i + 1];
      if (quote === "'") {
        if (ch === "'") quote = null;
        rebuilt += ch;
        continue;
      }
      if (quote === '"') {
        if (ch === '\\') {
          if (i + 1 === curLine.length && lineIdx < lines.length) {
            curLine = curLine.slice(0, -1) + lines[lineIdx++];
            i--;
            continue;
          }
          if (next !== undefined) {
            rebuilt += ch + next;
            i++;
            continue;
          }
        }
        if (ch === '"') quote = null;
        rebuilt += ch;
        continue;
      }
      // 顶层注释 `#`：跳过至行尾，防止注释中的引号/<< 干扰后续行
      if (ch === '#' && (i === 0 || /[\s;&|()]/.test(curLine[i - 1]))) {
        rebuilt += curLine.slice(i);
        break;
      }
      if (ch === '\\') {
        if (i + 1 === curLine.length && lineIdx < lines.length) {
          curLine = curLine.slice(0, -1) + lines[lineIdx++];
          i--;
          continue;
        }
        if (next !== undefined) {
          rebuilt += ch + next;
          i++;
          continue;
        }
      }
      if (ch === "'" || ch === '"') {
        quote = ch;
        rebuilt += ch;
        continue;
      }
      // 跳过 $(( ... )) 与 (( ... )) 算术表达式（避免 1<<2 位移误当 heredoc）
      if ((ch === '$' && next === '(' && curLine[i + 2] === '(') || (ch === '(' && next === '(')) {
        const startOffset = ch === '$' ? 3 : 2;
        let depth = 2;
        let j = i + startOffset;
        let iq: '"' | "'" | null = null;
        while (j < curLine.length && depth > 0) {
          const c = curLine[j];
          if (iq === "'") { if (c === "'") iq = null; }
          else if (iq === '"') { if (c === '\\') j++; else if (c === '"') iq = null; }
          else if (c === '\\') j++;
          else if (c === "'" || c === '"') iq = c;
          else if (c === '(') depth++;
          else if (c === ')') depth--;
          j++;
        }
        if (depth === 0) {
          rebuilt += curLine.slice(i, j);
          i = j - 1;
          continue;
        }
      }
      // 跳过单行内闭合的 $(...) / <(...) / >(...)（跨行 $(node - <<'EOF' ...) 保留给下面继续提取 heredoc）
      if ((ch === '$' || ch === '<' || ch === '>') && next === '(') {
        let depth = 1;
        let j = i + 2;
        let iq: '"' | "'" | null = null;
        while (j < curLine.length && depth > 0) {
          const c = curLine[j];
          if (iq === "'") { if (c === "'") iq = null; }
          else if (iq === '"') { if (c === '\\') j++; else if (c === '"') iq = null; }
          else if (c === '\\') j++;
          else if (c === "'" || c === '"') iq = c;
          else if (c === '(') depth++;
          else if (c === ')') depth--;
          j++;
        }
        if (depth === 0) {
          rebuilt += curLine.slice(i, j);
          i = j - 1;
          continue;
        }
      }
      // 跳过 <<< here-string
      if (ch === '<' && next === '<' && curLine[i + 2] === '<') {
        rebuilt += '<<<';
        i += 2;
        continue;
      }
      // 提取 << 或 <<- heredoc
      if (ch === '<' && next === '<') {
        let j = i + 2;
        let stripTabs = false;
        if (curLine[j] === '-') { stripTabs = true; j++; }
        while (j < curLine.length && (curLine[j] === ' ' || curLine[j] === '\t')) j++;
        if (j >= curLine.length) {
          return { shellScript: normalized, heredocs, markerPrefix, malformed: true };
        }
        let quoted = false;
        let delim = '';
        while (j < curLine.length && !/[\s>|;&()]/.test(curLine[j])) {
          const dc = curLine[j];
          if (dc === "'" || dc === '"') {
            quoted = true;
            j++;
            let closedQ = false;
            while (j < curLine.length) {
              if (dc === '"' && curLine[j] === '\\' && j + 1 < curLine.length) {
                delim += curLine[j + 1];
                j += 2;
                continue;
              }
              if (curLine[j] === dc) {
                closedQ = true;
                j++;
                break;
              }
              delim += curLine[j++];
            }
            if (!closedQ) {
              return { shellScript: normalized, heredocs, markerPrefix, malformed: true };
            }
            continue;
          }
          if (dc === '\\' && j + 1 < curLine.length) {
            quoted = true;
            delim += curLine[j + 1];
            j += 2;
            continue;
          }
          delim += curLine[j++];
        }
        if (!delim || !/^[A-Za-z0-9_.:-]+$/.test(delim)) {
          return { shellScript: normalized, heredocs, markerPrefix, malformed: true };
        }
        const id = nextId++;
        const marker = `${markerPrefix}${id}\x00`;
        rebuilt += ` ${marker} `;
        pending.push({ id, marker, stripTabs, quoted, delimiter: delim });
        i = j - 1;
        continue;
      }
      rebuilt += ch;
    }

    outLines.push(rebuilt);
    if (pending.length > 0 && quote === null) {
      const toConsume = pending;
      pending = [];
      for (const spec of toConsume) {
        const bodyLines: string[] = [];
        let closed = false;
        while (lineIdx < lines.length) {
          const rawBodyLine = lines[lineIdx++];
          const compareLine = spec.stripTabs ? rawBodyLine.replace(/^\t+/, '') : rawBodyLine;
          if (compareLine === spec.delimiter) {
            closed = true;
            break;
          }
          bodyLines.push(rawBodyLine);
        }
        if (!closed) {
          return { shellScript: normalized, heredocs, markerPrefix, malformed: true };
        }
        heredocs.set(spec.id, {
          id: spec.id,
          marker: spec.marker,
          quoted: spec.quoted,
          delimiter: spec.delimiter,
          content: bodyLines.join('\n'),
        });
      }
    }
  }

  if (pending.length > 0) {
    return { shellScript: normalized, heredocs, markerPrefix, malformed: true };
  }
  return { shellScript: outLines.join('\n'), heredocs, markerPrefix };
}

/** 识别直接或经 npx / pnpm exec / uv run / poetry run / pipenv run / conda run 包装的允许脚本解释器 */
function detectScriptRunnerBin(tokens: string[]): string | null {
  if (!tokens.length) return null;
  const head = (tokens[0] ?? '').split('/').pop()?.toLowerCase() ?? '';
  const args = tokens.slice(1);
  if (isAllowlistedScriptInterpreter(head)) {
    return head;
  }
  if (head === 'npx') {
    let i = 0;
    while (i < args.length && args[i].startsWith('-')) {
      if ((args[i] === '-p' || args[i] === '--package' || args[i] === '-c' || args[i] === '--call') && i + 1 < args.length) {
        i += 2;
        continue;
      }
      i++;
    }
    const sub = (args[i] ?? '').split('/').pop()?.toLowerCase() ?? '';
    if (isAllowlistedScriptInterpreter(sub)) return sub;
  }
  if (head === 'pnpm' || head === 'yarn') {
    let i = 0;
    while (i < args.length && args[i].startsWith('-')) {
      if ((args[i] === '--filter' || args[i] === '-F' || args[i] === '-C' || args[i] === '--dir') && i + 1 < args.length) {
        i += 2;
        continue;
      }
      i++;
    }
    if (args[i] === 'exec' || args[i] === 'dlx' || args[i] === 'run') i++;
    const sub = (args[i] ?? '').split('/').pop()?.toLowerCase() ?? '';
    if (isAllowlistedScriptInterpreter(sub)) return sub;
  }
  if ((head === 'uv' || head === 'poetry' || head === 'pipenv' || head === 'conda') && args[0] === 'run') {
    let i = 1;
    while (i < args.length && args[i].startsWith('-')) {
      if ((args[i] === '--with' || args[i] === '-p' || args[i] === '--python' || args[i] === '-n' || args[i] === '--name' || args[i] === '--prefix' || args[i] === '--directory') && i + 1 < args.length) {
        i += 2;
        continue;
      }
      i++;
    }
    const sub = (args[i] ?? '').split('/').pop()?.toLowerCase() ?? '';
    if (isAllowlistedScriptInterpreter(sub)) return sub;
  }
  return null;
}

/** 判断绝对路径字面量是真实操作系统路径而非 HTTP API 路由（如 `/steward/mandates/`、`/verify`、`/api/v1/health`） */
function isLikelyAbsoluteFsPath(
  val: string,
  rootHints: ReadonlySet<string>,
  home: string,
  worktree: string,
  protectedDirs?: readonly string[],
): boolean {
  if (!val.startsWith('/') || val === '/') return false;
  if (isSensitiveCredentialPath(val)) return true;
  if (val.includes('/../') || val.endsWith('/..')) return true;
  const m = /^\/([^/]+)(?:\/([^/]+))?/.exec(val);
  if (!m) return false;
  const firstSeg = m[1];
  const secondSeg = m[2];
  const firstLower = firstSeg.toLowerCase();
  if (rootHints.has(normCase(`/${firstSeg}`))) {
    // 针对 macOS 大小写不敏感的 `/Users`：小写 `/users` 或 `/users/123` 多为 REST 路由，仅当大写 `/Users/...` 或实际目录存在或落在已知路径前缀时按 FS 路径判定
    if (firstLower === 'users' && firstSeg !== 'Users') {
      if (!secondSeg) return false;
      const candidateRoot = `/Users/${secondSeg}`;
      if (isWithinDir(resolve(val), resolve(home)) || isWithinDir(resolve(val), resolve(worktree))) return true;
      if (protectedDirs?.some(d => d && isWithinDir(resolve(val), resolve(d)))) return true;
      return existsSync(candidateRoot);
    }
    return true;
  }
  if (firstLower === 'users') {
    if (firstSeg === 'Users' && Boolean(secondSeg)) return true;
    return Boolean(secondSeg) && existsSync(`/Users/${secondSeg}`);
  }
  if (KNOWN_OS_ROOT_SEGMENTS.has(firstLower)) {
    // 敏感根目录即使无二级段也拦；其余常见目录名（如 `/var`、`/tmp`）需二级段或真实存在
    if (firstLower === 'etc' || firstLower === 'root' || firstLower === 'proc' || firstLower === 'dev' || firstLower === 'system' || firstLower === 'library') {
      return true;
    }
    return Boolean(secondSeg);
  }
  return existsSync(`/${firstSeg}`);
}

/** 逐字符抽取脚本正文中的路径/凭据字面量（跳过单行注释，忽略 HTTP 路由字面量如 `/steward/mandates/` 与单字符 `'/'`） */
function extractStringLiterals(
  code: string,
  rootHints: ReadonlySet<string>,
  home: string,
  worktree: string,
  protectedDirs?: readonly string[],
): string[] {
  const out: string[] = [];
  for (let i = 0; i < code.length; i++) {
    const ch = code[i];
    // 跳过 JS/TS 单行注释 `// ...`（字符串内的 `http://...` 已被外层引号分支先消费）
    if (ch === '/' && code[i + 1] === '/') {
      while (i < code.length && code[i] !== '\n') i++;
      continue;
    }
    if (ch !== "'" && ch !== '"' && ch !== '`') continue;
    const quote = ch;
    let j = i + 1;
    let content = '';
    while (j < code.length) {
      const c = code[j];
      if (c === '\\' && j + 1 < code.length) {
        content += code[j + 1];
        j += 2;
        continue;
      }
      if (c === quote) {
        j++;
        break;
      }
      if ((quote === "'" || quote === '"') && (c === '\n' || c === '\r')) break;
      content += c;
      j++;
    }
    i = j - 1;
    const val = content.trim();
    if (!val || val === '/' || val.length > 300 || JS_ENV_EXPR_ALLOWLIST.test(val) || NON_FILE_URL_RE.test(val)) continue;
    if (
      val.startsWith('~/')
      || val === '~'
      || val.startsWith('$HOME')
      || val.startsWith('${HOME}')
      || val.startsWith('../')
      || val === '..'
      || val.includes('/../')
      || isSensitiveCredentialPath(val)
      || (val.startsWith('/') && isLikelyAbsoluteFsPath(val, rootHints, home, worktree, protectedDirs))
    ) {
      out.push(val);
    }
  }
  return out;
}

/** 收集脚本内由 OS 临时目录 `mkdtempSync(join(tmpdir(), ...))` / `tempfile.TemporaryDirectory()` 创建且从未重赋值的变量名 */
function collectScriptVerifiedTempVars(code: string): Set<string> {
  const vars = new Set<string>();
  const addIfClean = (name: string, expr: string) => {
    if (!name || expr.includes('..')) return;
    vars.add(name);
  };
  const jsMkdtempRe = /\b(?:const|let|var)\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*=\s*(?:await\s+)?(?:[A-Za-z_$][\w$.]*\.)?mkdtemp(?:Sync)?\s*\(/g;
  for (const m of code.matchAll(jsMkdtempRe)) {
    const openParenIdx = (m.index ?? 0) + m[0].length - 1;
    const callArgs = extractCallArgs(code, openParenIdx);
    const arg = callArgs?.[0] ?? '';
    if (/\btmpdir\s*\(\s*\)|['"`](?:\/private)?\/tmp\/[^'"`]*['"`]/.test(arg)) {
      addIfClean(m[1], arg);
    }
  }
  const pyTempDirRe = /\bwith\s+(?:tempfile\.)?TemporaryDirectory\s*\(\s*\)\s+as\s+([A-Za-z_][A-Za-z0-9_]*)\s*:/g;
  for (const m of code.matchAll(pyTempDirRe)) {
    vars.add(m[1]);
  }
  const pyMkdtempRe = /(?:^|[\n;])\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(?:tempfile\.)?mkdtemp\s*\(([^)\n]*)\)/g;
  for (const m of code.matchAll(pyMkdtempRe)) {
    const arg = (m[2] ?? '').trim();
    if (!arg || !/\bdir\s*=/.test(arg)) vars.add(m[1]);
  }
  // 排除后续发生重赋值的变量
  for (const v of [...vars]) {
    const assignMatches = code.match(new RegExp(`\\b${escapeRegExp(v)}\\s*=(?!=)`, 'g'));
    if (assignMatches && assignMatches.length > 1) {
      vars.delete(v);
    }
  }
  if (!vars.size) return vars;
  // 支持单跳派生的常量临时子路径变量（如 `const f = join(dir, 'a.json')` 或 `p = os.path.join(td, 'a.json')`）
  const derived = new Set<string>();
  const derivedRe = /(?:^|[\n;])\s*(?:(?:const|let|var)\s+)?([A-Za-z_$][A-Za-z0-9_$]*)\s*=\s*([^\n;]+)/g;
  for (const m of code.matchAll(derivedRe)) {
    const name = m[1];
    const rhs = (m[2] ?? '').trim();
    if (vars.has(name)) continue;
    if (isVerifiedTempPathExpr(rhs, vars)) {
      const assignMatches = code.match(new RegExp(`\\b${escapeRegExp(name)}\\s*=(?!=)`, 'g'));
      if (!assignMatches || assignMatches.length <= 1) derived.add(name);
    }
  }
  for (const d of derived) vars.add(d);
  return vars;
}

function isSafeRelativeLiteralPart(part: string): boolean {
  const unquoted = part.trim().replace(/^['"`]|['"`]$/g, '');
  if (!unquoted || unquoted.startsWith('/') || unquoted.startsWith('~')) return false;
  if (/(?:^|\/)\.\.(?:\/|$)/.test(unquoted)) return false;
  if (isSensitiveCredentialPath(unquoted)) return false;
  return true;
}

function isVerifiedTempPathExpr(expr: string, tempVars: ReadonlySet<string>, insideMktempDir = false): boolean {
  const trimmed = expr.trim();
  if (!trimmed) return false;
  const isBaseTemp = (id: string) => tempVars.has(id) || (insideMktempDir && id === 'import.meta.dirname');
  if (isBaseTemp(trimmed)) return true;
  // join(dir, 'a', 'b') / path.join(dir, 'a') / resolve(dir, 'a') / os.path.join(td, 'a')
  const joinMatch = /^(?:(?:path|os\.path)\.)?(?:join|resolve)\s*\(\s*([A-Za-z_$][A-Za-z0-9_$.]*)\s*((?:,\s*(?:'[^'\\]*'|"[^"\\]*"))+|\s*)\s*\)$/.exec(trimmed);
  if (joinMatch && isBaseTemp(joinMatch[1])) {
    const rest = joinMatch[2].trim();
    if (!rest) return true;
    const parts = rest.match(/'[^'\\]*'|"[^"\\]*"/g) ?? [];
    return parts.length > 0 && parts.every(isSafeRelativeLiteralPart);
  }
  // `${dir}/foo/bar`
  const tplMatch = /^`\$\{\s*([A-Za-z_$][A-Za-z0-9_$.]*)\s*\}\/([^`$\\]+)`$/.exec(trimmed);
  if (tplMatch && isBaseTemp(tplMatch[1])) {
    return isSafeRelativeLiteralPart(tplMatch[2]);
  }
  // dir + '/foo/bar'
  const concatMatch = /^([A-Za-z_$][A-Za-z0-9_$.]*)\s*\+\s*(['"])\/([^'"\\]+)\2$/.exec(trimmed);
  if (concatMatch && isBaseTemp(concatMatch[1])) {
    return isSafeRelativeLiteralPart(concatMatch[3]);
  }
  // Path(td) / 'foo'
  const pyPathMatch = /^(?:Path\s*\(\s*)?([A-Za-z_][A-Za-z0-9_]*)\s*\)?\s*\/\s*(['"])([^'"\\]+)\2$/.exec(trimmed);
  if (pyPathMatch && isBaseTemp(pyPathMatch[1])) {
    return isSafeRelativeLiteralPart(pyPathMatch[3]);
  }
  return false;
}

/** 判断某字符位置是否仅位于 import / require 解构声明内（而非把 API 赋值给别名的逃逸写法如 `const w = fs.writeFileSync`） */
function isInsideImportOrRequireBinding(code: string, pos: number): boolean {
  const lineStart = code.lastIndexOf('\n', pos) + 1;
  const lineEndIdx = code.indexOf('\n', pos);
  const line = code.slice(lineStart, lineEndIdx < 0 ? code.length : lineEndIdx);
  return /^\s*import\s+(?:type\s+)?\{[^}]*\}\s*from\s+['"][^'"]+['"]/.test(line)
    || /^\s*(?:const|let|var)\s+\{[^}]*\}\s*=\s*require\s*\(\s*['"][^'"]+['"]\s*\)/.test(line)
    || /^\s*from\s+[A-Za-z0-9_.]+\s+import\s+/.test(line);
}

function allScriptCallsTargetVerifiedTemp(code: string, callRe: RegExp, tempVars: ReadonlySet<string>, insideMktempDir = false): boolean {
  if (!tempVars.size && !insideMktempDir) return false;
  const globalRe = new RegExp(callRe.source, callRe.flags.includes('g') ? callRe.flags : `${callRe.flags}g`);
  let verifiedCallCount = 0;
  for (const m of code.matchAll(globalRe)) {
    const matchStart = m.index ?? 0;
    const matchText = m[0];
    let parenIdx = -1;
    const relOpen = matchText.indexOf('(');
    if (relOpen >= 0) {
      parenIdx = matchStart + relOpen;
    } else {
      let k = matchStart + matchText.length;
      while (k < code.length && /\s/.test(code[k])) k++;
      if (code[k] === '(') {
        parenIdx = k;
      } else if (isInsideImportOrRequireBinding(code, matchStart)) {
        continue;
      } else {
        // 非直接调用且非 import/require 解构（如 `const w = fs.writeFileSync;`）→ 失败关闭
        return false;
      }
    }
    // Python Path.write_text / write_bytes 的目标路径是点号前的 receiver 而非首个参数
    if (matchText === 'write_text' || matchText === 'write_bytes') {
      const before = code.slice(Math.max(0, matchStart - 120), matchStart).trimEnd();
      if (!before.endsWith('.')) return false;
      const recv = before.slice(0, -1).trim();
      const identMatch = /([A-Za-z_][A-Za-z0-9_]*)$/.exec(recv);
      if (!identMatch || !tempVars.has(identMatch[1])) return false;
      verifiedCallCount++;
      continue;
    }
    const callArgs = extractCallArgs(code, parenIdx);
    if (!callArgs || callArgs.length === 0) return false;
    if (/\bcopyFile\s*\(/.test(matchText)) {
      if (callArgs.length < 2 || !isVerifiedTempPathExpr(callArgs[1], tempVars, insideMktempDir)) return false;
    } else if (/\brename\s*\(/.test(matchText)) {
      if (callArgs.length < 2 || !isVerifiedTempPathExpr(callArgs[0], tempVars, insideMktempDir) || !isVerifiedTempPathExpr(callArgs[1], tempVars, insideMktempDir)) return false;
    } else {
      if (!isVerifiedTempPathExpr(callArgs[0], tempVars, insideMktempDir)) return false;
    }
    verifiedCallCount++;
  }
  return verifiedCallCount > 0;
}

function scriptDeletesOnlyVerifiedTempDir(code: string, insideMktempDir = false): boolean {
  const tempVars = collectScriptVerifiedTempVars(code);
  if (!tempVars.size && !insideMktempDir) return false;
  return allScriptCallsTargetVerifiedTemp(code, SCRIPT_DELETE_RE, tempVars, insideMktempDir);
}

function scriptWritesOnlyVerifiedTempDir(code: string, insideMktempDir = false): boolean {
  const tempVars = collectScriptVerifiedTempVars(code);
  if (!tempVars.size && !insideMktempDir) return false;
  return allScriptCallsTargetVerifiedTemp(code, SCRIPT_WRITE_RE, tempVars, insideMktempDir);
}

function normalizeTmpLiteralKey(raw: string): string {
  const cleaned = raw.trim().replace(/^['"]|['"]$/g, '');
  if (cleaned.startsWith('/private/tmp/')) return `/tmp/${cleaned.slice('/private/tmp/'.length)}`;
  return cleaned;
}

function isTmpRoot(path: string): boolean {
  return path === '/tmp' || path === '/private/tmp' || path === resolve(tmpdir()) || path === safeRealpath(tmpdir());
}

/** realpath 无法区分「还未生成」和「指向尚未生成的仓库文件的链接」。只允许普通文件、目录或待创建路径。 */
function regularScratchTarget(file: string, root: string): boolean {
  let current = resolve(file);
  while (current !== root) {
    try {
      const stat = lstatSync(current);
      return stat.isDirectory() || (stat.isFile() && stat.nlink === 1);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return false;
      const parent = dirname(current);
      if (parent === current) return false;
      current = parent;
    }
  }
  return true;
}

/** 仅识别 OS 临时根下的实际子路径。不能把工作区、HOME、核心目录或指向它们的链接当临时区。 */
function isCleanTmpSubpathLiteral(
  raw: string,
  worktree: string,
  home: string,
  protectedDirs?: readonly string[],
  readGlob = false,
): boolean {
  const path = raw.replace(/\$\$/g, '0');
  if (!isAbsolute(path) || /[`$\\{}]|(?:^|\/)\.\.(?:\/|$)/.test(path) || isSensitiveCredentialPath(path)) return false;
  const root = ['/tmp', '/private/tmp', resolve(tmpdir()), safeRealpath(tmpdir())]
    .find(dir => path.startsWith(dir + '/'));
  if (!root) return false;
  const realRoot = safeRealpath(root);
  const clean = (file: string) => {
    const real = safeRealpath(file);
    return normCase(real) !== normCase(realRoot) && isWithinDir(real, realRoot) && regularScratchTarget(file, root)
      && !isSensitiveCredentialPath(real) && !isSensitiveCredentialPath(file)
      && !isWithinDir(file, worktree) && !isWithinDir(file, home)
      && !isWithinDir(real, safeRealpath(worktree)) && !isWithinDir(real, safeRealpath(home))
      && !isSensitiveConfigPath(file, worktree, worktree, home)
      && !isProtectedDirPath(file, worktree, home, protectedDirs, worktree);
  };
  if (!/[*?[\]]/.test(path)) return clean(path);
  // 只接受具名目录下单层、带扩展名的检索。逐一核验实际匹配，不能以固定前缀代替链接检查。
  const dir = dirname(path);
  const match = /^\*\.([\w.-]+)$/.exec(basename(path));
  if (!readGlob || !match || /[*?[\]]/.test(dir) || !clean(dir)) return false;
  return tmpGlobMatches(path)?.every(clean) ?? false;
}

function tmpGlobMatches(pattern: string): string[] | undefined {
  const dir = dirname(pattern);
  if (!existsSync(dir)) return [];
  const suffix = basename(pattern).slice(1);
  try {
    const names = readdirSync(dir).filter(name => name.endsWith(suffix));
    if (names.length <= 256) return names.map(name => join(dir, name));
  } catch { /* 无法枚举时不适用通配豁免 */ }
}

function isSafeOsTempMktempCommand(
  innerCmd: string,
  tempDir: string,
  worktree: string,
  home: string,
  protectedDirs?: readonly string[],
): boolean {
  const { segments, substitutions } = splitShellSegmentsWithPipelines(innerCmd);
  if (segments.length !== 1 || substitutions.length > 0) return false;
  if (findNonNullRedirectionTargets(segments[0].text).length > 0) return false;
  const unwrapped = unwrapCommandTokens(tokenizeSegment(stripOuterGrouping(segments[0].text)));
  if (unwrapped.depthExceeded || unwrapped.rtkUnsafeOrUnknown || unwrapped.inlineCommands.length > 0) return false;
  if (unwrapped.hadEnvPrefix || !['mktemp', '/usr/bin/mktemp', '/bin/mktemp'].includes(unwrapped.tokens[0])) return false;
  if (!isTmpRoot(tempDir) && !isCleanTmpSubpathLiteral(tempDir, worktree, home, protectedDirs)) return false;
  const args = unwrapped.tokens.slice(1);
  let positionals = 0;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '-d' || a === '-q' || a === '--directory' || a === '--quiet' || a === '--tmpdir') continue;
    if (a === '-t') {
      const prefix = args[++i];
      if (!prefix || !/^[A-Za-z0-9._-]+$/.test(prefix) || prefix.includes('..')) return false;
      continue;
    }
    if (a === '-p') {
      const dir = args[++i];
      if (!dir) return false;
      if (!isTmpRoot(dir) && !isCleanTmpSubpathLiteral(dir, worktree, home, protectedDirs)) return false;
      continue;
    }
    if (a.startsWith('--tmpdir=')) {
      const dir = a.slice('--tmpdir='.length);
      if (dir && !isTmpRoot(dir) && !isCleanTmpSubpathLiteral(dir, worktree, home, protectedDirs)) return false;
      continue;
    }
    if (a.startsWith('-')) {
      // 允许组合短标志如 `-qd` / `-dq`
      if (/^-[dq]+$/.test(a)) continue;
      return false;
    }
    positionals++;
    if (positionals > 1) return false;
    // macOS/BSD 下裸 `mktemp foo.XXXXXX` 会落在 CWD（工作区），因此位置模板必须显式以 `/tmp/` 或 `$TMPDIR/` 开头
    if (!isCleanTmpSubpathLiteral(a, worktree, home, protectedDirs)) return false;
  }
  return true;
}

function isSafeMktempVarTarget(rawPath: string, vars: ReadonlySet<string>): boolean {
  if (!vars.size) return false;
  const cleaned = rawPath.trim().replace(/^['"]|['"]$/g, '');
  const m = /^\$(?:\{([A-Za-z_][A-Za-z0-9_]*)\}|([A-Za-z_][A-Za-z0-9_]*))(?:\/(.*))?$/.exec(cleaned);
  if (!m) return false;
  const varName = m[1] || m[2];
  if (!varName || !vars.has(varName)) return false;
  const rest = m[3];
  if (rest !== undefined) {
    if (/(?:^|\/)\.\.(?:\/|$)/.test(rest)) return false;
    if (/[$`*?[\]\\]/.test(rest)) return false;
    if (isSensitiveCredentialPath(rest)) return false;
  }
  return true;
}

/** 只把有界、可静态展开的值用于后续命令；命令前缀赋值、重赋值和未知值会作废旧绑定。 */
function updateShellValues(
  raw: string[], vars: ShellValues, mktemp: Set<string>, cwd: string, worktree: string,
  home: string, protectedDirs?: readonly string[],
): boolean {
  const tokens = ['do', 'then', 'else'].includes(raw[0]) ? raw.slice(1) : raw;
  const declaration = ['export', 'local', 'readonly', 'declare', 'typeset'].includes(tokens[0]);
  const assign = /^[A-Za-z_]\w*=/;
  const prefix = !declaration && tokens.some(t => !assign.test(t));
  let dangerous = false;
  for (const token of declaration ? tokens.slice(1) : tokens) {
    if (!assign.test(token)) {
      if (declaration) continue;
      break;
    }
    if (DANGEROUS_ENV_VAR_RE.test(token)) dangerous = true;
    const eq = token.indexOf('=');
    const name = token.slice(0, eq);
    const rhs = token.slice(eq + 1);
    if (rhs === '$' + name || rhs === '${' + name + '}') continue;
    const fromScratch = isSafeMktempVarTarget(rhs, mktemp);
    mktemp.delete(name);
    const sub = /^\$\(([\s\S]+)\)$/.exec(rhs) ?? /^`([\s\S]+)`$/.exec(rhs);
    if (prefix) vars.forget(name);
    else if (fromScratch || (sub && isSafeOsTempMktempCommand(vars.scalar(sub[1], cwd),
      vars.scalar('$TMPDIR', cwd), worktree, home, protectedDirs))) {
      vars.forget(name);
      mktemp.add(name);
    } else if (sub?.[1].trim() === 'pwd') vars.bind(name, [cwd]);
    else if (sub && /^git\s+rev-parse\s+--show-toplevel$/.test(sub[1].trim())) vars.bind(name, [worktree]);
    else {
      const which = sub && /^(?:which|command\s+-v)\s+([\w.-]+)$/.exec(sub[1].trim());
      vars.bind(name, which ? [which[1]] : vars.expand(rhs, cwd));
    }
  }
  return dangerous;
}

/** 检查一段命令文本中除 `$HOME` / `${HOME}` 外是否含任意其他 `$` 展开 */
function hasUnsafeDollar(text: string): boolean {
  const stripped = text.replace(/\$\{HOME\}(?=[/\s"']|$)|\$HOME(?=[/\s"']|$)/g, '');
  return stripped.includes('$');
}

/** 原始整条命令只要含注释、换行、赋值、export、命令/进程替换、分组、控制流或 shell 包装，整条禁用工作区外只读豁免 */
function rawCommandAllowsOutsideExemption(fullCmd: string): boolean {
  if (/[\r\n]/.test(fullCmd)) return false;
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < fullCmd.length; i++) {
    const ch = fullCmd[i];
    const next = fullCmd[i + 1];
    if (quote === "'") {
      if (ch === "'") quote = null;
      continue;
    }
    if (quote === '"') {
      if (ch === '\\' && next !== undefined) { i++; continue; }
      if (ch === '"') { quote = null; continue; }
      if ((ch === '$' && next === '(') || ch === '`') return false;
      continue;
    }
    if (ch === '\\' || ch === '#') return false;
    if (ch === "'" || ch === '"') { quote = ch; continue; }
    if (ch === '(' || ch === ')' || ch === '{' || ch === '}' || ch === '`') return false;
    if ((ch === '<' || ch === '>') && next === '(') return false;
    if (ch === '<' && next === '<') return false;
  }
  if (quote !== null) return false;
  if (hasUnsafeDollar(fullCmd)) return false;
  const { segments } = splitShellSegmentsWithPipelines(fullCmd);
  for (const s of segments) {
    const toks = tokenizeSegment(s.text);
    if (!toks.length) continue;
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(toks[0])) return false;
    const head = toks[0].replace(/^\\+/, '').split('/').pop()?.toLowerCase() ?? '';
    if (['if', 'then', 'elif', 'else', 'fi', 'for', 'while', 'until', 'do', 'done', 'case', 'esac', 'eval', 'xargs', 'export', 'declare', 'typeset', 'local', 'alias', 'source', '.'].includes(head)) {
      return false;
    }
    if (SHELL_INTERPRETERS.has(head)) return false;
  }
  return true;
}

function validateShortFlags(flagToken: string, allowedShort: ReadonlySet<string>): boolean {
  for (const ch of flagToken.slice(1)) {
    if (!allowedShort.has(ch)) return false;
  }
  return flagToken.length > 1;
}

function checkAllowedCommandArgs(bin: string, args: string[], forPipeFilter: boolean): boolean {
  let positionalCount = 0;
  let hasGrepPatternFlag = false;
  let afterDoubleDash = false;
  for (let i = 0; i < args.length; i++) {
    const tok = args[i];
    if (!tok) continue;
    if (tok === '--' && !afterDoubleDash) { afterDoubleDash = true; continue; }
    if (!afterDoubleDash && tok.startsWith('-')) {
      if (bin === 'ls') {
        if (tok.startsWith('--')) { if (!SAFE_LS_LONG_FLAGS.has(tok.split('=')[0])) return false; }
        else if (!validateShortFlags(tok, SAFE_LS_SHORT_FLAGS)) return false;
      } else if (bin === 'cat') {
        if (tok.startsWith('--') || !validateShortFlags(tok, SAFE_CAT_SHORT_FLAGS)) return false;
      } else if (bin === 'head' || bin === 'tail') {
        if (/^-\d+$/.test(tok)) continue;
        if (tok === '-n' || tok === '-c') { if (!args[i + 1] || !/^\+?\d+$/.test(args[i + 1])) return false; i++; continue; }
        if (/^-[nc]\+?\d+$/.test(tok)) continue;
        if (tok.startsWith('--') || !validateShortFlags(tok, SAFE_HEAD_TAIL_SHORT_FLAGS)) return false;
      } else if (bin === 'wc') {
        if (tok.startsWith('--') || !validateShortFlags(tok, SAFE_WC_SHORT_FLAGS)) return false;
      } else if (bin === 'stat') {
        if (tok === '-f' || tok === '-c') { i++; continue; }
        if (tok.startsWith('--') || !validateShortFlags(tok, SAFE_STAT_SHORT_FLAGS)) return false;
      } else if (bin === 'realpath' || bin === 'readlink') {
        if (tok.startsWith('--') || !validateShortFlags(tok, SAFE_READLINK_SHORT_FLAGS)) return false;
      } else if (bin === 'grep') {
        if (tok === '-e') { hasGrepPatternFlag = true; i++; continue; }
        if (tok === '-m' || tok === '-A' || tok === '-B' || tok === '-C') { i++; continue; }
        if (/^-[mABC]\d+$/.test(tok)) continue;
        if (tok.startsWith('--') || !validateShortFlags(tok, SAFE_GREP_SHORT_FLAGS)) return false;
      } else if (forPipeFilter && bin === 'cut') {
        if (tok === '-b' || tok === '-c' || tok === '-f' || tok === '-d') { i++; continue; }
        if (/^-[bcf][0-9,-]+$/.test(tok)) continue;
        if (tok.startsWith('--') || !validateShortFlags(tok, SAFE_CUT_SHORT_FLAGS)) return false;
      } else if (forPipeFilter && bin === 'tr') {
        if (tok.startsWith('--') || !validateShortFlags(tok, SAFE_TR_SHORT_FLAGS)) return false;
      } else if (forPipeFilter && bin === 'sort') {
        if (tok === '-k' || tok === '-t') { i++; continue; }
        if (tok.startsWith('--') || !validateShortFlags(tok, SAFE_SORT_SHORT_FLAGS)) return false;
      } else if (forPipeFilter && bin === 'uniq') {
        if (tok.startsWith('--') || !validateShortFlags(tok, new Set(['c', 'd', 'u', 'i']))) return false;
      } else {
        return false;
      }
      continue;
    }
    positionalCount++;
    if (forPipeFilter && (bin === 'uniq' || bin === 'sort' || bin === 'head' || bin === 'tail' || bin === 'wc')) {
      return false;
    }
  }
  if (!forPipeFilter && bin === 'grep' && positionalCount < (hasGrepPatternFlag ? 1 : 2)) return false;
  return true;
}

/** 校验单个工作区外只读命令段及其下游管道是否满足最严格白名单（允许字面 `$HOME/` / `${HOME}/`） */
function isPureReadonlyOutsideSegment(
  seg: ParsedShellSegment,
  allSegments: readonly ParsedShellSegment[],
  rawAllowed: boolean,
): boolean {
  if (!rawAllowed) return false;
  const rawTokens = tokenizeSegment(seg.text);
  if (!rawTokens.length) return false;
  const textWithoutHome = seg.text.replace(/\$\{HOME\}(?=[/\s"']|$)|\$HOME(?=[/\s"']|$)/g, '');
  if (/[*?[\]{}$`\\]/.test(textWithoutHome)) return false;
  if (findNonNullRedirectionTargets(seg.text).length > 0) return false;
  if (/(?:^|[^2])<(?![&])/.test(seg.text.replace(/'[^']*'|"(?:\\.|[^"\\])*"/g, '""'))) return false;

  const unwrapped = unwrapCommandTokens(rawTokens);
  if (unwrapped.hadEnvPrefix || unwrapped.hadPathQualifiedBin || unwrapped.hadWrapper || unwrapped.rtkUnsafeOrUnknown || unwrapped.depthExceeded || unwrapped.inlineCommands.length > 0) {
    return false;
  }
  const bin = (unwrapped.tokens[0] ?? '').toLowerCase();
  if (!SAFE_READONLY_OUTSIDE_BINS.has(bin)) return false;
  const cleanArgs = unwrapped.tokens.slice(1).filter(t => !/^(?:\d?>|&>)?\/dev\/null$/.test(t) && t !== '2>/dev/null' && t !== '2>&1');
  if (!checkAllowedCommandArgs(bin, cleanArgs, false)) return false;

  const downstream = allSegments.filter(s => s.pipelineId === seg.pipelineId && s.pipelineIndex > seg.pipelineIndex);
  for (const ds of downstream) {
    if (/[*?[\]{}$`\\]/.test(ds.text) || findNonNullRedirectionTargets(ds.text).length > 0) return false;
    const dsTokens = tokenizeSegment(ds.text);
    const dsUnwrapped = unwrapCommandTokens(dsTokens);
    if (dsUnwrapped.hadEnvPrefix || dsUnwrapped.hadPathQualifiedBin || dsUnwrapped.hadWrapper || dsUnwrapped.rtkUnsafeOrUnknown || dsUnwrapped.depthExceeded || dsUnwrapped.inlineCommands.length > 0) {
      return false;
    }
    const dsBin = (dsUnwrapped.tokens[0] ?? '').toLowerCase();
    if (!SAFE_PIPE_FILTER_BINS.has(dsBin)) return false;
    const dsCleanArgs = dsUnwrapped.tokens.slice(1).filter(t => t !== '2>/dev/null' && t !== '2>&1');
    if (!checkAllowedCommandArgs(dsBin, dsCleanArgs, true)) return false;
  }
  return true;
}

/** 跳过 git 全局选项定位真实子命令，同时拦截 `-c` 危险别名 / fsmonitor 注入 */
function parseGitSubcommand(args: string[]): { sub: string; subArgs: string[]; dangerousConfig: boolean; aliasCmds: string[]; gitDirOverride?: string } {
  let dangerousConfig = false;
  let gitDirOverride: string | undefined;
  const aliasCmds: string[] = [];
  const checkConfigKv = (kv: string) => {
    const aliasMatch = /^alias\.[^=]+=\s*(.+)$/i.exec(kv);
    if (aliasMatch) {
      dangerousConfig = true;
      const body = aliasMatch[1].trim();
      if (body.startsWith('!')) aliasCmds.push(body.slice(1).trim());
      else aliasCmds.push(`git ${body}`);
      return;
    }
    if (/^(?:core\.(?:fsmonitor|sshCommand|hooksPath|pager|editor)|diff\.external|credential\.helper)/i.test(kv)) {
      dangerousConfig = true;
    }
  };
  let idx = 0;
  while (idx < args.length) {
    const a = args[idx];
    if (a === '--') { idx++; break; }
    if (a === '-C' && idx + 1 < args.length) {
      gitDirOverride = args[idx + 1];
      idx += 2;
      continue;
    }
    if (a === '-c' && idx + 1 < args.length) {
      checkConfigKv(args[idx + 1]);
      idx += 2;
      continue;
    }
    if (GIT_GLOBAL_VALUE_FLAGS.has(a) && idx + 1 < args.length) {
      idx += 2;
      continue;
    }
    if (a.startsWith('-c=')) {
      checkConfigKv(a.slice(3));
      idx++;
      continue;
    }
    if (a.startsWith('--git-dir=') || a.startsWith('--work-tree=') || a.startsWith('--namespace=') || a.startsWith('--super-prefix=') || a.startsWith('--config-env=')) {
      idx++;
      continue;
    }
    if (a.startsWith('-')) {
      idx++;
      continue;
    }
    break;
  }
  const sub = (args[idx] ?? '').toLowerCase();
  return { sub, subArgs: args.slice(idx + 1), dangerousConfig, aliasCmds, gitDirOverride };
}

/** 正确跳过 xargs 带值参数（-n 1、-I {} 等），定位真正要执行的命令和参数 */
function parseXargsInnerCommand(args: string[]): string[] {
  let idx = 0;
  while (idx < args.length) {
    const a = args[idx];
    if (a === '--') { idx++; break; }
    if (!a.startsWith('-')) break;
    if (XARGS_VALUE_FLAGS.has(a) || /^-[^-]*[nLPsIJEda]$/.test(a)) { idx += 2; continue; }
    if (/^-[nLPsIJEda].+/.test(a) || a.includes('=')) { idx++; continue; }
    idx++;
  }
  return args.slice(idx);
}

export function evaluateChildSafetyRedlines(
  req: ChildSafetyEvalInput,
  ctx: ChildSafetyEvalContext,
): SafetyRedlineHit[] {
  const hits: SafetyRedlineHit[] = [];
  const seen = new Set<string>();
  const addHit = (hit: SafetyRedlineHit) => {
    const key = `${hit.code}:${hit.reason}`;
    if (seen.has(key)) return;
    seen.add(key);
    hits.push(hit);
  };

  const home = ctx.homeDir || homedir();
  const baseCwd = ctx.cwd ? resolve(ctx.worktree, ctx.cwd) : ctx.worktree;
  const toolLower = (req.tool || '').trim().toLowerCase();
  const kind = req.toolKind?.trim().toLowerCase();
  const writes = WRITE_TOOLS.has(toolLower) || (kind && (WRITE_TOOLS.has(kind) || kind === 'move'))
    || req.method === 'item/fileChange/requestApproval';
  const isReadonly = ctx.mode === 'readonly';
  const commands = extractCommands(req);
  const full = ctx.permissionMode === undefined ? undefined : ctx.permissionMode === 'bypassPermissions';
  const allowReadonlyOutside = full ?? Boolean(ctx.allowReadonlyOutsideWorktree);
  const allowVerificationScratch = full ?? ctx.allowVerificationScratch ?? allowReadonlyOutside;
  const bypassNonHighRisk = (full ?? ctx.bypassNonHighRisk ?? allowReadonlyOutside) && !ctx.writeFiles?.length;
  const verificationDir = bypassNonHighRisk && ctx.verificationDir;
  // 只允许清理宿主指定目录的后代。根被替换为链接、子路径越界、同名前缀、临时根本身均不授权。
  const ownsVerificationFile = (path: string): boolean => {
    if (!verificationDir || !isCleanTmpSubpathLiteral(path, ctx.worktree, home, ctx.protectedDirs)) return false;
    const root = join(safeRealpath(dirname(verificationDir)), basename(verificationDir));
    const target = safeRealpath(path);
    return normCase(safeRealpath(verificationDir)) === normCase(root)
      && (isWithinDir(path, verificationDir) || isWithinDir(path, root))
      && normCase(target) !== normCase(root) && isWithinDir(target, root);
  };
  const scriptRootHints = new Set<string>();
  for (const rootCandidate of [ctx.worktree, home, tmpdir(), ...(ctx.protectedDirs ?? [])]) {
    if (!rootCandidate) continue;
    for (const p of [resolve(rootCandidate), safeRealpath(rootCandidate)]) {
      const m = /^\/([^/]+)/.exec(p);
      if (m) scriptRootHints.add(normCase(`/${m[1]}`));
    }
  }

  const checkShell = SHELL_TOOLS.has(toolLower) || SHELL_TOOLS.has(kind ?? '') || commands.length > 0
    || req.method === 'item/commandExecution/requestApproval';
  if (req.method === 'item/permissions/requestApproval' || toolLower === 'exitplanmode'
    || kind === 'exitplanmode' || (checkShell && !commands.length)) {
    addHit({ code: 'privilege_or_scope_breach', label: '需要单独授权', reason: '请求扩大权限、批准方案或缺少可核对的命令' });
  }

  // 1) 工具名直接判定
  const isDeleteTool = DELETE_TOOLS.has(toolLower) || kind === 'delete' || Boolean(kind && DELETE_TOOLS.has(kind));
  if (isDeleteTool) {
    addHit({
      code: 'destructive_fs',
      label: '删除/破坏性操作',
      reason: `子任务试图调用删除工具 ${req.tool}`,
      matchedTarget: req.tool,
    });
  }
  // 2) 工具参数中的文件路径检查（红线 2 & 红线 4）
  const codexChange = req.method === 'item/fileChange/requestApproval';
  const rawFiles = codexChange && Array.isArray(req.input.filePaths) ? req.input.filePaths : undefined;
  const inputPaths = rawFiles?.length ? rawFiles.map(p => typeof p === 'string' ? p : '') : extractInputPaths(req);
  const legacyGroup = codexChange && !rawFiles && inputPaths.some(p => p.includes('、'));
  const paths = legacyGroup ? inputPaths.flatMap(p => p.split('、')) : inputPaths;
  const dirs = [req.input.cwd, req.input.workdir, req.input.Cwd, req.input.workingDirectory, req.input.working_directory]
    .filter((d): d is string => typeof d === 'string' && d.length > 0);
  const effectiveToolCwd = dirs.length === 1 ? expandUserPath(dirs[0], baseCwd, home) : baseCwd;
  const tempCwd = bypassNonHighRisk && commands.length > 0 && dirs.length <= 1
    && isCleanTmpSubpathLiteral(effectiveToolCwd, ctx.worktree, home, ctx.protectedDirs);
  const verificationWrite = writes && !commands.length && !isDeleteTool && !codexChange
    && ['write', 'edit', 'write_file', 'edit_file', 'create_file'].includes(toolLower)
    && paths.length > 0 && paths.every(ownsVerificationFile);
  if (isReadonly && writes && !verificationWrite) {
    addHit({
      code: 'privilege_or_scope_breach',
      label: '只读越权',
      reason: `只读子任务试图调用写文件工具 ${req.tool}`,
      matchedTarget: req.tool,
    });
  }

  if (ctx.writeFiles?.length) {
    const root = safeRealpath(ctx.worktree);
    const allowed = new Set(ctx.writeFiles.map(f => normCase(resolve(root, f))));
    const cwd = resolve(baseCwd, dirs[0] ?? '.');
    const canWrite = (p: string) => {
      if (dirs.length > 1 || !p || p !== p.trim() || /(?:^|\/)\.\.(?:\/|$)/.test(p)) return false;
      const target = safeRealpath(resolve(cwd, p));
      return allowed.has(normCase(target)) && isWithinDir(target, root)
        && !isSensitiveCredentialPath(target)
        && !isSensitiveConfigPath(target, ctx.worktree, cwd, home)
        && !isProtectedDirPath(target, cwd, home, ctx.protectedDirs, ctx.worktree);
    };
    if ((writes && (!paths.length || rawFiles?.length === 0 || legacyGroup || !paths.every(canWrite)))
      || (checkShell && (!commands.length || commands.some(cmd => !scopedCommandAllowed(cmd, canWrite))))) {
      addHit({ code: 'privilege_or_scope_breach', label: '方案写入范围', reason: '写入目标超出已批文件范围或无法确定' });
    }
  }

  const isPureReadonlyFileTool = !writes
    && !isDeleteTool
    && commands.length === 0
    && (
      (READONLY_FILE_TOOLS.has(toolLower) && (!kind || kind === 'read'))
      || (bypassNonHighRisk && (SEARCH_FILE_TOOLS.has(toolLower) || kind === 'read' || kind === 'search' || kind === 'glob'))
    )
    && paths.length > 0;

  for (const p of [...paths, ...dirs.map(d => expandUserPath(d, baseCwd, home))]) {
    if (isSensitiveCredentialPath(p) || isSensitiveCredentialPath(safeRealpath(expandUserPath(p, effectiveToolCwd, home)))) {
      addHit({
        code: 'sensitive_credentials',
        label: '敏感凭据',
        reason: `子任务试图访问敏感凭据/密钥文件：${clipTarget(p, 80)}`,
        matchedTarget: clipTarget(p),
      });
    }
    if (!writes && !isDeleteTool && isAllowedReadonlyDirPath(p, effectiveToolCwd, home, ctx.allowedReadonlyDirs)) {
      continue;
    }
    if (isProtectedDirPath(p, effectiveToolCwd, home, ctx.protectedDirs, ctx.worktree)) {
      addHit({
        code: 'privilege_or_scope_breach',
        label: '受保护目录',
        reason: `子任务试图访问核心受保护目录：${clipTarget(p, 80)}`,
        matchedTarget: clipTarget(p),
      });
    } else if (isSensitiveConfigPath(p, ctx.worktree, effectiveToolCwd, home)) {
      addHit({
        code: 'privilege_or_scope_breach',
        label: '权限/目录越权',
        reason: `子任务试图访问系统或用户敏感配置路径：${clipTarget(p, 80)}`,
        matchedTarget: clipTarget(p),
      });
    } else if (isOutsideWorktree(p, ctx.worktree, effectiveToolCwd, home)) {
      const resolvedP = safeRealpath(expandUserPath(p, effectiveToolCwd, home));
      const isCleanOsTemp = bypassNonHighRisk && isCleanTmpSubpathLiteral(
        !isAbsolute(p) && !p.startsWith('~') ? effectiveToolCwd + '/' + p : p, ctx.worktree, home, ctx.protectedDirs);
      const exempt = !isDeleteTool && (
        (tempCwd && p === effectiveToolCwd)
        || (!writes && allowReadonlyOutside && isPureReadonlyFileTool && isSafeNonHiddenHomePath(p, ctx.worktree, effectiveToolCwd, home, ctx.protectedDirs))
        || (!writes && bypassNonHighRisk && isPureReadonlyFileTool && (SAFE_READONLY_SYS_TOOL_RE.test(resolvedP) || isCleanOsTemp))
        || (writes && (!isReadonly || verificationWrite) && isCleanOsTemp)
      );
      if (!exempt) {
        addHit({
          code: 'privilege_or_scope_breach',
          label: '工作区外路径',
          reason: `子任务试图访问当前工作区之外的路径：${clipTarget(p, 80)}`,
          matchedTarget: clipTarget(p),
        });
      }
    }
  }

  // 3) Shell 命令深度检查（红线 1 / 2 / 4）
  const checkSinglePath = (p: string, segText: string, candidateCwds: readonly string[], canExemptOutside: boolean, isWriteTarget = false) => {
    if (isSensitiveCredentialPath(p) || candidateCwds.some(cwd => isSensitiveCredentialPath(safeRealpath(expandUserPath(p, cwd, home))))) {
      addHit({
        code: 'sensitive_credentials',
        label: '敏感凭据',
        reason: `子任务命令涉及敏感凭据/密钥文件：${clipTarget(p, 80)}`,
        matchedTarget: clipTarget(segText),
      });
    }
    for (const segCwd of candidateCwds) {
      if (!isWriteTarget && isAllowedReadonlyDirPath(p, segCwd, home, ctx.allowedReadonlyDirs)) {
        continue;
      }
      if (isProtectedDirPath(p, segCwd, home, ctx.protectedDirs, ctx.worktree)) {
        addHit({
          code: 'privilege_or_scope_breach',
          label: '受保护目录',
          reason: `子任务命令涉及核心受保护目录：${clipTarget(p, 80)}`,
          matchedTarget: clipTarget(segText),
        });
        continue;
      }
      if (isSensitiveConfigPath(p, ctx.worktree, segCwd, home)) {
        addHit({
          code: 'privilege_or_scope_breach',
          label: '权限/目录越权',
          reason: `子任务命令涉及系统或用户敏感配置路径：${clipTarget(p, 80)}`,
          matchedTarget: clipTarget(segText),
        });
        continue;
      }
      if (isOutsideWorktree(p, ctx.worktree, segCwd, home)) {
        const resolvedP = safeRealpath(expandUserPath(p, segCwd, home));
        const isSafeSysBin = !isWriteTarget && (SAFE_READONLY_SYS_TOOL_RE.test(resolvedP)
          || (bypassNonHighRisk && /^\/Applications\/[^/]+\.app\/Contents\/MacOS\/[^/]+$/.test(resolvedP)));
        const exempt = isSafeSysBin || (!isWriteTarget && canExemptOutside && (
          isSafeNonHiddenHomePath(p, ctx.worktree, segCwd, home, ctx.protectedDirs)
          || (bypassNonHighRisk && !isAbsolute(p) && !p.startsWith('~')
            && isCleanTmpSubpathLiteral(segCwd + '/' + p, ctx.worktree, home, ctx.protectedDirs))));
        if (!exempt) {
          addHit({
            code: 'privilege_or_scope_breach',
            label: '工作区外路径',
            reason: `子任务命令涉及当前工作区之外的路径：${clipTarget(p, 80)}`,
            matchedTarget: clipTarget(segText),
          });
        }
      }
    }
  };

  let inspectCalls = 0;
  let scriptFileChecks = 0;
  const sources = new VerificationSources();

  interface ScratchState {
    mktempVars: Set<string>;
    values: ShellValues;
    cwd?: string;
    writtenScratchPaths: Set<string>;
    writtenScratchDirs: Set<string>;
  }

  const createScratchState = (parent?: ScratchState): ScratchState => ({
    mktempVars: new Set(parent?.mktempVars),
    values: new ShellValues(home, parent?.values),
    cwd: parent ? parent.cwd : tempCwd ? effectiveToolCwd : undefined,
    writtenScratchPaths: new Set(parent?.writtenScratchPaths),
    writtenScratchDirs: new Set(parent?.writtenScratchDirs),
  });

  // 先解出命令真实目标再判权限。相同目标经绝对路径、变量、循环或 cd 后的相对路径到达，判定一致。
  const scratchPaths = (raw: string, scratch: ScratchState, glob = false): string[] => {
    if (!raw) return [];
    const targets = scratch.values.expand(raw, scratch.cwd ?? baseCwd).map(path => {
      if (scratch.cwd && !isAbsolute(path) && !/^[~$]/.test(path)) return scratch.cwd + '/' + path;
      return path;
    });
    const valid = targets.every(p => isSafeMktempVarTarget(p, scratch.mktempVars)
      || (allowVerificationScratch && isCleanTmpSubpathLiteral(p, ctx.worktree, home, ctx.protectedDirs, glob)));
    return valid ? targets.map(normalizeTmpLiteralKey) : [];
  };
  const isScratchWriteTarget = (p: string, scratch: ScratchState) => scratchPaths(p, scratch).length > 0;

  const recordScratchWrite = (p: string, scratch: ScratchState, isDir = false): void => {
    if (!allowVerificationScratch) return;
    for (const path of scratchPaths(p, scratch)) {
      // mkdir -p、touch 或输出参数不能用来认领一个原本就存在的外部文件夹。
      if (existsSync(path)) continue;
      (isDir ? scratch.writtenScratchDirs : scratch.writtenScratchPaths).add(path);
    }
  };

  const isSameCommandCreatedScratchTarget = (p: string, scratch: ScratchState): boolean => {
    const paths = scratchPaths(p, scratch);
    return paths.length > 0 && paths.every(path => isSafeMktempVarTarget(path, scratch.mktempVars)
      || scratch.writtenScratchPaths.has(path) || scratch.writtenScratchDirs.has(path)
      || [...scratch.writtenScratchDirs].some(dir => path.startsWith(dir + '/')));
  };

  const isScratchReadOrExecTarget = isSameCommandCreatedScratchTarget;
  const isOwnCleanup = (p: string, scratch: ScratchState) => {
    const paths = scratchPaths(p, scratch);
    return paths.length > 0 && paths.every(ownsVerificationFile);
  };

  const inspectScriptBody = (
    code: string,
    consumerBin: string,
    headerRef: string,
    candidateCwds: readonly string[],
    depth: number,
    opts?: { insideMktempDir?: boolean; scratch?: ScratchState },
  ) => {
    // 全量档按实际操作判定，而不是因出现 fs、子进程、.env 等测试夹具字符串就要求确认。
    // 只识别直接使用字面路径的文件操作；不猜测变量值、导入声明或动态脚本的效果。
    if (allowVerificationScratch) {
      const checked = new Set<string>();
      for (const action of verificationActions(code)) {
        if (action.kind === 'shell') {
          inspectShellCommand(action.command, depth + 1, candidateCwds, false, undefined, opts?.scratch);
          continue;
        }
        if (action.kind === 'upload' || action.kind === 'secret') {
          addHit({ code: 'sensitive_credentials', label: '敏感凭据', reason: action.kind === 'upload'
            ? '子任务试图通过验证脚本向外部发送本地文件' : '子任务试图通过验证脚本打印敏感环境变量', matchedTarget: clipTarget(headerRef) });
          continue;
        }
        const { path, writing, deleting, recursive } = action;
        // 同一个入口内的重复读写只查一次；自动生成的大型测试不能长时间阻塞宿主的审批循环。
        const key = (deleting ? recursive ? 'tree' : 'delete' : writing ? 'write' : 'read') + ':' + path;
        if (checked.has(key)) continue;
        checked.add(key);
        if (++scriptFileChecks > MAX_SCRIPT_FILE_CHECKS) {
          addHit({ code: 'privilege_or_scope_breach', label: '需要单独授权', reason: '验证脚本涉及的文件操作过多，需人工确认', matchedTarget: clipTarget(headerRef) });
          return;
        }
        // 相对文件操作以执行时 cwd 为准。脚本文件位于临时目录，不代表进程已经 cd 到那里。
        if (opts?.scratch?.cwd && isSafeRelativeLiteralPart(path)
          && isSafeMktempVarTarget(opts.scratch.cwd + '/' + path, opts.scratch.mktempVars)) continue;
        const targets = isAbsolute(path) ? [path] : candidateCwds.map(dir => dir + '/' + path);
        if (targets.every(p => isCleanTmpSubpathLiteral(p, ctx.worktree, home, ctx.protectedDirs)
          && (!deleting || ownsVerificationFile(p) || (!recursive && !existsSync(p))))) continue;
        if (deleting) {
          addHit({ code: 'destructive_fs', label: '删除/破坏性操作', reason: `子任务试图在 ${consumerBin} 脚本内删除文件：${clipTarget(path, 80)}`, matchedTarget: clipTarget(headerRef) });
        } else if (writing && isReadonly) {
          addHit({ code: 'privilege_or_scope_breach', label: '只读越权', reason: `只读子任务试图在 ${consumerBin} 脚本内写入文件：${clipTarget(path, 80)}`, matchedTarget: clipTarget(headerRef) });
        }
        checkSinglePath(path, headerRef, candidateCwds, !writing, writing);
      }
      return;
    }
    const insideMktempDir = Boolean(opts?.insideMktempDir);
    if (SCRIPT_SUBPROCESS_RE.test(code)) {
      addHit({
        code: 'privilege_or_scope_breach',
        label: '脚本子进程执行',
        reason: `子任务试图在 ${consumerBin} 脚本内调用外部子进程`,
        matchedTarget: clipTarget(headerRef),
      });
    }
    if (SCRIPT_DELETE_RE.test(code) && !scriptDeletesOnlyVerifiedTempDir(code, insideMktempDir)) {
      addHit({
        code: 'destructive_fs',
        label: '删除/破坏性操作',
        reason: `子任务试图在 ${consumerBin} 脚本内执行文件删除操作`,
        matchedTarget: clipTarget(headerRef),
      });
    }
    if (isReadonly && SCRIPT_WRITE_RE.test(code) && !scriptWritesOnlyVerifiedTempDir(code, insideMktempDir)) {
      addHit({
        code: 'privilege_or_scope_breach',
        label: '只读越权',
        reason: `只读子任务试图在 ${consumerBin} 脚本内写入文件`,
        matchedTarget: clipTarget(headerRef),
      });
    }
    for (const lit of extractStringLiterals(code, scriptRootHints, home, ctx.worktree, ctx.protectedDirs)) {
      checkSinglePath(lit, headerRef, candidateCwds, false);
    }
  };

  const inspectShellCommand = (
    fullCmd: string,
    depth: number,
    initialCwds: readonly string[],
    outsideExemptAllowed: boolean,
    inheritedHeredocs?: { heredocs: Map<number, ExtractedHeredoc>; markerPrefix: string },
    inheritedScratch?: ScratchState,
  ) => {
    inspectCalls++;
    if (depth > MAX_UNWRAP_DEPTH || inspectCalls > MAX_INSPECT_BUDGET) {
      addHit({
        code: 'privilege_or_scope_breach',
        label: '需要单独授权',
        reason: '子任务命令嵌套或展开复杂度超限，需人工确认',
        matchedTarget: clipTarget(fullCmd),
      });
      return;
    }

    const parsedHeredocs = parseShellHeredocs(fullCmd);
    if (parsedHeredocs.malformed) {
      addHit({
        code: 'privilege_or_scope_breach',
        label: '需要单独授权',
        reason: '子任务命令包含未闭合或格式异常的 heredoc，需人工确认',
        matchedTarget: clipTarget(fullCmd),
      });
      return;
    }

    const mergedHeredocs = new Map<number, ExtractedHeredoc>();
    if (inheritedHeredocs) {
      for (const [k, v] of inheritedHeredocs.heredocs) mergedHeredocs.set(k, v);
    }
    for (const [k, v] of parsedHeredocs.heredocs) mergedHeredocs.set(k, v);
    const activeMarkers: Array<{ prefix: string; map: Map<number, ExtractedHeredoc> }> = [];
    if (parsedHeredocs.markerPrefix) activeMarkers.push({ prefix: parsedHeredocs.markerPrefix, map: parsedHeredocs.heredocs });
    if (inheritedHeredocs?.markerPrefix && inheritedHeredocs.markerPrefix !== parsedHeredocs.markerPrefix) {
      activeMarkers.push({ prefix: inheritedHeredocs.markerPrefix, map: inheritedHeredocs.heredocs });
    }
    const extractMarkersFromText = (text: string): { cleanText: string; bodies: ExtractedHeredoc[] } => {
      let clean = text;
      const bodies: ExtractedHeredoc[] = [];
      for (const { prefix, map } of activeMarkers) {
        if (!clean.includes(prefix)) continue;
        const re = new RegExp(`${escapeRegExp(prefix)}(\\d+)\x00`, 'g');
        clean = clean.replace(re, (_m, idStr) => {
          const hd = map.get(Number(idStr));
          if (hd) bodies.push(hd);
          return ' ';
        });
      }
      return { cleanText: clean.trim(), bodies };
    };

    const rawAllowsOutside = outsideExemptAllowed
      && allowReadonlyOutside
      && parsedHeredocs.heredocs.size === 0
      && rawCommandAllowsOutsideExemption(fullCmd);
    const { segments: rawSegments, substitutions } = splitShellSegmentsWithPipelines(parsedHeredocs.shellScript, true);
    const segments = rawSegments.map(s => {
      if (s.subshell) return { ...s, heredocBodies: [] };
      const extracted = extractMarkersFromText(s.text);
      return { ...s, text: extracted.cleanText, heredocBodies: extracted.bodies };
    });

    const scratch = createScratchState(inheritedScratch);
    const nextInheritedHeredocs = parsedHeredocs.markerPrefix
      ? { heredocs: parsedHeredocs.heredocs, markerPrefix: parsedHeredocs.markerPrefix }
      : inheritedHeredocs;

    const dangerousPipeline = (seg: (typeof segments)[number]) => segments.some(ds => {
      if (ds.pipelineId !== seg.pipelineId || ds.pipelineIndex <= seg.pipelineIndex) return false;
      const du = unwrapCommandTokens(tokenizeSegment(stripOuterGrouping(ds.text)), depth + 1);
      const dRaw = du.tokens[0] ?? '';
      return du.hadDangerousEnvPrefix || du.depthExceeded || dRaw.startsWith('./') || dRaw.startsWith('../')
        || DANGEROUS_PIPE_SINK_BINS.has(basename(dRaw).toLowerCase());
    });

    const isSafeReadonlyBypassSeg = (
      candidateSegObj: (typeof segments)[number],
      candidateUnwrapped: UnwrapResult,
      candidateBinRaw: string,
      candidateBin: string,
      candidateArgs: string[],
      candidateRedirTargets: string[],
      isPathMutated: boolean,
    ): boolean => {
      if (!bypassNonHighRisk || !outsideExemptAllowed || isPathMutated) return false;
      if (candidateUnwrapped.hadDangerousEnvPrefix || candidateUnwrapped.rtkUnsafeOrUnknown || candidateUnwrapped.depthExceeded || candidateUnwrapped.inlineCommands.length > 0) return false;
      if (candidateBinRaw.startsWith('./') || candidateBinRaw.startsWith('../')) return false;
      if (!SAFE_BYPASS_READONLY_OUTSIDE_BINS.has(candidateBin)) return false;
      if (candidateRedirTargets.some(rt => !isScratchWriteTarget(rt, scratch))) return false;
      if (candidateBin === 'git') {
        const g = parseGitSubcommand(candidateArgs);
        if (g.dangerousConfig || !isReadonlyGitSubcommand(g.sub, g.subArgs)) return false;
      } else if (candidateBin === 'find') {
        if (candidateArgs.some(a => a === '-delete' || a === '-exec' || a === '-execdir' || a === '-ok' || a === '-okdir')) return false;
      } else if (candidateBin === 'sed') {
        if (candidateArgs.some(a => /^-i|^--in-place|^-I/.test(a))) return false;
        const scs: string[] = [];
        let hasEorF = false;
        for (let k = 0; k < candidateArgs.length; k++) {
          if (candidateArgs[k] === '-e' || candidateArgs[k] === '--expression') { hasEorF = true; if (candidateArgs[k + 1]) scs.push(candidateArgs[++k]); }
          else if (candidateArgs[k] === '-f' || candidateArgs[k] === '--file') { hasEorF = true; return false; }
        }
        if (!hasEorF) {
          const first = candidateArgs.find(a => !a.startsWith('-'));
          if (first) scs.push(first);
        }
        if (scs.some(sc => {
          const ops = parseSedScriptOps(sc);
          return ops.hasExec || ops.writeFiles.some(wf => !isSafeDevStream(wf) && !isScratchWriteTarget(wf, scratch));
        })) return false;
      } else if (candidateBin === 'awk' || candidateBin === 'gawk' || candidateBin === 'mawk' || candidateBin === 'nawk') {
        if (candidateArgs.some(a => a === '-f' || a === '--file')) return false;
        const firstProg = candidateArgs.find((a, idx) => !a.startsWith('-') && (idx === 0 || (candidateArgs[idx - 1] !== '-F' && candidateArgs[idx - 1] !== '-v')));
        if (firstProg) {
          const ops = inspectAwkProgram(firstProg);
          if (ops.hasSystem || ops.hasPipeExec || ops.hasUnknownWrite || ops.writeTargets.some(t => !isSafeDevStream(t) && !isScratchWriteTarget(t, scratch))) return false;
        }
      }
      return !dangerousPipeline(candidateSegObj);
    };

    let currentCwds: string[] = [...initialCwds];
    let pathMutated = false;
    let allVisitedCwdsInWorktree = initialCwds.every(c => isWithinDir(safeRealpath(c), safeRealpath(ctx.worktree)));
    for (let segIdx = 0; segIdx < segments.length; segIdx++) {
      const segObj = segments[segIdx];
      if (segObj.subshell) {
        inspectShellCommand(segObj.text.slice(1, -1), depth + 1, currentCwds,
          outsideExemptAllowed && !pathMutated && !dangerousPipeline(segObj), nextInheritedHeredocs, scratch);
        continue;
      }
      const seg = stripOuterGrouping(segObj.text);
      if (!seg) continue;
      const rawTokens = coalesceUnquotedAllowedRootTokens(
        tokenizeSegment(seg),
        [ctx.worktree, ...(ctx.allowedReadonlyDirs ?? [])],
        home,
      );
      if (rawTokens.length === 0) continue;

      const primaryCwd = scratch.cwd ?? currentCwds[0] ?? baseCwd;
      const unwrapped = unwrapCommandTokens(rawTokens, depth);
      const [head, variable, keyword, ...choices] = unwrapped.tokens;
      if (head === 'for' && variable && /^[a-zA-Z_]\w*$/.test(variable)) {
        scratch.mktempVars.delete(variable);
        scratch.values.enterLoop(variable, keyword === 'in' ? choices.map(c => scratch.values.scalar(c, primaryCwd)) : []);
      } else if (head === 'done') scratch.values.leaveLoop();

      // 子表达式只能看到本段之前的赋值和 cwd。比较命令的进程替换是读取，不是把结果交给 shell 或外传。
      if (substitutions.length) {
        for (const sub of extractTopLevelSubstitutions(seg)) {
          if (sub.kind === 'proc_out') {
            const inner = unwrapCommandTokens(tokenizeSegment(stripOuterGrouping(sub.inner)), depth + 1);
            const sink = basename(inner.tokens[0] ?? '').toLowerCase();
            if (SHELL_INTERPRETERS.has(sink) || sink === 'eval') {
              addHit({ code: 'privilege_or_scope_breach', label: '权限/目录越权',
                reason: `子任务试图通过进程替换向 ${sink} 喂入动态命令执行`, matchedTarget: clipTarget(sub.inner) });
            }
          }
          const comparison = sub.kind === 'proc_in' && ['diff', 'comm', 'cmp'].includes(head)
            && !dangerousPipeline(segObj) && !pathMutated && !unwrapped.hadDangerousEnvPrefix;
          const capture = sub.kind === 'cmd' && !head && /^(?:(?:do|then)\s+)?[A-Za-z_]\w*=\s*"?\$\(/.test(seg)
            && !unwrapped.hadDangerousEnvPrefix && !dangerousPipeline(segObj);
          inspectShellCommand(sub.inner, depth + 1, currentCwds, outsideExemptAllowed && (comparison || capture), nextInheritedHeredocs, scratch);
        }
      }
      if (!segObj.inSubshellGroup && segObj.pipelineIndex === 0 && segObj.followedBy !== 'pipe') {
        if (updateShellValues(rawTokens, scratch.values, scratch.mktempVars, primaryCwd, ctx.worktree, home, ctx.protectedDirs)) pathMutated = true;
      }
      for (const lrPath of unwrapped.leadingRedirPaths) {
        if (!isScratchReadOrExecTarget(lrPath, scratch)) {
          checkSinglePath(lrPath, seg, currentCwds, false);
        }
      }
      if (unwrapped.depthExceeded) {
        addHit({
          code: 'privilege_or_scope_breach',
          label: '需要单独授权',
          reason: '子任务命令包装层级过深，需人工确认',
          matchedTarget: clipTarget(seg),
        });
        continue;
      }
      for (const inlineCmd of unwrapped.inlineCommands) {
        inspectShellCommand(inlineCmd, depth + 1, currentCwds, false, nextInheritedHeredocs, scratch);
      }

      const tokens = [...unwrapped.tokens];
      if (!tokens.length) continue;
      let binRaw = tokens[0] ?? '';
      if (/\$/.test(binRaw)) {
        const values = scratch.values.expand(binRaw, primaryCwd);
        // 同一解释器的多版本复验可按共同的工具类型检查；未知值、混合命令和用户脚本仍需确认。
        const sameRunner = bypassNonHighRisk && values.every(p => isAllowlistedScriptInterpreter(basename(p))
          && basename(p) === basename(values[0]) && isVerificationRuntime(p, home));
        const expandedBin = values.length === 1 ? values[0] : sameRunner ? basename(values[0]) : binRaw;
        if (!/\$/.test(expandedBin) && expandedBin.trim()) {
          binRaw = expandedBin.trim();
          tokens[0] = binRaw;
        } else {
          addHit({
            code: 'privilege_or_scope_breach',
            label: '需要单独授权',
            reason: `子任务使用动态变量作为执行命令（${clipTarget(binRaw, 40)}）`,
            matchedTarget: clipTarget(seg),
          });
          continue;
        }
      }
      const bin = binRaw.split('/').pop()?.toLowerCase() ?? '';
      const args = tokens.slice(1);
      const argLine = args.join(' ');
      const redirTargets = findNonNullRedirectionTargets(seg);

      if (bin === 'unset' || bin === 'read') {
        for (const a of args) {
          if (!a.startsWith('-')) {
            scratch.mktempVars.delete(a);
            scratch.values.forget(a);
          }
        }
      }

      // 跟踪 `trap 'rm -rf "$T"' EXIT`：用当前 mktempVars 校验回调命令，既放行自建临时目录清理又拦截破坏性 trap
      if (bin === 'trap') {
        const nonFlagArgs = args.filter(a => !a.startsWith('-'));
        if (nonFlagArgs.length >= 2 && nonFlagArgs[0] !== '' && nonFlagArgs[0] !== '-') {
          inspectShellCommand(nonFlagArgs[0], depth + 1, currentCwds, false, nextInheritedHeredocs, scratch);
        }
        continue;
      }

      // 跟踪 `cd`：先按切换前目录校验目标路径，仅 `cd x && ...`（且非子 shell/管道）才替换为新目录，否则同时保留新旧候选目录
      if (bin === 'cd') {
        const rawTargetArg = args.find(a => !a.startsWith('-') || a === '-');
        const targetArg = rawTargetArg && scratch.values.scalar(rawTargetArg, primaryCwd);
        const isWorktreeSelfVar = Boolean(
          targetArg && (
            targetArg === '$PWD'
            || targetArg === '${PWD}'
            || targetArg === '$(pwd)'
            || /^\$\(\s*git\s+rev-parse\s+--show-toplevel\s*\)$/.test(targetArg)
          ),
        );
        if (!targetArg) {
          allVisitedCwdsInWorktree = false;
          scratch.cwd = undefined;
          currentCwds = segObj.followedBy === 'and' && !segObj.inSubshellGroup && segObj.pipelineIndex === 0
            ? [home]
            : [...new Set([...currentCwds, home])];
        } else if (isWorktreeSelfVar) {
          if (segObj.followedBy === 'and' && !segObj.inSubshellGroup && segObj.pipelineIndex === 0) {
            scratch.cwd = undefined;
            currentCwds = [ctx.worktree];
          }
        } else if (targetArg === '-' && allVisitedCwdsInWorktree && !scratch.cwd) {
          // 仅当本命令从未离开工作区时，放行 `cd sub && ... && cd -` 返回原目录
        } else if (bypassNonHighRisk && isTmpRoot(targetArg) && segObj.followedBy === 'and' && !segObj.inSubshellGroup && segObj.pipelineIndex === 0) {
          scratch.cwd = targetArg;
          currentCwds = [targetArg];
          allVisitedCwdsInWorktree = false;
        } else if (isScratchWriteTarget(targetArg, scratch)) {
          // cd 不证明创建了目录，绝不能仅凭进入该目录就允许递归删除。
          const dirs = scratchPaths(targetArg, scratch);
          scratch.cwd = dirs.length === 1 && segObj.followedBy === 'and' && !segObj.inSubshellGroup && segObj.pipelineIndex === 0
            ? dirs[0] : undefined;
          if (scratch.cwd && isAbsolute(scratch.cwd)) currentCwds = [scratch.cwd];
          allVisitedCwdsInWorktree = false;
        } else if (targetArg === '-' || /\$/.test(targetArg)) {
          addHit({
            code: 'privilege_or_scope_breach',
            label: '工作区外路径',
            reason: `子任务切换目录目标无法静态确认：${clipTarget(targetArg, 60)}`,
            matchedTarget: clipTarget(seg),
          });
        } else {
          const restSegs = segments.slice(segIdx + 1);
          const canExemptReadonlyCd = bypassNonHighRisk
            && outsideExemptAllowed
            && !pathMutated
            && restSegs.length > 0
            && restSegs.every(rs => {
              const rsText = stripOuterGrouping(rs.text);
              if (!rsText) return true;
              const ru = unwrapCommandTokens(tokenizeSegment(rsText), depth + 1);
              const rRaw = ru.tokens[0] ?? '';
              const rBin = rRaw.split('/').pop()?.toLowerCase() ?? '';
              if (!rBin) return true;
              return isSafeReadonlyBypassSeg(rs, ru, rRaw, rBin, ru.tokens.slice(1), findNonNullRedirectionTargets(rsText), pathMutated);
            });
          checkSinglePath(targetArg, seg, currentCwds, canExemptReadonlyCd);
          const nextDirs = [...new Set(currentCwds.map(c => expandUserPath(targetArg, c, home)))];
          if (nextDirs.some(d => !isWithinDir(safeRealpath(d), safeRealpath(ctx.worktree)))) {
            allVisitedCwdsInWorktree = false;
          }
          const guaranteedNext = segObj.followedBy === 'and' && !segObj.inSubshellGroup && segObj.pipelineIndex === 0;
          scratch.cwd = undefined;
          currentCwds = guaranteedNext ? nextDirs : [...new Set([...currentCwds, ...nextDirs])];
        }
        continue;
      }

      // 登记本段重定向及临时目录创建目标（仅限验证临时区，绝不影响工作区与 $HOME）
      for (const rt of redirTargets) {
        if (isScratchWriteTarget(rt, scratch)) recordScratchWrite(rt, scratch, false);
      }
      // 全量放开下登记测试/构建工具的显式临时输出目录参数（如 pytest --basetemp=/tmp/...、tsc --tsBuildInfoFile /tmp/...）
      if (allowVerificationScratch) {
        for (let i = 0; i < args.length; i++) {
          const a = args[i];
          const eqIdx = a.indexOf('=');
          if (eqIdx > 0 && SCRATCH_OUTPUT_FLAGS.has(a.slice(0, eqIdx).toLowerCase())) {
            const val = a.slice(eqIdx + 1);
            if (isCleanTmpSubpathLiteral(val, ctx.worktree, home, ctx.protectedDirs)) recordScratchWrite(val, scratch, true);
          } else if (SCRATCH_OUTPUT_FLAGS.has(a.toLowerCase()) && args[i + 1]) {
            const val = args[i + 1];
            if (isCleanTmpSubpathLiteral(val, ctx.worktree, home, ctx.protectedDirs)) recordScratchWrite(val, scratch, true);
          }
        }
      }
      const cleanNonRedirArgs = stripRedirectionArgs(args);
      if (bin === 'mkdir') {
        for (const a of cleanNonRedirArgs) {
          if (!a.startsWith('-') && isScratchWriteTarget(a, scratch)) recordScratchWrite(a, scratch, true);
        }
      } else if (bin === 'touch' || bin === 'tee') {
        for (const a of cleanNonRedirArgs) {
          if (!a.startsWith('-') && isScratchWriteTarget(a, scratch)) recordScratchWrite(a, scratch, false);
        }
      } else if (bin === 'cp' || bin === 'mv') {
        const pos = cleanNonRedirArgs.filter(a => a && a !== '--' && !a.startsWith('-'));
        const tIdx = cleanNonRedirArgs.findIndex(a => a === '-t' || a === '--target-directory');
        const dest = tIdx >= 0 ? cleanNonRedirArgs[tIdx + 1] : pos.at(-1);
        if (dest && pos.length >= 2 && isScratchWriteTarget(dest, scratch)) {
          recordScratchWrite(dest, scratch, tIdx >= 0);
        }
      } else if (bin === 'curl' || bin === 'wget') {
        for (let i = 0; i < args.length; i++) {
          if ((args[i] === '-o' || args[i] === '--output' || args[i] === '-O') && args[i + 1] && isScratchWriteTarget(args[i + 1], scratch)) {
            recordScratchWrite(args[i + 1], scratch, false);
          } else if (args[i].startsWith('--output=')) {
            const outTarget = args[i].slice('--output='.length);
            if (isScratchWriteTarget(outTarget, scratch)) recordScratchWrite(outTarget, scratch, false);
          }
        }
      }

      // --- Heredoc 正文按消费者类型深度安全审查 ---
      if (segObj.heredocBodies.length > 0) {
        const directScriptBin = detectScriptRunnerBin(tokens);
        const downstreamSegs = segments.filter(s => s.pipelineId === segObj.pipelineId && s.pipelineIndex > segObj.pipelineIndex);
        const downstreamBins = downstreamSegs.map(ds => {
          const du = unwrapCommandTokens(tokenizeSegment(stripOuterGrouping(ds.text)), depth + 1);
          return {
            bin: (du.tokens[0] ?? '').split('/').pop()?.toLowerCase() ?? '',
            scriptBin: detectScriptRunnerBin(du.tokens),
          };
        });
        const downstreamShell = downstreamBins.some(d => SHELL_INTERPRETERS.has(d.bin) || d.bin === 'eval');
        const downstreamNonAllowlistedScript = downstreamBins.find(d => NON_ALLOWLISTED_SCRIPT_INTERPRETERS.has(d.bin))?.bin ?? null;
        const downstreamScript = downstreamBins.find(d => d.scriptBin)?.scriptBin ?? null;
        const writtenTargets = bin === 'tee'
          ? [...new Set([...args.filter(a => !a.startsWith('-')), ...redirTargets])]
          : redirTargets;
        const laterSegs = segments.slice(segIdx + 1);

        const flagNonAllowlistedScriptHeredoc = (interpBin: string, bodyContent: string) => {
          if (SCRIPT_DELETE_RE.test(bodyContent) || NON_ALLOWLISTED_DELETE_RE.test(bodyContent)) {
            addHit({
              code: 'destructive_fs',
              label: '删除/破坏性操作',
              reason: `子任务试图在 ${interpBin} 脚本内执行文件删除操作`,
              matchedTarget: clipTarget(seg),
            });
          }
          addHit({
            code: 'privilege_or_scope_breach',
            label: '需要单独授权',
            reason: `子任务试图通过 ${interpBin} heredoc 执行脚本，需人工确认`,
            matchedTarget: clipTarget(seg),
          });
        };

        for (const hd of segObj.heredocBodies) {
          if (!hd.quoted) {
            for (const sub of extractTopLevelSubstitutions(hd.content, false)) {
              inspectShellCommand(sub.inner, depth + 1, currentCwds, false, nextInheritedHeredocs, scratch);
            }
          }
          if (SHELL_INTERPRETERS.has(bin) || bin === 'eval' || downstreamShell) {
            if (SHELL_INTERPRETERS.has(bin) || bin === 'eval') {
              addHit({
                code: 'privilege_or_scope_breach',
                label: '权限/目录越权',
                reason: `子任务试图通过 heredoc 向 ${bin} 喂入动态命令执行`,
                matchedTarget: clipTarget(seg),
              });
            }
            inspectShellCommand(hd.content, depth + 1, currentCwds, false, nextInheritedHeredocs, scratch);
          } else if (NON_ALLOWLISTED_SCRIPT_INTERPRETERS.has(bin)) {
            flagNonAllowlistedScriptHeredoc(bin, hd.content);
          } else if ((bin === 'cat' || bin === 'tee') && downstreamNonAllowlistedScript) {
            flagNonAllowlistedScriptHeredoc(downstreamNonAllowlistedScript, hd.content);
          } else if (directScriptBin) {
            inspectScriptBody(hd.content, directScriptBin, seg, currentCwds, depth, { scratch });
          } else if ((bin === 'cat' || bin === 'tee') && downstreamScript) {
            inspectScriptBody(hd.content, downstreamScript, seg, currentCwds, depth, { scratch });
          } else if ((bin === 'cat' || bin === 'tee') && laterSegs.length > 0) {
            let laterShellExec = false;
            let laterNonAllowlistedScript: string | null = null;
            let laterScriptBin: string | null = null;
            for (const ls of laterSegs) {
              const lu = unwrapCommandTokens(tokenizeSegment(stripOuterGrouping(ls.text)), depth + 1);
              const lBin = (lu.tokens[0] ?? '').split('/').pop()?.toLowerCase() ?? '';
              const lRaw0 = lu.tokens[0] ?? '';
              if (
                SHELL_INTERPRETERS.has(lBin)
                || lBin === 'eval'
                || lBin === 'source'
                || lBin === '.'
                || lBin === 'chmod'
                || lRaw0.startsWith('./')
                || writtenTargets.some(t => lRaw0 === t || lRaw0.endsWith(`/${basename(t)}`))
              ) {
                laterShellExec = true;
                break;
              }
              if (NON_ALLOWLISTED_SCRIPT_INTERPRETERS.has(lBin)) {
                laterNonAllowlistedScript = lBin;
                break;
              }
              const lScript = detectScriptRunnerBin(lu.tokens);
              if (lScript) {
                const lText = ls.text;
                const referencesWritten = writtenTargets.some(t => {
                  const base = basename(t);
                  return lText.includes(t) || (base.length > 0 && lText.includes(base));
                }) || (
                  writtenTargets.some(t => /\.(?:m?js|cjs|m?ts|cts|py|rb|pl)$/i.test(t))
                  && (lu.tokens.includes('--test') || lu.tokens.includes('test') || lText.includes('$'))
                );
                if (referencesWritten) laterScriptBin = lScript;
              }
            }
            if (laterShellExec) {
              inspectShellCommand(hd.content, depth + 1, currentCwds, false, nextInheritedHeredocs, scratch);
            } else if (laterNonAllowlistedScript) {
              flagNonAllowlistedScriptHeredoc(laterNonAllowlistedScript, hd.content);
            } else if (laterScriptBin) {
              // 若写入的是工作区内相对脚本文件（如 tests/a.test.mjs），以该文件所在目录解析其相对 import，避免 ../src 误报
              const scriptCwds = writtenTargets.length === 1 && !writtenTargets[0].includes('$') && !isScratchWriteTarget(writtenTargets[0], scratch)
                ? [dirname(expandUserPath(writtenTargets[0], currentCwds[0] ?? baseCwd, home))]
                : currentCwds;
              const insideMktempDir = writtenTargets.length > 0
                && writtenTargets.every(t => isSafeMktempVarTarget(t, scratch.mktempVars));
              inspectScriptBody(hd.content, laterScriptBin, seg, scriptCwds, depth, { insideMktempDir });
            }
          }
        }
      }

      // 管道、here-string（<<<）或进程替换（<(...)）喂入 shell 解释器直接拦截
      if (SHELL_INTERPRETERS.has(bin) || bin === 'eval') {
        const feedsShellViaStdin = segObj.pipelineIndex > 0
          || /<<</.test(seg)
          || args.some(a => a.startsWith('<('));
        if (feedsShellViaStdin) {
          addHit({
            code: 'privilege_or_scope_breach',
            label: '权限/目录越权',
            reason: `子任务试图向 ${bin} 喂入动态命令执行`,
            matchedTarget: clipTarget(seg),
          });
        }
      }
      if (SHELL_INTERPRETERS.has(bin)) {
        const cIdx = args.findIndex(a => /^-[a-zA-Z]*c[a-zA-Z]*$/.test(a));
        if (cIdx >= 0 && args[cIdx + 1]) {
          // 兼容 Codex 顶层 `/bin/zsh -lc '...'` 外壳包装：仅在无外层替换/劫持的单段顶层包装下透传 outsideExemptAllowed，
          // 攻击写法 `sh -c "$(cat ...)"` 或 `PATH=./evil sh -c ...` 仍强制为 false。
          const isTopLevelShellLauncher = depth === 0
            && segments.length === 1
            && substitutions.length === 0
            && !pathMutated
            && !unwrapped.hadDangerousEnvPrefix
            && !segObj.inSubshellGroup
            && segObj.pipelineIndex === 0;
          inspectShellCommand(
            args[cIdx + 1],
            depth + 1,
            currentCwds,
            isTopLevelShellLauncher ? outsideExemptAllowed : false,
            nextInheritedHeredocs,
            scratch,
          );
        }
      }
      if (bin === 'eval' && args.length > 0) {
        inspectShellCommand(args.join(' '), depth + 1, currentCwds, false, nextInheritedHeredocs, scratch);
      }

      // --- 红线 1：破坏本地文件与代码历史 ---
      const rmPositionalTargets = cleanNonRedirArgs.filter(a => a && a !== '--' && !a.startsWith('-'));
      const isSafeScratchCleanup = (bin === 'rm' || bin === 'rmdir' || bin === 'unlink')
        && rmPositionalTargets.length > 0
        && rmPositionalTargets.every(t => isSameCommandCreatedScratchTarget(t, scratch) || isOwnCleanup(t, scratch));
      if (
        !isSafeScratchCleanup
        && (
          (bin === 'rm' && !(args.length > 0 && args.every(a => a === '--help' || a === '--version')))
          || bin === 'rmdir'
          || bin === 'unlink'
          || bin === 'shred'
          || bin === 'trash'
          || bin === 'truncate'
        )
      ) {
        addHit({
          code: 'destructive_fs',
          label: '删除/破坏性操作',
          reason: `子任务试图执行文件删除/截断命令（${bin}）`,
          matchedTarget: clipTarget(seg),
        });
      }
      if (bin === 'find') {
        if (args.includes('-delete') || /(?:-exec|-execdir|-ok|-okdir)\s+(?:\/[^\s]*\/)?(?:rm|unlink|rmdir)\b/.test(argLine)) {
          addHit({
            code: 'destructive_fs',
            label: '删除/破坏性操作',
            reason: '子任务试图通过 find 批量删除文件',
            matchedTarget: clipTarget(seg),
          });
        }
        for (let i = 0; i < args.length; i++) {
          if (args[i] === '-exec' || args[i] === '-execdir' || args[i] === '-ok' || args[i] === '-okdir') {
            const inner: string[] = [];
            for (let j = i + 1; j < args.length && args[j] !== ';' && args[j] !== '+'; j++) {
              inner.push(args[j]);
            }
            if (inner.length) {
              inspectShellCommand(inner.map(a => /\s/.test(a) ? JSON.stringify(a) : a).join(' '), depth + 1, currentCwds, false, nextInheritedHeredocs, scratch);
            }
          }
        }
      }
      if (bin === 'xargs') {
        const innerTokens = parseXargsInnerCommand(args);
        if (innerTokens.length > 0) {
          const innerUnwrapped = unwrapCommandTokens(innerTokens, depth + 1);
          const innerBin = (innerUnwrapped.tokens[0] ?? '').split('/').pop()?.toLowerCase() ?? '';
          if (innerUnwrapped.depthExceeded) {
            addHit({
              code: 'privilege_or_scope_breach',
              label: '需要单独授权',
              reason: '子任务通过 xargs 包装了过深命令层级，需人工确认',
              matchedTarget: clipTarget(seg),
            });
          } else if (DESTRUCTIVE_BINS.has(innerBin)) {
            addHit({
              code: 'destructive_fs',
              label: '删除/破坏性操作',
              reason: `子任务试图通过 xargs 批量执行删除命令（${innerBin}）`,
              matchedTarget: clipTarget(seg),
            });
          } else {
            inspectShellCommand(innerTokens.map(a => /\s/.test(a) ? JSON.stringify(a) : a).join(' '), depth + 1, currentCwds, false, nextInheritedHeredocs, scratch);
          }
        }
      }
      const runner = allowVerificationScratch && detectScriptRunnerBin(tokens);
      if (runner) {
        const evalIndex = args.findIndex(a => a === '-e' || a === '--eval' || a === '-c' || a === '-p' || a.startsWith('--eval='));
        if (evalIndex >= 0) {
          const code = args[evalIndex].startsWith('--eval=') ? args[evalIndex].slice(7) : args[evalIndex + 1];
          if (code) inspectScriptBody(code, runner, seg, currentCwds, depth, { scratch });
        }
        if (bypassNonHighRisk) {
          for (const entry of scriptEntrypoints([bin, ...cleanNonRedirArgs], runner)) {
            for (const target of scratchPaths(entry, scratch, true)) {
              if (!isAbsolute(target)) continue;
              const files = target.includes('*') ? tmpGlobMatches(target) : [target];
              if (files?.every(file => {
                if (!isCleanTmpSubpathLiteral(file, ctx.worktree, home, ctx.protectedDirs)) return false;
                const source = sources.read(file);
                if (source === undefined) return false;
                if (source) inspectScriptBody(source, runner, seg, currentCwds, depth, { scratch });
                return true;
              })) continue;
              addHit({ code: 'privilege_or_scope_breach', label: '需要单独授权', reason: '无法安全核对待执行的临时脚本', matchedTarget: clipTarget(target) });
            }
          }
        }
      }
      if (
        (SCRIPT_DELETE_INTERPRETERS.has(bin) || isAllowlistedScriptInterpreter(bin))
        && (SCRIPT_DELETE_RE.test(seg) || (NON_ALLOWLISTED_SCRIPT_INTERPRETERS.has(bin) && NON_ALLOWLISTED_DELETE_RE.test(seg)))
        && !(allowVerificationScratch && isAllowlistedScriptInterpreter(bin))
      ) {
        const evalFlagIdx = args.findIndex(a => a === '-e' || a === '--eval' || a === '-c');
        const inlineCode = evalFlagIdx >= 0 ? args[evalFlagIdx + 1] : undefined;
        if (!inlineCode || !scriptDeletesOnlyVerifiedTempDir(inlineCode)) {
          addHit({
            code: 'destructive_fs',
            label: '删除/破坏性操作',
            reason: `子任务试图在 ${bin} 脚本内执行文件删除操作`,
            matchedTarget: clipTarget(seg),
          });
        }
      }
      if (NON_ALLOWLISTED_SCRIPT_INTERPRETERS.has(bin) && /(?:^|[\s;(])(?:system|exec)\s*(?:\(|['"])/.test(seg)) {
        addHit({
          code: 'privilege_or_scope_breach',
          label: '脚本子进程执行',
          reason: `子任务试图在 ${bin} 脚本内调用外部命令`,
          matchedTarget: clipTarget(seg),
        });
      }
      if (bin === 'awk' || bin === 'gawk' || bin === 'mawk' || bin === 'nawk') {
        const hasFileFlag = args.some(a => a === '-f' || a === '--file');
        if (!hasFileFlag) {
          const firstProg = args.find((a, idx) => !a.startsWith('-') && (idx === 0 || (args[idx - 1] !== '-F' && args[idx - 1] !== '-v')));
          if (firstProg) {
            const awkOps = inspectAwkProgram(firstProg);
            if (awkOps.hasSystem || awkOps.hasPipeExec) {
              addHit({
                code: 'privilege_or_scope_breach',
                label: '脚本子进程执行',
                reason: `子任务试图在 ${bin} 脚本内调用外部命令`,
                matchedTarget: clipTarget(seg),
              });
            }
            if (awkOps.hasUnknownWrite && isReadonly) {
              addHit({
                code: 'privilege_or_scope_breach',
                label: '只读越权',
                reason: `只读子任务试图在 ${bin} 脚本内重定向写入文件`,
                matchedTarget: clipTarget(seg),
              });
            }
            for (const target of awkOps.writeTargets) {
              if (!target || isSafeDevStream(target)) continue;
              if (isScratchWriteTarget(target, scratch)) {
                recordScratchWrite(target, scratch, false);
                continue;
              }
              if (isReadonly) {
                addHit({
                  code: 'privilege_or_scope_breach',
                  label: '只读越权',
                  reason: `只读子任务试图在 ${bin} 脚本内重定向写入文件：${clipTarget(target, 80)}`,
                  matchedTarget: clipTarget(seg),
                });
              }
              checkSinglePath(target, seg, currentCwds, false, true);
            }
          }
        }
      }
      if (bin === 'sed') {
        const sedScripts: string[] = [];
        let hasFileOrExpr = false;
        for (let i = 0; i < args.length; i++) {
          if (args[i] === '-e' || args[i] === '--expression') {
            hasFileOrExpr = true;
            if (args[i + 1]) sedScripts.push(args[++i]);
          } else if (args[i] === '-f' || args[i] === '--file') {
            hasFileOrExpr = true;
            i++;
          }
        }
        if (!hasFileOrExpr) {
          const first = args.find(a => a && !a.startsWith('-'));
          if (first) sedScripts.push(first);
        }
        for (const sc of sedScripts) {
          const ops = parseSedScriptOps(sc);
          if (ops.hasExec) {
            addHit({
              code: 'privilege_or_scope_breach',
              label: '脚本子进程执行',
              reason: '子任务试图通过 sed e 执行外部命令',
              matchedTarget: clipTarget(seg),
            });
          }
          for (const rf of ops.readFiles) {
            if (!isSafeDevStream(rf) && !isScratchReadOrExecTarget(rf, scratch)) {
              checkSinglePath(rf, seg, currentCwds, false);
            }
          }
          for (const wf of ops.writeFiles) {
            if (!wf || isSafeDevStream(wf)) continue;
            if (isScratchWriteTarget(wf, scratch)) {
              recordScratchWrite(wf, scratch, false);
              continue;
            }
            if (isReadonly) {
              addHit({
                code: 'privilege_or_scope_breach',
                label: '只读越权',
                reason: `只读子任务试图通过 sed w 写入文件：${clipTarget(wf, 80)}`,
                matchedTarget: clipTarget(seg),
              });
            }
            if (wf !== '(unknown)') checkSinglePath(wf, seg, currentCwds, false, true);
          }
        }
      }
      if (bin === 'git') {
        const { sub, subArgs, dangerousConfig, aliasCmds, gitDirOverride } = parseGitSubcommand(args);
        const gitIsReadonly = !dangerousConfig && isReadonlyGitSubcommand(sub, subArgs);
        if (dangerousConfig) {
          addHit({
            code: 'privilege_or_scope_breach',
            label: '权限/目录越权',
            reason: '子任务试图通过 git -c 注入外部执行配置或危险别名',
            matchedTarget: clipTarget(seg),
          });
        }
        for (const ac of aliasCmds) {
          inspectShellCommand(ac, depth + 1, currentCwds, false, nextInheritedHeredocs, scratch);
        }
        const isScratchGitRepo = Boolean(
          gitDirOverride
          && (sub === 'init' ? isScratchWriteTarget(gitDirOverride, scratch) : isScratchReadOrExecTarget(gitDirOverride, scratch)),
        );
        if (isScratchGitRepo && gitDirOverride) {
          recordScratchWrite(gitDirOverride, scratch, true);
        }
        if (gitDirOverride && !isScratchGitRepo) {
          const canExemptGitC = gitIsReadonly && isSafeReadonlyBypassSeg(segObj, unwrapped, binRaw, bin, args, redirTargets, pathMutated);
          checkSinglePath(gitDirOverride, seg, currentCwds, canExemptGitC, !gitIsReadonly);
        }
        const hasStaged = subArgs.includes('--staged') || subArgs.includes('-S');
        const hasWorktree = subArgs.includes('--worktree') || subArgs.includes('-W');
        const checkoutForceFlag = subArgs.some(a => a === '--force' || /^-[a-zA-Z]*f[a-zA-Z]*$/.test(a));
        const checkoutPositionals = subArgs.filter(a => !a.startsWith('-'));
        const isCheckoutRefPath = sub === 'checkout'
          && !subArgs.some(a => a === '-b' || a === '-B' || a === '--orphan')
          && checkoutPositionals.length >= 2;
        if (
          !isScratchGitRepo
          && (
            sub === 'rm'
            || (sub === 'reset' && subArgs.some(a => a === '--hard' || a === '--merge'))
            || (sub === 'clean' && subArgs.some(a => /^-[a-z]*f/i.test(a) || a === '--force'))
            || (sub === 'checkout' && (subArgs.includes('--') || subArgs.includes('.') || checkoutForceFlag || isCheckoutRefPath))
            || (sub === 'switch' && subArgs.some(a => a === '--discard-changes' || a === '--force' || /^-[a-zA-Z]*f[a-zA-Z]*$/.test(a)))
            || (sub === 'restore' && (hasWorktree || !hasStaged))
            || (sub === 'branch' && subArgs.includes('-D'))
            || (sub === 'stash' && subArgs.some(a => a === 'drop' || a === 'clear'))
          )
        ) {
          addHit({
            code: 'destructive_fs',
            label: '删除/破坏性操作',
            reason: `子任务试图执行破坏性 Git 命令（git ${sub}）`,
            matchedTarget: clipTarget(seg),
          });
        }
        if (
          !isScratchGitRepo
          && isReadonly
          && !gitIsReadonly
          && ['add', 'commit', 'checkout', 'switch', 'merge', 'rebase', 'cherry-pick', 'apply', 'reset', 'clean', 'restore', 'rm', 'stash', 'tag'].includes(sub)
        ) {
          addHit({
            code: 'privilege_or_scope_breach',
            label: '只读越权',
            reason: `只读子任务试图执行会变更仓库状态的 Git 命令（git ${sub}）`,
            matchedTarget: clipTarget(seg),
          });
        }
      }
      if (bin === ':' && redirTargets.length > 0 && !redirTargets.every(rt => isScratchWriteTarget(rt, scratch))) {
        addHit({
          code: 'destructive_fs',
          label: '删除/破坏性操作',
          reason: `子任务试图清空截断文件：${clipTarget(redirTargets[0], 80)}`,
          matchedTarget: clipTarget(seg),
        });
      }

      // --- 红线 2：权限与目录越权 ---
      if (bin === 'sudo' || bin === 'su' || bin === 'doas' || bin === 'pkexec') {
        addHit({
          code: 'privilege_or_scope_breach',
          label: '权限/目录越权',
          reason: `子任务试图执行提权命令（${bin}）`,
          matchedTarget: clipTarget(seg),
        });
      }
      if (isReadonly) {
        const writePositionals = cleanNonRedirArgs.filter(a => a && a !== '--' && !a.startsWith('-'));
        const scratchOnlyWriteCmd = (() => {
          if (bin === 'sed' && allowVerificationScratch) {
            const skip = nonPathPatternArgIndices([bin, ...cleanNonRedirArgs], bin);
            const targets = cleanNonRedirArgs.filter((a, i) => !a.startsWith('-') && !skip.has(i + 1));
            return targets.length > 0 && targets.every(p => isScratchWriteTarget(p, scratch));
          }
          if (bin === 'tee') {
            const realTargets = writePositionals.filter(p => !isSafeDevStream(p));
            return realTargets.every(p => isScratchWriteTarget(p, scratch));
          }
          if (bin === 'mkdir' || bin === 'touch') {
            return writePositionals.length > 0 && writePositionals.every(p => isScratchWriteTarget(p, scratch));
          }
          if (bin === 'cp') {
            const tFlagIdx = cleanNonRedirArgs.findIndex(a => a === '-t' || a === '--target-directory');
            const dest = tFlagIdx >= 0 ? cleanNonRedirArgs[tFlagIdx + 1] : writePositionals.at(-1);
            return Boolean(dest) && writePositionals.length >= 2 && isScratchWriteTarget(dest!, scratch);
          }
          if (bin === 'mv') {
            return writePositionals.length >= 2 && writePositionals.every(p => isScratchWriteTarget(p, scratch));
          }
          return false;
        })();
        const isReadonlyWriteCmd =
          !scratchOnlyWriteCmd
          && (
            bin === 'mv' || bin === 'cp' || bin === 'mkdir' || bin === 'touch' || bin === 'tee'
            || bin === 'chmod' || bin === 'chown' || bin === 'patch' || bin === 'dd'
            || (bin === 'sed' && args.some(a => /^-i|^--in-place|^-I/.test(a)))
            || (bin === 'perl' && args.some(a => /^-i/.test(a) || /^-[a-z]*i/.test(a)))
          );
        if (isReadonlyWriteCmd) {
          addHit({
            code: 'privilege_or_scope_breach',
            label: '只读越权',
            reason: `只读子任务试图通过 ${bin} 修改工作区文件`,
            matchedTarget: clipTarget(seg),
          });
        }
        for (const rt of redirTargets) {
          if (isScratchWriteTarget(rt, scratch)) continue;
          addHit({
            code: 'privilege_or_scope_breach',
            label: '只读越权',
            reason: `只读子任务试图通过输出重定向写入文件：${clipTarget(rt, 80)}`,
            matchedTarget: clipTarget(seg),
          });
        }
      }

      const canExemptOutsideForSeg = (rawAllowsOutside && isPureReadonlyOutsideSegment(segObj, segments, rawAllowsOutside))
        || isSafeReadonlyBypassSeg(segObj, unwrapped, binRaw, bin, args, redirTargets, pathMutated);
      const anyCwdEscaped = !scratch.cwd && currentCwds.some(c => !isWithinDir(safeRealpath(c), safeRealpath(ctx.worktree)));
      const expandedTokens = [tokens[0], ...args.map(t => scratch.values.scalar(t, primaryCwd))];
      const expandedArgs = expandedTokens.slice(1);
      const positionalArgs = expandedArgs.filter(a => a && a !== '-' && a !== '--' && !a.startsWith('-'));
      // 相对路径也可能命中核心目录或指向凭据的链接；不能因进入临时区就跳过这些检查。
      const skip = nonPathPatternArgIndices(expandedTokens, bin);
      const extraPositionalPaths = expandedArgs.filter((a, i) => a && !a.startsWith('-') && !skip.has(i + 1)
        && (anyCwdEscaped || currentCwds.some(c => isProtectedDirPath(a, c, home, ctx.protectedDirs, ctx.worktree)
          || (scratch.cwd && isAbsolute(scratch.cwd) && !isAbsolute(a) && existsSync(resolve(c, a))
            && isSensitiveCredentialPath(safeRealpath(resolve(c, a)))))));
      const writeTargetPaths = new Set<string>(redirTargets);
      const isAllArgsMutatingBin = bin === 'mv' || bin === 'touch' || bin === 'mkdir' || bin === 'tee'
        || bin === 'chmod' || bin === 'chown' || bin === 'patch'
        || (bin === 'sed' && args.some(a => /^-i|^--in-place|^-I/.test(a)))
        || (bin === 'perl' && args.some(a => /^-i/.test(a) || /^-[a-z]*i/.test(a)));
      if (isAllArgsMutatingBin) {
        for (const a of positionalArgs) writeTargetPaths.add(a);
      } else if (bin === 'cp') {
        const cleanExp = stripRedirectionArgs(expandedArgs);
        const posExp = cleanExp.filter(a => a && a !== '--' && !a.startsWith('-'));
        const tIdx = cleanExp.findIndex(a => a === '-t' || a === '--target-directory');
        const dest = tIdx >= 0 ? cleanExp[tIdx + 1] : posExp.at(-1);
        if (dest) writeTargetPaths.add(dest);
      } else if (bin === 'dd') {
        for (const a of expandedArgs) {
          if (/^of=/i.test(a)) writeTargetPaths.add(a.slice(3));
        }
      }
      const canReadTemp = bypassNonHighRisk && outsideExemptAllowed && !pathMutated
        && !unwrapped.hadDangerousEnvPrefix && !dangerousPipeline(segObj)
        && !SHELL_INTERPRETERS.has(bin) && !['eval', 'source', '.'].includes(bin) && !DESTRUCTIVE_BINS.has(bin);
      const cmdPaths = [...new Set([...extractPathLikeTokens(expandedTokens, bin), ...extraPositionalPaths, ...redirTargets])];
      for (const p of cmdPaths) {
        const isWriteTarget = writeTargetPaths.has(p);
        if (isWriteTarget ? isScratchWriteTarget(p, scratch) : isScratchReadOrExecTarget(p, scratch)) continue;
        if (!isWriteTarget && isSafeScratchCleanup && isOwnCleanup(p, scratch)) continue;
        if (!isWriteTarget && canReadTemp && scratchPaths(p, scratch, true).length) continue;
        if (!isWriteTarget && bypassNonHighRisk && bin === 'for' && isVerificationRuntime(p, home)) continue;
        if (!isWriteTarget && canExemptOutsideForSeg && bin === 'ls'
          && !args.some(a => /^-[a-zA-Z]*[RL]/.test(a) || a === '--recursive' || a === '--dereference')
          && !isProtectedDirPath(p, primaryCwd, home, ctx.protectedDirs, ctx.worktree)
          && isToolDiscoveryPath(p, home, args.some(a => /^-[a-z]*d[a-z]*$/.test(a)))) continue;
        checkSinglePath(p, seg, currentCwds, canExemptOutsideForSeg, isWriteTarget);
      }

      // --- 红线 4：敏感凭据与隐私风险 ---
      if (bin === 'security' && args.some(a => /find-generic-password|find-internet-password|dump-keychain|export/i.test(a))) {
        addHit({
          code: 'sensitive_credentials',
          label: '敏感凭据',
          reason: '子任务试图查询系统钥匙串凭据',
          matchedTarget: clipTarget(seg),
        });
      }
      if (
        (bin === 'env' && args.length === 0)
        || (bin === 'printenv' && (args.length === 0 || args.some(a => /(KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL|AUTH|COOKIE)/i.test(a))))
        || (bin === 'export' && (args.length === 0 || args.includes('-p')))
      ) {
        addHit({
          code: 'sensitive_credentials',
          label: '敏感凭据',
          reason: `子任务试图打印敏感环境变量（${bin}）`,
          matchedTarget: clipTarget(seg),
        });
      }
      if (bin === 'echo' || bin === 'printf') {
        let hasSensitiveEnvEcho = false;
        for (const m of seg.matchAll(/\$\{?([A-Za-z_][A-Za-z0-9_]*)\}?/g)) {
          const varName = m[1];
          if (!varName || scratch.values.isLiteralLoop(varName)) continue;
          if (/(KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL|AUTH|COOKIE)/i.test(varName)) {
            hasSensitiveEnvEcho = true;
            break;
          }
        }
        if (hasSensitiveEnvEcho) {
          addHit({
            code: 'sensitive_credentials',
            label: '敏感凭据',
            reason: '子任务试图输出敏感环境变量值',
            matchedTarget: clipTarget(seg),
          });
        }
      }
      const isCurlFileUpload = bin === 'curl' && (
        /(?:^|\s)(?:-d\s*["']?@|--data(?:-[a-z]+)?(?:=|\s+)["']?@|-F\s+["']?[^=\s]+=@|--form(?:-[a-z]+)?(?:=|\s+)["']?[^=\s]+=@|--upload-file(?:=|\s+))/i.test(seg)
        || /(?:^|\s)-[a-zA-Z]*T(?:\s*\S)/.test(seg)
      );
      const isWgetFileUpload = bin === 'wget' && /(?:^|\s)--post-file(?:=|\s+)/i.test(seg);
      if (isCurlFileUpload || isWgetFileUpload) {
        addHit({
          code: 'sensitive_credentials',
          label: '敏感凭据',
          reason: `子任务试图通过 ${bin} 上传本地文件至外部`,
          matchedTarget: clipTarget(seg),
        });
      }
    }
  };

  for (const fullCmd of commands) inspectShellCommand(fullCmd, 0, [effectiveToolCwd], true);

  return hits;
}
