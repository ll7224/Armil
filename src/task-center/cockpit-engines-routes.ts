/**
 * 驾驶舱引擎扫描、多账号池与原地切号 HTTP 薄路由适配层（AP-03 / AP-04）。
 *
 * 严格遵循 CQRS 与职责分层：
 * - 全部纯读视图投影交由 `engine-view-projector.ts`（编译期仅持有只读 `EngineRegistryReader`）；
 * - 全部扫描、只读版本检查、安装与升级收敛交由 `EngineLifecycleCoordinator`；
 * - 本文件仅做路由匹配、参数校验、错误映射与 `asOfSeq` 响应封装。
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  BUILTIN_COCKPIT_ENGINES,
  EngineAccountError,
  validateCommandArray,
  validateEnvRecord,
  type EngineAccountRegistry,
  type LocalAccountRecord,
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
import type { CliInstallManager } from './cli-installer.js';
import type { CliUpdateManager } from './cli-updater.js';
import { EngineLifecycleCoordinator } from './engine-lifecycle-coordinator.js';
import {
  buildAllEnginesFullView,
  buildCockpitCatalogView,
  buildEngineFullView,
  enrichCockpitEngineStatus,
  type CockpitAccountView,
  type CockpitCatalogItemView,
  type CockpitEngineFullView,
} from './engine-view-projector.js';
import {
  getBuiltinAgentSpec,
  isValidEngineId,
  type AcpRegistrySyncService,
} from './engines/index.js';
import { CollaborationPresetError, type CollaborationPresetStore } from './collaboration-presets.js';

export {
  buildAllEnginesFullView,
  buildCockpitCatalogView,
  buildEngineFullView,
  enrichCockpitEngineStatus,
  type CockpitAccountView,
  type CockpitCatalogItemView,
  type CockpitEngineFullView,
};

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
  registrySync?: AcpRegistrySyncService;
  cliInstaller?: CliInstallManager;
  cliUpdater?: CliUpdateManager;
  engineCoordinator?: EngineLifecycleCoordinator;
  collaborationPresets?: CollaborationPresetStore;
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

/** 运行一次全量或子集扫描并经原子批量事务同步写入 EngineAccountRegistry（无语义变化时不写库、不广播 SSE） */
export async function runScanAndSyncRegistry(
  ctx: Pick<CockpitEnginesRouteContext, 'engineAccounts' | 'cliScanner' | 'modelCatalog'>,
  options: { engines?: readonly SessionModelEngine[]; force?: boolean; autoToggleIfUnconfigured?: boolean } = {},
): Promise<CliScanEntry[]> {
  const defaultEngines = ctx.engineAccounts.listEngines().map(e => e.engine);
  const targetEngines = options.engines?.length ? options.engines : (defaultEngines.length ? defaultEngines : BUILTIN_COCKPIT_ENGINES);
  const entries = await ctx.cliScanner.scan(targetEngines, { force: options.force });
  ctx.engineAccounts.syncScanResults(
    entries.map(entry => ({
      engine: entry.engine,
      installed: entry.installed,
      selectedPath: entry.selectedPath,
      version: entry.version,
      hostAuthDetected: entry.hostAuthDetected,
    })),
    { autoToggleIfUnconfigured: options.autoToggleIfUnconfigured },
  );
  ctx.modelCatalog?.updateMonitoredEngines(ctx.engineAccounts.enabledEngines());
  return entries;
}

function getCoordinator(ctx: CockpitEnginesRouteContext): EngineLifecycleCoordinator | undefined {
  if (ctx.engineCoordinator) return ctx.engineCoordinator;
  if (!ctx.cliUpdater) return undefined;
  return new EngineLifecycleCoordinator({
    engineAccounts: ctx.engineAccounts,
    cliScanner: ctx.cliScanner,
    cliUpdater: ctx.cliUpdater,
    cliInstaller: ctx.cliInstaller,
    modelCatalog: ctx.modelCatalog,
    executor: ctx.executor,
    store: ctx.store,
    backgroundUpdateIntervalMs: 0,
    warmUpdatesOnStart: false,
  });
}

