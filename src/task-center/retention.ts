/**
 * 清理与保留 (Retention)
 *
 * 每个周期（默认 1 小时）执行一轮 sweep：
 * 1. 本机驾驶舱进程治理巡检：版本/配置漂移回收、空闲热进程 LRU 与孤儿进程清理；
 * 2. 本机驾驶舱 Worktree 跨项目全局 LRU 上限淘汰（自动冻结快照释放磁盘）；
 * 3. 本机驾驶舱 Git 内部引用分级回收（过期 snapshots/* 与孤儿 handoffs/*，永不按天数删 archived/*）；
 * 4. 已结束会话的会话目录与附件副本按期清理；
 * 5. 执行日志：阶段结束后压缩为 .log.gz，超过 logDays 天删除；
 * 6. 数据库：每天一份 VACUUM INTO 快照，只保留最近 snapshotKeep 份。
 */
import { createReadStream, createWriteStream, existsSync, type Dirent, type Stats } from 'node:fs';
import { mkdir, readdir, rename, rm, stat, utimes } from 'node:fs/promises';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { createGzip } from 'node:zlib';
import type { ProjectConfig, TaskCenterConfig } from './config.js';
import type { LocalStageExecutor } from './local-executor.js';
import type { InteractiveIndex } from './interactive-index.js';
import { resolveWorktreeSettings, type WorktreePolicySettings } from './local-worktrees.js';
import type { CleanupTask, TaskStore } from './store.js';

const DAY_MS = 86_400_000;
/** 日志最后写入后至少这么久才压缩，避免压缩到仍在写的文件 */
const LOG_SETTLE_MS = 10 * 60_000;
/** 快照文件名：task-center-YYYY-MM-DD.db（UTC 日期） */
export const SNAPSHOT_PATTERN = /^task-center-\d{4}-\d{2}-\d{2}\.db$/;

export interface RetentionOptions {
  store: TaskStore;
  projects: ProjectConfig[] | (() => readonly ProjectConfig[]);
  retention: TaskCenterConfig['retention'];
  dataDir: string;
  interactiveIndex?: InteractiveIndex;
  /** 本机驾驶舱托管 Worktree 的 LRU 上限淘汰与 refs/agent-os/* 分级清理（WT-04） */
  cockpitWorktrees?: {
    executor: LocalStageExecutor;
    defaults?: Partial<WorktreePolicySettings>;
    runExclusive?: <T>(
      workItemId: string,
      stageId: string | undefined,
      stopActive: boolean,
      reason: string,
      work: () => Promise<T> | T,
    ) => Promise<T>;
  };
  /** 时钟，测试中注入 */
  now?: () => number;
  onError?: (error: unknown) => void;
}

/** 一轮清理的结果，便于日志与测试 */
export interface SweepReport {
  /** 本轮执行完成的清理（业务键） */
  done: string[];
  /** 本轮执行失败的清理及原因（下一轮重试） */
  failed: Array<{ key: string; error: string }>;
  /** 本机驾驶舱因全局 LRU 上限自动快照卸载的工作项（WT-04） */
  evictedWorktrees: string[];
  /** 本轮巡检清理的本机孤儿会话数量 */
  reconciledOrphans?: number;
  /** 本轮分级清理移除的 `refs/agent-os/snapshots/*` 数量 */
  prunedSnapshotRefs: number;
  /** 本轮分级清理移除的 `refs/agent-os/handoffs/*` 数量 */
  prunedHandoffRefs: number;
  compressedLogs: number;
  deletedLogs: number;
  /** 本轮新建的快照文件名 */
  snapshot?: string;
  deletedSnapshots: string[];
}

export class RetentionService {
  private timer?: NodeJS.Timeout;
  /** 上一轮未结束时不重入 */
  private sweeping = false;
  private sweepPromise?: Promise<SweepReport>;
  private readonly now: () => number;

  constructor(private readonly options: RetentionOptions) {
    this.now = options.now ?? Date.now;
  }

  private currentProjects(): ProjectConfig[] {
    return typeof this.options.projects === 'function' ? [...this.options.projects()] : this.options.projects;
  }

  /** 立即执行一轮，然后按周期执行 */
  start(): void {
    const run = () => void this.sweep().catch(error => this.options.onError?.(error));
    run();
    this.timer = setInterval(run, this.options.retention.sweepIntervalMs);
  }

  async stop(): Promise<void> {
    clearInterval(this.timer);
    this.timer = undefined;
    if (this.sweepPromise) {
      await this.sweepPromise.catch(() => undefined);
    }
  }

