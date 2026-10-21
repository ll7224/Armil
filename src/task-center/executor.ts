import { ClaudeAdapter } from '../cli/claude-adapter.js';
import { runCli } from '../cli/runner.js';
import type { CliAdapter, CliEvent } from '../cli/types.js';
import type { ProjectConfig } from './config.js';
import type { StageTask, WorkItem } from './store.js';

/** 一次执行尝试可用的模型代理入口：CLI 只拿到临时令牌，拿不到真实 API Key */
export interface ModelAccess {
  /** 本次尝试专属的代理访问令牌，执行结束即作废 */
  token: string;
  /** 交给 Claude Code 的 ANTHROPIC_BASE_URL，形如 http://127.0.0.1:7421/anthropic */
  anthropicBaseUrl: string;
  /** 交给 Codex 的 OPENAI_BASE_URL，形如 http://127.0.0.1:7421/openai/v1 */
  openaiBaseUrl: string;
}

export interface StageExecution {
  workItem: WorkItem;
  stage: StageTask;
  project: ProjectConfig;
  signal: AbortSignal;
  /** 调度器配置了模型代理时提供；CLI 的所有模型请求都应经由它 */
  modelAccess?: ModelAccess;
  onEvent?: (event: CliEvent) => void;
}

/**
 * 把模型代理入口转换为 CLI 环境变量。
 * 同时覆盖 API_KEY 与 AUTH_TOKEN，确保宿主进程环境里的真实 Key 不会被 CLI 读到并发往代理。
 */
export function modelAccessEnv(access: ModelAccess): Record<string, string> {
  return {
    ANTHROPIC_BASE_URL: access.anthropicBaseUrl,
    ANTHROPIC_API_KEY: access.token,
    ANTHROPIC_AUTH_TOKEN: access.token,
    OPENAI_BASE_URL: access.openaiBaseUrl,
    OPENAI_API_KEY: access.token,
  };
}

/** What a previous, interrupted attempt left behind, as judged by the executor that ran it. */
export type InterruptedAttempt =
  | { kind: 'restart' }
  | { kind: 'completed'; output: string }
  | { kind: 'unknown'; reason: string };

export interface StageExecutor {
  run(execution: StageExecution): Promise<{ output: string }>;
  inspectInterrupted(stage: StageTask, project: ProjectConfig): Promise<InterruptedAttempt>;
}

export function stagePrompt(workItem: WorkItem, stage: StageTask): string {
  return [
    `阶段：${stage.stageKey}`,
    `任务：${workItem.title}`,
    `目标：${workItem.goal}`,
    ...(workItem.background ? [`背景：${workItem.background}`] : []),
  ].join('\n');
}

export interface CliStageExecutorOptions {
  timeoutMs?: number;
  /** Only an executor that cannot touch the workspace may blindly rerun an interrupted stage. */
  sideEffectFree?: boolean;
}

export class CliStageExecutor implements StageExecutor {
  constructor(
    private readonly adapterFor: (stage: StageTask) => CliAdapter,
    private readonly options: CliStageExecutorOptions = {},
  ) {}

  async inspectInterrupted(): Promise<InterruptedAttempt> {
    return this.options.sideEffectFree
      ? { kind: 'restart' }
      : { kind: 'unknown', reason: '核心重启时该阶段正在执行，CLI 可能已修改工作区，无法确认执行结果' };
  }

  async run({ workItem, stage, project, signal, modelAccess, onEvent }: StageExecution): Promise<{ output: string }> {
    const result = await runCli({
      env: modelAccess ? modelAccessEnv(modelAccess) : undefined,
      adapter: this.adapterFor(stage),
      prompt: stagePrompt(workItem, stage),
      cwd: project.workspaceDir,
      signal,
      timeoutMs: this.options.timeoutMs,
      allowedTools: [],
      onEvent,
    });
    return { output: result.answer };
  }
}

/** Replays a fixed Claude stream-json transcript through the real runner, without calling any model. */
export class MockCliAdapter implements CliAdapter {
  readonly id = 'claude' as const;
  readonly command = process.execPath;
  readonly displayName = 'Mock CLI';
  private readonly parser = new ClaudeAdapter();

  constructor(private readonly stepDelayMs = 20) {}

  parseEvents(line: string): CliEvent[] {
    return this.parser.parseEvents(line);
  }

  buildResumeArgs(prompt: string): string[] {
    return this.buildArgs(prompt);
  }

  buildCompactPlan(): never {
    throw new Error('模拟 CLI 不支持上下文压缩');
  }

  buildArgs(prompt: string): string[] {
    const stage = /^阶段：(.+)$/m.exec(prompt)?.[1] ?? 'unknown';
    const events = [
      { type: 'system', subtype: 'init', session_id: `mock-${stage}` },
      { type: 'assistant', message: { content: [{ type: 'text', text: `正在执行 ${stage}` }] } },
      { type: 'result', subtype: 'success', result: `模拟执行完成：${stage}`, session_id: `mock-${stage}` },
    ];
    const script = `(async () => { for (const event of ${JSON.stringify(events)}) {
      process.stdout.write(JSON.stringify(event) + '\\n');
      await new Promise(resolve => setTimeout(resolve, ${this.stepDelayMs}));
    } })();`;
    return ['-e', script];
  }
}

export function createMockExecutor(stepDelayMs?: number): StageExecutor {
  const adapter = new MockCliAdapter(stepDelayMs);
  return new CliStageExecutor(() => adapter, { sideEffectFree: true });
}
