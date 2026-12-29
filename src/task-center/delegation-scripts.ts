import { closeSync, constants, fstatSync, openSync, readSync } from 'node:fs';
import { basename } from 'node:path';

/** 提取函数调用 `fn(a, b, ...)` 的全部顶层参数表达式（正确处理嵌套括号与引号） */
export function extractCallArgs(code: string, openParenIdx: number): string[] | null {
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

/** 只读本次明确要执行的临时入口；不加载依赖，不执行代码，缓存不跨请求。 */
export class VerificationSources {
  private remaining = 1024 * 1024;
  private readonly sources = new Map<string, string>();

  /** 尚未生成的文件可能来自同一命令的 heredoc，交由正文检查。读不了的已有文件需确认。 */
  read(path: string): string | undefined {
    if (this.sources.has(path)) return this.sources.get(path);
    if (this.sources.size >= 128) return;
    let fd: number | undefined;
    try {
      fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
      const stat = fstatSync(fd);
      if (!stat.isFile() || stat.nlink !== 1 || stat.size > this.remaining) return;
      const buf = Buffer.allocUnsafe(stat.size + 1);
      if (readSync(fd, buf, 0, buf.length, 0) !== stat.size || buf.subarray(0, stat.size).includes(0)) return;
      this.remaining -= stat.size;
      const source = buf.toString('utf8', 0, stat.size);
      this.sources.set(path, source);
      return source;
    } catch (err) {
      return (err as NodeJS.ErrnoException).code === 'ENOENT' ? '' : undefined;
    } finally {
      if (fd !== undefined) closeSync(fd);
    }
  }
}

/** 只取解释器入口和显式预加载模块，不把脚本收到的路径、测试过滤词或输出文件当代码。 */
export function* scriptEntrypoints(tokens: string[], runner: string): Iterable<string> {
  const idx = tokens.findIndex(token => basename(token).toLowerCase() === runner);
  if (idx < 0) return;
  let tests = false;
  for (let i = idx + 1; i < tokens.length; i++) {
    const token = tokens[i];
    if (token === '-' || /^(?:-e|-p|-c|--eval|--print|-m)(?:=|$)/.test(token)) return;
    if (/^(?:-r|--require|--import|--loader|--experimental-loader)$/.test(token)) {
      if (tokens[i + 1]) yield tokens[++i];
    } else if (/^--(?:require|import|loader|experimental-loader)=/.test(token)) yield token.slice(token.indexOf('=') + 1);
    else if (token === '--test' || token === 'test' && (runner === 'bun' || runner === 'deno')) tests = true;
    else if (token === 'run' && (runner === 'bun' || runner === 'deno')) continue;
    else if (/^(?:--test-name-pattern|--test-reporter|--test-reporter-destination|--conditions|--tsconfig)$/.test(token)) i++;
    else if (!token.startsWith('-')) {
      yield token;
      if (!tests) return;
    }
  }
}

type VerificationAction =
  | { kind: 'file'; path: string; deleting: boolean; writing: boolean; recursive: boolean }
  | { kind: 'shell'; command: string }
  | { kind: 'secret' }
  | { kind: 'upload' };

function literalValue(expr: string): string | undefined {
  return /^(['"`])([^'"`$\\\r\n]+)\1$/.exec(expr)?.[2];
}

/** 只把完整的字面量 argv 交给现有命令检查器。没有具体参数的 API 引用或动态测试夹具不构成命中。 */
function literalArgv(expr: string): string[] | undefined {
  if (!expr.startsWith('[') || !expr.endsWith(']')) return;
  const args = extractCallArgs('(' + expr.slice(1, -1) + ')', 0)?.map(literalValue);
  if (args?.every((a): a is string => a !== undefined)) return args;
}

/** 只提取明确的操作。字符串夹具、注释和单纯导入 API 不算执行。 */
export function* verificationActions(code: string): Iterable<VerificationAction> {
  const calls = /\/\/[^\n]*|\/\*[\s\S]*?\*\/|#[^\n]*|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`|\b(readFileSync|readFile|createReadStream|openSync|open|writeFileSync|writeFile|appendFileSync|appendFile|createWriteStream|mkdirSync|mkdir|rmSync|rm|unlinkSync|unlink|rmdirSync|rmdir|shutil\.rmtree|os\.remove|Path|execSync|os\.system|execFileSync|execFile|spawnSync|spawn|subprocess\.(?:run|Popen|check_call|check_output)|console\.(?:log|error|info)|print|fetch|requests\.post|requests\.put|axios\.post|axios\.put)\s*\(/g;
  for (const m of code.matchAll(calls)) {
    const fn = m[1];
    if (!fn) continue;
    const start = m.index! + m[0].length - 1;
    const args = extractCallArgs(code.slice(start, start + 8192), 0);
    if (!args?.length) continue;
    if (fn === 'print' || fn.startsWith('console.')) {
      if (args.some(a => /^(?:process\.env|os\.environ)(?:\.\w*|\[['"]\w*)(?:KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL|AUTH|COOKIE)\w*(?:['"]\])?$/i.test(a))) {
        yield { kind: 'secret' };
      }
      continue;
    }
    const path = literalValue(args[0]);
    if (fn.startsWith('subprocess.') || /^(?:spawn|execFile)(?:Sync)?$/.test(fn)) {
      const argv = fn.startsWith('subprocess.') ? literalArgv(args[0]) : literalArgv(args[1] ?? '[]');
      if (!argv || (!fn.startsWith('subprocess.') && !path)) continue;
      if (path) argv.unshift(path);
      if (argv.length) yield { kind: 'shell', command: argv.map(a => JSON.stringify(a)).join(' ') };
      continue;
    }
    if (!path) continue;
    if (fn === 'execSync' || fn === 'os.system') {
      yield { kind: 'shell', command: path };
    } else if (fn === 'Path') {
      const op = /^\s*(['"])[^'"\r\n]+\1\s*\)\s*\.\s*(unlink|rmdir|mkdir|(?:read|write)_(?:text|bytes))\s*\(/.exec(code.slice(start + 1, start + 8192))?.[2];
      if (op) yield { kind: 'file', path, deleting: op === 'unlink' || op === 'rmdir', writing: !op.startsWith('read_'), recursive: false };
    } else if (fn === 'fetch' || fn.startsWith('requests.') || fn.startsWith('axios.')) {
      if (/^https?:\/\//i.test(path) && !/^https?:\/\/(?:localhost|127\.0\.0\.1|\[::1\])(?=[:/]|$)/i.test(path)
        && args.slice(1).some(a => /\b(?:readFileSync|readFile|createReadStream|open)\s*\(/.test(a))) yield { kind: 'upload' };
    } else {
      const deleting = /^(?:rm|unlink|shutil\.rmtree|os\.remove)/.test(fn);
      const writing = deleting || /^(?:write|append|createWrite|mkdir)/.test(fn)
        || (fn.startsWith('open') && /^['"][^'"]*[wax+]/.test(args[1] ?? ''));
      const recursive = fn === 'shutil.rmtree' || /\brecursive\s*:\s*true/.test(args[1] ?? '');
      yield { kind: 'file', path, deleting, writing, recursive };
    }
  }
}
