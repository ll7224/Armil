/**
 * 驾驶舱自主协作 v5：本机协作大脑独立 HTTP 路由模块。
 *
 * 保持 `http.ts` 薄接线；严格执行本机管理员写权限边界：
 * - `GET /api/v1/collaboration/brain` 只读概览对本机桌面、远端桌面与移动端开放；
 * - 所有写入、触发 Dream、清理冷却、导出/导入与重置接口一律仅限本机管理员（移动端返回 `403 DESKTOP_ONLY`）。
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import { z } from 'zod/v4';
import type { CollabBrainStore } from './collab-brain-store.js';
import type { CollabDreamRunner } from './collab-dream-runner.js';

const BrainSettingsPatchSchema = z.object({
  adaptiveRoutingEnabled: z.boolean().optional(),
  fastLoopEnabled: z.boolean().optional(),
  dreamEnabled: z.boolean().optional(),
  dreamUseSubscriptions: z.boolean().optional(),
  slowLoopAutoCanary: z.boolean().optional(),
  reflectorRouteMode: z.enum(['auto_cheapest', 'pinned']).optional(),
  reflectorAgentId: z.string().trim().max(64).refine(v => !v.startsWith('-'), 'Agent 标识无效').nullable().optional(),
  reflectorAccountId: z.string().trim().regex(/^[a-z0-9][a-z0-9_-]{0,63}$/i).nullable().optional(),
  reflectorModel: z.string().trim().max(160).refine(v => !v.startsWith('-'), '模型名称不能以连字符开头').nullable().optional(),
  reflectorEffort: z.string().trim().max(32).refine(v => !v.startsWith('-'), '推理强度格式无效').nullable().optional(),
  dailyMaxRuns: z.number().int().min(1).max(20).optional(),
  dailyTokenBudget: z.number().int().min(5_000).max(1_000_000).optional(),
  idleMinutes: z.number().int().min(1).max(240).optional(),
  minEpisodesPerDream: z.number().int().min(1).max(100).optional(),
}).strict();

const BrainRuleUpsertSchema = z.object({
  id: z.string().trim().min(1).max(80).optional(),
  scope: z.enum(['global', 'project']),
  projectId: z.string().trim().max(128).optional(),
  status: z.enum(['active', 'pinned']).optional(),
  taskKinds: z.array(z.enum(['ops_git_deploy', 'qa', 'micro_edit', 'feature', 'refactor', 'debug', 'unknown', '*'])).min(1).max(8),
  pathPatterns: z.array(z.string().trim().min(1).max(160)).max(24).optional(),
  actionKind: z.enum(['tier_floor', 'tier_cap', 'prefer_route', 'avoid_route', 'prompt_hint']),
  actionPayload: z.record(z.string().max(40), z.unknown()),
  summary: z.string().trim().min(1).max(160),
  confidence: z.number().min(0.1).max(1).optional(),
}).strict();

const BrainRuleStatusPatchSchema = z.object({
  status: z.enum(['active', 'pinned', 'deprecated', 'deleted']),
}).strict();

const BrainCooldownClearSchema = z.object({
  engine: z.string().trim().min(1).max(64),
  accountId: z.string().trim().max(128).optional(),
}).strict();

const BrainDreamTriggerSchema = z.object({
  projectId: z.string().trim().max(128).optional(),
}).strict();

const BrainImportRequestSchema = z.object({
  projectId: z.string().trim().max(128).optional(),
  snapshot: z.unknown(),
}).strict();

const BrainResetSchema = z.discriminatedUnion('scope', [
  z.object({ scope: z.literal('all') }).strict(),
  z.object({ scope: z.literal('project'), projectId: z.string().trim().min(1).max(128) }).strict(),
]);

export interface CollabBrainRouteContext {
  brainStore: CollabBrainStore;
  dreamRunner: CollabDreamRunner;
  isValidProject: (projectId: string) => boolean;
  isAdmin: boolean;
  forbiddenCode?: 'DESKTOP_ONLY' | 'HOST_ADMIN_ONLY';
  modelReflectorAvailable?: boolean;
  supportedReflectorEngines?: readonly string[];
  readJson: (req: IncomingMessage) => Promise<unknown>;
  send: (res: ServerResponse, status: number, body: unknown) => void;
}

/** 处理全部 `/api/v1/collaboration/brain*` 路由；未命中返回 false */
export async function handleCollabBrainRoute(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  ctx: CollabBrainRouteContext,
): Promise<boolean> {
  const path = url.pathname;
  if (!path.startsWith('/api/v1/collaboration/brain')) return false;
  const method = req.method ?? 'GET';
  const overview = (projectId?: string) => {
    const options = ctx.dreamRunner.subscriptionOptions(projectId);
    const brain = ctx.brainStore.buildOverview(projectId, {
      forDevice: !ctx.isAdmin,
      modelReflectorAvailable: options ? options.routes.some(route => !route.unavailable) : Boolean(ctx.modelReflectorAvailable),
      ...(ctx.supportedReflectorEngines ? { supportedReflectorEngines: ctx.supportedReflectorEngines } : {}),
    });
    if (options && ctx.isAdmin) {
      brain.subscriptionRoutes = options.routes;
      brain.selectedReflectorRouteId = options.selected?.id;
      if (projectId) brain.pendingEpisodesCount = ctx.brainStore.countPendingDreamEpisodes(projectId).total;
    }
    return brain;
  };

  if (path === '/api/v1/collaboration/brain' && method === 'GET') {
    const projectId = url.searchParams.get('projectId')?.trim() || undefined;
    if (projectId && !ctx.isValidProject(projectId)) {
      ctx.send(res, 404, { error: '驾驶舱项目不存在' });
      return true;
    }
    ctx.send(res, 200, { brain: overview(projectId) });
    return true;
  }

  // 以下全部管理/写操作仅限本机管理员
  if (!ctx.isAdmin) {
    const code = ctx.forbiddenCode ?? 'DESKTOP_ONLY';
    ctx.send(res, 403, { error: '该协作大脑管理接口仅限本机管理员执行', code });
    return true;
  }

  if (path === '/api/v1/collaboration/brain/settings' && method === 'PATCH') {
    const parsed = BrainSettingsPatchSchema.safeParse(await ctx.readJson(req));
    if (!parsed.success) {
      ctx.send(res, 400, { error: parsed.error.issues[0]?.message ?? '协作大脑配置无效' });
      return true;
    }
    const settings = ctx.brainStore.updateSettings(parsed.data);
    ctx.send(res, 200, {
      settings,
      brain: overview(),
    });
    return true;
  }

  if (path === '/api/v1/collaboration/brain/rules' && method === 'POST') {
    const parsed = BrainRuleUpsertSchema.safeParse(await ctx.readJson(req));
    if (!parsed.success) {
      ctx.send(res, 400, { error: parsed.error.issues[0]?.message ?? '规则参数无效' });
      return true;
    }
    if (parsed.data.scope === 'project' && (!parsed.data.projectId || !ctx.isValidProject(parsed.data.projectId))) {
      ctx.send(res, 400, { error: '项目级规则必须指定有效的驾驶舱项目' });
      return true;
    }
    const rule = ctx.brainStore.upsertRule({
      ...parsed.data,
      source: 'user',
      status: parsed.data.status ?? 'pinned',
      confidence: parsed.data.confidence ?? 0.9,
    }, { allowOverwritePinned: true });
    ctx.send(res, 200, {
      rule,
      brain: overview(parsed.data.projectId),
    });
    return true;
  }

  const ruleMatch = /^\/api\/v1\/collaboration\/brain\/rules\/([^/]+)$/.exec(path);
  if (ruleMatch && method === 'PATCH') {
    const id = decodeURIComponent(ruleMatch[1]);
    const parsed = BrainRuleStatusPatchSchema.safeParse(await ctx.readJson(req));
    if (!parsed.success) {
      ctx.send(res, 400, { error: parsed.error.issues[0]?.message ?? '规则状态无效' });
      return true;
    }
    const rule = ctx.brainStore.setRuleStatus(id, parsed.data.status, { actorIsUser: true });
    if (!rule) {
      ctx.send(res, 404, { error: '规则不存在' });
      return true;
    }
    ctx.send(res, 200, { rule });
    return true;
  }

  const mutMatch = /^\/api\/v1\/collaboration\/brain\/mutations\/([^/]+)\/(activate|rollback|reject)$/.exec(path);
  if (mutMatch && method === 'POST') {
    const id = decodeURIComponent(mutMatch[1]);
    const action = mutMatch[2];
    try {
      const updated = action === 'activate'
        ? ctx.brainStore.activateMutation(id)
        : action === 'rollback'
          ? ctx.brainStore.rollbackMutation(id, '用户手动回滚')
          : ctx.brainStore.updateMutation(id, { status: 'rejected' });
      if (!updated) {
        ctx.send(res, 404, { error: '策略变异版本不存在' });
        return true;
      }
      ctx.send(res, 200, { mutation: updated });
    } catch (error) {
      ctx.send(res, 409, { error: error instanceof Error ? error.message : '当前策略版本不可执行该操作' });
    }
    return true;
  }

  if (path === '/api/v1/collaboration/brain/dream' && method === 'POST') {
    const body = await ctx.readJson(req);
    const parsed = BrainDreamTriggerSchema.safeParse(body ?? {});
    if (!parsed.success) {
      ctx.send(res, 400, { error: parsed.error.issues[0]?.message ?? '触发参数无效' });
      return true;
    }
    if (parsed.data.projectId && !ctx.isValidProject(parsed.data.projectId)) {
      ctx.send(res, 404, { error: '驾驶舱项目不存在' });
      return true;
    }
    try {
      const run = await ctx.dreamRunner.runDreamNow({ trigger: 'manual', projectId: parsed.data.projectId });
      ctx.send(res, 200, {
        run,
        brain: overview(parsed.data.projectId),
      });
    } catch (error) {
      ctx.send(res, 409, { error: error instanceof Error ? error.message : String(error) });
    }
    return true;
  }

  if (path === '/api/v1/collaboration/brain/cooldowns/clear' && method === 'POST') {
    const parsed = BrainCooldownClearSchema.safeParse(await ctx.readJson(req));
    if (!parsed.success) {
      ctx.send(res, 400, { error: parsed.error.issues[0]?.message ?? '参数无效' });
      return true;
    }
    const cleared = ctx.brainStore.clearRouteCooldown(parsed.data.engine, parsed.data.accountId);
    ctx.send(res, 200, { cleared });
    return true;
  }

  if (path === '/api/v1/collaboration/brain/export' && method === 'GET') {
    const projectId = url.searchParams.get('projectId')?.trim() || undefined;
    const playbookOnly = url.searchParams.get('playbookOnly') === '1' || url.searchParams.get('playbookOnly') === 'true';
    if (projectId && !ctx.isValidProject(projectId)) {
      ctx.send(res, 404, { error: '驾驶舱项目不存在' });
      return true;
    }
    if (playbookOnly && !projectId) {
      ctx.send(res, 400, { error: '导出项目协作规范必须指定有效的 projectId' });
      return true;
    }
    const snapshot = ctx.brainStore.exportBrainSnapshot({ projectId, playbookOnly });
    ctx.send(res, 200, { snapshot });
    return true;
  }

  if (path === '/api/v1/collaboration/brain/import' && method === 'POST') {
    const parsed = BrainImportRequestSchema.safeParse(await ctx.readJson(req));
    if (!parsed.success) {
      ctx.send(res, 400, { error: parsed.error.issues[0]?.message ?? '导入载荷无效' });
      return true;
    }
    if (parsed.data.projectId && !ctx.isValidProject(parsed.data.projectId)) {
      ctx.send(res, 400, { error: '指定的目标项目不存在' });
      return true;
    }
    try {
      const result = ctx.brainStore.importBrainSnapshot(parsed.data.snapshot, { projectId: parsed.data.projectId });
      ctx.send(res, 200, {
        ...result,
        brain: overview(parsed.data.projectId),
      });
    } catch (error) {
      ctx.send(res, 400, { error: error instanceof Error ? error.message : '导入快照格式无效' });
    }
    return true;
  }

  if (path === '/api/v1/collaboration/brain/reset' && method === 'POST') {
    // 绝不吞掉 JSON 解析异常，且必须显式声明 scope='all' 或带有效 projectId 的 scope='project'
    const rawBody = await ctx.readJson(req);
    const parsed = BrainResetSchema.safeParse(rawBody);
    if (!parsed.success) {
      ctx.send(res, 400, { error: parsed.error.issues[0]?.message ?? '重置参数无效，必须指定 scope 为 all 或带 projectId 的 project' });
      return true;
    }
    if (parsed.data.scope === 'project' && !ctx.isValidProject(parsed.data.projectId)) {
      ctx.send(res, 404, { error: '指定的驾驶舱项目不存在' });
      return true;
    }
    const result = ctx.brainStore.resetBrain(parsed.data);
    ctx.send(res, 200, {
      ...result,
      brain: overview(parsed.data.scope === 'project' ? parsed.data.projectId : undefined),
    });
    return true;
  }

  ctx.send(res, 405, { error: '不支持的请求方法' });
  return true;
}
