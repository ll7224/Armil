import { invoke, type PluginListener } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import type { onAction as tauriOnAction } from '@tauri-apps/plugin-notification';
import { inTauri } from './credentials.js';
import { compareDelegationsByLatestActivity, goalStatusLabel, isActiveDelegationStatus, type CockpitItem, type CockpitSnapshot, type SessionState } from './cockpit.js';
import { callsign } from './ui/dom.js';
import {
  approvalDedupKey,
  attentionConclusionFingerprint,
  classifyAttentionUrgency,
  delegationApprovalDedupKey,
  delegationBlockedDedupKey,
  delegationHoldDedupKey,
  delegationLongRunDedupKey,
  goalAttentionDedupKey,
  goalCompleteDedupKey,
  goalLongRunDedupKey,
  isChildApprovalQuestion,
  pickHighestPriorityChildApproval,
  pickTopBlockedDelegation,
  pickTopReadonlyBreach,
  planApprovalDedupKey,
  questionDedupKey,
  readonlyBreachDedupKey,
  type AttentionUrgency,
} from '../../src/task-center/steward/attention-key.js';

export type CockpitNotificationKind =
  | 'approval'
  | 'question'
  | 'review'
  | 'waiting'
  | 'interrupted'
  | 'goal_attention'
  | 'goal_complete'
  | 'goal_long_run'
  | 'delegation_approval'
  | 'delegation_attention'
  | 'delegation_long_run';

export interface CockpitNotificationCandidate {
  key: string;
  workItemId: string;
  hostId?: string;
  delegationId?: string;
  title: string;
  body: string;
  kind: CockpitNotificationKind;
  urgency?: AttentionUrgency;
}

export interface StewardNotificationPolicy {
  stewardEnabled: boolean;
  stewardViewActive?: boolean;
  managedWorkItemIds: ReadonlySet<string>;
  focusActive?: boolean;
  stewardSeenKeys?: ReadonlySet<string>;
}
export type CockpitNotificationResult = 'sent' | 'denied' | 'unavailable' | 'failed';
export type CockpitNotificationPermission = 'granted' | 'denied' | 'prompt' | 'unavailable';

export interface CockpitNotificationPayload {
  title: string;
  body: string;
  extra: { workItemId: string; key: string; hostId?: string; delegationId?: string };
  autoCancel: boolean;
  sound: string;
  group: string;
}

/** Injectable boundary for tests; production invokes the native macOS UserNotifications bridge. */
export interface CockpitNotificationTransport {
  available(): boolean;
  isPermissionGranted(): Promise<boolean>;
  requestPermission(): Promise<unknown>;
  sendNotification(payload: CockpitNotificationPayload): void | Promise<unknown>;
  permissionState?: () => Promise<CockpitNotificationPermission>;
  wasPermissionPrompted?: () => boolean;
  markPermissionPrompted?: () => void;
}

const STORAGE_PREFIX = 'agent-os.cockpit.notifications.seen:';
const INITIALIZED_SUFFIX = ':initialized';
const MAX_SEEN_KEYS = 500;

function sessionRoundKey(item: CockpitItem): string {
  const round = item.session.rounds.at(-1);
  return `${item.stage.attempts}:${round?.number ?? 0}${attentionConclusionFingerprint(round?.conclusion)}`;
}

function stateKind(state: SessionState): CockpitNotificationKind | undefined {
  if (state === 'question') return 'question';
  if (state === 'review') return 'review';
  if (state === 'waiting') return 'waiting';
  if (state === 'interrupted') return 'interrupted';
  return undefined;
}

