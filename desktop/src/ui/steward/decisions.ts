import type {
  StewardDecisionDelivery,
  StewardDecisionItem,
  StewardDecisionsResponse,
  StewardQuestionGroup,
} from '../../../../src/task-center/steward/contract.js';
import type { CoreClient } from '../../api.js';
import { disambiguateProjectNames, type CockpitProject } from '../../cockpit.js';
import type { StageApproval } from '../../types.js';
import type { DecisionStateStore } from '../decision-state.js';
import { clock, esc, patchHtml } from '../dom.js';
import { questionCardHtml, readQuestionAnswers, readQuestionDrafts } from '../question-card.js';

interface DecisionsContext {
  host: HTMLElement;
  client: CoreClient;
  decisionState: DecisionStateStore;
  signal: AbortSignal;
  enabled: boolean;
  onSource: (workItemId: string) => void;
  onRefreshAll: () => void;
  onAcknowledged: () => void;
}

type DockEntry =
  | { entryKey: string; kind: 'group'; group: StewardQuestionGroup }
  | { entryKey: string; kind: 'item'; item: StewardDecisionItem };

const kindShortLabel: Record<StewardDecisionItem['kind'], string> = {
  approval: '待批准',
  child_approval: '子任务审批',
  delegation_start: '委派启动',
  plan: '方案待批',
  question: '等你回答',
  child_question: '子任务提问',
  text_question: '等你回答',
};

const deliveryStatusLabel: Record<StewardDecisionDelivery['status'], string> = {
  delivered: '已送达',
  skipped_stale: '已跳过',
  skipped_unauthorized: '已跳过（无权限）',
  no_slot: '暂未送出（无空闲槽位）',
  failed: '发送失败',
};

const riskLabel: Record<'low' | 'medium' | 'high', string> = { low: '低风险', medium: '中风险', high: '高风险' };

function isStaleMessage(msg: string, code?: string): boolean {
  if (code === 'INTAKE_CAPACITY_BUSY') return false;
  return /已回答|已处理|已作废|已变化|已失效|已切换|已归档|已结束|已撤销|不存在|不在.*范围/.test(msg);
}

export class StewardDecisionsDock {
  private readonly unsubscribeState: () => void;
  private data?: StewardDecisionsResponse;
  private names = new Map<string, string>();
  private online = false;
  private active = false;
  private stewardEnabled = false;
  private selectedEntryKey?: string;
  private loading = false;
  private loadError = '';
  private abort?: AbortController;
  private batchTargetSelection = new Map<string, Set<string>>();
  private lastBatchResults?: { topicLabel: string; results: StewardDecisionDelivery[] };
  private lastHostId?: string;
  private lastSettingsVersion?: number;
  private lastHtml = '';