  async sweep(): Promise<SweepReport> {
    const report: SweepReport = {
      done: [],
      failed: [],
      evictedWorktrees: [],
      prunedSnapshotRefs: 0,
      prunedHandoffRefs: 0,
      compressedLogs: 0,
      deletedLogs: 0,
      deletedSnapshots: [],
    };
    if (this.sweeping) return report;
    this.sweeping = true;
    const run = (async () => {
      try {
        // 各独立维护步骤逐项隔离，避免日志目录偶发异常阻断每日数据库快照。
        const steps: Array<() => Promise<void>> = [
          () => this.schedule(),
          () => this.runDue(report),
          () => this.reconcileCockpitProcesses(report),
          () => this.enforceCockpitWorktreeLimit(report),
          () => this.pruneCockpitGitRefs(report),
          () => this.rotateLogs(report),
          () => this.snapshot(report),
        ];
        let firstError: unknown;
        for (const step of steps) {
          try {
            await step();
          } catch (error) {
            if (this.options.onError) this.options.onError(error);
            else firstError ??= error;
          }
        }
        if (firstError !== undefined) throw firstError;
        return report;
      } finally {
        this.options.interactiveIndex?.flush();
        this.sweeping = false;
        this.sweepPromise = undefined;
      }
    })();
    this.sweepPromise = run;
    return run;
  }

  /** 本机驾驶舱进程治理巡检：版本漂移回收、空闲热进程 LRU 与周期性孤儿进程清理（先于 Worktree LRU 执行以释放占用） */
  private async reconcileCockpitProcesses(report: SweepReport): Promise<void> {
    const cockpit = this.options.cockpitWorktrees;
    if (!cockpit) return;
    if (typeof cockpit.executor.reconcileCodexVersionDrift === 'function') {
      cockpit.executor.reconcileCodexVersionDrift();
    }
    if (typeof cockpit.executor.reconcileCodexConfigDrift === 'function') {
      cockpit.executor.reconcileCodexConfigDrift();
    }
    if (typeof cockpit.executor.enforceHotProcessLru === 'function') {
      await cockpit.executor.enforceHotProcessLru({ wait: true });
    }
    if (typeof cockpit.executor.reconcileOrphans === 'function') {
      const cleaned = await cockpit.executor.reconcileOrphans(this.options.store);
      if (cleaned > 0) report.reconciledOrphans = cleaned;
    }
  }

  /** 本机驾驶舱跨项目全局 Worktree LRU 上限淘汰（WT-04） */
  private async enforceCockpitWorktreeLimit(report: SweepReport): Promise<void> {
    const cockpit = this.options.cockpitWorktrees;
    if (!cockpit) return;
    const settings = resolveWorktreeSettings(this.options.dataDir, cockpit.defaults);
    if (!settings.autoCleanup || settings.maxRetained <= 0) return;
    const result = await cockpit.executor.enforceWorktreeLru({
      store: this.options.store,
      projects: this.currentProjects(),
      autoCleanup: settings.autoCleanup,
      maxRetained: settings.maxRetained,
      runExclusive: cockpit.runExclusive,
    });
    report.evictedWorktrees.push(...result.evicted);
  }

  /** 本机驾驶舱 Git 内部引用分级回收：清过期 snapshots/* 与孤儿 handoffs/*，永不按天数删 archived/* */
  private async pruneCockpitGitRefs(report: SweepReport): Promise<void> {
    const cockpit = this.options.cockpitWorktrees;
    if (!cockpit) return;
    const seen = new Set<string>();
    for (const project of this.currentProjects()) {
      // 串行异步枚举，每次仅一个仓库。扫描结果只是候选；提交前同步重读 SQLite 生命周期。
      const scan = await cockpit.executor.worktrees.scanGitRefs(project.workspaceDir).catch(() => undefined);
      if (!scan || seen.has(scan.root)) continue;
      seen.add(scan.root);
      if (!this.currentProjects().some(p => p.id === project.id && p.workspaceDir === project.workspaceDir)) continue;
      const pruned = cockpit.executor.pruneSessionGitRefs({
        store: this.options.store, projects: [project], scan,
        nowMs: this.now(), logDays: this.options.retention.logDays,
      });
      report.prunedSnapshotRefs += pruned.snapshotRefsRemoved;
      report.prunedHandoffRefs += pruned.handoffRefsRemoved;
    }
  }

  /** 为已结束的工作项登记本地临时目录清理（重复登记由业务键去重） */
  private async schedule(): Promise<void> {
    const { store, retention, dataDir } = this.options;
    for (const item of store.listEndedWorkItems()) {
      const endedAt = Date.parse(item.endedAt ?? item.updatedAt);
      const hasSessions = existsSync(join(dataDir, 'sessions', item.id));
      const hasAttachments = existsSync(join(dataDir, 'attachments', 'work-items', item.id));
      if (hasSessions || hasAttachments) {
        store.scheduleCleanup({ workItemId: item.id, kind: 'remove_worktrees', dueAt: iso(endedAt + retention.worktreeDays * DAY_MS) });
      }
    }
  }