export function cockpitNotificationCandidate(item: CockpitItem, agentName = 'Claude'): CockpitNotificationCandidate | undefined {
  if (item.workItem.archivedAt || item.session.state === 'accepted' || item.session.state === 'elsewhere') return undefined;
  // B2：优先捕获任意状态下的待处理原生工具审批（!questions?.length），避免非 running 状态漏检工具审批
  const toolApproval = item.session.approvals.find(request => request.status === 'pending' && !request.questions?.length);
  if (toolApproval) {
    return {
      key: approvalDedupKey(item.workItem.id, item.stage.attempts, toolApproval.id),
      workItemId: item.workItem.id,
      title: `#${callsign(item.workItem.id)} ${agentName} 等你批准`,
      body: toolApproval.detail ? `想用 ${toolApproval.tool}：${toolApproval.detail}` : `想用 ${toolApproval.tool}`,
      kind: 'approval',
      urgency: 'urgent_once',
    };
  }
  const collab = item.session.collaboration;
  if (collab) {
    if (collab.lifecycle?.phase === 'awaiting_plan_approval' && collab.lifecycle.plan) {
      const plan = collab.lifecycle.plan;
      const reason = plan.escalationReasons[0];
      return {
        key: planApprovalDedupKey(item.workItem.id, collab.lifecycle.chainId, plan.version),
        workItemId: item.workItem.id,
        title: `#${callsign(item.workItem.id)} 执行方案等你审批`,
        body: (reason ? `${reason} · ${plan.goalSummary}` : plan.goalSummary).slice(0, 180),
        kind: 'delegation_approval',
        urgency: 'urgent_once',
      };
    }
    // B2 / P1-3：先判定所有紧急协作事件（工具审批/启动确认、只读越界、协作阻断），普通子任务提问/挂起/长跑延后到目标受阻与中断之后
    const childApproval = pickHighestPriorityChildApproval(collab.pendingApprovals);
    if (childApproval && !isChildApprovalQuestion(childApproval)) {
      const label = childApproval.kind === 'delegation_start'
        ? `子任务 ${childApproval.targetAgentId} 等你确认`
        : `子任务 ${childApproval.targetAgentId} 等你批准`;
      const body = childApproval.kind === 'delegation_start'
        ? (childApproval.detail ? `${childApproval.title} · ${childApproval.detail}` : childApproval.title).slice(0, 180)
        : (childApproval.detail ? `${childApproval.title} · 想用 ${childApproval.tool}：${childApproval.detail}` : `${childApproval.title} · 想用 ${childApproval.tool}`).slice(0, 180);
      return {
        key: delegationApprovalDedupKey(item.workItem.id, childApproval.delegationId, childApproval.approvalId),
        workItemId: item.workItem.id,
        delegationId: childApproval.delegationId,
        title: `#${callsign(item.workItem.id)} ${label}`,
        body,
        kind: 'delegation_approval',
        urgency: 'urgent_once',
      };
    }
    const breach = pickTopReadonlyBreach(collab.delegations);
    if (breach) {
      return {
        key: readonlyBreachDedupKey(item.workItem.id, breach.id, breach.continuedFromRun, breach.finishedAt),
        workItemId: item.workItem.id,
        delegationId: breach.id,
        title: `#${callsign(item.workItem.id)} 只读子任务修改了工作区`,
        body: `子任务「${breach.title}」改动了 ${breach.readonlyBreachFiles!.slice(0, 3).join('、')}，请检查改动。`,
        kind: 'delegation_attention',
        urgency: 'urgent_once',
      };
    }
    if (collab.blockedReason) {
      const reasonTitle = collab.blockedReason === 'stop_unconfirmed'
        ? '协作子任务停止未确认，请先核对'
        : collab.blockedReason === 'rate_limited'
          ? '协作子任务遇限流，可一键改派'
          : collab.blockedReason === 'consecutive_failures'
            ? '协作子任务连续失败，等你处理'
            : collab.blockedReason === 'loop_detected'
              ? '检测到重复委派循环，等你确认'
              : '协作链已达上限，可追加继续';
      const targetDel = pickTopBlockedDelegation(collab.delegations, collab.blockedReason);
      return {
        key: delegationBlockedDedupKey(item.workItem.id, collab.activeChainId, collab.blockedReason, collab.activeChainUsed, targetDel?.id),
        workItemId: item.workItem.id,
        ...(targetDel ? { delegationId: targetDel.id } : {}),
        title: `#${callsign(item.workItem.id)} ${reasonTitle}`,
        body: (collab.blockedDetail ?? reasonTitle).slice(0, 180),
        kind: 'delegation_attention',
        urgency: 'urgent_once',
      };
    }
  }
  // P1-3：目标受阻与会话中断均为紧急项（urgent_once），必须优先于可等待的子任务提问、挂起与长跑提醒
  const goal = item.session.goal;
  if (goal && (goal.status === 'blocked' || goal.status === 'usageLimited' || goal.status === 'budgetLimited')) {
    const label = goalStatusLabel(goal.status);
    return {
      key: goalAttentionDedupKey(item.workItem.id, item.stage.attempts, goal.status, goal.updatedAt),
      workItemId: item.workItem.id,
      title: `#${callsign(item.workItem.id)} ${agentName} ${label}`,
      body: (goal.statusDetail || goal.objective).slice(0, 180),
      kind: 'goal_attention',
      urgency: 'urgent_once',
    };
  }
  if (item.session.state === 'interrupted') {
    const round = item.session.rounds.at(-1);
    return {
      key: `${item.workItem.id}:${sessionRoundKey(item)}:interrupted`,
      workItemId: item.workItem.id,
      title: `#${callsign(item.workItem.id)} ${agentName} 会话已中断`,
      body: round?.conclusion?.split('\n').find(Boolean)?.slice(0, 180) ?? '会话已中断',
      kind: 'interrupted',
      urgency: 'urgent_once',
    };
  }
  if (collab) {
    const childQuestion = pickHighestPriorityChildApproval(collab.pendingApprovals);
    if (childQuestion && isChildApprovalQuestion(childQuestion)) {
      const questionPrompt = childQuestion.questions?.[0]?.question?.trim() || childQuestion.detail?.trim() || '';
      return {
        key: delegationApprovalDedupKey(item.workItem.id, childQuestion.delegationId, childQuestion.approvalId),
        workItemId: item.workItem.id,
        delegationId: childQuestion.delegationId,
        title: `#${callsign(item.workItem.id)} 子任务向你提问`,
        body: (questionPrompt ? `${childQuestion.title} · ${questionPrompt}` : childQuestion.title).slice(0, 180),
        kind: 'delegation_approval',
        urgency: 'silent_badge',
      };
    }
    const held = [...collab.delegations]
      .filter(d => d.task && !d.task.waived && !d.task.stopping && Boolean(d.task.hold) && d.startApprovalStatus !== 'pending')
      .sort(compareDelegationsByLatestActivity)[0];
    if (held) {
      return {
        key: delegationHoldDedupKey(item.workItem.id, held.id, held.task!.revision),
        workItemId: item.workItem.id,
        delegationId: held.id,
        title: `#${callsign(item.workItem.id)} 协作任务等你确认`,
        body: `${held.title} · ${held.task!.hold}`.slice(0, 180),
        kind: 'delegation_attention',
        urgency: 'silent_badge',
      };
    }
    const longRun = collab.delegations.find(d => isActiveDelegationStatus(d.status) && d.longRunRemindedAt);
    if (longRun) {
      return {
        key: delegationLongRunDedupKey(item.workItem.id, longRun.id, longRun.longRunRemindedAt!),
        workItemId: item.workItem.id,
        delegationId: longRun.id,
        title: `#${callsign(item.workItem.id)} 子任务 ${longRun.targetAgentId} 已长时间运行`,
        body: `子任务「${longRun.title}」仍在执行，可点击右侧透视或取消。`,
        kind: 'delegation_long_run',
        urgency: 'silent_badge',
      };
    }
    // 子任务运行中且未暂停自动续跑时，不因父会话处于短暂等待状态提前发完成通知
    if (collab.waitingForDelegations && !collab.autoResumePaused && item.session.state !== 'question') {
      return undefined;
    }
  }
  // 结构化提问（处于 running 或 question 状态）优先走统一 questionDedupKey，紧急度为 silent_badge（可等待）
  const structuredQuestion = item.session.approvals.find(request => request.status === 'pending' && Boolean(request.questions?.length));
  if (structuredQuestion) {
    const prompt = structuredQuestion.questions?.[0]?.question?.trim() || structuredQuestion.detail;
    return {
      key: questionDedupKey(item.workItem.id, item.stage.attempts, structuredQuestion.id),
      workItemId: item.workItem.id,
      title: `#${callsign(item.workItem.id)} ${agentName} 问你`,
      body: (prompt || '等待你回答').slice(0, 180),
      kind: 'question',
      urgency: 'silent_badge',
    };
  }
  if (goal) {
    if (goal.status === 'complete' && item.session.state !== 'running') {
      const round = item.session.rounds.at(-1);
      const latestInputAt = round?.inputs.at(-1)?.at;
      const goalUpdatedMs = Date.parse(goal.updatedAt);
      const latestInputMs = latestInputAt ? Date.parse(latestInputAt) : Number.NaN;
      const isSubsequentNormalRound = Boolean(
        round
        && !round.goalContinuation
        && Number.isFinite(goalUpdatedMs)
        && Number.isFinite(latestInputMs)
        && latestInputMs > goalUpdatedMs,
      );
      if (item.session.state !== 'question' && !isSubsequentNormalRound) {
        return {
          key: goalCompleteDedupKey(item.workItem.id, item.stage.attempts, goal.startedAt, goal.updatedAt),
          workItemId: item.workItem.id,
          title: `#${callsign(item.workItem.id)} ${agentName} 目标已完成`,
          body: (round?.conclusion?.split('\n').find(Boolean) ?? goal.objective).slice(0, 180),
          kind: 'goal_complete',
          urgency: 'silent_badge',
        };
      }
    }
    if (goal.status === 'active' && goal.longRunRemindedAt) {
      return {
        key: goalLongRunDedupKey(item.workItem.id, item.stage.attempts, goal.longRunRemindedAt),
        workItemId: item.workItem.id,
        title: `#${callsign(item.workItem.id)} ${agentName} 目标已长时间运行`,
        body: `目标「${goal.objective.slice(0, 120)}」仍在持续推进，可随时查看进度或解除。`,
        kind: 'goal_long_run',
        urgency: 'silent_badge',
      };
    }
    // 活跃目标自主多轮续跑间隙，不因单轮短暂 review/waiting 误发打扰通知
    if (goal.status === 'active' && item.session.state !== 'question') {
      return undefined;
    }
  }
  if (item.session.state === 'running') return undefined;
  const kind = stateKind(item.session.state);
  if (!kind) return undefined;
  const round = item.session.rounds.at(-1);
  const label = kind === 'question' ? '问你' : kind === 'review' ? '待验收' : kind === 'waiting' ? '这一轮结束，等你' : '会话已中断';
  return {
    key: `${item.workItem.id}:${sessionRoundKey(item)}:${kind}`,
    workItemId: item.workItem.id,
    title: `#${callsign(item.workItem.id)} ${agentName} ${label}`,
    body: round?.conclusion?.split('\n').find(Boolean)?.slice(0, 180) ?? label,
    kind,
    urgency: classifyAttentionUrgency(kind),
  };
}