  constructor(private readonly ctx: DecisionsContext) {
    this.unsubscribeState = ctx.decisionState.subscribe(() => {
      if (this.active) this.render();
    });

    ctx.host.addEventListener('click', e => {
      e.stopPropagation();
      const target = e.target as Element;
      const btn = target.closest<HTMLButtonElement>('button');
      if (!btn) return;
      if (btn.dataset.decisionSelect) {
        this.selectedEntryKey = btn.dataset.decisionSelect;
        this.render();
        return;
      }
      if (btn.dataset.decisionSource) {
        if (this.online) ctx.onSource(btn.dataset.decisionSource);
        return;
      }
      if (btn.hasAttribute('data-decision-refresh')) {
        void this.refresh();
        return;
      }
      if (btn.dataset.collabPlanOption && btn.dataset.optionVal) {
        const card = btn.closest<HTMLElement>('[data-decision-key]');
        const key = card?.dataset.decisionKey;
        if (!key) return;
        const qid = btn.dataset.collabPlanOption;
        const val = btn.dataset.optionVal;
        const current = ctx.decisionState.getPlanDraft(key) ?? { answers: {}, note: '' };
        ctx.decisionState.setPlanDraft(key, { answers: { ...current.answers, [qid]: val }, note: current.note });
        return;
      }
      if (btn.dataset.decisionExpandReject) {
        const key = btn.dataset.decisionExpandReject;
        ctx.decisionState.setRejectionExpanded(key, true);
        this.render();
        const escaped = globalThis.CSS?.escape ? globalThis.CSS.escape(key) : key.replace(/["\\]/g, '\\$&');
        ctx.host.querySelector<HTMLTextAreaElement>(`[data-decision-key="${escaped}"] [data-decision-reject-note]`)?.focus({ preventScroll: true });
        return;
      }
      if (btn.dataset.decisionCollapseReject) {
        const key = btn.dataset.decisionCollapseReject;
        ctx.decisionState.setRejectionExpanded(key, false);
        this.render();
        return;
      }
      if (btn.dataset.decisionAct && btn.dataset.decisionKey) {
        void this.submitSingle(btn.dataset.decisionKey, btn.dataset.decisionAct);
        return;
      }
      if (btn.dataset.decisionBatchSubmit) {
        void this.submitBatch(btn.dataset.decisionBatchSubmit);
      }
    }, { signal: ctx.signal });

    ctx.host.addEventListener('input', e => {
      const target = e.target as HTMLInputElement | HTMLTextAreaElement;
      const card = target.closest<HTMLElement>('[data-decision-key]');
      const key = card?.dataset.decisionKey;
      if (!key) return;
      if (target.hasAttribute('data-decision-reject-note')) {
        ctx.decisionState.setRejectionNote(key, target.value, false);
        ctx.decisionState.clearError(key);
        return;
      }
      if (target.hasAttribute('data-decision-text-answer')) {
        ctx.decisionState.setTextAnswer(key, target.value, false);
        ctx.decisionState.clearError(key);
        return;
      }
      if (target.hasAttribute('data-question-other') || target.hasAttribute('data-question-choice')) {
        const qCard = target.closest('[data-question-card]');
        if (qCard) {
          ctx.decisionState.setQuestionDrafts(key, readQuestionDrafts(qCard), false);
          ctx.decisionState.clearError(key);
        }
        return;
      }
      if (target.hasAttribute('data-collab-plan-answer') || target.hasAttribute('data-collab-plan-note')) {
        const prev = ctx.decisionState.getPlanDraft(key) ?? { answers: {}, note: '' };
        if (target.hasAttribute('data-collab-plan-answer')) {
          const qid = target.dataset.collabPlanAnswer!;
          ctx.decisionState.setPlanDraft(key, { answers: { ...prev.answers, [qid]: target.value }, note: prev.note }, false);
        } else {
          ctx.decisionState.setPlanDraft(key, { answers: prev.answers, note: target.value }, false);
        }
        ctx.decisionState.clearError(key);
      }
    }, { signal: ctx.signal });

    ctx.host.addEventListener('change', e => {
      const target = e.target as HTMLInputElement;
      const card = target.closest<HTMLElement>('[data-decision-key]');
      const key = card?.dataset.decisionKey;
      if (!key) return;
      if (target.hasAttribute('data-question-choice')) {
        const qCard = target.closest('[data-question-card]');
        if (qCard) ctx.decisionState.setQuestionDrafts(key, readQuestionDrafts(qCard), false);
        return;
      }
      if (target.hasAttribute('data-decision-remember')) {
        ctx.decisionState.setRememberForMandate(key, target.checked);
        return;
      }
      if (target.dataset.batchTarget && target.dataset.batchGroup) {
        const groupKey = target.dataset.batchGroup;
        const set = this.batchTargetSelection.get(groupKey) ?? new Set<string>();
        if (target.checked) set.add(target.dataset.batchTarget);
        else set.delete(target.dataset.batchTarget);
        this.batchTargetSelection.set(groupKey, set);
        this.render();
      }
    }, { signal: ctx.signal });
  }

  dispose(): void {
    this.abort?.abort();
    this.unsubscribeState();
  }

  sync(opts: { online: boolean; active: boolean; enabled: boolean; projects: CockpitProject[]; refresh?: boolean }): void {
    const entered = opts.active && !this.active;
    const wentOffline = !opts.online && this.online;
    this.online = opts.online;
    this.active = opts.active;
    this.stewardEnabled = opts.enabled;
    this.names = disambiguateProjectNames(opts.projects);
    if (!this.ctx.enabled || !opts.enabled) {
      this.abort?.abort();
      this.data = undefined;
      this.lastBatchResults = undefined;
      this.batchTargetSelection.clear();
      this.selectedEntryKey = undefined;
      this.lastHostId = undefined;
      this.lastSettingsVersion = undefined;
      this.render();
      return;
    }
    if (wentOffline) {
      this.abort?.abort();
      this.render();
      return;
    }
    if (opts.active && opts.online && (entered || opts.refresh || !this.data)) {
      if (this.data) this.render(entered);
      void this.refresh();
    } else if (opts.active) {
      this.render(entered);
    } else {
      this.ctx.host.hidden = true;
    }
  }

  invalidate(): void {
    this.abort?.abort();
    this.data = undefined;
    this.loadError = '';
    this.lastBatchResults = undefined;
    this.batchTargetSelection.clear();
    this.selectedEntryKey = undefined;
    this.lastSettingsVersion = undefined;
    this.render();
  }

  async refresh(): Promise<void> {
    if (!this.ctx.enabled || !this.online || !this.stewardEnabled || !this.active) return;
    this.abort?.abort();
    const ctrl = this.abort = new AbortController();
    this.loading = true;
    if (!this.data) this.render();
    try {
      const next = await this.ctx.client.stewardDecisions(ctrl.signal);
      if (ctrl.signal.aborted || this.ctx.signal.aborted) return;
      const prevHostId = this.lastHostId ?? this.ctx.decisionState.currentHostId;
      const hostChanged = Boolean(next.hostId && prevHostId && next.hostId !== prevHostId);
      const settingsChanged = this.lastSettingsVersion !== undefined && next.settingsVersion !== this.lastSettingsVersion;
      if (hostChanged || settingsChanged) {
        this.lastBatchResults = undefined;
        this.batchTargetSelection.clear();
        if (hostChanged) this.selectedEntryKey = undefined;
      }
      if (next.hostId) this.lastHostId = next.hostId;
      this.lastSettingsVersion = next.settingsVersion;
      this.data = next;
      this.loading = false;
      this.loadError = '';
      if (next.hostId) this.ctx.decisionState.bindHost(next.hostId);
      // 同步剪枝已不存在的批量勾选项
      const liveGroups = new Map(next.questionGroups.map(g => [g.groupKey, new Set(g.items.map(i => i.identityKey))]));
      for (const [gk, sel] of this.batchTargetSelection) {
        const live = liveGroups.get(gk);
        if (!live) this.batchTargetSelection.delete(gk);
        else for (const k of [...sel]) if (!live.has(k)) sel.delete(k);
      }
      const pendingKeys = new Set(next.items.map(i => i.identityKey));
      for (const g of next.questionGroups) pendingKeys.add(`group:${g.groupKey}`);
      this.ctx.decisionState.reconcilePendingKeys(pendingKeys, {
        partial: next.partial,
        incompleteWorkItemIds: next.incompleteWorkItemIds,
      });
      this.render();
    } catch (e) {
      if (ctrl.signal.aborted || this.ctx.signal.aborted) return;
      this.loading = false;
      this.loadError = e instanceof Error ? e.message : '暂时无法加载待处理决定详情';
      this.render();
    }
  }

  private entries(): DockEntry[] {
    if (!this.data) return [];
    const groupedIds = new Set<string>();
    const out: DockEntry[] = [];
    for (const group of this.data.questionGroups) {
      for (const item of group.items) groupedIds.add(item.identityKey);
      out.push({ entryKey: `group:${group.groupKey}`, kind: 'group', group });
    }
    for (const item of this.data.items) {
      if (groupedIds.has(item.identityKey)) continue;
      out.push({ entryKey: `item:${item.identityKey}`, kind: 'item', item });
    }
    return out;
  }

  private projectLabel(projectId: string, fallback: string): string {
    return this.names.get(projectId) ?? fallback;
  }

  private async submitSingle(identityKey: string, action: string): Promise<void> {
    if (!this.online || !this.data) return;
    const item = this.data.items.find(i => i.identityKey === identityKey);
    if (!item || !item.actionable) return;
    if (action === 'allow' && item.allowOnceBlockedReason) return;

    const card = this.ctx.host.querySelector<HTMLElement>(`[data-decision-key="${globalThis.CSS?.escape ? globalThis.CSS.escape(identityKey) : identityKey.replace(/["\\]/g, '\\$&')}"]`);
    let message: string | undefined;
    let answers: Record<string, string[]> | undefined;
    let planAnswers: Record<string, string> | undefined;

    if (item.kind === 'approval' || item.kind === 'child_approval' || item.kind === 'delegation_start') {
      if (action === 'deny') {
        const note = this.ctx.decisionState.getRejectionNote(identityKey).trim();
        if (!note) {
          this.ctx.decisionState.setRejectionExpanded(identityKey, true);
          this.ctx.decisionState.markFailed(identityKey, '请先填写拒绝说明');
          this.render();
          card?.querySelector<HTMLTextAreaElement>('[data-decision-reject-note]')?.focus({ preventScroll: true });
          return;
        }
        message = note;
      }
    } else if (item.kind === 'question' || item.kind === 'child_question') {
      if (action === 'allow' && item.questions?.length && card) {
        const qCard = card.querySelector('[data-question-card]') ?? card;
        const parsed = readQuestionAnswers(qCard, item.questions);
        if (parsed.missing.length) {
          this.ctx.decisionState.markFailed(identityKey, `请先回答「${parsed.missing[0]}」`);
          return;
        }
        answers = parsed.answers;
      }
    } else if (item.kind === 'text_question') {
      const reply = this.ctx.decisionState.getTextAnswer(identityKey).trim();
      if (!reply) {
        this.ctx.decisionState.markFailed(identityKey, '请先填写回答内容');
        return;
      }
      message = reply;
    } else if (item.kind === 'plan') {
      const draft = this.ctx.decisionState.getPlanDraft(identityKey);
      if (draft?.answers && Object.keys(draft.answers).length) {
        planAnswers = Object.fromEntries(Object.entries(draft.answers).filter(([, v]) => v.trim()).map(([k, v]) => [k, v.trim()]));
      }
      if (draft?.note?.trim()) message = draft.note.trim();
    }

    if (!this.ctx.decisionState.beginSubmit(identityKey, action, item.workItemId)) return;
    try {
      const res = await this.ctx.client.actStewardDecision({
        requestId: crypto.randomUUID(),
        hostId: this.data.hostId,
        identityKey: item.identityKey,
        kind: item.kind,
        workItemId: item.workItemId,
        stageId: item.stageId,
        attempt: item.attempt,
        ...(item.approvalId ? { approvalId: item.approvalId } : {}),
        ...(item.roundNumber ? { roundNumber: item.roundNumber } : {}),
        ...(item.delegationId ? { delegationId: item.delegationId } : {}),
        ...(item.childStageId ? { childStageId: item.childStageId } : {}),
        ...(item.childAttempt ? { childAttempt: item.childAttempt } : {}),
        ...(item.revision ? { revision: item.revision } : {}),
        ...(item.runNo ? { runNo: item.runNo } : {}),
        ...(item.attemptNo ? { attemptNo: item.attemptNo } : {}),
        ...(item.legacy ? { legacy: true } : {}),
        ...(item.chainId ? { chainId: item.chainId } : {}),
        ...(item.planVersion ? { planVersion: item.planVersion } : {}),
        decision: action as 'allow' | 'deny' | 'approve' | 'request_changes' | 'reject' | 'answer',
        ...(message ? { message } : {}),
        ...(answers ? { answers } : {}),
        ...(planAnswers && Object.keys(planAnswers).length ? { planAnswers } : {}),
        ...(this.ctx.decisionState.getRememberForMandate(identityKey) && item.mandate?.state === 'tracking' && item.mergeable
          ? {
            rememberForMandate: true,
            mandateId: item.mandate.id,
            mandateEpoch: item.mandate.epoch,
            mandateRevision: item.mandate.revision,
            ...(item.topicKey ? { topicKey: item.topicKey } : {}),
          }
          : {}),
      }, this.ctx.signal);
      if (this.ctx.signal.aborted) return;
      this.ctx.decisionState.markSucceeded(identityKey, { persistent: res.persistent, queued: res.queued, workItemId: item.workItemId });
      // ST-11：原生权限审批/方案审批/委派启动确认不播管家应答动画，仅当服务端明确 acknowledged === true 时应答
      if (res.acknowledged === true) this.ctx.onAcknowledged();
      this.ctx.onRefreshAll();
      void this.refresh();
    } catch (e) {
      if (this.ctx.signal.aborted) return;
      const err = e as { status?: number; code?: string; message?: string };
      const rawMsg = err?.message || '操作未送出，请重试';
      const stale = err?.status === 409 && isStaleMessage(rawMsg, err.code);
      const display = stale
        ? rawMsg
        : `未送出：${rawMsg}${item.persistent ? '' : '（草稿已保留，不会自动重放）'}`;
      this.ctx.decisionState.markFailed(identityKey, display, { stale });
      if (stale) {
        this.ctx.onRefreshAll();
        void this.refresh();
      }
    }
  }

  private async submitBatch(groupKey: string): Promise<void> {
    if (!this.online || !this.data) return;
    const group = this.data.questionGroups.find(g => g.groupKey === groupKey);
    if (!group) return;
    const stateKey = `group:${groupKey}`;
    const selected = this.batchTargetSelection.get(groupKey) ?? new Set(group.items.map(i => i.identityKey));
    const chosen = group.items.filter(i => selected.has(i.identityKey) && !this.ctx.decisionState.isLocked(i.identityKey));
    if (!chosen.length) {
      this.ctx.decisionState.markFailed(stateKey, '请至少选择一个可操作的会话');
      return;
    }

    let answerText: string | undefined;
    let answers: Record<string, string[]> | undefined;
    if (group.questionKind === 'structured_question' && group.questions?.length) {
      const escaped = globalThis.CSS?.escape ? globalThis.CSS.escape(stateKey) : stateKey.replace(/["\\]/g, '\\$&');
      const card = this.ctx.host.querySelector<HTMLElement>(`[data-decision-key="${escaped}"] [data-question-card]`);
      if (!card) return;
      const parsed = readQuestionAnswers(card, group.questions);
      if (parsed.missing.length) {
        this.ctx.decisionState.markFailed(stateKey, `请先回答「${parsed.missing[0]}」`);
        return;
      }
      answers = parsed.answers;
      answerText = Object.values(parsed.answers).flat().join('；');
    } else {
      answerText = this.ctx.decisionState.getTextAnswer(stateKey).trim();
      if (!answerText) {
        this.ctx.decisionState.markFailed(stateKey, '请先填写答复内容');
        return;
      }
    }

    if (!this.ctx.decisionState.beginSubmit(stateKey, 'batch')) return;
    const lockedItems: StewardDecisionItem[] = [];
    for (const t of chosen) {
      if (this.ctx.decisionState.beginSubmit(t.identityKey, 'batch', t.workItemId)) lockedItems.push(t);
    }
    if (!lockedItems.length) {
      this.ctx.decisionState.releaseSubmit(stateKey, false);
      this.ctx.decisionState.markFailed(stateKey, '所选会话正在其他端提交中');
      return;
    }
    const lockedKeySet = new Set(lockedItems.map(i => i.identityKey));
    try {
      const remember = this.ctx.decisionState.getRememberForMandate(stateKey);
      const res = await this.ctx.client.answerStewardDecisionBatch({
        requestId: crypto.randomUUID(),
        hostId: this.data.hostId,
        topicKey: group.topicKey,
        ...(answerText ? { answerText } : {}),
        ...(answers ? { answers } : {}),
        ...(remember ? { rememberForMandate: true } : {}),
        targets: lockedItems.map(item => ({
          identityKey: item.identityKey,
          kind: item.kind as 'question' | 'text_question' | 'child_question',
          workItemId: item.workItemId,
          stageId: item.stageId,
          attempt: item.attempt,
          ...(item.approvalId ? { approvalId: item.approvalId } : {}),
          ...(item.roundNumber ? { roundNumber: item.roundNumber } : {}),
          ...(item.delegationId ? { delegationId: item.delegationId } : {}),
          ...(item.childStageId ? { childStageId: item.childStageId } : {}),
          ...(item.childAttempt ? { childAttempt: item.childAttempt } : {}),
          ...(item.revision ? { revision: item.revision } : {}),
          ...(item.runNo ? { runNo: item.runNo } : {}),
          ...(item.attemptNo ? { attemptNo: item.attemptNo } : {}),
          ...(item.mandate ? { mandateId: item.mandate.id, mandateEpoch: item.mandate.epoch, mandateRevision: item.mandate.revision } : {}),
        })),
      }, this.ctx.signal);
      if (this.ctx.signal.aborted) return;
      this.lastBatchResults = { topicLabel: group.topicLabel, results: res.results };
      const byKey = new Map(lockedItems.map(i => [i.identityKey, i]));
      const anyDelivered = res.results.some(r => r.status === 'delivered');
      const allGroupDelivered = lockedItems.length === group.items.length
        && res.results.length === lockedItems.length
        && res.results.every(r => r.status === 'delivered');
      for (const r of res.results) {
        if (!lockedKeySet.has(r.identityKey)) continue;
        if (r.status === 'delivered') {
          this.ctx.decisionState.markSucceeded(r.identityKey, { workItemId: byKey.get(r.identityKey)?.workItemId });
        } else {
          this.ctx.decisionState.markFailed(r.identityKey, r.reason || deliveryStatusLabel[r.status], { stale: r.status !== 'no_slot' });
        }
      }
      if (allGroupDelivered) {
        this.ctx.decisionState.releaseSubmit(stateKey, true);
        if (res.acknowledged === true) this.ctx.onAcknowledged();
      } else if (anyDelivered) {
        // 仅部分勾选或部分失败：释放外层分组锁，避免剩余项永久锁死；若有失败项则保留草稿
        const hasFailed = res.results.some(r => r.status !== 'delivered');
        this.ctx.decisionState.releaseSubmit(stateKey, !hasFailed);
        if (res.acknowledged === true) this.ctx.onAcknowledged();
      } else {
        this.ctx.decisionState.markFailed(stateKey, '本批均未送出，请核对各项状态（草稿已保留）');
      }
      this.ctx.onRefreshAll();
      void this.refresh();
    } catch (e) {
      if (this.ctx.signal.aborted) return;
      const msg = e instanceof Error ? e.message : '批量答复未送出';
      this.ctx.decisionState.markFailed(stateKey, `未送出：${msg}（草稿已保留）`);
      for (const item of lockedItems) this.ctx.decisionState.markFailed(item.identityKey, msg);
    }
  }

  private renderDeliveryStrip(hasActiveEntries: boolean): string {
    const recent = this.lastBatchResults?.results
      ?? (this.data?.recentDeliveries.filter(r => r.mode === 'auto_settled' || !hasActiveEntries).slice(0, 4) ?? []);
    if (!recent.length) return '';
    const autoCount = recent.filter(r => r.mode === 'auto_settled' && r.status === 'delivered').length;
    const heading = this.lastBatchResults
      ? `上次合并答复结果（${esc(this.lastBatchResults.topicLabel)}）`
      : autoCount > 0 ? `已按约定自动答复 ${autoCount} 项普通询问` : '近期答复回执';
    const rows = recent.map(r => {
      const basis = r.mode === 'auto_settled' && r.sourceQuote ? ` · 依据：「${esc(r.sourceQuote)}」` : '';
      const why = r.reason ? `（${esc(r.reason)}）` : '';
      return `<li data-delivery-status="${esc(r.status)}"><strong>${esc(this.projectLabel(r.projectId, r.project))}</strong> · ${esc(r.title)} · ${esc(deliveryStatusLabel[r.status])}${why}${basis}</li>`;
    }).join('');
    return `<div class="steward-delivery-strip" data-decision-deliveries role="status"><div class="steward-delivery-head">${heading}</div><ul>${rows}</ul></div>`;
  }

  private renderItemCard(item: StewardDecisionItem): string {
    const key = item.identityKey;
    const flight = this.ctx.decisionState.getFlight(key);
    const err = this.ctx.decisionState.getError(key);
    const locked = Boolean(flight) || !this.online || !item.actionable;
    const disabledAttr = locked ? ' disabled' : '';
    const projectName = this.projectLabel(item.projectId, item.project);

    const statusLine = flight?.state === 'submitting'
      ? '<div class="steward-decision-status" data-decision-status role="status">正在提交给原会话…</div>'
      : flight?.state === 'succeeded_pending_removal'
        ? `<div class="steward-decision-status" data-decision-status role="status">${flight.queued ? '决定已保存，当前无空闲槽位，将按队列顺序自动唤醒原会话' : '已送出，等待核心确认更新…'} <button type="button" data-decision-refresh>重新核对</button></div>`
        : !this.online
          ? '<div class="steward-decision-status" data-decision-status role="status">当前已离线，请重连后再核对决定</div>'
          : !item.actionable
            ? `<div class="steward-decision-status" data-decision-status role="status">${esc(item.unactionableReason ?? '详情尚不可操作，请到原会话处理')}</div>`
            : '';
    const errorLine = err
      ? `<div class="steward-decision-error" data-decision-error role="alert">${esc(err.message)}</div>`
      : '';

    const safetyHtml = item.safetyHits.length
      ? `<div class="steward-decision-safety" data-decision-safety-hits>${item.safetyHits.map(hit =>
        `<div data-safety-code="${esc(hit.code)}"><strong>${esc(hit.label)}</strong><span>${esc(hit.reason)}</span></div>`,
      ).join('')}</div>`
      : '';

    const metaRows = [
      `<dt>发起者</dt><dd>${esc(item.requester.label)}</dd>`,
      `<dt>会话工作区</dt><dd title="${esc(item.sessionWorkspace.path ?? '')}">${esc(item.sessionWorkspace.label)}</dd>`,
      ...(item.declaredWorkdir ? [`<dt>声明目录</dt><dd><code>${esc(item.declaredWorkdir)}</code></dd>`] : []),
      `<dt>授权范围</dt><dd data-scope-known="${item.scope.known}">${esc(item.scope.label)}</dd>`,
    ].join('');

    const headerHtml = `<div class="steward-decision-head">
      <div class="steward-decision-who">
        <strong>${esc(projectName)} · ${esc(item.title)}</strong>
        <span>${esc(kindShortLabel[item.kind])} · ${esc(clock(item.createdAt))}</span>
      </div>
      <button type="button" data-decision-source="${esc(item.workItemId)}">到原会话</button>
    </div>`;

    if (item.kind === 'approval' || item.kind === 'child_approval' || item.kind === 'delegation_start') {
      const rejectNote = this.ctx.decisionState.getRejectionNote(key);
      const rejectOpen = this.ctx.decisionState.isRejectionExpanded(key);
      const allowLabel = item.kind === 'delegation_start'
        ? '批准并启动'
        : item.scope.rawScope === 'turn' ? '允许本轮权限' : '允许这一次';
      const allowDisabled = locked || Boolean(item.allowOnceBlockedReason);
      const blockNote = item.allowOnceBlockedReason
        ? `<div class="steward-decision-status" data-decision-allow-blocked role="status">${esc(item.allowOnceBlockedReason)}</div>`
        : '';
      const rejectBox = rejectOpen
        ? `<div class="steward-decision-reject" data-decision-reject-box>
            <label class="sr" for="st-reject-${esc(key)}">拒绝理由</label>
            <textarea id="st-reject-${esc(key)}" data-decision-reject-note rows="2" maxlength="2000" placeholder="说明拒绝原因（原会话与透视同步保留）"${disabledAttr}>${esc(rejectNote)}</textarea>
            <div class="steward-decision-actions">
              <button type="button" class="steward-decision-deny" data-decision-act="deny" data-decision-key="${esc(key)}"${disabledAttr}>确认拒绝</button>
              <button type="button" data-decision-collapse-reject="${esc(key)}"${disabledAttr}>收起</button>
            </div>
          </div>`
        : '';
      return `<article class="steward-decision-card" data-patch-key="${esc(key)}" data-decision-key="${esc(key)}" data-decision-kind="${esc(item.kind)}">
        ${headerHtml}
        <dl class="steward-decision-meta">${metaRows}</dl>
        <code class="steward-decision-cmd">${item.tool ? `${esc(item.tool)} · ` : ''}${esc(item.commandSummary)}</code>
        ${safetyHtml}
        ${blockNote}
        ${statusLine}${errorLine}
        <div class="steward-decision-actions">
          <button type="button" class="steward-primary" data-decision-act="allow" data-decision-key="${esc(key)}"${allowDisabled ? ' disabled' : ''}>${esc(allowLabel)}</button>
          ${rejectOpen ? '' : `<button type="button" data-decision-expand-reject="${esc(key)}"${disabledAttr}>拒绝</button>`}
        </div>
        ${rejectBox}
      </article>`;
    }

    if (item.kind === 'plan' && item.plan) {
      const draft = this.ctx.decisionState.getPlanDraft(key) ?? { answers: {}, note: '' };
      const rejectOpen = this.ctx.decisionState.isRejectionExpanded(key) || Boolean(draft.note.trim());
      const plan = item.plan;
      const areas = plan.affectedAreas.length
        ? `<div class="steward-decision-areas">${plan.affectedAreas.slice(0, 8).map(a => `<code>${esc(a)}</code>`).join('')}</div>`
        : '';
      const openQs = plan.openQuestions.length
        ? `<div class="steward-decision-plan-qs">${plan.openQuestions.map(q => {
          const val = draft.answers[q.id] ?? q.answer ?? '';
          const opts = q.options?.length
            ? `<div class="steward-decision-qopts">${q.options.map(o =>
              `<button type="button" class="${val === o ? 'is-selected' : ''}" data-collab-plan-option="${esc(q.id)}" data-option-val="${esc(o)}"${disabledAttr}>${esc(o)}</button>`,
            ).join('')}</div>`
            : '';
          return `<div class="steward-decision-qrow"><label>${esc(q.question)}</label>${opts}<input type="text" data-collab-plan-answer="${esc(q.id)}" value="${esc(val)}" maxlength="2000" placeholder="输入决定或选上方选项"${disabledAttr}></div>`;
        }).join('')}</div>`
        : '';
      const noteBox = rejectOpen
        ? `<textarea data-collab-plan-note rows="2" maxlength="2000" placeholder="填写修改意见或拒绝说明（与原会话同步）"${disabledAttr}>${esc(draft.note)}</textarea>`
        : '';
      return `<article class="steward-decision-card" data-patch-key="${esc(key)}" data-decision-key="${esc(key)}" data-decision-kind="plan" data-plan-version="${plan.version}">
        ${headerHtml}
        <dl class="steward-decision-meta">${metaRows}<dt>风险与版本</dt><dd>${esc(riskLabel[plan.riskLevel])} · v${plan.version}</dd></dl>
        <p class="steward-decision-goal">${esc(plan.goalSummary)}</p>
        ${areas}
        ${safetyHtml}
        ${openQs}
        ${noteBox}
        ${statusLine}${errorLine}
        <div class="steward-decision-actions">
          <button type="button" class="steward-primary" data-decision-act="approve" data-decision-key="${esc(key)}"${disabledAttr}>批准开工</button>
          <button type="button" data-decision-act="request_changes" data-decision-key="${esc(key)}"${disabledAttr}>要求修改</button>
          ${rejectOpen ? `<button type="button" data-decision-act="reject" data-decision-key="${esc(key)}"${disabledAttr}>取消方案</button>` : `<button type="button" data-decision-expand-reject="${esc(key)}"${disabledAttr}>填写意见 / 取消</button>`}
        </div>
      </article>`;
    }

    const rememberToggle = item.mandate?.state === 'tracking' && item.mergeable
      ? `<label class="steward-decision-remember"><input type="checkbox" data-decision-remember${this.ctx.decisionState.getRememberForMandate(key) ? ' checked' : ''}${disabledAttr}>记住为本次跟踪约定答案</label>`
      : '';

    if ((item.kind === 'question' || item.kind === 'child_question') && item.questions?.length) {
      const fakeApproval: StageApproval = {
        id: item.approvalId ?? key,
        tool: item.tool ?? 'question',
        detail: item.commandSummary,
        at: item.createdAt,
        status: 'pending',
        questions: item.questions,
      };
      const qHtml = questionCardHtml(fakeApproval, item.requester.label, this.ctx.decisionState.getQuestionDrafts(key), {
        disabledAttr,
        submitAttrs: `data-decision-act="allow" data-decision-key="${esc(key)}"`,
        skipAttrs: `data-decision-act="deny" data-decision-key="${esc(key)}"`,
      });
      return `<article class="steward-decision-card" data-patch-key="${esc(key)}" data-decision-key="${esc(key)}" data-decision-kind="${esc(item.kind)}">
        ${headerHtml}
        <dl class="steward-decision-meta">${metaRows}</dl>
        ${safetyHtml}
        ${qHtml}
        ${rememberToggle}
        ${statusLine}${errorLine}
      </article>`;
    }

    // Plain text question
    const textDraft = this.ctx.decisionState.getTextAnswer(key);
    return `<article class="steward-decision-card" data-patch-key="${esc(key)}" data-decision-key="${esc(key)}" data-decision-kind="text_question">
      ${headerHtml}
      <dl class="steward-decision-meta">${metaRows}</dl>
      <p class="steward-decision-question">${esc(item.commandSummary)}</p>
      <label class="sr" for="st-ans-${esc(key)}">回复原会话提问</label>
      <textarea id="st-ans-${esc(key)}" data-decision-text-answer rows="2" maxlength="4000" placeholder="直接回答此问题，送回原会话"${disabledAttr}>${esc(textDraft)}</textarea>
      ${rememberToggle}
      ${statusLine}${errorLine}
      <div class="steward-decision-actions">
        <button type="button" class="steward-primary" data-decision-act="answer" data-decision-key="${esc(key)}"${disabledAttr}>发送答复</button>
      </div>
    </article>`;
  }

  private renderGroupCard(group: StewardQuestionGroup): string {
    const stateKey = `group:${group.groupKey}`;
    const flight = this.ctx.decisionState.getFlight(stateKey);
    const err = this.ctx.decisionState.getError(stateKey);
    const locked = Boolean(flight) || !this.online;
    const disabledAttr = locked ? ' disabled' : '';
    let selected = this.batchTargetSelection.get(group.groupKey);
    if (!selected) {
      selected = new Set(group.items.map(i => i.identityKey));
      this.batchTargetSelection.set(group.groupKey, selected);
    }
    const targetsHtml = group.items.map(item => {
      const checked = selected!.has(item.identityKey);
      const tFlight = this.ctx.decisionState.getFlight(item.identityKey);
      const tDisabled = disabledAttr || Boolean(tFlight) || !item.actionable ? ' disabled' : '';
      return `<li><label><input type="checkbox" data-batch-group="${esc(group.groupKey)}" data-batch-target="${esc(item.identityKey)}"${checked ? ' checked' : ''}${tDisabled}><span>${esc(this.projectLabel(item.projectId, item.project))} · ${esc(item.title)}</span></label><button type="button" data-decision-source="${esc(item.workItemId)}">到原会话</button></li>`;
    }).join('');
    const hasTracked = group.items.some(i => selected!.has(i.identityKey) && i.mandate?.state === 'tracking');
    const rememberToggle = hasTracked
      ? `<label class="steward-decision-remember"><input type="checkbox" data-decision-remember${this.ctx.decisionState.getRememberForMandate(stateKey) ? ' checked' : ''}${disabledAttr}>记住为所选跟踪约定的已定答案（后续不再问）</label>`
      : '';

    const answerInputHtml = group.questionKind === 'structured_question' && group.questions?.length
      ? questionCardHtml({
        id: stateKey, tool: 'question', detail: group.topicLabel, at: group.items[0]!.createdAt, status: 'pending', questions: group.questions,
      }, `${group.items.length} 个会话`, this.ctx.decisionState.getQuestionDrafts(stateKey), {
        disabledAttr,
        submitAttrs: `data-decision-batch-submit="${esc(group.groupKey)}"`,
        skipAttrs: 'hidden',
      })
      : `<textarea data-decision-text-answer rows="2" maxlength="4000" placeholder="一次答复所选会话（分别校验并送达）"${disabledAttr}>${esc(this.ctx.decisionState.getTextAnswer(stateKey))}</textarea>
         <div class="steward-decision-actions"><button type="button" class="steward-primary" data-decision-batch-submit="${esc(group.groupKey)}"${disabledAttr}>一次答复所选会话（${selected.size}）</button></div>`;

    const statusLine = flight?.state === 'submitting'
      ? '<div class="steward-decision-status" data-decision-status role="status">正在逐项验证并送达…</div>'
      : flight?.state === 'succeeded_pending_removal'
        ? '<div class="steward-decision-status" data-decision-status role="status">已送出，等待会话刷新… <button type="button" data-decision-refresh>重新核对</button></div>'
        : '';
    const errorLine = err ? `<div class="steward-decision-error" data-decision-error role="alert">${esc(err.message)}</div>` : '';

    return `<article class="steward-decision-card" data-patch-key="${esc(stateKey)}" data-decision-key="${esc(stateKey)}" data-decision-kind="question_group">
      <div class="steward-decision-head">
        <div class="steward-decision-who">
          <strong>${group.items.length} 个会话在问同一问题 · 一次答复分别生效</strong>
          <span>仅合并普通询问，逐项验活、失效自动跳过</span>
        </div>
      </div>
      <p class="steward-decision-question">${esc(group.topicLabel)}</p>
      <ul class="steward-decision-targets">${targetsHtml}</ul>
      ${answerInputHtml}
      ${rememberToggle}
      ${statusLine}${errorLine}
    </article>`;
  }

  // patchHtml 不会覆盖脏 textarea.value；从共享草稿仓同步输入，确保原会话/透视续写立即回显到管家
  private syncFieldValues(force = false): void {
    const syncFieldValue = (el: HTMLTextAreaElement | HTMLInputElement | null, expected: string) => {
      if (el && (force || el !== document.activeElement) && el.value !== expected) el.value = expected;
    };
    const activeCard = this.ctx.host.querySelector<HTMLElement>('[data-decision-key]');
    const cardKey = activeCard?.dataset.decisionKey;
    if (!activeCard || !cardKey) return;
    syncFieldValue(activeCard.querySelector<HTMLTextAreaElement>('[data-decision-reject-note]'), this.ctx.decisionState.getRejectionNote(cardKey));
    syncFieldValue(activeCard.querySelector<HTMLTextAreaElement>('[data-decision-text-answer]'), this.ctx.decisionState.getTextAnswer(cardKey));
    const planDraft = this.ctx.decisionState.getPlanDraft(cardKey);
    if (planDraft) {
      syncFieldValue(activeCard.querySelector<HTMLTextAreaElement>('[data-collab-plan-note]'), planDraft.note);
      for (const inp of activeCard.querySelectorAll<HTMLInputElement>('[data-collab-plan-answer]')) {
        const qid = inp.dataset.collabPlanAnswer!;
        if (qid in planDraft.answers) syncFieldValue(inp, planDraft.answers[qid]!);
      }
    }
  }

  render(forceSyncFields = false): void {
    if (!this.ctx.enabled || !this.active || !this.stewardEnabled) {
      this.ctx.host.hidden = true;
      return;
    }
    const entries = this.entries();
    const deliveryHtml = this.renderDeliveryStrip(entries.length > 0);
    if (!entries.length && !deliveryHtml && !this.loadError) {
      this.ctx.host.hidden = true;
      if (this.lastHtml) {
        this.ctx.host.replaceChildren();
        this.lastHtml = '';
      }
      return;
    }

    // 保留当前聚焦的决定，不因其他会话产生新进展而抢走用户正在处理的项
    if (!entries.some(e => e.entryKey === this.selectedEntryKey)) {
      this.selectedEntryKey = entries[0]?.entryKey;
    }
    const current = entries.find(e => e.entryKey === this.selectedEntryKey);

    const tabsHtml = entries.length > 1
      ? `<div class="steward-decision-tabs" role="tablist" aria-label="其他待处理决定">${entries.map(entry => {
        const selected = entry.entryKey === current?.entryKey;
        const label = entry.kind === 'group'
          ? `合并询问 · ${entry.group.items.length} 项`
          : `${this.projectLabel(entry.item.projectId, entry.item.project)} · ${kindShortLabel[entry.item.kind]}`;
        return `<button type="button" role="tab" aria-selected="${selected}" class="${selected ? 'is-active' : ''}" data-decision-select="${esc(entry.entryKey)}">${esc(label)}</button>`;
      }).join('')}</div>`
      : '';

    const errBanner = this.loadError
      ? `<div class="steward-decision-status" role="status">${esc(this.loadError)} <button type="button" data-decision-refresh>重试</button></div>`
      : '';
    const loadingBanner = this.loading && !this.data
      ? '<div class="steward-decision-status" role="status">正在核对待处理决定详情…</div>'
      : '';
    const bodyHtml = current
      ? (current.kind === 'group' ? this.renderGroupCard(current.group) : this.renderItemCard(current.item))
      : '';

    const html = `${deliveryHtml}${errBanner}${loadingBanner}${tabsHtml}${bodyHtml}`;
    this.ctx.host.hidden = !html;
    if (html === this.lastHtml) {
      this.syncFieldValues(forceSyncFields);
      return;
    }

    // 保护当前输入框焦点与光标位置，后台刷新绝不打断输入
    const activeEl = document.activeElement as HTMLTextAreaElement | HTMLInputElement | null;
    const activeSelector = activeEl && this.ctx.host.contains(activeEl)
      ? activeEl.hasAttribute('data-decision-reject-note') ? '[data-decision-reject-note]'
        : activeEl.hasAttribute('data-decision-text-answer') ? '[data-decision-text-answer]'
          : activeEl.hasAttribute('data-collab-plan-note') ? '[data-collab-plan-note]'
            : activeEl.dataset.collabPlanAnswer ? `[data-collab-plan-answer="${globalThis.CSS?.escape ? globalThis.CSS.escape(activeEl.dataset.collabPlanAnswer) : activeEl.dataset.collabPlanAnswer}"]`
              : activeEl.hasAttribute('data-question-other') ? '[data-question-other]'
                : undefined
      : undefined;
    const selStart = activeSelector ? (activeEl?.selectionStart ?? null) : null;
    const selEnd = activeSelector ? (activeEl?.selectionEnd ?? null) : null;

    patchHtml(this.ctx.host, html);
    this.lastHtml = html;
    this.syncFieldValues(forceSyncFields);

    if (activeSelector) {
      const restored = this.ctx.host.querySelector<HTMLTextAreaElement | HTMLInputElement>(activeSelector);
      if (restored && !restored.disabled) {
        restored.focus({ preventScroll: true });
        if (selStart !== null && selEnd !== null && typeof restored.setSelectionRange === 'function') {
          try { restored.setSelectionRange(selStart, selEnd); } catch { /* ignore */ }
        }
      }
    }
  }
}
