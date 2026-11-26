import type { PermissionMode, StageApproval, StageTask, UnifiedPermissionMode, WorkItem } from './types.js';

export type SessionState = 'running' | 'question' | 'review' | 'waiting' | 'interrupted' | 'elsewhere' | 'accepted';
/** 会话附件的公开信息（核心 AttachmentSchema）；内容按 id 经 GET /api/v1/attachments/<id> 读取 */
export interface SessionAttachment { id: string; name: string; mediaType: string; size: number; kind: 'image' | 'file' }
export interface SessionInputSkill { name: string; displayName?: string; scope?: string }
export interface SessionInput { seq: number; text: string; at: string; delivered: boolean; attachments?: SessionAttachment[]; skills?: SessionInputSkill[] }
export interface SessionSystemEvent {
  id: string;
  seq: number;
  at: string;
  afterRound: number;
  command: string;
  status: 'running' | 'ok' | 'failed';
  summary: string;
  detail?: string;
}
export type SkillEngine = 'claude-code' | 'codex' | 'agy';
export type SkillScope = 'project' | 'user' | 'plugin' | 'builtin';
export type SkillToggleCapability = 'native_global' | 'cockpit_session' | 'menu_hide_only';
export interface SkillExtraFile {
  relativePath: string;
  kind: 'reference' | 'script' | 'example' | 'resource' | 'other';
  size: number;
}
export interface SkillShadowRef { id: string; scope: SkillScope; originPath: string }
export interface DiscoveredSkill {
  id: string;
  engine: SkillEngine;
  name: string;
  displayName?: string;
  description: string;
  shortDescription?: string;
  scope: SkillScope;
  originPath: string;
  resolvedPath: string;
  entryFilePath: string;
  isSymlink: boolean;
  projectId?: string;
  pluginId?: string;
  enabled: boolean;
  hiddenInMenu: boolean;
  toggleCapability: SkillToggleCapability;
  shadowedBy?: SkillShadowRef;
  shadows?: SkillShadowRef[];
  loadError?: string;
  extraFiles?: SkillExtraFile[];
  argumentHint?: string;
}
export interface SkillDiagnosticError { engine: SkillEngine; path: string; message: string }
export interface SkillEngineSummary {
  probedAt?: string;
  refreshing?: boolean;
  error?: string;
  /** 技能目录内容版本（与引擎状态的 skillVersion 同口径）；旧核心不返回 */
  skillVersion?: string;
  counts: { total: number; enabled: number; disabled: number; errors: number; shadowed: number };
}
export interface CockpitSkillsSnapshot {
  projects: Array<{ id: string; name: string }>;
  selectedProjectId?: string;
  engines: Record<SkillEngine, SkillEngineSummary>;
  skills: DiscoveredSkill[];
  diagnostics: SkillDiagnosticError[];
}
export interface SlashSkillItem {
  id: string;
  name: string;
  displayName?: string;
  description: string;
  shortDescription?: string;
  scope: SkillScope;
  originPath: string;
  resolvedPath: string;
  entryFilePath: string;
  pluginId?: string;
  argumentHint?: string;
  overridesGlobal?: boolean;
}
export interface SlashCommandDescriptor {
  name: string;
  label: string;
  description: string;
  category: 'ui_submenu' | 'engine_native';
  submenuKind?: 'model' | 'effort' | 'mode';
  requiresActiveSession: boolean;
  blockedWhileRunning: boolean;
  argumentHint?: string;
  isMaintenanceCommand: boolean;
  probeVerified: boolean;
}
export interface CockpitSlashCatalog {
  engine: SkillEngine;
  skills: SlashSkillItem[];
  commands: SlashCommandDescriptor[];
  catalogVersion: string;
}
export interface SkillContentResult {
  skillId: string;
  file: string;
  content: string;
  size: number;
  truncated?: boolean;
  resolvedPath: string;
  rootPath: string;
}
export interface SkillToggleResult {
  skill: DiscoveredSkill;
  effectScope: SkillToggleCapability;
  notice?: string;
}
export interface SessionStep {
  kind: 'text' | 'read' | 'search' | 'edit' | 'command' | 'other'; id: string; name: string;
  text?: string; input?: Record<string, unknown>; output?: string; status?: 'running' | 'ok' | 'failed';
}
export interface SessionRound { number: number; inputs: SessionInput[]; steps: SessionStep[]; state: SessionState; conclusion?: string; durationMs?: number; thinkingTokens?: number; source?: 'terminal'; diff?: { attempt: number; index: number; files: number; additions: number; deletions: number; error?: string }; intervention?: { id: number; category: InterventionCategory; subtype: string; reason?: string };
  /** 这一轮实际说话的 Agent（本会话交接后同一会话里会有多个） */
  agent?: { id: string; engine: string };
  /** 本会话交接后目标 Agent 的第一轮：在它上方画交接分隔 */
  handoff?: SessionRoundHandoff }
