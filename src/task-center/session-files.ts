/**
 * 驾驶舱会话的只读文件浏览：偃师里点 Agent 回复中的文件路径、图片或工具卡片里的文件时，
 * 由核心从会话 worktree 读出内容。
 *
 * - 只认 worktree 里的路径：相对路径按 worktree 根解析；绝对路径须落在 worktree（或它的真实路径）下；
 *   经符号链接指到 worktree 外的一律拒绝。
 * - 文本最多返回 `MAX_TEXT_BYTES`，超过时截断并标 `truncated`；含 NUL 的按二进制处理，不返回内容。
 * - 图片按文件头识别（PNG / JPEG / GIF / WebP），SVG 按扩展名与开头标记识别；原始字节只给图片，
 *   供桌面端生成 `blob:` 预览，其他类型不经这里下载。
 * - 目录返回按「目录在前、名称排序」的条目，最多 `MAX_DIRECTORY_ENTRIES` 条。
 */
import { createHash, randomBytes } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, closeSync, lstatSync, opendirSync, openSync, readdirSync, readFileSync, readSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync, type Dirent } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { sniffImageType } from './attachments.js';

/** 文本预览与在线编辑的上限：超过 1 MB 只给只读预览，偃师里提示「仅显示前 1 MB」 */
export const MAX_TEXT_BYTES = 1024 * 1024;
/** 图片原始字节的上限 */
export const MAX_IMAGE_BYTES = 20 * 1024 * 1024;
/** 单层目录最多列出的条目数 */
export const MAX_DIRECTORY_ENTRIES = 1000;
/** 单层目录扫描上限：超过此数立刻提前停止 readdir/stat，避免超大目录阻塞事件循环 */
const MAX_DIRECTORY_SCAN_ENTRIES = MAX_DIRECTORY_ENTRIES * 2;
/** 递归文件树默认最多返回的条目数 */
export const MAX_TREE_ENTRIES = 3000;
/** 筛选文件树时的最大扫描上限，防止超大目录阻塞事件循环 */
const MAX_TREE_SCAN_ITEMS = 30_000;
/** 递归文件树默认忽略的高频构建与依赖目录 */
export const DEFAULT_TREE_IGNORE_DIRS = new Set([
  '.git', 'node_modules', 'dist', 'build', 'target',
  '.next', '.nuxt', '.turbo', '.cache', '.pnpm-store',
  '__pycache__', '.venv', 'venv', 'coverage',
]);
const IGNORED_TREE_FILES = new Set(['.DS_Store']);
/** 判断二进制时检查的开头字节数 */
const BINARY_SNIFF_BYTES = 8000;

export class WorktreeFileError extends Error {
  constructor(readonly status: 400 | 403 | 404 | 409 | 413 | 415, message: string) { super(message); }
}

export type WorktreeFileReadOnlyReason =
  | 'running'
  | 'unloaded'
  | 'archived'
  | 'accepted'
  | 'elsewhere'
  | 'truncated'
  | 'binary'
  | 'git_internal';

export interface WorktreeDirectoryEntry { name: string; type: 'file' | 'directory' | 'other'; size?: number }

/** 一次读取的结果；`path` 是相对 worktree 根的路径（根目录为 `.`），一律用 `/` 分隔 */
export type WorktreeFile =
  | { kind: 'directory'; path: string; entries: WorktreeDirectoryEntry[]; truncated?: true }
  | {
    kind: 'text';
    path: string;
    size: number;
    content: string;
    truncated?: true;
    etag?: string;
    mtimeMs?: number;
    writable?: boolean;
    readOnlyReason?: WorktreeFileReadOnlyReason;
  }
  | { kind: 'image'; path: string; size: number; mediaType: string }
  | { kind: 'binary'; path: string; size: number; writable?: false; readOnlyReason?: WorktreeFileReadOnlyReason };

export interface WriteWorktreeFileInput {
  path: string;
  content: string;
  expectedEtag: string;
}

export type WriteWorktreeFileResult =
  | { ok: true; path: string; etag: string; size: number; mtimeMs: number }
  | {
    ok: false;
    conflict: true;
    path: string;
    currentEtag: string;
    currentContent: string;
    currentSize: number;
    currentMtimeMs: number;
  };

export type WorktreeTreeGitStatus = 'M' | 'A' | 'D' | 'R' | '?';

export interface WorktreeTreeEntry {
  path: string;
  name: string;
  type: 'file' | 'directory';
  size?: number;
  gitStatus?: WorktreeTreeGitStatus;
}

export interface WorktreeTreeResponse {
  root: string;
  entries: WorktreeTreeEntry[];
  totalFiles: number;
  changedCount: number;
  truncated?: true;
  fromArchive?: true;
}

export interface ReadWorktreeTreeOptions {
  query?: string;
  onlyChanged?: boolean;
  maxEntries?: number;
  isGitRepo?: boolean;
  base?: string;
}

/** 计算文本文件的轻量乐观锁 ETag：结合字节大小、截断毫秒 mtime 与内容 SHA-256 前 16 位 */
export function computeFileEtag(size: number, mtimeMs: number, bytes: Buffer): string {
  const hash = createHash('sha256').update(bytes).digest('hex').slice(0, 16);
  return `${size}-${Math.trunc(mtimeMs)}-${hash}`;
}

