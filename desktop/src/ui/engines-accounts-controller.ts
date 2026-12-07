/**
 * 驾驶舱「引擎与账号管理」全页控制器（AP-05 重设计版）。
 *
 * 负责加载/扫描引擎、切换「全部池总览 / 单引擎」分类、路径与环境变量覆盖、
 * ToS 门控自动轮换开关、账号小方块排序/激活/解除冷却/删除/更多菜单，
 * 以及官方 OAuth 浏览器直连 + PTY 兜底登录状态轮询与中转添加。
 */
import type { CoreClient } from '../api.js';
import type {
  CockpitEngineFullView,
  CockpitEngineId,
  CockpitRotationStrategy,
} from '../cockpit.js';
import { isLoopbackCoreUrl, type NativeOpener } from '../native-open.js';
import {
  renderEnginesAccountsView,
  type AccountActionFeedback,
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

function defaultAuthMode(engine: CockpitEngineId): 'bearer' | 'x-api-key' | 'x-goog-api-key' {
  return engine === 'claude-code' ? 'x-api-key' : engine === 'agy' ? 'x-goog-api-key' : 'bearer';
}

export class EnginesAccountsController {
  private engines: CockpitEngineFullView[] = [];
  private selectedTab: EnginesViewTab = 'agy';
  private selectedEngine: CockpitEngineId = 'agy';
  private loading = false;
  private scanning = false;
  private refreshingAccounts = false;
  private notice?: { text: string; tone?: 'info' | 'error' };
  private readonly accountFeedback = new Map<string, AccountActionFeedback>();
  private readonly feedbackTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private commandDraft?: string;
  private envDraft?: string;
  private testResult?: { ok: boolean; message: string };
  private modal?: EnginesViewModalState;
  private loginPollTimer?: ReturnType<typeof setTimeout>;
  private loginPollToken = 0;
  private loginPollFailures = 0;
  private loadSeq = 0;
  private autoOpenedLoginId?: string;
  private bound = false;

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
    this.testResult = undefined;
    this.commandDraft = undefined;
    this.envDraft = undefined;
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
      const res = await this.options.client.cockpitEngines();
      if (seq !== this.loadSeq) return;
      this.engines = res.engines;
      this.syncDraftsFromCurrent();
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
    this.dismissLogin();
    this.clearAllAccountFeedback();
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
    this.commandDraft = cur.customCommand?.join(' ') ?? '';
    this.envDraft = Object.entries(cur.customEnv ?? {}).map(([k, v]) => `${k}=${v}`).join('\n');
    this.testResult = undefined;
  }

  render(): void {
    const host = this.options.host();
    if (!host) return;
    this.bindHost();
    const oldInput = host.querySelector<HTMLInputElement>('[data-ea-pty-input]');
    const hadFocus = oldInput && oldInput === document.activeElement;
    if (this.modal?.login && oldInput) this.modal.showPty = oldInput.closest('details')?.open;
    const cliOpen = Boolean(host.querySelector<HTMLDetailsElement>('.ea-cli-drawer')?.open);
    host.innerHTML = renderEnginesAccountsView({
      engines: this.engines,
      selectedTab: this.selectedTab,
      selectedEngine: this.selectedEngine,
      loading: this.loading,
      scanning: this.scanning,
      refreshingAccounts: this.refreshingAccounts,
      notice: this.notice,
      accountFeedback: this.accountFeedback,
      commandDraft: this.commandDraft,
      envDraft: this.envDraft,
      testResult: this.testResult,
      modal: this.modal,
      online: this.options.isOnline(),
    });
    if (cliOpen) {
      const nextDrawer = host.querySelector<HTMLDetailsElement>('.ea-cli-drawer');
      if (nextDrawer) nextDrawer.open = true;
    }
    const input = host.querySelector<HTMLInputElement>('[data-ea-pty-input]');
    if (oldInput && input) { input.value = oldInput.value; if (hadFocus) input.focus(); }
  }

  private bindHost(): void {
    const host = this.options.host();
    if (!host || this.bound) return;
    this.bound = true;

    host.addEventListener('click', event => {
      const eventEl = event.target as HTMLElement | null;
      // Close any open `⋯` overflow menus when clicking outside them
      for (const openMenu of host.querySelectorAll<HTMLDetailsElement>('details.ea-more-menu[open]')) {
        if (!eventEl || !openMenu.contains(eventEl)) openMenu.open = false;
      }

      const target = eventEl?.closest<HTMLElement>('[data-ea-close],[data-ea-scan],[data-ea-select-engine],[data-ea-pick-candidate],[data-ea-test-cmd],[data-ea-save-cmd],[data-ea-refresh-pool],[data-ea-open-add],[data-ea-activate],[data-ea-clear-cooldown],[data-ea-recover],[data-ea-relogin],[data-ea-refresh-one],[data-ea-move-up],[data-ea-move-down],[data-ea-toggle-acct],[data-ea-delete],[data-ea-modal-close],[data-ea-modal-tab],[data-ea-modal-engine],[data-ea-tos-confirm],[data-ea-start-oauth],[data-ea-open-auth-url],[data-ea-pty-send],[data-ea-cancel-login],[data-ea-test-relay],[data-ea-save-relay]');
      if (!target) return;

      const parentMenu = target.closest<HTMLDetailsElement>('details.ea-more-menu[open]');
      if (parentMenu && !target.matches('summary')) parentMenu.open = false;

      if (target.hasAttribute('data-ea-close')) {
        this.dismissLogin();
        this.options.onClose();
        return;
      }
      if (target.hasAttribute('data-ea-scan')) {
        void this.scanEngines();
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
        this.render();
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
        const engId = this.currentEngine()?.engine ?? this.selectedEngine;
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
      if (target.dataset.eaOpenAuthUrl) {
        void this.openBrowserUrl(target.dataset.eaOpenAuthUrl);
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
      if (target.dataset.eaField && this.modal?.kind === 'add-account') {
        this.updateModalField(target.dataset.eaField, target);
      }
    });

    host.addEventListener('input', event => {
      const target = event.target as HTMLInputElement | HTMLTextAreaElement | null;
      if (!target) return;
      if (target.hasAttribute('data-ea-cmd-input')) { this.commandDraft = target.value; return; }
      if (target.hasAttribute('data-ea-env-input')) { this.envDraft = target.value; return; }
      if (target.dataset.eaField && this.modal?.kind === 'add-account') {
        this.updateModalField(target.dataset.eaField, target);
      }
    });
  }

  private updateModalField(field: string, el: HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement): void {
    if (!this.modal || this.modal.kind !== 'add-account') return;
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
    }
  }

  private replaceEngine(updated: CockpitEngineFullView): void {
    const idx = this.engines.findIndex(e => e.engine === updated.engine);
    if (idx >= 0) this.engines[idx] = updated;
    else this.engines.push(updated);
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
    try {
      const res = await this.options.client.updateCockpitEngine(cur.engine, { enabled });
      this.engines = res.engines;
      this.notice = { text: enabled ? `已启用 ${cur.displayName}` : `已禁用 ${cur.displayName}（后台将跳过探测）` };
      this.options.onMutated();
    } catch (error) {
      this.notice = { text: (error as Error).message, tone: 'error' };
    }
    this.render();
  }

  private async testCommand(): Promise<void> {
    const cur = this.currentEngine();
    if (!cur) return;
    const parts = (this.commandDraft ?? '').trim().split(/\s+/).filter(Boolean);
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
    const parts = (this.commandDraft ?? '').trim().split(/\s+/).filter(Boolean);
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
        for (const eng of this.engines.filter(e => e.enabled && e.installed)) {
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

  private maybeAutoOpenAuthUrl(loginId: string, authUrl?: string): void {
    if (!authUrl || this.autoOpenedLoginId === loginId) return;
    if (isLoopbackCoreUrl(this.options.client.baseUrl)) return;
    this.autoOpenedLoginId = loginId;
    void this.openBrowserUrl(authUrl);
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
      this.maybeAutoOpenAuthUrl(res.login.loginId, res.login.authUrl);
      this.startLoginPoll(res.login.loginId);
    } catch (error) {
      this.modal = { kind: 'add-account', engine: targetEng.engine, tab: 'oauth', error: (error as Error).message };
    }
    this.render();
  }

  private async startOAuth(): Promise<void> {
    if (!this.modal || this.modal.kind !== 'add-account') return;
    this.modal.busy = true;
    this.modal.error = undefined;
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
      this.maybeAutoOpenAuthUrl(res.login.loginId, res.login.authUrl);
      this.startLoginPoll(res.login.loginId);
    } catch (error) {
      if (this.modal) {
        this.modal.busy = false;
        this.modal.error = (error as Error).message;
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
      // 终态单调：已进入 succeeded/failed/cancelled 后忽略迟到的非终态响应
      if (EnginesAccountsController.isTerminalLoginStatus(this.modal.login.status) && !EnginesAccountsController.isTerminalLoginStatus(res.login.status)) {
        this.stopLoginPoll();
        return;
      }
      this.loginPollFailures = 0;
      this.modal.login = res.login;
      this.maybeAutoOpenAuthUrl(loginId, res.login.authUrl);
      if (EnginesAccountsController.isTerminalLoginStatus(res.login.status)) {
        this.stopLoginPoll();
        this.render();
        if (res.login.status === 'succeeded') {
          await this.load();
          this.options.onMutated();
        }
        return;
      }
      this.render();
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
      this.modal.error = `登录状态轮询中断：${(error as Error).message || '网络异常'}`;
      this.render();
    }
  }

  private async sendPtyInput(loginId: string, text: string): Promise<void> {
    try {
      const res = await this.options.client.sendCockpitLoginInput(loginId, text);
      if (this.modal?.kind === 'add-account') this.modal.login = res.login;
      this.render();
    } catch (error) {
      if (this.modal?.kind === 'add-account') this.modal.error = (error as Error).message;
      this.render();
    }
  }

  private async cancelOAuth(loginId: string): Promise<void> {
    this.stopLoginPoll();
    try {
      await this.options.client.cancelCockpitLogin(loginId);
    } catch { /* ignore */ }
    this.modal = undefined;
    this.render();
  }

  private async openBrowserUrl(url: string): Promise<void> {
    try {
      if (this.options.opener.url) {
        await this.options.opener.url(url);
      } else if (typeof window !== 'undefined') {
        window.open(url, '_blank', 'noopener,noreferrer');
      }
    } catch { /* user can still click manual open or copy */ }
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
      if (this.modal === modal) {
        modal.busy = false;
      }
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
