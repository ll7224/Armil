/**
 * 飞书开放平台集成与客户端封装 (Feishu / Lark Integration)
 *
 * 核心功能：
 * 1. WebSocket 长连接接入（WSClient）：无需公网 IP / Webhook 即可监听飞书消息与卡片交互；
 * 2. 消息与交互卡片发送/更新：
 *    - reply：发送普通文本消息（支持话题内 Thread 回复）
 *    - replyCard / updateCard：发送并热更新飞书交互式卡片
 *    - replyMention：发送富文本带 @ 提及的消息
 * 3. 飞书云文档深度集成：
 *    - subscribeToDocumentComments：订阅文档划词评论事件
 *    - replyToDocumentComment / setDocumentCommentWorking：文档评论互动与「思考中」表情状态标记
 * 4. 附件与图片下载（downloadResource）：自动下载用户在飞书中发送的截图与文件并存储到本地工作目录。
 */
import * as Lark from '@larksuiteoapi/node-sdk';
import { mkdir } from 'node:fs/promises';
import { extname, join } from 'node:path';
import { parseMentions, type Mention } from './message-parser.js';
import type { CardJson } from './card.js';

export interface IncomingMessage {
  messageId: string;
  chatId: string;
  chatType: string;
  messageType: string;
  text: string;
  rootId: string;
  threadId: string;
  senderType: string;
  senderOpenId: string;
  senderUnionId: string;
  mentions: Mention[];
  rawContent: string;
}

export interface IncomingDocumentComment {
  eventId: string;
  fileToken: string;
  fileType: string;
  commentId: string;
  replyId: string;
  senderOpenId: string;
  senderUnionId: string;
  mentionedBot: boolean;
}

export interface BotOptions {
  appId: string;
  appSecret: string;
  onMessage: (msg: IncomingMessage, bot: Bot) => Promise<void>;
  onCardAction?: (
    action: CardAction,
  ) => Promise<CardActionResponse | undefined>;
  onDocumentComment?: (
    comment: IncomingDocumentComment,
    bot: Bot,
  ) => Promise<void>;
}

export interface BotIdentity {
  openId: string;
  name: string;
}

export const FEISHU_TEXT_LIMIT = 3_000;
export const FEISHU_MENTION_LIMIT = 1_200;
export const FEISHU_COMMENT_LIMIT = 1_000;

export function fitFeishuText(text: string, maxLength: number): string {
  const characters = Array.from(text);
  if (characters.length <= maxLength) return text;
  const suffix = '\n\n（内容过长，已截断。详细内容请写入文档或工作区文件。）';
  const suffixLength = Array.from(suffix).length;
  return `${characters.slice(0, Math.max(0, maxLength - suffixLength)).join('')}${suffix}`;
}

export interface CardAction {
  operatorOpenId: string;
  operatorUnionId: string;
  messageId: string;
  value: Record<string, unknown>;
  formValue: Record<string, unknown>;
}

export interface CardActionResponse {
  toast?: { type: 'success' | 'info' | 'warning' | 'error'; content: string };
  card?: { type: 'raw'; data: CardJson };
}

export function parseCardAction(data: any): CardAction {
  const value = data?.action?.value;
  const formValue = data?.action?.form_value;
  return {
    operatorOpenId: data?.operator?.open_id ?? data?.operator_id?.open_id ?? '',
    operatorUnionId: data?.operator?.union_id ?? data?.operator_id?.union_id ?? '',
    messageId: data?.context?.open_message_id ?? data?.open_message_id ?? '',
    value: isRecord(value) ? value : {},
    formValue: isRecord(formValue) ? formValue : {},
  };
}

export interface Bot {
  client: Lark.Client;
  getIdentity: () => Promise<BotIdentity>;
  sendMessage: (
    receiveId: string,
    text: string,
  ) => Promise<string | undefined>;
  sendCard: (
    receiveId: string,
    card: CardJson,
  ) => Promise<string | undefined>;
  reply: (
    messageId: string,
    text: string,
    replyInThread?: boolean,
  ) => Promise<string | undefined>;
  replyCard: (
    messageId: string,
    card: CardJson,
    replyInThread?: boolean,
  ) => Promise<string | undefined>;
  replyMention: (
    messageId: string,
    target: BotIdentity,
    text: string,
    replyInThread?: boolean,
  ) => Promise<string | undefined>;
  updateCard: (messageId: string, card: CardJson) => Promise<void>;
  subscribeToDocumentComments: () => Promise<void>;
  replyToDocumentComment: (
    comment: IncomingDocumentComment,
    text: string,
  ) => Promise<void>;
  setDocumentCommentWorking: (
    comment: IncomingDocumentComment,
    active: boolean,
  ) => Promise<void>;
  downloadResource: (
    messageId: string,
    fileKey: string,
    type: 'image' | 'file',
    saveDir: string,
    fileName?: string,
  ) => Promise<string>;
}

