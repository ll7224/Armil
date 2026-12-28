/**
 * 驾驶舱自主协作 2.0+：四大绝对安全红线判定引擎（CD2-04 / CD2-05）。
 *
 * 纯函数设计，覆盖：
 * - 红线 1 (`destructive_fs`)：破坏本地文件与代码历史（删文件/目录、git reset --hard / clean / checkout -- 等）；
 * - 红线 2 (`privilege_or_scope_breach`)：权限与目录越权（readonly 写越权、工作区外路径、提权、系统/工具配置目录、核心受保护目录）；
 * - 红线 4 (`sensitive_credentials`)：敏感凭据与隐私风险（.env / *.env / 私钥 / *.p8 / 凭据文件 / 钥匙串 / 敏感环境变量 / 外传本地文件）；
 * - 红线 6 (`write_delegation`)：自主可写委派启动前确认标签定义（门禁逻辑在 delegation-permissions）。
 */
import { realpathSync } from 'node:fs';
import { homedir } from 'node:os';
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
const SCRIPT_HEREDOC_INTERPRETERS = new Set(['node', 'tsx', 'python', 'python3']);
const SCRIPT_DELETE_INTERPRETERS = new Set(['node', 'tsx', 'python', 'python3', 'ruby', 'perl']);
const DESTRUCTIVE_BINS = new Set(['rm', 'rmdir', 'unlink', 'shred', 'trash', 'truncate']);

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

