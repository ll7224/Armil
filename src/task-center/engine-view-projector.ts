/**
 * 驾驶舱引擎与目录纯读投影器（EngineViewProjector，编译期 CQRS 读边界）。
 *
 * 架构不变量：
 * - 仅持有只读接口 `EngineRegistryReader`，编译期无法触及任何 SQLite 写入或 SSE 广播方法；
 * - 实时组合 SQLite 配置摘要 + CliScanner 内存探测快照 + RemoteVersionCache 远端事实（实时推导本机升级方案）+ CliInstallManager 活跃会话；
 * - 统一附加 `asOfSeq`（当前事件序号）供前端做单调代际去重与防旧响应倒灌。
 */
import type { EngineRegistryReader, LocalAccountRecord, LocalEngineRecord } from './engine-account-registry.js';
import { installHintForEngine, type CliScanEntry, type CliScanner, type CliVersionProbeStatus } from './cli-scanner.js';
import type { AccountPoolSelector } from './account-pool.js';
import type { LocalModelCatalog, SessionModelEngine } from './session-model.js';
import type { LocalSkillCatalog } from './session-skills.js';
import type { LocalStageExecutor } from './local-executor.js';
import type { ModelPrice, ProjectConfig } from './config.js';
import {
  detectInstallPrereq,
  type CliInstallManager,
  type CliInstallSessionView,
  type InstallPrereqStatus,
} from './cli-installer.js';
import type { CliUpdateCheckResult, CliUpdateManager } from './cli-updater.js';
import { collectAccountUsageSummaries, type CockpitAccountUsageSummary } from './account-usage.js';
import type {
  AcpRegistryCacheState,
  AcpRegistrySyncService,
  EngineCapabilities,
  EngineCategory,
  EngineModelPreferences,
  EngineProtocol,
  SafetyTier,
} from './engines/index.js';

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
  protocol: EngineProtocol;
  displayName: string;
  shortName: string;
  iconKey: string;
  category: EngineCategory;
  sortOrder: number;
  safetyTier: SafetyTier;
  capabilities: EngineCapabilities;
  modelPrefs?: EngineModelPreferences;
  enabled: boolean;
  installed: boolean;
  selectedPath?: string;
  version?: string;
  versionProbe?: CliVersionProbeStatus;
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
  authHint?: { command?: string; note: string };
  poolSummary: ReturnType<EngineRegistryReader['poolSummary']>;
  failoverOrder?: string[];
  accounts: CockpitAccountView[];
  status: ReturnType<LocalModelCatalog['engineStatus']> | undefined;
  updateInfo?: CliUpdateCheckResult;
  activeInstall?: CliInstallSessionView;
}

export interface CockpitCatalogItemView {
  engine: SessionModelEngine;
  source: string;
  protocol: EngineProtocol;
  displayName: string;
  shortName: string;
  vendor: string;
  category: EngineCategory;
  iconKey: string;
  docsUrl: string;
  installHint: CliScanEntry['installHint'];
  installPrereq: InstallPrereqStatus;
  authHint?: { command?: string; note: string };
  registered: boolean;
  enabled: boolean;
  installed: boolean;
  selectedPath?: string;
  version?: string;
  suggestedCommand?: string[];
  hostAuthDetected: string;
  safetyTier: SafetyTier;
  capabilities: EngineCapabilities;
  activeInstall?: CliInstallSessionView;
}

export interface EngineProjectorContext {
  dataDir: string;
  engineAccounts: EngineRegistryReader;
  cliScanner: Pick<CliScanner, 'getCached' | 'scanFast'>;
  accountPool: Pick<AccountPoolSelector, 'failoverOrder'>;
  executor?: Pick<LocalStageExecutor, 'countActiveSessionsByAccount'>;
  modelCatalog?: Pick<LocalModelCatalog, 'accountCatalog' | 'isAccountRefreshing' | 'engineStatus'>;
  skillCatalog?: Pick<LocalSkillCatalog, 'engineSkillCounts'>;
  registrySync?: Pick<AcpRegistrySyncService, 'getCached'>;
  cliInstaller?: Pick<CliInstallManager, 'getActiveForEngine' | 'listActive'>;
  cliUpdater?: Pick<CliUpdateManager, 'getCached'> & Partial<Pick<CliUpdateManager, 'projectCached' | 'getLastCheckedAt'>>;
  pricing?: readonly ModelPrice[];
  defaultProject?: () => ProjectConfig | undefined;
  actor?: string;
}