/** 判断相对路径是否命中 `.git` 内部元数据（含大小写不敏感变体与子模块 `.git`） */
export function isGitInternalPath(relPath: string): boolean {
  return relPath.split('/').some(segment => segment.toLowerCase() === '.git');
}

function inside(root: string, candidate: string): boolean {
  return candidate === root || candidate.startsWith(root.endsWith(sep) ? root : `${root}${sep}`);
}

/** 把请求的路径解析成 worktree 里的真实路径；越界、不存在都抛 `WorktreeFileError` */
export function resolveWorktreePath(worktree: string, requested: string): { real: string; path: string } {
  if (requested.includes('\0')) throw new WorktreeFileError(400, '路径无效');
  const root = resolve(worktree);
  let realRoot: string;
  try { realRoot = realpathSync(root); } catch { throw new WorktreeFileError(404, '会话 worktree 尚未创建或已移除'); }
  const trimmed = requested.trim() || '.';
  const lexical = isAbsolute(trimmed) ? resolve(trimmed) : resolve(root, trimmed);
  // macOS 的 /var 是 /private/var 的链接：Agent 报出的绝对路径可能是任一种写法
  if (!inside(root, lexical) && !inside(realRoot, lexical)) throw new WorktreeFileError(400, '只能查看这次会话 worktree 里的文件');
  let real: string;
  try { real = realpathSync(lexical); } catch { throw new WorktreeFileError(404, `找不到文件：${trimmed}`); }
  if (!inside(realRoot, real)) throw new WorktreeFileError(400, '这个路径经符号链接指到了 worktree 之外，不能查看');
  const path = relative(realRoot, real).split(sep).join('/') || '.';
  return { real, path };
}

function readPrefix(file: string, length: number): Buffer {
  const fd = openSync(file, 'r');
  try {
    const buffer = Buffer.alloc(length);
    const read = readSync(fd, buffer, 0, length, 0);
    return buffer.subarray(0, read);
  } finally { closeSync(fd); }
}

/** SVG 没有固定文件头：扩展名是 .svg 且开头（跳过 BOM、XML 声明与注释）是 svg 标记才认 */
function isSvg(path: string, head: Buffer): boolean {
  if (!/\.svg$/i.test(path)) return false;
  const text = head.subarray(0, 1024).toString('utf8').replace(/^﻿/, '').trimStart();
  return /^(<\?xml[^>]*>\s*)?(<!--[\s\S]*?-->\s*)*(<!DOCTYPE svg[^>]*>\s*)?<svg[\s>]/i.test(text);
}

function imageType(path: string, head: Buffer): string | undefined {
  return sniffImageType(head) ?? (isSvg(path, head) ? 'image/svg+xml' : undefined);
}

/** 读取 worktree 里的一个文件或目录 */
export function readWorktreeFile(worktree: string, requested: string, options?: { scanLimit?: number }): WorktreeFile {
  const { real, path } = resolveWorktreePath(worktree, requested);
  const stat = statSync(real);
  if (stat.isDirectory()) {
    const scanLimit = Math.max(1, options?.scanLimit ?? MAX_DIRECTORY_SCAN_ENTRIES);
    const scannedDirents: Dirent[] = [];
    let scanTruncated = false;
    const dir = opendirSync(real);
    try {
      while (true) {
        const entry = dir.readSync();
        if (!entry) break;
        if (scannedDirents.length >= scanLimit) {
          scanTruncated = true;
          break;
        }
        scannedDirents.push(entry);
      }
    } finally {
      dir.closeSync();
    }
    const entries = scannedDirents.map((entry): WorktreeDirectoryEntry => {
      // 符号链接按指向的类型显示；指向坏掉或越界的，读取时再拒绝
      let type: WorktreeDirectoryEntry['type'] = entry.isDirectory() ? 'directory' : entry.isFile() ? 'file' : 'other';
      let size: number | undefined;
      if (entry.isSymbolicLink() || entry.isFile()) {
        try { const target = statSync(join(real, entry.name)); type = target.isDirectory() ? 'directory' : target.isFile() ? 'file' : 'other'; if (target.isFile()) size = target.size; }
        catch { type = 'other'; }
      }
      return { name: entry.name, type, ...(size === undefined ? {} : { size }) };
    }).sort((a, b) => (a.type === 'directory' ? 0 : 1) - (b.type === 'directory' ? 0 : 1) || a.name.localeCompare(b.name));
    const truncated = scanTruncated || entries.length > MAX_DIRECTORY_ENTRIES;
    return { kind: 'directory', path, entries: entries.slice(0, MAX_DIRECTORY_ENTRIES), ...(truncated ? { truncated: true as const } : {}) };
  }
  if (!stat.isFile()) throw new WorktreeFileError(415, '这不是普通文件，不能预览');
  const head = readPrefix(real, Math.min(stat.size, Math.max(BINARY_SNIFF_BYTES, 1024)));
  const mediaType = imageType(path, head);
  if (mediaType) return { kind: 'image', path, size: stat.size, mediaType };
  if (head.subarray(0, BINARY_SNIFF_BYTES).includes(0)) {
    return { kind: 'binary', path, size: stat.size, writable: false, readOnlyReason: 'binary' };
  }
  const truncated = stat.size > MAX_TEXT_BYTES;
  const bytes = truncated ? readPrefix(real, MAX_TEXT_BYTES) : readFileSync(real);
  // 截断处可能切在多字节字符中间；TextDecoder 非 fatal，会补一个替换字符，不影响阅读
  const content = new TextDecoder('utf-8').decode(bytes);
  const mtimeMs = Math.trunc(stat.mtimeMs);
  const etag = computeFileEtag(stat.size, stat.mtimeMs, bytes);
  const readOnlyReason: WorktreeFileReadOnlyReason | undefined = truncated
    ? 'truncated'
    : isGitInternalPath(path)
      ? 'git_internal'
      : undefined;
  return {
    kind: 'text',
    path,
    size: stat.size,
    content,
    etag,
    mtimeMs,
    writable: !readOnlyReason,
    ...(readOnlyReason ? { readOnlyReason } : {}),
    ...(truncated ? { truncated: true as const } : {}),
  };
}

