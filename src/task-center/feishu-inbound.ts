/**
 * 飞书入站 (Feishu Inbound)
 *
 * 按设计文档 D22 接收飞书里的操作：任务中心专用的自建应用用长连接（WSClient）只订阅卡片回调与群消息，
 * 核心仍只监听本机，不提供 HTTP 回调地址。目前开放的操作：
 * - 回答澄清（#104）：在待澄清通知卡片的表单里作答；
 * - 决定（#106）：方案审核（工作项方案门禁、项目方案）可批准、要求修改、拒绝；合并门禁可要求修改、拒绝、停止；
 *   发布门禁可拒绝、停止；越界请求只能拒绝。会放行代码、发布或网络的批准只在偃师中做（见 channel.ts 的 feishuDecisions）。
 * - 发布任务（#105）：在通知群里 @ 机器人发消息，「项目：」一行指定项目，其余第一行为标题、全文为目标；
 *   创建后进入正常的分类流程，指定模板与执行 Agent 仍只在偃师中做。未授权的发送者记入日志，便于管理员取得自己的 open_id。
 *
 * 每个操作按顺序核对：操作人在白名单内 → 来自通知群 → 同一事件没处理过 → 卡片未过期（按核心记录的发送时间）
 * → 对象版本与卡片一致且仍待处理。核对失败不执行，也不写业务事件。
 */
import * as Lark from '@larksuiteoapi/node-sdk';
import {
  answerFieldName, checkerFieldName, choiceFieldName, DECISION_LABELS, feishuDecisions, NOTE_FIELD, resultCard,
  type CardActionValue, type DecisionActionValue, type DecisionObject, type FeishuDecision,
} from './channel.js';
import { GATE_NAMES, type AnswerKind, type GateApproval, type GateDecision, type ProductArtifact, type QuestionOptions, type TaskStore } from './store.js';

/** 允许在飞书操作的人（open_id 按应用区分） */
export interface InboundOperator {
  openId: string;
  name: string;
}

/** 飞书卡片回调的回应：toast 提示，可选用新卡片替换原卡片 */
export interface CardCallbackResponse {
  toast: { type: 'success' | 'info' | 'warning' | 'error'; content: string };
  card?: { type: 'raw'; data: Record<string, unknown> };
}

export interface FeishuInboundOptions {
  store: TaskStore;
  operators: readonly InboundOperator[];
  /** 允许操作的会话：通知群（含项目专属接收群） */
  chatIds: ReadonlySet<string>;
  /** 卡片按钮的有效期（毫秒），从核心记录的发送时间算起 */
  cardTtlMs: number;
  /** 本应用机器人的 open_id；用来判断群消息是否 @ 了机器人，未知时把任何 @ 都当作 @ 机器人 */
  botOpenId?: string;
  /** 回复群里的一条消息；失败只记日志 */
  reply?: (messageId: string, text: string) => Promise<void>;
  /** 可发布任务的项目（id 与名称）；只有一个时消息可以不写项目 */
  projects?: ReadonlyArray<{ id: string; name: string }>;
  /** 核心对浏览器的访问地址；回复里的链接指向其中的跳转页 /open/task/<id>，缺省用 agent-os:// 深链接 */
  openBaseUrl?: string;
  log?: (line: string) => void;
  now?: () => number;
}

/** 标题的长度上限（与发布接口一致） */
const MAX_TITLE = 200;
/** 目标的长度上限（与发布接口一致） */
const MAX_GOAL = 10_000;

/**
 * 飞书消息的纯文本：文字消息取 text，富文本取各段的文字与链接文字；@ 的占位符（@_user_1）与 @ 元素去掉。
 * 其他类型（图片、文件等）返回空串。
 */
