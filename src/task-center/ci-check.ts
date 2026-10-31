/**
 * CI / 预览核对阶段执行器 (CI Check Executor，core 引擎)
 *
 * 交付阶段之后由核心执行，不调用模型：
 * 1. 取工作项草稿 PR 的头提交；没有 PR（项目未接代码平台、或没有改动）则直接放行；
 * 2. 该提交已有 CI 结论（例如重启后重跑）就直接使用，重复收到的结果不会改写它；
 * 3. 否则按间隔轮询 CI：全部通过 → 完成；有失败 → 退回研发；
 *    推送后一段时间仍没有任何检查 → 视为仓库没有 CI 并放行；超过等待上限 → 待人处理；
 * 4. 每次轮询都上报活动，避免被静默超时误杀。
 */
import { codeHostUnavailable, repoRefOf, type CodeHost, withCodeHostAttention } from './code-host.js';
import type { InterruptedAttempt, StageExecution, StageExecutor, StageResult } from './executor.js';
import type { CiResult, TaskStore } from './store.js';

export interface CiCheckExecutorOptions {
  store: TaskStore;
  /** 代码平台；不可用时为原因字符串 */
  codeHost: CodeHost | string;
  /** 可替换的等待函数，测试中用来跳过真实等待 */
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
  /** 可替换的时钟 */
  now?: () => number;
}

/** 可被中止的等待 */
function abortableSleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(new Error('已中止'));
    const timer = setTimeout(resolve, ms);
    signal.addEventListener('abort', () => { clearTimeout(timer); reject(new Error('已中止')); }, { once: true });
  });
}

/** 失败检查项的摘要，作为退回研发的原因 */
export function ciFailureReason(result: CiResult): string {
  const failed = result.checks.filter(check => !['success', 'neutral', 'skipped'].includes(check.conclusion));
  return [
    `CI 未通过（提交 ${result.sha.slice(0, 8)}）：`,
    ...failed.map(check => `- ${check.name}：${check.conclusion}${check.url ? `（${check.url}）` : ''}`),
  ].join('\n');
}

export class CiCheckExecutor implements StageExecutor {
  private readonly sleep: (ms: number, signal: AbortSignal) => Promise<void>;
  private readonly now: () => number;

  constructor(private readonly options: CiCheckExecutorOptions) {
    this.sleep = options.sleep ?? abortableSleep;
    this.now = options.now ?? Date.now;
  }

  /** 代码平台的令牌失效、权限不足、尚未支持或不可用时转为待人处理（见 codeHostAttention） */
  run(execution: StageExecution): Promise<StageResult> {
    return withCodeHostAttention(() => this.execute(execution));
  }

  private async execute({ workItem, project, signal, onActivity }: StageExecution): Promise<StageResult> {
    const { store, codeHost } = this.options;
    const pr = workItem.pullRequest;
    if (!pr || !project.repository) return { output: '没有草稿 PR，跳过 CI 核对' };
    const repo = repoRefOf(project.repository);
    const unavailable = codeHostUnavailable(codeHost, repo);
    if (unavailable || typeof codeHost === 'string') return { output: '', needsAttention: unavailable ?? String(codeHost) };
    // 项目配置经 Zod 补齐默认值；测试里直接构造的项目可能没有 ci 字段，这里给同样的默认值
    const settings = project.ci ?? { pollIntervalMs: 15_000, timeoutMs: 30 * 60_000, noChecksGraceMs: 2 * 60_000 };

    let result = store.getCiResult(workItem.id, pr.headSha);
    const startedAt = this.now();
    while (!result) {
      onActivity?.();
      const status = await codeHost.ciStatus(repo, pr.headSha);
      const elapsed = this.now() - startedAt;
      if (status.state === 'success' || status.state === 'failure' || (status.state === 'none' && elapsed >= settings.noChecksGraceMs)) {
        result = store.recordCiResult({ workItemId: workItem.id, sha: pr.headSha, state: status.state, checks: status.checks, previewUrl: status.previewUrl });
        break;
      }
      if (elapsed >= settings.timeoutMs) {
        return { output: '', needsAttention: `等待 CI 超过 ${Math.round(settings.timeoutMs / 60_000)} 分钟仍无结论（提交 ${pr.headSha.slice(0, 8)}）` };
      }
      await this.sleep(settings.pollIntervalMs, signal);
    }

    if (result.previewUrl && result.previewUrl !== pr.previewUrl) store.setPullRequest(workItem.id, { ...pr, previewUrl: result.previewUrl });
    if (result.state === 'failure') return { output: ciFailureReason(result), rework: { reason: ciFailureReason(result) } };
    const summary = result.state === 'none'
      ? `仓库没有 CI 检查，放行（提交 ${result.sha.slice(0, 8)}）`
      : `CI 全部通过（提交 ${result.sha.slice(0, 8)}，${result.checks.length} 项检查）`;
    return { output: result.previewUrl ? `${summary}；预览：${result.previewUrl}` : summary };
  }

  /** 轮询没有副作用，结论已持久化，中断后直接重跑即可 */
  async inspectInterrupted(): Promise<InterruptedAttempt> {
    return { kind: 'restart' };
  }
}
