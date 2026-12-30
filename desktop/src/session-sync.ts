/**
 * 桌面端驾驶舱会话同步与单调对账状态机（S2）。
 *
 * 职责：
 * 1. 在整个 tracker 维度维护全局 `currentEpoch` / `epochGen` 与已退役 `retiredEpochs`：
 *    - 仅在从已确认 `currentEpoch` 切换到合法新核心时退役旧 epoch，绝不对来源不明的重叠在途响应做永久误退役；
 *    - 整份快照先在顶层统一裁决 epoch，再处理各条目，彻底杜绝跨会话迟到 GET 反向退役正在工作的新核心；
 *    - 后台 `summaryOnly` 条目同样登记 `observedAttempt` / `observedAsOf` 水位，防止旧预取污染新缓存；
 * 2. 管理激活会话 SSE 流独占期（仅在基线有效且被接纳后才确认独占，失配或拒绝时立即释放）；
 * 3. 流独占只保护增量依赖的活跃轮基线，仍允许非陈旧 GET 合并 `workspace`（完整 GET 权威清除已移除可选字段）与历史轮 `intervention`；
 * 4. 保护 `refresh()` / 预取 / 翻页 / `focusTask` / `openTerminal` 绝不用 `summaryOnly`、过渡态或旧版本覆盖 `sessionLru` 或活跃会话；
 * 5. 水合保留新摘要已确认的待发消息与实时排队条；统一解析空态 / 加载态 / 加载失败态与结构化截断判定。
 */
import type { CockpitItem, CockpitSnapshot, SessionAsOf, SessionInput, SessionStep } from './cockpit.js';

export type SessionUpdateSource = 'stream_snapshot' | 'stream_patch' | 'detail' | 'refresh';
export type SessionEmptyViewState = 'empty' | 'loading' | 'load_error' | 'ready';

const SERVER_TRUNCATED_OUTPUT_RE = /…\[输出过长已截断，[^\]]*完整日志保存在磁盘\]/;
const LEGACY_TRUNCATION_MIN_LENGTH = 64 * 1024;

/** 判断步骤输出是否已由服务端回放层截断：优先信任结构化 `outputTruncated`，旧核心再按长度+标记退回 */
export function isServerTruncatedStepOutput(stepOrOutput?: Pick<SessionStep, 'output' | 'outputTruncated'> | string): boolean {
  if (typeof stepOrOutput === 'string') {
    return stepOrOutput.length >= LEGACY_TRUNCATION_MIN_LENGTH && SERVER_TRUNCATED_OUTPUT_RE.test(stepOrOutput);
  }
  if (!stepOrOutput) return false;
  if (stepOrOutput.outputTruncated === true) return true;
  if (stepOrOutput.outputTruncated === false) return false;
  const output = stepOrOutput.output;
  return typeof output === 'string' && output.length >= LEGACY_TRUNCATION_MIN_LENGTH && SERVER_TRUNCATED_OUTPUT_RE.test(output);
}

/**
 * 比较两个服务端采集时序 `asOf`：
 * - `incoming.epoch` 已在 `retiredEpochs` 中（来自已重启的旧核心实例）→ `'older'`；
 * - 任一方缺失（旧核心）→ `'unknown'`；
 * - `epoch` 不同 → `'newer'`；
 * - 同 `epoch` 按 `seq` 严格比较。
 */
export function compareSessionAsOf(
  incoming?: SessionAsOf,
  current?: SessionAsOf,
  retiredEpochs?: ReadonlySet<string>,
): 'newer' | 'older' | 'equal' | 'unknown' {
  if (!incoming) return 'unknown';
  if (retiredEpochs?.has(incoming.epoch)) return 'older';
  if (!current) return 'unknown';
  if (incoming.epoch !== current.epoch) return 'newer';
  if (incoming.seq > current.seq) return 'newer';
  if (incoming.seq < current.seq) return 'older';
  return 'equal';
}

export interface HydrateSelectResult {
  item: CockpitItem;
  /** true 表示跨 attempt 休眠唤醒时临时借用了旧 attempt 的 rounds/history，绝不可写回 sessionLru */
  transitional: boolean;
}

/** 合并同 attempt 热摘要中的新待发消息，确保热摘要已完成精确 ID 消重后切回不会隐藏已确认消息 */
function mergeHydratedPendingInputs(cachedPending: readonly SessionInput[], summaryPending: readonly SessionInput[]): SessionInput[] {
  if (!summaryPending.length) return [...cachedPending];
  if (!cachedPending.length) return [...summaryPending];
  const merged = [...cachedPending];
  const seenClientIds = new Set(cachedPending.map(i => i.clientMessageId).filter((id): id is string => Boolean(id)));
  const seenSeqs = new Set(cachedPending.map(i => i.seq));
  for (const inp of summaryPending) {
    if (inp.clientMessageId && seenClientIds.has(inp.clientMessageId)) continue;
    if (!inp.clientMessageId && seenSeqs.has(inp.seq)) continue;
    merged.push(inp);
    if (inp.clientMessageId) seenClientIds.add(inp.clientMessageId);
    seenSeqs.add(inp.seq);
  }
  return merged;
}

