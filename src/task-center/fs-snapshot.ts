/**
 * 非 Git 目录轻量内容摘要快照（Spec §5.3）。
 *
 * 为纯文档/方案等非 Git 工作区提供确定性的内容寻址版本标识（`fs:<sha256>`）与文件级严格比对：
 * - 严格与 Git tree OID 隔离，受损 Git 仓库绝不降级至此模块；
 * - 使用 lstat 永不跟随目录符号链接，防止环路与越界逃逸；
 * - 遇到权限拒绝、规模超限或耗时超限时一律失败关闭（返回 undefined），绝不伪造版本一致；
 * - 按内容寻址落盘精简清单，支撑只读越权核验（readonlyVerification）、复检变更检测与重启后复用。
 */
import { createHash, randomBytes } from 'node:crypto';
import {
  closeSync,
  constants as fsConstants,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  readSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { delimiter, dirname, join, resolve } from 'node:path';

export const FS_SNAPSHOT_PREFIX = 'fs:';
export const DEFAULT_FS_SNAPSHOT_MAX_FILES = 5_000;
export const DEFAULT_FS_SNAPSHOT_MAX_BYTES = 128 * 1024 * 1024;
export const DEFAULT_FS_SNAPSHOT_MAX_DURATION_MS = 1_000;
export const DEFAULT_FS_SNAPSHOT_MAX_STORED = 200;

const FS_REF_RE = /^fs:([0-9a-f]{64})$/;
const HASH_CHUNK_BYTES = 64 * 1024;

const IGNORED_NAMES = new Set([
  '.git',
  'node_modules',
  '.DS_Store',
  '.Trash',
  '__pycache__',
  '.venv',
  '.next',
  '.nuxt',
  '.cache',
  '.agent-os',
  'Thumbs.db',
  'desktop.ini',
]);

export interface FsSnapshotEntry {
  kind: 'f' | 'l';
  sha256: string;
  size: number;
  exec?: boolean;
}

export interface FsSnapshotManifest {
  version: 1;
  createdAt: string;
  fileCount: number;
  totalBytes: number;
  entries: Record<string, FsSnapshotEntry>;
}

export interface FsSnapshotDiffFile {
  status: 'A' | 'M' | 'D';
  path: string;
  additions: number;
  deletions: number;
  sizeBefore?: number;
  sizeAfter?: number;
}

export interface CaptureFsSnapshotOptions {
  maxFiles?: number;
  maxTotalBytes?: number;
  maxDurationMs?: number;
  maxStoredSnapshots?: number;
  now?: () => number;
}

export function isFsSnapshotRef(ref?: string | null): ref is string {
  return typeof ref === 'string' && ref.startsWith(FS_SNAPSHOT_PREFIX);
}

export function parseFsSnapshotHash(ref?: string | null): string | undefined {
  if (typeof ref !== 'string') return undefined;
  return FS_REF_RE.exec(ref)?.[1];
}

/** 向上查找是否存在 `.git` 文件/目录/符号链接；用于严格隔离 Git 仓库（含受损仓库）与纯非 Git 目录。 */
export function hasGitAncestor(dir: string): boolean {
  try {
    // Follow Git's explicit discovery boundary, e.g. for independent projects nested under a host checkout.
    // Always inspect the starting directory itself, including broken .git entries.
    const ceilings = process.env.GIT_CEILING_DIRECTORIES?.split(delimiter);
    let cur = resolve(dir);
    for (;;) {
      try {
        lstatSync(join(cur, '.git'));
        return true;
      } catch (err) {
        const code = (err as NodeJS.ErrnoException)?.code;
        if (code !== 'ENOENT' && code !== 'ENOTDIR') return true;
      }
      const parent = dirname(cur);
      if (parent === cur || ceilings?.includes(parent)) return false;
      cur = parent;
    }
  } catch {
    return true;
  }
}

function shouldIgnoreEntry(name: string): boolean {
  return IGNORED_NAMES.has(name) || name.startsWith('~$') || name.startsWith('.#');
}

function compareLex(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function hashRegularFile(
  filePath: string,
  buf: Buffer,
  remainingBytes: number,
  deadlineMs: number,
  now: () => number,
): { sha256: string; bytesRead: number } | undefined {
  const openFlags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0) | (fsConstants.O_NONBLOCK ?? 0);
  const fd = openSync(filePath, openFlags);
  try {
    if (!fstatSync(fd).isFile()) return undefined;
    const hash = createHash('sha256');
    let bytesRead = 0;
    let chunks = 0;
    for (;;) {
      if ((++chunks & 15) === 0 && now() > deadlineMs) return undefined;
      const n = readSync(fd, buf, 0, buf.length, null);
      if (n <= 0) break;
      bytesRead += n;
      if (bytesRead > remainingBytes) return undefined;
      hash.update(n === buf.length ? buf : buf.subarray(0, n));
    }
    return { sha256: hash.digest('hex'), bytesRead };
  } finally {
    closeSync(fd);
  }
}

function manifestPath(storeDir: string, hash: string): string {
  return join(storeDir, `${hash}.json`);
}

function pruneStoredSnapshots(storeDir: string, maxStored: number): void {
  if (maxStored <= 0) return;
  try {
    const names = readdirSync(storeDir).filter(name => /^[0-9a-f]{64}\.json$/.test(name));
    if (names.length <= maxStored) return;
    const withMtime = names.map(name => {
      const full = join(storeDir, name);
      try {
        return { full, mtimeMs: statSync(full).mtimeMs };
      } catch {
        return { full, mtimeMs: 0 };
      }
    });
    withMtime.sort((a, b) => a.mtimeMs - b.mtimeMs);
    const excess = withMtime.length - maxStored;
    for (let i = 0; i < excess; i++) {
      try { rmSync(withMtime[i].full, { force: true }); } catch { /* best-effort */ }
    }
  } catch {
    // best-effort LRU prune
  }
}

/**
 * 为非 Git 目录采集确定性内容摘要并原子落盘清单。
 * 若目录不存在、位于 Git 仓库内、出现读取权限错误、或超出文件数/体积/耗时上限，则失败关闭返回 undefined。
 */
export function captureFsSnapshot(
  dir: string,
  storeDir: string,
  opts: CaptureFsSnapshotOptions = {},
): string | undefined {
  const now = opts.now ?? Date.now;
  const maxFiles = opts.maxFiles ?? DEFAULT_FS_SNAPSHOT_MAX_FILES;
  const maxTotalBytes = opts.maxTotalBytes ?? DEFAULT_FS_SNAPSHOT_MAX_BYTES;
  const maxDurationMs = opts.maxDurationMs ?? DEFAULT_FS_SNAPSHOT_MAX_DURATION_MS;
  const maxStored = opts.maxStoredSnapshots ?? DEFAULT_FS_SNAPSHOT_MAX_STORED;
  const deadlineMs = now() + maxDurationMs;

  try {
    if (!existsSync(dir)) return undefined;
    const realRoot = realpathSync(dir);
    const rootStat = statSync(realRoot);
    if (!rootStat.isDirectory() || hasGitAncestor(dir) || hasGitAncestor(realRoot)) return undefined;

    const resolvedStoreDir = resolve(storeDir);
    const collected: Array<[string, FsSnapshotEntry]> = [];
    const chunkBuf = Buffer.allocUnsafe(HASH_CHUNK_BYTES);
    let totalBytes = 0;

    const walk = (absDir: string, relPrefix: string): boolean => {
      if (now() > deadlineMs) return false;
      const dirents = readdirSync(absDir, { withFileTypes: true });
      dirents.sort((a, b) => compareLex(a.name, b.name));
      for (const dirent of dirents) {
        if (now() > deadlineMs) return false;
        if (shouldIgnoreEntry(dirent.name)) continue;
        const absPath = join(absDir, dirent.name);
        if (absPath === resolvedStoreDir) continue;
        const relPath = relPrefix ? `${relPrefix}/${dirent.name}` : dirent.name;
        const st = lstatSync(absPath);

        if (st.isDirectory()) {
          if (!walk(absPath, relPath)) return false;
          continue;
        }
        if (st.isSymbolicLink()) {
          if (collected.length + 1 > maxFiles) return false;
          const target = readlinkSync(absPath, 'utf8');
          const sha256 = createHash('sha256').update(target, 'utf8').digest('hex');
          collected.push([relPath, { kind: 'l', sha256, size: Buffer.byteLength(target, 'utf8') }]);
          continue;
        }
        if (!st.isFile()) continue;

        if (collected.length + 1 > maxFiles) return false;
        if (st.size > maxTotalBytes - totalBytes) return false;

        const hashed = hashRegularFile(absPath, chunkBuf, maxTotalBytes - totalBytes, deadlineMs, now);
        if (!hashed) return false;
        totalBytes += hashed.bytesRead;
        const exec = (st.mode & 0o111) !== 0;
        collected.push([relPath, {
          kind: 'f',
          sha256: hashed.sha256,
          size: hashed.bytesRead,
          ...(exec ? { exec: true } : {}),
        }]);
      }
      return true;
    };

    if (!walk(realRoot, '')) return undefined;

    collected.sort((a, b) => compareLex(a[0], b[0]));
    const rootHasher = createHash('sha256');
    const entries: Record<string, FsSnapshotEntry> = Object.create(null);
    for (const [relPath, entry] of collected) {
      entries[relPath] = entry;
      rootHasher.update(`${entry.kind}\0${relPath}\0${entry.sha256}\0${entry.exec ? '1' : '0'}\n`, 'utf8');
    }
    const rootHash = rootHasher.digest('hex');
    const file = manifestPath(storeDir, rootHash);
    mkdirSync(storeDir, { recursive: true, mode: 0o700 });
    if (existsSync(file)) {
      const ts = new Date(now());
      try { utimesSync(file, ts, ts); } catch { /* best-effort LRU touch */ }
    } else {
      const manifest: FsSnapshotManifest = {
        version: 1,
        createdAt: new Date(now()).toISOString(),
        fileCount: collected.length,
        totalBytes,
        entries,
      };
      const tmp = `${file}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
      try {
        writeFileSync(tmp, JSON.stringify(manifest), { mode: 0o600 });
        renameSync(tmp, file);
      } catch (err) {
        try { rmSync(tmp, { force: true }); } catch { /* ignore */ }
        throw err;
      }
      pruneStoredSnapshots(storeDir, maxStored);
    }
    return `${FS_SNAPSHOT_PREFIX}${rootHash}`;
  } catch {
    return undefined;
  }
}

export function loadFsSnapshotManifest(storeDir: string, ref: string): FsSnapshotManifest | undefined {
  const hash = parseFsSnapshotHash(ref);
  if (!hash) return undefined;
  try {
    const raw = JSON.parse(readFileSync(manifestPath(storeDir, hash), 'utf8')) as Partial<FsSnapshotManifest>;
    if (raw?.version !== 1 || !raw.entries || typeof raw.entries !== 'object' || Array.isArray(raw.entries)) {
      return undefined;
    }
    const cleanEntries: Record<string, FsSnapshotEntry> = Object.create(null);
    for (const [key, val] of Object.entries(raw.entries)) {
      if (!val || typeof val !== 'object') return undefined;
      const e = val as Partial<FsSnapshotEntry>;
      if ((e.kind !== 'f' && e.kind !== 'l')
        || typeof e.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(e.sha256)
        || typeof e.size !== 'number' || !Number.isFinite(e.size) || e.size < 0
        || (e.exec !== undefined && typeof e.exec !== 'boolean')) {
        return undefined;
      }
      cleanEntries[key] = { kind: e.kind, sha256: e.sha256, size: e.size, ...(e.exec ? { exec: true } : {}) };
    }
    return {
      version: 1,
      createdAt: typeof raw.createdAt === 'string' ? raw.createdAt : '',
      fileCount: typeof raw.fileCount === 'number' ? raw.fileCount : Object.keys(cleanEntries).length,
      totalBytes: typeof raw.totalBytes === 'number' ? raw.totalBytes : 0,
      entries: cleanEntries,
    };
  } catch {
    return undefined;
  }
}

/** 严格比对两份 `fs:` 快照；跨类型、格式非法或任一清单缺失时返回 undefined（失败关闭）。 */
export function diffFsSnapshotsStrict(
  storeDir: string,
  fromRef: string,
  toRef: string,
): FsSnapshotDiffFile[] | undefined {
  const fromHash = parseFsSnapshotHash(fromRef);
  const toHash = parseFsSnapshotHash(toRef);
  if (!fromHash || !toHash) return undefined;
  if (fromHash === toHash) return [];
  const from = loadFsSnapshotManifest(storeDir, fromRef);
  const to = loadFsSnapshotManifest(storeDir, toRef);
  if (!from || !to) return undefined;

  const paths = [...new Set([...Object.keys(from.entries), ...Object.keys(to.entries)])].sort(compareLex);
  const files: FsSnapshotDiffFile[] = [];
  for (const path of paths) {
    const a = Object.hasOwn(from.entries, path) ? from.entries[path] : undefined;
    const b = Object.hasOwn(to.entries, path) ? to.entries[path] : undefined;
    if (!a && b) {
      files.push({ status: 'A', path, additions: 0, deletions: 0, sizeAfter: b.size });
    } else if (a && !b) {
      files.push({ status: 'D', path, additions: 0, deletions: 0, sizeBefore: a.size });
    } else if (a && b && (a.kind !== b.kind || a.sha256 !== b.sha256 || Boolean(a.exec) !== Boolean(b.exec))) {
      files.push({ status: 'M', path, additions: 0, deletions: 0, sizeBefore: a.size, sizeAfter: b.size });
    }
  }
  return files;
}

function formatBytes(bytes?: number): string {
  if (bytes === undefined || !Number.isFinite(bytes)) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1).replace(/\.0$/, '')} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1).replace(/\.0$/, '')} MB`;
}

export function formatFsSnapshotStat(files: readonly FsSnapshotDiffFile[]): string {
  return files.map(f => {
    if (f.status === 'A') return `A ${f.path} (+${formatBytes(f.sizeAfter)})`;
    if (f.status === 'D') return `D ${f.path} (-${formatBytes(f.sizeBefore)})`;
    return `M ${f.path} (${formatBytes(f.sizeBefore)} → ${formatBytes(f.sizeAfter)})`;
  }).join('\n');
}
