import type {
  StewardResultFeedbackResponse,
  StewardResultPreviewRefContent,
  StewardResultRecord,
  StewardSettings,
} from '../../../../src/task-center/steward/contract.js';
import type { CoreClient } from '../../api.js';
import { inTauri } from '../../credentials.js';
import { PreviewBridge } from '../../preview-bridge.js';
import { scopedPreview } from '../../preview-ports.js';
import { isImeKeyEvent, markComposerCompositionEnd } from '../composer-editor.js';
import { clock, esc, patchHtml } from '../dom.js';

export interface MainComposerSnapshot {
  text: string;
  selectionStart: number;
  selectionEnd: number;
  target: string;
  askModel: boolean;
  directDispatch: boolean;
}

interface ResultsSectionContext {
  host: HTMLElement;
  pane: HTMLElement;
  shell: HTMLElement;
  client: CoreClient;
  signal: AbortSignal;
  enabled: boolean;
  onPaneOpenChange: (open: boolean) => void;
  onJumpRound: (workItemId: string, roundNumber?: number) => void;
  onAcknowledged: () => void;
  snapshotMainDraft: () => MainComposerSnapshot | undefined;
  restoreMainDraft: (snap: MainComposerSnapshot) => void;
  isEvidenceOpen: () => boolean;
  closeEvidenceForResult: () => void;
}

interface FeedbackDraftState {
  mandateId: string;
  resultId: string;
  resultSeq: number;
  artifactVersion: string;
  mandateEpoch: number;
  mandateRevision: number;
  anchorId?: string;
  anchorLabel: string;
  text: string;
  savedMainDraft?: MainComposerSnapshot;
  staleNotice?: string;
}