export function messageText(messageType: unknown, content: unknown): string {
  let parsed: unknown;
  try { parsed = JSON.parse(String(content ?? '')); } catch { return ''; }
  if (!isRecord(parsed)) return '';
  let text = '';
  if (messageType === 'text') text = typeof parsed.text === 'string' ? parsed.text : '';
  else if (messageType === 'post') {
    // 富文本可能直接是 { title, content }，也可能按语言包一层（zh_cn / en_us），标题和正文都在这层里
    const locale = isRecord(parsed.zh_cn) ? parsed.zh_cn : isRecord(parsed.en_us) ? parsed.en_us : parsed;
    const paragraphs = Array.isArray(locale.content) ? locale.content as unknown[] : [];
    const title = typeof locale.title === 'string' && locale.title.trim() ? [locale.title.trim()] : [];
    text = [...title, ...paragraphs.map(paragraph => (Array.isArray(paragraph) ? paragraph : [])
      .map(element => (isRecord(element) && (element.tag === 'text' || element.tag === 'a') && typeof element.text === 'string' ? element.text : '')).join('').trim())]
      .filter(Boolean).join('\n');
  }
  return text.replace(/@_user_\d+|@_all/g, '').trim();
}

/** 发布消息的解析结果 */
export type PublishRequest = { projectId: string; title: string; goal: string } | { error: string };

/**
 * 解析发布任务的消息：「项目：<名称或 id>」一行指定项目（只有一个项目时可省略），
 * 其余内容的第一行为标题、全部为目标。项目按 id 或名称精确匹配（不区分大小写）。
 */
export function parsePublish(text: string, projects: ReadonlyArray<{ id: string; name: string }>): PublishRequest {
  const lines = text.split('\n').map(line => line.trim());
  const projectLine = lines.findIndex(line => /^项目\s*[:：]/.test(line));
  const wanted = projectLine >= 0 ? lines[projectLine].replace(/^项目\s*[:：]\s*/, '').trim() : undefined;
  const rest = lines.filter((line, index) => index !== projectLine && line);
  const choices = projects.map(project => `${project.name}（${project.id}）`).join('、');
  const usage = `发布任务的格式：@机器人 后第一行写「项目：<项目名称或 ID>」，下一行写标题，后面写目标和背景。可选项目：${choices}`;
  if (rest.length === 0) return { error: usage };
  let projectId: string | undefined;
  if (wanted) {
    const key = wanted.toLowerCase();
    projectId = projects.find(project => project.id.toLowerCase() === key || project.name.toLowerCase() === key)?.id;
    if (!projectId) return { error: `找不到项目「${wanted}」。可选项目：${choices}` };
  } else if (projects.length === 1) projectId = projects[0].id;
  else return { error: `请写明项目。${usage}` };
  return { projectId, title: rest[0].slice(0, MAX_TITLE), goal: rest.join('\n').slice(0, MAX_GOAL) };
}

/** 无权限时的统一说明：不透露名单、群或对象的任何信息 */
const FORBIDDEN = '无权限，请在偃师中处理';

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

/** 卡片上显示的时间（核心所在机器的本地时间） */
const timeText = (iso: string) => new Date(iso).toLocaleString('zh-CN', { hour12: false });

/** 回调里的按钮值；格式不对时返回 undefined */
function parseValue(value: unknown): CardActionValue | undefined {
  if (!isRecord(value) || value.action !== 'answer_clarification') return undefined;
  const { artifactId, version, notificationKey } = value;
  if (typeof artifactId !== 'string' || typeof notificationKey !== 'string' || typeof version !== 'number' || !Number.isInteger(version)) return undefined;
  return { action: 'answer_clarification', artifactId, version, notificationKey };
}

/** 回答来源在结果卡片上的标注 */
const KIND_LABELS: Record<AnswerKind, string> = { recommended: '（采纳推荐）', option: '（选项）', custom: '（自己填写）' };

const DECISIONS: readonly FeishuDecision[] = ['approve', 'request_changes', 'reject', 'stop'];
const OBJECTS: readonly DecisionObject[] = ['gate', 'escalation', 'project_plan'];

/** 决定按钮回传的值；格式不对时返回 undefined */
function parseDecision(value: unknown): DecisionActionValue | undefined {
  if (!isRecord(value) || value.action !== 'decide') return undefined;
  const { object, id, version, decision, notificationKey } = value;
  if (!OBJECTS.includes(object as DecisionObject) || !DECISIONS.includes(decision as FeishuDecision)) return undefined;
  if (typeof id !== 'string' || !id || typeof notificationKey !== 'string' || (version !== undefined && typeof version !== 'string')) return undefined;
  return { action: 'decide', object: object as DecisionObject, id, ...(version !== undefined ? { version } : {}), decision: decision as FeishuDecision, notificationKey };
}

