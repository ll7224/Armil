/**
 * 清理与保留 (Retention)
 *
 * 每个周期（默认 1 小时）执行一轮 sweep：
 * 1. 登记清理：被管理员停止或拒绝的工作项 → 立即关闭草稿 PR（附说明），远端分支保留 branchDays 天后删除；
 *    已结束的工作项 → 先把提交与 diff 摘要存库，worktree 保留 worktreeDays 天后删除；
 * 2. 磁盘超限：worktree 总大小超过上限时，从最早结束的工作项开始提前删除，直到降到上限以下（不碰进行中的工作项）；
 * 3. 执行到期的清理：每条清理以「种类:工作项」为业务键登记一次，执行本身幂等（先查现状再动手），
 *    中途崩溃后重放不会重复关闭、重复评论或报错；
 * 4. 执行日志：阶段结束后压缩为 .log.gz，超过 logDays 天删除；
 * 5. 数据库：每天一份 VACUUM INTO 快照，只保留最近 snapshotKeep 份。
 * 预览环境：首期没有单独的预览销毁接口，关闭 PR 会触发托管平台对该 PR 预览环境的回收。
 */
import { createReadStream, createWriteStream, existsSync, type Dirent, type Stats } from 'node:fs';
import { mkdir, readdir, rename, rm, stat, utimes } from 'node:fs/promises';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { createGzip } from 'node:zlib';
import { codeHostUnavailable, repoRefOf, type CodeHost } from './code-host.js';
import type { ProjectConfig, TaskCenterConfig } from './config.js';
import type { GitWorkspaces } from './git-workspace.js';
import type { LocalStageExecutor } from './local-executor.js';
import { resolveWorktreeSettings, type WorktreePolicySettings } from './local-worktrees.js';
import type { CleanupTask, TaskStore, WorkItem } from './store.js';

const DAY_MS = 86_400_000;
/** 日志最后写入后至少这么久才压缩，避免压缩到仍在写的文件 */
const LOG_SETTLE_MS = 10 * 60_000;
/** 快照文件名：task-center-YYYY-MM-DD.db（UTC 日期） */
export const SNAPSHOT_PATTERN = /^task-center-\d{4}-\d{2}-\d{2}\.db$/;

