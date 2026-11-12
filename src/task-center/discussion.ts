/**
 * 工作项讨论区 (Work Item Discussion)
 *
 * 管理员在桌面端的讨论区发言，产品经理 Agent 由核心直连模型即时回复（经模型代理，用量计入项目统计）：
 * - 需要看代码时调用只读工具（列目录 / 读文件 / 搜索），核心从项目裸镜像里研发起点（baseRef）的已提交内容读取，
 *   不检出、不执行任何代码，工作区里未提交的文件不可见，敏感文件不读、疑似密钥打码；
 * - 产品阶段正在等待讨论（提出了澄清问题）时，可调用 submit_plan 提交方案，方案照常进入方案审核；
 * - 同一工作项一次只回复一条；回复失败或核心重启中断时消息标为失败，由管理员重试。
 *
 * 产品经理沿用项目里有 product 能力的 Agent（优先选执行过该工作项产品阶段的那个），按它的厂商、模型与连接直连调用。
 */
import Anthropic from '@anthropic-ai/sdk';
import OpenAI from 'openai';
import type { AgentRegistry } from './agents.js';
import { maskCodeSecrets } from './delivery-checks.js';
import type { AgentConfig, ProjectConfig } from './config.js';
import type { ModelAccess } from './executor.js';
import type { ModelAccessRegistry } from './model-proxy.js';
import { parseProductOutput, PLAN_SECTIONS } from './product.js';
import { ProjectPlanInputSchema, type ProjectPlanInput } from './project-plans.js';
import { InspectionSuggestionsSchema, type InspectionSuggestionInput } from './project-inspection.js';
import { DiscussionError, type DiscussionMessage, type ProjectDiscussionMessage, type DiscussionToolCall, type TaskStore, type WorkItem } from './store.js';

/** 每次模型调用的输出上限 */
const REPLY_MAX_TOKENS = 8_000;
/** 一次回复里最多几轮工具调用；超过视为失败，避免无限读代码 */
const MAX_TOOL_ROUNDS = 12;
/** 发给模型的讨论历史上限（字符，从最近往前取） */
const MAX_HISTORY_CHARS = 60_000;
/** 失败原因的长度上限，避免把上游的大段响应写进讨论区 */
const MAX_ERROR_CHARS = 300;

/** 只读查看代码的能力；由核心按项目打开（见 git-workspace.ts 的 GitRepoReader） */
export interface RepoReader {
  /** 查看的提交 */
  readonly commit: string;
  list(path?: string): Promise<string>;
  read(path: string, startLine?: number, endLine?: number): Promise<string>;
  search(query: string, path?: string): Promise<string>;
}

/** 提供给模型的工具定义（两家协议共用的 JSON Schema） */
interface ToolSpec {
  name: string;
  description: string;
  parameters: { type: 'object'; properties: Record<string, unknown>; required: string[]; additionalProperties: false };
}

const READ_TOOLS: ToolSpec[] = [
  {
    name: 'list_files', description: '列出研发起点提交里某个目录的文件与子目录（子目录以 / 结尾）。path 为空表示仓库根目录。',
    parameters: { type: 'object', properties: { path: { type: 'string', description: '仓库内的相对路径' } }, required: [], additionalProperties: false },
  },
  {
    name: 'read_file', description: '读取研发起点提交里一个文件的内容，带行号；一次最多 400 行，可用 start_line / end_line 分段读取。',
    parameters: {
      type: 'object',
      properties: { path: { type: 'string' }, start_line: { type: 'integer', minimum: 1 }, end_line: { type: 'integer', minimum: 1 } },
      required: ['path'], additionalProperties: false,
    },
  },
  {
    name: 'search_code', description: '在研发起点提交里按字面量搜索代码（不区分大小写），返回「路径:行号:内容」。',
    parameters: {
      type: 'object',
      properties: { query: { type: 'string' }, path: { type: 'string', description: '只在这个目录下搜索，可省略' } },
      required: ['query'], additionalProperties: false,
    },
  },
];

