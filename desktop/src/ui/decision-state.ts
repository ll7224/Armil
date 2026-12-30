/**
 * 跨视图共享的原生决策状态仓（ST-05）：
 * - 由 CockpitApp 按当前主机（hostId）持有，切主机、鉴权失效或卸载时整仓清零；
 * - 管家决策栏、原会话审批槽与右侧子会话透视共用同一份草稿（拒绝理由、结构化提问、文本回复、方案答复）
 *   与单请求在途锁（submitting / succeeded_pending_removal），任一端提交中或成功待移除均禁止重复发送；
 * - 严格按规范请求身份键（DecisionRequestKey）隔离：切主机、改派、同号新尝试、方案升版自动令旧键失效；
 * - 仅在收到权威非 partial/非 checking 快照确认消失时释放 succeeded_pending_removal，绝不在断线或局部加载时提前释放。
 */
import type { PlanApprovalDraft } from './collaboration-lifecycle.js';
import type { QuestionDraft } from './question-card.js';

export interface SharedDecisionDraft {
  rejectionNote?: string;
  rejectionExpanded?: boolean;
  questionAnswers?: Map<string, QuestionDraft>;
  textAnswer?: string;
  planDraft?: PlanApprovalDraft;
  rememberForMandate?: boolean;
}

export interface SharedDecisionFlight {
  state: 'submitting' | 'succeeded_pending_removal';
  action: string;
  startedAt: number;
  workItemId?: string;
  persistent?: boolean;
  queued?: boolean;
}

export interface SharedDecisionError {
  message: string;
  stale?: boolean;
  at: number;
}

export function parentApprovalKey(stageId: string, attempt: number, approvalId: string, isQuestion: boolean): string {
  return `${isQuestion ? 'question' : 'approval'}:${stageId}:${attempt}:${approvalId}`;
}

export function childApprovalKey(
  delegationId: string,
  childStageId: string,
  childAttempt: number,
  approvalId: string,
  isQuestion: boolean,
  v3?: { revision: number; runNo: number; attemptNo: number },
): string {
  return `${isQuestion ? 'child_question' : 'child_approval'}:${delegationId}:${childStageId}:${childAttempt}:${approvalId}:${v3?.revision ?? 0}:${v3?.runNo ?? 0}:${v3?.attemptNo ?? 0}`;
}

export function delegationStartKey(
  delegationId: string,
  v3?: { revision: number; runNo: number; attemptNo: number },
): string {
  return `delegation_start:${delegationId}:${v3 ? v3.revision : 'legacy'}:${v3?.runNo ?? 0}:${v3?.attemptNo ?? 0}`;
}

export function planDecisionKey(stageId: string, chainId: string, planVersion: number): string {
  return `plan:${stageId}:${chainId}:v${planVersion}`;
}

export function textQuestionKey(stageId: string, attempt: number, roundNumber: number): string {
  return `text_question:${stageId}:${attempt}:${roundNumber}`;
}

export class DecisionStateStore {
  private hostId: string;
  private readonly drafts = new Map<string, SharedDecisionDraft>();
  private readonly flights = new Map<string, SharedDecisionFlight>();
  private readonly errors = new Map<string, SharedDecisionError>();
  private readonly listeners = new Set<() => void>();
  private version = 0;

  constructor(initialHostId = '') {
    this.hostId = initialHostId;
  }

  get currentHostId(): string { return this.hostId; }
  get revision(): number { return this.version; }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  private emit(): void {
    this.version++;
    for (const listener of [...this.listeners]) listener();
  }

  /** 首次获知本机 hostId 时直接绑定；若已绑定其他主机，立刻整仓清零并切换。 */
  bindHost(nextHostId: string): void {
    if (!nextHostId) return;
    if (!this.hostId) {
      this.hostId = nextHostId;
      return;
    }
    if (this.hostId !== nextHostId) this.resetForHost(nextHostId);
  }

  /** 切换主机、连接失效或释放控制器时彻底清空旧主机草稿与锁，防止跨主机串用。 */
  resetForHost(nextHostId: string): void {
    if (nextHostId === this.hostId && !this.drafts.size && !this.flights.size && !this.errors.size) return;
    this.hostId = nextHostId;
    this.drafts.clear();
    this.flights.clear();
    this.errors.clear();
    this.emit();
  }

  getDraft(key: string): SharedDecisionDraft | undefined {
    return this.drafts.get(key);
  }

  hasRejectionNote(key: string): boolean {
    return this.drafts.get(key)?.rejectionNote !== undefined;
  }

  getRejectionNote(key: string): string {
    return this.drafts.get(key)?.rejectionNote ?? '';
  }

  isRejectionExpanded(key: string): boolean {
    const d = this.drafts.get(key);
    return Boolean(d?.rejectionExpanded || d?.rejectionNote?.length);
  }

  setRejectionNote(key: string, note: string, notify = true): void {
    const prev = this.drafts.get(key);
    if (prev && prev.rejectionNote === note) return;
    const next: SharedDecisionDraft = { ...(prev ?? {}), rejectionNote: note, ...(note ? { rejectionExpanded: true } : {}) };
    this.drafts.set(key, next);
    if (notify) this.emit();
  }

  setRejectionExpanded(key: string, expanded: boolean, notify = true): void {
    const prev = this.drafts.get(key) ?? {};
    if (Boolean(prev.rejectionExpanded) === expanded) return;
    this.drafts.set(key, { ...prev, rejectionExpanded: expanded });
    if (notify) this.emit();
  }

  clearDraft(key: string, notify = true): void {
    if (this.drafts.delete(key) && notify) this.emit();
  }

