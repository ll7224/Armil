/**
 * 引擎生命周期统一编排器（EngineLifecycleCoordinator）。
 *
 * 架构职责与硬不变量：
 * 1. 挂入核心进程生命周期（`main.ts` start/stop），取代此前散落在 `http.ts` 与路由闭包里的惰性装配与重复收敛代码；
 * 2. 严格 CQRS：
 *    - `checkUpdates()` 是**纯只读命令**：绝不写 SQLite、绝不广播扫描事件、不触发 SSE 回路；
 *    - 后台冷启动扫描与低频远端版本刷新默认**严格跳过 `enabled = 0` 的禁用引擎**，兑现「禁用后后台不再扫描或探测该引擎」承诺；
 *    - 后台远端版本刷新仅在实际发生更新态跃迁（例如 `up-to-date` → `update-available`）时发出一条合并后的 `updates_checked` 事件；
 * 3. 按引擎粒度互斥锁串行化同引擎的 scan / install / upgrade 收敛，避免并发交错；
 * 4. 统一安装与升级后的单路径收敛（失效更新缓存 → 强制重扫并原子批量入库 → 必要时启用并回收旧版常驻进程 → 刷新远端更新态）。
 */
import {
  BUILTIN_COCKPIT_ENGINES,
  EngineAccountError,
  type EngineAccountRegistry,
} from './engine-account-registry.js';
import type { CliScanEntry, CliScanner } from './cli-scanner.js';
import type { CliInstallManager, CliInstallSessionView, CliInstallVerifyResult } from './cli-installer.js';
import {
  compareCliVersion,
  type CliUpdateCheckResult,
  type CliUpdateCheckTarget,
  type CliUpdateManager,
  type CliUpdateStatus,
} from './cli-updater.js';
import type { LocalModelCatalog, SessionModelEngine } from './session-model.js';
import type { LocalStageExecutor } from './local-executor.js';
import type { TaskStore } from './store.js';
import { getBuiltinAgentSpec } from './engines/index.js';

const DEFAULT_BACKGROUND_UPDATE_INTERVAL_MS = 6 * 60 * 60 * 1000; // 6 小时低频后台远端版本刷新

export interface EngineLifecycleCoordinatorOptions {
  engineAccounts: EngineAccountRegistry;
  cliScanner: CliScanner;
  cliUpdater: CliUpdateManager;
  cliInstaller?: CliInstallManager;
  modelCatalog?: Pick<LocalModelCatalog, 'updateMonitoredEngines' | 'engineStatus'>;
  executor?: Pick<LocalStageExecutor, 'reconcileEngineVersionChange'>;
  store?: Pick<TaskStore, 'recordCockpitEnginesUpdated' | 'latestEventSeq'>;
  /** 后台低频远端版本检查周期（毫秒，0 表示关闭定时轮询；默认 6 小时） */
  backgroundUpdateIntervalMs?: number;
  /** 是否在冷启动扫描后自动异步预热一次远端版本缓存（默认 true） */
  warmUpdatesOnStart?: boolean;
}

export class EngineLifecycleCoordinator {
  private readonly engineAccounts: EngineAccountRegistry;
  private readonly cliScanner: CliScanner;
  private readonly cliUpdater: CliUpdateManager;
  private readonly cliInstaller?: CliInstallManager;
  private readonly modelCatalog?: EngineLifecycleCoordinatorOptions['modelCatalog'];
  private readonly executor?: EngineLifecycleCoordinatorOptions['executor'];
  private readonly store?: EngineLifecycleCoordinatorOptions['store'];
  private readonly backgroundUpdateIntervalMs: number;
  private readonly warmUpdatesOnStart: boolean;
  private readonly engineLocks = new Map<string, Promise<void>>();
  private readonly lastAnnouncedUpdateKey = new Map<string, string>();
  private updateTimer?: ReturnType<typeof setInterval>;
  private stopped = false;

