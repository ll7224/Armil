/**
 * 通信通道 (Channel)
 *
 * 任务中心对外通知的统一接口：Channel.notify(event, target)。实现飞书；以后接入其他平台只需实现同一接口。
 * 入站操作（D22）由 feishu-inbound.ts 处理：开放入站时，澄清通知改发带表单的卡片（clarificationCard），
 * 操作完成后用 resultCard 更新原卡片。审批等其他决定仍只能在桌面端进行。
 * 本实现直接调用飞书开放平台 HTTP 接口（自建应用的 tenant_access_token），与旧飞书进程的 Bot 长连接互不相干。
 */
import type { NotificationKind, QuestionOptions } from './store.js';

/** 一条要推送的通知 */
export interface ChannelEvent {
  kind: NotificationKind;
  title: string;
  /** 正文（Markdown） */
  body: string;
  /** 桌面深链接 agent-os://task/<id>；与具体任务无关的通知没有 */
  link?: string;
  /** 关联的工作项；有它且通道配置了核心地址时，按钮指向核心的跳转页 */
  workItemId?: string;
  /** 项目名称，显示在消息里 */
  projectName: string;
  /** 开放入站时，待澄清通知附带作答表单 */
  clarification?: ClarificationAction;
}

/** 卡片上可在飞书直接作答的一轮澄清 */
export interface ClarificationAction {
  artifactId: string;
  /** 澄清版本：作答时核对，与当前版本不一致即拒绝 */
  version: number;
  questions: string[];
  /** 各问题的单选选项（#120），与 questions 一一对应；没有选项的问题为 null，旧澄清没有该字段 */
  options?: Array<QuestionOptions | null>;
  /** 通知的业务键：作答时据此查发送时间判断卡片是否过期 */
  notificationKey: string;
}

/** 卡片按钮回传的值：只放对象类型、id、版本与通知键，不放任何能直接决定结果的数据（D22） */
export interface CardActionValue {
  action: 'answer_clarification';
  artifactId: string;
  version: number;
  notificationKey: string;
}

/** 通知的接收方（不同通道含义不同；飞书为接收方类型与 id） */
export interface ChannelTarget {
  idType: string;
  id: string;
}

export interface Channel {
  /** 通道标识，例如 feishu */
  readonly id: string;
  /**
   * @returns 通道里的消息 id（飞书为 message_id），供入站操作后更新卡片；通道没有消息 id 时为 undefined
   * @throws 发送失败时抛错，由通知器重试
   */
  notify(event: ChannelEvent, target: ChannelTarget): Promise<string | undefined>;
}

/** 飞书通道的凭证与地址 */
export interface FeishuChannelOptions {
  appId: string;
  appSecret: string;
  /** 开放平台地址，例如 https://open.feishu.cn */
  baseUrl: string;
  /** 核心对浏览器的访问地址，例如 http://127.0.0.1:7420；按钮指向其中的跳转页 /open/task/<id> */
  openBaseUrl?: string;
  fetchImpl?: typeof fetch;
}

/** 卡片标题颜色：需要决定为橙色、失败为红色、执行用量异常为紫色、发布完成为绿色 */
const HEADER_COLORS: Record<NotificationKind, string> = { decision: 'orange', failed: 'red', budget: 'purple', released: 'green' };

/**
 * 飞书交互式卡片：标题、正文、项目，以及「在偃师中打开」按钮与深链接原文（按钮打不开时可复制）。
 * 飞书不处理卡片按钮里的 agent-os:// 自定义协议链接（点击无反应），有核心地址时按钮改指向核心的跳转页，由浏览器唤起桌面端。
 * @param openBaseUrl 核心对浏览器的访问地址；缺省时按钮直接用深链接
 */
export function feishuCard(event: ChannelEvent, openBaseUrl?: string): Record<string, unknown> {
  const buttonUrl = openUrl(event, openBaseUrl);
  return {
    config: { wide_screen_mode: true },
    header: { title: { tag: 'plain_text', content: event.title }, template: HEADER_COLORS[event.kind] },
    elements: [
      { tag: 'markdown', content: `${event.body}\n\n**项目**：${event.projectName}` },
      ...(event.link ? [
        { tag: 'action', actions: [{ tag: 'button', text: { tag: 'plain_text', content: '在偃师中打开' }, type: 'primary', multi_url: { url: buttonUrl, pc_url: buttonUrl, android_url: '', ios_url: '' } }] },
        { tag: 'note', elements: [{ tag: 'plain_text', content: event.link }] },
      ] : []),
    ],
  };
}