export function cockpitNotificationCandidates(snapshot: CockpitSnapshot): CockpitNotificationCandidate[] {
  return snapshot.items.flatMap(item => {
    const agent = snapshot.agents.find(candidate => candidate.id === item.stage.agentId)?.name ?? 'Claude';
    const candidate = cockpitNotificationCandidate(item, agent);
    return candidate ? [candidate] : [];
  });
}

interface SeenStore {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

function browserStorage(): SeenStore | undefined {
  try {
    return typeof localStorage === 'undefined' ? undefined : localStorage;
  } catch {
    return undefined;
  }
}

export class CockpitNotificationTracker {
  private readonly seen = new Set<string>();
  private initialized: boolean;
  private readonly storage: SeenStore | undefined;
  private readonly storageKey: string;
  private hostId?: string;

  constructor(coreUrl: string, storage: SeenStore | undefined = browserStorage(), hostId?: string) {
    this.storage = storage;
    this.hostId = hostId?.trim() || undefined;
    this.storageKey = this.hostId
      ? `${STORAGE_PREFIX}host:${this.hostId}`
      : `${STORAGE_PREFIX}${coreUrl}`;
    this.initialized = false;
    try {
      const savedValue = storage?.getItem(this.storageKey)
        ?? (this.hostId ? storage?.getItem(`${STORAGE_PREFIX}${coreUrl}`) : null);
      const saved = JSON.parse(savedValue ?? '[]');
      if (Array.isArray(saved)) for (const key of saved) if (typeof key === 'string') this.seen.add(key);
      // Treat the pre-marker seen list as an existing baseline during upgrade.
      this.initialized = storage?.getItem(`${this.storageKey}${INITIALIZED_SUFFIX}`) === '1'
        || (this.hostId ? storage?.getItem(`${STORAGE_PREFIX}${coreUrl}${INITIALIZED_SUFFIX}`) === '1' : false)
        || (savedValue !== null && savedValue !== undefined);
    } catch {
      // A malformed local preference must not prevent the cockpit from opening.
    }
  }