const PLAN_TOOL: ToolSpec = {
  name: 'submit_plan',
  description: `提交一版完整的 Markdown 方案供管理员审核。必须包含 ${PLAN_SECTIONS.map(name => `「## ${name}」`).join('')}四个二级标题。只在需求已足够清楚时调用。`,
  parameters: { type: 'object', properties: { content: { type: 'string', description: 'Markdown 方案全文' } }, required: ['content'], additionalProperties: false },
};

const PROJECT_PLAN_TOOL: ToolSpec = {
  name:'submit_project_plan',description:'提交完整项目方案和可独立验收的任务拆分。仅保存待审版本；管理员批准后才创建任务。dependsOn 只能引用本批 task 的 key，无环；无依赖任务可并行。',
  parameters:{type:'object',properties:{content:{type:'string',description:'Markdown，含 ## 问题、## 范围、## 方案、## 验收条件'},tasks:{type:'array',minItems:1,maxItems:20,items:{type:'object',additionalProperties:false,properties:{key:{type:'string'},title:{type:'string'},goal:{type:'string'},acceptance:{type:'string'},template:{type:'string',enum:['development','product-analysis','standalone-test']},dependsOn:{type:'array',items:{type:'string'}}},required:['key','title','goal','acceptance','template','dependsOn']}}},required:['content','tasks'],additionalProperties:false},
};

const INSPECTION_TOOL: ToolSpec = {
  name: 'submit_inspection_suggestions',
  description: '提交本次巡检建议（可为空表示没有发现值得推进的问题）。先实际读取或搜索代码；每条说明文件/行号依据、目标与验收条件。仅保存建议，不创建任务。',
  parameters: { type: 'object', properties: { suggestions: { type: 'array', maxItems: 10,
    items: { type: 'object', properties: { title: {type:'string'}, goal: {type:'string'}, reason: {type:'string'}, acceptance: {type:'string'} },
      required: ['title','goal','reason','acceptance'], additionalProperties: false } } }, required: ['suggestions'], additionalProperties: false },
};

/** 一次回复的输入 */
export interface ReplyRequest {
  agent: AgentConfig;
  access: ModelAccess;
  system: string;
  /** 按时间顺序的对话，首条为 user，user / assistant 交替 */
  messages: Array<{ role: 'user' | 'assistant'; text: string }>;
  tools: ToolSpec[];
  /** 执行一次工具调用，返回交给模型的文字；抛错时把错误说明交给模型 */
  execute: (name: string, input: Record<string, unknown>) => Promise<string>;
  signal: AbortSignal;
}

/** 调用模型完成一次回复（含工具调用循环），返回最终的文字。抽成函数类型便于测试替换 */
export type ReplyModel = (request: ReplyRequest) => Promise<string>;

/** 工具调用失败时交给模型的文字，让它换个做法而不是让整次回复失败 */
async function runTool(request: ReplyRequest, name: string, input: unknown): Promise<{ text: string; error: boolean }> {
  try {
    return { text: await request.execute(name, (input && typeof input === 'object' ? input : {}) as Record<string, unknown>), error: false };
  } catch (error) {
    return { text: `工具调用失败：${(error as Error).message}`, error: true };
  }
}

/**
 * 把模型回复里的文字与工具调用块换成请求用的形状再交回：只保留官方请求字段。
 * 中转可能在响应块上附带额外字段（例如无参数的工具调用带 `_inputJson: ""`），原样交回会被官方接口以
 * Extra inputs are not permitted 拒绝，整条消息处理失败。
 */
function assistantContent(blocks: Anthropic.ContentBlock[]): Array<Anthropic.TextBlockParam | Anthropic.ToolUseBlockParam> {
  return blocks.flatMap((block): Array<Anthropic.TextBlockParam | Anthropic.ToolUseBlockParam> => {
    if (block.type === 'text') return [{ type: 'text', text: block.text }];
    if (block.type === 'tool_use') return [{ type: 'tool_use', id: block.id, name: block.name, input: block.input }];
    return [];
  });
}

