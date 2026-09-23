#!/usr/bin/env node
/**
 * 飞书消息通用推送脚本 (Lark Message Notify Helper)
 *
 * 用法:
 *   node scripts/notify-lark.mjs --text "要推送的内容"
 *   node scripts/notify-lark.mjs --file docs/daily-network-report.md
 *   node scripts/notify-lark.mjs --file docs/daily-network-report.md --title "自定义标题"
 *   node scripts/notify-lark.mjs --chat-id oc_xxx --text "内容" --card
 */
import { readFileSync, existsSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';

dotenv.config({
  path: resolve(dirname(fileURLToPath(import.meta.url)), '../.env'),
});

const args = process.argv.slice(2);
const textIndex = args.indexOf('--text');
const fileIndex = args.indexOf('--file');
const chatIndex = args.indexOf('--chat-id');
const titleIndex = args.indexOf('--title');
const subtitleIndex = args.indexOf('--subtitle');
const templateIndex = args.indexOf('--template');
const forceCard = args.includes('--card');
const forceText = args.includes('--raw-text');

const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');

let chatId = chatIndex >= 0 ? args[chatIndex + 1] : process.env.AGENT_OS_CHAT_ID;
if (!chatId) {
  const schedulesFile = resolve(projectRoot, 'data/schedules.json');
  if (existsSync(schedulesFile)) {
    try {
      const schedules = JSON.parse(readFileSync(schedulesFile, 'utf8'));
      if (Array.isArray(schedules) && schedules.length > 0 && schedules[0].chatId) {
        chatId = schedules[0].chatId;
      }
    } catch {}
  }
}

const title = titleIndex >= 0 ? args[titleIndex + 1] : undefined;
const subtitle = subtitleIndex >= 0 ? args[subtitleIndex + 1] : undefined;
const template = templateIndex >= 0 ? args[templateIndex + 1] : undefined;
const asCard = forceCard ? true : (forceText ? false : undefined);
let content = textIndex >= 0 ? args[textIndex + 1] : '';

if (fileIndex >= 0) {
  const filePath = args[fileIndex + 1];
  if (filePath && existsSync(filePath)) {
    content = readFileSync(filePath, 'utf-8');
  } else {
    console.error(`[notify-lark] 文件未找到: ${filePath}`);
    process.exit(1);
  }
}

if (!content && args.length > 0 && textIndex < 0 && fileIndex < 0) {
  content = args.join(' ').trim();
}

if (!chatId) {
  console.error('[notify-lark] 缺少 chatId，且环境变量 AGENT_OS_CHAT_ID 为空');
  process.exit(1);
}

if (!content) {
  console.error('[notify-lark] 缺少推送内容 (--text 或 --file)');
  process.exit(1);
}

const port = Number(process.env.SCHEDULE_API_PORT ?? 3101);
const tokenFile = resolve(projectRoot, 'data/schedule-api-token.txt');
const token = process.env.SCHEDULE_API_TOKEN || (existsSync(tokenFile) ? readFileSync(tokenFile, 'utf8').trim() : '');

try {
  const response = await fetch(`http://127.0.0.1:${port}/api/im/send`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(token ? { 'x-api-token': token } : {}),
    },
    body: JSON.stringify({
      chatId,
      text: content,
      ...(title ? { title } : {}),
      ...(subtitle ? { subtitle } : {}),
      ...(template ? { template } : {}),
      ...(asCard !== undefined ? { asCard } : {}),
    }),
  });

  const resJson = await response.json().catch(() => ({}));
  if (!response.ok) {
    console.error(`[notify-lark] 推送失败 (${response.status}):`, resJson.error ?? '未知错误');
    process.exit(1);
  }

  console.log(`[notify-lark] 已成功推送到飞书群 ${chatId} (messageId: ${resJson.messageId ?? 'unknown'})`);
} catch (error) {
  console.error('[notify-lark] 无法连接推送服务:', error.message);
  process.exit(1);
}
