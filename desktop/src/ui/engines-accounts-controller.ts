/**
 * 驾驶舱「Agent 接入中心与账号池管理」全页控制器（MA-04 整体重设计）。
 *
 * 负责加载/扫描引擎、30+ 目录与 ACP Registry 只读同步、自定义 ACP/Pi-RPC 握手与创建/删除、
 * 左侧拖拽排序、环境变量 Profile 管理、模型偏好设置、以及原生 3 引擎的多账号池 / OAuth / 轮换管理。
 */
import type { CoreClient } from '../api.js';
import type {
  AcpRegistryStateView,
  CockpitCatalogEntry,
  CockpitEngineFullView,
  CockpitEngineId,
  CockpitEngineStatus,
  CockpitInstallSessionView,
  CockpitLoginSessionView,
  CockpitRotationStrategy,
} from '../cockpit.js';
import { isLoopbackCoreUrl, type NativeOpener } from '../native-open.js';
import { consumeImeKeyEvent, eventTargetElement, markComposerCompositionEnd } from './composer-editor.js';
import {
  renderEnginesAccountsModal,
  renderEnginesAccountsPageBody,
  renderEnginesAccountsView,
  resolveAccountPoolMode,
  type AccountActionFeedback,
  type CatalogFilterKind,
  type DiscoveryModalTab,
  type EnginesViewModalState,
  type EnginesViewTab,
} from './engines-accounts.js';