/**
 * 切换选中会话时基于 `sessionLru` 的安全水合：
 * - 同 attempt 且服务端列表为 `summaryOnly`：沿用缓存完整正文，**不**用侧栏兜底 `state`
 *   覆盖缓存状态，也不抹除缓存中的 `fault` / `resume`，但合入热摘要已确认的新 `pendingInputs`、`queuedInputs`、`queuePausedReason`；
 * - 跨 attempt 休眠唤醒（`resumedFrom !== undefined` 且 `target.stage.attempts > cached.stage.attempts`）：
 *   仅借用 `rounds` 与 `history` 过渡展示，清空旧审批与旧待发输入（保留新 attempt 摘要自带的 `pendingInputs`/`queuedInputs`），
 *   保留 `summaryOnly: true` 且标为 `transitional`；
 * - 非续接的全新重启（无 `resumedFrom`）：绝不借用旧链轮次。
 */
export function hydrateSessionOnSelect(target: CockpitItem, cached?: CockpitItem): HydrateSelectResult {
  if (!cached || cached.session.summaryOnly) {
    return { item: target, transitional: false };
  }
  if (cached.stage.attempts === target.stage.attempts) {
    if (!target.session.summaryOnly) {
      return { item: target, transitional: false };
    }
    const mergedPending = mergeHydratedPendingInputs(cached.session.pendingInputs, target.session.pendingInputs);
    const hydratedSession = {
      ...cached.session,
      pendingInputs: mergedPending,
      ...(target.session.queuedInputs?.length ? { queuedInputs: target.session.queuedInputs } : {}),
      ...(target.session.queuePausedReason !== undefined ? { queuePausedReason: target.session.queuePausedReason } : {}),
      ...(cached.session.collaboration === undefined && target.session.collaboration !== undefined
        ? { collaboration: target.session.collaboration }
        : {}),
    };
    return {
      item: {
        ...target,
        session: hydratedSession,
        ...(cached.asOf ? { asOf: cached.asOf } : {}),
      },
      transitional: false,
    };
  }
  if (
    target.session.summaryOnly
    && target.stage.attempts > cached.stage.attempts
    && target.stage.resumedFrom !== undefined
  ) {
    return {
      item: {
        ...target,
        session: {
          ...target.session,
          rounds: cached.session.rounds,
          ...(cached.session.history ? { history: cached.session.history } : {}),
          approvals: [],
          // 绝不带入旧 attempt 的待发消息；若新 attempt 的热摘要已带回新待发/排队消息则原样保留
          pendingInputs: [...target.session.pendingInputs],
          ...(target.session.queuedInputs?.length ? { queuedInputs: target.session.queuedInputs } : {}),
          ...(target.session.queuePausedReason !== undefined ? { queuePausedReason: target.session.queuePausedReason } : {}),
          summaryOnly: true,
        },
      },
      transitional: true,
    };
  }
  return { item: target, transitional: false };
}

/**
 * 解析会话日志区的空态 / 加载态 / 加载失败态：
 * - `attempts === 0`（刚新建尚未有执行记录）直接视为 `'empty'`（「正在准备会话与第一轮输入…」）；
 * - `attempts > 0` 且仍为 `summaryOnly` 且无可见轮次时，无论是否存在乐观待发气泡均展示加载态或失败重试态；
 * - 仅完整快照（`!summaryOnly`）确认 0 轮且无待发输入时才显示 `'empty'`。
 */
export function resolveSessionEmptyViewState(
  item: CockpitItem,
  opts: { visibleRoundCount: number; pendingInputCount: number; detailError?: string },
): SessionEmptyViewState {
  if (opts.visibleRoundCount > 0) return 'ready';
  if (item.stage.attempts === 0) {
    return opts.pendingInputCount > 0 ? 'ready' : 'empty';
  }
  if (item.session.summaryOnly) {
    return opts.detailError ? 'load_error' : 'loading';
  }
  return opts.pendingInputCount > 0 ? 'ready' : 'empty';
}

/**
 * 在激活流独占会话正文期间，安全地将非陈旧 GET 带回的非增量基线字段合并到本地会话，
 * 避免 `workspace.changeStatus`、工作区变动与已落定历史轮的 `intervention` 分类更正被流独占冻结，
 * 同时保持活跃轮 `steps` / `text` / `output` 原引用不变，绝不破坏 `session.patch` 增量基线。
 * - 当 GET 为完整快照（`!incoming.session.summaryOnly`）时，以权威方式替换 `workspace`（支持清除已移除的 `pinned`/`hookError` 等可选字段）；
 * - 当 GET 为轻量摘要时，仅做增量补全不抹除已有字段。
 */