/** Anthropic Messages：stop_reason 为 tool_use 时执行工具，把 tool_result 交回，直到给出文字回复 */
async function replyViaAnthropic(request: ReplyRequest): Promise<string> {
  const client = new Anthropic({ baseURL: request.access.anthropicBaseUrl, apiKey: request.access.token, maxRetries: 1 });
  const messages: Anthropic.MessageParam[] = request.messages.map(message => ({ role: message.role, content: message.text }));
  const tools = request.tools.map(tool => ({ name: tool.name, description: tool.description, input_schema: tool.parameters }));
  for (let round = 0; round <= MAX_TOOL_ROUNDS; round++) {
    const response = await client.messages.create({
      model: request.agent.model, max_tokens: REPLY_MAX_TOKENS, system: request.system, messages, tools,
    }, { signal: request.signal });
    if (response.stop_reason === 'refusal') throw new Error('模型拒绝回答');
    const uses = response.content.filter((block): block is Anthropic.ToolUseBlock => block.type === 'tool_use');
    if (response.stop_reason !== 'tool_use' || uses.length === 0) {
      const text = response.content.filter((block): block is Anthropic.TextBlock => block.type === 'text').map(block => block.text).join('\n').trim();
      if (!text) throw new Error(`模型没有给出文字回复（stop_reason: ${response.stop_reason}）`);
      return text;
    }
    messages.push({ role: 'assistant', content: assistantContent(response.content) });
    const results: Anthropic.ToolResultBlockParam[] = [];
    for (const use of uses) {
      const result = await runTool(request, use.name, use.input);
      results.push({ type: 'tool_result', tool_use_id: use.id, content: result.text, ...(result.error ? { is_error: true } : {}) });
    }
    messages.push({ role: 'user', content: results });
  }
  throw new Error(`读取代码超过 ${MAX_TOOL_ROUNDS} 轮仍未给出回复`);
}

/** OpenAI Responses：输出里有 function_call 时执行工具，把上一轮输出与 function_call_output 一并交回 */
async function replyViaOpenAI(request: ReplyRequest): Promise<string> {
  const client = new OpenAI({ baseURL: request.access.openaiBaseUrl, apiKey: request.access.token, maxRetries: 1 });
  const input: OpenAI.Responses.ResponseInputItem[] = request.messages.map(message => ({ role: message.role, content: message.text }));
  const tools = request.tools.map(tool => ({ type: 'function' as const, name: tool.name, description: tool.description, parameters: tool.parameters, strict: false }));
  for (let round = 0; round <= MAX_TOOL_ROUNDS; round++) {
    const response = await client.responses.create({
      model: request.agent.model, max_output_tokens: REPLY_MAX_TOKENS, instructions: request.system, input, tools,
    }, { signal: request.signal });
    const calls = response.output.filter((item): item is OpenAI.Responses.ResponseFunctionToolCall => item.type === 'function_call');
    if (calls.length === 0) {
      const text = response.output_text.trim();
      if (!text) throw new Error(`模型没有给出文字回复（status: ${response.status}）`);
      return text;
    }
    // 推理模型要求把同一轮的 reasoning 等条目原样交回，否则不接受单独的 function_call
    input.push(...(response.output as OpenAI.Responses.ResponseInputItem[]));
    for (const call of calls) {
      let args: unknown = {};
      try { args = JSON.parse(call.arguments || '{}'); } catch { /* 参数不是 JSON 时按空参数执行，由工具报错 */ }
      const result = await runTool(request, call.name, args);
      input.push({ type: 'function_call_output', call_id: call.call_id, output: result.text });
    }
  }
  throw new Error(`读取代码超过 ${MAX_TOOL_ROUNDS} 轮仍未给出回复`);
}

/** 按 Agent 厂商选择协议，经模型代理调用 */
export const replyViaProxy: ReplyModel = request =>
  request.agent.provider === 'anthropic' ? replyViaAnthropic(request) : replyViaOpenAI(request);