/** 澄清表单里第 index 个回答的输入框名；带选项的问题里它是「自己填写」，填了以它为准 */
export const answerFieldName = (index: number) => `answer_${index}`;
/** 旧版澄清卡片（下拉单选）里第 index 个问题的单选框名，值为选项下标；已发出的旧卡片仍按它解析 */
export const choiceFieldName = (index: number) => `choice_${index}`;
/** 澄清卡片里第 index 个问题第 at 个选项的勾选器名；飞书没有单选组件，由核心校验每题只勾一项 */
export const checkerFieldName = (index: number, at: number) => `choice_${index}_${at}`;

/** 多行输入框：占满宽度，作答区域足够写几句话 */
const answerInput = (name: string, required: boolean, placeholder: string) => ({
  tag: 'input', name, required, input_type: 'multiline_text', rows: 3, auto_resize: true, max_rows: 8, width: 'fill', max_length: 1000,
  placeholder: { tag: 'plain_text', content: placeholder },
});

/** 卡片 2.0 的标题与正文骨架；update_multi 让卡片更新对群里所有人生效 */
function card2(title: string, template: string, elements: unknown[]): Record<string, unknown> {
  return {
    schema: '2.0',
    config: { update_multi: true, summary: { content: title } },
    header: { template, title: { tag: 'plain_text', content: title } },
    body: { direction: 'vertical', vertical_spacing: '12px', elements },
  };
}

/** 「在偃师中打开」按钮的地址：有核心地址时走跳转页 */
function openUrl(event: Pick<ChannelEvent, 'link' | 'workItemId'>, openBaseUrl?: string): string | undefined {
  return openBaseUrl && event.workItemId
    ? `${openBaseUrl.replace(/\/+$/, '')}/open/task/${encodeURIComponent(event.workItemId)}`
    : event.link;
}

/**
 * 澄清卡片里的一个问题。有选项时每个选项一行勾选器、全文可见，推荐项默认勾上，下面是选填的「自己填写」；
 * 飞书卡片没有单选组件，「每题只勾一项」由核心在提交时校验。没有选项时为必填的多行输入框。
 */
function questionElements(question: string, index: number, options: QuestionOptions | null | undefined): unknown[] {
  if (!options) {
    return [
      { tag: 'markdown', content: `**${index + 1}. ${question}**` },
      answerInput(answerFieldName(index), true, '写下你的回答'),
    ];
  }
  return [
    { tag: 'markdown', content: `**${index + 1}. ${question}**${options.reason ? `\n<font color='grey'>推荐理由：${options.reason}</font>` : ''}` },
    ...options.choices.map((choice, at) => ({
      tag: 'checker', name: checkerFieldName(index, at), checked: at === options.recommended,
      text: { tag: 'plain_text', content: at === options.recommended ? `${choice}（推荐）` : choice },
    })),
    answerInput(answerFieldName(index), false, '都不合适？在这里自己填写，填了以这里为准'),
  ];
}

/**
 * 可在飞书直接作答的澄清卡片（卡片 2.0 表单）：带选项的问题默认选中推荐项，也可以改选或自己填写；
 * 没有选项的问题填写回答。提交按钮只回传澄清 id、版本与通知键，回答内容随表单提交。
 * 核心按 D22 核对操作人、所在群、卡片是否过期与澄清版本后才作答。
 */
