/**
 * 飞书平台接入模块 (Lark / Feishu Integration)
 *
 * 功能定位：
 * 1. 建立 WebSocket 长连接（无需外网 IP 或公网 webhook 反向代理，开发调试极方便）；
 * 2. 监听并格式化飞书群聊/单聊消息事件（im.message.receive_v1）；
 * 3. 封装消息回复（文本、卡片、话题内回复 thread）、卡片内容更新（patch）、多媒体资源下载等 REST API。
 */

import * as Lark from "@larksuiteoapi/node-sdk";
import { mkdir } from "node:fs/promises";
import { extname, join } from "node:path";
import { parseMentions, type Mention } from "./message-parser.js";
import type { CardJson } from "./card.js";

/**
 * 接收到的统一格式化后的飞书消息
 */
export interface IncomingMessage {
  /** 飞书消息唯一 ID */
  messageId: string;
  /** 所属群聊/单聊的会话 ID */
  chatId: string;
  /** 会话类型：'p2p' 单聊 | 'group' 群聊 */
  chatType: string;
  /** 消息类型：'text' | 'image' | 'file' | 'post' | ... */
  messageType: string;
  /** 提取出的纯文本正文（文本消息为内容，富文本为拼合文本，其他类型为空串） */
  text: string;
  /** 话题根消息 ID（用于话题 Thread 回复） */
  rootId: string;
  /** 话题上下文 ID */
  threadId: string;

  senderType: string;
  /** 发送者的飞书 open_id */
  senderOpenId: string;
  /** 消息中包含的 @提及 列表 */
  mentions: Mention[];
  /** 飞书消息的原始 content 字符串（JSON 格式） */
  rawContent: string;
}

export interface BotIdentity {
  openId: string;
  name: string;
}


/**
 * 启动飞书机器人所需的配置参数
 */
export interface BotOptions {
  /** 飞书应用 App ID */
  appId: string;
  /** 飞书应用 App Secret */
  appSecret: string;
  /** 接收到消息时的异步回调函数 */
  onMessage: (msg: IncomingMessage, bot: Bot) => Promise<void>;

  onCardAction?: (
    action: CardAction,
  ) => Promise<CardActionResponse | undefined>;
}

export interface CardAction {
    operatorOpenId: string;
    messageId: string;
    value: Record<string, unknown>;
}
  
export interface CardActionResponse {
    toast?: { type: "success" | "info" | "warning" | "error"; content: string };
    card?: { type: "raw"; data: CardJson };
}

export function parseCardAction(data: any): CardAction {
    const value = data?.action?.value;
    return {
      operatorOpenId: data?.operator?.open_id ?? data?.operator_id?.open_id ?? "",
      messageId: data?.context?.open_message_id ?? data?.open_message_id ?? "",
      value: isRecord(value) ? value : {},
    };
  }

/**
 * 飞书机器人操作实例接口
 */
export interface Bot {
  /** 飞书官方 SDK Client 实例 */
  client: Lark.Client;

  getIdentity: () => Promise<BotIdentity>;

  replyMention: (
    messageId: string,
    target: BotIdentity,
    text: string,
    replyInThread?: boolean,
  ) => Promise<string | undefined>;
  /**
   * 回复普通文本消息
   * @param messageId 目标消息 ID
   * @param text 回复内容
   * @param replyInThread 是否在话题（Thread）内回复
   */
  reply: (
    messageId: string,
    text: string,
    replyInThread?: boolean,
  ) => Promise<string | undefined>;
  /**
   * 下载消息中携带的富媒体资源（图片、文件）到本地
   * @param messageId 消息 ID
   * @param fileKey 资源 key
   * @param type 资源类型 ('image' | 'file')
   * @param saveDir 保存目录路径
   * @param fileName 可选的原始文件名
   * @returns 最终保存到本地的完整文件路径
   */
  downloadResource: (
    messageId: string,
    fileKey: string,
    type: "image" | "file",
    saveDir: string,
    fileName?: string,
  ) => Promise<string>;
  /**
   * 回复交互式卡片消息
   * @param messageId 目标消息 ID
   * @param card 卡片 JSON 对象
   * @param replyInThread 是否在话题内回复
   * @returns 发送成功后的新卡片消息 ID（用于后续更新）
   */
  replyCard: (
    messageId: string,
    card: CardJson,
    replyInThread?: boolean,
  ) => Promise<string | undefined>;
  /**
   * 刷新/更新已发送的卡片消息内容
   * @param messageId 需要更新的卡片消息 ID
   * @param card 全新的卡片 JSON 数据
   */
  updateCard: (messageId: string, card: CardJson) => Promise<void>;
}


export function buildMentionPostContent(
  target: BotIdentity,
  text: string,
): Record<string, unknown> {
  return {
    zh_cn: {
      title: '',
      content: [
        [
          {
            tag: 'at',
            user_id: target.openId,
            ...(target.name ? { user_name: target.name } : {}),
          },
          { tag: 'text', text: ` ${text}` },
        ],
      ],
    },
  };
}

async function fetchBotIdentity(client: Lark.Client): Promise<BotIdentity> {
  const response = await client.request({
    url: '/open-apis/bot/v3/info',
    method: 'GET',
  });
  const bot = (response as { bot?: { open_id?: string; app_name?: string } }).bot;
  if (!bot?.open_id) throw new Error('飞书没有返回 bot open_id');
  return { openId: bot.open_id, name: bot.app_name?.trim() || 'Bot' };
}

/** 常见图片 MIME 类型与后缀名的映射字典 */
const CONTENT_TYPE_EXTENSIONS: Record<string, string> = {
  "image/jpeg": "jpg",
  "image/png": "png",
  "image/gif": "gif",
  "image/webp": "webp",
  "image/bmp": "bmp",
  "image/x-icon": "ico",
};

