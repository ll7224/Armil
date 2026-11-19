/**
 * 合并门禁阶段执行器 (Merge Gate Executor，core 引擎)
 *
 * 测试通过后由核心执行，不调用模型：
 * 1. 读取 PR 当前状态：已合并且头提交经过核对 → 直接完成（重启后补做不会重复合并），头提交未经核对 → 待人处理；已关闭 → 待人处理；
 * 2. 审批绑定仓库、PR、目标、头提交及证据：该版本已有批准 → 再核对目标与提交后执行合并；
 * 3. 否则开（或沿用）该版本的待定审批，附 CI 与测试证据，阶段待人处理；旧版本的审批自动作废；
 * 4. 管理员的决定由存储层处理阶段去向：批准 → 回到就绪再次执行本步合并；要求修改 → 退回研发；拒绝 / 停止 → 失败。
 */
import { createHash } from 'node:crypto';
import { inspectReleaseWorkflows } from './workflow-triggers.js';
import type { ProjectConfig } from './config.js';
import type { CiStatus, CodeHost, MergeMethod, PullRequestState, RepoRef } from './code-host.js';
import { CodeHostError, codeHostUnavailable, repoRefOf, withCodeHostAttention } from './code-host.js';
import type { InterruptedAttempt, StageExecution, StageExecutor, StageResult } from './executor.js';
import { assertCurrentAttempt, operationKey, operationKeyPrefix } from './delivery.js';
import type { StageTask, TaskStore, WorkItem } from './store.js';

export interface MergeGateExecutorOptions {
  store: TaskStore;
  /** 代码平台；不可用时为原因字符串 */
  codeHost: Pick<CodeHost, 'getPullRequest' | 'ciStatus' | 'verifyMergeCandidate' | 'listWorkflows' | 'getWorkflowFile' | 'markReadyForReview' | 'mergePullRequest'> | string;
  /** 改动规模（审批规则「低风险合并」的条件之一，写进证据）；缺省时证据里没有，规则不会代办 */
  diffSize?: (projectId: string, workItemId: string) => Promise<{ headSha: string; files: number; lines: number; binary: boolean } | undefined>;
}

