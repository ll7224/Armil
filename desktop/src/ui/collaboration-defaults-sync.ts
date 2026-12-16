/**
 * 桌面端自主协作默认策略状态机（独立领域模块，不膨胀 cockpit.ts Hub）。
 *
 * 职责：
 * 1. 维护全局/项目默认策略的乐观值、最后确认值、新建草稿以及跨项目/跨会话「同步为新会话默认」勾选记忆；
 * 2. 串行化全局默认 PUT 写入队列，提供提交前 awaitFlushIfPending()（失败时中止提交防止按旧授权静默创建）；
 * 3. 用单调写入代次（gen）和能力降级代次（resetEpoch）拦截迟到的 /api/v1/cockpit GET 与降级后的在途 PUT 回包；
 * 4. 在旧版核心不支持服务端默认策略时，自动记住 404/405/501 并回退按 baseUrl 隔离的本地偏好。
 */
import type { CockpitSnapshot } from '../cockpit.js';
import { loadPreference, savePreference } from '../credentials.js';
import type { SessionCollaborationPolicy, SessionCollaborationPolicyInput } from '../types.js';
import { defaultPolicySnapshot, type CollaborationPanel, type Scope } from './collaboration-settings.js';

export interface CollabDefaultFlushResult {
  ok: boolean;
  error?: string;
}

export interface CollaborationDefaultsSyncHost {
  readonly baseUrl: string;
  supportsDefaults: () => boolean;
  canSyncCore: () => boolean;
  saveRemote?: (
    input: SessionCollaborationPolicyInput & { scope?: 'global' | 'project'; projectId?: string },
  ) => Promise<{ policy: SessionCollaborationPolicy; scope: 'global' | 'project' }>;
  getActivePanel: () => CollaborationPanel | undefined;
  onSaved: (panel: CollaborationPanel | undefined) => void;
  onError: (panel: CollaborationPanel | undefined, message: string) => void;
}

function toFullPolicy(policy: SessionCollaborationPolicyInput): SessionCollaborationPolicy {
  return {
    ...policy,
    strategy: policy.strategy ?? 'auto',
    maxDelegationsPerChain: policy.maxDelegationsPerChain ?? 6,
    maxParallelReadonly: policy.maxParallelReadonly ?? 3,
    maxDepth: 1,
    longRunRemindMinutes: policy.longRunRemindMinutes ?? 30,
  };
}

export class CollaborationDefaultsSync {
  currentDefault?: SessionCollaborationPolicy;
  confirmedDefault?: SessionCollaborationPolicy;
  projectDefaults: Record<string, SessionCollaborationPolicy> = {};
  readonly newPolicies = new Map<string, SessionCollaborationPolicyInput>();
  readonly newAlsoDefault = new Map<string, boolean>();
  readonly sessionAlsoDefault = new Map<string, boolean>();

  private saveInFlight = false;
  private saveQueued?: { projectId: string; policy: SessionCollaborationPolicyInput; panel?: CollaborationPanel };
  private flushPromise?: Promise<CollabDefaultFlushResult>;
  private gen = 0;
  private resetEpoch = 0;
  private remoteDefaultsUnsupported = false;

  constructor(private readonly host: CollaborationDefaultsSyncHost) {}

  seed(initial?: Pick<CockpitSnapshot, 'collaborationDefault' | 'collaborationProjectDefaults'>): void {
    this.currentDefault = initial?.collaborationDefault;
    this.confirmedDefault = initial?.collaborationDefault;
    this.projectDefaults = initial?.collaborationProjectDefaults ? { ...initial.collaborationProjectDefaults } : {};
  }

  captureGeneration(): { gen: number; resetEpoch: number } {
    return { gen: this.gen, resetEpoch: this.resetEpoch };
  }

  usesRemoteDefaults(): boolean {
    return this.host.supportsDefaults() && !this.remoteDefaultsUnsupported;
  }

  applySnapshot(
    snapshot: Pick<CockpitSnapshot, 'collaborationDefault' | 'collaborationProjectDefaults'>,
    start: { gen: number; resetEpoch: number },
    v3Allowed: boolean,
  ): void {
    if (!v3Allowed || this.resetEpoch !== start.resetEpoch) return;
    // 桌面端不写项目级默认，项目级覆盖始终采用最新快照，避免全局写入代次变化时丢弃移动端刚保存的项目默认
    this.projectDefaults = snapshot.collaborationProjectDefaults ? { ...snapshot.collaborationProjectDefaults } : {};
    if (this.gen === start.gen) {
      this.confirmedDefault = snapshot.collaborationDefault;
      if (!this.saveInFlight && !this.saveQueued) {
        this.currentDefault = snapshot.collaborationDefault;
      }
    }
  }

  handleCapabilityReset(opts: { clearDrafts: boolean }): void {
    this.resetEpoch += 1;
    this.gen += 1;
    this.currentDefault = undefined;
    this.confirmedDefault = undefined;
    this.projectDefaults = {};
    this.saveQueued = undefined;
    if (opts.clearDrafts) {
      this.newPolicies.clear();
      this.newAlsoDefault.clear();
      this.sessionAlsoDefault.clear();
    }
  }

