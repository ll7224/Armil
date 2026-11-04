/**
 * 依赖代理 (Egress Proxy)
 *
 * Worker 容器只接入内部网络，唯一的出站路径是经网关访问本代理：
 * - HTTP 正向代理（含 HTTPS 的 CONNECT 隧道），以本次尝试的临时令牌鉴权（Proxy-Authorization 的密码部分）；
 * - 目标主机在项目白名单内、或该工作项已获准访问时放行；否则拒绝、记录，并产生网络越界请求、暂停阶段；
 * - 另提供 POST /agent-os/escalations，供 Agent 用 agent-os-escalate 主动申请越界操作。
 *
 * 只放行 80 / 443 端口；HTTPS 只做隧道转发，不解密内容。
 */
import { createServer, request as httpRequest, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { connect, type Socket } from 'node:net';
import type { ProjectConfig } from './config.js';
import type { ModelAccessContext, ModelAccessRegistry } from './model-proxy.js';
import type { TaskStore } from './store.js';

/** 默认允许经代理访问的端口 */
const DEFAULT_ALLOWED_PORTS = [80, 443];
/** Agent 申请越界后，回复发出到暂停阶段之间的缓冲：让 CLI 输出确认信息、日志里能看到申请已提交 */
const ESCALATION_PAUSE_DELAY_MS = 1_000;
/** Agent 申请越界时请求体的上限（字节） */
const MAX_ESCALATION_BODY = 16 * 1024;

export interface EgressProxyDeps {
  store: TaskStore;
  access: ModelAccessRegistry;
  projects: readonly ProjectConfig[];
  /** 产生新的越界请求时回调，由调度器暂停对应阶段 */
  onPause?: (context: ModelAccessContext, reason: string) => void;
  /** 允许访问的端口，默认 80 / 443；测试中可放开本地测试服务器的端口 */
  allowedPorts?: readonly number[];
}

/**
 * 主机是否命中白名单：精确匹配，或 *.example.com 匹配其子域名（不含 example.com 本身）。
 * 比较前统一转为小写。
 */
export function hostAllowed(host: string, patterns: readonly string[]): boolean {
  const target = host.toLowerCase();
  return patterns.some(pattern => {
    const rule = pattern.toLowerCase();
    return rule.startsWith('*.') ? target.endsWith(rule.slice(1)) : target === rule;
  });
}

/** 解析 CONNECT 的 host:port（支持 [IPv6]:port） */
function parseAuthority(authority: string): { host: string; port: number } | undefined {
  const match = /^\[?([^\]]+?)\]?:(\d+)$/.exec(authority);
  return match ? { host: match[1].toLowerCase(), port: Number(match[2]) } : undefined;
}

/** 从 Proxy-Authorization（Basic）中取出令牌：密码优先，没有密码时取用户名 */
function proxyToken(header: string | undefined): string | undefined {
  const match = /^Basic\s+(\S+)$/i.exec(header ?? '');
  if (!match) return undefined;
  const decoded = Buffer.from(match[1], 'base64').toString('utf8');
  const colon = decoded.indexOf(':');
  return colon >= 0 ? decoded.slice(colon + 1) || decoded.slice(0, colon) : decoded;
}

