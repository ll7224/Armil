/**
 * 合并门禁阶段执行器 (Merge Gate Executor，core 引擎)
 *
 * 测试通过后由核心执行，不调用模型：
 * 1. 读取 PR 当前状态：已合并 → 直接完成（重启后补做不会重复合并）；已关闭 → 待人处理；
 * 2. 以 PR 当前头提交为对象版本：该版本已有批准 → 草稿转可审阅并合并（带上期望头提交，平台上头提交变了会拒绝）；
 * 3. 否则开（或沿用）该版本的待定审批，附 CI 与测试证据，阶段待人处理；旧版本的审批自动作废；
 * 4. 管理员的决定由存储层处理阶段去向：批准 → 回到就绪再次执行本步合并；要求修改 → 退回研发；拒绝 / 停止 → 失败。
 */
import type { ProjectConfig } from './config.js';
import type { CodeHost, MergeMethod, PullRequestState, RepoRef } from './code-host.js';
import { CodeHostError, codeHostUnavailable, repoRefOf, withCodeHostAttention } from './code-host.js';
import type { InterruptedAttempt, StageExecution, StageExecutor, StageResult } from './executor.js';
import { assertCurrentAttempt, operationKey, operationKeyPrefix } from './delivery.js';
import type { StageTask, TaskStore, WorkItem } from './store.js';

export interface MergeGateExecutorOptions {
  store: TaskStore;
  /** 代码平台；不可用时为原因字符串 */
  codeHost: CodeHost | string;
  /** 改动规模（审批规则「低风险合并」的条件之一，写进证据）；缺省时证据里没有，规则不会代办 */
  diffSize?: (projectId: string, workItemId: string) => Promise<{ headSha: string; files: number; lines: number; binary: boolean } | undefined>;
}

/** 收集给管理员看的证据：头提交的 CI 结论、最近一次测试结果、修复轮次 */
export function mergeEvidence(store: TaskStore, workItem: WorkItem, pr: PullRequestState): Record<string, unknown> {
  const ci = store.getCiResult(workItem.id, pr.headSha);
  const test = store.listStageTasks(workItem.id).find(stage => stage.stageKey === 'test');
  return {
    ci: ci
      ? { sha: ci.sha, state: ci.state, checks: ci.checks, ...(ci.previewUrl ? { previewUrl: ci.previewUrl } : {}) }
      : { sha: pr.headSha, state: 'unknown', note: '该提交没有经过本系统的 CI 核对（可能是流程之外的新推送）' },
    test: test ? { status: test.status, result: test.result ?? null } : null,
    repairRounds: workItem.repairRounds,
    ...(workItem.pullRequest?.previewUrl ? { previewUrl: workItem.pullRequest.previewUrl } : {}),
  };
}

export class MergeGateExecutor implements StageExecutor {
  constructor(private readonly options: MergeGateExecutorOptions) {}

  /** 代码平台的令牌失效、权限不足、尚未支持或不可用时转为待人处理（见 codeHostAttention） */
  run(execution: StageExecution): Promise<StageResult> {
    return withCodeHostAttention(() => this.execute(execution));
  }

  /** 改动规模写进证据（读不到时不写，低风险规则因此不会代办） */
  private async diffEvidence(projectId: string, workItemId: string): Promise<{ diff?: { headSha: string; files: number; lines: number; binary: boolean } }> {
    const diff = await this.options.diffSize?.(projectId, workItemId).catch(() => undefined);
    return diff ? { diff } : {};
  }

