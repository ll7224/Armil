/**
 * 驾驶舱引擎扫描、多账号池与原地切号 HTTP 路由模块（AP-03 / AP-04）。
 *
 * 集中处理：
 * - GET/POST/PATCH /api/v1/cockpit/engines*
 * - POST/PATCH/DELETE/PUT /api/v1/cockpit/accounts* & /engines/:engine/accounts*
 * - GET/POST /api/v1/cockpit/login/:loginId*
 * - POST /api/v1/cockpit/sessions/:stageId/switch-account
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  BUILTIN_COCKPIT_ENGINES,
  EngineAccountError,
  isBuiltinCockpitEngine,
  validateCommandArray,
  validateEnvRecord,
  type EngineAccountRegistry,
  type LocalAccountRecord,
  type LocalEngineRecord,
} from './engine-account-registry.js';
import type { CliScanEntry, CliScanner } from './cli-scanner.js';
import type { AccountAuthManager } from './account-auth.js';
import type { AccountPoolSelector } from './account-pool.js';
import type { LocalModelCatalog, SessionModelEngine } from './session-model.js';
import type { LocalSkillCatalog } from './session-skills.js';
import type { LocalStageExecutor } from './local-executor.js';
import type { TaskStore } from './store.js';
import type { ModelPrice, ProjectConfig, UpstreamAuthMode } from './config.js';
import { cleanupAccountIsolationDir } from './account-isolation.js';
import { CLI_INSTALL_HINTS } from './cli-scanner.js';
import { collectAccountUsageSummaries, type CockpitAccountUsageSummary } from './account-usage.js';

export interface CockpitEnginesRouteContext {
  dataDir: string;
  store: TaskStore;
  executor: LocalStageExecutor;
  engineAccounts: EngineAccountRegistry;
  cliScanner: CliScanner;
  authManager: AccountAuthManager;
  accountPool: AccountPoolSelector;
  modelCatalog?: LocalModelCatalog;
  skillCatalog?: LocalSkillCatalog;
  pricing?: readonly ModelPrice[];
  defaultProject?: () => ProjectConfig | undefined;
  engineForAgent?: (agentId: string) => string | undefined;
  confirmRotation?: (stage: import('./store.js').StageTask, item: import('./store.js').WorkItem, attempt: number) => Promise<void>;
  withStageLock?: <T>(stageId: string, fn: () => Promise<T>) => Promise<T>;
  readJsonBody: (req: IncomingMessage) => Promise<Record<string, unknown>>;
  send: (res: ServerResponse, status: number, body: unknown) => void;
  /** 本次请求的操作主体标识（admin 或 mobile:<deviceId>） */
  actor?: string;
}

export interface CockpitAccountView extends LocalAccountRecord {
  active: boolean;
  quotaState?: string;
  quota?: import('./session-model.js').CockpitEngineQuota;
  quotaError?: string;
  modelCount?: number;
  probedAt?: string;
  refreshing?: boolean;
  usageSummary?: CockpitAccountUsageSummary;
}

export interface CockpitEngineFullView {
  engine: SessionModelEngine;
  kind: LocalEngineRecord['kind'];
  displayName: string;
  enabled: boolean;
  installed: boolean;
  selectedPath?: string;
  version?: string;
  customCommand?: string[];
  customEnv?: Record<string, string>;
  activeAccountId?: string;
  rotationEnabled: boolean;
  rotationStrategy: LocalEngineRecord['rotationStrategy'];
  rotationPreemptPercent?: number;
  tosAcknowledgedAt?: string;
  lastScannedAt?: string;
  candidates: CliScanEntry['candidates'];
  installHint: CliScanEntry['installHint'];
  poolSummary: ReturnType<EngineAccountRegistry['poolSummary']>;
  failoverOrder?: string[];
  accounts: CockpitAccountView[];
  status: ReturnType<LocalModelCatalog['engineStatus']> | undefined;
}

