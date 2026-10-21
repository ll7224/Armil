import { readFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type RequestListener, type Server, type ServerResponse } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import { buildOpenApiDocument, NewWorkItemSchema } from './api-contract.js';
import { bearerToken, type AdminTokenStore } from './auth.js';
import type { BudgetLedger } from './budget.js';
import { MODEL_PROVIDERS, type ModelProvider } from './config.js';
import type { ProjectConfig, TaskCenterConfig } from './config.js';
import type { TaskEvent, TaskStore } from './store.js';

const MAX_BODY_BYTES = 64 * 1024;
const API_VERSION = '1.0.0';

export interface TaskCenterApiDeps {
  store: TaskStore;
  tokens: AdminTokenStore;
  projects: ProjectConfig[];
  /** 模型费用账本，用于用量查询与解除封禁 */
  ledger: BudgetLedger;
  heartbeatMs?: number;
}

class HttpError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

function send(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(payload) });
  res.end(payload);
}

async function readJson(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY_BYTES) throw new HttpError(413, '请求体过大');
    chunks.push(chunk as Buffer);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new HttpError(400, '请求体不是合法 JSON');
  }
}

function parseSeq(raw: string | null | undefined): number | undefined {
  if (raw == null || raw === '') return undefined;
  if (!/^\d+$/.test(raw)) throw new HttpError(400, `事件序号无效: ${raw}`);
  return Number(raw);
}

function writeEvent(res: ServerResponse, event: TaskEvent): void {
  res.write(`id: ${event.seq}\nevent: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
}

function streamEvents(req: IncomingMessage, res: ServerResponse, url: URL, deps: TaskCenterApiDeps): void {
  const { store } = deps;
  const header = req.headers['last-event-id'];
  const requested = parseSeq(Array.isArray(header) ? header[0] : header) ?? parseSeq(url.searchParams.get('lastEventId'));

  res.writeHead(200, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-store',
    connection: 'keep-alive',
    'x-accel-buffering': 'no',
  });
  res.write('retry: 2000\n\n');

  const latestSeq = store.latestEventSeq();
  if (requested !== undefined) {
    const oldest = store.oldestEventSeq();
    const reason = requested > latestSeq ? 'ahead' : requested < latestSeq && (oldest === undefined || requested < oldest - 1) ? 'gap' : undefined;
    if (reason) {
      res.end(`event: reset\ndata: ${JSON.stringify({ reason, latestSeq })}\n\n`);
      return;
    }
  }

  let cursor = requested ?? latestSeq;
  let flushing = false;
  const flush = () => {
    if (flushing || res.writableEnded) return;
    flushing = true;
    try {
      for (let batch = store.listEventsAfter(cursor); batch.length > 0; batch = store.listEventsAfter(cursor)) {
        for (const event of batch) writeEvent(res, event);
        cursor = batch.at(-1)!.seq;
      }
    } finally {
      flushing = false;
    }
  };

  const unsubscribe = store.onEvents(flush);
  const heartbeat = setInterval(() => res.write(': ping\n\n'), deps.heartbeatMs ?? 15_000);
  req.on('close', () => {
    unsubscribe();
    clearInterval(heartbeat);
  });
  flush();
}

export function createTaskCenterHandler(deps: TaskCenterApiDeps): RequestListener {
  const { store, tokens, projects, ledger } = deps;
  const projectIds = new Set(projects.map(project => project.id));
  const openApi = buildOpenApiDocument(API_VERSION);

  const workItemView = (id: string) => {
    const workItem = store.getWorkItem(id);
    if (!workItem) throw new HttpError(404, `工作项不存在: ${id}`);
    return { ...workItem, stages: store.listStageTasks(id) };
  };

  async function route(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', 'http://localhost');
    const path = url.pathname.replace(/\/+$/, '');
    const method = req.method ?? 'GET';

    if (path === '/api/v1/health' && method === 'GET') return send(res, 200, { ok: true });
    if (path === '/api/v1/openapi.json' && method === 'GET') return send(res, 200, openApi);

    if (!tokens.verify(bearerToken(req.headers.authorization))) throw new HttpError(401, '缺少或无效的管理员令牌');

    if (path === '/api/v1/auth/rotate' && method === 'POST') return send(res, 200, { token: tokens.issue() });
    if (path === '/api/v1/projects' && method === 'GET') {
      return send(res, 200, { projects: projects.map(({ id, name }) => ({ id, name })) });
    }
    if (path === '/api/v1/snapshot' && method === 'GET') return send(res, 200, store.snapshot());

    const usage = /^\/api\/v1\/projects\/([^/]+)\/usage$/.exec(path);
    if (usage && method === 'GET') {
      const projectId = decodeURIComponent(usage[1]);
      if (!projectIds.has(projectId)) throw new HttpError(404, `项目未配置: ${projectId}`);
      return send(res, 200, ledger.summary(projectId));
    }
    const block = /^\/api\/v1\/projects\/([^/]+)\/model-blocks\/([^/]+)$/.exec(path);
    if (block && method === 'DELETE') {
      const [projectId, provider] = [decodeURIComponent(block[1]), decodeURIComponent(block[2])];
      if (!(MODEL_PROVIDERS as readonly string[]).includes(provider)) throw new HttpError(400, `未知厂商: ${provider}`);
      if (!ledger.unblock(projectId, provider as ModelProvider)) throw new HttpError(404, `项目 ${projectId} 的 ${provider} 没有封禁`);
      res.writeHead(204).end();
      return;
    }
    if (path === '/api/v1/events' && method === 'GET') return streamEvents(req, res, url, deps);
    if (path === '/api/v1/work-items') {
      if (method === 'GET') {
        return send(res, 200, { workItems: store.listWorkItems(url.searchParams.get('projectId') ?? undefined) });
      }
      if (method === 'POST') {
        const parsed = NewWorkItemSchema.safeParse(await readJson(req));
        if (!parsed.success) {
          throw new HttpError(400, parsed.error.issues.map(issue => `${issue.path.join('.')}: ${issue.message}`).join('；'));
        }
        if (!projectIds.has(parsed.data.projectId)) throw new HttpError(400, `项目未配置: ${parsed.data.projectId}`);
        return send(res, 201, workItemView(store.createWorkItem(parsed.data).id));
      }
      throw new HttpError(405, '不支持的请求方法');
    }
    const match = /^\/api\/v1\/work-items\/([^/]+)$/.exec(path);
    if (match) {
      if (method !== 'GET') throw new HttpError(405, '不支持的请求方法');
      return send(res, 200, workItemView(decodeURIComponent(match[1])));
    }
    throw new HttpError(404, '接口不存在');
  }

  return (req, res) => {
    route(req, res).catch(error => {
      if (res.headersSent) return void res.destroy();
      if (error instanceof HttpError) return send(res, error.status, { error: error.message });
      console.error('[task-center] 请求处理失败', error);
      send(res, 500, { error: '内部错误' });
    });
  };
}

export function createTaskCenterServer(deps: TaskCenterApiDeps, tls?: TaskCenterConfig['listen']['tls']): Server {
  const handler = createTaskCenterHandler(deps);
  return tls
    ? createHttpsServer({ cert: readFileSync(tls.certPath), key: readFileSync(tls.keyPath) }, handler)
    : createServer(handler);
}
