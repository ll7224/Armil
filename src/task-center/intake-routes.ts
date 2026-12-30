/**
 * 24 小时无人值守队列、项目路由规则与出站 Webhook 的独立 HTTP 路由模块（支柱 3）。
 *
 * 保持 `http.ts` 薄接线，所有参数校验与路由分发集中于此。
 */
import { STEWARD_DISPATCH_KEY_PREFIX } from './steward/dispatch.js';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { z } from 'zod/v4';
import { COLLABORATION_DELIVERY_ACTIONS, COLLABORATION_LIFECYCLE_MODES, COLLABORATION_PLAN_APPROVAL_POLICIES } from './collaboration-v4.js';
import {
  INTAKE_PRIORITIES,
  INTAKE_QUEUE_STATUSES,
  INTAKE_ROUTE_MATCH_KINDS,
  IntakeQueueError,
  type IntakeAuthContext,
  type IntakeQueueService,
} from './intake-queue.js';
import { OUTBOUND_WEBHOOK_EVENTS, OutboundWebhookError, type OutboundWebhookService } from './outbound-webhooks.js';
import type { CockpitPermissionMode } from './permission.js';

export const IntakeTaskSourceSchema = z.object({
  channel: z.string().trim().min(1).max(64).optional(),
  externalId: z.string().trim().min(1).max(200).optional(),
  groupId: z.string().trim().min(1).max(200).optional(),
  repo: z.string().trim().min(1).max(260).optional(),
  url: z.string().trim().min(1).max(1000).optional(),
  requester: z.string().trim().min(1).max(120).optional(),
  threadId: z.string().trim().min(1).max(200).optional(),
  tags: z.array(z.string().trim().min(1).max(64)).max(20).optional(),
  meta: z.record(z.string().max(64), z.union([z.string().max(500), z.number(), z.boolean(), z.null()])).optional(),
}).strict();

export const IntakeEnqueueRequestSchema = z.object({
  idempotencyKey: z.string().trim().min(1).max(200).optional(),
  title: z.string().trim().min(1).max(200),
  goal: z.string().trim().min(1).max(10_000),
  priority: z.enum(INTAKE_PRIORITIES).optional(),
  projectId: z.string().trim().min(1).max(128).optional(),
  projectMatch: z.string().trim().min(1).max(260).optional(),
  allowPendingRoute: z.boolean().optional(),
  agentId: z.string().trim().min(1).max(64).optional(),
  model: z.string().trim().min(1).max(160).optional(),
  effort: z.string().trim().min(1).max(32).optional(),
  permissionMode: z.enum(['default', 'auto', 'bypassPermissions', 'dontAsk', 'accept-edits', 'plan', 'on-request', 'never', 'untrusted']).optional(),
  workspaceMode: z.enum(['worktree', 'local']).optional(),
  workspaceBaseRef: z.string().trim().min(1).max(200).optional(),
  lifecycleMode: z.enum(COLLABORATION_LIFECYCLE_MODES).optional(),
  deliveryAction: z.enum(COLLABORATION_DELIVERY_ACTIONS).optional(),
  planApprovalPolicy: z.enum(COLLABORATION_PLAN_APPROVAL_POLICIES).optional(),
  source: IntakeTaskSourceSchema.optional(),
}).strict();

export const IntakeRouteAssignSchema = z.object({
  projectId: z.string().trim().min(1).max(128),
  agentId: z.string().trim().min(1).max(64).optional(),
  workspaceMode: z.enum(['worktree', 'local']).optional(),
}).strict();

export const IntakeCancelSchema = z.object({
  reason: z.string().trim().max(500).optional(),
}).strict();

export const IntakeSettingsPatchSchema = z.object({
  paused: z.boolean().optional(),
  maxConcurrentSessions: z.number().int().min(1).max(8).optional(),
  maxConcurrentPerProject: z.number().int().min(1).max(4).optional(),
  defaultWorkspaceMode: z.enum(['worktree', 'local']).optional(),
  defaultLifecycleMode: z.enum(COLLABORATION_LIFECYCLE_MODES).optional(),
  defaultDeliveryAction: z.enum(COLLABORATION_DELIVERY_ACTIONS).optional(),
  defaultPlanApprovalPolicy: z.enum(COLLABORATION_PLAN_APPROVAL_POLICIES).optional(),
  autoKeepAwake: z.boolean().optional(),
}).strict();

export const IntakeRoutingRuleUpsertSchema = z.object({
  id: z.string().trim().min(1).max(64).optional(),
  label: z.string().trim().min(1).max(80),
  matchKind: z.enum(INTAKE_ROUTE_MATCH_KINDS),
  matchValue: z.string().trim().min(1).max(200),
  projectId: z.string().trim().min(1).max(128),
  agentId: z.string().trim().min(1).max(64).nullable().optional(),
  workspaceMode: z.enum(['worktree', 'local']).nullable().optional(),
  lifecycleMode: z.enum(COLLABORATION_LIFECYCLE_MODES).nullable().optional(),
  deliveryAction: z.enum(COLLABORATION_DELIVERY_ACTIONS).nullable().optional(),
  planApprovalPolicy: z.enum(COLLABORATION_PLAN_APPROVAL_POLICIES).nullable().optional(),
  priority: z.number().int().min(0).max(9999).optional(),
  enabled: z.boolean().optional(),
}).strict();