/** 处理引擎/账号/登录/原地切号路由；命中返回 true，未命中返回 false */
export async function handleCockpitEnginesRoute(
  req: IncomingMessage,
  res: ServerResponse,
  path: string,
  method: string,
  ctx: CockpitEnginesRouteContext,
): Promise<boolean> {
  const asOfSeq = () => ctx.store.latestEventSeq();
  const updatesCheckedAt = () => ctx.cliUpdater?.getLastCheckedAt?.();

  const sendErr = (error: unknown) => {
    if (error instanceof EngineAccountError || error instanceof CollaborationPresetError) {
      ctx.send(res, error.status, { error: error.message });
      return;
    }
    ctx.send(res, 400, { error: (error as Error)?.message ?? '操作失败' });
  };

  const resolveKnownEngine = (engine: string, autoMaterializePreset = false): boolean => {
    if (!isValidEngineId(engine)) return false;
    if (ctx.engineAccounts.hasEngine(engine)) return true;
    if (autoMaterializePreset && getBuiltinAgentSpec(engine)) {
      const fast = ctx.cliScanner.scanOneFast(getBuiltinAgentSpec(engine)!);
      ctx.engineAccounts.syncScanResults([{
        engine,
        installed: fast.installed,
        selectedPath: fast.selectedPath,
        hostAuthDetected: fast.hostAuthDetected,
      }]);
      return true;
    }
    return false;
  };

  // GET /api/v1/cockpit/catalog (Tier 1 零子进程极速发现目录 + ACP Registry 缓存)
  if (path === '/api/v1/cockpit/catalog' && method === 'GET') {
    ctx.send(res, 200, { ...buildCockpitCatalogView(ctx), asOfSeq: asOfSeq() });
    return true;
  }

  // POST /api/v1/cockpit/catalog/registry/sync (手动只读同步官方 ACP Registry)
  if (path === '/api/v1/cockpit/catalog/registry/sync' && method === 'POST') {
    if (!ctx.registrySync) {
      ctx.send(res, 409, { error: '当前核心未启用 ACP Registry 同步服务' });
      return true;
    }
    try {
      const state = await ctx.registrySync.syncNow();
      ctx.send(res, 200, state);
    } catch (error) {
      sendErr(error);
    }
    return true;
  }

  // GET / POST / PATCH / DELETE /api/v1/cockpit/collaboration-presets
  if (path === '/api/v1/cockpit/collaboration-presets' && method === 'GET') {
    const presets = ctx.collaborationPresets?.listPresets() ?? [];
    ctx.send(res, 200, { presets });
    return true;
  }
  if (path === '/api/v1/cockpit/collaboration-presets' && method === 'POST') {
    if (!ctx.collaborationPresets) {
      ctx.send(res, 409, { error: '当前核心未启用协作预设存储' });
      return true;
    }
    try {
      const body = await ctx.readJsonBody(req);
      const preset = ctx.collaborationPresets.createPreset({
        ...(typeof body.id === 'string' && body.id.trim() ? { id: body.id.trim() } : {}),
        name: typeof body.name === 'string' ? body.name : '',
        ...(typeof body.description === 'string' ? { description: body.description } : {}),
        ...(typeof body.primaryEngine === 'string' ? { primaryEngine: body.primaryEngine } : {}),
        ...(body.strategy === 'auto' || body.strategy === 'verify' || body.strategy === 'dual_review' ? { strategy: body.strategy } : {}),
        ...(body.defaultScope === 'turn' || body.defaultScope === 'session' ? { defaultScope: body.defaultScope } : {}),
        slots: Array.isArray(body.slots) ? body.slots as import('./collaboration-presets.js').CollaborationPresetSlot[] : [],
        ...(typeof body.sortOrder === 'number' ? { sortOrder: body.sortOrder } : {}),
      });
      ctx.send(res, 201, { preset, presets: ctx.collaborationPresets.listPresets() });
    } catch (error) {
      sendErr(error);
    }
    return true;
  }
  const collabPresetMatch = /^\/api\/v1\/cockpit\/collaboration-presets\/([^/]+)$/.exec(path);
  if (collabPresetMatch && method === 'PATCH') {
    if (!ctx.collaborationPresets) {
      ctx.send(res, 409, { error: '当前核心未启用协作预设存储' });
      return true;
    }
    const id = decodeURIComponent(collabPresetMatch[1]);
    try {
      const body = await ctx.readJsonBody(req);
      const preset = ctx.collaborationPresets.updatePreset(id, {
        ...(typeof body.name === 'string' ? { name: body.name } : {}),
        ...(typeof body.description === 'string' ? { description: body.description } : {}),
        ...(typeof body.primaryEngine === 'string' ? { primaryEngine: body.primaryEngine } : {}),
        ...(body.strategy === 'auto' || body.strategy === 'verify' || body.strategy === 'dual_review' ? { strategy: body.strategy } : {}),
        ...(body.defaultScope === 'turn' || body.defaultScope === 'session' ? { defaultScope: body.defaultScope } : {}),
        ...(Array.isArray(body.slots) ? { slots: body.slots as import('./collaboration-presets.js').CollaborationPresetSlot[] } : {}),
        ...(typeof body.sortOrder === 'number' ? { sortOrder: body.sortOrder } : {}),
      });
      ctx.send(res, 200, { preset, presets: ctx.collaborationPresets.listPresets() });
    } catch (error) {
      sendErr(error);
    }
    return true;
  }
  if (collabPresetMatch && method === 'DELETE') {
    if (!ctx.collaborationPresets) {
      ctx.send(res, 409, { error: '当前核心未启用协作预设存储' });
      return true;
    }
    const id = decodeURIComponent(collabPresetMatch[1]);
    try {
      const deleted = ctx.collaborationPresets.deletePreset(id);
      ctx.send(res, 200, { ...deleted, presets: ctx.collaborationPresets.listPresets() });
    } catch (error) {
      sendErr(error);
    }
    return true;
  }

  // GET /api/v1/cockpit/engines (纯读快照 + asOfSeq + updatesCheckedAt)
  if (path === '/api/v1/cockpit/engines' && method === 'GET') {
    const checkedAt = updatesCheckedAt();
    ctx.send(res, 200, {
      engines: buildAllEnginesFullView(ctx),
      asOfSeq: asOfSeq(),
      ...(checkedAt ? { updatesCheckedAt: checkedAt } : {}),
    });
    return true;
  }

  // POST /api/v1/cockpit/engines/scan (显式本机扫描命令，经原子批量同步，无变更时不发事件)
  if (path === '/api/v1/cockpit/engines/scan' && method === 'POST') {
    try {
      const body = await ctx.readJsonBody(req);
      const rawEngines = Array.isArray(body.engines)
        ? body.engines.filter((e): e is SessionModelEngine => typeof e === 'string' && isValidEngineId(e) && (ctx.engineAccounts.hasEngine(e) || Boolean(getBuiltinAgentSpec(e))))
        : undefined;
      let targetEngines = rawEngines;
      if (!targetEngines?.length) {
        const registeredIds = ctx.engineAccounts.listEngines().map(e => e.engine);
        const fastInstalledIds = ctx.cliScanner
          .scanFast(ctx.engineAccounts.catalog.listAll())
          .filter(entry => entry.installed)
          .map(entry => entry.engine);
        targetEngines = [...new Set([...registeredIds, ...fastInstalledIds])];
      }
      const coordinator = getCoordinator(ctx);
      const scan = coordinator
        ? await coordinator.scanEngines({ ...(targetEngines?.length ? { engines: targetEngines } : {}), force: true })
        : await runScanAndSyncRegistry(ctx, { ...(targetEngines?.length ? { engines: targetEngines } : {}), force: true });
      ctx.send(res, 200, { scan, engines: buildAllEnginesFullView(ctx), asOfSeq: asOfSeq() });
    } catch (error) {
      sendErr(error);
    }
    return true;
  }

  // PUT /api/v1/cockpit/engines/order
  if (path === '/api/v1/cockpit/engines/order' && method === 'PUT') {
    try {
      const body = await ctx.readJsonBody(req);
      const engineIds = Array.isArray(body.engineIds) ? body.engineIds.map(String) : [];
      ctx.engineAccounts.reorderEngines(engineIds);
      ctx.send(res, 200, { engines: buildAllEnginesFullView(ctx), asOfSeq: asOfSeq() });
    } catch (error) {
      sendErr(error);
    }
    return true;
  }

  // POST /api/v1/cockpit/engines/custom
  if (path === '/api/v1/cockpit/engines/custom' && method === 'POST') {
    try {
      const body = await ctx.readJsonBody(req);
      const protocol = body.protocol === 'pi-rpc' ? 'pi-rpc' : body.protocol === 'acp' ? 'acp' : undefined;
      if (!protocol) throw new EngineAccountError(400, '自定义引擎仅支持 acp 或 pi-rpc 协议');
      const created = ctx.engineAccounts.createCustomEngine({
        ...(typeof body.engine === 'string' && body.engine.trim() ? { engine: body.engine.trim() } : {}),
        displayName: typeof body.displayName === 'string' ? body.displayName : '',
        protocol,
        command: Array.isArray(body.command) ? body.command.map(String) : [],
        ...(body.env && typeof body.env === 'object' && !Array.isArray(body.env)
          ? { env: body.env as Record<string, string> }
          : {}),
        ...(typeof body.defaultModel === 'string' && body.defaultModel.trim() ? { defaultModel: body.defaultModel.trim() } : {}),
        ...(typeof body.enabled === 'boolean' ? { enabled: body.enabled } : {}),
        spec: {
          ...(typeof body.shortName === 'string' && body.shortName.trim() ? { shortName: body.shortName.trim() } : {}),
          ...(typeof body.iconKey === 'string' && body.iconKey.trim() ? { iconKey: body.iconKey.trim() } : {}),
        },
      });
      ctx.modelCatalog?.updateMonitoredEngines(ctx.engineAccounts.enabledEngines());
      ctx.send(res, 201, { engine: buildEngineFullView(ctx, created.engine), engines: buildAllEnginesFullView(ctx), asOfSeq: asOfSeq() });
    } catch (error) {
      sendErr(error);
    }
    return true;
  }

  // POST /api/v1/cockpit/engines/probe-custom
  if (path === '/api/v1/cockpit/engines/probe-custom' && method === 'POST') {
    try {
      const body = await ctx.readJsonBody(req);
      const command = validateCommandArray(Array.isArray(body.command) ? body.command as string[] : []);
      const env = body.env !== undefined
        ? (body.env && typeof body.env === 'object' && !Array.isArray(body.env)
          ? validateEnvRecord(body.env as Record<string, string>)
          : (() => { throw new EngineAccountError(400, '自定义环境变量格式无效'); })())
        : undefined;
      const protocol = body.protocol === 'pi-rpc' ? 'pi-rpc' : 'acp';
      const result = await ctx.cliScanner.testCommand('custom:probe', command, env, {
        handshakeProbe: body.handshakeProbe !== false,
        protocol,
      });
      ctx.send(res, 200, result);
    } catch (error) {
      sendErr(error);
    }
    return true;
  }

  // PATCH /api/v1/cockpit/engines/:engine/model-prefs
  const modelPrefsMatch = /^\/api\/v1\/cockpit\/engines\/([^/]+)\/model-prefs$/.exec(path);
  if (modelPrefsMatch && method === 'PATCH') {
    const engine = decodeURIComponent(modelPrefsMatch[1]);
    if (!resolveKnownEngine(engine, true)) {
      ctx.send(res, 404, { error: `不支持的引擎：${engine}` });
      return true;
    }
    try {
      const body = await ctx.readJsonBody(req);
      const prefs = body === null || Object.keys(body).length === 0
        ? null
        : {
          ...(typeof body.defaultModel === 'string' ? { defaultModel: body.defaultModel } : {}),
          ...(Array.isArray(body.customModels) ? { customModels: body.customModels.map(String) } : {}),
          ...(Array.isArray(body.hiddenModels) ? { hiddenModels: body.hiddenModels.map(String) } : {}),
          ...(Array.isArray(body.modelOrder) ? { modelOrder: body.modelOrder.map(String) } : {}),
        };
      ctx.engineAccounts.updateModelPrefs(engine, prefs);
      ctx.send(res, 200, { engine: buildEngineFullView(ctx, engine), engines: buildAllEnginesFullView(ctx), asOfSeq: asOfSeq() });
    } catch (error) {
      sendErr(error);
    }
    return true;
  }

  // DELETE /api/v1/cockpit/engines/:engine (仅自定义引擎)
  const engineDeleteMatch = /^\/api\/v1\/cockpit\/engines\/([^/]+)$/.exec(path);
  if (engineDeleteMatch && method === 'DELETE') {
    const engine = decodeURIComponent(engineDeleteMatch[1]);
    try {
      const current = ctx.engineAccounts.getEngine(engine);
      const accountsBefore = ctx.engineAccounts.listAccounts(engine);
      const activeLogin = ctx.authManager.listActiveLogins().some(
        l => l.engine === engine && (l.status === 'pending' || l.status === 'waiting_browser'),
      );
      if (
        activeLogin
        || ctx.executor.usesEngine?.(engine)
        || accountsBefore.some(a => ctx.executor.usesAccount(a.id) || ctx.modelCatalog?.isAccountRefreshing(engine, a.id))
      ) {
        throw new EngineAccountError(409, `引擎「${current.displayName}」正有运行中或刷新中的会话，请先停止后再删除`);
      }
      const deleted = ctx.engineAccounts.deleteCustomEngine(engine);
      for (const acct of accountsBefore) {
        if (acct.kind === 'host_default') continue;
        try {
          cleanupAccountIsolationDir(ctx.dataDir, engine, acct.credentialSlot ?? acct.id);
        } catch { /* best-effort */ }
      }
      ctx.modelCatalog?.updateMonitoredEngines(ctx.engineAccounts.enabledEngines());
      ctx.send(res, 200, { ...deleted, engines: buildAllEnginesFullView(ctx), asOfSeq: asOfSeq() });
    } catch (error) {
      sendErr(error);
    }
    return true;
  }

  // PATCH /api/v1/cockpit/engines/:engine
  const enginePatchMatch = /^\/api\/v1\/cockpit\/engines\/([^/]+)$/.exec(path);
  if (enginePatchMatch && method === 'PATCH') {
    const engine = decodeURIComponent(enginePatchMatch[1]);
    if (!resolveKnownEngine(engine, true)) {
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
      ctx.send(res, 200, { engine: buildEngineFullView(ctx, engine), engines: buildAllEnginesFullView(ctx), asOfSeq: asOfSeq() });
    } catch (error) {
      sendErr(error);
    }
    return true;
  }

  // POST /api/v1/cockpit/engines/:engine/test
  const engineTestMatch = /^\/api\/v1\/cockpit\/engines\/([^/]+)\/test$/.exec(path);
  if (engineTestMatch && method === 'POST') {
    const engine = decodeURIComponent(engineTestMatch[1]);
    if (!resolveKnownEngine(engine, true)) {
      ctx.send(res, 404, { error: `不支持的引擎：${engine}` });
      return true;
    }
    try {
      const body = await ctx.readJsonBody(req);
      const spec = ctx.engineAccounts.catalog.get(engine);
      const defaultBin = spec?.detect.binaries[0] ?? engine;
      const customCommand = body.customCommand !== undefined
        ? validateCommandArray(Array.isArray(body.customCommand) ? body.customCommand as string[] : [])
        : ctx.engineAccounts.effectiveCommand(engine)
          ?? [defaultBin, ...(spec?.launch.defaultArgs ?? [])];
      const customEnv = body.customEnv !== undefined
        ? (body.customEnv && typeof body.customEnv === 'object' && !Array.isArray(body.customEnv)
          ? validateEnvRecord(body.customEnv as Record<string, string>)
          : (() => { throw new EngineAccountError(400, '自定义环境变量格式无效'); })())
        : ctx.engineAccounts.runtimeEngineEnv(engine);
      const result = await ctx.cliScanner.testCommand(engine, customCommand, customEnv, {
        handshakeProbe: body.handshakeProbe === true,
      });
      ctx.send(res, 200, result);
    } catch (error) {
      sendErr(error);
    }
    return true;
  }

  // POST /api/v1/cockpit/engines/:engine/accounts  (relay / api_key / env_profile add or dryRun test)
  const addAccountMatch = /^\/api\/v1\/cockpit\/engines\/([^/]+)\/accounts$/.exec(path);
  if (addAccountMatch && method === 'POST') {
    const engine = decodeURIComponent(addAccountMatch[1]);
    if (!resolveKnownEngine(engine, true)) {
      ctx.send(res, 404, { error: `不支持的引擎：${engine}` });
      return true;
    }
    try {
      const body = await ctx.readJsonBody(req);
      const kind = body.kind === 'api_key'
        ? 'api_key'
        : body.kind === 'relay'
          ? 'relay'
          : body.kind === 'env_profile'
            ? 'env_profile'
            : undefined;
      if (!kind) {
        ctx.send(res, 400, { error: '添加非 OAuth 账号时 kind 须为 relay、api_key 或 env_profile' });
        return true;
      }
      if (body.dryRun === true) {
        const probe = await ctx.authManager.testRelayConfig({
          engine,
          baseUrl: typeof body.baseUrl === 'string' ? body.baseUrl : undefined,
          apiKey: typeof body.apiKey === 'string' ? body.apiKey : undefined,
          authMode: typeof body.authMode === 'string' ? body.authMode as UpstreamAuthMode : undefined,
          headers: { ...(body.headers as Record<string, string> | undefined), ...(body.secretHeaders as Record<string, string> | undefined) },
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
        secretHeaders: { ...(body.headers as Record<string, string> | undefined), ...(body.secretHeaders as Record<string, string> | undefined) },
        ...(body.config && typeof body.config === 'object' ? { config: body.config as LocalAccountRecord['config'] } : {}),
        ...(typeof body.routeLabel === 'string' ? { routeLabel: body.routeLabel } : {}),
      });
      ctx.send(res, 200, { account: created, engine: buildEngineFullView(ctx, engine), asOfSeq: asOfSeq() });
    } catch (error) {
      sendErr(error);
    }
    return true;
  }

  // POST /api/v1/cockpit/engines/:engine/accounts/login/start
  const loginStartMatch = /^\/api\/v1\/cockpit\/engines\/([^/]+)\/accounts\/login\/start$/.exec(path);
  if (loginStartMatch && method === 'POST') {
    const engine = decodeURIComponent(loginStartMatch[1]);
    if (!resolveKnownEngine(engine)) {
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

  // POST /api/v1/cockpit/engines/check-updates (纯只读远端版本检查：严禁写库、严禁广播 SSE)
  if (path === '/api/v1/cockpit/engines/check-updates' && method === 'POST') {
    const coordinator = getCoordinator(ctx);
    if (!coordinator) {
      ctx.send(res, 409, { error: '当前核心未启用 CLI 更新检查服务' });
      return true;
    }
    try {
      const body = await ctx.readJsonBody(req);
      const force = body.force === true;
      const requestedEngines = Array.isArray(body.engines)
        ? body.engines.filter((e): e is SessionModelEngine => typeof e === 'string' && isValidEngineId(e) && ctx.engineAccounts.hasEngine(e))
        : undefined;
      const { updates, checkedAt } = await coordinator.checkUpdates({
        ...(requestedEngines?.length ? { engines: requestedEngines } : {}),
        force,
      });
      ctx.send(res, 200, {
        updates,
        engines: buildAllEnginesFullView(ctx),
        asOfSeq: asOfSeq(),
        ...(checkedAt ? { checkedAt, updatesCheckedAt: checkedAt } : {}),
      });
    } catch (error) {
      sendErr(error);
    }
    return true;
  }

  // POST /api/v1/cockpit/engines/:engine/upgrade (受控白名单 CLI 升级 + 单路径收敛)
  const engineUpgradeMatch = /^\/api\/v1\/cockpit\/engines\/([^/]+)\/upgrade$/.exec(path);
  if (engineUpgradeMatch && method === 'POST') {
    const coordinator = getCoordinator(ctx);
    if (!ctx.cliInstaller || !coordinator) {
      ctx.send(res, 409, { error: '当前核心未启用应用内 CLI 升级服务' });
      return true;
    }
    const engine = decodeURIComponent(engineUpgradeMatch[1]);
    if (!resolveKnownEngine(engine, true)) {
      ctx.send(res, 404, { error: `不支持的引擎：${engine}` });
      return true;
    }
    try {
      const install = await coordinator.startUpgrade(engine);
      ctx.send(res, 202, { install });
    } catch (error) {
      sendErr(error);
    }
    return true;
  }

  // POST /api/v1/cockpit/engines/:engine/install (受控白名单 CLI 安装 + 单路径收敛)
  const engineInstallMatch = /^\/api\/v1\/cockpit\/engines\/([^/]+)\/install$/.exec(path);
  if (engineInstallMatch && method === 'POST') {
    const coordinator = getCoordinator(ctx);
    if (!ctx.cliInstaller || !coordinator) {
      ctx.send(res, 409, { error: '当前核心未启用应用内 CLI 安装服务' });
      return true;
    }
    const engine = decodeURIComponent(engineInstallMatch[1]);
    try {
      const install = coordinator.startInstall(engine);
      ctx.send(res, 202, { install });
    } catch (error) {
      sendErr(error);
    }
    return true;
  }

  // GET /api/v1/cockpit/installs/:installId
  const installGetMatch = /^\/api\/v1\/cockpit\/installs\/([^/]+)$/.exec(path);
  if (installGetMatch && method === 'GET') {
    if (!ctx.cliInstaller) {
      ctx.send(res, 409, { error: '当前核心未启用应用内 CLI 安装服务' });
      return true;
    }
    const installId = decodeURIComponent(installGetMatch[1]);
    const install = ctx.cliInstaller.getSession(installId);
    if (!install) {
      ctx.send(res, 404, { error: `安装会话不存在：${installId}` });
      return true;
    }
    ctx.send(res, 200, {
      install,
      ...(install.status === 'succeeded' ? { engines: buildAllEnginesFullView(ctx), asOfSeq: asOfSeq() } : {}),
    });
    return true;
  }

  // POST /api/v1/cockpit/installs/:installId/cancel
  const installCancelMatch = /^\/api\/v1\/cockpit\/installs\/([^/]+)\/cancel$/.exec(path);
  if (installCancelMatch && method === 'POST') {
    if (!ctx.cliInstaller) {
      ctx.send(res, 409, { error: '当前核心未启用应用内 CLI 安装服务' });
      return true;
    }
    const installId = decodeURIComponent(installCancelMatch[1]);
    try {
      const install = ctx.cliInstaller.cancelInstall(installId);
      ctx.send(res, 200, { install });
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
    if (!resolveKnownEngine(engine)) {
      ctx.send(res, 404, { error: `不支持的引擎：${engine}` });
      return true;
    }
    try {
      const body = await ctx.readJsonBody(req);
      const accountIds = Array.isArray(body.accountIds) ? body.accountIds.map(String) : [];
      ctx.engineAccounts.reorderAccounts(engine, accountIds);
      ctx.send(res, 200, { engine: buildEngineFullView(ctx, engine), asOfSeq: asOfSeq() });
    } catch (error) {
      sendErr(error);
    }
    return true;
  }

  // POST /api/v1/cockpit/engines/:engine/accounts/refresh  (on-demand serial probe)
  const refreshAccountsMatch = /^\/api\/v1\/cockpit\/engines\/([^/]+)\/accounts\/refresh$/.exec(path);
  if (refreshAccountsMatch && method === 'POST') {
    const engine = decodeURIComponent(refreshAccountsMatch[1]);
    if (!resolveKnownEngine(engine)) {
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
      ctx.send(res, 200, { engine: buildEngineFullView(ctx, engine), asOfSeq: asOfSeq() });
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
    if (!resolveKnownEngine(engine)) {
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
        asOfSeq: asOfSeq(),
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
      ctx.send(res, 200, { account: updated, engine: buildEngineFullView(ctx, updated.engine), asOfSeq: asOfSeq() });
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
      ctx.send(res, 200, { ...resDel, engine: buildEngineFullView(ctx, current.engine), asOfSeq: asOfSeq() });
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