  clearRemoteUnsupported(): void {
    this.remoteDefaultsUnsupported = false;
  }

  alsoDefaultFor(scope: Scope, key: string): boolean | undefined {
    return scope === 'new' ? this.newAlsoDefault.get(key) : this.sessionAlsoDefault.get(key);
  }

  setAlsoDefault(scope: Scope, key: string, value: boolean): void {
    if (!key) return;
    if (scope === 'new') this.newAlsoDefault.set(key, value);
    else this.sessionAlsoDefault.set(key, value);
  }

  pruneSessions(validStageIds: Set<string>): void {
    for (const sid of this.sessionAlsoDefault.keys()) {
      if (!validStageIds.has(sid)) this.sessionAlsoDefault.delete(sid);
    }
  }

  clearNewDraft(projectId: string): void {
    this.newPolicies.delete(projectId);
    this.newAlsoDefault.delete(projectId);
  }

  resolvedDefault(projectId: string): SessionCollaborationPolicyInput {
    if (projectId && this.projectDefaults[projectId]) {
      return defaultPolicySnapshot(this.projectDefaults[projectId]);
    }
    if (this.currentDefault) return defaultPolicySnapshot(this.currentDefault);
    // 支持服务端默认策略的核心以 SQLite 为唯一真源（空即未开启），仅旧版核心回退按 baseUrl 隔离的本地偏好
    if (this.usesRemoteDefaults()) return { enabled: false };
    const defaults = loadPreference<Record<string, SessionCollaborationPolicyInput>>('collaborationDefaults', {});
    const saved = defaults[`${this.host.baseUrl}:__global__`]
      ?? (projectId ? defaults[`${this.host.baseUrl}:${projectId}`] : undefined);
    return saved ? defaultPolicySnapshot(saved) : { enabled: false };
  }

  saveGlobal(
    projectId: string,
    policy: SessionCollaborationPolicyInput,
    options: { preserveExistingReview?: boolean } = {},
  ): void {
    const baseline = this.currentDefault ?? this.confirmedDefault;
    const next = defaultPolicySnapshot(policy, baseline, options);
    const optimistic = toFullPolicy(next);

    const canSync = Boolean(this.host.saveRemote) && this.host.canSyncCore() && !this.remoteDefaultsUnsupported;
    this.currentDefault = optimistic;

    if (!canSync) {
      this.gen += 1;
      this.confirmedDefault = optimistic;
      this.persistLocal(projectId, next);
      return;
    }

    this.saveQueued = { projectId, policy: next, panel: this.host.getActivePanel() };
    if (!this.saveInFlight) {
      this.flushPromise = this.pumpSaves();
    }
  }

  awaitFlushIfPending(): Promise<CollabDefaultFlushResult> | undefined {
    return this.flushPromise;
  }

  private persistLocal(projectId: string, saved: SessionCollaborationPolicyInput): void {
    const defaults = loadPreference<Record<string, SessionCollaborationPolicyInput>>('collaborationDefaults', {});
    savePreference('collaborationDefaults', {
      ...defaults,
      [`${this.host.baseUrl}:__global__`]: saved,
      ...(projectId ? { [`${this.host.baseUrl}:${projectId}`]: saved } : {}),
    });
  }

  private async pumpSaves(): Promise<CollabDefaultFlushResult> {
    this.saveInFlight = true;
    let result: CollabDefaultFlushResult = { ok: true };
    try {
      while (this.saveQueued) {
        const job = this.saveQueued;
        this.saveQueued = undefined;
        const epochAtPut = this.resetEpoch;
        try {
          const res = await this.host.saveRemote!({ ...job.policy, scope: 'global' });
          if (this.resetEpoch !== epochAtPut) {
            result = { ok: false, error: '核心协作能力已变化，请重新确认协作设置' };
            break;
          }
          const confirmed = res?.policy ?? toFullPolicy(job.policy);
          this.gen += 1;
          this.confirmedDefault = confirmed;
          this.persistLocal(job.projectId, defaultPolicySnapshot(confirmed));
          result = { ok: true };
          if (!this.saveQueued) {
            this.currentDefault = confirmed;
            this.host.onSaved(job.panel);
          }
        } catch (err: unknown) {
          if (this.resetEpoch !== epochAtPut) {
            result = { ok: false, error: '核心协作能力已变化，请重新确认协作设置' };
            break;
          }
          const status = (err as { status?: number } | null)?.status;
          if (status === 404 || status === 405 || status === 501) {
            this.remoteDefaultsUnsupported = true;
            const fallbackConfirmed = toFullPolicy(job.policy);
            this.gen += 1;
            this.confirmedDefault = fallbackConfirmed;
            this.persistLocal(job.projectId, job.policy);
            result = { ok: true };
            continue;
          }
          const message = err instanceof Error ? err.message : '保存默认协作策略失败';
          result = { ok: false, error: message };
          if (!this.saveQueued) {
            this.currentDefault = this.confirmedDefault;
            this.host.onError(job.panel, message);
          }
        }
      }
      return result;
    } finally {
      this.saveInFlight = false;
      this.flushPromise = undefined;
    }
  }
}