/** 交接分隔：谁交给谁、你的交接要求，以及是否接回了目标 Agent 以前的会话 */
export interface SessionRoundHandoff { fromAgentId?: string; toAgentId: string; fromAttempt: number; note?: string; at: string; resumedNative?: boolean }
export type SessionModelOptionSource = 'default' | 'config' | 'cli' | 'builtin';
export interface SessionModelOption {
  value: string;
  label: string;
  source: SessionModelOptionSource;
  supportedEfforts?: string[];
  defaultEffort?: string;
}
export type CockpitEngineRouteKind = 'official' | 'relay' | 'api-key' | 'unknown';
export type CockpitEngineQuotaState = 'available' | 'unsupported' | 'relay' | 'unavailable';
export type CockpitEngineAlertCode = 'auth_expired' | 'rate_limited' | 'quota_exceeded' | 'provider_error';
export interface CockpitQuotaWindow {
  label: string;
  windowMinutes?: number;
  usedPercent: number;
  resetsAt?: string;
}
export interface CockpitEngineAlert {
  code: CockpitEngineAlertCode;
  summary: string;
  at: string;
}
export interface CockpitEngineStatus {
  engine: 'claude-code' | 'codex' | 'agy';
  version?: string;
  routeKind: CockpitEngineRouteKind;
  routeLabel: string;
  accountLabel?: string;
  quotaState: CockpitEngineQuotaState;
  quota?: {
    windows: CockpitQuotaWindow[];
    ordinaryUsageAllowed?: boolean;
    spendControlReached?: boolean;
    creditsSummary?: string;
  };
  modelCount: number;
  skillCount?: number;
  skillErrorCount?: number;
  /** 技能目录内容版本：内容变化时改变，不随探测时间变化；旧核心不返回 */
  skillVersion?: string;
  lastRuntimeAlert?: CockpitEngineAlert;
  probedAt?: string;
  refreshing?: boolean;
  stale?: boolean;
  error?: string;
}
export interface SessionModelState {
  requested?: string;
  value?: string;
  source?: 'claude' | 'codex' | 'acp';
  options?: SessionModelOption[];
  switchable?: boolean;
  pending?: boolean;
  appliesNextTurn?: boolean;
  error?: string;
}
export interface SessionEffortState {
  requested: string;
  value?: string;
  supported?: string[];
  defaultEffort?: string;
  switchable?: boolean;
  pending?: boolean;
  appliesNextTurn?: boolean;
  error?: string;
}
export interface CockpitAgent {
  id: string;
  name: string;
  engine: string;
  permissionMode?: PermissionMode;
  defaultModel?: string;
  models?: SessionModelOption[];
  allowCustomModel?: boolean;
}
export interface SessionContextUsage {
  usedTokens: number;
  contextWindowTokens?: number;
  source?: 'claude' | 'codex' | 'acp';
  updatedAt?: string;
}
export interface SessionContextUsageDisplay {
  hasUsage: boolean;
  hasWindow: boolean;
  ratio: number;
  usedPercent?: number;
  remainingPercent?: number;
  title: string;
  mainLine: string;
  subLine: string;
  ariaLabel: string;
  high: boolean;
}
export interface SessionHistoryMeta { totalRounds: number; hasEarlier: boolean; nextBeforeRound?: number }
export interface Session {
  stageId: string; attempt: number; state: SessionState; rounds: SessionRound[]; systemEvents?: SessionSystemEvent[]; pendingInputs: SessionInput[];
  sessionId?: string; worktree?: string; branch?: string; waitingSince?: string; permissionMode: PermissionMode; canAccept: boolean; approvals: StageApproval[];
  model?: SessionModelState;
  effort?: SessionEffortState;
  contextUsage?: SessionContextUsage;
  handoff?: { at: string; mode: 'now' | 'wait' | 'interrupt'; command: string };
  history?: SessionHistoryMeta;
  handoffReady?: { available: boolean; round?: number; reason?: string };
  changes?: { files: number; additions: number; deletions: number };
  resume?: { available: boolean; reason?: string };
  hibernated?: { at: string; reason: 'idle' | 'account_changed' | 'manual'; message?: string };
  retireAfterTurn?: boolean;
  /** 已登记、等这一轮结束后执行的本会话交接 */
  pendingSwitch?: { requestId: string; agentId: string; fromAgentId?: string; note?: string; requestedAt: string };
}
export interface CockpitItem { workItem: WorkItem; stage: StageTask; session: Session }
export interface SessionArchiveResult { workItem: WorkItem; changed: boolean }
export interface SessionDeletePreview {
  workItemId: string;
  title: string;
  running: boolean;
  liveProcess: boolean;
  elsewhere: boolean;
  externalProcess: boolean;
  childHandoffs: number;
  worktree?: {
    path: string;
    branch: string;
    exists: boolean;
    branchExists: boolean;
    dirty: boolean;
    dirtyFiles: number;
    unmergedCommits: number;
    hasChanges: boolean;
    defaultRemove: boolean;
    reason?: string;
  };
}
export interface SessionDeleteResult {
  deleted: boolean;
  workItemId: string;
  worktreeRemoved: boolean;
  branchRemoved: boolean;
}
export type InterventionCategory = 'called' | 'proactive' | 'acceptance' | 'handoff' | 'escape';
export interface InterventionCounts { called: number; proactive: number; acceptance: number; handoff: number; escape: number }
export interface CockpitSnapshot {
  available: boolean; reason?: string; project?: { id: string; name: string };
  agents: CockpitAgent[]; items: CockpitItem[];
  todayInterventions: InterventionCounts;
  engines?: CockpitEngineStatus[];
}
export interface SessionHistoryPage { stageId: string; attempt: number; rounds: SessionRound[]; totalRounds: number; hasEarlier: boolean; nextBeforeRound?: number }