function mergeStreamOwnedOverlays(currentLocal: CockpitItem, incoming: CockpitItem): CockpitItem {
  const localSession = currentLocal.session;
  const incomingSession = incoming.session;
  let nextWorkspace = localSession.workspace;
  if (incomingSession.workspace) {
    if (!incomingSession.summaryOnly) {
      nextWorkspace = {
        ...incomingSession.workspace,
        ...(incomingSession.workspace.changeStatus === undefined && localSession.workspace?.changeStatus !== undefined
          ? { changeStatus: localSession.workspace.changeStatus }
          : {}),
      };
    } else {
      nextWorkspace = localSession.workspace
        ? {
          ...localSession.workspace,
          ...(incomingSession.workspace.changeStatus !== undefined ? { changeStatus: incomingSession.workspace.changeStatus } : {}),
          ...(incomingSession.workspace.state !== undefined ? { state: incomingSession.workspace.state } : {}),
          ...(incomingSession.workspace.branch !== undefined ? { branch: incomingSession.workspace.branch } : {}),
          ...(incomingSession.workspace.userBranch !== undefined ? { userBranch: incomingSession.workspace.userBranch } : {}),
          ...(incomingSession.workspace.pinned !== undefined ? { pinned: incomingSession.workspace.pinned } : {}),
          ...(incomingSession.workspace.appliedAt !== undefined ? { appliedAt: incomingSession.workspace.appliedAt } : {}),
          ...(incomingSession.workspace.appliedToHead !== undefined ? { appliedToHead: incomingSession.workspace.appliedToHead } : {}),
          ...(incomingSession.workspace.hasArchivedSnapshot !== undefined ? { hasArchivedSnapshot: incomingSession.workspace.hasArchivedSnapshot } : {}),
          ...(incomingSession.workspace.archiveDirty !== undefined ? { archiveDirty: incomingSession.workspace.archiveDirty } : {}),
          ...(incomingSession.workspace.archiveUnmergedCommits !== undefined ? { archiveUnmergedCommits: incomingSession.workspace.archiveUnmergedCommits } : {}),
          ...(incomingSession.workspace.hookError !== undefined ? { hookError: incomingSession.workspace.hookError } : {}),
        }
        : incomingSession.workspace;
    }
  }

  let nextRounds = localSession.rounds;
  if (!incomingSession.summaryOnly && incomingSession.rounds.length > 0 && localSession.rounds.length > 0) {
    const incomingByNumber = new Map(incomingSession.rounds.map(round => [round.number, round]));
    let roundsChanged = false;
    const mapped = localSession.rounds.map(round => {
      if (round.state === 'running') return round;
      const fresh = incomingByNumber.get(round.number);
      if (!fresh) return round;
      const prevInt = round.intervention;
      const nextInt = fresh.intervention;
      const sameInt = prevInt?.id === nextInt?.id
        && prevInt?.category === nextInt?.category
        && prevInt?.subtype === nextInt?.subtype
        && prevInt?.reason === nextInt?.reason;
      if (sameInt) return round;
      roundsChanged = true;
      if (nextInt) return { ...round, intervention: nextInt };
      const { intervention: _drop, ...rest } = round;
      return rest;
    });
    if (roundsChanged) nextRounds = mapped;
  }

  return {
    ...incoming,
    session: {
      ...localSession,
      rounds: nextRounds,
      ...(nextWorkspace ? { workspace: nextWorkspace } : {}),
      ...(incomingSession.changes !== undefined ? { changes: incomingSession.changes } : {}),
      ...(localSession.collaboration === undefined && incomingSession.collaboration !== undefined
        ? { collaboration: incomingSession.collaboration }
        : {}),
    },
    ...(currentLocal.asOf ? { asOf: currentLocal.asOf } : {}),
  };
}

interface SessionVersionSlot {
  /** 已接纳的完整正文的 attempt 与 asOf */
  attempt: number;
  asOf?: SessionAsOf;
  /** 包含后台 summaryOnly 在内所观测到的最新 attempt 与 asOf 水位（用于拦阻迟到旧预取污染 LRU） */
  observedAttempt: number;
  observedAsOf?: SessionAsOf;
  /** 本地已接纳更新的严格递增代次（所有成功完整更新与本地变更均推进，供旧核心防倒灌） */
  gen: number;
  /** 无版本历史页的保护水位：末轮文本增量不改变历史。 */
  historyGen?: number;
  transitional: boolean;
  detailError?: string;
}