/** 飞书的决定 → 门禁审批的状态 */
const GATE_DECISION: Record<FeishuDecision, GateDecision> = { approve: 'approved', request_changes: 'changes_requested', reject: 'rejected', stop: 'stopped' };
/** 已决定对象的状态说明 */
const STATUS_TEXT: Record<string, string> = {
  approved: '批准', rejected: '拒绝', changes_requested: '要求修改', stopped: '停止', superseded: '作废', dismissed: '标记为误报',
};

/** 对象已不能在这张卡片上决定时的卡片：已被人决定，或对象已更新 */
function staleDecisionCard(name: string, status: string | undefined, decidedBy: string | undefined, decidedAt: string | undefined): Record<string, unknown> {
  if (status && status !== 'pending' && status !== 'superseded' && decidedAt) {
    return resultCard(`${name}已处理`, `${actorText(decidedBy)}已于 ${timeText(decidedAt)} ${STATUS_TEXT[status] ?? status}。`, 'done');
  }
  return resultCard(`${name}已失效`, '对象已更新或已作废，这张卡片不能再操作。请在偃师中查看最新状态。', 'inactive');
}

/** 回答列表：问题加粗，回答缩进；有来源时标注采纳推荐 / 选项 / 自己填写 */
const answersText = (artifact: ProductArtifact) => (artifact.questions ?? [])
  .map((question, index) => {
    const kind = artifact.answerKinds?.[index];
    return `**${index + 1}. ${question}**\n${artifact.answers?.[index] ?? '（未回答）'}${kind && artifact.questionOptions?.[index] ? KIND_LABELS[kind] : ''}`;
  }).join('\n\n');

/** 表单里一个问题的作答结果：回答文字，或不能作答的原因 */
type FormAnswer = { answer: string } | { error: string };

/**
 * 表单里一个问题的回答：自己填写的内容优先；带选项的问题其次看勾选器，必须正好勾一项。
 * 勾选器都没有回传时按卡片默认勾选的推荐项处理；旧卡片的下拉单选（choice_<题号>，值为选项下标）照旧解析。
 */
function formAnswer(form: Record<string, unknown>, index: number, options: QuestionOptions | null | undefined): FormAnswer {
  const custom = String(form[answerFieldName(index)] ?? '').trim();
  if (custom || !options) return custom ? { answer: custom } : { error: '每个问题都需要回答' };
  const legacy = form[choiceFieldName(index)];
  if (legacy !== undefined && legacy !== null && legacy !== '') {
    const picked = Number(legacy);
    return Number.isInteger(picked) && picked >= 0 && picked < options.choices.length ? { answer: options.choices[picked] } : { error: '选项无效，请重新选择' };
  }
  const reported = options.choices.map((_, at) => form[checkerFieldName(index, at)]);
  if (reported.every(value => value === undefined)) return { answer: options.choices[options.recommended] };
  const checked = reported.flatMap((value, at) => (value === true || value === 'true' ? [at] : []));
  if (checked.length === 0) return { error: `第 ${index + 1} 题请勾选一项，或自己填写` };
  if (checked.length > 1) return { error: `第 ${index + 1} 题只能勾选一项` };
  return { answer: options.choices[checked[0]] };
}

/** 作答人的显示：feishu:<名字> → <名字>（飞书），admin → 管理员（偃师） */
const actorText = (actor: string | undefined) => !actor ? '有人' : actor.startsWith('feishu:') ? `${actor.slice('feishu:'.length)}（飞书）` : actor === 'admin' ? '管理员（偃师）' : actor;

/** 澄清已不能在这张卡片上作答时的卡片：已回答、已作废或版本已更新 */
function staleClarificationCard(current: ProductArtifact | undefined): Record<string, unknown> {
  if (current?.status === 'answered') {
    return resultCard('澄清已回答', `${actorText(current.answeredBy)}已于 ${timeText(current.answeredAt!)} 回答了第 ${current.version} 轮澄清。\n\n${answersText(current)}`, 'done');
  }
  return resultCard('澄清已失效', '产品阶段已重新执行或提出了新一轮澄清，这张卡片不能再作答。请在偃师中查看最新的问题。', 'inactive');
}