/**
 * 乐观锁安全写回 worktree 中的已有文本文件：
 * 1. 复用 resolveWorktreePath 拒绝越界路径与符号链接逃逸，并禁止修改 `.git` 内部元数据；
 * 2. 拒绝超过 1 MB、含 NUL、二进制或图片文件；
 * 3. 核对磁盘当前 etag 与 expectedEtag，不一致时返回 conflict 及最新内容，绝不静默覆盖；
 * 4. 同目录 O_EXCL 临时文件 + 保留原文件权限 + rename 原子替换。
 */
export function writeWorktreeFile(worktree: string, input: WriteWorktreeFileInput): WriteWorktreeFileResult {
  const requested = input.path?.trim() ?? '';
  if (!requested) throw new WorktreeFileError(400, '缺少文件路径');
  if (!input.expectedEtag || typeof input.expectedEtag !== 'string') throw new WorktreeFileError(400, '缺少 expectedEtag');
  if (typeof input.content !== 'string') throw new WorktreeFileError(400, '文件内容必须是文本');

  const nextBytes = Buffer.from(input.content, 'utf8');
  if (nextBytes.length > MAX_TEXT_BYTES) {
    throw new WorktreeFileError(413, '文件内容超过 1 MB 上限，无法在线保存');
  }
  if (nextBytes.includes(0)) {
    throw new WorktreeFileError(415, '不支持保存含二进制空字节的内容');
  }

  const { real, path } = resolveWorktreePath(worktree, requested);
  // 同时核对原始路径段与 canonical 路径，禁止通过任何别名或符号链接修改 `.git` 内部元数据
  if (isGitInternalPath(path) || requested.replace(/\\/g, '/').split('/').some(seg => seg.toLowerCase() === '.git')) {
    throw new WorktreeFileError(403, '禁止修改 .git 内部元数据');
  }

  const stat = lstatSync(real);
  if (!stat.isFile()) throw new WorktreeFileError(415, '只能保存普通文本文件');
  if (stat.size > MAX_TEXT_BYTES) {
    throw new WorktreeFileError(413, '文件超过 1 MB，仅支持只读预览');
  }
  const currentBytes = readFileSync(real);
  if (imageType(path, currentBytes) || currentBytes.subarray(0, BINARY_SNIFF_BYTES).includes(0)) {
    throw new WorktreeFileError(415, '二进制或图片文件不支持在线编辑保存');
  }

  const currentEtag = computeFileEtag(stat.size, stat.mtimeMs, currentBytes);
  const currentMtimeMs = Math.trunc(stat.mtimeMs);
  if (currentEtag !== input.expectedEtag) {
    return {
      ok: false,
      conflict: true,
      path,
      currentEtag,
      currentContent: new TextDecoder('utf-8').decode(currentBytes),
      currentSize: stat.size,
      currentMtimeMs,
    };
  }

  const mode = stat.mode & 0o777;
  const tmpPath = join(dirname(real), `.agent-os-edit.${process.pid}.${randomBytes(6).toString('hex')}.tmp`);
  try {
    writeFileSync(tmpPath, nextBytes, { mode, flag: 'wx' });
    try { chmodSync(tmpPath, mode); } catch { /* best-effort mode restore on non-POSIX filesystems */ }
    renameSync(tmpPath, real);
  } catch (error) {
    try { unlinkSync(tmpPath); } catch { /* ignore cleanup failure */ }
    throw error;
  }

  const nextStat = statSync(real);
  const nextMtimeMs = Math.trunc(nextStat.mtimeMs);
  const nextEtag = computeFileEtag(nextStat.size, nextStat.mtimeMs, nextBytes);
  return {
    ok: true,
    path,
    etag: nextEtag,
    size: nextStat.size,
    mtimeMs: nextMtimeMs,
  };
}