/** GET 的序号、工作区和用量变化都不是正文进度。 */
function hasProgress(current: CockpitItem, incoming: CockpitItem, expectedIds: readonly string[]): boolean {
  const before = current.session;
  const after = incoming.session;
  const a = before.rounds.at(-1);
  const b = after.rounds.at(-1);
  if (a && (!b || b.number < a.number)) return false;
  if (a && b && b.number === a.number && b.state === 'running') {
    if (a.state !== 'running' && before.state !== 'running' && !expectedIds.length) return false;
    if (a.steps.length > b.steps.length || a.steps.some((step, i) => {
      const next = b.steps[i];
      return next?.id === step.id && ((next.text?.length ?? 0) < (step.text?.length ?? 0)
        || (next.output?.length ?? 0) < (step.output?.length ?? 0) && !next.outputTruncated);
    })) return false;
  }
  if (expectedIds.length) {
    const expected = new Set(expectedIds);
    const matched = (entry: { clientMessageId?: string }) => !!entry.clientMessageId && expected.has(entry.clientMessageId);
    if (after.pendingInputs.some(matched) || after.queuedInputs?.some(matched)
      || after.rounds.some(round => round.inputs.some(matched))) return true;
  }
  if (b && (!a || b.number > a.number)) return true;
  if (before.state === 'running' && after.state !== 'running') return true;
  if (after.approvals?.some(req => req.status === 'pending'
    && !before.approvals?.some(old => old.id === req.id && old.status === 'pending'))) return true;
  if (after.pendingInputs.some(input => input.delivered && before.pendingInputs.some(old =>
    !old.delivered && input.seq === old.seq && input.clientMessageId === old.clientMessageId))) return true;
  if (!a || !b) return false;
  if (a.state === 'running' && b.state !== 'running') return true;
  if (b.inputs.some(input => input.delivered && !a.inputs.some(old =>
    old.delivered && input.seq === old.seq && input.clientMessageId === old.clientMessageId))) return true;
  if (b.steps.length > a.steps.length) return true;
  return b.steps.some((step, i) => {
    const prev = a.steps[i];
    if (!prev || prev.id !== step.id) return false;
    return (prev.status === 'running' && (step.status === 'ok' || step.status === 'failed'))
      || (step.text?.length ?? 0) > (prev.text?.length ?? 0)
      || (step.output?.length ?? 0) > (prev.output?.length ?? 0);
  });
}

export interface ReconcileRefreshInput {
  incoming: CockpitItem;
  snapshotAsOf?: SessionAsOf;
  currentLocal?: CockpitItem;
  cachedLru?: CockpitItem;
  isSelected: boolean;
  genAtStart: number;
  /** 发起本次 GET 时的全局核心 epoch 代次（由 `captureEpochGen()` 取得） */
  epochGenAtStart?: number;
}

export interface ReconcileRefreshOutput {
  item: CockpitItem;
  /** true 表示此次保留/借用了过渡数据，不可写入 sessionLru */
  transitional: boolean;
  /** true 表示选中会话目前仍缺完整正文，refresh 后应确保详情/流兜底加载已启动 */
  needsDetailFallback: boolean;
  /** 仅采信选中会话的完整正文时终止并行详情请求。摘要水合和流覆盖层都不算。 */
  replacedSelectedDetail?: boolean;
  /** true 表示 incoming 已被裁定为陈旧响应（已保留本地更新态，绝不可写入 LRU） */
  stale: boolean;
}

/**
 * 追踪全局核心 epoch 代次、每个会话的完整与观测水位、流独占权、过渡态与详情加载错误。
 */
export class SessionSyncTracker {
  private readonly slots = new Map<string, SessionVersionSlot>();
  private currentEpoch?: string;
  private epochGen = 0;
  private readonly retiredEpochs = new Set<string>();
  private streamStageId?: string;
  private streamWorkItemId?: string;
  private streamAttempt?: number;
  private streamConfirmed = false;

  private ensureSlot(workItemId: string, attempt = 0): SessionVersionSlot {
    let slot = this.slots.get(workItemId);
    if (!slot) {
      slot = { attempt, observedAttempt: attempt, gen: 0, transitional: false };
      this.slots.set(workItemId, slot);
    }
    return slot;
  }

  private retireEpoch(epoch: string): void {
    if (!epoch || this.retiredEpochs.has(epoch)) return;
    this.retiredEpochs.add(epoch);
    if (this.retiredEpochs.size > 32) {
      const oldest = this.retiredEpochs.values().next().value;
      if (oldest) this.retiredEpochs.delete(oldest);
    }
  }

  private observeAcceptedEpoch(asOf?: SessionAsOf): void {
    if (!asOf) return;
    if (!this.currentEpoch) {
      this.currentEpoch = asOf.epoch;
      this.epochGen += 1;
      return;
    }
    if (this.currentEpoch !== asOf.epoch) {
      this.retireEpoch(this.currentEpoch);
      this.currentEpoch = asOf.epoch;
      this.epochGen += 1;
    }
  }

