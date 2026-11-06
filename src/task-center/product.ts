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
import type { InterruptedAttempt, StageExecution, StageExecutor, StageResult, StopPurpose } from './executor.js';
import { isEffectiveInstruction } from './work-item-instruction.js';
import { planObjectVersion, type AnswerKind, type DiscussionMessage, type QuestionOptions, type StageTask, type TaskStore, type WorkItem } from './store.js';

/** 方案必须包含的章节（二级标题） */
export const PLAN_SECTIONS = ['问题', '范围', '方案', '验收条件'] as const;

/** 方案正文的长度上限（字符），超出视为输出异常 */
const MAX_PLAN_CHARS = 50_000;
/** 一轮澄清最多几个问题 */
const MAX_QUESTIONS = 10;
/** 单选选项的个数范围；超出范围的问题退回为无选项、自己填写 */
const MIN_CHOICES = 2;
const MAX_CHOICES = 4;
/** 单个选项的长度上限（字符），过长视为格式不对 */
const MAX_CHOICE_CHARS = 200;

/** 交给产品 Agent 的输出约定；核心按这些标记解析，不认标记之外的文字 */
export const PRODUCT_INSTRUCTIONS = [
  '你是产品负责人：阅读仓库与任务，只做分析，不修改任何文件，也不提交。',
  '最后只给出下面两种结果之一（标记行必须单独成行、原样输出）：',
  '',
  '1. 存在会显著影响方案或验收的关键歧义时，提出澄清问题（每个问题以 "- " 开头，最多 10 个）。提问规则：',
  '   - 能从仓库查到的事实自己查清，只把需要管理员拍板的决定拿来问；',
  '   - 每轮只问前提已经确定的问题：答案取决于本轮另一个问题的，留到下一轮再问（回答后会带着答案重新执行）；',
  `   - 尽量给出 ${MIN_CHOICES}～${MAX_CHOICES} 个单选选项，并写出推荐项与一句理由；管理员可以直接采用推荐，也可以选其他项或自己填写。`,
  '     选项写在问题下一行，以「选项：」开头、用 " | " 分隔；推荐写在再下一行，以「推荐：」开头，先原样写出选项，再用 " —— " 接理由。',
  '     确实没法给选项的问题可以只写问题。',
  'PRODUCT_QUESTIONS_BEGIN',
  '- 问题一',
  '  选项：甲方案 | 乙方案 | 丙方案',
  '  推荐：乙方案 —— 理由',
  '- 问题二（没有合适选项时只写问题）',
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
  /** options 与 questions 一一对应；没有选项或选项格式不对的问题为 null */
  | { kind: 'clarify'; questions: string[]; options: Array<QuestionOptions | null> }
  | { kind: 'invalid'; reason: string };

/**
 * 一个问题的「选项：」与「推荐：」两行 → 单选选项。
 * 个数不在范围内、推荐项不在选项里或选项过长时返回 null：该问题退回为无选项、自己填写，不让整轮澄清失败。
 */
export function parseQuestionOptions(choicesLine: string | undefined, recommendLine: string | undefined): QuestionOptions | null {
  if (choicesLine === undefined) return null;
  const choices = choicesLine.split(/\s*[|｜]\s*/).map(choice => choice.trim()).filter(Boolean);
  if (choices.length < MIN_CHOICES || choices.length > MAX_CHOICES || new Set(choices).size !== choices.length) return null;
  if (choices.some(choice => choice.length > MAX_CHOICE_CHARS)) return null;
  if (recommendLine === undefined) return null;
  // 「推荐：选项 —— 理由」：先按破折号切出理由，再要求选项原样匹配（容忍末尾的「（推荐）」）
  const [head, ...rest] = recommendLine.split(/\s*(?:——|--|—)\s*/);
  const picked = head.trim().replace(/[（(]推荐[)）]$/, '').trim();
  const recommended = choices.indexOf(picked);
  if (recommended < 0) return null;
  const reason = rest.join(' —— ').trim();
  return { choices, recommended, ...(reason ? { reason } : {}) };
}

/** 澄清块的正文 → 问题与选项；「选项：」「推荐：」行归属于它们前面最近的问题 */
function parseQuestions(body: string): { questions: string[]; options: Array<QuestionOptions | null> } {
  const items: Array<{ question: string; choices?: string; recommend?: string }> = [];
  for (const line of body.split('\n')) {
    const choices = /^\s*选项\s*[:：]\s*(.+)$/.exec(line)?.[1];
    const recommend = /^\s*推荐\s*[:：]\s*(.+)$/.exec(line)?.[1];
    const current = items.at(-1);
    if (choices !== undefined) { if (current) current.choices = choices; continue; }
    if (recommend !== undefined) { if (current) current.recommend = recommend; continue; }
    const question = /^\s*(?:[-*]|\d+[.、)])\s+(.+)$/.exec(line)?.[1]?.trim();
    if (question) items.push({ question });
  }
  return { questions: items.map(item => item.question), options: items.map(item => parseQuestionOptions(item.choices, item.recommend)) };
}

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
    const { questions: list, options } = parseQuestions(questions.body);
    if (list.length === 0) return { kind: 'invalid', reason: '产品 Agent 给出了澄清块，但没有列出任何问题' };
    if (list.length > MAX_QUESTIONS) return { kind: 'invalid', reason: `产品 Agent 一次提出了 ${list.length} 个问题，超过上限 ${MAX_QUESTIONS}` };
    return { kind: 'clarify', questions: list, options };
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
 * 运行中追加的要求（PC-02）：已载入当前输入版本的指令，按版本先后排列，后面的优先。
 * 本阶段上一次尝试是被纠正中止的，再说明旧现场怎么处理：已提交的保留、未提交的不带入。
 */
