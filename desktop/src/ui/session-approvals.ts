import { isActiveDelegationStatus, type CockpitItem, type DelegationPendingApproval, type DelegationRecord } from '../cockpit.js';
import type { WorkbenchDelegationTab } from '../workbench.js';
import type { StageApproval, UnifiedPermissionMode } from '../types.js';
import type { DecisionStateStore } from './decision-state.js';
import { esc } from './dom.js';
import { questionCardHtml, readQuestionDrafts, requestKey, type QuestionDraft } from './question-card.js';

type Draft = { expanded: boolean; message?: string; answers?: Map<string, QuestionDraft>; decisionKey?: string };

export function startKey(d: DelegationRecord): string {
  const t = d.task;
  return JSON.stringify(['start', d.parentStageId, d.parentAttempt, d.id, d.childStageId, d.targetAgentId,
    t?.revision, t?.runNo, t?.attemptNo]);
}

export function childRequestKey(a: DelegationPendingApproval): string {
  return requestKey(a.childStageId, a.childAttempt ?? 1, { id: a.approvalId, at: a.createdAt, questions: a.questions }, 'child');
}

export function turnPermission(engine: string, a: Pick<StageApproval, 'scope' | 'tool'>): boolean {
  return a.scope === 'turn' || (a.scope === undefined && engine === 'codex' && a.tool === '额外权限');
}

export function permissionLabel(engine: string, request: Pick<StageApproval, 'tool' | 'scope'>): string {
  if (turnPermission(engine, request)) return '允许本轮权限';
  if (engine === 'claude-code' || engine === 'agy' || (engine === 'codex' && ['运行命令', '修改文件', 'Bash'].includes(request.tool))) return '允许这一次';
  return '允许请求';
}

export function safetyReasons(hits: StageApproval['safetyHits']): string {
  return hits?.length ? `<div class="dlg-safety-hits" data-dlg-safety-hits>${hits.map(hit =>
    `<div class="dlg-safety-hit" data-safety-code="${esc(hit.code)}"><span class="dlg-safety-tag">红线拦截 · ${esc(hit.label)}</span><span class="dlg-safety-reason">${esc(hit.reason)}</span></div>`).join('')}</div>` : '';
}

export function approvalContext(worktree: string | undefined, engine: string, turn: boolean): string {
  return `${worktree ? `<p class="approval-context">会话工作区 · <bdi>${esc(worktree)}</bdi></p>` : ''}
    ${turn ? '<p class="setup-note">权限有效至当前轮次结束。</p>' : ''}
    ${engine !== 'claude-code' ? '<p class="setup-note" data-reject-note hidden>说明将记入介入记录；如需 Agent 看到，请再发一条消息。</p>' : ''}`;
}

export function stageCard(a: StageApproval, stage: string, attempt: number, engine: string, speaker: string,
  worktree: string | undefined, child: boolean, escalation?: UnifiedPermissionMode, decisionKey?: string): string {
  const surface = child ? 'child' : 'main';
  const key = requestKey(stage, attempt, a, surface);
  const attrs = (decision: string) => child
    ? `data-dlg-approve="${decision}" data-approval-id="${esc(a.id)}" data-child-stage-id="${esc(stage)}" data-child-attempt="${attempt}"`
    : `data-approval="${esc(a.id)}" data-decision="${decision}"`;
  if (a.questions?.length) return questionCardHtml(a, speaker, new Map(), {
    requestKey: key, decisionKey, surface, disabledAttr: '', submitAttrs: attrs('allow'), skipAttrs: attrs('deny'),
  });
  const turn = turnPermission(engine, a);
  const note = surface + '-' + key;
  return `<section class="watch-approval" data-request-key="${esc(key)}" data-approval-card="${esc(a.id)}"${decisionKey ? ` data-decision-key="${esc(decisionKey)}"` : ''}>
    <p class="watch-approval-title">${esc(speaker)} 请求${/^[A-Za-z]/.test(a.tool) ? '使用 ' : ''}${esc(a.tool)}</p>
    ${safetyReasons(a.safetyHits)}
    ${a.detail ? `<code aria-label="请求摘要">${esc(a.detail)}</code>` : ''}
    ${approvalContext(worktree, engine, turn)}
    <label class="sr" for="${esc(note)}">拒绝说明</label>
    <textarea id="${esc(note)}" hidden data-approval-message rows="2" maxlength="2000" placeholder="拒绝时说明原因"></textarea>
    <div class="plate-actions">
      <button type="button" class="btn-grease" ${attrs('allow')}>${permissionLabel(engine, a)}</button>
      ${escalation === 'default' ? `<button type="button" class="btn-line" ${attrs('allow')} data-escalate-mode="auto">允许并自动判断</button>` : ''}
      ${escalation === 'default' || escalation === 'auto' ? `<button type="button" class="btn-line" ${attrs('allow')} data-escalate-mode="bypassPermissions">允许并全量放开</button>` : ''}
      <button type="button" class="btn-line" ${attrs('deny')}>拒绝并说明…</button>
    </div></section>`;
}

