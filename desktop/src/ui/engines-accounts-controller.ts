/**
 * 驾驶舱「Agent 接入中心与账号池管理」全页控制器。
 *
 * 分层架构：
 * - EnginesStore（engines-store.ts）：服务端权威快照 Projection（单调 asOfSeq）、按引擎隔离的未保存 Drafts、
 *   仅显式命令写入的 Commands、UI 临时态与反馈；
 * - EnginesSync（engines-sync.ts）：SSE 防抖合并、单飞+尾随补拉、自回流抑制与隐藏视图中止；
 * - 槽位化局部渲染：header / notice / rail / detail / modal 独立 diff，保护所有表单焦点/选区与 IME 组字。
 * - 硬不变量：open()/load() 绝不自动发起 POST check-updates；检查更新由后端 Coordinator 定时预热，
 *   按钮仅在用户显式点击时触发 force:true 检查。
 */
import type { CoreClient } from '../api.js';
import type {
  AcpRegistryStateView,
  CockpitEngineFullView,
  CockpitEngineId,
  CockpitEngineStatus,
  CockpitLoginSessionView,
  CockpitRotationStrategy,
} from '../cockpit.js';
import { isLoopbackCoreUrl, type NativeOpener } from '../native-open.js';
import { consumeImeKeyEvent, eventTargetElement, markComposerCompositionEnd } from './composer-editor.js';
import {
  renderEnginesAccountsModal,
  renderEnginesAccountsSlots,
  renderEnginesAccountsView,
  resolveAccountPoolMode,
  type AccountActionFeedback,
  type CatalogFilterKind,
  type DiscoveryModalTab,
  type EnginesAccountsViewState,
  type EnginesViewModalState,
  type EnginesViewTab,
} from './engines-accounts.js';
import {
  EnginesStore,
  formatEngineCommandLine,
} from './engines-store.js';
import {
  EnginesSync,
  type EnginesSseEvent,
  type EnginesSyncReason,
} from './engines-sync.js';

export interface EnginesAccountsControllerOptions {
  host: () => HTMLElement | null;
  client: CoreClient;
  opener: NativeOpener;
  isOnline: () => boolean;
  isActiveView?: () => boolean;
  syncDebounceMs?: number;
  onClose: () => void;
  onMutated: () => void;
  onOpenSkills?: (engine: CockpitEngineId) => void;
  onOpenProcesses?: () => void;
  getProcessSummary?: () => string | undefined;
  getLiveEngineStatuses?: () => readonly CockpitEngineStatus[] | undefined;
  /** 远端 Mac 配对模式：只读查看，拦截所有修改/安装/登录/排序命令 */
  readOnly?: boolean;
  /** 是否指向本机同机核心（影响 OAuth 链接自动打开策略） */
  isLocalCore?: () => boolean;
}

type RenderSlotName = 'rail' | 'detail' | 'modal';

interface SavedFocusState {
  selector: string;
  selectionStart: number | null;
  selectionEnd: number | null;
  preserveValue?: string;
}

function parseEnvText(raw: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq <= 0) continue;
    const key = trimmed.slice(0, eq).trim();
    const val = trimmed.slice(eq + 1).trim();
    if (key) out[key] = val;
  }
  return out;
}

/** 支持单引号、双引号与反斜杠转义的命令行拆分，避免含空格的可执行路径被拆坏 */
export function splitCommandLine(raw: string): string[] {
  const out: string[] = [];
  let current = '';
  let quote: '"' | "'" | null = null;
  let tokenStarted = false;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (quote) {
      if (ch === '\\' && quote === '"' && i + 1 < raw.length) {
        current += raw[++i];
      } else if (ch === quote) {
        quote = null;
      } else {
        current += ch;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      tokenStarted = true;
      continue;
    }
    if (ch === '\\' && i + 1 < raw.length) {
      current += raw[++i];
      tokenStarted = true;
      continue;
    }
    if (/\s/.test(ch)) {
      if (tokenStarted || current.length > 0) {
        out.push(current);
        current = '';
        tokenStarted = false;
      }
      continue;
    }
    current += ch;
    tokenStarted = true;
  }
  if (tokenStarted || current.length > 0) out.push(current);
  return out.filter(Boolean);
}

function defaultAuthMode(engine: CockpitEngineId): 'bearer' | 'x-api-key' | 'x-goog-api-key' {
  return engine === 'claude-code' ? 'x-api-key' : engine === 'agy' ? 'x-goog-api-key' : 'bearer';
}

function formatErrorText(error: unknown): string {
  if (error instanceof Error && error.message.trim()) return error.message.trim();
  if (typeof error === 'string' && error.trim()) return error.trim();
  if (error && typeof error === 'object' && 'message' in error && typeof (error as { message?: unknown }).message === 'string') {
    const msg = (error as { message: string }).message.trim();
    if (msg) return msg;
  }
  return '未知错误';
}

export function shouldAutoOpenAuthUrl(
  baseUrl: string,
  login: Pick<CockpitLoginSessionView, 'engine' | 'authUrl' | 'outputTail'>,
  isLocal?: boolean,
): boolean {
  if (!login.authUrl) return false;
  if (!(isLocal ?? isLoopbackCoreUrl(baseUrl))) return true;
  const tail = login.outputTail ?? '';
  if (/\bopening\s+(?:your\s+)?browser\b|starting\s+local\s+login\s+server/i.test(tail)) {
    return false;
  }
  if (
    /\bopen\s+(?:this|the)\s+(?:link|url)\s+in\s+(?:a|your)\s+browser\b|no\s+browser\s+is\s+available|could\s+not\s+open\s+(?:a|your)\s+browser|failed\s+to\s+open\s+(?:a|your)\s+browser/i.test(tail)
    || /redirect_uri=https?(?:%3A%2F%2F|:\/\/)antigravity\.google(?:%2F|\/)oauth-callback/i.test(login.authUrl)
  ) {
    return true;
  }
  return login.engine === 'agy';
}

function sameLoginView(a?: CockpitLoginSessionView, b?: CockpitLoginSessionView): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return a.loginId === b.loginId
    && a.engine === b.engine
    && a.accountId === b.accountId
    && a.status === b.status
    && a.authUrl === b.authUrl
    && a.outputTail === b.outputTail
    && a.error === b.error
    && a.finishedAt === b.finishedAt
    && a.account?.id === b.account?.id;
}

function focusSelectorForElement(el: Element): { selector: string; preserveUncontrolled?: boolean } | undefined {
  if (el.hasAttribute('data-ea-rail-search')) return { selector: '[data-ea-rail-search]' };
  if (el.hasAttribute('data-ea-cmd-input')) return { selector: '[data-ea-cmd-input]' };
  if (el.hasAttribute('data-ea-env-input')) return { selector: '[data-ea-env-input]' };
  if (el.hasAttribute('data-ea-custom-model-input')) return { selector: '[data-ea-custom-model-input]' };
  if (el.hasAttribute('data-ea-catalog-search')) return { selector: '[data-ea-catalog-search]' };
  if (el.hasAttribute('data-ea-pty-input')) return { selector: '[data-ea-pty-input]', preserveUncontrolled: true };
  const field = el.getAttribute('data-ea-field');
  if (field && /^[a-zA-Z0-9_-]+$/.test(field)) {
    return { selector: `[data-ea-field="${field}"]` };
  }
  return undefined;
}

function captureFocusIn(container: HTMLElement): SavedFocusState | undefined {
  if (typeof document === 'undefined') return undefined;
  const active = document.activeElement;
  if (!active || !container.contains(active)) return undefined;
  const info = focusSelectorForElement(active);
  if (!info) return undefined;
  const inputLike = active as HTMLInputElement | HTMLTextAreaElement;
  return {
    selector: info.selector,
    selectionStart: typeof inputLike.selectionStart === 'number' ? inputLike.selectionStart : null,
    selectionEnd: typeof inputLike.selectionEnd === 'number' ? inputLike.selectionEnd : null,
    ...(info.preserveUncontrolled && typeof inputLike.value === 'string' ? { preserveValue: inputLike.value } : {}),
  };
}

function restoreFocusIn(container: HTMLElement, saved?: SavedFocusState): void {
  if (!saved) return;
  const next = container.querySelector<HTMLElement>(saved.selector);
  if (!next) return;
  const inputLike = next as HTMLInputElement | HTMLTextAreaElement;
  if (saved.preserveValue !== undefined && 'value' in inputLike) {
    inputLike.value = saved.preserveValue;
  }
  try {
    next.focus({ preventScroll: true });
  } catch {
    try { next.focus(); } catch { /* ignore */ }
  }
  if (
    saved.selectionStart !== null
    && saved.selectionEnd !== null
    && typeof inputLike.setSelectionRange === 'function'
  ) {
    try {
      inputLike.setSelectionRange(saved.selectionStart, saved.selectionEnd);
    } catch { /* ignore */ }
  }
}

export class EnginesAccountsController {
  readonly store = new EnginesStore();
  private readonly sync: EnginesSync;
  private readonly feedbackTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly installPollTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly composingSlots = new Set<RenderSlotName>();
  private deferredSlotRender = false;
  private destroyed = false;
  private deactivated = false;
  private draggedEngineId?: string;
  private loginPollTimer?: ReturnType<typeof setTimeout>;
  private loginPollToken = 0;
  private loginPollFailures = 0;
  private loadGen = 0;
  private autoOpenedLoginId?: string;
  private checkUpdatesPromise?: Promise<void>;
  private boundHost?: HTMLElement;
  private lastRenderedHost?: HTMLElement;
  private lastHeaderHtml?: string;
  private lastNoticeHtml?: string;
  private lastRailHtml?: string;
  private lastDetailHtml?: string;
  private lastModalHtml?: string;
  private lastFullHtml?: string;

  constructor(private readonly options: EnginesAccountsControllerOptions) {
    this.sync = new EnginesSync({
      debounceMs: options.syncDebounceMs,
      isOnline: () => this.options.isOnline(),
      isActiveView: () => this.isViewVisible(),
      getCurrentSeq: () => this.store.asOfSeq,
      isEventCovered: ev => this.store.isEventCovered(ev),
      fetchSnapshot: (signal, reason) => this.fetchSnapshot(signal, reason),
      onError: (error, reason) => {
        if (reason === 'open' || reason === 'manual') {
          this.store.setNotice({
            text: `读取引擎与账号失败：${formatErrorText(error)}`,
            tone: 'error',
            source: 'error',
          });
          this.render();
        }
      },
    });
  }

  /** 向后兼容只读访问（供现有测试与外部检查读取当前快照） */
  get engines(): CockpitEngineFullView[] {
    return this.store.engines;
  }

  get modal(): EnginesViewModalState | undefined {
    return this.store.modal;
  }

  set modal(next: EnginesViewModalState | undefined) {
    this.store.modal = next;
  }

  private isViewVisible(): boolean {
    if (this.destroyed) return false;
    if (typeof this.options.isActiveView === 'function') {
      return this.options.isActiveView();
    }
    return !this.deactivated;
  }

  async open(engine?: CockpitEngineId): Promise<void> {
    this.deactivated = false;
    this.composingSlots.clear();
    this.deferredSlotRender = false;
    if (engine) {
      this.store.selectedTab = engine;
      this.store.selectedEngine = engine;
    } else {
      this.store.selectedTab = 'all';
    }
    this.store.clearNotice();
    this.clearAllAccountFeedback();
    for (const [eng, sess] of this.store.installsByEngine) {
      if (sess.status !== 'running' && sess.status !== 'verifying') {
        this.store.installsByEngine.delete(eng);
      }
    }
    this.store.confirmDeleteCustom = undefined;
    this.store.updateGuideEngine = undefined;
    this.bindHost();
    this.render();
    await this.sync.activate();
  }

  /**
   * 显式立即拉取一次只读快照（GET /engines + GET /catalog）。
   * 绝不触发任何写操作或 POST check-updates。
   */
  async load(): Promise<void> {
    if (!this.options.isOnline()) return;
    await this.sync.syncNow('manual');
  }

  /** 接收外层 SSE 转发的 engines/accounts 事件（经过防抖、单飞、自回流与隐藏守卫） */
  notifyEvent(ev: EnginesSseEvent): void {
    this.sync.notifyEvent(ev);
  }