/** 讨论区的系统提示词 */
export function discussionSystemPrompt(agent: AgentConfig, branch: string, allowPlan: boolean, projectConversation = false): string {
  return [
    agent.prompt,
    projectConversation ? '你是这个项目的产品经理，在项目总对话中与管理员讨论项目目标、现有实现和工作安排。不要把项目对话当作某个工作项的阶段。' : '你是这个项目的产品经理，在桌面端的工作项讨论区与管理员对话。',
    '- 用中文简洁回答。涉及现有实现时先用 list_files / read_file / search_code 查看代码，不要臆测；'
      + `工具只能读取研发起点 ${branch} 上已提交的代码。你不能修改代码，也不能执行命令。`,
    '- 管理员的说法是确定的需求；有会显著影响方案或验收的歧义时，直接提问。',
    projectConversation ? '- 需求足够清楚且管理员希望安排执行时，调用 submit_project_plan 提交完整方案和任务依赖，等待管理员审核；不要直接创建或执行工作项。要修改待审方案时提交完整新版本。'
    : allowPlan
      ? '- 产品阶段正在等你和管理员讨论。需求足够清楚、或管理员要求出方案时，调用 submit_plan 提交完整方案（不要只写差异），'
        + `必须包含 ${PLAN_SECTIONS.map(name => `「## ${name}」`).join('')}四个章节；提交后告诉管理员去审核。还有关键歧义时继续提问，不要提交。`
      : '- 当前不在等待方案的阶段，不能提交方案；只回答问题、给出建议。管理员想改需求时，建议他在方案审核中要求修改或新建任务。',
  ].filter(Boolean).join('\n');
}

/** 首条 user 消息：工作项背景，放在对话最前面 */
export function workItemContext(store: TaskStore, workItem: WorkItem): string {
  const lines = [`工作项：${workItem.title}`, `目标：${workItem.goal}`];
  if (workItem.background) lines.push(`背景：${workItem.background}`);
  if (workItem.source) lines.push(`来源：${workItem.source.repo}#${workItem.source.number}（${workItem.source.url}）`);
  const hints = workItem.classification?.openQuestions ?? [];
  if (hints.length > 0) lines.push('分类时发现的疑问：', ...hints.map(question => `- ${question}`));
  const current = store.listStageTasks(workItem.id).find(stage => stage.status !== 'completed');
  lines.push(`当前阶段：${current ? `${current.stageKey}（${current.status}${current.attentionReason ? `：${current.attentionReason}` : ''}）` : '全部完成'}`);
  const approved = workItem.approvedPlanId ? store.getArtifact(workItem.approvedPlanId) : undefined;
  const latest = store.listArtifacts({ workItemId: workItem.id, kind: 'plan' }).at(-1);
  if (approved) lines.push('', `已批准的方案（第 ${approved.version} 版）：`, approved.content);
  if (latest && latest.id !== approved?.id) lines.push('', `最新提交、尚未批准的方案（第 ${latest.version} 版）：`, latest.content);
  return lines.join('\n');
}

/** 讨论记录 → 模型对话：首条为工作项背景，管理员 → user、产品经理 → assistant，相邻同角色合并；超长时丢掉最早的消息 */
export function toModelMessages(context: string, messages: Array<Pick<DiscussionMessage, 'body' | 'role'>>): Array<{ role: 'user' | 'assistant'; text: string }> {
  const kept: Array<Pick<DiscussionMessage, 'body' | 'role'>> = [];
  let total = 0;
  for (const message of [...messages].reverse()) {
    if (total + message.body.length > MAX_HISTORY_CHARS && kept.length > 0) break;
    kept.unshift(message);
    total += message.body.length;
  }
  const result: Array<{ role: 'user' | 'assistant'; text: string }> = [{ role: 'user', text: `${context}\n\n（以下是讨论区的对话）` }];
  for (const message of kept) {
    const role = message.role === 'admin' ? 'user' : 'assistant';
    const last = result.at(-1)!;
    if (last.role === role) last.text += `\n\n${message.body}`;
    else result.push({ role, text: message.body });
  }
  return result;
}

/** 讨论服务的依赖 */
export interface DiscussionDeps {
  store: TaskStore;
  agents: AgentRegistry;
  projects: readonly ProjectConfig[];
  /** 模型代理；未配置时回复直接失败并说明原因 */
  modelAccess?: { registry: ModelAccessRegistry; anthropicBaseUrl: string; openaiBaseUrl: string };
  /** 按项目打开只读代码查看器；第一次调用读代码工具时才打开 */
  openRepo: (project: ProjectConfig) => Promise<RepoReader>;
  /** 模型调用，默认经代理用官方 SDK；测试中可替换 */
  model?: ReplyModel;
  /** 阶段正在使用的额度；与讨论共享全局、项目及 Agent 上限。 */
  stageRuns?: () => ReadonlyArray<{ projectId: string; agentId: string }>;
  globalConcurrency?: number;
}