function cardFor(el: HTMLElement): HTMLElement | null {
  return el.matches('[data-request-key]') ? el : el.querySelector<HTMLElement>('[data-request-key]');
}

/** Instance-local; never persist a draft (which may contain a secret answer) to browser storage. */
export class SessionApprovals {
  private drafts = new Map<string, Draft>();
  private templates = new WeakMap<HTMLElement, string>();
  private waiting = new Set<string>();
  // Child SSE can lead the parent. Remember identities, never a cached permission to act.
  private readonly childRequests = new Map<string, { stage: string; attempt: number; state: 'unseen' | 'projected' | 'withdrawn' }>();

  constructor(private readonly root: HTMLElement, private readonly decisionState?: DecisionStateStore) {}

  private cards(): HTMLElement[] {
    return [...this.root.querySelectorAll<HTMLElement>('[data-request-key]')];
  }

  isWithdrawn(key: string): boolean { return this.childRequests.get(key)?.state === 'withdrawn'; }

  // Record the transition on receipt, not on paint: the tab can close before the frame.
  // An initially empty or disconnected inspector says nothing about a parent-only request.
  observeChild(previous: CockpitItem | undefined, child: CockpitItem): void {
    const before = previous?.session.approvals;
    const after = child.session.approvals;
    if (!before?.length && !after.length) return;
    const { id: stage, attempts: attempt } = child.stage;
    if (previous?.stage.id === stage && previous.stage.attempts === attempt && before === after) return;
    const pending = new Set<string>();
    for (const a of after) {
      const key = requestKey(stage, attempt, a, 'child');
      if (a.status === 'pending') {
        pending.add(key);
        if (this.isWithdrawn(key)) this.childRequests.delete(key);
      } else this.childRequests.set(key, { stage, attempt, state: 'withdrawn' });
    }
    if (previous?.stage.id !== stage) return;
    for (const a of previous.session.approvals) if (a.status === 'pending') {
      const key = requestKey(stage, previous.stage.attempts, a, 'child');
      if (!pending.has(key)) this.childRequests.set(key, { stage, attempt: previous.stage.attempts, state: 'withdrawn' });
    }
  }

