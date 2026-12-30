/** 只给侧栏的工作区展示数据。建会话、清理、审批等操作仍自行核对真实仓库。 */
import { existsSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import type { ProjectConfig } from './config.js';
import { readGit, type LocalWorktreeManager, type ProjectGitInfo } from './local-worktrees.js';
import type { StageTask, TaskStore } from './store.js';

interface Projection {
  workspaceDir: string;
  git: ProjectGitInfo;
  legacyCleanupCount?: number;
  inspectedAt: number;
  refreshing?: boolean;
}

interface Inventory {
  git: ProjectGitInfo;
  legacyBranches: string[];
  flat: number;
  orphans: string[];
}

type BranchRecord = { branch?: string; userBranch?: string };

function commonPath(dir: string, raw: string): string {
  return realpathSync(isAbsolute(raw) ? raw : join(dir, raw));
}

async function inspect(worktrees: LocalWorktreeManager, dir: string): Promise<{
  git: ProjectGitInfo; common?: string; legacyBranches: string[];
}> {
  let pathExists = false;
  try { pathExists = Boolean(dir) && statSync(dir).isDirectory(); }
  catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== 'ENOENT' && code !== 'ENOTDIR') throw error;
  }
  const empty = { git: { pathExists, isGitRepo: false, branches: [] }, legacyBranches: [] };
  if (!pathExists) return empty;
  const real = realpathSync(dir);
  const root = await readGit(real, 'rev-parse', '--is-inside-work-tree', '--show-toplevel', '--git-common-dir');
  if (root === 'false') return empty;
  if (!root?.startsWith('true\n')) throw new Error('Git 仓库盘点未完成');
  const lines = root.split('\n');
  const top = lines.length === 3 ? lines[1] : await readGit(real, 'rev-parse', '--show-toplevel');
  const common = lines.length === 3 ? lines[2] : await readGit(real, 'rev-parse', '--git-common-dir');
  const listing = await readGit(real, 'for-each-ref', '--sort=-committerdate', '--format=B%(HEAD)%09%(objectname)%09%(refname:short)%09%(refname:strip=2)', 'refs/heads');
  if (listing === undefined) throw new Error('分支盘点未完成');
  const rows = listing ? listing.split('\n').map(line => line.split('\t')) : [];
  const active = rows.find(([marker]) => marker === 'B*');
  const current = active?.[3] ?? await readGit(real, 'branch', '--show-current');
  const head = active?.[1] ?? await readGit(real, 'rev-parse', '--verify', '--quiet', 'HEAD^{commit}');
  const refs = rows.map(row => row[2]).join('\n');
  const remotes = (await readGit(real, 'remote'))?.split('\n');
  const remote = remotes?.includes('origin') ? 'origin' : remotes?.[0];
  const url = remote ? await readGit(real, 'remote', 'get-url', remote) : undefined;
  if (current === undefined) throw new Error('分支盘点未完成');
  return {
    git: worktrees.projectGitInfo(real, top, current || undefined, head || undefined, refs, url),
    common: common ? commonPath(real, common) : undefined,
    legacyBranches: refs.split('\n').filter(name => name.startsWith('agent-os/') && name !== current),
  };
}

async function inventory(
  worktrees: LocalWorktreeManager, worktreeDir: string, project: ProjectConfig, projects: readonly ProjectConfig[],
): Promise<Inventory> {
  const { git, common, legacyBranches } = await inspect(worktrees, project.workspaceDir);
  let flat = 0;
  const orphans: string[] = [];
  if (existsSync(worktreeDir)) {
    const root = realpathSync(worktreeDir);
    const folder = join(root, project.id);
    if (existsSync(folder)) {
      for (const entry of readdirSync(folder, { withFileTypes: true })) if (entry.isDirectory()) orphans.push(entry.name);
    }
    if (common) {
      const projectIds = new Set(projects.map(p => p.id));
      for (const entry of readdirSync(root, { withFileTypes: true })) {
        if (!entry.isDirectory() || projectIds.has(entry.name)) continue;
        const child = join(root, entry.name);
        if (!existsSync(join(child, '.git'))) continue;
        const raw = await readGit(child, 'rev-parse', '--git-common-dir');
        if (raw && commonPath(child, raw) === common) flat++;
      }
    }
  }
  return { git, legacyBranches, flat, orphans };
}