/** 讨论区：接收管理员消息、在后台生成产品经理的回复 */
export class DiscussionService {
  private readonly running = new Map<string, AbortController>();
  private readonly settled = new Set<Promise<void>>();
  private readonly slots = new Map<string, { projectId: string; agentId: string }>();

  get activeRuns(): ReadonlyArray<{ projectId: string; agentId: string }> { return [...this.slots.values()]; }

  constructor(private readonly deps: DiscussionDeps) {}

  /** 管理员发言；回复在后台生成，进度经 discussion.updated 事件推送 */
  post(workItemId: string, body: string): DiscussionMessage {
    const message = this.deps.store.postDiscussion(workItemId, body);
    this.start(message);
    return message;
  }

  /** 重试最近一条回复失败的消息 */
  retry(workItemId: string): DiscussionMessage {
    const message = this.deps.store.retryDiscussion(workItemId);
    this.start(message);
    return message;
  }

  /**
   * 打断这一步（大厅 L5）：中止这个任务正在生成的回复，那条消息记为「回复失败：你打断了这一步」，可以重试或换个说法。
   * @returns 被打断的管理员消息；没有正在生成的回复时返回 undefined
   */
  interrupt(workItemId: string): DiscussionMessage | undefined {
    const pending = this.deps.store.listDiscussion(workItemId).filter(message => message.role === 'admin' && message.replyStatus === 'pending').at(-1);
    const controller = pending && this.running.get(pending.id);
    if (!pending || !controller) return undefined;
    controller.abort(new Error('你打断了这一步'));
    return pending;
  }

  postProject(projectId: string, body: string): ProjectDiscussionMessage {
    this.project(projectId);
    const message = this.deps.store.postProjectDiscussion(projectId, body); this.start(message); return message;
  }

  inspectProject(projectId: string, scope: string): ProjectDiscussionMessage {
    this.project(projectId);
    const message = this.deps.store.postProjectDiscussion(projectId, `巡检范围：${scope}`, true);
    this.start(message);
    return message;
  }

  retryProject(projectId: string): ProjectDiscussionMessage {
    this.project(projectId);
    const message = this.deps.store.retryProjectDiscussion(projectId); this.start(message); return message;
  }

  private project(id: string): ProjectConfig {
    const project = this.deps.projects.find(project => project.id === id);
    if (!project) throw new DiscussionError(404, `项目 ${id} 不在当前配置中`);
    return project;
  }

  /** 等所有进行中的回复结束（测试与停机用） */
  async idle(): Promise<void> {
    while (this.settled.size > 0) await Promise.all([...this.settled]);
  }

  /** 停机：中止进行中的回复，消息标为失败，可在重启后重试 */
  async stop(): Promise<void> {
    for (const controller of this.running.values()) controller.abort(new Error('核心停止，回复已中断'));
    await this.idle();
  }

  private start(message: DiscussionMessage | ProjectDiscussionMessage): void {
    const task = this.reply(message).finally(() => this.settled.delete(task));
    this.settled.add(task);
  }

