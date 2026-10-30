/**
 * 飞书入站 (Feishu Inbound)
 *
 * 按设计文档 D22 接收飞书里的操作：任务中心专用的自建应用用长连接（WSClient）只订阅卡片回调与群消息，
 * 核心仍只监听本机，不提供 HTTP 回调地址。目前开放的操作：
 * - 回答澄清（#104）：在待澄清通知卡片的表单里作答。
 * 群里 @ 机器人的消息暂不执行任何操作（发布任务见 #105），只回复说明；未授权的发送者记入日志，便于管理员取得自己的 open_id。
 *
 * 每个操作按顺序核对：操作人在白名单内 → 来自通知群 → 同一事件没处理过 → 卡片未过期（按核心记录的发送时间）
 * → 对象版本与卡片一致且仍待处理。核对失败不执行，也不写业务事件。
 */
import * as Lark from '@larksuiteoapi/node-sdk';
import { answerFieldName, checkerFieldName, choiceFieldName, resultCard, type CardActionValue } from './channel.js';
import type { AnswerKind, ProductArtifact, QuestionOptions, TaskStore } from './store.js';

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
  log?: (line: string) => void;
  now?: () => number;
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
    const value = parseValue(action.value);
    if (!value || value.notificationKey !== `clarification:${value.artifactId}`) return { toast: { type: 'error', content: '无法识别的操作，请在偃师中处理' } };

    const { store } = this.options;
    const notification = store.getNotification(value.notificationKey);
    if (!notification?.sentAt) return { toast: { type: 'error', content: '找不到这张卡片的通知记录，请在偃师中处理' } };
    if (this.now() - Date.parse(notification.sentAt) > this.options.cardTtlMs) {
      return { toast: { type: 'warning', content: '卡片已过期，请在偃师中处理' },
        card: { type: 'raw', data: resultCard('卡片已过期', '这张卡片已超过有效期，按钮不再可用。请在偃师中处理。', 'inactive') } };
    }

    const current = store.getArtifact(value.artifactId);
    if (current?.kind !== 'clarification') return { toast: { type: 'error', content: '澄清不存在，请在偃师中处理' } };
    if (current.status !== 'pending' || current.version !== value.version) {
      return { toast: { type: 'warning', content: current.status === 'answered' ? '这轮澄清已经回答过' : '这轮澄清已失效' },
        card: { type: 'raw', data: staleClarificationCard(current) } };
    }

    const form = isRecord(action.form_value) ? action.form_value : {};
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
    const message = (data.message ?? {}) as Record<string, unknown>;
    const sender = (data.sender ?? {}) as Record<string, unknown>;
    const senderId = String((sender.sender_id as Record<string, unknown> | undefined)?.open_id ?? '');
    const messageId = String(message.message_id ?? '');
    if (sender.sender_type !== 'user' || message.chat_type !== 'group' || !messageId) return;
    const mentions = Array.isArray(message.mentions) ? message.mentions as Array<Record<string, unknown>> : [];
    const atBot = mentions.some(mention => !this.options.botOpenId || (mention.id as Record<string, unknown> | undefined)?.open_id === this.options.botOpenId);
    if (!atBot) return;

    const eventId = typeof data.event_id === 'string' && data.event_id ? data.event_id : `message:${messageId}`;
    if (this.options.store.inboundEventResponse(eventId)) return;
    const operator = this.authorize(senderId, String(message.chat_id ?? ''));
    const text = operator ? '已收到。在飞书发布任务还未开放，请在偃师中新建任务。' : `${FORBIDDEN}。`;
    this.options.store.recordInboundEvent({ eventId, kind: 'message', openId: senderId, response: JSON.stringify({ text }) });
    try {
      await this.options.reply?.(messageId, text);
    } catch (error) {
      this.options.log?.(`[feishu-inbound] 回复消息失败：${(error as Error).message}`);
    }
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
  let botOpenId: string | undefined;
  try {
    const info = await client.request<{ code: number; bot?: { open_id?: string } }>({ method: 'GET', url: '/open-apis/bot/v3/info' });
    botOpenId = info.bot?.open_id;
  } catch (error) {
    options.log?.(`[feishu-inbound] 读取机器人信息失败，按「任何 @ 都算 @ 机器人」处理：${(error as Error).message}`);
  }
  const inbound = new FeishuInbound({ ...rest, ...(botOpenId ? { botOpenId } : {}) });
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
  return () => ws.close();
}
