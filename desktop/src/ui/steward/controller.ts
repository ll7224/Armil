import type { StewardAcceptanceRecord, StewardAttentionSnapshot, StewardAutoActionStats, StewardIcon, StewardOverview, StewardPatch, StewardSettings } from '../../../../src/task-center/steward/contract.js';
import type { CoreClient } from '../../api.js';
import type { CockpitAgent, CockpitProject } from '../../cockpit.js';
import type { StewardNotificationPolicy } from '../../notifications.js';
import { AuthError } from '../../sse.js';
import { clock, esc, patchHtml } from '../dom.js';
import { getComposerSelection, setComposerSelection } from '../composer-editor.js';
import type { DecisionStateStore } from '../decision-state.js';
import { StewardDecisionsDock } from './decisions.js';
import { StewardDesk } from './desk.js';
import { StewardEvidenceDrawer } from './evidence.js';
import { StewardGovernanceSection } from './governance.js';
import { StewardMemorySection } from './memory.js';
import { StewardResultsSection } from './results.js';
import { accessPatch, loadDispatch, loadRoutes, selectedRouteKind, syncRouteAccountModel, syncScope } from './scope.js';
import { Greeting, setMark } from './marks.js';
import { backIcon, editorHtml, layout, listHtml, type Editor } from './view.js';

interface Context {
  client: CoreClient;
  nav: HTMLElement;
  body: HTMLElement;
  open: () => void;
  close: () => void;
  source: (id: string, roundNumber?: number) => void;
  messages?: boolean;
  mandates?: boolean;
  evidence?: boolean;
  dispatch?: boolean;
  decisions?: boolean;
  rework?: boolean;
  accept?: boolean;
  memory?: boolean;
  results?: boolean;
  attention?: boolean;
  learning?: boolean;
  directives?: boolean;
  capacity?: boolean;
  charters?: boolean;
  companion?: boolean;
  hostId?: () => string | undefined;
  decisionState?: DecisionStateStore;
  agents?: () => CockpitAgent[];
  onEvidenceDrawerChange?: (open: boolean) => void;
  onDecisionChanged?: () => void;
  header: () => void;
  error: (message: string) => void;
}
interface Status {
  online: boolean;
  active: boolean;
  change?: number;
  projects: CockpitProject[];
  selected?: string;
}

export class StewardController {
  private readonly lifetime = new AbortController();
  private readonly greeting = new Greeting(this.lifetime.signal);
  private readonly entry = document.createElement('button');
  private readonly view = document.createElement('section');
  private readonly back = document.createElement('button');
  private readonly editor: HTMLDialogElement;
  private readonly healthEl: HTMLElement;
  private readonly list: HTMLElement;
  private readonly acceptancesEl: HTMLElement;
  private readonly profile: HTMLButtonElement;
  private readonly scope: HTMLButtonElement;
  readonly desk: StewardDesk;
  readonly evidenceDrawer: StewardEvidenceDrawer;
  readonly decisionsDock?: StewardDecisionsDock;
  readonly memorySection?: StewardMemorySection;
  readonly resultsSection?: StewardResultsSection;
  readonly governanceSection?: StewardGovernanceSection;
  private state?: Status;
  private settings?: StewardSettings;
  private overview?: StewardOverview;
  private attention?: StewardAttentionSnapshot;
  private attentionAbort?: AbortController;
  private attentionBusy = false;
  private healthHtml = '';
  private acceptances: StewardAcceptanceRecord[] = [];
  private autoStats?: StewardAutoActionStats;
  private acceptanceAbort?: AbortController;
  private acceptancesHtml = '';
  private acceptancesKey = '';
  private checkedAt?: string;
  private stale = '';
  private reading?: AbortController;
  private saving = false;
  private editing?: { mode: Editor; version: number };
  private minVersion = 0;
  private sourceId?: string;
  private draftSelection?: { editor: HTMLElement; start: number; end: number; selected?: string };
  private detailReady = false;
  private resumeScroll?: number;
  private expanded = false;
  private collapsed = false;
  private listSource = '';