  private async reply(admin: DiscussionMessage | ProjectDiscussionMessage): Promise<void> {
    const { store } = this.deps;
    const controller = new AbortController();
    this.running.set(admin.id, controller);
    let token: string | undefined;
    const workItemId = 'workItemId' in admin ? admin.workItemId : undefined;
    const fail = (reason: string) => workItemId ? store.failDiscussionReply(admin.id, reason) : store.failProjectDiscussionReply(admin.id, reason);
    try {
      const workItem = workItemId ? store.getWorkItem(workItemId)! : undefined;
      const project = this.project(admin.projectId);
      const access = this.deps.modelAccess;
      if (!access) throw new Error('核心未配置模型代理，无法回复');
      const runs = [...(this.deps.stageRuns?.() ?? []), ...this.activeRuns];
      if (runs.length >= (this.deps.globalConcurrency ?? Number.POSITIVE_INFINITY)) throw new Error('全局并发已满，请稍后重试');
      if (runs.filter(run => run.projectId === project.id).length >= project.maxConcurrency) throw new Error('项目并发已满，请稍后重试');
      const agent = this.pickAgent(project.id, runs, workItemId);
      this.slots.set(admin.id, { projectId: project.id, agentId: agent.id });
      token = access.registry.issue({
        projectId: project.id, ...(workItemId ? { workItemId } : {}), connection: this.deps.agents.connectionFor(agent),
        label: `${agent.role}（${agent.id}）在讨论区回复「${workItem?.title ?? project.name}」`,
      });
      const allowPlan = Boolean(workItemId && store.discussionStage(workItemId));
      const branch = project.baseRef ?? 'HEAD';
      const toolCalls: DiscussionToolCall[] = [];
      let plan: string | undefined;
      let projectPlan: ProjectPlanInput | undefined;
      const inspection = !workItemId && 'inspection' in admin && admin.inspection;
      let suggestions: InspectionSuggestionInput[] | undefined;
      let inspectedCode = false;
      let repo: Promise<RepoReader> | undefined;
      const openRepo = () => (repo ??= this.deps.openRepo(project));
      let inspectionCommit: string | undefined;
      if (inspection) {
        repo = this.deps.openRepo({...project, baseRef: admin.inspectionCommit ?? project.baseRef});
        inspectionCommit = (await repo).commit;
        store.pinInspectionCommit(admin.id, inspectionCommit);
      }
      const history = (workItemId ? store.listDiscussion(workItemId) : store.listProjectDiscussion(project.id)).filter(message => message.seq <= admin.seq);
      const context = workItem ? workItemContext(store, workItem) : [`项目：${project.name}（${project.id}）`, `项目目标：${project.issues?.goal ?? '尚未单独配置，可与管理员澄清。'}`,
        '当前工作项（仅本项目，最多最近 20 项）：', ...store.listWorkItems(project.id).filter(item => !item.archivedAt).slice(-20).map(item => `- ${item.title}：${item.status}`),
        ...store.listProjectPlans(project.id).slice(-3).map(plan=>`项目方案第${plan.version}版（${plan.status}）${plan.decisionNote?`：${plan.decisionNote}`:''}\n${plan.content}`)].join('\n');
      const text = await (this.deps.model ?? replyViaProxy)({
        agent, access: { token, anthropicBaseUrl: access.anthropicBaseUrl, openaiBaseUrl: access.openaiBaseUrl },
        system: discussionSystemPrompt(agent, branch, allowPlan, !workItemId) + (inspection
          ? `\n本条为管理员主动授权的巡检，只检查提交 ${inspectionCommit}。先读取代码，再调用 submit_inspection_suggestions 提交有代码依据的建议（无发现提交空数组）。不要提交项目执行方案，不自动创建需求。`
          : '\n不要主动巡检；仅在管理员从巡检入口发起时才提交巡检建议。'),
        messages: toModelMessages(context, history),
        tools: inspection ? [...READ_TOOLS, INSPECTION_TOOL] : !workItemId ? [...READ_TOOLS, PROJECT_PLAN_TOOL] : allowPlan ? [...READ_TOOLS, PLAN_TOOL] : READ_TOOLS,
        signal: controller.signal,
        execute: async (name, input) => {
          const str = (key: string) => typeof input[key] === 'string' ? input[key] as string : undefined;
          const num = (key: string) => typeof input[key] === 'number' ? input[key] as number : undefined;
          if (name === 'submit_inspection_suggestions' && inspection) {
            if (!inspectedCode) throw new Error('请先读取或搜索本次提交的代码，再提交建议');
            const parsed = InspectionSuggestionsSchema.safeParse(input);
            if (!parsed.success) throw new Error(parsed.error.issues.map(issue=>issue.message).join('；'));
            suggestions = parsed.data.suggestions;
            toolCalls.push({name,input:{}});
            return '建议已收下，管理员挑选后才会创建需求。';
          }
          if (name === 'submit_project_plan' && !workItemId && !inspection) {
            const parsed=ProjectPlanInputSchema.safeParse(input);
            if(!parsed.success)throw new Error(parsed.error.issues.map(issue=>issue.message).join('；'));
            projectPlan=parsed.data;toolCalls.push({name,input:{}});
            return '方案已收下，将随本次回复保存为待审版本；请管理员在项目对话中审核。';
          }
          if (name === 'submit_plan' && allowPlan) {
            const parsed = parseProductOutput(`PRODUCT_PLAN_BEGIN\n${str('content') ?? ''}\nPRODUCT_PLAN_END`);
            if (parsed.kind !== 'plan') throw new Error(parsed.kind === 'invalid' ? parsed.reason : '方案无效');
            plan = parsed.content;
            toolCalls.push({ name, input: {} });
            return '方案已收下，会在这次回复后提交审核。请用一两句话告诉管理员方案要点并请他审核。';
          }
          const call = { name, input: Object.fromEntries(Object.entries(input).filter(([key, value]) => key !== 'query' && (typeof value === 'string' || typeof value === 'number')).map(([key, value]) => [key, typeof value === 'string' ? maskCodeSecrets(value) : value])) };
          toolCalls.push(call);
          if (name === 'list_files') return (await openRepo()).list(str('path'));
          if (name === 'read_file') { const result = await (await openRepo()).read(str('path') ?? '', num('start_line'), num('end_line')); inspectedCode = true; return result; }
          if (name === 'search_code') { const result = await (await openRepo()).search(str('query') ?? '', str('path')); inspectedCode = true; return result; }
          throw new Error(`未知工具 ${name}`);
        },
      });
      if (inspection && suggestions === undefined) throw new Error('巡检未提交结构化建议，请重试');
      try {
        if (workItemId) store.recordDiscussionReply(admin.id, { agentId: agent.id, body: text, toolCalls, ...(plan !== undefined ? { plan } : {}) });
        else store.recordProjectDiscussionReply(admin.id, { agentId: agent.id, body: text, toolCalls, ...(projectPlan?{plan:projectPlan}:{}),
          ...(inspectionCommit && suggestions ? {inspection:{commit:inspectionCommit,suggestions}} : {}) });
      } catch (error) {
        if (!(error instanceof DiscussionError)) throw error;
        fail(`回复已生成，但${error.message}；请重试`);
      }
    } catch (error) {
      const reason = controller.signal.aborted ? (controller.signal.reason as Error)?.message ?? '回复已中断' : (error as Error).message;
      fail(reason.length > MAX_ERROR_CHARS ? `${reason.slice(0, MAX_ERROR_CHARS)}…` : reason);
    } finally {
      if (token) this.deps.modelAccess?.registry.revoke(token);
      this.slots.delete(admin.id);
      this.running.delete(admin.id);
    }
  }

