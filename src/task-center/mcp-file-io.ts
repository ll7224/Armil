/**
 * MCP 原生配置文件并发安全读写层（T2）。
 *
 * 安全不变量：
 * 1. 按规范物理路径（realpath）执行进程内串行互斥锁，跨 Agent / 别名共用同一把锁；
 * 2. 乐观锁基于内容 SHA-256 指纹 + 文件存在性（不仅依赖 mtime），写前重读比对，
 *    不一致抛出脱敏 409 冲突错误（绝不在错误体中回传原始配置文件内容）；
 * 3. 同目录 `O_CREAT | O_EXCL` 独占创建临时文件，保持或收紧权限（绝不放宽至 0644），
 *    写入 + fsync + 语义不变性回调验证通过后再 `renameSync` 原子替换；
 * 4. 拒绝悬空符号链接、非普通文件或越界父目录符号链接逃逸。
 */
import { createHash, randomBytes } from 'node:crypto';
import {
  closeSync,
  constants as fsConstants,
  existsSync,
  fchmodSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeSync,
} from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';

export const ABSENT_FINGERPRINT = 'absent';
export const DEFAULT_MAX_MCP_CONFIG_BYTES = 2 * 1024 * 1024;

function resolvePathViaExistingAncestor(target: string, hop = 0): string {
  const abs = resolve(target);
  const direct = safeRealpath(abs);
  if (direct) return direct;
  let ancestor = dirname(abs);
  const missingParts: string[] = [basename(abs)];
  while (!existsSync(ancestor)) {
    // 若中间祖先是悬空符号链接，遵循 POSIX 沿其目标继续解析，避免插件/项目目录内悬空目录软链漏保护
    if (hop < 16) {
      let ancStat;
      try { ancStat = lstatSync(ancestor); } catch { ancStat = undefined; }
      if (ancStat?.isSymbolicLink()) {
        try {
          const linkRaw = readlinkSync(ancestor);
          const linkParentReal = safeRealpath(dirname(ancestor)) ?? dirname(ancestor);
          const linkTarget = resolve(linkParentReal, linkRaw);
          return resolveCanonicalPath(join(linkTarget, ...missingParts), hop + 1);
        } catch { /* fallback */ }
      }
    }
    const parent = dirname(ancestor);
    if (parent === ancestor) break;
    missingParts.unshift(basename(ancestor));
    ancestor = parent;
  }
  const realAncestor = safeRealpath(ancestor);
  return realAncestor ? join(realAncestor, ...missingParts) : abs;
}

/**
 * 规范化任意路径（兼容普通文件、目录、尚未存在的路径与指向尚不存在目标的悬空符号链接），
 * 专用于只读禁写集合与目录边界计算（不会因目录或悬空只读软链而抛错丢失保护）。
 */
export function resolveCanonicalPath(targetPath: string, initialHop = 0): string {
  let current = resolve(targetPath);
  for (let hop = initialHop; hop < 16; hop++) {
    let lst;
    try { lst = lstatSync(current); } catch {
      return resolvePathViaExistingAncestor(current, hop);
    }
    if (lst.isSymbolicLink()) {
      const direct = safeRealpath(current);
      if (direct) return direct;
      try {
        const linkRaw = readlinkSync(current);
        const parentReal = safeRealpath(dirname(current)) ?? dirname(current);
        current = resolve(parentReal, linkRaw);
        continue;
      } catch {
        return resolvePathViaExistingAncestor(current, hop);
      }
    }
    return safeRealpath(current) ?? current;
  }
  return resolvePathViaExistingAncestor(current, 16);
}

export function isPathWithinRoot(candidatePath: string, rootDir: string): boolean {
  const realRoot = resolveCanonicalPath(rootDir);
  const realCandidate = resolveCanonicalPath(candidatePath);
  const rel = relative(realRoot, realCandidate);
  if (rel === '') return true;
  if (isAbsolute(rel)) return false;
  if (rel === '..' || rel.startsWith(`..${sep}`) || rel.startsWith('../') || rel.startsWith('..\\')) {
    return false;
  }
  return true;
}

