/**
 * 驾驶舱本地优先项目运行时注册表（LP-01）。
 *
 * 职责：
 * - 统一合并静态配置（config/task-center.json）与 SQLite `local_projects` 表；
 * - 支持运行中免重启热添加、别名重命名、拖拽排序、Worktree 钩子覆写、重定位与软移除/同路径恢复；
 * - 向上游（HTTP API、AgentRegistry、TaskScheduler、RetentionService、LocalSkillCatalog）提供实时一致的项目视图；
 * - 每次变更后自动广播 SSE `cockpit.projects.updated` 事件并通知进程内订阅者。
 */
import { createHash } from 'node:crypto';
import { existsSync, realpathSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { isLocalCockpitProject, type ProjectConfig } from './config.js';
import type { CockpitProjectsEventAction, TaskStore } from './store.js';
import { revokeStewardRead } from './steward/settings.js';

export type ProjectOrigin = 'cockpit' | 'config';

export interface LocalProjectRow {
  id: string;
  workspaceDir: string;
  canonicalDir: string;
  name: string;
  customName: boolean;
  sortOrder: number;
  worktreeSetupCommand?: string;
  worktreeCleanupCommand?: string;
  source: ProjectOrigin;
  hiddenAt?: string;
  createdAt: string;
  updatedAt: string;
}

export interface ProjectChangeEvent {
  action: CockpitProjectsEventAction;
  projectIds: string[];
}

export interface AddLocalProjectResult {
  status: 'added' | 'restored' | 'existing';
  project: ProjectConfig;
}

export interface UpdateLocalProjectPatch {
  /** 自定义别名；传 null 或空字符串恢复目录默认名 */
  name?: string | null;
  /** 重新定位的新绝对目录路径 */
  workspaceDir?: string;
  /** 热更新 Worktree 生命周期钩子；字段传 null 或空字符串表示清除 */
  worktree?: {
    setupCommand?: string | null;
    cleanupCommand?: string | null;
  };
}

export interface ProjectRegistryOptions {
  db: DatabaseSync;
  staticProjects: readonly ProjectConfig[];
  /** 热添加本地项目的默认并发上限（跟随 concurrency.global，不套用旧默认值 1） */
  defaultConcurrency: number;
  /** 可选的静态配置初始置顶项目（config.local.projectId），仅用于未落库静态项目的初始顺序 */
  preferredProjectId?: string;
  /** 可选事件存储；提供后每次变更自动记录 SSE `cockpit.projects.updated` */
  store?: Pick<TaskStore, 'recordCockpitProjectsUpdated'> & Partial<Pick<TaskStore, 'runInTransaction' | 'recordStewardSettingsUpdated'>>;
  now?: () => number;
}

export class ProjectRegistryError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
    this.name = 'ProjectRegistryError';
  }
}

const VALID_PROJECT_ID = /^[a-z0-9][a-z0-9-]{0,63}$/;
const MAX_NAME_LENGTH = 100;
const MAX_HOOK_LENGTH = 2_000;
const DEFAULT_EGRESS_ALLOW = ['registry.npmjs.org', 'pypi.org', 'files.pythonhosted.org'];
const ORDER_STEP = 10;

interface RawLocalProjectRow {
  id: string;
  workspace_dir: string;
  canonical_dir: string;
  name: string;
  custom_name: number;
  sort_order: number;
  worktree_setup_command: string | null;
  worktree_cleanup_command: string | null;
  source: string;
  hidden_at: string | null;
  created_at: string;
  updated_at: string;
}

/**
 * 将目录路径解析为规范化物理路径（realpath）。
 * 目录尚未存在或已被删除时，按最近已存在的祖先 realpath 展开，确保 macOS `/var` 等软链别名一致。
 */
export function canonicalizeDirectory(dirPath: string): string {
  const resolved = resolve(dirPath);
  try {
    if (existsSync(resolved)) return realpathSync(resolved);
  } catch {
    // 退回到祖先路径展开
  }
  let cursor = resolved;
  const tail: string[] = [];
  while (!existsSync(cursor)) {
    const parent = dirname(cursor);
    if (parent === cursor) break;
    tail.unshift(basename(cursor));
    cursor = parent;
  }
  let base = cursor;
  try {
    if (existsSync(cursor)) base = realpathSync(cursor);
  } catch {
    base = cursor;
  }
  return tail.length ? join(base, ...tail) : base;
}