export class FeishuInbound {
  private readonly operators: Map<string, InboundOperator>;
  private readonly now: () => number;
  /** 未授权尝试的次数（按 open_id），只记日志 */
  private readonly denied = new Map<string, number>();

  constructor(private readonly options: FeishuInboundOptions) {
    this.operators = new Map(options.operators.map(operator => [operator.openId, operator]));
    this.now = options.now ?? Date.now;
  }

  /**
   * 处理一次卡片回调（同步完成数据库操作，3 秒内回应飞书）。
   * @param data SDK 合并后的回调：header 字段（event_id 等）与 event 字段（operator、action、context）
   */
  handleCardAction(data: Record<string, unknown>): CardCallbackResponse {
    const operatorId = String((data.operator as Record<string, unknown> | undefined)?.open_id ?? '');
    const context = (data.context ?? {}) as Record<string, unknown>;
    const chatId = String(context.open_chat_id ?? '');
    const action = (data.action ?? {}) as Record<string, unknown>;
    const eventId = typeof data.event_id === 'string' && data.event_id ? data.event_id : undefined;

    if (eventId) {
      const previous = this.options.store.inboundEventResponse(eventId);
      if (previous) return JSON.parse(previous) as CardCallbackResponse;
    }
    const response = this.cardResponse(operatorId, chatId, action);
    if (eventId) this.options.store.recordInboundEvent({ eventId, kind: 'card', openId: operatorId, response: JSON.stringify(response) });
    return response;
  }

  private cardResponse(operatorId: string, chatId: string, action: Record<string, unknown>): CardCallbackResponse {
    const operator = this.authorize(operatorId, chatId);
    if (!operator) return { toast: { type: 'error', content: FORBIDDEN } };
    const form = isRecord(action.form_value) ? action.form_value : {};
    const decision = parseDecision(action.value);
    if (decision) {
      if (decision.notificationKey !== `${decision.object}:${decision.id}`) return { toast: { type: 'error', content: '无法识别的操作，请在偃师中处理' } };
      return this.expired(decision.notificationKey) ?? this.decide(operator, decision, form);
    }
    const value = parseValue(action.value);
    if (!value || value.notificationKey !== `clarification:${value.artifactId}`) return { toast: { type: 'error', content: '无法识别的操作，请在偃师中处理' } };
    return this.expired(value.notificationKey) ?? this.answer(operator, value, form);
  }

  /** 卡片没有通知记录或已过期（按核心记录的发送时间）时的回应；有效时返回 undefined */
  private expired(notificationKey: string): CardCallbackResponse | undefined {
    const notification = this.options.store.getNotification(notificationKey);
    if (!notification?.sentAt) return { toast: { type: 'error', content: '找不到这张卡片的通知记录，请在偃师中处理' } };
    if (this.now() - Date.parse(notification.sentAt) <= this.options.cardTtlMs) return undefined;
    return { toast: { type: 'warning', content: '卡片已过期，请在偃师中处理' },
      card: { type: 'raw', data: resultCard('卡片已过期', '这张卡片已超过有效期，按钮不再可用。请在偃师中处理。', 'inactive') } };
  }