  /** 执行全部到期的清理；失败的记下原因，下一轮重试 */
  private async runDue(report: SweepReport): Promise<void> {
    const { store } = this.options;
    for (const cleanup of store.listCleanups({ dueBefore: iso(this.now()) })) {
      if (cleanup.kind !== 'remove_worktrees') {
        store.updateCleanup(cleanup.key, { status: 'done', result: { ...cleanup.result, skipped: '旧工厂远端清理类型已停用' } });
        report.done.push(cleanup.key);
        continue;
      }
      await this.execute(cleanup, report);
    }
  }

  private async execute(cleanup: CleanupTask, report: SweepReport): Promise<void> {
    const { store } = this.options;
    try {
      const result = await this.perform(cleanup);
      store.updateCleanup(cleanup.key, { status: 'done', result: { ...cleanup.result, ...result } });
      report.done.push(cleanup.key);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      store.updateCleanup(cleanup.key, { error: message });
      report.failed.push({ key: cleanup.key, error: message });
    }
  }

  private async perform(cleanup: CleanupTask): Promise<Record<string, unknown>> {
    const { dataDir } = this.options;
    const sessions = join(dataDir, 'sessions', cleanup.workItemId);
    const hadSessions = existsSync(sessions);
    await rm(sessions, { recursive: true, force: true });
    const attachments = join(dataDir, 'attachments', 'work-items', cleanup.workItemId);
    const hadAttachments = existsSync(attachments);
    await rm(attachments, { recursive: true, force: true });
    return {
      ...(hadSessions ? { sessionsRemoved: true } : {}),
      ...(hadAttachments ? { attachmentsRemoved: true } : {}),
    };
  }

  /** 已结束阶段的日志压缩为 .log.gz（保留原修改时间）；压缩后的日志超过保留天数即删除 */
  private async rotateLogs(report: SweepReport): Promise<void> {
    const { store, retention, dataDir } = this.options;
    const root = join(dataDir, 'logs');
    if (!existsSync(root)) return;
    const now = this.now();
    for (const entry of await readdir(root, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const stageId = entry.name;
      const dir = join(root, stageId);
      const stage = store.getStageTask(stageId);
      let files: Dirent[];
      try { files = await readdir(dir, { withFileTypes: true }); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
        throw error;
      }
      for (const file of files) {
        if (!file.isFile()) continue;
        const name = file.name;
        const path = join(dir, name);
        let info: Stats;
        try { info = await stat(path); }
        catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
          throw error;
        }
        if (name.endsWith('.log') && stage?.status !== 'claimed' && now - info.mtimeMs > LOG_SETTLE_MS) {
          const gzPath = `${path}.gz`;
          const tmpPath = `${gzPath}.${process.pid}.${Date.now()}.tmp`;
          try {
            await pipeline(createReadStream(path), createGzip(), createWriteStream(tmpPath));
            await utimes(tmpPath, info.atime, info.mtime);
            await rename(tmpPath, gzPath);
            await rm(path);
            report.compressedLogs++;
            const attempt = /^attempt-(\d+)\.log$/.exec(name);
            if (stage && attempt && this.options.interactiveIndex && now - info.mtimeMs <= retention.logDays * DAY_MS) {
              const archived = await stat(gzPath).catch(error => {
                if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
              });
              if (archived) this.options.interactiveIndex.consider(stage, Number(attempt[1]), archived.mtimeMs);
            }
          } catch (error) {
            await rm(tmpPath, { force: true }).catch(() => undefined);
            throw error;
          }
        } else if (name.endsWith('.log.gz') && now - info.mtimeMs > retention.logDays * DAY_MS) {
          await rm(path);
          const attempt = /^attempt-(\d+)\.log\.gz$/.exec(name);
          if (attempt) this.options.cockpitWorktrees?.executor.replayRetention?.remove(stageId, Number(attempt[1]));
          report.deletedLogs++;
        } else if (stage && this.options.interactiveIndex) {
          const attempt = /^attempt-(\d+)\.log\.gz$/.exec(name);
          if (attempt) this.options.interactiveIndex.consider(stage, Number(attempt[1]), info.mtimeMs);
        }
      }
      try {
        if ((await readdir(dir)).length === 0) await rm(dir, { recursive: true, force: true });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
    }
  }

  /** 每天一份快照，只保留最近 snapshotKeep 份 */
  private async snapshot(report: SweepReport): Promise<void> {
    const { store, retention, dataDir } = this.options;
    const dir = join(dataDir, 'snapshots');
    await mkdir(dir, { recursive: true });
    const name = `task-center-${iso(this.now()).slice(0, 10)}.db`;
    if (!existsSync(join(dir, name))) {
      store.snapshotTo(join(dir, name));
      report.snapshot = name;
    }
    const snapshots = (await readdir(dir)).filter(file => SNAPSHOT_PATTERN.test(file)).sort().reverse();
    for (const old of snapshots.slice(retention.snapshotKeep)) {
      await rm(join(dir, old), { force: true });
      report.deletedSnapshots.push(old);
    }
  }
}

function iso(ms: number): string {
  return new Date(ms).toISOString();
}
