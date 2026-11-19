/**
 * 交付阶段执行器 (Delivery Executor，core 引擎)
 *
 * 研发阶段之后由核心执行，不调用模型：
 * 1. 取工作项分支的交付范围（分支起点..当前提交）；研发没有留下任何提交时待人处理，不让任务以「已完成」收尾；
 * 2. 交付检查（路径、CI 配置、敏感文件、疑似密钥）；有未批准的发现 → 逐条开「交付」越界请求，阶段待人处理；
 * 3. 推送分支：先查远端分支，已是同一提交则跳过（重启后补做也不会重复推送）；
 * 4. 草稿 PR：先查同分支的打开中 PR，有则更新、无则新建（不会重复开 PR）；
 * 5. 每个外部操作按业务键「工作项:阶段:尝试:操作」记录 pending → done，供审计与排查。
 */
import { defaultProtectedPaths, type ProjectConfig } from './config.js';
import { codeHostUnavailable, repoRefOf, type CodeHost, withCodeHostAttention } from './code-host.js';
import { checkDelivery } from './delivery-checks.js';
import type { InterruptedAttempt, StageExecution, StageExecutor, StageResult } from './executor.js';
import type { GitWorkspaces, WorktreeCommit } from './git-workspace.js';
import type { StageTask, TaskStore, WorkItem } from './store.js';

export interface DeliveryExecutorOptions {
  store: TaskStore;
  workspaces: GitWorkspaces;
  /** 代码平台；不可用时为原因字符串，交付阶段会停在待人处理并展示它 */
  codeHost: CodeHost | string;
}

/** 外部操作的业务键 */
/**
 * 外部操作（推送、开 PR、合并）前核对这次尝试仍然有效：运行中纠正（PC-02）建立阻挡之后不再发起新的外部操作。
 * 已经发出的操作不能撤回，之后的尝试按外部操作记录核对真实结果。
 */
export function assertCurrentAttempt(store: Pick<TaskStore, 'controlStaleReason'>, stage: StageTask): void {
  const reason = store.controlStaleReason(stage);
  if (reason) throw new Error(reason);
}

export function operationKey(workItem: WorkItem, stage: StageTask, operation: 'push' | 'pull_request' | 'merge'): string {
  return `${operationKeyPrefix(workItem, stage)}${stage.attempts}:${operation}`;
}

/** 同一工作项同一阶段所有尝试共用的业务键前缀 */
export function operationKeyPrefix(workItem: WorkItem, stage: StageTask): string {
  return `${workItem.id}:${stage.id}:`;
}

/** 草稿 PR 正文：目标、背景、分类结论与提交列表 */
export function pullRequestBody(workItem: WorkItem, commits: readonly WorktreeCommit[]): string {
  return [
    `## 目标\n\n${workItem.goal}`,
    ...(workItem.background ? [`## 背景\n\n${workItem.background}`] : []),
    ...(workItem.classification ? [`## 分类\n\n${workItem.classification.taskType} / ${workItem.classification.clarity}：${workItem.classification.summary}`] : []),
    `## 提交\n\n${commits.map(commit => `- ${commit.sha.slice(0, 8)} ${commit.subject}`).join('\n') || '（无）'}`,
    `---\n由 Agent OS 自动创建与更新（工作项 \`${workItem.id}\`）。合并前请人工审查。`,
  ].join('\n\n');
}

export class DeliveryExecutor implements StageExecutor {
  constructor(private readonly options: DeliveryExecutorOptions) {}

  /** 代码平台的令牌失效、权限不足、尚未支持或不可用时转为待人处理（见 codeHostAttention） */
  run(execution: StageExecution): Promise<StageResult> {
    return withCodeHostAttention(() => this.execute(execution));
  }

