/** 核心与桌面共用的纯选路规则。候选只能由核心从当前项目和接入中心生成。 */
export const relaySteps = ['原样重试', '换账号', '换渠道', '换模型', '换 Agent'] as const;
export type RelayFault = 'client_not_allowed' | 'auth' | 'quota' | 'network' | 'model_unavailable' | 'forbidden' | 'user_cancelled' | 'process_fatal';
export type RouteLock = Partial<Pick<Route, 'agentId' | 'model' | 'effort' | 'accountId' | 'routeLabel'>>;
export interface Route {
  id: string;
  agentId: string;
  name: string;
  engine: string;
  tier: 1 | 2 | 3;
  model: string;
  effort?: string;
  defaultEffort?: boolean;
  accountId?: string;
  accountLabel: string;
  routeLabel: string;
  /** 同客户端下的渠道分组，不包含地址或凭据。 */
  channel: string;
  unavailable?: string;
  unverified?: boolean;
  cannotPinModel?: boolean;
  fixedAccount?: boolean;
  restrictedSince?: string;
}
export interface RouteGroup {
  key: string;
  agentId: string;
  name: string;
  engine: string;
  tier: 1 | 2 | 3;
  model: string;
  accountId?: string;
  accountLabel: string;
  routeLabel: string;
  channel: string;
  unavailable?: string;
  unverified?: boolean;
  cannotPinModel?: boolean;
  fixedAccount?: boolean;
  restrictedSince?: string;
  routes: Route[];
}
const ROUTE_EFFORT_ORDER = ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'] as const;
const ROUTE_EFFORT_RANK = new Map<string, number>(ROUTE_EFFORT_ORDER.map((lv, idx) => [lv, idx]));
export function routeEffortRank(effort?: string): number {
  const clean = effort?.trim().toLowerCase();
  if (!clean) return -1;
  return ROUTE_EFFORT_RANK.get(clean) ?? ROUTE_EFFORT_ORDER.length;
}
export function routeGroupKey(r: Pick<Route, 'agentId' | 'accountId' | 'channel' | 'model'>): string {
  return [r.agentId, r.accountId ?? '', r.channel, r.model].map(encodeURIComponent).join('|');
}
export function groupRoutes(routes: readonly Route[]): RouteGroup[] {
  const groups: RouteGroup[] = [];
  const byKey = new Map<string, RouteGroup>();
  for (const r of routes) {
    const key = routeGroupKey(r);
    let group = byKey.get(key);
    if (!group) {
      group = {
        key, agentId: r.agentId, name: r.name, engine: r.engine, tier: r.tier, model: r.model,
        accountId: r.accountId, accountLabel: r.accountLabel, routeLabel: r.routeLabel, channel: r.channel,
        unavailable: r.unavailable, unverified: r.unverified, cannotPinModel: r.cannotPinModel,
        fixedAccount: r.fixedAccount, restrictedSince: r.restrictedSince, routes: [],
      };
      byKey.set(key, group);
      groups.push(group);
    }
    group.routes.push(r);
  }
  for (const g of groups) {
    g.routes.sort((a, b) => {
      const ra = routeEffortRank(a.effort);
      const rb = routeEffortRank(b.effort);
      if (ra !== rb) return ra - rb;
      return (a.effort ?? '').localeCompare(b.effort ?? '');
    });
  }
  return groups;
}
export function resolveGroupActiveRoute(p: CollaborationSettings, group: RouteGroup): Route {
  const prefId = p.preferredRoutes?.[group.agentId];
  const pref = prefId ? group.routes.find(r => r.id === prefId && allowedRoute(p, r)) : undefined;
  if (pref) return pref;
  const allowed = group.routes.filter(r => allowedRoute(p, r));
  const pool = allowed.length ? allowed : group.routes;
  return pool.find(r => r.defaultEffort) ?? pool.find(r => r.effort === 'high') ?? pool[0];
}
export interface CollaborationSettings {
  version?: 3;
  revision?: number;
  processEnabled?: boolean;
  allowedAgentIds?: string[];
  excludedAgentIds?: string[];
  allowedRoutes?: Record<string, string[]>;
  preferredRoutes?: Record<string, string>;
  confirmation?: 'never' | 'next' | 'model' | 'always';
  confirmModels?: string[];
  relayLimit?: number;
  maxRecoveries?: number;
  /** v4 全流程弹性闭环：standard=轻量日常模式（默认），full_cycle=分析论证→执行落地→独立验收交付 */
  lifecycleMode?: 'standard' | 'full_cycle';
  /** full_cycle 生效粒度：turn=仅本轮（交付后自动恢复轻量模式），session=持续生效 */
  lifecycleScope?: 'turn' | 'session';
  /** Phase 1 方案门控策略：auto_unless_high_risk=低中风险自动执行（默认），always_ask=每次执行前均询问 */
  planApprovalPolicy?: 'auto_unless_high_risk' | 'always_ask';
  /** Phase 1 提交方案前是否强制跨引擎只读方案质疑（单引擎环境自动降级） */
  planChallengeRequired?: boolean;
  /** 命中任一高风险标签时强制暂停并通知人类审批 */
  highRiskTriggers?: ('db_migration' | 'breaking_api' | 'auth_security' | 'destructive_change' | 'wide_refactor')[];
  /** Phase 3 交付边界：ready_for_review=保持工作区已验证态（默认），commit_branch=整理到本地 armil/<slug> 分支（绝不 push） */
  deliveryAction?: 'ready_for_review' | 'commit_branch';
  /** 显式开启后，已批准方案内绑定 subtaskId 的写委派免除逐次启动弹窗（破坏性/越界/凭据红线永不降级） */
  allowPlanWriteDelegation?: boolean;
}
export interface Finding {
  decision: 'adopted' | 'rejected' | 'pending';
  evidence: string;
  reason: string;
  verification?: string;
}
export interface CollaborationTask {
  revision: number;
  runNo: number;
  attemptNo: number;
  recoveries: number;
  policyRevision: number;
  owner: 'agent' | 'user';
  origin: 'auto' | 'user' | 'review' | 'manual';
  intent: string;
  expected: string;
  locks: RouteLock;
  slot?: number;
  reviewKey?: string;
  previousInput?: { stageAttempt: number; inputSeq: number };
  route: Route;
  minProtection: number;
  relayStopped?: boolean;
  hold?: string;
  stopping?: boolean;
  waived?: boolean;
  startedCount: number;
  lastAction?: string;
  lastFault?: RelayFault;
  findings?: Finding[];
  supplements?: { id: string; text: string; at: string }[];
  approvedRevision?: number;
  /** 宿主签发的方案内写委派绑定；不能由续接指令重新指定。 */
  writePlan?: { chainId: string; version: number; subtaskId: string };
  /** 只有这一种待启动状态可随主会话切到全量自动解除；显式预确认（含已消费的 next）不可解除。 */
  waitingForWritePermission?: boolean;
  /** 安全证据来自执行器，不能由 IPC 客户端声明。 */
  safeToRepeat?: boolean;
  /** 等待确认的自动恢复次数先占位；用户拒绝时释放，允许后才算本轮消耗。 */
  recoveryReserved?: boolean;
  stopped?: boolean;
  evidence?: string;
}
export interface AttemptRecord {
  id?: string;
  task: CollaborationTask;
  chainId: string;
  childWorkItemId: string;
  childStageId: string;
  status: string;
  instruction: string;
  beforeTree?: string;
  afterTree?: string;
  execution?: {
    stageAttempt: number;
    inputSeq: number;
    requestedModel?: string;
    requestedEffort?: string;
    reportedModel?: string;
    reportedEffort?: string;
    accountLabel?: string;
    routeLabel?: string;
    inputTokens?: number;
    outputTokens?: number;
    durationMs?: number;
  };
  startedAt?: string;
  finishedAt?: string;
  error?: string;
  faultKind?: RelayFault;
  conclusion?: string;
  deliveredAt?: string;
}
export interface CollaborationUsageSummary {
  /** 仅汇总引擎明确上报的尝试，缺失时省略，绝不把未知记为 0。 */
  inputTokens?: number;
  outputTokens?: number;
  measuredAttempts: number;
  unknownAttempts: number;
}
export interface ChainExecutionSummary {
  chainId: string;
  used: number;
  limit: number;
  /** 本链内实际启动的尝试总次数（含自动接力、手动改派与复检；预检跳过/拒绝/未启动不计入）。 */
  startedCount: number;
  usage: CollaborationUsageSummary;
}
export interface ChainAttemptInput {
  id?: string;
  chainId: string;
  childStageId: string;
  childWorkItemId?: string;
  task?: Pick<CollaborationTask, 'runNo' | 'attemptNo' | 'startedCount'>;
  execution?: {
    stageAttempt: number;
    inputSeq: number;
    inputTokens?: number;
    outputTokens?: number;
    durationMs?: number;
  };
}
export interface TaskCommand {
  requestId: string;
  revision: number;
  runNo: number;
  attemptNo: number;
  action: 'takeover' | 'handback' | 'return' | 'stop-relay' | 'cancel' | 'approve' | 'deny' | 'reassign' | 'process' | 'waive';
  routeId?: string;
  reason?: string;
  findings?: Finding[];
}
export function allowedAgent(p: CollaborationSettings, id: string): boolean {
  return (!p.allowedAgentIds || p.allowedAgentIds.includes(id)) && !p.excludedAgentIds?.includes(id);
}
export function allowedRoute(p: CollaborationSettings, r: Route): boolean {
  const ids = p.allowedRoutes?.[r.agentId];
  return allowedAgent(p, r.agentId) && (!ids || ids.includes(r.id));
}
const LOCK_KEYS: readonly (keyof RouteLock)[] = ['agentId', 'model', 'effort', 'accountId', 'routeLabel'];
export function matchesLocks(r: Route, locks: RouteLock): boolean {
  return LOCK_KEYS.every(key => !locks[key] || locks[key] === 'default' || r[key] === locks[key]);
}
export function confirmRoute(p: CollaborationSettings, r: Route): boolean {
  return p.confirmation === 'always' || p.confirmation === 'next'
    || (p.confirmation === 'model' && (r.model === 'default' || !!p.confirmModels?.includes(r.model)));
}
export function choices(p: CollaborationSettings, routes: readonly Route[], locks: RouteLock = {}): Route[] {
  const preferred = (r: Route) => Number(p.preferredRoutes?.[r.agentId] === r.id);
  const filtered = routes.filter(r => !r.unavailable && allowedRoute(p, r) && matchesLocks(r, locks));
  const groupOrder = new Map<string, number>();
  for (const r of filtered) {
    const key = routeGroupKey(r);
    if (!groupOrder.has(key)) groupOrder.set(key, groupOrder.size);
  }
  return filtered.sort((a, b) => {
    const prefDiff = preferred(b) - preferred(a);
    if (prefDiff !== 0) return prefDiff;
    const groupDiff = (groupOrder.get(routeGroupKey(a)) ?? 0) - (groupOrder.get(routeGroupKey(b)) ?? 0);
    if (groupDiff !== 0) return groupDiff;
    return Number(!!b.defaultEffort) - Number(!!a.defaultEffort);
  });
}
export function changeStep(a: Route, b: Route): number {
  if (a.agentId !== b.agentId) return 4;
  // 一次候选可以同时换号、换线和换模型；按变化最大的维度检查授权。
  if (a.model !== b.model || a.effort !== b.effort) return 3;
  if (a.channel !== b.channel) return 2;
  if (a.accountId !== b.accountId) return 1;
  return 0;
}
export function affected(fault: RelayFault, a: Route, b: Route): boolean {
  if (a.engine !== b.engine) return false;
  switch (fault) {
    case 'client_not_allowed': return a.channel === b.channel;
    case 'model_unavailable': return a.channel === b.channel && a.model === b.model;
    case 'quota': case 'auth': return a.accountId === b.accountId;
    default: return false;
  }
}
export const faultNames: Record<RelayFault, string> = {
  client_not_allowed: '403 · 渠道拒绝客户端', forbidden: '403 · 权限拒绝', auth: '401 · 认证失效', quota: '429 · 额度不足',
  model_unavailable: '模型不可用', network: '网络超时', user_cancelled: '用户取消', process_fatal: '异常中断',
};
/** 模拟只假定原执行已安全退出；真实调用还须经停止、快照、预算和控制权检查。 */
export function decideRelay(p: CollaborationSettings, routes: readonly Route[], from: Route, fault: RelayFault,
  locks: RouteLock, used = 0, tier = from.tier): { next?: Route; step?: number; ask: boolean; reason: string } {
  const stop = (reason: string) => ({ ask: true, reason });
  if (['forbidden', 'user_cancelled', 'process_fatal'].includes(fault)) return stop(`${faultNames[fault]}，不自动重试`);
  if (used >= (p.maxRecoveries ?? 2) || (p.relayLimit ?? 4) < 0) return stop('本轮没有剩余自动恢复次数');
  const next = choices(p, routes, locks).filter(r => r.tier <= tier && !affected(fault, from, r)
    && !(r.engine === from.engine && (r.fixedAccount || from.fixedAccount) && from.accountId !== r.accountId)
    && changeStep(from, r) <= (p.relayLimit ?? 4))
    .sort((a, b) => changeStep(from, a) - changeStep(from, b))[0];
  if (!next) return stop('当前授权和点名范围内没有可用组合');
  const step = changeStep(from, next);
  const ask = confirmRoute(p, next);
  return { next, step, ask, reason: `${faultNames[fault]}，${ask ? '先确认再' : ''}${relaySteps[step]} → ${next.name} · ${next.model} · ${next.accountLabel} · ${next.routeLabel}` };
}
export function handled(task: CollaborationTask): boolean {
  return !!task.findings?.length && task.findings.every(f => f.decision === 'rejected' || (f.decision === 'adopted' && !!f.verification?.trim()));
}
/** 汇总单条协作链的全链实际启动量与已知/未知用量（Spec §3.2）。 */
export function summarizeChainExecution(
  chain: { chainId: string; usedCount: number; maxLimit: number },
  archivedAttempts: readonly ChainAttemptInput[],
  currentDelegations: readonly ChainAttemptInput[],
): ChainExecutionSummary {
  const byKey = new Map<string, ChainAttemptInput>();
  const run1Delegations = new Set<string>();
  const add = (record: ChainAttemptInput) => {
    if (record.chainId !== chain.chainId) return;
    const key = record.task
      ? `v3:${record.id ?? record.childStageId}:${record.task.runNo}:${record.task.attemptNo}`
      : `legacy:${record.id ?? record.childStageId}`;
    byKey.set(key, record);
    if (record.id && record.task?.runNo === 1) run1Delegations.add(record.id);
  };
  for (const a of archivedAttempts) add(a);
  for (const d of currentDelegations) add(d);

  let startedCount = 0;
  let inputSum = 0;
  let outputSum = 0;
  let hasInput = false;
  let hasOutput = false;
  let measuredAttempts = 0;
  let unknownAttempts = 0;
  const startedByDelegation = new Map<string, number>();

  for (const r of byKey.values()) {
    if (!r.execution) continue;
    startedCount += 1;
    if (r.id) startedByDelegation.set(r.id, (startedByDelegation.get(r.id) ?? 0) + 1);
    const hasIn = typeof r.execution.inputTokens === 'number' && Number.isFinite(r.execution.inputTokens) && r.execution.inputTokens > 0;
    const hasOut = typeof r.execution.outputTokens === 'number' && Number.isFinite(r.execution.outputTokens) && r.execution.outputTokens > 0;
    if (hasIn) { inputSum += Math.round(r.execution.inputTokens!); hasInput = true; }
    if (hasOut) { outputSum += Math.round(r.execution.outputTokens!); hasOutput = true; }
    if (hasIn || hasOut) measuredAttempts += 1;
    else unknownAttempts += 1;
  }

  // 用户接管后在同一尝试内多轮追问会推进 startedCount 而不新建 attemptNo，需补计到本链实际启动量与未知用量中。
  for (const d of currentDelegations) {
    if (d.chainId !== chain.chainId || !d.task || !d.id) continue;
    const allRunsInChain = d.task.runNo === 1 || run1Delegations.has(d.id);
    if (!allRunsInChain) continue;
    const recorded = startedByDelegation.get(d.id) ?? 0;
    const extra = Math.max(0, d.task.startedCount - recorded);
    if (extra > 0) {
      startedCount += extra;
      unknownAttempts += extra;
    }
  }

  return {
    chainId: chain.chainId,
    used: chain.usedCount,
    limit: chain.maxLimit,
    startedCount,
    usage: {
      ...(hasInput ? { inputTokens: inputSum } : {}),
      ...(hasOutput ? { outputTokens: outputSum } : {}),
      measuredAttempts,
      unknownAttempts,
    },
  };
}