  /**
   * 检查来自某次响应的 epoch 是否允许被采纳：
   * - 已退役的旧 epoch：一律拒绝；
   * - 与当前 `currentEpoch` 相同或尚无 `currentEpoch`：允许；
   * - 与当前 `currentEpoch` 不同的陌生 epoch：
   *   - 若为 HTTP GET 且 `epochGenAtStart !== undefined && this.epochGen > epochGenAtStart`：
   *     说明该 GET 发起后全局核心 epoch 已初始化或切换过，来源不确定，**仅拒绝本次响应，绝不永久退役该陌生 epoch**；
   *   - 否则（SSE 实时流或本代次之后发起的 GET 拿到新核心）：允许并将在接纳时退役旧 `currentEpoch`。
   */
  private isEpochAcceptable(asOf: SessionAsOf | undefined, isHttpGet: boolean, epochGenAtStart?: number): boolean {
    if (!asOf) return true;
    if (this.retiredEpochs.has(asOf.epoch)) return false;
    if (!this.currentEpoch || asOf.epoch === this.currentEpoch) return true;
    if (isHttpGet && epochGenAtStart !== undefined && this.epochGen > epochGenAtStart) {
      return false;
    }
    return true;
  }

  private compareWithTracker(incoming?: SessionAsOf, current?: SessionAsOf): 'newer' | 'older' | 'equal' | 'unknown' {
    if (!incoming) return 'unknown';
    if (this.retiredEpochs.has(incoming.epoch)) return 'older';
    if (this.currentEpoch && incoming.epoch !== this.currentEpoch) return 'newer';
    return compareSessionAsOf(incoming, current, this.retiredEpochs);
  }

  /** 读取当前全局核心 epoch 代次，供所有异步 GET 发起前记录 */
  captureEpochGen(): number {
    return this.epochGen;
  }

  /**
   * 登记首屏或冷启动快照（即使所有条目均为 `summaryOnly`，也登记顶层 `asOf.epoch` 与各条目观测水位）。
   */
  observeSnapshotBootstrap(snapshot?: Pick<CockpitSnapshot, 'asOf' | 'items'>): void {
    if (!snapshot) return;
    if (snapshot.asOf) {
      this.observeAcceptedEpoch(snapshot.asOf);
    }
    for (const item of snapshot.items ?? []) {
      const effectiveAsOf = item.asOf ?? snapshot.asOf;
      if (!item.session.summaryOnly) {
        this.acceptFullUpdate(item.workItem.id, item.stage.attempts, effectiveAsOf, 'refresh');
      } else {
        this.recordObservedSummary(item.workItem.id, item.stage.attempts, effectiveAsOf);
      }
    }
  }

  /** 整份 `/api/v1/cockpit` 快照顶层统一裁决 epoch：旧实例或跨代次冲突整包拒绝，绝不污染全局 epoch */
  acceptSnapshotEpoch(snapshotAsOf: SessionAsOf | undefined, epochGenAtStart: number): boolean {
    if (!snapshotAsOf) return true;
    if (!this.isEpochAcceptable(snapshotAsOf, true, epochGenAtStart)) return false;
    this.observeAcceptedEpoch(snapshotAsOf);
    return true;
  }

  private recordObservedSummary(workItemId: string, attempt: number, asOf?: SessionAsOf): void {
    const slot = this.ensureSlot(workItemId, attempt);
    const cmpObs = this.compareWithTracker(asOf, slot.observedAsOf);
    const diffEpoch = Boolean(asOf && slot.observedAsOf && asOf.epoch !== slot.observedAsOf.epoch);
    if (cmpObs === 'older') return;
    if (attempt < slot.observedAttempt && !diffEpoch) return;
    if (attempt > slot.observedAttempt || diffEpoch) {
      slot.observedAttempt = attempt;
    }
    if (asOf && (cmpObs === 'newer' || cmpObs === 'unknown' || diffEpoch)) {
      slot.observedAsOf = asOf;
    }
  }

  /** 记录开始监听某激活会话的 SSE 流（尚未收到并接纳首帧前不独占） */
  beginStream(workItemId: string, stageId: string): void {
    this.streamWorkItemId = workItemId;
    this.streamStageId = stageId;
    this.streamAttempt = undefined;
    this.streamConfirmed = false;
  }

  /** 仅在激活流帧已通过版本校验并建立有效基线后调用，正式接管该会话与该 attempt */
  confirmStreamFrame(workItemId: string, stageId: string, attempt: number): void {
    if (this.streamStageId !== stageId) return;
    this.streamWorkItemId = workItemId;
    this.streamAttempt = attempt;
    this.streamConfirmed = true;
  }

  /** 停止流、断连、首帧被拒或补丁失配时立即释放独占权 */
  clearStream(): void {
    this.streamWorkItemId = undefined;
    this.streamStageId = undefined;
    this.streamAttempt = undefined;
    this.streamConfirmed = false;
  }

  hasConfirmedStream(stageId?: string, attempt?: number): boolean {
    if (!this.streamConfirmed || !this.streamStageId) return false;
    if (stageId !== undefined && this.streamStageId !== stageId) return false;
    if (attempt !== undefined && this.streamAttempt !== attempt) return false;
    return true;
  }

  streamOwns(workItemId: string, stageId: string, attempt: number): boolean {
    return this.streamConfirmed
      && this.streamWorkItemId === workItemId
      && this.streamStageId === stageId
      && this.streamAttempt === attempt;
  }

