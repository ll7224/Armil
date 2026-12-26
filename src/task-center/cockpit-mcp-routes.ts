/**
 * 驾驶舱全 Agent 原生 MCP 管理薄路由适配层（T4）。
 *
 * 安全不变量：
 * 1. 所有 `/api/v1/cockpit/mcps*` 路由均保持 fail-closed `admin-only`（移动端 403 DESKTOP_ONLY、远端桌面 403 HOST_ADMIN_ONLY）；
 * 2. 盘点纯只读、零副作用（严禁调用 `prepareAccountEnvironment` / `scan` / 写库 / 广播事件）；
 * 3. 所有异常与冲突响应统一在路由边界脱敏封装，绝不向上抛出原始配置文件内容或含凭据的异常对象。
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { AuthIdentity } from './auth.js';
import type { CliScanner } from './cli-scanner.js';
import type { AgentConfig } from './config.js';
import type { EngineAccountRegistry } from './engine-account-registry.js';
import { DEFAULT_AGENT_CATALOG, isValidEngineId } from './engines/index.js';
import {
  CockpitMcpDeleteSchema,
  CockpitMcpRefreshSchema,
  CockpitMcpToggleSchema,
  CockpitMcpUpsertSchema,
} from './api-contract.js';
import {
  McpCatalogError,
  sanitizeMcpDiagnostic,
  type CockpitMcpSnapshot,
  type LocalMcpCatalog,
  type McpEngineDescriptorInput,
} from './session-mcp.js';
import type { SkillProjectInfo } from './session-skills.js';

export interface CockpitMcpRouteContext {
  auth: AuthIdentity;
  mcpCatalog: LocalMcpCatalog;
  engineAccounts?: EngineAccountRegistry;
  cliScanner?: CliScanner;
  agents: readonly AgentConfig[];
  projects: readonly SkillProjectInfo[];
  resolveProjectId: (requestedProjectId: string | null | undefined) => string | undefined;
  readJsonBody: (req: IncomingMessage) => Promise<unknown>;
  send: (res: ServerResponse, status: number, body: unknown) => void;
}

/** 纯只读收集全量已注册引擎 + 全部 33 个内置预设摘要（零扫描、零目录准备、零写库副作用，读写准入一致） */
export function buildMcpEngineDescriptors(ctx: Pick<CockpitMcpRouteContext, 'engineAccounts' | 'cliScanner' | 'agents'>): McpEngineDescriptorInput[] {
  const out: McpEngineDescriptorInput[] = [];
  const seen = new Set<string>();
  const catalog = ctx.engineAccounts?.catalog ?? DEFAULT_AGENT_CATALOG;

  if (ctx.engineAccounts) {
    for (const rec of ctx.engineAccounts.listEngines()) {
      seen.add(rec.engine);
      const spec = catalog.get(rec.engine);
      const cachedScan = ctx.cliScanner?.getCached(rec.engine);
      const installed = Boolean(cachedScan?.installed || rec.lastDetectedPath || rec.customCommand?.length);
      out.push({
        engine: rec.engine,
        displayName: rec.displayName || spec?.meta.displayName || rec.engine,
        shortName: spec?.meta.shortName || rec.displayName || rec.engine,
        iconKey: spec?.meta.iconKey || 'custom',
        enabled: rec.enabled,
        installed,
      });
    }
  } else {
    for (const agent of ctx.agents) {
      if (!isValidEngineId(agent.engine) || seen.has(agent.engine)) continue;
      seen.add(agent.engine);
      const spec = catalog.get(agent.engine);
      out.push({
        engine: agent.engine,
        displayName: spec?.meta.displayName ?? agent.role ?? agent.id,
        shortName: spec?.meta.shortName ?? agent.role ?? agent.id,
        iconKey: spec?.meta.iconKey ?? 'custom',
        enabled: true,
        installed: true,
      });
    }
  }

  // 无副作用合并内置预设目录，确保冷启动期也能盘点全部 33 个内置 Agent 的原生 MCP 配置并与写准入保持一致
  for (const spec of catalog.listAll()) {
    if (seen.has(spec.id)) continue;
    seen.add(spec.id);
    const cachedScan = ctx.cliScanner?.getCached(spec.id);
    out.push({
      engine: spec.id,
      displayName: spec.meta.displayName,
      shortName: spec.meta.shortName,
      iconKey: spec.meta.iconKey || 'custom',
      enabled: false,
      installed: Boolean(cachedScan?.installed),
    });
  }
  return out;
}

