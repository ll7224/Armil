/**
 * Agent 接入中心纯状态存储（零 DOM、零 IO）。
 *
 * 将四类语义完全正交的状态严格分层：
 * 1. Projection：服务端权威快照，单一写入口 `apply*Projection`，带单调 `asOfSeq` 防旧响应回卷；
 * 2. Drafts：按引擎隔离的本地未保存编辑草稿（命令/环境变量/自定义模型），SSE 重拉绝不覆盖 dirty 草稿；
 * 3. Commands：仅由用户显式点击触发的命令忙态（scan / checkUpdates / refreshPool），后台同步绝不污染；
 * 4. UiEphemeral & Feedback：选择项、搜索词、展开行、弹窗、每引擎测试结果与通知队列。
 */
import type {
  AcpRegistryStateView,
  CockpitCatalogEntry,
  CockpitCliUpdateInfo,
  CockpitEngineFullView,
  CockpitEngineId,
  CockpitInstallSessionView,
} from '../cockpit.js';
import type {
  AccountActionFeedback,
  EnginesViewModalState,
  EnginesViewTab,
} from './engines-accounts.js';

export type EngineCommandKey = 'scan' | 'checkUpdates' | 'refreshPool' | (string & {});

export interface EngineDraftState {
  commandBase: string;
  commandValue: string;
  envBase: string;
  envValue: string;
  customModelDraft: string;
  dirtyCommand: boolean;
  dirtyEnv: boolean;
  /** 服务端权威值在用户编辑期间发生变化，提示用户决定是否载入最新而非静默覆盖 */
  externalConflict: boolean;
}

export interface EngineTestResult {
  ok: boolean;
  message: string;
}

export interface EngineNoticeState {
  text: string;
  tone?: 'info' | 'error';
  source: 'command' | 'error';
}