export interface EnginesAccountsControllerOptions {
  host: () => HTMLElement | null;
  client: CoreClient;
  opener: NativeOpener;
  isOnline: () => boolean;
  onClose: () => void;
  onMutated: () => void;
  onOpenSkills?: (engine: CockpitEngineId) => void;
  onOpenProcesses?: () => void;
  getProcessSummary?: () => string | undefined;
  getLiveEngineStatuses?: () => readonly CockpitEngineStatus[] | undefined;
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

function formatCommandLine(parts?: readonly string[]): string {
  if (!parts?.length) return '';
  return parts
    .map(part => (/[\s"'\\]/.test(part) ? `"${part.replace(/(["\\])/g, '\\$1')}"` : part))
    .join(' ');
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
): boolean {
  if (!login.authUrl) return false;
  if (!isLoopbackCoreUrl(baseUrl)) return true;
  const tail = login.outputTail ?? '';
  if (/\bopening\s+(?:your\s+)?browser\b|starting\s+local\s+login\s+server/i.test(tail)) {
    return false;
  }
  if (
    /\bopen\s+(?:this|the)\s+(?:link|url)\s+in\s+(?:a|your)\s+browser\b|no\s+browser\s+is\s+available|could\s+not\s+open\s+(?:a\s+)?browser|failed\s+to\s+open\s+(?:a\s+)?browser/i.test(tail)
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

export class EnginesAccountsController {
  private engines: CockpitEngineFullView[] = [];
  private catalogEntries: CockpitCatalogEntry[] = [];
  private registryState?: AcpRegistryStateView;
  private selectedTab: EnginesViewTab = 'agy';
  private selectedEngine: CockpitEngineId = 'agy';
  private loading = false;
  private scanning = false;
  private checkingUpdates = false;
  private refreshingAccounts = false;
  private notice?: { text: string; tone?: 'info' | 'error' };
  private readonly accountFeedback = new Map<string, AccountActionFeedback>();
  private readonly feedbackTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly expandedAccountIds = new Set<string>();
  private railSearch = '';
  private uninstalledOpen = true;
  private uninstalledShowAll = false;
  private readonly installsByEngine = new Map<string, CockpitInstallSessionView>();
  private readonly installPollTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private destroyed = false;
  private commandDraft?: string;
  private envDraft?: string;
  private customModelDraft = '';
  private confirmDeleteCustom?: string;
  private updateGuideEngine?: CockpitEngineId;
  private testResult?: { ok: boolean; message: string };
  private modal?: EnginesViewModalState;
  private draggedEngineId?: string;
  private loginPollTimer?: ReturnType<typeof setTimeout>;
  private loginPollToken = 0;
  private loginPollFailures = 0;
  private loadSeq = 0;
  private autoOpenedLoginId?: string;
  private boundHost?: HTMLElement;
  private lastRenderedHost?: HTMLElement;
  private lastPageHtml?: string;
  private lastModalHtml?: string;
  private lastFullHtml?: string;

  constructor(private readonly options: EnginesAccountsControllerOptions) {}

  async open(engine?: CockpitEngineId): Promise<void> {
    if (engine) {
      this.selectedTab = engine;
      this.selectedEngine = engine;
    } else {
      this.selectedTab = 'all';
    }
    this.notice = undefined;
    this.clearAllAccountFeedback();
    for (const [eng, sess] of this.installsByEngine) {
      if (sess.status !== 'running' && sess.status !== 'verifying') {
        this.installsByEngine.delete(eng);
      }
    }
    this.testResult = undefined;
    this.commandDraft = undefined;
    this.envDraft = undefined;
    this.customModelDraft = '';
    this.confirmDeleteCustom = undefined;
    this.updateGuideEngine = undefined;
    this.bindHost();
    this.render();
    await this.load();
  }

  async load(): Promise<void> {
    if (!this.options.isOnline()) return;
    const seq = ++this.loadSeq;
    this.loading = true;
    this.render();
    try {
      const [res, cat] = await Promise.all([
        this.options.client.cockpitEngines(),
        typeof this.options.client.cockpitCatalog === 'function'
          ? this.options.client.cockpitCatalog().catch(() => undefined)
          : Promise.resolve(undefined),
      ]);
      if (seq !== this.loadSeq) return;
      this.engines = Array.isArray(res?.engines) ? res.engines : [];
      for (const eng of this.engines) {
        if (eng.activeInstall) {
          this.installsByEngine.set(eng.engine, eng.activeInstall);
          if (eng.activeInstall.status === 'running' || eng.activeInstall.status === 'verifying') {
            this.scheduleInstallPoll(eng.engine, eng.activeInstall.installId, 700);
          }
        }
      }
      if (cat) {
        this.catalogEntries = Array.isArray(cat.items) ? cat.items : [];
        this.registryState = cat.registry;
        for (const item of this.catalogEntries) {
          if (item.activeInstall) {
            this.installsByEngine.set(item.engine, item.activeInstall);
            if (item.activeInstall.status === 'running' || item.activeInstall.status === 'verifying') {
              this.scheduleInstallPoll(item.engine, item.activeInstall.installId, 700);
            }
          }
        }
      }
      this.syncDraftsFromCurrent();
      if (typeof this.options.client.checkCockpitEngineUpdates === 'function' && this.engines.some(e => e.installed)) {
        void this.checkEngineUpdates({ force: false, silent: true });
      }
    } catch (error) {
      if (seq !== this.loadSeq) return;
      this.notice = { text: `读取引擎与账号失败：${(error as Error).message}`, tone: 'error' };
    } finally {
      if (seq === this.loadSeq) {
        this.loading = false;
        this.render();
      }
    }
  }

  destroy(): void {
    this.destroyed = true;
    this.dismissLogin();
    this.clearAllAccountFeedback();
    for (const timer of this.installPollTimers.values()) clearTimeout(timer);
    this.installPollTimers.clear();
  }

  private setAccountFeedback(accountId: string, feedback: AccountActionFeedback, autoClearMs?: number): void {
    const prev = this.feedbackTimers.get(accountId);
    if (prev) {
      clearTimeout(prev);
      this.feedbackTimers.delete(accountId);
    }
    this.accountFeedback.set(accountId, feedback);
    if (autoClearMs && autoClearMs > 0) {
      const timer = setTimeout(() => {
        this.feedbackTimers.delete(accountId);
        if (this.accountFeedback.get(accountId) === feedback) {
          this.accountFeedback.delete(accountId);
          this.render();
        }
      }, autoClearMs);
      this.feedbackTimers.set(accountId, timer);
    }
  }

  private clearAllAccountFeedback(): void {
    for (const timer of this.feedbackTimers.values()) clearTimeout(timer);
    this.feedbackTimers.clear();
    this.accountFeedback.clear();
  }

  private dismissLogin(): void {
    this.stopLoginPoll();
    const login = this.modal?.login;
    this.modal = undefined;
    this.autoOpenedLoginId = undefined;
    if (login && ['pending', 'waiting_browser'].includes(login.status)) void this.options.client.cancelCockpitLogin(login.loginId).catch(() => {});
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
    return this.engines.find(e => e.engine === this.selectedEngine) ?? this.engines[0];
  }

  private engineForAccount(accountId: string, hintEngine?: string): CockpitEngineFullView | undefined {
    if (hintEngine) {
      const matched = this.engines.find(e => e.engine === hintEngine);
      if (matched) return matched;
    }
    return this.engines.find(e => e.accounts.some(a => a.id === accountId)) ?? this.currentEngine();
  }

  private syncDraftsFromCurrent(): void {
    const cur = this.currentEngine();
    if (!cur) return;
    this.commandDraft = formatCommandLine(cur.customCommand);
    this.envDraft = Object.entries(cur.customEnv ?? {}).map(([k, v]) => `${k}=${v}`).join('\n');
    this.testResult = undefined;
    this.confirmDeleteCustom = undefined;
  }

  render(): void {
    const host = this.options.host();
    if (!host) return;
    this.bindHost();
    const viewState = {
      engines: this.engines,
      catalogEntries: this.catalogEntries,
      registryState: this.registryState,
      liveEngineStatuses: this.options.getLiveEngineStatuses?.(),
      selectedTab: this.selectedTab,
      selectedEngine: this.selectedEngine,
      loading: this.loading,
      scanning: this.scanning,
      checkingUpdates: this.checkingUpdates,
      refreshingAccounts: this.refreshingAccounts,
      notice: this.notice,
      accountFeedback: this.accountFeedback,
      expandedAccountIds: this.expandedAccountIds,
      railSearch: this.railSearch,
      uninstalledOpen: this.uninstalledOpen,
      uninstalledShowAll: this.uninstalledShowAll,
      installsByEngine: this.installsByEngine,
      processSummary: this.options.getProcessSummary?.(),
      canOpenSkills: typeof this.options.onOpenSkills === 'function',
      canOpenProcesses: typeof this.options.onOpenProcesses === 'function',
      commandDraft: this.commandDraft,
      envDraft: this.envDraft,
      customModelDraft: this.customModelDraft,
      confirmDeleteCustom: this.confirmDeleteCustom,
      updateGuideEngine: this.updateGuideEngine,
      testResult: this.testResult,
      modal: this.modal,
      online: this.options.isOnline(),
    };

    let pageBody = host.querySelector<HTMLElement>('[data-ea-page-body]');
    let modalSlot = host.querySelector<HTMLElement>('[data-ea-modal-slot]');
    if (host !== this.lastRenderedHost || !pageBody || !modalSlot) {
      host.innerHTML = '<div class="ea-page" data-ea-view><div class="ea-page-body" data-ea-page-body></div><div class="ea-modal-slot" data-ea-modal-slot></div></div>';
      this.lastRenderedHost = host;
      this.lastPageHtml = undefined;
      this.lastModalHtml = undefined;
      this.lastFullHtml = undefined;
      pageBody = host.querySelector<HTMLElement>('[data-ea-page-body]');
      modalSlot = host.querySelector<HTMLElement>('[data-ea-modal-slot]');
    }

    if (!pageBody || !modalSlot) {
      const fullHtml = renderEnginesAccountsView(viewState);
      if (fullHtml === this.lastFullHtml) return;
      host.innerHTML = fullHtml;
      this.lastFullHtml = fullHtml;
      return;
    }

    const nextPageHtml = renderEnginesAccountsPageBody(viewState);
    if (nextPageHtml !== this.lastPageHtml) {
      const prevHeroEngine = pageBody.querySelector<HTMLElement>('[data-ea-engine-hero]')?.dataset.eaEngineHero;
      const cliOpen = Boolean(pageBody.querySelector<HTMLDetailsElement>('.ea-cli-drawer')?.open);
      const railSearchInput = pageBody.querySelector<HTMLInputElement>('[data-ea-rail-search]');
      const railSearchFocused = Boolean(railSearchInput && typeof document !== 'undefined' && railSearchInput === document.activeElement);
      const railSelStart = railSearchInput?.selectionStart ?? null;
      const railSelEnd = railSearchInput?.selectionEnd ?? null;
      const detailScrollTop = pageBody.querySelector<HTMLElement>('.ea-detail-pane')?.scrollTop ?? 0;
      const railScrollTop = pageBody.querySelector<HTMLElement>('.ea-master-rail')?.scrollTop ?? 0;
      pageBody.innerHTML = nextPageHtml;
      this.lastPageHtml = nextPageHtml;
      if (cliOpen && prevHeroEngine === this.selectedEngine) {
        const nextDrawer = pageBody.querySelector<HTMLDetailsElement>('.ea-cli-drawer');
        if (nextDrawer) nextDrawer.open = true;
      }
      if (railSearchFocused) {
        const nextRailSearch = pageBody.querySelector<HTMLInputElement>('[data-ea-rail-search]');
        if (nextRailSearch) {
          nextRailSearch.focus();
          if (railSelStart !== null && railSelEnd !== null) {
            try { nextRailSearch.setSelectionRange(railSelStart, railSelEnd); } catch { /* ignore */ }
          }
        }
      }
      const nextDetail = pageBody.querySelector<HTMLElement>('.ea-detail-pane');
      if (nextDetail && detailScrollTop > 0) nextDetail.scrollTop = detailScrollTop;
      const nextRail = pageBody.querySelector<HTMLElement>('.ea-master-rail');
      if (nextRail && railScrollTop > 0) nextRail.scrollTop = railScrollTop;
    }

    const nextModalHtml = this.modal
      ? renderEnginesAccountsModal(this.modal, this.engines, this.catalogEntries, this.registryState, this.installsByEngine)
      : '';
    if (nextModalHtml !== this.lastModalHtml) {
      const activeSearch = modalSlot.querySelector<HTMLInputElement>('[data-ea-catalog-search]');
      const searchFocused = Boolean(activeSearch && typeof document !== 'undefined' && activeSearch === document.activeElement);
      const searchSelStart = activeSearch?.selectionStart ?? null;
      const searchSelEnd = activeSearch?.selectionEnd ?? null;

      const oldInput = modalSlot.querySelector<HTMLInputElement>('[data-ea-pty-input]');
      const hadFocus = Boolean(oldInput && typeof document !== 'undefined' && oldInput === document.activeElement);
      const oldValue = oldInput?.value;
      const selStart = oldInput?.selectionStart ?? null;
      const selEnd = oldInput?.selectionEnd ?? null;
      const modalScrollTop = modalSlot.querySelector<HTMLElement>('.ea-modal')?.scrollTop ?? 0;
      modalSlot.innerHTML = nextModalHtml;
      this.lastModalHtml = nextModalHtml;
      const nextModal = modalSlot.querySelector<HTMLElement>('.ea-modal');
      if (nextModal && modalScrollTop > 0) nextModal.scrollTop = modalScrollTop;
      if (searchFocused) {
        const nextSearch = modalSlot.querySelector<HTMLInputElement>('[data-ea-catalog-search]');
        if (nextSearch) {
          nextSearch.focus();
          if (searchSelStart !== null && searchSelEnd !== null) {
            try { nextSearch.setSelectionRange(searchSelStart, searchSelEnd); } catch { /* ignore */ }
          }
        }
      }
      const input = modalSlot.querySelector<HTMLInputElement>('[data-ea-pty-input]');
      if (oldInput && input && oldValue !== undefined) {
        input.value = oldValue;
        if (hadFocus) {
          input.focus();
          if (selStart !== null && selEnd !== null) {
            try { input.setSelectionRange(selStart, selEnd); } catch { /* ignore */ }
          }
        }
      }
    }
  }

  private bindHost(): void {
    const host = this.options.host();
    if (!host || this.boundHost === host) return;
    this.boundHost = host;

    host.addEventListener('dragstart', event => {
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
        '[data-ea-open-processes]', '[data-ea-select-engine]', '[data-ea-pick-candidate]',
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
        this.options.onClose();
        return;
      }
      if (target.hasAttribute('data-ea-scan')) { void this.scanEngines(); return; }
      if (target.hasAttribute('data-ea-check-updates')) { void this.checkEngineUpdates({ force: true, silent: false }); return; }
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
        this.installsByEngine.delete(target.dataset.eaDismissUpgrade);
        this.render();
        return;
      }
      if (target.dataset.eaShowUpdateGuide) {
        const engId = target.dataset.eaShowUpdateGuide;
        this.updateGuideEngine = engId;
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
        this.uninstalledOpen = !this.uninstalledOpen;
        this.render();
        return;
      }
      if (target.hasAttribute('data-ea-expand-uninstalled-all')) {
        this.uninstalledShowAll = true;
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
        this.selectedTab = next;
        if (next !== 'all') {
          this.selectedEngine = next;
          this.syncDraftsFromCurrent();
        }
        this.notice = undefined;
        this.updateGuideEngine = undefined;
        this.render();
        return;
      }
      if (target.dataset.eaOpenDiscovery) {
        const dTab = (target.dataset.eaOpenDiscovery as DiscoveryModalTab) || 'catalog';
        this.modal = {
          kind: 'discovery',
          engine: this.selectedEngine,
          discoveryTab: dTab,
          catalogFilter: 'all',
          catalogQuery: '',
          customProtocol: 'acp',
        };
        this.render();
        if (!this.catalogEntries.length && typeof this.options.client.cockpitCatalog === 'function') {
          void this.refreshCatalog();
        }
        return;
      }
      if (target.dataset.eaDiscoveryTab && this.modal?.kind === 'discovery') {
        this.modal = { ...this.modal, discoveryTab: target.dataset.eaDiscoveryTab as DiscoveryModalTab, error: undefined };
        this.render();
        return;
      }
      if (target.dataset.eaCatalogFilter && this.modal?.kind === 'discovery') {
        this.modal = { ...this.modal, catalogFilter: target.dataset.eaCatalogFilter as CatalogFilterKind };
        this.render();
        return;
      }
      if (target.dataset.eaCatalogOpen) {
        const eng = target.dataset.eaCatalogOpen;
        this.modal = undefined;
        this.selectedTab = eng;
        this.selectedEngine = eng;
        this.syncDraftsFromCurrent();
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
      if (target.dataset.eaPrefillCustom && this.modal?.kind === 'discovery') {
        const entry = this.registryState?.items.find(i => i.id === target.dataset.eaPrefillCustom);
        if (entry) {
          this.modal = {
            ...this.modal,
            discoveryTab: 'custom',
            customName: entry.name,
            customProtocol: 'acp',
            customCommand: formatCommandLine(entry.suggestedCommand),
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
        this.modal = {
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
        this.confirmDeleteCustom = target.dataset.eaAskDeleteCustom;
        this.render();
        return;
      }
      if (target.hasAttribute('data-ea-cancel-delete-custom')) {
        this.confirmDeleteCustom = undefined;
        this.render();
        return;
      }
      if (target.dataset.eaConfirmDeleteCustom) {
        void this.deleteCustomEngine(target.dataset.eaConfirmDeleteCustom);
        return;
      }
      if (target.dataset.eaPickCandidate) {
        const cur = this.currentEngine();
        const path = target.dataset.eaPickCandidate;
        if (cur) {
          const matched = cur.candidates.find(c => c.path === path);
          const isMagpie = cur.engine === 'agy' && (matched?.wrapper === 'magpie' || /magpie/i.test(path));
          this.commandDraft = cur.engine === 'codex'
            ? `${path} app-server`
            : cur.engine === 'agy'
              ? (isMagpie ? `${path} agy run acp` : `${path} acp`)
              : path;
          this.render();
        }
        return;
      }
      if (target.hasAttribute('data-ea-test-cmd')) { void this.testCommand(); return; }
      if (target.hasAttribute('data-ea-save-cmd')) { void this.saveCommand(); return; }
      if (target.hasAttribute('data-ea-refresh-pool')) { void this.refreshPool(); return; }
      if (target.dataset.eaOpenAdd) {
        const cur = this.currentEngine();
        const defaultFull = this.engines.find(e => resolveAccountPoolMode(e) === 'full-isolated')?.engine ?? this.selectedEngine;
        const engId = cur && resolveAccountPoolMode(cur) === 'full-isolated' ? cur.engine : defaultFull;
        this.modal = {
          kind: 'add-account',
          engine: engId,
          allowPickEngine: this.selectedTab === 'all',
          tab: target.dataset.eaOpenAdd === 'relay' ? 'relay' : 'oauth',
          relayKind: 'relay',
          authMode: defaultAuthMode(engId),
        };
        this.render();
        return;
      }
      if (target.dataset.eaModalEngine && this.modal?.kind === 'add-account' && !this.modal.login) {
        const nextEng = target.dataset.eaModalEngine as CockpitEngineId;
        this.modal = {
          ...this.modal,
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
      if (target.dataset.eaModalTab && this.modal?.kind === 'add-account') {
        this.modal = { ...this.modal, tab: target.dataset.eaModalTab as 'oauth' | 'relay', error: undefined, testMessage: undefined };
        this.render();
        return;
      }
      if (target.hasAttribute('data-ea-tos-confirm')) { void this.confirmRotationTos(); return; }
      if (target.hasAttribute('data-ea-start-oauth')) { void this.startOAuth(); return; }
      if (target.hasAttribute('data-ea-open-auth-url')) {
        const url = target.dataset.eaOpenAuthUrl || this.modal?.login?.authUrl;
        if (url) void this.openBrowserUrl(url, { manual: true });
        return;
      }
      if (target.hasAttribute('data-ea-copy-auth-url')) {
        const url = target.dataset.eaCopyAuthUrl || this.modal?.login?.authUrl;
        if (url) void this.copyAuthUrl(url);
        return;
      }
      if (target.hasAttribute('data-ea-pty-send')) {
        const input = host.querySelector<HTMLInputElement>('[data-ea-pty-input]');
        if (input && this.modal?.login) {
          const text = input.value;
          input.value = '';
          void this.sendPtyInput(this.modal.login.loginId, text);
        }
        return;
      }
      if (target.hasAttribute('data-ea-cancel-login') && this.modal?.login) {
        void this.cancelOAuth(this.modal.login.loginId);
        return;
      }
      if (target.hasAttribute('data-ea-test-relay')) { void this.testRelay(); return; }
      if (target.hasAttribute('data-ea-save-relay')) { void this.saveRelay(); return; }
    });

    host.addEventListener('change', event => {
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
      if (target.dataset.eaField && this.modal) {
        this.updateModalField(target.dataset.eaField, target);
      }
    });

    host.addEventListener('input', event => {
      const target = event.target as HTMLInputElement | HTMLTextAreaElement | null;
      if (!target) return;
      if (target.hasAttribute('data-ea-cmd-input')) { this.commandDraft = target.value; return; }
      if (target.hasAttribute('data-ea-env-input')) { this.envDraft = target.value; return; }
      if (target.hasAttribute('data-ea-custom-model-input')) { this.customModelDraft = target.value; return; }
      if (target.hasAttribute('data-ea-rail-search')) {
        this.railSearch = target.value;
        this.render();
        return;
      }
      if (target.hasAttribute('data-ea-catalog-search') && this.modal?.kind === 'discovery') {
        this.modal.catalogQuery = target.value;
        this.render();
        return;
      }
      if (target.dataset.eaField && this.modal) {
        this.updateModalField(target.dataset.eaField, target);
      }
    });

    host.addEventListener('compositionend', event => {
      markComposerCompositionEnd(eventTargetElement(event.target) ?? event.target);
    });

    host.addEventListener('keydown', event => {
      const target = eventTargetElement(event.target) as HTMLInputElement | null;
      if (!target) return;
      if (target.hasAttribute('data-ea-pty-input')) {
        if (consumeImeKeyEvent(event, { target })) return;
        if (event.key === 'Enter' && this.modal?.login) {
          event.preventDefault();
          const text = target.value;
          target.value = '';
          void this.sendPtyInput(this.modal.login.loginId, text);
        }
      } else if (target.hasAttribute('data-ea-custom-model-input')) {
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
      if (target?.classList?.contains('ea-pty-box') && this.modal?.kind === 'add-account' && this.modal.login) {
        this.modal.showPty = target.open;
      }
      if (target?.classList?.contains('ea-cli-drawer') && !target.open) {
        this.updateGuideEngine = undefined;
      }
    }, true);
  }

  private updateModalField(field: string, el: HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement): void {
    if (!this.modal) return;
    if (field === 'sso') {
      this.modal.sso = (el as HTMLInputElement).checked;
    } else if (field === 'relayKind') {
      this.modal.relayKind = el.value === 'api_key' ? 'api_key' : 'relay';
      this.render();
    } else if (field === 'claudeMode') {
      this.modal.claudeMode = el.value === 'console' ? 'console' : 'claudeai';
    } else if (field === 'authMode') {
      this.modal.authMode = el.value as 'bearer' | 'x-api-key' | 'x-goog-api-key';
    } else if (field === 'label') {
      this.modal.label = el.value;
    } else if (field === 'baseUrl') {
      this.modal.baseUrl = el.value;
    } else if (field === 'apiKey') {
      this.modal.apiKey = el.value;
    } else if (field === 'defaultModel') {
      this.modal.defaultModel = el.value;
    } else if (field === 'profileEnv') {
      this.modal.profileEnv = el.value;
    } else if (field === 'customName') {
      this.modal.customName = el.value;
    } else if (field === 'customProtocol') {
      this.modal.customProtocol = el.value === 'pi-rpc' ? 'pi-rpc' : 'acp';
      this.modal.customProbe = undefined;
      this.render();
    } else if (field === 'customCommand') {
      this.modal.customCommand = el.value;
    } else if (field === 'customEnv') {
      this.modal.customEnv = el.value;
    } else if (field === 'customDefaultModel') {
      this.modal.customDefaultModel = el.value;
    }
  }

  private replaceEngine(updated: CockpitEngineFullView): void {
    const idx = this.engines.findIndex(e => e.engine === updated.engine);
    if (idx >= 0) this.engines[idx] = updated;
    else this.engines.push(updated);
  }

  private async refreshCatalog(): Promise<void> {
    try {
      const cat = await this.options.client.cockpitCatalog();
      this.catalogEntries = cat.items ?? [];
      this.registryState = cat.registry;
      this.render();
    } catch { /* ignore */ }
  }

  private async syncRegistry(): Promise<void> {
    if (!this.modal || this.modal.kind !== 'discovery') return;
    this.modal.syncingRegistry = true;
    this.render();
    try {
      const res = await this.options.client.syncAcpRegistry();
      const nextState = res && Array.isArray((res as AcpRegistryStateView).items)
        ? (res as AcpRegistryStateView)
        : (res as unknown as { registry?: AcpRegistryStateView })?.registry;
      if (nextState) this.registryState = nextState;
    } catch (error) {
      this.notice = { text: `同步 ACP Registry 失败：${formatErrorText(error)}`, tone: 'error' };
    } finally {
      if (this.modal?.kind === 'discovery') this.modal.syncingRegistry = false;
      this.render();
    }
  }

  private async quickEnableEngine(engine: string): Promise<void> {
    try {
      const res = await this.options.client.updateCockpitEngine(engine, { enabled: true });
      this.engines = res.engines;
      this.selectedTab = engine;
      this.selectedEngine = engine;
      this.syncDraftsFromCurrent();
      if (this.modal?.kind === 'discovery') this.modal = undefined;
      this.notice = { text: `已启用 ${res.engine.displayName}，可立即用于会话、交接与协作` };
      this.options.onMutated();
      void this.refreshCatalog();
    } catch (error) {
      this.notice = { text: `启用失败：${formatErrorText(error)}`, tone: 'error' };
    }
    this.render();
  }

  private async reorderEngines(fromId: string, toId: string): Promise<void> {
    const ids = this.engines.map(e => e.engine);
    const fromIdx = ids.indexOf(fromId);
    const toIdx = ids.indexOf(toId);
    if (fromIdx < 0 || toIdx < 0 || fromIdx === toIdx) return;
    const [moved] = ids.splice(fromIdx, 1);
    ids.splice(toIdx, 0, moved);
    try {
      const res = await this.options.client.reorderCockpitEngines(ids);
      this.engines = res.engines;
      this.options.onMutated();
    } catch (error) {
      this.notice = { text: `保存顺序失败：${formatErrorText(error)}`, tone: 'error' };
    }
    this.render();
  }

  private async probeCustomEngine(): Promise<void> {
    if (!this.modal || this.modal.kind !== 'discovery') return;
    const parts = splitCommandLine(this.modal.customCommand ?? '');
    if (!parts.length) {
      this.modal.error = '请先填写启动命令';
      this.render();
      return;
    }
    this.modal.busy = true;
    this.modal.error = undefined;
    this.modal.customProbe = undefined;
    this.render();
    try {
      const env = parseEnvText(this.modal.customEnv ?? '');
      const result = await this.options.client.probeCustomEngine({
        protocol: this.modal.customProtocol ?? 'acp',
        command: parts,
        ...(Object.keys(env).length ? { env } : {}),
      });
      if (this.modal?.kind === 'discovery') this.modal.customProbe = result;
    } catch (error) {
      if (this.modal?.kind === 'discovery') this.modal.error = formatErrorText(error);
    } finally {
      if (this.modal?.kind === 'discovery') this.modal.busy = false;
      this.render();
    }
  }

  private async createCustomEngine(): Promise<void> {
    if (!this.modal || this.modal.kind !== 'discovery') return;
    const displayName = (this.modal.customName ?? '').trim();
    const parts = splitCommandLine(this.modal.customCommand ?? '');
    if (!displayName) { this.modal.error = '请填写显示名称'; this.render(); return; }
    if (!parts.length) { this.modal.error = '请填写启动命令'; this.render(); return; }
    this.modal.busy = true;
    this.modal.error = undefined;
    this.render();
    try {
      const env = parseEnvText(this.modal.customEnv ?? '');
      const res = await this.options.client.createCustomEngine({
        displayName,
        protocol: this.modal.customProtocol ?? 'acp',
        command: parts,
        ...(Object.keys(env).length ? { env } : {}),
        ...(this.modal.customDefaultModel?.trim() ? { defaultModel: this.modal.customDefaultModel.trim() } : {}),
        enabled: true,
      });
      this.engines = res.engines;
      this.selectedTab = res.engine.engine;
      this.selectedEngine = res.engine.engine;
      this.syncDraftsFromCurrent();
      this.modal = undefined;
      this.notice = { text: `已接入自定义引擎「${res.engine.displayName}」` };
      this.options.onMutated();
      void this.refreshCatalog();
    } catch (error) {
      if (this.modal?.kind === 'discovery') {
        this.modal.busy = false;
        this.modal.error = formatErrorText(error);
      }
    }
    this.render();
  }

  private async deleteCustomEngine(engine: string): Promise<void> {
    try {
      const res = await this.options.client.deleteCustomEngine(engine);
      this.engines = res.engines;
      this.confirmDeleteCustom = undefined;
      this.selectedTab = 'all';
      this.selectedEngine = this.engines[0]?.engine ?? 'agy';
      this.syncDraftsFromCurrent();
      this.notice = { text: `已删除自定义引擎 ${engine}` };
      this.options.onMutated();
      void this.refreshCatalog();
    } catch (error) {
      this.notice = { text: `删除失败：${formatErrorText(error)}`, tone: 'error' };
    }
    this.render();
  }

  private async saveEnvProfile(): Promise<void> {
    if (!this.modal || this.modal.kind !== 'add-env-profile') return;
    const label = (this.modal.label ?? '').trim();
    if (!label) { this.modal.error = '请填写 Profile 名称'; this.render(); return; }
    const extraEnv = parseEnvText(this.modal.profileEnv ?? '');
    this.modal.busy = true;
    this.modal.error = undefined;
    this.render();
    try {
      const res = await this.options.client.addCockpitAccount(this.modal.engine, {
        kind: 'env_profile',
        label,
        ...(this.modal.apiKey?.trim() ? { apiKey: this.modal.apiKey.trim() } : {}),
        config: { extraEnv },
      });
      if (res.engine) this.replaceEngine(res.engine);
      this.modal = undefined;
      this.notice = { text: `已保存环境 Profile「${label}」` };
      this.options.onMutated();
    } catch (error) {
      if (this.modal) {
        this.modal.busy = false;
        this.modal.error = formatErrorText(error);
      }
    }
    this.render();
  }

  private async setDefaultModel(modelId: string): Promise<void> {
    const cur = this.currentEngine();
    if (!cur) return;
    try {
      const nextDefault = cur.modelPrefs?.defaultModel === modelId ? undefined : modelId;
      const res = await this.options.client.updateEngineModelPrefs(cur.engine, {
        ...(cur.modelPrefs ?? {}),
        defaultModel: nextDefault,
      });
      this.engines = res.engines;
      this.options.onMutated();
    } catch (error) {
      this.notice = { text: formatErrorText(error), tone: 'error' };
    }
    this.render();
  }

  private async toggleHideModel(modelId: string): Promise<void> {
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
      this.engines = res.engines;
      this.options.onMutated();
    } catch (error) {
      this.notice = { text: formatErrorText(error), tone: 'error' };
    }
    this.render();
  }

  private async addCustomModel(): Promise<void> {
    const cur = this.currentEngine();
    const nextModel = this.customModelDraft.trim();
    if (!cur || !nextModel) return;
    const customModels = [...new Set([...(cur.modelPrefs?.customModels ?? []), nextModel])];
    try {
      const res = await this.options.client.updateEngineModelPrefs(cur.engine, {
        ...(cur.modelPrefs ?? {}),
        customModels,
      });
      this.engines = res.engines;
      this.customModelDraft = '';
      this.notice = { text: `已添加自定义模型 ${nextModel}` };
      this.options.onMutated();
    } catch (error) {
      this.notice = { text: formatErrorText(error), tone: 'error' };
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
    if (copiedKey && this.modal?.kind === 'discovery') {
      this.modal.copiedKey = copiedKey;
    } else {
      this.notice = { text: copied ? `已复制命令：${val}` : `请手动复制命令：${val}` };
    }
    this.render();
  }

  private async scanEngines(): Promise<void> {
    this.scanning = true;
    this.notice = undefined;
    this.render();
    try {
      const res = await this.options.client.scanCockpitEngines();
      this.engines = res.engines;
      this.syncDraftsFromCurrent();
      const installedCount = res.engines.filter(e => e.installed).length;
      this.notice = { text: `扫描完成：已发现 ${installedCount} / ${res.engines.length} 个本机 CLI 引擎` };
      this.options.onMutated();
      void this.refreshCatalog();
    } catch (error) {
      this.notice = { text: `扫描失败：${(error as Error).message}`, tone: 'error' };
    } finally {
      this.scanning = false;
      this.render();
    }
  }

  private async toggleEngineEnabled(enabled: boolean): Promise<void> {
    const cur = this.currentEngine();
    if (!cur) return;
    await this.toggleEngineById(cur.engine, enabled);
  }

  private async toggleEngineById(engine: string, enabled: boolean): Promise<void> {
    try {
      const res = await this.options.client.updateCockpitEngine(engine, { enabled });
      this.engines = res.engines;
      const catEntry = this.catalogEntries.find(c => c.engine === engine);
      if (catEntry) {
        catEntry.enabled = enabled;
        catEntry.registered = true;
      }
      const label = res.engine?.displayName ?? catEntry?.displayName ?? engine;
      this.notice = { text: enabled ? `已启用 ${label}` : `已关闭 ${label}（后台将跳过探测）` };
      this.options.onMutated();
      void this.refreshCatalog();
    } catch (error) {
      this.notice = { text: formatErrorText(error), tone: 'error' };
    }
    this.render();
  }

  private toggleAccountExpand(accountId: string): void {
    if (this.expandedAccountIds.has(accountId)) this.expandedAccountIds.delete(accountId);
    else this.expandedAccountIds.add(accountId);
    this.render();
  }

  private toggleExpandAll(): void {
    const scopeEngines = this.selectedTab === 'all'
      ? this.engines.filter(e => resolveAccountPoolMode(e) === 'full-isolated')
      : [this.currentEngine()].filter((e): e is CockpitEngineFullView => Boolean(e));
    const ids = scopeEngines.flatMap(e => e.accounts.map(a => a.id));
    if (!ids.length) return;
    const allOpen = ids.every(id => this.expandedAccountIds.has(id));
    if (allOpen) {
      for (const id of ids) this.expandedAccountIds.delete(id);
    } else {
      for (const id of ids) this.expandedAccountIds.add(id);
    }
    this.render();
  }

  private openInstallPanel(engine: string): void {
    if (this.modal?.kind === 'discovery') this.modal = undefined;
    this.selectedTab = engine;
    this.selectedEngine = engine;
    this.notice = undefined;
    this.syncDraftsFromCurrent();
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
    if (this.destroyed) return;
    this.clearInstallPoll(engine);
    const timer = setTimeout(() => {
      this.installPollTimers.delete(engine);
      if (this.destroyed) return;
      void this.pollInstall(engine, installId);
    }, delayMs);
    this.installPollTimers.set(engine, timer);
  }

  private async checkEngineUpdates(options: { force?: boolean; silent?: boolean } = {}): Promise<void> {
    if (this.destroyed || !this.options.isOnline() || this.checkingUpdates) return;
    if (typeof this.options.client.checkCockpitEngineUpdates !== 'function') {
      if (!options.silent) {
        this.notice = { text: '当前核心版本暂不支持检查 Agent 更新', tone: 'error' };
        this.render();
      }
      return;
    }
    this.checkingUpdates = true;
    if (!options.silent) {
      this.notice = undefined;
      this.render();
    }
    try {
      const res = await this.options.client.checkCockpitEngineUpdates({ force: options.force });
      if (this.destroyed) return;
      if (Array.isArray(res.engines)) {
        this.engines = res.engines;
      }
      if (!options.silent) {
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
          this.notice = { text: `发现 ${available.length} 个已安装 Agent 有新版本，${hint}` };
        } else if (errors.length > 0 && updates.every(u => u.status === 'error' || u.status === 'unsupported')) {
          this.notice = { text: `检查更新失败：${errors[0]?.reason || '上游源暂不可达'}`, tone: 'error' };
        } else {
          this.notice = { text: '检查完成：已安装的受支持 Agent 均为最新版本' };
        }
      }
    } catch (error) {
      if (this.destroyed) return;
      if (!options.silent) {
        this.notice = { text: `检查更新失败：${formatErrorText(error)}`, tone: 'error' };
      }
    } finally {
      this.checkingUpdates = false;
      if (!this.destroyed) this.render();
    }
  }

  private async startUpgradeEngine(engine: string): Promise<void> {
    if (this.destroyed || !this.options.isOnline()) return;
    if (typeof this.options.client.upgradeCockpitEngine !== 'function') {
      this.notice = { text: '当前核心版本暂不支持应用内升级，请在终端手动更新后点击「扫描本机」', tone: 'error' };
      this.render();
      return;
    }
    this.selectedTab = engine;
    this.selectedEngine = engine;
    this.notice = undefined;
    this.updateGuideEngine = undefined;
    this.render();
    try {
      const res = await this.options.client.upgradeCockpitEngine(engine);
      if (this.destroyed) return;
      if (res.install.status === 'running' || res.install.status === 'verifying') {
        this.installsByEngine.set(engine, res.install);
        this.render();
        this.scheduleInstallPoll(engine, res.install.installId, 600);
      } else if (res.install.status === 'failed') {
        this.installsByEngine.set(engine, res.install);
        this.render();
      } else {
        this.installsByEngine.delete(engine);
        this.render();
      }
    } catch (error) {
      if (this.destroyed) return;
      this.notice = { text: `启动升级失败：${formatErrorText(error)}`, tone: 'error' };
      this.render();
    }
  }

  private async startInstallEngine(engine: string): Promise<void> {
    if (this.destroyed || !this.options.isOnline()) return;
    if (typeof this.options.client.installCockpitEngine !== 'function') {
      this.notice = { text: '当前核心版本暂不支持应用内安装，请复制命令在终端安装后点击「扫描本机」', tone: 'error' };
      this.render();
      return;
    }
    this.selectedTab = engine;
    this.selectedEngine = engine;
    this.notice = undefined;
    this.updateGuideEngine = undefined;
    this.render();
    try {
      const res = await this.options.client.installCockpitEngine(engine);
      if (this.destroyed) return;
      this.installsByEngine.set(engine, res.install);
      this.render();
      if (res.install.status === 'running' || res.install.status === 'verifying') {
        this.scheduleInstallPoll(engine, res.install.installId, 600);
      }
    } catch (error) {
      if (this.destroyed) return;
      this.notice = { text: `启动安装失败：${formatErrorText(error)}`, tone: 'error' };
      this.render();
    }
  }

  private async pollInstall(engine: string, installId: string): Promise<void> {
    if (this.destroyed || typeof this.options.client.getCockpitInstall !== 'function') return;
    try {
      const res = await this.options.client.getCockpitInstall(installId);
      if (this.destroyed) return;
      if (res.install.status === 'running' || res.install.status === 'verifying') {
        this.installsByEngine.set(engine, res.install);
        this.render();
        this.scheduleInstallPoll(engine, installId, 700);
        return;
      }
      this.clearInstallPoll(engine);
      const isAlreadyInstalledEngine = Boolean(
        (res.engines ?? this.engines).some(e => e.engine === engine && e.installed),
      );
      const shouldAutoHidePanel = (res.install.action === 'upgrade' || isAlreadyInstalledEngine)
        && (res.install.status === 'succeeded' || res.install.status === 'cancelled');
      if (shouldAutoHidePanel) {
        this.installsByEngine.delete(engine);
      } else {
        this.installsByEngine.set(engine, res.install);
      }
      if (res.install.status === 'succeeded') {
        if (this.updateGuideEngine === engine) this.updateGuideEngine = undefined;
        if (res.engines) {
          this.engines = res.engines;
        }
        const catItem = this.catalogEntries.find(c => c.engine === engine);
        if (catItem) {
          catItem.installed = true;
          catItem.enabled = true;
          catItem.registered = true;
          if (res.install.installedVersion) catItem.version = res.install.installedVersion;
          delete catItem.activeInstall;
        }
        this.syncDraftsFromCurrent();
        if (res.install.action === 'upgrade') {
          const retiredText = res.install.retiredSessions && res.install.retiredSessions > 0
            ? `，已回收 ${res.install.retiredSessions} 个旧版常驻进程`
            : '';
          this.notice = {
            text: res.install.stage || `已升级 ${res.install.displayName}${res.install.installedVersion ? ` (v${res.install.installedVersion})` : ''}${retiredText}`,
          };
        } else if (res.install.stage?.startsWith('已安装独立版')) {
          this.notice = { text: res.install.stage };
        } else {
          const authSuffix = res.install.authHint?.command ? `；如需登录可运行 ${res.install.authHint.command}` : '';
          this.notice = { text: `已下载并启用 ${res.install.displayName}${res.install.installedVersion ? ` (v${res.install.installedVersion})` : ''}${authSuffix}` };
        }
        this.options.onMutated();
        void this.refreshCatalog();
      } else if (res.install.status === 'failed') {
        const verb = res.install.action === 'upgrade' ? '升级' : '安装';
        this.notice = { text: res.install.error || `${res.install.displayName} ${verb}失败`, tone: 'error' };
      }
      this.render();
    } catch (error) {
      this.clearInstallPoll(engine);
      this.notice = { text: `查询安装进度失败：${formatErrorText(error)}`, tone: 'error' };
      this.render();
    }
  }

  private async cancelInstallEngine(installId: string): Promise<void> {
    if (typeof this.options.client.cancelCockpitInstall !== 'function') return;
    try {
      const res = await this.options.client.cancelCockpitInstall(installId);
      this.clearInstallPoll(res.install.engine);
      const isInstalledEngine = this.engines.some(e => e.engine === res.install.engine && e.installed);
      if (res.install.action === 'upgrade' || isInstalledEngine) {
        this.installsByEngine.delete(res.install.engine);
      } else {
        this.installsByEngine.set(res.install.engine, res.install);
      }
      this.notice = { text: `已取消 ${res.install.displayName} ${res.install.action === 'upgrade' ? '升级' : '安装'}` };
    } catch (error) {
      this.notice = { text: `取消安装失败：${formatErrorText(error)}`, tone: 'error' };
    }
    this.render();
  }

  private async testCommand(): Promise<void> {
    const cur = this.currentEngine();
    if (!cur) return;
    const parts = splitCommandLine(this.commandDraft ?? '');
    const env = parseEnvText(this.envDraft ?? '');
    try {
      this.testResult = await this.options.client.testCockpitEngine(cur.engine, {
        ...(parts.length ? { customCommand: parts } : {}),
        ...(Object.keys(env).length ? { customEnv: env } : {}),
      });
    } catch (error) {
      this.testResult = { ok: false, message: (error as Error).message };
    }
    this.render();
  }

  private async saveCommand(): Promise<void> {
    const cur = this.currentEngine();
    if (!cur) return;
    const parts = splitCommandLine(this.commandDraft ?? '');
    const env = parseEnvText(this.envDraft ?? '');
    try {
      const res = await this.options.client.updateCockpitEngine(cur.engine, {
        customCommand: parts.length ? parts : null,
        customEnv: Object.keys(env).length ? env : null,
      });
      this.engines = res.engines;
      this.syncDraftsFromCurrent();
      this.notice = { text: `已保存 ${cur.displayName} 命令与环境变量覆盖，立即生效` };
      this.options.onMutated();
    } catch (error) {
      this.notice = { text: (error as Error).message, tone: 'error' };
    }
    this.render();
  }

  private async toggleRotation(enabled: boolean): Promise<void> {
    const cur = this.currentEngine();
    if (!cur) return;
    if (enabled && !cur.tosAcknowledgedAt) {
      this.modal = { kind: 'tos-confirm', engine: cur.engine };
      this.render();
      return;
    }
    await this.updateRotationSettings({ rotationEnabled: enabled });
  }

  private async confirmRotationTos(): Promise<void> {
    if (!this.modal || this.modal.kind !== 'tos-confirm') return;
    this.modal.busy = true;
    this.render();
    try {
      const res = await this.options.client.updateCockpitEngine(this.modal.engine, {
        rotationEnabled: true,
        acknowledgeTos: true,
      });
      this.engines = res.engines;
      if (this.modal?.kind === 'tos-confirm') this.modal = undefined;
      this.notice = { text: '已开启限额自动轮换（默认顺位粘性故障转移）' };
      this.options.onMutated();
    } catch (error) {
      if (this.modal) {
        this.modal.busy = false;
        this.modal.error = (error as Error).message;
      }
    }
    this.render();
  }

  private async updateRotationSettings(patch: {
    rotationEnabled?: boolean;
    rotationStrategy?: CockpitRotationStrategy;
    rotationPreemptPercent?: number | null;
  }): Promise<void> {
    const cur = this.currentEngine();
    if (!cur) return;
    try {
      const res = await this.options.client.updateCockpitEngine(cur.engine, patch);
      this.engines = res.engines;
      this.options.onMutated();
    } catch (error) {
      this.notice = { text: (error as Error).message, tone: 'error' };
    }
    this.render();
  }

  private async refreshPool(accountId?: string, engineHint?: string): Promise<void> {
    this.refreshingAccounts = true;
    this.render();
    try {
      if (accountId) {
        const targetEng = this.engineForAccount(accountId, engineHint);
        if (targetEng) {
          const res = await this.options.client.refreshCockpitEngineAccounts(targetEng.engine, { accountId, force: true });
          this.replaceEngine(res.engine);
        }
      } else if (this.selectedTab === 'all') {
        for (const eng of this.engines.filter(e => e.enabled && e.installed && resolveAccountPoolMode(e) === 'full-isolated')) {
          const res = await this.options.client.refreshCockpitEngineAccounts(eng.engine, { force: true });
          this.replaceEngine(res.engine);
        }
      } else {
        const cur = this.currentEngine();
        if (cur) {
          const res = await this.options.client.refreshCockpitEngineAccounts(cur.engine, { force: true });
          this.replaceEngine(res.engine);
        }
      }
      this.options.onMutated();
    } catch (error) {
      this.notice = { text: (error as Error).message, tone: 'error' };
    } finally {
      this.refreshingAccounts = false;
      this.render();
    }
  }

  private async activateAccount(accountId: string, engineHint?: string): Promise<void> {
    if (this.accountFeedback.get(accountId)?.tone === 'busy') return;
    const targetEng = this.engineForAccount(accountId, engineHint);
    if (!targetEng) return;
    this.setAccountFeedback(accountId, { tone: 'busy', action: 'activate', text: '正在切换为当前账号…' });
    this.render();
    try {
      const res = await this.options.client.activateCockpitAccount(targetEng.engine, accountId);
      this.replaceEngine(res.engine);
      const msg = res.retiredSessions > 0
        ? `✓ 已切换当前账号为「${res.account.label}」，已回收 ${res.retiredSessions} 个旧账号常驻会话`
        : `✓ 已切换当前账号为「${res.account.label}」`;
      this.notice = { text: msg };
      this.setAccountFeedback(accountId, { tone: 'ok', text: msg }, 5000);
      this.options.onMutated();
    } catch (error) {
      const errMsg = `切换失败：${(error as Error).message}`;
      this.notice = { text: errMsg, tone: 'error' };
      this.setAccountFeedback(accountId, { tone: 'error', text: errMsg });
    }
    this.render();
  }

  private async clearCooldown(accountId: string): Promise<void> {
    if (this.accountFeedback.get(accountId)?.tone === 'busy') return;
    this.setAccountFeedback(accountId, { tone: 'busy', action: 'clearCooldown', text: '正在解除冷却…' });
    this.render();
    try {
      const res = await this.options.client.updateCockpitAccount(accountId, { clearCooldown: true });
      this.replaceEngine(res.engine);
      if (res.account.status === 'ready') {
        const msg = `✓ 已解除「${res.account.label}」的冷却状态`;
        this.notice = { text: msg };
        this.setAccountFeedback(accountId, { tone: 'ok', text: msg }, 5000);
        this.options.onMutated();
      } else {
        const errMsg = `解除冷却未生效：当前状态仍为「${res.account.status}」，请确认本机核心已重启至最新版`;
        this.notice = { text: errMsg, tone: 'error' };
        this.setAccountFeedback(accountId, { tone: 'error', text: errMsg });
      }
    } catch (error) {
      const errMsg = `解除冷却失败：${(error as Error).message}`;
      this.notice = { text: errMsg, tone: 'error' };
      this.setAccountFeedback(accountId, { tone: 'error', text: errMsg });
    }
    this.render();
  }

  private async recoverAccount(accountId: string): Promise<void> {
    if (this.accountFeedback.get(accountId)?.tone === 'busy') return;
    this.setAccountFeedback(accountId, { tone: 'busy', action: 'recover', text: '正在恢复就绪…' });
    this.render();
    try {
      const res = await this.options.client.updateCockpitAccount(accountId, { recover: true });
      this.replaceEngine(res.engine);
      if (res.account.status === 'ready') {
        const msg = `✓ 已恢复「${res.account.label}」为就绪状态，可直接继续会话`;
        this.notice = { text: msg };
        this.setAccountFeedback(accountId, { tone: 'ok', text: msg }, 5000);
        this.options.onMutated();
      } else {
        const stLabel = res.account.status === 'auth_expired' ? '凭据失效' : res.account.status === 'cooling' ? '限额冷却中' : res.account.status;
        const errMsg = `恢复未生效：当前核心返回状态仍为「${stLabel}」，请先重启本机核心后再试`;
        this.notice = { text: errMsg, tone: 'error' };
        this.setAccountFeedback(accountId, { tone: 'error', text: errMsg });
      }
    } catch (error) {
      const errMsg = `恢复失败：${(error as Error).message}`;
      this.notice = { text: errMsg, tone: 'error' };
      this.setAccountFeedback(accountId, { tone: 'error', text: errMsg });
    }
    this.render();
  }

  private async toggleAccount(accountId: string, enabled: boolean): Promise<void> {
    try {
      const res = await this.options.client.updateCockpitAccount(accountId, { enabled });
      this.replaceEngine(res.engine);
      this.options.onMutated();
    } catch (error) {
      this.notice = { text: (error as Error).message, tone: 'error' };
    }
    this.render();
  }

  private async deleteAccount(accountId: string): Promise<void> {
    try {
      const res = await this.options.client.deleteCockpitAccount(accountId);
      this.replaceEngine(res.engine);
      this.notice = { text: '已删除托管账号并安全清理隔离目录与密钥' };
      this.options.onMutated();
    } catch (error) {
      this.notice = { text: (error as Error).message, tone: 'error' };
    }
    this.render();
  }

  private async moveAccount(accountId: string, delta: -1 | 1, engineHint?: string): Promise<void> {
    const targetEng = this.engineForAccount(accountId, engineHint);
    if (!targetEng) return;
    const ids = targetEng.accounts.map(a => a.id);
    const idx = ids.indexOf(accountId);
    const nextIdx = idx + delta;
    if (idx < 0 || nextIdx < 0 || nextIdx >= ids.length) return;
    [ids[idx], ids[nextIdx]] = [ids[nextIdx], ids[idx]];
    try {
      const res = await this.options.client.reorderCockpitAccounts(targetEng.engine, ids);
      this.replaceEngine(res.engine);
      this.options.onMutated();
    } catch (error) {
      this.notice = { text: (error as Error).message, tone: 'error' };
    }
    this.render();
  }

  private maybeAutoOpenAuthUrl(login?: CockpitLoginSessionView): void {
    if (!login?.authUrl || this.autoOpenedLoginId === login.loginId) return;
    if (!shouldAutoOpenAuthUrl(this.options.client.baseUrl, login)) return;
    this.autoOpenedLoginId = login.loginId;
    void this.openBrowserUrl(login.authUrl, { manual: false });
  }

  private async reloginAccount(accountId: string, engineHint?: string): Promise<void> {
    const targetEng = this.engineForAccount(accountId, engineHint);
    if (!targetEng) return;
    this.modal = { kind: 'add-account', engine: targetEng.engine, tab: 'oauth', busy: true };
    this.render();
    try {
      const pending = this.modal;
      const res = await this.options.client.startCockpitAccountLogin(targetEng.engine, { accountId });
      if (this.modal !== pending) { await this.options.client.cancelCockpitLogin(res.login.loginId); return; }
      this.modal = { kind: 'add-account', engine: targetEng.engine, tab: 'oauth', login: res.login };
      this.autoOpenedLoginId = undefined;
      this.maybeAutoOpenAuthUrl(res.login);
      this.startLoginPoll(res.login.loginId);
    } catch (error) {
      this.modal = { kind: 'add-account', engine: targetEng.engine, tab: 'oauth', error: formatErrorText(error) };
    }
    this.render();
  }

  private async startOAuth(): Promise<void> {
    if (!this.modal || this.modal.kind !== 'add-account') return;
    this.modal.busy = true;
    this.modal.error = undefined;
    this.modal.openUrlFeedback = undefined;
    this.render();
    try {
      const pending = this.modal;
      const res = await this.options.client.startCockpitAccountLogin(this.modal.engine, {
        ...(this.modal.label?.trim() ? { label: this.modal.label.trim() } : {}),
        ...(this.modal.claudeMode ? { claudeMode: this.modal.claudeMode } : {}),
        ...(this.modal.sso ? { sso: true } : {}),
      });
      if (this.modal !== pending) { await this.options.client.cancelCockpitLogin(res.login.loginId); return; }
      this.modal.busy = false;
      this.modal.login = res.login;
      this.autoOpenedLoginId = undefined;
      this.maybeAutoOpenAuthUrl(res.login);
      this.startLoginPoll(res.login.loginId);
    } catch (error) {
      if (this.modal) {
        this.modal.busy = false;
        this.modal.error = formatErrorText(error);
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
    if (token !== this.loginPollToken || !this.modal || this.modal.kind !== 'add-account' || this.modal.login?.loginId !== loginId) {
      return;
    }
    if (EnginesAccountsController.isTerminalLoginStatus(this.modal.login.status)) {
      this.stopLoginPoll();
      return;
    }
    try {
      const res = await this.options.client.getCockpitLogin(loginId);
      if (token !== this.loginPollToken || !this.modal || this.modal.kind !== 'add-account' || this.modal.login?.loginId !== loginId) return;
      if (EnginesAccountsController.isTerminalLoginStatus(this.modal.login.status) && !EnginesAccountsController.isTerminalLoginStatus(res.login.status)) {
        this.stopLoginPoll();
        return;
      }
      this.loginPollFailures = 0;
      const changed = !sameLoginView(this.modal.login, res.login);
      this.modal.login = res.login;
      this.maybeAutoOpenAuthUrl(res.login);
      if (EnginesAccountsController.isTerminalLoginStatus(res.login.status)) {
        this.modal.openUrlFeedback = undefined;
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
      if (token !== this.loginPollToken || !this.modal || this.modal.kind !== 'add-account' || this.modal.login?.loginId !== loginId) return;
      this.loginPollFailures++;
      if (this.loginPollFailures <= 5) {
        const backoffMs = Math.min(5000, 800 * (2 ** (this.loginPollFailures - 1)));
        this.scheduleNextLoginPoll(loginId, token, backoffMs);
        return;
      }
      this.stopLoginPoll();
      this.modal.error = `登录状态轮询中断：${formatErrorText(error)}`;
      this.render();
    }
  }

  private async sendPtyInput(loginId: string, text: string): Promise<void> {
    try {
      const res = await this.options.client.sendCockpitLoginInput(loginId, text);
      if (this.modal?.kind === 'add-account') {
        this.modal.error = undefined;
        this.modal.login = res.login;
      }
      this.render();
    } catch (error) {
      if (this.modal?.kind === 'add-account') this.modal.error = formatErrorText(error);
      this.render();
    }
  }

  private async cancelOAuth(loginId: string): Promise<void> {
    this.stopLoginPoll();
    try {
      await this.options.client.cancelCockpitLogin(loginId);
    } catch { /* ignore */ }
    this.modal = undefined;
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
      if (this.modal?.kind === 'add-account' && this.modal.login?.authUrl) {
        this.modal.openUrlFeedback = {
          tone: 'ok',
          text: options.manual
            ? '已调用默认浏览器打开授权页（若窗口未置顶，请切换浏览器查看或点「复制链接」手动打开）'
            : '已自动调用默认浏览器打开授权页（如未弹出，可点击上方按钮或「复制链接」手动打开）',
        };
        this.render();
      }
    } catch (error) {
      if (this.modal?.kind === 'add-account' && this.modal.login?.authUrl) {
        this.modal.openUrlFeedback = {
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
    if (this.modal?.kind === 'add-account' && this.modal.login?.authUrl) {
      this.modal.openUrlFeedback = copied
        ? { tone: 'ok', text: '已复制授权链接，请粘贴到浏览器地址栏完成授权' }
        : { tone: 'error', text: '无法访问剪贴板，请直接选中下方链接复制后在浏览器打开' };
      this.render();
    }
  }

  private async testRelay(): Promise<void> {
    if (!this.modal || this.modal.kind !== 'add-account') return;
    const modal = this.modal;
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
      if (this.modal === modal) {
        modal.testOk = Boolean(res.ok);
        modal.testMessage = res.message ?? (res.ok ? '连通正常' : '连通失败');
      }
    } catch (error) {
      if (this.modal === modal) {
        modal.testOk = false;
        modal.testMessage = (error as Error).message;
      }
    } finally {
      if (this.modal === modal) modal.busy = false;
      this.render();
    }
  }

  private async saveRelay(): Promise<void> {
    if (!this.modal || this.modal.kind !== 'add-account') return;
    this.modal.busy = true;
    this.modal.error = undefined;
    this.render();
    try {
      const res = await this.options.client.addCockpitAccount(this.modal.engine, {
        kind: this.modal.relayKind ?? 'relay',
        label: this.modal.label?.trim() || (this.modal.relayKind === 'api_key' ? '官方 API Key' : '自定义中转'),
        ...(this.modal.relayKind !== 'api_key' && this.modal.baseUrl?.trim() ? { baseUrl: this.modal.baseUrl.trim() } : {}),
        ...(this.modal.apiKey?.trim() ? { apiKey: this.modal.apiKey.trim() } : {}),
        ...(this.modal.authMode ? { authMode: this.modal.authMode } : {}),
        ...(this.modal.defaultModel?.trim() ? { config: { defaultModel: this.modal.defaultModel.trim() } } : {}),
      });
      if (res.engine) this.replaceEngine(res.engine);
      this.modal = undefined;
      this.notice = { text: '已保存通道配置，立即生效' };
      this.options.onMutated();
    } catch (error) {
      if (this.modal) {
        this.modal.busy = false;
        this.modal.error = (error as Error).message;
      }
    }
    this.render();
  }
}
