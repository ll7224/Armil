import { createHash, randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { closeSync, constants as fsConstants, fstatSync, lstatSync, openSync, readdirSync, readSync, realpathSync } from 'node:fs';
import { isAbsolute, join, posix, resolve, sep } from 'node:path';
import type { ProjectConfig } from '../config.js';
import { isSensitiveCredentialPath } from '../delegation-safety.js';
import { hasGitAncestor } from '../fs-snapshot.js';
import { isGitInternalPath } from '../session-files.js';
import type { TaskStore } from '../store.js';
import {
  StewardCheckCreateSchema,
  StewardCheckPatchSchema,
  StewardRequirementsPutSchema,
  type StewardCheck,
  type StewardCheckCase,
  type StewardIsolationLevel,
  type StewardRequirement,
} from './contract.js';
import { StewardError, type StewardPreferences } from './settings.js';

export const MAX_CHECK_FILE_BYTES = 256 * 1024;
export const MAX_REF_READ_BYTES = 1024 * 1024;
const UNSAFE_NODE_BUILTINS = new Set(['vm', 'module', 'inspector', 'inspector/promises', 'v8', 'repl', 'worker_threads']);

export function sha256Hex(buf: Buffer | string): string {
  return createHash('sha256').update(buf).digest('hex');
}

export function normalizeRelPath(raw: string): string {
  const normalized = posix.normalize(raw.trim().replaceAll('\\', '/')).replace(/^\.\//, '');
  if (!normalized || normalized === '.' || normalized.startsWith('/') || normalized.startsWith('..')
    || normalized.includes('\0') || /^[a-zA-Z]:/.test(normalized)) {
    throw new StewardError(400, `无效的相对路径：${raw}`);
  }
  const baseLower = posix.basename(normalized).toLowerCase();
  const extraSensitive = /(?:^|\.)envrc$/i.test(baseLower)
    || (baseLower.endsWith('.env') && !/^(?:example|sample|template)\.env$/i.test(baseLower))
    || baseLower === '.npmrc' || baseLower === '.netrc' || baseLower === '.pypirc'
    || /^secrets?\.(?:json|ya?ml|toml|ini|conf|txt)$/i.test(baseLower) || baseLower.endsWith('.secret');
  if (isGitInternalPath(normalized) || isSensitiveCredentialPath(normalized) || extraSensitive) {
    throw new StewardError(403, `路径受安全策略保护，不能作为检查或证据文件：${normalized}`);
  }
  return normalized;
}

function insideDir(root: string, candidate: string): boolean {
  return candidate === root || candidate.startsWith(root.endsWith(sep) ? root : root + sep);
}

/**
 * 单次读取工作区普通文件并拒绝任意符号链接（含工作区内软链，防指向 .env 或越界）。
 * 校验与返回复用同一份 Buffer，杜绝 TOCTOU。
 */
export function readSafeWorkspaceFile(
  rootDir: string,
  rawRelPath: string,
  maxBytes = MAX_CHECK_FILE_BYTES,
): { relPath: string; bytes: Buffer; text: string; sha256: string } {
  const relPath = normalizeRelPath(rawRelPath);
  let realRoot: string;
  try {
    realRoot = realpathSync(resolve(rootDir));
  } catch {
    throw new StewardError(404, '工作区目录不可用');
  }
  const segments = relPath.split('/');
  let cursor = realRoot;
  for (let i = 0; i < segments.length; i++) {
    cursor = join(cursor, segments[i]!);
    if (!insideDir(realRoot, cursor)) throw new StewardError(403, `路径越界：${relPath}`);
    let st;
    try {
      st = lstatSync(cursor);
    } catch {
      throw new StewardError(404, `找不到文件：${relPath}`);
    }
    if (st.isSymbolicLink()) {
      throw new StewardError(403, `拒绝读取符号链接路径：${relPath}`);
    }
    if (i < segments.length - 1 && !st.isDirectory()) {
      throw new StewardError(400, `路径中间段不是目录：${relPath}`);
    }
    if (i === segments.length - 1 && !st.isFile()) {
      throw new StewardError(400, `目标不是普通文件（拒绝目录/命名管道/特殊设备）：${relPath}`);
    }
  }
  const openFlags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0) | (fsConstants.O_NONBLOCK ?? 0);
  let fd: number | undefined;
  try {
    fd = openSync(cursor, openFlags);
    const st = fstatSync(fd);
    if (!st.isFile()) throw new StewardError(400, `目标不是普通文件：${relPath}`);
    if (st.size > maxBytes) throw new StewardError(400, `文件超过大小上限（${Math.round(maxBytes / 1024)} KB）：${relPath}`);
    const bytes = Buffer.allocUnsafe(st.size);
    let offset = 0;
    while (offset < st.size) {
      const n = readSync(fd, bytes, offset, st.size - offset, null);
      if (n <= 0) break;
      offset += n;
    }
    const content = offset === st.size ? bytes : bytes.subarray(0, offset);
    if (content.subarray(0, Math.min(content.length, 8000)).includes(0)) {
      throw new StewardError(400, `不能将二进制文件作为文本检查或证据：${relPath}`);
    }
    return { relPath, bytes: content, text: content.toString('utf8'), sha256: sha256Hex(content) };
  } catch (error) {
    if (error instanceof StewardError) throw error;
    throw new StewardError(404, `无法读取文件：${relPath}`);
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function hashSingleRegularFile(fullPath: string, relPath: string, maxBytes: number): { sha256: string; bytesRead: number } {
  const openFlags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0) | (fsConstants.O_NONBLOCK ?? 0);
  let fd: number | undefined;
  try {
    fd = openSync(fullPath, openFlags);
    const st = fstatSync(fd);
    if (!st.isFile()) throw new StewardError(400, `产物路径不是普通文件：${relPath}`);
    if (st.size > maxBytes) throw new StewardError(400, `产物文件过大，无法计算校验和：${relPath}`);
    const hash = createHash('sha256');
    const chunk = Buffer.allocUnsafe(64 * 1024);
    let bytesRead = 0;
    for (;;) {
      const n = readSync(fd, chunk, 0, chunk.length, null);
      if (n <= 0) break;
      bytesRead += n;
      if (bytesRead > maxBytes) throw new StewardError(400, `产物文件超过大小上限：${relPath}`);
      hash.update(n === chunk.length ? chunk : chunk.subarray(0, n));
    }
    return { sha256: hash.digest('hex'), bytesRead };
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/**
 * 读取被忽略/构建产物文件或目录的确定性 SHA-256：
 * - 支持单个普通文件或递归目录（如 `dist`）；
 * - 严格拒绝符号链接、命名管道/特殊设备与敏感凭据路径；路径不存在时返回 null。
 */
export function hashSafeArtifactPath(rootDir: string, rawRelPath: string, maxBytes = 64 * 1024 * 1024): string | null {
  const relPath = normalizeRelPath(rawRelPath);
  let realRoot: string;
  try { realRoot = realpathSync(resolve(rootDir)); } catch { return null; }
  const segments = relPath.split('/');
  let cursor = realRoot;
  let finalStat;
  for (let i = 0; i < segments.length; i++) {
    cursor = join(cursor, segments[i]!);
    if (!insideDir(realRoot, cursor)) throw new StewardError(403, `产物路径越界：${relPath}`);
    let st;
    try { st = lstatSync(cursor); } catch { return null; }
    if (st.isSymbolicLink()) throw new StewardError(403, `产物路径不能包含符号链接：${relPath}`);
    if (i < segments.length - 1 && !st.isDirectory()) return null;
    if (i === segments.length - 1) finalStat = st;
  }
  if (!finalStat) return null;
  if (finalStat.isFile()) {
    return hashSingleRegularFile(cursor, relPath, maxBytes).sha256;
  }
  if (!finalStat.isDirectory()) {
    throw new StewardError(400, `产物路径为非法文件类型（拒绝命名管道/套接字/设备）：${relPath}`);
  }
  const MAX_DIR_FILES = 2000;
  let fileCount = 0;
  let totalBytes = 0;
  const dirHash = createHash('sha256');
  const walk = (dirFull: string, relPrefix: string) => {
    const names = readdirSync(dirFull).sort();
    for (const name of names) {
      const childRel = `${relPrefix}/${name}`;
      normalizeRelPath(childRel);
      const childFull = join(dirFull, name);
      if (!insideDir(realRoot, childFull)) throw new StewardError(403, `产物路径越界：${childRel}`);
      const st = lstatSync(childFull);
      if (st.isSymbolicLink()) throw new StewardError(403, `产物目录不能包含符号链接：${childRel}`);
      if (st.isDirectory()) {
        dirHash.update(`D\0${childRel}\n`);
        walk(childFull, childRel);
      } else if (st.isFile()) {
        fileCount++;
        if (fileCount > MAX_DIR_FILES) throw new StewardError(400, `产物目录文件数量超过上限（${MAX_DIR_FILES}）：${relPath}`);
        const { sha256, bytesRead } = hashSingleRegularFile(childFull, childRel, maxBytes - totalBytes);
        totalBytes += bytesRead;
        dirHash.update(`F\0${childRel}\0${sha256}\n`);
      } else {
        throw new StewardError(400, `产物目录包含非法文件类型：${childRel}`);
      }
    }
  };
  walk(cursor, relPath);
  return `dir:${dirHash.digest('hex')}`;
}

/** 从 Git 仓库指定提交/树读取普通文件（拒绝 120000 符号链接与敏感路径）。 */
export function readSafeGitRefFile(
  repoDir: string,
  ref: string,
  rawRelPath: string,
  maxBytes = MAX_CHECK_FILE_BYTES,
): { relPath: string; bytes: Buffer; text: string; sha256: string; resolvedCommit: string } {
  const relPath = normalizeRelPath(rawRelPath);
  if (!ref || ref.startsWith('-') || isAbsolute(ref)) throw new StewardError(400, '基线提交引用无效');
  let resolvedCommit: string;
  let gitPrefix = '';
  try {
    resolvedCommit = execFileSync('git', ['-C', repoDir, 'rev-parse', '--verify', `${ref}^{tree}`], {
      encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 5000,
    }).trim();
    gitPrefix = execFileSync('git', ['-C', repoDir, 'rev-parse', '--show-prefix'], {
      encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 5000,
    }).trim();
  } catch {
    throw new StewardError(409, `找不到有效的 Git 基线引用：${ref}`);
  }
  const treePath = gitPrefix ? `${gitPrefix.replace(/\/+$/, '')}/${relPath}` : relPath;
  let lsOut: string;
  try {
    lsOut = execFileSync('git', ['-C', repoDir, 'ls-tree', '--full-tree', resolvedCommit, '--', treePath], {
      encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 5000,
    }).trim();
  } catch {
    throw new StewardError(404, `基线中不存在文件：${relPath}`);
  }
  if (!lsOut) throw new StewardError(404, `基线中不存在文件：${relPath}`);
  const match = /^(\d{6})\s+(\w+)\s+([0-9a-f]{40,64})\t/.exec(lsOut);
  if (!match) throw new StewardError(409, `无法解析基线对象：${relPath}`);
  const [, mode, kind, oid] = match;
  if (mode === '120000') throw new StewardError(403, `拒绝将符号链接固定为基线文件：${relPath}`);
  if (kind !== 'blob' || (mode !== '100644' && mode !== '100755')) {
    throw new StewardError(400, `基线目标不是普通文件：${relPath}`);
  }
  let bytes: Buffer;
  try {
    bytes = execFileSync('git', ['-C', repoDir, 'cat-file', 'blob', oid!], {
      maxBuffer: maxBytes + 1024, stdio: ['ignore', 'pipe', 'pipe'], timeout: 5000,
    });
  } catch {
    throw new StewardError(400, `基线文件超过大小上限或无法读取：${relPath}`);
  }
  if (bytes.length > maxBytes) throw new StewardError(400, `基线文件超过大小上限：${relPath}`);
  if (bytes.subarray(0, Math.min(bytes.length, 8000)).includes(0)) {
    throw new StewardError(400, `不能将二进制文件固定为检查基线：${relPath}`);
  }
  return { relPath, bytes, text: bytes.toString('utf8'), sha256: sha256Hex(bytes), resolvedCommit };
}

/** 字符串感知的 JS 注释剥离：避免字符串/模板内的 `/*` 或 `//` 吞掉后续 import/require 代码。 */
function stripJsCommentsSafe(source: string): string {
  let out = '';
  let i = 0;
  const n = source.length;
  while (i < n) {
    const ch = source[i]!;
    const next = source[i + 1];
    if (ch === "'" || ch === '"' || ch === '`') {
      const quote = ch;
      out += ch;
      i++;
      while (i < n) {
        const c = source[i]!;
        out += c;
        if (c === '\\' && i + 1 < n) {
          out += source[i + 1]!;
          i += 2;
          continue;
        }
        i++;
        if (c === quote) break;
      }
      continue;
    }
    if (ch === '/' && next === '/') {
      out += ' ';
      i += 2;
      while (i < n && source[i] !== '\n') i++;
      continue;
    }
    if (ch === '/' && next === '*') {
      out += ' ';
      i += 2;
      while (i < n && !(source[i] === '*' && source[i + 1] === '/')) {
        if (source[i] === '\n') out += '\n';
        i++;
      }
      i += 2;
      continue;
    }
    out += ch;
    i++;
  }
  return out;
}

/**
 * 静态判定受信检查隔离层级（作为创建时的保守初判；运行期另有 steward-node-test.cjs 的 module.registerHooks 兜底）：
 * - 任何非 JS/JSON 锁定文件、动态加载、多行或别名 import 未锁定文件、危险内置或反射写法均降级为 `in_process`。
 */
export function analyzeCheckIsolation(
  allLockedPaths: readonly string[],
  contentsByPath: Readonly<Record<string, string>>,
): StewardIsolationLevel {
  const lockedSet = new Set(allLockedPaths);
  const isSafeSpecifier = (fromFile: string, spec: string): boolean => {
    if (spec.includes('\\')) return false;
    if (spec.startsWith('node:')) {
      const mod = spec.slice(5);
      return !UNSAFE_NODE_BUILTINS.has(mod);
    }
    if (spec.startsWith('./') || spec.startsWith('../')) {
      const resolved = posix.normalize(posix.join(posix.dirname(fromFile), spec));
      return lockedSet.has(resolved) && /\.(?:mjs|cjs|js|json)$/i.test(resolved);
    }
    return false;
  };

  for (const relPath of allLockedPaths) {
    if (/\.json$/i.test(relPath)) continue;
    if (!/\.(?:mjs|cjs|js)$/i.test(relPath)) return 'in_process';
    const raw = contentsByPath[relPath];
    if (raw === undefined) return 'in_process';
    const code = stripJsCommentsSafe(raw);
    if (/\b(?:eval|Function|createRequire|getBuiltinModule|dlopen)\b|\bvm\s*\.|\binspector\b|Module\s*\.\s*_load\b|globalThis\s*\[/.test(code)) {
      return 'in_process';
    }
    // 检查所有动态 import(...) / require(...) 以及非常规 require 引用（如 const r = require / require?.()）
    for (const m of code.matchAll(/\brequire\b(?!\s*\(\s*(['"])([^'"\\]+)\1\s*\))/g)) {
      void m;
      return 'in_process';
    }
    for (const m of code.matchAll(/\b(?:import|require)\s*\(\s*([^)]*)\)/g)) {
      const arg = m[1]!.trim();
      const lit = /^(['"])([^'"\\]+)\1$/.exec(arg);
      if (!lit || !isSafeSpecifier(relPath, lit[2]!)) return 'in_process';
    }
    // 支持多行 import { ... } from '...' / export { ... } from '...'
    for (const m of code.matchAll(/\b(?:import|export)\b[\s\S]*?\bfrom\s*(['"])([^'"\\]+)\1/g)) {
      if (!isSafeSpecifier(relPath, m[2]!)) return 'in_process';
    }
    for (const m of code.matchAll(/(?:^|[;\n])\s*import\s*(['"])([^'"\\]+)\1/g)) {
      if (!isSafeSpecifier(relPath, m[2]!)) return 'in_process';
    }
  }
  return 'isolated_blackbox';
}

interface CheckSpecJson {
  testFiles: string[];
  lockedFiles: string[];
  artifactPaths: string[];
  timeoutMs: number;
  cases: StewardCheckCase[];
}

interface CheckRow {
  id: string;
  project_id: string;
  canonical_dir: string;
  access_generation: number;
  name: string;
  adapter: 'node_test';
  isolation_level: StewardIsolationLevel;
  definition_version: number;
  definition_hash: string;
  spec_json: string;
  baseline_hashes_json: string;
  baseline_contents_json: string;
  baseline_source: 'git_ref' | 'working_tree';
  baseline_ref: string | null;
  pinned_at: string;
  enabled: number;
  created_at: string;
  updated_at: string;
}

const checkVisibleSql = `SELECT c.* FROM steward_checks c
  JOIN steward_access a ON a.generation = c.access_generation AND a.purpose = 'manage' AND a.project_id = c.project_id AND a.canonical_dir = c.canonical_dir
  JOIN steward_access r ON r.project_id = c.project_id AND r.purpose = 'read' AND r.canonical_dir = c.canonical_dir
  WHERE (SELECT enabled FROM steward_settings) = 1`;

export class StewardChecks {
  private readonly db;
  constructor(
    private readonly store: TaskStore,
    private readonly preferences: StewardPreferences,
    private readonly projects: () => readonly ProjectConfig[],
    private readonly canonicalDir: (dir: string) => string,
  ) {
    this.db = store.getDatabase();
  }

  private present(row: CheckRow): StewardCheck {
    const spec = JSON.parse(row.spec_json) as CheckSpecJson;
    return {
      id: row.id,
      projectId: row.project_id,
      name: row.name,
      adapter: row.adapter,
      isolationLevel: row.isolation_level,
      definitionVersion: row.definition_version,
      definitionHash: row.definition_hash,
      testFiles: spec.testFiles,
      lockedFiles: spec.lockedFiles,
      artifactPaths: spec.artifactPaths,
      timeoutMs: spec.timeoutMs,
      cases: spec.cases,
      baselineSource: row.baseline_source,
      ...(row.baseline_ref ? { baselineRef: row.baseline_ref } : {}),
      baselineHashes: JSON.parse(row.baseline_hashes_json) as Record<string, string>,
      pinnedAt: row.pinned_at,
      enabled: Boolean(row.enabled),
      updatedAt: row.updated_at,
    };
  }

  private resolveProject(projectId: string): { project: ProjectConfig; canonical: string; manageGen: number } {
    this.preferences.reconcile();
    const settings = this.preferences.read();
    if (!settings.enabled || !settings.projectIds.includes(projectId) || !settings.manageProjectIds?.includes(projectId)) {
      throw new StewardError(403, '请先在托管范围里允许读取和托管此项目');
    }
    const project = this.projects().find(p => p.id === projectId);
    const manageGen = this.preferences.generation(projectId, 'manage');
    if (!project || !manageGen) throw new StewardError(404, '项目不可用或托管授权已失效');
    return { project, canonical: this.canonicalDir(project.workspaceDir), manageGen };
  }

  private computeBaseline(
    workspaceDir: string,
    spec: CheckSpecJson,
    baselineSource: 'git_ref' | 'working_tree',
    baselineRef?: string,
    confirmWorkingTreeDiff?: boolean,
  ): {
    lockedFiles: string[];
    baselineSource: 'git_ref' | 'working_tree';
    baselineRef?: string;
    baselineHashes: Record<string, string>;
    baselineContents: Record<string, string>;
    isolationLevel: StewardIsolationLevel;
    definitionHash: string;
  } {
    const testFiles = [...new Set(spec.testFiles.map(normalizeRelPath))].sort();
    const extraLocked = new Set((spec.lockedFiles ?? []).map(normalizeRelPath));
    const isGit = hasGitAncestor(workspaceDir);

    // 若项目根存在 package.json / tsconfig.json，自动锁入以防通过配置篡改模块解析。
    for (const cfg of ['package.json', 'tsconfig.json']) {
      if (extraLocked.has(cfg) || testFiles.includes(cfg)) continue;
      try {
        if (baselineSource === 'git_ref' && isGit) {
          readSafeGitRefFile(workspaceDir, baselineRef || 'HEAD', cfg);
          extraLocked.add(cfg);
        } else {
          readSafeWorkspaceFile(workspaceDir, cfg);
          extraLocked.add(cfg);
        }
      } catch { /* 文件不存在时忽略 */ }
    }

    const lockedFiles = [...extraLocked].filter(f => !testFiles.includes(f)).sort();
    const allPinned = [...testFiles, ...lockedFiles];
    const baselineHashes: Record<string, string> = {};
    const baselineContents: Record<string, string> = {};
    let resolvedRef: string | undefined;

    if (baselineSource === 'git_ref') {
      if (!isGit) {
        throw new StewardError(400, '非 Git 目录无法从提交基线读取，请显式选择 working_tree 并确认');
      }
      const ref = baselineRef || 'HEAD';
      for (const file of allPinned) {
        const read = readSafeGitRefFile(workspaceDir, ref, file);
        baselineHashes[file] = read.sha256;
        baselineContents[file] = read.text;
        resolvedRef ??= read.resolvedCommit;
      }
    } else {
      const diffs: string[] = [];
      const ref = baselineRef || 'HEAD';
      for (const file of allPinned) {
        const read = readSafeWorkspaceFile(workspaceDir, file);
        baselineHashes[file] = read.sha256;
        baselineContents[file] = read.text;
        if (isGit) {
          try {
            const gitFile = readSafeGitRefFile(workspaceDir, ref, file);
            if (gitFile.sha256 !== read.sha256) diffs.push(`${file}（与 ${ref} 内容不一致）`);
          } catch {
            diffs.push(`${file}（在 ${ref} 中不存在）`);
          }
        }
      }
      if (!isGit && !confirmWorkingTreeDiff) {
        throw new StewardError(409, '非 Git 目录无法与基线提交比对，请核对检查文件内容后传 confirmWorkingTreeDiff=true 确认');
      }
      if (diffs.length && !confirmWorkingTreeDiff) {
        throw new StewardError(409, `工作区检查文件与基线存在差异，请核对后传 confirmWorkingTreeDiff=true 确认：${diffs.join('；')}`);
      }
    }

    const artifactPaths = [...new Set((spec.artifactPaths ?? []).map(normalizeRelPath))].sort();
    // 预校验产物路径不得指向符号链接或非法设备（缺失允许，运行/核对时记为 incomplete）
    for (const ap of artifactPaths) {
      hashSafeArtifactPath(workspaceDir, ap);
    }
    const isolationLevel = analyzeCheckIsolation(allPinned, baselineContents);
    const canonicalSpec = {
      adapter: 'node_test',
      isolationLevel,
      testFiles,
      lockedFiles,
      artifactPaths,
      timeoutMs: spec.timeoutMs,
      cases: spec.cases,
      baselineHashes,
    };
    const definitionHash = sha256Hex(JSON.stringify(canonicalSpec));
    return {
      lockedFiles,
      baselineSource,
      ...(resolvedRef ? { baselineRef: resolvedRef } : {}),
      baselineHashes,
      baselineContents,
      isolationLevel,
      definitionHash,
    };
  }

  list(projectId?: string): { items: StewardCheck[] } {
    this.preferences.reconcile();
    const rows = (projectId
      ? this.db.prepare(checkVisibleSql + ' AND c.project_id = ? ORDER BY c.created_at ASC, c.id').all(projectId)
      : this.db.prepare(checkVisibleSql + ' ORDER BY c.project_id, c.created_at ASC, c.id').all()) as unknown as CheckRow[];
    return { items: rows.map(r => this.present(r)) };
  }

  getRow(id: string): CheckRow {
    this.preferences.reconcile();
    const row = this.db.prepare(checkVisibleSql + ' AND c.id = ?').get(id) as unknown as CheckRow | undefined;
    if (!row) throw new StewardError(404, '没有可见的受信检查定义');
    return row;
  }

  get(id: string): StewardCheck {
    return this.present(this.getRow(id));
  }

  create(raw: unknown): StewardCheck {
    const parsed = StewardCheckCreateSchema.safeParse(raw);
    if (!parsed.success) throw new StewardError(400, parsed.error.issues[0]?.message ?? '请检查受信检查定义参数');
    const p = parsed.data;
    const { project, canonical, manageGen } = this.resolveProject(p.projectId);
    const normalizedSpec: CheckSpecJson = {
      testFiles: [...new Set(p.testFiles.map(normalizeRelPath))].sort(),
      lockedFiles: [...new Set((p.lockedFiles ?? []).map(normalizeRelPath))].sort(),
      artifactPaths: [...new Set((p.artifactPaths ?? []).map(normalizeRelPath))].sort(),
      timeoutMs: p.timeoutMs,
      cases: p.cases.map(c => ({ ...c, file: normalizeRelPath(c.file) })),
    };
    const baseline = this.computeBaseline(
      project.workspaceDir,
      normalizedSpec,
      p.baselineSource,
      p.baselineRef,
      p.confirmWorkingTreeDiff,
    );
    const finalSpec: CheckSpecJson = { ...normalizedSpec, lockedFiles: baseline.lockedFiles };
    const id = randomUUID();
    const at = new Date().toISOString();
    return this.store.runInTransaction(() => {
      const currentGen = this.preferences.generation(p.projectId, 'manage');
      if (currentGen !== manageGen) throw new StewardError(409, '项目托管授权已变更，请重试');
      this.db.prepare(`INSERT INTO steward_checks
        (id,project_id,canonical_dir,access_generation,name,adapter,isolation_level,definition_version,definition_hash,
         spec_json,baseline_hashes_json,baseline_contents_json,baseline_source,baseline_ref,pinned_at,enabled,created_at,updated_at)
        VALUES(?,?,?,?,?,?,?,1,?,?,?,?,?,?,?,1,?,?)`).run(
        id, p.projectId, canonical, manageGen, p.name, p.adapter, baseline.isolationLevel, baseline.definitionHash,
        JSON.stringify(finalSpec), JSON.stringify(baseline.baselineHashes), JSON.stringify(baseline.baselineContents),
        baseline.baselineSource, baseline.baselineRef ?? null, at, at, at,
      );
      this.store.recordStewardChanged('evidence');
      return this.get(id);
    });
  }

  patch(id: string, raw: unknown): StewardCheck {
    const parsed = StewardCheckPatchSchema.safeParse(raw);
    if (!parsed.success) throw new StewardError(400, parsed.error.issues[0]?.message ?? '请检查修改参数');
    const p = parsed.data;
    const old = this.getRow(id);
    if (old.definition_version !== p.definitionVersion) {
      throw new StewardError(409, '检查定义版本已变更，请刷新后重试');
    }
    const { project, manageGen } = this.resolveProject(old.project_id);
    const oldSpec = JSON.parse(old.spec_json) as CheckSpecJson;
    const nextSpec: CheckSpecJson = {
      testFiles: p.testFiles ? [...new Set(p.testFiles.map(normalizeRelPath))].sort() : oldSpec.testFiles,
      lockedFiles: p.lockedFiles ? [...new Set(p.lockedFiles.map(normalizeRelPath))].sort() : oldSpec.lockedFiles,
      artifactPaths: p.artifactPaths ? [...new Set(p.artifactPaths.map(normalizeRelPath))].sort() : oldSpec.artifactPaths,
      timeoutMs: p.timeoutMs ?? oldSpec.timeoutMs,
      cases: p.cases ? p.cases.map(c => ({ ...c, file: normalizeRelPath(c.file) })) : oldSpec.cases,
    };
    if (!nextSpec.cases.every(c => nextSpec.testFiles.includes(c.file))) {
      throw new StewardError(400, '必需用例所属文件必须包含在 testFiles 中');
    }
    const nextSource = p.baselineSource ?? old.baseline_source;
    const nextRef = p.baselineRef ?? (old.baseline_ref ?? undefined);
    const baselineFieldsTouched = p.testFiles !== undefined
      || p.lockedFiles !== undefined
      || p.baselineSource !== undefined
      || p.baselineRef !== undefined
      || p.confirmWorkingTreeDiff !== undefined;

    let finalSpec: CheckSpecJson;
    let baselineHashesJson: string;
    let baselineContentsJson: string;
    let baselineSource: 'git_ref' | 'working_tree';
    let baselineRef: string | null;
    let pinnedAt: string;
    let isolationLevel: StewardIsolationLevel;
    let definitionHash: string;
    const at = new Date().toISOString();

    if (baselineFieldsTouched) {
      const baseline = this.computeBaseline(
        project.workspaceDir,
        nextSpec,
        nextSource,
        nextRef,
        p.confirmWorkingTreeDiff,
      );
      finalSpec = { ...nextSpec, lockedFiles: baseline.lockedFiles };
      baselineHashesJson = JSON.stringify(baseline.baselineHashes);
      baselineContentsJson = JSON.stringify(baseline.baselineContents);
      baselineSource = baseline.baselineSource;
      baselineRef = baseline.baselineRef ?? null;
      pinnedAt = at;
      isolationLevel = baseline.isolationLevel;
      definitionHash = baseline.definitionHash;
    } else {
      // 仅改名称/启停/超时/产物/用例时绝不重新读取工作区文件或重新固定基线，防被篡改代码静默洗白。
      // 仅当本次请求显式修改 artifactPaths 时才校验产物路径，避免产物目录含软链时无法停用或改名检查。
      if (p.artifactPaths !== undefined) {
        for (const ap of nextSpec.artifactPaths) hashSafeArtifactPath(project.workspaceDir, ap);
      }
      finalSpec = nextSpec;
      baselineHashesJson = old.baseline_hashes_json;
      baselineContentsJson = old.baseline_contents_json;
      baselineSource = old.baseline_source;
      baselineRef = old.baseline_ref;
      pinnedAt = old.pinned_at;
      isolationLevel = old.isolation_level;
      const canonicalSpec = {
        adapter: 'node_test',
        isolationLevel,
        testFiles: finalSpec.testFiles,
        lockedFiles: finalSpec.lockedFiles,
        artifactPaths: finalSpec.artifactPaths,
        timeoutMs: finalSpec.timeoutMs,
        cases: finalSpec.cases,
        baselineHashes: JSON.parse(baselineHashesJson) as Record<string, string>,
      };
      definitionHash = sha256Hex(JSON.stringify(canonicalSpec));
    }

    return this.store.runInTransaction(() => {
      const fresh = this.getRow(id);
      if (fresh.definition_version !== p.definitionVersion || fresh.access_generation !== manageGen) {
        throw new StewardError(409, '检查定义或托管授权已变更，请刷新后重试');
      }
      this.db.prepare(`UPDATE steward_checks SET
        name=?, isolation_level=?, definition_version=definition_version+1, definition_hash=?,
        spec_json=?, baseline_hashes_json=?, baseline_contents_json=?, baseline_source=?, baseline_ref=?,
        pinned_at=?, enabled=?, updated_at=? WHERE id=?`).run(
        p.name ?? fresh.name,
        isolationLevel,
        definitionHash,
        JSON.stringify(finalSpec),
        baselineHashesJson,
        baselineContentsJson,
        baselineSource,
        baselineRef,
        pinnedAt,
        Number(p.enabled ?? Boolean(fresh.enabled)),
        at,
        id,
      );
      this.store.recordStewardChanged('evidence');
      return this.get(id);
    });
  }

  remove(id: string): { deleted: true } {
    this.getRow(id);
    return this.store.runInTransaction(() => {
      this.db.prepare('DELETE FROM steward_checks WHERE id = ?').run(id);
      this.store.recordStewardChanged('evidence');
      return { deleted: true as const };
    });
  }

  listRequirements(mandateId: string, revision: number): StewardRequirement[] {
    const rows = this.db.prepare(`SELECT id,mandate_id AS mandateId,mandate_revision AS mandateRevision,
      sort_order AS sortOrder,label,kind,check_id AS checkId,case_id AS caseId,created_at AS createdAt
      FROM steward_requirements WHERE mandate_id=? AND mandate_revision=? ORDER BY sort_order ASC, id`).all(mandateId, revision) as Array<Record<string, unknown>>;
    return rows.map(r => ({
      id: String(r.id),
      mandateId: String(r.mandateId),
      mandateRevision: Number(r.mandateRevision),
      sortOrder: Number(r.sortOrder),
      label: String(r.label),
      kind: r.kind as 'objective' | 'subjective',
      ...(r.checkId ? { checkId: String(r.checkId) } : {}),
      ...(r.caseId ? { caseId: String(r.caseId) } : {}),
      createdAt: String(r.createdAt),
    }));
  }

  setRequirements(mandateId: string, raw: unknown): { items: StewardRequirement[] } {
    const parsed = StewardRequirementsPutSchema.safeParse(raw);
    if (!parsed.success) throw new StewardError(400, parsed.error.issues[0]?.message ?? '请检查逐条要求参数');
    const p = parsed.data;
    this.preferences.reconcile();
    return this.store.runInTransaction(() => {
      const m = this.db.prepare(`SELECT m.id,m.project_id,m.epoch,m.revision,m.state
        FROM steward_mandates m
        JOIN steward_access a ON a.generation=m.generation AND a.purpose='manage' AND a.project_id=m.project_id
        JOIN steward_access r ON r.project_id=m.project_id AND r.purpose='read'
        WHERE (SELECT enabled FROM steward_settings)=1 AND m.id=?`).get(mandateId) as Record<string, unknown> | undefined;
      if (!m) throw new StewardError(404, '没有可见的托管记录');
      if (m.state === 'released' || Number(m.epoch) !== p.epoch || Number(m.revision) !== p.revision) {
        throw new StewardError(409, '托管状态或约定版本已变更，请刷新后重试');
      }
      const projectId = String(m.project_id);
      const projectChecks = new Map(this.list(projectId).items.map(c => [c.id, c]));
      const seenIds = new Set<string>();
      for (const item of p.items) {
        if (item.id) {
          if (seenIds.has(item.id)) throw new StewardError(400, '要求 ID 不能重复');
          const clash = this.db.prepare('SELECT mandate_id, mandate_revision FROM steward_requirements WHERE id=?').get(item.id) as Record<string, unknown> | undefined;
          if (clash && (String(clash.mandate_id) !== mandateId || Number(clash.mandate_revision) !== p.revision)) {
            throw new StewardError(400, `要求 ID 已被其他托管或旧约定版本占用，请使用新 ID 或留空自动生成：${item.id}`);
          }
          seenIds.add(item.id);
        }
        if (item.kind === 'subjective' && (item.checkId || item.caseId)) {
          throw new StewardError(400, '主观要求不能绑定自动检查用例');
        }
        if ((item.checkId && !item.caseId) || (!item.checkId && item.caseId)) {
          throw new StewardError(400, '绑定检查时必须同时指定 checkId 与 caseId');
        }
        if (item.checkId && item.caseId) {
          const check = projectChecks.get(item.checkId);
          if (!check) throw new StewardError(400, `检查不属于当前项目或不可用：${item.checkId}`);
          if (!check.cases.some(c => c.id === item.caseId)) {
            throw new StewardError(400, `检查「${check.name}」中不存在用例：${item.caseId}`);
          }
        }
      }
      const at = new Date().toISOString();
      this.db.prepare('DELETE FROM steward_requirements WHERE mandate_id=? AND mandate_revision=?').run(mandateId, p.revision);
      const insert = this.db.prepare(`INSERT INTO steward_requirements
        (id,mandate_id,mandate_revision,sort_order,label,kind,check_id,case_id,created_at) VALUES(?,?,?,?,?,?,?,?,?)`);
      p.items.forEach((item, idx) => {
        insert.run(item.id ?? randomUUID(), mandateId, p.revision, idx + 1, item.label, item.kind,
          item.checkId ?? null, item.caseId ?? null, at);
      });
      this.store.recordStewardChanged('evidence');
      return { items: this.listRequirements(mandateId, p.revision) };
    });
  }
}