export function instructionBriefing(store: TaskStore, workItem: WorkItem, stage: StageTask): string[] {
  const instructions = store.listInstructions(workItem.id)
    .filter(i => i.targetWorkItemId === workItem.id && isEffectiveInstruction(i.status) && (i.inputRevision ?? 0) <= workItem.inputRevision)
    .sort((a, b) => (a.inputRevision ?? 0) - (b.inputRevision ?? 0));
  if (instructions.length === 0) return [];
  const stopped = instructions.filter(i => i.stoppedStageId === stage.id).at(-1);
  return [
    '管理员在执行过程中追加的要求（按先后排列，后面的优先；与任务目标或已批准方案冲突时以这里为准）：',
    ...instructions.map(i => `- 第 ${i.inputRevision} 版：${i.body}`),
    ...(stopped
      // 远端尝试（PC-04）的未提交文件留在那台机器上，这里说明实际位置，不说成已经带过来
      ? [`本阶段上一次尝试因追加要求被中止：已提交到分支的改动保留，请先对照新要求检查并按需修改；${stopped.exitLocation
        ? `${stopped.exitLocation}，需要的话请重做。` : '未提交的文件已移到恢复目录，不会带入本次尝试，需要的话请重做。'}`]
      : []),
    '',
  ];
}

/**
 * 核心为阶段补充的输入，写进提示词：
 * - 所有阶段：运行中追加的要求（instructionBriefing）；
 * - 产品阶段：输出约定、分类时发现的疑问、此前的澄清问答、上一版方案与修改意见；
 * - 其他阶段：管理员批准的那一版方案（工作项记录的 approvedPlanId，而不是最新一版）。
 */
export function stageBriefing(store: TaskStore, workItem: WorkItem, stage: StageTask): string[] {
  return [...baseBriefing(store, workItem, stage), ...contextBriefing(store, workItem), ...instructionBriefing(store, workItem, stage)];
}

/**
 * 其他任务交给本任务的资料（PC-03）：只给固定版本的结论摘要与出处，不给来源仓库的访问；
 * 要求执行者在实际采用时写 CONTEXT_USED 声明，核心据此记「已采用」（只送达不算采用）。
 */
export function contextBriefing(store: TaskStore, workItem: WorkItem): string[] {
  const contexts = store.listRelations(workItem.id)
    .filter(relation => relation.kind === 'context' && relation.status === 'active' && relation.targetWorkItemId === workItem.id && relation.pinned);
  if (contexts.length === 0) return [];
  return [
    '其他任务交给你的资料（固定版本，只作参考；与你的目标或管理员追加的要求冲突时以后者为准；你没有来源仓库的访问权）：',
    ...contexts.flatMap(relation => [`【资料 ${relation.id}】原因：${relation.reason}`, relation.pinned!.summary, '']),
    '如果实际采用了某条资料，在最后的总结里单独写一行 CONTEXT_USED: <资料编号>（采用几条写几行）；没有采用就不写。',
    '',
  ];
}

function baseBriefing(store: TaskStore, workItem: WorkItem, stage: StageTask): string[] {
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
      round.questions!.forEach((question, index) => lines.push(`问：${question}`, `答：${round.answers![index]}${ANSWER_KIND_NOTES[round.answerKinds?.[index] ?? 'unknown']}`));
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

/** 回答来源在提示词里的说明：让产品经理知道是采纳推荐、选了其他项，还是管理员自己写的 */
const ANSWER_KIND_NOTES: Record<AnswerKind | 'unknown', string> = {
  recommended: '（采纳了你的推荐）', option: '（选了其他选项）', custom: '（管理员自己填写）', unknown: '',
};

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

  async ensureStopped(stage: StageTask, agent?: AgentConfig, purpose?: StopPurpose): Promise<void> {
    await this.inner.ensureStopped?.(stage, agent, purpose);
  }

  async reconcileInstruction(stage: StageTask, project: ProjectConfig): Promise<void> {
    await this.inner.reconcileInstruction?.(stage, project);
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
      const round = this.store.submitClarification({ ...base, questions: parsed.questions, questionOptions: parsed.options, ...(stage.agentId ? { agentId: stage.agentId } : {}) });
      return { ...result, needsAttention: `待澄清：第 ${round.version} 轮，${parsed.questions.length} 个问题，请在讨论区回答` };
    }
    const { artifact, gate } = this.store.submitPlan({ ...base, content: parsed.content });
    return { ...result, needsAttention: `待方案审核：第 ${artifact.version} 版方案（审批 ${gate.id}）` };
  }
}