function buildAccountView(
  acct: LocalAccountRecord,
  activeAccountId: string | undefined,
  modelCatalog?: LocalModelCatalog,
  usageSummary?: CockpitAccountUsageSummary,
): CockpitAccountView {
  const catalog = modelCatalog?.accountCatalog(acct.engine, acct.id);
  const refreshing = modelCatalog?.isAccountRefreshing(acct.engine, acct.id);
  return {
    ...acct,
    active: acct.id === activeAccountId,
    ...(catalog?.quotaState ? { quotaState: catalog.quotaState } : {}),
    ...(catalog?.quota ? { quota: catalog.quota } : {}),
    ...(!catalog?.quota && catalog?.quotaError ? { quotaError: catalog.quotaError } : {}),
    ...(catalog ? { modelCount: catalog.options.length } : {}),
    ...(catalog?.probedAt ? { probedAt: catalog.probedAt } : {}),
    ...(refreshing ? { refreshing: true } : {}),
    ...(usageSummary ? { usageSummary } : {}),
  };
}

export function buildEngineFullView(
  ctx: CockpitEnginesRouteContext,
  engine: SessionModelEngine,
  precomputedUsage?: ReadonlyMap<string, CockpitAccountUsageSummary>,
): CockpitEngineFullView {
  const rec = ctx.engineAccounts.getEngine(engine);
  const scan = ctx.cliScanner.getCached(engine);
  const active = ctx.engineAccounts.getActiveAccount(engine);
  const activeAccountId = active?.id ?? rec.activeAccountId;
  const rawAccounts = ctx.engineAccounts.listAccounts(engine);
  const usageMap = precomputedUsage ?? collectAccountUsageSummaries({
    dataDir: ctx.dataDir,
    accounts: rawAccounts,
    activeSessionsByAccount: ctx.executor.countActiveSessionsByAccount?.(),
    pricing: ctx.pricing,
  });
  const accounts = rawAccounts.map(acct => buildAccountView(acct, activeAccountId, ctx.modelCatalog, usageMap.get(acct.id)));
  const installed = Boolean(scan?.installed || rec.lastDetectedPath || rec.customCommand?.length);
  const baseStatus = ctx.modelCatalog?.engineStatus(engine);
  const skillCounts = ctx.skillCatalog ? ctx.skillCatalog.engineSkillCounts(engine, ctx.defaultProject?.()) : undefined;
  return {
    engine: rec.engine,
    kind: rec.kind,
    displayName: rec.displayName,
    enabled: rec.enabled,
    installed,
    ...(scan?.selectedPath ?? rec.lastDetectedPath ? { selectedPath: scan?.selectedPath ?? rec.lastDetectedPath } : {}),
    ...(scan?.version ?? rec.lastDetectedVersion ?? baseStatus?.version ? { version: scan?.version ?? rec.lastDetectedVersion ?? baseStatus?.version } : {}),
    ...(rec.customCommand ? { customCommand: rec.customCommand } : {}),
    ...(rec.customEnv ? { customEnv: rec.customEnv } : {}),
    ...(activeAccountId ? { activeAccountId } : {}),
    rotationEnabled: rec.rotationEnabled,
    rotationStrategy: rec.rotationStrategy,
    ...(rec.rotationPreemptPercent !== undefined ? { rotationPreemptPercent: rec.rotationPreemptPercent } : {}),
    ...(rec.tosAcknowledgedAt ? { tosAcknowledgedAt: rec.tosAcknowledgedAt } : {}),
    ...(scan?.scannedAt ?? rec.lastScannedAt ? { lastScannedAt: scan?.scannedAt ?? rec.lastScannedAt } : {}),
    candidates: scan?.candidates ?? [],
    installHint: scan?.installHint ?? CLI_INSTALL_HINTS[engine],
    poolSummary: ctx.engineAccounts.poolSummary(engine),
    failoverOrder: ctx.accountPool.failoverOrder(engine).map(a => a.id),
    accounts,
    status: baseStatus ? { ...baseStatus, ...(skillCounts ?? {}) } : undefined,
  };
}

export function buildAllEnginesFullView(ctx: CockpitEnginesRouteContext): CockpitEngineFullView[] {
  const allAccounts = BUILTIN_COCKPIT_ENGINES.flatMap(eng => ctx.engineAccounts.listAccounts(eng));
  const usageMap = collectAccountUsageSummaries({
    dataDir: ctx.dataDir,
    accounts: allAccounts,
    activeSessionsByAccount: ctx.executor.countActiveSessionsByAccount?.(),
    pricing: ctx.pricing,
  });
  return BUILTIN_COCKPIT_ENGINES.map(engine => buildEngineFullView(ctx, engine, usageMap));
}

