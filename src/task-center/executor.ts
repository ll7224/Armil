/**
 * 阶段执行器 (Stage Executor)
 *
 * 调度器只依赖 StageExecutor 接口：run 执行一个阶段，inspectInterrupted 判断中断的尝试如何收尾。
 * CliStageExecutor 经 src/cli/runner.ts 启动真实 CLI；模拟执行器回放固定事件流，不调用模型。
 */
import type { AttachmentMeta } from './attachments.js';
import { ClaudeAdapter } from '../cli/claude-adapter.js';
import { runCli } from '../cli/runner.js';
import type { CliAdapter, CliEvent } from '../cli/types.js';
import type { AgentConfig, ModelRoute, ProjectConfig } from './config.js';
import { PLAN_SECTIONS } from './product.js';
import type { StageFollowUp, StageTask, WorkItem } from './store.js';

/** 一次执行尝试可用的模型代理入口：CLI 只拿到临时令牌，拿不到真实 API Key */
export interface ModelAccess {
  /** 本次尝试专属的代理访问令牌，执行结束即作废 */
  token: string;
  /** 交给 Claude Code 的 ANTHROPIC_BASE_URL，形如 http://127.0.0.1:7421/anthropic */
  anthropicBaseUrl: string;
  /** 交给 Codex 的 OPENAI_BASE_URL，形如 http://127.0.0.1:7421/openai/v1 */
  openaiBaseUrl: string;
  /** 交给 Gemini CLI 的 GOOGLE_GEMINI_BASE_URL，形如 http://127.0.0.1:7421/google；只有直连路径（分类、评分、讨论）时可省略 */
  googleBaseUrl?: string;
  /** 本次尝试的非机密连接快照；旧项目上游使用缺省值 */
  connection?: ModelRoute;
}

/** 一次阶段执行的全部输入 */
export interface StageExecution {
  workItem: WorkItem;
  stage: StageTask;
  project: ProjectConfig;
  /** 调度器为该阶段挑选的 Agent，决定引擎、模型与角色提示 */
  agent: AgentConfig;
  /** 停机、失去租约或被暂停时触发，执行器应尽快结束 */
  signal: AbortSignal;
  /** 调度器配置了模型代理时提供；CLI 的所有模型请求都应经由它 */
  modelAccess?: ModelAccess;
  /** 管理员已批准的越界事项及说明，写进提示词，让重新开始的执行知道可以做什么 */
  approvals?: string[];
  /** 核心补充的阶段输入（已批准的方案、澄清问答、方案修改意见等），见 product.ts 的 stageBriefing */
  briefing?: string[];
  /** CLI 实时事件回调（工具调用、文本输出等） */
  onEvent?: (event: CliEvent) => void;
  /** 每当执行有任何输出时调用；调度器据此续租并判断静默超时 */
  onActivity?: () => void;
  /** 调度器把尝试派给的远端机器（D24）；未设置时在本机执行 */
  machineId?: string;
}

/**
 * 调度器中止执行时附带的原因（AbortSignal.reason）：
 * - shutdown：核心正常停机，执行器应「脱离」而不是终止，让下一个核心接回仍在运行的容器；
 * - 其他：失去租约、被暂停、静默超时等，执行器应终止执行。
 */
/** 确认旧执行退出的用途：受阻任务的重试 / 停止，或运行中纠正 */
export type StopPurpose = 'control' | 'instruction';

export interface StopReason {
  /** instruction：管理员追加了执行要求（PC-02），旧尝试终止、结果不再写回 */
  kind: 'shutdown' | 'lease-lost' | 'paused' | 'silent' | 'instruction';
  message: string;
}

/** 本次中止是否为核心停机（执行器应脱离而非终止） */
export function isShutdown(signal: AbortSignal): boolean {
  return (signal.reason as StopReason | undefined)?.kind === 'shutdown';
}

/**
 * 固定 Claude Code 可能请求的所有模型：主模型、子代理与各档位别名都用 Agent 的 model，后台小事用 smallModel（缺省同 model）。
 * 不固定时 Claude Code 会按内置默认值请求其他模型，它们不在供应商启用的目录里会被模型代理拒绝，阶段随即暂停。
 * 其他引擎返回空对象。
 */
export function claudeCodeModelEnv(agent: Pick<AgentConfig, 'engine' | 'model' | 'smallModel'>): Record<string, string> {
  if (agent.engine !== 'claude-code') return {};
  const small = agent.smallModel ?? agent.model;
  return {
    ANTHROPIC_MODEL: agent.model,
    ANTHROPIC_DEFAULT_FABLE_MODEL: agent.model,
    ANTHROPIC_DEFAULT_OPUS_MODEL: agent.model,
    ANTHROPIC_DEFAULT_SONNET_MODEL: agent.model,
    ANTHROPIC_DEFAULT_HAIKU_MODEL: small,
    ANTHROPIC_SMALL_FAST_MODEL: small,
    CLAUDE_CODE_SUBAGENT_MODEL: agent.model,
  };
}