export function buildMentionPostContent(
  target: BotIdentity,
  text: string,
): Record<string, unknown> {
  const boundedText = fitFeishuText(text, FEISHU_MENTION_LIMIT);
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
          { tag: 'text', text: ` ${boundedText}` },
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

const CONTENT_TYPE_EXTENSIONS: Record<string, string> = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/gif': 'gif',
  'image/webp': 'webp',
  'image/bmp': 'bmp',
  'image/x-icon': 'ico',
};

function getHeader(headers: any, name: string): string {
  const value =
    typeof headers?.get === 'function'
      ? headers.get(name)
      : (headers?.[name] ?? headers?.[name.toLowerCase()]);
  return Array.isArray(value) ? (value[0] ?? '') : (value ?? '');
}

function resourceExtension(
  type: 'image' | 'file',
  fileName: string | undefined,
  contentType: string,
): string {
  const original = fileName ? extname(fileName).slice(1).toLowerCase() : '';
  if (/^[a-z0-9]{1,10}$/.test(original)) return original;

  const mime = contentType.split(';', 1)[0].trim().toLowerCase();
  return CONTENT_TYPE_EXTENSIONS[mime] ?? (type === 'image' ? 'img' : 'bin');
}

interface PostElement {
  tag?: string;
  text?: string;
  user_id?: string;
}

function renderPostElement(element: PostElement): string {
  if (element.tag === 'at') return element.user_id ?? '';
  if (element.tag === 'br') return '\n';
  if (['text', 'a', 'code', 'code_block', 'md'].includes(element.tag ?? '')) {
    return element.text ?? '';
  }
  return '';
}

export function extractMessageText(
  messageType: string,
  content: string,
): string {
  if (!content) return '';
  let parsed: any;
  try {
    parsed = JSON.parse(content);
  } catch {
    return content;
  }
  if (!parsed || typeof parsed !== 'object') {
    return String(parsed ?? '');
  }
  if (messageType === 'text') {
    return typeof parsed.text === 'string' ? parsed.text : '';
  }
  if (messageType === 'post') {
    const paragraphs: PostElement[][] = parsed.content ?? parsed.zh_cn?.content ?? parsed.en_us?.content ?? [];
    return paragraphs
      .map((paragraph) => paragraph.map(renderPostElement).join(''))
      .filter(Boolean)
      .join('\n')
      .trim();
  }
  return '';
}