  setHostId(hostId?: string): void {
    this.hostId = hostId?.trim() || undefined;
  }

  seed(snapshot: CockpitSnapshot): void {
    if (this.initialized) return;
    for (const candidate of cockpitNotificationCandidates(snapshot)) this.seen.add(candidate.key);
    this.initialized = true;
    this.persist();
  }

  newCandidates(snapshot: CockpitSnapshot, policy?: StewardNotificationPolicy): CockpitNotificationCandidate[] {
    if (!this.initialized) {
      this.seed(snapshot);
      return [];
    }
    const result: CockpitNotificationCandidate[] = [];
    let dirty = false;
    for (const candidate of cockpitNotificationCandidates(snapshot)) {
      if (this.seen.has(candidate.key)) continue;
      // ST-11：仅对「管家已启用且正处于 tracking 托管中」的会话协调静音；非托管普通会话与旧客户端 100% 沿用原通知策略
      const activelyManaged = Boolean(policy?.stewardEnabled && policy.managedWorkItemIds.has(candidate.workItemId));
      if (activelyManaged) {
        const urgency = candidate.urgency ?? classifyAttentionUrgency(candidate.kind);
        if (urgency === 'silent_badge') {
          // 可等待事项只更新管家入口文字，不弹原生系统通知，也不压制未来若转为紧急审批的键
          continue;
        }
        if (policy?.stewardViewActive && policy?.stewardSeenKeys?.has(candidate.key)) {
          // P1-5：仅当用户正在管家视图内直接看到该紧急决定时才由管家视图接管去重，避免后台或普通会话中无声吞没紧急审批
          this.seen.add(candidate.key);
          dirty = true;
          continue;
        }
        if (policy?.focusActive) {
          // 专注时段内暂缓弹窗且不写入 seen，窗口结束后基于实时状态重新判定
          continue;
        }
      }
      this.seen.add(candidate.key);
      dirty = true;
      result.push(this.hostId ? { ...candidate, hostId: this.hostId } : candidate);
    }
    if (dirty) this.persist();
    return result;
  }

