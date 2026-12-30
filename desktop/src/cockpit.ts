import type { AttemptRecord, ChainExecutionSummary, CollaborationSettings, CollaborationTask, CollaborationUsageSummary, TaskCommand } from '../../src/task-center/collaboration-v3.js';
import type { CollaborationLifecycleState, PlanDecisionInput } from '../../src/task-center/collaboration-v4.js';
export type { ChainExecutionSummary, CollaborationLifecycleState, CollaborationUsageSummary, PlanDecisionInput };
import type { CollaborationReturnTarget, CollaborationReviewerSpec, CollaborationStrategy, CollaborationStrategyScope, PermissionMode, SafetyRedlineHit, SessionCollaborationPolicy, StageApproval, StageApprovalQuestion, StageTask, UnifiedPermissionMode, WorkItem, WorkspaceMode } from './types.js';
import { isImagePath, stepFilePaths } from './links.js';

export type SessionState = 'running' | 'question' | 'review' | 'waiting' | 'interrupted' | 'elsewhere' | 'accepted';
/** 会话附件的公开信息（核心 AttachmentSchema）；内容按 id 经 GET /api/v1/attachments/<id> 读取 */
export interface SessionAttachment { id: string; name: string; mediaType: string; size: number; kind: 'image' | 'file' }
export type MidTurnInputCapability = 'native-steer' | 'interrupt-redirect' | 'queue-only';
export type FollowUpDeliveryMode = 'auto' | 'queue' | 'steer' | 'interrupt_redirect';
export type SessionQueueItemStatus = 'queued' | 'steering';
export type SessionQueuePausedReason = 'approval' | 'error' | 'interrupted' | 'switch_pending' | 'manual';
export interface SessionQueuedInput {
  id: string;
  sortOrder: number;
  text: string;
  at: string;
  actor?: string;
  attachments?: SessionAttachment[];
  skills?: SessionInputSkill[];
  clientMessageId?: string;
  status: SessionQueueItemStatus;
  dispatchMode: 'queue' | 'steer' | 'interrupt_redirect';
  lastError?: string;
}
export interface SessionInputSkill { name: string; displayName?: string; scope?: string }
export interface SessionInput { seq: number; text: string; at: string; delivered: boolean; attempt?: number; attachments?: SessionAttachment[]; skills?: SessionInputSkill[]; actor?: string; clientMessageId?: string; injectedMidTurn?: boolean; insertedAfterStepId?: string; injectionKind?: 'native-steer' | 'interrupt-redirect' }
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
export type SkillOrigin =
  | 'user_installed'
  | 'project_repo'
  | 'third_party_plugin'
  | 'agent_builtin'
  | 'system_managed'
  | 'armil_bundled'
  | 'unknown';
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
  origin?: SkillOrigin;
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
  engine: string;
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

export type McpTransportKind = 'stdio' | 'http' | 'sse';
export type McpConfigFormat = 'json-mcp-servers' | 'claude-json' | 'codex-toml' | 'opencode-json' | 'goose-yaml' | 'none';
export type McpToggleSupport = 'native' | 'unsupported';
export type McpReloadBehavior = 'next_turn' | 'new_session' | 'restart_required' | 'unknown';
export type McpAccountSharing = 'host_shared' | 'isolated_per_account' | 'env_profile_shared' | 'unknown';
export type McpEngineManagementTier = 'managed' | 'readonly' | 'unsupported';
export type McpScope = 'user' | 'project' | 'plugin';

export interface McpRedactedEntry {
  key: string;
  isEnvRef: boolean;
  preview: string;
  configured: boolean;
}

export interface DiscoveredMcpServer {
  id: string;
  engine: string;
  name: string;
  scope: McpScope;
  transport: McpTransportKind;
  enabled: boolean;
  command?: string;
  args?: string[];
  hasArgSecrets?: boolean;
  hasArgCredentialRefs?: boolean;
  cwd?: string;
  url?: string;
  hasUrlSecrets?: boolean;
  hasUrlCredentialRefs?: boolean;
  urlEnvRefs?: string[];
  bearerTokenEnvVar?: string;
  env: McpRedactedEntry[];
  headers: McpRedactedEntry[];
  envHeaders?: Array<{ header: string; envVar: string }>;
  hasNativeAuth?: boolean;
  configPath: string;
  resolvedConfigPath: string;
  configFormat: McpConfigFormat;
  configFingerprint: string;
  targetFingerprint?: string;
  projectId?: string;
  pluginId?: string;
  writable: boolean;
  toggleCapability: McpToggleSupport;
  readOnlyReason?: string;
  loadError?: string;
}

export interface McpDiagnostic {
  engine: string;
  path: string;
  message: string;
}

export interface McpEngineSummary {
  engine: string;
  displayName: string;
  shortName: string;
  iconKey: string;
  enabled: boolean;
  installed: boolean;
  tier: McpEngineManagementTier;
  discover: boolean;
  nativeWrite: boolean;
  nativeToggle: McpToggleSupport;
  supportedTransports: McpTransportKind[];
  supportsCwd?: boolean;
  reloadBehavior: McpReloadBehavior;
  accountSharing: McpAccountSharing;
  accountSharingNote: string;
  unsupportedReason?: string;
  userConfigPath?: string;
  userConfigExists: boolean;
  userConfigFingerprint: string;
  userConfigWritable: boolean;
  userConfigReadOnlyReason?: string;
  counts: { total: number; enabled: number; disabled: number; errors: number };
}

export interface CockpitMcpSnapshot {
  projects: Array<{ id: string; name: string }>;
  selectedProjectId?: string;
  engines: McpEngineSummary[];
  servers: DiscoveredMcpServer[];
  diagnostics: McpDiagnostic[];
  version: string;
  scannedAt: string;
}

export interface McpSecretFieldMutation {
  key: string;
  action: 'keep' | 'replace' | 'remove';
  value?: string;
}

export interface CockpitMcpUpsertInput {
  engine: string;
  name: string;
  mode: 'create' | 'update';
  expectedFingerprint: string;
  transport: McpTransportKind;
  enabled?: boolean;
  command?: string;
  args?: string[];
  argsAction?: 'keep' | 'replace';
  cwd?: string;
  url?: string;
  urlAction?: 'keep' | 'replace';
  bearerTokenEnvVar?: string;
  env?: McpSecretFieldMutation[];
  headers?: McpSecretFieldMutation[];
  confirmCredentialRetarget?: boolean;
  projectId?: string;
}

export interface CockpitMcpMutationResponse {
  result: {
    engine: string;
    name: string;
    configPath: string;
    fingerprint: string;
    notice: string;
    server?: DiscoveredMcpServer;
  };
  snapshot: CockpitMcpSnapshot;
}
export type SessionGoalStatus =
  | 'active'
  | 'paused'
  | 'blocked'
  | 'usageLimited'
  | 'budgetLimited'
  | 'complete'
  | 'cancelling';

export interface SessionGoalCapabilities {
  supported: boolean;
  canPauseResume: boolean;
  canEdit: boolean;
  supportsTokenBudget: boolean;
  stateSync: 'native' | 'partial' | 'inferred';
  unsupportedReason?: string;
}

export interface SessionGoalState {
  objective: string;
  status: SessionGoalStatus;
  statusDetail?: string;
  tokenBudget?: number | null;
  tokensUsed?: number;
  timeUsedSeconds?: number;
  iterations?: number;
  startedAt: string;
  updatedAt: string;
  source: 'user' | 'engine';
  pendingAction?: 'clear';
  longRunRemindedAt?: string;
  needsCancelMarker?: boolean;
  error?: string;
  capabilities: SessionGoalCapabilities;
}

export interface GoalActionResult {
  ok: boolean;
  pending?: boolean;
  requiresConfirmation?: boolean;
  message?: string;
  seq?: number;
  goal?: SessionGoalState;
}

export type SessionFaultKind = 'network' | 'auth' | 'quota' | 'client_not_allowed' | 'forbidden' | 'model_unavailable' | 'user_cancelled' | 'process_fatal';
export interface SessionRoundRetrySource {
  attempt: number;
  seq: number;
  kind: 'inbox' | 'wakeup' | 'initial';
  inputId?: string;
}
export interface SessionRoundError {
  kind: SessionFaultKind;
  summary: string;
  detail?: string;
  retryable: boolean;
  hadSideEffects?: boolean;
  retrySource?: SessionRoundRetrySource;
  accountId?: string;
  accountLabel?: string;
}
export interface SessionFault {
  kind: SessionFaultKind;
  summary: string;
  detail?: string;
  at: string;
  recoverable: boolean;
  recoveryMode: 'live' | 'resume' | 'restart' | 'none';
  accountId?: string;
  accountLabel?: string;
  accountKind?: string;
}
export type NativeSubagentStatus = 'running' | 'completed' | 'failed' | 'cancelled';
export interface NativeSubagentStep {
  kind: SessionStep['kind'];
  name: string;
  detail?: string;
  status?: 'running' | 'ok' | 'failed';
  at?: string;
}
export interface NativeSubagentRecord {
  id: string;
  engine: 'agy' | 'claude-code' | 'codex';
  role: string;
  typeName?: string;
  title: string;
  model?: string;
  roundNumber: number;
  status: NativeSubagentStatus;
  startedAt?: string;
  completedAt?: string;
  lastActivityAt?: string;
  liveActivity?: string;
  recentSteps?: NativeSubagentStep[];
  resultSummary?: string;
  toolCallCount?: number;
}
export interface SessionStep {
  kind: 'text' | 'reasoning' | 'read' | 'search' | 'edit' | 'command' | 'compact' | 'goal_check' | 'other'; id: string; name: string;
  text?: string; input?: Record<string, unknown>; output?: string; outputTruncated?: boolean; status?: 'running' | 'ok' | 'failed';
}
export interface SessionRound { number: number; inputs: SessionInput[]; steps: SessionStep[]; state: SessionState; conclusion?: string; durationMs?: number; inputTokens?: number; outputTokens?: number; outputDurationMs?: number; lastRequestOutputTokens?: number; lastRequestDurationMs?: number; thinkingTokens?: number; source?: 'terminal'; goalContinuation?: boolean; goalContinuationIndex?: number; diff?: { attempt: number; index: number; files: number; additions: number; deletions: number; fileList?: LocalDiffFile[]; error?: string }; intervention?: { id: number; category: InterventionCategory; subtype: string; reason?: string }; error?: SessionRoundError;
  reportedModel?: string; reportedEffort?: string; cancelledByUser?: boolean;
  /** 这一轮实际说话的 Agent（本会话交接后同一会话里会有多个） */
  agent?: { id: string; engine: string };
  /** 本会话交接后目标 Agent 的第一轮：在它上方画交接分隔 */
  handoff?: SessionRoundHandoff }
