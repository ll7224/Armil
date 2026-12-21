import type { Route, TaskCommand } from '../../src/task-center/collaboration-v3.js';
/**
 * 核心管理 API 客户端：所有请求都带管理员令牌（Bearer）。
 */
import { AuthError } from './sse.js';
import type { HistoryEvent } from './timeline.js';
import type { ConnectionDiagnosticRequest, ConnectionDiagnosticResult, BoardItem, CoreManagedBy, CoreRestartResponse, CoreRestartRunningSession, CoreRuntimeMeta, Discussion, DiscussionMessage, ProjectDiscussion, ProjectPlan, ProjectSuggestion, ProjectDiscussionMessage, Escalation, GateAction, GateApproval, IntakeReport, IssueCandidate, NewWorkItem, ProductArtifact, ProjectSummary, SetupChange, SetupSnapshot, Snapshot, WorkItemDetail, WorkItem, WorkItemInstruction, WorkItemRelation, Machine, Machines, MachineSettings, JoinCode } from './types.js';

export interface HealthCapabilitiesResponse {
  ok: boolean;
  protocolVersion?: number;
  hostId?: string;
  capabilities?: {
    mobilePairing?: boolean;
    keepAwake?: boolean;
    pushRelay?: boolean;
    multiHost?: boolean;
    remoteDesktopPairing?: boolean;
    collaborationV2?: boolean;
    collaborationV3?: boolean;
    collaborationDefaults?: boolean;
    coreRestart?: boolean;
    dynamicEngines?: boolean;
    mcpCollaboration?: boolean;
  };
  runtime?: CoreRuntimeMeta;
}

export type DevicePlatform = 'ios' | 'android' | 'macos' | 'other';
export type DeviceScope = 'mobile_cockpit' | 'remote_desktop';

export interface AuthWhoAmIResponse {
  kind: 'admin' | 'device';
  scope?: DeviceScope;
  actor: string;
  deviceId?: string;
  deviceName?: string;
  platform?: DevicePlatform;
  hostId?: string;
  hostName: string;
  remoteProjectAddAllowed?: boolean;
  protocolVersion: number;
}

export interface MobileDeviceView {
  deviceId: string;
  deviceName: string;
  platform: DevicePlatform;
  scope?: DeviceScope;
  appVersion: string;
  actor: string;
  createdAt: string;
  lastSeenAt?: string;
  revokedAt?: string;
}

export interface PairChallengeResponse {
  challengeId: string;
  code: string;
  scope?: DeviceScope;
  hostId?: string;
  hostName?: string;
  expiresAt: string;
  ttlSeconds: number;
  endpoint: string;
  qrPayload: string;
  pairingBundle?: string;
  tailscale: {
    installed: boolean;
    serveUrl?: string;
    dnsName?: string;
    warning?: string;
  };
}

export interface PairChallengeStatusResponse {
  challengeId: string;
  scope: DeviceScope;
  status: 'pending' | 'consumed' | 'expired';
  expiresAt: string;
  consumedDevice?: MobileDeviceView;
}

export interface PairRedeemResponse {
  deviceId: string;
  deviceName: string;
  platform: DevicePlatform;
  scope: DeviceScope;
  actor: string;
  token: string;
  hostId: string;
  hostName: string;
  createdAt: string;
}

export interface HostIdentityView {
  hostId: string;
  hostName: string;
  customName: string;
  osHostname: string;
}

export interface RemoteHostPolicy {
  allowedProjectRoots: string[];
  permissionModeCap: 'default' | 'auto' | null;
}

export interface HostSummaryResponse {
  hostId: string;
  hostName: string;
  protocolVersion: number;
  cockpitAvailable: boolean;
  attentionCount: number;
  runningCount: number;
  activeSessionCount: number;
  keepAwakeActive: boolean;
  acPower: boolean | null;
  asOfSeq: number;
}

export interface HostKeepAwakeStatus {
  supported: boolean;
  enabled: boolean;
  active: boolean;
  pid?: number;
  acPower: boolean | null;
}

export type PushRelayProvider = 'none' | 'ntfy' | 'bark' | 'webhook';

export interface PushRelaySettings {
  provider: PushRelayProvider;
  serverUrl: string;
  topic: string;
  hasSecret: boolean;
  secretPreview: string;
  redacted: boolean;
  includeHostName?: boolean;
  suppressWhenDesktopActiveSeconds: number;
}

export interface PushRelayPatch {
  provider?: PushRelayProvider;
  serverUrl?: string;
  topic?: string;
  secret?: string;
  clearSecret?: boolean;
  redacted?: boolean;
  confirmFullPreview?: boolean;
  includeHostName?: boolean;
  suppressWhenDesktopActiveSeconds?: number;
}

export interface PushRelayTestResult {
  ok: boolean;
  outcome: 'sent' | 'disabled' | 'duplicate' | 'suppressed_desktop_active' | 'failed';
  provider: PushRelayProvider;
  status?: number;
  latencyMs?: number;
  error?: string;
}

/** 待管理员处理的全部事项 */
export interface PendingDecisions {
  gates: GateApproval[];
  clarifications: ProductArtifact[];
  escalations: Escalation[];
  /** 建议区：未自动准入的 Issue 候选 */
  candidates: IssueCandidate[];
  /** 仍处于影子模式的项目的收录概况 */
  intakes: IntakeReport[];
  /** 待批准的改变方案（运行中纠正，PC-02）；旧核心没有该接口时为空 */
  instructions: WorkItemInstruction[];
  /** 等批准的任务关系（PC-03）；旧核心没有该接口时为空 */
  relations?: WorkItemRelation[];
}

export interface CoreClientOptions {
  /** 同步代次/失效判定：在守卫前后确认连接未被废弃（P0-01 Path C-4） */
  isDisposed?: () => boolean;
  /** 同步发送就绪判定：在 await 守卫恢复后、真正调用 fetch/SSE 前确认连接仍处于 ready 且未进入 restarting/disposed */
  isReadyToSend?: () => boolean;
  /** 发出任何携带 Authorization Bearer 的请求前执行的守卫（例如 Sidecar 断线后暂停发令，直到 Supervisor 重新核验归属） */
  beforeAuthenticatedRequest?: () => Promise<void> | void;
  /** 底层传输异常（连接被拒/进程崩溃/端口断开）时回调，用于立刻挂起 Sidecar 鉴权通道 */
  onTransportError?: (error: unknown) => void;
}

export class CoreClient {
  /**
   * @param baseUrl 核心地址，例如 http://127.0.0.1:7420（末尾不带斜杠）
   * @param token 管理员令牌（从钥匙串读取）
   */
  constructor(
    readonly baseUrl: string,
    readonly token: string,
    private readonly options?: CoreClientOptions,
  ) {}

  /** 供 LiveBoard / SSE 等协同模块同步检查当前连接是否允许发出带 Bearer 的请求（未失效且未处于重启/待核验态） */
  isReadyToSend(): boolean {
    if (this.options?.isDisposed?.()) return false;
    if (this.options?.isReadyToSend && !this.options.isReadyToSend()) return false;
    return true;
  }

  /** 统一受保护的鉴权 fetch 入口（所有 JSON / Blob / 409 冲突接口共用，杜绝旁路发送 Bearer，P0-01 Path C-1/C-4） */
  private async authenticatedFetch(path: string, init: RequestInit = {}, defaultContentType?: string): Promise<Response> {
    if (this.options?.isDisposed?.()) {
      throw new Error('当前连接已失效，已阻止发送凭据');
    }
    if (this.options?.beforeAuthenticatedRequest) {
      await this.options.beforeAuthenticatedRequest();
    }
    // P0-01 Path C-4：await 守卫恢复后立即同步复核代次与就绪态，杜绝同一 tick 内返回连接页或进入重启后的在途请求继续发令
    if (this.options?.isDisposed?.()) {
      throw new Error('当前连接已失效，已阻止发送凭据');
    }
    if (this.options?.isReadyToSend && !this.options.isReadyToSend()) {
      throw new Error('内置核心正在重启或重新核验归属，已暂停发送凭据');
    }
    const headers: Record<string, string> = {
      authorization: `Bearer ${this.token}`,
      ...(defaultContentType ? { 'content-type': defaultContentType } : {}),
    };
    if (init.headers) {
      const incoming = new Headers(init.headers);
      incoming.forEach((value, key) => { headers[key] = value; });
    }
    try {
      return await fetch(`${this.baseUrl}${path}`, {
        ...init,
        headers,
      });
    } catch (error) {
      if ((error as { name?: string })?.name !== 'AbortError') {
        this.options?.onTransportError?.(error);
      }
      throw error;
    }
  }

  private async request<T>(path: string, init: RequestInit = {}): Promise<T> {
    const res = await this.authenticatedFetch(path, init, 'application/json');
    if (res.status === 401) {
      const body = await res.json().catch(() => ({})) as { error?: string; code?: string };
      throw new AuthError(body.error ?? '令牌无效或已被吊销', body.code);
    }
    const body = await res.json().catch(() => ({})) as T & {
      error?: string;
      code?: string;
      managedBy?: CoreManagedBy;
      runningSessions?: CoreRestartRunningSession[];
      activeDelegations?: Array<{ id: string; title: string; targetAgentId: string; status: string }>;
    };
    if (!res.ok) {
      throw Object.assign(new Error(body.error ?? `HTTP ${res.status}`), {
        status: res.status,
        ...(body.code ? { code: body.code } : {}),
        ...(body.managedBy ? { managedBy: body.managedBy } : {}),
        ...(body.runningSessions ? { runningSessions: body.runningSessions } : {}),
        ...(body.activeDelegations ? { activeDelegations: body.activeDelegations } : {}),
      });
    }
    return body;
  }

  /** 健康检查不需要令牌，用于判断地址是否正确 */
  async health(): Promise<boolean> {
    try {
      const res = await fetch(`${this.baseUrl}/api/v1/health`);
      return res.ok;
    } catch {
      return false;
    }
  }