/** 为 GET /api/v1/cockpit 里的每个引擎卡片补充池摘要、当前账号用量折算与快捷切号下拉预览 */
export function enrichCockpitEngineStatus<T extends { engine: SessionModelEngine }>(
  status: T,
  ctx?: Pick<CockpitEnginesRouteContext, 'engineAccounts' | 'cliScanner' | 'modelCatalog'> & {
    usageByAccount?: ReadonlyMap<string, CockpitAccountUsageSummary>;
  },
) {
  if (!ctx) return status;
  const rec = ctx.engineAccounts.getEngine(status.engine);
  const active = ctx.engineAccounts.getActiveAccount(status.engine);
  const accounts = ctx.engineAccounts.listAccounts(status.engine);
  const scan = ctx.cliScanner.getCached(status.engine);
  const activeCatalog = active ? ctx.modelCatalog?.accountCatalog(status.engine, active.id) : undefined;
  const activeUsage = active ? ctx.usageByAccount?.get(active.id) : undefined;
  return {
    ...status,
    ...(active?.accountLabel ? { accountLabel: active.accountLabel } : {}),
    ...(active?.routeLabel ? { routeLabel: active.routeLabel } : {}),
    ...(activeCatalog?.quota ? { quota: activeCatalog.quota, quotaState: 'available' as const, quotaError: undefined } : activeCatalog?.quotaError ? { quotaError: activeCatalog.quotaError } : {}),
    ...(activeUsage ? { usageSummary: activeUsage } : {}),
    enabled: rec.enabled,
    installed: Boolean(scan?.installed || rec.lastDetectedPath || rec.customCommand?.length),
    ...(active ? { activeAccountId: active.id, activeAccountName: active.label } : {}),
    poolSummary: ctx.engineAccounts.poolSummary(status.engine),
    accountsPreview: accounts.map(acct => {
      const cat = ctx.modelCatalog?.accountCatalog(status.engine, acct.id);
      return {
        id: acct.id,
        label: acct.label,
        kind: acct.kind,
        enabled: acct.enabled,
        active: acct.id === active?.id,
        ...(acct.accountLabel ? { accountLabel: acct.accountLabel } : {}),
        routeKind: acct.routeKind,
        ...(acct.routeLabel ? { routeLabel: acct.routeLabel } : {}),
        status: acct.status,
        ...(acct.cooldownUntil ? { cooldownUntil: acct.cooldownUntil } : {}),
        ...(cat?.quota ? { quota: cat.quota } : {}),
      };
    }),
  };
}

/** 运行一次全量或子集扫描并同步写入 EngineAccountRegistry（冷启动与手动点击共用） */
export async function runScanAndSyncRegistry(
  ctx: Pick<CockpitEnginesRouteContext, 'engineAccounts' | 'cliScanner' | 'modelCatalog'>,
  options: { engines?: readonly SessionModelEngine[]; force?: boolean; autoToggleIfUnconfigured?: boolean } = {},
): Promise<CliScanEntry[]> {
  const entries = await ctx.cliScanner.scan(options.engines ?? BUILTIN_COCKPIT_ENGINES, { force: options.force });
  for (const entry of entries) {
    ctx.engineAccounts.recordScanResult(entry.engine, {
      installed: entry.installed,
      selectedPath: entry.selectedPath,
      version: entry.version,
      autoToggleIfUnconfigured: options.autoToggleIfUnconfigured,
    });
    if (entry.installed || entry.hostAuthDetected !== 'none') {
      const routeKind = entry.hostAuthDetected === 'relay'
        ? 'relay'
        : entry.hostAuthDetected === 'api-key'
          ? 'api-key'
          : entry.hostAuthDetected === 'oauth'
            ? 'official'
            : 'unknown';
      const status = entry.hostAuthDetected === 'none' ? 'unauthenticated' : 'ready';
      ctx.engineAccounts.ensureHostDefaultAccount(entry.engine, { routeKind, status });
    }
  }
  ctx.modelCatalog?.updateMonitoredEngines(ctx.engineAccounts.enabledEngines());
  return entries;
}

