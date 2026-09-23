/**
 * 定时任务内部 HTTP REST API 服务 (Schedule Internal HTTP API)
 *
 * 核心功能：
 * 提供供 MCP 子进程（app-tools-server）和外部脚本调用的定时任务管理 HTTP 接口：
 * - GET /api/schedules：列出全部定时任务
 * - POST /api/schedules：创建新任务
 * - POST /api/schedules/manage：执行统一的 manage 操作（CRUD/立即运行/暂停/查看日志）
 * - 支持通过 token 校验接口调用鉴权。
 */
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { Scheduler } from './scheduler.js';
import type { ScheduleStore } from '../core/schedule-store.js';
import type { ScheduleRunStore } from '../core/schedule-run-store.js';
import type { AppRuntime } from './runtime.js';
import {
  CreateScheduledTaskSchema,
  ScheduleManageRequestSchema,
} from '../core/schedule.js';
import { executeScheduleManageRequest } from './schedule-manage-service.js';
import { buildMarkdownCard, isMarkdown } from '../im/card.js';

export interface ScheduleApiOptions {
  scheduler: Scheduler;
  scheduleStore: ScheduleStore;
  runStore: ScheduleRunStore;
  runtime?: AppRuntime;
  port: number;
  host?: string;
  token?: string;
}

/** 最大允许的请求体体积 (1MB) */
const MAX_PAYLOAD_BYTES = 1024 * 1024;

/**
 * 启动定时任务 HTTP API 服务
 */