/**
 * 固定 Gemini CLI 的主模型与内部任务用的小模型：镜像内的系统设置（docker/worker/gemini/settings.json）
 * 用这两个环境变量覆盖 Gemini CLI 内置的模型别名，循环检测、编辑纠错、上下文压缩等不会请求未启用的默认模型。
 */
export function geminiModelEnv(agent: Pick<AgentConfig, 'engine' | 'model' | 'smallModel'>): Record<string, string> {
  if (agent.engine !== 'gemini-cli') return {};
  return { AGENT_OS_GEMINI_MODEL: agent.model, AGENT_OS_GEMINI_SMALL_MODEL: agent.smallModel ?? agent.model };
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
    ...(access.googleBaseUrl ? { GOOGLE_GEMINI_BASE_URL: access.googleBaseUrl, GEMINI_API_KEY: access.token } : {}),
  };
}

/**
 * 执行器对一次中断尝试的判断：
 * - restart：没有副作用，可放回队列重跑
 * - reattach：执行仍在进行（容器还在运行），由当前核心接管认领并重新接上输出
 * - completed：从产物确认已完成，直接回填 output
 * - failed：从产物确认已失败（例如容器以非零退出码结束），直接标记失败
 * - unknown：无法确认，转为待人处理并展示 reason
 */
export type InterruptedAttempt =
  | { kind: 'restart' }
  | { kind: 'reattach' }
  | { kind: 'completed'; output: string }
  | { kind: 'failed'; error: string }
  | { kind: 'unknown'; reason: string };

/** 本会话交接的请求：交给谁、谁发起、按 requestId 幂等，补充说明随目标 Agent 的第一条输入送达 */
export interface SessionSwitch {
  /** 自动账号接力，仍由相同 Agent 沿原阶段续接，不记为一次人工交接。 */
  accountContinuation?: string;
  /** 上游响应流静默断连自动重连：同 Agent 沿原会话重新建立连接，不记为人工交接。 */
  streamReconnect?: boolean;
  requestId: string;
  agentId: string;
  actor: string;
  /** 交接前正在做的 Agent */
  fromAgentId?: string;
  /** 本次交接显式指定的目标模型（缺省时沿用目标原会话或 Agent 默认） */
  model?: string;
  /** 本次交接显式指定的目标思考强度（缺省时沿用目标原会话或跟随新模型默认） */
  effort?: string;
  note?: string;
  /** 随交接送达的附件 */
  attachments?: AttachmentMeta[];
  requestedAt: string;
  /**
   * 带摘要新开会话（NX-04）：同一个 Agent 在同一 worktree 上开新的原生会话，第一条输入是本会话的结构化交接说明，
   * 用来在上下文接近上限时换一个干净的上下文接着做；不接回旧原生会话、不计入人工介入
   */
  fresh?: boolean;
  /**
   * 跨引擎异构交接且目标引擎不支持原生会话续接（nativeResume === 'none'）时为 true：
   * 只跳过 nativeSessionOf 强制送出完整结构化交接摘要，不复用来源引擎的模型/推理强度，也不触发同 Agent fresh 校验。
   */
  skipNativeResume?: boolean;
}

/** 阶段执行结果 */
export interface StageResult {
  /** 阶段输出，写入 stage.result */
  output: string;
  /** 后续安排（例如分类后追加的阶段），与完成阶段在同一事务内写入 */
  followUp?: StageFollowUp;
  /** 设置时阶段不完成，而是转为「待人处理」并展示此原因（例如交付检查未通过、缺少配置） */
  needsAttention?: string;
  /** 设置时表示检验未通过（CI 或测试失败），由调度器退回研发；工作项没有研发阶段时按普通完成处理 */
  rework?: { reason: string };
  /**
   * 设置时表示这次尝试已作废、没有留下结果（例如远端机器失联，D24）：调度器放回就绪重新指派，
   * 计入中断的自动重试上限，超过上限转待人处理。
   */
  interrupted?: string;
  /**
   * 设置时表示驾驶舱会话在本会话里交接给另一个 Agent：当前 Agent 的进程已确认退出，
   * 调度器把阶段放回就绪，指定由目标 Agent 接着这次尝试（沿用 worktree 与对话）。
   */
  switchTo?: SessionSwitch;
  /**
   * Worker 执行器给出的这次尝试对工作区的改动：新增的提交与未提交的已跟踪文件。
   * modified 为 undefined 表示无法得知（旧版守护进程没有上报）；只检验的阶段据此核对有没有改动代码。
   */
  changes?: { commits: Array<{ sha: string; subject: string }>; modified?: string[] };
}