function buildSnapshotWithResolvedProject(
  ctx: CockpitMcpRouteContext,
  engines: readonly McpEngineDescriptorInput[],
  selectedProjectId: string | undefined,
): CockpitMcpSnapshot {
  return ctx.mcpCatalog.snapshot({
    engines,
    projects: ctx.projects,
    selectedProjectId,
  });
}

function resolveProjectIdOrThrow(
  ctx: CockpitMcpRouteContext,
  requested: string | null | undefined,
): string | undefined {
  try {
    return ctx.resolveProjectId(requested);
  } catch (err) {
    const status = typeof (err as { status?: unknown })?.status === 'number'
      ? (err as { status: number }).status
      : 500;
    if (status === 404) {
      throw new McpCatalogError(404, '所选项目不存在或已移除，请重新选择项目后重试', 'MCP_PROJECT_NOT_FOUND');
    }
    throw err;
  }
}

function assertKnownEngine(
  engines: readonly McpEngineDescriptorInput[],
  engine: string,
): void {
  if (!engines.some(e => e.engine === engine)) {
    throw new McpCatalogError(404, '未找到已注册或内置的 Agent 引擎', 'MCP_ENGINE_NOT_FOUND');
  }
}

function formatSafeSchemaError(issues: readonly { code?: string }[]): string {
  const first = issues[0];
  if (first?.code === 'unrecognized_keys') {
    return '请求体包含未声明的多余字段，已拒绝';
  }
  return '请求参数格式或必填字段无效';
}

function sendMcpError(ctx: CockpitMcpRouteContext, res: ServerResponse, err: unknown): void {
  if (err instanceof McpCatalogError) {
    ctx.send(res, err.status, {
      error: sanitizeMcpDiagnostic(err.message),
      ...(err.code ? { code: err.code } : {}),
    });
    return;
  }
  const status = typeof (err as { status?: unknown })?.status === 'number'
    ? (err as { status: number }).status
    : 500;
  // 未知 500 异常绝不回显原始 err.message，防止未脱敏上下文泄露
  const message = status >= 500
    ? 'MCP 配置服务内部错误，请检查配置文件或核心日志'
    : sanitizeMcpDiagnostic((err as Error)?.message || 'MCP 配置请求无效');
  ctx.send(res, status, { error: message });
}

