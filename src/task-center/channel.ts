/**
 * 通信通道 (Channel)
 *
 * 任务中心对外通知的统一接口：Channel.notify(event, target)。首版只有出站通知，实现飞书；
 * 以后接入其他平台只需实现同一接口。通道不提供任何入站操作——发布任务、回答澄清与审批都只能在桌面端进行。
 * 本实现直接调用飞书开放平台 HTTP 接口（自建应用的 tenant_access_token），与旧飞书进程的 Bot 长连接互不相干。
 */
import type { NotificationKind } from './store.js';

/** 一条要推送的通知 */
export interface ChannelEvent {
  kind: NotificationKind;
  title: string;
  /** 正文（Markdown） */
  body: string;
  /** 桌面深链接 agent-os://task/<id>；与具体任务无关的通知（例如项目预算耗尽）没有 */
  link?: string;
  /** 关联的工作项；有它且通道配置了核心地址时，按钮指向核心的跳转页 */
  workItemId?: string;
  /** 项目名称，显示在消息里 */
  projectName: string;
}

/** 通知的接收方（不同通道含义不同；飞书为接收方类型与 id） */
export interface ChannelTarget {
  idType: string;
  id: string;
}

export interface Channel {
  /** 通道标识，例如 feishu */
  readonly id: string;
  /** @throws 发送失败时抛错，由通知器重试 */
  notify(event: ChannelEvent, target: ChannelTarget): Promise<void>;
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

/** 卡片标题颜色：需要决定为橙色、失败为红色、预算为紫色、发布完成为绿色 */
const HEADER_COLORS: Record<NotificationKind, string> = { decision: 'orange', failed: 'red', budget: 'purple', released: 'green' };

/**
 * 飞书交互式卡片：标题、正文、项目，以及「在指挥台打开」按钮与深链接原文（按钮打不开时可复制）。
 * 飞书不处理卡片按钮里的 agent-os:// 自定义协议链接（点击无反应），有核心地址时按钮改指向核心的跳转页，由浏览器唤起桌面端。
 * @param openBaseUrl 核心对浏览器的访问地址；缺省时按钮直接用深链接
 */
export function feishuCard(event: ChannelEvent, openBaseUrl?: string): Record<string, unknown> {
  const buttonUrl = openBaseUrl && event.workItemId
    ? `${openBaseUrl.replace(/\/+$/, '')}/open/task/${encodeURIComponent(event.workItemId)}`
    : event.link;
  return {
    config: { wide_screen_mode: true },
    header: { title: { tag: 'plain_text', content: event.title }, template: HEADER_COLORS[event.kind] },
    elements: [
      { tag: 'markdown', content: `${event.body}\n\n**项目**：${event.projectName}` },
      ...(event.link ? [
        { tag: 'action', actions: [{ tag: 'button', text: { tag: 'plain_text', content: '在指挥台打开' }, type: 'primary', multi_url: { url: buttonUrl, pc_url: buttonUrl, android_url: '', ios_url: '' } }] },
        { tag: 'note', elements: [{ tag: 'plain_text', content: event.link }] },
      ] : []),
    ],
  };
}

export class FeishuChannel implements Channel {
  readonly id = 'feishu';
  private token?: { value: string; expiresAt: number };
  private readonly fetchImpl: typeof fetch;

  constructor(private readonly options: FeishuChannelOptions) {
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  async notify(event: ChannelEvent, target: ChannelTarget): Promise<void> {
    const token = await this.tenantToken();
    const body = await this.call(`/open-apis/im/v1/messages?receive_id_type=${encodeURIComponent(target.idType)}`, {
      receive_id: target.id,
      msg_type: 'interactive',
      content: JSON.stringify(feishuCard(event, this.options.openBaseUrl)),
    }, token);
    if (body.code !== 0) {
      // 令牌失效时清掉缓存，下次重试会重新获取
      if (body.code === 99991663 || body.code === 99991668) this.token = undefined;
      throw new Error(`飞书发送消息失败（${body.code}）：${body.msg ?? '未知错误'}`);
    }
  }

  /** 自建应用的 tenant_access_token，缓存到过期前 5 分钟 */
  private async tenantToken(): Promise<string> {
    if (this.token && this.token.expiresAt - Date.now() > 5 * 60_000) return this.token.value;
    const body = await this.call('/open-apis/auth/v3/tenant_access_token/internal', { app_id: this.options.appId, app_secret: this.options.appSecret });
    if (body.code !== 0 || !body.tenant_access_token) throw new Error(`获取飞书 tenant_access_token 失败（${body.code}）：${body.msg ?? '未知错误'}`);
    this.token = { value: body.tenant_access_token, expiresAt: Date.now() + (body.expire ?? 7200) * 1000 };
    return this.token.value;
  }

  private async call(path: string, payload: unknown, token?: string): Promise<{ code: number; msg?: string; tenant_access_token?: string; expire?: number }> {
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
