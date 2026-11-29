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
import { execFileSync, spawnSync } from 'node:child_process';
import { closeSync, openSync, readdirSync, readFileSync, readSync, realpathSync, statSync } from 'node:fs';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { sniffImageType } from './attachments.js';

/** 文本预览的上限：再大的文件只给开头，偃师里提示「仅显示前 1 MB」 */
export const MAX_TEXT_BYTES = 1024 * 1024;
/** 图片原始字节的上限 */
export const MAX_IMAGE_BYTES = 20 * 1024 * 1024;
/** 目录最多列出的条目数 */
export const MAX_DIRECTORY_ENTRIES = 1000;
/** 判断二进制时检查的开头字节数 */
const BINARY_SNIFF_BYTES = 8000;

export class WorktreeFileError extends Error {
  constructor(readonly status: 400 | 404 | 413 | 415, message: string) { super(message); }
}

export interface WorktreeDirectoryEntry { name: string; type: 'file' | 'directory' | 'other'; size?: number }

/** 一次读取的结果；`path` 是相对 worktree 根的路径（根目录为 `.`），一律用 `/` 分隔 */
export type WorktreeFile =
  | { kind: 'directory'; path: string; entries: WorktreeDirectoryEntry[]; truncated?: true }
  | { kind: 'text'; path: string; size: number; content: string; truncated?: true }
  | { kind: 'image'; path: string; size: number; mediaType: string }
  | { kind: 'binary'; path: string; size: number };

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
export function readWorktreeFile(worktree: string, requested: string): WorktreeFile {
  const { real, path } = resolveWorktreePath(worktree, requested);
  const stat = statSync(real);
  if (stat.isDirectory()) {
    const all = readdirSync(real, { withFileTypes: true });
    const entries = all.map((entry): WorktreeDirectoryEntry => {
      // 符号链接按指向的类型显示；指向坏掉或越界的，读取时再拒绝
      let type: WorktreeDirectoryEntry['type'] = entry.isDirectory() ? 'directory' : entry.isFile() ? 'file' : 'other';
      let size: number | undefined;
      if (entry.isSymbolicLink() || entry.isFile()) {
        try { const target = statSync(join(real, entry.name)); type = target.isDirectory() ? 'directory' : target.isFile() ? 'file' : 'other'; if (target.isFile()) size = target.size; }
        catch { type = 'other'; }
      }
      return { name: entry.name, type, ...(size === undefined ? {} : { size }) };
    }).sort((a, b) => (a.type === 'directory' ? 0 : 1) - (b.type === 'directory' ? 0 : 1) || a.name.localeCompare(b.name));
    return { kind: 'directory', path, entries: entries.slice(0, MAX_DIRECTORY_ENTRIES), ...(entries.length > MAX_DIRECTORY_ENTRIES ? { truncated: true as const } : {}) };
  }
  if (!stat.isFile()) throw new WorktreeFileError(415, '这不是普通文件，不能预览');
  const head = readPrefix(real, Math.min(stat.size, Math.max(BINARY_SNIFF_BYTES, 1024)));
  const mediaType = imageType(path, head);
  if (mediaType) return { kind: 'image', path, size: stat.size, mediaType };
  if (head.subarray(0, BINARY_SNIFF_BYTES).includes(0)) return { kind: 'binary', path, size: stat.size };
  const truncated = stat.size > MAX_TEXT_BYTES;
  const bytes = truncated ? readPrefix(real, MAX_TEXT_BYTES) : readFileSync(real);
  // 截断处可能切在多字节字符中间；TextDecoder 非 fatal，会补一个替换字符，不影响阅读
  const content = new TextDecoder('utf-8').decode(bytes);
  return { kind: 'text', path, size: stat.size, content, ...(truncated ? { truncated: true as const } : {}) };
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
  if (head.subarray(0, BINARY_SNIFF_BYTES).includes(0)) return { kind: 'binary', path: relPath, size: actualSize };
  const truncated = actualSize > MAX_TEXT_BYTES;
  const content = new TextDecoder('utf-8').decode(bytes);
  return { kind: 'text', path: relPath, size: actualSize, content, ...(truncated ? { truncated: true as const } : {}) };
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