  captureGenerations(): Map<string, number> {
    const out = new Map<string, number>();
    for (const [id, slot] of this.slots) out.set(id, slot.gen);
    return out;
  }

  generationOf(workItemId: string): number {
    return this.slots.get(workItemId)?.gen ?? 0;
  }

  historyGenerationOf(workItemId: string): number {
    return this.slots.get(workItemId)?.historyGen ?? 0;
  }

  isTransitional(workItemId: string): boolean {
    return this.slots.get(workItemId)?.transitional ?? false;
  }

  setTransitional(workItemId: string, attempt: number, transitional: boolean): void {
    const slot = this.ensureSlot(workItemId, attempt);
    slot.attempt = attempt;
    slot.observedAttempt = Math.max(slot.observedAttempt, attempt);
    slot.transitional = transitional;
  }

  detailErrorOf(workItemId: string): string | undefined {
    return this.slots.get(workItemId)?.detailError;
  }

  setDetailError(workItemId: string, error: string): void {
    const slot = this.ensureSlot(workItemId);
    slot.detailError = error;
  }

  clearDetailError(workItemId: string): void {
    const slot = this.slots.get(workItemId);
    if (slot) delete slot.detailError;
  }

  /**
   * 判定一份来自流、单会话详情、预取或 refresh 的完整 session 更新是否应被采信。
   * - 先在全局维度检查 epoch（已退役直接拒绝；跨代次重叠 HTTP GET 仅拒绝本次不误退役）；
   * - 比较目标会话的完整水位与摘要观测水位（拒绝低于已观测 attempt/asOf 的旧预取或旧 GET）；
   * - 旧核心无 `asOf` 时，任何并发已推进 `slot.gen` 的在途 GET/detail 均拒绝（除非 attempt 严格递增）。
   */
  acceptFullUpdate(
    workItemId: string,
    attempt: number,
    asOf: SessionAsOf | undefined,
    source: SessionUpdateSource,
    genAtStart?: number,
    epochGenAtStart?: number,
  ): boolean {
    const isHttpGet = source === 'refresh' || source === 'detail';
    if (!this.isEpochAcceptable(asOf, isHttpGet, epochGenAtStart)) {
      return false;
    }

    const slot = this.ensureSlot(workItemId, attempt);
    const cmpFull = this.compareWithTracker(asOf, slot.asOf);
    if (cmpFull === 'older') return false;

    const cmpObs = this.compareWithTracker(asOf, slot.observedAsOf);
    if (cmpObs === 'older') return false;

    const isDifferentSlotEpoch = Boolean(asOf && slot.asOf && asOf.epoch !== slot.asOf.epoch);
    const isDifferentObsEpoch = Boolean(asOf && slot.observedAsOf && asOf.epoch !== slot.observedAsOf.epoch);
    const attemptChanged = slot.attempt !== 0 && slot.attempt !== attempt;
    if (attemptChanged && attempt < slot.attempt && !isDifferentSlotEpoch) {
      return false;
    }
    if (slot.observedAttempt > 0 && attempt < slot.observedAttempt && !isDifferentObsEpoch) {
      return false;
    }

    if (
      isHttpGet
      && cmpFull === 'unknown'
      && genAtStart !== undefined
      && slot.gen > genAtStart
      && !(attempt > slot.attempt)
    ) {
      return false;
    }

    slot.attempt = attempt;
    slot.observedAttempt = isDifferentObsEpoch ? attempt : Math.max(slot.observedAttempt, attempt);
    slot.gen += 1;
    if (source !== 'stream_patch') slot.historyGen = slot.gen;
    if (asOf) {
      this.observeAcceptedEpoch(asOf);
      slot.asOf = asOf;
      slot.observedAsOf = asOf;
    } else if (attemptChanged) {
      delete slot.asOf;
      delete slot.observedAsOf;
    }
    slot.transitional = false;
    delete slot.detailError;
    return true;
  }

  /** 本地非流式局部覆写（如用户操作目标/协作回包）推进本会话代次，避免并发旧 refresh 倒灌 */
  noteLocalMutation(workItemId: string, attempt: number): void {
    const slot = this.ensureSlot(workItemId, attempt);
    slot.attempt = attempt;
    slot.observedAttempt = Math.max(slot.observedAttempt, attempt);
    slot.gen += 1;
    slot.historyGen = slot.gen;
  }

