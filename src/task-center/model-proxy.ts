/**
 * 模型代理 (Model Proxy)
 *
 * 位置：容器 / CLI → 本代理 → Agent 连接或项目上游（官方 API 或第三方中转）
 *
 * 职责：
 * 1. 鉴权：只接受核心为每次执行尝试签发的临时访问令牌（x-api-key、Bearer 或 Gemini 的 x-goog-api-key），令牌决定费用归属（项目 / 工作项 / 阶段）；
 * 2. 注入凭证：剥掉客户端带来的任何鉴权头，从环境变量读取真实 API Key，Key 永不回传给客户端；
 * 3. 准入只看配置：连接与厂商一致、Key 已配置、模型在本次尝试允许的目录内；不因费用、价格或预算拒绝（D21）；
 * 4. 透传：请求体原样转发，响应（含 SSE 流）边读边转发给客户端，同时累积用量；
 * 5. 统计：按官方价格表折算费用并记账，表中没有的模型费用记为未知；之后通知执行异常提醒检查；
 * 6. 上游 429 通知调度器，CLI 自身重试仍失败时阶段转待人处理。
 */
import { settleModelCall } from './model-settlement.js';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { createServer, type IncomingHttpHeaders, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { UsageAttribution, UsageLedger } from './usage-ledger.js';
import {
  DEFAULT_PROVIDER_BASE_URLS,
  upstreamAuthHeaders,
  type ModelProvider,
  type ModelRoute,
  type ProjectConfig,
  type TaskCenterConfig,
} from './config.js';
import { UsageAccumulator } from './model-usage.js';

/** 代理接受的最大请求体（字节）；Claude Code 带长上下文时请求体可达数 MB */
const MAX_REQUEST_BYTES = 32 * 1024 * 1024;

/** 不应转发的逐跳头与会被代理重写的头 */
const DROPPED_REQUEST_HEADERS = new Set([
  'host', 'connection', 'keep-alive', 'transfer-encoding', 'te', 'upgrade', 'proxy-connection',
  'content-length', 'accept-encoding', 'authorization', 'x-api-key', 'x-goog-api-key',
]);
const DROPPED_RESPONSE_HEADERS = new Set(['connection', 'keep-alive', 'transfer-encoding', 'content-length', 'content-encoding']);

/** 一条代理路由：客户端路径 → 厂商、上游相对路径、是否计费 */
interface ProxyRoute {
  provider: ModelProvider;
  /** 拼接在项目 baseUrl 之后的上游路径 */
  upstreamPath: string;
  /** false 表示免费接口（如 count_tokens），不记账 */
  metered: boolean;
  /** 模型名写在路径里的协议（Gemini）；其他协议从请求体的 model 字段读取 */
  model?: string;
}

/**
 * 客户端可访问的路径白名单。
 * Claude Code 的 ANTHROPIC_BASE_URL 指向 `<代理>/anthropic`，Codex 的 OPENAI_BASE_URL 指向 `<代理>/openai/v1`。
 */
const ROUTES: Record<string, ProxyRoute> = {
  '/anthropic/v1/messages': { provider: 'anthropic', upstreamPath: '/v1/messages', metered: true },
  '/anthropic/v1/messages/count_tokens': { provider: 'anthropic', upstreamPath: '/v1/messages/count_tokens', metered: false },
  '/openai/v1/responses': { provider: 'openai', upstreamPath: '/responses', metered: true },
};

/**
 * Gemini 的路由：Gemini CLI 的 GOOGLE_GEMINI_BASE_URL 指向 `<代理>/google`，模型名在路径里，
 * 例如 /google/v1beta/models/gemini-2.5-pro:streamGenerateContent。模型名只允许常见字符，避免拼出别的上游路径。
 */
const GOOGLE_ROUTE = /^\/google\/(v1|v1beta|v1alpha)\/models\/([A-Za-z0-9][A-Za-z0-9._-]*):(generateContent|streamGenerateContent|countTokens)$/;

/** 按客户端路径匹配路由；不在白名单内返回 undefined */
function matchRoute(pathname: string): ProxyRoute | undefined {
  const path = pathname.replace(/\/+$/, '');
  if (ROUTES[path]) return ROUTES[path];
  const google = GOOGLE_ROUTE.exec(path);
  if (!google) return undefined;
  const [, version, model, method] = google;
  return { provider: 'google', upstreamPath: `/${version}/models/${model}:${method}`, metered: method !== 'countTokens', model };
}

/** 访问令牌绑定的上下文：费用归属 + 阶段被暂停时回调的定位信息 */
export interface ModelAccessContext extends UsageAttribution {
  /** 阶段执行尝试；用于避免旧请求暂停后续尝试 */
  attempt?: number;
  /** 若有 Agent 专属连接，必须使用该连接，不回退到项目上游 */
  connection?: ModelRoute;
  /** 便于日志排查的说明，例如「阶段 test 第 2 次尝试」 */
  label?: string;
  /** 派给远端机器的尝试（D24）：令牌只能经这台机器的隧道使用 */
  machineId?: string;
}

/** 连接来源：代理收到的 TCP 连接的对端地址与端口 */
export interface ConnectionOrigin {
  remoteAddress?: string;
  remotePort?: number;
}

/** 规范化回环地址，IPv4 映射的 IPv6 形式与 IPv4 视为同一个 */
const originKey = (address: string | undefined, port: number | undefined) => `${(address ?? '').replace(/^::ffff:/, '')}:${port ?? ''}`;

/**
 * 执行尝试级别的临时访问令牌注册表。
 * 令牌只在内存中：核心重启后旧令牌全部失效。唯一的例外是接回仍在运行的容器——
 * 执行器从该尝试的落盘记录取回令牌，通过 adopt 重新登记，执行结束后同样会被吊销。
 */
export class ModelAccessRegistry {
  private readonly tokens = new Map<string, ModelAccessContext>();
  /**
   * Worker 入口转发远端隧道时，核心在本机连向代理所用的「地址:端口」→ 机器 id。
   * 代理按连接的对端地址查到它来自哪台机器，远端尝试的令牌只在来源一致时有效（D24）。
   */
  private readonly origins = new Map<string, string>();

  /** 为一次执行尝试签发令牌；执行结束务必 revoke */
  issue(context: ModelAccessContext): string {
    const token = `aos_px_${randomBytes(24).toString('base64url')}`;
    this.tokens.set(token, context);
    return token;
  }

  /** 重新登记一个已签发过的令牌（核心重启后接回运行中的容器时使用） */
  adopt(token: string, context: ModelAccessContext): void {
    this.tokens.set(token, context);
  }

  revoke(token: string): void {
    this.tokens.delete(token);
  }

  /**
   * 查找令牌对应的尝试。
   * @param origin 连接来源；派给远端机器的令牌只在经该机器的隧道连入时有效，本机尝试的令牌经任何隧道连入都无效
   */
  resolve(token: string | undefined, origin?: ConnectionOrigin): ModelAccessContext | undefined {
    const context = token ? this.tokens.get(token) : undefined;
    if (!context) return undefined;
    const machine = origin ? this.origins.get(originKey(origin.remoteAddress, origin.remotePort)) : undefined;
    return context.machineId === machine ? context : undefined;
  }

  /** 登记一条隧道在本机连向代理的本端地址，连接关闭时务必 unbindOrigin */
  bindOrigin(localAddress: string | undefined, localPort: number | undefined, machineId: string): void {
    this.origins.set(originKey(localAddress, localPort), machineId);
  }

  unbindOrigin(localAddress: string | undefined, localPort: number | undefined): void {
    this.origins.delete(originKey(localAddress, localPort));
  }
}

/** 代理需要的外部依赖 */
export interface ModelProxyDeps {
  config: Pick<TaskCenterConfig, 'projects' | 'pricing'>;
  ledger: UsageLedger;
  access: ModelAccessRegistry;
  /** 读取 API Key 的方式，默认 process.env；测试中可注入 */
  env?: NodeJS.ProcessEnv;
  /** 上游请求实现，默认全局 fetch；测试中可注入 */
  fetchImpl?: typeof fetch;
  /**
   * 调用因配置问题被拒绝时回调（上游未配置、缺 Key、模型未启用等），由调度器把对应阶段转为「待人处理」。
   * @param reason 面向管理员的原因说明
   * @param kind 拒绝的类别，例如 api_key_missing、model_not_enabled
   */
  onPause?: (context: ModelAccessContext, reason: string, kind: string) => void;
  /**
   * 上游状态：429 时带原因，之后成功响应时为 undefined（CLI 重试已恢复）。
   * 不立即暂停，避免打断 CLI 自身的重试；由调度器在执行失败时据此转为待人处理。
   */
  onUpstreamLimit?: (context: ModelAccessContext, reason: string | undefined) => void;
  /** 一次调用记账后回调，用于检查该尝试是否达到执行异常提醒的阈值 */
  onRecorded?: (context: ModelAccessContext) => void;
}

/** 上游返回 429 时展示给管理员的原因 */
export const UPSTREAM_LIMIT_REASON = '上游额度用尽或限流（429）：供应商拒绝了请求；请确认中转 Key 的额度或等待限流解除后手动重试，也可更换 Agent';

/** 代理拒绝请求时返回给 CLI 的错误；用 403 而非 429，避免 CLI 把配置问题当作限流反复重试 */
class ProxyDenied extends Error {
  constructor(readonly status: number, readonly kind: string, message: string) {
    super(message);
  }
}

/** 按厂商协议格式化错误体，让 CLI 能把原因显示出来 */
function sendError(res: ServerResponse, provider: ModelProvider | undefined, error: ProxyDenied): void {
  const body = provider === 'openai'
    ? { error: { message: error.message, type: error.kind, code: error.kind } }
    : provider === 'google'
      ? { error: { code: error.status, message: error.message, status: error.status === 401 ? 'UNAUTHENTICATED' : error.status === 404 ? 'NOT_FOUND' : 'PERMISSION_DENIED' } }
      : { type: 'error', error: { type: error.status === 401 ? 'authentication_error' : 'permission_error', message: error.message } };
  const payload = JSON.stringify(body);
  res.writeHead(error.status, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(payload) });
  res.end(payload);
}