  prune(item: CockpitItem, tab?: WorkbenchDelegationTab): void {
    const child = tab?.item;
    if (!this.waiting.size && !this.drafts.size && !this.childRequests.size && !child?.session.approvals.length) return;
    const keys = new Set<string>();
    for (const a of item.session.approvals) if (a.status === 'pending')
      keys.add(requestKey(item.stage.id, item.stage.attempts, a, 'main'));
    const collaboration = item.session.collaboration;
    for (const a of collaboration?.pendingApprovals ?? []) keys.add(childRequestKey(a));
    for (const d of collaboration?.delegations ?? []) if (d.startApprovalStatus === 'pending') keys.add(startKey(d));

    const live = new Set<string>();
    if (child) {
      const { id: stage, attempts: attempt } = child.stage;
      for (const a of child.session.approvals) if (a.status === 'pending') {
        const key = requestKey(stage, attempt, a, 'child');
        live.add(key);
        if (!this.childRequests.has(key)) this.childRequests.set(key, { stage, attempt, state: 'unseen' });
      }
    }
    for (const [key, request] of this.childRequests) {
      const active = collaboration?.delegations.some(d => d.childStageId === request.stage && isActiveDelegationStatus(d.status)
        && d.parentStageId === item.stage.id && d.parentAttempt === item.stage.attempts);
      if (request.state === 'withdrawn') {
        // A delayed parent projection cannot revive a resolved card or its draft.
        if (!keys.delete(key) && !active) this.childRequests.delete(key);
        continue;
      }
      if (keys.has(key)) request.state = 'projected';
      if (live.has(key)) {
        keys.add(key);
        continue;
      }
      // Closing a tab is not a withdrawal. Only bridge the gap until the parent has
      // seen the request, and never carry state past a withdrawal, retry or reassignment.
      const awaitingParent = request.state === 'unseen' && child?.stage.id !== request.stage && active
        && !collaboration?.pendingApprovals?.some(a => a.childStageId === request.stage && (a.childAttempt ?? 1) > request.attempt);
      if (awaitingParent) keys.add(key);
      else this.childRequests.delete(key);
    }
    for (const [key, draft] of this.drafts) {
      if (!keys.has(key)) {
        if (draft.decisionKey) this.decisionState?.clearDraft(draft.decisionKey, false);
        this.drafts.delete(key);
      }
    }
    for (const key of this.waiting) if (!keys.has(key)) this.waiting.delete(key);
  }

  private save(card: HTMLElement): void {
    const message = card.querySelector<HTMLTextAreaElement>('[data-approval-message]');
    const dKey = card.dataset.decisionKey ?? card.closest<HTMLElement>('[data-decision-key]')?.dataset.decisionKey;
    this.drafts.set(card.dataset.requestKey!, {
      expanded: !!message && !message.hidden,
      message: message?.value,
      answers: card.hasAttribute('data-question-card') ? readQuestionDrafts(card) : undefined,
      ...(dKey ? { decisionKey: dKey } : {}),
    });
  }

  detachChild(host: HTMLElement): void {
    for (const card of host.querySelectorAll<HTMLElement>('[data-request-key]')) this.save(card);
    host.replaceChildren();
    delete host.dataset.approvalsKey;
  }

  private applyRejectionExpanded(card: HTMLElement, message: HTMLTextAreaElement, expanded: boolean): void {
    message.hidden = !expanded;
    const note = card.querySelector<HTMLElement>('[data-reject-note]');
    if (note) note.hidden = !expanded;
    const button = card.querySelector<HTMLButtonElement>('[data-decision="deny"],[data-dlg-approve="deny"],[data-dlg-start-approve="deny"]');
    if (button) {
      button.textContent = expanded ? '确认拒绝' : '拒绝并说明…';
      button.setAttribute('aria-expanded', String(expanded));
      let cancel = card.querySelector<HTMLButtonElement>('[data-cancel-rejection]');
      if (expanded && !cancel) {
        cancel = card.ownerDocument.createElement('button');
        cancel.type = 'button';
        cancel.className = 'btn-line';
        cancel.setAttribute('data-cancel-rejection', '');
        cancel.textContent = '取消';
        button.after(cancel);
      }
      if (cancel) cancel.hidden = !expanded;
    }
  }