export const OutboundWebhookCreateSchema = z.object({
  label: z.string().trim().min(1).max(80),
  url: z.string().trim().min(1).max(1000),
  secret: z.string().trim().max(256).optional(),
  events: z.array(z.enum(OUTBOUND_WEBHOOK_EVENTS)).min(1).max(10).optional(),
  enabled: z.boolean().optional(),
}).strict();

export const OutboundWebhookPatchSchema = z.object({
  label: z.string().trim().min(1).max(80).optional(),
  url: z.string().trim().min(1).max(1000).optional(),
  secret: z.string().trim().max(256).optional(),
  clearSecret: z.boolean().optional(),
  events: z.array(z.enum(OUTBOUND_WEBHOOK_EVENTS)).min(1).max(10).optional(),
  enabled: z.boolean().optional(),
}).strict();

export interface IntakeRouteContext {
  queue: IntakeQueueService;
  stopWorkItem: (workItemId: string, reason: string) => Promise<void>;
  webhooks: OutboundWebhookService;
  hostMeta: () => { hostId: string; hostName: string };
  isAdmin: boolean;
  authContext: IntakeAuthContext;
  actor: string;
  readJson: (req: IncomingMessage) => Promise<unknown>;
  send: (res: ServerResponse, status: number, body: unknown) => void;
}