export interface FileSnapshot {
  exists: boolean;
  /** 实际读写落盘路径（若原路径为有效软链则为软链目标真实路径） */
  realPath: string;
  content: string;
  fingerprint: string;
  size: number;
  mtimeMs: number;
  mode?: number;
}

export class McpFileConflictError extends Error {
  readonly status = 409;
  readonly code = 'MCP_CONFIG_CONFLICT';

  constructor(message = '配置文件已被其他程序或操作修改，请刷新后重试') {
    super(message);
    this.name = 'McpFileConflictError';
  }
}

export class McpFileIoError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
    this.name = 'McpFileIoError';
  }
}

const fileLockQueues = new Map<string, Promise<unknown>>();

export function computeContentFingerprint(content: string): string {
  return createHash('sha256').update(content, 'utf8').digest('hex').slice(0, 24);
}

function safeRealpath(target: string): string | undefined {
  try { return realpathSync(target); } catch { return undefined; }
}

/** 将文件路径规范化为用于加锁和写入的真实物理路径；拒绝悬空符号链接 */
export function resolveCanonicalConfigPath(filePath: string): string {
  const abs = resolve(filePath);
  let lst;
  try { lst = lstatSync(abs); } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
      throw new McpFileIoError(400, '无法访问目标配置文件路径');
    }
  }
  if (lst) {
    if (lst.isSymbolicLink()) {
      const target = safeRealpath(abs);
      if (!target) {
        throw new McpFileIoError(400, '目标配置文件为悬空符号链接，已拒绝操作');
      }
      const st = statSync(target);
      if (!st.isFile()) {
        throw new McpFileIoError(400, '目标配置文件不是普通文件，已拒绝操作');
      }
      return target;
    }
    if (!lst.isFile()) {
      throw new McpFileIoError(400, '目标配置文件不是普通文件，已拒绝操作');
    }
    return safeRealpath(abs) ?? abs;
  }

  // 文件尚不存在：逐级向上寻找最近的已存在祖先目录并解析其真实路径，再拼回缺失段，杜绝多级不存在父目录经由祖先软链逃逸
  let ancestor = dirname(abs);
  const missingParts: string[] = [basename(abs)];
  while (!existsSync(ancestor)) {
    let ancStat;
    try { ancStat = lstatSync(ancestor); } catch { ancStat = undefined; }
    if (ancStat?.isSymbolicLink()) {
      throw new McpFileIoError(400, '目标配置文件父目录包含悬空符号链接，已拒绝操作');
    }
    const parent = dirname(ancestor);
    if (parent === ancestor) break;
    missingParts.unshift(basename(ancestor));
    ancestor = parent;
  }
  const realAncestor = safeRealpath(ancestor);
  if (realAncestor) {
    return join(realAncestor, ...missingParts);
  }
  return abs;
}

/** 按真实物理路径进程内串行互斥执行 */
export async function withConfigFileLock<T>(filePath: string, task: (realPath: string) => Promise<T> | T): Promise<T> {
  const key = resolveCanonicalConfigPath(filePath);
  const prev = fileLockQueues.get(key) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>(resolveLock => { release = resolveLock; });
  const tail = prev.then(() => current, () => current);
  fileLockQueues.set(key, tail);

  await prev.catch(() => {});
  try {
    return await task(key);
  } finally {
    release();
    if (fileLockQueues.get(key) === tail) {
      fileLockQueues.delete(key);
    }
  }
}

/** 只读读取配置文件及内容指纹（零写副作用） */
export function readConfigFileSnapshot(filePath: string, maxBytes = 2 * 1024 * 1024): FileSnapshot {
  const realPath = resolveCanonicalConfigPath(filePath);
  if (!existsSync(realPath)) {
    return {
      exists: false,
      realPath,
      content: '',
      fingerprint: ABSENT_FINGERPRINT,
      size: 0,
      mtimeMs: 0,
    };
  }
  const st = statSync(realPath);
  if (!st.isFile()) {
    throw new McpFileIoError(400, '目标配置文件不是普通文件');
  }
  if (st.size > maxBytes) {
    throw new McpFileIoError(413, '配置文件体积过大，已拒绝自动读写');
  }
  const content = readFileSync(realPath, 'utf8');
  return {
    exists: true,
    realPath,
    content,
    fingerprint: computeContentFingerprint(content),
    size: st.size,
    mtimeMs: st.mtimeMs,
    mode: st.mode & 0o777,
  };
}