/** 读取 worktree 里一张图片的原始字节；不是图片或过大时拒绝 */
export function readWorktreeImage(worktree: string, requested: string): { path: string; mediaType: string; bytes: Buffer } {
  const { real, path } = resolveWorktreePath(worktree, requested);
  const stat = statSync(real);
  if (!stat.isFile()) throw new WorktreeFileError(415, '这不是图片文件');
  if (stat.size > MAX_IMAGE_BYTES) throw new WorktreeFileError(413, '图片超过 20 MB，不能预览');
  const bytes = readFileSync(real);
  const mediaType = imageType(path, bytes);
  if (!mediaType) throw new WorktreeFileError(415, '这不是可预览的图片（PNG / JPEG / GIF / WebP / SVG）');
  return { path, mediaType, bytes };
}

interface GitTreeEntry {
  mode: string;
  type: 'blob' | 'tree' | 'commit';
  sha: string;
  size?: number;
  name: string;
}

function parseGitLsTree(output: string): GitTreeEntry[] {
  const entries: GitTreeEntry[] = [];
  for (const record of output.split('\0')) {
    if (!record) continue;
    const match = /^(\d+)\s+(blob|tree|commit)\s+([0-9a-f]{40,64})\s+(-|\d+)\t([\s\S]+)$/.exec(record);
    if (!match) continue;
    entries.push({
      mode: match[1],
      type: match[2] as GitTreeEntry['type'],
      sha: match[3],
      ...(match[4] !== '-' ? { size: Number(match[4]) } : {}),
      name: match[5],
    });
  }
  return entries;
}

function normalizeGitTreePath(worktree: string, requested: string): string {
  if (requested.includes('\0')) throw new WorktreeFileError(400, '路径无效');
  const root = resolve(worktree);
  const altRoot = root.startsWith('/private/') ? root.slice('/private'.length) : `/private${root}`;
  const trimmed = requested.trim() || '.';
  if (isAbsolute(trimmed)) {
    const lexical = resolve(trimmed);
    const matchedRoot = inside(root, lexical) ? root : inside(altRoot, lexical) ? altRoot : undefined;
    if (!matchedRoot) throw new WorktreeFileError(400, '只能查看这次会话 worktree 里的文件');
    const rel = relative(matchedRoot, lexical).split(sep).join('/');
    return rel || '.';
  }
  const lexical = resolve(root, trimmed);
  if (!inside(root, lexical)) throw new WorktreeFileError(400, '只能查看这次会话 worktree 里的文件');
  const rel = relative(root, lexical).split(sep).join('/');
  return rel || '.';
}

const GIT_OBJECT_ID_PATTERN = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i;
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

function cleanGitEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of GIT_ENV_STRIP_KEYS) delete env[key];
  env.GIT_OPTIONAL_LOCKS = '0';
  return env;
}

function assertGitObjectId(sha: string): string {
  const trimmed = sha.trim();
  if (!GIT_OBJECT_ID_PATTERN.test(trimmed)) {
    throw new WorktreeFileError(404, '快照对象无效，无法读取文件');
  }
  return trimmed;
}

function listGitTree(repoDir: string, treeSha: string, path: string): WorktreeFile {
  const safeTree = assertGitObjectId(treeSha);
  let out: string;
  try {
    out = execFileSync('git', ['-C', repoDir, '--literal-pathspecs', 'ls-tree', '--full-tree', '-z', '-l', safeTree], {
      encoding: 'utf8',
      env: cleanGitEnv(),
      stdio: ['ignore', 'pipe', 'pipe'],
      maxBuffer: 16 * 1024 * 1024,
    });
  } catch {
    throw new WorktreeFileError(404, '无法读取已卸载工作区的快照目录');
  }
  const entries = parseGitLsTree(out).map((entry): WorktreeDirectoryEntry => {
    const type: WorktreeDirectoryEntry['type'] = entry.type === 'tree'
      ? 'directory'
      : (entry.type === 'blob' && entry.mode !== '120000' ? 'file' : 'other');
    return {
      name: entry.name,
      type,
      ...(type === 'file' && entry.size !== undefined ? { size: entry.size } : {}),
    };
  }).sort((a, b) => (a.type === 'directory' ? 0 : 1) - (b.type === 'directory' ? 0 : 1) || a.name.localeCompare(b.name));
  return {
    kind: 'directory',
    path,
    entries: entries.slice(0, MAX_DIRECTORY_ENTRIES),
    ...(entries.length > MAX_DIRECTORY_ENTRIES ? { truncated: true as const } : {}),
  };
}