  /** 请求一次合并防抖同步（如外部状态刷新完成） */
  requestSync(reason: EnginesSyncReason = 'event'): void {
    this.sync.requestSync(reason);
  }

  /** 视图切换离开 Agent 接入中心：中止在途 GET、清理防抖、复位 IME 组合态并暂停后台安装轮询 */
  deactivate(): void {
    this.deactivated = true;
    this.composingSlots.clear();
    this.deferredSlotRender = false;
    this.sync.deactivate();
    for (const timer of this.installPollTimers.values()) clearTimeout(timer);
    this.installPollTimers.clear();
  }

  destroy(): void {
    this.destroyed = true;
    this.sync.destroy();
    this.dismissLogin();
    this.clearAllAccountFeedback();
    for (const timer of this.installPollTimers.values()) clearTimeout(timer);
    this.installPollTimers.clear();
  }

  private async fetchSnapshot(signal: AbortSignal, reason: EnginesSyncReason): Promise<void> {
    if (!this.options.isOnline()) return;
    const gen = ++this.loadGen;
    const isInitial = !this.store.loadedOnce;
    this.store.setSyncing(true, isInitial);
    if (isInitial) {
      this.render();
    }
    try {
      const [res, cat] = await Promise.all([
        this.options.client.cockpitEngines(signal),
        typeof this.options.client.cockpitCatalog === 'function'
          ? this.options.client.cockpitCatalog(signal).catch(() => undefined)
          : Promise.resolve(undefined),
      ]);
      if (signal.aborted || gen !== this.loadGen || this.destroyed) return;

      const engines = Array.isArray(res?.engines) ? res.engines : [];
      this.store.applyEnginesProjection(engines, {
        asOfSeq: res?.asOfSeq,
        updatesCheckedAt: res?.updatesCheckedAt,
      });

      const activeVisible = this.isViewVisible();
      const canPollInstalls = activeVisible && !this.options.readOnly;
      const serverActiveEngines = new Set<string>();
      for (const eng of this.store.engines) {
        if (eng.activeInstall) {
          serverActiveEngines.add(eng.engine);
          this.store.installsByEngine.set(eng.engine, eng.activeInstall);
          if (canPollInstalls && (eng.activeInstall.status === 'running' || eng.activeInstall.status === 'verifying')) {
            this.scheduleInstallPoll(eng.engine, eng.activeInstall.installId, 700);
          }
        }
      }

      if (cat) {
        this.store.applyCatalogProjection(
          Array.isArray(cat.items) ? cat.items : [],
          cat.registry,
          { asOfSeq: cat.asOfSeq },
        );
        for (const item of this.store.catalogEntries) {
          if (item.activeInstall) {
            serverActiveEngines.add(item.engine);
            this.store.installsByEngine.set(item.engine, item.activeInstall);
            if (canPollInstalls && (item.activeInstall.status === 'running' || item.activeInstall.status === 'verifying')) {
              this.scheduleInstallPoll(item.engine, item.activeInstall.installId, 700);
            }
          }
        }
      }

      // 若离开视图期间某个安装/升级已在后台终结，服务端不再返回 activeInstall；
      // 立即对本地仍为 running/verifying 的会话补一次终态轮询，防止进度面板永久卡住。
      if (canPollInstalls) {
        for (const [eng, sess] of this.store.installsByEngine) {
          if ((sess.status === 'running' || sess.status === 'verifying') && !serverActiveEngines.has(eng)) {
            this.scheduleInstallPoll(eng, sess.installId, 0);
          }
        }
      }
    } catch (error) {
      if (signal.aborted || gen !== this.loadGen || this.destroyed) return;
      if (reason === 'open' || reason === 'manual') {
        this.store.setNotice({
          text: `读取引擎与账号失败：${formatErrorText(error)}`,
          tone: 'error',
          source: 'error',
        });
      }
    } finally {
      if (gen === this.loadGen) {
        this.store.setSyncing(false);
        this.render();
      }
    }
  }

  private setAccountFeedback(accountId: string, feedback: AccountActionFeedback, autoClearMs?: number): void {
    const prev = this.feedbackTimers.get(accountId);
    if (prev) {
      clearTimeout(prev);
      this.feedbackTimers.delete(accountId);
    }
    this.store.accountFeedback.set(accountId, feedback);
    if (autoClearMs && autoClearMs > 0) {
      const timer = setTimeout(() => {
        this.feedbackTimers.delete(accountId);
        if (this.store.accountFeedback.get(accountId) === feedback) {
          this.store.accountFeedback.delete(accountId);
          this.render();
        }
      }, autoClearMs);
      this.feedbackTimers.set(accountId, timer);
    }
  }

  private clearAllAccountFeedback(): void {
    for (const timer of this.feedbackTimers.values()) clearTimeout(timer);
    this.feedbackTimers.clear();
    this.store.accountFeedback.clear();
  }

  private dismissLogin(): void {
    this.stopLoginPoll();
    const login = this.store.modal?.login;
    this.store.modal = undefined;
    this.autoOpenedLoginId = undefined;
    if (login && ['pending', 'waiting_browser'].includes(login.status)) {
      void this.options.client.cancelCockpitLogin(login.loginId).catch(() => {});
    }
  }

  private stopLoginPoll(): void {
    this.loginPollToken++;
    this.loginPollFailures = 0;
    if (this.loginPollTimer) {
      clearTimeout(this.loginPollTimer);
      this.loginPollTimer = undefined;
    }
  }

  private currentEngine(): CockpitEngineFullView | undefined {
    return this.store.currentEngine();
  }

  private engineForAccount(accountId: string, hintEngine?: string): CockpitEngineFullView | undefined {
    return this.store.engineForAccount(accountId, hintEngine);
  }

  private buildViewState(): EnginesAccountsViewState {
    const cur = this.currentEngine();
    const draft = cur ? this.store.getDraft(cur.engine) : undefined;
    return {
      engines: this.store.engines,
      catalogEntries: this.store.catalogEntries,
      registryState: this.store.registryState,
      liveEngineStatuses: this.options.getLiveEngineStatuses?.(),
      selectedTab: this.store.selectedTab,
      selectedEngine: this.store.selectedEngine,
      loading: this.store.initialLoading,
      scanning: this.store.isCommandBusy('scan'),
      checkingUpdates: this.store.isCommandBusy('checkUpdates'),
      refreshingAccounts: this.store.isCommandBusy('refreshPool'),
      notice: this.store.notice ? { text: this.store.notice.text, tone: this.store.notice.tone } : undefined,
      accountFeedback: this.store.accountFeedback,
      expandedAccountIds: this.store.expandedAccountIds,
      railSearch: this.store.railSearch,
      uninstalledOpen: this.store.uninstalledOpen,
      uninstalledShowAll: this.store.uninstalledShowAll,
      installsByEngine: this.store.installsByEngine,
      processSummary: this.options.getProcessSummary?.(),
      canOpenSkills: typeof this.options.onOpenSkills === 'function',
      canOpenProcesses: typeof this.options.onOpenProcesses === 'function',
      commandDraft: draft?.commandValue,
      envDraft: draft?.envValue,
      draftExternalConflict: draft?.externalConflict,
      updatesCheckedAt: this.store.updatesCheckedAt,
      customModelDraft: draft?.customModelDraft ?? '',
      confirmDeleteCustom: this.store.confirmDeleteCustom,
      updateGuideEngine: this.store.updateGuideEngine,
      testResult: cur ? this.store.testResultByEngine.get(cur.engine) : undefined,
      modal: this.store.modal,
      online: this.options.isOnline(),
      readOnly: Boolean(this.options.readOnly),
    };
  }

  render(): void {
    const host = this.options.host();
    if (!host) return;
    if (typeof this.options.isActiveView === 'function' && !this.options.isActiveView()) {
      return;
    }
    this.bindHost();
    const viewState = this.buildViewState();

    let pageBody = host.querySelector<HTMLElement>('[data-ea-page-body]');
    let modalSlot = host.querySelector<HTMLElement>('[data-ea-modal-slot]');
    if (host !== this.lastRenderedHost || !pageBody || !modalSlot) {
      host.innerHTML = `<div class="ea-page" data-ea-view>
        <div class="ea-page-body" data-ea-page-body>
          <header class="ea-header" data-ea-header-slot></header>
          <div class="ea-notice-slot" data-ea-notice-slot></div>
          <div class="ea-content ea-master-detail">
            <aside class="ea-master-rail" aria-label="Agent 引擎列表" data-ea-rail-slot></aside>
            <section class="ea-detail-pane" data-ea-detail-slot></section>
          </div>
        </div>
        <div class="ea-modal-slot" data-ea-modal-slot></div>
      </div>`;
      this.lastRenderedHost = host;
      this.lastHeaderHtml = undefined;
      this.lastNoticeHtml = undefined;
      this.lastRailHtml = undefined;
      this.lastDetailHtml = undefined;
      this.lastModalHtml = undefined;
      this.lastFullHtml = undefined;
      pageBody = host.querySelector<HTMLElement>('[data-ea-page-body]');
      modalSlot = host.querySelector<HTMLElement>('[data-ea-modal-slot]');
    }

    const headerSlot = pageBody?.querySelector<HTMLElement>('[data-ea-header-slot]') ?? null;
    const noticeSlot = pageBody?.querySelector<HTMLElement>('[data-ea-notice-slot]') ?? null;
    const railSlot = pageBody?.querySelector<HTMLElement>('[data-ea-rail-slot]') ?? null;
    const detailSlot = pageBody?.querySelector<HTMLElement>('[data-ea-detail-slot]') ?? null;

    if (!pageBody || !modalSlot || !headerSlot || !noticeSlot || !railSlot || !detailSlot) {
      const fullHtml = renderEnginesAccountsView(viewState);
      if (fullHtml === this.lastFullHtml) return;
      host.innerHTML = fullHtml;
      this.lastFullHtml = fullHtml;
      return;
    }

    const slots = renderEnginesAccountsSlots(viewState);

    if (slots.header !== this.lastHeaderHtml) {
      headerSlot.innerHTML = slots.header;
      this.lastHeaderHtml = slots.header;
    }

    if (slots.notice !== this.lastNoticeHtml) {
      noticeSlot.innerHTML = slots.notice;
      this.lastNoticeHtml = slots.notice;
    }

    if (slots.rail !== this.lastRailHtml) {
      if (this.composingSlots.has('rail')) {
        this.deferredSlotRender = true;
      } else {
        const savedFocus = captureFocusIn(railSlot);
        const railScrollTop = railSlot.scrollTop;
        const railInnerScrollTop = railSlot.querySelector<HTMLElement>('.ea-rail-scroll')?.scrollTop ?? 0;
        railSlot.innerHTML = slots.rail;
        this.lastRailHtml = slots.rail;
        if (railScrollTop > 0) railSlot.scrollTop = railScrollTop;
        const nextRailInner = railSlot.querySelector<HTMLElement>('.ea-rail-scroll');
        if (nextRailInner && railInnerScrollTop > 0) nextRailInner.scrollTop = railInnerScrollTop;
        restoreFocusIn(railSlot, savedFocus);
      }
    }

    if (slots.detail !== this.lastDetailHtml) {
      if (this.composingSlots.has('detail')) {
        this.deferredSlotRender = true;
      } else {
        const savedFocus = captureFocusIn(detailSlot);
        const prevHeroEngine = detailSlot.querySelector<HTMLElement>('[data-ea-engine-hero]')?.dataset.eaEngineHero;
        const cliOpen = Boolean(detailSlot.querySelector<HTMLDetailsElement>('.ea-cli-drawer')?.open);
        const detailScrollTop = detailSlot.scrollTop;
        detailSlot.innerHTML = slots.detail;
        this.lastDetailHtml = slots.detail;
        if (cliOpen && prevHeroEngine === this.store.selectedEngine) {
          const nextDrawer = detailSlot.querySelector<HTMLDetailsElement>('.ea-cli-drawer');
          if (nextDrawer) nextDrawer.open = true;
        }
        if (detailScrollTop > 0) detailSlot.scrollTop = detailScrollTop;
        restoreFocusIn(detailSlot, savedFocus);
      }
    }

    const nextModalHtml = this.store.modal
      ? renderEnginesAccountsModal(
        this.store.modal,
        this.store.engines,
        this.store.catalogEntries,
        this.store.registryState,
        this.store.installsByEngine,
      )
      : '';
    if (nextModalHtml !== this.lastModalHtml) {
      if (this.composingSlots.has('modal')) {
        this.deferredSlotRender = true;
      } else {
        const savedFocus = captureFocusIn(modalSlot);
        const modalScrollTop = modalSlot.querySelector<HTMLElement>('.ea-modal')?.scrollTop ?? 0;
        modalSlot.innerHTML = nextModalHtml;
        this.lastModalHtml = nextModalHtml;
        const nextModal = modalSlot.querySelector<HTMLElement>('.ea-modal');
        if (nextModal && modalScrollTop > 0) nextModal.scrollTop = modalScrollTop;
        restoreFocusIn(modalSlot, savedFocus);
      }
    }
  }