/** 交接分隔：谁交给谁、你的交接要求，以及是否接回了目标 Agent 以前的会话 */
export interface SessionRoundHandoff { fromAgentId?: string; toAgentId: string; fromAttempt: number; model?: string; effort?: string; note?: string; at: string; resumedNative?: boolean; fresh?: boolean }
export type SessionModelOptionSource = 'default' | 'config' | 'cli' | 'builtin';
export interface SessionServiceTierOption {
  id: string;
  name: string;
  description?: string;
}
export interface SessionModelOption {
  value: string;
  label: string;
  source: SessionModelOptionSource;
  supportedEfforts?: string[];
  defaultEffort?: string;
  serviceTiers?: SessionServiceTierOption[];
  defaultServiceTier?: string;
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
export type CockpitEngineId = string;
export type CockpitAccountKind = 'host_default' | 'oauth' | 'relay' | 'api_key' | 'env_profile';
export type CockpitAccountStatus = 'unauthenticated' | 'ready' | 'cooling' | 'auth_expired';
export type CockpitRotationStrategy = 'priority' | 'quota';
export type CockpitProjectAccountPolicyMode = 'inherit' | 'pin' | 'allowlist';
export type EngineProtocolKind = 'claude-stream' | 'codex-rpc' | 'acp' | 'pi-rpc';
export type EngineCategory = 'native' | 'cn' | 'global' | 'oss' | 'custom';
export type EngineSafetyTier = 'L1-sandbox' | 'L2-host-gate' | 'L3-snapshot';
export type EngineAccountPoolCapability = 'full-isolated' | 'env-profiles' | 'host-only';
export type CollaborationParentChannel = 'mcp' | 'cli' | 'host-tool' | 'both' | 'none';

export interface EngineCapabilities {
  streaming: boolean;
  interrupt: boolean;
  midTurnInput?: MidTurnInputCapability;
  nativeResume: 'native' | 'none';
  images: 'native' | 'path-fallback';
  modelSwitch: 'live' | 'next-turn' | 'startup-only' | 'none';
  allowCustomModel: boolean;
  effort: boolean;
  serviceTier: boolean;
  permissionModes: readonly string[];
  hostApproval: 'native' | 'acp-host' | 'pi-host' | 'none';
  accountPool: EngineAccountPoolCapability;
  goalMode: 'native' | 'marker-loop' | 'none';
  terminalHandoff: 'native-resume' | 'open-cwd' | 'none';
  collaboration: {
    asParent: CollaborationParentChannel;
    asChild: boolean;
    safetyTier: EngineSafetyTier;
  };
}

export interface EngineModelPrefs {
  defaultModel?: string;
  hiddenModels?: string[];
  customModels?: string[];
  modelOrder?: string[];
}

export type InstallManagerKind = 'npm' | 'brew' | 'uv' | 'sh' | 'cli';

export interface InstallPrereqStatus {
  manager: InstallManagerKind;
  binary: string;
  available: boolean;
  binaryPath?: string;
  detail: string;
}

export type CockpitCliInstallOrigin =
  | 'npm'
  | 'pnpm'
  | 'bun'
  | 'homebrew-formula'
  | 'homebrew-cask'
  | 'uv'
  | 'standalone'
  | 'app-bundle'
  | 'script'
  | 'custom'
  | 'unknown';

export type CockpitCliUpdateStatus =
  | 'up-to-date'
  | 'update-available'
  | 'unsupported'
  | 'error';

export interface CockpitCliUpdateInfo {
  engine: CockpitEngineId;
  status: CockpitCliUpdateStatus;
  installedVersion?: string;
  latestVersion?: string;
  installOrigin: CockpitCliInstallOrigin;
  originPackage?: string;
  canUpgradeInApp: boolean;
  upgradeCommand?: string;
  reason?: string;
  checkedAt: string;
}

export interface CockpitInstallSessionView {
  installId: string;
  engine: CockpitEngineId;
  displayName: string;
  action?: 'install' | 'upgrade';
  command: string;
  manager: InstallManagerKind;
  status: 'running' | 'verifying' | 'succeeded' | 'failed' | 'cancelled';
  stage: string;
  outputTail: string;
  exitCode?: number;
  error?: string;
  previousVersion?: string;
  targetVersion?: string;
  installedVersion?: string;
  selectedPath?: string;
  retiredSessions?: number;
  authHint?: { command?: string; note: string };
  startedAt: string;
  finishedAt?: string;
}

export interface CockpitCatalogEntry {
  engine: string;
  source?: string;
  displayName: string;
  shortName: string;
  vendor?: string;
  iconKey: string;
  category: EngineCategory;
  protocol: EngineProtocolKind;
  safetyTier: EngineSafetyTier;
  capabilities: EngineCapabilities;
  docsUrl?: string;
  installHint: { command: string; docsUrl: string; note: string; manualOnly?: boolean; upgradeCommand?: string };
  installPrereq?: InstallPrereqStatus;
  authHint?: { command?: string; note: string };
  registered?: boolean;
  installed: boolean;
  enabled: boolean;
  selectedPath?: string;
  suggestedCommand?: string[];
  hostAuthDetected?: string;
  version?: string;
  activeInstall?: CockpitInstallSessionView;
}

export interface AcpRegistryEntryView {
  id: string;
  name: string;
  description: string;
  vendor?: string;
  version?: string;
  homepage?: string;
  installCommand?: string;
  suggestedCommand?: string[];
  protocol: 'acp';
  source: 'acp-registry';
}

export interface AcpRegistryStateView {
  syncedAt?: string;
  source: 'remote' | 'cache' | 'fallback';
  registryUrl: string;
  items: AcpRegistryEntryView[];
  lastError?: string;
  error?: string;
}

export interface CockpitCatalogResponse {
  items: CockpitCatalogEntry[];
  scannedAt?: string;
  registry?: AcpRegistryStateView;
  asOfSeq?: number;
}

export interface CustomEngineCreateInput {
  displayName: string;
  shortName?: string;
  protocol: 'acp' | 'pi-rpc';
  command: string[];
  env?: Record<string, string>;
  iconKey?: string;
  description?: string;
  defaultModel?: string;
  enabled?: boolean;
}

export interface CustomEngineProbeResult {
  ok: boolean;
  binaryPath?: string;
  protocol?: 'acp' | 'pi-rpc';
  command?: string[];
  version?: string;
  protocolVersion?: string | number;
  models?: Array<{ id?: string; value?: string; name?: string; label?: string; supportedEfforts?: string[] }>;
  handshake?: {
    ok: boolean;
    protocol: 'acp' | 'pi-rpc' | 'claude-stream' | 'codex-rpc';
    protocolVersion?: string;
    agentName?: string;
    agentVersion?: string;
    binaryPath?: string;
    models?: Array<{ value: string; label?: string }>;
    supportsHostApproval?: boolean;
    supportsMcp?: boolean;
    supportsImages?: boolean;
    latencyMs: number;
    message: string;
  };
  capabilities?: Partial<EngineCapabilities>;
  message: string;
  latencyMs?: number;
}

export interface HandoffPreflightDegradation {
  code: string;
  message: string;
  severity: 'info' | 'warn';
}

export interface HandoffPreflightResponse {
  sourceEngine: string;
  targetEngine: string;
  mode: 'inplace' | 'fork';
  nativeResumeAvailable: boolean;
  forceFreshBriefing: boolean;
  degradations: HandoffPreflightDegradation[];
  noticeText?: string;
}

export interface CollaborationPresetSlot {
  role: string;
  agentId?: string;
  engine: string;
  model?: string;
  effort?: string;
  mode?: 'readonly' | 'write';
}

export interface CollaborationPresetRecord {
  id: string;
  name: string;
  label?: string;
  description?: string;
  primaryEngine?: string;
  strategy: 'auto' | 'verify' | 'dual_review';
  defaultScope?: 'turn' | 'session';
  slots: CollaborationPresetSlot[];
  isBuiltin: boolean;
  sortOrder: number;
  createdAt: string;
  updatedAt: string;
}

export interface CollaborationPresetInput {
  id?: string;
  name: string;
  description?: string;
  primaryEngine?: string;
  strategy?: 'auto' | 'verify' | 'dual_review';
  defaultScope?: 'turn' | 'session';
  slots: CollaborationPresetSlot[];
  sortOrder?: number;
}

export interface CockpitEnginePoolSummary {
  total: number;
  enabled: number;
  ready: number;
  cooling: number;
  authExpired: number;
  unauthenticated: number;
  rotationEnabled: boolean;
  rotationStrategy: CockpitRotationStrategy;
  rotationPreemptPercent?: number;
}

export interface CockpitAccountPreview {
  id: string;
  label: string;
  kind: CockpitAccountKind;
  enabled: boolean;
  active: boolean;
  accountLabel?: string;
  routeKind: CockpitEngineRouteKind;
  routeLabel?: string;
  status: CockpitAccountStatus;
  cooldownUntil?: string;
  quota?: {
    windows: CockpitQuotaWindow[];
    ordinaryUsageAllowed?: boolean;
    spendControlReached?: boolean;
    creditsSummary?: string;
  };
}

export interface CockpitAccountUsageBucket {
  tokens: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  costUsd: number | null;
  unpricedTokens?: number;
  unmeterableCalls?: number;
}

export interface CockpitAccountUsageSummary {
  window5h: CockpitAccountUsageBucket;
  window7d: CockpitAccountUsageBucket;
  total: CockpitAccountUsageBucket;
  cacheHitRate?: number;
  activeSessions: number;
}

export interface CockpitAccountView {
  id: string;
  engine: CockpitEngineId;
  kind: CockpitAccountKind;
  label: string;
  accountKey?: string;
  accountLabel?: string;
  sortOrder: number;
  enabled: boolean;
  active: boolean;
  routeKind: CockpitEngineRouteKind;
  routeLabel?: string;
  baseUrl?: string;
  authMode?: 'bearer' | 'x-api-key' | 'x-goog-api-key';
  config?: {
    models?: string[];
    defaultModel?: string;
    modelProvider?: string;
    headers?: Record<string, string>;
    extraEnv?: Record<string, string>;
  };
  secretConfigured: boolean;
  status: CockpitAccountStatus;
  cooldownUntil?: string;
  cooldownReason?: string;
  lastError?: string;
  lastUsedAt?: string;
  quotaState?: CockpitEngineQuotaState;
  quota?: CockpitAccountPreview['quota'];
  quotaError?: string;
  modelCount?: number;
  probedAt?: string;
  refreshing?: boolean;
  usageSummary?: CockpitAccountUsageSummary;
  createdAt: string;
  updatedAt: string;
}

export interface CockpitEngineFullView {
  engine: CockpitEngineId;
  kind: 'builtin' | 'native' | 'preset-acp' | 'preset-pi' | 'custom-acp' | 'custom-pi';
  displayName: string;
  shortName?: string;
  iconKey?: string;
  protocol?: EngineProtocolKind;
  category?: EngineCategory;
  sortOrder?: number;
  safetyTier?: EngineSafetyTier;
  capabilities?: EngineCapabilities;
  modelPrefs?: EngineModelPrefs;
  authHint?: { command?: string; note: string };
  authCommand?: string;
  description?: string;
  isCustom?: boolean;
  enabled: boolean;
  installed: boolean;
  selectedPath?: string;
  version?: string;
  versionProbe?: 'ok' | 'timeout' | 'failed' | 'unparseable' | 'skipped';
  customCommand?: string[];
  customEnv?: Record<string, string>;
  activeAccountId?: string;
  rotationEnabled: boolean;
  rotationStrategy: CockpitRotationStrategy;
  rotationPreemptPercent?: number;
  tosAcknowledgedAt?: string;
  lastScannedAt?: string;
  candidates: Array<{ path: string; realPath: string; source: string; version?: string; versionProbe?: 'ok' | 'timeout' | 'failed' | 'unparseable' | 'skipped'; wrapper?: string }>;
  installHint: { command: string; docsUrl: string; note: string; manualOnly?: boolean; upgradeCommand?: string };
  poolSummary: CockpitEnginePoolSummary;
  failoverOrder?: string[];
  accounts: CockpitAccountView[];
  status?: CockpitEngineStatus;
  updateInfo?: CockpitCliUpdateInfo;
  activeInstall?: CockpitInstallSessionView;
}

export interface CockpitLoginSessionView {
  loginId: string;
  engine: CockpitEngineId;
  accountId: string;
  isNewAccount: boolean;
  status: 'pending' | 'waiting_browser' | 'succeeded' | 'failed' | 'cancelled';
  authUrl?: string;
  outputTail: string;
  ptySupported: boolean;
  error?: string;
  account?: CockpitAccountView;
  startedAt: string;
  finishedAt?: string;
}

export interface CockpitProjectAccountPolicy {
  projectId: string;
  engine: CockpitEngineId;
  mode: CockpitProjectAccountPolicyMode;
  allowedAccountIds: string[];
  blockRelays: boolean;
  updatedAt: string;
}

export interface CockpitEngineStatus {
  engine: CockpitEngineId;
  displayName?: string;
  shortName?: string;
  iconKey?: string;
  protocol?: EngineProtocolKind;
  category?: EngineCategory;
  sortOrder?: number;
  safetyTier?: EngineSafetyTier;
  capabilities?: EngineCapabilities;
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
  quotaError?: string;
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
  enabled?: boolean;
  installed?: boolean;
  activeAccountId?: string;
  activeAccountName?: string;
  poolSummary?: CockpitEnginePoolSummary;
  accountsPreview?: CockpitAccountPreview[];
  usageSummary?: CockpitAccountUsageSummary;
}
export interface SessionModelState {
  requested?: string;
  value?: string;
  source?: 'claude' | 'codex' | 'acp' | 'pi-rpc';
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
export interface SessionServiceTierState {
  requested: string;
  value?: string;
  supported?: SessionServiceTierOption[];
  defaultServiceTier?: string;
  state?: 'on' | 'off' | 'cooldown';
  disabledReason?: string;
  switchable?: boolean;
  pending?: boolean;
  appliesNextTurn?: boolean;
  error?: string;
}
export interface CockpitAgent {
  id: string;
  name: string;
  engine: string;
  displayName?: string;
  shortName?: string;
  iconKey?: string;
  protocol?: EngineProtocolKind;
  category?: EngineCategory;
  safetyTier?: EngineSafetyTier;
  capabilities?: EngineCapabilities;
  permissionMode?: PermissionMode;
  /** 这个 Agent 能用的驾驶舱项目；旧核心不给，视为全部项目 */
  projectIds?: string[];
  defaultModel?: string;
  models?: SessionModelOption[];
  allowCustomModel?: boolean;
}
export interface SessionContextUsage {
  usedTokens: number;
  contextWindowTokens?: number;
  source?: 'claude' | 'codex' | 'acp' | 'pi-rpc';
  updatedAt?: string;
  /** 最近一次请求的提示 token（核心已归一为含缓存读写） */
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  /** cacheReadTokens ÷ inputTokens，0～1 */
  cacheHitRate?: number;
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
export type WorktreeChangeKind = 'clean' | 'merged' | 'dirty' | 'unmerged';
export interface WorktreeChangeStatus {
  kind: WorktreeChangeKind;
  dirtyFiles: number;
  unmergedCommits: number;
  applied?: boolean;
}
export interface SessionWorkspace {
  mode: WorkspaceMode;
  isGitRepo: boolean;
  state?: 'mounted' | 'unloaded';
  branch?: string;
  userBranch?: string;
  baseRef?: string;
  pinned?: boolean;
  unloadedAt?: string;
  unloadReason?: 'archive' | 'accept' | 'lru' | 'manual';
  hasArchivedSnapshot?: boolean;
  archiveDirty?: boolean;
  archiveUnmergedCommits?: number;
  appliedAt?: string;
  appliedToHead?: string;
  changeStatus?: WorktreeChangeStatus;
  hookError?: string;
}
export interface CockpitProject {
  id: string;
  name: string;
  /** 本机项目目录（绝对路径）；旧核心不给 */
  workspaceDir?: string;
  /** 目录当前是否还在磁盘上；false 时侧栏标出「目录不存在」并停用新建 */
  pathExists?: boolean;
  isGitRepo?: boolean;
  /** Git 仓库顶层目录；Monorepo 子目录项目与 workspaceDir 不同 */
  gitRoot?: string;
  /** 项目相对 Git 仓库根的子目录（POSIX） */
  relativeSubdir?: string;
  currentBranch?: string;
  headSha?: string;
  branches?: string[];
  /** 从本地 .git 只读探测并脱敏的远端标识（如 github.com/owner/repo），只作展示 */
  remoteLabel?: string;
  /** 来源：驾驶舱热添加（cockpit）或静态配置（config） */
  origin?: 'cockpit' | 'config';
  /** 名称是用户自定义的别名 */
  customName?: boolean;
  worktree?: { setupCommand?: string; cleanupCommand?: string };
  activeLocalCount?: number;
  worktreeCount?: number;
  legacyCleanupCount?: number;
  projectInfoAsOf?: string;
  projectInfoPending?: boolean;
  accountPolicies?: Partial<Record<CockpitEngineId, CockpitProjectAccountPolicy>>;
}
/** `POST /api/v1/cockpit/projects` 的逐项结果 */
export interface CockpitProjectAddResult {
  path: string;
  status: 'added' | 'restored' | 'existing' | 'rejected';
  project?: CockpitProject;
  error?: string;
}
export interface CockpitProjectsAddResponse { results: CockpitProjectAddResult[]; projects: CockpitProject[] }
/** `POST /api/v1/cockpit/projects/inspect`：路径预检与只读 Git 概要（路径输入弹层用） */
export interface CockpitProjectInspectResult {
  resolvedPath?: string;
  exists: boolean;
  isDirectory: boolean;
  suggestedName?: string;
  alreadyAdded: boolean;
  existingProjectId: string | null;
  hiddenProjectId: string | null;
  rejectedReason: string | null;
  git?: { isGitRepo: boolean; gitRoot?: string; relativeSubdir?: string; currentBranch?: string; remoteLabel?: string };
}
export interface CockpitProjectPatch {
  name?: string | null;
  workspaceDir?: string;
  worktree?: { setupCommand?: string | null; cleanupCommand?: string | null };
  accountPolicies?: Partial<Record<CockpitEngineId, {
    mode: CockpitProjectAccountPolicyMode;
    allowedAccountIds?: string[];
    blockRelays?: boolean;
  }>>;
}
export interface CockpitProjectRemoveResponse {
  removed: boolean;
  projectId: string;
  blocked?: boolean;
  reason?: 'active_sessions' | 'external_worktree';
  requiresConfirmation?: boolean;
  activeSessions?: Array<{ workItemId: string; title: string; status: string }>;
  dirtyWorktrees?: Array<{ workItemId: string; title: string; worktree: string; changeKind: 'dirty' | 'unmerged' | 'clean' | 'merged'; dirtyFiles: number; unmergedCommits: number; externalProcess: boolean }>;
  unloadedWorktrees?: number;
  projects?: CockpitProject[];
}
export type LocalParkReason = 'idle' | 'account_changed' | 'manual' | 'lru' | 'version_changed' | 'config_changed';

export type DelegationMode = 'readonly' | 'write';
export type DelegationStatus =
  | 'queued'
  | 'running'
  | 'waiting_approval'
  | 'rate_limited'
  | 'stop_unconfirmed'
  | 'needs_clarification'
  | 'completed'
  | 'failed'
  | 'cancelled';
export type DelegationBlockedReason = 'limit_reached' | 'consecutive_failures' | 'rate_limited' | 'stop_unconfirmed' | 'loop_detected';
export type DelegationStartApprovalStatus = 'pending' | 'approved' | 'denied';

export interface DelegationExecution {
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
}

export interface DelegationRecord {
  task?: CollaborationTask;
  id: string;
  parentWorkItemId: string;
  parentStageId: string;
  parentAttempt: number;
  parentRoundNumber: number;
  chainId: string;
  chainSeq: number;
  depth: 1;
  childWorkItemId: string;
  childStageId: string;
  targetAgentId: string;
  targetEngine: string;
  targetModel?: string;
  targetEffort?: string;
  execution?: DelegationExecution;
  faultKind?: SessionFaultKind;
  effectivePermissionMode: UnifiedPermissionMode;
  mode: DelegationMode;
  title: string;
  instruction: string;
  triggerReason?: string;
  startApprovalStatus?: DelegationStartApprovalStatus;
  startApprovalReason?: string;
  focusFiles?: string[];
  includeParentContext?: boolean;
  continuedFromRun: number;
  status: DelegationStatus;
  deliveredToParent: boolean;
  deliveredAt?: string;
  beforeTree?: string;
  afterTree?: string;
  changedFilesCount: number;
  readonlyBreachFiles?: string[];
  readonlyVerification?: 'clean' | 'breach' | 'shared_dirty' | 'unverifiable';
  conclusion?: string;
  error?: string;
  consecutiveFailures: number;
  clientRequestId: string;
  createdAt: string;
  startedAt?: string;
  finishedAt?: string;
  longRunRemindedAt?: string;
  livePreview?: string;
}

export interface DelegationPendingApproval {
  delegationId: string;
  childStageId: string;
  childWorkItemId: string;
  childAttempt?: number;
  targetAgentId: string;
  targetEngine: string;
  title: string;
  approvalId: string;
  tool: string;
  detail?: string;
  kind?: 'approval' | 'question' | 'write_delegation' | 'delegation_start';
  questions?: StageApprovalQuestion[];
  safetyHits?: SafetyRedlineHit[];
  createdAt: string;
}

export type CollaborationDecisionStage =
  | 'assess'
  | 'plan'
  | 'delegate'
  | 'execute'
  | 'verify'
  | 'deliver'
  | 'skip';

export type CollaborationComplexity = 'simple' | 'moderate' | 'complex';

export interface CollaborationAgentChoice {
  agentId: string;
  agentName?: string;
  engine?: string;
  model?: string;
  role?: string;
  reason: string;
  selected?: boolean;
}

export interface CollaborationDecisionNode {
  id: string;
  chainId: string;
  parentWorkItemId: string;
  roundNumber: number;
  seq: number;
  stage: CollaborationDecisionStage;
  decision: string;
  complexity?: CollaborationComplexity;
  rationale: string;
  agentChoices?: CollaborationAgentChoice[];
  evidence?: string[];
  delegationId?: string;
  source: 'model' | 'auto';
  createdAt: string;
}

export interface SessionCollaborationState {
  deliveryGap?: string;
  /** 缺口来自未处理完的发现时，核心点名的协作任务 ID（旧核心不返回） */
  deliveryGapDelegationIds?: string[];
  policy: SessionCollaborationPolicy;
  activeChainId?: string;
  activeChainUsed: number;
  activeChainLimit: number;
  activeChainSummary?: ChainExecutionSummary;
  waitingForDelegations: boolean;
  autoResumePaused: boolean;
  blockedReason?: DelegationBlockedReason;
  blockedDetail?: string;
  blockedDelegationIds?: string[];
  pendingApprovals?: DelegationPendingApproval[];
  delegations: DelegationRecord[];
  decisions?: CollaborationDecisionNode[];
  lifecycle?: CollaborationLifecycleState;
  envReady?: boolean;
  pendingRestartNotice?: string;
}

export interface StageCollaborationPatch extends Omit<CollaborationSettings, 'allowedAgentIds'> {
  enabled?: boolean;
  strategy?: CollaborationStrategy;
  strategyScope?: CollaborationStrategyScope;
  returnAfterTurn?: CollaborationReturnTarget | null;
  reviewers?: CollaborationReviewerSpec[] | null;
  allowedAgentIds?: string[] | null;
  maxDelegationsPerChain?: number;
  maxParallelReadonly?: number;
  longRunRemindMinutes?: number;
}

export interface StageDelegationDispatchInput {
  preset?: 'verify' | 'dual_review';
  targetAgentId?: string;
  targetModel?: string;
  targetEffort?: string;
  mode?: DelegationMode;
  title?: string;
  task?: string;
  roundNumber?: number;
  includeContext?: boolean;
}

export interface DelegationDetailResponse {
  attempts?: AttemptRecord[];
  controls?: { actor: string; at: string; command: TaskCommand }[];
  chainSummary?: ChainExecutionSummary;
  delegation: DelegationRecord;
  workItem: WorkItem;
  stage: StageTask;
  session: Session;
}

export interface ProcessPolicySettings {
  idleTimeoutMs: number;
  maxIdleHotProcesses: number;
  autoRetireOutdatedCodex: boolean;
  goalLongRunRemindMinutes?: number;
  delegationLongRunRemindMinutes?: number;
}

export interface ProcessPolicyUpdateResponse extends ProcessPolicySettings {
  evicted: string[];
  retiredOutdated: number;
}

export interface ProcessInventoryItem {
  workItemId: string;
  stageId: string;
  attempt: number;
  title: string;
  projectId: string;
  projectName: string;
  agentId?: string;
  engine: string;
  kind: 'managed' | 'elsewhere';
  state: 'running' | 'idle' | 'retiring' | 'elsewhere';
  relayPid?: number;
  cliPid?: number;
  cliVersion?: string;
  latestVersion?: string;
  outdated?: boolean;
  startedAt?: string;
  lastActivityAt?: string;
  idleMs?: number;
  canPark: boolean;
  parkBlockReason?: string;
  retireAfterTurn?: boolean;
  retireReason?: LocalParkReason;
}

export interface ProcessInventorySummary {
  totalLive: number;
  running: number;
  idle: number;
  outdated: number;
  elsewhere: number;
  hibernated: number;
  byEngine: Record<string, number>;
}

export interface ProcessInventoryResponse {
  settings: ProcessPolicySettings;
  summary: ProcessInventorySummary;
  items: ProcessInventoryItem[];
}

export interface SessionParkResult {
  parked: boolean;
  pending: boolean;
  alreadyParked?: boolean;
  reason?: string;
}

export interface ParkIdleProcessesResult {
  parked: Array<{ workItemId: string; stageId: string; title: string; engine: string }>;
  skipped: Array<{ workItemId: string; stageId: string; title: string; engine: string; reason: string }>;
}

export interface SessionNativeAgentInfo {
  attempt: number;
  engine?: string;
  lastRound?: number;
  model?: string;
  effort?: string;
}

export interface Session {
  stageId: string; attempt: number; state: SessionState; rounds: SessionRound[]; systemEvents?: SessionSystemEvent[]; pendingInputs: SessionInput[];
  queuedInputs?: SessionQueuedInput[];
  queuePausedReason?: SessionQueuePausedReason;
  midTurnInputCapability?: MidTurnInputCapability;
  sessionId?: string; worktree?: string; branch?: string; workspace?: SessionWorkspace; waitingSince?: string; lastActivityAt?: string; permissionMode: PermissionMode; canAccept: boolean; approvals: StageApproval[];
  /** 仅在会话 cwd 为 worktree 严格子目录时返回；根目录和旧核心均省略。 */
  cwdRelativeToWorktree?: string;
  model?: SessionModelState;
  effort?: SessionEffortState;
  serviceTier?: SessionServiceTierState;
  contextUsage?: SessionContextUsage;
  goal?: SessionGoalState;
  collaboration?: SessionCollaborationState;
  handoff?: { at: string; mode: 'now' | 'wait' | 'interrupt'; command: string; source?: 'escape' | 'external' };
  history?: SessionHistoryMeta;
  handoffReady?: { available: boolean; round?: number; reason?: string };
  changes?: { files: number; additions: number; deletions: number };
  resume?: { available: boolean; reason?: string };
  restart?: { available: boolean; reason?: string; kind?: 'start' | 'switch' };
  hibernated?: { at: string; reason: LocalParkReason; message?: string };
  retireAfterTurn?: boolean;
  retireReason?: LocalParkReason;
  account?: { id: string; label: string; accountLabel?: string; routeLabel?: string; pinned?: boolean };
  rotationNotice?: { fromAccount?: string; toAccount?: string; targetAccountId?: string; reason: string; hadSideEffects: boolean };
  /** 已登记、等这一轮结束后执行的本会话交接；blocked 为这一轮已结束、但 worktree 状态不允许交接（如 rebase 做到一半）的原因，处理好后核心自动交接 */
  pendingSwitch?: { requestId: string; agentId: string; fromAgentId?: string; model?: string; effort?: string; note?: string; requestedAt: string; blocked?: string; fresh?: boolean };
  /** 本会话尝试链上各参与过且保留原生会话的 Agent 最近一次记录（含上次使用的模型与推理强度） */
  nativeAgents?: Record<string, SessionNativeAgentInfo>;
  /** true 表示当前为侧栏轻量摘要，点开会话时按需拉取完整详情 */
  summaryOnly?: boolean;
  fault?: SessionFault;
  nativeSubagents?: NativeSubagentRecord[];
}
export interface SessionAsOf { epoch: string; seq: number }
export interface SessionProgress { stageId: string; attempt: number; status: string; frameAsOf?: SessionAsOf; unseenRevision?: number }
export interface CockpitItem { workItem: WorkItem; stage: StageTask; session: Session; actorLabels?: Record<string, string>; asOf?: SessionAsOf }
export interface SessionArchiveResult {
  workItem: WorkItem;
  changed: boolean;
  worktreeUnloaded?: boolean;
  snapshotSaved?: boolean;
  worktreeSkippedReason?: string;
}
export interface SessionWorktreeUnloadResult {
  unloaded: boolean;
  alreadyUnloaded?: boolean;
  snapshotSaved: boolean;
  archiveRef?: string;
  branchRemoved: boolean;
  skippedReason?: string;
  hookError?: string;
}
export interface SessionWorktreeRehydrateResult {
  rehydrated: boolean;
  alreadyMounted?: boolean;
  worktree: string;
  branch?: string;
  restoredDirty?: boolean;
  hookError?: string;
}
export interface SessionWorktreePinResult {
  workItem: WorkItem;
  pinned: boolean;
  changed: boolean;
}
export interface SessionWorktreeApplyResult {
  applied: boolean;
  conflict?: boolean;
  files: string[];
  appliedAt?: string;
  appliedToHead?: string;
  usedThreeWay?: boolean;
  reason?: string;
  message?: string;
  error?: string;
}
export interface SessionWorktreeBranchResult {
  created: boolean;
  branch: string;
  commit: string;
  wipCommitCreated: boolean;
}
export interface SessionWorktreeDiscardSnapshotResult {
  discarded: boolean;
  ref?: string;
}
export interface WorktreeSettings {
  autoCleanup: boolean;
  maxRetained: number;
  worktreeDir: string;
  mountedCount: number;
  evicted?: string[];
}
export type WorktreeInventoryKind = 'active' | 'legacy_flat' | 'orphan' | 'legacy_branch';
export interface WorktreeInventoryItem {
  id: string;
  kind: WorktreeInventoryKind;
  projectId?: string;
  projectName?: string;
  workItemId?: string;
  title?: string;
  path?: string;
  branch?: string;
  userBranch?: string;
  changeStatus: WorktreeChangeStatus;
  sizeBytes?: number;
  pinned?: boolean;
  liveProcess?: boolean;
  externalProcess?: boolean;
  safeDefault: boolean;
  reason?: string;
}
export interface WorktreeInventoryResponse {
  settings: WorktreeSettings;
  items: WorktreeInventoryItem[];
}
export interface WorktreeCleanupTarget {
  kind: WorktreeInventoryKind;
  projectId?: string;
  path?: string;
  branch?: string;
  workItemId?: string;
}
export interface WorktreeCleanupResult {
  cleaned: Array<WorktreeCleanupTarget & { freedBytes: number }>;
  skipped: Array<WorktreeCleanupTarget & { reason: string }>;
  freedBytes: number;
}
export interface SessionDeletePreview {
  workItemId: string;
  title: string;
  workspaceMode?: WorkspaceMode;
  running: boolean;
  liveProcess: boolean;
  elsewhere: boolean;
  externalProcess: boolean;
  childHandoffs: number;
  worktree?: {
    path: string;
    branch?: string;
    exists: boolean;
    branchExists: boolean;
    dirty: boolean;
    dirtyFiles: number;
    unmergedCommits: number;
    hasChanges: boolean;
    defaultRemove: boolean;
    reason?: string;
  };
  archivedSnapshot?: {
    ref: string;
    dirty: boolean;
    dirtyFiles: number;
    unmergedCommits: number;
    hasChanges: boolean;
  };
}
export interface SessionDeleteResult {
  deleted: boolean;
  workItemId: string;
  worktreeRemoved: boolean;
  branchRemoved: boolean;
}
export type InterventionCategory = 'called' | 'proactive' | 'acceptance' | 'handoff' | 'escape' | 'auto_delegation';
export interface InterventionCounts { called: number; proactive: number; acceptance: number; handoff: number; escape: number; auto_delegation?: number }
export interface CockpitSnapshot {
  stewardChange?: number;
  available: boolean; reason?: string;
  /** 核心是否支持激活会话 SSE 增量流（/api/v1/cockpit/sessions/:stageId/stream）；旧核心不返回 */
  sessionStream?: boolean;
  sessionProgress?: boolean;
  /** 默认项目（旧核心只给这一个） */
  project?: CockpitProject;
  defaultProjectId?: string;
  /** 全部驾驶舱项目，默认项目置顶；旧核心不给 */
  projects?: CockpitProject[];
  agents: CockpitAgent[]; items: CockpitItem[];
  todayInterventions: InterventionCounts;
  engines?: CockpitEngineStatus[];
  collaborationDefault?: import('./types.js').SessionCollaborationPolicy;
  collaborationProjectDefaults?: Record<string, import('./types.js').SessionCollaborationPolicy>;
  archivedPagination?: { total: number; loaded: number; hasMore: boolean; nextOffset?: number };
  /** 快照生成时刻的核心全局事件序号，供驾驶舱直接初始化 SSE 游标（免调用 /api/v1/snapshot） */
  latestEventSeq?: number;
  /** 服务端同步采集时序版本（仅同 epoch 内比较 seq） */
  asOf?: SessionAsOf;
  /** 轮次输入涉及的远端设备 actor 最小显示名映射（mobile:* / desktop:* -> deviceName） */
  actorLabels?: Record<string, string>;
}
export interface SessionStreamSnapshot {
  revision: number;
  asOf?: SessionAsOf;
  item: CockpitItem;
}
/** 流式追加的一段：从 at（上一帧已有的长度）起接上 value */
export interface StreamAppend { at: number; value: string }
/**
 * 激活会话流里一个步骤的增量（核心 session-stream.ts 生成）：same 表示元数据与上一帧相同；
 * text / output 给完整值、给 *Append 只接上追加的部分、给 keep* 表示没变；三者都没有表示没有这个字段。
 */
export interface SessionStepPatch {
  id: string; same?: true; kind?: SessionStep['kind']; name?: string; input?: Record<string, unknown>; outputTruncated?: boolean; status?: SessionStep['status'];
  text?: string; textAppend?: StreamAppend; keepText?: true;
  output?: string; outputAppend?: StreamAppend; keepOutput?: true;
}
export type SessionRoundPatch = Omit<SessionRound, 'steps'> & { steps: SessionStepPatch[] };
export interface SessionStreamPatch {
  revision: number;
  asOf?: SessionAsOf;
  attempt: number;
  state: SessionState;
  round: SessionRoundPatch;
  totalRounds: number;
  pendingInputs: SessionInput[];
  queuedInputs?: SessionQueuedInput[];
  queuePausedReason?: SessionQueuePausedReason | null;
  midTurnInputCapability?: MidTurnInputCapability;
  approvals: StageApproval[];
  model?: SessionModelState;
  effort?: SessionEffortState;
  serviceTier?: SessionServiceTierState;
  collaboration?: SessionCollaborationState | null;
  fault?: SessionFault | null;
  nativeAgents?: Record<string, SessionNativeAgentInfo> | null;
  nativeSubagents?: NativeSubagentRecord[] | null;
  contextUsage?: SessionContextUsage | null;
  goal?: SessionGoalState | null;
  systemEvents?: SessionSystemEvent[];
  lastActivityAt?: string;
  waitingSince?: string;
}
export interface SessionHistoryPage { stageId: string; attempt: number; rounds: SessionRound[]; totalRounds: number; hasEarlier: boolean; nextBeforeRound?: number }

/** 还原一个字符串字段：完整值、在本地已有内容上接上追加的部分、沿用本地已有的；本地内容对不上时为 null */
function resolveStreamField(base: string | undefined, full: string | undefined, append: StreamAppend | undefined, keep: true | undefined): string | undefined | null {
  if (full !== undefined) return full;
  if (append) return base === undefined || base.length < append.at ? null : base.slice(0, append.at) + append.value;
  if (keep) return base === undefined ? null : base;
  return undefined;
}

/**
 * 按增量还原这一轮：步骤以补丁的顺序为准，沿用 / 接上的内容取自本地同 id 的步骤。
 * 本地缺少补丁要沿用或接上的内容（例如本地视图被旧缓存替换过）时返回 undefined，调用方应重连这条流拿快照。
 */
export function mergeStreamRound(existing: SessionRound | undefined, patch: SessionRoundPatch): SessionRound | undefined {
  const existingSteps = existing?.steps ?? [];
  const byId = new Map<string, SessionStep>();
  for (let i = 0; i < existingSteps.length; i++) byId.set(existingSteps[i].id, existingSteps[i]);
  const steps: SessionStep[] = new Array(patch.steps.length);
  for (let i = 0; i < patch.steps.length; i++) {
    const { same, text, textAppend, keepText, output, outputAppend, keepOutput, ...meta } = patch.steps[i];
    const base = byId.get(meta.id);
    if (same && !base) return undefined;
    const nextText = resolveStreamField(base?.text, text, textAppend, keepText);
    const nextOutput = resolveStreamField(base?.output, output, outputAppend, keepOutput);
    if (nextText === null || nextOutput === null) return undefined;
    // 未变更步骤直接复用原对象引用，避免每帧无谓分配并保持下游签名缓存命中
    if (same && base && nextText === base.text && nextOutput === base.output) {
      steps[i] = base;
      continue;
    }
    const { text: _text, output: _output, ...baseMeta } = base ?? { id: meta.id, kind: 'other' as const, name: '' };
    steps[i] = {
      ...(same ? baseMeta : meta as Omit<SessionStep, 'text' | 'output'>),
      ...(nextText !== undefined ? { text: nextText } : {}),
      ...(nextOutput !== undefined ? { output: nextOutput } : {}),
    };
  }
  const { steps: _steps, ...roundFields } = patch;
  return { ...roundFields, steps };
}

// Only mark a merge after checking its real append offset. A prefix rewrite can produce identical-looking metadata.
const textAppendRounds = new WeakSet<SessionRound>();

function sameFields<T extends object>(a: T, b: T, except: ReadonlySet<string>): boolean {
  for (const k of new Set([...Object.keys(a), ...Object.keys(b)])) {
    if (except.has(k)) continue;
    const left = a[k as keyof T], right = b[k as keyof T];
    if (left !== right && JSON.stringify(left) !== JSON.stringify(right)) return false;
  }
  return true;
}

const localRoundFields = new Set(['steps', 'durationMs', 'inputTokens', 'outputTokens', 'outputDurationMs', 'lastRequestOutputTokens', 'lastRequestDurationMs', 'thinkingTokens']);
const localSessionFields = new Set(['rounds', 'lastActivityAt', 'contextUsage', 'collaboration']);
const delegationFields = new Set(['delegations']);
const previewFields = new Set(['livePreview']);

function sameCollaboration(a: SessionCollaborationState | undefined, b: SessionCollaborationState | undefined): boolean {
  return a === b || !!a && !!b && a.delegations.length === b.delegations.length
    && sameFields(a, b, delegationFields) && a.delegations.every((d, i) => d === b.delegations[i] || sameFields(d, b.delegations[i], previewFields));
}

export function isTextTailUpdate(before: CockpitItem, after: CockpitItem): boolean {
  const prev = before.session.rounds.at(-1);
  const next = after.session.rounds.at(-1);
  return before.stage === after.stage && before.workItem === after.workItem
    && before.session.state === 'running' && after.session.state === 'running'
    // A patch to an older round leaves the tail untouched, possibly with a prior append marker.
    && !!prev && !!next && prev !== next && prev.number === next.number && prev.state === 'running'
    && (textAppendRounds.has(next) || (prev.steps.length === next.steps.length && prev.steps.every((step, i) => step === next.steps[i])))
    && sameCollaboration(before.session.collaboration, after.session.collaboration)
    && sameFields(prev, next, localRoundFields) && sameFields(before.session, after.session, localSessionFields);
}

/**
 * 将激活会话 SSE 推来的增量 patch 不可变合并到现有 CockpitItem（只更新对应活跃轮与可变会话态）。
 * @returns 合并后的条目；本地内容与增量对不上时 undefined（调用方重连流拿快照）
 */
export function applySessionStreamPatch(item: CockpitItem, patch: SessionStreamPatch): CockpitItem | undefined {
  if (item.stage.attempts !== patch.attempt) return item;
  const existingRounds = item.session.rounds;
  const idx = existingRounds.findIndex(round => round.number === patch.round.number);
  const merged = mergeStreamRound(idx >= 0 ? existingRounds[idx] : undefined, patch.round);
  if (!merged) return undefined;
  const prior = existingRounds[idx];
  const last = prior?.steps.at(-1);
  const delta = patch.round.steps.at(-1);
  if (prior?.state === 'running' && idx === existingRounds.length - 1 && merged.state === 'running'
    && prior.steps.length === merged.steps.length && last?.kind === 'text' && last.text !== undefined
    && delta?.id === last.id && delta.same && delta.textAppend?.at === last.text.length && delta.text === undefined
    && merged.steps.at(-1)?.output === last.output
    && merged.steps.every((step, i) => i === merged.steps.length - 1 || step === prior.steps[i])) {
    textAppendRounds.add(merged);
  }
  const rounds = idx >= 0
    ? [...existingRounds.slice(0, idx), merged, ...existingRounds.slice(idx + 1)]
    : [...existingRounds, merged].sort((a, b) => a.number - b.number);
  const history = item.session.history
    ? { ...item.session.history, totalRounds: Math.max(item.session.history.totalRounds, patch.totalRounds) }
    : undefined;
  const nextSession: Session = {
    ...item.session,
    state: patch.state,
    rounds,
    pendingInputs: patch.pendingInputs,
    approvals: patch.approvals,
    ...(history ? { history } : {}),
  };
  if (patch.queuedInputs !== undefined) {
    if (patch.queuedInputs.length) nextSession.queuedInputs = patch.queuedInputs;
    else delete nextSession.queuedInputs;
  }
  if (patch.queuePausedReason !== undefined) {
    if (patch.queuePausedReason === null) delete nextSession.queuePausedReason;
    else nextSession.queuePausedReason = patch.queuePausedReason;
  }
  if (patch.midTurnInputCapability !== undefined) {
    nextSession.midTurnInputCapability = patch.midTurnInputCapability;
  }
  if (patch.model !== undefined) nextSession.model = patch.model;
  if (patch.effort !== undefined) nextSession.effort = patch.effort;
  if (patch.serviceTier !== undefined) nextSession.serviceTier = patch.serviceTier;
  if (patch.collaboration !== undefined) {
    if (patch.collaboration === null) delete nextSession.collaboration;
    else nextSession.collaboration = patch.collaboration;
  }
  if (patch.nativeAgents !== undefined) {
    if (patch.nativeAgents === null) delete nextSession.nativeAgents;
    else nextSession.nativeAgents = patch.nativeAgents;
  }
  if (patch.fault !== undefined) {
    if (patch.fault === null) delete nextSession.fault;
    else nextSession.fault = patch.fault;
  }
  if (patch.nativeSubagents !== undefined) {
    if (patch.nativeSubagents === null || !patch.nativeSubagents.length) delete nextSession.nativeSubagents;
    else nextSession.nativeSubagents = patch.nativeSubagents;
  }
  if (patch.contextUsage !== undefined) {
    if (patch.contextUsage === null) delete nextSession.contextUsage;
    else nextSession.contextUsage = patch.contextUsage;
  }
  if (patch.goal !== undefined) {
    if (patch.goal === null) delete nextSession.goal;
    else nextSession.goal = patch.goal;
  }
  if (patch.systemEvents !== undefined) nextSession.systemEvents = patch.systemEvents;
  if (patch.lastActivityAt !== undefined) nextSession.lastActivityAt = patch.lastActivityAt;
  else if (patch.state !== 'running') delete nextSession.lastActivityAt;
  // 核心只在有值时才带 waitingSince：没带说明已不在等人（例如又开始运行），清掉上一轮留下的时间
  if (patch.waitingSince !== undefined) nextSession.waitingSince = patch.waitingSince;
  else delete nextSession.waitingSince;
  return { ...item, session: nextSession, ...(patch.asOf ? { asOf: patch.asOf } : {}) };
}

export function goalStatusLabel(status: SessionGoalStatus): string {
  switch (status) {
    case 'active': return '进行中的目标';
    case 'paused': return '已暂停目标';
    case 'blocked': return '目标已受阻';
    case 'usageLimited': return '额度受限暂停';
    case 'budgetLimited': return '预算已用尽';
    case 'complete': return '目标已完成';
    case 'cancelling': return '正在解除目标…';
  }
}

export function formatGoalElapsed(
  goal: Pick<SessionGoalState, 'startedAt' | 'updatedAt' | 'timeUsedSeconds' | 'status'>,
  nowMs = Date.now(),
): string {
  let seconds: number;
  if (goal.status === 'active' || goal.status === 'cancelling') {
    const startMs = Date.parse(goal.startedAt);
    const wall = Number.isFinite(startMs) ? Math.max(0, Math.floor((nowMs - startMs) / 1000)) : 0;
    seconds = typeof goal.timeUsedSeconds === 'number' && goal.timeUsedSeconds > wall ? goal.timeUsedSeconds : wall;
  } else if (typeof goal.timeUsedSeconds === 'number' && goal.timeUsedSeconds >= 0) {
    seconds = Math.floor(goal.timeUsedSeconds);
  } else {
    const startMs = Date.parse(goal.startedAt);
    const endMs = Date.parse(goal.updatedAt);
    seconds = Number.isFinite(startMs) && Number.isFinite(endMs) ? Math.max(0, Math.floor((endMs - startMs) / 1000)) : 0;
  }
  if (seconds < 60) return `${seconds}s`;
  const mins = Math.floor(seconds / 60);
  const secs = seconds % 60;
  if (mins < 60) return `${mins}m ${String(secs).padStart(2, '0')}s`;
  const hours = Math.floor(mins / 60);
  const remMins = mins % 60;
  return `${hours}h ${String(remMins).padStart(2, '0')}m`;
}

function formatCompactTokens(tokens: number): string {
  if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(tokens >= 10_000_000 ? 0 : 1)}M`;
  if (tokens >= 1_000) return `${(tokens / 1_000).toFixed(tokens >= 100_000 ? 0 : 1)}k`;
  return String(Math.round(tokens));
}

export function formatGoalTokenProgress(goal: Pick<SessionGoalState, 'tokensUsed' | 'tokenBudget'>): string | undefined {
  const used = typeof goal.tokensUsed === 'number' && Number.isFinite(goal.tokensUsed) && goal.tokensUsed >= 0 ? goal.tokensUsed : undefined;
  const budget = typeof goal.tokenBudget === 'number' && Number.isFinite(goal.tokenBudget) && goal.tokenBudget > 0 ? goal.tokenBudget : undefined;
  if (budget !== undefined && used !== undefined) return `${formatCompactTokens(used)} / ${formatCompactTokens(budget)} tokens`;
  if (budget !== undefined) return `预算 ${formatCompactTokens(budget)} tokens`;
  if (used !== undefined && used > 0) return `${formatCompactTokens(used)} tokens`;
  return undefined;
}

/** 解析用户输入的 token 预算（支持 `200k` / `1.5m` / `50000`；空串返回 `null` 表示不限；无效返回 `undefined`）。 */
export function parseTokenBudgetInput(raw: string): number | null | undefined {
  const clean = raw.trim().toLowerCase().replace(/,/g, '');
  if (!clean) return null;
  const match = /^(\d+(?:\.\d+)?)\s*([km])?$/.exec(clean);
  if (!match) return undefined;
  const base = Number(match[1]);
  if (!Number.isFinite(base) || base <= 0) return undefined;
  const unit = match[2];
  const value = Math.round(unit === 'm' ? base * 1_000_000 : unit === 'k' ? base * 1_000 : base);
  if (value <= 0 || value > 100_000_000) return undefined;
  return value;
}

/** 前端会话视图有界 LRU 缓存（默认保留最近 20 个会话），切换左侧会话时秒显缓存态再静默对账。 */
export class SessionViewCache {
  private readonly entries = new Map<string, { item: CockpitItem; cachedAt: number }>();

  constructor(private readonly maxEntries = 20) {}

  get size(): number { return this.entries.size; }

  get(workItemId: string): CockpitItem | undefined {
    const entry = this.entries.get(workItemId);
    if (!entry) return undefined;
    // 刷新最近访问顺序
    this.entries.delete(workItemId);
    this.entries.set(workItemId, entry);
    return entry.item;
  }

  set(item: CockpitItem): void {
    const id = item.workItem.id;
    this.entries.delete(id);
    this.entries.set(id, { item, cachedAt: Date.now() });
    while (this.entries.size > this.maxEntries) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.entries.delete(oldest);
    }
  }

  delete(workItemId: string): void {
    this.entries.delete(workItemId);
  }

  prune(validIds: ReadonlySet<string>): void {
    for (const key of this.entries.keys()) {
      if (!validIds.has(key)) this.entries.delete(key);
    }
  }

  clear(): void {
    this.entries.clear();
  }
}

export interface InterventionSummary {
  projectId?: string;
  from?: string; to?: string; totals: InterventionCounts;
  averagePerTask: { called: number; proactive: number; northStarTotal: number; taskCount: number };
  byCategory: Array<{ category: InterventionCategory; count: number }>;
  bySubtype: Array<{ category: InterventionCategory; subtype: string; count: number }>;
  byPermissionMode: Array<{ mode: PermissionMode | 'unknown'; called: number; proactive: number; count: number }>;
  byAgent: Array<{ agentId: string; called: number; proactive: number; count: number }>;
  perWorkItem: Array<{ workItemId: string; projectId?: string; title: string; agentId?: string; counts: InterventionCounts; northStarTotal: number }>;
}
export interface LocalDiffFile { status: string; path: string; additions: number; deletions: number; binary?: boolean }
export interface LocalRoundDiffSummary { attempt: number; round: number; base: string; head: string; tree?: string; files: LocalDiffFile[]; recordedAt: string; error?: string }
export interface LocalRoundDiff extends LocalRoundDiffSummary { scope: 'round' | 'total'; stat: string; patch: string; truncated?: boolean; selectedFile?: string; fromArchive?: boolean }
export type WorktreeFileReadOnlyReason =
  | 'running'
  | 'unloaded'
  | 'archived'
  | 'accepted'
  | 'elsewhere'
  | 'truncated'
  | 'binary'
  | 'git_internal';
/** 会话 worktree 里的一个文件或目录（`GET /api/v1/stages/<id>/files`）；`path` 相对 worktree 根，根目录为 `.` */
export type WorktreeFile =
  | { kind: 'directory'; path: string; entries: Array<{ name: string; type: 'file' | 'directory' | 'other'; size?: number }>; truncated?: true }
  | {
    kind: 'text';
    path: string;
    size: number;
    content: string;
    truncated?: true;
    etag?: string;
    mtimeMs?: number;
    writable?: boolean;
    readOnlyReason?: WorktreeFileReadOnlyReason;
  }
  | { kind: 'image'; path: string; size: number; mediaType: string }
  | { kind: 'binary'; path: string; size: number; writable?: false; readOnlyReason?: WorktreeFileReadOnlyReason };
export interface WorktreeFileWriteResult {
  ok: true;
  path: string;
  etag: string;
  size: number;
  mtimeMs: number;
}
export interface WorktreeFileWriteConflict {
  ok: false;
  conflict: true;
  error: string;
  path: string;
  currentEtag: string;
  currentContent: string;
  currentSize: number;
  currentMtimeMs: number;
}
export type WorktreeFileWriteOutcome = WorktreeFileWriteResult | WorktreeFileWriteConflict;
export type WorktreeTreeGitStatus = 'M' | 'A' | 'D' | 'R' | '?';
export interface WorktreeTreeEntry {
  path: string;
  name: string;
  type: 'file' | 'directory';
  size?: number;
  gitStatus?: WorktreeTreeGitStatus;
}
export interface WorktreeTreeResponse {
  root: string;
  entries: WorktreeTreeEntry[];
  totalFiles: number;
  changedCount: number;
  truncated?: true;
  fromArchive?: true;
}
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
const KNOWN_ENGINE_LABELS: Record<string, string> = {
  'claude-code': 'Claude',
  codex: 'Codex',
  agy: 'Antigravity',
  dsh: 'DSH',
  codebuddy: 'CodeBuddy',
  mcode: 'MiniMax Code',
  zcode: 'ZCode',
  qoder: 'Qoder',
  'qwen-code': 'Qwen Code',
  kimi: 'Kimi',
  mimo: 'MiMo Code',
  iflow: 'iFlow',
  trae: 'Trae',
  'gemini-cli': 'Gemini CLI',
  cursor: 'Cursor',
  copilot: 'Copilot',
  grok: 'Grok',
  kiro: 'Kiro',
  devin: 'Devin',
  droid: 'Droid',
  auggie: 'Auggie',
  junie: 'Junie',
  vibe: 'Vibe',
  muse: 'Muse',
  amp: 'Amp',
  omp: 'OMP',
  pi: 'Pi',
  opencode: 'OpenCode',
  cline: 'Cline',
  kilo: 'Kilo Code',
  goose: 'Goose',
  hermes: 'Hermes',
  openclaw: 'OpenClaw',
};

export function engineLabel(
  engine: string,
  meta?: { displayName?: string; shortName?: string; name?: string },
): string {
  const fromMeta = meta?.shortName?.trim() || meta?.displayName?.trim() || meta?.name?.trim();
  if (fromMeta) {
    if (engine === 'agy' && fromMeta.toLowerCase() === 'agy') return 'Antigravity';
    return fromMeta;
  }
  return KNOWN_ENGINE_LABELS[engine] ?? (engine.startsWith('custom:') ? engine.slice(7) : engine || 'Claude');
}

export function protocolDisplayLabel(protocol?: EngineProtocolKind, engine?: string): string {
  if (protocol === 'claude-stream' || engine === 'claude-code') return '原生流式';
  if (protocol === 'codex-rpc' || engine === 'codex') return '原生 RPC';
  if (protocol === 'pi-rpc' || engine === 'omp' || engine === 'pi') return 'Pi RPC';
  if (engine === 'agy') return 'ACP + 扩展';
  return 'ACP';
}

export function supportsGoalMode(caps?: Partial<EngineCapabilities>): boolean {
  if (!caps || caps.goalMode === undefined) return true;
  return caps.goalMode !== 'none';
}

export function supportsNativeResume(caps?: Partial<EngineCapabilities>): boolean {
  if (!caps || caps.nativeResume === undefined) return true;
  return caps.nativeResume === 'native';
}

export function safetyTierLabel(tier?: EngineSafetyTier, engine?: string): string {
  if (tier === 'L1-sandbox' || (!tier && (engine === 'claude-code' || engine === 'codex'))) return 'L1 沙箱';
  if (tier === 'L3-snapshot') return 'L3 快照';
  return 'L2 审批拦截';
}

export function collabChannelLabel(agent?: { engine?: string; protocol?: EngineProtocolKind; capabilities?: Partial<EngineCapabilities> }): string {
  if (!agent) return 'CLI';
  const asParent = agent.capabilities?.collaboration?.asParent;
  if (asParent === 'both') return 'CLI + MCP';
  if (asParent === 'mcp') return 'MCP 自动挂载';
  if (asParent === 'host-tool') return 'Host Tool';
  if (asParent === 'cli') return 'CLI';
  if (asParent === 'none') return '仅作协作者';
  if (agent.engine === 'claude-code' || agent.engine === 'codex') return 'CLI + MCP';
  if (agent.protocol === 'pi-rpc' || agent.engine === 'omp' || agent.engine === 'pi') return 'Host Tool';
  if (agent.protocol === 'acp' || agent.engine === 'agy') return 'MCP 自动挂载';
  return 'CLI / MCP';
}

export function agentDisplayName(agent: { name?: string; displayName?: string; shortName?: string; engine?: string } | undefined, fallbackEngine = 'claude-code'): string {
  const name = agent?.name?.trim() || agent?.shortName?.trim() || agent?.displayName?.trim();
  if (!name) return engineLabel(agent?.engine ?? fallbackEngine);
  if (agent?.engine === 'agy' && name.toLowerCase() === 'agy') return 'Antigravity';
  return name;
}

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
  // 把目录层探测到的 supportedEfforts / defaultEffort 建表，确保运行态选项（如 agy ACP）不会把档位元数据剥丢
  const catalogByValue = new Map<string, SessionModelOption>();
  const catalogByLabel = new Map<string, SessionModelOption>();
  for (const opt of agent?.models ?? []) {
    if (!opt.value) continue;
    catalogByValue.set(opt.value, opt);
    if (opt.value !== 'default') catalogByLabel.set(normLabel(opt.label), opt);
  }
  const enrich = (opt: SessionModelOption): SessionModelOption => {
    const needsEfforts = !opt.supportedEfforts?.length;
    const needsTiers = !opt.serviceTiers?.length;
    if (!needsEfforts && !needsTiers) return opt;
    const meta = catalogByValue.get(opt.value) ?? (opt.value !== 'default' ? catalogByLabel.get(normLabel(opt.label)) : undefined);
    if (!meta) return opt;
    const copyEfforts = needsEfforts && Boolean(meta.supportedEfforts?.length);
    const copyTiers = needsTiers && Boolean(meta.serviceTiers?.length);
    if (!copyEfforts && !copyTiers) return opt;
    return {
      ...opt,
      ...(copyEfforts ? {
        supportedEfforts: meta.supportedEfforts,
        ...(meta.defaultEffort ? { defaultEffort: meta.defaultEffort } : {}),
      } : {}),
      ...(copyTiers ? {
        serviceTiers: meta.serviceTiers,
        ...(meta.defaultServiceTier ? { defaultServiceTier: meta.defaultServiceTier } : {}),
      } : {}),
    };
  };
  const add = (rawOpt: SessionModelOption, dedupeLabel = false) => {
    const opt = enrich(rawOpt);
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

const CANONICAL_EFFORT_ORDER = ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'] as const;
const EFFORT_RANK = new Map<string, number>(CANONICAL_EFFORT_ORDER.map((level, index) => [level, index]));

/**
 * 方案 A 推理强度就近适配：
 * - 原为 default：保持 default（跟随新模型默认档）；
 * - 新模型无分级：回落 default；
 * - 新模型支持原档：保持不变；
 * - 新模型不支持原档（如 4 档 xhigh 切到 3 档最高 high）：就近降级到 <= 原档的最高可用档。
 */
export function adaptEffortForModel(
  currentRequested: string | undefined | null,
  supportedEfforts?: readonly string[],
  defaultEffort?: string,
): { requested: string; adapted: boolean; from?: string; to?: string } {
  const current = (currentRequested ?? 'default').trim().toLowerCase() || 'default';
  if (current === 'default') return { requested: 'default', adapted: false };
  const supported = supportedEfforts ?? [];
  if (!supported.length) {
    return { requested: 'default', adapted: true, from: current, to: 'default' };
  }
  if (supported.includes(current)) return { requested: current, adapted: false };
  const currentRank = EFFORT_RANK.get(current);
  let chosen: string | undefined;
  if (currentRank !== undefined) {
    for (let i = supported.length - 1; i >= 0; i--) {
      const rank = EFFORT_RANK.get(supported[i]);
      if (rank !== undefined && rank <= currentRank) {
        chosen = supported[i];
        break;
      }
    }
    if (!chosen) chosen = supported[0];
  } else {
    chosen = (defaultEffort && supported.includes(defaultEffort) ? defaultEffort : undefined)
      ?? (supported.includes('high') ? 'high' : supported.includes('medium') ? 'medium' : supported[0]);
  }
  return { requested: chosen, adapted: true, from: current, to: chosen };
}

export function resolveModelEffortMeta(
  options: readonly SessionModelOption[],
  selectedModel?: string,
  requestedEffort?: string,
  sessionEffort?: SessionEffortState,
  opts?: { modelPending?: boolean },
): ResolvedEffortMeta {
  const cleanModel = selectedModel?.trim() || 'default';
  const matched = options.find(opt => opt.value === cleanModel)
    ?? (cleanModel === 'default' ? options.find(opt => opt.value === 'default') : undefined);
  // 模型切换在途时优先以新模型目录的 supportedEfforts 为准，防止服务端尚未落定的旧模型档位倒灌覆盖
  const modelPending = Boolean(opts?.modelPending);
  const supported = modelPending
    ? (matched?.supportedEfforts?.length ? matched.supportedEfforts : sessionEffort?.supported?.length ? sessionEffort.supported : [])
    : (sessionEffort?.supported?.length ? sessionEffort.supported : matched?.supportedEfforts?.length ? matched.supportedEfforts : []);
  const defaultEffort = (modelPending
    ? (matched?.defaultEffort ?? sessionEffort?.defaultEffort)
    : (sessionEffort?.defaultEffort ?? matched?.defaultEffort))
    ?? (supported.includes('high') ? 'high' : supported.includes('medium') ? 'medium' : supported[0]);
  const cleanReq = (requestedEffort ?? sessionEffort?.requested ?? 'default').trim().toLowerCase() || 'default';
  const isDefault = cleanReq === 'default';
  const runtimeVal = !modelPending ? sessionEffort?.value?.trim().toLowerCase() : undefined;
  const validRuntime = runtimeVal && (!supported.length || supported.includes(runtimeVal)) ? runtimeVal : undefined;
  const active = !isDefault && (!supported.length || supported.includes(cleanReq))
    ? cleanReq
    : validRuntime || defaultEffort || (supported[0] ?? 'default');
  return { supported, ...(defaultEffort ? { defaultEffort } : {}), active, requested: cleanReq, isDefault };
}

export interface ResolvedServiceTierMeta {
  supported: SessionServiceTierOption[];
  defaultServiceTier?: string;
  active: string;
  requested: string;
  isDefault: boolean;
  runtimeValue?: string;
  state?: 'on' | 'off' | 'cooldown';
  disabledReason?: string;
}

const CANONICAL_SERVICE_TIER_ORDER = ['priority', 'fast', 'ultrafast'] as const;
const SERVICE_TIER_RANK = new Map<string, number>(CANONICAL_SERVICE_TIER_ORDER.map((id, index) => [id, index]));

export function normalizeRequestedServiceTier(raw: string | undefined | null): string {
  const clean = (raw ?? 'default').trim().toLowerCase();
  if (!clean || clean === 'default' || clean === 'standard' || clean === 'off' || clean === 'normal') return 'default';
  return clean;
}

function matchSupportedServiceTierId(
  requested: string,
  supported: readonly SessionServiceTierOption[],
): string | undefined {
  if (!supported.length) return undefined;
  const exact = supported.find(tier => tier.id.toLowerCase() === requested);
  if (exact) return exact.id;
  if (requested === 'fast') return supported.find(tier => tier.id.toLowerCase() === 'priority')?.id;
  if (requested === 'priority') return supported.find(tier => tier.id.toLowerCase() === 'fast')?.id;
  return undefined;
}

export function adaptServiceTierForModel(
  currentRequested: string | undefined | null,
  supportedTiers?: readonly SessionServiceTierOption[],
): { requested: string; adapted: boolean; from?: string; to?: string } {
  const current = normalizeRequestedServiceTier(currentRequested);
  if (current === 'default') return { requested: 'default', adapted: false };
  const supported = supportedTiers ?? [];
  if (!supported.length) {
    return { requested: 'default', adapted: true, from: current, to: 'default' };
  }
  const direct = matchSupportedServiceTierId(current, supported);
  if (direct) return { requested: direct, adapted: direct !== current, ...(direct !== current ? { from: current, to: direct } : {}) };
  const currentRank = SERVICE_TIER_RANK.get(current);
  if (currentRank !== undefined) {
    for (let i = supported.length - 1; i >= 0; i--) {
      const rank = SERVICE_TIER_RANK.get(supported[i].id.toLowerCase());
      if (rank !== undefined && rank <= currentRank) {
        return { requested: supported[i].id, adapted: true, from: current, to: supported[i].id };
      }
    }
  }
  return { requested: 'default', adapted: true, from: current, to: 'default' };
}

export function resolveModelServiceTierMeta(
  options: readonly SessionModelOption[],
  selectedModel?: string,
  requestedTier?: string,
  sessionTier?: SessionServiceTierState,
  opts?: { modelPending?: boolean; engine?: string },
): ResolvedServiceTierMeta {
  if (opts?.engine === 'agy') {
    return { supported: [], active: 'default', requested: 'default', isDefault: true };
  }
  const cleanModel = selectedModel?.trim() || 'default';
  const matched = options.find(opt => opt.value === cleanModel)
    ?? (cleanModel === 'default' ? options.find(opt => opt.value === 'default') : undefined);
  const modelPending = Boolean(opts?.modelPending);
  const supported = modelPending
    ? (matched?.serviceTiers?.length ? matched.serviceTiers : [])
    : (sessionTier?.supported?.length ? sessionTier.supported : matched?.serviceTiers?.length ? matched.serviceTiers : []);
  const defaultServiceTier = modelPending
    ? matched?.defaultServiceTier
    : (sessionTier?.defaultServiceTier ?? matched?.defaultServiceTier);
  const rawReq = normalizeRequestedServiceTier(requestedTier ?? sessionTier?.requested);
  const matchedReq = rawReq !== 'default' ? matchSupportedServiceTierId(rawReq, supported) : undefined;
  const requested = matchedReq ?? (supported.length ? 'default' : rawReq);
  const isDefault = requested === 'default';
  const runtimeRaw = !modelPending ? sessionTier?.value?.trim().toLowerCase() : undefined;
  const runtimeValue = runtimeRaw && runtimeRaw !== 'default'
    ? (matchSupportedServiceTierId(runtimeRaw, supported) ?? runtimeRaw)
    : undefined;
  const active = !isDefault ? requested : 'default';
  return {
    supported: [...supported],
    ...(defaultServiceTier ? { defaultServiceTier } : {}),
    active,
    requested,
    isDefault,
    ...(runtimeValue ? { runtimeValue } : {}),
    ...(!modelPending && sessionTier?.state ? { state: sessionTier.state } : {}),
    ...(!modelPending && sessionTier?.disabledReason ? { disabledReason: sessionTier.disabledReason } : {}),
  };
}

export function formatServiceTierCopy(tier: SessionServiceTierOption): { headline: string; subline: string; label: string } {
  const id = tier.id.trim().toLowerCase();
  const label = tier.name?.trim() || (id === 'ultrafast' ? 'Ultrafast' : 'Fast');
  const desc = tier.description?.trim() ?? '';
  const speedMatch = /(\d+(?:\.\d+)?)\s*x\s*speed/i.exec(desc);
  const increasedUsage = /increased\s+usage|more\s+usage|higher\s+usage|extra\s+usage/i.test(desc);
  if (speedMatch) {
    const mult = speedMatch[1];
    const headline = id === 'fast' ? `约 ${mult} 倍速度` : `${mult} 倍速度`;
    const subline = increasedUsage ? '用量更多' : '默认加速';
    return { headline, subline, label };
  }
  if (id === 'ultrafast') {
    return {
      headline: desc || 'Ultrafast 极速',
      subline: '用量更高',
      label,
    };
  }
  if (desc) {
    return {
      headline: label,
      subline: desc,
      label,
    };
  }
  return {
    headline: `${label} 加速`,
    subline: '用量更多',
    label,
  };
}

export function formatServiceTierDisabledReason(reason?: string): string {
  const clean = reason?.trim().toLowerCase();
  if (!clean) return '';
  if (clean === 'cooldown') return 'Fast 冷却中，暂以标准速度运行';
  if (clean === 'overloaded') return '服务繁忙，暂以标准速度运行';
  if (clean === 'rate_limited' || clean === 'rate_limit') return '触发限流，暂以标准速度运行';
  if (clean === 'sdk_opt_in_required') return '';
  if (clean === 'unsupported_model' || clean === 'model_not_supported') return '当前模型不支持加速档位';
  if (clean === 'plan_not_eligible' || clean === 'org_disabled' || clean === 'not_eligible') return '当前账号/订阅暂不可用 Fast 模式';
  return reason!.trim();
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
/** 解析会话实际工作区模式：会话视图优先，其次工作项记录，旧数据缺省回退 worktree */
export function effectiveSessionWorkspaceMode(item: Pick<CockpitItem, 'workItem' | 'session'>): WorkspaceMode {
  return item.session.workspace?.mode ?? item.workItem.workspaceMode ?? 'worktree';
}

export function isWorktreeUnloaded(item: Pick<CockpitItem, 'workItem' | 'session'>): boolean {
  return effectiveSessionWorkspaceMode(item) === 'worktree' && item.session.workspace?.state === 'unloaded';
}

export function isWorktreePinned(item: Pick<CockpitItem, 'workItem' | 'session'>): boolean {
  return effectiveSessionWorkspaceMode(item) === 'worktree' && Boolean(item.session.workspace?.pinned ?? item.workItem.worktreePinned);
}

/** 格式化 Worktree 四态改动徽标文案与提示（WT-03） */
export function formatWorktreeChangeStatus(
  status: WorktreeChangeStatus | undefined,
): { label: string; title: string; tone: WorktreeChangeKind } | undefined {
  if (!status) return undefined;
  switch (status.kind) {
    case 'clean':
      return { label: '零改动', title: '当前没有未提交改动或未合并提交', tone: 'clean' };
    case 'merged':
      return {
        label: status.applied ? '已应用' : '已合入',
        title: status.applied ? '最新改动已成功应用回主仓库工作区' : '所有提交已合入主仓库',
        tone: 'merged',
      };
    case 'dirty': {
      const extra = status.unmergedCommits > 0 ? `，另有 ${status.unmergedCommits} 个未合并提交` : '';
      return {
        label: `有未提交改动 (${status.dirtyFiles})`,
        title: `存在 ${status.dirtyFiles} 个未提交改动文件${extra}`,
        tone: 'dirty',
      };
    }
    case 'unmerged':
      return {
        label: `有 ${status.unmergedCommits} 个未合并提交`,
        title: `工作区干净，存在 ${status.unmergedCommits} 个尚未合入主仓库的提交`,
        tone: 'unmerged',
      };
  }
}

/** 为「创建分支」弹窗生成可读默认分支名（`agent-os/<slug>-<shortId>` 或 `agent-os/<shortId>`） */
export function suggestWorktreeBranchName(title: string, workItemId: string): string {
  const shortId = workItemId.slice(0, 6).toLowerCase();
  const slug = title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 36)
    .replace(/-+$/, '');
  return slug ? `agent-os/${slug}-${shortId}` : `agent-os/${shortId}`;
}
/** 统计某项目当前未归档、运行/认领中的 Local 会话数（用于并发软提醒） */
export function countActiveLocalSessions(items: readonly CockpitItem[], projectId?: string): number {
  return items.filter(item =>
    (!projectId || item.workItem.projectId === projectId)
    && !isArchivedSession(item)
    && effectiveSessionWorkspaceMode(item) === 'local'
    && (item.stage.status === 'claimed' || item.stage.status === 'ready'),
  ).length;
}
/** 结合项目是否 Git 仓库与上次记忆，决定新建会话默认工作区模式（非 Git 目录锁定 local，默认 local） */
export function resolveDefaultWorkspaceMode(project: CockpitProject | undefined, remembered?: WorkspaceMode): WorkspaceMode {
  if (project?.isGitRepo === false) return 'local';
  return remembered === 'worktree' ? 'worktree' : 'local';
}
export type SessionStatusDot = 'running' | 'done' | 'error' | 'elsewhere' | null;
export function isActiveDelegationStatus(status: DelegationStatus): boolean {
  return status === 'queued' || status === 'running' || status === 'waiting_approval' || status === 'rate_limited' || status === 'stop_unconfirmed';
}

export function delegationStatusLabel(status: DelegationStatus): string {
  switch (status) {
    case 'queued': return '排队中';
    case 'running': return '运行中';
    case 'waiting_approval': return '等你批准';
    case 'rate_limited': return '限流暂停';
    case 'stop_unconfirmed': return '停止未确认';
    case 'needs_clarification': return '待父澄清';
    case 'completed': return '已完成';
    case 'failed': return '失败';
    case 'cancelled': return '已取消';
  }
}

export function delegationModeLabel(mode: DelegationMode): string {
  return mode === 'write' ? '可写' : '只读';
}

export function normalizeCollaborationStrategyUi(raw?: string): CollaborationStrategy {
  return raw === 'verify' || raw === 'dual_review' ? raw : 'auto';
}

export function normalizeCollaborationStrategyScopeUi(
  raw?: string,
  fallback: CollaborationStrategyScope = 'turn',
): CollaborationStrategyScope {
  if (raw === 'turn' || raw === 'session') return raw;
  return fallback;
}

export function collaborationStrategyLabel(strategy?: CollaborationStrategy, short = false): string {
  switch (normalizeCollaborationStrategyUi(strategy)) {
    case 'verify': return '兜底校验';
    case 'dual_review': return short ? '双核复核' : '双引擎复核';
    default: return short ? '自主' : '按需自主';
  }
}

export const DUAL_REVIEW_DEFAULT_FOCUSES = ['边界与回归', '架构与简洁性'] as const;

/**
 * 解析兜底校验（1 位）或双引擎复核（2 位）的有效评审位配置：
 * - 优先沿用用户已指定的 agentId / model / effort；
 * - 未指定时自动挑选与当前主控异构的本地 Agent 作为默认兜底位。
 */
export function resolveEffectiveReviewers(
  agents: readonly CockpitAgent[],
  parentAgentId: string | undefined,
  strategy: CollaborationStrategy,
  configured?: readonly CollaborationReviewerSpec[],
): CollaborationReviewerSpec[] {
  if (strategy === 'auto' || agents.length === 0) return [];
  const count = strategy === 'dual_review' ? Math.min(2, agents.length) : 1;
  const parent = agents.find(a => a.id === parentAgentId);
  const byId = new Map(agents.map(a => [a.id, a]));
  const picked: CollaborationReviewerSpec[] = [];
  const usedIds = new Set<string>();

  const pickFallbackAgent = (): CockpitAgent => {
    const heteroEngine = agents.find(a => !usedIds.has(a.id) && a.id !== parentAgentId && (!parent || a.engine !== parent.engine));
    if (heteroEngine) return heteroEngine;
    const heteroId = agents.find(a => !usedIds.has(a.id) && a.id !== parentAgentId);
    if (heteroId) return heteroId;
    return agents.find(a => !usedIds.has(a.id)) ?? agents[0];
  };

  for (let i = 0; i < count; i++) {
    const existing = configured?.[i];
    const matched = existing && byId.has(existing.agentId) ? byId.get(existing.agentId)! : pickFallbackAgent();
    usedIds.add(matched.id);
    const defaultFocus = strategy === 'dual_review' ? DUAL_REVIEW_DEFAULT_FOCUSES[i] : '兜底校验';
    picked.push({
      agentId: matched.id,
      ...(existing?.agentId === matched.id && existing.model ? { model: existing.model } : {}),
      ...(existing?.agentId === matched.id && existing.effort ? { effort: existing.effort } : {}),
      focus: existing?.focus || defaultFocus,
    });
  }
  return picked;
}

/** 根据指定 Agent 与模型值，解析该模型可选的推理强度清单（与主模型卡尺同一模型目录） */
export function reviewerEffortOptions(agent: CockpitAgent | undefined, modelValue?: string): string[] {
  if (!agent?.models?.length) return [];
  const target = (modelValue && modelValue !== 'default') ? modelValue : (agent.defaultModel ?? 'default');
  const exact = agent.models.find(m => m.value === target);
  if (exact?.supportedEfforts) return exact.supportedEfforts;
  const fallback = agent.models.find(m => m.value === 'default');
  return fallback?.supportedEfforts ?? [];
}

/** 将评审位格式化为紧凑标签（如 Codex · gpt-5.3-codex · xhigh） */
export function formatReviewerBadgeLabel(
  spec: CollaborationReviewerSpec,
  agents: readonly CockpitAgent[],
): string {
  const agent = agents.find(a => a.id === spec.agentId);
  const name = agent?.name ?? spec.agentId;
  const modelText = spec.model ? shortModelLabel(agent?.models ?? [], spec.model) : '';
  return [name, modelText, spec.effort ?? ''].filter(Boolean).join(' · ');
}

export function isCollabCallbackText(text: string | undefined): boolean {
  if (!text) return false;
  const trimmed = text.trimStart();
  return trimmed.startsWith('[协作回传]') || trimmed.startsWith('[协作额度已追加]');
}

export function parseCollabCallbackSummary(text: string): { headline: string; count: number; items: string[] } {
  const trimmed = text.trim();
  if (trimmed.startsWith('[协作额度已追加]')) {
    return { headline: '协作额度已追加 · 主控继续', count: 0, items: [] };
  }
  const items: string[] = [];
  const compactItems: string[] = [];
  for (const line of trimmed.split('\n')) {
    const m = /^###\s+子任务\s+`[^`]+`\s+·\s+(.+)$/.exec(line.trim());
    if (!m) continue;
    const raw = m[1].trim();
    items.push(raw);
    // 将 "Codex / codex-2/gpt-6-astra · readonly · 复检 #2" 提纯为 "Codex 复检 #2"，去掉原始模型 slug 与英文 mode
    const parts = raw.split(/\s*·\s*/).map(p => p.trim()).filter(Boolean);
    const firstPart = parts[0] ?? raw;
    const agentOnly = firstPart.split(/\s*\/\s*/)[0]?.trim() || firstPart;
    const recheckPart = parts.find(p => /^复检\s*#\d+$/.test(p));
    compactItems.push(recheckPart ? `${agentOnly} ${recheckPart}` : agentOnly);
  }
  const count = items.length || 1;
  const headline = compactItems.length > 0
    ? `${compactItems.slice(0, 2).join(' + ')}${compactItems.length > 2 ? ` 等 ${compactItems.length} 项` : ''} 已回传 · 主控继续`
    : `${count} 个子任务已回传 · 主控继续`;
  return { headline, count, items };
}

export function formatDelegationElapsed(delegation: Pick<DelegationRecord, 'createdAt' | 'startedAt' | 'finishedAt' | 'status'> & { continuedFromRun?: number }, nowMs = Date.now()): string {
  // 复检（--continue）在尚未进入 running 拿到新一轮 startedAt 前，绝不能回退展示首轮 createdAt 产生的陈旧时长
  if ((delegation.continuedFromRun ?? 0) > 0 && !delegation.startedAt) return '0s';
  const startIso = delegation.startedAt ?? delegation.createdAt;
  const startMs = Date.parse(startIso);
  if (!Number.isFinite(startMs)) return '0s';
  const endMs = delegation.finishedAt && !isActiveDelegationStatus(delegation.status)
    ? Date.parse(delegation.finishedAt)
    : nowMs;
  const diff = Math.max(0, (Number.isFinite(endMs) ? endMs : nowMs) - startMs);
  return sessionDuration(diff);
}

/** 协作子任务或全流程方案是否需要人类立即关注（自动提升父会话至「等我」分组） */
export function collaborationNeedsMe(collab?: SessionCollaborationState): boolean {
  if (!collab) return false;
  if (collab.lifecycle?.phase === 'awaiting_plan_approval') return true;
  if (collab.pendingApprovals && collab.pendingApprovals.length > 0) return true;
  if (collab.blockedReason) return true;
  if (collab.delegations.some(d =>
    d.status === 'waiting_approval'
    || d.status === 'rate_limited'
    || d.status === 'stop_unconfirmed'
    || Boolean(d.task && !d.task.waived && !d.task.stopping && (d.task.hold || d.task.owner === 'user')),
  )) return true;
  return false;
}

export function sessionStatusDot(item: CockpitItem): SessionStatusDot {
  if (isArchivedSession(item)) return null;
  const hibernatedResumable = Boolean(item.session.hibernated && item.session.resume?.available);
  const lastRound = item.session.rounds?.at(-1);
  const collab = item.session.collaboration;
  if (
    item.stage.status === 'failed'
    || Boolean(item.stage.error)
    || (item.session.state === 'interrupted' && !hibernatedResumable)
    || Boolean(item.session.model?.error || item.session.effort?.error || item.session.serviceTier?.error)
    || (lastRound?.state === 'interrupted' && item.session.state !== 'running' && !hibernatedResumable)
    || collab?.blockedReason === 'consecutive_failures'
    || collab?.delegations.some(d => !d.deliveredToParent && Boolean(d.readonlyBreachFiles?.length))
  ) {
    return 'error';
  }
  if (item.session.state === 'elsewhere') return 'elsewhere';
  const hasPendingApproval = Boolean(item.session.approvals?.some(request => request.status === 'pending'));
  if (hasPendingApproval || collaborationNeedsMe(collab)) return 'done';
  if (item.stage.status === 'ready' || item.session.state === 'running' || Boolean(collab?.waitingForDelegations)) return 'running';
  return 'done';
}
// 行尾只放能区分下一步操作的短标签，完整说明保留在 sessionLabel。
export function sessionNavStatus(item: CockpitItem): string {
  const { session } = item;
  const pending = session.approvals.find(a => a.status === 'pending');
  const collab = session.collaboration;
  const child = collab?.pendingApprovals?.[0];
  if (pending) return pending.questions?.length ? '待回答' : '待批准';
  if (child) return child.kind === 'question' ? '待回答' : child.kind === 'delegation_start' ? '待确认' : '待批准';
  if (collab?.lifecycle?.phase === 'awaiting_plan_approval') return '待批准';
  if (collab?.delegations.some(d => !d.deliveredToParent && d.readonlyBreachFiles?.length)) return '只读越权';
  if (sessionStatusDot(item) === 'error') return '异常';
  if (collaborationNeedsMe(collab)) return '待处理';
  if (session.state === 'question') return '待回答';
  if (session.state === 'review') return '待验收';
  return '';
}

function safeTimestamp(iso?: string): number {
  if (!iso) return 0;
  const parsed = Date.parse(iso);
  return Number.isFinite(parsed) ? parsed : 0;
}
/** 驾驶舱的全部项目：新核心给 projects（默认项目置顶），旧核心只有 project */
export function cockpitProjects(snapshot: Pick<CockpitSnapshot, 'project' | 'projects'> | undefined): CockpitProject[] {
  if (snapshot?.projects?.length) return snapshot.projects;
  return snapshot?.project ? [snapshot.project] : [];
}
/** 能在这个项目开会话的 Agent；Agent 没带 projectIds（旧核心）时视为都能用 */
export function agentsForProject<T extends Pick<CockpitAgent, 'projectIds'>>(agents: readonly T[], projectId: string | undefined): T[] {
  if (!projectId) return [...agents];
  return agents.filter(agent => !agent.projectIds || agent.projectIds.includes(projectId));
}
/** 新建会话的项目：选过且仍在列表里的优先，否则默认项目，再否则第一个 */
export function resolveNewSessionProject(snapshot: Pick<CockpitSnapshot, 'project' | 'projects' | 'defaultProjectId'> | undefined, chosen?: string): CockpitProject | undefined {
  const projects = cockpitProjects(snapshot);
  return projects.find(project => project.id === chosen)
    ?? projects.find(project => project.id === (snapshot?.defaultProjectId ?? snapshot?.project?.id))
    ?? projects[0];
}
/**
 * 侧栏的项目分组：每个驾驶舱项目一组（没有会话也列出），按传入顺序；
 * 会话所属项目不在列表里时（如配置里去掉了）追加一组。旧调用只传默认项目。
 */
export function groupActiveSessionsByProject(
  items: readonly CockpitItem[],
  projects?: { id: string; name: string } | readonly { id: string; name: string }[],
): Array<{ id: string; name: string; items: CockpitItem[] }> {
  const list = Array.isArray(projects) ? projects as readonly { id: string; name: string }[] : projects ? [projects as { id: string; name: string }] : [];
  const active = items
    .filter(item => !isArchivedSession(item))
    .sort((a, b) =>
      safeTimestamp(b.stage.updatedAt || b.workItem.updatedAt) - safeTimestamp(a.stage.updatedAt || a.workItem.updatedAt)
      || safeTimestamp(b.workItem.updatedAt) - safeTimestamp(a.workItem.updatedAt)
      || a.workItem.id.localeCompare(b.workItem.id));
  // 0 项目（全新核心）时不再虚构默认分组；会话所属项目不在列表里时才追加
  const byProject = new Map<string, { id: string; name: string; items: CockpitItem[] }>(
    list.map(project => [project.id, { id: project.id, name: project.name || project.id, items: [] as CockpitItem[] }] as const),
  );
  const fallbackId = list[0]?.id || 'agent-os';
  for (const item of active) {
    const pid = item.workItem.projectId || fallbackId;
    const bucket = byProject.get(pid) ?? { id: pid, name: pid, items: [] };
    bucket.items.push(item);
    byProject.set(pid, bucket);
  }
  return [...byProject.values()];
}
/** 路径按 `/` 拆段（忽略空段与末尾斜杠）；Windows 反斜杠一并当分隔符 */
function pathSegments(path: string | undefined): string[] {
  return (path ?? '').split(/[\\/]+/).filter(Boolean);
}
/**
 * 侧栏显示名：同名（不区分大小写）的项目按最少的父目录段消歧，如 `~/work/web` 与 `~/personal/web` 显示为
 * `web · work` 与 `web · personal`；不撞名的（含自定义别名）照原名显示。父目录段用尽仍分不开时退回项目 id。
 * @returns 项目 id → 显示名
 */
export function disambiguateProjectNames(projects: readonly Pick<CockpitProject, 'id' | 'name' | 'workspaceDir'>[]): Map<string, string> {
  const labels = new Map<string, string>();
  const byName = new Map<string, Array<Pick<CockpitProject, 'id' | 'name' | 'workspaceDir'>>>();
  for (const project of projects) {
    const key = (project.name || project.id).trim().toLocaleLowerCase();
    byName.set(key, [...(byName.get(key) ?? []), project]);
  }
  for (const group of byName.values()) {
    if (group.length === 1) { labels.set(group[0].id, group[0].name || group[0].id); continue; }
    // 每个项目的父目录段（自近而远）
    const parents = group.map(project => pathSegments(project.workspaceDir).slice(0, -1).reverse());
    const maxDepth = Math.max(0, ...parents.map(list => list.length));
    let chosen: string[] | undefined;
    for (let depth = 1; depth <= maxDepth; depth++) {
      const suffixes = parents.map(list => list.slice(0, depth).reverse().join('/'));
      if (suffixes.every(suffix => suffix) && new Set(suffixes).size === suffixes.length) { chosen = suffixes; break; }
    }
    group.forEach((project, index) => {
      const base = project.name || project.id;
      labels.set(project.id, `${base} · ${chosen ? chosen[index] : project.id}`);
    });
  }
  return labels;
}
/**
 * 拖拽重排：把 fromId 移到 toId 的前面或后面，返回新的 id 顺序；任一 id 不在列表或位置不变时原样返回。
 */
export function reorderProjectIds(ids: readonly string[], fromId: string, toId: string, placement: 'before' | 'after'): string[] {
  if (fromId === toId || !ids.includes(fromId) || !ids.includes(toId)) return [...ids];
  const rest = ids.filter(id => id !== fromId);
  const at = rest.indexOf(toId) + (placement === 'after' ? 1 : 0);
  return [...rest.slice(0, at), fromId, ...rest.slice(at)];
}
/** 项目行的悬停提示：完整路径 + Git 分支 / 脱敏 remote（或「非 Git 目录」）；目录不在时写明 */
export function projectRowTooltip(project: CockpitProject, label = project.name): string {
  const lines = [label];
  if (project.projectInfoAsOf) lines.push('正在更新项目信息 · 上次检查 ' + new Date(project.projectInfoAsOf).toLocaleTimeString());
  if (project.projectInfoPending) lines.push('正在检查 Git 仓库和待清理项');
  if (project.workspaceDir) lines.push(project.workspaceDir);
  if (project.pathExists === false) {
    lines.push('目录不存在：可能已被移动或删除');
    return lines.join('\n');
  }
  if (project.isGitRepo === false) lines.push('非 Git 目录 · 只能在本地目录运行');
  else if (project.isGitRepo) {
    const branch = project.currentBranch ? `分支 ${project.currentBranch}` : project.headSha ? `分离 HEAD ${project.headSha.slice(0, 7)}` : '';
    const parts = [branch, project.remoteLabel].filter(Boolean);
    if (parts.length) lines.push(parts.join(' · '));
    if (project.relativeSubdir) lines.push(`仓库子目录 ${project.relativeSubdir}`);
  }
  return lines.join('\n');
}
/**
 * 一次添加的结论：要切到哪个项目、展开哪个已有项目，以及要写在侧栏的提示。
 * 新加 / 恢复的取第一个作为新建页的目标；只有已在列表里的则展开并提示；拒绝的逐个说明原因。
 */
export function summarizeProjectAdd(results: readonly CockpitProjectAddResult[]): { focusProjectId?: string; existingProjectId?: string; notice?: { text: string; tone: 'info' | 'error' } } {
  const fresh = results.filter(result => (result.status === 'added' || result.status === 'restored') && result.project);
  const existing = results.filter(result => result.status === 'existing' && result.project);
  const rejected = results.filter(result => result.status === 'rejected');
  const nameOf = (result: CockpitProjectAddResult) => result.project?.name ?? pathSegments(result.path).at(-1) ?? result.path;
  const parts: string[] = [];
  if (fresh.length > 1) parts.push(`已添加 ${fresh.length} 个项目`);
  if (fresh.some(result => result.status === 'restored')) parts.push(`已恢复 ${fresh.filter(result => result.status === 'restored').map(nameOf).join('、')} 的历史会话`);
  if (existing.length) parts.push(`${existing.map(nameOf).join('、')} 已在列表中`);
  if (rejected.length) parts.push(`没有添加 ${rejected.map(result => `${pathSegments(result.path).at(-1) ?? result.path}（${result.error ?? '目录无效'}）`).join('、')}`);
  return {
    ...(fresh[0]?.project ? { focusProjectId: fresh[0].project.id } : {}),
    ...(!fresh.length && existing[0]?.project ? { existingProjectId: existing[0].project.id } : {}),
    ...(parts.length ? { notice: { text: parts.join('；'), tone: rejected.length ? 'error' as const : 'info' as const } } : {}),
  };
}
export function sessionLabel(item: CockpitItem): string {
  if (item.session.state === 'accepted') return '已验收';
  if (item.workItem.archivedAt) return '已归档';
  const approval = item.session.approvals.find(request => request.status === 'pending');
  if (approval) return approval.questions?.length ? '问你' : `想用 ${approval.tool}`;
  const collab = item.session.collaboration;
  if (collab?.pendingApprovals?.length) {
    const first = collab.pendingApprovals[0];
    return first.kind === 'question' ? '子任务问你'
      : first.kind === 'delegation_start' ? '子任务等你确认'
        : `子任务等你批准 ${first.tool}`;
  }
  const takenOver = collab?.delegations.find(d => d.task && !d.task.waived && d.task.owner === 'user');
  if (takenOver) return '子任务由你接管';
  const heldTask = collab?.delegations.find(d => d.task && !d.task.waived && !d.task.stopping && Boolean(d.task.hold));
  if (heldTask) return '子任务等你确认';
  if (collab?.blockedReason === 'stop_unconfirmed') return '子任务停止未确认';
  if (collab?.blockedReason === 'rate_limited') return '子任务限流，待改派';
  if (collab?.blockedReason === 'consecutive_failures') return '子任务连续失败';
  if (collab?.blockedReason === 'loop_detected') return '协作循环熔断';
  if (collab?.blockedReason === 'limit_reached') return '协作已达上限';
  if (collab?.waitingForDelegations && item.session.state !== 'running') {
    const activeCount = collab.delegations.filter(d => isActiveDelegationStatus(d.status)).length;
    return activeCount > 1 ? `等待 ${activeCount} 个子任务` : '等待子任务';
  }
  if (item.stage.status === 'ready') return '正在准备';
  if (item.session.hibernated && item.session.resume?.available && item.session.state === 'interrupted') return '已休眠';
  if (item.session.fault?.recoverable) {
    if (item.session.fault.kind === 'network') return '网络中断';
    if (item.session.fault.kind === 'auth') return '账号认证失败';
    if (item.session.fault.kind === 'quota') return '触发限额';
    if (item.session.fault.kind === 'client_not_allowed') return '渠道拒绝当前客户端';
    if (item.session.fault.kind === 'forbidden') return '请求被拒绝';
    if (item.session.fault.kind === 'model_unavailable') return '模型不可用';
  }
  return { running: '运行中', question: '问你', review: '待验收', waiting: '这一轮结束，等你', interrupted: '已中断', elsewhere: '在别处继续', accepted: '已验收' }[item.session.state];
}
export function sessionGroups(items: CockpitItem[]): Array<{ key: 'waiting' | 'running' | 'elsewhere' | 'ended'; title: string; items: CockpitItem[] }> {
  const active = items.filter(item => !isArchivedSession(item));
  const waiting = active.filter(item => {
    if (item.session.state === 'elsewhere') return false;
    const collab = item.session.collaboration;
    if (collaborationNeedsMe(collab)) return true;
    if (item.session.approvals.some(request => request.status === 'pending')) return true;
    if (item.session.state === 'running') return false;
    if (collab?.waitingForDelegations && !collab.autoResumePaused) return false;
    return true;
  });
  const waitingIds = new Set(waiting.map(item => item.workItem.id));
  waiting.sort((a, b) => Date.parse(a.session.waitingSince ?? a.stage.updatedAt) - Date.parse(b.session.waitingSince ?? b.stage.updatedAt) || a.workItem.id.localeCompare(b.workItem.id));
  const ended = items.filter(isArchivedSession).sort((a, b) =>
    Date.parse(b.workItem.archivedAt ?? b.workItem.updatedAt) - Date.parse(a.workItem.archivedAt ?? a.workItem.updatedAt)
    || Date.parse(b.workItem.updatedAt) - Date.parse(a.workItem.updatedAt)
    || a.workItem.id.localeCompare(b.workItem.id));
  return [
    { key: 'waiting', title: '等我', items: waiting },
    { key: 'running', title: '运行中', items: active.filter(item => item.session.state !== 'elsewhere' && !waitingIds.has(item.workItem.id)) },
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

export function formatIdleDuration(ms: number | undefined): string {
  if (ms === undefined || !Number.isFinite(ms) || ms < 60_000) return '刚刚';
  const mins = Math.floor(ms / 60_000);
  if (mins < 60) return `${mins}m`;
  const hours = Math.floor(mins / 60);
  const remMins = mins % 60;
  if (hours < 24) return remMins ? `${hours}h ${remMins}m` : `${hours}h`;
  const days = Math.floor(hours / 24);
  const remHours = hours % 24;
  return remHours ? `${days}天 ${remHours}h` : `${days}天`;
}
/** 运行中会话连续无新输出达到该阈值后，展示静默提示（90 秒）。 */
export const RUNNING_SILENCE_HINT_MS = 90_000;
/** 计算运行中且未卡在待审批的会话已静默多久（毫秒）；非运行态或无活动时间返回 undefined。 */
export function runningSilenceMs(
  session: Pick<Session, 'state' | 'lastActivityAt' | 'approvals'>,
  nowMs = Date.now(),
): number | undefined {
  if (session.state !== 'running' || !session.lastActivityAt) return undefined;
  if (session.approvals?.some(approval => approval.status === 'pending')) return undefined;
  const lastMs = Date.parse(session.lastActivityAt);
  if (!Number.isFinite(lastMs)) return undefined;
  return Math.max(0, nowMs - lastMs);
}
export function formatContextTokens(tokens: number): string {
  const safe = Math.max(0, Math.round(tokens));
  if (safe < 1_000) return String(safe);
  if (safe < 100_000) return `${(safe / 1_000).toFixed(1).replace(/\.0$/, '')}k`;
  if (safe < 1_000_000) return `${Math.round(safe / 1_000)}k`;
  return `${(safe / 1_000_000).toFixed(safe >= 10_000_000 ? 0 : 1).replace(/\.0$/, '')}M`;
}

export interface RoundTokenSpeed {
  tokensPerSec: number;
  outputTokens: number;
  durationMs: number;
  label: string;
  tooltip: string;
  live: boolean;
}

export function formatTokenSpeed(tokensPerSec: number): string {
  if (!Number.isFinite(tokensPerSec) || tokensPerSec <= 0) return '';
  if (tokensPerSec >= 100) return `${Math.round(tokensPerSec)} tok/s`;
  if (tokensPerSec >= 10) return `${tokensPerSec.toFixed(1).replace(/\.0$/, '')} tok/s`;
  return `${Math.max(0.1, tokensPerSec).toFixed(1)} tok/s`;
}

export function roundTokenSpeed(
  round: Pick<SessionRound, 'state' | 'inputs' | 'durationMs' | 'outputTokens' | 'outputDurationMs' | 'lastRequestOutputTokens' | 'lastRequestDurationMs'>,
  nowMs = Date.now(),
): RoundTokenSpeed | undefined {
  const live = round.state === 'running';
  const reqOut = typeof round.lastRequestOutputTokens === 'number' && Number.isFinite(round.lastRequestOutputTokens) && round.lastRequestOutputTokens > 0
    ? Math.round(round.lastRequestOutputTokens)
    : undefined;
  const reqMs = typeof round.lastRequestDurationMs === 'number' && Number.isFinite(round.lastRequestDurationMs) && round.lastRequestDurationMs > 0
    ? round.lastRequestDurationMs
    : undefined;
  if (reqOut && reqMs) {
    const tokensPerSec = reqOut / (reqMs / 1000);
    const label = formatTokenSpeed(tokensPerSec);
    if (!label) return undefined;
    const reqSec = `${(reqMs / 1000).toFixed(reqMs >= 10_000 ? 0 : 1)}s`;
    const parts = [`单次请求：输出 ${formatContextTokens(reqOut)} tokens · 耗时 ${reqSec}`];
    if (typeof round.outputTokens === 'number' && round.outputTokens > reqOut) {
      parts.push(`本轮累计输出 ${formatContextTokens(round.outputTokens)} tokens`);
    }
    if (!live && typeof round.durationMs === 'number' && round.durationMs > 0 && Math.abs(round.durationMs - reqMs) >= 500) {
      parts.push(`本轮总耗时 ${sessionDuration(round.durationMs)}`);
    }
    return { tokensPerSec, outputTokens: reqOut, durationMs: reqMs, label, tooltip: parts.join(' · '), live };
  }
  const outputTokens = typeof round.outputTokens === 'number' && Number.isFinite(round.outputTokens) && round.outputTokens > 0
    ? Math.round(round.outputTokens)
    : undefined;
  if (!outputTokens) return undefined;
  let effectiveMs: number | undefined;
  if (live) {
    if (typeof round.outputDurationMs === 'number' && Number.isFinite(round.outputDurationMs) && round.outputDurationMs > 0) {
      effectiveMs = round.outputDurationMs;
    } else if (round.inputs[0]?.at) {
      const startMs = Date.parse(round.inputs[0].at);
      if (Number.isFinite(startMs)) effectiveMs = Math.max(0, nowMs - startMs);
    }
    if (effectiveMs === undefined || effectiveMs < 200) return undefined;
  } else {
    if (typeof round.outputDurationMs === 'number' && Number.isFinite(round.outputDurationMs) && round.outputDurationMs > 0) {
      effectiveMs = round.outputDurationMs;
    } else if (typeof round.durationMs === 'number' && Number.isFinite(round.durationMs) && round.durationMs > 0) {
      effectiveMs = round.durationMs;
    }
    if (effectiveMs === undefined || effectiveMs <= 0) return undefined;
  }
  const tokensPerSec = outputTokens / (effectiveMs / 1000);
  const label = formatTokenSpeed(tokensPerSec);
  if (!label) return undefined;
  const secText = `${(effectiveMs / 1000).toFixed(effectiveMs >= 10_000 ? 0 : 1)}s`;
  const hasSeparateModelTime = !live
    && typeof round.outputDurationMs === 'number'
    && typeof round.durationMs === 'number'
    && round.outputDurationMs > 0
    && round.durationMs > 0
    && Math.abs(round.durationMs - round.outputDurationMs) >= 500;
  const tooltip = live
    ? `已输出 ${formatContextTokens(outputTokens)} tokens · ${round.outputDurationMs ? '模型耗时' : '已运行'} ${secText}`
    : hasSeparateModelTime
      ? `输出 ${formatContextTokens(outputTokens)} tokens · 模型耗时 ${secText} · 总耗时 ${sessionDuration(round.durationMs!)}`
      : `输出 ${formatContextTokens(outputTokens)} tokens · 耗时 ${secText}`;
  return { tokensPerSec, outputTokens, durationMs: effectiveMs, label, tooltip, live };
}

export function latestSessionTokenSpeed(rounds: readonly SessionRound[], nowMs = Date.now()): RoundTokenSpeed | undefined {
  for (let i = rounds.length - 1; i >= 0; i--) {
    const speed = roundTokenSpeed(rounds[i], nowMs);
    if (speed) return speed;
  }
  return undefined;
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
      high: usedPercent >= CONTEXT_HIGH_PERCENT,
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

/** 上下文占用到这个百分比时在输入框上方给出轻提示 */
export const CONTEXT_WARN_PERCENT = 75;
/** 到这个百分比时提示加重（与圆环变色同一阈值） */
export const CONTEXT_HIGH_PERCENT = 85;
/** 按最短的厂商提示缓存寿命估计（Anthropic 默认 5 分钟）；超过后提示缓存可能已过期 */
export const PROMPT_CACHE_TTL_MS = 5 * 60_000;

/**
 * 上下文浮层里的提示缓存两行：命中率，以及缓存冷热。
 * 冷：会话没在跑，且距最近一次请求超过 PROMPT_CACHE_TTL_MS；热：提醒切换模型会让缓存重建。
 * @param lastRequestAt 最近一次请求的时刻；缺省取 usage.updatedAt
 */
export function promptCacheLines(usage: SessionContextUsage | undefined, running: boolean, lastRequestAt: string | undefined, now = Date.now()): { hitLine?: string; stateLine?: string; cold: boolean } {
  if (!usage || usage.inputTokens === undefined || usage.cacheHitRate === undefined) return { cold: false };
  const hitLine = `缓存命中 ${Math.round(usage.cacheHitRate * 100)}%（读取 ${formatContextTokens(usage.cacheReadTokens ?? 0)} / 提示 ${formatContextTokens(usage.inputTokens)}）`;
  const at = Date.parse(lastRequestAt ?? usage.updatedAt ?? '');
  const cold = !running && Number.isFinite(at) && now - at >= PROMPT_CACHE_TTL_MS;
  return { hitLine, cold, stateLine: cold ? '距上次请求已超过 5 分钟，缓存可能已过期' : '切换模型或思考强度会重新建立缓存' };
}

/** 上下文接近上限的轻提示：没有窗口上限或不到 CONTEXT_WARN_PERCENT 时 undefined */
export function contextThreshold(usage: SessionContextUsage | undefined): { level: 'warn' | 'high'; percent: number } | undefined {
  const display = formatSessionContextUsage(usage);
  if (!display.hasWindow || display.usedPercent === undefined || display.usedPercent < CONTEXT_WARN_PERCENT) return undefined;
  return { level: display.usedPercent >= CONTEXT_HIGH_PERCENT ? 'high' : 'warn', percent: display.usedPercent };
}

/** 连续只读操作才合并，不跨过说明、修改或命令（保留向后兼容导出）。 */
export function groupSessionSteps(steps: SessionStep[]): SessionStep[][] {
  const groups: SessionStep[][] = [];
  for (const step of steps) {
    const last = groups.at(-1);
    if (['read', 'search'].includes(step.kind) && last?.every(item => ['read', 'search'].includes(item.kind))) last.push(step);
    else groups.push([step]);
  }
  return groups;
}

export type ActivityIconKind = 'edit' | 'command' | 'read' | 'search' | 'other';

export interface ProcessViewedImage {
  stepId: string;
  /** 去掉 worktree 前缀后用于展示与请求 worktree 预览的路径 */
  path: string;
  /** 原始参数中的路径 */
  rawPath: string;
}

export type ProcessBlock =
  | { kind: 'text'; id: string; text: string }
  | { kind: 'reasoning'; id: string; text: string; status: 'running' | 'ok' | 'failed' }
  | { kind: 'compact'; id: string; label: string; status: 'running' | 'ok' | 'failed' }
  | { kind: 'goal_check'; id: string; label: string; detail?: string; status: 'running' | 'ok' | 'failed' }
  | { kind: 'images'; id: string; images: ProcessViewedImage[] }
  | { kind: 'activity'; id: string; steps: SessionStep[]; icon: ActivityIconKind; label: string; single: boolean }
  | { kind: 'running'; id: string; step: SessionStep };

export interface DisplaySystemEvent extends SessionSystemEvent {
  /** 后续已产生新一轮对话，历史失败条应自动弱化 */
  stale: boolean;
  /** 同一槽位内被收敛合并的更早同命令事件条数 */
  supersededCount: number;
}

function resolveWorktreeRelativePath(rawPath: string, worktree?: string): string | undefined {
  const trimmed = rawPath.trim();
  if (!trimmed || /^[a-z][a-z0-9+.-]*:/i.test(trimmed)) return undefined;
  let rel: string;
  if (worktree) {
    const normalized = worktree.replace(/\/+$/, '');
    if (trimmed.startsWith(`${normalized}/`)) rel = trimmed.slice(normalized.length + 1);
    else if (trimmed.startsWith('/') || trimmed.startsWith('~') || /^[A-Za-z]:[\\/]/.test(trimmed)) return undefined;
    else rel = trimmed.replace(/^\.\//, '');
  } else {
    if (trimmed.startsWith('/') || trimmed.startsWith('~') || /^[A-Za-z]:[\\/]/.test(trimmed)) return undefined;
    rel = trimmed.replace(/^\.\//, '');
  }
  const clean = rel.replace(/^\/+/, '');
  if (!clean || clean.split('/').some(seg => seg === '..')) return undefined;
  return clean;
}

function isCompactStep(step: SessionStep): boolean {
  return step.kind === 'compact' || (step.kind === 'other' && /^contextCompaction$/i.test(step.name.trim()));
}

function viewedImagesOfStep(step: SessionStep, worktree?: string): ProcessViewedImage[] {
  if (step.kind !== 'read' || step.status === 'failed' || step.status === 'running') return [];
  const rawPaths = stepFilePaths(step.input);
  if (!rawPaths.length) return [];
  const resolved: ProcessViewedImage[] = [];
  for (const rawPath of rawPaths) {
    const rel = resolveWorktreeRelativePath(rawPath, worktree);
    if (!rel || !isImagePath(rel)) return [];
    resolved.push({ stepId: step.id, rawPath, path: rel });
  }
  return resolved;
}

function activityIconForStep(kind: SessionStep['kind']): ActivityIconKind {
  if (kind === 'edit' || kind === 'command' || kind === 'read' || kind === 'search') return kind;
  return 'other';
}

const MIXED_VERB_LABELS: Record<ActivityIconKind, string> = {
  edit: '编辑了文件',
  read: '读取了文件',
  search: '搜索了代码',
  command: '运行了命令',
  other: '调用了工具',
};

const ICON_PRIORITY: readonly ActivityIconKind[] = ['edit', 'command', 'search', 'read', 'other'];

function summarizeActivitySteps(steps: SessionStep[]): { icon: ActivityIconKind; label: string; single: boolean } {
  if (steps.length === 1) {
    const step = steps[0];
    const icon = activityIconForStep(step.kind);
    const label = icon === 'command' ? '已运行'
      : icon === 'read' ? '已读取'
      : icon === 'search' ? '已搜索'
      : icon === 'edit' ? '已编辑'
      : step.name;
    return { icon, label, single: true };
  }
  const seen: ActivityIconKind[] = [];
  for (const step of steps) {
    const k = activityIconForStep(step.kind);
    if (!seen.includes(k)) seen.push(k);
  }
  if (seen.length === 1) {
    const only = seen[0];
    const n = steps.length;
    const label = only === 'command' ? `运行了 ${n} 条命令`
      : only === 'read' ? `读取了 ${n} 个文件`
      : only === 'edit' ? `编辑了 ${n} 个文件`
      : only === 'search' ? `搜索了 ${n} 次`
      : `调用了 ${n} 次工具`;
    return { icon: only, label, single: false };
  }
  const icon = ICON_PRIORITY.find(candidate => seen.includes(candidate)) ?? 'other';
  const label = seen.map(kind => MIXED_VERB_LABELS[kind]).join('、');
  return { icon, label, single: false };
}

/**
 * 把一轮内的原始步骤流切分成 Codex 风格交错阅读块：
 * 中间说明文字、自动压缩静音行、已查看图像预览、连续已完成工具聚合组、独立置底的运行中步骤。
 */
export function buildProcessBlocks(
  steps: readonly SessionStep[],
  options: { running?: boolean; worktree?: string } = {},
): ProcessBlock[] {
  const blocks: ProcessBlock[] = [];
  const runningTail: SessionStep[] = [];
  let pendingTools: SessionStep[] = [];

  const flushTools = () => {
    if (!pendingTools.length) return;
    const summary = summarizeActivitySteps(pendingTools);
    blocks.push({ kind: 'activity', id: pendingTools[0].id, steps: pendingTools, ...summary });
    pendingTools = [];
  };

  for (const step of steps) {
    if (isCompactStep(step)) {
      flushTools();
      const status = step.status === 'running' ? 'running' : step.status === 'failed' ? 'failed' : 'ok';
      const label = status === 'running' ? '正在自动压缩上下文…' : status === 'failed' ? '自动压缩上下文失败' : '上下文已自动压缩';
      blocks.push({ kind: 'compact', id: step.id, label, status });
      continue;
    }
    if (step.kind === 'goal_check') {
      flushTools();
      const status = step.status === 'running' ? 'running' : step.status === 'ok' ? 'ok' : 'failed';
      const label = step.name?.trim() || '目标校验未通过';
      const detail = step.text?.trim() || undefined;
      blocks.push({ kind: 'goal_check', id: step.id, label, ...(detail ? { detail } : {}), status });
      continue;
    }
    if (step.kind === 'reasoning') {
      const text = step.text?.trim();
      if (!text) continue;
      flushTools();
      const status = step.status === 'running' ? 'running' : step.status === 'failed' ? 'failed' : 'ok';
      const prev = blocks.at(-1);
      if (prev?.kind === 'reasoning') {
        prev.text = `${prev.text}\n\n${text}`;
        if (status === 'running') prev.status = 'running';
      } else {
        blocks.push({ kind: 'reasoning', id: step.id, text, status });
      }
      continue;
    }
    if (step.kind === 'text') {
      if (!step.text?.trim()) continue;
      flushTools();
      const prev = blocks.at(-1);
      if (prev?.kind === 'text') prev.text = `${prev.text}\n\n${step.text}`;
      else blocks.push({ kind: 'text', id: step.id, text: step.text });
      continue;
    }
    if (options.running && step.status === 'running') {
      runningTail.push(step);
      continue;
    }
    const viewed = viewedImagesOfStep(step, options.worktree);
    if (viewed.length) {
      flushTools();
      const prev = blocks.at(-1);
      if (prev?.kind === 'images') {
        for (const img of viewed) {
          if (!prev.images.some(existing => existing.path === img.path)) prev.images.push(img);
        }
      } else {
        blocks.push({ kind: 'images', id: step.id, images: viewed });
      }
      continue;
    }
    pendingTools.push(step);
  }
  flushTools();
  for (const step of runningTail) {
    blocks.push({ kind: 'running', id: step.id, step });
  }
  return blocks;
}

/**
 * 归一化轮次间的系统维护命令事件：
 * - 过滤用户已手动忽略的事件；
 * - 同一槽位（相同 afterRound）内连续的 compact 事件只保留最新一条，避免先败后成或连按多次堆叠；
 * - 后续已有新一轮对话的旧事件标为 stale（自动淡化）。
 */
export function normalizeSystemEvents(
  events: readonly SessionSystemEvent[],
  lastRoundNumber: number,
  dismissedIds: ReadonlySet<string> = new Set(),
): DisplaySystemEvent[] {
  const visible = events.filter(ev => !dismissedIds.has(ev.id));
  const result: DisplaySystemEvent[] = [];
  const lastCompactIndexByRound = new Map<number, number>();
  for (const ev of visible) {
    const stale = ev.afterRound < lastRoundNumber;
    if (ev.command === 'compact') {
      const prevIdx = lastCompactIndexByRound.get(ev.afterRound);
      if (prevIdx !== undefined) {
        const prev = result[prevIdx];
        result[prevIdx] = { ...ev, stale, supersededCount: prev.supersededCount + 1 };
        continue;
      }
      lastCompactIndexByRound.set(ev.afterRound, result.length);
    }
    result.push({ ...ev, stale, supersededCount: 0 });
  }
  return result;
}

export interface PartitionedSystemEvents {
  byAfterRound: Map<number, DisplaySystemEvent[]>;
  trailing: DisplaySystemEvent[];
  foldedOlderCount: number;
}

/**
 * 将归一化后的系统事件按当前可见轮次窗口分区：
 * - 更早折叠轮次（afterRound === 0 或 afterRound < firstVisible 且 hasOlder=true）随旧轮次折叠，不泄漏到最底部；
 * - 明确未加载的整页随其轮次折叠；其他空洞里的事件仍归附到其前最近可见轮次。
 */
export function partitionSystemEvents(
  events: readonly DisplaySystemEvent[],
  visibleRounds: readonly Pick<SessionRound, 'number'>[],
  hasOlder: boolean,
  folded?: { first: number; last: number },
): PartitionedSystemEvents {
  const byAfterRound = new Map<number, DisplaySystemEvent[]>();
  const trailing: DisplaySystemEvent[] = [];
  let foldedOlderCount = 0;
  if (!events.length) return { byAfterRound, trailing, foldedOlderCount };

  const sortedVisibleNums = visibleRounds.map(r => r.number).sort((a, b) => a - b);
  const roundNumbers = new Set(sortedVisibleNums);
  const firstVisible = sortedVisibleNums[0] ?? 0;
  const lastVisible = sortedVisibleNums.at(-1) ?? 0;

  for (const ev of events) {
    if (folded && ev.afterRound >= folded.first && ev.afterRound <= folded.last) {
      foldedOlderCount++;
      continue;
    }
    if (ev.afterRound === 0) {
      if (hasOlder) {
        foldedOlderCount += 1;
      } else {
        const bucket = byAfterRound.get(0) ?? [];
        bucket.push(ev);
        byAfterRound.set(0, bucket);
      }
      continue;
    }
    if (roundNumbers.has(ev.afterRound)) {
      const bucket = byAfterRound.get(ev.afterRound) ?? [];
      bucket.push(ev);
      byAfterRound.set(ev.afterRound, bucket);
      continue;
    }
    if (!sortedVisibleNums.length) {
      trailing.push(ev);
      continue;
    }
    if (ev.afterRound < firstVisible) {
      if (hasOlder) {
        foldedOlderCount += 1;
      } else {
        const bucket = byAfterRound.get(0) ?? [];
        bucket.push(ev);
        byAfterRound.set(0, bucket);
      }
      continue;
    }
    if (ev.afterRound > lastVisible) {
      trailing.push(ev);
      continue;
    }
    let anchor = firstVisible;
    for (const num of sortedVisibleNums) {
      if (num <= ev.afterRound) anchor = num;
      else break;
    }
    const bucket = byAfterRound.get(anchor) ?? [];
    bucket.push(ev);
    byAfterRound.set(anchor, bucket);
  }
  return { byAfterRound, trailing, foldedOlderCount };
}

/** 按轮次编号合并两批轮次，冲突时永远以 fresher（较新快照/实时流）为准，并按 number 升序返回 */
export function mergeSessionRoundsByNumber(
  older: readonly SessionRound[],
  fresher: readonly SessionRound[],
): SessionRound[] {
  const map = new Map<number, SessionRound>();
  for (const r of older) map.set(r.number, r);
  for (const r of fresher) map.set(r.number, r);
  return [...map.values()].sort((a, b) => a.number - b.number);
}

/** 按最新活跃/完成顺序排序协作子任务（活跃优先，其次按 finishedAt/startedAt/createdAt、parentRoundNumber、chainSeq 降序） */
export function compareDelegationsByLatestActivity(a: DelegationRecord, b: DelegationRecord): number {
  const aAct = isActiveDelegationStatus(a.status) ? 0 : 1;
  const bAct = isActiveDelegationStatus(b.status) ? 0 : 1;
  if (aAct !== bAct) return aAct - bAct;
  const aTime = Date.parse(a.finishedAt ?? a.startedAt ?? a.createdAt);
  const bTime = Date.parse(b.finishedAt ?? b.startedAt ?? b.createdAt);
  if (Number.isFinite(aTime) && Number.isFinite(bTime) && bTime !== aTime) return bTime - aTime;
  if (b.parentRoundNumber !== a.parentRoundNumber) return b.parentRoundNumber - a.parentRoundNumber;
  if (b.chainSeq !== a.chainSeq) return b.chainSeq - a.chainSeq;
  return b.id.localeCompare(a.id);
}

/** 拆分文件路径为静音目录前缀与高亮文件名（用于文件变更汇总卡片）。 */
export function splitDiffFilePath(path: string): { dir: string; name: string } {
  const idx = path.lastIndexOf('/');
  if (idx < 0) return { dir: '', name: path };
  return { dir: path.slice(0, idx + 1), name: path.slice(idx + 1) };
}

/** 文件变更状态微标（普通修改 M 不加徽标，仅新建/删除/重命名轻标）。 */
export function diffFileStatusLabel(status: string): string | undefined {
  const s = status.trim().toUpperCase();
  if (s === 'A' || s === '??') return '新增';
  if (s === 'D') return '删除';
  if (s.startsWith('R')) return '重命名';
  return undefined;
}

export interface PartitionedSessionDelegations {
  /** 归属到当前可见轮次（round.number）的协作记录，每个轮次内按时间升序排列 */
  byRound: Map<number, DelegationRecord[]>;
  /** 历史轮次已全部展开（hasOlder=false）但仍早于首条可见轮次的协作记录，按 parentRoundNumber 升序拆组，绝不把不同轮次拼成「并行协作」 */
  leadingGroups: DelegationRecord[][];
  /** 位于当前可见最新轮次之后，或处于活跃态但所属轮次被折叠的协作记录；按 parentRoundNumber 升序拆组 */
  trailingGroups: DelegationRecord[][];
  /** 因属于更早折叠轮次（hasOlder=true 且 parentRoundNumber < firstVisibleRound 且已结束）而随旧轮次一并折叠的数量 */
  foldedOlderCount: number;
}

function compareDelegationsChronologically(a: DelegationRecord, b: DelegationRecord): number {
  if (a.parentRoundNumber !== b.parentRoundNumber) return a.parentRoundNumber - b.parentRoundNumber;
  const aRunTs = Date.parse(a.startedAt ?? a.finishedAt ?? a.createdAt);
  const bRunTs = Date.parse(b.startedAt ?? b.finishedAt ?? b.createdAt);
  if (a.chainId === b.chainId && a.chainSeq !== b.chainSeq) return a.chainSeq - b.chainSeq;
  if (Number.isFinite(aRunTs) && Number.isFinite(bRunTs) && aRunTs !== bRunTs) return aRunTs - bRunTs;
  if (a.chainSeq !== b.chainSeq) return a.chainSeq - b.chainSeq;
  const at = Date.parse(a.createdAt);
  const bt = Date.parse(b.createdAt);
  if (Number.isFinite(at) && Number.isFinite(bt) && at !== bt) return at - bt;
  return a.id.localeCompare(b.id);
}

function groupDelegationsByRoundAscending(list: readonly DelegationRecord[]): DelegationRecord[][] {
  if (!list.length) return [];
  const buckets = new Map<number, DelegationRecord[]>();
  for (const d of list) {
    const arr = buckets.get(d.parentRoundNumber) ?? [];
    arr.push(d);
    buckets.set(d.parentRoundNumber, arr);
  }
  return [...buckets.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([, items]) => items);
}

/**
 * 将会话的全部协作子任务按时间顺序精准挂载到当前可见轮次窗口（visibleRounds）：
 * - 已结束的更早轮次协作（parentRoundNumber < firstVisibleRound 且 hasOlder=true）随旧轮次折叠在「加载更早轮次」之后，
 *   绝不误落到会话最底部、更不会把多个历史单次校验错拼为「并行协作」；
 * - 真正位于最新可见轮次之后，或尚在运行中的协作才进入 trailingGroups（且仍按 parentRoundNumber 分组）。
 */
export function partitionSessionDelegations(
  delegations: readonly DelegationRecord[],
  visibleRounds: readonly Pick<SessionRound, 'number'>[],
  hasOlder: boolean,
  folded?: { first: number; last: number },
): PartitionedSessionDelegations {
  const byRound = new Map<number, DelegationRecord[]>();
  const leading: DelegationRecord[] = [];
  const trailing: DelegationRecord[] = [];
  let foldedOlderCount = 0;

  if (!delegations.length) {
    return { byRound, leadingGroups: [], trailingGroups: [], foldedOlderCount };
  }

  const ordered = [...delegations].sort(compareDelegationsChronologically);
  const sortedVisibleNums = visibleRounds.map(r => r.number).sort((a, b) => a - b);
  const roundNumbers = new Set(sortedVisibleNums);
  const firstVisible = sortedVisibleNums[0] ?? 0;
  const lastVisible = sortedVisibleNums.at(-1) ?? 0;

  for (const d of ordered) {
    if (roundNumbers.has(d.parentRoundNumber)) {
      const list = byRound.get(d.parentRoundNumber) ?? [];
      list.push(d);
      byRound.set(d.parentRoundNumber, list);
      continue;
    }

    if (!sortedVisibleNums.length) {
      trailing.push(d);
      continue;
    }

    const inFold = folded && d.parentRoundNumber >= folded.first && d.parentRoundNumber <= folded.last;
    if (inFold || d.parentRoundNumber < firstVisible) {
      if (isActiveDelegationStatus(d.status)) {
        // 运行中 / 待审批子任务始终保持可见，不因历史折叠而隐藏
        trailing.push(d);
      } else if (inFold || hasOlder) {
        foldedOlderCount += 1;
      } else {
        leading.push(d);
      }
      continue;
    }

    if (d.parentRoundNumber > lastVisible) {
      trailing.push(d);
      continue;
    }

    // 落在可见轮次区间内的空洞时，归附到其前最近一个可见轮次，保持时间线单调递增
    let anchor = firstVisible;
    for (const num of sortedVisibleNums) {
      if (num <= d.parentRoundNumber) anchor = num;
      else break;
    }
    const list = byRound.get(anchor) ?? [];
    list.push(d);
    byRound.set(anchor, list);
  }

  return {
    byRound,
    leadingGroups: groupDelegationsByRoundAscending(leading),
    trailingGroups: groupDelegationsByRoundAscending(trailing),
    foldedOlderCount,
  };
}