export interface InterventionSummary {
  from?: string; to?: string; totals: InterventionCounts;
  averagePerTask: { called: number; proactive: number; northStarTotal: number; taskCount: number };
  byCategory: Array<{ category: InterventionCategory; count: number }>;
  bySubtype: Array<{ category: InterventionCategory; subtype: string; count: number }>;
  byPermissionMode: Array<{ mode: PermissionMode | 'unknown'; called: number; proactive: number; count: number }>;
  byAgent: Array<{ agentId: string; called: number; proactive: number; count: number }>;
  perWorkItem: Array<{ workItemId: string; title: string; agentId?: string; counts: InterventionCounts; northStarTotal: number }>;
}
export interface LocalDiffFile { status: string; path: string; additions: number; deletions: number; binary?: boolean }
export interface LocalRoundDiffSummary { attempt: number; round: number; base: string; head: string; tree?: string; files: LocalDiffFile[]; recordedAt: string; error?: string }
export interface LocalRoundDiff extends LocalRoundDiffSummary { scope: 'round' | 'total'; stat: string; patch: string; truncated?: boolean; selectedFile?: string }
/** 会话 worktree 里的一个文件或目录（`GET /api/v1/stages/<id>/files`）；`path` 相对 worktree 根，根目录为 `.` */
export type WorktreeFile =
  | { kind: 'directory'; path: string; entries: Array<{ name: string; type: 'file' | 'directory' | 'other'; size?: number }>; truncated?: true }
  | { kind: 'text'; path: string; size: number; content: string; truncated?: true }
  | { kind: 'image'; path: string; size: number; mediaType: string }
  | { kind: 'binary'; path: string; size: number };