  private slotOfElement(el: Element | null): RenderSlotName | undefined {
    if (!el) return undefined;
    if (el.closest('[data-ea-modal-slot]')) return 'modal';
    if (el.closest('[data-ea-detail-slot]')) return 'detail';
    if (el.closest('[data-ea-rail-slot]')) return 'rail';
    return undefined;
  }

  private bindHost(): void {
    const host = this.options.host();
    if (!host || this.boundHost === host) return;
    this.boundHost = host;

    host.addEventListener('dragstart', event => {
      if (this.options.readOnly) return;
      const target = (event.target as HTMLElement | null)?.closest<HTMLElement>('[data-ea-drag-engine]');
      if (!target?.dataset.eaDragEngine) return;
      this.draggedEngineId = target.dataset.eaDragEngine;
      if (event.dataTransfer) {
        event.dataTransfer.effectAllowed = 'move';
        try { event.dataTransfer.setData('text/plain', this.draggedEngineId); } catch { /* ignore */ }
      }
    });

    host.addEventListener('dragover', event => {
      if (!this.draggedEngineId) return;
      const target = (event.target as HTMLElement | null)?.closest<HTMLElement>('[data-ea-drag-engine]');
      if (!target?.dataset.eaDragEngine || target.dataset.eaDragEngine === this.draggedEngineId) return;
      event.preventDefault();
    });

    host.addEventListener('drop', event => {
      if (this.options.readOnly) { this.draggedEngineId = undefined; return; }
      if (!this.draggedEngineId) return;
      const target = (event.target as HTMLElement | null)?.closest<HTMLElement>('[data-ea-drag-engine]');
      const fromId = this.draggedEngineId;
      this.draggedEngineId = undefined;
      if (!target?.dataset.eaDragEngine || target.dataset.eaDragEngine === fromId) return;
      event.preventDefault();
      void this.reorderEngines(fromId, target.dataset.eaDragEngine);
    });

    host.addEventListener('click', event => {
      const rawTarget = event.target as Node | null;
      const eventEl = rawTarget && 'closest' in rawTarget
        ? rawTarget as HTMLElement
        : rawTarget?.parentElement ?? null;
      for (const openMenu of host.querySelectorAll<HTMLDetailsElement>('details.ea-more-menu[open]')) {
        if (!eventEl || !openMenu.contains(eventEl)) openMenu.open = false;
      }

      const selector = [
        '[data-ea-close]', '[data-ea-scan]', '[data-ea-check-updates]', '[data-ea-toggle-engine]', '[data-ea-open-install]',
        '[data-ea-start-install]', '[data-ea-start-upgrade]', '[data-ea-cancel-install]', '[data-ea-dismiss-upgrade]', '[data-ea-show-update-guide]', '[data-ea-open-docs]', '[data-ea-toggle-uninstalled]',
        '[data-ea-expand-uninstalled-all]', '[data-ea-toggle-expand-all]', '[data-ea-open-skills]',
        '[data-ea-open-processes]', '[data-ea-select-engine]', '[data-ea-pick-candidate]', '[data-ea-reset-draft]',
        '[data-ea-test-cmd]', '[data-ea-save-cmd]', '[data-ea-refresh-pool]', '[data-ea-open-add]',
        '[data-ea-open-discovery]', '[data-ea-discovery-tab]', '[data-ea-catalog-filter]',
        '[data-ea-catalog-open]', '[data-ea-quick-enable]', '[data-ea-copy-install]', '[data-ea-copy-cmd]',
        '[data-ea-sync-registry]', '[data-ea-prefill-custom]', '[data-ea-probe-custom]', '[data-ea-create-custom]',
        '[data-ea-open-env-profile]', '[data-ea-save-env-profile]',
        '[data-ea-set-default-model]', '[data-ea-toggle-hide-model]', '[data-ea-add-custom-model]',
        '[data-ea-ask-delete-custom]', '[data-ea-confirm-delete-custom]', '[data-ea-cancel-delete-custom]',
        '[data-ea-activate]', '[data-ea-clear-cooldown]', '[data-ea-recover]', '[data-ea-relogin]',
        '[data-ea-refresh-one]', '[data-ea-move-up]', '[data-ea-move-down]', '[data-ea-toggle-acct]',
        '[data-ea-delete]', '[data-ea-toggle-expand]', '[data-ea-modal-close]', '[data-ea-modal-tab]',
        '[data-ea-modal-engine]', '[data-ea-tos-confirm]', '[data-ea-start-oauth]', '[data-ea-open-auth-url]',
        '[data-ea-copy-auth-url]', '[data-ea-pty-send]', '[data-ea-cancel-login]', '[data-ea-test-relay]',
        '[data-ea-save-relay]',
      ].join(',');

      const target = eventEl?.closest<HTMLElement>(selector);
      if (!target) return;

      const parentMenu = target.closest<HTMLDetailsElement>('details.ea-more-menu[open]');
      if (parentMenu && !target.matches('summary')) parentMenu.open = false;

      if (target.hasAttribute('data-ea-close')) {
        this.dismissLogin();
        this.deactivate();
        this.options.onClose();
        return;
      }
      if (this.options.readOnly) {
        if (target.dataset.eaOpenInstall) {
          event.stopPropagation();
          this.openInstallPanel(target.dataset.eaOpenInstall);
          return;
        }
        if (target.dataset.eaOpenDocs) {
          const docsUrl = target.dataset.eaOpenDocs.trim();
          if (/^https?:\/\//i.test(docsUrl)) {
            void this.openBrowserUrl(docsUrl, { manual: true });
          }
          return;
        }
        if (target.hasAttribute('data-ea-toggle-uninstalled')) {
          this.store.uninstalledOpen = !this.store.uninstalledOpen;
          this.render();
          return;
        }
        if (target.hasAttribute('data-ea-expand-uninstalled-all')) {
          this.store.uninstalledShowAll = true;
          this.render();
          return;
        }
        if (target.hasAttribute('data-ea-toggle-expand-all')) {
          this.toggleExpandAll();
          return;
        }
        if (target.dataset.eaOpenSkills) {
          event.stopPropagation();
          this.options.onOpenSkills?.(target.dataset.eaOpenSkills);
          return;
        }
        if (target.hasAttribute('data-ea-open-processes')) {
          this.options.onOpenProcesses?.();
          return;
        }
        if (target.dataset.eaToggleExpand) {
          if (eventEl?.closest('button, details.ea-more-menu')) return;
          this.toggleAccountExpand(target.dataset.eaToggleExpand);
          return;
        }
        if (target.dataset.eaSelectEngine) {
          const next = target.dataset.eaSelectEngine as EnginesViewTab;
          this.store.selectedTab = next;
          if (next !== 'all') this.store.selectedEngine = next;
          this.store.clearNotice();
          this.store.updateGuideEngine = undefined;
          this.render();
          return;
        }
        if (target.dataset.eaCopyInstall) {
          void this.copyText(target.dataset.eaCopyCmd ?? '', target.dataset.eaCopyInstall);
          return;
        }
        if (target.dataset.eaCopyCmd) {
          void this.copyText(target.dataset.eaCopyCmd);
          return;
        }
        return;
      }
      if (target.hasAttribute('data-ea-scan')) { void this.scanEngines(); return; }
      if (target.hasAttribute('data-ea-check-updates')) { void this.checkEngineUpdates(); return; }
      if (target.dataset.eaToggleEngine) {
        event.stopPropagation();
        void this.toggleEngineById(target.dataset.eaToggleEngine, target.dataset.eaNextEnabled === '1');
        return;
      }
      if (target.dataset.eaOpenInstall) {
        event.stopPropagation();
        this.openInstallPanel(target.dataset.eaOpenInstall);
        return;
      }
      if (target.dataset.eaStartInstall) {
        void this.startInstallEngine(target.dataset.eaStartInstall);
        return;
      }
      if (target.dataset.eaStartUpgrade) {
        void this.startUpgradeEngine(target.dataset.eaStartUpgrade);
        return;
      }
      if (target.dataset.eaCancelInstall) {
        void this.cancelInstallEngine(target.dataset.eaCancelInstall);
        return;
      }
      if (target.dataset.eaDismissUpgrade) {
        this.store.installsByEngine.delete(target.dataset.eaDismissUpgrade);
        this.render();
        return;
      }
      if (target.dataset.eaShowUpdateGuide) {
        const engId = target.dataset.eaShowUpdateGuide;
        this.store.updateGuideEngine = engId;
        this.render();
        const drawer = host.querySelector<HTMLDetailsElement>('.ea-cli-drawer');
        if (drawer) drawer.open = true;
        const row = host.querySelector<HTMLElement>(`[data-ea-update-row="${engId}"]`);
        if (row && typeof row.scrollIntoView === 'function') {
          try { row.scrollIntoView({ behavior: 'smooth', block: 'nearest' }); } catch { /* ignore */ }
        }
        return;
      }
      if (target.dataset.eaOpenDocs) {
        const docsUrl = target.dataset.eaOpenDocs.trim();
        if (/^https?:\/\//i.test(docsUrl)) {
          void this.openBrowserUrl(docsUrl, { manual: true });
        }
        return;
      }
      if (target.hasAttribute('data-ea-toggle-uninstalled')) {
        this.store.uninstalledOpen = !this.store.uninstalledOpen;
        this.render();
        return;
      }
      if (target.hasAttribute('data-ea-expand-uninstalled-all')) {
        this.store.uninstalledShowAll = true;
        this.render();
        return;
      }
      if (target.hasAttribute('data-ea-toggle-expand-all')) {
        this.toggleExpandAll();
        return;
      }
      if (target.dataset.eaOpenSkills) {
        event.stopPropagation();
        this.options.onOpenSkills?.(target.dataset.eaOpenSkills);
        return;
      }
      if (target.hasAttribute('data-ea-open-processes')) {
        this.options.onOpenProcesses?.();
        return;
      }
      if (target.dataset.eaToggleExpand) {
        if (eventEl?.closest('button, details.ea-more-menu')) return;
        this.toggleAccountExpand(target.dataset.eaToggleExpand);
        return;
      }
      if (target.dataset.eaSelectEngine) {
        const next = target.dataset.eaSelectEngine as EnginesViewTab;
        this.store.selectedTab = next;
        if (next !== 'all') {
          this.store.selectedEngine = next;
        }
        this.store.clearNotice();
        this.store.updateGuideEngine = undefined;
        this.render();
        return;
      }
      if (target.dataset.eaOpenDiscovery) {
        const dTab = (target.dataset.eaOpenDiscovery as DiscoveryModalTab) || 'catalog';
        this.store.modal = {
          kind: 'discovery',
          engine: this.store.selectedEngine,
          discoveryTab: dTab,
          catalogFilter: 'all',
          catalogQuery: '',
          customProtocol: 'acp',
        };
        this.render();
        if (!this.store.catalogEntries.length && typeof this.options.client.cockpitCatalog === 'function') {
          void this.refreshCatalog();
        }
        return;
      }
      if (target.dataset.eaDiscoveryTab && this.store.modal?.kind === 'discovery') {
        this.store.modal = { ...this.store.modal, discoveryTab: target.dataset.eaDiscoveryTab as DiscoveryModalTab, error: undefined };
        this.render();
        return;
      }
      if (target.dataset.eaCatalogFilter && this.store.modal?.kind === 'discovery') {
        this.store.modal = { ...this.store.modal, catalogFilter: target.dataset.eaCatalogFilter as CatalogFilterKind };
        this.render();
        return;
      }
      if (target.dataset.eaCatalogOpen) {
        const eng = target.dataset.eaCatalogOpen;
        this.store.modal = undefined;
        this.store.selectedTab = eng;
        this.store.selectedEngine = eng;
        this.render();
        return;
      }
      if (target.dataset.eaQuickEnable) {
        void this.quickEnableEngine(target.dataset.eaQuickEnable);
        return;
      }
      if (target.dataset.eaCopyInstall) {
        const cmd = target.dataset.eaCopyCmd ?? '';
        void this.copyText(cmd, target.dataset.eaCopyInstall);
        return;
      }
      if (target.dataset.eaCopyCmd) {
        void this.copyText(target.dataset.eaCopyCmd);
        return;
      }
      if (target.hasAttribute('data-ea-sync-registry')) { void this.syncRegistry(); return; }
      if (target.dataset.eaPrefillCustom && this.store.modal?.kind === 'discovery') {
        const entry = this.store.registryState?.items.find(i => i.id === target.dataset.eaPrefillCustom);
        if (entry) {
          this.store.modal = {
            ...this.store.modal,
            discoveryTab: 'custom',
            customName: entry.name,
            customProtocol: 'acp',
            customCommand: formatEngineCommandLine(entry.suggestedCommand),
            customProbe: undefined,
            error: undefined,
          };
          this.render();
        }
        return;
      }
      if (target.hasAttribute('data-ea-probe-custom')) { void this.probeCustomEngine(); return; }
      if (target.hasAttribute('data-ea-create-custom')) { void this.createCustomEngine(); return; }
      if (target.dataset.eaOpenEnvProfile) {
        this.store.modal = {
          kind: 'add-env-profile',
          engine: target.dataset.eaOpenEnvProfile,
          label: '',
          profileEnv: '',
          apiKey: '',
        };
        this.render();
        return;
      }
      if (target.hasAttribute('data-ea-save-env-profile')) { void this.saveEnvProfile(); return; }
      if (target.dataset.eaSetDefaultModel) { void this.setDefaultModel(target.dataset.eaSetDefaultModel); return; }
      if (target.dataset.eaToggleHideModel) { void this.toggleHideModel(target.dataset.eaToggleHideModel); return; }
      if (target.hasAttribute('data-ea-add-custom-model')) { void this.addCustomModel(); return; }
      if (target.dataset.eaAskDeleteCustom) {
        this.store.confirmDeleteCustom = target.dataset.eaAskDeleteCustom;
        this.render();
        return;
      }
      if (target.hasAttribute('data-ea-cancel-delete-custom')) {
        this.store.confirmDeleteCustom = undefined;
        this.render();
        return;
      }
      if (target.dataset.eaConfirmDeleteCustom) {
        void this.deleteCustomEngine(target.dataset.eaConfirmDeleteCustom);
        return;
      }
      if (target.hasAttribute('data-ea-reset-draft')) {
        const cur = this.currentEngine();
        if (cur) {
          this.store.resetDraftToServer(cur.engine);
          this.render();
        }
        return;
      }
      if (target.dataset.eaPickCandidate) {
        const cur = this.currentEngine();
        const path = target.dataset.eaPickCandidate;
        if (cur) {
          const matched = cur.candidates.find(c => c.path === path);
          const isMagpie = cur.engine === 'agy' && (matched?.wrapper === 'magpie' || /magpie/i.test(path));
          const nextCmd = cur.engine === 'codex'
            ? `${path} app-server`
            : cur.engine === 'agy'
              ? (isMagpie ? `${path} agy run acp` : `${path} acp`)
              : path;
          this.store.setCommandDraft(cur.engine, nextCmd);
          this.render();
        }
        return;
      }
      if (target.hasAttribute('data-ea-test-cmd')) { void this.testCommand(); return; }
      if (target.hasAttribute('data-ea-save-cmd')) { void this.saveCommand(); return; }
      if (target.hasAttribute('data-ea-refresh-pool')) { void this.refreshPool(); return; }
      if (target.dataset.eaOpenAdd) {
        const cur = this.currentEngine();
        const defaultFull = this.store.engines.find(e => resolveAccountPoolMode(e) === 'full-isolated')?.engine ?? this.store.selectedEngine;
        const engId = cur && resolveAccountPoolMode(cur) === 'full-isolated' ? cur.engine : defaultFull;
        this.store.modal = {
          kind: 'add-account',
          engine: engId,
          allowPickEngine: this.store.selectedTab === 'all',
          tab: target.dataset.eaOpenAdd === 'relay' ? 'relay' : 'oauth',
          relayKind: 'relay',
          authMode: defaultAuthMode(engId),
        };
        this.render();
        return;
      }
      if (target.dataset.eaModalEngine && this.store.modal?.kind === 'add-account' && !this.store.modal.login) {
        const nextEng = target.dataset.eaModalEngine as CockpitEngineId;
        this.store.modal = {
          ...this.store.modal,
          engine: nextEng,
          authMode: defaultAuthMode(nextEng),
          error: undefined,
          testMessage: undefined,
        };
        this.render();
        return;
      }
      const acctEngineHint = target.dataset.eaAcctEngine;
      if (target.dataset.eaActivate) { void this.activateAccount(target.dataset.eaActivate, acctEngineHint); return; }
      if (target.dataset.eaClearCooldown) { void this.clearCooldown(target.dataset.eaClearCooldown); return; }
      if (target.dataset.eaRecover) { void this.recoverAccount(target.dataset.eaRecover); return; }
      if (target.dataset.eaRelogin) { void this.reloginAccount(target.dataset.eaRelogin, acctEngineHint); return; }
      if (target.dataset.eaRefreshOne) { void this.refreshPool(target.dataset.eaRefreshOne, acctEngineHint); return; }
      if (target.dataset.eaMoveUp) { void this.moveAccount(target.dataset.eaMoveUp, -1, acctEngineHint); return; }
      if (target.dataset.eaMoveDown) { void this.moveAccount(target.dataset.eaMoveDown, 1, acctEngineHint); return; }
      if (target.dataset.eaToggleAcct) {
        void this.toggleAccount(target.dataset.eaToggleAcct, target.dataset.eaNextEnabled === '1');
        return;
      }
      if (target.dataset.eaDelete) { void this.deleteAccount(target.dataset.eaDelete); return; }
      if (target.hasAttribute('data-ea-modal-close')) {
        this.dismissLogin();
        this.render();
        return;
      }
      if (target.dataset.eaModalTab && this.store.modal?.kind === 'add-account') {
        this.store.modal = { ...this.store.modal, tab: target.dataset.eaModalTab as 'oauth' | 'relay', error: undefined, testMessage: undefined };
        this.render();
        return;
      }
      if (target.hasAttribute('data-ea-tos-confirm')) { void this.confirmRotationTos(); return; }
      if (target.hasAttribute('data-ea-start-oauth')) { void this.startOAuth(); return; }
      if (target.hasAttribute('data-ea-open-auth-url')) {
        const url = target.dataset.eaOpenAuthUrl || this.store.modal?.login?.authUrl;
        if (url) void this.openBrowserUrl(url, { manual: true });
        return;
      }
      if (target.hasAttribute('data-ea-copy-auth-url')) {
        const url = target.dataset.eaCopyAuthUrl || this.store.modal?.login?.authUrl;
        if (url) void this.copyAuthUrl(url);
        return;
      }
      if (target.hasAttribute('data-ea-pty-send')) {
        const input = host.querySelector<HTMLInputElement>('[data-ea-pty-input]');
        if (input && this.store.modal?.login) {
          const text = input.value;
          input.value = '';
          void this.sendPtyInput(this.store.modal.login.loginId, text);
        }
        return;
      }
      if (target.hasAttribute('data-ea-cancel-login') && this.store.modal?.login) {
        void this.cancelOAuth(this.store.modal.login.loginId);
        return;
      }
      if (target.hasAttribute('data-ea-test-relay')) { void this.testRelay(); return; }
      if (target.hasAttribute('data-ea-save-relay')) { void this.saveRelay(); return; }
    });

    host.addEventListener('change', event => {
      if (this.options.readOnly) return;
      const target = event.target as HTMLInputElement | HTMLSelectElement | null;
      if (!target) return;
      if (target.hasAttribute('data-ea-engine-enabled')) {
        void this.toggleEngineEnabled((target as HTMLInputElement).checked);
        return;
      }
      if (target.hasAttribute('data-ea-rotation-toggle')) {
        void this.toggleRotation((target as HTMLInputElement).checked);
        return;
      }
      if (target.hasAttribute('data-ea-rotation-strategy')) {
        void this.updateRotationSettings({ rotationStrategy: target.value as CockpitRotationStrategy });
        return;
      }
      if (target.hasAttribute('data-ea-preempt-select')) {
        const val = target.value ? Number(target.value) : null;
        void this.updateRotationSettings({ rotationPreemptPercent: val });
        return;
      }
      if (target.dataset.eaField && this.store.modal) {
        this.updateModalField(target.dataset.eaField, target);
      }
    });

    host.addEventListener('input', event => {
      const target = event.target as HTMLInputElement | HTMLTextAreaElement | null;
      if (!target) return;
      if (target.hasAttribute('data-ea-cmd-input')) {
        const cur = this.currentEngine();
        if (cur) this.store.setCommandDraft(cur.engine, target.value);
        return;
      }
      if (target.hasAttribute('data-ea-env-input')) {
        const cur = this.currentEngine();
        if (cur) this.store.setEnvDraft(cur.engine, target.value);
        return;
      }
      if (target.hasAttribute('data-ea-custom-model-input')) {
        const cur = this.currentEngine();
        if (cur) this.store.setCustomModelDraft(cur.engine, target.value);
        return;
      }
      if (target.hasAttribute('data-ea-rail-search')) {
        this.store.railSearch = target.value;
        this.render();
        return;
      }
      if (target.hasAttribute('data-ea-catalog-search') && this.store.modal?.kind === 'discovery') {
        this.store.modal.catalogQuery = target.value;
        this.render();
        return;
      }
      if (target.dataset.eaField && this.store.modal) {
        this.updateModalField(target.dataset.eaField, target);
      }
    });

    host.addEventListener('compositionstart', event => {
      const el = eventTargetElement(event.target);
      const slot = this.slotOfElement(el);
      if (slot) this.composingSlots.add(slot);
    });

    host.addEventListener('compositionend', event => {
      const el = eventTargetElement(event.target);
      markComposerCompositionEnd(el ?? event.target);
      const slot = this.slotOfElement(el);
      if (slot) this.composingSlots.delete(slot);
      if (this.deferredSlotRender && this.composingSlots.size === 0) {
        this.deferredSlotRender = false;
        this.render();
      }
    });

    // WKWebView 在 IME 组字中途失焦或节点移除时可能不触发 compositionend：focusout 时及时兜底解冻
    host.addEventListener('focusout', event => {
      if (this.composingSlots.size === 0) return;
      const el = eventTargetElement(event.target);
      const slot = this.slotOfElement(el);
      if (slot) this.composingSlots.delete(slot);
      else this.composingSlots.clear();
      if (this.deferredSlotRender && this.composingSlots.size === 0) {
        this.deferredSlotRender = false;
        this.render();
      }
    });

    host.addEventListener('keydown', event => {
      const target = eventTargetElement(event.target) as HTMLInputElement | null;
      if (!target) return;
      if (target.hasAttribute('data-ea-pty-input')) {
        if (this.options.readOnly) return;
        if (consumeImeKeyEvent(event, { target })) return;
        if (event.key === 'Enter' && this.store.modal?.login) {
          event.preventDefault();
          const text = target.value;
          target.value = '';
          void this.sendPtyInput(this.store.modal.login.loginId, text);
        }
      } else if (target.hasAttribute('data-ea-custom-model-input')) {
        if (this.options.readOnly) return;
        if (consumeImeKeyEvent(event, { target })) return;
        if (event.key === 'Enter') {
          event.preventDefault();
          void this.addCustomModel();
        }
      } else if (target.hasAttribute('data-ea-toggle-expand') && (event.key === 'Enter' || event.key === ' ')) {
        if (target === event.target) {
          event.preventDefault();
          const acctId = target.getAttribute('data-ea-toggle-expand');
          if (acctId) this.toggleAccountExpand(acctId);
        }
      }
    });

    host.addEventListener('toggle', event => {
      const target = event.target as HTMLDetailsElement | null;
      if (target?.classList?.contains('ea-pty-box') && this.store.modal?.kind === 'add-account' && this.store.modal.login) {
        this.store.modal.showPty = target.open;
      }
      if (target?.classList?.contains('ea-cli-drawer') && !target.open) {
        this.store.updateGuideEngine = undefined;
      }
    }, true);
  }