  /** 统一守卫所有 `sessionLru.set()` 入口：绝不允许 summaryOnly、过渡态或旧版本覆盖更新的缓存 */
  canCacheItem(item: CockpitItem, existingLru?: CockpitItem): boolean {
    if (item.session.summaryOnly) return false;
    const workItemId = item.workItem.id;
    if (this.isTransitional(workItemId)) return false;
    if (item.asOf && this.retiredEpochs.has(item.asOf.epoch)) return false;
    const slot = this.slots.get(workItemId);
    if (slot) {
      const cmpSlot = this.compareWithTracker(item.asOf, slot.asOf);
      if (cmpSlot === 'older') return false;
      const cmpObs = this.compareWithTracker(item.asOf, slot.observedAsOf);
      if (cmpObs === 'older') return false;
      const diffSlotEpoch = Boolean(item.asOf && slot.asOf && item.asOf.epoch !== slot.asOf.epoch);
      const diffObsEpoch = Boolean(item.asOf && slot.observedAsOf && item.asOf.epoch !== slot.observedAsOf.epoch);
      if (slot.attempt > 0 && item.stage.attempts < slot.attempt && !diffSlotEpoch) return false;
      if (slot.observedAttempt > 0 && item.stage.attempts < slot.observedAttempt && !diffObsEpoch) return false;
    }
    if (existingLru && !existingLru.session.summaryOnly) {
      const cmpLru = this.compareWithTracker(item.asOf, existingLru.asOf);
      if (cmpLru === 'older') return false;
      const diffEpoch = Boolean(item.asOf && existingLru.asOf && item.asOf.epoch !== existingLru.asOf.epoch);
      if (item.stage.attempts < existingLru.stage.attempts && !diffEpoch) return false;
    }
    return true;
  }

  /** 判断一次 refresh 中的单条目（含 summaryOnly）相对全局 epoch 及本地水位是否已过期 */
  private isRefreshIncomingStale(
    workItemId: string,
    incomingAttempt: number,
    incomingAsOf: SessionAsOf | undefined,
    genAtStart: number,
    epochGenAtStart?: number,
  ): boolean {
    if (!this.isEpochAcceptable(incomingAsOf, true, epochGenAtStart)) {
      return true;
    }
    const slot = this.slots.get(workItemId);
    if (!slot) return false;
    const cmpFull = this.compareWithTracker(incomingAsOf, slot.asOf);
    if (cmpFull === 'older') return true;
    const cmpObs = this.compareWithTracker(incomingAsOf, slot.observedAsOf);
    if (cmpObs === 'older') return true;
    const diffSlotEpoch = Boolean(incomingAsOf && slot.asOf && incomingAsOf.epoch !== slot.asOf.epoch);
    const diffObsEpoch = Boolean(incomingAsOf && slot.observedAsOf && incomingAsOf.epoch !== slot.observedAsOf.epoch);
    if (slot.attempt > 0 && incomingAttempt < slot.attempt && !diffSlotEpoch) return true;
    if (slot.observedAttempt > 0 && incomingAttempt < slot.observedAttempt && !diffObsEpoch) return true;
    if (cmpFull === 'unknown' && slot.gen > genAtStart && incomingAttempt <= slot.attempt) return true;
    return false;
  }

  /** 调用者还需检查主机、选中项与流对象未换代；通过后先断开旧流，再走正常完整快照门控。 */
  canAdoptProgress(
    current: CockpitItem, incoming: CockpitItem, genAtStart: number, epochGenAtStart: number,
    expectedIds: readonly string[],
  ): boolean {
    const id = current.workItem.id;
    if (incoming.workItem.id !== id || current.stage.id !== incoming.stage.id || incoming.session.summaryOnly
      || current.stage.attempts !== incoming.stage.attempts || this.isTransitional(id)
      || this.generationOf(id) !== genAtStart || this.epochGen !== epochGenAtStart) return false;
    if (this.isRefreshIncomingStale(id, incoming.stage.attempts, incoming.asOf, genAtStart, epochGenAtStart)) return false;
    if (current.asOf && (!incoming.asOf || current.asOf.epoch !== incoming.asOf.epoch
      || incoming.asOf.seq <= current.asOf.seq)) return false;
    return hasProgress(current, incoming, expectedIds);
  }