/** 开发模板中由 Agent 执行的测试阶段：只检验研发的提交，按 TEST_RESULT 行判定是否通过 */
export function isVerifyingStage(stage: Pick<StageTask, 'capability'>, workItem: Pick<WorkItem, 'template'>): boolean {
  return stage.capability === 'test' && workItem.template === 'development';
}

/**
 * 只检验的测试阶段改动了代码：结论检验的已不是研发的那个提交，不作数，交给人判断。
 * 未跟踪的文件（构建产物、缓存）不算改动，避免误报。
 * @returns 改动了时给出待人处理的原因
 */
export function verificationChanges(changes: StageResult['changes']): string | undefined {
  if (!changes) return undefined;
  const modified = changes.modified ?? [];
  if (changes.commits.length === 0 && modified.length === 0) return undefined;
  const list = (items: string[]) => items.slice(0, 10).join('、') + (items.length > 10 ? ` 等 ${items.length} 项` : '');
  return [
    '测试阶段改动了代码，这次的测试结论不作数（测试阶段只检验、不修改）：',
    ...(changes.commits.length ? [`新增提交 ${list(changes.commits.map(c => `${c.sha.slice(0, 8)} ${c.subject}`))}，已留在工作项分支上，重试测试会因分支与待检验的提交不一致再次停住；`] : []),
    ...(modified.length ? [`未提交的改动 ${list(modified)}，不会带进下一次尝试；`] : []),
    '请查看测试阶段的输出：问题需要修复时追加执行要求（退回研发），否则重试测试阶段。',
  ].join('');
}

/** 测试结论行：测试 Agent 输出的最后一个 TEST_RESULT 行决定结论 */
const TEST_VERDICT = /^\s*TEST_RESULT:\s*(PASS|FAIL)\b[:：]?\s*(.*)$/gim;

/**
 * 解析开发模板中测试阶段的结论。
 * @returns PASS → 无额外动作；FAIL → 退回研发；找不到结论行 → 待人处理（不把含糊的输出当成通过）
 */
export function applyTestVerdict(result: StageResult): StageResult {
  const matches = [...result.output.matchAll(TEST_VERDICT)];
  const last = matches.at(-1);
  if (!last) return { ...result, needsAttention: '测试阶段没有给出 TEST_RESULT: PASS / FAIL 结论，无法判断是否通过' };
  if (last[1].toUpperCase() === 'PASS') return result;
  return { ...result, rework: { reason: `测试未通过：${last[2]?.trim() || '（测试 Agent 没有说明原因）'}` } };
}

export interface StageExecutor {
  /** 纠正恢复前核对已发出的外部操作；失败不得解除暂停。 */
  reconcileInstruction?(stage: StageTask, project: ProjectConfig): Promise<void>;
  /**
   * 手动重试/停止前确认旧 Worker 已退出；不得把查询失败视为已退出。
   * @param purpose instruction 表示运行中纠正（PC-02）：远端尝试在 PC-04 之前无法确认退出，必须拒绝
   */
  ensureStopped?(stage: StageTask, agent?: AgentConfig, purpose?: StopPurpose): Promise<void>;
  /** 执行阶段并返回结果；抛错视为阶段失败 */
  run(execution: StageExecution): Promise<StageResult>;
  /** 核心重启或租约过期后，判断上一次尝试如何收尾 */
  inspectInterrupted(stage: StageTask, project: ProjectConfig, agent?: AgentConfig): Promise<InterruptedAttempt>;
  /** 接回仍在进行的执行（inspectInterrupted 返回 reattach 时调用）；只有能脱离运行的执行器需要实现 */
  reattach?(execution: StageExecution): Promise<StageResult>;
  /** 接回前取回该尝试当初使用的模型代理令牌，让仍在运行的 CLI 继续可用 */
  previousAccessToken?(stage: StageTask, agent: AgentConfig): Promise<string | undefined>;
  /** 接回时取回原连接快照；缺省 connection 表示该尝试使用旧项目上游。 */
  previousModelAccess?(stage: StageTask, agent: AgentConfig): Promise<{ token: string; connection?: ModelRoute } | undefined>;
}

/**
 * 把工作项与阶段信息拼成交给 CLI 的提示词；「阶段：xxx」行也被模拟 CLI 用来识别阶段。
 * @param briefing 核心补充的阶段输入，放在任务信息之前
 */