  private updateModalField(field: string, el: HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement): void {
    const modal = this.store.modal;
    if (!modal) return;
    if (field === 'sso') {
      modal.sso = (el as HTMLInputElement).checked;
    } else if (field === 'relayKind') {
      modal.relayKind = el.value === 'api_key' ? 'api_key' : 'relay';
      this.render();
    } else if (field === 'claudeMode') {
      modal.claudeMode = el.value === 'console' ? 'console' : 'claudeai';
    } else if (field === 'authMode') {
      modal.authMode = el.value as 'bearer' | 'x-api-key' | 'x-goog-api-key';
    } else if (field === 'label') {
      modal.label = el.value;
    } else if (field === 'baseUrl') {
      modal.baseUrl = el.value;
    } else if (field === 'apiKey') {
      modal.apiKey = el.value;
    } else if (field === 'defaultModel') {
      modal.defaultModel = el.value;
    } else if (field === 'profileEnv') {
      modal.profileEnv = el.value;
    } else if (field === 'customName') {
      modal.customName = el.value;
    } else if (field === 'customProtocol') {
      modal.customProtocol = el.value === 'pi-rpc' ? 'pi-rpc' : 'acp';
      modal.customProbe = undefined;
      this.render();
    } else if (field === 'customCommand') {
      modal.customCommand = el.value;
    } else if (field === 'customEnv') {
      modal.customEnv = el.value;
    } else if (field === 'customDefaultModel') {
      modal.customDefaultModel = el.value;
    }
  }

