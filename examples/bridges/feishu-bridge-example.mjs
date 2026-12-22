#!/usr/bin/env node
/**
 * 飞书机器人 ↔ Armil 轻量外部桥接示例。
 *
 * 工作方式：
 * 1. 你的飞书机器人（长连接或事件订阅）收到群消息 / 私聊派单后，POST 到本桥接 `/feishu-intake`（或直接调 Armil）；
 * 2. 桥接携带 `source.groupId = chat_id` + `idempotencyKey = message_id` 调用 `POST /api/v1/intake/queue`；
 *    Armil 根据你在桌面端配置的「群 ID → 本机项目」路由规则自动锚定项目并拉起独立 Worktree 会话；
 * 3. 当方案需要人工拍板（`session.needs_human`）或验收交付完成（`session.delivered`）时，
 *    Armil 向 `/armil-callback` 发带 HMAC 签名的 Webhook，桥接按原 `chat_id` / `threadId` 回发飞书消息。
 */
import { createHmac, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';

const CORE_URL = (process.env.ARMIL_CORE_URL || 'http://127.0.0.1:7420').replace(/\/+$/, '');
const ADMIN_TOKEN = process.env.ARMIL_ADMIN_TOKEN || '';
const WEBHOOK_SECRET = process.env.ARMIL_WEBHOOK_SECRET || '';
const FEISHU_REPLY_WEBHOOK = process.env.FEISHU_REPLY_WEBHOOK || '';
const INTAKE_TOKEN = process.env.FEISHU_INTAKE_TOKEN || '';
const PORT = Number(process.env.BRIDGE_PORT || 8788);
const ALLOW_INSECURE = process.env.BRIDGE_ALLOW_INSECURE === '1';
const MAX_BODY_BYTES = 1024 * 1024;
const FETCH_TIMEOUT_MS = 10_000;

function safeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || !a || !b) return false;
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  return bufA.length === bufB.length && timingSafeEqual(bufA, bufB);
}

function verifySignature(rawBody, headerSig) {
  if (!WEBHOOK_SECRET) return ALLOW_INSECURE;
  if (typeof headerSig !== 'string' || !headerSig.startsWith('sha256=')) return false;
  const expected = `sha256=${createHmac('sha256', WEBHOOK_SECRET).update(rawBody, 'utf8').digest('hex')}`;
  return safeEqual(headerSig, expected);
}

class PayloadTooLargeError extends Error {
  constructor() {
    super('payload too large');
  }
}

async function readBody(req) {
  const chunks = [];
  let total = 0;
  for await (const c of req) {
    const buf = Buffer.isBuffer(c) ? c : Buffer.from(c);
    total += buf.byteLength;
    if (total > MAX_BODY_BYTES) throw new PayloadTooLargeError();
    chunks.push(buf);
  }
  return Buffer.concat(chunks).toString('utf8');
}

async function sendFeishuNotice(text) {
  if (!FEISHU_REPLY_WEBHOOK) {
    console.log('[feishu-bridge] notice:', text);
    return;
  }
  await fetch(FEISHU_REPLY_WEBHOOK, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ msg_type: 'text', content: { text } }),
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });
}

createServer(async (req, res) => {
  try {
    const raw = await readBody(req);

    // 入口：接收来自飞书事件回调或自定义机器人转发的需求消息（默认强制校验 X-Bridge-Token）
    if (req.method === 'POST' && req.url === '/feishu-intake') {
      if (!INTAKE_TOKEN) {
        if (!ALLOW_INSECURE) {
          res.writeHead(401).end('FEISHU_INTAKE_TOKEN required');
          return;
        }
      } else if (!safeEqual(String(req.headers['x-bridge-token'] || ''), INTAKE_TOKEN)) {
        res.writeHead(401).end('invalid bridge token');
        return;
      }
      let body;
      try {
        body = JSON.parse(raw || '{}');
      } catch {
        res.writeHead(400).end('invalid json');
        return;
      }
      const chatId = String(body.chatId || '').trim();
      const messageId = String(body.messageId || '').trim();
      const text = String(body.text || '').trim();
      if (!text) {
        res.writeHead(400).end('missing text');
        return;
      }
      const firstLine = text.split('\n')[0].slice(0, 80);
      const resp = await fetch(`${CORE_URL}/api/v1/intake/queue`, {
        method: 'POST',
        headers: { authorization: `Bearer ${ADMIN_TOKEN}`, 'content-type': 'application/json' },
        body: JSON.stringify({
          ...(messageId ? { idempotencyKey: `feishu:${messageId}` } : {}),
          title: firstLine,
          goal: text,
          ...(body.projectMatch ? { projectMatch: String(body.projectMatch) } : {}),
          allowPendingRoute: true,
          source: {
            channel: 'feishu',
            ...(chatId ? { groupId: chatId } : {}),
            ...(messageId ? { externalId: messageId, threadId: messageId } : {}),
            ...(body.sender ? { requester: String(body.sender) } : {}),
          },
        }),
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      });
      res.writeHead(resp.status, { 'content-type': 'application/json' }).end(await resp.text());
      return;
    }

    // 出口：接收 Armil 签名出站 Webhook 并回推飞书
    if (req.method === 'POST' && req.url === '/armil-callback') {
      if (!verifySignature(raw, req.headers['x-armil-signature'])) {
        res.writeHead(401).end('invalid signature');
        return;
      }
      let evt;
      try {
        evt = JSON.parse(raw || '{}');
      } catch {
        res.writeHead(400).end('invalid json');
        return;
      }
      const title = evt.data?.title || '未命名任务';
      if (evt.event === 'session.needs_human') {
        const reasons = (evt.data.escalationReasons || []).join('；');
        await sendFeishuNotice(`[Armil 待你审批] ${title}\n原因：${reasons || '需要人工确认'}\n打开驾驶舱：${evt.data.deepLink || ''}`);
      } else if (evt.event === 'session.delivered') {
        const branch = evt.data.deliveryReport?.branchName ? `\n本地分支：${evt.data.deliveryReport.branchName}` : '';
        await sendFeishuNotice(`[Armil 已验收就绪] ${title}\n${evt.data.summary || ''}${branch}`);
      } else if (evt.event === 'session.failed') {
        await sendFeishuNotice(`[Armil 执行中断] ${title}\n错误：${evt.data.error || '未知错误'}`);
      }
      res.writeHead(200).end('ok');
      return;
    }

    res.writeHead(404).end('not found');
  } catch (error) {
    if (error instanceof PayloadTooLargeError) {
      res.writeHead(413).end('payload too large');
      return;
    }
    console.error('[feishu-bridge] request error:', error instanceof Error ? error.message : String(error));
    if (!res.headersSent) res.writeHead(500).end('internal error');
  }
}).listen(PORT, '127.0.0.1', () => {
  console.log(`[feishu-bridge] listening on http://127.0.0.1:${PORT}`);
});