function legacyCount(
  inventory: Inventory, projectId: string, store: TaskStore,
  record: (stage: StageTask) => BranchRecord | undefined, worktrees: LocalWorktreeManager,
): number {
  const { orphans, legacyBranches, flat } = inventory;
  let count = flat;
  if (orphans.length) {
    const known = new Set(store.listWorkItems().filter(i => i.template === 'session').map(i => i.id));
    count += orphans.filter(name => !known.has(name)).length;
  }
  if (!legacyBranches.length) return count;
  const user = new Set<string>();
  const managed = new Set<string>();
  const ids = store.listWorkItems(projectId).filter(i => i.template === 'session').map(i => i.id);
  for (const stage of store.listPrimaryStageTasksByWorkItemIds(ids).values()) {
    if (stage.attempts === 0) continue;
    const rec = record(stage);
    if (rec?.userBranch) user.add(rec.userBranch);
    else if (rec?.branch?.startsWith('agent-os/')) managed.add(rec.branch);
  }
  return count + legacyBranches.filter(name => worktrees.isManagedLegacyBranch(name, user, managed)).length;
}

/** 同一视图只扫描一次，最多同时扫描四个仓库，每个仓库最多一个只读 Git 进程。 */
export class SidebarProjects {
  private readonly cache = new Map<string, { key: string; value: Projection }>();
  private readonly pending = new Map<string, Promise<Projection | undefined>>();
  private readonly queue: Array<() => void> = [];
  private active = 0;
  private generation = 0;

  invalidate(): void {
    this.generation++;
    this.cache.clear();
    this.pending.clear();
  }

  private async limited<T>(job: () => Promise<T>): Promise<T> {
    if (this.active >= 4) await new Promise<void>(resolve => this.queue.push(resolve));
    else this.active++;
    try { return await job(); }
    finally {
      const next = this.queue.shift();
      if (next) next();
      else this.active--;
    }
  }

  async read(
    store: TaskStore, projects: readonly ProjectConfig[], visible: readonly ProjectConfig[], worktreeDir: string,
    worktrees: LocalWorktreeManager, version: (dir: string) => string, record: (stage: StageTask) => BranchRecord | undefined,
  ): Promise<Map<string, Projection>> {
    const out = new Map<string, Projection>();
    const generation = this.generation;
    const topology = visible.map(p => p.id).join('\0');
    const reads = Promise.all(projects.map(async project => {
      const { id, workspaceDir } = project;
      const signature = () => JSON.stringify([id, workspaceDir, topology, version(workspaceDir)]);
      const key = signature();
      const prior = this.cache.get(id);
      const hit = prior?.key === key ? prior.value : undefined;
      const age = hit ? Date.now() - hit.inspectedAt : Infinity;
      if (hit && age < 15_000) { out.set(id, hit); return; }
      let request = this.pending.get(key);
      if (!request) {
        request = this.limited(async () => {
          // 启动子进程本身也有开销；热读先让侧栏及紧跟的交互请求完成。
          if (hit && age < 60_000) await new Promise(resolve => setTimeout(resolve, 75));
          if (generation !== this.generation) return;
          const result = await inventory(worktrees, worktreeDir, project, visible);
          if (generation !== this.generation || key !== signature()) return;
          const value = { workspaceDir, git: result.git, inspectedAt: Date.now(), legacyCleanupCount: legacyCount(result, id, store, record, worktrees) };
          this.cache.delete(id);
          this.cache.set(id, { key, value });
          if (this.cache.size > 100) this.cache.delete(this.cache.keys().next().value!);
          return value;
        }).catch(() => undefined).finally(() => {
          if (this.pending.get(key) === request) this.pending.delete(key);
        });
        this.pending.set(key, request);
      }
      // 仅元数据版本未变时允许展示上一次成功结果；冷读或已改 HEAD 不能猜测是否为 Git。
      const value = hit && age < 60_000 ? { ...hit, refreshing: true } : await request;
      if (value) out.set(id, value);
    }));
    // 离线盘或特别大的仓库不能拖住所有项目。剩余扫描继续暖缓存；不把未知值伪造成非 Git/零个。
    let timer: NodeJS.Timeout | undefined;
    try {
      await Promise.race([reads, new Promise<void>(resolve => { timer = setTimeout(resolve, 350); })]);
      return generation === this.generation ? new Map(out) : new Map<string, Projection>();
    } finally { clearTimeout(timer); }
  }
}