  constructor(options: EngineLifecycleCoordinatorOptions) {
    this.engineAccounts = options.engineAccounts;
    this.cliScanner = options.cliScanner;
    this.cliUpdater = options.cliUpdater;
    this.cliInstaller = options.cliInstaller;
    this.modelCatalog = options.modelCatalog;
    this.executor = options.executor;
    this.store = options.store;
    this.backgroundUpdateIntervalMs = options.backgroundUpdateIntervalMs ?? DEFAULT_BACKGROUND_UPDATE_INTERVAL_MS;
    this.warmUpdatesOnStart = options.warmUpdatesOnStart ?? true;
  }

  /** 按引擎串行化临界区，防止同引擎扫描与安装/升级后收敛并发交错 */
  async withEngineLock<T>(engine: SessionModelEngine, fn: () => Promise<T>): Promise<T> {
    const prev = this.engineLocks.get(engine) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const tail = prev.catch(() => undefined).then(() => gate);
    this.engineLocks.set(engine, tail);
    await prev.catch(() => undefined);
    try {
      return await fn();
    } finally {
      release();
      if (this.engineLocks.get(engine) === tail) this.engineLocks.delete(engine);
    }
  }

  /** 按字典序批量获取多引擎互斥锁（全局固定加锁序，杜绝死锁），保证扫描与安装/升级收敛不交错 */
  private withEnginesLock<T>(engines: readonly SessionModelEngine[], fn: () => Promise<T>): Promise<T> {
    const ordered = [...new Set(engines)].sort();
    const acquire = (idx: number): Promise<T> => {
      if (idx >= ordered.length) return fn();
      return this.withEngineLock(ordered[idx], () => acquire(idx + 1));
    };
    return acquire(0);
  }

  /**
   * 核心冷启动入口：
   * 1. 若零配置首次启动（从未扫描过任何引擎），扫老三家并按安装态校准 enabled；
   * 2. 否则仅扫已启用引擎（严格跳过 enabled=0 禁用引擎）；
   * 3. 完成后异步预热远端版本缓存，并启动 6 小时低频后台刷新定时器。
   */
  async start(options: { autoToggleIfUnconfigured?: boolean } = {}): Promise<CliScanEntry[]> {
    this.stopped = false;
    const allEngines = this.engineAccounts.listEngines();
    const neverScannedAny = allEngines.length > 0 && allEngines.every(e => !e.lastScannedAt);
    const targetEngines = options.autoToggleIfUnconfigured && neverScannedAny
      ? BUILTIN_COCKPIT_ENGINES
      : this.engineAccounts.enabledEngines();

    const entries = targetEngines.length > 0
      ? await this.scanEngines({
        engines: targetEngines,
        force: false,
        autoToggleIfUnconfigured: options.autoToggleIfUnconfigured,
      })
      : [];

    if (!this.stopped) {
      if (this.warmUpdatesOnStart) {
        void this.refreshRemoteUpdatesBackground().catch(() => {});
      }
      if (this.backgroundUpdateIntervalMs > 0) {
        this.updateTimer = setInterval(() => {
          if (this.stopped) return;
          void this.refreshRemoteUpdatesBackground().catch(() => {});
        }, this.backgroundUpdateIntervalMs);
        this.updateTimer.unref?.();
      }
    }
    return entries;
  }

  stop(): void {
    this.stopped = true;
    if (this.updateTimer) {
      clearInterval(this.updateTimer);
      this.updateTimer = undefined;
    }
    this.cliInstaller?.stopAll();
  }