  private async refreshCatalog(): Promise<void> {
    if (typeof this.options.client.cockpitCatalog !== 'function') return;
    try {
      const cat = await this.options.client.cockpitCatalog();
      this.store.applyCatalogProjection(cat.items ?? [], cat.registry, { asOfSeq: cat.asOfSeq });
      this.render();
    } catch { /* ignore */ }
  }

  private async syncRegistry(): Promise<void> {
    if (this.options.readOnly) return;
    if (!this.store.modal || this.store.modal.kind !== 'discovery') return;
    this.store.modal.syncingRegistry = true;
    this.render();
    try {
      const res = await this.options.client.syncAcpRegistry();
      const nextState = res && Array.isArray((res as AcpRegistryStateView).items)
        ? (res as AcpRegistryStateView)
        : (res as unknown as { registry?: AcpRegistryStateView })?.registry;
      if (nextState) this.store.setRegistryState(nextState);
    } catch (error) {
      this.store.setNotice({ text: `同步 ACP Registry 失败：${formatErrorText(error)}`, tone: 'error', source: 'command' });
    } finally {
      if (this.store.modal?.kind === 'discovery') this.store.modal.syncingRegistry = false;
      this.render();
    }
  }

  private async quickEnableEngine(engine: string): Promise<void> {
    if (this.options.readOnly) return;
    try {
      const res = await this.options.client.updateCockpitEngine(engine, { enabled: true });
      this.store.applyEnginesProjection(res.engines, { asOfSeq: res.asOfSeq });
      this.store.selectedTab = engine;
      this.store.selectedEngine = engine;
      if (this.store.modal?.kind === 'discovery') this.store.modal = undefined;
      this.store.setNotice({ text: `已启用 ${res.engine.displayName}，可立即用于会话、交接与协作`, source: 'command' });
      this.options.onMutated();
      void this.refreshCatalog();
    } catch (error) {
      this.store.setNotice({ text: `启用失败：${formatErrorText(error)}`, tone: 'error', source: 'command' });
    }
    this.render();
  }

  private async reorderEngines(fromId: string, toId: string): Promise<void> {
    if (this.options.readOnly) return;
    const ids = this.store.engines.map(e => e.engine);
    const fromIdx = ids.indexOf(fromId);
    const toIdx = ids.indexOf(toId);
    if (fromIdx < 0 || toIdx < 0 || fromIdx === toIdx) return;
    const [moved] = ids.splice(fromIdx, 1);
    ids.splice(toIdx, 0, moved);
    try {
      const res = await this.options.client.reorderCockpitEngines(ids);
      this.store.applyEnginesProjection(res.engines, { asOfSeq: res.asOfSeq });
      this.options.onMutated();
    } catch (error) {
      this.store.setNotice({ text: `保存顺序失败：${formatErrorText(error)}`, tone: 'error', source: 'command' });
    }
    this.render();
  }

  private async probeCustomEngine(): Promise<void> {
    if (this.options.readOnly) return;
    if (!this.store.modal || this.store.modal.kind !== 'discovery') return;
    const parts = splitCommandLine(this.store.modal.customCommand ?? '');
    if (!parts.length) {
      this.store.modal.error = '请先填写启动命令';
      this.render();
      return;
    }
    this.store.modal.busy = true;
    this.store.modal.error = undefined;
    this.store.modal.customProbe = undefined;
    this.render();
    try {
      const env = parseEnvText(this.store.modal.customEnv ?? '');
      const result = await this.options.client.probeCustomEngine({
        protocol: this.store.modal.customProtocol ?? 'acp',
        command: parts,
        ...(Object.keys(env).length ? { env } : {}),
      });
      if (this.store.modal?.kind === 'discovery') this.store.modal.customProbe = result;
    } catch (error) {
      if (this.store.modal?.kind === 'discovery') this.store.modal.error = formatErrorText(error);
    } finally {
      if (this.store.modal?.kind === 'discovery') this.store.modal.busy = false;
      this.render();
    }
  }

  private async createCustomEngine(): Promise<void> {
    if (this.options.readOnly) return;
    if (!this.store.modal || this.store.modal.kind !== 'discovery') return;
    const displayName = (this.store.modal.customName ?? '').trim();
    const parts = splitCommandLine(this.store.modal.customCommand ?? '');
    if (!displayName) { this.store.modal.error = '请填写显示名称'; this.render(); return; }
    if (!parts.length) { this.store.modal.error = '请填写启动命令'; this.render(); return; }
    this.store.modal.busy = true;
    this.store.modal.error = undefined;
    this.render();
    try {
      const env = parseEnvText(this.store.modal.customEnv ?? '');
      const res = await this.options.client.createCustomEngine({
        displayName,
        protocol: this.store.modal.customProtocol ?? 'acp',
        command: parts,
        ...(Object.keys(env).length ? { env } : {}),
        ...(this.store.modal.customDefaultModel?.trim() ? { defaultModel: this.store.modal.customDefaultModel.trim() } : {}),
        enabled: true,
      });
      this.store.applyEnginesProjection(res.engines, { asOfSeq: res.asOfSeq });
      this.store.selectedTab = res.engine.engine;
      this.store.selectedEngine = res.engine.engine;
      this.store.modal = undefined;
      this.store.setNotice({ text: `已接入自定义引擎「${res.engine.displayName}」`, source: 'command' });
      this.options.onMutated();
      void this.refreshCatalog();
    } catch (error) {
      if (this.store.modal?.kind === 'discovery') {
        this.store.modal.busy = false;
        this.store.modal.error = formatErrorText(error);
      }
    }
    this.render();
  }

  private async deleteCustomEngine(engine: string): Promise<void> {
    if (this.options.readOnly) return;
    try {
      const res = await this.options.client.deleteCustomEngine(engine);
      this.store.deleteEngineEphemeral(engine);
      this.store.applyEnginesProjection(res.engines, { asOfSeq: res.asOfSeq });
      this.store.selectedTab = 'all';
      this.store.selectedEngine = this.store.engines[0]?.engine ?? 'agy';
      this.store.setNotice({ text: `已删除自定义引擎 ${engine}`, source: 'command' });
      this.options.onMutated();
      void this.refreshCatalog();
    } catch (error) {
      this.store.setNotice({ text: `删除失败：${formatErrorText(error)}`, tone: 'error', source: 'command' });
    }
    this.render();
  }

  private async saveEnvProfile(): Promise<void> {
    if (this.options.readOnly) return;
    if (!this.store.modal || this.store.modal.kind !== 'add-env-profile') return;
    const label = (this.store.modal.label ?? '').trim();
    if (!label) { this.store.modal.error = '请填写 Profile 名称'; this.render(); return; }
    const extraEnv = parseEnvText(this.store.modal.profileEnv ?? '');
    this.store.modal.busy = true;
    this.store.modal.error = undefined;
    this.render();
    try {
      const res = await this.options.client.addCockpitAccount(this.store.modal.engine, {
        kind: 'env_profile',
        label,
        ...(this.store.modal.apiKey?.trim() ? { apiKey: this.store.modal.apiKey.trim() } : {}),
        config: { extraEnv },
      });
      if (res.engine) this.store.applySingleEngineProjection(res.engine, { asOfSeq: res.asOfSeq });
      this.store.modal = undefined;
      this.store.setNotice({ text: `已保存环境 Profile「${label}」`, source: 'command' });
      this.options.onMutated();
    } catch (error) {
      if (this.store.modal) {
        this.store.modal.busy = false;
        this.store.modal.error = formatErrorText(error);
      }
    }
    this.render();
  }

  private async setDefaultModel(modelId: string): Promise<void> {
    if (this.options.readOnly) return;
    const cur = this.currentEngine();
    if (!cur) return;
    try {
      const nextDefault = cur.modelPrefs?.defaultModel === modelId ? undefined : modelId;
      const res = await this.options.client.updateEngineModelPrefs(cur.engine, {
        ...(cur.modelPrefs ?? {}),
        defaultModel: nextDefault,
      });
      this.store.applyEnginesProjection(res.engines, { asOfSeq: res.asOfSeq });
      this.options.onMutated();
    } catch (error) {
      this.store.setNotice({ text: formatErrorText(error), tone: 'error', source: 'command' });
    }
    this.render();
  }

  private async toggleHideModel(modelId: string): Promise<void> {
    if (this.options.readOnly) return;
    const cur = this.currentEngine();
    if (!cur) return;
    const hidden = new Set(cur.modelPrefs?.hiddenModels ?? []);
    if (hidden.has(modelId)) hidden.delete(modelId);
    else hidden.add(modelId);
    try {
      const res = await this.options.client.updateEngineModelPrefs(cur.engine, {
        ...(cur.modelPrefs ?? {}),
        hiddenModels: [...hidden],
      });
      this.store.applyEnginesProjection(res.engines, { asOfSeq: res.asOfSeq });
      this.options.onMutated();
    } catch (error) {
      this.store.setNotice({ text: formatErrorText(error), tone: 'error', source: 'command' });
    }
    this.render();
  }

  private async addCustomModel(): Promise<void> {
    if (this.options.readOnly) return;
    const cur = this.currentEngine();
    if (!cur) return;
    const nextModel = this.store.getDraft(cur.engine).customModelDraft.trim();
    if (!nextModel) return;
    const customModels = [...new Set([...(cur.modelPrefs?.customModels ?? []), nextModel])];
    try {
      const res = await this.options.client.updateEngineModelPrefs(cur.engine, {
        ...(cur.modelPrefs ?? {}),
        customModels,
      });
      this.store.applyEnginesProjection(res.engines, { asOfSeq: res.asOfSeq });
      this.store.setCustomModelDraft(cur.engine, '');
      this.store.setNotice({ text: `已添加自定义模型 ${nextModel}`, source: 'command' });
      this.options.onMutated();
    } catch (error) {
      this.store.setNotice({ text: formatErrorText(error), tone: 'error', source: 'command' });
    }
    this.render();
  }