export interface LocalDiffResponse { rounds: LocalRoundDiffSummary[]; current?: LocalRoundDiff; reason?: string }

export const permissionModeLabel: Record<PermissionMode, string> = {
  default: '逐项询问',
  auto: '自动判断',
  bypassPermissions: '全量放开',
  'on-request': '自动判断',
  untrusted: '逐项询问',
  never: '沙箱外拒绝',
  'accept-edits': '自动改文件',
  dontAsk: '未允许时拒绝',
  plan: '规划模式',
};
export const permissionModes = ['default', 'auto', 'bypassPermissions'] as const satisfies readonly UnifiedPermissionMode[];
export const agyPermissionModes = permissionModes;
export const codexPermissionModes = permissionModes;
export function coercePermissionMode(mode?: PermissionMode): UnifiedPermissionMode {
  if (mode === 'default' || mode === 'untrusted') return 'default';
  if (mode === 'bypassPermissions' || mode === 'never') return 'bypassPermissions';
  return 'auto';
}
export function permissionModesForEngine(_engine: string): readonly UnifiedPermissionMode[] { return permissionModes; }
export function defaultPermissionModeForEngine(_engine: string): UnifiedPermissionMode { return 'auto'; }
export function permissionGroupForEngine(engine: string): 'claude' | 'agy' | 'codex' | undefined { return engine === 'claude-code' ? 'claude' : engine === 'agy' || engine === 'codex' ? engine : undefined; }
export function engineLabel(engine: string): string { return engine === 'agy' ? 'agy' : engine === 'codex' ? 'Codex' : 'Claude'; }

export function formatQuotaReset(resetsAt?: string, nowMs = Date.now()): string {
  if (!resetsAt) return '';
  const target = Date.parse(resetsAt);
  if (Number.isNaN(target) || target <= 86_400_000) return '';
  const diffMs = target - nowMs;
  if (diffMs <= 60_000) return '即将重置';
  const totalMinutes = Math.round(diffMs / 60_000);
  if (totalMinutes < 60) return `${totalMinutes}m 后重置`;
  const hours = Math.floor(totalMinutes / 60);
  const mins = totalMinutes % 60;
  if (hours < 24) return mins ? `${hours}h ${mins}m 后重置` : `${hours}h 后重置`;
  const days = Math.floor(hours / 24);
  const remHours = hours % 24;
  return remHours ? `${days}天 ${remHours}h 后重置` : `${days}天后重置`;
}

/** 各引擎技能目录版本拼成的键（按引擎排序）；一个版本都没有（旧核心）时返回 undefined */
function versionKey(entries: ReadonlyArray<readonly [string, string | undefined]>): string | undefined {
  const parts = entries.filter(([, version]) => version).map(([engine, version]) => `${engine}:${version}`).sort();
  return parts.length ? parts.join('|') : undefined;
}

/** 驾驶舱轮询带回的技能目录版本键：变化即说明技能页与 `/` 浮层的缓存过期 */
export function skillCatalogVersionKey(engines?: readonly CockpitEngineStatus[]): string | undefined {
  return versionKey((engines ?? []).map(status => [status.engine, status.skillVersion] as const));
}

/** 技能页快照自带的目录版本键，与 skillCatalogVersionKey 同口径（同一项目下可直接比较） */
export function skillsSnapshotVersionKey(snapshot: CockpitSkillsSnapshot): string | undefined {
  return versionKey(Object.entries(snapshot.engines).map(([engine, summary]) => [engine, summary?.skillVersion] as const));
}