  /**
   * 显式扫描本机 CLI 并通过原子批量事务同步到注册表：
   * 无语义变化时 0 SQLite 写入、0 SSE 事件；有变化时合并发出至多 1 条 engines + 1 条 accounts 事件。
   */
  async scanEngines(
    options: { engines?: readonly SessionModelEngine[]; force?: boolean; autoToggleIfUnconfigured?: boolean } = {},
  ): Promise<CliScanEntry[]> {
    const defaultEngines = this.engineAccounts.enabledEngines();
    const targetEngines = options.engines?.length
      ? [...new Set(options.engines)]
      : (defaultEngines.length ? defaultEngines : [...BUILTIN_COCKPIT_ENGINES]);

    const entries = await this.withEnginesLock(targetEngines, async () => {
      const scanned = await this.cliScanner.scan(targetEngines, { force: options.force });
      this.engineAccounts.syncScanResults(
        scanned.map(entry => ({
          engine: entry.engine,
          installed: entry.installed,
          selectedPath: entry.selectedPath,
          version: entry.version,
          hostAuthDetected: entry.hostAuthDetected,
        })),
        { autoToggleIfUnconfigured: options.autoToggleIfUnconfigured },
      );
      this.modelCatalog?.updateMonitoredEngines(this.engineAccounts.enabledEngines());
      return scanned;
    });
    return entries;
  }

  /**
   * 构建指定引擎列表的只读更新检查目标：
   * - 绝不写 SQLite、绝不发 SSE；
   * - 仅当某目标引擎在内存中尚无扫描缓存且无已存版本时，做一次只读内存 `scanOne({ force: false })`
   *   （受二进制指纹缓存与负缓存指数退避保护，绝不陷入重复拉起子进程）。
   */
  private async resolveReadOnlyUpdateTargets(
    engines: readonly SessionModelEngine[],
  ): Promise<CliUpdateCheckTarget[]> {
    const needMemoryProbe = engines.filter(engine => {
      const rec = this.engineAccounts.getEngine(engine);
      const scan = this.cliScanner.getCached(engine);
      const installed = Boolean(scan?.installed || rec.lastDetectedPath || rec.customCommand?.length);
      const hasVersion = Boolean(scan?.version ?? rec.lastDetectedVersion ?? this.modelCatalog?.engineStatus(engine)?.version);
      // 关键不变量：只在内存从未扫过（!scan）且无版本号时做一次纯内存探测；
      // 若 scan 已存在（即便 versionProbe 为 timeout/failed），严禁重扫或写库！
      return installed && !scan && !hasVersion;
    });

    if (needMemoryProbe.length > 0) {
      await this.cliScanner.scan(needMemoryProbe, { force: false });
    }

    const targets: CliUpdateCheckTarget[] = [];
    for (const engine of engines) {
      const rec = this.engineAccounts.getEngine(engine);
      const scan = this.cliScanner.getCached(engine);
      const installed = Boolean(scan?.installed || rec.lastDetectedPath || rec.customCommand?.length);
      if (!installed) continue;
      const selectedPath = scan?.selectedPath ?? rec.lastDetectedPath;
      const matchedCand = selectedPath
        ? scan?.candidates.find(c => c.path === selectedPath)
        : scan?.candidates[0];
      const installedVersion = scan?.version ?? rec.lastDetectedVersion ?? this.modelCatalog?.engineStatus(engine)?.version;
      targets.push({
        engine,
        installed: true,
        ...(installedVersion ? { installedVersion } : {}),
        ...(selectedPath ? { selectedPath } : {}),
        ...(matchedCand?.realPath ? { realPath: matchedCand.realPath } : {}),
        ...(scan?.candidates.length ? { candidates: scan.candidates } : {}),
        hasCustomCommand: Boolean(rec.customCommand?.length),
      });
    }
    return targets;
  }

  /**
   * 只读检查远端 CLI 更新（前端「检查更新」按钮及受控外部调用）：
   * - 硬不变量：绝对零 SQLite 写入、绝对零 SSE 广播；
   * - `force: true`（显式手动点「检查更新」）覆盖全部已装登记引擎；
   * - `force: false` 仅检查已启用且已装引擎（遵守后台跳过禁用引擎原则）。
   */
  async checkUpdates(
    options: { engines?: readonly SessionModelEngine[]; force?: boolean } = {},
  ): Promise<{ updates: CliUpdateCheckResult[]; checkedAt?: string }> {
    const force = Boolean(options.force);
    const scopeEngines = options.engines?.length
      ? [...new Set(options.engines)].filter(id => this.engineAccounts.hasEngine(id))
      : this.engineAccounts
        .listEngines()
        .filter(rec => force || rec.enabled)
        .map(rec => rec.engine);

    const targets = await this.resolveReadOnlyUpdateTargets(scopeEngines);
    const updates = await this.cliUpdater.checkMany(targets, { force });
    for (const u of updates) {
      this.recordAnnouncedKey(u);
    }
    return {
      updates,
      checkedAt: this.cliUpdater.getLastCheckedAt() ?? updates[0]?.checkedAt,
    };
  }