function lookupGitTreeEntry(repoDir: string, treeSha: string, relPath: string, rawRequested: string): GitTreeEntry {
  const safeTree = assertGitObjectId(treeSha);
  let out: string;
  try {
    out = execFileSync('git', ['-C', repoDir, '--literal-pathspecs', 'ls-tree', '--full-tree', '-z', '-l', safeTree, '--', relPath], {
      encoding: 'utf8',
      env: cleanGitEnv(),
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch {
    throw new WorktreeFileError(404, `找不到文件：${rawRequested.trim() || '.'}`);
  }
  const entry = parseGitLsTree(out)[0];
  if (!entry) throw new WorktreeFileError(404, `找不到文件：${rawRequested.trim() || '.'}`);
  return entry;
}

function readGitBlobPrefix(repoDir: string, blobSha: string, maxBytes: number): Buffer {
  const safeBlob = assertGitObjectId(blobSha);
  const res = spawnSync('git', ['-C', repoDir, 'cat-file', 'blob', safeBlob], {
    env: cleanGitEnv(),
    stdio: ['ignore', 'pipe', 'pipe'],
    maxBuffer: maxBytes,
  });
  const errCode = (res.error as NodeJS.ErrnoException | undefined)?.code;
  if (res.error && errCode !== 'ENOBUFS') {
    throw new WorktreeFileError(404, '无法读取已卸载工作区的快照文件');
  }
  if (!res.error && res.status !== 0) {
    throw new WorktreeFileError(404, '无法读取已卸载工作区的快照文件');
  }
  const buf = Buffer.isBuffer(res.stdout) ? res.stdout : Buffer.from(res.stdout ?? '');
  return buf.length > maxBytes ? buf.subarray(0, maxBytes) : buf;
}

/** 工作区已卸载时，直接从主仓库 Git 对象库的快照树只读预览文件或目录（WT-02） */
export function readGitTreeFile(repoDir: string, treeSha: string, worktree: string, requested: string): WorktreeFile {
  const safeTree = assertGitObjectId(treeSha);
  const relPath = normalizeGitTreePath(worktree, requested);
  if (relPath === '.') return listGitTree(repoDir, safeTree, '.');
  const entry = lookupGitTreeEntry(repoDir, safeTree, relPath, requested);
  if (entry.type === 'tree') return listGitTree(repoDir, entry.sha, relPath);
  if (entry.type !== 'blob' || entry.mode === '120000') throw new WorktreeFileError(415, '这不是普通文件，不能预览');
  const size = entry.size ?? 0;
  // 最多只读取前 MAX_TEXT_BYTES（1 MB），避免大文件整块读入内存，也避免把 >20 MB 文本误判为二进制
  const bytes = readGitBlobPrefix(repoDir, entry.sha, MAX_TEXT_BYTES);
  const actualSize = size > 0 ? size : bytes.length;
  const head = bytes.subarray(0, Math.min(bytes.length, Math.max(BINARY_SNIFF_BYTES, 1024)));
  const mediaType = imageType(relPath, head);
  if (mediaType) return { kind: 'image', path: relPath, size: actualSize, mediaType };
  if (head.subarray(0, BINARY_SNIFF_BYTES).includes(0)) {
    return { kind: 'binary', path: relPath, size: actualSize, writable: false, readOnlyReason: 'binary' };
  }
  const truncated = actualSize > MAX_TEXT_BYTES;
  const content = new TextDecoder('utf-8').decode(bytes);
  return {
    kind: 'text',
    path: relPath,
    size: actualSize,
    content,
    etag: `git-${entry.sha.slice(0, 16)}`,
    writable: false,
    readOnlyReason: 'unloaded',
    ...(truncated ? { truncated: true as const } : {}),
  };
}

/** 工作区已卸载时，直接从主仓库 Git 对象库的快照树只读返回图片原始字节（WT-02） */
export function readGitTreeImage(repoDir: string, treeSha: string, worktree: string, requested: string): { path: string; mediaType: string; bytes: Buffer } {
  const safeTree = assertGitObjectId(treeSha);
  const relPath = normalizeGitTreePath(worktree, requested);
  if (relPath === '.') throw new WorktreeFileError(415, '这不是图片文件');
  const entry = lookupGitTreeEntry(repoDir, safeTree, relPath, requested);
  if (entry.type !== 'blob' || entry.mode === '120000') throw new WorktreeFileError(415, '这不是图片文件');
  if ((entry.size ?? 0) > MAX_IMAGE_BYTES) throw new WorktreeFileError(413, '图片超过 20 MB，不能预览');
  let bytes: Buffer;
  try {
    bytes = execFileSync('git', ['-C', repoDir, 'cat-file', 'blob', assertGitObjectId(entry.sha)], {
      env: cleanGitEnv(),
      stdio: ['ignore', 'pipe', 'pipe'],
      maxBuffer: MAX_IMAGE_BYTES + 65536,
    });
  } catch {
    throw new WorktreeFileError(404, '无法读取已卸载工作区的快照图片');
  }
  const mediaType = imageType(relPath, bytes);
  if (!mediaType) throw new WorktreeFileError(415, '这不是可预览的图片（PNG / JPEG / GIF / WebP / SVG）');
  return { path: relPath, mediaType, bytes };
}

function normalizeGitDiffStatus(code: string): WorktreeTreeGitStatus {
  const ch = code.charAt(0).toUpperCase();
  if (ch === 'A') return 'A';
  if (ch === 'D') return 'D';
  if (ch === 'R' || ch === 'C') return 'R';
  if (ch === '?') return '?';
  return 'M';
}

function parseGitNameStatusZ(output: string): Map<string, WorktreeTreeGitStatus> {
  const result = new Map<string, WorktreeTreeGitStatus>();
  const tokens = output.split('\0');
  let i = 0;
  while (i < tokens.length) {
    const status = tokens[i++];
    if (!status) continue;
    const kind = status.charAt(0).toUpperCase();
    if (kind === 'R' || kind === 'C') {
      const _oldPath = tokens[i++];
      const newPath = tokens[i++];
      if (newPath && !isGitInternalPath(newPath)) result.set(newPath, 'R');
    } else {
      const filePath = tokens[i++];
      if (filePath && !isGitInternalPath(filePath)) result.set(filePath, normalizeGitDiffStatus(status));
    }
  }
  return result;
}

function parseGitPorcelainZ(output: string): Map<string, WorktreeTreeGitStatus> {
  const result = new Map<string, WorktreeTreeGitStatus>();
  const tokens = output.split('\0');
  let i = 0;
  while (i < tokens.length) {
    const token = tokens[i++];
    if (!token || token.length < 4) continue;
    const xy = token.slice(0, 2);
    const filePath = token.slice(3);
    if (xy.includes('R') || xy.includes('C')) i++; // skip original path
    if (!filePath || isGitInternalPath(filePath)) continue;
    let status: WorktreeTreeGitStatus = 'M';
    if (xy === '??') status = '?';
    else if (xy.includes('R') || xy.includes('C')) status = 'R';
    else if (xy.includes('D')) status = 'D';
    else if (xy.includes('A')) status = 'A';
    result.set(filePath, status);
  }
  return result;
}

function collectMountedGitStatus(worktree: string, base?: string): Map<string, WorktreeTreeGitStatus> {
  const env = cleanGitEnv();
  const safeBase = base && GIT_OBJECT_ID_PATTERN.test(base.trim()) ? base.trim() : undefined;
  if (safeBase) {
    try {
      const diffOut = execFileSync('git', ['-C', worktree, 'diff', '--name-status', '-z', safeBase, '--'], {
        encoding: 'utf8',
        env,
        stdio: ['ignore', 'pipe', 'pipe'],
        maxBuffer: 16 * 1024 * 1024,
      });
      const map = parseGitNameStatusZ(diffOut);
      try {
        const untracked = execFileSync('git', ['-C', worktree, 'ls-files', '--others', '--exclude-standard', '-z'], {
          encoding: 'utf8',
          env,
          stdio: ['ignore', 'pipe', 'pipe'],
          maxBuffer: 16 * 1024 * 1024,
        });
        for (const rel of untracked.split('\0')) {
          if (rel && !isGitInternalPath(rel) && !map.has(rel)) map.set(rel, '?');
        }
      } catch { /* ignore untracked listing failure */ }
      return map;
    } catch { /* fall through to porcelain status if base commit is absent */ }
  }
  try {
    const statusOut = execFileSync('git', ['-C', worktree, 'status', '--porcelain=v1', '-z', '--untracked-files=all'], {
      encoding: 'utf8',
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
      maxBuffer: 16 * 1024 * 1024,
    });
    return parseGitPorcelainZ(statusOut);
  } catch {
    return new Map();
  }
}

function collectSnapshotGitStatus(repoDir: string, treeSha: string, base?: string): Map<string, WorktreeTreeGitStatus> {
  const safeBase = base && GIT_OBJECT_ID_PATTERN.test(base.trim()) ? base.trim() : undefined;
  if (!safeBase) return new Map();
  try {
    const diffOut = execFileSync('git', ['-C', repoDir, 'diff', '--name-status', '-z', safeBase, assertGitObjectId(treeSha), '--'], {
      encoding: 'utf8',
      env: cleanGitEnv(),
      stdio: ['ignore', 'pipe', 'pipe'],
      maxBuffer: 16 * 1024 * 1024,
    });
    return parseGitNameStatusZ(diffOut);
  } catch {
    return new Map();
  }
}

function pathHasIgnoredSegment(relPath: string): boolean {
  const parts = relPath.split('/');
  for (let i = 0; i < parts.length - 1; i++) {
    if (DEFAULT_TREE_IGNORE_DIRS.has(parts[i])) return true;
  }
  const leaf = parts[parts.length - 1];
  return DEFAULT_TREE_IGNORE_DIRS.has(leaf) || IGNORED_TREE_FILES.has(leaf);
}

function baseName(relPath: string): string {
  const idx = relPath.lastIndexOf('/');
  return idx >= 0 ? relPath.slice(idx + 1) : relPath;
}

function parentPath(relPath: string): string {
  const idx = relPath.lastIndexOf('/');
  return idx >= 0 ? relPath.slice(0, idx) : '';
}

function ensureAncestors(map: Map<string, WorktreeTreeEntry>, relPath: string): void {
  let cursor = parentPath(relPath);
  while (cursor) {
    if (!map.has(cursor)) {
      map.set(cursor, { path: cursor, name: baseName(cursor), type: 'directory' });
    }
    cursor = parentPath(cursor);
  }
}

/** 按目录树视觉顺序输出：每层目录在前、文件在后，同类型按名称排序，先序遍历 */
function sortTreeEntries(entries: Iterable<WorktreeTreeEntry>): WorktreeTreeEntry[] {
  const children = new Map<string, WorktreeTreeEntry[]>();
  for (const entry of entries) {
    const parent = parentPath(entry.path);
    const list = children.get(parent);
    if (list) list.push(entry);
    else children.set(parent, [entry]);
  }
  for (const list of children.values()) {
    list.sort((a, b) => (a.type === 'directory' ? 0 : 1) - (b.type === 'directory' ? 0 : 1) || a.name.localeCompare(b.name));
  }
  const ordered: WorktreeTreeEntry[] = [];
  const visit = (parent: string) => {
    const list = children.get(parent);
    if (!list) return;
    for (const entry of list) {
      ordered.push(entry);
      if (entry.type === 'directory') visit(entry.path);
    }
  };
  visit('');
  return ordered;
}

function finalizeTreeResponse(
  rawEntries: Map<string, WorktreeTreeEntry>,
  options: { query?: string; onlyChanged?: boolean; maxEntries: number; changedCount: number; scanTruncated: boolean; fromArchive?: true },
): WorktreeTreeResponse {
  const q = options.query?.trim().toLowerCase() ?? '';
  let selected: Map<string, WorktreeTreeEntry>;
  if (!q) {
    selected = rawEntries;
  } else {
    selected = new Map<string, WorktreeTreeEntry>();
    for (const entry of rawEntries.values()) {
      if (options.onlyChanged && entry.type === 'directory') continue;
      if (entry.path.toLowerCase().includes(q)) {
        selected.set(entry.path, entry);
        ensureAncestors(selected, entry.path);
      }
    }
  }
  const ordered = sortTreeEntries(selected.values());
  const truncated = options.scanTruncated || ordered.length > options.maxEntries;
  const entries = truncated ? ordered.slice(0, options.maxEntries) : ordered;
  const totalFiles = entries.reduce((sum, entry) => sum + (entry.type === 'file' ? 1 : 0), 0);
  return {
    root: '.',
    entries,
    totalFiles,
    changedCount: options.changedCount,
    ...(truncated ? { truncated: true as const } : {}),
    ...(options.fromArchive ? { fromArchive: true as const } : {}),
  };
}

/** 递归读取已挂载 worktree 的可筛选文件树，叠加 Git 变更状态（M / A / D / R / ?） */
export function readWorktreeTree(worktree: string, options: ReadWorktreeTreeOptions = {}): WorktreeTreeResponse {
  let realRoot: string;
  try { realRoot = realpathSync(resolve(worktree)); } catch { throw new WorktreeFileError(404, '会话 worktree 尚未创建或已移除'); }
  const maxEntries = Math.max(1, Math.min(options.maxEntries ?? MAX_TREE_ENTRIES, 10_000));
  const gitStatusMap = options.isGitRepo === false ? new Map<string, WorktreeTreeGitStatus>() : collectMountedGitStatus(realRoot, options.base);
  const changedCount = gitStatusMap.size;
  const entries = new Map<string, WorktreeTreeEntry>();
  let scanTruncated = false;

  if (options.onlyChanged) {
    for (const [relPath, gitStatus] of gitStatusMap.entries()) {
      if (isGitInternalPath(relPath)) continue;
      let size: number | undefined;
      if (gitStatus !== 'D') {
        try {
          const full = join(realRoot, ...relPath.split('/'));
          const real = realpathSync(full);
          if (inside(realRoot, real)) {
            const st = statSync(real);
            if (st.isFile()) size = st.size;
          }
        } catch { /* ignore disappearing file */ }
      }
      entries.set(relPath, { path: relPath, name: baseName(relPath), type: 'file', ...(size !== undefined ? { size } : {}), gitStatus });
      ensureAncestors(entries, relPath);
    }
    return finalizeTreeResponse(entries, { query: options.query, onlyChanged: true, maxEntries, changedCount, scanTruncated: false });
  }

  const scanCap = options.query?.trim() ? Math.max(maxEntries * 10, MAX_TREE_SCAN_ITEMS) : maxEntries + 1;
  let scanned = 0;

  const walk = (absDir: string, relPrefix: string) => {
    if (scanned >= scanCap) { scanTruncated = true; return; }
    const dirents: Dirent[] = [];
    const perDirBudget = Math.max(1, scanCap - scanned);
    let dirHandle: ReturnType<typeof opendirSync>;
    try { dirHandle = opendirSync(absDir); } catch { return; }
    try {
      while (true) {
        const entry = dirHandle.readSync();
        if (!entry) break;
        const name = entry.name;
        if (IGNORED_TREE_FILES.has(name)) continue;
        if (entry.isDirectory() && DEFAULT_TREE_IGNORE_DIRS.has(name)) continue;
        if (dirents.length >= perDirBudget) {
          scanTruncated = true;
          break;
        }
        dirents.push(entry);
      }
    } finally {
      dirHandle.closeSync();
    }
    dirents.sort((a, b) => {
      const aDir = a.isDirectory() ? 0 : 1;
      const bDir = b.isDirectory() ? 0 : 1;
      return aDir - bDir || a.name.localeCompare(b.name);
    });
    for (const dirent of dirents) {
      if (scanned >= scanCap) { scanTruncated = true; return; }
      const name = dirent.name;
      if (IGNORED_TREE_FILES.has(name)) continue;
      const rel = relPrefix ? `${relPrefix}/${name}` : name;
      if (dirent.isDirectory()) {
        if (DEFAULT_TREE_IGNORE_DIRS.has(name) || isGitInternalPath(rel)) continue;
        entries.set(rel, { path: rel, name, type: 'directory' });
        scanned++;
        walk(join(absDir, name), rel);
      } else if (dirent.isFile()) {
        if (isGitInternalPath(rel)) continue;
        let size: number | undefined;
        try { size = statSync(join(absDir, name)).size; } catch { /* ignore */ }
        const gitStatus = gitStatusMap.get(rel);
        entries.set(rel, { path: rel, name, type: 'file', ...(size !== undefined ? { size } : {}), ...(gitStatus ? { gitStatus } : {}) });
        scanned++;
      } else if (dirent.isSymbolicLink()) {
        // 符号链接目录不递归（防环与越界）；符号链接文件核对真实路径仍在 worktree 内后才列出
        try {
          const realTarget = realpathSync(join(absDir, name));
          if (!inside(realRoot, realTarget)) continue;
          const st = statSync(realTarget);
          if (!st.isFile() || isGitInternalPath(rel)) continue;
          const gitStatus = gitStatusMap.get(rel);
          entries.set(rel, { path: rel, name, type: 'file', size: st.size, ...(gitStatus ? { gitStatus } : {}) });
          scanned++;
        } catch { /* broken or escaping symlink */ }
      }
    }
  };
  walk(realRoot, '');

  // 把相对基线已删除（磁盘上已不存在）的文件合入树中，方便点击查看删除 diff
  for (const [relPath, gitStatus] of gitStatusMap.entries()) {
    if (gitStatus !== 'D' || isGitInternalPath(relPath) || pathHasIgnoredSegment(relPath)) continue;
    if (!entries.has(relPath)) {
      entries.set(relPath, { path: relPath, name: baseName(relPath), type: 'file', gitStatus: 'D' });
      ensureAncestors(entries, relPath);
    }
  }

  return finalizeTreeResponse(entries, { query: options.query, onlyChanged: false, maxEntries, changedCount, scanTruncated });
}

/** 工作区已卸载时，从主仓库 Git 快照树递归列出可筛选文件树并叠加相对基线的变更状态 */
export function readGitTreeRecursive(repoDir: string, treeSha: string, options: ReadWorktreeTreeOptions = {}): WorktreeTreeResponse {
  const safeTree = assertGitObjectId(treeSha);
  const maxEntries = Math.max(1, Math.min(options.maxEntries ?? MAX_TREE_ENTRIES, 10_000));
  const gitStatusMap = collectSnapshotGitStatus(repoDir, safeTree, options.base);
  const changedCount = gitStatusMap.size;
  const entries = new Map<string, WorktreeTreeEntry>();

  let out: string;
  try {
    out = execFileSync('git', ['-C', repoDir, '--literal-pathspecs', 'ls-tree', '-r', '-z', '-l', safeTree], {
      encoding: 'utf8',
      env: cleanGitEnv(),
      stdio: ['ignore', 'pipe', 'pipe'],
      maxBuffer: 32 * 1024 * 1024,
    });
  } catch {
    throw new WorktreeFileError(404, '无法读取已卸载工作区的快照目录树');
  }

  const blobSizes = new Map<string, number>();
  for (const item of parseGitLsTree(out)) {
    if (item.type !== 'blob' || item.mode === '120000') continue;
    if (item.size !== undefined) blobSizes.set(item.name, item.size);
    if (options.onlyChanged) continue;
    if (isGitInternalPath(item.name) || pathHasIgnoredSegment(item.name)) continue;
    const gitStatus = gitStatusMap.get(item.name);
    entries.set(item.name, {
      path: item.name,
      name: baseName(item.name),
      type: 'file',
      ...(item.size !== undefined ? { size: item.size } : {}),
      ...(gitStatus ? { gitStatus } : {}),
    });
    ensureAncestors(entries, item.name);
  }

  if (options.onlyChanged) {
    for (const [relPath, gitStatus] of gitStatusMap.entries()) {
      if (isGitInternalPath(relPath)) continue;
      const size = gitStatus === 'D' ? undefined : blobSizes.get(relPath);
      entries.set(relPath, {
        path: relPath,
        name: baseName(relPath),
        type: 'file',
        ...(size !== undefined ? { size } : {}),
        gitStatus,
      });
      ensureAncestors(entries, relPath);
    }
  } else {
    for (const [relPath, gitStatus] of gitStatusMap.entries()) {
      if (gitStatus !== 'D' || isGitInternalPath(relPath) || pathHasIgnoredSegment(relPath)) continue;
      if (!entries.has(relPath)) {
        entries.set(relPath, { path: relPath, name: baseName(relPath), type: 'file', gitStatus: 'D' });
        ensureAncestors(entries, relPath);
      }
    }
  }

  return finalizeTreeResponse(entries, {
    query: options.query,
    onlyChanged: Boolean(options.onlyChanged),
    maxEntries,
    changedCount,
    scanTruncated: false,
    fromArchive: true,
  });
}