  private async execute({ workItem, stage, project, signal }: StageExecution): Promise<StageResult> {
    const { store, workspaces, codeHost } = this.options;
    if (!project.repository) return { output: '', needsAttention: `项目 ${project.id} 未配置 repository（代码仓库），无法交付` };
    const repo = repoRefOf(project.repository);
    const unavailable = codeHostUnavailable(codeHost, repo);
    if (unavailable || typeof codeHost === 'string') return { output: '', needsAttention: unavailable ?? String(codeHost) };

    const range = await workspaces.deliveryRange(project.id, workItem.id);
    if (!range) return { output: '工作项还没有代码分支（研发阶段没有在 Worker 中执行），跳过交付' };
    // 开发任务的产出就是提交：零提交多半是研发没做成（写不进 worktree、Agent 认为无需改动等），交给人判断
    if (range.head === range.base) return { output: '', needsAttention: noCommitsReason(range.branch) };

    // 交付检查：已批准过的发现不再拦截
    const approved = new Set(store.listEscalations({ stageId: stage.id, status: 'approved' })
      .filter(e => e.kind === 'delivery').map(e => JSON.stringify([e.subject, e.detail])));
    const targetBranch = project.repository.baseBranch;
    const remoteBase = await codeHost.branchHead(repo, targetBranch);
    if (remoteBase && !await workspaces.hasCommit(range.mirror, remoteBase)) {
      await codeHost.fetchBranchObjects(repo, range.mirror, targetBranch);
      if (!await workspaces.hasCommit(range.mirror, remoteBase)) return { output: '', needsAttention: `未能固定远端目标 ${targetBranch} 的基线，请重试交付` };
    }
    const observed = new Map<string, { detail: string; commits: string[] }>();
    for await (const step of workspaces.outgoingChanges(range, remoteBase)) {
      for (const finding of checkDelivery(step.files, step.lines, rulesOf(project))) {
        const entry = observed.get(finding.subject) ?? { detail: finding.detail, commits: [] };
        entry.commits.push(step.head);
        observed.set(finding.subject, entry);
      }
    }
    const findings = [...observed].map(([subject, entry]) => ({ subject, detail: `${entry.detail}\n提交：${entry.commits.join('、')}` }))
      .filter(finding => !approved.has(JSON.stringify([finding.subject, finding.detail])));
    if (findings.length > 0) {
      for (const finding of findings) {
        store.openEscalation({
          projectId: project.id, workItemId: workItem.id, stageId: stage.id, attempt: stage.attempts,
          kind: 'delivery', subject: finding.subject, detail: finding.detail,
        });
      }
      return { output: '', needsAttention: `交付检查未通过，${findings.length} 项需要人工批准：${findings.map(finding => finding.subject).join('；')}` };
    }

    // 推送：远端分支已是同一提交时跳过
    const pushKey = operationKey(workItem, stage, 'push');
    if (await codeHost.branchHead(repo, range.branch) !== range.head) {
      assertCurrentAttempt(store, stage);
      signal?.throwIfAborted();
      if (await codeHost.branchHead(repo, targetBranch) !== remoteBase) return { output: '', needsAttention: `目标分支 ${targetBranch} 已变化，请重试交付` };
      assertCurrentAttempt(store, stage);
      signal?.throwIfAborted();
      store.recordOperation({ key: pushKey, workItemId: workItem.id, kind: 'push', status: 'pending', result: { headSha: range.head } });
      await codeHost.pushBranch(repo, range.mirror, range.branch, range.head);
    }
    store.recordOperation({ key: pushKey, workItemId: workItem.id, kind: 'push', status: 'done', result: { headSha: range.head } });
    // 本次已核对远端并完成推送：先前被中断的尝试遗留的待确认记录随之了结
    store.supersedeOperations({ workItemId: workItem.id, kind: 'push', keyPrefix: operationKeyPrefix(workItem, stage), by: pushKey });

    // 草稿 PR：已有打开中的 PR 则更新正文，否则新建
    const prKey = operationKey(workItem, stage, 'pull_request');
    const commits = await workspaces.commitsInRange(range);
    const content = { title: workItem.title, body: pullRequestBody(workItem, commits) };
    assertCurrentAttempt(store, stage);
    store.recordOperation({ key: prKey, workItemId: workItem.id, kind: 'pull_request', status: 'pending' });
    const existing = await codeHost.findOpenPullRequest(repo, range.branch, project.repository.baseBranch);
    assertCurrentAttempt(store, stage);
    const pr = existing
      ? await codeHost.updatePullRequest(repo, existing.number, content)
      : await codeHost.createDraftPullRequest(repo, { branch: range.branch, base: project.repository.baseBranch, ...content });
    store.recordOperation({ key: prKey, workItemId: workItem.id, kind: 'pull_request', status: 'done', result: { number: pr.number, url: pr.url, created: !existing } });
    store.supersedeOperations({ workItemId: workItem.id, kind: 'pull_request', keyPrefix: operationKeyPrefix(workItem, stage), by: prKey });
    store.setPullRequest(workItem.id, { number: pr.number, url: pr.url, branch: range.branch, headSha: range.head });

    return { output: `已推送 ${range.branch}（${range.head.slice(0, 8)}），${existing ? '更新' : '创建'}草稿 PR #${pr.number}：${pr.url}` };
  }

  /** 交付步骤本身幂等（推送与开 PR 都先查询现状），中断后直接重跑即可 */
  async inspectInterrupted(): Promise<InterruptedAttempt> {
    return { kind: 'restart' };
  }
}

/**
 * 研发没有在工作项分支上留下任何提交时的待人处理原因。
 * 重试交付只会得到同样的结果，所以给出能让研发重做的出路。
 */
export function noCommitsReason(branch: string): string {
  return `研发阶段没有在分支 ${branch} 上留下任何提交，没有可交付的改动。请查看研发阶段的输出：需要重做时追加执行要求（退回研发），不再需要时停止任务`;
}

/** 项目的交付检查规则 */
function rulesOf(project: ProjectConfig) {
  return {
    allowedPaths: project.delivery?.allowedPaths,
    protectedPaths: project.delivery?.protectedPaths ?? defaultProtectedPaths(project.repository?.platform),
  };
}
