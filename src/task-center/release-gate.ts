/** 发布审批绑定仓库、工作流版本、输入、环境和合并提交。派发前保存意图，随后只按平台回执核验。 */
import { createHash } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { CodeHostError, DispatchNotSentError, codeHostUnavailable, releaseBranch, repoRefOf, type CodeHost, type RepoRef, type WorkflowRun } from './code-host.js';
import { assertCurrentAttempt } from './delivery.js';
import type { InterruptedAttempt, StageExecution, StageExecutor, StageResult } from './executor.js';
import type { ExternalOperation, TaskStore, WorkItem } from './store.js';
import { inspectReleaseWorkflows } from './workflow-triggers.js';
import { WorkItemControlError, type WorkItemControlInput } from './work-item-control.js';

export interface ReleaseGateExecutorOptions {
  store: TaskStore;
  codeHost: Pick<CodeHost, 'branchHead' | 'listWorkflows' | 'getWorkflowFile' | 'pinRelease' | 'dispatchWorkflow' | 'getWorkflowRun' | 'deploymentReceipt'> | string;
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
  now?: () => number;
}

export function resolveInputs(inputs: Record<string, string>, mergedSha: string): Record<string, string> {
  return Object.fromEntries(Object.entries(inputs).map(([key, value]) => [key, value.replaceAll('{{mergedSha}}', mergedSha)]));
}

type ReleaseSubject = { repo: RepoRef; mergedSha: string; environment: string; workflow: string; workflowSha: string; ref: string; dispatchRef: string; inputs: Record<string, string> };
type DispatchIntent = ReleaseSubject & { gateId: string; version: string; dispatchedAt: string; runId?: number };
/** runId 为 null：管理员已在 Actions 核对，这条意图没有对应的运行（派发没有发生） */
type AttachReceipt = Pick<WorkItemControlInput, 'stageId' | 'attempt'> & { operationKey: string; runId: number | null; note: string };

/** Actions 运行的创建时间与核心记下的派发时间来自两边的时钟，人工关联时允许的偏差 */
const RUN_CLOCK_SKEW_MS = 60_000;

function dispatchIntent(op: ExternalOperation): DispatchIntent | undefined {
  if (op.result?.protocol !== 'github-dispatch-v2' || op.result.dispatchRejected) return undefined;
  const intent = op.result as Partial<DispatchIntent>;
  if (!intent.repo || !intent.mergedSha || !intent.environment || !intent.workflow || intent.dispatchRef !== releaseBranch(intent.mergedSha)
    || !intent.gateId || !intent.version || !intent.dispatchedAt || !Number.isFinite(Date.parse(intent.dispatchedAt))) return undefined;
  return intent as DispatchIntent;
}

function matchesRun(run: WorkflowRun, id: number, intent: DispatchIntent): boolean {
  return run.id === id && run.event === 'workflow_dispatch' && run.path === intent.workflow
    && run.headSha === intent.mergedSha && run.headBranch === intent.dispatchRef;
}

function releaseVersion({ repo, mergedSha, environment, workflow, workflowSha, ref, dispatchRef, inputs }: ReleaseSubject): string {
  const target = { repo, mergedSha, environment, workflow, workflowSha, ref, dispatchRef };
  return `v2:${createHash('sha256').update(JSON.stringify([target, Object.entries(inputs).sort()])).digest('hex')}`;
}

export class ReleaseGateExecutor implements StageExecutor {
  private readonly now: () => number;
  private readonly sleep: (ms: number, signal: AbortSignal) => Promise<void>;

  constructor(private readonly options: ReleaseGateExecutorOptions) {
    this.now = options.now ?? Date.now;
    this.sleep = options.sleep ?? ((ms, signal) => sleep(ms, undefined, { signal }));
  }

  /** 只暴露人工核对所需的字段，不返回工作流输入。 */
  missingReceipt(item: WorkItem) {
    if (item.status !== 'needs_attention' || item.stoppedAt || item.pausedByInstruction) return undefined;
    const { store } = this.options;
    const stage = store.listStageTasks(item.id).find(s => s.status !== 'completed');
    if (stage?.stageKey !== 'release' || stage.status !== 'needs_attention') return undefined;
    const op = store.listOperations(item.id, 'release').filter(record => !record.result?.dispatchRejected).at(-1);
    const intent = op && dispatchIntent(op);
    if (!op || op.status !== 'pending' || !intent || intent.runId !== undefined) return undefined;
    return { stageId: stage.id, attempt: stage.attempts, operationKey: op.key, repo: `${intent.repo.owner}/${intent.repo.repo}`,
      workflow: intent.workflow, environment: intent.environment, sha: intent.mergedSha, ref: intent.dispatchRef, dispatchedAt: intent.dispatchedAt };
  }