export function clarificationCard(event: ChannelEvent & { clarification: ClarificationAction }, openBaseUrl?: string): Record<string, unknown> {
  const { clarification } = event;
  const value: CardActionValue = { action: 'answer_clarification', artifactId: clarification.artifactId, version: clarification.version, notificationKey: clarification.notificationKey };
  const url = openUrl(event, openBaseUrl);
  return card2(event.title, HEADER_COLORS[event.kind], [
    { tag: 'markdown', content: `**项目**：${event.projectName}\n产品阶段有 ${clarification.questions.length} 个问题，可以直接在下面作答，也可以在偃师中回答。${clarification.options?.some(Boolean) ? '带选项的问题已默认勾选推荐项，每题只勾一项；都同意的话直接提交即可。' : ''}` },
    {
      tag: 'form',
      name: `clarification_${clarification.artifactId.slice(0, 8)}`,
      vertical_spacing: '8px',
      elements: [
        ...clarification.questions.flatMap((question, index) => questionElements(question, index, clarification.options?.[index])),
        { tag: 'button', name: 'submit_answers', action_type: 'form_submit', type: 'primary', text: { tag: 'plain_text', content: '提交回答' }, value },
      ],
    },
    ...(url ? [{ tag: 'button', type: 'default', text: { tag: 'plain_text', content: '在偃师中打开' }, behaviors: [{ type: 'open_url', default_url: url }] }] : []),
  ]);
}

/**
 * 入站操作之后的卡片：去掉按钮与表单，只留结果说明（谁、何时、做了什么）。
 * @param tone 绿色为已完成，灰色为已失效 / 已过期等不再可操作的状态
 */
export function resultCard(title: string, body: string, tone: 'done' | 'inactive'): Record<string, unknown> {
  return card2(title, tone === 'done' ? 'green' : 'grey', [{ tag: 'markdown', content: body }]);
}

export class FeishuChannel implements Channel {
  readonly id = 'feishu';
  private token?: { value: string; expiresAt: number };
  private readonly fetchImpl: typeof fetch;

  constructor(private readonly options: FeishuChannelOptions) {
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  async notify(event: ChannelEvent, target: ChannelTarget): Promise<string | undefined> {
    const token = await this.tenantToken();
    const card = event.clarification
      ? clarificationCard({ ...event, clarification: event.clarification }, this.options.openBaseUrl)
      : feishuCard(event, this.options.openBaseUrl);
    const body = await this.call(`/open-apis/im/v1/messages?receive_id_type=${encodeURIComponent(target.idType)}`, {
      receive_id: target.id,
      msg_type: 'interactive',
      content: JSON.stringify(card),
    }, token);
    if (body.code !== 0) {
      // 令牌失效时清掉缓存，下次重试会重新获取
      if (body.code === 99991663 || body.code === 99991668) this.token = undefined;
      throw new Error(`飞书发送消息失败（${body.code}）：${body.msg ?? '未知错误'}`);
    }
    return body.data?.message_id;
  }

  /**
   * 回复群里的一条消息（入站：告知无权限、尚未开放等）。
   * @throws 发送失败时抛错
   */
  async replyText(messageId: string, text: string): Promise<void> {
    const token = await this.tenantToken();
    const body = await this.call(`/open-apis/im/v1/messages/${encodeURIComponent(messageId)}/reply`, {
      msg_type: 'text', content: JSON.stringify({ text }),
    }, token);
    if (body.code !== 0) throw new Error(`飞书回复消息失败（${body.code}）：${body.msg ?? '未知错误'}`);
  }

  /** 自建应用的 tenant_access_token，缓存到过期前 5 分钟 */
  private async tenantToken(): Promise<string> {
    if (this.token && this.token.expiresAt - Date.now() > 5 * 60_000) return this.token.value;
    const body = await this.call('/open-apis/auth/v3/tenant_access_token/internal', { app_id: this.options.appId, app_secret: this.options.appSecret });
    if (body.code !== 0 || !body.tenant_access_token) throw new Error(`获取飞书 tenant_access_token 失败（${body.code}）：${body.msg ?? '未知错误'}`);
    this.token = { value: body.tenant_access_token, expiresAt: Date.now() + (body.expire ?? 7200) * 1000 };
    return this.token.value;
  }

  private async call(path: string, payload: unknown, token?: string): Promise<{ code: number; msg?: string; tenant_access_token?: string; expire?: number; data?: { message_id?: string } }> {
    const res = await this.fetchImpl(`${this.options.baseUrl.replace(/\/$/, '')}${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json; charset=utf-8', ...(token ? { authorization: `Bearer ${token}` } : {}) },
      body: JSON.stringify(payload),
    });
    const text = await res.text();
    try {
      return JSON.parse(text);
    } catch {
      throw new Error(`飞书接口 ${path} 返回了无法解析的响应（HTTP ${res.status}）`);
    }
  }
}