interface PostElement {
    tag?: string;
    text?: string;
    user_id?: string;
}

/**
 * 辅助方法：从响应头中安全读取 Header 字段
 */
function getHeader(headers: any, name: string): string {
  const value =
    typeof headers?.get === "function"
      ? headers.get(name)
      : (headers?.[name] ?? headers?.[name.toLowerCase()]);
  return Array.isArray(value) ? (value[0] ?? "") : (value ?? "");
}

/**
 * 确定下载资源的后缀名
 * 优先级：文件名中的合法后缀 > Content-Type 推断 > 兜底默认后缀
 */
function resourceExtension(
  type: "image" | "file",
  fileName: string | undefined,
  contentType: string,
): string {
  // 如果提供了原始文件名，优先提取其后缀
  const original = fileName ? extname(fileName).slice(1).toLowerCase() : "";
  if (/^[a-z0-9]{1,10}$/.test(original)) return original;

  // 否则根据响应头的 Content-Type 判断
  const mime = contentType.split(";", 1)[0].trim().toLowerCase();
  return CONTENT_TYPE_EXTENSIONS[mime] ?? (type === "image" ? "img" : "bin");
}

function renderPostElement(element: PostElement): string {
    if (element.tag === "at") return element.user_id ?? "";
    if (element.tag === "br") return "\n";
    if (["text", "a", "code", "code_block", "md"].includes(element.tag ?? "")) {
      return element.text ?? "";
    }
    return "";
}

export function extractMessageText(
    messageType: string,
    content: string,
  ): string {
    const parsed = JSON.parse(content);
  
    if (messageType === "text") {
      return parsed.text ?? "";
    }
  
    if (messageType === "post") {
      const paragraphs: PostElement[][] = parsed.content ?? [];
      return paragraphs
        .map((paragraph) => paragraph.map(renderPostElement).join(""))
        .filter(Boolean)
        .join("\n")
        .trim();
    }
  
    return "";
}
/**
 * 启动飞书机器人：初始化 REST Client 与 WebSocket 长连接
 *
 * @param opts 机器人启动配置（appId, appSecret, onMessage 回调）
 * @returns 返回 Bot 实例供调用 API
 */
export function startBot(opts: BotOptions): Bot {
  const { appId, appSecret, onMessage, onCardAction } = opts;

  // 1. 初始化飞书官方 API 客户端（用于调用发送消息、下载文件等 REST 接口）
  const client = new Lark.Client({ appId, appSecret });

  // 2. 封装常用的业务操作方法
  const bot: Bot = {
    client,
    getIdentity() {
      return fetchBotIdentity(client);
    },

    async replyMention(messageId, target, text, replyInThread = false) {
      const res = await client.im.v1.message.reply({
        path: { message_id: messageId },
        data: {
          msg_type: 'post',
          content: JSON.stringify(buildMentionPostContent(target, text)),
          ...(replyInThread ? { reply_in_thread: true } : {}),
        },
      });
      return res.data?.message_id;
    },

    // 回复文本消息
    async reply(messageId, text, replyInThread = false) {
      const res = await client.im.v1.message.reply({
        path: { message_id: messageId },
        data: {
          msg_type: "text",
          content: JSON.stringify({ text }),
          ...(replyInThread ? { reply_in_thread: true } : {}),
        },
      });
      return res.data?.message_id;
    },

    // 下载文件/图片资源到指定目录
    async downloadResource(messageId, fileKey, type, saveDir, fileName) {
      const res = await client.im.v1.messageResource.get({
        path: { message_id: messageId, file_key: fileKey },
        params: { type },
      });
      const contentType = getHeader(res.headers, "content-type");
      const extension = resourceExtension(type, fileName, contentType);
      const savePath = join(saveDir, `${fileKey}.${extension}`);

      // 确保保存目录存在
      await mkdir(saveDir, { recursive: true });
      // 写入文件
      await res.writeFile(savePath);
      return savePath;
    },

    // 发送卡片消息
    async replyCard(messageId, card, replyInThread = false) {
      const res = await client.im.v1.message.reply({
        path: { message_id: messageId },
        data: {
          msg_type: "interactive",
          content: JSON.stringify(card),
          ...(replyInThread ? { reply_in_thread: true } : {}),
        },
      });
      return res?.data?.message_id;
    },

    // 局部刷新已发送的卡片
    async updateCard(messageId, card) {
      await client.im.v1.message.patch({
        path: { message_id: messageId },
        data: { content: JSON.stringify(card) },
      });
    },
  };

  // 3. 注册事件分发器，监听飞书推送的实时消息事件
  const dispatcher = new Lark.EventDispatcher({}).register({
    "card.action.trigger": async(data: any) => {
       if(!onCardAction) return undefined;
       return onCardAction(parseCardAction(data))
    },
    "im.message.receive_v1": async (data) => {
      const m = data.message;
      // 组装结构化的消息体
      const msg: IncomingMessage = {
        messageId: m.message_id,
        chatId: m.chat_id,
        chatType: m.chat_type,
        messageType: m.message_type,
        text: extractMessageText(m.message_type, m.content),
        rootId: m.root_id ?? "",
        threadId: m.thread_id ?? "",
        senderType: data.sender.sender_type ?? '',
        senderOpenId: data.sender.sender_id?.open_id ?? "",
        mentions: parseMentions(m.mentions),
        rawContent: m.content,
      };
      // 触发业务层 onMessage 钩子
      await onMessage(msg, bot);
    },
  });

  // 4. 建立 WebSocket 长连接，启动长轮询监听
  const wsClient = new Lark.WSClient({ appId, appSecret });
  wsClient.start({ eventDispatcher: dispatcher });

  return bot;
}


function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null;
}