export interface AtomicConfigUpdateOptions {
  /** 期望的当前内容指纹（文件不存在时为 'absent'）；不匹配抛出脱敏 409 冲突 */
  expectedFingerprint?: string;
  /** 新建文件时使用的权限位，默认 0o600 */
  defaultMode?: number;
  /** 最大允许读取与写入字节数，默认 2 MiB（提交前强校验，避免先写盘再 413） */
  maxBytes?: number;
  /** 允许落盘的可信根目录列表（符号链接逃逸到范围外时直接拒绝） */
  allowedRoots?: readonly string[];
  /** 禁止写入的只读目录根列表（如项目工作区、插件目录），锁内全阶段校验 */
  forbiddenRoots?: readonly string[];
  /** 禁止写入的只读规范物理路径集合（如项目/插件配置文件 realpath） */
  forbiddenRealPaths?: ReadonlySet<string>;
  /** 锁内来源路径绑定校验回调（不匹配应抛出 409 MCP_CONFIG_SOURCE_CHANGED） */
  assertExpectedSource?: (realPath: string) => void;
  /** 锁内及替换前动态复核回调（每次实时重算主候选、项目与插件只读集合，杜绝排队/写入期间过期集合放行） */
  revalidateInLock?: (realPath: string) => void;
  /** 变换函数：接收最新内容，返回新内容 */
  transform: (latest: FileSnapshot) => string;
  /** 写入临时文件前/替换前的语义验证回调；抛错则中止替换并清理临时文件 */
  verify?: (nextContent: string, latest: FileSnapshot) => void;
}

export interface AtomicConfigUpdateResult {
  realPath: string;
  previousFingerprint: string;
  fingerprint: string;
  bytesWritten: number;
}

/**
 * 并发安全的「加锁 → 物理路径边界校验 → 重读核验乐观锁 → 变换 → 体积与语义校验 → 同目录 O_EXCL 0600 临时文件 + fsync → 原子替换」。
 */
