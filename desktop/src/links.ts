/**
 * 偃师里的链接与文件引用（纯函数）：把 Agent 回复里的链接、行内代码里的文件路径与图片，
 * 分成「网页」与「会话 worktree 里的文件」两类，供驾驶舱决定是交给系统浏览器还是在文件查看框里打开。
 *
 * - 网页只认 http / https / mailto，其他协议（javascript:、vscode: 等）一律不跳转。
 * - 文件引用可带行号：`src/a.ts:12`、`src/a.ts:12:3`、`src/a.ts:12-20`、`src/a.ts#L12-L20`；
 *   `file://` 链接按本机路径处理。路径是否在 worktree 里由核心判断，这里不猜。
 * - 行内代码只有「像文件路径」时才变成链接（见 `looksLikeFilePath`），避免把 `item.workItem` 之类的标识符当成文件。
 */
import { esc } from './ui/dom.js';

export interface FileRef { path: string; line?: number; column?: number; endLine?: number }
export type LinkTarget = { kind: 'web'; url: string } | ({ kind: 'file' } & FileRef) | { kind: 'none' };

/** 不带斜杠时，只有这些扩展名的行内代码才当作文件（如 `README.md`、`package.json`） */
const KNOWN_EXTENSIONS = new Set([
  'ts', 'tsx', 'mts', 'cts', 'js', 'jsx', 'mjs', 'cjs', 'json', 'jsonc', 'md', 'mdx', 'txt', 'yml', 'yaml', 'toml', 'ini', 'env', 'lock',
  'rs', 'go', 'py', 'rb', 'java', 'kt', 'swift', 'm', 'mm', 'c', 'h', 'cc', 'cpp', 'hpp', 'cs', 'php', 'lua', 'sh', 'zsh', 'bash', 'sql',
  'html', 'htm', 'css', 'scss', 'less', 'vue', 'svelte', 'xml', 'plist', 'svg', 'png', 'jpg', 'jpeg', 'gif', 'webp', 'pdf', 'csv', 'log',
  'gradle', 'proto', 'graphql', 'dockerfile', 'cjson', 'rules', 'entitlements',
]);
const IMAGE_EXTENSIONS = /\.(png|jpe?g|gif|webp|svg)$/i;