  /**
   * 在飞书做一个决定：按服务端当前的对象重新计算允许的决定（不信任卡片），核对对象仍待决定且版本与卡片一致，
   * 要求修改必须写说明；决定人记为 feishu:<显示名>。桌面端与飞书同时操作时只有先提交的生效。
   */
  private decide(operator: InboundOperator, value: DecisionActionValue, form: Record<string, unknown>): CardCallbackResponse {
    const { store } = this.options;
    const note = String(form[NOTE_FIELD] ?? '').trim();
    if (note.length > 4_000) return { toast: { type: 'error', content: '说明太长，请控制在 4000 字以内' } };
    const actor = `feishu:${operator.name}`;
    const label = DECISION_LABELS[value.decision];
    const refuse = (allowed: FeishuDecision[]) => (allowed.includes(value.decision) ? undefined
      : { toast: { type: 'error' as const, content: `「${label}」请在偃师中操作` } });
    const needsNote = value.decision === 'request_changes' && !note ? { toast: { type: 'error' as const, content: '要求修改时请填写说明，会交给 Agent' } } : undefined;
    const done = (title: string, what: string): CardCallbackResponse => {
      this.options.log?.(`[feishu-inbound] ${operator.name} 在飞书${label}：${what}`);
      return { toast: { type: 'success', content: `已${label}` },
        card: { type: 'raw', data: resultCard(title, `${operator.name}（飞书）于 ${timeText(new Date(this.now()).toISOString())} ${label}：${what}${note ? `\n\n**说明**：${note}` : ''}`, 'done') } };
    };

    if (value.object === 'gate') {
      const gate = store.getGate(value.id);
      if (!gate) return { toast: { type: 'error', content: '门禁审批不存在，请在偃师中处理' } };
      const name = GATE_NAMES[gate.gate];
      const stale = (current: GateApproval | undefined): CardCallbackResponse => ({ toast: { type: 'warning', content: `${name}已处理或已作废` },
        card: { type: 'raw', data: staleDecisionCard(name, current?.status, current?.decidedBy, current?.decidedAt) } });
      const denied = refuse(feishuDecisions('gate', gate.gate).allowed);
      if (denied) return denied;
      if (gate.status !== 'pending' || gate.objectVersion !== value.version) return stale(gate);
      if (needsNote) return needsNote;
      const decided = store.decideGate(gate.id, GATE_DECISION[value.decision], actor, note || undefined);
      if (!decided) return stale(store.getGate(gate.id));
      const item = store.getWorkItem(gate.workItemId);
      return done(`${name}：已${label}`, `${name}${item ? `（${item.title}）` : ''}`);
    }

    if (value.object === 'escalation') {
      const escalation = store.getEscalation(value.id);
      if (!escalation) return { toast: { type: 'error', content: '越界请求不存在，请在偃师中处理' } };
      const stale = (current = store.getEscalation(value.id)): CardCallbackResponse => ({ toast: { type: 'warning', content: '越界请求已处理' },
        card: { type: 'raw', data: staleDecisionCard('越界请求', current?.status, current?.decidedBy, current?.decidedAt) } });
      const denied = refuse(feishuDecisions('escalation').allowed);
      if (denied) return denied;
      if (escalation.status !== 'pending') return stale(escalation);
      const decided = store.decideEscalation(escalation.id, 'rejected', note || undefined, actor);
      return decided ? done(`越界请求：已${label}`, `越界请求「${escalation.subject}」`) : stale();
    }

    const plan = store.getProjectPlan(value.id);
    if (!plan) return { toast: { type: 'error', content: '项目方案不存在，请在偃师中处理' } };
    const stale = (current = store.getProjectPlan(value.id)): CardCallbackResponse => ({ toast: { type: 'warning', content: '项目方案已处理或已被新版本取代' },
      card: { type: 'raw', data: staleDecisionCard('项目方案', current?.status, current?.decidedBy, current?.decidedAt) } });
    const denied = refuse(feishuDecisions('project_plan').allowed);
    if (denied) return denied;
    if (plan.status !== 'pending' || String(plan.version) !== value.version) return stale(plan);
    if (needsNote) return needsNote;
    try {
      const decided = store.decideProjectPlan(plan.projectId, plan.id, plan.version, GATE_DECISION[value.decision] as 'approved' | 'rejected' | 'changes_requested', note || undefined, actor);
      const created = Object.keys(decided.workItems).length;
      return done(`项目方案：已${label}`, `第 ${plan.version} 版项目方案${value.decision === 'approve' ? `，已创建 ${created} 个任务` : ''}`);
    } catch {
      // 并发决定或版本被取代：store 在事务里拒绝，卡片换成当前状态
      return stale();
    }
  }