  /**
   * 管理员确认的运行必须带有可独立核验的部署证据。关联本身不派发、不推进阶段。
   * runId 为 null 时登记「确认没有派发」：按平台拒绝派发处理，旧批准不再使用，重试后须重新批准才会派发。
   */
  async attachReceipt(workItemId: string, input: AttachReceipt, actor: string, authorized: () => boolean): Promise<void> {
    const { store, codeHost } = this.options;
    const stage = store.blockedStage(workItemId, input);
    const op = store.getOperation(input.operationKey);
    if (input.runId === null && stage.stageKey === 'release' && op?.kind === 'release' && op.workItemId === workItemId
      && op.result?.dispatchAbsentConfirmed) return;
    const intent = op && dispatchIntent(op);
    if (stage.stageKey !== 'release' || !op || op.kind !== 'release' || op.workItemId !== workItemId || !intent) {
      throw new WorkItemControlError(409, '发布意图与当前受阻阶段不符');
    }
    if (intent.runId === input.runId && op.result?.receiptAttached) return;
    if (this.missingReceipt(store.getWorkItem(workItemId)!)?.operationKey !== op.key) {
      throw new WorkItemControlError(409, '此发布意图不再等待人工关联，请刷新');
    }
    if (input.runId === null) {
      store.attachReleaseReceipt(op, input, actor, authorized);
      return;
    }
    const runId = input.runId;
    const gate = store.getGate(intent.gateId);
    const item = store.getWorkItem(workItemId)!;
    if (gate?.gate !== 'release' || gate.stageId !== stage.id || gate.objectVersion !== intent.version || !gate.decidedBy
      || !intent.inputs || releaseVersion(intent) !== intent.version || item.pullRequest?.mergedSha !== intent.mergedSha) {
      throw new WorkItemControlError(409, '发布意图缺少原批准版本，不能人工关联');
    }
    const unavailable = codeHostUnavailable(codeHost, intent.repo);
    if (unavailable || typeof codeHost === 'string') throw new WorkItemControlError(409, unavailable ?? String(codeHost));
    try {
      const run = await codeHost.getWorkflowRun(intent.repo, runId);
      // 派发时间来自核心时钟，创建时间来自 GitHub（秒精度），允许 RUN_CLOCK_SKEW_MS 的偏差；
      // 固定发布分支、工作流、提交、环境与运行尝试仍把运行绑定到这条意图。
      const since = Math.floor(Date.parse(intent.dispatchedAt) / 1000) * 1000 - RUN_CLOCK_SKEW_MS;
      if (!matchesRun(run, runId, intent) || !(Date.parse(run.createdAt) >= since)) {
        throw new Error('运行的归属、工作流、版本或创建时间与发布意图不符');
      }
      if (run.status !== 'completed' || run.conclusion !== 'success' || !await codeHost.deploymentReceipt(intent.repo, run, intent.environment)) {
        throw new Error(`该运行尚无 ${intent.environment} 的成功部署回执`);
      }
    } catch (error) {
      throw new WorkItemControlError(409, `无法关联运行 ${runId}：${(error as Error).message}`);
    }
    store.attachReleaseReceipt(op, { ...input, runId }, actor, authorized);
  }

