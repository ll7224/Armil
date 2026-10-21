import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { z } from 'zod';
import type { ProjectConfig } from './config.js';
import type { TaskStore } from './store.js';
import { STAGE_TEMPLATE_IDS } from './templates.js';

const MAX_BODY_BYTES = 64 * 1024;

const NewWorkItemSchema = z.object({
  projectId: z.string().min(1),
  template: z.enum(STAGE_TEMPLATE_IDS).default('standalone-test'),
  title: z.string().trim().min(1).max(200),
  goal: z.string().trim().min(1).max(10_000),
  background: z.string().trim().max(20_000).optional(),
});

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

export function createTaskCenterServer(store: TaskStore, projects: ProjectConfig[]): Server {
  const projectIds = new Set(projects.map(project => project.id));

  const workItemView = (id: string) => {
    const workItem = store.getWorkItem(id);
    if (!workItem) throw new HttpError(404, `工作项不存在: ${id}`);
    return { ...workItem, stages: store.listStageTasks(id) };
  };

  async function route(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', 'http://localhost');
    const path = url.pathname.replace(/\/+$/, '');

    if (path === '/api/v1/health' && req.method === 'GET') {
      return send(res, 200, { ok: true });
    }
    if (path === '/api/v1/projects' && req.method === 'GET') {
      return send(res, 200, { projects: projects.map(({ id, name }) => ({ id, name })) });
    }
    if (path === '/api/v1/work-items') {
      if (req.method === 'GET') {
        const projectId = url.searchParams.get('projectId') ?? undefined;
        return send(res, 200, { workItems: store.listWorkItems(projectId) });
      }
      if (req.method === 'POST') {
        const parsed = NewWorkItemSchema.safeParse(await readJson(req));
        if (!parsed.success) {
          throw new HttpError(400, parsed.error.issues.map(issue => `${issue.path.join('.')}: ${issue.message}`).join('；'));
        }
        if (!projectIds.has(parsed.data.projectId)) throw new HttpError(400, `项目未配置: ${parsed.data.projectId}`);
        const workItem = store.createWorkItem(parsed.data);
        return send(res, 201, workItemView(workItem.id));
      }
      throw new HttpError(405, '不支持的请求方法');
    }
    const match = /^\/api\/v1\/work-items\/([^/]+)$/.exec(path);
    if (match) {
      if (req.method !== 'GET') throw new HttpError(405, '不支持的请求方法');
      return send(res, 200, workItemView(decodeURIComponent(match[1])));
    }
    throw new HttpError(404, '接口不存在');
  }

  return createServer((req, res) => {
    route(req, res).catch(error => {
      if (error instanceof HttpError) return send(res, error.status, { error: error.message });
      console.error('[task-center] 请求处理失败', error);
      send(res, 500, { error: '内部错误' });
    });
  });
}