export interface RetentionOptions {
  store: TaskStore;
  workspaces: GitWorkspaces;
  /** 代码平台；不可用时为原因字符串，关闭 PR 与删除分支会记录错误并在下一轮重试 */
  codeHost: CodeHost | string;
  projects: ProjectConfig[] | (() => readonly ProjectConfig[]);
  retention: TaskCenterConfig['retention'];
  dataDir: string;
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
  /** 因磁盘超限提前删除 worktree 的工作项 */
  early: string[];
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
      early: [],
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
          () => this.enforceDiskLimit(report),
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
    const pruned = cockpit.executor.pruneSessionGitRefs({
      store: this.options.store,
      projects: this.currentProjects(),
      nowMs: this.now(),
      logDays: this.options.retention.logDays,
    });
    report.prunedSnapshotRefs += pruned.snapshotRefsRemoved;
    report.prunedHandoffRefs += pruned.handoffRefsRemoved;
  }

  /** 为已结束的工作项登记清理，并补存 diff 摘要（重复登记由业务键去重） */
  private async schedule(): Promise<void> {
    const { store, retention } = this.options;
    for (const item of store.listEndedWorkItems()) {
      const endedAt = Date.parse(item.endedAt ?? item.updatedAt);
      if (item.stoppedAt && item.pullRequest && !item.pullRequest.mergedSha) {
        const stoppedAt = Date.parse(item.stoppedAt);
        store.scheduleCleanup({ workItemId: item.id, kind: 'close_pr', dueAt: iso(stoppedAt) });
        store.scheduleCleanup({ workItemId: item.id, kind: 'delete_branch', dueAt: iso(stoppedAt + retention.branchDays * DAY_MS) });
      }
      if (existsSync(this.options.workspaces.worktreeDir(item.id))) {
        await this.recordDiff(item);
        // 读取 diff 期间管理员可能重试失败任务；不能给已恢复的任务登记删除。
        if (store.getWorkItem(item.id)?.endedAt !== item.endedAt) continue;
        store.scheduleCleanup({ workItemId: item.id, kind: 'remove_worktrees', dueAt: iso(endedAt + retention.worktreeDays * DAY_MS) });
      }
    }
  }

  /** worktree 总大小超限时，按结束时间从早到晚提前删除已结束工作项的 worktree */
  private async enforceDiskLimit(report: SweepReport): Promise<void> {
    const { store, workspaces, retention } = this.options;
    if (!retention.worktreeDiskLimitGb) return;
    const limit = retention.worktreeDiskLimitGb * 1024 ** 3;
    if (await workspaces.worktreesSize() <= limit) return;
    for (const item of store.listEndedWorkItems()) {
      if (!existsSync(workspaces.worktreeDir(item.id))) continue;
      const cleanup = store.getCleanup(`remove_worktrees:${item.id}`);
      if (!cleanup || cleanup.status === 'done') continue;
      store.advanceCleanup(cleanup.key, iso(this.now()));
      await this.execute(store.getCleanup(cleanup.key)!, report);
      report.early.push(item.id);
      if (await workspaces.worktreesSize() <= limit) return;
    }
  }

  /** 执行全部到期的清理；失败的记下原因，下一轮重试 */
  private async runDue(report: SweepReport): Promise<void> {
    const { store } = this.options;
    for (const cleanup of store.listCleanups({ dueBefore: iso(this.now()) })) {
      // 删除分支必须等 PR 关闭成功：否则 PR 仍打开，会被误判为「有人重新打开」而永久保留分支
      if (cleanup.kind === 'delete_branch' && store.getCleanup(`close_pr:${cleanup.workItemId}`)?.status === 'pending') continue;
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

  /** 执行一条清理；每一步都先查现状，重放时已完成的步骤会被跳过 */
  private async perform(cleanup: CleanupTask): Promise<Record<string, unknown>> {
    const { store, workspaces } = this.options;
    const item = store.getWorkItem(cleanup.workItemId)!;
    const project = this.currentProjects().find(candidate => candidate.id === item.projectId);
    if (cleanup.kind === 'remove_worktrees') {
      await this.recordDiff(item);
      // 接管用的 Claude Code 会话记录（PC-07 第五片）含工具输出，与 worktree 同期删除；目录不存在时 rm 什么也不做
      const sessions = join(this.options.dataDir, 'sessions', item.id);
      const hadSessions = existsSync(sessions);
      await rm(sessions, { recursive: true, force: true });
      // 驾驶舱会话的附件副本同期删除（上传区的原件按 30 天未引用另行清理）
      const attachments = join(this.options.dataDir, 'attachments', 'work-items', item.id);
      const hadAttachments = existsSync(attachments);
      await rm(attachments, { recursive: true, force: true });
      return { removed: await workspaces.removeWorkItemWorktrees(item.projectId, item.id), ...(hadSessions ? { sessionsRemoved: true } : {}),
        ...(hadAttachments ? { attachmentsRemoved: true } : {}) };
    }
    const { codeHost } = this.options;
    if (!project?.repository || !item.pullRequest) return { skipped: '项目没有配置仓库或工作项没有 PR' };
    const repo = repoRefOf(project.repository);
    const unavailable = codeHostUnavailable(codeHost, repo);
    if (unavailable || typeof codeHost === 'string') throw new Error(unavailable ?? String(codeHost));
    const pr = await codeHost.getPullRequest(repo, item.pullRequest.number);
    if (cleanup.kind === 'close_pr') {
      if (pr.merged) return { skipped: `PR #${pr.number} 已合并，不关闭` };
      if (pr.state === 'closed') return { closed: true };
      if (!cleanup.result?.commented) {
        await codeHost.commentOnPullRequest(repo, pr.number, closingComment(item, this.options.retention.branchDays));
        // 先记下「已评论」：之后即使在关闭前崩溃，重放也不会重复评论
        store.updateCleanup(cleanup.key, { result: { ...cleanup.result, commented: true } });
      }
      await codeHost.closePullRequest(repo, pr.number);
      return { commented: true, closed: true };
    }
    // delete_branch：PR 被人重新打开或已合并时保留分支
    if (pr.merged || pr.state === 'open') return { skipped: `PR #${pr.number} ${pr.merged ? '已合并' : '已被重新打开'}，保留分支` };
    await codeHost.deleteBranch(repo, item.pullRequest.branch);
    return { deleted: item.pullRequest.branch };
  }

  /** 保存工作项的提交与 diff 摘要（已有则不变） */
  private async recordDiff(item: WorkItem): Promise<void> {
    const { store, workspaces } = this.options;
    if (store.getDiffSummary(item.id)) return;
    const summary = await workspaces.diffSummary(item.projectId, item.id);
    if (summary) store.recordDiffSummary({ workItemId: item.id, ...summary });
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
          } catch (error) {
            await rm(tmpPath, { force: true }).catch(() => undefined);
            throw error;
          }
        } else if (name.endsWith('.log.gz') && now - info.mtimeMs > retention.logDays * DAY_MS) {
          await rm(path);
          report.deletedLogs++;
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

/** 关闭 PR 时附上的说明 */
export function closingComment(item: WorkItem, branchDays: number): string {
  return [
    `Agent OS：该任务已停止，关闭此草稿 PR。`,
    '',
    `原因：${item.stopReason ?? '管理员停止或拒绝了任务'}`,
    `分支 \`${item.pullRequest?.branch}\` 将保留 ${branchDays} 天后删除；如需保留，请在此之前重新打开 PR。`,
  ].join('\n');
}

function iso(ms: number): string {
  return new Date(ms).toISOString();
}