  /** 在飞书回答一轮澄清 */
  private answer(operator: InboundOperator, value: CardActionValue, form: Record<string, unknown>): CardCallbackResponse {
    const { store } = this.options;
    const current = store.getArtifact(value.artifactId);
    if (current?.kind !== 'clarification') return { toast: { type: 'error', content: '澄清不存在，请在偃师中处理' } };
    if (current.status !== 'pending' || current.version !== value.version) {
      return { toast: { type: 'warning', content: current.status === 'answered' ? '这轮澄清已经回答过' : '这轮澄清已失效' },
        card: { type: 'raw', data: staleClarificationCard(current) } };
    }

    const results = current.questions!.map((_, index) => formAnswer(form, index, current.questionOptions?.[index]));
    // 只记勾选器的状态（不记填写内容），用来核对飞书在表单里回传勾选器的方式
    const checkers = Object.entries(form).filter(([key]) => /^choice_\d+_\d+$/.test(key)).map(([key, value]) => `${key}=${String(value)}`);
    if (checkers.length > 0) this.options.log?.(`[feishu-inbound] 澄清表单勾选器：${checkers.join(' ')}`);
    const failed = results.find((result): result is { error: string } => 'error' in result);
    if (failed) return { toast: { type: 'error', content: failed.error } };
    const answers = results.map(result => (result as { answer: string }).answer);
    if (answers.some(answer => answer.length > 4_000)) return { toast: { type: 'error', content: '回答太长，请控制在 4000 字以内' } };

    const answered = store.answerClarification(current.id, answers, `feishu:${operator.name}`, value.version);
    // 两边同时作答时只有先提交的生效
    if (!answered) return { toast: { type: 'warning', content: '这轮澄清已被处理' }, card: { type: 'raw', data: staleClarificationCard(store.getArtifact(current.id)) } };
    this.options.log?.(`[feishu-inbound] ${operator.name} 在飞书回答了澄清 ${answered.id}（第 ${answered.version} 轮）`);
    return { toast: { type: 'success', content: '已提交回答，产品阶段会带着回答继续' },
      card: { type: 'raw', data: staleClarificationCard(answered) } };
  }

  /**
   * 处理一条群消息：只看 @ 了机器人的消息。目前不执行任何操作，只回复说明（发布任务见 #105）。
   * @param data SDK 合并后的消息事件：header 字段（event_id）与 event 字段（sender、message）
   */
  async handleMessage(data: Record<string, unknown>): Promise<void> {
    const reply = async (messageId: string, text: string) => {
      try {
        await this.options.reply?.(messageId, text);
      } catch (error) {
        this.options.log?.(`[feishu-inbound] 回复消息失败：${(error as Error).message}`);
      }
    };
    const message = (data.message ?? {}) as Record<string, unknown>;
    const sender = (data.sender ?? {}) as Record<string, unknown>;
    const senderId = String((sender.sender_id as Record<string, unknown> | undefined)?.open_id ?? '');
    const messageId = String(message.message_id ?? '');
    if (sender.sender_type !== 'user' || message.chat_type !== 'group' || !messageId) return;
    const mentions = Array.isArray(message.mentions) ? message.mentions as Array<Record<string, unknown>> : [];
    const atBot = mentions.some(mention => this.options.botOpenId && (mention.id as Record<string, unknown> | undefined)?.open_id === this.options.botOpenId);
    if (!atBot) return;

    // 同一条消息只处理一次：按 message_id 去重（飞书重投时 event_id 可能不同）
    const eventKey = `message:${messageId}`;
    const { store } = this.options;
    if (store.inboundEventResponse(eventKey)) return;
    const operator = this.authorize(senderId, String(message.chat_id ?? ''));
    const refuse = async (text: string) => {
      store.recordInboundEvent({ eventId: eventKey, kind: 'message', openId: senderId, response: JSON.stringify({ text }) });
      await reply(messageId, text);
    };
    if (!operator) return refuse(`${FORBIDDEN}。`);

    const request = parsePublish(messageText(message.message_type, message.content), this.options.projects ?? []);
    if ('error' in request) return refuse(request.error);
    const projectName = this.options.projects?.find(project => project.id === request.projectId)?.name ?? request.projectId;
    const link = (id: string) => (this.options.openBaseUrl ? `${this.options.openBaseUrl.replace(/\/+$/, '')}/open/task/${encodeURIComponent(id)}` : `agent-os://task/${id}`);
    const confirmation = (item: { id: string; title: string }) => `已创建任务「${item.title}」（${projectName}），先由分类员判断类型。在偃师中查看：${link(item.id)}`;
    const created = store.publishFromInbound(eventKey, senderId,
      { projectId: request.projectId, title: request.title, goal: request.goal, publishedBy: `feishu:${operator.name}` },
      item => JSON.stringify({ text: confirmation(item) }));
    if (!created) return;
    this.options.log?.(`[feishu-inbound] ${operator.name} 在飞书发布了任务 ${created.id}（${projectName}）`);
    await reply(messageId, confirmation(created));
  }