/** 从客户端请求中取出访问令牌：Anthropic 风格的 x-api-key、Gemini 风格的 x-goog-api-key 或 Bearer 均可 */
function accessToken(headers: IncomingHttpHeaders): string | undefined {
  for (const name of ['x-api-key', 'x-goog-api-key']) {
    const apiKey = headers[name];
    if (typeof apiKey === 'string' && apiKey) return apiKey;
  }
  return /^Bearer\s+(\S+)$/i.exec(headers.authorization ?? '')?.[1];
}

async function readBody(req: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > MAX_REQUEST_BYTES) throw new ProxyDenied(413, 'request_too_large', '请求体超过代理上限');
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks);
}

/** 请求体里的模型名；解析失败时为空串 */
function requestModel(body: Buffer): string {
  try {
    const parsed = JSON.parse(body.toString('utf8')) as Record<string, unknown>;
    return typeof parsed.model === 'string' ? parsed.model : '';
  } catch {
    return '';
  }
}

/** 拼接上游地址：去掉 baseUrl 末尾斜杠后直接接上游路径，兼容带路径前缀的中转（如 https://relay.example.com/api） */
export function upstreamUrl(baseUrl: string, upstreamPath: string, search: string): string {
  return `${baseUrl.replace(/\/+$/, '')}${upstreamPath}${search}`;
}