const SESSION_MODEL_PATTERN = /^[^\s\x00-\x1f\x7f]{1,160}$/;
export function isValidSessionModelDraft(raw: string): boolean {
  const trimmed = raw.trim();
  return Boolean(trimmed) && SESSION_MODEL_PATTERN.test(trimmed);
}
export function effectiveAgentModels(agent?: CockpitAgent, selectedValue?: string): SessionModelOption[] {
  const result: SessionModelOption[] = [];
  const seen = new Set<string>();
  const add = (opt: SessionModelOption) => {
    if (!opt.value || seen.has(opt.value)) return;
    seen.add(opt.value);
    result.push(opt);
  };
  const fallbackDefault: SessionModelOption = {
    value: 'default',
    label: agent?.defaultModel ? `默认 (${agent.defaultModel})` : '默认',
    source: 'default',
  };
  for (const opt of agent?.models ?? []) add(opt);
  if (!seen.has('default')) {
    result.unshift(fallbackDefault);
    seen.add('default');
  }
  const extra = selectedValue?.trim();
  if (extra && extra !== 'default') add({ value: extra, label: extra, source: 'config' });
  return result;
}
export function sessionModelOptions(model?: SessionModelState, agent?: CockpitAgent): SessionModelOption[] {
  const result: SessionModelOption[] = [];
  const seen = new Set<string>();
  const seenLabels = new Set<string>();
  const normLabel = (label: string) => label.trim().toLowerCase();
  const add = (opt: SessionModelOption, dedupeLabel = false) => {
    if (!opt.value || seen.has(opt.value)) return;
    if (dedupeLabel && seenLabels.has(normLabel(opt.label))) return;
    seen.add(opt.value);
    if (opt.value !== 'default') seenLabels.add(normLabel(opt.label));
    result.push(opt);
  };
  const defaultOpt = (agent?.models ?? []).find(opt => opt.value === 'default')
    ?? { value: 'default', label: agent?.defaultModel ? `默认 (${agent.defaultModel})` : '默认', source: 'default' as const };
  add(defaultOpt);
  const hasRuntimeOptions = Boolean(model?.options?.length);
  for (const opt of model?.options ?? []) add(opt);
  for (const opt of agent?.models ?? []) add(opt, hasRuntimeOptions);
  const requested = model?.requested?.trim();
  if (requested && requested !== 'default') add({ value: requested, label: requested, source: 'config' });
  const actual = model?.value?.trim();
  if (actual && actual !== 'default') add({ value: actual, label: actual, source: 'cli' });
  return result;
}
export function formatSessionModelHint(model?: SessionModelState): { note?: string; error?: string } {
  if (!model) return {};
  const requested = model.requested?.trim() || 'default';
  let note: string | undefined;
  if (model.pending) {
    note = model.appliesNextTurn ? '下一轮生效' : '切换中…';
  } else if (model.appliesNextTurn) {
    note = '下一轮生效';
  } else if (model.value && requested === 'default') {
    note = `当前 ${model.value}`;
  } else if (model.value && model.value !== requested) {
    note = `实际 ${model.value}`;
  }
  return { ...(note ? { note } : {}), ...(model.error ? { error: model.error } : {}) };
}

export interface ResolvedEffortMeta {
  supported: string[];
  defaultEffort?: string;
  active: string;
  requested: string;
  isDefault: boolean;
}

export function resolveModelEffortMeta(
  options: readonly SessionModelOption[],
  selectedModel?: string,
  requestedEffort?: string,
  sessionEffort?: SessionEffortState,
): ResolvedEffortMeta {
  const cleanModel = selectedModel?.trim() || 'default';
  const matched = options.find(opt => opt.value === cleanModel)
    ?? (cleanModel === 'default' ? options.find(opt => opt.value === 'default') : undefined);
  const supported = sessionEffort?.supported?.length
    ? sessionEffort.supported
    : matched?.supportedEfforts?.length
      ? matched.supportedEfforts
      : [];
  const defaultEffort = sessionEffort?.defaultEffort
    ?? matched?.defaultEffort
    ?? (supported.includes('high') ? 'high' : supported.includes('medium') ? 'medium' : supported[0]);
  const cleanReq = (requestedEffort ?? sessionEffort?.requested ?? 'default').trim().toLowerCase() || 'default';
  const isDefault = cleanReq === 'default';
  const active = !isDefault && (!supported.length || supported.includes(cleanReq))
    ? cleanReq
    : sessionEffort?.value?.trim().toLowerCase() || defaultEffort || 'default';
  return { supported, ...(defaultEffort ? { defaultEffort } : {}), active, requested: cleanReq, isDefault };
}