/** 根据目录名与规范路径生成 URL / Worktree 路径安全的唯一内部 projectId */
export function generateProjectId(baseName: string, canonicalDir: string, usedIds: ReadonlySet<string>): string {
  const slug = baseName
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48)
    .replace(/-+$/, '');
  if (slug && VALID_PROJECT_ID.test(slug) && !usedIds.has(slug)) {
    return slug;
  }
  const hash = createHash('sha256').update(canonicalDir).digest('hex').slice(0, 6);
  const base = slug ? `${slug.slice(0, 56).replace(/-+$/, '')}-${hash}` : `project-${hash}`;
  if (VALID_PROJECT_ID.test(base) && !usedIds.has(base)) {
    return base;
  }
  for (let suffix = 2; suffix < 10_000; suffix++) {
    const candidate = `${base.slice(0, 63 - String(suffix).length - 1).replace(/-+$/, '')}-${suffix}`;
    if (VALID_PROJECT_ID.test(candidate) && !usedIds.has(candidate)) {
      return candidate;
    }
  }
  throw new ProjectRegistryError(500, '无法生成唯一的项目标识');
}

function defaultDisplayNameForPath(resolvedDir: string): string {
  const base = basename(resolvedDir).trim();
  return base || resolvedDir;
}

function sanitizeOptionalName(value: string | null | undefined): string | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  if (trimmed.length > MAX_NAME_LENGTH) {
    throw new ProjectRegistryError(400, `项目名称不能超过 ${MAX_NAME_LENGTH} 个字符`);
  }
  return trimmed;
}

function sanitizeOptionalHook(value: string | null | undefined, label: string): string | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  if (trimmed.length > MAX_HOOK_LENGTH) {
    throw new ProjectRegistryError(400, `${label}不能超过 ${MAX_HOOK_LENGTH} 个字符`);
  }
  return trimmed;
}

function parseRow(raw: RawLocalProjectRow): LocalProjectRow {
  return {
    id: raw.id,
    workspaceDir: raw.workspace_dir,
    canonicalDir: raw.canonical_dir,
    name: raw.name,
    customName: raw.custom_name !== 0,
    sortOrder: raw.sort_order,
    ...(raw.worktree_setup_command ? { worktreeSetupCommand: raw.worktree_setup_command } : {}),
    ...(raw.worktree_cleanup_command ? { worktreeCleanupCommand: raw.worktree_cleanup_command } : {}),
    source: raw.source === 'config' ? 'config' : 'cockpit',
    ...(raw.hidden_at ? { hiddenAt: raw.hidden_at } : {}),
    createdAt: raw.created_at,
    updatedAt: raw.updated_at,
  };
}

function buildWorktreeField(setupCommand?: string, cleanupCommand?: string): ProjectConfig['worktree'] {
  if (!setupCommand && !cleanupCommand) return undefined;
  return {
    ...(setupCommand ? { setupCommand } : {}),
    ...(cleanupCommand ? { cleanupCommand } : {}),
  };
}

function cockpitRowToProjectConfig(row: LocalProjectRow, defaultConcurrency: number): ProjectConfig {
  const worktree = buildWorktreeField(row.worktreeSetupCommand, row.worktreeCleanupCommand);
  return {
    id: row.id,
    name: row.name,
    workspaceDir: row.workspaceDir,
    origin: 'cockpit',
    customName: row.customName,
    maxConcurrency: Math.max(1, defaultConcurrency),
    models: {},
    baseRef: 'HEAD',
    egress: { allow: [...DEFAULT_EGRESS_ALLOW] },
    delivery: {},
    ci: { pollIntervalMs: 15_000, timeoutMs: 30 * 60_000, noChecksGraceMs: 2 * 60_000 },
    limits: { silentTimeoutMs: 10 * 60_000, maxDurationMs: 60 * 60_000 },
    ...(worktree ? { worktree } : {}),
  };
}