  /** 选择回复的产品经理：优先执行过该工作项产品阶段的 Agent，其次项目里任一可用的 product Agent */
  private pickAgent(projectId: string, runs: ReadonlyArray<{ agentId: string }>, workItemId?: string): AgentConfig {
    const { agents, store } = this.deps;
    const eligible = agents.eligible('product', projectId);
    const usable = eligible.filter(agent => agent.engine !== 'core' && !agents.connectionUnavailable(agent));
    const free = usable.filter(agent => runs.filter(run => run.agentId === agent.id).length < agent.maxConcurrency);
    if (usable.length > 0 && free.length === 0) throw new Error('产品经理 Agent 并发已满，请稍后重试');
    const previous = workItemId ? store.listStageTasks(workItemId).filter(stage => stage.stageKey === 'product' && stage.agentId).at(-1)?.agentId : undefined;
    const agent = free.find(candidate => candidate.id === previous) ?? free[0];
    if (agent) return agent;
    if (eligible.length > 0) throw new Error(agents.connectionUnavailable(eligible[0]) ?? `没有可回复的产品经理 Agent（项目 ${projectId}）`);
    throw new Error(`没有可回复的产品经理 Agent：项目 ${projectId} 里没有具备 product 能力的 Agent，请在接入中添加`);
  }
}