export function shortModelLabel(options: readonly SessionModelOption[], selectedModel?: string, runtimeValue?: string): string {
  const target = selectedModel?.trim() || 'default';
  const opt = options.find(candidate => candidate.value === target);
  if (opt && target !== 'default') {
    return opt.label.replace(/\s*\([^)]*\)\s*$/, '').trim() || opt.label;
  }
  const resolved = runtimeValue?.trim();
  if (resolved) {
    const matched = options.find(candidate => candidate.value === resolved);
    if (matched) return matched.label.replace(/\s*\([^)]*\)\s*$/, '').trim() || matched.label;
    return resolved.includes('/') ? resolved.split('/').pop() || resolved : resolved;
  }
  return '默认';
}

export function isArchivedSession(item: CockpitItem): boolean {
  return Boolean(item.workItem.archivedAt) || item.session.state === 'accepted';
}
export type SessionStatusDot = 'running' | 'done' | 'error' | 'elsewhere' | null;
export function sessionStatusDot(item: CockpitItem): SessionStatusDot {
  if (isArchivedSession(item)) return null;
  const lastRound = item.session.rounds?.at(-1);
  const lastSystemEvent = item.session.systemEvents?.at(-1);
  const hasCurrentRoundSystemError = Boolean(
    lastSystemEvent?.status === 'failed'
    && lastSystemEvent.afterRound >= (lastRound?.number ?? 0)
    && item.session.state !== 'running',
  );
  if (
    item.stage.status === 'failed'
    || Boolean(item.stage.error)
    || item.session.state === 'interrupted'
    || Boolean(item.session.model?.error || item.session.effort?.error)
    || (lastRound?.state === 'interrupted' && item.session.state !== 'running')
    || hasCurrentRoundSystemError
  ) {
    return 'error';
  }
  if (item.session.state === 'elsewhere') return 'elsewhere';
  const hasPendingApproval = Boolean(item.session.approvals?.some(request => request.status === 'pending'));
  if (item.stage.status === 'ready' || (item.session.state === 'running' && !hasPendingApproval)) return 'running';
  return 'done';
}
function safeTimestamp(iso?: string): number {
  if (!iso) return 0;
  const parsed = Date.parse(iso);
  return Number.isFinite(parsed) ? parsed : 0;
}
export function groupActiveSessionsByProject(
  items: readonly CockpitItem[],
  primaryProject?: { id: string; name: string },
): Array<{ id: string; name: string; items: CockpitItem[] }> {
  const primary = {
    id: primaryProject?.id || 'agent-os',
    name: primaryProject?.name || primaryProject?.id || 'agent-os',
  };
  const active = items
    .filter(item => !isArchivedSession(item))
    .sort((a, b) =>
      safeTimestamp(b.stage.updatedAt || b.workItem.updatedAt) - safeTimestamp(a.stage.updatedAt || a.workItem.updatedAt)
      || safeTimestamp(b.workItem.updatedAt) - safeTimestamp(a.workItem.updatedAt)
      || a.workItem.id.localeCompare(b.workItem.id));
  const byProject = new Map<string, { id: string; name: string; items: CockpitItem[] }>([
    [primary.id, { ...primary, items: [] }],
  ]);
  for (const item of active) {
    const pid = item.workItem.projectId || primary.id;
    const bucket = byProject.get(pid) ?? { id: pid, name: pid === primary.id ? primary.name : pid, items: [] };
    bucket.items.push(item);
    byProject.set(pid, bucket);
  }
  return [...byProject.values()];
}
export function sessionLabel(item: CockpitItem): string {
  if (item.session.state === 'accepted') return '已验收';
  if (item.workItem.archivedAt) return '已归档';
  const approval = item.session.approvals.find(request => request.status === 'pending');
  if (approval) return `想用 ${approval.tool}`;
  if (item.stage.status === 'ready') return '正在准备';
  return { running: '运行中', question: '问你', review: '待验收', waiting: '这一轮结束，等你', interrupted: '已中断', elsewhere: '在别处继续', accepted: '已验收' }[item.session.state];
}
export function sessionGroups(items: CockpitItem[]): Array<{ key: 'waiting' | 'running' | 'elsewhere' | 'ended'; title: string; items: CockpitItem[] }> {
  const active = items.filter(item => !isArchivedSession(item));
  const waiting = active.filter(item => item.session.state !== 'elsewhere' && (item.session.state !== 'running' || item.session.approvals.some(request => request.status === 'pending')));
  const waitingIds = new Set(waiting.map(item => item.workItem.id));
  waiting.sort((a, b) => Date.parse(a.session.waitingSince ?? a.stage.updatedAt) - Date.parse(b.session.waitingSince ?? b.stage.updatedAt) || a.workItem.id.localeCompare(b.workItem.id));
  const ended = items.filter(isArchivedSession).sort((a, b) =>
    Date.parse(b.workItem.archivedAt ?? b.workItem.updatedAt) - Date.parse(a.workItem.archivedAt ?? a.workItem.updatedAt)
    || Date.parse(b.workItem.updatedAt) - Date.parse(a.workItem.updatedAt)
    || a.workItem.id.localeCompare(b.workItem.id));
  return [
    { key: 'waiting', title: '等我', items: waiting },
    { key: 'running', title: '运行中', items: active.filter(item => item.session.state === 'running' && !waitingIds.has(item.workItem.id)) },
    { key: 'elsewhere', title: '在别处', items: active.filter(item => item.session.state === 'elsewhere') },
    { key: 'ended', title: '已归档', items: ended },
  ];
}
export function sessionDuration(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  return `${minutes}m ${seconds % 60}s`;
}
export function formatContextTokens(tokens: number): string {
  const safe = Math.max(0, Math.round(tokens));
  if (safe < 1_000) return String(safe);
  if (safe < 100_000) return `${(safe / 1_000).toFixed(1).replace(/\.0$/, '')}k`;
  if (safe < 1_000_000) return `${Math.round(safe / 1_000)}k`;
  return `${(safe / 1_000_000).toFixed(safe >= 10_000_000 ? 0 : 1).replace(/\.0$/, '')}M`;
}

