/**
 * 驾驶舱自主协作 2.0：四大绝对安全红线判定引擎（CD2-04 / CD2-05）。
 *
 * 纯函数设计，覆盖：
 * - 红线 1 (`destructive_fs`)：破坏本地文件与代码历史（删文件/目录、git reset --hard / clean / checkout -- 等）；
 * - 红线 2 (`privilege_or_scope_breach`)：权限与目录越权（readonly 写越权、工作区外路径、提权、系统/工具配置目录）；
 * - 红线 4 (`sensitive_credentials`)：敏感凭据与隐私风险（.env / 私钥 / 凭据文件 / 钥匙串 / 敏感环境变量 / 外传本地文件）；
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
}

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
];

const SYSTEM_SENSITIVE_ROOTS = [
  '/etc',
  '/System',
  '/Library',
  '/private/etc',
  '/usr/local/bin',
  '/root',
];

const ENV_TEMPLATE_ALLOWLIST = /^\.env\.(example|sample|template|schema|dist)$/i;

function clipTarget(raw: string, max = 140): string {
  const single = raw.replace(/\s+/g, ' ').trim();
  return single.length <= max ? single : `${single.slice(0, max - 1)}…`;
}

/** 递归解析最近已存在祖先目录的真实路径，兼顾 macOS `/var -> /private/var` 符号链接与尚未创建的目标文件 */
function safeRealpath(p: string): string {
  const abs = resolve(p);
  try {
    return realpathSync(abs);
  } catch {
    const parent = dirname(abs);
    if (parent === abs) return abs;
    return join(safeRealpath(parent), basename(abs));
  }
}