function buildAccountView(
  acct: LocalAccountRecord,
  activeAccountId: string | undefined,
  modelCatalog?: EngineProjectorContext['modelCatalog'],
  usageSummary?: CockpitAccountUsageSummary,
  redactForDevice = false,
): CockpitAccountView {
  const catalog = modelCatalog?.accountCatalog(acct.engine, acct.id);
  const refreshing = modelCatalog?.isAccountRefreshing(acct.engine, acct.id);
  const base: LocalAccountRecord = redactForDevice
    ? (() => {
        const { credentialSlot: _slot, baseUrl: _url, config: _cfg, secretRef: _ref, ...safe } = acct;
        return safe;
      })()
    : acct;
  return {
    ...base,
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

function isDeviceActor(actor: string | undefined): boolean {
  return Boolean(actor?.startsWith('mobile:') || actor?.startsWith('desktop:'));
}

export function buildEngineFullView(
  ctx: EngineProjectorContext,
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
    activeSessionsByAccount: ctx.executor?.countActiveSessionsByAccount?.(),
    pricing: ctx.pricing,
  });
  const isDevice = isDeviceActor(ctx.actor);
  const accounts = rawAccounts.map(acct => buildAccountView(acct, activeAccountId, ctx.modelCatalog, usageMap.get(acct.id), isDevice));
  const installed = Boolean(scan?.installed || rec.lastDetectedPath || rec.customCommand?.length);
  const baseStatus = ctx.modelCatalog?.engineStatus(engine);
  const skillCounts = ctx.skillCatalog ? ctx.skillCatalog.engineSkillCounts(engine, ctx.defaultProject?.()) : undefined;
  const spec = ctx.engineAccounts.catalog.get(engine);
  const capabilities = ctx.engineAccounts.catalog.capabilitiesFor(engine);
  const selectedPath = scan?.selectedPath ?? rec.lastDetectedPath;
  const matchedCand = selectedPath
    ? scan?.candidates.find(c => c.path === selectedPath)
    : scan?.candidates[0];
  const resolvedVersion = scan?.version ?? rec.lastDetectedVersion ?? baseStatus?.version;
  const activeInstall = isDevice ? undefined : ctx.cliInstaller?.getActiveForEngine(engine);
  const hasCustomCommand = Boolean(rec.customCommand?.length);
  const rawUpdateInfo = ctx.cliUpdater?.projectCached
    ? ctx.cliUpdater.projectCached({
      engine,
      installed,
      ...(resolvedVersion ? { installedVersion: resolvedVersion } : {}),
      ...(selectedPath ? { selectedPath } : {}),
      ...(matchedCand?.realPath ? { realPath: matchedCand.realPath } : {}),
      ...(scan?.candidates.length ? { candidates: scan.candidates } : {}),
      hasCustomCommand,
    })
    : ctx.cliUpdater?.getCached(engine, {
      installedVersion: resolvedVersion,
      hasCustomCommand,
    });
  const updateInfo = rawUpdateInfo && isDevice
    ? {
      engine: rawUpdateInfo.engine,
      status: rawUpdateInfo.status,
      ...(rawUpdateInfo.installedVersion ? { installedVersion: rawUpdateInfo.installedVersion } : {}),
      ...(rawUpdateInfo.latestVersion ? { latestVersion: rawUpdateInfo.latestVersion } : {}),
      installOrigin: rawUpdateInfo.installOrigin,
      canUpgradeInApp: false,
      checkedAt: rawUpdateInfo.checkedAt,
    }
    : rawUpdateInfo;
  return {
    engine: rec.engine,
    kind: rec.kind,
    protocol: rec.protocol,
    displayName: rec.displayName,
    shortName: spec?.meta.shortName ?? rec.displayName,
    iconKey: spec?.meta.iconKey ?? 'custom',
    category: spec?.meta.category ?? 'custom',
    sortOrder: rec.sortOrder,
    safetyTier: capabilities.collaboration.safetyTier,
    capabilities,
    ...(rec.modelPrefs ? { modelPrefs: rec.modelPrefs } : {}),
    enabled: rec.enabled,
    installed,
    ...(!isDevice && selectedPath ? { selectedPath } : {}),
    ...(resolvedVersion ? { version: resolvedVersion } : {}),
    ...(scan?.versionProbe ? { versionProbe: scan.versionProbe } : {}),
    ...(!isDevice && rec.customCommand ? { customCommand: rec.customCommand } : {}),
    ...(!isDevice && rec.customEnv ? { customEnv: rec.customEnv } : {}),
    ...(activeAccountId ? { activeAccountId } : {}),
    rotationEnabled: rec.rotationEnabled,
    rotationStrategy: rec.rotationStrategy,
    ...(rec.rotationPreemptPercent !== undefined ? { rotationPreemptPercent: rec.rotationPreemptPercent } : {}),
    ...(rec.tosAcknowledgedAt ? { tosAcknowledgedAt: rec.tosAcknowledgedAt } : {}),
    ...(scan?.scannedAt ?? rec.lastScannedAt ? { lastScannedAt: scan?.scannedAt ?? rec.lastScannedAt } : {}),
    candidates: isDevice ? [] : (scan?.candidates ?? []),
    installHint: scan?.installHint ?? installHintForEngine(engine, ctx.engineAccounts.catalog),
    ...(spec?.meta.authHint ? { authHint: spec.meta.authHint } : {}),
    poolSummary: ctx.engineAccounts.poolSummary(engine),
    failoverOrder: ctx.accountPool.failoverOrder(engine).map(a => a.id),
    accounts,
    status: baseStatus ? { ...baseStatus, ...(skillCounts ?? {}) } : undefined,
    ...(updateInfo ? { updateInfo } : {}),
    ...(activeInstall ? { activeInstall } : {}),
  };
}

