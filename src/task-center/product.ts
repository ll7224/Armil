/**
 * 产品阶段 (Product Stage)
 *
 * 需求含糊的工作项在研发前（或「产品分析」模板中）进入产品阶段，由产品 Agent 在只读 Worker 中阅读仓库后输出：
 * - 一组澄清问题 → 存为一轮澄清并作为开场消息发进工作项讨论区，阶段停在「待澄清」；管理员在讨论区与产品经理
 *   多轮对话（见 discussion.ts），讨论中可直接提交方案，也可按旧方式逐条作答后带着回答重新执行；
 * - 一版 Markdown 方案（问题、范围、方案、验收条件）→ 存为第 N 版方案并开方案审核，阶段停在「待方案审核」。
 * 只有管理员批准的那一版方案会作为研发等后续阶段的输入；要求修改则按意见出新一版，旧版本的审核随之作废。
 * 等待作答或审核时阶段处于待人处理，不占执行并发，也不影响其他项目的调度。
 */
import type { AgentConfig, ModelRoute, ProjectConfig } from './config.js';
import type { InterruptedAttempt, StageExecution, StageExecutor, StageResult } from './executor.js';
import { planObjectVersion, type DiscussionMessage, type StageTask, type TaskStore, type WorkItem } from './store.js';

/** 方案必须包含的章节（二级标题） */
export const PLAN_SECTIONS = ['问题', '范围', '方案', '验收条件'] as const;

/** 方案正文的长度上限（字符），超出视为输出异常 */
const MAX_PLAN_CHARS = 50_000;
/** 一轮澄清最多几个问题 */
const MAX_QUESTIONS = 10;

/** 交给产品 Agent 的输出约定；核心按这些标记解析，不认标记之外的文字 */
export const PRODUCT_INSTRUCTIONS = [
  '你是产品负责人：阅读仓库与任务，只做分析，不修改任何文件，也不提交。',
  '最后只给出下面两种结果之一（标记行必须单独成行、原样输出）：',
  '',
  '1. 存在会显著影响方案或验收的关键歧义时，提出澄清问题（每行一个，以 "- " 开头，最多 10 个）：',
  'PRODUCT_QUESTIONS_BEGIN',
  '- 问题一',
  'PRODUCT_QUESTIONS_END',
  '',
  `2. 足够清楚时，输出 Markdown 方案，必须包含 ${PLAN_SECTIONS.map(name => `「## ${name}」`).join('')}四个章节：`,
  'PRODUCT_PLAN_BEGIN',
  ...PLAN_SECTIONS.map(name => `## ${name}\n…`),
  'PRODUCT_PLAN_END',
].join('\n');

/** 产品 Agent 输出的解析结果 */
export type ProductOutput =
  | { kind: 'plan'; content: string }
  | { kind: 'clarify'; questions: string[] }
  | { kind: 'invalid'; reason: string };

/** 取最后一个 BEGIN…END 块的内容；没有完整的块返回 undefined */
function lastBlock(output: string, name: 'PLAN' | 'QUESTIONS'): { body: string; end: number } | undefined {
  const pattern = new RegExp(`^[ \\t]*PRODUCT_${name}_BEGIN[ \\t]*$([\\s\\S]*?)^[ \\t]*PRODUCT_${name}_END[ \\t]*$`, 'gm');
  const matches = [...output.matchAll(pattern)];
  const last = matches.at(-1);
  return last ? { body: last[1].trim(), end: last.index! + last[0].length } : undefined;
}

/**
 * 解析产品 Agent 的输出。两种块都有时以位置靠后的为准（Agent 的最终结论）。
 * 方案缺少必需章节、问题为空或超量时判为 invalid，交给人处理，而不是把含糊的输出当成方案。
 */
