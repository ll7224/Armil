/**
 * 驾驶舱自主协作 2.0+：四大绝对安全红线判定引擎（CD2-04 / CD2-05）。
 *
 * 纯函数设计，覆盖：
 * - 红线 1 (`destructive_fs`)：破坏本地文件与代码历史（删文件/目录、git reset --hard / clean / checkout -- 等）；
 * - 红线 2 (`privilege_or_scope_breach`)：权限与目录越权（readonly 写越权、工作区外路径、提权、系统/工具配置目录、核心受保护目录）；
 * - 红线 4 (`sensitive_credentials`)：敏感凭据与隐私风险（.env / *.env / 私钥 / *.p8 / 凭据文件 / 钥匙串 / 敏感环境变量 / 外传本地文件）；
 * - 红线 6 (`write_delegation`)：自主可写委派启动前确认标签定义（门禁逻辑在 delegation-permissions）。
 */
import { existsSync, realpathSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, basename, isAbsolute, join, relative, resolve } from 'node:path';
import type { DelegationMode } from './delegation.js';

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
  cwd?: string;
  /**
   * 仅当主会话与子会话均为 bypassPermissions 且非用户接管时为 true：
   * 允许对 $HOME 内非隐藏、非敏感、非受保护目录执行严格白名单纯只读探查，默认 false。
   */
  allowReadonlyOutsideWorktree?: boolean;
  /**
   * 仅当主会话与子会话均为 bypassPermissions 且非用户接管时为 true：
   * 允许验证命令在显式 `/tmp/...` / `$TMPDIR/...` 写入临时产物并在同一命令内读取或执行（缺省回退 allowReadonlyOutsideWorktree）。
   */
  allowVerificationScratch?: boolean;
  /** 核心受保护目录（如 dataDir），即使位于工作区内也禁止子任务访问。 */
  protectedDirs?: readonly string[];
}

const CASE_INSENSITIVE_FS = process.platform === 'darwin' || process.platform === 'win32';
const MAX_UNWRAP_DEPTH = 6;
const MAX_UNWRAP_STEPS = 12;
const MAX_INSPECT_BUDGET = 80;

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
const SCRIPT_HEREDOC_INTERPRETERS = new Set(['node', 'tsx', 'python', 'python3', 'bun', 'deno']);
const NON_ALLOWLISTED_SCRIPT_INTERPRETERS = new Set(['perl', 'ruby', 'php']);
const SCRIPT_DELETE_INTERPRETERS = new Set(['node', 'tsx', 'python', 'python3', 'bun', 'deno', 'ruby', 'perl']);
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
  '/usr/local/bin',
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