  private updateTransitionKey(u: CliUpdateCheckResult): string {
    return `${u.status}:${u.latestVersion ?? ''}`;
  }

  private recordAnnouncedKey(u: CliUpdateCheckResult): void {
    this.lastAnnouncedUpdateKey.set(u.engine, this.updateTransitionKey(u));
  }

  /**
   * 后端托管低频远端版本刷新：
   * - 只检查「已启用且已安装」引擎，零子进程重扫，零配置写库；
   * - 仅当某个引擎真实发生更新可用态跃迁（如新发现可升级版本 `update-available`）时，
   *   才合并广播一条 `cockpit.engines.updated (action: 'updates_checked')` 通知在线窗口。
   */
  async refreshRemoteUpdatesBackground(): Promise<CliUpdateCheckResult[]> {
    if (this.stopped) return [];
    const enabledInstalled = this.engineAccounts
      .listEngines()
      .filter(rec => rec.enabled)
      .map(rec => rec.engine);
    if (!enabledInstalled.length) return [];

    const prevKeys = new Map<string, string>();
    for (const eng of enabledInstalled) {
      const existing = this.lastAnnouncedUpdateKey.get(eng);
      if (existing !== undefined) prevKeys.set(eng, existing);
    }

    const targets = await this.resolveReadOnlyUpdateTargets(enabledInstalled);
    if (!targets.length || this.stopped) return [];

    const updates = await this.cliUpdater.checkMany(targets, { force: false });
    if (this.stopped) return updates;

    const transitioned: string[] = [];
    for (const u of updates) {
      const nextKey = this.updateTransitionKey(u);
      const prevKey = prevKeys.get(u.engine);
      this.lastAnnouncedUpdateKey.set(u.engine, nextKey);
      const becameAvailable = u.status === 'update-available' && prevKey !== nextKey;
      const resolvedFromAvailable = prevKey?.startsWith('update-available:') && u.status !== 'update-available';
      if (becameAvailable || resolvedFromAvailable) {
        transitioned.push(u.engine);
      }
    }

    if (transitioned.length > 0) {
      this.store?.recordCockpitEnginesUpdated('updates_checked', transitioned);
    }
    return updates;
  }