  hasQuestionDrafts(key: string): boolean {
    return this.drafts.get(key)?.questionAnswers !== undefined;
  }

  getQuestionDrafts(key: string): Map<string, QuestionDraft> {
    const existing = this.drafts.get(key)?.questionAnswers;
    return existing ? new Map([...existing.entries()].map(([k, v]) => [k, { ...v }])) : new Map();
  }

  setQuestionDrafts(key: string, answers: ReadonlyMap<string, QuestionDraft>, notify = true): void {
    const prev = this.drafts.get(key) ?? {};
    const copy = new Map([...answers.entries()].map(([k, v]) => [k, { ...v }]));
    this.drafts.set(key, { ...prev, questionAnswers: copy });
    if (notify) this.emit();
  }

  getTextAnswer(key: string): string {
    return this.drafts.get(key)?.textAnswer ?? '';
  }

  setTextAnswer(key: string, text: string, notify = true): void {
    const prev = this.drafts.get(key) ?? {};
    if ((prev.textAnswer ?? '') === text) return;
    this.drafts.set(key, { ...prev, textAnswer: text });
    if (notify) this.emit();
  }

  getPlanDraft(key: string): PlanApprovalDraft | undefined {
    const p = this.drafts.get(key)?.planDraft;
    return p ? { answers: { ...p.answers }, note: p.note } : undefined;
  }

  setPlanDraft(key: string, draft: PlanApprovalDraft, notify = true): void {
    const prev = this.drafts.get(key) ?? {};
    this.drafts.set(key, { ...prev, planDraft: { answers: { ...draft.answers }, note: draft.note } });
    if (notify) this.emit();
  }

  getRememberForMandate(key: string): boolean {
    return Boolean(this.drafts.get(key)?.rememberForMandate);
  }

  setRememberForMandate(key: string, checked: boolean): void {
    const prev = this.drafts.get(key) ?? {};
    if (Boolean(prev.rememberForMandate) === checked) return;
    this.drafts.set(key, { ...prev, rememberForMandate: checked });
    this.emit();
  }

  getFlight(key: string): SharedDecisionFlight | undefined {
    return this.flights.get(key);
  }

  isLocked(key: string): boolean {
    return this.flights.has(key);
  }

  getError(key: string): SharedDecisionError | undefined {
    return this.errors.get(key);
  }

  clearError(key: string): void {
    if (this.errors.delete(key)) this.emit();
  }

  beginSubmit(key: string, action: string, workItemId?: string): boolean {
    if (this.flights.has(key)) return false;
    this.flights.set(key, { state: 'submitting', action, startedAt: Date.now(), ...(workItemId ? { workItemId } : {}) });
    this.errors.delete(key);
    this.emit();
    return true;
  }

  /** 批量部分成功或已取消勾选时直接释放分组外层在途锁，按需决定是否清空分组草稿。 */
  releaseSubmit(key: string, clearDraft = false): void {
    const hadFlight = this.flights.delete(key);
    const hadDraft = clearDraft ? this.drafts.delete(key) : false;
    if (hadFlight || hadDraft) this.emit();
  }

  markSucceeded(key: string, opts?: { persistent?: boolean; queued?: boolean; workItemId?: string }): void {
    const prev = this.flights.get(key);
    const workItemId = opts?.workItemId ?? prev?.workItemId;
    this.flights.set(key, {
      state: 'succeeded_pending_removal',
      action: prev?.action ?? 'submit',
      startedAt: prev?.startedAt ?? Date.now(),
      ...(workItemId ? { workItemId } : {}),
      ...(opts?.persistent ? { persistent: true } : {}),
      ...(opts?.queued ? { queued: true } : {}),
    });
    this.drafts.delete(key);
    this.errors.delete(key);
    this.emit();
  }

  /** 失败时仅释放该请求的提交锁，保留草稿并记录未送出说明，绝不自动重放。 */
  markFailed(key: string, message: string, opts?: { stale?: boolean }): void {
    this.flights.delete(key);
    this.errors.set(key, { message, ...(opts?.stale ? { stale: true } : {}), at: Date.now() });
    this.emit();
  }

  /** 仅在权威快照中确认某键已消失时才释放成功待移除锁；局部失败时仅冻结受影响的 workItemId，不因无关会话故障全局锁死。 */
  reconcilePendingKeys(
    authoritativePendingKeys: ReadonlySet<string>,
    opts: { partial?: boolean; checking?: boolean; incompleteWorkItemIds?: readonly string[] },
  ): void {
    if (opts.checking) return;
    if (opts.partial && !opts.incompleteWorkItemIds) return;
    const incompleteSet = opts.partial && opts.incompleteWorkItemIds ? new Set(opts.incompleteWorkItemIds) : undefined;
    let changed = false;
    for (const [key, flight] of this.flights) {
      if (flight.state !== 'succeeded_pending_removal' || authoritativePendingKeys.has(key)) continue;
      if (incompleteSet && (!flight.workItemId || incompleteSet.has(flight.workItemId))) continue;
      this.flights.delete(key);
      this.errors.delete(key);
      changed = true;
    }
    if (changed) this.emit();
  }

  /** 针对单个已加载完整详情的会话，对账属于该会话的已解决键。 */
  reconcileScopedKeys(authoritativeKeys: ReadonlySet<string>, belongsToScope: (key: string) => boolean): void {
    let changed = false;
    for (const [key, flight] of this.flights) {
      if (flight.state === 'succeeded_pending_removal' && belongsToScope(key) && !authoritativeKeys.has(key)) {
        this.flights.delete(key);
        this.errors.delete(key);
        changed = true;
      }
    }
    if (changed) this.emit();
  }
}