/** 处理 `/api/v1/cockpit/mcps*` 路由；命中返回 true，未命中返回 false */
export async function handleCockpitMcpRoutes(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  path: string,
  method: string,
  ctx: CockpitMcpRouteContext,
): Promise<boolean> {
  if (path !== '/api/v1/cockpit/mcps' && !path.startsWith('/api/v1/cockpit/mcps/')) {
    return false;
  }

  // 纵深防御：除 device-route-policy 外，在路由处理器内再次强校验 admin 身份
  if (ctx.auth.kind !== 'admin') {
    const isRemoteDesktop = ctx.auth.scope === 'remote_desktop';
    ctx.send(res, 403, {
      error: isRemoteDesktop ? 'MCP 管理仅限目标 Mac 本机管理员执行' : 'MCP 管理仅限 Mac 桌面端管理员操作',
      code: isRemoteDesktop ? 'HOST_ADMIN_ONLY' : 'DESKTOP_ONLY',
    });
    return true;
  }

  try {
    if (path === '/api/v1/cockpit/mcps' && method === 'GET') {
      const requestedProjectId = url.searchParams.get('projectId');
      const selectedProjectId = resolveProjectIdOrThrow(ctx, requestedProjectId);
      const engines = buildMcpEngineDescriptors(ctx);
      ctx.send(res, 200, buildSnapshotWithResolvedProject(ctx, engines, selectedProjectId));
      return true;
    }

    if (path === '/api/v1/cockpit/mcps/refresh' && method === 'POST') {
      const raw = await ctx.readJsonBody(req);
      const parsed = CockpitMcpRefreshSchema.safeParse(raw);
      if (!parsed.success) {
        ctx.send(res, 400, { error: formatSafeSchemaError(parsed.error.issues) });
        return true;
      }
      const selectedProjectId = resolveProjectIdOrThrow(ctx, parsed.data.projectId);
      const engines = buildMcpEngineDescriptors(ctx);
      ctx.send(res, 200, buildSnapshotWithResolvedProject(ctx, engines, selectedProjectId));
      return true;
    }

    if (path === '/api/v1/cockpit/mcps/toggle' && method === 'POST') {
      const raw = await ctx.readJsonBody(req);
      const parsed = CockpitMcpToggleSchema.safeParse(raw);
      if (!parsed.success) {
        ctx.send(res, 400, { error: formatSafeSchemaError(parsed.error.issues) });
        return true;
      }
      if (!isValidEngineId(parsed.data.engine)) {
        ctx.send(res, 400, { error: '无效的引擎标识' });
        return true;
      }
      // 原子提交前完成全部参数、项目与引擎准入校验，杜绝“先落盘后返回 404”
      const selectedProjectId = resolveProjectIdOrThrow(ctx, parsed.data.projectId);
      const engines = buildMcpEngineDescriptors(ctx);
      assertKnownEngine(engines, parsed.data.engine);

      const result = await ctx.mcpCatalog.toggleServer({
        engine: parsed.data.engine,
        name: parsed.data.name,
        enabled: parsed.data.enabled,
        expectedFingerprint: parsed.data.expectedFingerprint,
        projects: ctx.projects,
      });
      ctx.send(res, 200, { result, snapshot: buildSnapshotWithResolvedProject(ctx, engines, selectedProjectId) });
      return true;
    }

    if (path === '/api/v1/cockpit/mcps/upsert' && method === 'POST') {
      const raw = await ctx.readJsonBody(req);
      const parsed = CockpitMcpUpsertSchema.safeParse(raw);
      if (!parsed.success) {
        ctx.send(res, 400, { error: formatSafeSchemaError(parsed.error.issues) });
        return true;
      }
      if (!isValidEngineId(parsed.data.engine)) {
        ctx.send(res, 400, { error: '无效的引擎标识' });
        return true;
      }
      const selectedProjectId = resolveProjectIdOrThrow(ctx, parsed.data.projectId);
      const engines = buildMcpEngineDescriptors(ctx);
      assertKnownEngine(engines, parsed.data.engine);

      const result = await ctx.mcpCatalog.upsertServer({
        engine: parsed.data.engine,
        name: parsed.data.name,
        mode: parsed.data.mode,
        expectedFingerprint: parsed.data.expectedFingerprint,
        transport: parsed.data.transport,
        ...(parsed.data.enabled !== undefined ? { enabled: parsed.data.enabled } : {}),
        ...(parsed.data.command !== undefined ? { command: parsed.data.command } : {}),
        ...(parsed.data.args !== undefined ? { args: parsed.data.args } : {}),
        ...(parsed.data.argsAction !== undefined ? { argsAction: parsed.data.argsAction } : {}),
        ...(parsed.data.cwd !== undefined ? { cwd: parsed.data.cwd } : {}),
        ...(parsed.data.url !== undefined ? { url: parsed.data.url } : {}),
        ...(parsed.data.urlAction !== undefined ? { urlAction: parsed.data.urlAction } : {}),
        ...(parsed.data.bearerTokenEnvVar !== undefined ? { bearerTokenEnvVar: parsed.data.bearerTokenEnvVar } : {}),
        ...(parsed.data.env !== undefined ? { env: parsed.data.env } : {}),
        ...(parsed.data.headers !== undefined ? { headers: parsed.data.headers } : {}),
        ...(parsed.data.confirmCredentialRetarget !== undefined ? { confirmCredentialRetarget: parsed.data.confirmCredentialRetarget } : {}),
        projects: ctx.projects,
      });
      ctx.send(res, 200, { result, snapshot: buildSnapshotWithResolvedProject(ctx, engines, selectedProjectId) });
      return true;
    }

    if (path === '/api/v1/cockpit/mcps/delete' && method === 'POST') {
      const raw = await ctx.readJsonBody(req);
      const parsed = CockpitMcpDeleteSchema.safeParse(raw);
      if (!parsed.success) {
        ctx.send(res, 400, { error: formatSafeSchemaError(parsed.error.issues) });
        return true;
      }
      if (!isValidEngineId(parsed.data.engine)) {
        ctx.send(res, 400, { error: '无效的引擎标识' });
        return true;
      }
      const selectedProjectId = resolveProjectIdOrThrow(ctx, parsed.data.projectId);
      const engines = buildMcpEngineDescriptors(ctx);
      assertKnownEngine(engines, parsed.data.engine);

      const result = await ctx.mcpCatalog.deleteServer({
        engine: parsed.data.engine,
        name: parsed.data.name,
        expectedFingerprint: parsed.data.expectedFingerprint,
        projects: ctx.projects,
      });
      ctx.send(res, 200, { result, snapshot: buildSnapshotWithResolvedProject(ctx, engines, selectedProjectId) });
      return true;
    }

    return false;
  } catch (err) {
    sendMcpError(ctx, res, err);
    return true;
  }
}