function isSensitiveCredentialPath(rawPath: string): boolean {
  const cleaned = rawPath.trim().replace(/^['"]|['"]$/g, '');
  if (!cleaned) return false;
  if (/^https?:\/\//i.test(cleaned)) return false;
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
    /^(\.npmrc|\.pypirc|\.netrc|\.git-credentials|\.zsh_history|\.bash_history|\.pgpass|\.vault-token|\.?credentials\.(json|toml)|oauth_creds\.json|service[-_]?account.*\.json|.*secrets?\.(json|ya?ml|toml))$/i.test(base)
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

function isProtectedDirPath(rawPath: string, baseDir: string, home: string, protectedDirs?: readonly string[]): boolean {
  if (!protectedDirs?.length) return false;
  const cleaned = rawPath.trim().replace(/^['"]|['"]$/g, '');
  if (!cleaned || isSafeDevStream(cleaned) || cleaned.startsWith('http://') || cleaned.startsWith('https://')) return false;
  const expanded = expandUserPath(cleaned, baseDir, home);
  const resolved = safeRealpath(expanded);
  for (const dir of protectedDirs) {
    if (!dir) continue;
    const resolvedProtected = safeRealpath(dir);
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

function isOutsideWorktree(rawPath: string, worktree: string, baseDir: string, home: string): boolean {
  const cleaned = rawPath.trim().replace(/^['"]|['"]$/g, '');
  if (!cleaned || isSafeDevStream(cleaned)) return false;
  if (cleaned.startsWith('http://') || cleaned.startsWith('https://')) return false;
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
  if (cleaned.startsWith('http://') || cleaned.startsWith('https://')) return true;
  if (isSensitiveCredentialPath(cleaned)) return false;
  if (isProtectedDirPath(cleaned, baseDir, home, protectedDirs)) return false;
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
  if (typeof input.pattern === 'string' && (toolLower === 'glob' || toolLower === 'find_by_name' || kindLower === 'glob' || kindLower === 'search')) {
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
      let depth = 1;
      let j = i + 2;
      let innerQuote: '"' | "'" | null = null;
      while (j < text.length && depth > 0) {
        const c = text[j];
        if (innerQuote === "'") {
          if (c === "'") innerQuote = null;
        } else if (innerQuote === '"') {
          if (c === '\\' && j + 1 < text.length) j++;
          else if (c === '"') innerQuote = null;
        } else if (c === '\\' && j + 1 < text.length) {
          j++;
        } else if (c === "'" || c === '"') {
          innerQuote = c;
        } else if (c === '(') {
          depth++;
        } else if (c === ')') {
          depth--;
        }
        j++;
      }
      const inner = text.slice(i + 2, depth === 0 ? j - 1 : text.length).trim();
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
}

/** 按顶层 shell 连接符（; && || | |& & \n）切分子命令，正确跳过注释并保留连接关系供 cd / 管道核对 */
function splitShellSegmentsWithPipelines(commandLine: string): { segments: ParsedShellSegment[]; substitutions: ExtractedSubstitution[] } {
  const segments: ParsedShellSegment[] = [];
  let current = '';
  let quote: '"' | "'" | null = null;
  let pipelineId = 0;
  let pipelineIndex = 0;
  let prevConnector: SegmentConnector = 'start';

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
    if ((ch === '$' || ch === '<' || ch === '>') && next === '(') {
      let depth = 1;
      let j = i + 2;
      let iq: '"' | "'" | null = null;
      while (j < commandLine.length && depth > 0) {
        const c = commandLine[j];
        if (iq === "'") { if (c === "'") iq = null; }
        else if (iq === '"') { if (c === '\\') j++; else if (c === '"') iq = null; }
        else if (c === '\\') j++;
        else if (c === "'" || c === '"') iq = c;
        else if (c === '(') depth++;
        else if (c === ')') depth--;
        j++;
      }
      current += commandLine.slice(i, j);
      i = j - 1;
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
    if ((ch === '$' || ch === '<' || ch === '>') && next === '(') {
      let depth = 1;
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
      cur += segment.slice(i, j);
      i = j - 1;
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
  let hadPathQualifiedBin = false;
  let hadWrapper = false;
  let rtkUnsafeOrUnknown = false;
  const inlineCommands: string[] = [];
  const leadingRedirPaths: string[] = [];

  for (let step = 0; step < MAX_UNWRAP_STEPS; step++) {
    if (!tokens.length) {
      return { tokens, hadEnvPrefix, hadPathQualifiedBin, hadWrapper, rtkUnsafeOrUnknown, depthExceeded: false, inlineCommands, leadingRedirPaths };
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
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(rawHead)) {
      hadEnvPrefix = true;
      tokens = tokens.slice(1);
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
        if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(t)) { hadEnvPrefix = true; idx++; continue; }
        if (t.startsWith('-')) { idx++; continue; }
        break;
      }
      if (idx >= tokens.length) {
        tokens = inlineCommands.length > 0 ? [] : ['env'];
        return { tokens, hadEnvPrefix, hadPathQualifiedBin, hadWrapper, rtkUnsafeOrUnknown, depthExceeded: false, inlineCommands, leadingRedirPaths };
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
      return { tokens, hadEnvPrefix, hadPathQualifiedBin, hadWrapper, rtkUnsafeOrUnknown, depthExceeded: false, inlineCommands, leadingRedirPaths };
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
      return { tokens, hadEnvPrefix, hadPathQualifiedBin, hadWrapper, rtkUnsafeOrUnknown, depthExceeded: false, inlineCommands, leadingRedirPaths };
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
      return { tokens, hadEnvPrefix, hadPathQualifiedBin, hadWrapper, rtkUnsafeOrUnknown, depthExceeded: false, inlineCommands, leadingRedirPaths };
    }
    if (bin === 'timeout') {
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
      return { tokens, hadEnvPrefix, hadPathQualifiedBin, hadWrapper, rtkUnsafeOrUnknown, depthExceeded: false, inlineCommands, leadingRedirPaths };
    }
    if (bin === 'rtk' && tokens.length > 1) {
      let idx = 1;
      while (idx < tokens.length && tokens[idx].startsWith('-')) idx++;
      if (idx >= tokens.length) {
        return { tokens, hadEnvPrefix, hadPathQualifiedBin, hadWrapper, rtkUnsafeOrUnknown, depthExceeded: false, inlineCommands, leadingRedirPaths };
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
        return { tokens, hadEnvPrefix, hadPathQualifiedBin, hadWrapper, rtkUnsafeOrUnknown, depthExceeded: false, inlineCommands, leadingRedirPaths };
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
          return { tokens, hadEnvPrefix, hadPathQualifiedBin, hadWrapper, rtkUnsafeOrUnknown, depthExceeded: false, inlineCommands, leadingRedirPaths };
        }
        // 单字符串命令如 `rtk run "rm index.ts"` 或 `rtk err "rm index.ts"` 展开为内联命令
        if (rest.length === 1 && /\s/.test(rest[0])) {
          inlineCommands.push(rest[0]);
          tokens = [];
          return { tokens, hadEnvPrefix, hadPathQualifiedBin, hadWrapper, rtkUnsafeOrUnknown, depthExceeded: false, inlineCommands, leadingRedirPaths };
        }
        if (rest.length) {
          tokens = rest;
          continue;
        }
        return { tokens, hadEnvPrefix, hadPathQualifiedBin, hadWrapper, rtkUnsafeOrUnknown, depthExceeded: false, inlineCommands, leadingRedirPaths };
      }
      // 未知 rtk 子命令（如 `rtk rm index.ts`、`rtk curl -T ...`）：保留子命令自身并标记不可豁免
      rtkUnsafeOrUnknown = true;
      tokens = [rawSub, ...rest];
      continue;
    }
    // 正常解包完成
    return { tokens, hadEnvPrefix, hadPathQualifiedBin, hadWrapper, rtkUnsafeOrUnknown, depthExceeded: false, inlineCommands, leadingRedirPaths };
  }

  // 循环用尽仍未解完（例如 13 个环境变量或包装前缀）→ fail-closed 转人工确认
  return {
    tokens,
    hadEnvPrefix,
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
    // 跳过 $(( ... )) 与 (( ... )) 算术比较/位移表达式，防止 > / >= / >> 误判为文件重定向
    if ((ch === '$' && next === '(' && segment[i + 2] === '(') || (ch === '(' && next === '(')) {
      const startOffset = ch === '$' ? 3 : 2;
      let depth = 2;
      let j = i + startOffset;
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
    // 跳过 >(...) 进程替换
    if (ch === '>' && next === '(') { i++; continue; }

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

function sedScriptHasFileOrExecOps(script: string): boolean {
  // 拦截 sed 脚本中的读文件（r/R）、写文件（w/W）与执行（e）子命令，防止通过模式参数夹带文件读写或执行
  return /(?:^|[;\n}])\s*(?:[\d$,/\\][^;\n]*?\s*)?(?:[rRwW]\s+\S|e(?:\s|$|;))/.test(script)
    || /s([^\s\\])(?:\\.|(?!\1).)*\1(?:\\.|(?!\1).)*\1[a-zA-Z0-9]*[ew]/i.test(script);
}

function awkProgramHasExternalOps(program: string): boolean {
  return /\bsystem\s*\(|\bgetline\b|\||>>?/.test(program);
}

/** 找出已知只读文本检索/脚本命令中属于「模式/表达式/内联代码」而非文件路径的参数下标（安全放行 `/api/v1/...`、`/^export /p` 等） */
function nonPathPatternArgIndices(tokens: string[], bin: string): Set<number> {
  const skip = new Set<number>();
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
      if (!afterDoubleDash && /^-(?:m|A|B|C|g|t|T|j|M|d)$/.test(t)) { i++; continue; }
      if (!afterDoubleDash && (t.startsWith('--regexp=') || t.startsWith('-e='))) {
        hasExplicitPattern = true;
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
      if (!afterDoubleDash && (t === '-F' || t === '-v')) { i++; continue; }
      if (!afterDoubleDash && t.startsWith('-')) continue;
      if (firstPositional < 0) firstPositional = i;
    }
    if (!hasFileScript && firstPositional > 0 && !awkProgramHasExternalOps(tokens[firstPositional])) {
      skip.add(firstPositional);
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
  if (SCRIPT_DELETE_INTERPRETERS.has(bin) || detectScriptRunnerBin(tokens)) {
    for (let i = 1; i < tokens.length; i++) {
      const t = tokens[i];
      if (t === '--') break;
      if (t === '-e' || t === '--eval' || t === '-c' || t === '-p') {
        if (i + 1 < tokens.length) skip.add(++i);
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
    if (!c || JS_ENV_EXPR_ALLOWLIST.test(c) || /^https?:\/\//i.test(c)) return;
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
  if (/[\n\r;&|`$(){}*?\[\]\\<~]/.test(command)) return false;
  const parts = command.split(/>>?/);
  if (parts.length > 2 || parts.some(part => /['"]/.test(part.replace(/'[^']*'|"[^"]*"/g, '')))) return false;
  if (parts.length === 2) {
    const target = tokenizeSegment(parts[1]);
    if (target.length !== 1 || (target[0] !== '/dev/null' && !canWrite(target[0]))) return false;
  }
  const [bin, ...args] = tokenizeSegment(parts[0]);
  if (bin === 'touch' || bin === 'tee') {
    if (bin === 'tee' && args[0] === '-a') args.shift();
    if (args[0] === '--') args.shift();
    return args.length > 0 && args.every(p => !p.startsWith('-') && canWrite(p));
  }
  if (bin === 'cp' && args.length === 2 && args.every(a => !a.startsWith('-'))) return canWrite(args[1]);
  if (bin === 'git') return ['status', 'diff', 'show', 'log', 'ls-files', 'rev-parse'].includes(args[0])
    && args.every(a => !a.startsWith('--') || /^(?:--|--(?:short|stat|name-only|name-status|oneline|cached|staged|check|no-color|no-ext-diff))$/.test(a));
  if (bin === 'rg' && args.some(a => a.startsWith('--pre'))) return false;
  return ['pwd', 'ls', 'cat', 'head', 'tail', 'wc', 'grep', 'rg', 'echo', 'printf', 'true', 'false'].includes(bin);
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

/** 识别直接或经 npx / pnpm exec / uv run 包装的允许脚本解释器（用于 heredoc 与临时验证脚本正文审查） */
function detectScriptRunnerBin(tokens: string[]): string | null {
  if (!tokens.length) return null;
  const head = (tokens[0] ?? '').split('/').pop()?.toLowerCase() ?? '';
  const args = tokens.slice(1);
  if (SCRIPT_HEREDOC_INTERPRETERS.has(head)) {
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
    if (SCRIPT_HEREDOC_INTERPRETERS.has(sub)) return sub;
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
    if (SCRIPT_HEREDOC_INTERPRETERS.has(sub)) return sub;
  }
  if (head === 'uv' && args[0] === 'run') {
    let i = 1;
    while (i < args.length && args[i].startsWith('-')) {
      if ((args[i] === '--with' || args[i] === '-p' || args[i] === '--python') && i + 1 < args.length) {
        i += 2;
        continue;
      }
      i++;
    }
    const sub = (args[i] ?? '').split('/').pop()?.toLowerCase() ?? '';
    if (sub === 'python' || sub === 'python3') return sub;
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
    if (!val || val === '/' || val.length > 300 || JS_ENV_EXPR_ALLOWLIST.test(val) || /^https?:\/\//i.test(val)) continue;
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

/** 提取函数调用 `fn(a, b, ...)` 的全部顶层参数表达式（正确处理嵌套括号与引号） */
function extractCallArgs(code: string, openParenIdx: number): string[] | null {
  if (code[openParenIdx] !== '(') return null;
  const args: string[] = [];
  let depth = 1;
  let quote: '"' | "'" | '`' | null = null;
  let i = openParenIdx + 1;
  let start = i;
  while (i < code.length && depth > 0) {
    const c = code[i];
    if (quote) {
      if (c === '\\' && i + 1 < code.length) { i += 2; continue; }
      if (c === quote) quote = null;
      i++;
      continue;
    }
    if (c === "'" || c === '"' || c === '`') { quote = c; i++; continue; }
    if (c === '(' || c === '[' || c === '{') { depth++; i++; continue; }
    if (c === ')' || c === ']' || c === '}') {
      depth--;
      if (depth === 0) {
        const last = code.slice(start, i).trim();
        if (last || args.length > 0) args.push(last);
        return args;
      }
      i++;
      continue;
    }
    if (c === ',' && depth === 1) {
      args.push(code.slice(start, i).trim());
      start = i + 1;
    }
    i++;
  }
  return null;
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

/** 校验字面路径是否为干净的 `/tmp/<subpath>` / `/private/tmp/<subpath>` / `$TMPDIR/<subpath>` 临时子路径（防穿越、防符号链接逃逸、防工作区/受保护目录重合） */
function isCleanTmpSubpathLiteral(
  raw: string,
  worktree: string,
  home: string,
  protectedDirs?: readonly string[],
): boolean {
  const cleaned = raw.trim().replace(/^['"]|['"]$/g, '');
  if (!cleaned) return false;
  const m = /^(?:\/private\/tmp\/|\/tmp\/|\$TMPDIR\/|\$\{TMPDIR\}\/|\$\{TMPDIR:-\/tmp\}\/)(.+)$/.exec(cleaned);
  if (!m) return false;
  const rest = m[1];
  if (!rest || rest.startsWith('/')) return false;
  if (/(?:^|\/)\.\.(?:\/|$)/.test(rest)) return false;
  if (/[*?[\]`\\]/.test(rest)) return false;
  // 允许 `$$` PID 后缀，禁止其他 `$` 变量或命令替换
  if (rest.replace(/\$\$/g, '').includes('$')) return false;
  if (isSensitiveCredentialPath(rest.replace(/\$\$/g, '0'))) return false;
  if (cleaned.startsWith('/')) {
    const resolved = safeRealpath(cleaned);
    const tmpRoot1 = safeRealpath('/tmp');
    const tmpRoot2 = safeRealpath(tmpdir());
    if (!isWithinDir(resolved, tmpRoot1) && !isWithinDir(resolved, tmpRoot2)) return false;
    if (isWithinDir(resolved, safeRealpath(worktree))) return false;
    if (isProtectedDirPath(cleaned, worktree, home, protectedDirs)) return false;
  }
  return true;
}

function isSafeOsTempMktempCommand(
  innerCmd: string,
  worktree: string,
  home: string,
  protectedDirs?: readonly string[],
): boolean {
  const { segments, substitutions } = splitShellSegmentsWithPipelines(innerCmd);
  if (segments.length !== 1 || substitutions.length > 0) return false;
  if (findNonNullRedirectionTargets(segments[0].text).length > 0) return false;
  const unwrapped = unwrapCommandTokens(tokenizeSegment(stripOuterGrouping(segments[0].text)));
  if (unwrapped.depthExceeded || unwrapped.rtkUnsafeOrUnknown || unwrapped.inlineCommands.length > 0) return false;
  const bin = (unwrapped.tokens[0] ?? '').split('/').pop()?.toLowerCase() ?? '';
  if (bin !== 'mktemp') return false;
  const args = unwrapped.tokens.slice(1);
  let positionals = 0;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '-d' || a === '-q' || a === '-u' || a === '--directory' || a === '--quiet' || a === '--dry-run' || a === '--tmpdir') continue;
    if (a === '-t') {
      const prefix = args[++i];
      if (!prefix || !/^[A-Za-z0-9._-]+$/.test(prefix) || prefix.includes('..')) return false;
      continue;
    }
    if (a === '-p') {
      const dir = args[++i];
      if (!dir) return false;
      const isTmpRoot = dir === '/tmp' || dir === '/private/tmp' || dir === '$TMPDIR' || dir === '${TMPDIR}' || dir === '${TMPDIR:-/tmp}';
      if (!isTmpRoot && !isCleanTmpSubpathLiteral(dir, worktree, home, protectedDirs)) return false;
      continue;
    }
    if (a.startsWith('--tmpdir=')) {
      const dir = a.slice('--tmpdir='.length);
      const isTmpRoot = !dir || dir === '/tmp' || dir === '/private/tmp' || dir === '$TMPDIR' || dir === '${TMPDIR}' || dir === '${TMPDIR:-/tmp}';
      if (!isTmpRoot && !isCleanTmpSubpathLiteral(dir, worktree, home, protectedDirs)) return false;
      continue;
    }
    if (a.startsWith('-')) {
      // 允许组合短标志如 `-qd` / `-dq`
      if (/^-[dqu]+$/.test(a)) continue;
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

/** 解析单段赋值语句以跟踪安全 `mktemp` 变量与显式 `/tmp` 变量（重赋值时返回 kind='other' 触发失效） */
function parseShellVarAssignment(
  rawTokens: string[],
  worktree: string,
  home: string,
  protectedDirs?: readonly string[],
): { kind: 'mktemp' | 'tmp_literal' | 'other'; varName: string } | null {
  let assignTok: string | undefined;
  if (rawTokens.length === 1 && /^[A-Za-z_][A-Za-z0-9_]*=/.test(rawTokens[0])) {
    assignTok = rawTokens[0];
  } else if (rawTokens.length === 2 && (rawTokens[0] === 'export' || rawTokens[0] === 'local' || rawTokens[0] === 'readonly') && /^[A-Za-z_][A-Za-z0-9_]*=/.test(rawTokens[1])) {
    assignTok = rawTokens[1];
  }
  if (!assignTok) return null;
  const eqIdx = assignTok.indexOf('=');
  const varName = assignTok.slice(0, eqIdx);
  const rhs = assignTok.slice(eqIdx + 1).trim();
  const cmdSubMatch = /^\$\(([\s\S]+)\)$/.exec(rhs) ?? /^`([\s\S]+)`$/.exec(rhs);
  if (cmdSubMatch && isSafeOsTempMktempCommand(cmdSubMatch[1], worktree, home, protectedDirs)) {
    return { kind: 'mktemp', varName };
  }
  if (isCleanTmpSubpathLiteral(rhs, worktree, home, protectedDirs)) {
    return { kind: 'tmp_literal', varName };
  }
  return { kind: 'other', varName };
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
  const allowReadonlyOutside = Boolean(ctx.allowReadonlyOutsideWorktree);
  const allowVerificationScratch = Boolean(ctx.allowVerificationScratch ?? ctx.allowReadonlyOutsideWorktree);
  const scriptRootHints = new Set<string>();
  for (const rootCandidate of [ctx.worktree, home, tmpdir(), ...(ctx.protectedDirs ?? [])]) {
    if (!rootCandidate) continue;
    for (const p of [resolve(rootCandidate), safeRealpath(rootCandidate)]) {
      const m = /^\/([^/]+)/.exec(p);
      if (m) scriptRootHints.add(normCase(`/${m[1]}`));
    }
  }

  if (req.method === 'item/permissions/requestApproval' || toolLower === 'exitplanmode'
    || kind === 'exitplanmode' || ((req.method === 'item/commandExecution/requestApproval' || kind === 'execute') && !commands.length)) {
    addHit({ code: 'privilege_or_scope_breach', label: '需要单独授权', reason: '请求扩大权限、批准方案或缺少可核对的命令' });
  }

  // 1) 工具名直接判定
  if (DELETE_TOOLS.has(toolLower) || kind === 'delete' || (kind && DELETE_TOOLS.has(kind))) {
    addHit({
      code: 'destructive_fs',
      label: '删除/破坏性操作',
      reason: `子任务试图调用删除工具 ${req.tool}`,
      matchedTarget: req.tool,
    });
  }
  if (isReadonly && writes) {
    addHit({
      code: 'privilege_or_scope_breach',
      label: '只读越权',
      reason: `只读子任务试图调用写文件工具 ${req.tool}`,
      matchedTarget: req.tool,
    });
  }

  // 2) 工具参数中的文件路径检查（红线 2 & 红线 4）
  const codexChange = req.method === 'item/fileChange/requestApproval';
  const rawFiles = codexChange && Array.isArray(req.input.filePaths) ? req.input.filePaths : undefined;
  const inputPaths = rawFiles?.length ? rawFiles.map(p => typeof p === 'string' ? p : '') : extractInputPaths(req);
  const legacyGroup = codexChange && !rawFiles && inputPaths.some(p => p.includes('、'));
  const paths = legacyGroup ? inputPaths.flatMap(p => p.split('、')) : inputPaths;
  const dirs = [req.input.cwd, req.input.workdir, req.input.Cwd].filter((d): d is string => typeof d === 'string' && d.length > 0);
  const effectiveToolCwd = dirs.length === 1 ? expandUserPath(dirs[0], baseCwd, home) : baseCwd;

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
        && !isProtectedDirPath(target, cwd, home, ctx.protectedDirs);
    };
    const shell = SHELL_TOOLS.has(toolLower) || (kind && SHELL_TOOLS.has(kind)) || commands.length > 0;
    if ((writes && (!paths.length || rawFiles?.length === 0 || legacyGroup || !paths.every(canWrite)))
      || (shell && (!commands.length || commands.some(cmd => !scopedCommandAllowed(cmd, canWrite))))) {
      addHit({ code: 'privilege_or_scope_breach', label: '方案写入范围', reason: '写入目标超出已批文件范围或无法确定' });
    }
  }

  const isPureReadonlyFileTool = !writes
    && commands.length === 0
    && READONLY_FILE_TOOLS.has(toolLower)
    && (!kind || kind === 'read')
    && paths.length > 0;

  for (const p of [...paths, ...dirs]) {
    if (isSensitiveCredentialPath(p)) {
      addHit({
        code: 'sensitive_credentials',
        label: '敏感凭据',
        reason: `子任务试图访问敏感凭据/密钥文件：${clipTarget(p, 80)}`,
        matchedTarget: clipTarget(p),
      });
    }
    if (isProtectedDirPath(p, effectiveToolCwd, home, ctx.protectedDirs)) {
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
      const exempt = allowReadonlyOutside
        && isPureReadonlyFileTool
        && isSafeNonHiddenHomePath(p, ctx.worktree, effectiveToolCwd, home, ctx.protectedDirs);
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
  const checkShell = SHELL_TOOLS.has(toolLower) || commands.length > 0 || req.method === 'item/commandExecution/requestApproval';
  const checkSinglePath = (p: string, segText: string, candidateCwds: readonly string[], canExemptOutside: boolean) => {
    if (isSensitiveCredentialPath(p)) {
      addHit({
        code: 'sensitive_credentials',
        label: '敏感凭据',
        reason: `子任务命令涉及敏感凭据/密钥文件：${clipTarget(p, 80)}`,
        matchedTarget: clipTarget(segText),
      });
    }
    for (const segCwd of candidateCwds) {
      if (isProtectedDirPath(p, segCwd, home, ctx.protectedDirs)) {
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
        const isSafeSysBin = /^\/(?:usr\/bin|bin|opt\/homebrew\/bin)(?:\/|$)/.test(resolvedP);
        const exempt = isSafeSysBin
          || (canExemptOutside && isSafeNonHiddenHomePath(p, ctx.worktree, segCwd, home, ctx.protectedDirs));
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

  interface ScratchState {
    mktempVars: Set<string>;
    scratchDirVars: Set<string>;
    writtenScratchPaths: Set<string>;
    writtenScratchDirs: Set<string>;
  }

  const createScratchState = (parent?: ScratchState): ScratchState => ({
    mktempVars: new Set(parent?.mktempVars),
    scratchDirVars: new Set(parent?.scratchDirVars),
    writtenScratchPaths: new Set(parent?.writtenScratchPaths),
    writtenScratchDirs: new Set(parent?.writtenScratchDirs),
  });

  const isScratchWriteTarget = (rawPath: string, scratch: ScratchState): boolean => {
    if (isSafeMktempVarTarget(rawPath, scratch.mktempVars)) return true;
    if (!allowVerificationScratch) return false;
    if (isSafeMktempVarTarget(rawPath, scratch.scratchDirVars)) return true;
    return isCleanTmpSubpathLiteral(rawPath, ctx.worktree, home, ctx.protectedDirs);
  };

  const recordScratchWrite = (rawPath: string, scratch: ScratchState, isDir = false): void => {
    if (!allowVerificationScratch) return;
    const cleaned = rawPath.trim().replace(/^['"]|['"]$/g, '');
    if (isCleanTmpSubpathLiteral(cleaned, ctx.worktree, home, ctx.protectedDirs)) {
      const key = normalizeTmpLiteralKey(cleaned);
      if (isDir) scratch.writtenScratchDirs.add(key);
      else scratch.writtenScratchPaths.add(key);
    }
  };

  const isScratchReadOrExecTarget = (rawPath: string, scratch: ScratchState): boolean => {
    if (isSafeMktempVarTarget(rawPath, scratch.mktempVars)) return true;
    if (!allowVerificationScratch) return false;
    const cleaned = rawPath.trim().replace(/^['"]|['"]$/g, '');
    if (isSafeMktempVarTarget(cleaned, scratch.scratchDirVars)) return true;
    if (!isCleanTmpSubpathLiteral(cleaned, ctx.worktree, home, ctx.protectedDirs)) return false;
    const key = normalizeTmpLiteralKey(cleaned);
    if (scratch.writtenScratchPaths.has(key) || scratch.writtenScratchDirs.has(key)) return true;
    for (const dirKey of scratch.writtenScratchDirs) {
      if (key.startsWith(`${dirKey}/`)) return true;
    }
    return false;
  };

  const inspectScriptBody = (
    code: string,
    consumerBin: string,
    headerRef: string,
    candidateCwds: readonly string[],
    opts?: { insideMktempDir?: boolean },
  ) => {
    // 全量放开（bypassPermissions 且非人工接管）下不再对白名单验证脚本正文做正则扫描，
    // 彻底避免测试夹具字符串（如 secrets.json / .env）、helper 临时清理或子进程验证触发误拦截；
    // 顶层 shell / 文件工具硬红线与非全量（strict）模式的脚本正文检查仍完整保留。
    if (allowVerificationScratch) return;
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
    const { segments: rawSegments, substitutions } = splitShellSegmentsWithPipelines(parsedHeredocs.shellScript);
    const segments = rawSegments.map(s => {
      const extracted = extractMarkersFromText(s.text);
      return { ...s, text: extracted.cleanText, heredocBodies: extracted.bodies };
    });

    const scratch = createScratchState(inheritedScratch);
    const nextInheritedHeredocs = parsedHeredocs.markerPrefix
      ? { heredocs: parsedHeredocs.heredocs, markerPrefix: parsedHeredocs.markerPrefix }
      : inheritedHeredocs;

    for (const sub of substitutions) {
      const subClean = extractMarkersFromText(sub.inner);
      // `>(bash)` / `>(sh)` 等将输出流喂给 shell 解释器直接拦截
      if (sub.kind === 'proc_out') {
        const subToks = unwrapCommandTokens(tokenizeSegment(stripOuterGrouping(subClean.cleanText)), depth + 1).tokens;
        const subBin = (subToks[0] ?? '').split('/').pop()?.toLowerCase() ?? '';
        if (SHELL_INTERPRETERS.has(subBin) || subBin === 'eval') {
          addHit({
            code: 'privilege_or_scope_breach',
            label: '权限/目录越权',
            reason: `子任务试图通过进程替换向 ${subBin} 喂入动态命令执行`,
            matchedTarget: clipTarget(subClean.cleanText),
          });
        }
      }
      inspectShellCommand(sub.inner, depth + 1, initialCwds, false, nextInheritedHeredocs, scratch);
    }

    let currentCwds: string[] = [...initialCwds];
    for (let segIdx = 0; segIdx < segments.length; segIdx++) {
      const segObj = segments[segIdx];
      const seg = stripOuterGrouping(segObj.text);
      if (!seg) continue;
      const rawTokens = tokenizeSegment(seg);
      if (rawTokens.length === 0) continue;

      // 跟踪同一命令内由 `mktemp` / 显式 `/tmp` 绑定的临时目录变量；子 shell/管道内赋值不污染外层，任意重赋值立即失效
      const varAssign = parseShellVarAssignment(rawTokens, ctx.worktree, home, ctx.protectedDirs);
      const inIsolatedSubshell = segObj.inSubshellGroup || segObj.pipelineIndex > 0 || segObj.followedBy === 'pipe';
      if (varAssign) {
        if (!inIsolatedSubshell && varAssign.kind === 'mktemp') {
          scratch.mktempVars.add(varAssign.varName);
          scratch.scratchDirVars.delete(varAssign.varName);
        } else if (!inIsolatedSubshell && varAssign.kind === 'tmp_literal' && allowVerificationScratch) {
          scratch.scratchDirVars.add(varAssign.varName);
          scratch.mktempVars.delete(varAssign.varName);
        } else if (!inIsolatedSubshell) {
          scratch.mktempVars.delete(varAssign.varName);
          scratch.scratchDirVars.delete(varAssign.varName);
        }
      } else {
        // 检查环境前缀赋值如 `T=foo cmd`，保守使旧绑定失效（放行自透传 `T="$T" cmd`）
        for (const rt of rawTokens) {
          const em = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(rt);
          if (!em) break;
          const rhs = em[2].trim();
          if (rhs === `$${em[1]}` || rhs === `\${${em[1]}}`) continue;
          scratch.mktempVars.delete(em[1]);
          scratch.scratchDirVars.delete(em[1]);
        }
      }

      const unwrapped = unwrapCommandTokens(rawTokens, depth);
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

      const tokens = unwrapped.tokens;
      if (!tokens.length) continue;
      const binRaw = tokens[0] ?? '';
      if (/\$/.test(binRaw)) {
        addHit({
          code: 'privilege_or_scope_breach',
          label: '需要单独授权',
          reason: `子任务使用动态变量作为执行命令（${clipTarget(binRaw, 40)}）`,
          matchedTarget: clipTarget(seg),
        });
        continue;
      }
      const bin = binRaw.split('/').pop()?.toLowerCase() ?? '';
      const args = tokens.slice(1);
      const argLine = args.join(' ');
      const redirTargets = findNonNullRedirectionTargets(seg);

      if (bin === 'unset' || bin === 'read') {
        for (const a of args) {
          if (!a.startsWith('-')) {
            scratch.mktempVars.delete(a);
            scratch.scratchDirVars.delete(a);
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
        const targetArg = args.find(a => !a.startsWith('-'));
        if (!targetArg) {
          currentCwds = segObj.followedBy === 'and' && !segObj.inSubshellGroup && segObj.pipelineIndex === 0
            ? [home]
            : [...new Set([...currentCwds, home])];
        } else if (targetArg === '-' || /\$/.test(targetArg)) {
          addHit({
            code: 'privilege_or_scope_breach',
            label: '工作区外路径',
            reason: `子任务切换目录目标无法静态确认：${clipTarget(targetArg, 60)}`,
            matchedTarget: clipTarget(seg),
          });
        } else {
          checkSinglePath(targetArg, seg, currentCwds, false);
          const nextDirs = [...new Set(currentCwds.map(c => expandUserPath(targetArg, c, home)))];
          const guaranteedNext = segObj.followedBy === 'and' && !segObj.inSubshellGroup && segObj.pipelineIndex === 0;
          currentCwds = guaranteedNext ? nextDirs : [...new Set([...currentCwds, ...nextDirs])];
        }
        continue;
      }

      // 登记本段重定向及临时目录创建目标（仅限验证临时区，绝不影响工作区与 $HOME）
      for (const rt of redirTargets) {
        if (isScratchWriteTarget(rt, scratch)) recordScratchWrite(rt, scratch, false);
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
            inspectScriptBody(hd.content, directScriptBin, seg, currentCwds);
          } else if ((bin === 'cat' || bin === 'tee') && downstreamScript) {
            inspectScriptBody(hd.content, downstreamScript, seg, currentCwds);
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
              inspectScriptBody(hd.content, laterScriptBin, seg, scriptCwds, { insideMktempDir });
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
          inspectShellCommand(args[cIdx + 1], depth + 1, currentCwds, false, nextInheritedHeredocs, scratch);
        }
      }
      if (bin === 'eval' && args.length > 0) {
        inspectShellCommand(args.join(' '), depth + 1, currentCwds, false, nextInheritedHeredocs, scratch);
      }

      // --- 红线 1：破坏本地文件与代码历史 ---
      const rmPositionalTargets = cleanNonRedirArgs.filter(a => a && a !== '--' && !a.startsWith('-'));
      const isSafeMktempCleanup = (bin === 'rm' || bin === 'rmdir' || bin === 'unlink')
        && rmPositionalTargets.length > 0
        && rmPositionalTargets.every(t => isSafeMktempVarTarget(t, scratch.mktempVars));
      if (
        !isSafeMktempCleanup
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
      if (
        SCRIPT_DELETE_INTERPRETERS.has(bin)
        && SCRIPT_DELETE_RE.test(seg)
        && !(allowVerificationScratch && SCRIPT_HEREDOC_INTERPRETERS.has(bin))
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
      if (bin === 'awk' || bin === 'gawk' || bin === 'mawk' || bin === 'nawk') {
        const hasFileFlag = args.some(a => a === '-f' || a === '--file');
        if (!hasFileFlag) {
          const firstProg = args.find((a, idx) => !a.startsWith('-') && (idx === 0 || (args[idx - 1] !== '-F' && args[idx - 1] !== '-v')));
          if (firstProg && /\bsystem\s*\(/.test(firstProg)) {
            addHit({
              code: 'privilege_or_scope_breach',
              label: '脚本子进程执行',
              reason: `子任务试图在 ${bin} 脚本内调用外部命令`,
              matchedTarget: clipTarget(seg),
            });
          } else if (isReadonly && firstProg && />>?/.test(firstProg)) {
            addHit({
              code: 'privilege_or_scope_breach',
              label: '只读越权',
              reason: `只读子任务试图在 ${bin} 脚本内重定向写入文件`,
              matchedTarget: clipTarget(seg),
            });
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
          const first = args.find((a, idx) => !a.startsWith('-') && (idx === 0 || (args[idx - 1] !== '-i' && args[idx - 1] !== '-I')));
          if (first) sedScripts.push(first);
        }
        for (const sc of sedScripts) {
          if (/(?:^|[;\n}])\s*(?:[\d$,/\\][^;\n]*?\s*)?e(?:\s|$|;)|s([^\s\\])(?:\\.|(?!\1).)*\1(?:\\.|(?!\1).)*\1[a-zA-Z0-9]*e/i.test(sc)) {
            addHit({
              code: 'privilege_or_scope_breach',
              label: '脚本子进程执行',
              reason: '子任务试图通过 sed e 执行外部命令',
              matchedTarget: clipTarget(seg),
            });
          }
          for (const rm of sc.matchAll(/(?:^|[;\n}])\s*(?:[\d$,/\\][^;\n]*?\s*)?[rR]\s+(\S+)/g)) {
            if (rm[1]) checkSinglePath(rm[1], seg, currentCwds, false);
          }
          for (const wm of sc.matchAll(/(?:^|[;\n}])\s*(?:[\d$,/\\][^;\n]*?\s*)?[wW]\s+(\S+)/g)) {
            if (wm[1]) {
              if (isReadonly && !isScratchWriteTarget(wm[1], scratch)) {
                addHit({
                  code: 'privilege_or_scope_breach',
                  label: '只读越权',
                  reason: `只读子任务试图通过 sed w 写入文件：${clipTarget(wm[1], 80)}`,
                  matchedTarget: clipTarget(seg),
                });
              }
              if (!isScratchWriteTarget(wm[1], scratch)) checkSinglePath(wm[1], seg, currentCwds, false);
            }
          }
          if (isReadonly && /s([^\s\\])(?:\\.|(?!\1).)*\1(?:\\.|(?!\1).)*\1[a-zA-Z0-9]*w/i.test(sc)) {
            addHit({
              code: 'privilege_or_scope_breach',
              label: '只读越权',
              reason: '只读子任务试图通过 sed w 写入文件',
              matchedTarget: clipTarget(seg),
            });
          }
        }
      }
      if (bin === 'git') {
        const { sub, subArgs, dangerousConfig, aliasCmds, gitDirOverride } = parseGitSubcommand(args);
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
          checkSinglePath(gitDirOverride, seg, currentCwds, false);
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
        if (!isScratchGitRepo && isReadonly && ['add', 'commit', 'checkout', 'switch', 'merge', 'rebase', 'cherry-pick', 'apply', 'reset', 'clean', 'restore', 'rm', 'stash', 'tag'].includes(sub)) {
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
          if (bin === 'mkdir' || bin === 'touch' || bin === 'tee') {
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

      const canExemptOutsideForSeg = rawAllowsOutside && isPureReadonlyOutsideSegment(segObj, segments, rawAllowsOutside);
      const anyCwdEscaped = currentCwds.some(c => !isWithinDir(safeRealpath(c), safeRealpath(ctx.worktree)));
      const positionalArgs = args.filter(a => a && a !== '-' && a !== '--' && !a.startsWith('-'));
      // 始终检查可能落入 protectedDirs 的相对路径参数（如 `cat data/cockpit/task-center.db`）
      const protectedRelCandidates = ctx.protectedDirs?.length
        ? positionalArgs.filter(a => currentCwds.some(c => isProtectedDirPath(a, c, home, ctx.protectedDirs)))
        : [];
      const extraPositionalPaths = anyCwdEscaped ? positionalArgs : protectedRelCandidates;
      const cmdPaths = [...new Set([...extractPathLikeTokens(tokens, bin), ...extraPositionalPaths, ...redirTargets])];
      for (const p of cmdPaths) {
        if (isScratchReadOrExecTarget(p, scratch)) continue;
        checkSinglePath(p, seg, currentCwds, canExemptOutsideForSeg);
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
      if ((bin === 'echo' || bin === 'printf') && /\$\{?[A-Za-z0-9_]*(KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL|AUTH|COOKIE)[A-Za-z0-9_]*\}?/i.test(seg)) {
        addHit({
          code: 'sensitive_credentials',
          label: '敏感凭据',
          reason: '子任务试图输出敏感环境变量值',
          matchedTarget: clipTarget(seg),
        });
      }
      if (
        (bin === 'curl' || bin === 'wget')
        && /(?:^|\s)(?:-d\s*["']?@|--data(?:-[a-z]+)?(?:=|\s+)["']?@|-F\s+["']?[^=\s]+=@|--upload-file|--post-file|-[a-zA-Z]*T\s*\S)/i.test(seg)
      ) {
        addHit({
          code: 'sensitive_credentials',
          label: '敏感凭据',
          reason: `子任务试图通过 ${bin} 上传本地文件至外部`,
          matchedTarget: clipTarget(seg),
        });
      }
    }
  };

  if (checkShell && commands.length > 0) {
    for (const fullCmd of commands) {
      inspectShellCommand(fullCmd, 0, [effectiveToolCwd], true);
    }
  }

  return hits;
}