  /** 协调一次 `GET /api/v1/cockpit`（`refresh()` / `focusTask()` / `openTerminal()`）返回的单个会话项 */
  reconcileRefreshItem(input: ReconcileRefreshInput): ReconcileRefreshOutput {
    const { incoming, snapshotAsOf, currentLocal, cachedLru, isSelected, genAtStart, epochGenAtStart } = input;
    const workItemId = incoming.workItem.id;
    const incomingAsOf = incoming.asOf ?? snapshotAsOf;
    const localTransitional = this.isTransitional(workItemId);

    // 0. 统一先做全局 epoch、时序与 attempt 过期裁决：陈旧 GET 绝不允许回滚新 attempt 或退回加载态
    if (this.isRefreshIncomingStale(workItemId, incoming.stage.attempts, incomingAsOf, genAtStart, epochGenAtStart)) {
      if (currentLocal) {
        return { item: currentLocal, transitional: localTransitional, needsDetailFallback: false, stale: true };
      }
      if (cachedLru && !cachedLru.session.summaryOnly && cachedLru.stage.attempts >= incoming.stage.attempts) {
        return { item: cachedLru, transitional: false, needsDetailFallback: false, stale: true };
      }
      return { item: incoming, transitional: false, needsDetailFallback: false, stale: true };
    }

    const localHasFullSameAttempt = Boolean(
      currentLocal
      && !currentLocal.session.summaryOnly
      && !localTransitional
      && currentLocal.stage.attempts === incoming.stage.attempts,
    );

    if (!isSelected) {
      if (!incoming.session.summaryOnly) {
        const accepted = this.acceptFullUpdate(workItemId, incoming.stage.attempts, incomingAsOf, 'refresh', genAtStart, epochGenAtStart);
        if (!accepted) {
          return {
            item: currentLocal ?? incoming,
            transitional: localTransitional,
            needsDetailFallback: false,
            stale: true,
          };
        }
        const normalized = incomingAsOf && !incoming.asOf ? { ...incoming, asOf: incomingAsOf } : incoming;
        return { item: normalized, transitional: false, needsDetailFallback: false, stale: false };
      }
      // 后台摘要同样推进全局 epoch（若未通过顶层设置）与本会话的观测水位，拦阻更旧的悬停预取写入 LRU
      if (incomingAsOf) this.observeAcceptedEpoch(incomingAsOf);
      this.recordObservedSummary(workItemId, incoming.stage.attempts, incomingAsOf);
      return { item: incoming, transitional: false, needsDetailFallback: false, stale: false };
    }

    // 1. 激活流已建立有效基线：同 attempt 下保留流拥有的活跃正文基线，但合并非基线覆盖层（workspace / 历史轮介入更正）
    const owned = this.streamOwns(workItemId, incoming.stage.id, incoming.stage.attempts);
    if (owned && localHasFullSameAttempt && currentLocal) {
      if (incomingAsOf) this.observeAcceptedEpoch(incomingAsOf);
      this.recordObservedSummary(workItemId, incoming.stage.attempts, incomingAsOf);
      return {
        item: mergeStreamOwnedOverlays(currentLocal, incoming),
        transitional: false,
        needsDetailFallback: false,
        stale: false,
      };
    }

    // 2. 切会话竞态：在途 refresh 带回了选中会话的 summaryOnly: true，绝不允许洗白已有正文
    if (incoming.session.summaryOnly) {
      if (incomingAsOf) this.observeAcceptedEpoch(incomingAsOf);
      this.recordObservedSummary(workItemId, incoming.stage.attempts, incomingAsOf);
      if (localHasFullSameAttempt && currentLocal) {
        return {
          item: mergeStreamOwnedOverlays(currentLocal, incoming),
          transitional: false,
          needsDetailFallback: false,
          stale: false,
        };
      }
      const hydrated = hydrateSessionOnSelect(incoming, cachedLru);
      if (
        !hydrated.transitional
        && hydrated.item.session.summaryOnly
        && localTransitional
        && currentLocal
        && currentLocal.stage.attempts === incoming.stage.attempts
      ) {
        return {
          item: {
            ...incoming,
            session: {
              ...incoming.session,
              rounds: currentLocal.session.rounds,
              ...(currentLocal.session.history ? { history: currentLocal.session.history } : {}),
              approvals: [],
              pendingInputs: [...incoming.session.pendingInputs],
              ...(incoming.session.queuedInputs?.length ? { queuedInputs: incoming.session.queuedInputs } : {}),
              ...(incoming.session.queuePausedReason !== undefined ? { queuePausedReason: incoming.session.queuePausedReason } : {}),
              summaryOnly: true,
            },
          },
          transitional: true,
          needsDetailFallback: incoming.stage.attempts > 0,
          stale: false,
        };
      }
      this.setTransitional(workItemId, incoming.stage.attempts, hydrated.transitional);
      return {
        item: hydrated.item,
        transitional: hydrated.transitional,
        needsDetailFallback: incoming.stage.attempts > 0 && hydrated.item.session.summaryOnly === true,
        stale: false,
      };
    }

    // 3. 服务端返回了选中会话的完整正文：严格按全局 epoch / asOf / 代次决定采信或保留本地更新态（含跨 attempt）
    const accepted = this.acceptFullUpdate(workItemId, incoming.stage.attempts, incomingAsOf, 'refresh', genAtStart, epochGenAtStart);
    if (!accepted && currentLocal && (!currentLocal.session.summaryOnly || currentLocal.stage.attempts > incoming.stage.attempts)) {
      return {
        item: currentLocal,
        transitional: localTransitional,
        needsDetailFallback: false,
        stale: true,
      };
    }
    const normalized = incomingAsOf && !incoming.asOf ? { ...incoming, asOf: incomingAsOf } : incoming;
    return { item: normalized, transitional: false, needsDetailFallback: false, replacedSelectedDetail: accepted, stale: !accepted };
  }

  prune(validWorkItemIds: ReadonlySet<string>): void {
    for (const key of this.slots.keys()) {
      if (!validWorkItemIds.has(key)) this.slots.delete(key);
    }
  }

  clear(): void {
    this.slots.clear();
    this.currentEpoch = undefined;
    this.epochGen = 0;
    this.retiredEpochs.clear();
    this.clearStream();
  }
}