function mergeStaticWithRow(staticProject: ProjectConfig, row: LocalProjectRow | undefined): ProjectConfig {
  if (!row) {
    return { ...staticProject, origin: 'config', customName: false };
  }
  const worktree = buildWorktreeField(row.worktreeSetupCommand, row.worktreeCleanupCommand);
  const { worktree: _oldWorktree, ...rest } = staticProject;
  return {
    ...rest,
    workspaceDir: row.workspaceDir,
    name: row.name,
    origin: 'config',
    customName: row.customName,
    ...(worktree ? { worktree } : {}),
  };
}

interface InternalEntry {
  project: ProjectConfig;
  canonicalDir?: string;
  sortOrder: number;
  createdAt: string;
  hidden: boolean;
  isCockpitLocal: boolean;
  row?: LocalProjectRow;
  staticProject?: ProjectConfig;
}

export class ProjectRegistry {
  private readonly db: DatabaseSync;
  private readonly staticProjects: readonly ProjectConfig[];
  private readonly staticInitialOrder: ReadonlyMap<string, number>;
  private readonly defaultConcurrency: number;
  private readonly store?: ProjectRegistryOptions['store'];
  private readonly now: () => number;
  private readonly listeners = new Set<(event: ProjectChangeEvent) => void>();

  private rowsById = new Map<string, LocalProjectRow>();
  private entriesById = new Map<string, InternalEntry>();
  private cachedVisibleCockpit: ProjectConfig[] = [];
  private cachedAllActive: ProjectConfig[] = [];
  private cachedAllIncludingHidden: ProjectConfig[] = [];

  constructor(options: ProjectRegistryOptions) {
    this.db = options.db;
    this.staticProjects = [...options.staticProjects];
    this.defaultConcurrency = Math.max(1, Math.trunc(options.defaultConcurrency) || 1);
    this.store = options.store;
    this.now = options.now ?? Date.now;

    // 静态本机项目的初始排序：保留 local.projectId 首次置顶兼容性，其余按配置顺序递增
    const staticLocal = this.staticProjects.filter(isLocalCockpitProject);
    const preferred = options.preferredProjectId
      ? staticLocal.find(project => project.id === options.preferredProjectId)
      : undefined;
    const orderedStatic = preferred
      ? [preferred, ...staticLocal.filter(project => project !== preferred)]
      : staticLocal;
    const initialOrder = new Map<string, number>();
    orderedStatic.forEach((project, index) => {
      initialOrder.set(project.id, index * ORDER_STEP);
    });
    this.staticInitialOrder = initialOrder;

    this.reload();
  }