/** 处理引擎/账号/登录/原地切号路由；命中返回 true，未命中返回 false */
export async function handleCockpitEnginesRoute(
  req: IncomingMessage,
  res: ServerResponse,
  path: string,
  method: string,
  ctx: CockpitEnginesRouteContext,
): Promise<boolean> {
  const sendErr = (error: unknown) => {
    if (error instanceof EngineAccountError) {
      ctx.send(res, error.status, { error: error.message });
      return;
    }
    ctx.send(res, 400, { error: (error as Error)?.message ?? '操作失败' });
  };

  // GET /api/v1/cockpit/engines
  if (path === '/api/v1/cockpit/engines' && method === 'GET') {
    ctx.send(res, 200, { engines: buildAllEnginesFullView(ctx) });
    return true;
  }

  // POST /api/v1/cockpit/engines/scan
  if (path === '/api/v1/cockpit/engines/scan' && method === 'POST') {
    try {
      const body = await ctx.readJsonBody(req);
      const rawEngines = Array.isArray(body.engines)
        ? body.engines.filter((e): e is SessionModelEngine => typeof e === 'string' && isBuiltinCockpitEngine(e))
        : undefined;
      const scan = await runScanAndSyncRegistry(ctx, {
        ...(rawEngines?.length ? { engines: rawEngines } : {}),
        force: true,
      });
      ctx.send(res, 200, { scan, engines: buildAllEnginesFullView(ctx) });
    } catch (error) {
      sendErr(error);
    }
    return true;
  }

  // PATCH /api/v1/cockpit/engines/:engine
  const enginePatchMatch = /^\/api\/v1\/cockpit\/engines\/([^/]+)$/.exec(path);
  if (enginePatchMatch && method === 'PATCH') {
    const engine = decodeURIComponent(enginePatchMatch[1]);
    if (!isBuiltinCockpitEngine(engine)) {
      ctx.send(res, 404, { error: `不支持的引擎：${engine}` });
      return true;
    }
    try {
      const body = await ctx.readJsonBody(req);
      ctx.engineAccounts.updateEngine(engine, {
        ...(typeof body.enabled === 'boolean' ? { enabled: body.enabled } : {}),
        ...(typeof body.displayName === 'string' ? { displayName: body.displayName } : {}),
        ...(body.customCommand === null || Array.isArray(body.customCommand)
          ? { customCommand: body.customCommand as string[] | null }
          : {}),
        ...(body.customEnv === null || (body.customEnv && typeof body.customEnv === 'object' && !Array.isArray(body.customEnv))
          ? { customEnv: body.customEnv as Record<string, string> | null }
          : {}),
        ...(typeof body.rotationEnabled === 'boolean' ? { rotationEnabled: body.rotationEnabled } : {}),
        ...(typeof body.acknowledgeTos === 'boolean' ? { acknowledgeTos: body.acknowledgeTos } : {}),
        ...(body.rotationStrategy === 'priority' || body.rotationStrategy === 'quota'
          ? { rotationStrategy: body.rotationStrategy }
          : {}),
        ...(body.rotationPreemptPercent === null || typeof body.rotationPreemptPercent === 'number'
          ? { rotationPreemptPercent: body.rotationPreemptPercent as number | null }
          : {}),
      });
      ctx.modelCatalog?.updateMonitoredEngines(ctx.engineAccounts.enabledEngines());
      ctx.send(res, 200, { engine: buildEngineFullView(ctx, engine), engines: buildAllEnginesFullView(ctx) });
    } catch (error) {
      sendErr(error);
    }
    return true;
  }

  // POST /api/v1/cockpit/engines/:engine/test
  const engineTestMatch = /^\/api\/v1\/cockpit\/engines\/([^/]+)\/test$/.exec(path);
  if (engineTestMatch && method === 'POST') {
    const engine = decodeURIComponent(engineTestMatch[1]);
    if (!isBuiltinCockpitEngine(engine)) {
      ctx.send(res, 404, { error: `不支持的引擎：${engine}` });
      return true;
    }
    try {
      const body = await ctx.readJsonBody(req);
      const customCommand = body.customCommand !== undefined
        ? validateCommandArray(Array.isArray(body.customCommand) ? body.customCommand as string[] : [])
        : ctx.engineAccounts.effectiveCommand(engine)
          ?? (engine === 'claude-code' ? ['claude'] : engine === 'codex' ? ['codex', 'app-server'] : ['agy', 'acp']);
      const customEnv = body.customEnv !== undefined
        ? (body.customEnv && typeof body.customEnv === 'object' && !Array.isArray(body.customEnv)
          ? validateEnvRecord(body.customEnv as Record<string, string>)
          : (() => { throw new EngineAccountError(400, '自定义环境变量格式无效'); })())
        : ctx.engineAccounts.runtimeEngineEnv(engine);
      const result = await ctx.cliScanner.testCommand(engine, customCommand, customEnv);
      ctx.send(res, 200, result);
    } catch (error) {
      sendErr(error);
    }
    return true;
  }

  // POST /api/v1/cockpit/engines/:engine/accounts  (relay / api_key add or dryRun test)
  const addAccountMatch = /^\/api\/v1\/cockpit\/engines\/([^/]+)\/accounts$/.exec(path);
  if (addAccountMatch && method === 'POST') {
    const engine = decodeURIComponent(addAccountMatch[1]);
    if (!isBuiltinCockpitEngine(engine)) {
      ctx.send(res, 404, { error: `不支持的引擎：${engine}` });
      return true;
    }
    try {
      const body = await ctx.readJsonBody(req);
      const kind = body.kind === 'api_key' ? 'api_key' : body.kind === 'relay' ? 'relay' : undefined;
      if (!kind) {
        ctx.send(res, 400, { error: '添加非 OAuth 账号时 kind 须为 relay 或 api_key' });
        return true;
      }
      if (body.dryRun === true) {
        const probe = await ctx.authManager.testRelayConfig({
          engine,
          baseUrl: typeof body.baseUrl === 'string' ? body.baseUrl : undefined,
          apiKey: typeof body.apiKey === 'string' ? body.apiKey : undefined,
          authMode: typeof body.authMode === 'string' ? body.authMode as UpstreamAuthMode : undefined,
          headers: { ...(body.headers as Record<string,string> | undefined), ...(body.secretHeaders as Record<string,string> | undefined) },
        });
        ctx.send(res, 200, probe);
        return true;
      }
      const created = ctx.engineAccounts.createAccount({
        engine,
        kind,
        label: typeof body.label === 'string' ? body.label : '',
        ...(typeof body.baseUrl === 'string' ? { baseUrl: body.baseUrl } : {}),
        ...(typeof body.authMode === 'string' ? { authMode: body.authMode as UpstreamAuthMode } : {}),
        ...(typeof body.apiKey === 'string' ? { apiKey: body.apiKey } : {}),
        secretHeaders: { ...(body.headers as Record<string,string> | undefined), ...(body.secretHeaders as Record<string,string> | undefined) },
        ...(body.config && typeof body.config === 'object' ? { config: body.config as LocalAccountRecord['config'] } : {}),
        ...(typeof body.routeLabel === 'string' ? { routeLabel: body.routeLabel } : {}),
      });
      ctx.send(res, 200, { account: created, engine: buildEngineFullView(ctx, engine) });
    } catch (error) {
      sendErr(error);
    }
    return true;
  }

  // POST /api/v1/cockpit/engines/:engine/accounts/login/start
  const loginStartMatch = /^\/api\/v1\/cockpit\/engines\/([^/]+)\/accounts\/login\/start$/.exec(path);
  if (loginStartMatch && method === 'POST') {
    const engine = decodeURIComponent(loginStartMatch[1]);
    if (!isBuiltinCockpitEngine(engine)) {
      ctx.send(res, 404, { error: `不支持的引擎：${engine}` });
      return true;
    }
    try {
      const body = await ctx.readJsonBody(req);
      const session = ctx.authManager.startOAuthLogin({
        engine,
        ...(typeof body.accountId === 'string' ? { accountId: body.accountId } : {}),
        ...(typeof body.label === 'string' ? { label: body.label } : {}),
        ...(body.claudeMode === 'console' || body.claudeMode === 'claudeai' ? { claudeMode: body.claudeMode } : {}),
        ...(typeof body.sso === 'boolean' ? { sso: body.sso } : {}),
        ...(typeof body.email === 'string' ? { email: body.email } : {}),
      });
      ctx.send(res, 200, { login: session });
    } catch (error) {
      sendErr(error);
    }
    return true;
  }

  // GET /api/v1/cockpit/login/:loginId
  const loginGetMatch = /^\/api\/v1\/cockpit\/login\/([^/]+)$/.exec(path);
  if (loginGetMatch && method === 'GET') {
    const loginId = decodeURIComponent(loginGetMatch[1]);
    const view = ctx.authManager.getLoginSession(loginId);
    if (!view) {
      ctx.send(res, 404, { error: `登录会话不存在：${loginId}` });
      return true;
    }
    ctx.send(res, 200, { login: view });
    return true;
  }

  // POST /api/v1/cockpit/login/:loginId/input
  const loginInputMatch = /^\/api\/v1\/cockpit\/login\/([^/]+)\/input$/.exec(path);
  if (loginInputMatch && method === 'POST') {
    const loginId = decodeURIComponent(loginInputMatch[1]);
    try {
      const body = await ctx.readJsonBody(req);
      const text = typeof body.text === 'string' ? body.text : '';
      const view = ctx.authManager.sendInput(loginId, text);
      ctx.send(res, 200, { login: view });
    } catch (error) {
      sendErr(error);
    }
    return true;
  }

  // POST /api/v1/cockpit/login/:loginId/cancel
  const loginCancelMatch = /^\/api\/v1\/cockpit\/login\/([^/]+)\/cancel$/.exec(path);
  if (loginCancelMatch && method === 'POST') {
    const loginId = decodeURIComponent(loginCancelMatch[1]);
    try {
      const view = ctx.authManager.cancelLogin(loginId);
      ctx.send(res, 200, { login: view });
    } catch (error) {
      sendErr(error);
    }
    return true;
  }

  // PUT /api/v1/cockpit/engines/:engine/accounts/order
  const orderMatch = /^\/api\/v1\/cockpit\/engines\/([^/]+)\/accounts\/order$/.exec(path);
  if (orderMatch && method === 'PUT') {
    const engine = decodeURIComponent(orderMatch[1]);
    if (!isBuiltinCockpitEngine(engine)) {
      ctx.send(res, 404, { error: `不支持的引擎：${engine}` });
      return true;
    }
    try {
      const body = await ctx.readJsonBody(req);
      const accountIds = Array.isArray(body.accountIds) ? body.accountIds.map(String) : [];
      ctx.engineAccounts.reorderAccounts(engine, accountIds);
      ctx.send(res, 200, { engine: buildEngineFullView(ctx, engine) });
    } catch (error) {
      sendErr(error);
    }
    return true;
  }

  // POST /api/v1/cockpit/engines/:engine/accounts/refresh  (on-demand serial probe)
  const refreshAccountsMatch = /^\/api\/v1\/cockpit\/engines\/([^/]+)\/accounts\/refresh$/.exec(path);
  if (refreshAccountsMatch && method === 'POST') {
    const engine = decodeURIComponent(refreshAccountsMatch[1]);
    if (!isBuiltinCockpitEngine(engine)) {
      ctx.send(res, 404, { error: `不支持的引擎：${engine}` });
      return true;
    }
    try {
      const body = await ctx.readJsonBody(req);
      const singleId = typeof body.accountId === 'string' && body.accountId.trim() ? body.accountId.trim() : undefined;
      if (singleId && ctx.engineAccounts.requireAccount(singleId).engine !== engine) throw new EngineAccountError(409, '账号与引擎不匹配');
      const force = body.force === true;
      const active = ctx.engineAccounts.getActiveAccount(engine);
      const targetIds = singleId
        ? [singleId]
        : ctx.engineAccounts.listAccounts(engine).filter(a => a.enabled && a.status !== 'unauthenticated').map(a => a.id);
      if (ctx.modelCatalog && targetIds.length > 0) {
        const probed = await ctx.modelCatalog.refreshAccountsSerial(engine, targetIds, { force, activeAccountId: active?.id });
        if (force) {
          for (const id of targetIds) {
            const acct = ctx.engineAccounts.getAccount(id);
            if (!acct || acct.status !== 'auth_expired' || acct.kind === 'oauth') continue;
            if ((acct.kind === 'relay' || acct.kind === 'api_key') && acct.baseUrl) {
              const secret = ctx.engineAccounts.readAccountSecret(acct.id);
              const check = await ctx.authManager.testRelayConfig({
                engine,
                baseUrl: acct.baseUrl,
                apiKey: secret?.apiKey,
                authMode: acct.authMode,
                headers: { ...(acct.config?.headers ?? {}), ...(secret?.headers ?? {}) },
              }).catch(() => ({ ok: false, message: '' }));
              if (check.ok) {
                ctx.engineAccounts.markAccountReady(acct.id);
                ctx.modelCatalog.recordRuntimeHealthy(engine);
              }
            } else if (probed[id]) {
              ctx.engineAccounts.markAccountReady(acct.id);
              ctx.modelCatalog.recordRuntimeHealthy(engine);
            }
          }
        }
      }
      ctx.send(res, 200, { engine: buildEngineFullView(ctx, engine) });
    } catch (error) {
      sendErr(error);
    }
    return true;
  }

  // POST /api/v1/cockpit/engines/:engine/accounts/:accountId/activate
  const activateMatch = /^\/api\/v1\/cockpit\/engines\/([^/]+)\/accounts\/([^/]+)\/activate$/.exec(path);
  if (activateMatch && method === 'POST') {
    const engine = decodeURIComponent(activateMatch[1]);
    const accountId = decodeURIComponent(activateMatch[2]);
    if (!isBuiltinCockpitEngine(engine)) {
      ctx.send(res, 404, { error: `不支持的引擎：${engine}` });
      return true;
    }
    try {
      const { account } = ctx.engineAccounts.activateAccount(engine, accountId);
      const retiredSessions = ctx.executor.reconcileAccountChange(engine, account.id, account.label);
      if (ctx.modelCatalog) {
        void ctx.modelCatalog.refreshAccount(engine, account.id, { force: false, isActive: true }).catch(() => {});
      }
      ctx.send(res, 200, {
        account,
        retiredSessions,
        engine: buildEngineFullView(ctx, engine),
      });
    } catch (error) {
      sendErr(error);
    }
    return true;
  }

  // PATCH /api/v1/cockpit/accounts/:accountId
  const accountPatchMatch = /^\/api\/v1\/cockpit\/accounts\/([^/]+)$/.exec(path);
  if (accountPatchMatch && method === 'PATCH') {
    const accountId = decodeURIComponent(accountPatchMatch[1]);
    try {
      const body = await ctx.readJsonBody(req);
      const updated = ctx.engineAccounts.updateAccount(accountId, {
        ...(typeof body.label === 'string' ? { label: body.label } : {}),
        ...(typeof body.enabled === 'boolean' ? { enabled: body.enabled } : {}),
        ...(body.baseUrl === null || typeof body.baseUrl === 'string' ? { baseUrl: body.baseUrl as string | null } : {}),
        ...(body.authMode === null || typeof body.authMode === 'string' ? { authMode: body.authMode as UpstreamAuthMode | null } : {}),
        ...(body.apiKey === null || typeof body.apiKey === 'string' ? { apiKey: body.apiKey as string | null } : {}),
        ...(body.secretHeaders === null || (body.secretHeaders && typeof body.secretHeaders === 'object')
          ? { secretHeaders: body.secretHeaders as Record<string, string> | null }
          : {}),
        ...(body.config === null || (body.config && typeof body.config === 'object')
          ? { config: body.config as LocalAccountRecord['config'] | null }
          : {}),
        ...(typeof body.clearCooldown === 'boolean' ? { clearCooldown: body.clearCooldown } : {}),
        ...(typeof body.recover === 'boolean' ? { recover: body.recover } : {}),
      });
      if (
        updated.status === 'ready'
        && (body.recover === true || body.clearCooldown === true || body.apiKey !== undefined || body.baseUrl !== undefined || body.secretHeaders !== undefined)
      ) {
        ctx.modelCatalog?.recordRuntimeHealthy(updated.engine);
      }
      ctx.send(res, 200, { account: updated, engine: buildEngineFullView(ctx, updated.engine) });
    } catch (error) {
      sendErr(error);
    }
    return true;
  }

  // DELETE /api/v1/cockpit/accounts/:accountId
  const accountDeleteMatch = /^\/api\/v1\/cockpit\/accounts\/([^/]+)$/.exec(path);
  if (accountDeleteMatch && method === 'DELETE') {
    const accountId = decodeURIComponent(accountDeleteMatch[1]);
    try {
      const current = ctx.engineAccounts.requireAccount(accountId);
      const activeLogin = ctx.authManager.listActiveLogins().some(
        l => l.accountId === accountId && (l.status === 'pending' || l.status === 'waiting_browser'),
      );
      if (activeLogin || ctx.executor.usesAccount(accountId) || ctx.modelCatalog?.isAccountRefreshing(current.engine, accountId)) {
        throw new EngineAccountError(409, '账号正在登录、运行或刷新，请稍后再删除');
      }
      const resDel = ctx.engineAccounts.deleteAccount(accountId);
      cleanupAccountIsolationDir(ctx.dataDir, current.engine, current.credentialSlot ?? accountId);
      ctx.send(res, 200, { ...resDel, engine: buildEngineFullView(ctx, current.engine) });
    } catch (error) {
      sendErr(error);
    }
    return true;
  }

  const confirmation = /^\/api\/v1\/cockpit\/sessions\/([^/]+)\/confirm-rotation$/.exec(path);
  if (confirmation && method === 'POST') {
    try {
      const stage = ctx.store.getStageTask(decodeURIComponent(confirmation[1]));
      const item = stage && ctx.store.getWorkItem(stage.workItemId);
      const { attempt } = await ctx.readJsonBody(req);
      if (!stage || !item || item.template !== 'session' || !ctx.confirmRotation || attempt !== stage.attempts) throw new EngineAccountError(409, '会话状态已变化，请刷新');
      await ctx.confirmRotation(stage, item, stage.attempts);
      ctx.send(res, 202, { queued: true });
    } catch (error) { sendErr(error); }
    return true;
  }

  // POST /api/v1/cockpit/sessions/:stageId/switch-account
  const switchAccountMatch = /^\/api\/v1\/cockpit\/sessions\/([^/]+)\/switch-account$/.exec(path);
  if (switchAccountMatch && method === 'POST') {
    const stageId = decodeURIComponent(switchAccountMatch[1]);
    try {
      const body = await ctx.readJsonBody(req);
      const accountId = typeof body.accountId === 'string' ? body.accountId.trim() : '';
      const pinToSession = body.pinToSession === true;
      if (!accountId) {
        ctx.send(res, 400, { error: '请选择目标账号' });
        return true;
      }
      const runSwitch = async () => {
        const stage = ctx.store.getStageTask(stageId);
        if (!stage) {
          ctx.send(res, 404, { error: '阶段不存在' });
          return;
        }
        const workItem = ctx.store.getWorkItem(stage.workItemId);
        if (!workItem || workItem.template !== 'session') {
          ctx.send(res, 409, { error: '仅本机驾驶舱会话支持切换账号' });
          return;
        }
        const acct = ctx.engineAccounts.requireAccount(accountId);
        const engine = ctx.executor.sessionEngine(stage) ?? ctx.engineForAgent?.(stage.agentId ?? workItem.requestedAgents?.develop ?? '');
        if (workItem.archivedAt || !engine || engine !== acct.engine) throw new EngineAccountError(409, '会话已归档或目标账号与当前引擎不匹配');
        const eligible = ctx.accountPool.pickAccount({ engine, projectId: workItem.projectId, sessionAccountId: acct.id, sessionAccountPinned: true });
        if (eligible.kind === 'none') throw new EngineAccountError(409, eligible.reason);
        ctx.store.updateWorkItemAccount(workItem.id, acct.id, pinToSession, ctx.actor);
        const retiredActive = ctx.executor.retireSessionForAccountSwitch(stage, acct.id, acct.label, pinToSession);
        ctx.send(res, 200, {
          switched: true,
          workItemId: workItem.id,
          stageId: stage.id,
          account: {
            id: acct.id,
            label: acct.label,
            ...(acct.accountLabel ? { accountLabel: acct.accountLabel } : {}),
            ...(acct.routeLabel ? { routeLabel: acct.routeLabel } : {}),
            pinned: pinToSession,
          },
          retiredActive,
        });
      };
      await (ctx.withStageLock ? ctx.withStageLock(stageId, runSwitch) : runSwitch());
    } catch (error) {
      sendErr(error);
    }
    return true;
  }

  return false;
}
