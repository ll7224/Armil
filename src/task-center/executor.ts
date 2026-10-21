import { ClaudeAdapter } from '../cli/claude-adapter.js';
import { runCli } from '../cli/runner.js';
import type { CliAdapter, CliEvent } from '../cli/types.js';
import type { ProjectConfig } from './config.js';
import type { StageTask, WorkItem } from './store.js';

export interface StageExecution {
  workItem: WorkItem;
  stage: StageTask;
  project: ProjectConfig;
  signal: AbortSignal;
  onEvent?: (event: CliEvent) => void;
}

export interface StageExecutor {
  run(execution: StageExecution): Promise<{ output: string }>;
}

export function stagePrompt(workItem: WorkItem, stage: StageTask): string {
  return [
    `阶段：${stage.stageKey}`,
    `任务：${workItem.title}`,
    `目标：${workItem.goal}`,
    ...(workItem.background ? [`背景：${workItem.background}`] : []),
  ].join('\n');
}

export class CliStageExecutor implements StageExecutor {
  constructor(
    private readonly adapterFor: (stage: StageTask) => CliAdapter,
    private readonly timeoutMs?: number,
  ) {}

  async run({ workItem, stage, project, signal, onEvent }: StageExecution): Promise<{ output: string }> {
    const result = await runCli({
      adapter: this.adapterFor(stage),
      prompt: stagePrompt(workItem, stage),
      cwd: project.workspaceDir,
      signal,
      timeoutMs: this.timeoutMs,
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
  return new CliStageExecutor(() => adapter);
}