  async run(execution: StageExecution): Promise<StageResult> {
    const { workItem, stage, project, signal } = execution;
    const { store, codeHost } = this.options;
    const existing = () => store.listOperations(workItem.id, 'release').filter(op => !op.result?.dispatchRejected).at(-1);
    const prior = existing();
    if (prior) return this.verify(prior, execution);
    const release = project.release;
    if (!release) return { output: '项目未配置发布流水线，合并后结束' };
    const blocked = (reason: string): StageResult => {
      store.voidApprovedGates(stage.id, reason);
      return { output: '', needsAttention: reason };
    };
    const pr = workItem.pullRequest;
    const mergedSha = pr?.mergedSha;
    if (!mergedSha || !project.repository) return blocked('没有合并提交，无法发布');
    const repo = repoRefOf(project.repository);
    const unavailable = codeHostUnavailable(codeHost, repo);
    if (unavailable || typeof codeHost === 'string') return blocked(unavailable ?? String(codeHost));

    let file;
    try {
      const head = await codeHost.branchHead(repo, release.ref);
      if (head !== mergedSha) return blocked(sourceMoved(release.ref, head, mergedSha));
      file = await inspectReleaseWorkflows(codeHost, repo, mergedSha, release);
    } catch (error) { return blocked(`发布配置被拒绝：${(error as Error).message}`); }

    const inputs = resolveInputs(release.inputs ?? {}, mergedSha);
    const subject: ReleaseSubject = { repo, mergedSha, environment: release.environment, workflow: file.path,
      workflowSha: file.sha, ref: release.ref, dispatchRef: releaseBranch(mergedSha), inputs };
    const version = releaseVersion(subject);
    const approved = store.listGates({ stageId: stage.id, status: 'approved' }).find(gate => gate.objectVersion === version);
    assertCurrentAttempt(store, stage);
    if (!approved) {
      const ci = store.getCiResult(workItem.id, pr.headSha);
      const { gate } = store.openGate({
        projectId: project.id, workItemId: workItem.id, stageId: stage.id, gate: 'release',
        subject: { ...subject, prNumber: pr.number }, objectVersion: version,
        evidence: { mergedSha, prUrl: pr.url, ci: ci ? { sha: ci.sha, state: ci.state, checks: ci.checks } : null,
          test: store.listStageTasks(workItem.id).find(s => s.stageKey === 'test')?.result ?? null, workflowTriggers: file.triggers },
      });
      return { output: '', needsAttention: `等待发布审批：合并提交 ${mergedSha.slice(0, 8)} → ${release.environment}（审批 ${gate.id}）` };
    }

    try {
      signal.throwIfAborted();
      if (await codeHost.pinRelease(repo, mergedSha) !== subject.dispatchRef) throw new Error('平台没有确认已批准的固定分支');
    } catch (error) { return blocked(`无法固定发布版本：${(error as Error).message}`); }
    assertCurrentAttempt(store, stage);
    signal.throwIfAborted();
    if (store.getGate(approved.id)?.status !== 'approved') return blocked('发布审批已失效');
    const key = `${releaseKey(workItem, version)}:${approved.id}`;
    const intent = { protocol: 'github-dispatch-v2', ...subject, version, gateId: approved.id, dispatchedAt: new Date(this.now()).toISOString() };
    if (!store.beginRelease(key, workItem.id, intent)) {
      const current = existing();
      return current ? this.verify(current, execution) : blocked('发布意图已改变，请刷新后重试');
    }
    let runId: number;
    try {
      ({ runId } = await codeHost.dispatchWorkflow(repo, release.workflow, subject.dispatchRef, inputs));
      if (!Number.isSafeInteger(runId) || runId < 1) throw new Error('平台没有返回有效运行编号');
    } catch (error) {
      if (error instanceof CodeHostError && [400, 401, 403, 404, 422].includes(error.status)) {
        store.recordOperation({ key, workItemId: workItem.id, kind: 'release', status: 'done', result: { ...intent, dispatchRejected: error.status } });
        return blocked(`平台拒绝派发（${error.status}），请修正后重试并重新审批：${error.message}`);
      }
      // 能确定请求没发出（没取到令牌、连接被拒等）时与明确拒绝相同：不会有运行，重新批准后才再派发
      if (error instanceof DispatchNotSentError) {
        store.recordOperation({ key, workItemId: workItem.id, kind: 'release', status: 'done', result: { ...intent, dispatchRejected: 'not_sent', dispatchError: error.message } });
        return blocked(`派发请求没有发出，没有触发任何运行。恢复后重试当前阶段并重新审批：${error.message}`);
      }
      return this.needsHuman(store.getOperation(key)!, `未取得派发回执，请在 Actions 核对后关联原运行，系统不会重复派发：${(error as Error).message}`);
    }
    store.recordOperation({ key, workItemId: workItem.id, kind: 'release', status: 'pending', result: { ...intent, runId } });
    return this.verify(store.getOperation(key)!, execution);
  }