export function formatSessionContextUsage(usage?: SessionContextUsage): SessionContextUsageDisplay {
  if (!usage) {
    return {
      hasUsage: false,
      hasWindow: false,
      ratio: 0,
      title: '上下文窗口：',
      mainLine: '0% 已用（剩余 100%）',
      subLine: '等待本轮上报用量',
      ariaLabel: '上下文窗口：等待本轮上报用量',
      high: false,
    };
  }
  const used = Math.max(0, Math.round(usage.usedTokens));
  const windowTokens = typeof usage.contextWindowTokens === 'number' && Number.isFinite(usage.contextWindowTokens) && usage.contextWindowTokens > 0
    ? Math.round(usage.contextWindowTokens)
    : undefined;
  if (windowTokens) {
    const ratio = Math.max(0, Math.min(1, used / windowTokens));
    const usedPercent = Math.max(0, Math.min(100, Math.round(ratio * 100)));
    const remainingPercent = Math.max(0, 100 - usedPercent);
    const mainLine = `${usedPercent}% 已用（剩余 ${remainingPercent}%）`;
    const subLine = `已用 ${formatContextTokens(used)} tokens，共 ${formatContextTokens(windowTokens)}`;
    return {
      hasUsage: true,
      hasWindow: true,
      ratio,
      usedPercent,
      remainingPercent,
      title: '上下文窗口：',
      mainLine,
      subLine,
      ariaLabel: `上下文窗口：${mainLine}，${subLine}`,
      high: usedPercent >= 85,
    };
  }
  const mainLine = `已用 ${formatContextTokens(used)} tokens`;
  const subLine = '暂未上报窗口上限';
  return {
    hasUsage: true,
    hasWindow: false,
    ratio: 0,
    title: '上下文窗口：',
    mainLine,
    subLine,
    ariaLabel: `上下文窗口：${mainLine}（${subLine}）`,
    high: false,
  };
}

/** 连续只读操作才合并，不跨过说明、修改或命令。 */
export function groupSessionSteps(steps: SessionStep[]): SessionStep[][] {
  const groups: SessionStep[][] = [];
  for (const step of steps) {
    const last = groups.at(-1);
    if (['read', 'search'].includes(step.kind) && last?.every(item => ['read', 'search'].includes(item.kind))) last.push(step);
    else groups.push([step]);
  }
  return groups;
}