  /** 从 SQLite 重新加载并与静态配置合并，刷新全部只读视图 */
  reload(): void {
    const rawRows = this.db.prepare(`
      SELECT id, workspace_dir, canonical_dir, name, custom_name, sort_order,
             worktree_setup_command, worktree_cleanup_command, source, hidden_at,
             created_at, updated_at
      FROM local_projects
    `).all() as unknown as RawLocalProjectRow[];

    const rowsById = new Map<string, LocalProjectRow>();
    for (const raw of rawRows) {
      const row = parseRow(raw);
      rowsById.set(row.id, row);
    }

    const entriesById = new Map<string, InternalEntry>();

    // 1. 静态配置项目（含本机项目与自动克隆项目）
    for (const staticProject of this.staticProjects) {
      const local = isLocalCockpitProject(staticProject);
      if (!local) {
        entriesById.set(staticProject.id, {
          project: { ...staticProject, origin: 'config', customName: false },
          sortOrder: Number.MAX_SAFE_INTEGER,
          createdAt: '',
          hidden: false,
          isCockpitLocal: false,
          staticProject,
        });
        continue;
      }
      const row = rowsById.get(staticProject.id);
      const merged = mergeStaticWithRow(staticProject, row);
      const canonicalDir = row?.canonicalDir ?? canonicalizeDirectory(merged.workspaceDir);
      entriesById.set(staticProject.id, {
        project: merged,
        canonicalDir,
        sortOrder: row ? row.sortOrder : (this.staticInitialOrder.get(staticProject.id) ?? 0),
        createdAt: row?.createdAt ?? '',
        hidden: Boolean(row?.hiddenAt),
        isCockpitLocal: true,
        row,
        staticProject,
      });
    }

    // 2. 运行时热添加的驾驶舱本地项目
    for (const row of rowsById.values()) {
      if (entriesById.has(row.id)) continue;
      if (row.source === 'config') {
        // 静态配置中已移除该项目：若仍可见则不自动伪造为 cockpit 项，保留只读映射以兼容历史查询
        entriesById.set(row.id, {
          project: cockpitRowToProjectConfig(row, this.defaultConcurrency),
          canonicalDir: row.canonicalDir,
          sortOrder: row.sortOrder,
          createdAt: row.createdAt,
          hidden: true,
          isCockpitLocal: true,
          row,
        });
        continue;
      }
      entriesById.set(row.id, {
        project: cockpitRowToProjectConfig(row, this.defaultConcurrency),
        canonicalDir: row.canonicalDir,
        sortOrder: row.sortOrder,
        createdAt: row.createdAt,
        hidden: Boolean(row.hiddenAt),
        isCockpitLocal: true,
        row,
      });
    }

    const visibleCockpitEntries = [...entriesById.values()]
      .filter(entry => entry.isCockpitLocal && !entry.hidden)
      .sort((a, b) => a.sortOrder - b.sortOrder || a.createdAt.localeCompare(b.createdAt) || a.project.id.localeCompare(b.project.id));

    const managedEntries = [...entriesById.values()].filter(entry => !entry.isCockpitLocal);
    const hiddenLocalEntries = [...entriesById.values()].filter(entry => entry.isCockpitLocal && entry.hidden);

    this.rowsById = rowsById;
    this.entriesById = entriesById;
    this.cachedVisibleCockpit = visibleCockpitEntries.map(entry => entry.project);
    this.cachedAllActive = [
      ...visibleCockpitEntries.map(entry => entry.project),
      ...managedEntries.map(entry => entry.project),
    ];
    this.cachedAllIncludingHidden = [
      ...this.cachedAllActive,
      ...hiddenLocalEntries.map(entry => entry.project),
    ];
  }

  /** 当前可见的驾驶舱本地项目（按用户排序；0 项目时返回空数组） */
  activeCockpitProjects(): ProjectConfig[] {
    return [...this.cachedVisibleCockpit];
  }

  /** 当前置顶的默认驾驶舱项目 id（0 项目时为 undefined） */
  defaultCockpitProjectId(): string | undefined {
    return this.cachedVisibleCockpit[0]?.id;
  }

  /** 所有当前活跃项目（可见驾驶舱本机项目 + 工厂自动克隆项目） */
  allProjects(): ProjectConfig[] {
    return [...this.cachedAllActive];
  }

  /** 包含已软移除本地项目的全量只读映射（用于历史会话、已卸载 Diff 与清理任务） */
  allProjectsIncludingHidden(): ProjectConfig[] {
    return [...this.cachedAllIncludingHidden];
  }

  /** 查询当前活跃项目（已软移除的返回 undefined） */
  getById(id: string): ProjectConfig | undefined {
    const entry = this.entriesById.get(id);
    if (!entry || entry.hidden) return undefined;
    return entry.project;
  }

  /** 查询任意项目（包含已软移除的本地项目） */
  getByIdIncludingHidden(id: string): ProjectConfig | undefined {
    return this.entriesById.get(id)?.project;
  }

  /** 查询 SQLite 中保存的本地项目记录（未落库的静态项目返回 undefined） */
  getRecord(id: string): LocalProjectRow | undefined {
    return this.rowsById.get(id);
  }

  /** 按规范化物理路径查找已有项目（含软移除项，用于去重与恢复） */
  findByCanonicalDir(dirPath: string): { project: ProjectConfig; hidden: boolean } | undefined {
    const canonical = canonicalizeDirectory(dirPath);
    for (const entry of this.entriesById.values()) {
      if (!entry.isCockpitLocal) continue;
      if (entry.canonicalDir === canonical) {
        return { project: entry.project, hidden: entry.hidden };
      }
    }
    return undefined;
  }