export function formatEngineCommandLine(parts?: readonly string[]): string {
  if (!parts?.length) return '';
  return parts
    .map(part => (/[\s"'\\]/.test(part) ? `"${part.replace(/(["\\])/g, '\\$1')}"` : part))
    .join(' ');
}

export function formatEngineEnvMap(env?: Record<string, string>): string {
  if (!env) return '';
  return Object.entries(env)
    .map(([k, v]) => `${k}=${v}`)
    .join('\n');
}

function maxIsoTimestamp(a?: string, b?: string): string | undefined {
  if (!a) return b;
  if (!b) return a;
  const ta = Date.parse(a);
  const tb = Date.parse(b);
  if (!Number.isFinite(ta)) return b;
  if (!Number.isFinite(tb)) return a;
  return tb >= ta ? b : a;
}

export class EnginesStore {
  // 1. Projection (server-authoritative snapshot)
  private _engines: CockpitEngineFullView[] = [];
  private _catalogEntries: CockpitCatalogEntry[] = [];
  private _registryState?: AcpRegistryStateView;
  /** 全局全量快照覆盖水位：仅由全量 `applyEnginesProjection` 推进，绝不由单引擎或目录响应抬高 */
  private _asOfSeq = 0;
  /** 按引擎维度的已覆盖事件水位：用于单引擎写回自回流抑制与防旧全量回卷单引擎新态 */
  private readonly _seqByEngine = new Map<string, number>();
  private _catalogAsOfSeq = 0;
  private _updatesCheckedAt?: string;
  private _loadedOnce = false;

  // 2. Drafts (per-engine dirty-tracked user edits)
  private readonly _drafts = new Map<string, EngineDraftState>();

  // 3. Explicit user commands busy set (never mutated by background sync)
  private readonly _commands = new Set<string>();

  // 4. Background state (quiet metadata, never turns explicit action buttons busy)
  private _syncing = false;
  private _initialLoading = false;

  // 5. Ephemeral UI state
  selectedTab: EnginesViewTab = 'agy';
  selectedEngine: CockpitEngineId = 'agy';
  railSearch = '';
  uninstalledOpen = true;
  uninstalledShowAll = false;
  readonly expandedAccountIds = new Set<string>();
  readonly installsByEngine = new Map<string, CockpitInstallSessionView>();
  readonly testResultByEngine = new Map<string, EngineTestResult>();
  confirmDeleteCustom?: string;
  updateGuideEngine?: CockpitEngineId;
  modal?: EnginesViewModalState;

  // 6. Feedback
  private _notice?: EngineNoticeState;
  readonly accountFeedback = new Map<string, AccountActionFeedback>();

  // ---- Projection getters ----

  get engines(): CockpitEngineFullView[] {
    return this._engines;
  }

  get catalogEntries(): CockpitCatalogEntry[] {
    return this._catalogEntries;
  }

  get registryState(): AcpRegistryStateView | undefined {
    return this._registryState;
  }

  get asOfSeq(): number {
    return this._asOfSeq;
  }

  get updatesCheckedAt(): string | undefined {
    return this._updatesCheckedAt;
  }

  get loadedOnce(): boolean {
    return this._loadedOnce;
  }

  get syncing(): boolean {
    return this._syncing;
  }

  get initialLoading(): boolean {
    return this._initialLoading;
  }

  get notice(): EngineNoticeState | undefined {
    return this._notice;
  }

  /**
   * 判断一条 SSE 事件是否已被本地 Projection 完全覆盖（用于自回流抑制）：
   * - `seq <= _asOfSeq` 表示全量快照已覆盖该事件；
   * - 否则仅当事件携带明确的受影响引擎列表且每个受影响引擎的 `_seqByEngine >= seq` 时才视为已覆盖。
   * 单引擎响应和目录响应不会抬高 `_asOfSeq`，因此绝不会误吞其他引擎的并发事件。
   */
  isEventCovered(ev: {
    seq?: number;
    payload?: { engines?: string[]; engine?: string };
  }): boolean {
    const seq = typeof ev.seq === 'number' && Number.isFinite(ev.seq) ? ev.seq : 0;
    if (seq <= 0) return false;
    if (this._asOfSeq > 0 && seq <= this._asOfSeq) return true;
    const affected: string[] = [];
    if (Array.isArray(ev.payload?.engines)) {
      for (const e of ev.payload.engines) {
        if (typeof e === 'string' && e) affected.push(e);
      }
    }
    if (typeof ev.payload?.engine === 'string' && ev.payload.engine) {
      affected.push(ev.payload.engine);
    }
    if (!affected.length) return false;
    return affected.every(eng => Math.max(this._asOfSeq, this._seqByEngine.get(eng) ?? 0) >= seq);
  }

  engineSeq(engineId: string): number {
    return Math.max(this._asOfSeq, this._seqByEngine.get(engineId) ?? 0);
  }

  // ---- Projection writers (single monotonic entry points) ----

  applyEnginesProjection(
    engines: CockpitEngineFullView[],
    meta: { asOfSeq?: number; updatesCheckedAt?: string; force?: boolean } = {},
  ): boolean {
    const incomingSeq = typeof meta.asOfSeq === 'number' && meta.asOfSeq > 0 ? meta.asOfSeq : 0;
    if (!meta.force && incomingSeq > 0 && this._asOfSeq > 0 && incomingSeq < this._asOfSeq) {
      return false;
    }
    if (incomingSeq > this._asOfSeq) {
      this._asOfSeq = incomingSeq;
    }
    if (meta.updatesCheckedAt) {
      this._updatesCheckedAt = maxIsoTimestamp(this._updatesCheckedAt, meta.updatesCheckedAt);
    }
    const existingById = new Map(this._engines.map(e => [e.engine, e]));
    const incomingList = Array.isArray(engines) ? engines : [];
    const nextList: CockpitEngineFullView[] = [];
    for (const eng of incomingList) {
      const existingSeq = this._seqByEngine.get(eng.engine) ?? 0;
      // 若某个引擎刚刚收到了更新的单引擎写响应（existingSeq > incomingSeq），保留该引擎的新态，仅更新其余引擎
      if (!meta.force && incomingSeq > 0 && existingSeq > incomingSeq && existingById.has(eng.engine)) {
        nextList.push(existingById.get(eng.engine)!);
        continue;
      }
      nextList.push(eng);
      if (incomingSeq > existingSeq) {
        this._seqByEngine.set(eng.engine, incomingSeq);
      }
    }
    this._engines = nextList;
    this._loadedOnce = true;
    this._initialLoading = false;
    for (const eng of this._engines) {
      this.reconcileDraft(eng);
      if (eng.updateInfo?.checkedAt) {
        this._updatesCheckedAt = maxIsoTimestamp(this._updatesCheckedAt, eng.updateInfo.checkedAt);
      }
    }
    return true;
  }

  applySingleEngineProjection(
    updated: CockpitEngineFullView,
    meta: { asOfSeq?: number; force?: boolean } = {},
  ): boolean {
    const incomingSeq = typeof meta.asOfSeq === 'number' && meta.asOfSeq > 0 ? meta.asOfSeq : 0;
    const floor = Math.max(this._asOfSeq, this._seqByEngine.get(updated.engine) ?? 0);
    if (!meta.force && incomingSeq > 0 && floor > 0 && incomingSeq < floor) {
      return false;
    }
    // 仅推进该引擎自身的覆盖水位，绝不抬高全局 _asOfSeq
    if (incomingSeq > (this._seqByEngine.get(updated.engine) ?? 0)) {
      this._seqByEngine.set(updated.engine, incomingSeq);
    }
    const next = [...this._engines];
    const idx = next.findIndex(e => e.engine === updated.engine);
    if (idx >= 0) next[idx] = updated;
    else next.push(updated);
    this._engines = next;
    this.reconcileDraft(updated);
    if (updated.updateInfo?.checkedAt) {
      this._updatesCheckedAt = maxIsoTimestamp(this._updatesCheckedAt, updated.updateInfo.checkedAt);
    }
    return true;
  }

  applyCatalogProjection(
    items: CockpitCatalogEntry[],
    registry?: AcpRegistryStateView,
    meta: { asOfSeq?: number; force?: boolean } = {},
  ): boolean {
    const incomingSeq = typeof meta.asOfSeq === 'number' && meta.asOfSeq > 0 ? meta.asOfSeq : 0;
    if (!meta.force && incomingSeq > 0 && this._catalogAsOfSeq > 0 && incomingSeq < this._catalogAsOfSeq) {
      return false;
    }
    // 目录响应仅推进 _catalogAsOfSeq，绝不抬高引擎全局覆盖水位 _asOfSeq
    if (incomingSeq > this._catalogAsOfSeq) {
      this._catalogAsOfSeq = incomingSeq;
    }
    this._catalogEntries = Array.isArray(items) ? [...items] : [];
    if (registry !== undefined) {
      this._registryState = registry;
    }
    return true;
  }

  setRegistryState(registry: AcpRegistryStateView): void {
    this._registryState = registry;
  }

  /**
   * 合并 check-updates 响应：
   * - 若响应携带的 asOfSeq 不落后于全局及各引擎水位，直接应用完整 engines 快照（逐引擎仍受 _seqByEngine 保护）；
   * - 若期间已有更新的用户写操作落地（asOfSeq < 当前值或某引擎 _seqByEngine 更高），绝不回卷引擎配置，
   *   仅将版本匹配的 `updateInfo` 增量合入当前快照。
   */
  applyUpdatesResult(res: {
    updates?: CockpitCliUpdateInfo[];
    engines?: CockpitEngineFullView[];
    asOfSeq?: number;
    checkedAt?: string;
    updatesCheckedAt?: string;
  }): boolean {
    const ts = res.updatesCheckedAt ?? res.checkedAt;
    if (ts) {
      this._updatesCheckedAt = maxIsoTimestamp(this._updatesCheckedAt, ts);
    }
    const incomingSeq = typeof res.asOfSeq === 'number' && res.asOfSeq > 0 ? res.asOfSeq : 0;
    const isStaleGlobal = incomingSeq > 0 && this._asOfSeq > 0 && incomingSeq < this._asOfSeq;

    let changed = false;
    if (!isStaleGlobal && Array.isArray(res.engines)) {
      changed = this.applyEnginesProjection(res.engines, {
        asOfSeq: res.asOfSeq,
        updatesCheckedAt: ts,
      });
    }

    // 无论是否走了全量应用，对任何因 _seqByEngine 更高而保留了新配置的单引擎，仍将匹配的 updateInfo 安全合入
    if (Array.isArray(res.updates) && res.updates.length > 0) {
      const byEngine = new Map(res.updates.map(u => [u.engine, u]));
      this._engines = this._engines.map(eng => {
        const nextInfo = byEngine.get(eng.engine);
        if (!nextInfo) return eng;
        if (eng.updateInfo === nextInfo) return eng;
        if (nextInfo.installedVersion && eng.version && nextInfo.installedVersion !== eng.version) {
          return eng;
        }
        changed = true;
        return { ...eng, updateInfo: nextInfo };
      });
    }
    return changed;
  }

  // ---- Draft management (dirty-preserving) ----

  private reconcileDraft(eng: CockpitEngineFullView): void {
    const serverCmd = formatEngineCommandLine(eng.customCommand);
    const serverEnv = formatEngineEnvMap(eng.customEnv);
    const existing = this._drafts.get(eng.engine);
    if (!existing) {
      this._drafts.set(eng.engine, {
        commandBase: serverCmd,
        commandValue: serverCmd,
        envBase: serverEnv,
        envValue: serverEnv,
        customModelDraft: '',
        dirtyCommand: false,
        dirtyEnv: false,
        externalConflict: false,
      });
      return;
    }

    if (!existing.dirtyCommand) {
      existing.commandBase = serverCmd;
      existing.commandValue = serverCmd;
    }
    if (!existing.dirtyEnv) {
      existing.envBase = serverEnv;
      existing.envValue = serverEnv;
    }

    const cmdDrifted = existing.dirtyCommand && serverCmd !== existing.commandBase;
    const envDrifted = existing.dirtyEnv && serverEnv !== existing.envBase;
    existing.externalConflict = cmdDrifted || envDrifted;
  }

  getDraft(engineId: string): EngineDraftState {
    const existing = this._drafts.get(engineId);
    if (existing) return existing;
    const eng = this._engines.find(e => e.engine === engineId);
    const serverCmd = formatEngineCommandLine(eng?.customCommand);
    const serverEnv = formatEngineEnvMap(eng?.customEnv);
    const created: EngineDraftState = {
      commandBase: serverCmd,
      commandValue: serverCmd,
      envBase: serverEnv,
      envValue: serverEnv,
      customModelDraft: '',
      dirtyCommand: false,
      dirtyEnv: false,
      externalConflict: false,
    };
    this._drafts.set(engineId, created);
    return created;
  }

  setCommandDraft(engineId: string, value: string): void {
    const draft = this.getDraft(engineId);
    draft.commandValue = value;
    draft.dirtyCommand = value !== draft.commandBase;
    if (!draft.dirtyCommand && !draft.dirtyEnv) {
      draft.externalConflict = false;
    }
  }

  setEnvDraft(engineId: string, value: string): void {
    const draft = this.getDraft(engineId);
    draft.envValue = value;
    draft.dirtyEnv = value !== draft.envBase;
    if (!draft.dirtyCommand && !draft.dirtyEnv) {
      draft.externalConflict = false;
    }
  }

  setCustomModelDraft(engineId: string, value: string): void {
    const draft = this.getDraft(engineId);
    draft.customModelDraft = value;
  }

  resetDraftToServer(engineId: string): void {
    const eng = this._engines.find(e => e.engine === engineId);
    const serverCmd = formatEngineCommandLine(eng?.customCommand);
    const serverEnv = formatEngineEnvMap(eng?.customEnv);
    const prev = this._drafts.get(engineId);
    this._drafts.set(engineId, {
      commandBase: serverCmd,
      commandValue: serverCmd,
      envBase: serverEnv,
      envValue: serverEnv,
      customModelDraft: prev?.customModelDraft ?? '',
      dirtyCommand: false,
      dirtyEnv: false,
      externalConflict: false,
    });
  }

  deleteEngineEphemeral(engineId: string): void {
    this._drafts.delete(engineId);
    this.testResultByEngine.delete(engineId);
    this.installsByEngine.delete(engineId);
    if (this.confirmDeleteCustom === engineId) this.confirmDeleteCustom = undefined;
    if (this.updateGuideEngine === engineId) this.updateGuideEngine = undefined;
  }

  hasDirtyDraft(engineId: string): boolean {
    const d = this._drafts.get(engineId);
    return Boolean(d && (d.dirtyCommand || d.dirtyEnv));
  }

  // ---- Explicit user commands ----

  beginCommand(key: EngineCommandKey): boolean {
    if (this._commands.has(key)) return false;
    this._commands.add(key);
    return true;
  }

  endCommand(key: EngineCommandKey): void {
    this._commands.delete(key);
  }

  isCommandBusy(key: EngineCommandKey): boolean {
    return this._commands.has(key);
  }

  // ---- Background state ----

  setSyncing(syncing: boolean, initial = false): void {
    this._syncing = syncing;
    if (syncing && initial && !this._loadedOnce) {
      this._initialLoading = true;
    } else if (!syncing) {
      this._initialLoading = false;
    }
  }

  // ---- Feedback ----

  setNotice(notice?: EngineNoticeState): void {
    if (!notice) {
      this._notice = undefined;
      return;
    }
    // Never let an info notice clobber an unread error from a different background source
    if (this._notice?.tone === 'error' && notice.tone !== 'error' && notice.source !== 'command') {
      return;
    }
    this._notice = notice;
  }

  clearNotice(): void {
    this._notice = undefined;
  }

  // ---- Lookup helpers ----

  currentEngine(): CockpitEngineFullView | undefined {
    return this._engines.find(e => e.engine === this.selectedEngine) ?? this._engines[0];
  }

  engineForAccount(accountId: string, hintEngine?: string): CockpitEngineFullView | undefined {
    if (hintEngine) {
      const matched = this._engines.find(e => e.engine === hintEngine);
      if (matched) return matched;
    }
    return this._engines.find(e => e.accounts.some(a => a.id === accountId)) ?? this.currentEngine();
  }
}