export function startScheduleApi(options: ScheduleApiOptions): void {
  const { scheduler, scheduleStore, runStore, runtime, port, host = '127.0.0.1', token } = options;
  const server = createServer(async (req, res) => {
    try {
      if (!isAuthorized(req, token)) {
        return sendJson(res, 401, { error: '未授权：缺少或无效的 x-api-token' });
      }
      const url = new URL(req.url ?? '/', 'http://localhost');
      const method = req.method ?? 'GET';
      const segments = url.pathname.split('/').filter(Boolean);

      if (method === 'GET' && matches(segments, ['api', 'schedules'])) {
        return sendJson(res, 200, { schedules: scheduler.list() });
      }
      if (method === 'POST' && matches(segments, ['api', 'schedules'])) {
        const body = await readJson(req);
        const parsed = CreateScheduledTaskSchema.safeParse(body);
        if (!parsed.success) {
          return sendJson(res, 400, { error: '参数不合法', issues: parsed.error.issues });
        }
        const task = scheduler.create(parsed.data);
        return sendJson(res, 201, { schedule: task });
      }
      if (method === 'POST' && matches(segments, ['api', 'im', 'send'])) {
        if (!runtime) {
          return sendJson(res, 503, { error: 'Runtime 未注入，无法发送飞书消息' });
        }
        const body = (await readJson(req)) as {
          chatId?: string;
          text?: string;
          card?: Record<string, unknown>;
          botId?: string;
          title?: string;
          subtitle?: string;
          asCard?: boolean;
          template?: string;
        };
        const chatId = body?.chatId?.trim();
        const text = body?.text;
        const card = body?.card;
        if (!chatId || (!text && !card)) {
          return sendJson(res, 400, { error: '缺少 chatId 或 text/card' });
        }
        const botId = body?.botId ?? runtime.teamRegistry.leaderBotId;
        const botRuntime = runtime.botRuntimes.get(botId)
          ?? runtime.botRuntimes.get(runtime.teamRegistry.leaderBotId);
        if (!botRuntime) {
          return sendJson(res, 404, { error: `未找到可用 Bot 实例: ${botId}` });
        }
        let messageId: string | undefined;
        if (card) {
          messageId = await botRuntime.bot.sendCard(chatId, card as any);
        } else if (text) {
          const shouldSendAsCard = body.asCard ?? isMarkdown(text);
          if (shouldSendAsCard) {
            const markdownCard = buildMarkdownCard({
              title: body.title,
              subtitle: body.subtitle,
              markdown: text,
              template: body.template as any,
            });
            messageId = await botRuntime.bot.sendCard(chatId, markdownCard);
          } else {
            messageId = await botRuntime.bot.sendMessage(chatId, text);
          }
        }
        return sendJson(res, 200, { ok: true, messageId });
      }
      if (method === 'POST' && matches(segments, ['api', 'schedules', 'manage'])) {
        const body = (await readJson(req)) as {
          request?: unknown;
          chatId?: string;
          creatorOpenId?: string;
        };
        const parsed = ScheduleManageRequestSchema.safeParse(body?.request);
        if (!parsed.success) {
          return sendJson(res, 400, {
            error: '参数不合法',
            issues: parsed.error.issues,
          });
        }
        if (!body?.chatId || !body?.creatorOpenId) {
          return sendJson(res, 400, { error: '缺少 chatId 或 creatorOpenId' });
        }
        const outcome = await executeScheduleManageRequest(parsed.data, {
          scheduler,
          runStore,
          chatId: body.chatId,
          creatorOpenId: body.creatorOpenId,
        });
        return sendJson(res, 200, { ok: true, notice: outcome.notice });
      }
      if (method === 'PATCH' && segments[0] === 'api' && segments[1] === 'schedules' && segments[2]) {
        const id = segments[2];
        const body = (await readJson(req)) as { action?: unknown };
        const action = typeof body.action === 'string' ? body.action : '';
        const task = action === 'pause'
          ? scheduler.pause(id)
          : action === 'resume'
            ? scheduler.resume(id)
            : undefined;
        if (!task) return sendJson(res, 404, { error: '定时任务不存在或状态不支持' });
        return sendJson(res, 200, { schedule: task });
      }
      if (method === 'DELETE' && segments[0] === 'api' && segments[1] === 'schedules' && segments[2]) {
        const deleted = scheduler.delete(segments[2]);
        return sendJson(res, deleted ? 200 : 404, deleted ? { ok: true } : { error: '定时任务不存在' });
      }
      if (method === 'POST' && segments[0] === 'api' && segments[1] === 'schedules' && segments[2] && segments[3] === 'run') {
        const task = await scheduler.runNow(segments[2]);
        if (!task) return sendJson(res, 404, { error: '定时任务不存在' });
        return sendJson(res, 200, { schedule: task });
      }
      if (method === 'GET' && segments[0] === 'api' && segments[1] === 'schedules' && segments[2] && segments[3] === 'runs') {
        return sendJson(res, 200, { runs: runStore.list(segments[2]) });
      }
      return sendJson(res, 404, { error: '接口不存在' });
    } catch (error) {
      if ((error as Error).message === 'Payload too large') {
        return sendJson(res, 413, { error: '请求体过大 (超过 1MB 限制)' });
      }
      return sendJson(res, 500, { error: (error as Error).message });
    }
  });
  server.listen(port, host, () => {
    console.log(`[API] 定时任务管理接口已启动 http://${host}:${port}/api/schedules`);
  });
}

function matches(segments: string[], pattern: string[]): boolean {
  return segments.length === pattern.length
    && pattern.every((part, index) => segments[index] === part);
}

function isAuthorized(req: IncomingMessage, token?: string): boolean {
  if (!token) return false;
  return req.headers['x-api-token'] === token;
}

async function readJson(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let totalBytes = 0;
  for await (const chunk of req) {
    const buf = chunk as Buffer;
    totalBytes += buf.length;
    if (totalBytes > MAX_PAYLOAD_BYTES) {
      throw new Error('Payload too large');
    }
    chunks.push(buf);
  }
  const text = Buffer.concat(chunks).toString('utf8');
  return text ? JSON.parse(text) : {};
}

function sendJson(
  res: ServerResponse,
  status: number,
  data: unknown,
): void {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(data));
}