  private async copyText(text: string, copiedKey?: string): Promise<void> {
    const val = text.trim();
    if (!val) return;
    let copied = false;
    try {
      if (typeof navigator !== 'undefined' && typeof navigator.clipboard?.writeText === 'function') {
        await navigator.clipboard.writeText(val);
        copied = true;
      }
    } catch { /* fallback */ }
    if (!copied && typeof document !== 'undefined' && typeof document.execCommand === 'function') {
      try {
        const area = document.createElement('textarea');
        area.value = val;
        area.setAttribute('readonly', '');
        area.style.position = 'fixed';
        area.style.opacity = '0';
        document.body.appendChild(area);
        area.select();
        copied = document.execCommand('copy');
        area.remove();
      } catch { /* ignore */ }
    }
    if (copiedKey && this.store.modal?.kind === 'discovery') {
      this.store.modal.copiedKey = copiedKey;
    } else {
      this.store.setNotice({ text: copied ? `已复制命令：${val}` : `请手动复制命令：${val}`, source: 'command' });
    }
    this.render();
  }

  private async scanEngines(): Promise<void> {
    if (this.options.readOnly) return;
    if (!this.store.beginCommand('scan')) return;
    this.store.clearNotice();
    this.render();
    try {
      const res = await this.options.client.scanCockpitEngines();
      this.store.applyEnginesProjection(res.engines, { asOfSeq: res.asOfSeq });
      const installedCount = res.engines.filter(e => e.installed).length;
      this.store.setNotice({
        text: `扫描完成：已发现 ${installedCount} / ${res.engines.length} 个本机 CLI 引擎`,
        source: 'command',
      });
      this.options.onMutated();
      void this.refreshCatalog();
    } catch (error) {
      this.store.setNotice({ text: `扫描失败：${formatErrorText(error)}`, tone: 'error', source: 'command' });
    } finally {
      this.store.endCommand('scan');
      this.render();
    }
  }

  private async toggleEngineEnabled(enabled: boolean): Promise<void> {
    const cur = this.currentEngine();
    if (!cur) return;
    await this.toggleEngineById(cur.engine, enabled);
  }

  private async toggleEngineById(engine: string, enabled: boolean): Promise<void> {
    if (this.options.readOnly) return;
    try {
      const res = await this.options.client.updateCockpitEngine(engine, { enabled });
      this.store.applyEnginesProjection(res.engines, { asOfSeq: res.asOfSeq });
      const catEntry = this.store.catalogEntries.find(c => c.engine === engine);
      const label = res.engine?.displayName ?? catEntry?.displayName ?? engine;
      this.store.setNotice({
        text: enabled ? `已启用 ${label}` : `已关闭 ${label}（后台将跳过探测）`,
        source: 'command',
      });
      this.options.onMutated();
      void this.refreshCatalog();
    } catch (error) {
      this.store.setNotice({ text: formatErrorText(error), tone: 'error', source: 'command' });
    }
    this.render();
  }

  private toggleAccountExpand(accountId: string): void {
    if (this.store.expandedAccountIds.has(accountId)) this.store.expandedAccountIds.delete(accountId);
    else this.store.expandedAccountIds.add(accountId);
    this.render();
  }

  private toggleExpandAll(): void {
    const scopeEngines = this.store.selectedTab === 'all'
      ? this.store.engines.filter(e => resolveAccountPoolMode(e) === 'full-isolated')
      : [this.currentEngine()].filter((e): e is CockpitEngineFullView => Boolean(e));
    const ids = scopeEngines.flatMap(e => e.accounts.map(a => a.id));
    if (!ids.length) return;
    const allOpen = ids.every(id => this.store.expandedAccountIds.has(id));
    if (allOpen) {
      for (const id of ids) this.store.expandedAccountIds.delete(id);
    } else {
      for (const id of ids) this.store.expandedAccountIds.add(id);
    }
    this.render();
  }

  private openInstallPanel(engine: string): void {
    if (this.store.modal?.kind === 'discovery') this.store.modal = undefined;
    this.store.selectedTab = engine;
    this.store.selectedEngine = engine;
    this.store.clearNotice();
    this.render();
  }

  private clearInstallPoll(engine: string): void {
    const prev = this.installPollTimers.get(engine);
    if (prev) {
      clearTimeout(prev);
      this.installPollTimers.delete(engine);
    }
  }

  private scheduleInstallPoll(engine: string, installId: string, delayMs: number): void {
    if (this.options.readOnly || this.destroyed || !this.isViewVisible()) return;
    this.clearInstallPoll(engine);
    const timer = setTimeout(() => {
      this.installPollTimers.delete(engine);
      if (this.destroyed || !this.isViewVisible()) return;
      void this.pollInstall(engine, installId);
    }, delayMs);
    this.installPollTimers.set(engine, timer);
  }

  /**
   * 仅由用户显式点击「检查更新」触发（单飞复用、永不被 load/open 自动触发）。
   * 后端保证该命令纯读不写库、不广播噪声 SSE；响应经 `store.applyUpdatesResult` 代际守卫合入。
   */
  private checkEngineUpdates(): Promise<void> {
    if (this.options.readOnly || this.destroyed || !this.options.isOnline()) return Promise.resolve();
    if (this.checkUpdatesPromise) return this.checkUpdatesPromise;
    if (typeof this.options.client.checkCockpitEngineUpdates !== 'function') {
      this.store.setNotice({ text: '当前核心版本暂不支持检查 Agent 更新', tone: 'error', source: 'command' });
      this.render();
      return Promise.resolve();
    }

    const run = (async () => {
      this.store.beginCommand('checkUpdates');
      this.store.clearNotice();
      this.render();
      try {
        const res = await this.options.client.checkCockpitEngineUpdates({ force: true });
        if (this.destroyed) return;
        this.store.applyUpdatesResult(res);
        const updates = Array.isArray(res.updates) ? res.updates : [];
        const available = updates.filter(u => u.status === 'update-available');
        const errors = updates.filter(u => u.status === 'error');
        if (available.length > 0) {
          const inAppCount = available.filter(u => u.canUpgradeInApp).length;
          const manualCount = available.length - inAppCount;
          const hint = inAppCount > 0 && manualCount > 0
            ? `其中 ${inAppCount} 个可一键升级，${manualCount} 个需在详情页查看更新方式`
            : inAppCount > 0
              ? '可在对应详情页一键升级'
              : '可在对应详情页查看更新方式';
          this.store.setNotice({ text: `发现 ${available.length} 个已安装 Agent 有新版本，${hint}`, source: 'command' });
        } else if (errors.length > 0 && updates.every(u => u.status === 'error' || u.status === 'unsupported')) {
          this.store.setNotice({
            text: `检查更新失败：${errors[0]?.reason || '上游源暂不可达'}`,
            tone: 'error',
            source: 'command',
          });
        } else {
          this.store.setNotice({ text: '检查完成：已安装的受支持 Agent 均为最新版本', source: 'command' });
        }
      } catch (error) {
        if (this.destroyed) return;
        this.store.setNotice({ text: `检查更新失败：${formatErrorText(error)}`, tone: 'error', source: 'command' });
      } finally {
        this.store.endCommand('checkUpdates');
        this.checkUpdatesPromise = undefined;
        if (!this.destroyed) this.render();
      }
    })();

    this.checkUpdatesPromise = run;
    return run;
  }

  private async startUpgradeEngine(engine: string): Promise<void> {
    if (this.options.readOnly || this.destroyed || !this.options.isOnline()) return;
    if (typeof this.options.client.upgradeCockpitEngine !== 'function') {
      this.store.setNotice({
        text: '当前核心版本暂不支持应用内升级，请在终端手动更新后点击「扫描本机」',
        tone: 'error',
        source: 'command',
      });
      this.render();
      return;
    }
    this.store.selectedTab = engine;
    this.store.selectedEngine = engine;
    this.store.clearNotice();
    this.store.updateGuideEngine = undefined;
    this.render();
    try {
      const res = await this.options.client.upgradeCockpitEngine(engine);
      if (this.destroyed) return;
      if (res.install.status === 'running' || res.install.status === 'verifying') {
        this.store.installsByEngine.set(engine, res.install);
        this.render();
        this.scheduleInstallPoll(engine, res.install.installId, 600);
      } else if (res.install.status === 'failed') {
        this.store.installsByEngine.set(engine, res.install);
        this.render();
      } else {
        this.store.installsByEngine.delete(engine);
        this.render();
      }
    } catch (error) {
      if (this.destroyed) return;
      this.store.setNotice({ text: `启动升级失败：${formatErrorText(error)}`, tone: 'error', source: 'command' });
      this.render();
    }
  }

  private async startInstallEngine(engine: string): Promise<void> {
    if (this.options.readOnly || this.destroyed || !this.options.isOnline()) return;
    if (typeof this.options.client.installCockpitEngine !== 'function') {
      this.store.setNotice({
        text: '当前核心版本暂不支持应用内安装，请复制命令在终端安装后点击「扫描本机」',
        tone: 'error',
        source: 'command',
      });
      this.render();
      return;
    }
    this.store.selectedTab = engine;
    this.store.selectedEngine = engine;
    this.store.clearNotice();
    this.store.updateGuideEngine = undefined;
    this.render();
    try {
      const res = await this.options.client.installCockpitEngine(engine);
      if (this.destroyed) return;
      this.store.installsByEngine.set(engine, res.install);
      this.render();
      if (res.install.status === 'running' || res.install.status === 'verifying') {
        this.scheduleInstallPoll(engine, res.install.installId, 600);
      }
    } catch (error) {
      if (this.destroyed) return;
      this.store.setNotice({ text: `启动安装失败：${formatErrorText(error)}`, tone: 'error', source: 'command' });
      this.render();
    }
  }

  private async pollInstall(engine: string, installId: string): Promise<void> {
    if (this.options.readOnly || this.destroyed || !this.isViewVisible() || typeof this.options.client.getCockpitInstall !== 'function') return;
    try {
      const res = await this.options.client.getCockpitInstall(installId);
      if (this.destroyed || !this.isViewVisible()) return;
      if (res.install.status === 'running' || res.install.status === 'verifying') {
        this.store.installsByEngine.set(engine, res.install);
        this.render();
        this.scheduleInstallPoll(engine, installId, 700);
        return;
      }
      this.clearInstallPoll(engine);
      const nextEngines = res.engines ?? this.store.engines;
      const isAlreadyInstalledEngine = Boolean(nextEngines.some(e => e.engine === engine && e.installed));
      const shouldAutoHidePanel = (res.install.action === 'upgrade' || isAlreadyInstalledEngine)
        && (res.install.status === 'succeeded' || res.install.status === 'cancelled');
      if (shouldAutoHidePanel) {
        this.store.installsByEngine.delete(engine);
      } else {
        this.store.installsByEngine.set(engine, res.install);
      }
      if (res.install.status === 'succeeded') {
        if (this.store.updateGuideEngine === engine) this.store.updateGuideEngine = undefined;
        if (res.engines) {
          this.store.applyEnginesProjection(res.engines, { asOfSeq: res.asOfSeq });
        } else {
          this.sync.requestSync('command-followup');
        }
        if (res.install.action === 'upgrade') {
          const retiredText = res.install.retiredSessions && res.install.retiredSessions > 0
            ? `，已回收 ${res.install.retiredSessions} 个旧版常驻进程`
            : '';
          this.store.setNotice({
            text: res.install.stage || `已升级 ${res.install.displayName}${res.install.installedVersion ? ` (v${res.install.installedVersion})` : ''}${retiredText}`,
            source: 'command',
          });
        } else if (res.install.stage?.startsWith('已安装独立版')) {
          this.store.setNotice({ text: res.install.stage, source: 'command' });
        } else {
          const authSuffix = res.install.authHint?.command ? `；如需登录可运行 ${res.install.authHint.command}` : '';
          this.store.setNotice({
            text: `已下载并启用 ${res.install.displayName}${res.install.installedVersion ? ` (v${res.install.installedVersion})` : ''}${authSuffix}`,
            source: 'command',
          });
        }
        this.options.onMutated();
        void this.refreshCatalog();
      } else if (res.install.status === 'failed') {
        const verb = res.install.action === 'upgrade' ? '升级' : '安装';
        this.store.setNotice({
          text: res.install.error || `${res.install.displayName} ${verb}失败`,
          tone: 'error',
          source: 'command',
        });
      }
      this.render();
    } catch (error) {
      this.clearInstallPoll(engine);
      this.store.setNotice({ text: `查询安装进度失败：${formatErrorText(error)}`, tone: 'error', source: 'command' });
      this.render();
    }
  }