export function createModelProxyServer(deps: ModelProxyDeps): Server {
  const env = deps.env ?? process.env;
  const fetchImpl = deps.fetchImpl ?? fetch;
  const projects = new Map(deps.config.projects.map(project => [project.id, project]));
  /** 官方价格表索引：`厂商/模型` → 单价 */
  const prices = new Map(deps.config.pricing.map(price => [`${price.provider}/${price.model}`, price]));

  /**
   * 解析 Agent 连接或项目在该厂商下的上游；未配置或 Key 缺失属于可修复的配置问题，拒绝并暂停阶段。
   * 错误信息只提环境变量名，不提值。
   */
  function upstreamFor(context: ModelAccessContext, project: ProjectConfig | undefined, provider: ModelProvider): { baseUrl: string; headers: Record<string, string> } {
    if (context.connection && context.connection.provider !== provider) {
      deny(context, 403, 'connection_provider_mismatch', `连接 ${context.connection.connectionId} 不支持 ${provider}，禁止切换上游`, true);
    }
    const upstream = context.connection ? context.connection.upstream : project?.models[provider];
    if (!upstream) deny(context, 403, 'provider_not_configured', `项目 ${project?.id ?? '协调连接'} 未配置 ${provider} 上游`, true);
    const apiKey = env[upstream.apiKeyEnv];
    if (!apiKey) deny(context, 403, 'api_key_missing', `环境变量 ${upstream.apiKeyEnv} 未设置，无法调用 ${provider}`, true);
    return { baseUrl: upstream.baseUrl ?? DEFAULT_PROVIDER_BASE_URLS[provider], headers: upstreamAuthHeaders(provider, upstream, apiKey) };
  }

  /** 拒绝请求；pause 为 true 时（配置类原因）同时通知调度器暂停阶段，等待管理员处理 */
  function deny(context: ModelAccessContext, status: number, kind: string, reason: string, pause: boolean): never {
    if (pause) deps.onPause?.(context, reason, kind);
    throw new ProxyDenied(status, kind, reason);
  }

  /** 原样转发并在结束后结算；按量与订阅共用，结算方式由 settle 决定 */
  async function forward(req: IncomingMessage, res: ServerResponse, url: URL, route: ProxyRoute, upstream: { baseUrl: string; headers: Record<string, string> },
    body: Buffer, onUnreachable: () => void, settle: (status: number, usage: ReturnType<UsageAccumulator['finish']>, completed: boolean) => void): Promise<void> {
    /** 客户端断开时中止上游请求，避免继续产生费用 */
    const upstreamAbort = new AbortController();
    res.on('close', () => { if (!res.writableFinished) upstreamAbort.abort(); });

    let upstreamRes: Response;
    try {
      const headers = new Headers();
      for (const [name, value] of Object.entries(req.headers)) {
        if (value === undefined || DROPPED_REQUEST_HEADERS.has(name)) continue;
        headers.set(name, Array.isArray(value) ? value.join(', ') : value);
      }
      headers.set('accept-encoding', 'identity');
      // 鉴权与项目配置的固定请求头最后写入，覆盖客户端同名头
      for (const [name, value] of Object.entries(upstream.headers)) headers.set(name, value);
      upstreamRes = await fetchImpl(upstreamUrl(upstream.baseUrl, route.upstreamPath, url.search), {
        method: 'POST', headers, body: new Uint8Array(body), signal: upstreamAbort.signal, redirect: 'error',
      });
    } catch (error) {
      onUnreachable();
      throw new ProxyDenied(502, 'upstream_unreachable', `上游不可达: ${(error as Error).message}`);
    }

    const responseHeaders: Record<string, string> = {};
    upstreamRes.headers.forEach((value, name) => {
      if (!DROPPED_RESPONSE_HEADERS.has(name)) responseHeaders[name] = value;
    });
    res.writeHead(upstreamRes.status, responseHeaders);

    const streaming = (upstreamRes.headers.get('content-type') ?? '').includes('text/event-stream');
    const meter = new UsageAccumulator(route.provider, streaming);
    let completed = false;
    try {
      if (upstreamRes.body) {
        for await (const chunk of upstreamRes.body) {
          meter.push(chunk);
          // 尊重客户端背压：客户端读得慢时暂停读取上游，避免在内存中堆积整段流
          if (!res.write(chunk)) await once(res, 'drain');
        }
      }
      completed = true;
      res.end();
    } catch {
      res.destroy();
    } finally {
      settle(upstreamRes.status, completed ? meter.finish() : meter.current(), completed);
    }
  }

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<ModelProvider | undefined> {
    const url = new URL(req.url ?? '/', 'http://proxy.local');
    const route = matchRoute(url.pathname);
    // Gemini 也接受 ?key= 传 Key；令牌只经请求头传递，查询参数里的 key 一律去掉，不转发给上游
    url.searchParams.delete('key');
    if (!route || req.method !== 'POST') throw new ProxyDenied(404, 'not_found', `代理不支持 ${req.method} ${url.pathname}`);

    const context = deps.access.resolve(accessToken(req.headers), req.socket);
    if (!context) throw new ProxyDenied(401, 'invalid_access_token', '缺少或无效的模型访问令牌');
    const project = context.projectId ? projects.get(context.projectId) : undefined;
    if (!project && !(context.scope === 'coordination' && context.connection && context.conversationId && context.messageId && !context.stageId && !context.workItemId && !context.machineId)) throw new ProxyDenied(403, 'project_not_configured', `项目未配置: ${context.projectId}`);

    const { provider } = route;
    const upstream = upstreamFor(context, project, provider);
    const body = await readBody(req);
    const model = route.model ?? requestModel(body);
    if (context.connection?.allowedModels && !context.connection.allowedModels.includes(model))
      deny(context, 403, 'model_not_enabled', `模型 ${model || '(未指定)'} 不在本次尝试允许的模型中`, true);
    /** 官方价格只用于折算费用；缺失时费用记为未知，不拒绝调用 */
    const price = prices.get(`${provider}/${model}`);
    const record = { ...context, ...(context.connection ? { connectionId: context.connection.connectionId } : {}), provider, model };
    const book = (status: number, usage: ReturnType<UsageAccumulator['finish']>, completed: boolean) => {
      // count_tokens 等免费接口不记账
      if (!route.metered) return;
      settleModelCall(deps.ledger, { record: { ...record, statusCode: status }, price, usage, completed });
      deps.onRecorded?.(context);
    };
    await forward(req, res, url, route, upstream, body, () => book(502, undefined, false), (status, usage, completed) => {
      book(status, usage, completed);
      if (status === 429) deps.onUpstreamLimit?.(context, UPSTREAM_LIMIT_REASON);
      else if (status >= 200 && status < 300 && route.metered) deps.onUpstreamLimit?.(context, undefined);
    });
    return provider;
  }

  return createServer((req, res) => {
    const url = URL.parse(req.url ?? '/', 'http://proxy.local');
    if (!url) { res.writeHead(400).end(); return; }
    const provider = matchRoute(url.pathname)?.provider;
    handle(req, res).catch(error => {
      if (res.headersSent) return void res.destroy();
      if (error instanceof ProxyDenied) return sendError(res, provider, error);
      // 不打印请求头或请求体，避免把 Key 或用户代码写进日志
      console.error('[model-proxy] 处理失败:', (error as Error).message);
      sendError(res, provider, new ProxyDenied(500, 'proxy_error', '模型代理内部错误'));
    });
  });
}