  /** 安装或升级完成后的统一收敛逻辑（单路径，按引擎加锁，替代此前路由里两段重复的 90 行闭包） */
  private async reconcileAfterInstallOrUpgrade(input: {
    engine: SessionModelEngine;
    action: 'install' | 'upgrade';
    wasInstalled: boolean;
    previousVersion?: string;
    targetVersion?: string;
    isCancelled: () => boolean;
  }): Promise<CliInstallVerifyResult> {
    return this.withEngineLock(input.engine, async () => {
      this.cliUpdater.invalidate(input.engine);
      const entries = await this.cliScanner.scan([input.engine], { force: true });
      const entry = entries.find(item => item.engine === input.engine);
      if (input.isCancelled()) return { installed: Boolean(entry?.installed) };

      this.engineAccounts.syncScanResults(
        entries.map(item => ({
          engine: item.engine,
          installed: item.installed,
          selectedPath: item.selectedPath,
          version: item.version,
          hostAuthDetected: item.hostAuthDetected,
        })),
      );

      if (input.action === 'install') {
        if (!this.engineAccounts.hasEngine(input.engine) && getBuiltinAgentSpec(input.engine)) {
          this.engineAccounts.ensurePresetEngine(input.engine, {
            enabled: true,
            detectedPath: entry?.selectedPath,
            detectedVersion: entry?.version,
          });
        } else if (this.engineAccounts.hasEngine(input.engine)) {
          const rec = this.engineAccounts.getEngine(input.engine);
          if (!rec.enabled) this.engineAccounts.updateEngine(input.engine, { enabled: true });
        }
      }

      const versionChanged = Boolean(
        (input.action === 'upgrade' || input.wasInstalled)
        && entry?.version
        && (!input.previousVersion || entry.version !== input.previousVersion),
      );
      const retiredSessions = versionChanged
        ? (this.executor?.reconcileEngineVersionChange?.(input.engine, entry?.version) ?? 0)
        : 0;

      this.modelCatalog?.updateMonitoredEngines(this.engineAccounts.enabledEngines());

      const updatedRec = this.engineAccounts.hasEngine(input.engine)
        ? this.engineAccounts.getEngine(input.engine)
        : undefined;
      const postPath = entry?.selectedPath ?? updatedRec?.lastDetectedPath;
      const postCand = postPath ? entry?.candidates.find(c => c.path === postPath) : entry?.candidates[0];
      if (entry?.installed) {
        const refreshed = await this.cliUpdater.checkOne({
          engine: input.engine,
          installed: true,
          ...(entry.version ? { installedVersion: entry.version } : {}),
          ...(postPath ? { selectedPath: postPath } : {}),
          ...(postCand?.realPath ? { realPath: postCand.realPath } : {}),
          ...(entry.candidates.length ? { candidates: entry.candidates } : {}),
          hasCustomCommand: Boolean(updatedRec?.customCommand?.length),
        }, { force: true }).catch(() => undefined);
        if (refreshed) this.recordAnnouncedKey(refreshed);
      }

      if (input.action === 'upgrade') {
        const unchangedWarning = input.previousVersion
          && entry?.version
          && entry.version === input.previousVersion
          && input.targetVersion
          && compareCliVersion(entry.version, input.targetVersion) !== null
          && (compareCliVersion(entry.version, input.targetVersion) ?? 0) < 0
          ? `升级命令已退出 0，但当前路径 ${entry.selectedPath ?? ''} 版本仍为 v${entry.version}（可能存在多路径阴影，请展开下方路径覆盖核对）`
          : undefined;
        return {
          installed: Boolean(entry?.installed),
          ...(entry?.selectedPath ? { selectedPath: entry.selectedPath } : {}),
          ...(entry?.version ? { version: entry.version } : {}),
          retiredSessions,
          ...(unchangedWarning ? { note: unchangedWarning } : {}),
        };
      }

      const retiredHint = retiredSessions > 0 ? `，已回收 ${retiredSessions} 个旧版常驻进程` : '';
      const switchNote = input.wasInstalled && entry?.installed
        ? (input.previousVersion && entry.version && entry.version !== input.previousVersion
          ? `已安装独立版并从 v${input.previousVersion} 切换至 v${entry.version}${retiredHint}`
          : entry.version
            ? `已安装独立版（当前 v${entry.version}）${retiredHint}`
            : undefined)
        : undefined;
      return {
        installed: Boolean(entry?.installed),
        ...(entry?.selectedPath ? { selectedPath: entry.selectedPath } : {}),
        ...(entry?.version ? { version: entry.version } : {}),
        ...(retiredSessions > 0 ? { retiredSessions } : {}),
        ...(switchNote
          ? { note: switchNote }
          : !entry?.installed
            ? { note: '安装命令已退出 0，已启用条目；若尚未识别到可执行文件，请点「扫描本机」或在命令覆盖中指定路径' }
            : {}),
      };
    });
  }