  private async cancelInstallEngine(installId: string): Promise<void> {
    if (this.options.readOnly) return;
    if (typeof this.options.client.cancelCockpitInstall !== 'function') return;
    try {
      const res = await this.options.client.cancelCockpitInstall(installId);
      this.clearInstallPoll(res.install.engine);
      const isInstalledEngine = this.store.engines.some(e => e.engine === res.install.engine && e.installed);
      if (res.install.action === 'upgrade' || isInstalledEngine) {
        this.store.installsByEngine.delete(res.install.engine);
      } else {
        this.store.installsByEngine.set(res.install.engine, res.install);
      }
      this.store.setNotice({
        text: `已取消 ${res.install.displayName} ${res.install.action === 'upgrade' ? '升级' : '安装'}`,
        source: 'command',
      });
    } catch (error) {
      this.store.setNotice({ text: `取消安装失败：${formatErrorText(error)}`, tone: 'error', source: 'command' });
    }
    this.render();
  }

  private async testCommand(): Promise<void> {
    if (this.options.readOnly) return;
    const cur = this.currentEngine();
    if (!cur) return;
    const draft = this.store.getDraft(cur.engine);
    const parts = splitCommandLine(draft.commandValue);
    const env = parseEnvText(draft.envValue);
    try {
      const result = await this.options.client.testCockpitEngine(cur.engine, {
        ...(parts.length ? { customCommand: parts } : {}),
        ...(Object.keys(env).length ? { customEnv: env } : {}),
      });
      this.store.testResultByEngine.set(cur.engine, result);
    } catch (error) {
      this.store.testResultByEngine.set(cur.engine, { ok: false, message: formatErrorText(error) });
    }
    this.render();
  }

  private async saveCommand(): Promise<void> {
    if (this.options.readOnly) return;
    const cur = this.currentEngine();
    if (!cur) return;
    const draft = this.store.getDraft(cur.engine);
    const parts = splitCommandLine(draft.commandValue);
    const env = parseEnvText(draft.envValue);
    try {
      const res = await this.options.client.updateCockpitEngine(cur.engine, {
        customCommand: parts.length ? parts : null,
        customEnv: Object.keys(env).length ? env : null,
      });
      this.store.applyEnginesProjection(res.engines, { asOfSeq: res.asOfSeq });
      this.store.resetDraftToServer(cur.engine);
      this.store.testResultByEngine.delete(cur.engine);
      this.store.setNotice({ text: `已保存 ${cur.displayName} 命令与环境变量覆盖，立即生效`, source: 'command' });
      this.options.onMutated();
    } catch (error) {
      this.store.setNotice({ text: formatErrorText(error), tone: 'error', source: 'command' });
    }
    this.render();
  }

  private async toggleRotation(enabled: boolean): Promise<void> {
    if (this.options.readOnly) return;
    const cur = this.currentEngine();
    if (!cur) return;
    if (enabled && !cur.tosAcknowledgedAt) {
      this.store.modal = { kind: 'tos-confirm', engine: cur.engine };
      this.render();
      return;
    }
    await this.updateRotationSettings({ rotationEnabled: enabled });
  }

  private async confirmRotationTos(): Promise<void> {
    if (this.options.readOnly) return;
    if (!this.store.modal || this.store.modal.kind !== 'tos-confirm') return;
    this.store.modal.busy = true;
    this.render();
    try {
      const res = await this.options.client.updateCockpitEngine(this.store.modal.engine, {
        rotationEnabled: true,
        acknowledgeTos: true,
      });
      this.store.applyEnginesProjection(res.engines, { asOfSeq: res.asOfSeq });
      if (this.store.modal?.kind === 'tos-confirm') this.store.modal = undefined;
      this.store.setNotice({ text: '已开启限额自动轮换（默认顺位粘性故障转移）', source: 'command' });
      this.options.onMutated();
    } catch (error) {
      if (this.store.modal) {
        this.store.modal.busy = false;
        this.store.modal.error = formatErrorText(error);
      }
    }
    this.render();
  }

  private async updateRotationSettings(patch: {
    rotationEnabled?: boolean;
    rotationStrategy?: CockpitRotationStrategy;
    rotationPreemptPercent?: number | null;
  }): Promise<void> {
    if (this.options.readOnly) return;
    const cur = this.currentEngine();
    if (!cur) return;
    try {
      const res = await this.options.client.updateCockpitEngine(cur.engine, patch);
      this.store.applyEnginesProjection(res.engines, { asOfSeq: res.asOfSeq });
      this.options.onMutated();
    } catch (error) {
      this.store.setNotice({ text: formatErrorText(error), tone: 'error', source: 'command' });
    }
    this.render();
  }

  private async refreshPool(accountId?: string, engineHint?: string): Promise<void> {
    if (this.options.readOnly) return;
    if (!this.store.beginCommand('refreshPool')) return;
    this.render();
    try {
      if (accountId) {
        const targetEng = this.engineForAccount(accountId, engineHint);
        if (targetEng) {
          const res = await this.options.client.refreshCockpitEngineAccounts(targetEng.engine, { accountId, force: true });
          this.store.applySingleEngineProjection(res.engine, { asOfSeq: res.asOfSeq });
        }
      } else if (this.store.selectedTab === 'all') {
        const targets = this.store.engines.filter(e => e.enabled && e.installed && resolveAccountPoolMode(e) === 'full-isolated');
        const settled = await Promise.allSettled(
          targets.map(async eng => {
            const res = await this.options.client.refreshCockpitEngineAccounts(eng.engine, { force: true });
            return { eng, res };
          }),
        );
        const failures: string[] = [];
        for (let i = 0; i < settled.length; i++) {
          const outcome = settled[i];
          if (outcome.status === 'fulfilled') {
            this.store.applySingleEngineProjection(outcome.value.res.engine, { asOfSeq: outcome.value.res.asOfSeq });
          } else {
            failures.push(`${targets[i].displayName}: ${formatErrorText(outcome.reason)}`);
          }
        }
        if (failures.length > 0) {
          this.store.setNotice({ text: `部分引擎额度刷新失败：${failures.join('；')}`, tone: 'error', source: 'command' });
        }
      } else {
        const cur = this.currentEngine();
        if (cur) {
          const res = await this.options.client.refreshCockpitEngineAccounts(cur.engine, { force: true });
          this.store.applySingleEngineProjection(res.engine, { asOfSeq: res.asOfSeq });
        }
      }
      this.options.onMutated();
    } catch (error) {
      this.store.setNotice({ text: formatErrorText(error), tone: 'error', source: 'command' });
    } finally {
      this.store.endCommand('refreshPool');
      this.render();
    }
  }

  private async activateAccount(accountId: string, engineHint?: string): Promise<void> {
    if (this.options.readOnly) return;
    if (this.store.accountFeedback.get(accountId)?.tone === 'busy') return;
    const targetEng = this.engineForAccount(accountId, engineHint);
    if (!targetEng) return;
    this.setAccountFeedback(accountId, { tone: 'busy', action: 'activate', text: '正在切换为当前账号…' });
    this.render();
    try {
      const res = await this.options.client.activateCockpitAccount(targetEng.engine, accountId);
      this.store.applySingleEngineProjection(res.engine, { asOfSeq: res.asOfSeq });
      const msg = res.retiredSessions > 0
        ? `✓ 已切换当前账号为「${res.account.label}」，已回收 ${res.retiredSessions} 个旧账号常驻会话`
        : `✓ 已切换当前账号为「${res.account.label}」`;
      this.store.setNotice({ text: msg, source: 'command' });
      this.setAccountFeedback(accountId, { tone: 'ok', text: msg }, 5000);
      this.options.onMutated();
    } catch (error) {
      const errMsg = `切换失败：${formatErrorText(error)}`;
      this.store.setNotice({ text: errMsg, tone: 'error', source: 'command' });
      this.setAccountFeedback(accountId, { tone: 'error', text: errMsg });
    }
    this.render();
  }

  private async clearCooldown(accountId: string): Promise<void> {
    if (this.options.readOnly) return;
    if (this.store.accountFeedback.get(accountId)?.tone === 'busy') return;
    this.setAccountFeedback(accountId, { tone: 'busy', action: 'clearCooldown', text: '正在解除冷却…' });
    this.render();
    try {
      const res = await this.options.client.updateCockpitAccount(accountId, { clearCooldown: true });
      this.store.applySingleEngineProjection(res.engine, { asOfSeq: res.asOfSeq });
      if (res.account.status === 'ready') {
        const msg = `✓ 已解除「${res.account.label}」的冷却状态`;
        this.store.setNotice({ text: msg, source: 'command' });
        this.setAccountFeedback(accountId, { tone: 'ok', text: msg }, 5000);
        this.options.onMutated();
      } else {
        const errMsg = `解除冷却未生效：当前状态仍为「${res.account.status}」，请确认本机核心已重启至最新版`;
        this.store.setNotice({ text: errMsg, tone: 'error', source: 'command' });
        this.setAccountFeedback(accountId, { tone: 'error', text: errMsg });
      }
    } catch (error) {
      const errMsg = `解除冷却失败：${formatErrorText(error)}`;
      this.store.setNotice({ text: errMsg, tone: 'error', source: 'command' });
      this.setAccountFeedback(accountId, { tone: 'error', text: errMsg });
    }
    this.render();
  }

  private async recoverAccount(accountId: string): Promise<void> {
    if (this.options.readOnly) return;
    if (this.store.accountFeedback.get(accountId)?.tone === 'busy') return;
    this.setAccountFeedback(accountId, { tone: 'busy', action: 'recover', text: '正在恢复就绪…' });
    this.render();
    try {
      const res = await this.options.client.updateCockpitAccount(accountId, { recover: true });
      this.store.applySingleEngineProjection(res.engine, { asOfSeq: res.asOfSeq });
      if (res.account.status === 'ready') {
        const msg = `✓ 已恢复「${res.account.label}」为就绪状态，可直接继续会话`;
        this.store.setNotice({ text: msg, source: 'command' });
        this.setAccountFeedback(accountId, { tone: 'ok', text: msg }, 5000);
        this.options.onMutated();
      } else {
        const stLabel = res.account.status === 'auth_expired' ? '凭据失效' : res.account.status === 'cooling' ? '限额冷却中' : res.account.status;
        const errMsg = `恢复未生效：当前核心返回状态仍为「${stLabel}」，请先重启本机核心后再试`;
        this.store.setNotice({ text: errMsg, tone: 'error', source: 'command' });
        this.setAccountFeedback(accountId, { tone: 'error', text: errMsg });
      }
    } catch (error) {
      const errMsg = `恢复失败：${formatErrorText(error)}`;
      this.store.setNotice({ text: errMsg, tone: 'error', source: 'command' });
      this.setAccountFeedback(accountId, { tone: 'error', text: errMsg });
    }
    this.render();
  }

  private async toggleAccount(accountId: string, enabled: boolean): Promise<void> {
    if (this.options.readOnly) return;
    try {
      const res = await this.options.client.updateCockpitAccount(accountId, { enabled });
      this.store.applySingleEngineProjection(res.engine, { asOfSeq: res.asOfSeq });
      this.options.onMutated();
    } catch (error) {
      this.store.setNotice({ text: formatErrorText(error), tone: 'error', source: 'command' });
    }
    this.render();
  }

  private async deleteAccount(accountId: string): Promise<void> {
    if (this.options.readOnly) return;
    try {
      const res = await this.options.client.deleteCockpitAccount(accountId);
      this.store.applySingleEngineProjection(res.engine, { asOfSeq: res.asOfSeq });
      this.store.setNotice({ text: '已删除托管账号并安全清理隔离目录与密钥', source: 'command' });
      this.options.onMutated();
    } catch (error) {
      this.store.setNotice({ text: formatErrorText(error), tone: 'error', source: 'command' });
    }
    this.render();
  }