export function stagePrompt(workItem: WorkItem, stage: StageTask, agent?: AgentConfig, approvals: string[] = [], briefing: string[] = []): string {
  const pr = workItem.pullRequest;
  /** 开发模板中的测试阶段：检验固定提交，并要求给出机器可读的结论 */
  const verifying = isVerifyingStage(stage, workItem);
  return [
    ...(agent?.prompt ? [agent.prompt, ''] : []),
    ...(stage.stageKey === 'develop' && workItem.reworkFeedback
      ? [`这是第 ${workItem.repairRounds} 轮修复，上一轮检验未通过：`, workItem.reworkFeedback, ''] : []),
    ...(verifying && pr ? [
      `待检验的提交：${pr.headSha}（分支 ${pr.branch}，草稿 PR ${pr.url}）`,
      ...(pr.previewUrl ? [`预览环境：${pr.previewUrl}`] : []),
      '只检验、不修改代码；最后单独输出一行结论：TEST_RESULT: PASS，或 TEST_RESULT: FAIL: 失败原因',
      '',
    ] : verifying ? ['最后单独输出一行结论：TEST_RESULT: PASS，或 TEST_RESULT: FAIL: 失败原因', ''] : []),
    ...(approvals.length > 0 ? ['管理员已批准的越界事项：', ...approvals.map(item => `- ${item}`), ''] : []),
    ...briefing,
    `阶段：${stage.stageKey}`,
    `任务：${workItem.title}`,
    `目标：${workItem.goal}`,
    ...(workItem.background ? [`背景：${workItem.background}`] : []),
  ].join('\n');
}

export interface CliStageExecutorOptions {
  /** 单次 CLI 执行的超时（毫秒）；缺省使用 runner 的默认值 */
  timeoutMs?: number;
  /** Only an executor that cannot touch the workspace may blindly rerun an interrupted stage. */
  sideEffectFree?: boolean;
}

/** 通过真实 CLI 进程执行阶段的执行器 */
export class CliStageExecutor implements StageExecutor {
  /**
   * @param adapterFor 按阶段选择 CLI 适配器（Claude Code / Codex），后续由 Agent 定义决定
   */
  constructor(
    private readonly adapterFor: (stage: StageTask) => CliAdapter,
    private readonly options: CliStageExecutorOptions = {},
  ) {}

  async inspectInterrupted(): Promise<InterruptedAttempt> {
    return this.options.sideEffectFree
      ? { kind: 'restart' }
      : { kind: 'unknown', reason: '核心重启时该阶段正在执行，CLI 可能已修改工作区，无法确认执行结果' };
  }

  async run({ workItem, stage, project, agent, signal, modelAccess, approvals, briefing, onEvent, onActivity }: StageExecution): Promise<StageResult> {
    const result = await runCli({
      env: modelAccess ? { ...modelAccessEnv(modelAccess), ...claudeCodeModelEnv(agent) } : undefined,
      adapter: this.adapterFor(stage),
      prompt: stagePrompt(workItem, stage, agent, approvals, briefing),
      cwd: project.workspaceDir,
      signal,
      timeoutMs: this.options.timeoutMs,
      allowedTools: [],
      onEvent: event => {
        onActivity?.();
        onEvent?.(event);
      },
    });
    return { output: result.answer };
  }
}

/** 模拟 CLI：通过真实的 runner 回放一段固定的 Claude stream-json 事件流，不调用任何模型 */
export class MockCliAdapter implements CliAdapter {
  readonly id = 'claude' as const;
  readonly command = process.execPath;
  readonly displayName = 'Mock CLI';
  /** 复用 Claude 适配器的事件解析，使回放走与真实 CLI 相同的解析路径 */
  private readonly parser = new ClaudeAdapter();

  /** @param stepDelayMs 每条事件之间的间隔，模拟执行耗时 */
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

