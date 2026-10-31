/**
 * 发布门禁与核验阶段执行器 (Release Gate Executor，core 引擎)
 *
 * 合并门禁之后由核心执行，不调用模型：
 * 1. 项目没配发布流水线 → 合并后即结束；
 * 2. 已触发过（按「工作项 + 审批对象版本」记录）→ 不再触发，只找到那次运行并核验，重启或重复事件都不会重复发布；
 * 3. 检查发布闸门：发布工作流只能手动触发，仓库里也没有推送即发布的工作流，否则拒绝并说明原因；
 * 4. 审批对象 = 合并提交 + 目标环境 + 流水线配置（工作流文件版本与输入），任何一项变化旧审批作废；
 * 5. 已批准 → 先落「准备触发」记录再触发 workflow_dispatch，找到这次运行后轮询到结束：成功即「已核验」，失败转待人处理；
 *    待定 → 开（或沿用）审批，阶段待人处理。
 */
import { createHash } from 'node:crypto';
import { codeHostUnavailable, repoRefOf, type CodeHost, type RepoRef, type WorkflowRun, withCodeHostAttention } from './code-host.js';
import type { ProjectConfig } from './config.js';
import type { InterruptedAttempt, StageExecution, StageExecutor, StageResult } from './executor.js';
import type { ExternalOperation, TaskStore, WorkItem } from './store.js';
import { parseWorkflowTriggers, releaseGateViolation } from './workflow-triggers.js';

export interface ReleaseGateExecutorOptions {
  store: TaskStore;
  /** 代码平台；不可用时为原因字符串 */
  codeHost: CodeHost | string;
  /** 可替换的等待函数，测试中用来跳过真实等待 */
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
  now?: () => number;
}

/** 触发后寻找对应运行的最长时间：GitHub 通常几秒内就能查到新运行 */
const FIND_RUN_TIMEOUT_MS = 2 * 60_000;
/** 寻找运行时允许的时钟偏差：只认触发时刻前后这个范围内创建的运行 */
const CLOCK_SKEW_MS = 30_000;

function abortableSleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(new Error('已中止'));
    const timer = setTimeout(resolve, ms);
    signal.addEventListener('abort', () => { clearTimeout(timer); reject(new Error('已中止')); }, { once: true });
  });
}

/** 把输入里的 {{mergedSha}} 替换为合并提交 */
export function resolveInputs(inputs: Record<string, string>, mergedSha: string): Record<string, string> {
  return Object.fromEntries(Object.entries(inputs).map(([key, value]) => [key, value.replaceAll('{{mergedSha}}', mergedSha)]));
}

/** 发布审批的对象版本：合并提交、环境、工作流文件版本、输入任一变化都会得到不同版本 */
export function releaseVersion(mergedSha: string, environment: string, workflowSha: string, inputs: Record<string, string>): string {
  const inputsHash = createHash('sha256').update(JSON.stringify(Object.entries(inputs).sort())).digest('hex').slice(0, 12);
  return `${mergedSha}|${environment}|${workflowSha}|${inputsHash}`;
}

export class ReleaseGateExecutor implements StageExecutor {
  private readonly sleep: (ms: number, signal: AbortSignal) => Promise<void>;
  private readonly now: () => number;

  constructor(private readonly options: ReleaseGateExecutorOptions) {
    this.sleep = options.sleep ?? abortableSleep;
    this.now = options.now ?? Date.now;
  }

  /** 代码平台的令牌失效、权限不足、尚未支持或不可用时转为待人处理（见 codeHostAttention） */
  run(execution: StageExecution): Promise<StageResult> {
    return withCodeHostAttention(() => this.execute(execution));
  }

  private async execute({ workItem, stage, project, signal, onActivity }: StageExecution): Promise<StageResult> {
    const { store, codeHost } = this.options;
    const release = project.release;
    if (!release) return { output: '项目未配置发布流水线，合并后结束' };
    /** 触发之前就需要人处理：作废该阶段已有的批准，否则旧批准会把阶段反复放回就绪 */
    const blocked = (reason: string): StageResult => {
      store.voidApprovedGates(stage.id, `发布前检查未通过，批准作废：${reason}`);
      return { output: '', needsAttention: reason };
    };
    const mergedSha = workItem.pullRequest?.mergedSha;
    if (!mergedSha || !project.repository) return blocked('没有合并提交，无法发布');
    const repo = repoRefOf(project.repository);
    const unavailable = codeHostUnavailable(codeHost, repo);
    if (unavailable || typeof codeHost === 'string') return blocked(unavailable ?? String(codeHost));
    const path = `.github/workflows/${release.workflow}`;

    // 已触发过的发布：只核验，不再触发
    const triggered = this.findTriggered(workItem);
    if (triggered) return this.verify(repo, project, workItem, triggered, signal, onActivity);

    // 发布闸门：发布工作流只能手动触发，仓库里也没有推送即发布的工作流
    const file = await codeHost.getWorkflowFile(repo, path, release.ref);
    if (!file) return blocked(`发布工作流 ${path} 在 ${release.ref} 上不存在`);
    const others = [];
    for (const workflow of await codeHost.listWorkflows(repo)) {
      if (workflow.path === path) continue;
      const content = await codeHost.getWorkflowFile(repo, workflow.path, release.ref);
      if (content) others.push({ path: workflow.path, name: workflow.name, triggers: parseWorkflowTriggers(content.content) });
    }
    const violation = releaseGateViolation({ path, triggers: parseWorkflowTriggers(file.content) }, others);
    if (violation) return blocked(`发布配置被拒绝：${violation}`);

    const inputs = resolveInputs(release.inputs ?? {}, mergedSha);
    const version = releaseVersion(mergedSha, release.environment, file.sha, inputs);
    const approved = store.listGates({ stageId: stage.id, status: 'approved' }).find(gate => gate.objectVersion === version);
    if (!approved) {
      const ci = store.getCiResult(workItem.id, workItem.pullRequest!.headSha);
      const { gate } = store.openGate({
        projectId: project.id, workItemId: workItem.id, stageId: stage.id, gate: 'release',
        subject: { mergedSha, environment: release.environment, workflow: path, workflowSha: file.sha, ref: release.ref, inputs, prNumber: workItem.pullRequest!.number },
        objectVersion: version,
        evidence: {
          mergedSha,
          prUrl: workItem.pullRequest!.url,
          ci: ci ? { sha: ci.sha, state: ci.state, checks: ci.checks } : null,
          test: store.listStageTasks(workItem.id).find(s => s.stageKey === 'test')?.result ?? null,
          workflowTriggers: parseWorkflowTriggers(file.content),
        },
      });
      return { output: '', needsAttention: `等待发布审批：合并提交 ${mergedSha.slice(0, 8)} → ${release.environment}（审批 ${gate.id}）` };
    }

    // 先落「准备触发」记录再触发：触发后崩溃也能据此找回那次运行，而不是再触发一次
    const key = releaseKey(workItem, version);
    const dispatchedAt = new Date(this.now()).toISOString();
    store.recordOperation({ key, workItemId: workItem.id, kind: 'release', status: 'pending', result: { dispatchedAt, version, gateId: approved.id, environment: release.environment } });
    await codeHost.dispatchWorkflow(repo, release.workflow, release.ref, inputs);
    return this.verify(repo, project, workItem, store.getOperation(key)!, signal, onActivity);
  }