  coordinationIndex(): Promise<import('./coordination.js').CoordinationIndex> { return this.request('/api/v1/coordination/conversations'); }
  coordinationCreate(input: Omit<import('./coordination.js').CoordinationConversation,'id'|'createdAt'>): Promise<import('./coordination.js').CoordinationConversation> { return this.request('/api/v1/coordination/conversations',{method:'POST',body:JSON.stringify(input)}); }
  coordinationHistory(id:string,before?:number): Promise<import('./coordination.js').CoordinationSnapshot> { return this.request(`/api/v1/coordination/conversations/${encodeURIComponent(id)}/messages${before?`?before=${before}`:''}`); }
  coordinationPost(id:string,input:{body:string;clientKey:string;intent?:'discuss'|'delegate';scope?:string|null}): Promise<import('./coordination.js').CoordinationMessage> { return this.request(`/api/v1/coordination/conversations/${encodeURIComponent(id)}/messages`,{method:'POST',body:JSON.stringify(input)}); }
  /** 协调的运行状态（PC-05）：是否暂停、正在处理、排队与失败的输入 */
  /** 执行中的 Agent 在做什么（大厅 L6 的第一步：旁观） */
  stageActivity(stageId:string,attempt?:number): Promise<import('./types.js').StageActivity> { return this.request(`/api/v1/stages/${encodeURIComponent(stageId)}/activity${attempt?`?attempt=${attempt}`:''}`); }
  /** 给执行中的 Agent 补充一条消息（PC-07 第一片）；不能补充时核心以 409 说明原因 */
  /** 给会话发消息；attachments 为已上传附件的 id，skills 为显式引用的 Skill（只适用于本机驾驶舱会话） */
  sendStageInput(
    stageId: string,
    body: string,
    attachments: string[] = [],
    skills: Array<{ name: string; path?: string }> = [],
    clientMessageId?: string,
    delegation?: Pick<TaskCommand, 'revision' | 'runNo' | 'attemptNo'>,
    deliveryMode?: import('./cockpit.js').FollowUpDeliveryMode,
  ): Promise<{ seq?: number; queued?: import('./cockpit.js').SessionQueuedInput; deliveryMode?: string; deduplicated?: boolean }> {
    return this.request(`/api/v1/stages/${encodeURIComponent(stageId)}/input`, {
      method: 'POST',
      ...(clientMessageId ? { headers: { 'x-idempotency-key': clientMessageId } } : {}),
      body: JSON.stringify({
        body,
        ...(delegation ? { delegation } : {}),
        ...(attachments.length ? { attachments } : {}),
        ...(skills.length ? { skills } : {}),
        ...(deliveryMode ? { deliveryMode } : {}),
      }),
    });
  }
  updateStageQueueItem(
    stageId: string,
    queueId: string,
    patch: { body?: string; attachments?: string[]; skills?: Array<{ name: string; path?: string }>; moveToTop?: boolean },
  ): Promise<{ queued: import('./cockpit.js').SessionQueuedInput }> {
    return this.request(`/api/v1/stages/${encodeURIComponent(stageId)}/queue/${encodeURIComponent(queueId)}`, {
      method: 'PATCH',
      body: JSON.stringify(patch),
    });
  }
  deleteStageQueueItem(stageId: string, queueId: string): Promise<{ ok: boolean }> {
    return this.request(`/api/v1/stages/${encodeURIComponent(stageId)}/queue/${encodeURIComponent(queueId)}`, {
      method: 'DELETE',
    });
  }
  steerStageQueueItem(
    stageId: string,
    queueId: string,
    expectedMode?: 'native-steer' | 'interrupt-redirect',
  ): Promise<{ status: 'dispatched' | 'steering'; seq?: number; queued?: import('./cockpit.js').SessionQueuedInput }> {
    return this.request(`/api/v1/stages/${encodeURIComponent(stageId)}/queue/${encodeURIComponent(queueId)}/steer`, {
      method: 'POST',
      body: JSON.stringify(expectedMode ? { expectedMode } : {}),
    });
  }
  resumeStageQueue(stageId: string): Promise<{ resumed: boolean; dispatchedSeq?: number }> {
    return this.request(`/api/v1/stages/${encodeURIComponent(stageId)}/queue/resume`, {
      method: 'POST',
      body: JSON.stringify({}),
    });
  }
  /** 重试失败消息或切号重发（支持原地重试与有副作用时继续执行） */
  retryStageInput(
    stageId: string,
    payload: {
      attempt: number;
      seq: number;
      kind: 'inbox' | 'wakeup' | 'initial';
      inputId?: string;
      mode?: 'retry' | 'continue';
      accountId?: string;
    },
  ): Promise<{ ok: boolean; seq: number; mode: 'retry' | 'continue'; delivery: 'live' | 'resume' | 'restart' }> {
    return this.request(`/api/v1/stages/${encodeURIComponent(stageId)}/retry-input`, {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  }
  runStageCommand(
    stageId: string,
    attempt: number,
    name: string,
    args?: string,
  ): Promise<{ accepted: boolean; seq: number; isMaintenanceCommand: boolean; event?: import('./cockpit.js').SessionSystemEvent }> {
    return this.request(`/api/v1/stages/${encodeURIComponent(stageId)}/command?attempt=${attempt}`, {
      method: 'POST',
      body: JSON.stringify({ name, ...(args ? { args } : {}) }),
    });
  }
  setSessionGoal(
    stageId: string,
    attempt: number,
    payload: { objective: string; tokenBudget?: number | null },
  ): Promise<import('./cockpit.js').GoalActionResult> {
    return this.request(`/api/v1/stages/${encodeURIComponent(stageId)}/goal?attempt=${attempt}`, {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  }
  pauseSessionGoal(stageId: string, attempt: number): Promise<import('./cockpit.js').GoalActionResult> {
    return this.request(`/api/v1/stages/${encodeURIComponent(stageId)}/goal/pause?attempt=${attempt}`, {
      method: 'POST',
      body: '{}',
    });
  }
  resumeSessionGoal(
    stageId: string,
    attempt: number,
    payload?: { tokenBudget?: number | null },
  ): Promise<import('./cockpit.js').GoalActionResult> {
    return this.request(`/api/v1/stages/${encodeURIComponent(stageId)}/goal/resume?attempt=${attempt}`, {
      method: 'POST',
      body: JSON.stringify(payload ?? {}),
    });
  }
  clearSessionGoal(
    stageId: string,
    attempt: number,
    options?: { confirmInterrupt?: boolean },
  ): Promise<import('./cockpit.js').GoalActionResult> {
    const query = options?.confirmInterrupt ? `&confirmInterrupt=true` : '';
    return this.request(`/api/v1/stages/${encodeURIComponent(stageId)}/goal?attempt=${attempt}${query}`, {
      method: 'DELETE',
      body: JSON.stringify(options ?? {}),
    });
  }
  /** 上传一个附件：请求体是文件原始字节，文件名经 X-Attachment-Name（URI 编码）传 */
  uploadAttachment(file: Blob, name: string): Promise<import('./cockpit.js').SessionAttachment> {
    return this.request('/api/v1/attachments', { method: 'POST', body: file,
      headers: { 'content-type': file.type || 'application/octet-stream', 'x-attachment-name': encodeURIComponent(name) } });
  }
  /** 读取附件内容（预览用）；Bearer 令牌不能放进 <img src>，所以先取成 Blob 再生成 blob: 地址 */
  /** 浏览会话 worktree 里的文件 / 目录（附 etag、mtimeMs 与可写状态） */
  sessionFile(stageId: string, attempt: number, path: string): Promise<import('./cockpit.js').WorktreeFile> {
    return this.request(`/api/v1/stages/${encodeURIComponent(stageId)}/files?attempt=${attempt}&path=${encodeURIComponent(path)}`);
  }
  /** 递归读取会话 worktree 的可筛选目录树并叠加 Git 变更状态（兼容已卸载快照） */
  sessionFileTree(stageId: string, attempt: number, options?: { query?: string; onlyChanged?: boolean }): Promise<import('./cockpit.js').WorktreeTreeResponse> {
    const params = new URLSearchParams({ attempt: String(attempt) });
    if (options?.query?.trim()) params.set('query', options.query.trim());
    if (options?.onlyChanged) params.set('onlyChanged', '1');
    return this.request(`/api/v1/stages/${encodeURIComponent(stageId)}/files/tree?${params.toString()}`);
  }
  /** 以乐观锁安全写回会话 worktree 中的已有文本文件；遇到 409 并发冲突时返回 conflict 结果，不静默覆盖 */
  async writeSessionFile(
    stageId: string,
    attempt: number,
    payload: { path: string; content: string; expectedEtag: string },
  ): Promise<import('./cockpit.js').WorktreeFileWriteOutcome> {
    const res = await this.authenticatedFetch(
      `/api/v1/stages/${encodeURIComponent(stageId)}/files?attempt=${attempt}`,
      {
        method: 'PUT',
        body: JSON.stringify(payload),
      },
      'application/json',
    );
    if (res.status === 401) {
      const body = await res.json().catch(() => ({})) as { error?: string; code?: string };
      throw new AuthError(body.error ?? '令牌无效或已被吊销', body.code);
    }
    const body = await res.json().catch(() => ({})) as import('./cockpit.js').WorktreeFileWriteOutcome & { error?: string; message?: string };
    if (res.status === 409 && 'conflict' in body && body.conflict) return body;
    if (!res.ok) throw Object.assign(new Error(body.error ?? body.message ?? `HTTP ${res.status}`), { status: res.status });
    return body;
  }
  /** 会话 worktree 里一张图片的原始字节，用来生成 blob: 预览 */
  async sessionFileBlob(stageId: string, attempt: number, path: string): Promise<Blob> {
    const res = await this.authenticatedFetch(`/api/v1/stages/${encodeURIComponent(stageId)}/files/raw?attempt=${attempt}&path=${encodeURIComponent(path)}`);
    if (res.status === 401) {
      const body = await res.json().catch(() => ({})) as { error?: string; code?: string };
      throw new AuthError(body.error ?? '令牌无效或已被吊销', body.code);
    }
    if (!res.ok) { const body = await res.json().catch(() => ({})) as { error?: string }; throw new Error(body.error ?? `HTTP ${res.status}`); }
    return res.blob();
  }
  async attachmentBlob(id: string): Promise<Blob> {
    const res = await this.authenticatedFetch(`/api/v1/attachments/${encodeURIComponent(id)}`);
    if (res.status === 401) {
      const body = await res.json().catch(() => ({})) as { error?: string; code?: string };
      throw new AuthError(body.error ?? '令牌无效或已被吊销', body.code);
    }
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.blob();
  }
  /** 直接接管 / 打断这一步 / 交还总管（PC-07 第二片）；不能时核心以 409 说明原因 */
  stageTakeover(stageId:string,action:'takeover'|'interrupt'|'handback',attempt:number): Promise<unknown> { return this.request(`/api/v1/stages/${encodeURIComponent(stageId)}/${action}?attempt=${attempt}`,{method:'POST'}); }
  /** 接管期间的工具审批（PC-07 第三片）：允许这一次或拒绝 */
  decideStageApproval(stageId:string,requestId:string,decision:'allow'|'deny',attempt:number,message?:string,answers?:Record<string,string[]>): Promise<unknown> { return this.request(`/api/v1/stages/${encodeURIComponent(stageId)}/approvals/${encodeURIComponent(requestId)}?attempt=${attempt}`,{method:'POST',body:JSON.stringify({decision,...(message?.trim() ? { message: message.trim() } : {}),...(answers ? { answers } : {})})}); }
  /** 审批规则（大厅 L7）：规则表、各项目开关与最近的代办 */
  policies(): Promise<import('./types.js').Policies> { return this.request('/api/v1/policies'); }
  setPolicy(projectId:string,rule:string,enabled:boolean): Promise<unknown> { return this.request('/api/v1/policies',{method:'PUT',body:JSON.stringify({projectId,rule,enabled})}); }
  revokePolicyAction(id:string): Promise<import('./types.js').PolicyAction> { return this.request(`/api/v1/policies/actions/${encodeURIComponent(id)}/revoke`,{method:'POST',body:'{}'}); }
  /** 打断这一步：中止这个任务正在生成的产品经理回复（大厅 L5） */
  interruptDiscussion(workItemId:string): Promise<{ok:boolean}> { return this.request(`/api/v1/work-items/${encodeURIComponent(workItemId)}/discussion/interrupt`,{method:'POST',body:'{}'}); }
  /** 总管对每组待决定事项的处理建议（大厅 L4） */
  coordinationAdvice(): Promise<{advice:import('./coordination.js').CoordinationAdvice[]}> { return this.request('/api/v1/coordination/advice'); }
  coordinationRetryAdvice(group:string): Promise<{ok:boolean}> { return this.request(`/api/v1/coordination/advice/${encodeURIComponent(group)}/retry`,{method:'POST',body:'{}'}); }
  /** 取得（必要时创建）总管对话（大厅 L3） */
  coordinationMain(): Promise<import('./coordination.js').CoordinationConversation> { return this.request('/api/v1/coordination/main',{method:'POST',body:'{}'}); }
  /** 确认或作废总管的提议 */
  coordinationProposal(id:string,decision:'confirm'|'decline'): Promise<import('./coordination.js').CoordinationProposal> { return this.request(`/api/v1/coordination/proposals/${encodeURIComponent(id)}/${decision}`,{method:'POST',body:'{}'}); }
  coordinationStatus(): Promise<import('./coordination.js').CoordinationStatus> { return this.request('/api/v1/coordination/status'); }
  coordinationPause(reason?:string): Promise<import('./coordination.js').CoordinationStatus> { return this.request('/api/v1/coordination/pause',{method:'POST',body:JSON.stringify(reason?{reason}:{})}); }
  coordinationResume(): Promise<import('./coordination.js').CoordinationStatus> { return this.request('/api/v1/coordination/resume',{method:'POST',body:'{}'}); }
  coordinationFollowups(id:string): Promise<{followups:import('./coordination.js').CoordinationFollowup[]}> { return this.request(`/api/v1/coordination/conversations/${encodeURIComponent(id)}/followups`); }
  coordinationRetryFollowup(id:string): Promise<{ok:boolean}> { return this.request(`/api/v1/coordination/followups/${encodeURIComponent(id)}/retry`,{method:'POST'}); }
  coordinationLabel(id:string,messageId:string,label:import('./coordination.js').CoordinationLabel|null): Promise<import('./coordination.js').CoordinationMessage> { return this.request(`/api/v1/coordination/conversations/${encodeURIComponent(id)}/messages/${encodeURIComponent(messageId)}/label`,{method:'POST',body:JSON.stringify({label})}); }
  coordinationRetry(id:string,messageId:string): Promise<{ok:boolean}> { return this.request(`/api/v1/coordination/conversations/${encodeURIComponent(id)}/messages/${encodeURIComponent(messageId)}/retry`,{method:'POST'}); }

  projects(): Promise<{ projects: ProjectSummary[] }> {
    return this.request('/api/v1/projects');
  }

  cockpit(
    signal?: AbortSignal,
    options: { history?: 'summary'; limit?: number; view?: 'sidebar'; selectedWorkItemId?: string; archivedLimit?: number; archivedOffset?: number } = {},
  ): Promise<import('./cockpit.js').CockpitSnapshot> {
    const query = new URLSearchParams();
    if (options.history) query.set('history', options.history);
    if (options.limit) query.set('limit', String(options.limit));
    if (options.view) query.set('view', options.view);
    if (options.selectedWorkItemId) query.set('selectedWorkItemId', options.selectedWorkItemId);
    if (options.archivedLimit !== undefined) query.set('archivedLimit', String(options.archivedLimit));
    if (options.archivedOffset !== undefined) query.set('archivedOffset', String(options.archivedOffset));
    return this.request(`/api/v1/cockpit${query.size ? `?${query}` : ''}`, { signal });
  }
  cockpitArchived(
    options: { limit?: number; offset?: number } = {},
    signal?: AbortSignal,
  ): Promise<{ items: import('./cockpit.js').CockpitItem[]; total: number; hasMore: boolean; nextOffset?: number }> {
    const query = new URLSearchParams();
    if (options.limit !== undefined) query.set('limit', String(options.limit));
    if (options.offset !== undefined) query.set('offset', String(options.offset));
    return this.request(`/api/v1/cockpit/archived${query.size ? `?${query}` : ''}`, { signal });
  }
  cockpitSession(stageId: string, signal?: AbortSignal, options: { history?: 'summary'; limit?: number } = {}): Promise<import('./cockpit.js').CockpitItem> {
    const query = new URLSearchParams(); if (options.history) query.set('history', options.history); if (options.limit) query.set('limit', String(options.limit));
    return this.request(`/api/v1/cockpit/sessions/${encodeURIComponent(stageId)}${query.size ? `?${query}` : ''}`, { signal });
  }
  refreshCockpitEngines(
    engine?: string,
    options?: { maxAgeMs?: number },
  ): Promise<{ engines: import('./cockpit.js').CockpitEngineStatus[] }> {
    const body: { engine?: string; maxAgeMs?: number } = {};
    if (engine) body.engine = engine;
    if (options?.maxAgeMs) body.maxAgeMs = options.maxAgeMs;
    return this.request('/api/v1/cockpit/engines/refresh', { method: 'POST', body: JSON.stringify(body) });
  }
  cockpitEngines(signal?: AbortSignal): Promise<{ engines: import('./cockpit.js').CockpitEngineFullView[]; asOfSeq?: number; updatesCheckedAt?: string }> {
    return this.request('/api/v1/cockpit/engines', signal ? { signal } : {});
  }
  cockpitCatalog(signal?: AbortSignal): Promise<import('./cockpit.js').CockpitCatalogResponse> {
    return this.request('/api/v1/cockpit/catalog', signal ? { signal } : {});
  }
  installCockpitEngine(
    engine: string,
  ): Promise<{ install: import('./cockpit.js').CockpitInstallSessionView }> {
    return this.request(`/api/v1/cockpit/engines/${encodeURIComponent(engine)}/install`, { method: 'POST', body: '{}' });
  }
  upgradeCockpitEngine(
    engine: string,
  ): Promise<{ install: import('./cockpit.js').CockpitInstallSessionView }> {
    return this.request(`/api/v1/cockpit/engines/${encodeURIComponent(engine)}/upgrade`, { method: 'POST', body: '{}' });
  }
  checkCockpitEngineUpdates(
    options: { engines?: string[]; force?: boolean } = {},
  ): Promise<{ updates: import('./cockpit.js').CockpitCliUpdateInfo[]; engines: import('./cockpit.js').CockpitEngineFullView[]; asOfSeq?: number; checkedAt?: string; updatesCheckedAt?: string }> {
    return this.request('/api/v1/cockpit/engines/check-updates', {
      method: 'POST',
      body: JSON.stringify({
        ...(options.engines?.length ? { engines: options.engines } : {}),
        ...(options.force ? { force: true } : {}),
      }),
    });
  }
  getCockpitInstall(
    installId: string,
  ): Promise<{ install: import('./cockpit.js').CockpitInstallSessionView; engines?: import('./cockpit.js').CockpitEngineFullView[]; asOfSeq?: number }> {
    return this.request(`/api/v1/cockpit/installs/${encodeURIComponent(installId)}`);
  }
  cancelCockpitInstall(
    installId: string,
  ): Promise<{ install: import('./cockpit.js').CockpitInstallSessionView }> {
    return this.request(`/api/v1/cockpit/installs/${encodeURIComponent(installId)}/cancel`, { method: 'POST', body: '{}' });
  }
  syncAcpRegistry(): Promise<import('./cockpit.js').AcpRegistryStateView> {
    return this.request('/api/v1/cockpit/catalog/registry/sync', { method: 'POST', body: '{}' });
  }
  createCustomEngine(
    input: import('./cockpit.js').CustomEngineCreateInput,
  ): Promise<{ engine: import('./cockpit.js').CockpitEngineFullView; engines: import('./cockpit.js').CockpitEngineFullView[]; asOfSeq?: number }> {
    return this.request('/api/v1/cockpit/engines/custom', { method: 'POST', body: JSON.stringify(input) });
  }
  deleteCustomEngine(
    engine: string,
  ): Promise<{ deleted: true; engine: string; engines: import('./cockpit.js').CockpitEngineFullView[]; asOfSeq?: number }> {
    return this.request(`/api/v1/cockpit/engines/${encodeURIComponent(engine)}`, { method: 'DELETE' });
  }
  probeCustomEngine(input: {
    protocol: 'acp' | 'pi-rpc';
    command: string[];
    env?: Record<string, string>;
    handshakeProbe?: boolean;
  }): Promise<import('./cockpit.js').CustomEngineProbeResult> {
    return this.request('/api/v1/cockpit/engines/probe-custom', {
      method: 'POST',
      body: JSON.stringify({ handshakeProbe: true, ...input }),
    });
  }
  reorderCockpitEngines(
    engineIds: string[],
  ): Promise<{ engines: import('./cockpit.js').CockpitEngineFullView[]; asOfSeq?: number }> {
    return this.request('/api/v1/cockpit/engines/order', { method: 'PUT', body: JSON.stringify({ engineIds }) });
  }
  updateEngineModelPrefs(
    engine: string,
    prefs: import('./cockpit.js').EngineModelPrefs,
  ): Promise<{ engine: import('./cockpit.js').CockpitEngineFullView; engines: import('./cockpit.js').CockpitEngineFullView[]; asOfSeq?: number }> {
    return this.request(`/api/v1/cockpit/engines/${encodeURIComponent(engine)}/model-prefs`, { method: 'PATCH', body: JSON.stringify(prefs) });
  }
  scanCockpitEngines(engines?: string[]): Promise<{ engines: import('./cockpit.js').CockpitEngineFullView[]; asOfSeq?: number }> {
    return this.request('/api/v1/cockpit/engines/scan', { method: 'POST', body: JSON.stringify(engines?.length ? { engines } : {}) });
  }
  updateCockpitEngine(
    engine: string,
    patch: {
      enabled?: boolean;
      displayName?: string;
      customCommand?: string[] | null;
      customEnv?: Record<string, string> | null;
      rotationEnabled?: boolean;
      acknowledgeTos?: boolean;
      rotationStrategy?: 'priority' | 'quota';
      rotationPreemptPercent?: number | null;
    },
  ): Promise<{ engine: import('./cockpit.js').CockpitEngineFullView; engines: import('./cockpit.js').CockpitEngineFullView[]; asOfSeq?: number }> {
    return this.request(`/api/v1/cockpit/engines/${encodeURIComponent(engine)}`, { method: 'PATCH', body: JSON.stringify(patch) });
  }
  testCockpitEngine(
    engine: string,
    body: { customCommand?: string[]; customEnv?: Record<string, string> } = {},
  ): Promise<{ ok: boolean; binaryPath?: string; version?: string; message: string }> {
    return this.request(`/api/v1/cockpit/engines/${encodeURIComponent(engine)}/test`, { method: 'POST', body: JSON.stringify(body) });
  }
  addCockpitAccount(
    engine: string,
    input: {
      kind: 'relay' | 'api_key' | 'env_profile';
      label?: string;
      baseUrl?: string;
      apiKey?: string;
      authMode?: 'bearer' | 'x-api-key' | 'x-goog-api-key';
      headers?: Record<string, string>;
      secretHeaders?: Record<string, string>;
      config?: { defaultModel?: string; models?: string[]; headers?: Record<string, string>; extraEnv?: Record<string, string> };
      dryRun?: boolean;
    },
  ): Promise<{ ok?: boolean; message?: string; account?: import('./cockpit.js').CockpitAccountView; engine?: import('./cockpit.js').CockpitEngineFullView; asOfSeq?: number }> {
    return this.request(`/api/v1/cockpit/engines/${encodeURIComponent(engine)}/accounts`, { method: 'POST', body: JSON.stringify(input) });
  }
  startCockpitAccountLogin(
    engine: string,
    input: { accountId?: string; label?: string; claudeMode?: 'claudeai' | 'console'; sso?: boolean; email?: string } = {},
  ): Promise<{ login: import('./cockpit.js').CockpitLoginSessionView }> {
    return this.request(`/api/v1/cockpit/engines/${encodeURIComponent(engine)}/accounts/login/start`, { method: 'POST', body: JSON.stringify(input) });
  }
  getCockpitLogin(loginId: string): Promise<{ login: import('./cockpit.js').CockpitLoginSessionView }> {
    return this.request(`/api/v1/cockpit/login/${encodeURIComponent(loginId)}`);
  }
  sendCockpitLoginInput(loginId: string, text: string): Promise<{ login: import('./cockpit.js').CockpitLoginSessionView }> {
    return this.request(`/api/v1/cockpit/login/${encodeURIComponent(loginId)}/input`, { method: 'POST', body: JSON.stringify({ text }) });
  }
  cancelCockpitLogin(loginId: string): Promise<{ login: import('./cockpit.js').CockpitLoginSessionView }> {
    return this.request(`/api/v1/cockpit/login/${encodeURIComponent(loginId)}/cancel`, { method: 'POST', body: JSON.stringify({}) });
  }
  updateCockpitAccount(
    accountId: string,
    patch: { label?: string; enabled?: boolean; baseUrl?: string | null; apiKey?: string | null; clearCooldown?: boolean; recover?: boolean },
  ): Promise<{ account: import('./cockpit.js').CockpitAccountView; engine: import('./cockpit.js').CockpitEngineFullView; asOfSeq?: number }> {
    return this.request(`/api/v1/cockpit/accounts/${encodeURIComponent(accountId)}`, { method: 'PATCH', body: JSON.stringify(patch) });
  }
  deleteCockpitAccount(accountId: string): Promise<{ deleted: true; engine: import('./cockpit.js').CockpitEngineFullView; asOfSeq?: number }> {
    return this.request(`/api/v1/cockpit/accounts/${encodeURIComponent(accountId)}`, { method: 'DELETE' });
  }
  reorderCockpitAccounts(
    engine: string,
    accountIds: string[],
  ): Promise<{ engine: import('./cockpit.js').CockpitEngineFullView; asOfSeq?: number }> {
    return this.request(`/api/v1/cockpit/engines/${encodeURIComponent(engine)}/accounts/order`, { method: 'PUT', body: JSON.stringify({ accountIds }) });
  }
  activateCockpitAccount(
    engine: string,
    accountId: string,
  ): Promise<{ account: import('./cockpit.js').CockpitAccountView; retiredSessions: number; engine: import('./cockpit.js').CockpitEngineFullView; asOfSeq?: number }> {
    return this.request(`/api/v1/cockpit/engines/${encodeURIComponent(engine)}/accounts/${encodeURIComponent(accountId)}/activate`, { method: 'POST', body: JSON.stringify({}) });
  }
  refreshCockpitEngineAccounts(
    engine: string,
    options: { accountId?: string; force?: boolean } = {},
  ): Promise<{ engine: import('./cockpit.js').CockpitEngineFullView; asOfSeq?: number }> {
    return this.request(`/api/v1/cockpit/engines/${encodeURIComponent(engine)}/accounts/refresh`, { method: 'POST', body: JSON.stringify(options) });
  }
  handoffPreflight(
    stageId: string,
    agentId: string,
    mode: 'inplace' | 'fork' = 'inplace',
  ): Promise<import('./cockpit.js').HandoffPreflightResponse> {
    const q = new URLSearchParams({ agentId, mode });
    return this.request(`/api/v1/stages/${encodeURIComponent(stageId)}/handoff-preflight?${q}`);
  }
  listCollaborationPresets(): Promise<{ presets: import('./cockpit.js').CollaborationPresetRecord[] }> {
    return this.request('/api/v1/cockpit/collaboration-presets');
  }
  createCollaborationPreset(
    input: import('./cockpit.js').CollaborationPresetInput,
  ): Promise<{ preset: import('./cockpit.js').CollaborationPresetRecord }> {
    return this.request('/api/v1/cockpit/collaboration-presets', { method: 'POST', body: JSON.stringify(input) });
  }
  updateCollaborationPreset(
    id: string,
    patch: Partial<import('./cockpit.js').CollaborationPresetInput>,
  ): Promise<{ preset: import('./cockpit.js').CollaborationPresetRecord }> {
    return this.request(`/api/v1/cockpit/collaboration-presets/${encodeURIComponent(id)}`, { method: 'PATCH', body: JSON.stringify(patch) });
  }
  deleteCollaborationPreset(id: string): Promise<{ deleted: true; id: string }> {
    return this.request(`/api/v1/cockpit/collaboration-presets/${encodeURIComponent(id)}`, { method: 'DELETE' });
  }
  confirmAccountRotation(stageId: string, attempt: number): Promise<{ queued: boolean }> {
    return this.request(`/api/v1/cockpit/sessions/${encodeURIComponent(stageId)}/confirm-rotation`, { method: 'POST', body: JSON.stringify({ attempt }) });
  }
  switchCockpitSessionAccount(
    stageId: string,
    input: { accountId: string; pinToSession?: boolean },
  ): Promise<{ switched: boolean; workItemId: string; stageId: string; account?: { id: string; label: string; accountLabel?: string; routeLabel?: string; pinned?: boolean }; retiredActive: boolean }> {
    return this.request(`/api/v1/cockpit/sessions/${encodeURIComponent(stageId)}/switch-account`, { method: 'POST', body: JSON.stringify(input) });
  }
  cockpitSkills(projectId?: string, stageId?: string): Promise<import('./cockpit.js').CockpitSkillsSnapshot> {
    const query = new URLSearchParams();
    if (projectId) query.set('projectId', projectId);
    if (stageId) query.set('stageId', stageId);
    return this.request(`/api/v1/cockpit/skills${query.size ? `?${query}` : ''}`);
  }
  refreshCockpitSkills(engine?: 'claude-code' | 'codex' | 'agy', projectId?: string): Promise<import('./cockpit.js').CockpitSkillsSnapshot> {
    return this.request('/api/v1/cockpit/skills/refresh', {
      method: 'POST',
      body: JSON.stringify({ ...(engine ? { engine } : {}), ...(projectId ? { projectId } : {}) }),
    });
  }
  cockpitSkillContent(skillId: string, file?: string, projectId?: string, stageId?: string): Promise<import('./cockpit.js').SkillContentResult> {
    const query = new URLSearchParams({ skillId });
    if (file) query.set('file', file);
    if (projectId) query.set('projectId', projectId);
    if (stageId) query.set('stageId', stageId);
    return this.request(`/api/v1/cockpit/skills/content?${query}`);
  }
  toggleCockpitSkill(input: { engine: 'claude-code' | 'codex' | 'agy'; skillId: string; enabled: boolean; projectId?: string; stageId?: string }): Promise<import('./cockpit.js').SkillToggleResult> {
    return this.request('/api/v1/cockpit/skills/toggle', { method: 'POST', body: JSON.stringify(input) });
  }
  cockpitSlashCatalog(params: { agentId: string; scope: 'new' | 'session'; stageId?: string; projectId?: string }): Promise<import('./cockpit.js').CockpitSlashCatalog> {
    const query = new URLSearchParams({ agentId: params.agentId, scope: params.scope });
    if (params.stageId) query.set('stageId', params.stageId);
    // 会话里核心按 stageId 取会话的项目；新建会话按所选项目
    if (params.projectId && !params.stageId) query.set('projectId', params.projectId);
    return this.request(`/api/v1/cockpit/slash-catalog?${query}`);
  }
  sessionHistory(stageId: string, attempt: number, beforeRound: number, limit = 10): Promise<import('./cockpit.js').SessionHistoryPage> {
    const query = new URLSearchParams({ attempt: String(attempt), beforeRound: String(beforeRound), limit: String(limit) });
    return this.request(`/api/v1/stages/${encodeURIComponent(stageId)}/session-history?${query}`);
  }
  /** 介入复盘：缺省统计全部驾驶舱项目，projectId 只看一个 */
  cockpitInterventions(from?: string, to?: string, projectId?: string): Promise<import('./cockpit.js').InterventionSummary> {
    const query = new URLSearchParams(); if (from) query.set('from', from); if (to) query.set('to', to); if (projectId) query.set('projectId', projectId);
    return this.request(`/api/v1/cockpit/interventions${query.size ? `?${query}` : ''}`);
  }
  correctCockpitIntervention(id: number, input: { category: import('./cockpit.js').InterventionCategory; subtype: string; reason?: string }): Promise<unknown> {
    return this.request(`/api/v1/cockpit/interventions/${id}/correct`, { method: 'POST', body: JSON.stringify(input) });
  }
  sessionDiffs(stageId: string, attempt: number, round?: number, file?: string): Promise<import('./cockpit.js').LocalDiffResponse> {
    const query = new URLSearchParams({ attempt: String(attempt) }); if (round !== undefined) query.set('round', String(round));
    if (file !== undefined) query.set('file', file);
    return this.request(`/api/v1/stages/${encodeURIComponent(stageId)}/diffs?${query}`);
  }
  escapeSession(stageId: string, attempt: number, mode: 'now' | 'wait' | 'interrupt', options?: { stopActiveDelegations?: boolean }): Promise<{ accepted: boolean; pending: boolean; mode: 'now' | 'wait' | 'interrupt'; command: string; worktree: string; sessionId: string }> {
    const extra = options?.stopActiveDelegations ? '&stopActiveDelegations=1' : '';
    return this.request(`/api/v1/stages/${encodeURIComponent(stageId)}/escape?attempt=${attempt}${extra}`, { method: 'POST', body: JSON.stringify({ mode }) });
  }
  handoffSession(
    stageId: string,
    attempt: number,
    input: {
      requestId: string;
      agentId: string;
      round: number;
      model?: string;
      effort?: string;
      note?: string;
      workspaceMode?: 'worktree';
      includeLocalDirty?: boolean;
      allowSameAgent?: boolean;
    },
    options?: { stopActiveDelegations?: boolean },
  ): Promise<{ created: boolean; workItem: WorkItemDetail }> {
    const extra = options?.stopActiveDelegations ? '&stopActiveDelegations=1' : '';
    return this.request(`/api/v1/stages/${encodeURIComponent(stageId)}/handoff?attempt=${attempt}${extra}`, { method: 'POST', body: JSON.stringify(input) });
  }
  /** 本会话交接：同一会话换成 agentId 接着做；这一轮还在跑时 pending 为 true，结束后才交接 */
  switchSession(stageId: string, attempt: number, input: { requestId: string; agentId: string; model?: string; effort?: string; note?: string; attachments?: string[] }, options?: { stopActiveDelegations?: boolean }): Promise<{ accepted: boolean; pending: boolean }> {
    const extra = options?.stopActiveDelegations ? '&stopActiveDelegations=1' : '';
    return this.request(`/api/v1/stages/${encodeURIComponent(stageId)}/switch?attempt=${attempt}${extra}`, { method: 'POST', body: JSON.stringify(input) });
  }
  /** 带摘要新开会话（NX-04）：这一轮结束后，同一个 Agent 在同一 worktree 开新的原生会话，第一条输入是本会话摘要 */
  forkSessionSummary(stageId: string, attempt: number, input: { requestId: string; model?: string; effort?: string; note?: string }, options?: { stopActiveDelegations?: boolean }): Promise<{ accepted: boolean; pending: boolean }> {
    const extra = options?.stopActiveDelegations ? '&stopActiveDelegations=1' : '';
    return this.request(`/api/v1/stages/${encodeURIComponent(stageId)}/fork-summary?attempt=${attempt}${extra}`, { method: 'POST', body: JSON.stringify(input) });
  }
  /** 取消还没执行的本会话交接（带摘要新开会话同样用它取消） */
  cancelSwitch(stageId: string, attempt: number, requestId?: string): Promise<{ cancelled: boolean }> {
    return this.request(`/api/v1/stages/${encodeURIComponent(stageId)}/switch?attempt=${attempt}${requestId ? `&requestId=${encodeURIComponent(requestId)}` : ''}`, { method: 'DELETE' });
  }
  acceptSession(stageId: string, attempt: number, options?: { stopActiveDelegations?: boolean }): Promise<{ accepted: boolean }> {
    const extra = options?.stopActiveDelegations ? '&stopActiveDelegations=1' : '';
    return this.request(`/api/v1/stages/${encodeURIComponent(stageId)}/accept?attempt=${attempt}${extra}`, { method: 'POST', body: '{}' });
  }
  archiveCockpitSession(workItemId: string, archived: boolean, options?: { stopActiveDelegations?: boolean }): Promise<import('./cockpit.js').SessionArchiveResult> {
    const extra = options?.stopActiveDelegations ? '?stopActiveDelegations=1' : '';
    return this.request(`/api/v1/cockpit/sessions/${encodeURIComponent(workItemId)}/archive${extra}`, { method: 'POST', body: JSON.stringify({ archived }) });
  }
  unloadSessionWorktree(workItemId: string, options?: { stopActiveDelegations?: boolean }): Promise<import('./cockpit.js').SessionWorktreeUnloadResult> {
    const extra = options?.stopActiveDelegations ? '?stopActiveDelegations=1' : '';
    return this.request(`/api/v1/cockpit/sessions/${encodeURIComponent(workItemId)}/worktree/unload${extra}`, { method: 'POST', body: '{}' });
  }
  /** 驾驶舱三引擎自主协作与主从子会话编排接口（CD-04） */
  collaborationRoutes(query: { stageId: string } | { projectId: string }): Promise<{ routes: Route[] }> {
    return this.request(`/api/v1/collaboration/routes?${new URLSearchParams(query)}`);
  }
  collaborationDefault(projectId?: string): Promise<{ policy: import('./types.js').SessionCollaborationPolicy | null; scope: 'project' | 'global' | 'none' }> {
    const qs = projectId ? `?${new URLSearchParams({ projectId })}` : '';
    return this.request(`/api/v1/collaboration/defaults${qs}`);
  }
  saveCollaborationDefault(
    policy: import('./types.js').SessionCollaborationPolicyInput & { scope?: 'global' | 'project'; projectId?: string },
  ): Promise<{ policy: import('./types.js').SessionCollaborationPolicy; scope: 'project' | 'global' }> {
    return this.request('/api/v1/collaboration/defaults', { method: 'PUT', body: JSON.stringify(policy) });
  }
  controlDelegation(id: string, command: TaskCommand): Promise<{ delegation: import('./cockpit.js').DelegationRecord; collaboration: import('./cockpit.js').SessionCollaborationState }> {
    return this.request(`/api/v1/delegations/${encodeURIComponent(id)}/control`, { method: 'POST', body: JSON.stringify(command) });
  }
  patchStageCollaboration(stageId: string, patch: import('./cockpit.js').StageCollaborationPatch, signal?: AbortSignal): Promise<{ collaboration: import('./cockpit.js').SessionCollaborationState }> {
    return this.request(`/api/v1/stages/${encodeURIComponent(stageId)}/collaboration`, { method: 'PATCH', body: JSON.stringify(patch), signal });
  }
  pauseStageCollaboration(stageId: string, paused: boolean): Promise<{ collaboration: import('./cockpit.js').SessionCollaborationState }> {
    return this.request(`/api/v1/stages/${encodeURIComponent(stageId)}/collaboration/pause`, { method: 'POST', body: JSON.stringify({ paused }) });
  }
  extendStageCollaborationLimit(stageId: string, delta = 6, resumeNow = true): Promise<{ collaboration: import('./cockpit.js').SessionCollaborationState }> {
    return this.request(`/api/v1/stages/${encodeURIComponent(stageId)}/collaboration/extend-limit`, { method: 'POST', body: JSON.stringify({ delta, resumeNow }) });
  }
  dismissStageCollaboration(
    stageId: string,
    body: {
      kind?: 'consecutive_failures' | 'rate_limited' | 'limit_reached' | 'loop_detected' | 'held_tasks';
      delegationIds?: string[];
      reason?: string;
      resumeParent?: boolean;
    } = {},
  ): Promise<{ collaboration: import('./cockpit.js').SessionCollaborationState }> {
    return this.request(`/api/v1/stages/${encodeURIComponent(stageId)}/collaboration/dismiss`, { method: 'POST', body: JSON.stringify(body) });
  }
  stageDelegations(stageId: string): Promise<{ collaboration: import('./cockpit.js').SessionCollaborationState }> {
    return this.request(`/api/v1/stages/${encodeURIComponent(stageId)}/delegations`);
  }
  dispatchStageDelegations(stageId: string, body: import('./cockpit.js').StageDelegationDispatchInput = {}): Promise<{ delegations: import('./cockpit.js').DelegationRecord[]; collaboration: import('./cockpit.js').SessionCollaborationState }> {
    return this.request(`/api/v1/stages/${encodeURIComponent(stageId)}/delegations/dispatch`, { method: 'POST', body: JSON.stringify(body) });
  }
  delegationDetail(delegationId: string): Promise<import('./cockpit.js').DelegationDetailResponse> {
    return this.request(`/api/v1/delegations/${encodeURIComponent(delegationId)}`);
  }
  cancelDelegation(delegationId: string, reason?: string): Promise<{ delegation: import('./cockpit.js').DelegationRecord; collaboration: import('./cockpit.js').SessionCollaborationState }> {
    return this.request(`/api/v1/delegations/${encodeURIComponent(delegationId)}/cancel`, { method: 'POST', body: JSON.stringify(reason ? { reason } : {}) });
  }
  resolveDelegationStartApproval(delegationId: string, allow: boolean, reason?: string): Promise<{ delegation: import('./cockpit.js').DelegationRecord; collaboration: import('./cockpit.js').SessionCollaborationState }> {
    return this.request(`/api/v1/delegations/${encodeURIComponent(delegationId)}/start-approval`, {
      method: 'POST',
      body: JSON.stringify({ allow, ...(reason ? { reason } : {}) }),
    });
  }
  reassignDelegation(delegationId: string, targetAgentId: string, targetModel?: string, targetEffort?: string): Promise<{ delegation: import('./cockpit.js').DelegationRecord; collaboration: import('./cockpit.js').SessionCollaborationState }> {
    return this.request(`/api/v1/delegations/${encodeURIComponent(delegationId)}/reassign`, {
      method: 'POST',
      body: JSON.stringify({
        targetAgentId,
        ...(targetModel ? { targetModel } : {}),
        ...(targetEffort ? { targetEffort } : {}),
      }),
    });
  }
  delegationDiff(delegationId: string, file?: string): Promise<import('./cockpit.js').LocalDiffResponse> {
    const query = file !== undefined ? `?file=${encodeURIComponent(file)}` : '';
    return this.request(`/api/v1/delegations/${encodeURIComponent(delegationId)}/diff${query}`);
  }
  rehydrateSessionWorktree(workItemId: string): Promise<import('./cockpit.js').SessionWorktreeRehydrateResult> {
    return this.request(`/api/v1/cockpit/sessions/${encodeURIComponent(workItemId)}/worktree/rehydrate`, { method: 'POST', body: '{}' });
  }
  pinSessionWorktree(workItemId: string, pinned: boolean): Promise<import('./cockpit.js').SessionWorktreePinResult> {
    return this.request(`/api/v1/cockpit/sessions/${encodeURIComponent(workItemId)}/worktree/pin`, { method: 'POST', body: JSON.stringify({ pinned }) });
  }
  async applySessionWorktree(workItemId: string): Promise<import('./cockpit.js').SessionWorktreeApplyResult> {
    const res = await this.authenticatedFetch(
      `/api/v1/cockpit/sessions/${encodeURIComponent(workItemId)}/worktree/apply`,
      {
        method: 'POST',
        body: '{}',
      },
      'application/json',
    );
    if (res.status === 401) {
      const body = await res.json().catch(() => ({})) as { error?: string; code?: string };
      throw new AuthError(body.error ?? '令牌无效或已被吊销', body.code);
    }
    const body = await res.json().catch(() => ({})) as import('./cockpit.js').SessionWorktreeApplyResult & { error?: string };
    if (res.status === 409 && body.conflict) return body;
    if (!res.ok) throw Object.assign(new Error(body.error ?? body.message ?? `HTTP ${res.status}`), { status: res.status });
    return body;
  }
  createSessionWorktreeBranch(workItemId: string, name: string): Promise<import('./cockpit.js').SessionWorktreeBranchResult> {
    return this.request(`/api/v1/cockpit/sessions/${encodeURIComponent(workItemId)}/worktree/branch`, { method: 'POST', body: JSON.stringify({ name }) });
  }
  discardSessionArchivedSnapshot(workItemId: string): Promise<import('./cockpit.js').SessionWorktreeDiscardSnapshotResult> {
    return this.request(`/api/v1/cockpit/sessions/${encodeURIComponent(workItemId)}/worktree/discard-snapshot`, { method: 'POST', body: '{}' });
  }
  updateWorktreeSettings(patch: { autoCleanup?: boolean; maxRetained?: number }): Promise<import('./cockpit.js').WorktreeSettings> {
    return this.request('/api/v1/cockpit/worktrees/settings', { method: 'PATCH', body: JSON.stringify(patch) });
  }
  cockpitWorktrees(projectId?: string): Promise<import('./cockpit.js').WorktreeInventoryResponse> {
    const query = projectId ? `?projectId=${encodeURIComponent(projectId)}` : '';
    return this.request(`/api/v1/cockpit/worktrees${query}`);
  }
  cleanupCockpitWorktrees(targets: import('./cockpit.js').WorktreeCleanupTarget[], forceDirty = false): Promise<import('./cockpit.js').WorktreeCleanupResult> {
    return this.request('/api/v1/cockpit/worktrees/cleanup', { method: 'POST', body: JSON.stringify({ targets, forceDirty }) });
  }
  cockpitProcesses(): Promise<import('./cockpit.js').ProcessInventoryResponse> {
    return this.request('/api/v1/cockpit/processes');
  }
  updateProcessSettings(patch: Partial<import('./cockpit.js').ProcessPolicySettings>): Promise<import('./cockpit.js').ProcessPolicyUpdateResponse> {
    return this.request('/api/v1/cockpit/processes/settings', { method: 'PATCH', body: JSON.stringify(patch) });
  }
  parkIdleProcesses(): Promise<import('./cockpit.js').ParkIdleProcessesResult> {
    return this.request('/api/v1/cockpit/processes/park-idle', { method: 'POST', body: '{}' });
  }
  parkSession(workItemId: string, options?: { deferIfBusy?: boolean }): Promise<import('./cockpit.js').SessionParkResult> {
    return this.request(`/api/v1/cockpit/sessions/${encodeURIComponent(workItemId)}/park`, {
      method: 'POST',
      body: JSON.stringify(options?.deferIfBusy ? { deferIfBusy: true } : {}),
    });
  }
  /** 把本机文件夹加为驾驶舱项目（可一次多个；核心 realpath 去重，曾移除的同路径无损恢复），免重启核心 */
  addCockpitProjects(paths: string[]): Promise<import('./cockpit.js').CockpitProjectsAddResponse> {
    return this.request('/api/v1/cockpit/projects', { method: 'POST', body: JSON.stringify({ paths }) });
  }
  /** 预检核心所在机器上的目录（远端核心 / 浏览器模式的路径输入弹层用），只读 */
  inspectCockpitProjectPath(path: string, signal?: AbortSignal): Promise<import('./cockpit.js').CockpitProjectInspectResult> {
    return this.request('/api/v1/cockpit/projects/inspect', { method: 'POST', body: JSON.stringify({ path }), signal });
  }
  /** 改别名、Worktree 钩子或重新定位目录 */
  updateCockpitProject(projectId: string, patch: import('./cockpit.js').CockpitProjectPatch): Promise<{ project: import('./cockpit.js').CockpitProject; projects: import('./cockpit.js').CockpitProject[] }> {
    return this.request(`/api/v1/cockpit/projects/${encodeURIComponent(projectId)}`, { method: 'PATCH', body: JSON.stringify(patch) });
  }
  /** 持久化侧栏的项目顺序 */
  reorderCockpitProjects(projectIds: string[]): Promise<{ projects: import('./cockpit.js').CockpitProject[] }> {
    return this.request('/api/v1/cockpit/projects/order', { method: 'PUT', body: JSON.stringify({ projectIds }) });
  }
  /** 从侧栏移除项目（不删源码）；dryRun 只做安全预检 */
  removeCockpitProject(projectId: string, options: { dryRun?: boolean; worktreeAction?: 'unload' | 'keep' } = {}): Promise<import('./cockpit.js').CockpitProjectRemoveResponse> {
    return this.request(`/api/v1/cockpit/projects/${encodeURIComponent(projectId)}/remove`, { method: 'POST', body: JSON.stringify(options) });
  }
  previewDeleteCockpitSession(workItemId: string): Promise<import('./cockpit.js').SessionDeletePreview> {
    return this.request(`/api/v1/cockpit/sessions/${encodeURIComponent(workItemId)}/delete-preview`);
  }
  deleteCockpitSession(workItemId: string, removeWorktree = false, options?: { stopActiveDelegations?: boolean }): Promise<import('./cockpit.js').SessionDeleteResult> {
    const extra = options?.stopActiveDelegations ? '?stopActiveDelegations=1' : '';
    return this.request(`/api/v1/cockpit/sessions/${encodeURIComponent(workItemId)}/delete${extra}`, { method: 'POST', body: JSON.stringify({ removeWorktree }) });
  }
  resumeSession(workItemId: string, stageId: string, attempt: number): Promise<WorkItemDetail> {
    return this.controlWorkItem(workItemId, 'resume', { stageId, attempt });
  }
  restartSession(workItemId: string, stageId: string, attempt: number): Promise<WorkItemDetail> {
    return this.controlWorkItem(workItemId, 'retry', { stageId, attempt });
  }
  setSessionPermissionMode(stageId: string, attempt: number, mode: import('./types.js').PermissionMode): Promise<{ permissionMode: import('./types.js').PermissionMode }> {
    return this.request(`/api/v1/stages/${encodeURIComponent(stageId)}/permission-mode?attempt=${attempt}`, { method: 'POST', body: JSON.stringify({ mode }) });
  }
  setSessionModel(stageId: string, attempt: number, model: string, effort?: string, serviceTier?: string): Promise<{ model: string; effort?: string; serviceTier?: string; appliesNextTurn?: boolean; session?: import('./cockpit.js').Session }> {
    const payload = {
      model,
      ...(effort !== undefined ? { effort } : {}),
      ...(serviceTier !== undefined ? { serviceTier } : {}),
    };
    return this.request(`/api/v1/stages/${encodeURIComponent(stageId)}/model?attempt=${attempt}`, { method: 'POST', body: JSON.stringify(payload) });
  }
  setSessionEffort(stageId: string, attempt: number, effort: string): Promise<{ effort: string; appliesNextTurn?: boolean; session?: import('./cockpit.js').Session }> {
    return this.request(`/api/v1/stages/${encodeURIComponent(stageId)}/effort?attempt=${attempt}`, { method: 'POST', body: JSON.stringify({ effort }) });
  }
  setSessionServiceTier(stageId: string, attempt: number, serviceTier: string): Promise<{ serviceTier: string; appliesNextTurn?: boolean; session?: import('./cockpit.js').Session }> {
    return this.request(`/api/v1/stages/${encodeURIComponent(stageId)}/service-tier?attempt=${attempt}`, { method: 'POST', body: JSON.stringify({ serviceTier }) });
  }

  setup(): Promise<SetupSnapshot> { return this.request('/api/v1/setup'); }
  connectionCreation(key: string): Promise<SetupSnapshot> { return this.request(`/api/v1/setup/connection-creations/${encodeURIComponent(key)}`); }
  saveSetup(change: SetupChange): Promise<SetupSnapshot> {
    return this.request('/api/v1/setup', { method: 'POST', body: JSON.stringify(change) });
  }
  /** 检查仓库访问；GitLab 项目带上表单里的令牌（或环境变量名）与实例字段，都不填时核心用已配置的令牌 */
  checkRepository(url: string, gitlab: { token?: string; tokenEnv?: string; apiBaseUrl?: string | null; caFile?: string | null; baseBranch?: string; projectId?: string } = {}): Promise<{ ok: boolean; message: string; expiresAt?: string }> {
    return this.request('/api/v1/setup/check-repository', { method: 'POST', body: JSON.stringify({ url, ...gitlab }) });
  }

  /** 归档或取消归档已结束的任务（一次可以多个）；没变化的任务在 skipped 里给出原因 */
  archiveWorkItems(ids: string[], archived: boolean): Promise<{ changed: WorkItem[]; skipped: Array<{ id: string; reason: string }> }> {
    return this.request('/api/v1/work-items/archive', { method: 'POST', body: JSON.stringify({ ids, archived }) });
  }

  /** 远端机器（D24）：列表、生成加入码、修改设置、吊销 */
  machines(): Promise<Machines> { return this.request('/api/v1/machines'); }
  createJoinCode(settings: MachineSettings): Promise<JoinCode> {
    return this.request('/api/v1/machines/join-codes', { method: 'POST', body: JSON.stringify(settings) });
  }
  updateMachine(id: string, settings: MachineSettings): Promise<Machine> {
    return this.request(`/api/v1/machines/${encodeURIComponent(id)}`, { method: 'PUT', body: JSON.stringify(settings) });
  }
  revokeMachine(id: string): Promise<Machine> {
    return this.request(`/api/v1/machines/${encodeURIComponent(id)}/revoke`, { method: 'POST' });
  }

  connectionDiagnostics(input: ConnectionDiagnosticRequest, signal?: AbortSignal): Promise<ConnectionDiagnosticResult> {
    return this.request('/api/v1/setup/connection-diagnostics', { method: 'POST', body: JSON.stringify(input), signal });
  }


  snapshot(): Promise<Snapshot> {
    return this.request('/api/v1/snapshot');
  }

  /** 工作项详情：阶段、门禁、越界请求、产品产物与改动摘要 */
  workItem(id: string): Promise<WorkItemDetail> {
    return this.request(`/api/v1/work-items/${encodeURIComponent(id)}`);
  }

  /** 工作项的事件历史，供任务详情的时间线使用 */
  workItemEvents(id: string): Promise<{ events: HistoryEvent[]; truncated: boolean }> {
    return this.request(`/api/v1/work-items/${encodeURIComponent(id)}/events`);
  }

  /** 追加执行要求：返回 202 时只是已收到并建立阻挡，之后的进展看要求的状态 */
  instructWorkItem(id: string, input: { clientKey: string; expectedControlVersion: number; body: string; mode: WorkItemInstruction['mode'] }): Promise<{ instruction: WorkItemInstruction; workItem: WorkItemDetail }> {
    return this.request(`/api/v1/work-items/${encodeURIComponent(id)}/instructions`, { method: 'POST', body: JSON.stringify(input) });
  }

  /** 登记任务关系：返回 201 的关系；会成环、重复、目标已完成或停止时核心返回 409 并说明原因 */
  createRelation(input: { kind: WorkItemRelation['kind']; sourceWorkItemId: string; targetWorkItemId: string; reason: string; affectsCommitments?: boolean; clientKey?: string }): Promise<WorkItemRelation> {
    return this.request('/api/v1/work-item-relations', { method: 'POST', body: JSON.stringify(input) });
  }

  decideRelation(id: string, decision: 'approved' | 'rejected', note?: string): Promise<WorkItemRelation> {
    return this.request(`/api/v1/work-item-relations/${encodeURIComponent(id)}/decision`, { method: 'POST', body: JSON.stringify({ decision, ...(note ? { note } : {}) }) });
  }

  removeRelation(id: string, reason: string): Promise<WorkItemRelation> {
    return this.request(`/api/v1/work-item-relations/${encodeURIComponent(id)}/remove`, { method: 'POST', body: JSON.stringify({ reason }) });
  }

  decideInstruction(workItemId: string, instructionId: string, decision: 'approved' | 'rejected', note?: string): Promise<WorkItemDetail> {
    return this.request(`/api/v1/work-items/${encodeURIComponent(workItemId)}/instructions/${encodeURIComponent(instructionId)}/decision`,
      { method: 'POST', body: JSON.stringify({ decision, ...(note ? { note } : {}) }) });
  }

  controlWorkItem(id: string, action: 'retry' | 'stop' | 'resume', input: { stageId: string; attempt: number; note?: string; agentId?: string }): Promise<WorkItemDetail> {
    return this.request(`/api/v1/work-items/${encodeURIComponent(id)}/${action}`, { method: 'POST', body: JSON.stringify(input) });
  }

  /**
   * 发布未收到回执时由管理员核对：runId 为原运行编号；null 表示已在 GitHub Actions 核对、这次派发没有产生运行（之后重新审批发布）。
   */
  attachReleaseReceipt(id: string, input: { stageId: string; attempt: number; operationKey: string; runId: number | null; note: string }): Promise<WorkItemDetail> {
    return this.request(`/api/v1/work-items/${encodeURIComponent(id)}/release-receipt`, { method: 'POST', body: JSON.stringify(input) });
  }

  /**
   * 进度图：since 之后有变化或还没结束的任务的阶段时间段与关系。
   * @param workItemId 只要这一个任务（按 SSE 事件增量更新时用）
   */
  progress(options: { since?: string; workItemId?: string } = {}): Promise<import('./types.js').ProgressSnapshot> {
    const query = new URLSearchParams(Object.entries(options).filter((entry): entry is [string, string] => Boolean(entry[1])));
    return this.request(`/api/v1/progress${query.size ? `?${query}` : ''}`);
  }

  /**
   * 用量总览：所有项目合计与各项目合计，用于设置里的「用量」。
   * @param since 只统计该时刻（ISO）及之后的调用，顶栏的「今日花费」传本机当天 0 点
   */
  usageOverview(since?: string): Promise<import('./types.js').UsageOverview> {
    return this.request(`/api/v1/usage${since ? `?since=${encodeURIComponent(since)}` : ''}`);
  }

  /** 项目用量与最近调用，用于任务详情 */
  usage(projectId: string): Promise<import('./types.js').ProjectUsage> {
    return this.request(`/api/v1/projects/${encodeURIComponent(projectId)}/usage`);
  }

  publish(input: NewWorkItem): Promise<BoardItem> {
    return this.request('/api/v1/work-items', { method: 'POST', body: JSON.stringify(input) });
  }

  /** 发布任务时按阶段能力可选的执行 Agent */
  agentOptions(projectId: string): Promise<import('./types.js').PublishAgentOptions> {
    return this.request(`/api/v1/projects/${encodeURIComponent(projectId)}/agent-options`);
  }

  /**
   * 「需要我决定」：待定的门禁审批、待作答的澄清、待处理的越界请求、建议区候选，以及影子模式中的项目。
   * @param intakeProjects 配置了 Issue 收录的项目 id
   */
  async pendingDecisions(intakeProjects: string[] = []): Promise<PendingDecisions> {
    const [{ gates }, { clarifications }, { escalations }, { candidates }] = await Promise.all([
      this.request<{ gates: GateApproval[] }>('/api/v1/gates?status=pending'),
      this.request<{ clarifications: ProductArtifact[] }>('/api/v1/clarifications?status=pending'),
      this.request<{ escalations: Escalation[] }>('/api/v1/escalations?status=pending'),
      this.request<{ candidates: IssueCandidate[] }>('/api/v1/candidates?status=suggested'),
    ]);
    const reports = await Promise.all(intakeProjects.map(id => this.request<IntakeReport>(`/api/v1/projects/${encodeURIComponent(id)}/intake`)));
    // 旧核心没有运行中纠正的接口：不影响其他待决定事项
    const instructions = await this.request<{ instructions: WorkItemInstruction[] }>('/api/v1/instructions?status=awaiting_approval')
      .then(result => result.instructions, () => []);
    const relations = await this.request<{ relations: WorkItemRelation[] }>('/api/v1/work-item-relations?status=awaiting_decision')
      .then(result => result.relations, () => []);
    return { gates, clarifications, escalations, candidates, intakes: reports.filter(report => report.mode === 'shadow'), instructions, relations };
  }

  /** 回答一轮澄清；answers 与问题一一对应 */
  /** 工作项讨论区 */
  projectReviews(): Promise<{plans:ProjectPlan[];suggestions:ProjectSuggestion[]}> { return this.request('/api/v1/project-reviews'); }
  inspectProject(projectId:string, scope:string):Promise<ProjectDiscussionMessage> {return this.request(`/api/v1/projects/${encodeURIComponent(projectId)}/inspection`,{method:'POST',body:JSON.stringify({scope})});}
  decideSuggestions(projectId:string, ids:string[], decision:'accepted'|'rejected'):Promise<unknown> {return this.request(`/api/v1/projects/${encodeURIComponent(projectId)}/suggestions/decision`,{method:'POST',body:JSON.stringify({ids,decision})});}
  projectDiscussion(projectId: string): Promise<ProjectDiscussion> { return this.request(`/api/v1/projects/${encodeURIComponent(projectId)}/discussion`); }
  postProjectDiscussion(projectId: string, body: string): Promise<ProjectDiscussionMessage> { return this.request(`/api/v1/projects/${encodeURIComponent(projectId)}/discussion`, {method:'POST',body:JSON.stringify({body})}); }
  retryProjectDiscussion(projectId: string): Promise<ProjectDiscussionMessage> { return this.request(`/api/v1/projects/${encodeURIComponent(projectId)}/discussion/retry`,{method:'POST'}); }
  decideProjectPlan(projectId:string,id:string,version:number,decision:'approved'|'rejected'|'changes_requested',note?:string):Promise<unknown> {return this.request(`/api/v1/projects/${encodeURIComponent(projectId)}/plans/${encodeURIComponent(id)}/decision`,{method:'POST',body:JSON.stringify({version,decision,...(note?{note}:{})})});}

  discussion(workItemId: string): Promise<Discussion> {
    return this.request(`/api/v1/work-items/${encodeURIComponent(workItemId)}/discussion`);
  }
  /** 发言；产品经理在后台回复，经 discussion.updated 事件推送 */
  postDiscussion(workItemId: string, body: string): Promise<DiscussionMessage> {
    return this.request(`/api/v1/work-items/${encodeURIComponent(workItemId)}/discussion`, { method: 'POST', body: JSON.stringify({ body }) });
  }
  retryDiscussion(workItemId: string): Promise<DiscussionMessage> {
    return this.request(`/api/v1/work-items/${encodeURIComponent(workItemId)}/discussion/retry`, { method: 'POST' });
  }
  answerClarification(id: string, answers: string[]): Promise<ProductArtifact> {
    return this.request(`/api/v1/clarifications/${encodeURIComponent(id)}/answer`, { method: 'POST', body: JSON.stringify({ answers }) });
  }

  /** 对门禁审批作决定；note 在要求修改时作为修改意见 */
  decideGate(id: string, action: GateAction, note?: string): Promise<GateApproval> {
    return this.request(`/api/v1/gates/${encodeURIComponent(id)}/${action}`, { method: 'POST', body: JSON.stringify(note ? { note } : {}) });
  }

  /** 建议区：批准生成工作项、拒绝或要求重评 */
  decideCandidate(id: string, action: 'approve' | 'reject' | 'rescore', note?: string): Promise<IssueCandidate> {
    return this.request(`/api/v1/candidates/${encodeURIComponent(id)}/${action}`, { method: 'POST', body: JSON.stringify(note ? { note } : {}) });
  }

  /** 影子模式结束后确认自动准入阈值 */
  confirmThreshold(projectId: string, threshold: number): Promise<IntakeReport> {
    return this.request(`/api/v1/projects/${encodeURIComponent(projectId)}/intake/confirm`, { method: 'POST', body: JSON.stringify({ threshold }) });
  }

  /** 跳过影子模式，按配置阈值开启自动准入 */
  skipShadow(projectId: string): Promise<IntakeReport> {
    return this.request(`/api/v1/projects/${encodeURIComponent(projectId)}/intake/skip-shadow`, { method: 'POST' });
  }

  /** 批准或拒绝越界请求 */
  decideEscalation(id: string, action: 'approve' | 'reject' | 'dismiss-loopback', note?: string): Promise<Escalation> {
    return this.request(`/api/v1/escalations/${encodeURIComponent(id)}/${action}`, { method: 'POST', body: JSON.stringify(note ? { note } : {}) });
  }

  /* ==================== 移动端伴侣配对、设备治理、保活与推送（M-DESK-01 ~ M-DESK-03） ==================== */

  async healthInfo(signal?: AbortSignal): Promise<HealthCapabilitiesResponse | null> {
    try {
      const res = await fetch(`${this.baseUrl}/api/v1/health`, {
        cache: 'no-store',
        ...(signal ? { signal } : {}),
      });
      if (!res.ok) return null;
      return await res.json() as HealthCapabilitiesResponse;
    } catch {
      return null;
    }
  }

  restartCore(input?: { force?: boolean; reason?: string }): Promise<CoreRestartResponse> {
    return this.request('/api/v1/core/restart', {
      method: 'POST',
      body: JSON.stringify(input ?? {}),
    });
  }

  whoami(signal?: AbortSignal): Promise<AuthWhoAmIResponse> {
    return this.request('/api/v1/auth/whoami', signal ? { signal } : {});
  }

  hostIdentity(): Promise<HostIdentityView> {
    return this.request('/api/v1/host/identity');
  }

  updateHostIdentity(customName: string): Promise<HostIdentityView> {
    return this.request('/api/v1/host/identity', {
      method: 'PATCH',
      body: JSON.stringify({ customName }),
    });
  }

  hostRemotePolicy(): Promise<RemoteHostPolicy> {
    return this.request('/api/v1/host/remote-policy');
  }

  updateHostRemotePolicy(patch: Partial<RemoteHostPolicy>): Promise<RemoteHostPolicy> {
    return this.request('/api/v1/host/remote-policy', {
      method: 'PATCH',
      body: JSON.stringify(patch),
    });
  }

  hostSummary(signal?: AbortSignal): Promise<HostSummaryResponse> {
    return this.request('/api/v1/host/summary', signal ? { signal } : {});
  }

  createPairingChallenge(input?: { endpointHint?: string; ttlSeconds?: number; scope?: DeviceScope }): Promise<PairChallengeResponse> {
    return this.request('/api/v1/auth/pair/challenge', {
      method: 'POST',
      body: JSON.stringify(input ?? {}),
    });
  }

  pairingChallengeStatus(challengeId: string): Promise<PairChallengeStatusResponse> {
    return this.request(`/api/v1/auth/pair/challenge/${encodeURIComponent(challengeId)}`);
  }

  mobileDevices(): Promise<{ devices: MobileDeviceView[] }> {
    return this.request('/api/v1/auth/devices');
  }

  revokeMobileDevice(deviceId: string): Promise<{ ok: boolean; deviceId: string; alreadyRevoked: boolean }> {
    return this.request(`/api/v1/auth/devices/${encodeURIComponent(deviceId)}`, { method: 'DELETE' });
  }

  unpairSelf(signal?: AbortSignal): Promise<{ ok: boolean; deviceId: string }> {
    return this.request('/api/v1/auth/devices/me', {
      method: 'DELETE',
      ...(signal ? { signal } : {}),
    });
  }

  hostKeepAwake(): Promise<HostKeepAwakeStatus> {
    return this.request('/api/v1/host/keep-awake');
  }

  setHostKeepAwake(enabled: boolean): Promise<HostKeepAwakeStatus> {
    return this.request('/api/v1/host/keep-awake', {
      method: 'PATCH',
      body: JSON.stringify({ enabled }),
    });
  }

  pushRelaySettings(): Promise<PushRelaySettings> {
    return this.request('/api/v1/notifications/push');
  }

  updatePushRelaySettings(patch: PushRelayPatch): Promise<PushRelaySettings> {
    return this.request('/api/v1/notifications/push', {
      method: 'PATCH',
      body: JSON.stringify(patch),
    });
  }

  testPushRelay(): Promise<PushRelayTestResult> {
    return this.request('/api/v1/notifications/push/test', {
      method: 'POST',
      body: '{}',
    });
  }

  sendDesktopActivity(): Promise<{ ok: boolean }> {
    return this.request('/api/v1/desktop/activity', {
      method: 'POST',
      body: JSON.stringify({ active: true }),
    });
  }
}