  private restore(card: HTMLElement): void {
    const draft = this.drafts.get(card.dataset.requestKey!);
    if (!draft) return;
    const message = card.querySelector<HTMLTextAreaElement>('[data-approval-message]');
    if (message) {
      if (message.value !== draft.message) message.value = draft.message ?? '';
      this.applyRejectionExpanded(card, message, draft.expanded);
    }
    for (const field of card.querySelectorAll<HTMLElement>('[data-question]')) {
      const value = draft.answers?.get(field.dataset.question!);
      if (!value) continue;
      for (const option of field.querySelectorAll<HTMLInputElement>('[data-question-choice]')) option.checked = option.value === value.choice;
      const other = field.querySelector<HTMLInputElement>('[data-question-other]');
      if (other && other.value !== value.other) other.value = value.other ?? '';
    }
  }

  private syncFromDecisionState(host: HTMLElement): void {
    if (!this.decisionState) return;
    for (const card of host.querySelectorAll<HTMLElement>('[data-request-key]')) {
      const dKey = card.dataset.decisionKey ?? card.closest<HTMLElement>('[data-decision-key]')?.dataset.decisionKey;
      if (!dKey) continue;
      const reqKey = card.dataset.requestKey!;
      const message = card.querySelector<HTMLTextAreaElement>('[data-approval-message]');
      if (message && (this.decisionState.hasRejectionNote(dKey) || this.decisionState.isRejectionExpanded(dKey))) {
        if (card.ownerDocument.activeElement !== message) {
          if (this.decisionState.hasRejectionNote(dKey)) {
            const note = this.decisionState.getRejectionNote(dKey);
            if (message.value !== note) message.value = note;
          }
          this.applyRejectionExpanded(card, message, this.decisionState.isRejectionExpanded(dKey));
          const prev = this.drafts.get(reqKey);
          this.drafts.set(reqKey, {
            ...(prev ?? { expanded: false }),
            expanded: !message.hidden,
            message: message.value,
            decisionKey: dKey,
          });
        }
      }
      if (card.hasAttribute('data-question-card') && this.decisionState.hasQuestionDrafts(dKey)) {
        const answers = this.decisionState.getQuestionDrafts(dKey);
        for (const field of card.querySelectorAll<HTMLElement>('[data-question]')) {
          const value = answers.get(field.dataset.question!);
          for (const option of field.querySelectorAll<HTMLInputElement>('[data-question-choice]')) {
            option.checked = Boolean(value && option.value === value.choice);
          }
          const other = field.querySelector<HTMLInputElement>('[data-question-other]');
          if (other && card.ownerDocument.activeElement !== other) {
            const nextVal = value?.other ?? '';
            if (other.value !== nextVal) other.value = nextVal;
          }
        }
        const prev = this.drafts.get(reqKey);
        this.drafts.set(reqKey, { ...(prev ?? { expanded: false }), answers, decisionKey: dKey });
      }
    }
  }

  input(target: HTMLElement): void {
    const card = target.closest<HTMLElement>('[data-request-key]');
    if (!card) return;
    this.save(card);
    for (const other of this.cards()) if (other !== card && other.dataset.requestKey === card.dataset.requestKey) this.restore(other);
  }

  expandRejection(target: HTMLElement): boolean {
    const card = target.closest<HTMLElement>('[data-request-key]');
    const message = card?.querySelector<HTMLTextAreaElement>('[data-approval-message]');
    if (!card || !message?.hidden) return false;
    message.hidden = false;
    this.input(message);
    const dKey = card.dataset.decisionKey ?? card.closest<HTMLElement>('[data-decision-key]')?.dataset.decisionKey;
    if (dKey) this.decisionState?.setRejectionExpanded(dKey, true, false);
    this.restore(card);
    message.focus();
    return true;
  }