  constructor(private readonly ctx: Context) {
    const { signal } = this.lifetime;
    this.entry.className = 'steward-entry';
    this.entry.type = 'button';
    this.entry.dataset.steward = '';
    this.entry.innerHTML = '<span data-entry-mark></span><span data-steward-name></span><span data-steward-status></span>';
    ctx.nav.querySelector('.cockpit-nav-head')!.after(this.entry);
    this.view.className = 'steward-view';
    this.view.hidden = true;
    this.view.innerHTML = layout;
    ctx.body.append(this.view);
    this.editor = this.view.querySelector('dialog')!;
    this.healthEl = this.view.querySelector('[data-steward-health]')!;
    this.list = this.view.querySelector('[data-steward-list]')!;
    this.acceptancesEl = this.view.querySelector('[data-acceptances]')!;
    this.profile = this.view.querySelector('[data-steward-profile]')!;
    this.scope = this.view.querySelector('[data-steward-scope]')!;
    if (ctx.mandates || ctx.messages) this.scope.textContent = '托管范围';
    this.evidenceDrawer = new StewardEvidenceDrawer({
      pane: this.view.querySelector('[data-steward-evidence-pane]')!,
      shell: this.view.querySelector('[data-steward-shell]')!,
      client: ctx.client,
      reworkEnabled: Boolean(ctx.rework),
      acceptEnabled: Boolean(ctx.accept),
      signal,
      onOpenChange: open => {
        if (open) {
          this.resultsSection?.suspendDetailForEvidence();
          ctx.onEvidenceDrawerChange?.(true);
        } else {
          // 关闭乙的验收依据后，若之前打开过丙的成果工作台，立即恢复丙的上下文（保持抽屉不断档）
          if (this.resultsSection?.resumeSuspendedDetail()) {
            ctx.onEvidenceDrawerChange?.(true);
          } else {
            ctx.onEvidenceDrawerChange?.(false);
          }
        }
      },
      onRestoreFocus: prevId => {
        const escaped = globalThis.CSS?.escape ? globalThis.CSS.escape(prevId) : prevId.replace(/["\\]/g, '\\$&');
        const trigger = this.view.querySelector<HTMLButtonElement>(`[data-open-evidence="${escaped}"]`);
        (trigger ?? this.profile).focus({ preventScroll: true });
      },
      onJumpRound: (workItemId, roundNumber) => {
        if (!this.state?.online || this.stale) return;
        this.sourceId = workItemId;
        ctx.source(workItemId, roundNumber);
      },
      onRefreshed: () => {
        void this.desk.refresh('mandates');
        void this.refreshAcceptances();
      },
      onReportLoaded: report => this.desk.syncVerdict(report.mandate.id, report.verdict, report.oneLineSummary, report.checkedAt),
      onReportCleared: id => this.desk.clearLiveVerdict(id),
    });
    this.desk = new StewardDesk({ ...ctx, view:this.view, signal,
      scope: () => { ctx.open(); this.edit('scope'); },
      acknowledged: () => { if (this.state?.online && !this.stale) this.greeting.playAck(this.collapsed ? this.profile : this.entry, 4000); },
      openEvidence: id => { if (this.state?.online && !this.stale) this.evidenceDrawer.open(id); },
      onEvidenceChanged: () => this.evidenceDrawer.refreshIfOpen(),
      onMandatesUpdated: ids => {
        const current = this.evidenceDrawer.currentMandateId();
        if (current && !ids.includes(current)) this.evidenceDrawer.close(false);
      },
      tryDirectSampleFeedback: params => this.resultsSection ? this.resultsSection.tryDirectSampleFeedback(params) : Promise.resolve({ handled: false }),
    });
    if (ctx.decisions && ctx.decisionState) {
      this.decisionsDock = new StewardDecisionsDock({
        host: this.view.querySelector('[data-steward-decisions]')!,
        client: ctx.client,
        decisionState: ctx.decisionState,
        signal,
        enabled: true,
        onSource: workItemId => {
          if (!this.state?.online || this.stale) return;
          this.sourceId = workItemId;
          ctx.source(workItemId);
        },
        onRefreshAll: () => {
          void this.read();
          ctx.onDecisionChanged?.();
        },
        onAcknowledged: () => { if (this.state?.online && !this.stale) this.greeting.playAck(this.collapsed ? this.profile : this.entry, 4000); },
      });
    }
    if (ctx.memory) {
      this.memorySection = new StewardMemorySection({
        host: this.view.querySelector('[data-memories]')!,
        client: ctx.client,
        signal,
        enabled: true,
      });
    }
    if (ctx.results) {
      this.resultsSection = new StewardResultsSection({
        host: this.view.querySelector('[data-results]')!,
        pane: this.view.querySelector('[data-steward-evidence-pane]')!,
        shell: this.view.querySelector('[data-steward-shell]')!,
        client: ctx.client,
        signal,
        enabled: true,
        onPaneOpenChange: open => ctx.onEvidenceDrawerChange?.(open || this.evidenceDrawer.isOpen()),
        onJumpRound: (workItemId, roundNumber) => {
          if (!this.state?.online || this.stale) return;
          this.sourceId = workItemId;
          ctx.source(workItemId, roundNumber);
        },
        onAcknowledged: () => { if (this.state?.online && !this.stale) this.greeting.playAck(this.collapsed ? this.profile : this.entry, 4000); },
        snapshotMainDraft: () => this.desk.snapshotComposer(),
        restoreMainDraft: snap => this.desk.restoreComposer(snap),
        isEvidenceOpen: () => this.evidenceDrawer.isOpen(),
        closeEvidenceForResult: () => this.evidenceDrawer.close(false),
      });
    }
    if (ctx.learning || ctx.directives || ctx.capacity || ctx.charters || ctx.companion) {
      this.governanceSection = new StewardGovernanceSection({
        host: this.view.querySelector('[data-governance]')!,
        client: ctx.client,
        signal,
        learning: ctx.learning,
        directives: ctx.directives,
        capacity: ctx.capacity,
        charters: ctx.charters,
        companion: ctx.companion,
      });
    }
    this.back.className = 'steward-return';
    this.back.type = 'button';
    this.back.innerHTML = backIcon + '<span></span>';
    this.entry.onclick = this.back.onclick = e => {
      e.stopPropagation();
      if (this.state?.active) return;
      const selection = window.getSelection();
      const editor = selection?.anchorNode?.parentElement?.closest<HTMLElement>('[data-composer-editor]');
      this.draftSelection = editor && editor.contains(selection!.focusNode) && ctx.body.contains(editor)
        ? { editor, ...getComposerSelection(editor), selected: this.state?.selected } : undefined;
      ctx.open();
      if (this.collapsed || e.currentTarget === this.back) this.profile.focus({ preventScroll: true });
      if (this.state?.online && !this.stale) this.greeting.playGreeting(this.collapsed ? this.profile : this.entry);
    };
    this.view.addEventListener('click', e => {
      e.stopPropagation();
      const target = e.target as Element;
      const button = target.closest('button');
      if (target === this.editor || button?.hasAttribute('data-cancel')) this.cancel();
      else if (button === this.profile) this.edit('profile');
      else if (button === this.scope || button?.hasAttribute('data-choose')) this.edit('scope');
      else if (button?.hasAttribute('data-steward-close')) this.leave();
      else if (button?.hasAttribute('data-retry')) void this.read();
      else if (button?.hasAttribute('data-attention-reconcile')) void this.reconcileAttention();
      else if (button?.hasAttribute('data-attention-focus-toggle')) void this.toggleFocus();
      else if (button?.hasAttribute('data-disable')) void this.save(true);
      else if (button?.hasAttribute('data-reset')) this.reset();
      else if (button?.dataset.stewardSource && this.state?.online && !this.stale) {
        this.sourceId = button.dataset.stewardSource;
        ctx.source(this.sourceId);
      }
    }, { signal });
    this.editor.addEventListener('cancel', e => { e.preventDefault(); this.cancel(); }, { signal });
    this.editor.addEventListener('submit', e => { e.stopPropagation(); e.preventDefault(); void this.save(); }, { signal });
    this.editor.addEventListener('change', e => {
      const input = e.target as HTMLInputElement;
      if (input.closest('[data-account-options]') && input.name !== 'reconfirmRoute')
        input.closest<HTMLElement>('[data-account-options]')!.dataset.edited = '';
      if (input.name === 'accountId') syncRouteAccountModel(this.editor, true);
      if (input.name.endsWith('ProjectIds') || input.name === 'projectIds') syncScope(this.editor);
      if (input.name === 'iconId') this.preview(input.value as StewardIcon);
      this.validate();
    }, { signal });
    this.editor.addEventListener('input', e => {
      const input = e.target as HTMLInputElement;
      if (input.closest('[data-account-options]') && input.name !== 'reconfirmRoute')
        input.closest<HTMLElement>('[data-account-options]')!.dataset.edited = '';
      this.validate();
    }, { signal });
  }

  dispose(): void {
    this.attentionAbort?.abort();
    this.decisionsDock?.dispose();
    this.memorySection?.dispose();
    this.resultsSection?.dispose();
    this.governanceSection?.dispose();
    this.evidenceDrawer.close(false);
    this.lifetime.abort();
    this.reading?.abort();
    this.view.remove();
    this.entry.remove();
    this.back.remove();
    this.ctx.body.classList.remove('is-steward-view');
    this.ctx.body.querySelector('[data-cockpit-content]')?.removeAttribute('inert');
  }

  openCharterForProject(projectId: string): void {
    this.ctx.open();
    this.governanceSection?.focusCharterProject(projectId);
  }

  private leave(): void {
    const draft = this.draftSelection;
    this.draftSelection = undefined;
    this.ctx.close();
    if (draft?.editor.isConnected && draft.selected === this.state?.selected) {
      draft.editor.focus({ preventScroll: true });
      setComposerSelection(draft.editor, draft.start, draft.end);
      return;
    }
    const target = this.collapsed ? this.ctx.body.querySelector<HTMLElement>('[data-rail-toggle-nav]') : this.entry;
    target?.focus({ preventScroll: true });
  }

  escape(): void {
    if (this.editing) this.cancel();
    else if (this.resultsSection?.isFeedbackEditing()) this.resultsSection.handleEscape();
    else if (this.evidenceDrawer.isOpen()) this.evidenceDrawer.close(true);
    else if (this.resultsSection?.handleEscape()) return;
    else this.leave();
  }

  setCollapsed(collapsed: boolean): void {
    if (this.collapsed !== collapsed) this.greeting.stop();
    this.collapsed = collapsed;
  }

  sync(next: Status): void {
    const prev = this.state;
    this.state = next;
    this.setCollapsed(this.ctx.body.classList.contains('is-nav-collapsed'));
    if (next.active !== prev?.active) {
      // 布局隐藏后浏览器会把 scrollTop 报作 0；必须在切走前记录。
      if (prev?.active) this.rememberPosition();
      this.ctx.body.classList.toggle('is-steward-view', next.active);
      this.ctx.body.querySelector('[data-cockpit-content]')?.toggleAttribute('inert', next.active);
      this.view.hidden = !next.active;
      if (!next.active) this.desk.sync(this.overview?.settings, false, next.projects);
      this.decisionsDock?.sync({
        online: next.online && !this.stale,
        active: next.active,
        enabled: Boolean(this.settings?.enabled),
        projects: next.projects,
        refresh: next.active,
      });
      this.entry.setAttribute('aria-current', String(next.active));
      if (!next.active) {
        this.cancel(false);
        this.evidenceDrawer.close(false);
        this.greeting.stop();
      }
    }
    if (!next.active && this.sourceId && next.selected === this.sourceId) {
      const title = this.ctx.body.querySelector('.session-title-row');
      if (title && !title.contains(this.back)) title.prepend(this.back);
    } else {
      this.back.remove();
      if (!next.active && next.selected !== prev?.selected) this.sourceId = undefined;
    }
    if (!next.online) {
      if (prev?.online === false) {
        if (next.active !== prev.active) this.draw();
        return;
      }
      this.greeting.stop();
      this.invalidate('已离线');
      return;
    }
    if (!prev?.online || (next.active && !prev.active)) {
      void this.read();
    } else if (prev.change !== next.change || (prev.projects !== next.projects && this.overview?.checking)) {
      // 复用驾驶舱已有刷新节奏；没有独立定时器。
      if (!this.saving && (this.settings?.enabled || !this.settings || this.stale)) void this.read();
    }
  }

  settingsChanged(version: number): void {
    if (version <= (this.settings?.version ?? 0)) return;
    this.minVersion = Math.max(version, this.minVersion);
    this.invalidate(this.state?.online ? '' : '已离线');
    if (this.state?.online && !this.saving) void this.read();
  }

  private rememberPosition(): void {
    if (!this.detailReady || this.view.hidden) return;
    this.resumeScroll = this.list.parentElement!.scrollTop;
    this.expanded = !!this.list.querySelector('details[open]');
  }

  /** 提供给桌面原生通知器的静音协调策略（仅在在线、无 stale、主机匹配且管家启用时返回；非托管普通会话 100% 不受影响） */
  notificationPolicy(): StewardNotificationPolicy | undefined {
    if (!this.ctx.attention || !this.state?.online || this.stale || !this.settings?.enabled || !this.attention) return undefined;
    const expectedHost = this.ctx.hostId?.();
    if (expectedHost && this.attention.hostId !== expectedHost) return undefined;
    return {
      stewardEnabled: this.settings.enabled && this.attention.enabled,
      stewardViewActive: Boolean(this.state.active),
      managedWorkItemIds: new Set(this.attention.activeManagedWorkItemIds),
      focusActive: this.attention.focus.active,
      stewardSeenKeys: new Set(this.attention.stewardSeenKeys),
    };
  }

  onStewardChanged(area: 'messages' | 'mandates' | 'evidence' | 'dispatches' | 'decisions' | 'rework' | 'acceptance' | 'memory' | 'results' | 'attention' | 'learning' | 'directives' | 'capacity' | 'charters' | 'companion'): void {
    if (area === 'learning' || area === 'directives' || area === 'capacity' || area === 'charters' || area === 'companion') {
      void this.governanceSection?.refresh(area);
      if (area === 'companion') void this.resultsSection?.refresh();
      return;
    }
    if (area === 'attention') {
      void this.refreshAttention();
      return;
    }
    if (area === 'memory') {
      void this.memorySection?.refresh();
      return;
    }
    if (area === 'results') {
      void this.resultsSection?.refresh();
      return;
    }
    if (area === 'decisions') {
      void this.decisionsDock?.refresh();
      if (this.state?.online && !this.saving) void this.read();
      return;
    }
    if (area === 'rework') {
      this.evidenceDrawer.refreshIfOpen();
      void this.desk.refresh('mandates');
      return;
    }
    if (area === 'acceptance') {
      this.evidenceDrawer.refreshIfOpen();
      void this.desk.refresh('mandates');
      void this.refreshAcceptances();
      if (this.state?.online && !this.saving) void this.read();
      return;
    }
    void this.desk.refresh(area);
  }

  private async refreshAcceptances(): Promise<void> {
    if (!this.ctx.accept || !this.state?.active || !this.state.online || this.stale || !this.settings?.enabled || !this.settings.manageProjectIds?.length) {
      this.acceptanceAbort?.abort();
      this.acceptances = [];
      this.autoStats = undefined;
      this.renderAcceptances();
      return;
    }
    this.acceptanceAbort?.abort();
    const abort = this.acceptanceAbort = new AbortController();
    try {
      const data = await this.ctx.client.stewardAcceptances(abort.signal, 20);
      if (abort.signal.aborted || this.lifetime.signal.aborted) return;
      this.acceptances = data.items;
      this.autoStats = data.stats;
      this.renderAcceptances();
    } catch {
      if (!abort.signal.aborted && !this.lifetime.signal.aborted) {
        this.acceptances = [];
        this.autoStats = undefined;
        this.renderAcceptances();
      }
    }
  }

  private renderAcceptances(): void {
    const visibleItems = this.acceptances.filter(a => a.outcome !== 'pending' && a.outcome !== 'cancelled');
    const visible = Boolean(this.ctx.accept && this.state?.active && this.state.online && !this.stale && this.settings?.enabled
      && (visibleItems.length > 0 || (this.autoStats && (this.autoStats.autoAccepted > 0 || this.autoStats.autoReworked > 0 || this.autoStats.autoAnswered > 0 || this.autoStats.acceptingInFlight > 0))));
    this.acceptancesEl.hidden = !visible;
    if (!visible) {
      if (this.acceptancesHtml) {
        this.acceptancesEl.replaceChildren();
        this.acceptancesHtml = '';
      }
      return;
    }
    const s = this.autoStats;
    const statsLine = s
      ? `<p class="steward-line" data-steward-auto-stats>自动动作计数（当前授权范围，不计入人工介入）：自动答复 ${s.autoAnswered} · 自动返工 ${s.autoReworked} · 管家已验收 ${s.autoAccepted}${s.acceptingInFlight ? ` · 验收退出中 ${s.acceptingInFlight}` : ''}</p>`
      : '';
    const outcomeLabels: Record<string, string> = {
      completed: '管家已验收',
      accepted: '验收退出中',
      human_accepted: '人工已验收',
      failed: '验收未落定',
      cancelled: '已取消',
    };
    const itemsHtml = this.acceptances.filter(a => a.outcome !== 'pending' && a.outcome !== 'cancelled').map(a => {
      const p = a.preservedSummary;
      const title = p ? `${p.projectName} · ${p.title}` : `${a.projectId} · ${a.workItemId}`;
      const ver = a.artifactVersion ? a.artifactVersion.slice(0, 8) : '不可得';
      const detail = p
        ? `<details><summary>已保全验收依据 · 版本 ${esc(ver)} · ${p.evidenceIds.length} 份回执</summary>
            <p class="steward-line">第 ${p.attempt} 次尝试第 ${p.roundNumber} 轮 · ${esc(clock(a.completedAt ?? a.updatedAt))}${p.files.length ? ` · ${p.files.length} 个变更文件` : ''}${p.truncated ? '（已截断）' : ''}</p>
            ${p.requirements.length ? `<ul>${p.requirements.map(r => `<li>${esc(r.label)}：${esc(r.detail)}</li>`).join('')}</ul>` : ''}
            ${p.conclusion ? `<p class="steward-line">${esc(p.conclusion)}</p>` : ''}
          </details>`
        : (a.error ? `<p class="steward-line">${esc(a.error)}</p>` : '');
      return `<article class="steward-acceptance-item" data-patch-key="${esc(a.id)}" data-acceptance-outcome="${esc(a.outcome)}" data-acceptance-actor="${esc(a.actor)}">
        <div class="steward-ev-row">
          <button type="button" data-steward-source="${esc(a.workItemId)}">${esc(title)}</button>
          <span>${esc(outcomeLabels[a.outcome] ?? a.outcome)}</span>
        </div>
        ${detail}
      </article>`;
    }).join('');
    const html = `<h3>验收记录与自动动作</h3>${statsLine}${itemsHtml}`;
    if (html !== this.acceptancesHtml) {
      patchHtml(this.acceptancesEl, html);
      this.acceptancesHtml = html;
    }
  }

  private invalidate(reason: string): void {
    this.rememberPosition();
    this.evidenceDrawer.close(false);
    this.decisionsDock?.invalidate();
    this.attentionAbort?.abort();
    this.attention = undefined;
    this.detailReady = false;
    this.reading?.abort();
    this.overview = undefined;
    this.stale = reason;
    this.draw();
  }

  private async read(): Promise<void> {
    if (!this.state?.online || this.saving) return;
    this.reading?.abort();
    const abort = this.reading = new AbortController();
    const badgeOnly = !this.state.active;
    this.stale = '';
    if (!this.overview || (!badgeOnly && !this.overview.items.length)) this.draw();
    try {
      const data = await this.ctx.client.stewardOverview(badgeOnly, abort.signal);
      if (abort.signal.aborted || data.settings.version < this.minVersion) return;
      this.detailReady = !badgeOnly;
      this.settings = data.settings;
      this.checkedAt = data.checkedAt;
      this.overview = data;
      this.draw();
      if (this.ctx.attention) void this.refreshAttention();
      if (this.state.active && !badgeOnly) {
        this.decisionsDock?.sync({
          online: !!this.state.online && !this.stale,
          active: true,
          enabled: !!data.settings.enabled && data.settings.projectIds.length > 0,
          projects: this.state.projects,
          refresh: true,
        });
      }
      if (this.state.active && !badgeOnly && this.resumeScroll !== undefined && !data.checking) {
        this.list.parentElement!.scrollTop = this.resumeScroll;
        this.resumeScroll = undefined;
      }
    } catch (error) {
      if (abort.signal.aborted) return;
      const status = (error as { status?: number }).status;
      if (error instanceof AuthError || status === 403) {
        this.settings = undefined;
        this.cancel(false);
        this.invalidate('需要重新连接');
      } else this.invalidate(status === 409 ? '读取范围已变更' : '暂时无法核对');
    }
  }

  private draw(): void {
    const { displayName = '管家', iconId = 'bow' } = this.settings ?? {};
    const data = this.overview;
    this.desk.sync(data?.settings, !!this.state?.active, this.state?.projects ?? []);
    const nextAccKey = this.ctx.accept && this.state?.active && this.state.online && !this.stale && data?.settings.enabled && data.settings.manageProjectIds?.length
      ? `${data.settings.version}:${data.settings.manageProjectIds.join(',')}:${data.settings.acceptProjectIds?.join(',') ?? ''}`
      : '';
    if (nextAccKey !== this.acceptancesKey) {
      this.acceptancesKey = nextAccKey;
      void this.refreshAcceptances();
    }
    this.decisionsDock?.sync({
      online: !!this.state?.online && !this.stale,
      active: !!this.state?.active,
      enabled: Boolean(data?.settings.enabled && data.settings.projectIds.length > 0),
      projects: this.state?.projects ?? [],
    });
    this.memorySection?.sync({
      online: !!this.state?.online && !this.stale,
      active: !!this.state?.active,
      settings: data?.settings,
      projects: this.state?.projects ?? [],
    });
    this.resultsSection?.sync({
      online: !!this.state?.online && !this.stale,
      active: !!this.state?.active,
      settings: data?.settings,
    });
    this.governanceSection?.sync({
      online: !!this.state?.online && !this.stale,
      active: !!this.state?.active,
      settings: data?.settings,
      projects: this.state?.projects ?? [],
    });
    this.updateEntryBadge();
    this.renderHealthBanner();
    this.profile.disabled = this.scope.disabled = !data || this.saving;
    for (const el of [this.entry, this.profile]) {
      const name = el.querySelector<HTMLElement>('[data-steward-name]')!;
      if (name.textContent !== displayName) name.textContent = displayName;
      name.title = displayName;
    }
    this.view.setAttribute('aria-label', displayName);
    this.back.lastElementChild!.textContent = '回到' + displayName;
    setMark(this.entry.querySelector('[data-entry-mark]')!, iconId);
    setMark(this.profile.querySelector('[data-heading-mark]')!, iconId);
    if (this.editing) this.validate();
    const expanded = this.list.querySelector('details')?.open ?? this.expanded;
    const html = this.state?.active
      ? listHtml(this.detailReady ? data : undefined, this.stale, this.checkedAt, expanded, this.state.projects)
      : '';
    if (this.listSource !== html) {
      patchHtml(this.list, html);
      this.listSource = html;
    }
  }

  private updateEntryBadge(): void {
    const data = this.overview;
    const att = this.attention;
    const healthBadge = this.stale || (att?.healthStatus === 'quota_exhausted' ? '额度受限'
      : att?.healthStatus === 'model_failed' ? '模型异常'
      : att?.healthStatus === 'sleep_recovered' ? '休眠已恢复' : '');
    const hasApproval = Boolean(data?.approval || (att && att.approvalCount > 0));
    const badge = healthBadge || (hasApproval ? '待批准' : data?.pending ? data.pending + ' 项待看'
      : !data || data.checking ? '正在核对' : data.unavailable ? data.unavailable + ' 项未核对' : '');
    const el = this.entry.querySelector('[data-steward-status]');
    if (el && el.textContent !== badge) el.textContent = badge;
  }

  private async refreshAttention(): Promise<void> {
    if (!this.ctx.attention || !this.state?.online) return;
    this.attentionAbort?.abort();
    const abort = this.attentionAbort = new AbortController();
    const expectedHost = this.ctx.hostId?.();
    try {
      const snap = await this.ctx.client.stewardAttention(abort.signal);
      if (abort.signal.aborted || this.lifetime.signal.aborted) return;
      if (expectedHost && snap.hostId !== expectedHost) return;
      this.attention = snap;
      if (snap.lastCheckedAt) this.checkedAt = snap.lastCheckedAt;
      this.updateEntryBadge();
      this.renderHealthBanner();
    } catch {
      if (!abort.signal.aborted && !this.lifetime.signal.aborted) {
        // P1-6：拉取失败时清空旧注意力策略，避免过期托管列表或专注状态继续压制通知
        this.attention = undefined;
        this.updateEntryBadge();
        this.renderHealthBanner();
      }
    }
  }

  private async reconcileAttention(): Promise<void> {
    if (!this.ctx.attention || !this.state?.online || this.attentionBusy) return;
    this.attentionBusy = true;
    const expectedHost = this.ctx.hostId?.();
    this.renderHealthBanner();
    try {
      const snap = await this.ctx.client.reconcileStewardAttention({ reason: 'manual', force: true }, this.lifetime.signal);
      if (this.lifetime.signal.aborted) return;
      if (expectedHost && snap.hostId !== expectedHost) return;
      this.attention = snap;
      this.checkedAt = snap.lastCheckedAt;
      this.updateEntryBadge();
      void this.read();
    } catch (e) {
      if (!this.lifetime.signal.aborted) this.ctx.error(e instanceof Error ? e.message : '重新核对失败');
    } finally {
      this.attentionBusy = false;
      if (!this.lifetime.signal.aborted) this.renderHealthBanner();
    }
  }

  private async toggleFocus(): Promise<void> {
    if (!this.ctx.attention || !this.state?.online || !this.attention || this.attentionBusy) return;
    this.attentionBusy = true;
    this.renderHealthBanner();
    try {
      const nextUntil = this.attention.focus.active ? null : new Date(Date.now() + 30 * 60_000).toISOString();
      const snap = await this.ctx.client.patchStewardAttentionFocus({
        hostId: this.attention.hostId,
        version: this.attention.version,
        focusUntil: nextUntil,
        focusReason: nextUntil ? '专注静默（30 分钟）' : '',
      }, this.lifetime.signal);
      if (this.lifetime.signal.aborted) return;
      this.attention = snap;
    } catch (e) {
      if (!this.lifetime.signal.aborted) this.ctx.error(e instanceof Error ? e.message : '更新专注状态失败');
    } finally {
      this.attentionBusy = false;
      if (!this.lifetime.signal.aborted) this.renderHealthBanner();
    }
  }

  private renderHealthBanner(): void {
    const active = Boolean(this.state?.active);
    const offline = this.state?.online === false || this.stale === '已离线';
    const att = this.attention;
    const status = offline ? 'core_unreachable' : (att?.healthStatus ?? 'ok');
    const degraded = status !== 'ok';
    // 离线/整页 stale 时已由 listHtml 的 .steward-blank 呈现完整断线与接手说明，避免出现两份重复提示
    const showFocusBar = Boolean(this.ctx.attention && this.settings?.enabled && att && !offline && !this.stale);
    const visible = active && !this.stale && (degraded || showFocusBar);
    this.healthEl.hidden = !visible;
    if (!visible) {
      if (this.healthHtml) {
        this.healthEl.replaceChildren();
        this.healthHtml = '';
      }
      return;
    }
    const labels: Record<string, string> = {
      core_unreachable: '核心不可达（已降级，原会话可随时接手）',
      model_failed: '模型外发不可用（已降级为本机整理）',
      quota_exhausted: '模型额度受限（可改用本机整理或直接接手）',
      sleep_recovered: '系统休眠后已恢复核对',
      stale: '管家状态待重新核对',
      ok: att?.focus.active ? '专注静默中' : '安静护航中',
    };
    const checked = att?.lastCheckedAt ?? this.checkedAt;
    const checkedText = checked ? `最后核对：${clock(checked)}` : '尚未完成核对';
    const detailText = offline
      ? '核心连接已断开，重连后将自动追平事件游标；期间不会静默丢失待决项。'
      : (att?.healthDetail || (att?.focus.active && att.focus.until
        ? `专注静默至 ${clock(att.focus.until)}：非紧急进展暂缓弹窗，结束后自动重新核对。`
        : '仅在关键审批或异常时提醒一次，日常进展静默归拢。'));
    const takeoverBtn = att?.takeoverPath?.workItemId && !offline
      ? `<button type="button" data-steward-source="${esc(att.takeoverPath.workItemId)}">${esc(att.takeoverPath.label)}</button>`
      : `<button type="button" data-steward-close>返回原会话接手</button>`;
    const reconcileBtn = !offline && this.ctx.attention
      ? `<button type="button" data-attention-reconcile${this.attentionBusy ? ' disabled' : ''}>重新核对</button>`
      : '';
    const focusBtn = showFocusBar
      ? `<button type="button" data-attention-focus-toggle${this.attentionBusy ? ' disabled' : ''}>${att!.focus.active ? '结束专注静默' : '开启 30 分钟专注'}</button>`
      : '';
    this.healthEl.dataset.healthStatus = status;
    this.healthEl.dataset.healthTone = degraded ? 'warn' : 'calm';
    const html = `<div class="steward-health-row">
        <span class="steward-health-title">${esc(labels[status] ?? status)}</span>
        <span class="steward-health-meta" data-steward-last-checked>${esc(checkedText)}</span>
      </div>
      <div class="steward-health-meta">${esc(detailText)}</div>
      <div class="steward-health-actions">${degraded ? takeoverBtn : ''}${reconcileBtn}${focusBtn}</div>`;
    if (html !== this.healthHtml) {
      patchHtml(this.healthEl, html);
      this.healthHtml = html;
    }
  }

  private edit(mode: Editor): void {
    if (!this.settings || !this.overview || !this.state?.online || this.saving) return;
    this.greeting.stop();
    this.editing = { mode, version: this.settings.version };
    const advanced = this.ctx.mandates || this.ctx.messages;
    this.editor.innerHTML = editorHtml(mode, this.settings, this.state.projects, advanced, this.ctx.dispatch, this.ctx.accept);
    if (mode === 'scope' && advanced) {
      syncScope(this.editor);
      const edit = this.editing, settings = this.settings;
      const fill = (routes?: Awaited<ReturnType<CoreClient['stewardRoutes']>>) => {
        if (this.editing !== edit || this.lifetime.signal.aborted) return;
        loadRoutes(this.editor,settings,routes);
        this.validate();
      };
      if (this.ctx.dispatch) {
        const projects = this.state.projects;
        const fillDispatch = (options?: Awaited<ReturnType<CoreClient['stewardDispatchOptions']>>) => {
          if (this.editing !== edit || this.lifetime.signal.aborted) return;
          loadDispatch(this.editor,settings,projects,this.ctx.agents?.() ?? [],options);
          this.validate();
        };
        void this.ctx.client.stewardDispatchOptions(this.lifetime.signal).then(fillDispatch, () => fillDispatch());
      }
      if (this.ctx.messages) void this.ctx.client.stewardRoutes(this.lifetime.signal).then(fill, () => fill());
      else this.editor.querySelector('.steward-route')?.remove();
      if (!this.ctx.mandates) this.editor.querySelectorAll('[name=manageProjectIds]').forEach(el=>el.remove());
    }
    (mode === 'profile' ? this.profile : this.scope).setAttribute('aria-expanded', 'true');
    if (this.editor.showModal) this.editor.showModal();
    else this.editor.open = true;
    this.editor.querySelector<HTMLInputElement>('input[type="text"]')?.select();
    this.validate();
  }

  private preview(id: StewardIcon): void {
    this.greeting.stop();
    const host = this.editor.querySelector<HTMLElement>('[data-preview]')!;
    setMark(host, id);
    this.greeting.play(host, true);
  }

  private reset(): void {
    this.editor.querySelector<HTMLInputElement>('[name="displayName"]')!.value = '管家';
    const bow = this.editor.querySelector<HTMLInputElement>('[value="bow"]')!;
    if (!bow.checked) { bow.checked = true; this.preview('bow'); }
    this.validate();
  }

  private cancel(restore = true): void {
    if (!this.editing || (this.saving && restore)) return;
    const opener = this.editing.mode === 'profile' ? this.profile : this.scope;
    this.editing = undefined;
    this.greeting.stop();
    if (this.editor.close) this.editor.close();
    else this.editor.open = false;
    this.editor.replaceChildren();
    opener.setAttribute('aria-expanded', 'false');
    if (restore) opener.focus({ preventScroll: true });
  }

  private validate(): boolean {
    if (!this.editing || this.saving) return false;
    let error = '';
    const field = this.editor.querySelector<HTMLInputElement>('[name="displayName"]');
    const name = field?.value.trim() ?? '';
    if (!this.state?.online || this.stale) error = '尚未连接，无法保存';
    else if (this.editing.version < this.minVersion || this.editing.version !== this.settings?.version) error = '设置已变更，请关闭后重新核对';
    else if (field && (!/[^\s\p{C}\p{M}]/u.test(name) || /[\p{Cc}\p{Bidi_Control}]/u.test(name)
      || name.length > 512 || Array.from(new Intl.Segmenter('zh').segment(name)).length > 16)) error = '请输入 1 至 16 个可见字符';
    if (!error && this.editor.querySelector('[name=outboundProjectIds]:checked') && this.settings) {
      const form = new FormData(this.editor.querySelector('form')!);
      const reconfirm = this.editor.querySelector<HTMLInputElement>('[name=reconfirmRoute]');
      const edited = !!this.editor.querySelector('[data-account-options][data-edited]');
      const addedOutbound = form.getAll('outboundProjectIds').map(String).some(id => !this.settings!.outboundProjectIds?.includes(id));
      if (reconfirm && !reconfirm.checked && !edited && addedOutbound) {
        error = '路线已变化，请先勾选「重新确认当前路线」或修改路线后再新增外发项目';
      } else {
        const patch = accessPatch(this.editor, form, this.settings);
        const routeKind = selectedRouteKind(this.editor);
        const modelRe = routeKind === 'subscription_cli'
          ? /^(?:default|sonnet|opus|haiku|claude-[a-z0-9.-]{1,100})$/
          : /^claude-[a-z0-9.-]{1,100}$/;
        if (patch.route && (!patch.route.accountId || !modelRe.test(patch.route.model)
          || !Number.isInteger(patch.route.dailyLimit) || patch.route.dailyLimit<1 || patch.route.dailyLimit>100))
          error = routeKind === 'subscription_cli'
            ? '请选择账号、填写有效模型（如 default、sonnet 或 claude-…）和每日上限（1 到 100 次）'
            : '请选择账号、填写 Claude 模型和每日上限（1 到 100 次）';
      }
    }
    const disabled = !!error;
    const policies = [...this.editor.querySelectorAll<HTMLElement>('[data-policy]:not([hidden])')];
    if (!error && policies.some(p => !p.hasAttribute('data-loaded'))) error = '请先核对派发选项';
    if (!error && policies.some(p => !p.querySelector('[name=engine]:checked'))) error = '请为每个派发项目选择至少一个引擎';
    this.editor.querySelector('.steward-error')!.textContent = error;
    const empty = !field && !this.settings?.enabled && !this.editor.querySelector('[name=projectIds]:checked');
    this.editor.querySelector<HTMLButtonElement>('[type="submit"]')!.disabled = !!error || empty;
    const disable = this.editor.querySelector<HTMLButtonElement>('[data-disable]');
    if (disable) disable.disabled = disabled;
    return !error && !empty;
  }

  private async save(disable = false): Promise<void> {
    if (!this.editing || this.saving) return;
    if (!this.validate() && (!disable || this.editor.querySelector<HTMLButtonElement>('[data-disable]')?.disabled !== false)) return;
    const { mode, version } = this.editing;
    const form = new FormData(this.editor.querySelector('form')!);
    const patch: StewardPatch = mode === 'profile'
      ? { version, displayName: String(form.get('displayName')).trim(), iconId: form.get('iconId') as StewardIcon }
      : disable ? { version, enabled: false }
      : { version, enabled: form.has('projectIds'), projectIds: form.getAll('projectIds').map(String) };
    if (mode==='scope' && !disable && this.settings && this.editor.querySelector('.steward-grid')) {
      const access = accessPatch(this.editor,form,this.settings);
      if (!this.ctx.mandates) delete access.manageProjectIds;
      if (!this.ctx.accept) delete access.acceptProjectIds;
      if (!this.ctx.messages) delete access.outboundProjectIds;
      if (!this.ctx.dispatch) {
        delete access.dispatchProjectIds;
        delete access.dispatchPolicies;
      }
      Object.assign(patch,access);
    }
    this.saving = true;
    this.editor.querySelector('fieldset')!.disabled = true;
    this.reading?.abort();
    const { signal } = this.lifetime;
    let error = '';
    try {
      const result = await this.ctx.client.updateStewardSettings(patch, signal);
      if (signal.aborted) return;
      if (result.version >= this.minVersion) this.settings = result;
      this.cancel(false);
      this.invalidate(this.state?.online ? '' : '已离线');
    } catch (e) {
      if (signal.aborted) return;
      error = e instanceof Error ? e.message : '保存失败，请重试';
    } finally {
      this.saving = false;
      if (!signal.aborted) {
        await this.read();
        if (this.editing) {
          this.editor.querySelector('fieldset')!.disabled = false;
          if (this.validate()) this.editor.querySelector('.steward-error')!.textContent = error;
        } else if (this.state?.active) (mode === 'profile' ? this.profile : this.scope).focus({ preventScroll: true });
      }
    }
  }
}