const cssEsc = (s: string) => (globalThis.CSS?.escape ? globalThis.CSS.escape(s) : s.replace(/["\\]/g, '\\$&'));

/** 独立轻量预览适配器：绝不耦合普通会话的 PreviewHost 与附件区，切机/停用/销毁时严格 release。 */
class StewardPreviewAdapter {
  private bridge?: PreviewBridge;

  openStaticHtml(hostId: string, workItemId: string, stageId: string, attempt: number, coreUrl: string, html: string, title: string): boolean {
    if (!inTauri()) return false;
    this.release();
    const policy = scopedPreview(() => true);
    const bridge: PreviewBridge = new PreviewBridge(
      { hostId, connectionGeneration: 1, workItemId, stageId, attempt, coreUrl },
      policy,
      (): boolean => this.bridge === bridge,
    );
    this.bridge = bridge;
    if (!bridge.available) {
      this.bridge = undefined;
      return false;
    }
    void bridge.openStaticHtml(html, title, 'responsive', false);
    return true;
  }

  openLocalUrl(hostId: string, workItemId: string, stageId: string, attempt: number, coreUrl: string, url: string): boolean {
    if (!inTauri()) return false;
    this.release();
    const policy = scopedPreview(() => true);
    const bridge: PreviewBridge = new PreviewBridge(
      { hostId, connectionGeneration: 1, workItemId, stageId, attempt, coreUrl },
      policy,
      (): boolean => this.bridge === bridge,
    );
    this.bridge = bridge;
    if (!bridge.available) {
      this.bridge = undefined;
      return false;
    }
    void bridge.open(url, 'responsive', false);
    return true;
  }

  release(): void {
    this.bridge?.release();
    this.bridge = undefined;
  }
}

export class StewardResultsSection {
  private readonly previewAdapter = new StewardPreviewAdapter();
  private settings?: StewardSettings;
  private active = false;
  private online = false;
  private hostId = '';
  private items: StewardResultRecord[] = [];
  /** 每个 mandateId 当前查看的 resultId（用于同位置切「上一版 / 当前版」） */
  private selectedResultByMandate = new Map<string, string>();
  /** 每个 mandateId 的滚动锚点记忆（切查其他项目证据或回到管家后恢复） */
  private anchorByMandate = new Map<string, { anchorId: string; offsetPx: number }>();
  /** 当前打开的反馈编辑草稿（独立于主输入框，不因无关 settings.version 或新版到达而覆写） */
  private activeDraft?: FeedbackDraftState;
  /** 右侧工作台详情抽屉状态（与乙的验收依据抽屉形成上下文栈：关掉乙的依据后自动恢复丙的成果工作台） */
  private detailMandateId?: string;
  private detailSuspended = false;
  private loadedPreview?: StewardResultPreviewRefContent;
  private previewLoadingId?: string;
  private previewNotice = '';
  private busy = false;
  private error = '';
  private notice = '';
  private opEpoch = 0;
  private lastScopeKey = '';
  private fetchAbort?: AbortController;
  private opAbort?: AbortController;
  private renderedMainHtml = '';
  private renderedPaneHtml = '';
  private composing = false;

  constructor(private readonly ctx: ResultsSectionContext) {
    ctx.host.addEventListener('click', e => {
      const btn = (e.target as Element).closest<HTMLButtonElement>('button');
      if (!btn) return;
      if (btn.dataset.resultTogglePrev) {
        this.toggleVersion(btn.dataset.resultTogglePrev, 'prev');
      } else if (btn.dataset.resultToggleCurrent) {
        this.toggleVersion(btn.dataset.resultToggleCurrent, 'current');
      } else if (btn.dataset.resultFeedbackOpen) {
        this.openFeedbackComposer(btn.dataset.resultFeedbackOpen, btn.dataset.anchorId || undefined, btn.dataset.anchorLabel || undefined);
      } else if (btn.hasAttribute('data-result-feedback-cancel')) {
        this.cancelFeedbackComposer();
      } else if (btn.dataset.resultKeep && !this.busy) {
        void this.submitKeep(btn.dataset.resultKeep);
      } else if (btn.dataset.resultDetailOpen) {
        this.openDetailPane(btn.dataset.resultDetailOpen);
      } else if (btn.dataset.resultJumpWork) {
        const round = Number(btn.dataset.round || 0);
        ctx.onJumpRound(btn.dataset.resultJumpWork, round > 0 ? round : undefined);
      }
    }, { signal: ctx.signal });

    ctx.host.addEventListener('input', e => {
      const ta = (e.target as Element).closest<HTMLTextAreaElement>('[data-result-feedback-input]');
      if (ta && this.activeDraft) {
        this.activeDraft.text = ta.value;
      }
    }, { signal: ctx.signal });

    ctx.host.addEventListener('compositionstart', e => {
      if ((e.target as Element).closest?.('[data-result-feedback-input]')) this.composing = true;
    }, { signal: ctx.signal });

    ctx.host.addEventListener('compositionend', e => {
      const ta = (e.target as Element).closest<HTMLTextAreaElement>('[data-result-feedback-input]');
      if (ta) {
        this.composing = false;
        markComposerCompositionEnd(ta);
        if (this.activeDraft) this.activeDraft.text = ta.value;
      }
    }, { signal: ctx.signal });

    ctx.host.addEventListener('blur', e => {
      if ((e.target as Element).closest?.('[data-result-feedback-input]')) this.composing = false;
    }, { signal: ctx.signal, capture: true });

    ctx.host.addEventListener('keydown', e => {
      const ta = (e.target as Element).closest<HTMLTextAreaElement>('[data-result-feedback-input]');
      if (!ta || isImeKeyEvent(e)) return;
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        this.cancelFeedbackComposer();
      } else if (e.key === 'Enter' && !e.shiftKey && !e.altKey) {
        e.preventDefault();
        e.stopPropagation();
        if (!this.busy) void this.submitRevise();
      }
    }, { signal: ctx.signal });

    ctx.host.addEventListener('submit', e => {
      const form = (e.target as Element).closest<HTMLFormElement>('[data-result-feedback-form]');
      if (!form) return;
      e.preventDefault();
      e.stopPropagation();
      if (!this.busy) void this.submitRevise();
    }, { signal: ctx.signal });

    ctx.pane.addEventListener('click', e => {
      if (!this.isDetailOpen()) return;
      const btn = (e.target as Element).closest<HTMLButtonElement>('button');
      if (!btn) return;
      if (btn.hasAttribute('data-result-pane-close')) {
        e.stopPropagation();
        this.closeDetailPane(true);
      } else if (btn.dataset.resultOpenPreviewRef && btn.dataset.resultId) {
        e.stopPropagation();
        void this.loadPreviewRef(btn.dataset.resultId, btn.dataset.resultOpenPreviewRef);
      } else if (btn.dataset.resultJumpWork) {
        e.stopPropagation();
        const round = Number(btn.dataset.round || 0);
        ctx.onJumpRound(btn.dataset.resultJumpWork, round > 0 ? round : undefined);
      }
    }, { signal: ctx.signal });
  }

  dispose(): void {
    this.opEpoch += 1;
    this.fetchAbort?.abort();
    this.opAbort?.abort();
    this.previewAdapter.release();
    this.detailMandateId = undefined;
    this.detailSuspended = false;
  }

  isFeedbackEditing(): boolean {
    return Boolean(this.activeDraft);
  }

  isDetailOpen(): boolean {
    return Boolean(this.detailMandateId && !this.detailSuspended && !this.ctx.isEvidenceOpen());
  }

  hasSuspendedDetail(): boolean {
    return Boolean(this.detailMandateId && this.detailSuspended);
  }

  /** 切去查乙的验收依据时挂起丙的右侧详情（绝不丢失丙的成果上下文与反馈草稿）。 */
  suspendDetailForEvidence(): void {
    if (this.detailMandateId) {
      this.detailSuspended = true;
      this.renderedPaneHtml = '';
    }
  }

  /** 关闭乙的验收依据抽屉后，自动恢复之前挂起的丙成果工作台详情。 */
  resumeSuspendedDetail(): boolean {
    if (!this.detailMandateId || !this.detailSuspended) return false;
    this.detailSuspended = false;
    this.renderPane();
    return true;
  }

  /** 供 Esc 链优先取消反馈编辑并恢复主草稿，或关闭成果详情抽屉。 */
  handleEscape(): boolean {
    if (this.activeDraft) {
      this.cancelFeedbackComposer();
      return true;
    }
    if (this.isDetailOpen()) {
      this.closeDetailPane(true);
      return true;
    }
    return false;
  }

  /** 尝试通过前端锁定的唯一样例版本直投反馈（仅无歧义、未开模型建议/直接派发、未选中他项且版本未变时成功）。 */
  async tryDirectSampleFeedback(params: {
    text: string;
    targetProjectId?: string;
    askModel: boolean;
    directDispatch: boolean;
  }): Promise<{ handled: boolean; acknowledged?: boolean; notice?: string }> {
    if (!this.ctx.enabled || !this.online || !this.active || !this.hostId || !this.settings?.enabled || !this.settings.manageProjectIds?.length) {
      return { handled: false };
    }
    if (params.askModel || params.directDispatch) return { handled: false };
    const sample = this.uniqueActiveSample();
    if (!sample) return { handled: false };
    if (params.targetProjectId && params.targetProjectId !== sample.result.projectId) return { handled: false };
    const res = await this.ctx.client.directStewardResultFeedback({
      requestId: crypto.randomUUID(),
      hostId: this.hostId,
      expectedResultId: sample.result.id,
      expectedArtifactVersion: sample.result.artifactVersion,
      expectedMandateEpoch: sample.result.mandateEpoch,
      expectedMandateRevision: sample.result.mandateRevision,
      ...(sample.anchorId ? { anchorId: sample.anchorId, anchorLabel: sample.anchorLabel } : {}),
      text: params.text,
      ...(params.targetProjectId ? { targetProjectId: params.targetProjectId } : {}),
      askModel: params.askModel,
      directDispatch: params.directDispatch,
    }, this.ctx.signal);
    if (!res.routed) return { handled: false };
    this.notice = `已将直接反馈发往 ${sample.result.projectName}（第 ${sample.result.resultSeq} 版）。`;
    await this.refresh();
    return { handled: true, acknowledged: Boolean(res.feedback?.acknowledged), notice: this.notice };
  }

  /** 返回当前唯一活跃样例（供主输入框受控直投绑定精确版本；不唯一时返回 undefined）。 */
  uniqueActiveSample(): { result: StewardResultRecord; anchorId?: string; anchorLabel?: string } | undefined {
    const latestSamples = this.items.filter(r => r.isLatest && r.kind === 'sample');
    if (latestSamples.length !== 1) return undefined;
    const only = latestSamples[0]!;
    const anchor = this.anchorByMandate.get(only.mandateId);
    const anchorItem = anchor ? only.items.find(i => i.anchorId === anchor.anchorId) : undefined;
    return {
      result: only,
      ...(anchorItem ? { anchorId: anchorItem.anchorId, anchorLabel: anchorItem.title } : {}),
    };
  }

  sync(params: { online: boolean; active: boolean; settings?: StewardSettings }): void {
    this.online = params.online;
    this.active = params.active;
    // 在线且处于管家页期间，settings 因改名等轻量更新短暂为 undefined 重拉时，保持现有列表、抽屉与草稿不闪断
    if (params.online && params.active && !params.settings && this.settings?.enabled && this.settings.manageProjectIds?.length) {
      return;
    }
    this.settings = params.settings;
    const ready = Boolean(this.ctx.enabled && params.online && params.active && params.settings?.enabled && params.settings.manageProjectIds?.length);
    if (!ready) {
      this.opEpoch += 1;
      this.fetchAbort?.abort();
      this.opAbort?.abort();
      this.previewAdapter.release();
      this.busy = false;
      this.lastScopeKey = '';
      const revoked = Boolean(params.settings && (!params.settings.enabled || !params.settings.manageProjectIds?.length));
      if (revoked) {
        this.items = [];
        this.selectedResultByMandate.clear();
        this.anchorByMandate.clear();
        this.activeDraft = undefined;
        this.loadedPreview = undefined;
        this.previewLoadingId = undefined;
        this.previewNotice = '';
        this.closeDetailPane(false);
      } else if (this.isDetailOpen()) {
        this.ctx.pane.hidden = true;
        this.ctx.shell.classList.remove('is-evidence-open');
        this.ctx.onPaneOpenChange(false);
      }
      this.renderMain();
      return;
    }
    // 注意 H2：只把影响授权的字段纳入 scopeKey，绝不因改管家显示名（settings.version+1）重置反馈草稿与抽屉！
    const scopeKey = `${params.settings!.enabled ? 1 : 0}:${params.settings!.projectIds.join(',')}:${params.settings!.manageProjectIds?.join(',') ?? ''}`;
    if (scopeKey !== this.lastScopeKey) {
      this.lastScopeKey = scopeKey;
      void this.refresh();
    } else {
      this.renderMain();
      if (this.isDetailOpen()) this.renderPane();
    }
  }

  async refresh(): Promise<void> {
    if (!this.ctx.enabled || !this.online || !this.active || !this.settings?.enabled || !this.settings.manageProjectIds?.length) {
      this.items = [];
      this.renderMain();
      return;
    }
    this.fetchAbort?.abort();
    const abort = this.fetchAbort = new AbortController();
    const epoch = this.opEpoch;
    try {
      const res = await this.ctx.client.stewardResults(abort.signal);
      if (abort.signal.aborted || this.ctx.signal.aborted || epoch !== this.opEpoch) return;
      // 切主机时清理旧主机的草稿与预览
      if (this.hostId && res.hostId && this.hostId !== res.hostId) {
        this.activeDraft = undefined;
        this.detailMandateId = undefined;
        this.detailSuspended = false;
        this.previewAdapter.release();
      }
      this.hostId = res.hostId;
      this.items = res.items;
      this.reconcileDraftAgainstLatest();
      this.error = '';
      this.renderMain();
      if (this.isDetailOpen()) this.renderPane();
    } catch (err) {
      if (abort.signal.aborted || this.ctx.signal.aborted || epoch !== this.opEpoch) return;
      this.error = (err as Error).message || '读取成果版本失败';
      this.renderMain();
    }
  }

  /** 若编辑中途到达更新版本，绝不改投、绝不清空或覆盖草稿，明确标出新版差异提示。 */
  private reconcileDraftAgainstLatest(): void {
    if (!this.activeDraft) return;
    const latest = this.latestForMandate(this.activeDraft.mandateId);
    if (!latest) {
      this.activeDraft.staleNotice = '当前成果已不可用或授权已撤回，原草稿已保留但不可提交。';
    } else if (latest.id !== this.activeDraft.resultId || latest.artifactVersion !== this.activeDraft.artifactVersion) {
      this.activeDraft.staleNotice = `写意见期间收到更新的第 ${latest.resultSeq} 版，当前草稿仍绑定第 ${this.activeDraft.resultSeq} 版，不会静默改投到新版；请切到最新版确认后再发送。`;
    } else {
      this.activeDraft.staleNotice = undefined;
    }
  }

  private versionsForMandate(mandateId: string): StewardResultRecord[] {
    return this.items.filter(r => r.mandateId === mandateId).sort((a, b) => b.resultSeq - a.resultSeq);
  }

  private latestForMandate(mandateId: string): StewardResultRecord | undefined {
    return this.versionsForMandate(mandateId)[0];
  }

  private activeResultForMandate(mandateId: string): StewardResultRecord | undefined {
    const versions = this.versionsForMandate(mandateId);
    if (!versions.length) return undefined;
    const picked = this.selectedResultByMandate.get(mandateId);
    return versions.find(v => v.id === picked) ?? versions[0];
  }

  private captureScrollAnchor(mandateId: string): { anchorId: string; offsetPx: number; fallbacks: string[] } | undefined {
    const scroller = this.ctx.host.querySelector<HTMLElement>(`[data-result-scroller="${cssEsc(mandateId)}"]`);
    if (!scroller) return undefined;
    const sRect = scroller.getBoundingClientRect();
    const rows = [...scroller.querySelectorAll<HTMLElement>('[data-result-anchor]')];
    if (!rows.length) return undefined;
    let idx = rows.findIndex(r => r.getBoundingClientRect().bottom > sRect.top + 1);
    if (idx < 0) idx = rows.length - 1;
    const target = rows[idx]!;
    const anchorId = target.dataset.resultAnchor!;
    const offsetPx = target.getBoundingClientRect().top - sRect.top;
    const fallbacks: string[] = [];
    for (let d = 1; d < rows.length; d++) {
      if (idx + d < rows.length) fallbacks.push(rows[idx + d]!.dataset.resultAnchor!);
      if (idx - d >= 0) fallbacks.push(rows[idx - d]!.dataset.resultAnchor!);
    }
    this.anchorByMandate.set(mandateId, { anchorId, offsetPx });
    return { anchorId, offsetPx, fallbacks };
  }

  private restoreScrollAnchor(mandateId: string, anchor: { anchorId: string; offsetPx: number; fallbacks?: string[] } | undefined): void {
    if (!anchor) return;
    const scroller = this.ctx.host.querySelector<HTMLElement>(`[data-result-scroller="${cssEsc(mandateId)}"]`);
    if (!scroller) return;
    const candidates = [anchor.anchorId, ...(anchor.fallbacks ?? [])];
    for (const id of candidates) {
      const el = scroller.querySelector<HTMLElement>(`[data-result-anchor="${cssEsc(id)}"]`);
      if (!el) continue;
      const sRect = scroller.getBoundingClientRect();
      const eRect = el.getBoundingClientRect();
      const delta = (eRect.top - sRect.top) - anchor.offsetPx;
      scroller.scrollTop += delta;
      this.anchorByMandate.set(mandateId, { anchorId: id, offsetPx: anchor.offsetPx });
      return;
    }
  }

  /** 正文同位置切换「上一版 / 当前版」并在同帧内补偿滚动偏移，确保第 10 条仍停在第 10 条（≤ 2 CSS px）。 */
  private toggleVersion(mandateId: string, target: 'prev' | 'current'): void {
    const versions = this.versionsForMandate(mandateId);
    if (!versions.length) return;
    const current = this.activeResultForMandate(mandateId) ?? versions[0]!;
    let next: StewardResultRecord | undefined;
    if (target === 'current') {
      next = versions[0];
    } else {
      const idx = versions.findIndex(v => v.id === current.id);
      next = versions[idx + 1] ?? versions.find(v => v.id === current.baseResultId);
    }
    if (!next || next.id === current.id) return;
    // 中断上一版在途的 preview-ref 请求，防止迟到回执覆盖当前选中版本
    this.opEpoch += 1;
    this.opAbort?.abort();
    const anchor = this.captureScrollAnchor(mandateId);
    this.selectedResultByMandate.set(mandateId, next.id);
    this.loadedPreview = undefined;
    this.previewLoadingId = undefined;
    this.previewNotice = '';
    this.renderMain();
    this.restoreScrollAnchor(mandateId, anchor);
    if (this.isDetailOpen() && this.detailMandateId === mandateId) this.renderPane();
  }

  private openFeedbackComposer(resultId: string, anchorId?: string, anchorLabel?: string): void {
    const rec = this.items.find(r => r.id === resultId);
    if (!rec) return;
    const savedMain = this.activeDraft?.savedMainDraft ?? this.ctx.snapshotMainDraft();
    const keepText = this.activeDraft?.resultId === rec.id ? this.activeDraft.text : '';
    const resolvedLabel = anchorLabel || (anchorId ? rec.items.find(i => i.anchorId === anchorId)?.title : '') || '当前版本整体';
    this.activeDraft = {
      mandateId: rec.mandateId,
      resultId: rec.id,
      resultSeq: rec.resultSeq,
      artifactVersion: rec.artifactVersion,
      mandateEpoch: rec.mandateEpoch,
      mandateRevision: rec.mandateRevision,
      ...(anchorId ? { anchorId } : {}),
      anchorLabel: resolvedLabel,
      text: keepText,
      savedMainDraft: savedMain,
    };
    this.reconcileDraftAgainstLatest();
    this.error = '';
    this.notice = '';
    this.renderMain();
    const ta = this.ctx.host.querySelector<HTMLTextAreaElement>('[data-result-feedback-input]');
    ta?.focus({ preventScroll: true });
  }

  private cancelFeedbackComposer(): void {
    const saved = this.activeDraft?.savedMainDraft;
    this.activeDraft = undefined;
    this.error = '';
    this.renderMain();
    if (saved) this.ctx.restoreMainDraft(saved);
  }

  private startOp(): { epoch: number; signal: AbortSignal } {
    this.opAbort?.abort();
    const ctrl = this.opAbort = new AbortController();
    const epoch = ++this.opEpoch;
    this.ctx.signal.addEventListener('abort', () => ctrl.abort(), { once: true, signal: ctrl.signal });
    return { epoch, signal: ctrl.signal };
  }

  private async submitRevise(): Promise<void> {
    const draft = this.activeDraft;
    if (!draft) return;
    this.reconcileDraftAgainstLatest();
    if (draft.staleNotice) {
      this.error = draft.staleNotice;
      this.renderMain();
      return;
    }
    const text = draft.text.trim();
    if (!text) {
      this.error = '请填写具体修改意见';
      this.renderMain();
      return;
    }
    const { epoch, signal } = this.startOp();
    this.busy = true;
    this.error = '';
    this.notice = '';
    this.renderMain();
    try {
      const res: StewardResultFeedbackResponse = await this.ctx.client.submitStewardResultFeedback(draft.resultId, {
        requestId: crypto.randomUUID(),
        hostId: this.hostId || undefined,
        epoch: draft.mandateEpoch,
        mandateRevision: draft.mandateRevision,
        expectedArtifactVersion: draft.artifactVersion,
        action: 'revise',
        ...(draft.anchorId ? { anchorId: draft.anchorId } : {}),
        anchorLabel: draft.anchorLabel,
        feedbackText: text,
      }, signal);
      if (signal.aborted || epoch !== this.opEpoch) return;
      const savedMain = draft.savedMainDraft;
      this.activeDraft = undefined;
      this.notice = `已将修改意见发往原会话（第 ${res.result.resultSeq} 版 · ${draft.anchorLabel}）。`;
      if (res.acknowledged) this.ctx.onAcknowledged();
      await this.refresh();
      if (savedMain) this.ctx.restoreMainDraft(savedMain);
    } catch (err) {
      if (!signal.aborted && epoch === this.opEpoch) {
        // 失败/409 严格保留原稿，绝不播应答动画！
        this.error = (err as Error).message || '发送修改意见失败，原草稿已保留';
      }
    } finally {
      if (epoch === this.opEpoch) {
        this.busy = false;
        this.renderMain();
      }
    }
  }

  private async submitKeep(resultId: string): Promise<void> {
    const rec = this.items.find(r => r.id === resultId);
    if (!rec || !rec.isLatest) return;
    const { epoch, signal } = this.startOp();
    this.busy = true;
    this.error = '';
    this.notice = '';
    this.renderMain();
    try {
      const res = await this.ctx.client.submitStewardResultFeedback(rec.id, {
        requestId: crypto.randomUUID(),
        hostId: this.hostId || undefined,
        epoch: rec.mandateEpoch,
        mandateRevision: rec.mandateRevision,
        expectedArtifactVersion: rec.artifactVersion,
        action: 'keep',
      }, signal);
      if (signal.aborted || epoch !== this.opEpoch) return;
      this.notice = `已保留第 ${rec.resultSeq} 版样例（不会扩展授权范围，也不会替代最终验收）。`;
      if (res.acknowledged) this.ctx.onAcknowledged();
      await this.refresh();
    } catch (err) {
      if (!signal.aborted && epoch === this.opEpoch) {
        this.error = (err as Error).message || '保留当前版失败';
      }
    } finally {
      if (epoch === this.opEpoch) {
        this.busy = false;
        this.renderMain();
      }
    }
  }

  private openDetailPane(mandateId: string): void {
    if (this.ctx.isEvidenceOpen()) this.ctx.closeEvidenceForResult();
    const wasOpen = this.isDetailOpen();
    this.detailMandateId = mandateId;
    this.detailSuspended = false;
    this.loadedPreview = undefined;
    this.previewLoadingId = undefined;
    this.previewNotice = '';
    this.ctx.pane.hidden = false;
    this.ctx.shell.classList.add('is-evidence-open');
    this.renderPane();
    if (!wasOpen) this.ctx.onPaneOpenChange(true);
  }

  closeDetailPane(restoreFocus = false): void {
    const prevMandate = this.detailMandateId;
    const wasOpen = this.isDetailOpen();
    this.detailMandateId = undefined;
    this.detailSuspended = false;
    this.loadedPreview = undefined;
    this.previewLoadingId = undefined;
    this.previewNotice = '';
    this.previewAdapter.release();
    this.renderedPaneHtml = '';
    if (wasOpen) {
      this.ctx.pane.replaceChildren();
      this.ctx.pane.hidden = true;
      this.ctx.shell.classList.remove('is-evidence-open');
      this.ctx.onPaneOpenChange(false);
    }
    if (restoreFocus && prevMandate) {
      const btn = this.ctx.host.querySelector<HTMLButtonElement>(`[data-result-detail-open="${cssEsc(prevMandate)}"]`);
      btn?.focus({ preventScroll: true });
    }
  }

  private async loadPreviewRef(resultId: string, refId: string): Promise<void> {
    const rec = this.items.find(r => r.id === resultId);
    if (!rec) return;
    const { epoch, signal } = this.startOp();
    this.previewLoadingId = refId;
    this.previewNotice = '';
    this.renderPane();
    try {
      const content = await this.ctx.client.stewardResultPreviewRef(resultId, refId, signal);
      if (signal.aborted || epoch !== this.opEpoch) return;
      this.loadedPreview = content;
      if (content.available && content.kind === 'static_html' && content.content) {
        const openedNative = this.previewAdapter.openStaticHtml(
          this.hostId, rec.workItemId, rec.stageId, rec.attempt, location.origin, content.content, content.label,
        );
        this.previewNotice = openedNative
          ? '已在独立静态沙箱预览窗打开（已禁用脚本与外链，不影响当前普通会话附件）。'
          : '静态 HTML 已通过 SHA-256 核验；为安全绝不注入驾驶舱主界面，请在桌面端原生沙箱预览窗查看。';
      } else if (content.available && content.kind === 'local_url' && content.url) {
        const openedNative = this.previewAdapter.openLocalUrl(
          this.hostId, rec.workItemId, rec.stageId, rec.attempt, location.origin, content.url,
        );
        this.previewNotice = openedNative
          ? `已在独立受控预览窗打开本机地址 ${content.url}。`
          : `受控本机地址：${content.url}（请在本机安全浏览）。`;
      }
    } catch (err) {
      if (!signal.aborted && epoch === this.opEpoch) {
        this.previewNotice = (err as Error).message || '读取预览引用失败';
      }
    } finally {
      if (epoch === this.opEpoch) {
        this.previewLoadingId = undefined;
        this.renderPane();
      }
    }
  }

  private renderMain(): void {
    const mandateIds = [...new Set(this.items.map(r => r.mandateId))];
    const visible = Boolean(this.ctx.enabled && this.online && this.active && this.settings?.enabled && this.settings.manageProjectIds?.length && mandateIds.length > 0);
    this.ctx.host.hidden = !visible;
    if (!visible) {
      if (this.renderedMainHtml) {
        this.ctx.host.replaceChildren();
        this.renderedMainHtml = '';
      }
      return;
    }
    // 中文 IME 组字期间严禁对含聚焦 textarea 的卡片执行 patchHtml 或覆写选区
    if (this.composing && this.renderedMainHtml) return;

    const cardsHtml = mandateIds.map(mandateId => {
      const versions = this.versionsForMandate(mandateId);
      const current = this.activeResultForMandate(mandateId) ?? versions[0]!;
      const idx = versions.findIndex(v => v.id === current.id);
      const hasPrev = idx < versions.length - 1;
      const latest = versions[0]!;
      const viewingOld = !current.isLatest;
      const changeMap = new Map(current.changes.map(c => [c.anchorId, c]));
      const regByAnchor = new Map<string, string[]>();
      for (const reg of current.regressions) {
        const list = regByAnchor.get(reg.anchorId) ?? [];
        list.push(reg.detail);
        regByAnchor.set(reg.anchorId, list);
      }

      const kindLabel = current.kind === 'sample' ? '样例（非最终交付）' : '最终交付';
      const versionBadge = viewingOld
        ? `第 ${current.resultSeq} 版（非当前版 · 最新为第 ${latest.resultSeq} 版）`
        : `第 ${current.resultSeq} 版 · 当前版`;
      const regBanner = current.regressions.length
        ? `<div class="steward-ev-alert" data-result-regressions role="alert">
            <h4>发现 ${current.regressions.length} 处范围外意外回归</h4>
            <ul>${current.regressions.map(r => `<li>${esc(r.detail)}</li>`).join('')}</ul>
          </div>`
        : '';

      const rowsHtml = current.items.map(it => {
        const ch = changeMap.get(it.anchorId);
        const regs = regByAnchor.get(it.anchorId);
        const attrs = it.attributes
          ? Object.entries(it.attributes).map(([k, v]) => `<span>${esc(k)}：${esc(v)}</span>`).join('')
          : '';
        return `<li class="steward-result-row${regs ? ' is-regression' : ch ? ' is-changed' : ''}" data-result-anchor="${esc(it.anchorId)}">
          <div class="steward-ev-row">
            <strong>${esc(it.title)}</strong>
            <span class="steward-result-badges">
              ${it.statusLabel ? `<span class="steward-ev-pill" data-tone="neutral">${esc(it.statusLabel)}</span>` : ''}
              ${regs ? '<span class="steward-ev-pill" data-tone="failed">意外回归</span>' : ch ? `<span class="steward-ev-pill" data-tone="verified">${ch.kind === 'added' ? '新增' : '本次改动'}</span>` : ''}
            </span>
          </div>
          ${it.subtitle ? `<p class="steward-line">${esc(it.subtitle)}</p>` : ''}
          ${attrs ? `<div class="steward-result-attrs">${attrs}</div>` : ''}
          ${ch ? `<p class="steward-line" data-result-change-detail>${esc(ch.detail)}</p>` : ''}
          ${regs ? `<p class="steward-ev-error">${esc(regs.join('；'))}</p>` : ''}
          ${!viewingOld ? `<button type="button" class="steward-result-row-btn" data-result-feedback-open="${esc(current.id)}" data-anchor-id="${esc(it.anchorId)}" data-anchor-label="${esc(it.title)}">对此条提意见</button>` : ''}
        </li>`;
      }).join('');

      const draft = this.activeDraft?.mandateId === mandateId ? this.activeDraft : undefined;
      const composerHtml = draft
        ? `<form class="steward-result-composer" data-result-feedback-form>
            <div class="steward-ev-row">
              <strong>修改意见目标：${esc(current.projectName)} · ${esc(draft.anchorLabel)} · 第 ${draft.resultSeq} 版（${esc(draft.artifactVersion.slice(0, 8))}）</strong>
            </div>
            ${draft.staleNotice ? `<p class="steward-ev-error" data-result-stale-banner role="alert">${esc(draft.staleNotice)}</p>` : ''}
            <textarea rows="2" data-result-feedback-input aria-label="输入成果修改意见" placeholder="例如：行距保留，状态点再明显一点" maxlength="2000">${esc(draft.text)}</textarea>
            <div class="steward-memory-actions">
              <button type="submit" class="steward-primary"${this.busy || Boolean(draft.staleNotice) ? ' disabled' : ''}>发给 ${esc(current.projectName)}</button>
              <button type="button" data-result-feedback-cancel${this.busy ? ' disabled' : ''}>取消并恢复原草稿</button>
            </div>
          </form>`
        : '';

      return `<article class="steward-result-card" data-patch-key="${esc(mandateId)}" data-result-id="${esc(current.id)}" data-result-seq="${current.resultSeq}">
        <div class="steward-ev-row">
          <strong>${esc(current.projectName)} · ${esc(current.title)}</strong>
          <span class="steward-ev-pill" data-tone="${viewingOld ? 'failed' : current.keptByFeedbackId ? 'verified' : 'neutral'}">${esc(kindLabel)} · ${esc(versionBadge)}${current.keptByFeedbackId ? ' · 已保留' : ''}</span>
        </div>
        ${current.summary ? `<p class="steward-line">${esc(current.summary)}</p>` : ''}
        <div class="steward-result-toolbar">
          <button type="button" data-result-toggle-prev="${esc(mandateId)}"${hasPrev ? '' : ' disabled'}>上一版</button>
          <button type="button" data-result-toggle-current="${esc(mandateId)}"${viewingOld ? '' : ' disabled'}>当前版</button>
          ${viewingOld
            ? `<button type="button" class="steward-primary" data-result-toggle-current="${esc(mandateId)}">回到当前版</button>`
            : `<button type="button" data-result-feedback-open="${esc(current.id)}"${this.busy ? ' disabled' : ''}>提修改意见</button>
               <button type="button" data-result-keep="${esc(current.id)}"${this.busy || Boolean(current.keptByFeedbackId) ? ' disabled' : ''}>${current.keptByFeedbackId ? '已保留这版' : '保留这版'}</button>`}
          <button type="button" data-result-detail-open="${esc(mandateId)}">范围与预览</button>
        </div>
        ${regBanner}
        <ul class="steward-result-scroller" data-result-scroller="${esc(mandateId)}" tabindex="0" aria-label="${esc(current.title)} 样例列表">${rowsHtml}</ul>
        ${composerHtml}
      </article>`;
    }).join('');

    const html = `<h3>成果与样例审阅</h3>
      ${this.error ? `<p class="steward-ev-error" data-result-error role="alert">${esc(this.error)}</p>` : ''}
      ${this.notice ? `<p class="steward-line" data-result-notice role="status">${esc(this.notice)}</p>` : ''}
      ${cardsHtml}`;

    if (html !== this.renderedMainHtml) {
      const focusedTa = this.ctx.host.querySelector<HTMLTextAreaElement>('[data-result-feedback-input]');
      const hadFocus = Boolean(focusedTa && focusedTa === document.activeElement);
      const selStart = hadFocus ? focusedTa!.selectionStart : 0;
      const selEnd = hadFocus ? focusedTa!.selectionEnd : 0;
      patchHtml(this.ctx.host, html);
      this.renderedMainHtml = html;
      // 严禁在用户编辑时重写已聚焦的 textarea 值，防止新版到达覆盖草稿或打断中文输入法
      if (this.activeDraft) {
        const nextTa = this.ctx.host.querySelector<HTMLTextAreaElement>('[data-result-feedback-input]');
        if (nextTa) {
          if (nextTa !== document.activeElement && nextTa.value !== this.activeDraft.text) {
            nextTa.value = this.activeDraft.text;
          }
          if (hadFocus && nextTa === document.activeElement) {
            try { nextTa.setSelectionRange(selStart, selEnd); } catch {}
          }
        }
      }
    }
  }

  private renderPane(): void {
    if (!this.isDetailOpen() || !this.detailMandateId) return;
    const rec = this.activeResultForMandate(this.detailMandateId);
    if (!rec) {
      this.closeDetailPane(false);
      return;
    }
    const refsHtml = rec.previewRefs.length
      ? rec.previewRefs.map(r => `<div class="steward-ev-receipt">
          <div class="steward-ev-row">
            <strong>${esc(r.label)}</strong>
            <span class="steward-ev-pill" data-tone="${r.available ? 'verified' : 'failed'}">${r.available ? (r.kind === 'static_html' ? '静态沙箱' : r.kind === 'image' ? '受控图片' : '本机服务') : '不可用'}</span>
          </div>
          ${r.reason ? `<p class="steward-ev-error" data-preview-unavailable>${esc(r.reason)}</p>` : ''}
          ${r.sandboxNotice ? `<p class="steward-ev-trustnote">${esc(r.sandboxNotice)}</p>` : ''}
          <button type="button" data-result-open-preview-ref="${esc(r.refId)}" data-result-id="${esc(rec.id)}"${!r.available || this.previewLoadingId === r.refId ? ' disabled' : ''}>${this.previewLoadingId === r.refId ? '核验中…' : '核验并打开受控预览'}</button>
        </div>`).join('')
      : '<p class="steward-line">本版成果暂无额外预览附件。</p>';

    const loadedHtml = this.loadedPreview
      ? (this.loadedPreview.available
        ? (this.loadedPreview.kind === 'image' && this.loadedPreview.content && this.loadedPreview.mimeType
          ? `<div class="steward-ev-refbox" data-result-preview-loaded><p class="steward-line">${esc(this.loadedPreview.sandboxNotice)}</p><img class="steward-result-img" src="data:${esc(this.loadedPreview.mimeType)};base64,${esc(this.loadedPreview.content)}" alt="${esc(this.loadedPreview.label)}"></div>`
          : `<div class="steward-ev-refbox" data-result-preview-loaded><p class="steward-line">${esc(this.previewNotice || this.loadedPreview.sandboxNotice)}</p></div>`)
        : `<p class="steward-ev-error" data-preview-unavailable>${esc(this.loadedPreview.reason ?? '该版预览文件不可用')}</p>`)
      : (this.previewNotice ? `<p class="steward-line">${esc(this.previewNotice)}</p>` : '');

    const fbHtml = rec.feedbacks.length
      ? `<ul class="steward-ev-reqs">${rec.feedbacks.map(f => `<li>
          <div class="steward-ev-row">
            <strong>${f.action === 'keep' ? '保留这版' : `修改意见（${esc(f.anchorLabel || '整体')}）`}</strong>
            <span>${esc(f.deliveryStatus === 'not_applicable' ? '已记录' : f.deliveryStatus === 'sent' ? '已发往原会话' : f.deliveryStatus === 'settled' ? '本轮已落定' : f.deliveryStatus)} · ${esc(clock(f.createdAt))}</span>
          </div>
          ${f.feedbackText ? `<p>${esc(f.feedbackText)}</p>` : ''}
          ${f.error ? `<p class="steward-ev-error">${esc(f.error)}</p>` : ''}
        </li>`).join('')}</ul>`
      : '<p class="steward-line">尚无针对本版的反馈记录。</p>';

    const html = `<div class="steward-ev-head">
      <span class="steward-ev-title">成果范围与受控预览</span>
      <button type="button" data-result-pane-close aria-label="关闭成果详情">关闭</button>
    </div>
    <div class="steward-ev-body" data-result-detail-body>
      <h3>${esc(rec.projectName)} · ${esc(rec.title)}</h3>
      <div class="steward-ev-meta">
        <span class="steward-ev-pill" data-tone="${rec.isLatest ? 'verified' : 'failed'}">第 ${rec.resultSeq} 版 · ${rec.isLatest ? '当前版' : '非当前版'}</span>
        <span class="steward-ev-pill" data-tone="neutral">版本 ${esc(rec.artifactVersion.slice(0, 8))}</span>
      </div>
      <dl class="steward-ev-dl">
        <dt>来源轮次</dt><dd>第 ${rec.attempt} 次尝试 · 第 ${rec.roundNumber} 轮 <button type="button" data-result-jump-work="${esc(rec.workItemId)}" data-round="${rec.roundNumber}">回到原轮次</button></dd>
        <dt>类型边界</dt><dd>${rec.kind === 'sample' ? '阶段样例（保留仅锁定本版方向，不替代最终验收）' : '最终交付候选'}</dd>
        <dt>校验范围</dt><dd>${esc(rec.ignoredNotice)}</dd>
      </dl>
      <h4>本版改动（${rec.changes.length} 处）</h4>
      ${rec.changes.length ? `<ul class="steward-ev-reqs">${rec.changes.map(c => `<li><strong>${esc(c.anchorId)}</strong><p>${esc(c.detail)}</p></li>`).join('')}</ul>` : '<p class="steward-line">首个版本或相对上一版无条目差异。</p>'}
      <h4>受控预览引用</h4>
      ${refsHtml}
      ${loadedHtml}
      <h4>本版反馈与保留记录</h4>
      ${fbHtml}
    </div>`;

    if (html !== this.renderedPaneHtml) {
      patchHtml(this.ctx.pane, html);
      this.renderedPaneHtml = html;
    }
  }
}