export function parseProductOutput(output: string): ProductOutput {
  const plan = lastBlock(output, 'PLAN');
  const questions = lastBlock(output, 'QUESTIONS');
  if (questions && (!plan || questions.end > plan.end)) {
    const list = questions.body.split('\n')
      .map(line => /^\s*(?:[-*]|\d+[.、)])\s+(.+)$/.exec(line)?.[1]?.trim())
      .filter((line): line is string => Boolean(line));
    if (list.length === 0) return { kind: 'invalid', reason: '产品 Agent 给出了澄清块，但没有列出任何问题' };
    if (list.length > MAX_QUESTIONS) return { kind: 'invalid', reason: `产品 Agent 一次提出了 ${list.length} 个问题，超过上限 ${MAX_QUESTIONS}` };
    return { kind: 'clarify', questions: list };
  }
  if (plan) {
    if (plan.body.length > MAX_PLAN_CHARS) return { kind: 'invalid', reason: `方案过长（${plan.body.length} 字符，上限 ${MAX_PLAN_CHARS}）` };
    const missing = PLAN_SECTIONS.filter(name => !new RegExp(`^##\\s*${name}\\s*$`, 'm').test(plan.body));
    if (missing.length > 0) return { kind: 'invalid', reason: `方案缺少必需章节：${missing.join('、')}` };
    return { kind: 'plan', content: plan.body };
  }
  return { kind: 'invalid', reason: '产品阶段没有给出 PRODUCT_PLAN 或 PRODUCT_QUESTIONS 结果块，无法判断是方案还是澄清' };
}

/**
 * 核心为阶段补充的输入，写进提示词：
 * - 产品阶段：输出约定、分类时发现的疑问、此前的澄清问答、上一版方案与修改意见；
 * - 其他阶段：管理员批准的那一版方案（工作项记录的 approvedPlanId，而不是最新一版）。
 */
export function stageBriefing(store: TaskStore, workItem: WorkItem, stage: StageTask): string[] {
  const projectPlan = workItem.projectPlanId ? store.getProjectPlan(workItem.projectPlanId) : undefined;
  const projectContext = projectPlan?.status === 'approved' ? [
    `管理员已批准的项目方案（第 ${projectPlan.version} 版）：`, projectPlan.content,
    '任务拆分与依赖：', ...projectPlan.tasks.map(task => `${task.key}：${task.title}；目标：${task.goal}；验收：${task.acceptance}；前置：${task.dependsOn.join('、') || '无'}`),
    '本工作项只负责自身目标与验收条件，不能替其他任务提前交付。', '',
  ] : [];
  if (stage.stageKey !== 'product') {
    const plan = workItem.approvedPlanId ? store.getArtifact(workItem.approvedPlanId) : undefined;
    return [...(plan ? [`已批准的方案（第 ${plan.version} 版），以此为准：`, plan.content, ''] : []),
      ...projectContext];
  }
  const lines = [...projectContext, PRODUCT_INSTRUCTIONS, ''];
  const hints = workItem.classification?.openQuestions ?? [];
  if (hints.length > 0) lines.push('分类时发现的疑问（供参考）：', ...hints.map(question => `- ${question}`), '');
  const answered = store.listArtifacts({ workItemId: workItem.id, kind: 'clarification', status: 'answered' });
  if (answered.length > 0) {
    lines.push('此前的澄清问答（管理员的回答是确定的需求）：');
    for (const round of answered) {
      round.questions!.forEach((question, index) => lines.push(`问：${question}`, `答：${round.answers![index]}`));
    }
    lines.push('');
  }
  const discussion = discussionTranscript(store.listDiscussion(workItem.id));
  if (discussion.length > 0) lines.push('工作项讨论区的对话记录（管理员的说法是确定的需求）：', ...discussion, '');
  const previous = store.listArtifacts({ workItemId: workItem.id, kind: 'plan' }).at(-1);
  if (previous) {
    const gate = store.listGates({ stageId: previous.stageId })
      .filter(candidate => candidate.gate === 'plan' && candidate.objectVersion === planObjectVersion(previous)).at(-1);
    if (gate?.status === 'changes_requested') {
      lines.push(
        `上一版方案（第 ${previous.version} 版）被管理员要求修改${gate.decisionNote ? `：${gate.decisionNote}` : ''}`,
        '请据此给出新一版完整方案（不要只写差异）。上一版内容：',
        previous.content,
        '',
      );
    }
  }
  return lines;
}

/** 讨论记录写进提示词时的上限：只取最近的消息，总长度不超过这个字符数 */
const MAX_TRANSCRIPT_CHARS = 30_000;

