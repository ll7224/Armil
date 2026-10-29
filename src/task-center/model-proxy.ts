/**
 * 模型代理 (Model Proxy)
 *
 * 位置：容器 / CLI → 本代理 → Agent 连接或项目上游（官方 API 或第三方中转）
 *
 * 职责：
 * 1. 鉴权：只接受核心为每次执行尝试签发的临时访问令牌，令牌决定费用归属（项目 / 工作项 / 阶段）；
 * 2. 注入凭证：剥掉客户端带来的任何鉴权头，从环境变量读取真实 API Key，Key 永不回传给客户端；
 * 3. 准入：模型必须在价格表中、项目必须配置预算、该厂商未因「无法计量」被封禁、预留额度充足；
 * 4. 透传：请求体原样转发，响应（含 SSE 流）边读边转发给客户端，同时累积用量；
 * 5. 结算：按实际用量扣费；成功无用量或实费超出预留时封禁该厂商并暂停对应阶段。
 * 6. 订阅供应商（D20）：只在开启订阅计量的项目放行；不查价格表、不预留美元、不受按量封禁约束，
 *    金额记为未知；上游 429 通知调度器，CLI 自身重试仍失败时阶段转待人处理。
 */
import { settleModelCall, settleSubscriptionCall } from './model-settlement.js';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { createServer, type IncomingHttpHeaders, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { BudgetEstimate, BudgetLedger, UsageAttribution } from './budget.js';
import {
  DEFAULT_PROVIDER_BASE_URLS,
  upstreamAuthHeaders,
  type ModelPrice,
  type ModelProvider,
  type ModelRoute,
  type ProjectConfig,
  type TaskCenterConfig,
} from './config.js';
import { reservationMicros, UsageAccumulator } from './model-usage.js';

/** 代理接受的最大请求体（字节）；Claude Code 带长上下文时请求体可达数 MB */
const MAX_REQUEST_BYTES = 32 * 1024 * 1024;

/** 不应转发的逐跳头与会被代理重写的头 */
const DROPPED_REQUEST_HEADERS = new Set([
  'host', 'connection', 'keep-alive', 'transfer-encoding', 'te', 'upgrade', 'proxy-connection',
  'content-length', 'accept-encoding', 'authorization', 'x-api-key',
]);
const DROPPED_RESPONSE_HEADERS = new Set(['connection', 'keep-alive', 'transfer-encoding', 'content-length', 'content-encoding']);

/** 一条代理路由：客户端路径 → 厂商、上游相对路径、是否计费 */
interface ProxyRoute {
  provider: ModelProvider;
  /** 拼接在项目 baseUrl 之后的上游路径 */
  upstreamPath: string;
  /** false 表示免费接口（如 count_tokens），不预留、不扣费，但仍要求模型在价格表中 */
  metered: boolean;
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

/** 访问令牌绑定的上下文：费用归属 + 阶段被暂停时回调的定位信息 */
export interface ModelAccessContext extends UsageAttribution {
  /** 阶段执行尝试；用于避免旧请求暂停后续尝试 */
  attempt?: number;
  /** 若有 Agent 专属连接，必须使用该连接，不回退到项目上游 */
  connection?: ModelRoute;
  /** 便于日志排查的说明，例如「阶段 test 第 2 次尝试」 */
  label?: string;
}

/**
 * 执行尝试级别的临时访问令牌注册表。
 * 令牌只在内存中：核心重启后旧令牌全部失效。唯一的例外是接回仍在运行的容器——
 * 执行器从该尝试的落盘记录取回令牌，通过 adopt 重新登记，执行结束后同样会被吊销。
 */
export class ModelAccessRegistry {
  private readonly tokens = new Map<string, ModelAccessContext>();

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

  resolve(token: string | undefined): ModelAccessContext | undefined {
    return token ? this.tokens.get(token) : undefined;
  }
}

/** 代理需要的外部依赖 */
export interface ModelProxyDeps {
  config: Pick<TaskCenterConfig, 'projects' | 'pricing' | 'reservation'>;
  ledger: BudgetLedger;
  access: ModelAccessRegistry;
  /** 读取 API Key 的方式，默认 process.env；测试中可注入 */
  env?: NodeJS.ProcessEnv;
  /** 上游请求实现，默认全局 fetch；测试中可注入 */
  fetchImpl?: typeof fetch;
  /**
   * 调用被预算或计量规则拒绝 / 封禁时回调，由调度器把对应阶段转为「待人处理」。
   * @param reason 面向管理员的原因说明
   * @param kind 暂停的类别，例如 budget_exhausted（预算耗尽）、unmeterable（无法计量）
   */
  onPause?: (context: ModelAccessContext, reason: string, kind: string, estimate?: BudgetEstimate) => void;
  /**
   * 订阅调用的上游状态：429 时带原因，之后成功响应时为 undefined（CLI 重试已恢复）。
   * 不立即暂停，避免打断 CLI 自身的重试；由调度器在执行失败时据此转为待人处理。
   */
  onUpstreamLimit?: (context: ModelAccessContext, reason: string | undefined) => void;
}

/** 订阅调用被上游 429 拒绝时展示给管理员的原因 */
export const UPSTREAM_LIMIT_REASON = '上游额度用尽或限流（429）：订阅中转拒绝了请求；请确认中转 Key 的额度或等待限流解除后手动重试，也可更换 Agent';

/** 代理拒绝请求时返回给 CLI 的错误；用 403 而非 429，避免 CLI 把预算耗尽当作限流反复重试 */
class ProxyDenied extends Error {
  constructor(readonly status: number, readonly kind: string, message: string) {
    super(message);
  }
}

/** 按厂商协议格式化错误体，让 CLI 能把原因显示出来 */
function sendError(res: ServerResponse, provider: ModelProvider | undefined, error: ProxyDenied): void {
  const body = provider === 'openai'
    ? { error: { message: error.message, type: error.kind, code: error.kind } }
    : { type: 'error', error: { type: error.status === 401 ? 'authentication_error' : 'permission_error', message: error.message } };
  const payload = JSON.stringify(body);
  res.writeHead(error.status, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(payload) });
  res.end(payload);
}

/** 从客户端请求中取出访问令牌：Anthropic 风格的 x-api-key 或 Bearer 均可 */
function accessToken(headers: IncomingHttpHeaders): string | undefined {
  const apiKey = headers['x-api-key'];
  if (typeof apiKey === 'string' && apiKey) return apiKey;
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

/** 请求体里与计费相关的字段 */
interface RequestFacts {
  model?: string;
  /** 请求声明的最大输出 token（Anthropic: max_tokens；OpenAI: max_output_tokens） */
  maxOutputTokens?: number;
}

function requestFacts(provider: ModelProvider, body: Buffer): RequestFacts {
  try {
    const parsed = JSON.parse(body.toString('utf8')) as Record<string, unknown>;
    const max = provider === 'anthropic' ? parsed.max_tokens : parsed.max_output_tokens;
    return {
      model: typeof parsed.model === 'string' ? parsed.model : undefined,
      maxOutputTokens: typeof max === 'number' && max > 0 ? max : undefined,
    };
  } catch {
    return {};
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
  /** 价格表索引：`厂商/模型` → 单价 */
  const prices = new Map(deps.config.pricing.map(price => [`${price.provider}/${price.model}`, price]));

  /**
   * 解析 Agent 连接或项目在该厂商下的上游；未配置或 Key 缺失属于可修复的配置问题，拒绝并暂停阶段。
   * 错误信息只提环境变量名，不提值。
   */
  function upstreamFor(context: ModelAccessContext, project: ProjectConfig, provider: ModelProvider): { baseUrl: string; headers: Record<string, string> } {
    if (context.connection && context.connection.provider !== provider) {
      deny(context, 403, 'connection_provider_mismatch', `连接 ${context.connection.connectionId} 不支持 ${provider}，禁止切换上游`, true);
    }
    const upstream = context.connection ? context.connection.upstream : project.models[provider];
    if (!upstream) deny(context, 403, 'provider_not_configured', `项目 ${project.id} 未配置 ${provider} 上游`, true);
    const apiKey = env[upstream.apiKeyEnv];
    if (!apiKey) deny(context, 403, 'api_key_missing', `环境变量 ${upstream.apiKeyEnv} 未设置，无法调用 ${provider}`, true);
    return { baseUrl: upstream.baseUrl ?? DEFAULT_PROVIDER_BASE_URLS[provider], headers: upstreamAuthHeaders(provider, upstream, apiKey) };
  }

  /** 拒绝请求；pause 为 true 时（预算、计量、配置类原因）同时通知调度器暂停阶段，等待管理员处理 */
  function deny(context: ModelAccessContext, status: number, kind: string, reason: string, pause: boolean, estimate?: BudgetEstimate): never {
    if (pause) deps.onPause?.(context, reason, kind, estimate);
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

  /** 订阅调用：不查价格、不预留；只记录用量（金额未知），并把 429 / 恢复通知调度器 */
  async function forwardSubscription(req: IncomingMessage, res: ServerResponse, url: URL, route: ProxyRoute, context: ModelAccessContext,
    upstream: { baseUrl: string; headers: Record<string, string> }, body: Buffer, model: string): Promise<ModelProvider> {
    const record = { ...context, connectionId: context.connection!.connectionId, provider: route.provider, model };
    await forward(req, res, url, route, upstream, body, () => {
      if (route.metered) settleSubscriptionCall(deps.ledger, { record: { ...record, statusCode: 502 }, completed: false, metered: true });
    }, (status, usage, completed) => {
      // count_tokens 等免费接口不计入订阅调用次数
      if (route.metered) settleSubscriptionCall(deps.ledger, { record: { ...record, statusCode: status }, usage, completed, metered: true });
      if (status === 429) deps.onUpstreamLimit?.(context, UPSTREAM_LIMIT_REASON);
      else if (status >= 200 && status < 300 && route.metered) deps.onUpstreamLimit?.(context, undefined);
    });
    return route.provider;
  }

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<ModelProvider | undefined> {
    const url = new URL(req.url ?? '/', 'http://proxy.local');
    const route = ROUTES[url.pathname.replace(/\/+$/, '')];
    if (!route || req.method !== 'POST') throw new ProxyDenied(404, 'not_found', `代理不支持 ${req.method} ${url.pathname}`);

    const context = deps.access.resolve(accessToken(req.headers));
    if (!context) throw new ProxyDenied(401, 'invalid_access_token', '缺少或无效的模型访问令牌');
    const project = projects.get(context.projectId);
    if (!project) throw new ProxyDenied(403, 'project_not_configured', `项目未配置: ${context.projectId}`);

    const { provider } = route;
    const upstream = upstreamFor(context, project, provider);
    const body = await readBody(req);
    const facts = requestFacts(provider, body);
    const model = facts.model ?? '';
    if (context.connection?.allowedModels && !context.connection.allowedModels.includes(model))
      deny(context, 403, 'model_not_enabled', `模型 ${model || '(未指定)'} 不在本次尝试允许的模型中`, true);
    if (context.connection?.billing === 'subscription') {
      // 在途尝试沿用认领时的准入；其他调用（新尝试、收录评分、讨论）按当前项目开关
      if (!project.subscriptionMetering && context.connection.subscriptionAdmitted !== project.id)
        deny(context, 403, 'subscription_not_allowed', `项目 ${project.id} 未允许订阅计量，不能调用订阅供应商 ${context.connection.connectionId}`, true);
      return forwardSubscription(req, res, url, route, context, upstream, body, model);
    }
    const connectionPrice = context.connection?.prices?.find(candidate => candidate.model === model);
    const price: ModelPrice | undefined = connectionPrice ? { ...connectionPrice, provider } : context.connection?.pricesLocked ? undefined : prices.get(`${provider}/${model}`);
    if (!price) deny(context, 403, 'model_not_priced', `模型 ${provider}/${model || '(未指定)'} 不在价格表中，禁止调用`, true);

    const blocked = deps.ledger.blockReason(project.id, provider);
    if (blocked) deny(context, 403, 'usage_unmeterable', `项目 ${project.id} 的 ${provider} 调用已暂停：${blocked}`, true);

    // 计费接口先预留额度；预留失败即预算不足，拒绝并暂停阶段
    let reservationId: number | undefined;
    if (route.metered) {
      const maxOutput = facts.maxOutputTokens ?? deps.config.reservation.defaultMaxOutputTokens;
      const micros = reservationMicros(body.length, maxOutput, price, deps.ledger.observedInputTokens(project.id, provider, model));
      const reserved = deps.ledger.reserve(project.id, micros);
      if (!reserved.ok) deny(context, 403, 'budget_exhausted', reserved.reason, true, { provider, model, micros });
      reservationId = reserved.id;
    }

    const record = { ...context, ...(context.connection ? { connectionId: context.connection.connectionId } : {}), provider, model };
    /** 结算闭包中使用的已确认非空值 */
    const pricing = price!;
    const accessContext = context;
    await forward(req, res, url, route, upstream, body, () => {
      // fetch 拒绝无法证明请求未到上游；与探针一样，断线/取消按预留保守结算。
      settleModelCall(deps.ledger, { reservationId, record: { ...record, statusCode: 502 },
        price: pricing, completed: false, metered: route.metered });
    }, (status, usage, completed) => {
      // 结算本次调用；用量缺失或实费超出预留时，持久化封禁并暂停对应阶段。
      const outcome = settleModelCall(deps.ledger, { reservationId, record: { ...record, statusCode: status },
        price: pricing, usage, completed, metered: route.metered });
      if (outcome.blockReason) deps.onPause?.(accessContext, outcome.blockReason, outcome.reservationExceeded ? 'reservation_exceeded' : 'unmeterable');
    });
    return provider;
  }

  return createServer((req, res) => {
    const provider = ROUTES[new URL(req.url ?? '/', 'http://proxy.local').pathname]?.provider;
    handle(req, res).catch(error => {
      if (res.headersSent) return void res.destroy();
      if (error instanceof ProxyDenied) return sendError(res, provider, error);
      // 不打印请求头或请求体，避免把 Key 或用户代码写进日志
      console.error('[model-proxy] 处理失败:', (error as Error).message);
      sendError(res, provider, new ProxyDenied(500, 'proxy_error', '模型代理内部错误'));
    });
  });
}