const ciEvidence = (ci: CiStatus) => ({ state: ci.state, previewUrl: ci.previewUrl,
  checks: ci.checks.map(check => ({ check, key: JSON.stringify(check) })).sort((a, b) => a.key.localeCompare(b.key)).map(row => row.check) });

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

  private async execute({ workItem, stage, project, signal }: StageExecution): Promise<StageResult> {
    const { store, codeHost } = this.options;
    const ref = workItem.pullRequest;
    if (!ref || !project.repository) return { output: '没有草稿 PR，无需合并' };
    const repo = repoRefOf(project.repository);
    const block = (reason: string): StageResult => {
      assertCurrentAttempt(store, stage);
      signal.throwIfAborted();
      for (const gate of store.listGates({ stageId: stage.id }).filter(g => g.status === 'pending' || g.status === 'approved')) store.voidGate(gate.id, reason);
      return { output: '', needsAttention: reason };
    };
    const unavailable = codeHostUnavailable(codeHost, repo);
    if (unavailable || typeof codeHost === 'string') return block(unavailable ?? String(codeHost));

    let pr: PullRequestState;
    try { pr = await codeHost.getPullRequest(repo, ref.number); }
    catch (error) { return block(`无法核对 PR #${ref.number}：${(error as Error).message}`); }
    const base = project.repository.baseBranch;
    if (pr.number !== ref.number || pr.baseBranch !== base) return block(`PR #${ref.number} 的目标分支不符（收到 #${pr.number} → ${pr.baseBranch ?? '未知'}，需要 ${base}），请核对后重试`);
    if (pr.merged) {
      if (!pr.mergeCommitSha) return block('等待平台确认合并提交');
      const unverified = this.unverifiedMerge(workItem.id, pr);
      return unverified ? block(unverified) : this.recordMerged(workItem, stage, pr, pr.mergeCommitSha);
    }
    if (pr.state === 'closed') return block(`PR #${pr.number} 已在流程之外被关闭，无法合并`);
    if (pr.headSha !== ref.headSha) {
      // 有人在流程之外推送：记下新的头提交，旧版本的审批随即作废
      store.setPullRequest(workItem.id, { number: ref.number, url: ref.url, branch: ref.branch, headSha: pr.headSha });
    }

    const cached = store.getCiResult(workItem.id, pr.headSha);
    let live: CiStatus;
    try { live = await codeHost.ciStatus(repo, pr.headSha); }
    catch (error) { return block(`无法核对最新 CI：${(error as Error).message}`); }
    assertCurrentAttempt(store, stage);
    signal.throwIfAborted();
    const checksMissing = live.state === 'none' && cached && cached.state !== 'none';
    if (cached && !checksMissing && live.state !== 'pending') {
      store.refreshCiResult({ ...live, workItemId: workItem.id, sha: pr.headSha, state: live.state });
    }
    if (live.state === 'pending' || live.state === 'failure' || checksMissing) {
      return block('该提交的 CI 未通过、检查缺失或正在重新运行，请核对后重试');
    }
    if (project.repository.manualMerge !== false) {
      if (project.release) {
        try {
          const candidate = await codeHost.verifyMergeCandidate(repo, pr, base);
          await inspectReleaseWorkflows(codeHost, repo, candidate, project.release);
        } catch (error) { return block(`合并前发布检查未通过：${(error as Error).message}`); }
      }
      return block(`请在代码平台核对并手动合并 PR #${pr.number} 到 ${base}，完成后重试当前阶段`);
    }
    const evidence = mergeEvidence(store, store.getWorkItem(workItem.id)!, pr);
    const subject = { repo, prNumber: pr.number, prUrl: pr.url, headSha: pr.headSha, baseBranch: base };
    // 未经本系统测试的新头提交仍须人工决定；其平台 CI 的版本也不能在批准后变化。
    const checksVersion = JSON.stringify(ciEvidence(live));
    const version = `v2:${createHash('sha256').update(JSON.stringify([repo, pr.number, base, pr.headSha, checksVersion, Boolean(cached), evidence.test])).digest('hex')}`;
    const approved = store.listGates({ stageId: stage.id, status: 'approved' }).find(gate => gate.objectVersion === version);
    if (approved) {
      const key = operationKey(workItem, stage, 'merge');
      let candidate: string | undefined;
      if (project.release) {
        try {
          candidate = await codeHost.verifyMergeCandidate(repo, pr, base);
          await inspectReleaseWorkflows(codeHost, repo, candidate, project.release);
        } catch (error) { return block(`合并前发布检查未通过：${(error as Error).message}`); }
      }
      assertCurrentAttempt(store, stage);
      signal.throwIfAborted();
      try {
        await codeHost.markReadyForReview(repo, pr);
        try {
          if (JSON.stringify(ciEvidence(await codeHost.ciStatus(repo, pr.headSha))) !== checksVersion) return block('合并前 CI 已变化，请重新核对并审批');
          const latest = await codeHost.getPullRequest(repo, pr.number);
          if (latest.number !== pr.number || latest.state !== 'open' || latest.headSha !== pr.headSha || latest.baseBranch !== base
            || (candidate && latest.mergeCandidate?.sha !== candidate)) return block('核对期间 PR 的状态、目标或合并候选已变化，请重新核对');
        } catch (error) { return block(`未能取得最新合并证据：${(error as Error).message}`); }
        assertCurrentAttempt(store, stage);
        signal.throwIfAborted();
        if (store.getGate(approved.id)?.status !== 'approved') return block('合并审批已失效');
        const method: MergeMethod = project.repository.mergeMethod ?? 'squash';
        store.recordOperation({ key, workItemId: workItem.id, kind: 'merge', status: 'pending', result: { headSha: pr.headSha, baseBranch: base, gateId: approved.id } });
        const merged = await codeHost.mergePullRequest(repo, pr.number, pr.headSha, method);
        // 两个平台的合并接口都只原子约束头提交。无法核对目标的合并不能放行后续发布。
        let confirmed;
        try { confirmed = await codeHost.getPullRequest(repo, pr.number); }
        catch (error) { return block(`合并已发出，尚不能核对平台结果：${(error as Error).message}`); }
        if (!confirmed.merged || confirmed.number !== pr.number || confirmed.baseBranch !== base || confirmed.mergeCommitSha !== merged.sha) {
          return block('合并结果尚未确认到批准的目标分支，请在代码平台核对后重试');
        }
        return this.recordMerged(workItem, stage, confirmed, merged.sha, approved.id);
      } catch (error) {
        // 平台拒绝（头提交已变化、存在冲突、分支保护等）：作废这次批准，按同一提交重新开审批并附上失败原因；
        // 否则同一个批准会让阶段反复就绪、反复合并失败
        if (!(error instanceof CodeHostError)) throw error;
        store.voidGate(approved.id, `合并失败，批准作废：${error.message}`);
        const { gate } = store.openGate({
          projectId: project.id, workItemId: workItem.id, stageId: stage.id, gate: 'merge',
          subject,
          objectVersion: version,
          evidence: { ...evidence, ...await this.diffEvidence(project.id, workItem.id), mergeError: error.message },
        });
        return { output: '', needsAttention: `合并失败，需要处理后重新审批（审批 ${gate.id}）：${error.message}` };
      }
    }

    const { gate } = store.openGate({
      projectId: project.id, workItemId: workItem.id, stageId: stage.id, gate: 'merge',
      subject,
      objectVersion: version,
      evidence: { ...evidence, ...await this.diffEvidence(project.id, workItem.id) },
    });
    return { output: '', needsAttention: `等待合并审批：PR #${pr.number}（提交 ${pr.headSha.slice(0, 8)}，审批 ${gate.id}）` };
  }

  /**
   * 平台上已合并的头提交是否经过核对：须是本系统 CI 核对过且未失败的提交，
   * 或核心按批准发起合并时登记的头提交（管理员审批过的流程外推送）。
   * @returns 不能回填时给管理员看的原因；可以回填时为 undefined
   */
  private unverifiedMerge(workItemId: string, pr: PullRequestState): string | undefined {
    const { store } = this.options;
    const ci = store.getCiResult(workItemId, pr.headSha);
    if (ci && ci.state !== 'failure') return undefined;
    const approvedHead = store.listOperations(workItemId, 'merge')
      .some(op => typeof op.result?.gateId === 'string' && op.result.headSha === pr.headSha);
    if (approvedHead) return undefined;
    return `PR #${pr.number} 在平台上合并时的头提交 ${pr.headSha.slice(0, 8)} 没有通过本系统的 CI 与测试核对（可能是流程之外的推送），`
      + '核心不据此回填合并或继续发布；请在代码平台核对这次合并后决定是否停止任务';
  }

  /** 记下合并结果并完成阶段 */
  private recordMerged(workItem: WorkItem, stage: StageTask, pr: PullRequestState, mergedSha: string, gateId?: string): StageResult {
    const { store } = this.options;
    const key = operationKey(workItem, stage, 'merge');
    store.recordOperation({
      key, workItemId: workItem.id, kind: 'merge', status: 'done',
      result: { mergedSha, headSha: pr.headSha, baseBranch: pr.baseBranch, ...(gateId ? { gateId } : {}) },
    });
    // 合并已确认：先前尝试在合并前后被中断留下的待确认记录随之了结
    store.supersedeOperations({ workItemId: workItem.id, kind: 'merge', keyPrefix: operationKeyPrefix(workItem, stage), by: key });
    const ref = store.getWorkItem(workItem.id)!.pullRequest!;
    store.setPullRequest(workItem.id, { ...ref, ...(ref.headSha === pr.headSha ? {} : { headSha: pr.headSha, previewUrl: undefined }), mergedSha });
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
      if (pr.baseBranch !== project.repository.baseBranch) throw new Error('PR 合入了其他目标分支，需人工核对');
      if (!pr.mergeCommitSha) throw new Error('代码平台尚未返回合并提交，等待核对');
      const unverified = this.unverifiedMerge(item.id, pr);
      if (unverified) throw new Error(unverified);
      this.recordMerged(item, stage, pr, pr.mergeCommitSha);
    }
  }

  /** 合并前先查询 PR 是否已合并，结论与审批都已持久化，中断后直接重跑即可 */
  async inspectInterrupted(): Promise<InterruptedAttempt> {
    return { kind: 'restart' };
  }
}