function isSensitiveCredentialPath(rawPath: string): boolean {
  const cleaned = rawPath.trim().replace(/^['"]|['"]$/g, '');
  if (!cleaned) return false;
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
  if (!cleaned || cleaned === '/dev/null' || cleaned.startsWith('http://') || cleaned.startsWith('https://')) return false;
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
    if (sysRoot === '/dev' && (cleaned === '/dev/null' || resolved === '/dev/null' || resolved === '/private/dev/null')) continue;
    const resolvedSys = safeRealpath(sysRoot);
    if (isWithinDir(resolved, resolvedSys) || isWithinDir(expanded, sysRoot)) {
      return true;
    }
  }
  return false;
}

function isOutsideWorktree(rawPath: string, worktree: string, baseDir: string, home: string): boolean {
  const cleaned = rawPath.trim().replace(/^['"]|['"]$/g, '');
  if (!cleaned || cleaned === '/dev/null') return false;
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
  if (!cleaned || cleaned === '/dev/null') return true;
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

function stripOuterGrouping(seg: string): string {
  let s = seg.trim();
  for (let i = 0; i < 4; i++) {
    if (s.startsWith('(') && s.endsWith(')')) {
      s = s.slice(1, -1).trim();
      continue;
    }
    if (s.startsWith('{') && s.endsWith('}')) {
      s = s.slice(1, -1).trim().replace(/;$/, '').trim();
      continue;
    }
    if (/^[({]\s*/.test(s)) {
      s = s.replace(/^[({]\s*/, '').trim();
      continue;
    }
    if (/\s*[)}]$/.test(s)) {
      s = s.replace(/\s*[)}]$/, '').trim();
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
    const path = target === '/dev/null' || target === '-' || /^&\d+$/.test(target) || target.startsWith('&') ? undefined : target;
    return { consumed: 1, path };
  }
  // 分离的前置重定向：`2> /dev/null`、`< /etc/passwd`
  if (/^\d*(?:&>>|&>|>>|>\||>&|>|<)$/.test(t) && tokens.length >= 2) {
    const target = tokens[1];
    const path = target === '/dev/null' || target === '-' || target.startsWith('&') ? undefined : target;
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

/** 扫描 shell 片段中所有非 /dev/null 的文件输出重定向目标（支持 >"$HOME/.zshrc"、>|、&>、&>>、>&file，忽略 >&-、2>&1、>/dev/null） */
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
      if (isAmpGt && (target === '-' || /^\d+$/.test(target) || target === '/dev/null')) continue;
      if (target.startsWith('&') || target === '/dev/null') continue;
      targets.push(target);
    }
  }
  return targets;
}

/** 从命令 tokens 中抽取像文件路径的候选参数（含粘连重定向 </path、粘连短参数 -f/path、-sT/path、dd if=、curl file:// 等） */
function extractPathLikeTokens(tokens: string[]): string[] {
  const out: string[] = [];
  const pushIfPath = (candidate: string) => {
    const c = candidate.trim().replace(/^['"]|['"]$/g, '');
    if (!c || JS_ENV_EXPR_ALLOWLIST.test(c)) return;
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

interface SafeHeredocExtraction {
  kind: 'file_writer' | 'script';
  consumerBin: string;
  headerCmd: string;
  trailingCmd: string;
  bodies: Array<{ quoted: boolean; content: string }>;
}

function extractSafeHeredocs(rawCommand: string): SafeHeredocExtraction | null {
  const normalized = rawCommand.replace(/\r\n/g, '\n');
  if (!normalized.includes('<<')) return null;

  const lines = normalized.split('\n');
  let headerEndLine = 0;
  let headerLine = lines[0];
  while (headerEndLine + 1 < lines.length && /(?:^|[^\\])(?:\\\\)*\\$/.test(headerLine)) {
    headerLine = headerLine.slice(0, -1) + lines[++headerEndLine];
  }

  let quote: '"' | "'" | null = null;
  let firstPipeIdx = -1;
  const specs: Array<{ start: number; end: number; stripTabs: boolean; quoted: boolean; delimiter: string }> = [];
  for (let i = 0; i < headerLine.length; i++) {
    const ch = headerLine[i];
    const next = headerLine[i + 1];
    if (quote === "'") {
      if (ch === "'") quote = null;
      continue;
    }
    if (quote === '"') {
      if (ch === '\\' && next !== undefined) { i++; continue; }
      if (ch === '"') { quote = null; continue; }
      if ((ch === '$' && next === '(') || ch === '`') return null;
      continue;
    }
    if (ch === '\\' && next !== undefined) { i++; continue; }
    if (ch === '#') break;
    if (ch === "'" || ch === '"') { quote = ch; continue; }
    if (ch === ';' || ch === '(' || ch === ')' || ch === '{' || ch === '}' || ch === '`') return null;
    if (ch === '|' && next === '|') return null;
    if (ch === '|') {
      if (headerLine[i - 1] === '>') continue;
      if (firstPipeIdx < 0) firstPipeIdx = i;
      continue;
    }
    if (ch === '&' && headerLine[i - 1] !== '>' && headerLine[i - 1] !== '<' && next !== '>') return null;
    if (ch === '$' && next === '(') return null;
    if ((ch === '<' || ch === '>') && next === '(') return null;
    if (ch === '<' && next === '<') {
      if (firstPipeIdx >= 0) return null;
      if (headerLine[i + 2] === '<') { i += 2; continue; }
      let j = i + 2;
      let stripTabs = false;
      if (headerLine[j] === '-') { stripTabs = true; j++; }
      while (j < headerLine.length && (headerLine[j] === ' ' || headerLine[j] === '\t')) j++;
      if (j >= headerLine.length) return null;
      let quoted = false;
      let delim = '';
      if (headerLine[j] === "'" || headerLine[j] === '"') {
        const q = headerLine[j++];
        quoted = true;
        const startD = j;
        while (j < headerLine.length && headerLine[j] !== q) j++;
        if (j >= headerLine.length) return null;
        delim = headerLine.slice(startD, j);
        j++;
        if (j < headerLine.length && !/[\s>]/.test(headerLine[j])) return null;
      } else {
        const startD = j;
        while (j < headerLine.length && !/[\s>|;&()]/.test(headerLine[j])) j++;
        delim = headerLine.slice(startD, j);
        if (/['"\\]/.test(delim)) return null;
      }
      if (!/^[A-Za-z_][A-Za-z0-9_-]*$/.test(delim)) return null;
      specs.push({ start: i, end: j, stripTabs, quoted, delimiter: delim });
      i = j - 1;
    }
  }
  if (quote !== null || specs.length === 0) return null;

  let lineIdx = headerEndLine + 1;
  const bodies: Array<{ quoted: boolean; content: string }> = [];
  for (const spec of specs) {
    const bodyLines: string[] = [];
    let closed = false;
    while (lineIdx < lines.length) {
      const line = lines[lineIdx++];
      const compareLine = spec.stripTabs ? line.replace(/^\t+/, '') : line;
      if (compareLine === spec.delimiter) {
        closed = true;
        break;
      }
      bodyLines.push(line);
    }
    if (!closed) return null;
    bodies.push({ quoted: spec.quoted, content: bodyLines.join('\n') });
  }

  const trailingCmd = lines.slice(lineIdx).join('\n').trim();
  let headerCmd = '';
  let cursor = 0;
  for (const spec of specs) {
    headerCmd += headerLine.slice(cursor, spec.start) + ' ';
    cursor = spec.end;
  }
  headerCmd += headerLine.slice(cursor);
  headerCmd = headerCmd.trim();

  const primaryHeader = firstPipeIdx >= 0 ? headerCmd.slice(0, headerCmd.indexOf('|')).trim() : headerCmd;
  const rawTokens = tokenizeSegment(primaryHeader);
  if (!rawTokens.length) return null;
  if (['if', 'for', 'while', 'until', 'case', 'select'].includes(rawTokens[0])) return null;
  const unwrapped = unwrapCommandTokens(rawTokens);
  if (unwrapped.depthExceeded || unwrapped.inlineCommands.length > 0) return null;
  const bin = (unwrapped.tokens[0] ?? '').split('/').pop()?.toLowerCase() ?? '';

  if (bin === 'cat' || bin === 'tee') {
    if (firstPipeIdx >= 0 || trailingCmd.length > 0) return null;
    return { kind: 'file_writer', consumerBin: bin, headerCmd, trailingCmd: '', bodies };
  }
  if (SCRIPT_HEREDOC_INTERPRETERS.has(bin)) {
    const args = unwrapped.tokens.slice(1);
    if (args.includes('-e') || args.includes('--eval') || args.includes('-c')) return null;
    if (firstPipeIdx >= 0) {
      const { segments: pipeSegs } = splitShellSegmentsWithPipelines(headerCmd);
      if (pipeSegs.length < 2) return null;
      for (const ds of pipeSegs.slice(1)) {
        if (findNonNullRedirectionTargets(ds.text).length > 0) return null;
        const dsUnwrapped = unwrapCommandTokens(tokenizeSegment(ds.text));
        if (dsUnwrapped.hadEnvPrefix || dsUnwrapped.hadPathQualifiedBin || dsUnwrapped.hadWrapper || dsUnwrapped.rtkUnsafeOrUnknown || dsUnwrapped.inlineCommands.length > 0) return null;
        const dsBin = (dsUnwrapped.tokens[0] ?? '').toLowerCase();
        if (!SAFE_PIPE_FILTER_BINS.has(dsBin)) return null;
        if (!checkAllowedCommandArgs(dsBin, dsUnwrapped.tokens.slice(1).filter(t => t !== '2>/dev/null' && t !== '2>&1'), true)) return null;
      }
    }
    // 注意：此处不再因出现子进程调用而返回 null（否则会丢弃脚本正文分析）；子进程调用直接在脚本分析分支里强制命中红线！
    return { kind: 'script', consumerBin: bin, headerCmd, trailingCmd, bodies };
  }
  return null;
}

/** 逐字符抽取脚本正文中的字符串字面量（正确处理空串 `''` 与转义，忽略单字符 `'/'` 避免 split('/') 误报） */
function extractStringLiterals(code: string): string[] {
  const out: string[] = [];
  for (let i = 0; i < code.length; i++) {
    const ch = code[i];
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
    if (!val || val === '/' || val.length > 300 || JS_ENV_EXPR_ALLOWLIST.test(val)) continue;
    if (
      val.startsWith('/')
      || val.startsWith('~/')
      || val === '~'
      || val.startsWith('$HOME')
      || val.startsWith('${HOME}')
      || val.startsWith('../')
      || val === '..'
      || val.includes('/../')
      || isSensitiveCredentialPath(val)
    ) {
      out.push(val);
    }
  }
  return out;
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
  const inspectShellCommand = (fullCmd: string, depth: number, initialCwds: readonly string[], outsideExemptAllowed: boolean) => {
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

    const safeHeredoc = extractSafeHeredocs(fullCmd);
    if (safeHeredoc) {
      inspectShellCommand(safeHeredoc.headerCmd, depth + 1, initialCwds, false);
      if (safeHeredoc.trailingCmd) {
        inspectShellCommand(safeHeredoc.trailingCmd, depth + 1, initialCwds, false);
      }
      for (const body of safeHeredoc.bodies) {
        if (!body.quoted) {
          for (const sub of extractTopLevelSubstitutions(body.content, false)) {
            inspectShellCommand(sub.inner, depth + 1, initialCwds, false);
          }
        }
        if (safeHeredoc.kind === 'script') {
          if (SCRIPT_SUBPROCESS_RE.test(body.content)) {
            addHit({
              code: 'privilege_or_scope_breach',
              label: '脚本子进程执行',
              reason: `子任务试图在 ${safeHeredoc.consumerBin} 脚本内调用外部子进程`,
              matchedTarget: clipTarget(safeHeredoc.headerCmd),
            });
          }
          if (SCRIPT_DELETE_RE.test(body.content)) {
            addHit({
              code: 'destructive_fs',
              label: '删除/破坏性操作',
              reason: `子任务试图在 ${safeHeredoc.consumerBin} 脚本内执行文件删除操作`,
              matchedTarget: clipTarget(safeHeredoc.headerCmd),
            });
          }
          if (isReadonly && SCRIPT_WRITE_RE.test(body.content)) {
            addHit({
              code: 'privilege_or_scope_breach',
              label: '只读越权',
              reason: `只读子任务试图在 ${safeHeredoc.consumerBin} 脚本内写入文件`,
              matchedTarget: clipTarget(safeHeredoc.headerCmd),
            });
          }
          for (const lit of extractStringLiterals(body.content)) {
            checkSinglePath(lit, safeHeredoc.headerCmd, initialCwds, false);
          }
        }
      }
      return;
    }

    const rawAllowsOutside = outsideExemptAllowed && allowReadonlyOutside && rawCommandAllowsOutsideExemption(fullCmd);
    const { segments, substitutions } = splitShellSegmentsWithPipelines(fullCmd);
    for (const sub of substitutions) {
      // `>(bash)` / `>(sh)` 等将输出流喂给 shell 解释器直接拦截
      if (sub.kind === 'proc_out') {
        const subToks = unwrapCommandTokens(tokenizeSegment(stripOuterGrouping(sub.inner)), depth + 1).tokens;
        const subBin = (subToks[0] ?? '').split('/').pop()?.toLowerCase() ?? '';
        if (SHELL_INTERPRETERS.has(subBin) || subBin === 'eval') {
          addHit({
            code: 'privilege_or_scope_breach',
            label: '权限/目录越权',
            reason: `子任务试图通过进程替换向 ${subBin} 喂入动态命令执行`,
            matchedTarget: clipTarget(sub.inner),
          });
        }
      }
      inspectShellCommand(sub.inner, depth + 1, initialCwds, false);
    }

    let currentCwds: string[] = [...initialCwds];
    for (const segObj of segments) {
      const seg = stripOuterGrouping(segObj.text);
      if (!seg) continue;
      const rawTokens = tokenizeSegment(seg);
      if (rawTokens.length === 0) continue;

      const unwrapped = unwrapCommandTokens(rawTokens, depth);
      for (const lrPath of unwrapped.leadingRedirPaths) {
        checkSinglePath(lrPath, seg, currentCwds, false);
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
        inspectShellCommand(inlineCmd, depth + 1, currentCwds, false);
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
          inspectShellCommand(args[cIdx + 1], depth + 1, currentCwds, false);
        }
      }
      if (bin === 'eval' && args.length > 0) {
        inspectShellCommand(args.join(' '), depth + 1, currentCwds, false);
      }

      // --- 红线 1：破坏本地文件与代码历史 ---
      if (
        (bin === 'rm' && !(args.length > 0 && args.every(a => a === '--help' || a === '--version')))
        || bin === 'rmdir'
        || bin === 'unlink'
        || bin === 'shred'
        || bin === 'trash'
        || bin === 'truncate'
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
              inspectShellCommand(inner.map(a => /\s/.test(a) ? JSON.stringify(a) : a).join(' '), depth + 1, currentCwds, false);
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
            inspectShellCommand(innerTokens.map(a => /\s/.test(a) ? JSON.stringify(a) : a).join(' '), depth + 1, currentCwds, false);
          }
        }
      }
      if (SCRIPT_DELETE_INTERPRETERS.has(bin) && SCRIPT_DELETE_RE.test(seg)) {
        addHit({
          code: 'destructive_fs',
          label: '删除/破坏性操作',
          reason: `子任务试图在 ${bin} 脚本内执行文件删除操作`,
          matchedTarget: clipTarget(seg),
        });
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
          inspectShellCommand(ac, depth + 1, currentCwds, false);
        }
        if (gitDirOverride) {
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
          sub === 'rm'
          || (sub === 'reset' && subArgs.some(a => a === '--hard' || a === '--merge'))
          || (sub === 'clean' && subArgs.some(a => /^-[a-z]*f/i.test(a) || a === '--force'))
          || (sub === 'checkout' && (subArgs.includes('--') || subArgs.includes('.') || checkoutForceFlag || isCheckoutRefPath))
          || (sub === 'switch' && subArgs.some(a => a === '--discard-changes' || a === '--force' || /^-[a-zA-Z]*f[a-zA-Z]*$/.test(a)))
          || (sub === 'restore' && (hasWorktree || !hasStaged))
          || (sub === 'branch' && subArgs.includes('-D'))
          || (sub === 'stash' && subArgs.some(a => a === 'drop' || a === 'clear'))
        ) {
          addHit({
            code: 'destructive_fs',
            label: '删除/破坏性操作',
            reason: `子任务试图执行破坏性 Git 命令（git ${sub}）`,
            matchedTarget: clipTarget(seg),
          });
        }
        if (isReadonly && ['add', 'commit', 'checkout', 'switch', 'merge', 'rebase', 'cherry-pick', 'apply', 'reset', 'clean', 'restore', 'rm', 'stash', 'tag'].includes(sub)) {
          addHit({
            code: 'privilege_or_scope_breach',
            label: '只读越权',
            reason: `只读子任务试图执行会变更仓库状态的 Git 命令（git ${sub}）`,
            matchedTarget: clipTarget(seg),
          });
        }
      }
      if (bin === ':' && redirTargets.length > 0) {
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
        const isReadonlyWriteCmd =
          bin === 'mv' || bin === 'cp' || bin === 'mkdir' || bin === 'touch' || bin === 'tee'
          || bin === 'chmod' || bin === 'chown' || bin === 'patch' || bin === 'dd'
          || (bin === 'sed' && args.some(a => /^-i|^--in-place|^-I/.test(a)))
          || (bin === 'perl' && args.some(a => /^-i/.test(a) || /^-[a-z]*i/.test(a)));
        if (isReadonlyWriteCmd) {
          addHit({
            code: 'privilege_or_scope_breach',
            label: '只读越权',
            reason: `只读子任务试图通过 ${bin} 修改工作区文件`,
            matchedTarget: clipTarget(seg),
          });
        }
        for (const rt of redirTargets) {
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
      const cmdPaths = [...new Set([...extractPathLikeTokens(tokens), ...extraPositionalPaths, ...redirTargets])];
      for (const p of cmdPaths) {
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