  /** 启动受控白名单升级 */
  async startUpgrade(engine: SessionModelEngine): Promise<CliInstallSessionView> {
    if (!this.cliInstaller) {
      throw new EngineAccountError(409, '当前核心未启用应用内 CLI 升级服务');
    }
    let scan = this.cliScanner.getCached(engine);
    const recBefore = this.engineAccounts.getEngine(engine);
    if (!scan) {
      // 只读内存探测，不触发额外写库与 SSE 噪声
      scan = await this.cliScanner.scanOne(engine, { force: false });
    }
    const rec = this.engineAccounts.getEngine(engine);
    const installed = Boolean(scan?.installed || rec.lastDetectedPath || rec.customCommand?.length);
    if (!installed) {
      throw new EngineAccountError(409, `${rec.displayName} 尚未安装，请先使用「下载并启用」`);
    }
    const selectedPath = scan?.selectedPath ?? rec.lastDetectedPath;
    const matchedCand = selectedPath
      ? scan?.candidates.find(c => c.path === selectedPath)
      : scan?.candidates[0];
    const previousVersion = scan?.version ?? rec.lastDetectedVersion ?? recBefore.lastDetectedVersion ?? this.modelCatalog?.engineStatus(engine)?.version;
    const targetInput: CliUpdateCheckTarget = {
      engine,
      installed: true,
      ...(previousVersion ? { installedVersion: previousVersion } : {}),
      ...(selectedPath ? { selectedPath } : {}),
      ...(matchedCand?.realPath ? { realPath: matchedCand.realPath } : {}),
      ...(scan?.candidates.length ? { candidates: scan.candidates } : {}),
      hasCustomCommand: Boolean(rec.customCommand?.length),
    };
    const cachedUpdate = this.cliUpdater.projectCached(targetInput) ?? this.cliUpdater.getCached(engine);
    const plan = this.cliUpdater.resolvePlanForTarget(targetInput);
    if (!plan.canUpgradeInApp || !plan.upgradeCommand) {
      throw new EngineAccountError(409, plan.reason || `${rec.displayName} 暂不支持应用内直接升级`);
    }
    const targetVersion = cachedUpdate?.latestVersion;
    return this.cliInstaller.startUpgrade(engine, {
      command: plan.upgradeCommand,
      ...(previousVersion ? { previousVersion } : {}),
      ...(targetVersion ? { targetVersion } : {}),
      ...(plan.verifiedBrewPackage ? { verifiedBrewPackage: plan.verifiedBrewPackage } : {}),
      ...(plan.verifiedStandaloneBinary ? { verifiedStandaloneBinary: plan.verifiedStandaloneBinary } : {}),
      ...(plan.verifiedNpmBinary ? { verifiedNpmBinary: plan.verifiedNpmBinary } : {}),
      ...(plan.preferredBinDir ? { preferredBinDir: plan.preferredBinDir } : {}),
      onSucceeded: (targetEngine, { isCancelled }) => this.reconcileAfterInstallOrUpgrade({
        engine: targetEngine,
        action: 'upgrade',
        wasInstalled: true,
        previousVersion,
        targetVersion,
        isCancelled,
      }),
    });
  }

  /** 启动受控白名单安装 */
  startInstall(engine: SessionModelEngine): CliInstallSessionView {
    if (!this.cliInstaller) {
      throw new EngineAccountError(409, '当前核心未启用应用内 CLI 安装服务');
    }
    const scanBefore = this.cliScanner.getCached(engine);
    const recBefore = this.engineAccounts.hasEngine(engine) ? this.engineAccounts.getEngine(engine) : undefined;
    const wasInstalled = Boolean(scanBefore?.installed || recBefore?.lastDetectedPath);
    const previousVersion = scanBefore?.version ?? recBefore?.lastDetectedVersion ?? this.modelCatalog?.engineStatus(engine)?.version;
    return this.cliInstaller.startInstall(engine, {
      onSucceeded: (targetEngine, { isCancelled }) => this.reconcileAfterInstallOrUpgrade({
        engine: targetEngine,
        action: 'install',
        wasInstalled,
        previousVersion,
        isCancelled,
      }),
    });
  }
}

export type { CliUpdateStatus };