  private async moveAccount(accountId: string, delta: -1 | 1, engineHint?: string): Promise<void> {
    if (this.options.readOnly) return;
    const targetEng = this.engineForAccount(accountId, engineHint);
    if (!targetEng) return;
    const ids = targetEng.accounts.map(a => a.id);
    const idx = ids.indexOf(accountId);
    const nextIdx = idx + delta;
    if (idx < 0 || nextIdx < 0 || nextIdx >= ids.length) return;
    [ids[idx], ids[nextIdx]] = [ids[nextIdx], ids[idx]];
    try {
      const res = await this.options.client.reorderCockpitAccounts(targetEng.engine, ids);
      this.store.applySingleEngineProjection(res.engine, { asOfSeq: res.asOfSeq });
      this.options.onMutated();
    } catch (error) {
      this.store.setNotice({ text: formatErrorText(error), tone: 'error', source: 'command' });
    }
    this.render();
  }

  private maybeAutoOpenAuthUrl(login?: CockpitLoginSessionView): void {
    if (!login?.authUrl || this.autoOpenedLoginId === login.loginId) return;
    const isLocal = this.options.isLocalCore ? this.options.isLocalCore() : undefined;
    if (!shouldAutoOpenAuthUrl(this.options.client.baseUrl, login, isLocal)) return;
    this.autoOpenedLoginId = login.loginId;
    void this.openBrowserUrl(login.authUrl, { manual: false });
  }

  private async reloginAccount(accountId: string, engineHint?: string): Promise<void> {
    if (this.options.readOnly) return;
    const targetEng = this.engineForAccount(accountId, engineHint);
    if (!targetEng) return;
    this.store.modal = { kind: 'add-account', engine: targetEng.engine, tab: 'oauth', busy: true };
    this.render();
    try {
      const pending = this.store.modal;
      const res = await this.options.client.startCockpitAccountLogin(targetEng.engine, { accountId });
      if (this.store.modal !== pending) { await this.options.client.cancelCockpitLogin(res.login.loginId); return; }
      this.store.modal = { kind: 'add-account', engine: targetEng.engine, tab: 'oauth', login: res.login };
      this.autoOpenedLoginId = undefined;
      this.maybeAutoOpenAuthUrl(res.login);
      this.startLoginPoll(res.login.loginId);
    } catch (error) {
      this.store.modal = { kind: 'add-account', engine: targetEng.engine, tab: 'oauth', error: formatErrorText(error) };
    }
    this.render();
  }

  private async startOAuth(): Promise<void> {
    if (this.options.readOnly) return;
    if (!this.store.modal || this.store.modal.kind !== 'add-account') return;
    this.store.modal.busy = true;
    this.store.modal.error = undefined;
    this.store.modal.openUrlFeedback = undefined;
    this.render();
    try {
      const pending = this.store.modal;
      const res = await this.options.client.startCockpitAccountLogin(this.store.modal.engine, {
        ...(this.store.modal.label?.trim() ? { label: this.store.modal.label.trim() } : {}),
        ...(this.store.modal.claudeMode ? { claudeMode: this.store.modal.claudeMode } : {}),
        ...(this.store.modal.sso ? { sso: true } : {}),
      });
      if (this.store.modal !== pending) { await this.options.client.cancelCockpitLogin(res.login.loginId); return; }
      this.store.modal.busy = false;
      this.store.modal.login = res.login;
      this.autoOpenedLoginId = undefined;
      this.maybeAutoOpenAuthUrl(res.login);
      this.startLoginPoll(res.login.loginId);
    } catch (error) {
      if (this.store.modal) {
        this.store.modal.busy = false;
        this.store.modal.error = formatErrorText(error);
      }
    }
    this.render();
  }

  private static isTerminalLoginStatus(status?: string): boolean {
    return status === 'succeeded' || status === 'failed' || status === 'cancelled';
  }

  private startLoginPoll(loginId: string): void {
    this.stopLoginPoll();
    const token = this.loginPollToken;
    this.scheduleNextLoginPoll(loginId, token, 800);
  }

  private scheduleNextLoginPoll(loginId: string, token: number, delayMs: number): void {
    if (token !== this.loginPollToken) return;
    if (this.loginPollTimer) clearTimeout(this.loginPollTimer);
    this.loginPollTimer = setTimeout(() => {
      this.loginPollTimer = undefined;
      void this.pollLogin(loginId, token);
    }, delayMs);
  }

  private async pollLogin(loginId: string, token: number): Promise<void> {
    if (token !== this.loginPollToken || !this.store.modal || this.store.modal.kind !== 'add-account' || this.store.modal.login?.loginId !== loginId) {
      return;
    }
    if (EnginesAccountsController.isTerminalLoginStatus(this.store.modal.login.status)) {
      this.stopLoginPoll();
      return;
    }
    try {
      const res = await this.options.client.getCockpitLogin(loginId);
      if (token !== this.loginPollToken || !this.store.modal || this.store.modal.kind !== 'add-account' || this.store.modal.login?.loginId !== loginId) return;
      if (EnginesAccountsController.isTerminalLoginStatus(this.store.modal.login.status) && !EnginesAccountsController.isTerminalLoginStatus(res.login.status)) {
        this.stopLoginPoll();
        return;
      }
      this.loginPollFailures = 0;
      const changed = !sameLoginView(this.store.modal.login, res.login);
      this.store.modal.login = res.login;
      this.maybeAutoOpenAuthUrl(res.login);
      if (EnginesAccountsController.isTerminalLoginStatus(res.login.status)) {
        this.store.modal.openUrlFeedback = undefined;
        this.stopLoginPoll();
        this.render();
        if (res.login.status === 'succeeded') {
          await this.load();
          this.options.onMutated();
        }
        return;
      }
      if (changed) this.render();
      this.scheduleNextLoginPoll(loginId, token, 800);
    } catch (error) {
      if (token !== this.loginPollToken || !this.store.modal || this.store.modal.kind !== 'add-account' || this.store.modal.login?.loginId !== loginId) return;
      this.loginPollFailures++;
      if (this.loginPollFailures <= 5) {
        const backoffMs = Math.min(5000, 800 * (2 ** (this.loginPollFailures - 1)));
        this.scheduleNextLoginPoll(loginId, token, backoffMs);
        return;
      }
      this.stopLoginPoll();
      this.store.modal.error = `登录状态轮询中断：${formatErrorText(error)}`;
      this.render();
    }
  }

  private async sendPtyInput(loginId: string, text: string): Promise<void> {
    if (this.options.readOnly) return;
    try {
      const res = await this.options.client.sendCockpitLoginInput(loginId, text);
      if (this.store.modal?.kind === 'add-account') {
        this.store.modal.error = undefined;
        this.store.modal.login = res.login;
      }
      this.render();
    } catch (error) {
      if (this.store.modal?.kind === 'add-account') this.store.modal.error = formatErrorText(error);
      this.render();
    }
  }

  private async cancelOAuth(loginId: string): Promise<void> {
    if (this.options.readOnly) return;
    this.stopLoginPoll();
    try {
      await this.options.client.cancelCockpitLogin(loginId);
    } catch { /* ignore */ }
    this.store.modal = undefined;
    this.autoOpenedLoginId = undefined;
    this.render();
  }

  private async openBrowserUrl(rawUrl: string, options: { manual?: boolean } = {}): Promise<void> {
    const url = rawUrl.trim();
    if (!url) return;
    let openPromise: Promise<void>;
    try {
      if (typeof this.options.opener?.url === 'function') {
        openPromise = Promise.resolve(this.options.opener.url(url));
      } else if (typeof window !== 'undefined' && typeof window.open === 'function') {
        window.open(url, '_blank', 'noopener,noreferrer');
        openPromise = Promise.resolve();
      } else {
        openPromise = Promise.reject(new Error('当前环境不支持直接拉起浏览器'));
      }
    } catch (error) {
      openPromise = Promise.reject(error);
    }
    try {
      await openPromise;
      if (this.store.modal?.kind === 'add-account' && this.store.modal.login?.authUrl) {
        this.store.modal.openUrlFeedback = {
          tone: 'ok',
          text: options.manual
            ? '已调用默认浏览器打开授权页（若窗口未置顶，请切换浏览器查看或点「复制链接」手动打开）'
            : '已自动调用默认浏览器打开授权页（如未弹出，可点击上方按钮或「复制链接」手动打开）',
        };
        this.render();
      }
    } catch (error) {
      if (this.store.modal?.kind === 'add-account' && this.store.modal.login?.authUrl) {
        this.store.modal.openUrlFeedback = {
          tone: 'error',
          text: `打开浏览器失败（${formatErrorText(error)}），请点击「复制链接」后在浏览器地址栏粘贴打开`,
        };
        this.render();
      }
    }
  }

  private async copyAuthUrl(rawUrl: string): Promise<void> {
    const url = rawUrl.trim();
    if (!url) return;
    let copied = false;
    try {
      if (typeof navigator !== 'undefined' && typeof navigator.clipboard?.writeText === 'function') {
        await navigator.clipboard.writeText(url);
        copied = true;
      }
    } catch { /* fallback */ }
    if (!copied && typeof document !== 'undefined' && typeof document.execCommand === 'function') {
      try {
        const area = document.createElement('textarea');
        area.value = url;
        area.setAttribute('readonly', '');
        area.style.position = 'fixed';
        area.style.opacity = '0';
        document.body.appendChild(area);
        area.select();
        copied = document.execCommand('copy');
        area.remove();
      } catch { /* ignore */ }
    }
    if (this.store.modal?.kind === 'add-account' && this.store.modal.login?.authUrl) {
      this.store.modal.openUrlFeedback = copied
        ? { tone: 'ok', text: '已复制授权链接，请粘贴到浏览器地址栏完成授权' }
        : { tone: 'error', text: '无法访问剪贴板，请直接选中下方链接复制后在浏览器打开' };
      this.render();
    }
  }

  private async testRelay(): Promise<void> {
    if (this.options.readOnly) return;
    if (!this.store.modal || this.store.modal.kind !== 'add-account') return;
    const modal = this.store.modal;
    modal.busy = true;
    modal.error = undefined;
    modal.testMessage = undefined;
    this.render();
    try {
      const res = await this.options.client.addCockpitAccount(modal.engine, {
        kind: modal.relayKind ?? 'relay',
        baseUrl: modal.baseUrl,
        apiKey: modal.apiKey,
        authMode: modal.authMode,
        dryRun: true,
      });
      if (this.store.modal === modal) {
        modal.testOk = Boolean(res.ok);
        modal.testMessage = res.message ?? (res.ok ? '连通正常' : '连通失败');
      }
    } catch (error) {
      if (this.store.modal === modal) {
        modal.testOk = false;
        modal.testMessage = formatErrorText(error);
      }
    } finally {
      if (this.store.modal === modal) modal.busy = false;
      this.render();
    }
  }

  private async saveRelay(): Promise<void> {
    if (this.options.readOnly) return;
    if (!this.store.modal || this.store.modal.kind !== 'add-account') return;
    this.store.modal.busy = true;
    this.store.modal.error = undefined;
    this.render();
    try {
      const res = await this.options.client.addCockpitAccount(this.store.modal.engine, {
        kind: this.store.modal.relayKind ?? 'relay',
        label: this.store.modal.label?.trim() || (this.store.modal.relayKind === 'api_key' ? '官方 API Key' : '自定义中转'),
        ...(this.store.modal.relayKind !== 'api_key' && this.store.modal.baseUrl?.trim() ? { baseUrl: this.store.modal.baseUrl.trim() } : {}),
        ...(this.store.modal.apiKey?.trim() ? { apiKey: this.store.modal.apiKey.trim() } : {}),
        ...(this.store.modal.authMode ? { authMode: this.store.modal.authMode } : {}),
        ...(this.store.modal.defaultModel?.trim() ? { config: { defaultModel: this.store.modal.defaultModel.trim() } } : {}),
      });
      if (res.engine) this.store.applySingleEngineProjection(res.engine, { asOfSeq: res.asOfSeq });
      this.store.modal = undefined;
      this.store.setNotice({ text: '已保存通道配置，立即生效', source: 'command' });
      this.options.onMutated();
    } catch (error) {
      if (this.store.modal) {
        this.store.modal.busy = false;
        this.store.modal.error = formatErrorText(error);
      }
    }
    this.render();
  }
}