  /** 操作人在白名单内且来自通知群时返回操作人；否则记日志（open_id 与次数），返回 undefined */
  private authorize(openId: string, chatId: string): InboundOperator | undefined {
    const operator = this.operators.get(openId);
    if (operator && this.options.chatIds.has(chatId)) return operator;
    const count = (this.denied.get(openId) ?? 0) + 1;
    this.denied.set(openId, count);
    this.options.log?.(`[feishu-inbound] 拒绝未授权的操作：open_id=${openId || '（无）'}，会话 ${chatId || '（无）'}，${operator ? '不是通知群' : '不在白名单'}，第 ${count} 次`);
    return undefined;
  }
}

/** 启动长连接的参数 */
export interface StartFeishuInboundOptions extends Omit<FeishuInboundOptions, 'botOpenId' | 'reply'> {
  appId: string;
  appSecret: string;
  /** 开放平台地址：https://open.feishu.cn 或 Lark 国际版 https://open.larksuite.com */
  baseUrl: string;
  /** 回复消息，由出站通道提供 */
  reply: (messageId: string, text: string) => Promise<void>;
}

/**
 * 建立长连接并开始接收卡片回调与群消息。连接失败不影响核心其他功能；SDK 自动重连。
 * @returns 关闭函数
 */
export async function startFeishuInbound(options: StartFeishuInboundOptions): Promise<() => void> {
  const { appId, appSecret, baseUrl, ...rest } = options;
  const client = new Lark.Client({ appId, appSecret, domain: baseUrl });
  const inboundOptions: FeishuInboundOptions = { ...rest };
  let closed = false;
  let timer: NodeJS.Timeout | undefined;
  const identify = async () => {
    try {
      const info = await client.request<{ bot?: { open_id?: string } }>({ method: 'GET', url: '/open-apis/bot/v3/info' });
      if (!info.bot?.open_id) throw new Error('缺少机器人 open_id');
      inboundOptions.botOpenId = info.bot.open_id;
    } catch (error) {
      options.log?.(`[feishu-inbound] 群消息派工等待机器人身份：${(error as Error).message}`);
      if (!closed) timer = setTimeout(() => void identify(), 30_000);
    }
  };
  void identify();
  const inbound = new FeishuInbound(inboundOptions);
  const dispatcher = new Lark.EventDispatcher({}).register({
    'card.action.trigger': async (data: unknown) => inbound.handleCardAction(data as Record<string, unknown>),
    'im.message.receive_v1': async (data: unknown) => {
      // 回复放到后台：飞书要求尽快确认收到事件
      void inbound.handleMessage(data as Record<string, unknown>).catch(error => options.log?.(`[feishu-inbound] 处理消息失败：${(error as Error).message}`));
    },
  });
  const ws = new Lark.WSClient({
    appId, appSecret, domain: baseUrl, loggerLevel: Lark.LoggerLevel.warn,
    onReady: () => options.log?.('[feishu-inbound] 长连接已就绪'),
    onError: (error: Error) => options.log?.(`[feishu-inbound] 长连接错误：${error.message}`),
    onReconnected: () => options.log?.('[feishu-inbound] 长连接已恢复'),
  });
  ws.start({ eventDispatcher: dispatcher });
  return () => { closed = true; clearTimeout(timer); ws.close(); };
}