  /** 订阅运行时项目列表变更；返回取消订阅函数 */
  subscribe(listener: (event: ProjectChangeEvent) => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  /**
   * 热添加一个本地文件夹为驾驶舱项目：
   * - 同规范路径已存在且可见 → 返回 existing（不写库、不发事件）；
   * - 同规范路径曾软移除 → 恢复显示并置顶，返回 restored（复用原 projectId 保留历史）；
   * - 新路径 → 生成唯一 slug 置顶落库，返回 added。
   */
  addLocalProject(workspaceDir: string, options?: { name?: string }): AddLocalProjectResult {
    const trimmedDir = workspaceDir.trim();
    if (!trimmedDir) throw new ProjectRegistryError(400, '本地项目目录不能为空');
    const resolvedDir = resolve(trimmedDir);
    const canonicalDir = canonicalizeDirectory(resolvedDir);
    const at = new Date(this.now()).toISOString();

    const matched = this.findEntryByCanonicalDir(canonicalDir);
    if (matched) {
      if (!matched.hidden) {
        return { status: 'existing', project: matched.project };
      }
      const topOrder = this.nextTopSortOrder();
      const restoredSource: ProjectOrigin = matched.staticProject ? 'config' : 'cockpit';
      this.inTransaction(() => {
        if (matched.row) {
          this.db.prepare(`
            UPDATE local_projects
            SET hidden_at = NULL, source = ?, workspace_dir = ?, canonical_dir = ?, sort_order = ?, updated_at = ?
            WHERE id = ?
          `).run(restoredSource, resolvedDir, canonicalDir, topOrder, at, matched.project.id);
        } else if (matched.staticProject) {
          this.insertStaticMaterializedRow(matched.staticProject, {
            workspaceDir: resolvedDir,
            canonicalDir,
            sortOrder: topOrder,
            hiddenAt: null,
            at,
          });
        }
      });
      this.reload();
      this.emit({ action: 'restored', projectIds: [matched.project.id] });
      return { status: 'restored', project: this.getById(matched.project.id)! };
    }

    const customName = sanitizeOptionalName(options?.name);
    const displayName = customName ?? defaultDisplayNameForPath(resolvedDir);
    const usedIds = new Set<string>([...this.entriesById.keys(), ...this.rowsById.keys()]);
    const id = generateProjectId(defaultDisplayNameForPath(resolvedDir), canonicalDir, usedIds);
    const topOrder = this.nextTopSortOrder();

    this.inTransaction(() => {
      this.db.prepare(`
        INSERT INTO local_projects (
          id, workspace_dir, canonical_dir, name, custom_name, sort_order,
          worktree_setup_command, worktree_cleanup_command, source, hidden_at,
          created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, NULL, NULL, 'cockpit', NULL, ?, ?)
      `).run(id, resolvedDir, canonicalDir, displayName, customName ? 1 : 0, topOrder, at, at);
    });
    this.reload();
    this.emit({ action: 'added', projectIds: [id] });
    return { status: 'added', project: this.getById(id)! };
  }

  /** 热更新本地项目别名、Worktree 生命周期钩子或重新定位目录（免重启核心） */
  updateProject(projectId: string, patch: UpdateLocalProjectPatch): ProjectConfig {
    const entry = this.entriesById.get(projectId);
    if (!entry || !entry.isCockpitLocal || entry.hidden) {
      throw new ProjectRegistryError(404, `驾驶舱本地项目不存在：${projectId}`);
    }
    const at = new Date(this.now()).toISOString();
    const nextNameInput = sanitizeOptionalName(patch.name);
    const nextSetup = sanitizeOptionalHook(patch.worktree?.setupCommand, 'Worktree 准备命令');
    const nextCleanup = sanitizeOptionalHook(patch.worktree?.cleanupCommand, 'Worktree 清理命令');

    let nextWorkspaceDir = entry.project.workspaceDir;
    let nextCanonicalDir = entry.canonicalDir ?? canonicalizeDirectory(nextWorkspaceDir);
    if (patch.workspaceDir !== undefined) {
      const trimmed = patch.workspaceDir.trim();
      if (!trimmed) throw new ProjectRegistryError(400, '本地项目目录不能为空');
      nextWorkspaceDir = resolve(trimmed);
      nextCanonicalDir = canonicalizeDirectory(nextWorkspaceDir);
      const conflict = this.findEntryByCanonicalDir(nextCanonicalDir);
      if (conflict && conflict.project.id !== projectId) {
        throw new ProjectRegistryError(409, `该目录已关联到其他项目（${conflict.project.name}）`);
      }
    }

    let nextCustomName = Boolean(entry.row?.customName);
    let nextName = entry.project.name;
    if (nextNameInput !== undefined) {
      if (nextNameInput === null) {
        nextCustomName = false;
        nextName = entry.staticProject && patch.workspaceDir === undefined
          ? entry.staticProject.name
          : defaultDisplayNameForPath(nextWorkspaceDir);
      } else {
        nextCustomName = true;
        nextName = nextNameInput;
      }
    } else if (patch.workspaceDir !== undefined && !nextCustomName) {
      nextName = defaultDisplayNameForPath(nextWorkspaceDir);
    }

    const baseSetup = entry.row
      ? (entry.row.worktreeSetupCommand ?? null)
      : (entry.staticProject?.worktree?.setupCommand ?? null);
    const baseCleanup = entry.row
      ? (entry.row.worktreeCleanupCommand ?? null)
      : (entry.staticProject?.worktree?.cleanupCommand ?? null);
    const finalSetup = nextSetup === undefined ? baseSetup : nextSetup;
    const finalCleanup = nextCleanup === undefined ? baseCleanup : nextCleanup;

    this.inTransaction(() => {
      if (entry.canonicalDir !== nextCanonicalDir) this.revokeRead(projectId);
      if (entry.row) {
        this.db.prepare(`
          UPDATE local_projects
          SET workspace_dir = ?, canonical_dir = ?, name = ?, custom_name = ?,
              worktree_setup_command = ?, worktree_cleanup_command = ?, updated_at = ?
          WHERE id = ?
        `).run(nextWorkspaceDir, nextCanonicalDir, nextName, nextCustomName ? 1 : 0, finalSetup, finalCleanup, at, projectId);
      } else if (entry.staticProject) {
        this.insertStaticMaterializedRow(entry.staticProject, {
          workspaceDir: nextWorkspaceDir,
          canonicalDir: nextCanonicalDir,
          name: nextName,
          customName: nextCustomName,
          sortOrder: entry.sortOrder,
          worktreeSetupCommand: finalSetup,
          worktreeCleanupCommand: finalCleanup,
          hiddenAt: null,
          at,
        });
      }
    });

    this.reload();
    this.emit({ action: 'updated', projectIds: [projectId] });
    return this.getById(projectId)!;
  }

  /** 持久化侧栏拖拽排序；未列出的其他可见项目按原相对顺序顺延排在末尾 */
  reorderProjects(projectIds: readonly string[]): ProjectConfig[] {
    const visible = this.cachedVisibleCockpit;
    const visibleIds = new Set(visible.map(project => project.id));
    const orderedIds: string[] = [];
    const seen = new Set<string>();
    for (const id of projectIds) {
      if (visibleIds.has(id) && !seen.has(id)) {
        seen.add(id);
        orderedIds.push(id);
      }
    }
    for (const project of visible) {
      if (!seen.has(project.id)) {
        seen.add(project.id);
        orderedIds.push(project.id);
      }
    }
    const at = new Date(this.now()).toISOString();
    this.inTransaction(() => {
      orderedIds.forEach((id, index) => {
        const sortOrder = index * ORDER_STEP;
        const entry = this.entriesById.get(id)!;
        if (entry.row) {
          this.db.prepare('UPDATE local_projects SET sort_order = ?, updated_at = ? WHERE id = ?')
            .run(sortOrder, at, id);
        } else if (entry.staticProject) {
          this.insertStaticMaterializedRow(entry.staticProject, { sortOrder, hiddenAt: null, at });
        }
      });
    });

    this.reload();
    this.emit({ action: 'reordered', projectIds: orderedIds });
    return this.activeCockpitProjects();
  }

  /** 软移除（隐藏）本地项目：不删源码、保留历史，同路径重新添加时自动恢复 */
  hideProject(projectId: string): ProjectConfig {
    const entry = this.entriesById.get(projectId);
    if (!entry || !entry.isCockpitLocal || entry.hidden) {
      throw new ProjectRegistryError(404, `驾驶舱本地项目不存在：${projectId}`);
    }
    const at = new Date(this.now()).toISOString();
    this.inTransaction(() => {
      this.revokeRead(projectId);
      if (entry.row) {
        this.db.prepare('UPDATE local_projects SET hidden_at = ?, updated_at = ? WHERE id = ?')
          .run(at, at, projectId);
      } else if (entry.staticProject) {
        this.insertStaticMaterializedRow(entry.staticProject, {
          sortOrder: entry.sortOrder,
          hiddenAt: at,
          at,
        });
      }
    });

    const removed = entry.project;
    this.reload();
    this.emit({ action: 'removed', projectIds: [projectId] });
    return removed;
  }

  private findEntryByCanonicalDir(canonicalDir: string): InternalEntry | undefined {
    for (const entry of this.entriesById.values()) {
      if (entry.isCockpitLocal && entry.canonicalDir === canonicalDir) {
        return entry;
      }
    }
    return undefined;
  }

  private nextTopSortOrder(): number {
    let minOrder: number | undefined;
    for (const entry of this.entriesById.values()) {
      if (!entry.isCockpitLocal || entry.hidden) continue;
      if (minOrder === undefined || entry.sortOrder < minOrder) {
        minOrder = entry.sortOrder;
      }
    }
    return minOrder === undefined ? 0 : minOrder - ORDER_STEP;
  }

  private insertStaticMaterializedRow(
    staticProject: ProjectConfig,
    overrides: {
      workspaceDir?: string;
      canonicalDir?: string;
      name?: string;
      customName?: boolean;
      sortOrder: number;
      worktreeSetupCommand?: string | null;
      worktreeCleanupCommand?: string | null;
      hiddenAt: string | null;
      at: string;
    },
  ): void {
    const workspaceDir = overrides.workspaceDir ?? staticProject.workspaceDir;
    const canonicalDir = overrides.canonicalDir ?? canonicalizeDirectory(workspaceDir);
    const name = overrides.name ?? staticProject.name;
    const customName = overrides.customName ? 1 : 0;
    const setupCommand = overrides.worktreeSetupCommand !== undefined
      ? overrides.worktreeSetupCommand
      : (staticProject.worktree?.setupCommand ?? null);
    const cleanupCommand = overrides.worktreeCleanupCommand !== undefined
      ? overrides.worktreeCleanupCommand
      : (staticProject.worktree?.cleanupCommand ?? null);
    this.db.prepare(`
      INSERT INTO local_projects (
        id, workspace_dir, canonical_dir, name, custom_name, sort_order,
        worktree_setup_command, worktree_cleanup_command, source, hidden_at,
        created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'config', ?, ?, ?)
    `).run(
      staticProject.id,
      workspaceDir,
      canonicalDir,
      name,
      customName,
      overrides.sortOrder,
      setupCommand,
      cleanupCommand,
      overrides.hiddenAt,
      overrides.at,
      overrides.at,
    );
  }

  private revokeRead(projectId: string): void {
    revokeStewardRead(this.db, projectId, version => this.store?.recordStewardSettingsUpdated?.(version));
  }

  private inTransaction(work: () => void): void {
    if (this.store?.runInTransaction) return this.store.runInTransaction(work);
    this.db.exec('BEGIN IMMEDIATE');
    try {
      work();
      this.db.exec('COMMIT');
    } catch (error) {
      try { this.db.exec('ROLLBACK'); } catch { /* ignore */ }
      throw error;
    }
  }

  private emit(event: ProjectChangeEvent): void {
    this.store?.recordCockpitProjectsUpdated(event.action, event.projectIds);
    for (const listener of [...this.listeners]) {
      try {
        listener(event);
      } catch {
        // 单个订阅者异常不阻断其他订阅者与变更结果
      }
    }
  }
}