export async function updateConfigFileAtomic(
  filePath: string,
  options: AtomicConfigUpdateOptions,
): Promise<AtomicConfigUpdateResult> {
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_MCP_CONFIG_BYTES;
  return withConfigFileLock(filePath, async realPath => {
    const assertPathAllowed = (candidateRealPath: string) => {
      if (options.allowedRoots && options.allowedRoots.length > 0) {
        const inside = options.allowedRoots.some(root => isPathWithinRoot(candidateRealPath, root));
        if (!inside) {
          throw new McpFileIoError(403, '目标配置文件真实路径超出用户可信配置目录，已拒绝写入');
        }
      }
      if (options.forbiddenRoots && options.forbiddenRoots.length > 0) {
        if (options.forbiddenRoots.some(root => isPathWithinRoot(candidateRealPath, root))) {
          throw new McpFileIoError(403, '目标配置文件真实路径落入只读项目或插件目录，已拒绝写入');
        }
      }
      if (options.forbiddenRealPaths?.has(candidateRealPath)) {
        throw new McpFileIoError(403, '目标配置文件真实路径与只读项目或插件来源冲突，已拒绝写入');
      }
    };

    // 锁内立即重新解析当前真实路径，杜绝排队等待锁期间符号链接被切换至另一目标
    const liveAtLock = resolveCanonicalConfigPath(filePath);
    if (liveAtLock !== realPath) {
      throw new McpFileConflictError('目标配置文件路径在等待写锁期间发生变更，已中止写入');
    }
    // 锁内首次核验规范物理路径不越界、不与只读项目/插件配置冲突，并实时动态复核主候选与来源绑定
    assertPathAllowed(realPath);
    if (options.revalidateInLock) {
      options.revalidateInLock(realPath);
    }
    if (options.assertExpectedSource) {
      options.assertExpectedSource(realPath);
    }

    const latest = readConfigFileSnapshot(realPath, maxBytes);
    if (options.expectedFingerprint !== undefined && latest.fingerprint !== options.expectedFingerprint) {
      throw new McpFileConflictError();
    }
    if (latest.exists && latest.mode !== undefined && (latest.mode & 0o200) === 0) {
      throw new McpFileIoError(403, '目标配置文件为只读权限（属主不可写），已拒绝自动覆写');
    }

    const nextContent = options.transform(latest);
    const payload = Buffer.from(nextContent, 'utf8');
    if (payload.length > maxBytes) {
      throw new McpFileIoError(413, '生成后的配置文件体积超过 2 MiB 上限，已中止写入');
    }

    if (options.verify) {
      options.verify(nextContent, latest);
    }

    const parentDir = dirname(realPath);
    mkdirSync(parentDir, { recursive: true, mode: 0o700 });

    // 目录创建后再次解析真实路径并要求与已锁定 realPath 严格相等，同时动态复核只读集合与主候选
    const postMkdirRealPath = resolveCanonicalConfigPath(filePath);
    assertPathAllowed(postMkdirRealPath);
    if (postMkdirRealPath !== realPath) {
      throw new McpFileConflictError('目标配置文件路径在写入过程中发生变更，已中止写入');
    }
    if (options.revalidateInLock) {
      options.revalidateInLock(postMkdirRealPath);
    }
    const targetParentDir = dirname(postMkdirRealPath);

    // 含凭据配置文件始终收紧至仅属主可读写（0o600），并严格保留更严格的既有权限（绝不放宽）
    const defaultMode = (options.defaultMode ?? 0o600) & 0o600 || 0o600;
    const finalMode = latest.exists && latest.mode !== undefined
      ? (latest.mode & 0o600)
      : defaultMode;

    const tmpName = `.${basename(postMkdirRealPath)}.armil-${process.pid}-${randomBytes(6).toString('hex')}.tmp`;
    const tmpPath = join(targetParentDir, tmpName);

    let fd: number | undefined;
    try {
      fd = openSync(
        tmpPath,
        fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL,
        0o600,
      );
      let written = 0;
      while (written < payload.length) {
        written += writeSync(fd, payload, written, payload.length - written);
      }
      if (finalMode !== 0o600) {
        fchmodSync(fd, finalMode);
      }
      fsyncSync(fd);
      closeSync(fd);
      fd = undefined;

      // 替换前再次确认路径严格等于锁键、动态只读集合与主候选未漂移、权限位完全一致且内容指纹一致
      const preRenameReal = resolveCanonicalConfigPath(filePath);
      assertPathAllowed(preRenameReal);
      if (preRenameReal !== realPath) {
        throw new McpFileConflictError('目标配置文件路径在替换前发生变更，已中止写入');
      }
      if (options.revalidateInLock) {
        options.revalidateInLock(preRenameReal);
      }
      const recheck = readConfigFileSnapshot(preRenameReal, maxBytes);
      if (recheck.exists !== latest.exists || recheck.fingerprint !== latest.fingerprint) {
        throw new McpFileConflictError();
      }
      if (recheck.exists && recheck.mode !== undefined && (recheck.mode & 0o200) === 0) {
        throw new McpFileIoError(403, '目标配置文件在写入期间已变为只读权限（属主不可写），已中止覆写');
      }
      if (recheck.exists && latest.exists && recheck.mode !== latest.mode) {
        throw new McpFileConflictError('目标配置文件权限在写入期间发生变化，请刷新后重试');
      }

      renameSync(tmpPath, preRenameReal);
      return {
        realPath: preRenameReal,
        previousFingerprint: latest.fingerprint,
        fingerprint: computeContentFingerprint(nextContent),
        bytesWritten: payload.length,
      };
    } catch (error) {
      if (fd !== undefined) {
        try { closeSync(fd); } catch { /* ignore */ }
      }
      try { unlinkSync(tmpPath); } catch { /* ignore */ }
      throw error;
    }
  });
}