export function buildAllEnginesFullView(ctx: EngineProjectorContext): CockpitEngineFullView[] {
  const registered = ctx.engineAccounts.listEngines();
  const allAccounts = registered.flatMap(eng => ctx.engineAccounts.listAccounts(eng.engine));
  const usageMap = collectAccountUsageSummaries({
    dataDir: ctx.dataDir,
    accounts: allAccounts,
    activeSessionsByAccount: ctx.executor?.countActiveSessionsByAccount?.(),
    pricing: ctx.pricing,
  });
  return registered.map(eng => buildEngineFullView(ctx, eng.engine, usageMap));
}

export function buildCockpitCatalogView(
  ctx: Pick<EngineProjectorContext, 'engineAccounts' | 'cliScanner' | 'registrySync' | 'cliInstaller' | 'actor'>,
): {
  items: CockpitCatalogItemView[];
  scannedAt: string;
  registry?: AcpRegistryCacheState;
} {
  const isDevice = isDeviceActor(ctx.actor);
  const specs = ctx.engineAccounts.catalog.listAll();
  const registeredMap = new Map(ctx.engineAccounts.listEngines().map(e => [e.engine, e]));
  const fastResults = ctx.cliScanner.scanFast(specs);
  const fastByEngine = new Map(fastResults.map(r => [r.engine, r]));
  const scannedAt = fastResults[0]?.scannedAt ?? new Date().toISOString();
  const prereqCache = new Map<string, string | null>();
  const activeInstalls = isDevice ? new Map<string, CliInstallSessionView>() : new Map((ctx.cliInstaller?.listActive() ?? []).map(inst => [inst.engine, inst]));
  const items: CockpitCatalogItemView[] = specs.map(spec => {
    const reg = registeredMap.get(spec.id);
    const fast = fastByEngine.get(spec.id);
    const cached = ctx.cliScanner.getCached(spec.id);
    const installed = Boolean(fast?.installed || cached?.installed || reg?.lastDetectedPath || reg?.customCommand?.length);
    const selectedPath = fast?.selectedPath ?? cached?.selectedPath ?? reg?.lastDetectedPath;
    const version = cached?.version ?? reg?.lastDetectedVersion;
    const activeInstall = activeInstalls.get(spec.id);
    return {
      engine: spec.id,
      source: spec.source,
      protocol: spec.protocol,
      displayName: reg?.displayName ?? spec.meta.displayName,
      shortName: spec.meta.shortName,
      vendor: spec.meta.vendor,
      category: spec.meta.category,
      iconKey: spec.meta.iconKey,
      docsUrl: spec.meta.docsUrl,
      installHint: spec.meta.installHint,
      installPrereq: spec.meta.installHint.manualOnly
        ? { manager: 'cli', binary: 'manual', available: false, detail: '需按文档手动安装' }
        : detectInstallPrereq(spec.meta.installHint.command, process.env, prereqCache),
      ...(spec.meta.authHint ? { authHint: spec.meta.authHint } : {}),
      registered: Boolean(reg),
      enabled: Boolean(reg?.enabled),
      installed,
      ...(!isDevice && selectedPath ? { selectedPath } : {}),
      ...(version ? { version } : {}),
      ...(!isDevice && (fast?.suggestedCommand ?? cached?.suggestedCommand) ? { suggestedCommand: fast?.suggestedCommand ?? cached?.suggestedCommand } : {}),
      hostAuthDetected: fast?.hostAuthDetected ?? cached?.hostAuthDetected ?? 'none',
      safetyTier: spec.capabilities.collaboration.safetyTier,
      capabilities: spec.capabilities,
      ...(activeInstall ? { activeInstall } : {}),
    };
  });
  const registry = ctx.registrySync?.getCached();
  return { items, scannedAt, ...(registry ? { registry } : {}) };
}