export function startBot(opts: BotOptions): Bot {
  const {
    appId,
    appSecret,
    onMessage,
    onCardAction,
    onDocumentComment,
  } = opts;

  const client = new Lark.Client({ appId, appSecret });

  const bot: Bot = {
    client,

    getIdentity() {
      return fetchBotIdentity(client);
    },

    async sendMessage(receiveId, text) {
      const receiveIdType = receiveId.startsWith('oc_') ? 'chat_id' : 'open_id';
      const res = await client.im.v1.message.create({
        params: { receive_id_type: receiveIdType },
        data: {
          receive_id: receiveId,
          msg_type: 'text',
          content: JSON.stringify({
            text: fitFeishuText(text, FEISHU_TEXT_LIMIT),
          }),
        },
      });
      return res.data?.message_id;
    },

    async sendCard(receiveId, card) {
      const receiveIdType = receiveId.startsWith('oc_') ? 'chat_id' : 'open_id';
      const res = await client.im.v1.message.create({
        params: { receive_id_type: receiveIdType },
        data: {
          receive_id: receiveId,
          msg_type: 'interactive',
          content: JSON.stringify(card),
        },
      });
      return res.data?.message_id;
    },

    async reply(messageId, text, replyInThread = false) {
      try {
        const res = await client.im.v1.message.reply({
          path: { message_id: messageId },
          data: {
            msg_type: 'text',
            content: JSON.stringify({
              text: fitFeishuText(text, FEISHU_TEXT_LIMIT),
            }),
            ...(replyInThread ? { reply_in_thread: true } : {}),
          },
        });
        return res.data?.message_id;
      } catch (err: any) {
        if (replyInThread && isThreadUnsupportedError(err)) {
          const fallbackRes = await client.im.v1.message.reply({
            path: { message_id: messageId },
            data: {
              msg_type: 'text',
              content: JSON.stringify({
                text: fitFeishuText(text, FEISHU_TEXT_LIMIT),
              }),
            },
          });
          return fallbackRes.data?.message_id;
        }
        throw err;
      }
    },

    async replyCard(messageId, card, replyInThread = false) {
      try {
        const res = await client.im.v1.message.reply({
          path: { message_id: messageId },
          data: {
            msg_type: 'interactive',
            content: JSON.stringify(card),
            ...(replyInThread ? { reply_in_thread: true } : {}),
          },
        });
        return res.data?.message_id;
      } catch (err: any) {
        if (replyInThread && isThreadUnsupportedError(err)) {
          const fallbackRes = await client.im.v1.message.reply({
            path: { message_id: messageId },
            data: {
              msg_type: 'interactive',
              content: JSON.stringify(card),
            },
          });
          return fallbackRes.data?.message_id;
        }
        throw err;
      }
    },

    async replyMention(messageId, target, text, replyInThread = false) {
      try {
        const res = await client.im.v1.message.reply({
          path: { message_id: messageId },
          data: {
            msg_type: 'post',
            content: JSON.stringify(buildMentionPostContent(target, text)),
            ...(replyInThread ? { reply_in_thread: true } : {}),
          },
        });
        return res.data?.message_id;
      } catch (err: any) {
        if (replyInThread && isThreadUnsupportedError(err)) {
          const fallbackRes = await client.im.v1.message.reply({
            path: { message_id: messageId },
            data: {
              msg_type: 'post',
              content: JSON.stringify(buildMentionPostContent(target, text)),
            },
          });
          return fallbackRes.data?.message_id;
        }
        throw err;
      }
    },

    async updateCard(messageId, card) {
      await client.im.v1.message.patch({
        path: { message_id: messageId },
        data: { content: JSON.stringify(card) },
      });
    },

    async subscribeToDocumentComments() {
      const response = await client.drive.v1.user.subscription({
        data: { event_type: 'drive.notice.comment_add_v1' },
      });
      if (response.code && response.code !== 0) {
        throw new Error(response.msg || '订阅飞书文档评论事件失败');
      }
    },

    async replyToDocumentComment(comment, text) {
      const response = await client.drive.v1.fileCommentReply.create({
        path: {
          file_token: comment.fileToken,
          comment_id: comment.commentId,
        },
        params: {
          file_type: comment.fileType as
            | 'doc'
            | 'docx'
            | 'sheet'
            | 'file'
            | 'slides'
            | 'bitable',
          user_id_type: 'open_id',
        },
        data: {
          content: {
            elements: [{
              type: 'text_run',
              text_run: {
                text: fitFeishuText(text, FEISHU_COMMENT_LIMIT),
              },
            }],
          },
        },
      });
      if (response.code && response.code !== 0) {
        throw new Error(response.msg || '回复飞书文档评论失败');
      }
    },

    async setDocumentCommentWorking(comment, active) {
      const replyId = comment.replyId
        || await findRootCommentReplyId(client, comment);
      const response = await client.drive.v2.commentReaction.updateReaction({
        path: { file_token: comment.fileToken },
        params: { file_type: comment.fileType },
        data: {
          action: active ? 'add' : 'delete',
          reply_id: replyId,
          reaction_type: 'Typing',
        },
      });
      if (response.code && response.code !== 0) {
        throw new Error(response.msg || '更新飞书文档评论状态失败');
      }
    },

    async downloadResource(messageId, fileKey, type, saveDir, fileName) {
      const res = await client.im.v1.messageResource.get({
        path: { message_id: messageId, file_key: fileKey },
        params: { type },
      });
      const contentType = getHeader(res.headers, 'content-type');
      const extension = resourceExtension(type, fileName, contentType);
      const savePath = join(saveDir, `${fileKey}.${extension}`);
      await mkdir(saveDir, { recursive: true });
      await res.writeFile(savePath);
      return savePath;
    },
  };

  const dispatcher = new Lark.EventDispatcher({}).register({
    'card.action.trigger': async (data: any) => {
      if (!onCardAction) return undefined;
      return onCardAction(parseCardAction(data));
    },
    'im.message.receive_v1': async (data) => {
      const m = data.message;
      const msg: IncomingMessage = {
        messageId: m.message_id,
        chatId: m.chat_id,
        chatType: m.chat_type,
        messageType: m.message_type,
        text: extractMessageText(m.message_type, m.content),
        rootId: m.root_id ?? '',
        threadId: m.thread_id ?? '',
        senderType: data.sender.sender_type ?? '',
        senderOpenId: data.sender.sender_id?.open_id ?? '',
        senderUnionId: data.sender.sender_id?.union_id ?? '',
        mentions: parseMentions(m.mentions),
        rawContent: m.content,
      };
      await onMessage(msg, bot);
    },
    'drive.notice.comment_add_v1': async (data) => {
      if (!onDocumentComment) return;
      const meta = data.notice_meta;
      if (!meta?.file_token || !meta.file_type || !data.comment_id) return;
      await onDocumentComment(
        {
          eventId: data.event_id ?? '',
          fileToken: meta.file_token,
          fileType: meta.file_type,
          commentId: data.comment_id,
          replyId: data.reply_id ?? '',
          senderOpenId: meta.from_user_id?.open_id ?? '',
          senderUnionId: meta.from_user_id?.union_id ?? '',
          mentionedBot: data.is_mentioned ?? false,
        },
        bot,
      );
    },
  });

  let isRestarting = false;
  const scheduleRestart = (reason: string, delayMs = 5000) => {
    if (isRestarting) return;
    isRestarting = true;
    console.warn(`[ws] 长连接异常 (${appId}) [${reason}]，将在 ${delayMs}ms 后重新建立长连接…`);
    setTimeout(() => {
      isRestarting = false;
      try {
        console.log(`[ws] 正在重新启动长连接 (${appId})…`);
        wsClient.start({ eventDispatcher: dispatcher });
      } catch (e: any) {
        console.error(`[ws] 重启长连接失败 (${appId}):`, e?.message ?? e);
      }
    }, delayMs);
  };

  const wsClient = new Lark.WSClient({
    appId,
    appSecret,
    autoReconnect: true,
    onError: (error: Error) => {
      console.error(`[ws] 捕获长连接错误 (${appId}):`, error.message);
      scheduleRestart(error.message, 5000);
    },
    onReconnected: () => {
      console.log(`[ws] 长连接恢复就绪 (${appId})`);
    },
  });
  wsClient.start({ eventDispatcher: dispatcher });

  // 周期性长连接看门狗：如果 Lark WSClient 进入 terminalError（state === 'failed'），自动触发重连
  const watchdogInterval = setInterval(() => {
    try {
      const status = wsClient.getConnectionStatus();
      if (status.state === 'failed') {
        console.warn(`[ws] 看门狗检测到长连接状态为 failed (${appId})，触发自愈重启…`);
        scheduleRestart('watchdog_state_failed', 3000);
      }
    } catch {
      // 忽略状态检查异常
    }
  }, 15000);
  watchdogInterval.unref();

  return bot;
}

function isThreadUnsupportedError(err: any): boolean {
  if (!err) return false;
  const code = err.code ?? err.response?.data?.code ?? err.data?.code;
  if (code === 230071 || code === 230072 || code === '230071' || code === '230072') return true;
  const msg = err.msg ?? err.message ?? err.response?.data?.msg ?? '';
  return /not support reply in thread/i.test(msg) || /230071/i.test(msg) || /230072/i.test(msg);
}

async function findRootCommentReplyId(
  client: Lark.Client,
  comment: IncomingDocumentComment,
): Promise<string> {
  const response = await client.drive.v1.fileCommentReply.list({
    path: {
      file_token: comment.fileToken,
      comment_id: comment.commentId,
    },
    params: {
      file_type: comment.fileType as
        | 'doc'
        | 'docx'
        | 'sheet'
        | 'file'
        | 'slides'
        | 'bitable',
      page_size: 1,
      user_id_type: 'open_id',
    },
  });
  if (response.code && response.code !== 0) {
    throw new Error(response.msg || '读取飞书文档评论回复失败');
  }
  const replyId = response.data?.items?.[0]?.reply_id;
  if (!replyId) throw new Error('飞书文档评论缺少可添加表情的回复 ID');
  return replyId;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}