/** 处理全部 `/api/v1/intake/*` 路由；未命中路径返回 false */
export async function handleIntakeRoute(
  req: IncomingMessage,
  res: ServerResponse,
  method: string,
  path: string,
  url: URL,
  ctx: IntakeRouteContext,
): Promise<boolean> {
  if (!path.startsWith('/api/v1/intake/')) return false;

  if (path === '/api/v1/intake/queue') {
    if (method === 'GET') {
      const statusParam = url.searchParams.get('status') ?? undefined;
      const status = statusParam && (INTAKE_QUEUE_STATUSES as readonly string[]).includes(statusParam)
        ? (statusParam as (typeof INTAKE_QUEUE_STATUSES)[number])
        : undefined;
      const projectId = url.searchParams.get('projectId')?.trim() || undefined;
      const limit = Number(url.searchParams.get('limit') ?? 100);
      ctx.send(res, 200, {
        items: ctx.queue.listItems({ status, projectId, limit: Number.isFinite(limit) ? limit : 100 }),
        counts: ctx.queue.counts(),
        settings: ctx.queue.getSettings(),
        routes: ctx.queue.listRoutingRules(),
        ...(ctx.isAdmin ? { webhooks: ctx.webhooks.list() } : {}),
      });
      return true;
    }
    if (method === 'POST') {
      const raw = await ctx.readJson(req);
      const parsed = IntakeEnqueueRequestSchema.safeParse(raw);
      if (!parsed.success) {
        throw new IntakeQueueError(400, parsed.error.issues[0]?.message ?? '入队参数无效', 'INVALID_ENQUEUE');
      }
      const headerIdem = typeof req.headers['x-idempotency-key'] === 'string'
        ? req.headers['x-idempotency-key'].trim()
        : undefined;
      if (headerIdem?.startsWith(STEWARD_DISPATCH_KEY_PREFIX) || parsed.data.idempotencyKey?.startsWith(STEWARD_DISPATCH_KEY_PREFIX))
        throw new IntakeQueueError(400,'管家保留的派发键不可用于普通入队');
      const result = ctx.queue.enqueue({
        ...parsed.data,
        ...(parsed.data.permissionMode ? { permissionMode: parsed.data.permissionMode as CockpitPermissionMode } : {}),
        ...(headerIdem && !parsed.data.idempotencyKey ? { idempotencyKey: headerIdem } : {}),
      }, ctx.actor, ctx.authContext);
      ctx.send(res, result.deduplicated ? 200 : 201, result);
      return true;
    }
    throw new IntakeQueueError(405, '不支持的请求方法');
  }

  const itemAction = /^\/api\/v1\/intake\/queue\/([^/]+)\/(cancel|route|retry)$/.exec(path);
  if (itemAction && method === 'POST') {
    const id = decodeURIComponent(itemAction[1]);
    const action = itemAction[2];
    if (action === 'cancel') {
      const raw = req.headers['content-length'] === '0' || !req.headers['content-type'] ? {} : await ctx.readJson(req);
      const parsed = IntakeCancelSchema.safeParse(raw);
      if (!parsed.success) throw new IntakeQueueError(400, parsed.error.issues[0]?.message ?? '取消参数无效');
      const item = await ctx.queue.cancelItem(id, parsed.data.reason, ctx.stopWorkItem);
      ctx.send(res, 200, { item });
      return true;
    }
    if (action === 'route') {
      const parsed = IntakeRouteAssignSchema.safeParse(await ctx.readJson(req));
      if (!parsed.success) throw new IntakeQueueError(400, parsed.error.issues[0]?.message ?? '路由参数无效');
      const item = ctx.queue.routeItem(id, parsed.data, ctx.authContext);
      ctx.send(res, 200, { item });
      return true;
    }
    if (action === 'retry') {
      const item = ctx.queue.retryItem(id, ctx.authContext);
      ctx.send(res, 200, { item });
      return true;
    }
  }

  if (path === '/api/v1/intake/settings') {
    if (method === 'GET') {
      ctx.send(res, 200, { settings: ctx.queue.getSettings() });
      return true;
    }
    if (method === 'PATCH') {
      const parsed = IntakeSettingsPatchSchema.safeParse(await ctx.readJson(req));
      if (!parsed.success) throw new IntakeQueueError(400, parsed.error.issues[0]?.message ?? '队列设置参数无效');
      ctx.send(res, 200, { settings: ctx.queue.updateSettings(parsed.data, ctx.authContext) });
      return true;
    }
    throw new IntakeQueueError(405, '不支持的请求方法');
  }

  if (path === '/api/v1/intake/routes') {
    if (method === 'GET') {
      ctx.send(res, 200, { routes: ctx.queue.listRoutingRules() });
      return true;
    }
    if (method === 'PUT') {
      const parsed = IntakeRoutingRuleUpsertSchema.safeParse(await ctx.readJson(req));
      if (!parsed.success) throw new IntakeQueueError(400, parsed.error.issues[0]?.message ?? '路由规则参数无效');
      const rule = ctx.queue.upsertRoutingRule(parsed.data);
      ctx.send(res, 200, { rule, routes: ctx.queue.listRoutingRules() });
      return true;
    }
    throw new IntakeQueueError(405, '不支持的请求方法');
  }

  const routeDelete = /^\/api\/v1\/intake\/routes\/([^/]+)$/.exec(path);
  if (routeDelete && method === 'DELETE') {
    const id = decodeURIComponent(routeDelete[1]);
    const deleted = ctx.queue.deleteRoutingRule(id);
    if (!deleted) throw new IntakeQueueError(404, `路由规则不存在：${id}`);
    ctx.send(res, 200, { ok: true, id, routes: ctx.queue.listRoutingRules() });
    return true;
  }

  if (path === '/api/v1/intake/webhooks/deliveries' && method === 'GET') {
    const limit = Number(url.searchParams.get('limit') ?? 50);
    ctx.send(res, 200, { deliveries: ctx.webhooks.listDeliveries(Number.isFinite(limit) ? limit : 50) });
    return true;
  }

  if (path === '/api/v1/intake/webhooks') {
    if (method === 'GET') {
      ctx.send(res, 200, { webhooks: ctx.webhooks.list() });
      return true;
    }
    if (method === 'POST') {
      const parsed = OutboundWebhookCreateSchema.safeParse(await ctx.readJson(req));
      if (!parsed.success) throw new OutboundWebhookError(400, parsed.error.issues[0]?.message ?? 'Webhook 参数无效');
      const webhook = ctx.webhooks.create(parsed.data);
      ctx.send(res, 201, { webhook, webhooks: ctx.webhooks.list() });
      return true;
    }
    throw new OutboundWebhookError(405, '不支持的请求方法');
  }

  const webhookTest = /^\/api\/v1\/intake\/webhooks\/([^/]+)\/test$/.exec(path);
  if (webhookTest && method === 'POST') {
    const id = decodeURIComponent(webhookTest[1]);
    const delivery = await ctx.webhooks.sendTest(id, ctx.hostMeta());
    ctx.send(res, 200, { delivery });
    return true;
  }

  const webhookSingle = /^\/api\/v1\/intake\/webhooks\/([^/]+)$/.exec(path);
  if (webhookSingle) {
    const id = decodeURIComponent(webhookSingle[1]);
    if (method === 'PATCH') {
      const parsed = OutboundWebhookPatchSchema.safeParse(await ctx.readJson(req));
      if (!parsed.success) throw new OutboundWebhookError(400, parsed.error.issues[0]?.message ?? 'Webhook 更新参数无效');
      const webhook = ctx.webhooks.update(id, parsed.data);
      ctx.send(res, 200, { webhook, webhooks: ctx.webhooks.list() });
      return true;
    }
    if (method === 'DELETE') {
      const deleted = ctx.webhooks.delete(id);
      if (!deleted) throw new OutboundWebhookError(404, `Webhook 不存在：${id}`);
      ctx.send(res, 200, { ok: true, id, webhooks: ctx.webhooks.list() });
      return true;
    }
    throw new OutboundWebhookError(405, '不支持的请求方法');
  }

  return false;
}