  /**
   * 已触发的发布需要人处理时（运行失败、找不到运行、核验超时），作废那次批准：
   * 批准已经用掉，否则阶段一落到待人处理就会被「已批准」放回就绪，反复核验同一个结果。
   */
  private needsHuman(op: ExternalOperation, reason: string): StageResult {
    const gateId = op.result?.gateId as string | undefined;
    if (gateId) this.options.store.voidGate(gateId, `发布已触发，批准已使用：${reason}`);
    return { output: '', needsAttention: reason };
  }

  /** 该工作项最近一次触发过的发布（任一版本） */
  private findTriggered(workItem: WorkItem): ExternalOperation | undefined {
    return this.options.store.listOperations(workItem.id, 'release').at(-1);
  }

  /**
   * 找到触发产生的运行并轮询到结束。
   * 找不到运行时不敢再触发（可能已经触发过），转待人处理。
   */
  private async verify(
    repo: RepoRef, project: ProjectConfig, workItem: WorkItem, op: ExternalOperation,
    signal: AbortSignal, onActivity?: () => void,
  ): Promise<StageResult> {
    const { store } = this.options;
    const codeHost = this.options.codeHost as CodeHost;
    const release = project.release!;
    const result = op.result ?? {};
    let runId = result.runId as number | undefined;

    if (!runId) {
      const dispatchedAt = Date.parse(result.dispatchedAt as string);
      const since = new Date(dispatchedAt - CLOCK_SKEW_MS).toISOString();
      const started = this.now();
      while (!runId) {
        onActivity?.();
        const runs = await codeHost.listDispatchRuns(repo, release.workflow, since);
        // 只认触发时刻之后创建、最早的那次；同一时间段内多次触发时也按时间先后对应
        const match = runs
          .filter(run => Date.parse(run.createdAt) >= dispatchedAt - CLOCK_SKEW_MS)
          .sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt))[0];
        if (match) {
          runId = match.id;
          store.recordOperation({ ...op, status: 'pending', result: { ...result, runId, runUrl: match.url } });
          break;
        }
        if (this.now() - started >= FIND_RUN_TIMEOUT_MS) {
          return this.needsHuman(op, `已触发发布，但 ${Math.round(FIND_RUN_TIMEOUT_MS / 60_000)} 分钟内没找到对应的运行；为避免重复发布不会再次触发，请到仓库 Actions 页确认`);
        }
        await this.sleep(release.pollIntervalMs, signal);
      }
    }

    const started = this.now();
    for (;;) {
      onActivity?.();
      const run: WorkflowRun = await codeHost.getWorkflowRun(repo, runId!);
      if (run.status === 'completed') {
        const done = { ...result, runId: run.id, runUrl: run.url, conclusion: run.conclusion, headSha: run.headSha, verifiedAt: new Date(this.now()).toISOString() };
        store.recordOperation({ ...op, status: 'done', result: done });
        if (run.conclusion === 'success') {
          return { output: `已核验：发布到 ${release.environment} 成功（运行 ${run.url}，合并提交 ${(result.version as string | undefined)?.slice(0, 8) ?? ''}）` };
        }
        return this.needsHuman(op, `发布运行结束但未成功（${run.conclusion}）：${run.url}`);
      }
      if (this.now() - started >= release.verifyTimeoutMs) {
        return this.needsHuman(op, `发布运行超过 ${Math.round(release.verifyTimeoutMs / 60_000)} 分钟仍未结束：${run.url}`);
      }
      await this.sleep(release.pollIntervalMs, signal);
    }
  }

  /** 是否已触发、是否已核验都记录在外部操作里，中断后重跑会接着核验，不会重复触发 */
  async inspectInterrupted(): Promise<InterruptedAttempt> {
    return { kind: 'restart' };
  }
}

/** 发布操作的业务键：同一工作项、同一审批对象版本只触发一次 */
export function releaseKey(workItem: WorkItem, version: string): string {
  return `${workItem.id}:release:${version}`;
}