  private needsHuman(op: ExternalOperation, reason: string): StageResult {
    if (typeof op.result?.gateId === 'string') this.options.store.voidGate(op.result.gateId, reason);
    return { output: '', needsAttention: reason };
  }

  private async verify(op: ExternalOperation, { project, stage, onActivity, signal }: StageExecution): Promise<StageResult> {
    const { store, codeHost } = this.options;
    const result = op.result ?? {};
    if (result.protocol !== 'github-dispatch-v2') {
      const reason = '旧发布记录缺少平台派发回执，请人工核对原发布和实际版本';
      if (op.status === 'done') store.recordOperation({ ...op, status: 'pending', result: { ...result, verificationRequired: reason } });
      store.voidApprovedGates(stage.id, reason);
      return this.needsHuman(op, reason);
    }
    const intent = dispatchIntent(op);
    if (!intent || intent.runId === undefined || intent.runId < 1 || !Number.isSafeInteger(intent.runId)) {
      return this.needsHuman(op, '已登记发布意图，缺少可核验的派发回执，请在 Actions 核对后关联原运行。系统不会重复派发');
    }
    const { runId, repo, environment, mergedSha } = intent;
    const unavailable = codeHostUnavailable(codeHost, repo);
    if (unavailable || typeof codeHost === 'string') return this.needsHuman(op, unavailable ?? String(codeHost));
    const started = this.now();
    for (;;) {
      signal.throwIfAborted();
      onActivity?.();
      let run;
      try { run = await codeHost.getWorkflowRun(repo, runId); }
      catch (error) { return this.needsHuman(op, `无法核验运行 ${runId}，请稍后重试：${(error as Error).message}`); }
      if (!matchesRun(run, runId, intent)) {
        return this.needsHuman(op, `运行 ${runId} 的工作流、触发方式或提交与审批不符，请人工核对部署版本`);
      }
      if (run.status === 'completed') {
        const finished = { ...result, runUrl: run.url, runAttempt: run.attempt, conclusion: run.conclusion, headSha: run.headSha };
        if (run.conclusion !== 'success') {
          store.recordOperation({ ...op, status: 'done', result: finished });
          return this.needsHuman(op, `发布运行结束但未成功（${run.conclusion}）：${run.url}`);
        }
        let deploymentId;
        try { deploymentId = await codeHost.deploymentReceipt(repo, run, environment); }
        catch (error) { return this.needsHuman(op, `无法核验部署：${(error as Error).message}`); }
        if (!deploymentId) {
          store.recordOperation({ ...op, status: 'pending', result: finished });
          return this.needsHuman(op, `工作流成功，等待 ${environment} 对该运行和提交的部署回执，请核对后重试`);
        }
        store.recordOperation({ ...op, status: 'done', result: { ...finished, deploymentId, verifiedAt: new Date(this.now()).toISOString() } });
        return { output: `已核验：发布到 ${environment} 成功（运行 ${run.url}，部署 #${deploymentId}，合并提交 ${mergedSha.slice(0, 8)}）` };
      }
      if (this.now() - started >= (project.release?.verifyTimeoutMs ?? 3_600_000)) return this.needsHuman(op, `发布运行尚未结束，请稍后重试核验：${run.url}`);
      await this.sleep(project.release?.pollIntervalMs ?? 15_000, signal);
    }
  }

  async inspectInterrupted(): Promise<InterruptedAttempt> { return { kind: 'restart' }; }
}

/**
 * 发布来源已不指向本任务的合并提交（多半是之后又合入了改动）。此时发布本任务的提交会回退后来的改动，
 * 所以这里一直受阻；本任务的改动会随之后的发布上线，应停止本任务。
 */
function sourceMoved(ref: string, head: string | undefined, mergedSha: string): string {
  const now = head ? `当前指向 ${head.slice(0, 8)}` : '已不存在';
  return `发布来源 ${ref} ${now}，不再是本任务的合并提交 ${mergedSha.slice(0, 8)}（通常是之后又合入了改动）。`
    + `单独发布本任务的提交会回退之后合入的改动，核心不会这样做，重试也会停在这里。`
    + `若 ${ref} 的新提交已包含本任务的合并，它会随之后的发布一起上线，请停止此任务（不会撤销已合并的代码）；`
    + `若 ${ref} 被改回本提交，可再重试`;
}

export function releaseKey(workItem: WorkItem, version: string): string { return `${workItem.id}:release:${version}`; }