/** 为 GET /api/v1/cockpit 里的每个引擎卡片补充池摘要、能力元数据、当前账号用量折算与快捷切号下拉预览 */
export function enrichCockpitEngineStatus<T extends { engine: SessionModelEngine }>(
  status: T,
  ctx?: Pick<EngineProjectorContext, 'engineAccounts' | 'cliScanner' | 'modelCatalog'> & {
    usageByAccount?: ReadonlyMap<string, CockpitAccountUsageSummary>;
  },
) {
  if (!ctx) return status;
  const rec = ctx.engineAccounts.hasEngine(status.engine) ? ctx.engineAccounts.getEngine(status.engine) : undefined;
  const spec = ctx.engineAccounts.catalog.get(status.engine);
  const capabilities = ctx.engineAccounts.catalog.capabilitiesFor(status.engine);
  const active = rec ? ctx.engineAccounts.getActiveAccount(status.engine) : undefined;
  const accounts = rec ? ctx.engineAccounts.listAccounts(status.engine) : [];
  const scan = ctx.cliScanner.getCached(status.engine);
  const activeCatalog = active ? ctx.modelCatalog?.accountCatalog(status.engine, active.id) : undefined;
  const activeUsage = active ? ctx.usageByAccount?.get(active.id) : undefined;
  return {
    ...status,
    displayName: rec?.displayName ?? spec?.meta.displayName ?? status.engine,
    shortName: spec?.meta.shortName ?? rec?.displayName ?? status.engine,
    iconKey: spec?.meta.iconKey ?? 'custom',
    protocol: rec?.protocol ?? spec?.protocol ?? 'acp',
    category: spec?.meta.category ?? 'custom',
    sortOrder: rec?.sortOrder ?? spec?.defaultSortOrder ?? 100,
    safetyTier: capabilities.collaboration.safetyTier,
    capabilities,
    ...(rec?.modelPrefs ? { modelPrefs: rec.modelPrefs } : {}),
    ...(active?.accountLabel ? { accountLabel: active.accountLabel } : {}),
    ...(active?.routeLabel ? { routeLabel: active.routeLabel } : {}),
    ...(activeCatalog?.quota ? { quota: activeCatalog.quota, quotaState: 'available' as const, quotaError: undefined } : activeCatalog?.quotaError ? { quotaError: activeCatalog.quotaError } : {}),
    ...(activeUsage ? { usageSummary: activeUsage } : {}),
    enabled: rec?.enabled ?? true,
    installed: Boolean(scan?.installed || rec?.lastDetectedPath || rec?.customCommand?.length),
    ...(active ? { activeAccountId: active.id, activeAccountName: active.label } : {}),
    ...(rec ? { poolSummary: ctx.engineAccounts.poolSummary(status.engine) } : {}),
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