/** 讨论记录 → 提示词里的文字记录（从最近往前取，超出上限时丢掉最早的） */
export function discussionTranscript(messages: DiscussionMessage[]): string[] {
  const lines: string[] = [];
  let total = 0;
  for (const message of [...messages].reverse()) {
    const line = `${message.role === 'admin' ? '管理员' : '产品经理'}：${message.body}`;
    if (total + line.length > MAX_TRANSCRIPT_CHARS) break;
    lines.unshift(line);
    total += line.length;
  }
  return lines;
}

/**
 * 包装真正的执行器（按引擎分派的 RoutingExecutor）：
 * 1. 执行前为每个阶段补充核心掌握的输入（stageBriefing）；
 * 2. 产品阶段执行后把输出转成带版本的产物：方案开审核、澄清等作答，阶段都转为待人处理。
 * 其他阶段的结果原样返回。
 */
export class ProductFlowExecutor implements StageExecutor {
  constructor(private readonly store: TaskStore, private readonly inner: StageExecutor) {}

  async ensureStopped(stage: StageTask, agent?: AgentConfig): Promise<void> {
    await this.inner.ensureStopped?.(stage, agent);
  }

  async run(execution: StageExecution): Promise<StageResult> {
    const briefed = this.brief(execution);
    return this.afterProduct(briefed.stage, await this.inner.run(briefed));
  }

  async reattach(execution: StageExecution): Promise<StageResult> {
    if (!this.inner.reattach) throw new Error('执行器不支持接回');
    const briefed = this.brief(execution);
    return this.afterProduct(briefed.stage, await this.inner.reattach(briefed));
  }

  previousAccessToken(stage: StageTask, agent: AgentConfig): Promise<string | undefined> {
    return this.inner.previousAccessToken?.(stage, agent) ?? Promise.resolve(undefined);
  }

  previousModelAccess(stage: StageTask, agent: AgentConfig): Promise<{ token: string; connection?: ModelRoute } | undefined> {
    return this.inner.previousModelAccess?.(stage, agent) ?? Promise.resolve(undefined);
  }

  /**
   * 产品阶段在核心停机期间已经结束（容器退出、结果可回填）时，调度器会直接把输出当作完成结果；
   * 这里先把输出转成产物，再以「待人处理」交回，保证方案仍要经过审核、澄清仍要等作答。
   */
  async inspectInterrupted(stage: StageTask, project: ProjectConfig, agent?: AgentConfig): Promise<InterruptedAttempt> {
    const verdict = await this.inner.inspectInterrupted(stage, project, agent);
    if (verdict.kind !== 'completed' || stage.stageKey !== 'product') return verdict;
    const result = this.afterProduct(stage, { output: verdict.output });
    return { kind: 'unknown', reason: result.needsAttention! };
  }

  private brief(execution: StageExecution): StageExecution {
    const workItem = this.store.getWorkItem(execution.workItem.id) ?? execution.workItem;
    return { ...execution, workItem, briefing: stageBriefing(this.store, workItem, execution.stage) };
  }

  /** 产品阶段的输出 → 产物；返回待人处理的结果，阶段去向由管理员的回答或审核决定 */
  private afterProduct(stage: StageTask, result: StageResult): StageResult {
    if (stage.stageKey !== 'product' || result.needsAttention || result.rework) return result;
    const parsed = parseProductOutput(result.output);
    if (parsed.kind === 'invalid') return { ...result, needsAttention: parsed.reason };
    const workItem = this.store.getWorkItem(stage.workItemId)!;
    const base = { projectId: workItem.projectId, workItemId: workItem.id, stageId: stage.id, attempt: stage.attempts };
    if (parsed.kind === 'clarify') {
      const round = this.store.submitClarification({ ...base, questions: parsed.questions, ...(stage.agentId ? { agentId: stage.agentId } : {}) });
      return { ...result, needsAttention: `待澄清：第 ${round.version} 轮，${parsed.questions.length} 个问题，请在讨论区回答` };
    }
    const { artifact, gate } = this.store.submitPlan({ ...base, content: parsed.content });
    return { ...result, needsAttention: `待方案审核：第 ${artifact.version} 版方案（审批 ${gate.id}）` };
  }
}