/** URL 末尾常跟着的标点（中英文），不算进链接 */
const TRAILING_PUNCTUATION = /[.,;:!?'"）)\]】」』，。；：！？、]+$/u;
/** 中文里网址后面常直接跟汉字或全角标点，从第一个这样的字符起都不算网址 */
const CJK_TAIL = /[\p{Script=Han}\u3000-\u303f\uff00-\uffef].*$/su;

/** 把一段「网址 + 紧跟的文字」拆成网址与尾巴（如 `https://a.dev。然后` → `https://a.dev` + `。然后`） */
export function splitUrlTail(text: string): [string, string] {
  const url = text.replace(CJK_TAIL, '').replace(TRAILING_PUNCTUATION, '');
  return [url, text.slice(url.length)];
}

/** 与原生 position() 同界；列号和范围终点均不能脱离起始行。 */
export function filePosition(line?: number, column?: number, endLine?: number): Omit<FileRef, 'path'> {
  const valid = (n?: number): n is number => n !== undefined && Number.isInteger(n) && n >= 1 && n <= 10_000_000;
  if (!valid(line)) return {};
  return { line, ...(valid(column) ? { column } : {}), ...(valid(endLine) && endLine > line ? { endLine } : {}) };
}

/** 只解析消息里的文本引用。文件树、Diff 和文件接口给出的真实路径可能本就以 :数字 结尾。 */
export function parseFileRef(raw: string): FileRef | undefined {
  const text = raw.trim();
  const match = /#L(\d+)(?:C(\d+))?(?:-L?(\d+)(?:C\d+)?)?$/.exec(text)
    ?? /:(\d+)(?::(\d+))?(?:-(\d+))?$/.exec(text);
  const path = match ? text.slice(0, match.index) : text;
  if (!path || path === '#') return undefined;
  return match ? { path, ...filePosition(Number(match[1]), Number(match[2]), Number(match[3])) } : { path };
}

export function fileLinkRef(link: HTMLAnchorElement): FileRef | undefined {
  const { linkKind, filePath, fileLine, fileColumn, fileEndLine, fileEnd } = link.dataset;
  if (linkKind !== 'file' || !filePath) return undefined;
  return { path: filePath, ...filePosition(Number(fileLine), Number(fileColumn), Number(fileEndLine ?? fileEnd)) };
}

function decodePath(value: string): string {
  try { return decodeURIComponent(value); } catch { return value; }
}

/** 判断一个链接地址该怎么打开 */
export function classifyHref(href: string): LinkTarget {
  const value = href.trim();
  if (!value || value.startsWith('#')) return { kind: 'none' };
  if (/^(https?:\/\/|mailto:)/i.test(value)) {
    try {
      const url = new URL(value);
      if (url.username || url.password || /^https?:\/\/[^/?#]*@/i.test(value)) return { kind: 'none' };
      return url.protocol === 'mailto:' || url.host ? { kind: 'web', url: url.href } : { kind: 'none' };
    }
    catch { return { kind: 'none' }; }
  }
  if (/^file:\/\//i.test(value)) {
    try {
      const url = new URL(value);
      const ref = parseFileRef(`${decodePath(url.pathname)}${url.hash}`);
      return ref ? { kind: 'file', ...ref } : { kind: 'none' };
    } catch { return { kind: 'none' }; }
  }
  const ref = parseFileRef(decodePath(value));
  // 其他协议一律不跳转；`a.ts:12` 这种行号写法看起来也像协议，去掉行号后不再带冒号的才算文件
  if (/^[a-z][a-z0-9+.-]*:/i.test(value)) return ref && !ref.path.includes(':') ? { kind: 'file', ...ref } : { kind: 'none' };
  return ref ? { kind: 'file', ...ref } : { kind: 'none' };
}

/** 行内代码是否像文件路径：有斜杠且末段带扩展名（或以 / 结尾的目录），或是常见扩展名的文件名 */
export function looksLikeFilePath(text: string): boolean {
  const value = text.trim();
  if (!value || value.length > 300 || /\s/.test(value) || /^[-$@~<]/.test(value) || /^[a-z][a-z0-9+.-]*:\/\//i.test(value)) return false;
  const ref = parseFileRef(value);
  if (!ref) return false;
  const path = ref.path;
  if (/[*?{}|<>"'`]/.test(path)) return false;
  if (path.endsWith('/')) return path.length > 1 && /^[\p{L}\p{N}_./+@-]+$/u.test(path);
  const last = path.split('/').pop()!;
  const ext = /^[\p{L}\p{N}_.+@-]*\.([A-Za-z][A-Za-z0-9]{0,11})$/u.exec(last)?.[1];
  if (!ext) return false;
  return path.includes('/') || KNOWN_EXTENSIONS.has(ext.toLowerCase());
}

/** 路径看起来是图片（决定点击时是否直接放大） */
export function isImagePath(path: string): boolean { return IMAGE_EXTENSIONS.test(path); }

/** 把纯文本里的网址变成链接，其余照常转义（用于用户自己发的消息） */
export function linkifyText(text: string): string {
  const pattern = /https?:\/\/[^\s<>"'`]+/giu;
  let html = ''; let last = 0;
  for (const match of text.matchAll(pattern)) {
    const [trimmed] = splitUrlTail(match[0]);
    const target = classifyHref(trimmed);
    if (target.kind !== 'web') continue;
    html += esc(text.slice(last, match.index)) + `<a href="${esc(target.url)}" data-link-kind="web" title="${esc(target.url)}">${esc(trimmed)}</a>`;
    last = match.index! + trimmed.length;
  }
  return html + esc(text.slice(last));
}

/** 工具调用里涉及的文件路径（Claude 的 file_path、Codex 的 changes[].path、agy 的各种写法），去重、保持顺序 */
export function stepFilePaths(input: Record<string, unknown> | undefined): string[] {
  if (!input) return [];
  const found: string[] = [];
  for (const key of ['file_path', 'filePath', 'notebook_path', 'path', 'Path', 'AbsolutePath', 'TargetFile', 'target_file']) {
    const value = input[key];
    if (typeof value === 'string' && value.trim() && !/\s{2,}|\n/.test(value)) found.push(value.trim());
  }
  if (Array.isArray(input.changes)) {
    for (const change of input.changes) {
      const value = change && typeof change === 'object' ? (change as Record<string, unknown>).path : undefined;
      if (typeof value === 'string' && value.trim()) found.push(value.trim());
    }
  }
  return [...new Set(found)];
}

/** 文件查看框标题里的面包屑：每一级目录都能点开 */
export function pathCrumbs(path: string): Array<{ name: string; path: string }> {
  if (!path || path === '.') return [];
  const parts = path.split('/').filter(Boolean);
  return parts.map((name, index) => ({ name, path: parts.slice(0, index + 1).join('/') }));
}

/** 相对某个目录解析路径（Markdown 文件里的相对链接按文件所在目录算）；绝对路径原样返回，越过根时停在根 */
export function resolveRelativePath(baseDir: string, path: string): string {
  if (path.startsWith('/')) return path;
  const parts = baseDir === '.' || !baseDir ? [] : baseDir.split('/').filter(Boolean);
  for (const segment of path.split('/')) {
    if (!segment || segment === '.') continue;
    if (segment === '..') parts.pop(); else parts.push(segment);
  }
  return parts.join('/') || '.';
}

/** 文件大小的简短写法 */
export function fileSizeLabel(size: number): string {
  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(size < 10 * 1024 ? 1 : 0)} KB`;
  return `${(size / 1024 / 1024).toFixed(1)} MB`;
}