  /** 生成 `node -e <脚本>` 参数：脚本按间隔逐行输出 init → assistant → result 三条事件 */
  buildArgs(prompt: string): string[] {
    const stage = /^阶段：(.+)$/m.exec(prompt)?.[1] ?? 'unknown';
    /**
     * 测试阶段附带通过结论，模拟开发模板中「测试通过」；产品阶段给出一版最小方案，进入方案审核。
     * 目标里写了「模拟澄清」时，产品阶段先提一个澄清问题（演示讨论区），带着讨论记录重跑时再出方案。
     */
    const clarify = stage === 'product' && prompt.includes('模拟澄清') && !prompt.includes('工作项讨论区的对话记录');
    const verdict = stage === 'test' ? '\nTEST_RESULT: PASS'
      : clarify ? '\nPRODUCT_QUESTIONS_BEGIN\n- 模拟问题：需要支持哪些格式？\nPRODUCT_QUESTIONS_END'
      : stage === 'product' ? `\nPRODUCT_PLAN_BEGIN\n${PLAN_SECTIONS.map(name => `## ${name}\n模拟${name}`).join('\n')}\nPRODUCT_PLAN_END` : '';
    const events = [
      { type: 'system', subtype: 'init', session_id: `mock-${stage}` },
      { type: 'assistant', message: { content: [{ type: 'text', text: `正在执行 ${stage}` }] } },
      { type: 'result', subtype: 'success', result: `模拟执行完成：${stage}${verdict}`, session_id: `mock-${stage}` },
    ];
    const script = `(async () => { for (const event of ${JSON.stringify(events)}) {
      process.stdout.write(JSON.stringify(event) + '\\n');
      await new Promise(resolve => setTimeout(resolve, ${this.stepDelayMs}));
    } })();`;
    return ['-e', script];
  }
}

/** 创建模拟执行器；声明无副作用，中断后可直接重跑 */
export function createMockExecutor(stepDelayMs?: number): StageExecutor {
  const adapter = new MockCliAdapter(stepDelayMs);
  return new CliStageExecutor(() => adapter, { sideEffectFree: true });
}

/**
 * 按 Agent 引擎分派到对应执行器：direct 走核心直连 API，claude-code / codex 走 CLI。
 * 调度器只持有这一个执行器。
 */
export class RoutingExecutor implements StageExecutor {
  /** @param byEngine core 为核心内置步骤的执行器，按阶段能力分派（deliver、ci）；缺少时对应阶段失败并说明原因 */
  constructor(private readonly byEngine: { direct: StageExecutor; cli: StageExecutor; core?: Record<string, StageExecutor> }) {}

  async ensureStopped(stage: StageTask, agent?: AgentConfig, purpose?: StopPurpose): Promise<void> {
    if (agent?.engine === 'core' || agent?.engine === 'direct') return;
    await this.byEngine.cli.ensureStopped?.(stage, agent, purpose);
  }

  async reconcileInstruction(stage: StageTask, project: ProjectConfig): Promise<void> {
    await this.byEngine.core?.[stage.capability]?.reconcileInstruction?.(stage, project);
  }

  private target(agent: AgentConfig, stage: StageTask): StageExecutor {
    if (agent.engine === 'core') {
      const core = this.byEngine.core?.[stage.capability];
      if (!core) throw new Error(`核心内置步骤 ${stage.capability} 的执行器未配置`);
      return core;
    }
    return agent.engine === 'direct' ? this.byEngine.direct : this.byEngine.cli;
  }

  /** 开发模板中由 Agent 执行的测试阶段：先核对没有改动代码，再按 TEST_RESULT 行判定是否通过 */
  private judge(execution: StageExecution, result: StageResult): StageResult {
    const needsVerdict = isVerifyingStage(execution.stage, execution.workItem) && execution.agent.engine !== 'core';
    if (!needsVerdict || result.needsAttention) return result;
    const changed = verificationChanges(result.changes);
    return changed ? { ...result, needsAttention: changed } : applyTestVerdict(result);
  }

  async run(execution: StageExecution): Promise<StageResult> {
    return this.judge(execution, await this.target(execution.agent, execution.stage).run(execution));
  }

  async reattach(execution: StageExecution): Promise<StageResult> {
    const target = this.target(execution.agent, execution.stage);
    if (!target.reattach) throw new Error(`引擎 ${execution.agent.engine} 的执行器不支持接回`);
    return this.judge(execution, await target.reattach(execution));
  }

  previousAccessToken(stage: StageTask, agent: AgentConfig): Promise<string | undefined> {
    return this.target(agent, stage).previousAccessToken?.(stage, agent) ?? Promise.resolve(undefined);
  }

  previousModelAccess(stage: StageTask, agent: AgentConfig): Promise<{ token: string; connection?: ModelRoute } | undefined> {
    return this.target(agent, stage).previousModelAccess?.(stage, agent) ?? Promise.resolve(undefined);
  }

  /** 中断核对时也按「上次执行该阶段的 Agent」的引擎分派；找不到 Agent 时按 CLI 处理（最保守） */
  inspectInterrupted(stage: StageTask, project: ProjectConfig, agent?: AgentConfig): Promise<InterruptedAttempt> {
    return (agent ? this.target(agent, stage) : this.byEngine.cli).inspectInterrupted(stage, project, agent);
  }
}