export function createEgressProxyServer(deps: EgressProxyDeps): Server {
  const projects = new Map(deps.projects.map(project => [project.id, project]));
  const allowedPorts = new Set(deps.allowedPorts ?? DEFAULT_ALLOWED_PORTS);

  /**
   * 判断是否放行；拒绝时记录并（首次）开越界请求、暂停阶段。
   * @returns 拒绝原因；放行时返回 undefined
   */
  function check(context: ModelAccessContext, host: string, port: number): string | undefined {
    const project = projects.get(context.projectId ?? '');
    if (!project) return `项目未配置: ${context.projectId}`;
    const allowed = allowedPorts.has(port)
      && (hostAllowed(host, project.egress?.allow ?? []) || (context.workItemId !== undefined && deps.store.hasNetworkGrant(context.workItemId, host)));
    if (allowed) return undefined;

    const reason = allowedPorts.has(port)
      ? `${host} 不在项目 ${project.id} 的网络白名单中`
      : `端口 ${port} 不允许访问（只允许 ${[...allowedPorts].join(' / ')}）`;
    const stage = context.stageId ? deps.store.getStageTask(context.stageId) : undefined;
    if (stage && context.workItemId) {
      deps.store.recordNetworkDenial(stage.id, stage.attempts, host, port);
      const { created } = deps.store.openEscalation({
        projectId: project.id, workItemId: context.workItemId, stageId: stage.id, attempt: stage.attempts,
        kind: 'network', subject: host, detail: reason,
      });
      if (created) deps.onPause?.(context, `等待批准越界请求：访问 ${host}`);
    }
    return reason;
  }

  /** 普通 HTTP 请求：代理形式的绝对 URL 转发，或 Agent 申请越界的接口 */
  async function handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const reply = (status: number, message: string) => {
      res.writeHead(status, { 'content-type': 'text/plain; charset=utf-8' });
      res.end(`${message}\n`);
    };

    if (req.url?.startsWith('/agent-os/escalations')) {
      if (req.method !== 'POST') return reply(405, '只支持 POST');
      const token = /^Bearer\s+(\S+)$/i.exec(req.headers.authorization ?? '')?.[1];
      const context = deps.access.resolve(token, req.socket);
      const stage = context?.stageId ? deps.store.getStageTask(context.stageId) : undefined;
      if (!context || !context.projectId || context.scope === 'coordination' || !stage || !context.workItemId) return reply(401, '缺少或无效的访问令牌');
      let body = '';
      for await (const chunk of req) {
        body += chunk;
        if (body.length > MAX_ESCALATION_BODY) return reply(413, '申请内容过长');
      }
      let parsed: { summary?: unknown; detail?: unknown };
      try {
        parsed = JSON.parse(body);
      } catch {
        return reply(400, '请求体应为 JSON：{"summary": "...", "detail": "..."}');
      }
      const summary = typeof parsed.summary === 'string' ? parsed.summary.trim().slice(0, 200) : '';
      if (!summary) return reply(400, '缺少 summary');
      const detail = typeof parsed.detail === 'string' ? parsed.detail.slice(0, 4_000) : undefined;
      const { escalation, created } = deps.store.openEscalation({
        projectId: context.projectId, workItemId: context.workItemId, stageId: stage.id, attempt: stage.attempts,
        kind: 'agent', subject: summary, detail,
      });
      // 先回复、稍等再暂停：暂停会终止容器，立即终止的话 Agent 和日志都看不到申请已提交
      if (created) {
        res.once('finish', () => setTimeout(() => deps.onPause?.(context, `等待批准 Agent 的越界申请：${summary}`), ESCALATION_PAUSE_DELAY_MS));
      }
      reply(202, `已提交越界申请 ${escalation.id}，等待管理员批准；本次执行即将暂停，批准后任务会重新开始。`);
      return;
    }

    let target: URL;
    try {
      target = new URL(req.url ?? '');
    } catch {
      return reply(400, '只接受代理形式的请求（绝对 URL）或 CONNECT');
    }
    if (target.protocol !== 'http:') return reply(400, `不支持的协议 ${target.protocol}`);
    const context = deps.access.resolve(proxyToken(req.headers['proxy-authorization']), req.socket);
    if (!context || context.scope === 'coordination') {
      res.writeHead(407, { 'proxy-authenticate': 'Basic realm="agent-os"', 'content-type': 'text/plain; charset=utf-8' });
      return void res.end('缺少或无效的代理令牌\n');
    }
    const port = Number(target.port || 80);
    const denied = check(context, target.hostname.toLowerCase(), port);
    if (denied) return reply(403, `Agent OS 依赖代理拒绝访问：${denied}`);

    const headers = { ...req.headers };
    delete headers['proxy-authorization'];
    delete headers['proxy-connection'];
    const upstream = httpRequest({ host: target.hostname, port, path: `${target.pathname}${target.search}`, method: req.method, headers }, upstreamRes => {
      res.writeHead(upstreamRes.statusCode ?? 502, upstreamRes.headers);
      upstreamRes.pipe(res);
    });
    upstream.on('error', error => {
      if (!res.headersSent) reply(502, `上游连接失败：${error.message}`);
      else res.destroy();
    });
    req.pipe(upstream);
  }

  const server = createServer((req, res) => {
    handleRequest(req, res).catch(error => {
      if (!res.headersSent) {
        res.writeHead(500, { 'content-type': 'text/plain; charset=utf-8' });
        res.end('依赖代理内部错误\n');
      }
      console.error('[egress-proxy] 处理失败:', (error as Error).message);
    });
  });

  // HTTPS：CONNECT 建立隧道，通过检查后原样双向转发加密流量
  server.on('connect', (req: IncomingMessage, client: Socket, head: Buffer) => {
    const deny = (status: string, message: string, extraHeaders = '') => {
      client.end(`HTTP/1.1 ${status}\r\ncontent-type: text/plain; charset=utf-8\r\n${extraHeaders}\r\n${message}\n`);
    };
    client.on('error', () => client.destroy());
    const authority = parseAuthority(req.url ?? '');
    if (!authority) return deny('400 Bad Request', 'CONNECT 目标格式应为 host:port');
    const context = deps.access.resolve(proxyToken(req.headers['proxy-authorization']), req.socket);
    if (!context || context.scope === 'coordination') return deny('407 Proxy Authentication Required', '缺少或无效的代理令牌', 'proxy-authenticate: Basic realm="agent-os"\r\n');
    const denied = check(context, authority.host, authority.port);
    if (denied) return deny('403 Forbidden', `Agent OS 依赖代理拒绝访问：${denied}`);

    const upstream = connect(authority.port, authority.host, () => {
      client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head.length > 0) upstream.write(head);
      upstream.pipe(client);
      client.pipe(upstream);
    });
    upstream.on('error', error => {
      if (client.writable) deny('502 Bad Gateway', `上游连接失败：${error.message}`);
      client.destroy();
    });
    client.on('close', () => upstream.destroy());
  });

  return server;
}
