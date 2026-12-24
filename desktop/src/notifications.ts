import { invoke, type PluginListener } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import type { onAction as tauriOnAction } from '@tauri-apps/plugin-notification';
import { inTauri } from './credentials.js';
import { compareDelegationsByLatestActivity, goalStatusLabel, isActiveDelegationStatus, type CockpitItem, type CockpitSnapshot, type SessionState } from './cockpit.js';
import { callsign } from './ui/dom.js';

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

function conclusionFingerprint(text?: string): string {
  const normalized = text?.trim() ?? '';
  if (!normalized) return '';
  let hash = 2166136261;
  for (let i = 0; i < normalized.length; i += 1) {
    hash ^= normalized.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return `:c${normalized.length}-${(hash >>> 0).toString(36)}`;
}

function sessionRoundKey(item: CockpitItem): string {
  const round = item.session.rounds.at(-1);
  return `${item.stage.attempts}:${round?.number ?? 0}${conclusionFingerprint(round?.conclusion)}`;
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
  if (item.session.state === 'running') {
    const approval = item.session.approvals.find(request => request.status === 'pending');
    if (approval) {
      return {
        key: `${item.workItem.id}:${item.stage.attempts}:approval:${approval.id}`,
        workItemId: item.workItem.id,
        title: `#${callsign(item.workItem.id)} ${agentName} 等你批准`,
        body: approval.detail ? `想用 ${approval.tool}：${approval.detail}` : `想用 ${approval.tool}`,
        kind: 'approval',
      };
    }
  }
  const collab = item.session.collaboration;
  if (collab) {
    if (collab.lifecycle?.phase === 'awaiting_plan_approval' && collab.lifecycle.plan) {
      const plan = collab.lifecycle.plan;
      const reason = plan.escalationReasons[0];
      return {
        key: `${item.workItem.id}:plan:${collab.lifecycle.chainId}:v${plan.version}`,
        workItemId: item.workItem.id,
        title: `#${callsign(item.workItem.id)} 执行方案等你审批`,
        body: (reason ? `${reason} · ${plan.goalSummary}` : plan.goalSummary).slice(0, 180),
        kind: 'delegation_approval',
      };
    }
    const childApproval = collab.pendingApprovals?.[0];
    if (childApproval) {
      const label = childApproval.kind === 'question'
        ? '子任务向你提问'
        : childApproval.kind === 'delegation_start'
          ? `子任务 ${childApproval.targetAgentId} 等你确认`
          : `子任务 ${childApproval.targetAgentId} 等你批准`;
      const questionPrompt = childApproval.kind === 'question'
        ? (childApproval.questions?.[0]?.question?.trim() || childApproval.detail?.trim() || '')
        : '';
      const body = childApproval.kind === 'question'
        ? (questionPrompt ? `${childApproval.title} · ${questionPrompt}` : childApproval.title).slice(0, 180)
        : childApproval.kind === 'delegation_start'
          ? (childApproval.detail ? `${childApproval.title} · ${childApproval.detail}` : childApproval.title).slice(0, 180)
          : (childApproval.detail ? `${childApproval.title} · 想用 ${childApproval.tool}：${childApproval.detail}` : `${childApproval.title} · 想用 ${childApproval.tool}`).slice(0, 180);
      return {
        key: `${item.workItem.id}:delegation:${childApproval.delegationId}:approval:${childApproval.approvalId}`,
        workItemId: item.workItem.id,
        delegationId: childApproval.delegationId,
        title: `#${callsign(item.workItem.id)} ${label}`,
        body,
        kind: 'delegation_approval',
      };
    }
    const held = [...collab.delegations]
      .filter(d => d.task && !d.task.waived && !d.task.stopping && Boolean(d.task.hold) && d.startApprovalStatus !== 'pending')
      .sort(compareDelegationsByLatestActivity)[0];
    if (held) {
      return {
        key: `${item.workItem.id}:delegation:${held.id}:hold:${held.task!.revision}`,
        workItemId: item.workItem.id,
        delegationId: held.id,
        title: `#${callsign(item.workItem.id)} 协作任务等你确认`,
        body: `${held.title} · ${held.task!.hold}`.slice(0, 180),
        kind: 'delegation_attention',
      };
    }
    const breach = [...collab.delegations]
      .filter(d => d.readonlyBreachFiles && d.readonlyBreachFiles.length > 0 && !d.deliveredToParent)
      .sort(compareDelegationsByLatestActivity)[0];
    if (breach) {
      return {
        key: `${item.workItem.id}:delegation:${breach.id}:readonly_breach:${breach.continuedFromRun}:${breach.finishedAt ?? ''}`,
        workItemId: item.workItem.id,
        delegationId: breach.id,
        title: `#${callsign(item.workItem.id)} 只读子任务修改了工作区`,
        body: `子任务「${breach.title}」改动了 ${breach.readonlyBreachFiles!.slice(0, 3).join('、')}，请检查改动。`,
        kind: 'delegation_attention',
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
      const preferredStatus = collab.blockedReason === 'stop_unconfirmed'
        ? 'stop_unconfirmed'
        : collab.blockedReason === 'rate_limited'
          ? 'rate_limited'
          : collab.blockedReason === 'consecutive_failures'
            ? 'failed'
            : undefined;
      const targetDel = [...collab.delegations]
        .filter(d => preferredStatus ? d.status === preferredStatus : (d.status === 'rate_limited' || d.status === 'failed'))
        .sort(compareDelegationsByLatestActivity)[0]
        ?? [...collab.delegations]
          .filter(d => d.status === 'rate_limited' || d.status === 'failed')
          .sort(compareDelegationsByLatestActivity)[0];
      return {
        key: `${item.workItem.id}:delegation:${collab.activeChainId ?? 'chain'}:${collab.blockedReason}:${collab.activeChainUsed}:${targetDel?.id ?? ''}`,
        workItemId: item.workItem.id,
        ...(targetDel ? { delegationId: targetDel.id } : {}),
        title: `#${callsign(item.workItem.id)} ${reasonTitle}`,
        body: (collab.blockedDetail ?? reasonTitle).slice(0, 180),
        kind: 'delegation_attention',
      };
    }
    const longRun = collab.delegations.find(d => isActiveDelegationStatus(d.status) && d.longRunRemindedAt);
    if (longRun) {
      return {
        key: `${item.workItem.id}:delegation:${longRun.id}:long_run:${longRun.longRunRemindedAt}`,
        workItemId: item.workItem.id,
        delegationId: longRun.id,
        title: `#${callsign(item.workItem.id)} 子任务 ${longRun.targetAgentId} 已长时间运行`,
        body: `子任务「${longRun.title}」仍在执行，可点击右侧透视或取消。`,
        kind: 'delegation_long_run',
      };
    }
    // 子任务运行中且未暂停自动续跑时，不因父会话处于短暂等待状态提前发完成通知
    if (collab.waitingForDelegations && !collab.autoResumePaused && item.session.state !== 'question' && item.session.state !== 'interrupted') {
      return undefined;
    }
  }
  const goal = item.session.goal;
  if (goal) {
    if (goal.status === 'blocked' || goal.status === 'usageLimited' || goal.status === 'budgetLimited') {
      const label = goalStatusLabel(goal.status);
      return {
        key: `${item.workItem.id}:${item.stage.attempts}:goal:${goal.status}:${goal.updatedAt}`,
        workItemId: item.workItem.id,
        title: `#${callsign(item.workItem.id)} ${agentName} ${label}`,
        body: (goal.statusDetail || goal.objective).slice(0, 180),
        kind: 'goal_attention',
      };
    }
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
      if (item.session.state !== 'question' && item.session.state !== 'interrupted' && !isSubsequentNormalRound) {
        return {
          key: `${item.workItem.id}:${item.stage.attempts}:goal:complete:${goal.startedAt}:${goal.updatedAt}`,
          workItemId: item.workItem.id,
          title: `#${callsign(item.workItem.id)} ${agentName} 目标已完成`,
          body: (round?.conclusion?.split('\n').find(Boolean) ?? goal.objective).slice(0, 180),
          kind: 'goal_complete',
        };
      }
    }
    if (goal.status === 'active' && goal.longRunRemindedAt) {
      return {
        key: `${item.workItem.id}:${item.stage.attempts}:goal:long_run:${goal.longRunRemindedAt}`,
        workItemId: item.workItem.id,
        title: `#${callsign(item.workItem.id)} ${agentName} 目标已长时间运行`,
        body: `目标「${goal.objective.slice(0, 120)}」仍在持续推进，可随时查看进度或解除。`,
        kind: 'goal_long_run',
      };
    }
    // 活跃目标自主多轮续跑间隙，不因单轮短暂 review/waiting 误发打扰通知
    if (goal.status === 'active' && item.session.state !== 'question' && item.session.state !== 'interrupted') {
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

  newCandidates(snapshot: CockpitSnapshot): CockpitNotificationCandidate[] {
    if (!this.initialized) {
      this.seed(snapshot);
      return [];
    }
    const result: CockpitNotificationCandidate[] = [];
    for (const candidate of cockpitNotificationCandidates(snapshot)) {
      if (this.seen.has(candidate.key)) continue;
      this.seen.add(candidate.key);
      result.push(this.hostId ? { ...candidate, hostId: this.hostId } : candidate);
    }
    if (result.length) this.persist();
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