  cancelRejection(target: HTMLElement): void {
    const card = target.closest<HTMLElement>('[data-request-key]');
    const message = card?.querySelector<HTMLTextAreaElement>('[data-approval-message]');
    if (!card || !message) return;
    message.hidden = true;
    this.input(message);
    const dKey = card.dataset.decisionKey ?? card.closest<HTMLElement>('[data-decision-key]')?.dataset.decisionKey;
    if (dKey) this.decisionState?.setRejectionExpanded(dKey, false, false);
    this.restore(card);
    card.querySelector<HTMLButtonElement>('[aria-expanded="false"]')?.focus({ preventScroll: true });
  }

  // Preserve a live composition and selection when another request is inserted or removed.
  render(host: HTMLElement, html: string, disabled: boolean): void {
    const template = host.ownerDocument.createElement('template');
    template.innerHTML = html;
    const group = template.content.querySelector<HTMLElement>('[data-wb-dlg-approvals]');
    if (group) {
      let mounted = host.querySelector<HTMLElement>('[data-wb-dlg-approvals]');
      if (!mounted) {
        mounted = group.cloneNode(false) as HTMLElement;
        host.replaceChildren(mounted);
      }
      host = mounted;
      template.content.replaceChildren(...Array.from(group.children));
    }
    const old = new Map<string, HTMLElement>();
    for (const el of Array.from(host.children) as HTMLElement[]) {
      const card = cardFor(el);
      if (card) { this.save(card); old.set(card.dataset.requestKey!, el); }
    }
    const desired = Array.from(template.content.children, child => {
      const el = child as HTMLElement;
      const card = cardFor(el);
      if (!card) return el;
      const key = card.dataset.requestKey!;
      const previous = old.get(key);
      const signature = el.outerHTML;
      if (previous && this.templates.get(previous) === signature) return previous;
      this.templates.set(el, signature);
      this.restore(card);
      return el;
    });
    const keep = new Set(desired);
    for (const child of Array.from(host.children)) if (!keep.has(child as HTMLElement)) child.remove();
    for (const [index, el] of desired.entries()) {
      if (host.children[index] !== el) host.insertBefore(el, host.children[index] ?? null);
    }
    this.syncDisabled(host, disabled);
  }

  syncDisabled(host: HTMLElement, disabled: boolean): void {
    this.syncFromDecisionState(host);
    for (const card of host.querySelectorAll<HTMLElement>('[data-request-key]')) {
      const dKey = card.dataset.decisionKey ?? card.closest<HTMLElement>('[data-decision-key]')?.dataset.decisionKey;
      const flight = dKey ? this.decisionState?.getFlight(dKey) : undefined;
      const localWaiting = this.waiting.has(card.dataset.requestKey!);
      const waiting = localWaiting || Boolean(flight);
      for (const input of card.querySelectorAll<HTMLInputElement | HTMLButtonElement>('button,input,textarea')) {
        if (!input.hasAttribute('data-dlg-open')) input.disabled = disabled || waiting;
      }
      const showAwaiting = localWaiting || flight?.state === 'succeeded_pending_removal';
      const existingNotice = card.querySelector('[data-awaiting-decision]');
      if (showAwaiting && !existingNotice) {
        const notice = card.ownerDocument.createElement('span');
        notice.setAttribute('data-awaiting-decision', '');
        notice.setAttribute('role', 'status');
        notice.textContent = '已提交，等待确认';
        card.append(notice);
      } else if (!showAwaiting && existingNotice) {
        existingNotice.remove();
      }
    }
  }

  syncStartButtons(item: CockpitItem): void {
    if (!this.waiting.size) return;
    for (const button of this.root.querySelectorAll<HTMLButtonElement>('[data-cv-command="approve"],[data-cv-command="deny"]')) {
      const delegation = item.session.collaboration?.delegations.find(d => d.id === button.dataset.dlgId);
      if (delegation && this.waiting.has(startKey(delegation))) {
        button.disabled = true;
        if (button.dataset.cvCommand === 'approve') button.textContent = '等待确认';
      }
    }
  }

  submitted(key: string): void { this.waiting.add(key); }
  isWaiting(key: string): boolean { return this.waiting.has(key); }
}