  markSeen(candidate: CockpitNotificationCandidate): void {
    if (this.seen.has(candidate.key)) return;
    this.seen.add(candidate.key);
    this.persist();
  }

  /** 发送系统通知失败时释放键，下一次刷新可以重试同一次等待。 */
  release(candidate: CockpitNotificationCandidate): void {
    if (!this.seen.delete(candidate.key)) return;
    this.persist();
  }

  private persist(): void {
    if (!this.storage) return;
    const values = [...this.seen].slice(-MAX_SEEN_KEYS);
    try {
      this.storage.setItem(this.storageKey, JSON.stringify(values));
      this.storage.setItem(`${this.storageKey}${INITIALIZED_SUFFIX}`, this.initialized ? '1' : '0');
    } catch { /* best effort */ }
  }
}

export async function listenCockpitNotificationActions(
  onTask: (workItemId: string, delegationId?: string, hostId?: string) => void,
): Promise<(() => void) | undefined> {
  if (!inTauri()) return undefined;
  const unlisten = await listen<string | { workItemId?: string; delegationId?: string; hostId?: string }>('cockpit-notification-clicked', event => {
    const raw = typeof event.payload === 'string' ? { workItemId: event.payload } : (event.payload ?? {});
    if (hasInvalidNotificationHostId(raw)) return;
    const id = notificationTaskId(raw);
    if (id) onTask(id, notificationDelegationId(raw), notificationHostId(raw));
  }, { target: 'main' });
  const pending = await invoke<string | { workItemId?: string; delegationId?: string; hostId?: string } | null>('take_pending_notification_task');
  const pendingObj = typeof pending === 'string' ? { workItemId: pending } : (pending ?? undefined);
  if (!hasInvalidNotificationHostId(pendingObj)) {
    const pendingId = notificationTaskId(pendingObj);
    if (pendingId) onTask(pendingId, notificationDelegationId(pendingObj), notificationHostId(pendingObj));
  }
  return unlisten;
}

interface NotificationActionTransport {
  available(): boolean;
  onAction(callback: Parameters<typeof tauriOnAction>[0]): Promise<PluginListener>;
}

export async function listenCockpitNotificationActionsWith(
  onTask: (workItemId: string, delegationId?: string, hostId?: string) => void,
  transport: NotificationActionTransport,
): Promise<(() => void) | undefined> {
  if (!transport.available()) return undefined;
  const listener: PluginListener = await transport.onAction(event => {
    const extra = event.notification?.extra;
    if (hasInvalidNotificationHostId(extra)) return;
    const id = notificationTaskId(extra);
    if (typeof id === 'string' && id.length > 0) {
      onTask(id, notificationDelegationId(extra), notificationHostId(extra));
    }
  });
  return () => { void listener.unregister(); };
}

export function notificationTaskId(extra: Record<string, unknown> | null | undefined): string | undefined {
  const id = extra?.workItemId;
  return typeof id === 'string' && /^[A-Za-z0-9-]{1,64}$/.test(id) ? id : undefined;
}

export function notificationDelegationId(extra: Record<string, unknown> | null | undefined): string | undefined {
  const id = extra?.delegationId;
  return typeof id === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(id) ? id : undefined;
}

export function notificationHostId(extra: Record<string, unknown> | null | undefined): string | undefined {
  const id = extra?.hostId;
  return typeof id === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(id) ? id : undefined;
}

/** 显式携带了非空但不合法的 hostId 时按 fail-closed 整条拒绝，防止降级静默误开当前主机 */
export function hasInvalidNotificationHostId(extra: Record<string, unknown> | null | undefined): boolean {
  if (!extra || extra.hostId === undefined || extra.hostId === null || extra.hostId === '') return false;
  return notificationHostId(extra) === undefined;
}

const defaultNotificationTransport: CockpitNotificationTransport = {
  available: inTauri,
  permissionState: () => invoke<CockpitNotificationPermission>('notification_permission_state'),
  isPermissionGranted: async () => (await invoke<CockpitNotificationPermission>('notification_permission_state')) === 'granted',
  requestPermission: () => invoke<CockpitNotificationPermission>('request_notification_permission'),
  sendNotification: payload => invoke<string>('send_native_notification', { payload }),
};

let permissionPromise: Promise<'granted' | 'denied' | 'unavailable'> | undefined;
async function notificationPermission(transport: CockpitNotificationTransport): Promise<'granted' | 'denied' | 'unavailable'> {
  if (!transport.available()) return 'unavailable';
  const request = async (): Promise<'granted' | 'denied' | 'unavailable'> => {
    if (transport.permissionState) {
      const state = await transport.permissionState();
      if (state === 'granted' || state === 'denied' || state === 'unavailable') return state;
      const requested = await transport.requestPermission();
      return requested === 'granted' ? 'granted' : requested === 'unavailable' ? 'unavailable' : 'denied';
    }
    if (await transport.isPermissionGranted()) return 'granted';
    if (transport.wasPermissionPrompted?.()) return 'denied';
    transport.markPermissionPrompted?.();
    return (await transport.requestPermission()) === 'granted' ? 'granted' : 'denied';
  };
  if (transport !== defaultNotificationTransport) {
    try { return await request(); } catch { return 'denied'; }
  }
  permissionPromise ??= request();
  try { return await permissionPromise; }
  catch { return 'denied'; }
  finally { permissionPromise = undefined; }
}

export async function sendCockpitNotification(candidate: CockpitNotificationCandidate, transport: CockpitNotificationTransport = defaultNotificationTransport): Promise<CockpitNotificationResult> {
  if (!transport.available()) return 'unavailable';
  const permission = await notificationPermission(transport);
  if (permission !== 'granted') return permission;
  try {
    const result = await transport.sendNotification({
      title: candidate.title,
      body: candidate.body,
      extra: {
        workItemId: candidate.workItemId,
        key: candidate.key,
        ...(candidate.hostId ? { hostId: candidate.hostId } : {}),
        ...(candidate.delegationId ? { delegationId: candidate.delegationId } : {}),
      },
      autoCancel: true,
      sound: 'Ping',
      group: 'agent-os-cockpit',
    });
    return result === 'unavailable' ? 'unavailable' : 'sent';
  } catch {
    return 'failed';
  }
}

export function shouldSuppressCockpitNotification(foreground: boolean, selectedWorkItemId: string | undefined, candidate: CockpitNotificationCandidate): boolean {
  return foreground && selectedWorkItemId === candidate.workItemId;
}