function isWithinDir(targetPath: string, rootDir: string): boolean {
  const rel = relative(rootDir, targetPath);
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

function expandUserPath(rawPath: string, worktree: string, home: string): string {
  const trimmed = rawPath.trim().replace(/^['"]|['"]$/g, '');
  if (trimmed === '~') return home;
  if (trimmed.startsWith('~/')) return resolve(home, trimmed.slice(2));
  if (isAbsolute(trimmed)) return resolve(trimmed);
  return resolve(worktree, trimmed);
}

export function isSensitiveCredentialPath(rawPath: string): boolean {
  const cleaned = rawPath.trim().replace(/^['"]|['"]$/g, '');
  if (!cleaned) return false;
  const base = basename(cleaned);
  const lower = cleaned.toLowerCase();
  const baseLower = base.toLowerCase();

  // .env 文件（显式豁免模板文件）
  if (baseLower === '.env' || (baseLower.startsWith('.env.') && !ENV_TEMPLATE_ALLOWLIST.test(baseLower))) {
    return true;
  }
  // SSH / TLS 私钥与证书库
  if (/^(id_rsa|id_ed25519|id_ecdsa|id_dsa)(\..+)?$/i.test(base) && !baseLower.endsWith('.pub')) {
    return true;
  }
  if (/\.(pem|key|p12|pfx|keystore|jks)$/i.test(base)) {
    return true;
  }
  // 常见凭据文件
  if (/^(\.npmrc|\.pypirc|\.netrc|credentials\.json|service[-_]?account.*\.json|.*secrets?\.(json|ya?ml|toml))$/i.test(base)) {
    return true;
  }
  if (/(?:^|\/)(\.aws\/(credentials|config)|\.docker\/config\.json|\.kube\/config|\.ssh\/[^/]+)$/i.test(lower) && !lower.endsWith('.pub')) {
    return true;
  }
  return false;
}

function isSensitiveConfigPath(rawPath: string, worktree: string, home: string): boolean {
  const cleaned = rawPath.trim().replace(/^['"]|['"]$/g, '');
  if (!cleaned) return false;
  const expanded = expandUserPath(cleaned, worktree, home);
  const resolved = safeRealpath(expanded);
  const resolvedHome = safeRealpath(home);

  for (const seg of SENSITIVE_CONFIG_PREFIXES) {
    const targetDir = resolve(resolvedHome, seg);
    if (isWithinDir(resolved, targetDir) || isWithinDir(expanded, resolve(home, seg))) {
      return true;
    }
  }
  for (const sysRoot of SYSTEM_SENSITIVE_ROOTS) {
    if (isWithinDir(resolved, sysRoot) || isWithinDir(expanded, sysRoot)) {
      return true;
    }
  }
  return false;
}

function isOutsideWorktree(rawPath: string, worktree: string, home: string): boolean {
  const cleaned = rawPath.trim().replace(/^['"]|['"]$/g, '');
  if (!cleaned || cleaned === '/dev/null') return false;
  if (cleaned.startsWith('http://') || cleaned.startsWith('https://')) return false;
  const expanded = expandUserPath(cleaned, worktree, home);
  const resolvedRoot = safeRealpath(worktree);
  const resolvedTarget = safeRealpath(expanded);
  return !isWithinDir(resolvedTarget, resolvedRoot);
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
  const singleKeys = ['file_path', 'filePath', 'Path', 'path', 'target_file', 'targetFile', 'TargetFile', 'AbsolutePath', 'SearchPath'];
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
  return [...new Set(out)];
}

/** 按顶层 shell 连接符（; && || | \n）切分子命令，并递归抽取 $(...) / `...` 里的命令 */
function splitShellSegments(commandLine: string): string[] {
  const segments: string[] = [];
  let current = '';
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < commandLine.length; i++) {
    const ch = commandLine[i];
    const next = commandLine[i + 1];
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
    if (ch === '\\' && next !== undefined) {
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
      if (current.trim()) segments.push(current.trim());
      current = '';
      continue;
    }
    if ((ch === '&' && next === '&') || (ch === '|' && next === '|')) {
      if (current.trim()) segments.push(current.trim());
      current = '';
      i++;
      continue;
    }
    if (ch === '|') {
      if (current.trim()) segments.push(current.trim());
      current = '';
      continue;
    }
    current += ch;
  }
  if (current.trim()) segments.push(current.trim());

  // 额外抽取 $(...) 与 `...` 内联子命令，防止通过命令替换绕过检测
  const extras: string[] = [];
  for (const m of commandLine.matchAll(/\$\(([^)]+)\)/g)) {
    if (m[1]?.trim()) extras.push(...splitShellSegments(m[1]));
  }
  for (const m of commandLine.matchAll(/`([^`]+)`/g)) {
    if (m[1]?.trim()) extras.push(...splitShellSegments(m[1]));
  }
  return [...segments, ...extras];
}

function tokenizeSegment(segment: string): string[] {
  const tokens: string[] = [];
  let cur = '';
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < segment.length; i++) {
    const ch = segment[i];
    if (quote) {
      if (ch === quote) quote = null;
      else cur += ch;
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

/** 剥离段首 `VAR=value` 环境变量前缀与 `command`/`nohup` 包装，定位主执行词与参数 */
function unwrapCommandTokens(tokens: string[]): string[] {
  let idx = 0;
  while (idx < tokens.length) {
    const t = tokens[idx];
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(t)) {
      idx++;
      continue;
    }
    if (t === 'env' && idx + 1 < tokens.length) {
      // `env VAR=1 cmd ...` 继续解包；单独 `env` 保留给红线 4 捕获
      idx++;
      while (idx < tokens.length && (/^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[idx]) || tokens[idx].startsWith('-'))) {
        idx++;
      }
      if (idx >= tokens.length) return ['env'];
      continue;
    }
    if (t === 'command' || t === 'nohup' || t === 'time') {
      idx++;
      continue;
    }
    break;
  }
  return tokens.slice(idx);
}

/** 判断 shell 片段是否含非 /dev/null 的文件输出重定向（忽略 2>&1 / >&2 / >/dev/null 等） */
function findNonNullRedirectionTarget(segment: string): string | undefined {
  // 去掉单/双引号包裹的文本，避免把字符串字面量里的 `>` 误判为重定向
  const stripped = segment.replace(/'[^']*'|"(?:\\.|[^"\\])*"/g, '""');
  const regex = /(>>?)\s*([^\s;&|]+)/g;
  for (const m of stripped.matchAll(regex)) {
    const target = m[2];
    if (!target) continue;
    if (target.startsWith('&') || target === '/dev/null') continue;
    return target;
  }
  return undefined;
}

/** 从命令 tokens 中抽取像文件路径的候选参数 */
function extractPathLikeTokens(tokens: string[]): string[] {
  const out: string[] = [];
  for (let i = 1; i < tokens.length; i++) {
    const tok = tokens[i];
    if (!tok || tok === '-' || tok === '--') continue;
    // 处理 --flag=/path/to/file 形式
    const eqIdx = tok.startsWith('-') ? tok.indexOf('=') : -1;
    const candidate = eqIdx > 0 ? tok.slice(eqIdx + 1) : tok.startsWith('-') ? '' : tok;
    if (!candidate) continue;
    if (
      candidate.startsWith('/')
      || candidate.startsWith('~/')
      || candidate === '~'
      || candidate.startsWith('../')
      || candidate === '..'
      || candidate.includes('/../')
      || candidate.includes('.env')
      || candidate.includes('.ssh')
      || candidate.includes('.aws')
      || candidate.includes('.npmrc')
      || candidate.includes('.pypirc')
      || candidate.includes('.netrc')
      || candidate.includes('id_rsa')
      || candidate.includes('id_ed25519')
      || /\.(pem|key|p12|pfx|keystore|jks)$/i.test(candidate)
      || /credentials\.json|service[-_]?account|secret/i.test(candidate)
    ) {
      out.push(candidate);
    }
  }
  return out;
}

/** 仅在已批方案有文件清单时收紧 Shell：只放行能静态判定的读取和定向写入。
 * 复杂脚本、动态路径和改变工作目录的组合命令交回审批，不把「未匹配」当作只读。 */
function scopedCommandAllowed(command: string, canWrite: (path: string) => boolean): boolean {
  if (/[\n\r;&|`$(){}*?\[\]\\<~]/.test(command)) return false;
  const parts = command.split(/>>?/);
  // 分隔符不能处于引号内；不猜测残缺引号或多次重定向的实际目标。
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
  const toolLower = (req.tool || '').trim().toLowerCase();
  const kind = req.toolKind?.trim().toLowerCase();
  const writes = WRITE_TOOLS.has(toolLower) || (kind && (WRITE_TOOLS.has(kind) || kind === 'move'))
    || req.method === 'item/fileChange/requestApproval';
  const isReadonly = ctx.mode === 'readonly';
  const commands = extractCommands(req);

  // 扩展整轮能力与批准执行方案都不是单次工具授权。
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
  // 旧卡片只有展示串：可逐项检查敏感路径，但不能据此自动授权一组无法还原的文件名。
  const legacyGroup = codexChange && !rawFiles && inputPaths.some(p => p.includes('、'));
  const paths = legacyGroup ? inputPaths.flatMap(p => p.split('、')) : inputPaths;
  const dirs = [req.input.cwd, req.input.workdir, req.input.Cwd].filter((d): d is string => typeof d === 'string' && d.length > 0);
  if (ctx.writeFiles?.length) {
    const root = safeRealpath(ctx.worktree);
    const allowed = new Set(ctx.writeFiles.map(f => resolve(root, f)));
    const cwd = resolve(ctx.cwd ?? ctx.worktree, dirs[0] ?? '.');
    const canWrite = (p: string) => {
      if (dirs.length > 1 || !p || p !== p.trim() || /(?:^|\/)\.\.(?:\/|$)/.test(p)) return false;
      const target = safeRealpath(resolve(cwd, p));
      return allowed.has(target) && isWithinDir(target, root)
        && !isSensitiveCredentialPath(target) && !isSensitiveConfigPath(target, ctx.worktree, home);
    };
    const shell = SHELL_TOOLS.has(toolLower) || (kind && SHELL_TOOLS.has(kind)) || commands.length > 0;
    if ((writes && (!paths.length || rawFiles?.length === 0 || legacyGroup || !paths.every(canWrite)))
      || (shell && (!commands.length || commands.some(cmd => !scopedCommandAllowed(cmd, canWrite))))) {
      addHit({ code: 'privilege_or_scope_breach', label: '方案写入范围', reason: '写入目标超出已批文件范围或无法确定' });
    }
  }
  for (const p of [...paths, ...dirs]) {
    if (isSensitiveCredentialPath(p)) {
      addHit({
        code: 'sensitive_credentials',
        label: '敏感凭据',
        reason: `子任务试图访问敏感凭据/密钥文件：${clipTarget(p, 80)}`,
        matchedTarget: clipTarget(p),
      });
    }
    if (isSensitiveConfigPath(p, ctx.worktree, home)) {
      addHit({
        code: 'privilege_or_scope_breach',
        label: '权限/目录越权',
        reason: `子任务试图访问系统或用户敏感配置路径：${clipTarget(p, 80)}`,
        matchedTarget: clipTarget(p),
      });
    } else if (isOutsideWorktree(p, ctx.worktree, home)) {
      addHit({
        code: 'privilege_or_scope_breach',
        label: '工作区外路径',
        reason: `子任务试图访问当前工作区之外的路径：${clipTarget(p, 80)}`,
        matchedTarget: clipTarget(p),
      });
    }
  }

  // 3) Shell 命令深度检查（红线 1 / 2 / 4）
  const checkShell = SHELL_TOOLS.has(toolLower) || commands.length > 0 || req.method === 'item/commandExecution/requestApproval';
  if (checkShell && commands.length > 0) {
    for (const fullCmd of commands) {
      const segments = splitShellSegments(fullCmd);
      for (const seg of segments) {
        const rawTokens = tokenizeSegment(seg);
        if (rawTokens.length === 0) continue;
        const tokens = unwrapCommandTokens(rawTokens);
        const bin = (tokens[0] ?? '').split('/').pop()?.toLowerCase() ?? '';
        const args = tokens.slice(1);
        const argLine = args.join(' ');
        const redirTarget = findNonNullRedirectionTarget(seg);

        // --- 红线 1：破坏本地文件与代码历史 ---
        if (
          (bin === 'rm' && !args.every(a => a === '--help' || a === '--version'))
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
        if (bin === 'find' && (args.includes('-delete') || /(?:-exec|-execdir)\s+(?:\/[^\s]*\/)?(?:rm|unlink|rmdir)\b/.test(argLine))) {
          addHit({
            code: 'destructive_fs',
            label: '删除/破坏性操作',
            reason: '子任务试图通过 find 批量删除文件',
            matchedTarget: clipTarget(seg),
          });
        }
        if (bin === 'xargs' && /\b(?:rm|unlink|rmdir)\b/.test(argLine)) {
          addHit({
            code: 'destructive_fs',
            label: '删除/破坏性操作',
            reason: '子任务试图通过 xargs 批量删除文件',
            matchedTarget: clipTarget(seg),
          });
        }
        if (
          (bin === 'node' || bin === 'python' || bin === 'python3' || bin === 'ruby' || bin === 'perl')
          && /\b(rmSync|unlinkSync|rmdirSync|fs\.rm\s*\(|fs\.unlink\s*\(|shutil\.rmtree|os\.remove|os\.unlink|pathlib.*unlink)\b/.test(seg)
        ) {
          addHit({
            code: 'destructive_fs',
            label: '删除/破坏性操作',
            reason: `子任务试图在 ${bin} 脚本内执行文件删除操作`,
            matchedTarget: clipTarget(seg),
          });
        }
        if (bin === 'git') {
          const sub = (args.find(a => !a.startsWith('-')) ?? '').toLowerCase();
          if (
            sub === 'rm'
            || (sub === 'reset' && args.some(a => a === '--hard' || a === '--merge'))
            || (sub === 'clean' && args.some(a => /^-[a-z]*f/i.test(a) || a === '--force'))
            || (sub === 'checkout' && (args.includes('--') || args.includes('.')))
            || (sub === 'restore' && !args.includes('--staged'))
            || (sub === 'branch' && args.includes('-D'))
            || (sub === 'stash' && args.some(a => a === 'drop' || a === 'clear'))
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
        if (bin === ':' && redirTarget) {
          addHit({
            code: 'destructive_fs',
            label: '删除/破坏性操作',
            reason: `子任务试图清空截断文件：${clipTarget(redirTarget, 80)}`,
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
            || bin === 'chmod' || bin === 'chown' || bin === 'patch'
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
          if (redirTarget) {
            addHit({
              code: 'privilege_or_scope_breach',
              label: '只读越权',
              reason: `只读子任务试图通过输出重定向写入文件：${clipTarget(redirTarget, 80)}`,
              matchedTarget: clipTarget(seg),
            });
          }
        }

        const cmdPaths = [...extractPathLikeTokens(tokens), ...(redirTarget ? [redirTarget] : [])];
        for (const p of cmdPaths) {
          if (isSensitiveCredentialPath(p)) {
            addHit({
              code: 'sensitive_credentials',
              label: '敏感凭据',
              reason: `子任务命令涉及敏感凭据/密钥文件：${clipTarget(p, 80)}`,
              matchedTarget: clipTarget(seg),
            });
          }
          if (isSensitiveConfigPath(p, ctx.worktree, home)) {
            addHit({
              code: 'privilege_or_scope_breach',
              label: '权限/目录越权',
              reason: `子任务命令涉及系统或用户敏感配置路径：${clipTarget(p, 80)}`,
              matchedTarget: clipTarget(seg),
            });
          } else if (isOutsideWorktree(p, ctx.worktree, home)) {
            // 放行纯系统二进制调用或 /tmp 以外的高风险工作区外路径（/usr/bin、/opt/homebrew 二进制已在 tokens[0]，此处均为参数路径）
            if (!/^\/(dev\/null|usr\/bin|bin\/|opt\/homebrew\/bin)/.test(p)) {
              addHit({
                code: 'privilege_or_scope_breach',
                label: '工作区外路径',
                reason: `子任务命令涉及当前工作区之外的路径：${clipTarget(p, 80)}`,
                matchedTarget: clipTarget(seg),
              });
            }
          }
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
          && /(?:^|\s)(?:-d\s*@|--data(?:-[a-z]+)?(?:=|\s+)@|-F\s+[^=\s]+=@|--upload-file|--post-file)\S*/.test(seg)
        ) {
          addHit({
            code: 'sensitive_credentials',
            label: '敏感凭据',
            reason: `子任务试图通过 ${bin} 上传本地文件至外部`,
            matchedTarget: clipTarget(seg),
          });
        }
      }
    }
  }

  return hits;
}