  private async execute({ workItem, stage, project }: StageExecution): Promise<StageResult> {
    const { store, codeHost } = this.options;
    const ref = workItem.pullRequest;
    if (!ref || !project.repository) return { output: '没有草稿 PR，无需合并' };
    const repo = repoRefOf(project.repository);
    const unavailable = codeHostUnavailable(codeHost, repo);
    if (unavailable || typeof codeHost === 'string') return { output: '', needsAttention: unavailable ?? String(codeHost) };

    const pr = await codeHost.getPullRequest(repo, ref.number);
    if (pr.merged) return this.recordMerged(workItem, stage, pr, pr.mergeCommitSha ?? '');
    if (pr.state === 'closed') {
      const reason = `PR #${pr.number} 已在流程之外被关闭，无法合并`;
      // 作废已有批准，否则阶段一落到待人处理就会被旧批准放回就绪，反复读取同一个已关闭的 PR
      store.voidApprovedGates(stage.id, `${reason}，批准作废`);
      return { output: '', needsAttention: reason };
    }
    if (pr.headSha !== ref.headSha) {
      // 有人在流程之外推送：记下新的头提交，旧版本的审批随即作废
      store.setPullRequest(workItem.id, { ...ref, headSha: pr.headSha });
    }

    const approved = store.listGates({ stageId: stage.id, status: 'approved' }).find(gate => gate.objectVersion === pr.headSha);
    if (approved) {
      const key = operationKey(workItem, stage, 'merge');
      assertCurrentAttempt(store, stage);
      store.recordOperation({ key, workItemId: workItem.id, kind: 'merge', status: 'pending', result: { headSha: pr.headSha, gateId: approved.id } });
      try {
        await codeHost.markReadyForReview(repo, pr);
        assertCurrentAttempt(store, stage);
        const method: MergeMethod = project.repository.mergeMethod ?? 'squash';
        const merged = await codeHost.mergePullRequest(repo, pr.number, pr.headSha, method);
        return this.recordMerged(workItem, stage, pr, merged.sha, approved.id);
      } catch (error) {
        // 平台拒绝（头提交已变化、存在冲突、分支保护等）：作废这次批准，按同一提交重新开审批并附上失败原因；
        // 否则同一个批准会让阶段反复就绪、反复合并失败
        if (!(error instanceof CodeHostError)) throw error;
        store.voidGate(approved.id, `合并失败，批准作废：${error.message}`);
        const { gate } = store.openGate({
          projectId: project.id, workItemId: workItem.id, stageId: stage.id, gate: 'merge',
          subject: { prNumber: pr.number, prUrl: pr.url, headSha: pr.headSha },
          objectVersion: pr.headSha,
          evidence: { ...mergeEvidence(store, store.getWorkItem(workItem.id)!, pr), ...await this.diffEvidence(project.id, workItem.id), mergeError: error.message },
        });
        return { output: '', needsAttention: `合并失败，需要处理后重新审批（审批 ${gate.id}）：${error.message}` };
      }
    }

    const { gate } = store.openGate({
      projectId: project.id, workItemId: workItem.id, stageId: stage.id, gate: 'merge',
      subject: { prNumber: pr.number, prUrl: pr.url, headSha: pr.headSha },
      objectVersion: pr.headSha,
      evidence: { ...mergeEvidence(store, store.getWorkItem(workItem.id)!, pr), ...await this.diffEvidence(project.id, workItem.id) },
    });
    return { output: '', needsAttention: `等待合并审批：PR #${pr.number}（提交 ${pr.headSha.slice(0, 8)}，审批 ${gate.id}）` };
  }

  /** 记下合并结果并完成阶段 */
  private recordMerged(workItem: WorkItem, stage: StageTask, pr: PullRequestState, mergedSha: string, gateId?: string): StageResult {
    const { store } = this.options;
    const key = operationKey(workItem, stage, 'merge');
    store.recordOperation({
      key, workItemId: workItem.id, kind: 'merge', status: 'done',
      result: { mergedSha, headSha: pr.headSha, ...(gateId ? { gateId } : {}) },
    });
    // 合并已确认：先前尝试在合并前后被中断留下的待确认记录随之了结
    store.supersedeOperations({ workItemId: workItem.id, kind: 'merge', keyPrefix: operationKeyPrefix(workItem, stage), by: key });
    const ref = store.getWorkItem(workItem.id)!.pullRequest!;
    store.setPullRequest(workItem.id, { ...ref, mergedSha });
    return { output: `PR #${pr.number} 已合并（头提交 ${pr.headSha.slice(0, 8)} → 合并提交 ${mergedSha.slice(0, 8)}）` };
  }

  /** 纠正恢复前只查询外部事实，不再次发起合并；查询失败由调度器保持暂停。 */
  async reconcileInstruction(stage: StageTask, project: ProjectConfig): Promise<void> {
    const { store, codeHost } = this.options;
    const item = store.getWorkItem(stage.workItemId)!;
    if (!item.pullRequest) return;
    if (!project.repository || typeof codeHost === 'string') throw new Error('无法核对纠正前的合并结果');
    const repo = repoRefOf(project.repository);
    const unavailable = codeHostUnavailable(codeHost, repo);
    if (unavailable) throw new Error(unavailable);
    const pr = await codeHost.getPullRequest(repo, item.pullRequest.number);
    if (pr.merged) {
      if (!pr.mergeCommitSha) throw new Error('代码平台尚未返回合并提交，等待核对');
      this.recordMerged(item, stage, pr, pr.mergeCommitSha);
    }
  }

  /** 合并前先查询 PR 是否已合并，结论与审批都已持久化，中断后直接重跑即可 */
  async inspectInterrupted(): Promise<InterruptedAttempt> {
    return { kind: 'restart' };
  }
}
