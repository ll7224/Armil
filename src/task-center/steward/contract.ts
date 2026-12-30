import { z } from 'zod/v4';

export const iconIds = ['bow', 'bell', 'compass', 'orbit', 'cat', 'rabbit', 'joint', 'kite', 'fish', 'doll'] as const;
export type StewardIcon = typeof iconIds[number];

const name = z.string().trim().min(1).max(512);
const projects = z.array(z.string().min(1)).max(1000);
export const routeSchema = z.object({
  accountId: z.string().min(1).max(128),
  model: z.string().regex(/^(?:default|sonnet|opus|haiku|claude-[a-z0-9.-]{1,100})$/),
  dailyLimit: z.number().int().min(1).max(100),
}).strict();
export type TextRoute = z.infer<typeof routeSchema>;
const webhookGrant = z.object({ id: name, urlSha256: z.string().regex(/^[a-f0-9]{64}$/) }).strict();
const dispatchPolicy = z.object({
  projectId: name, allowedEngines: projects, allowedWebhooks: z.array(webhookGrant).max(200).optional(),
}).strict();
export type StewardDispatchPolicy = z.infer<typeof dispatchPolicy>;
export const StewardSettingsSchema = z.object({
  version: z.number().int().positive(),
  enabled: z.boolean(),
  displayName: name,
  iconId: z.enum(iconIds),
  projectIds: projects,
  manageProjectIds: projects.optional(),
  acceptProjectIds: projects.optional(),
  dispatchProjectIds: projects.optional(),
  dispatchPolicies: z.array(dispatchPolicy).max(1000).optional(),
  outboundProjectIds: projects.optional(),
  route: routeSchema.nullable().optional(),
}).strict().meta({ id: 'StewardSettings' });

export const StewardPatchSchema = StewardSettingsSchema.partial().required({ version: true }).strict()
  .refine(p => Object.keys(p).length > 1, '请选择要修改的设置')
  .meta({ id: 'StewardPatch' });

export type StewardSettings = z.infer<typeof StewardSettingsSchema>;
export type StewardPatch = z.infer<typeof StewardPatchSchema>;

const entry = z.object({
  key: z.string(), projectId: z.string(), project: z.string(), workItemId: z.string(),
  stageId: z.string(), attempt: z.number().int(), title: z.string(),
  kind: z.enum(['approval', 'question', 'plan', 'blocked', 'review', 'unavailable', 'running', 'waiting', 'elsewhere']),
  detail: z.string(),
});
export type StewardEntry = z.infer<typeof entry>;
export const StewardOverviewSchema = z.object({
  settings: StewardSettingsSchema, checkedAt: z.string(), checking: z.boolean(),
  pending: z.number().int().nonnegative(), approval: z.boolean(), unavailable: z.number().int().nonnegative(),
  items: z.array(entry),
}).meta({ id: 'StewardOverview' });
export type StewardOverview = z.infer<typeof StewardOverviewSchema>;

const identifier = z.string().trim().min(1).max(128);
const version = z.number().int().positive();
// The initial mandate follows the session goal limit; chat input has a separate model budget.
const original = z.string().trim().min(1).max(10_000);
export const StewardBindSchema = z.object({
  requestId: identifier, version, workItemId: identifier, stageId: identifier,
  attempt: version, original,
}).strict().meta({ id: 'StewardBind' });
export const StewardControlSchema = z.object({
  requestId: identifier, epoch: version, revision: version,
  action: z.enum(['pause', 'resume', 'release', 'revise']), original: original.optional(),
}).strict().refine(p => (p.action === 'revise') === !!p.original).meta({ id: 'StewardControl' });
export const StewardMandateSchema = z.object({
  id: identifier, projectId: identifier, workItemId: identifier, stageId: identifier, title: z.string(),
  state: z.enum(['tracking', 'paused', 'released']), epoch: version, revision: version,
  reason: z.string(), original: z.string(), updatedAt: z.string(),
  dispatchKey: identifier.optional(),
  acknowledged: z.boolean().optional(),
  verification: z.object({
    verdict: z.string(), oneLineSummary: z.string(), checkedAt: z.string(), running: z.boolean().optional(),
  }).optional(),
  rework: z.object({
    status: z.enum(['idle', 'needs_verification', 'reworking', 'ready_for_accept', 'stopped_same_failure', 'stopped_max_attempts', 'blocked']),
    blockedReason: z.string().optional(),
    usedAttempts: z.number().int().nonnegative(),
    maxAttempts: z.number().int().positive(),
    remainingGaps: z.array(z.string()),
    recommendation: z.string(),
    updatedAt: z.string(),
  }).optional(),
}).meta({ id: 'StewardMandate' });
export const StewardMandatesSchema = z.object({
  items: z.array(StewardMandateSchema),
}).meta({ id: 'StewardMandates' });
export type StewardBind = z.infer<typeof StewardBindSchema>;
export type StewardControl = z.infer<typeof StewardControlSchema>;
export type StewardMandate = z.infer<typeof StewardMandateSchema>;

const intent = z.enum(['discussion','design','draft','clarification']);
export const StewardPostSchema = z.object({
  clientMessageId: identifier.regex(/^[^\0]+$/), version, text: z.string().trim().min(1).max(6000), projectId: identifier.optional(),
  askModel: z.boolean().optional(), directDispatch: z.boolean().optional(),
}).strict().refine(p => !(p.askModel && p.directDispatch), '外发建议与直接派发不能同时启用').meta({ id: 'StewardPost' });
export const StewardDispatchOptionsSchema = z.object({
  projects: z.array(z.object({ projectId: identifier, engines: projects, isGitRepo: z.boolean() })),
  webhooks: z.array(webhookGrant.extend({ label: z.string(), host: z.string() })),
}).meta({ id: 'StewardDispatchOptions' });
export const StewardDispatchRequestSchema = z.object({
  requestId: identifier.regex(/^[^\0]+$/), version, clientMessageId: identifier.regex(/^[^\0]+$/), projectId: identifier,
  forceNew: z.boolean().optional(), requestedAgentId: identifier.optional(),
}).strict().meta({ id: 'StewardDispatchRequest' });
const dispatchState = z.enum(['pending','queued','dispatched','reused','blocked','cancelled','failed']);
export const StewardDispatchSchema = z.object({
  actionKey: identifier, clientMessageId: identifier, projectId: identifier, title: z.string(),
  state: dispatchState, reusedState: dispatchState.optional(),
  reason: z.string(), createdAt: z.string(), queueItemId: identifier.optional(),
  workItemId: identifier.optional(), stageId: identifier.optional(), mandateId: identifier.optional(),
  reusedActionKey: identifier.optional(), requestedEngine: identifier.optional(), completed: z.boolean().optional(),
  acknowledged: z.boolean().optional(),
}).meta({ id: 'StewardDispatch' });
export const StewardDispatchesSchema = z.object({ items: z.array(StewardDispatchSchema) }).meta({ id: 'StewardDispatches' });
export type StewardDispatchOptions = z.infer<typeof StewardDispatchOptionsSchema>;
export type StewardDispatchRequest = z.infer<typeof StewardDispatchRequestSchema>;
export type StewardDispatch = z.infer<typeof StewardDispatchSchema>;
export const StewardMessageSchema = z.object({
  seq: version, clientMessageId: identifier, text: z.string(), projectId: identifier.optional(), createdAt: z.string(),
  draft: z.object({
    kind: z.union([intent, z.literal('mixed')]), inference: z.string(), shared: z.array(z.string()), unassigned: z.array(z.string()).optional(),
    parts: z.array(z.object({
      projectId: identifier, source: z.string(), kind: intent,
      dispatchable: z.boolean(), dispatchBlockReason: z.string().optional(), requestedEngine: identifier.optional(),
      excludedEngines: z.array(identifier).optional(), manualDispatch: z.boolean().optional(),
    })),
  }),
  dispatches: z.array(StewardDispatchSchema).optional(),
  state: z.enum(['local','pending','answered','unavailable','unknown','revoked']), reply: z.string().optional(),
  acknowledged: z.boolean().optional(),
}).meta({ id: 'StewardMessage' });
export const StewardMessagesSchema = z.object({
  items: z.array(StewardMessageSchema), before: version.optional(),
}).meta({ id: 'StewardMessages' });
export type StewardPost = z.infer<typeof StewardPostSchema>;
export type StewardMessage = z.infer<typeof StewardMessageSchema>;
export type StewardMessages = z.infer<typeof StewardMessagesSchema>;

export const StewardRoutesSchema = z.object({
  choices: z.array(z.object({
    id: identifier,
    label: z.string(),
    models: z.array(z.string()),
    engine: identifier.optional(),
    routeKind: z.enum(['official_api', 'subscription_cli']).optional(),
    accountKind: z.string().optional(),
    accountLabel: z.string().optional(),
  })),
  unsupported: z.array(z.object({
    id: identifier,
    engine: identifier,
    label: z.string(),
    reason: z.string(),
  })).optional(),
  available: z.boolean(), used: z.number().int().nonnegative(),
}).meta({ id: 'StewardRoutes' });
export type StewardRoutes = z.infer<typeof StewardRoutesSchema>;

const relPath = z.string().trim().min(1).max(260)
  .refine(p => !p.includes('\0') && !p.startsWith('/') && !p.startsWith('~') && !/^[a-zA-Z]:/.test(p)
    && !p.split(/[/\\]/).some(seg => seg === '..' || seg === '.'), '请填写相对工作区内的规范路径');
const jsTestFile = relPath.refine(p => /\.(?:mjs|cjs|js)$/i.test(p), '首版受信检查仅支持 JS/MJS/CJS 测试文件');
const gitRef = z.string().trim().min(1).max(128).refine(r => !r.startsWith('-') && !/[\s\0~^:?*\[\\]/.test(r) && !r.includes('..'), '基线提交引用格式无效');

export const StewardCheckCaseSchema = z.object({
  id: identifier,
  label: z.string().trim().min(1).max(200),
  file: jsTestFile,
  casePath: z.array(z.string().trim().min(1).max(200)).min(1).max(10),
}).strict();
export type StewardCheckCase = z.infer<typeof StewardCheckCaseSchema>;

export const StewardCheckCreateSchema = z.object({
  projectId: identifier,
  name: z.string().trim().min(1).max(120),
  adapter: z.literal('node_test').default('node_test'),
  testFiles: z.array(jsTestFile).min(1).max(10),
  lockedFiles: z.array(relPath).max(20).optional(),
  artifactPaths: z.array(relPath).max(20).optional(),
  timeoutMs: z.number().int().min(1000).max(120_000).default(30_000),
  cases: z.array(StewardCheckCaseSchema).min(1).max(50),
  baselineSource: z.enum(['git_ref', 'working_tree']).default('git_ref'),
  baselineRef: gitRef.optional(),
  confirmWorkingTreeDiff: z.boolean().optional(),
}).strict().refine(
  v => v.cases.every(c => v.testFiles.includes(c.file)),
  '必需用例所属文件必须包含在 testFiles 中',
).refine(
  v => new Set(v.cases.map(c => c.id)).size === v.cases.length,
  '同一检查内的用例 ID 不能重复',
).meta({ id: 'StewardCheckCreate' });
export type StewardCheckCreate = z.infer<typeof StewardCheckCreateSchema>;

export const StewardCheckPatchSchema = z.object({
  definitionVersion: version,
  name: z.string().trim().min(1).max(120).optional(),
  testFiles: z.array(jsTestFile).min(1).max(10).optional(),
  lockedFiles: z.array(relPath).max(20).optional(),
  artifactPaths: z.array(relPath).max(20).optional(),
  timeoutMs: z.number().int().min(1000).max(120_000).optional(),
  cases: z.array(StewardCheckCaseSchema).min(1).max(50).optional(),
  baselineSource: z.enum(['git_ref', 'working_tree']).optional(),
  baselineRef: gitRef.optional(),
  confirmWorkingTreeDiff: z.boolean().optional(),
  enabled: z.boolean().optional(),
}).strict().refine(p => Object.keys(p).length > 1, '请选择要修改的检查字段').meta({ id: 'StewardCheckPatch' });
export type StewardCheckPatch = z.infer<typeof StewardCheckPatchSchema>;

export type StewardIsolationLevel = 'isolated_blackbox' | 'in_process';
export const StewardCheckSchema = z.object({
  id: identifier,
  projectId: identifier,
  name: z.string(),
  adapter: z.literal('node_test'),
  isolationLevel: z.enum(['isolated_blackbox', 'in_process']),
  definitionVersion: version,
  definitionHash: z.string(),
  testFiles: z.array(z.string()),
  lockedFiles: z.array(z.string()),
  artifactPaths: z.array(z.string()),
  timeoutMs: z.number().int(),
  cases: z.array(StewardCheckCaseSchema),
  baselineSource: z.enum(['git_ref', 'working_tree']),
  baselineRef: z.string().optional(),
  baselineHashes: z.record(z.string(), z.string()),
  pinnedAt: z.string(),
  enabled: z.boolean(),
  updatedAt: z.string(),
}).meta({ id: 'StewardCheck' });
export type StewardCheck = z.infer<typeof StewardCheckSchema>;

export const StewardRequirementItemSchema = z.object({
  id: identifier.optional(),
  label: z.string().trim().min(1).max(300),
  kind: z.enum(['objective', 'subjective']),
  checkId: identifier.nullable().optional(),
  caseId: identifier.nullable().optional(),
}).strict();

export const StewardRequirementsPutSchema = z.object({
  epoch: version,
  revision: version,
  items: z.array(StewardRequirementItemSchema).max(50),
}).strict().meta({ id: 'StewardRequirementsPut' });
export type StewardRequirementsPut = z.infer<typeof StewardRequirementsPutSchema>;

export const StewardVerifyRequestSchema = z.object({
  requestId: identifier,
  epoch: version,
  revision: version,
  checkId: identifier.optional(),
}).strict().meta({ id: 'StewardVerifyRequest' });
export type StewardVerifyRequest = z.infer<typeof StewardVerifyRequestSchema>;

export interface StewardRequirement {
  id: string;
  mandateId: string;
  mandateRevision: number;
  sortOrder: number;
  label: string;
  kind: 'objective' | 'subjective';
  checkId?: string;
  caseId?: string;
  createdAt: string;
}

export interface StewardEvidenceCaseResult {
  file: string;
  casePath: string[];
  name: string;
  status: 'passed' | 'failed' | 'skipped' | 'todo' | 'expected_failure';
  durationMs?: number;
  error?: string;
}

export interface StewardEvidenceRefMeta {
  refId: string;
  kind: 'receipt' | 'check_file';
  label: string;
  relPath?: string;
}

export type StewardRecordedVerdict =
  | 'running' | 'verified' | 'passed_in_process' | 'failed' | 'incomplete'
  | 'check_changed' | 'unavailable' | 'interrupted' | 'aborted';

export interface StewardEvidenceRecord {
  id: string;
  requestId: string;
  mandateId: string;
  projectId: string;
  workItemId: string;
  stageId: string;
  mandateRevision: number;
  mandateEpoch: number;
  attempt: number;
  roundNumber: number;
  artifactVersion: string;
  workspaceTree: string;
  snapshotRef?: string;
  artifactHashes: Record<string, string | null>;
  ignoredNotice: string;
  checkId: string;
  checkName: string;
  checkDefinitionVersion: number;
  definitionHash: string;
  adapter: string;
  isolationLevel: StewardIsolationLevel;
  state: 'running' | 'completed' | 'interrupted' | 'aborted';
  recordedVerdict: StewardRecordedVerdict;
  failureKind?: string;
  summary: string;
  exitCode: number | null;
  timedOut: boolean;
  passedCount: number;
  failedCount: number;
  skippedCount: number;
  todoCount: number;
  cases: StewardEvidenceCaseResult[];
  changedFiles?: string[];
  receiptSha256: string;
  refs: StewardEvidenceRefMeta[];
  createdAt: string;
  finishedAt?: string;
}

export type StewardRequirementStatus =
  | 'verified' | 'passed_in_process' | 'failed' | 'check_changed' | 'stale' | 'unverified' | 'cannot_auto_accept';

export interface StewardRequirementEvaluation {
  id: string;
  label: string;
  kind: 'objective' | 'subjective';
  checkId?: string;
  caseId?: string;
  checkName?: string;
  status: StewardRequirementStatus;
  detail: string;
  evidenceId?: string;
  recordedVersion?: string;
  caseResult?: StewardEvidenceCaseResult;
}

export type StewardOverallVerdict =
  | 'verified' | 'passed_in_process' | 'failed' | 'incomplete' | 'check_changed'
  | 'stale' | 'unverified' | 'cannot_auto_accept' | 'running';

export interface StewardEvidenceReport {
  mandate: StewardMandate;
  checkedAt: string;
  verdict: StewardOverallVerdict;
  oneLineSummary: string;
  cannotAutoAccept: boolean;
  cannotAutoAcceptReason?: string;
  gaps: string[];
  risks: string[];
  delivery: {
    workItemId: string;
    stageId: string;
    attempt: number;
    roundNumber: number;
    sessionState: string;
    artifactVersion?: string;
    workspaceTree?: string;
    nestedRepos?: string[];
    artifactErrors?: string[];
    missingArtifacts?: string[];
    perCheckArtifactVersions?: Record<string, string>;
    artifactHashes: Record<string, string | null>;
    ignoredNotice: string;
    worktreeLabel: string;
    collaboration: {
      active: boolean;
      policyVersion?: number;
      phase?: string;
      deliveryGap?: string;
      reviewRequired: number;
      reviewCompleted: number;
      unresolvedFindingsCount: number;
      selfReportedTests: Array<{ command: string; passed: boolean; summary?: string }>;
      verificationWaiverReason?: string;
    };
  };
  requirements: StewardRequirementEvaluation[];
  checks: Array<{
    check: StewardCheck;
    liveIntegrity: 'intact' | 'changed' | 'missing' | 'unavailable';
    changedFiles: string[];
    latest?: StewardEvidenceRecord & { currentStatus: 'valid' | 'stale' | 'running'; staleReasons: string[] };
  }>;
  history: Array<StewardEvidenceRecord & { currentStatus: 'valid' | 'stale' | 'running'; staleReasons: string[] }>;
  runningVerificationId?: string;
}

export interface StewardEvidenceRefContent {
  refId: string;
  kind: 'receipt' | 'check_file';
  label: string;
  relPath?: string;
  artifactVersion: string;
  available: boolean;
  reason?: string;
  content?: string;
  sha256?: string;
}

export const stewardDecisionKinds = [
  'approval', 'question', 'text_question', 'child_approval', 'child_question', 'delegation_start', 'plan',
] as const;
export type StewardDecisionKind = typeof stewardDecisionKinds[number];

export const StewardDecisionActSchema = z.object({
  requestId: identifier.regex(/^[^\0]+$/),
  hostId: identifier.optional(),
  identityKey: z.string().trim().min(1).max(512),
  kind: z.enum(stewardDecisionKinds),
  workItemId: identifier,
  stageId: identifier,
  attempt: z.number().int().nonnegative(),
  approvalId: identifier.optional(),
  roundNumber: z.number().int().positive().optional(),
  delegationId: identifier.optional(),
  childStageId: identifier.optional(),
  childAttempt: z.number().int().positive().optional(),
  revision: z.number().int().positive().optional(),
  runNo: z.number().int().positive().optional(),
  attemptNo: z.number().int().positive().optional(),
  legacy: z.boolean().optional(),
  chainId: identifier.optional(),
  planVersion: z.number().int().positive().optional(),
  decision: z.enum(['allow', 'deny', 'approve', 'request_changes', 'reject', 'answer']),
  message: z.string().max(4000).optional(),
  answers: z.record(z.string().min(1).max(128), z.array(z.string().max(4000)).min(1).max(20)).optional(),
  planAnswers: z.record(z.string().min(1).max(128), z.string().max(2000)).optional(),
  rememberForMandate: z.boolean().optional(),
  mandateId: identifier.optional(),
  mandateEpoch: z.number().int().positive().optional(),
  mandateRevision: z.number().int().positive().optional(),
  topicKey: z.string().trim().min(1).max(200).optional(),
}).strict().meta({ id: 'StewardDecisionAct' });
export type StewardDecisionAct = z.infer<typeof StewardDecisionActSchema>;

const batchTargetSchema = z.object({
  identityKey: z.string().trim().min(1).max(512),
  kind: z.enum(['question', 'text_question', 'child_question']),
  workItemId: identifier,
  stageId: identifier,
  attempt: z.number().int().nonnegative(),
  approvalId: identifier.optional(),
  roundNumber: z.number().int().positive().optional(),
  delegationId: identifier.optional(),
  childStageId: identifier.optional(),
  childAttempt: z.number().int().positive().optional(),
  revision: z.number().int().positive().optional(),
  runNo: z.number().int().positive().optional(),
  attemptNo: z.number().int().positive().optional(),
  mandateId: identifier.optional(),
  mandateEpoch: z.number().int().positive().optional(),
  mandateRevision: z.number().int().positive().optional(),
}).strict();

export const StewardDecisionBatchAnswerSchema = z.object({
  requestId: identifier.regex(/^[^\0]+$/),
  hostId: identifier.optional(),
  topicKey: z.string().trim().min(1).max(200),
  answerText: z.string().trim().max(4000).optional(),
  answers: z.record(z.string().min(1).max(128), z.array(z.string().max(4000)).min(1).max(20)).optional(),
  rememberForMandate: z.boolean().optional(),
  targets: z.array(batchTargetSchema).min(1).max(50),
}).strict().refine(
  p => Boolean(p.answerText?.trim()) || Boolean(p.answers && Object.keys(p.answers).length),
  '请填写回答内容或选择答案',
).meta({ id: 'StewardDecisionBatchAnswer' });
export type StewardDecisionBatchAnswer = z.infer<typeof StewardDecisionBatchAnswerSchema>;

export const StewardSettledAnswerItemSchema = z.object({
  topicKey: z.string().trim().min(1).max(200).optional(),
  questionText: z.string().trim().min(1).max(500),
  options: z.array(z.string().trim().min(1).max(200)).max(20).optional(),
  answerText: z.string().trim().min(1).max(2000),
  sourceQuote: z.string().trim().min(1).max(500).optional(),
}).strict();

export const StewardSettledAnswersPutSchema = z.object({
  epoch: version,
  revision: version,
  items: z.array(StewardSettledAnswerItemSchema).max(50),
}).strict().meta({ id: 'StewardSettledAnswersPut' });
export type StewardSettledAnswersPut = z.infer<typeof StewardSettledAnswersPutSchema>;

export interface StewardDecisionScope {
  known: boolean;
  rawScope: 'once' | 'turn' | 'delegation_start' | 'plan' | 'question' | 'unknown';
  label: string;
  protocol?: string;
}

export interface StewardDecisionSafetyHit {
  code: string;
  label: string;
  reason: string;
  matchedTarget?: string;
}

export interface StewardDecisionQuestion {
  id: string;
  header: string;
  question: string;
  options?: Array<{ label: string; description: string }>;
  isOther?: boolean;
  isSecret?: boolean;
}

export interface StewardDecisionPlanSummary {
  chainId: string;
  version: number;
  riskLevel: 'low' | 'medium' | 'high';
  goalSummary: string;
  escalationReasons: string[];
  affectedAreas: string[];
  subtasks: Array<{ id: string; title: string; status: string }>;
  openQuestions: Array<{ id: string; question: string; options?: string[]; recommendation?: string; answer?: string }>;
  challengeVerdict?: string;
  challengeSummary?: string;
  challengeDelegationId?: string;
}

export interface StewardDecisionItem {
  identityKey: string;
  kind: StewardDecisionKind;
  hostId: string;
  projectId: string;
  project: string;
  workItemId: string;
  stageId: string;
  attempt: number;
  title: string;
  createdAt: string;
  approvalId?: string;
  roundNumber?: number;
  delegationId?: string;
  childStageId?: string;
  childAttempt?: number;
  revision?: number;
  runNo?: number;
  attemptNo?: number;
  legacy?: boolean;
  chainId?: string;
  planVersion?: number;
  requester: {
    label: string;
    engine: string;
    isChild: boolean;
    delegationId?: string;
    delegationTitle?: string;
  };
  sessionWorkspace: {
    path?: string;
    label: string;
    mode?: 'worktree' | 'local';
  };
  declaredWorkdir?: string;
  tool?: string;
  commandSummary: string;
  scope: StewardDecisionScope;
  safetyHits: StewardDecisionSafetyHit[];
  actionable: boolean;
  unactionableReason?: string;
  allowOnceBlockedReason?: string;
  persistent: boolean;
  questions?: StewardDecisionQuestion[];
  plan?: StewardDecisionPlanSummary;
  mandate?: { id: string; epoch: number; revision: number; state: 'tracking' | 'paused' };
  mergeable: boolean;
  topicKey?: string;
  topicLabel?: string;
  settledMatch?: { answerText: string; sourceQuote: string; sourceKind: 'contract' | 'user_answer' };
}

export interface StewardQuestionGroup {
  groupKey: string;
  topicKey: string;
  topicLabel: string;
  questionKind: 'text_question' | 'structured_question';
  questions?: StewardDecisionQuestion[];
  items: StewardDecisionItem[];
}

export interface StewardDecisionDelivery {
  id: string;
  batchId: string;
  requestId: string;
  identityKey: string;
  decisionKind: 'question' | 'text_question' | 'child_question';
  mode: 'auto_settled' | 'batch_user';
  projectId: string;
  project: string;
  workItemId: string;
  stageId: string;
  title: string;
  attempt: number;
  topicKey?: string;
  answerPreview: string;
  sourceQuote: string;
  status: 'delivered' | 'skipped_stale' | 'skipped_unauthorized' | 'no_slot' | 'failed';
  reason: string;
  inputSeq?: number;
  createdAt: string;
}

export interface StewardSettledAnswerRecord {
  id: string;
  mandateId: string;
  mandateRevision: number;
  topicKey: string;
  questionSummary: string;
  answerText: string;
  sourceKind: 'contract' | 'user_answer';
  sourceQuote: string;
  createdAt: string;
}

export interface StewardDecisionsResponse {
  hostId: string;
  settingsVersion: number;
  checkedAt: string;
  partial: boolean;
  incompleteWorkItemIds?: string[];
  items: StewardDecisionItem[];
  questionGroups: StewardQuestionGroup[];
  recentDeliveries: StewardDecisionDelivery[];
}

export interface StewardDecisionActResponse {
  ok: true;
  identityKey: string;
  kind: StewardDecisionKind;
  persistent: boolean;
  acknowledged: boolean;
  queued?: boolean;
  seq?: number;
  settledSaved?: boolean;
}

export interface StewardDecisionBatchResponse {
  batchId: string;
  requestId: string;
  acknowledged: boolean;
  replayed?: boolean;
  results: StewardDecisionDelivery[];
}

// ── ST-07：缺项定向补证与有上限自动返工 ───────────────────────────────────────────────

export type StewardReworkState =
  | 'idle'
  | 'needs_verification'
  | 'reworking'
  | 'ready_for_accept'
  | 'stopped_same_failure'
  | 'stopped_max_attempts'
  | 'blocked';

export type StewardReworkBlockedReason =
  | ''
  | 'mandate_inactive'
  | 'already_closed'
  | 'session_busy'
  | 'session_parked'
  | 'session_leaving'
  | 'goal_active'
  | 'followup_queue_pending'
  | 'pending_decision'
  | 'active_delegations'
  | 'pending_delegation_delivery'
  | 'plan_approval'
  | 'user_busy'
  | 'verification_running'
  | 'queue_paused'
  | 'no_slot'
  | 'subjective'
  | 'check_changed'
  | 'in_process'
  | 'nested_repo'
  | 'artifact_error'
  | 'no_check'
  | 'unverified_gap';

export const StewardReworkTriggerSchema = z.object({
  requestId: identifier.regex(/^[^\0]+$/),
  epoch: version,
  revision: version,
  maxAttempts: z.number().int().min(1).max(2).optional(),
}).strict().meta({ id: 'StewardReworkTrigger' });
export type StewardReworkTrigger = z.infer<typeof StewardReworkTriggerSchema>;

export const StewardReworkFollowUpSchema = z.object({
  requestId: identifier.regex(/^[^\0]+$/),
  version,
  sourceWorkItemId: identifier,
  instruction: z.string().trim().min(1).max(4000),
}).strict().meta({ id: 'StewardReworkFollowUp' });
export type StewardReworkFollowUp = z.infer<typeof StewardReworkFollowUpSchema>;

export interface StewardReworkAttemptRecord {
  id: string;
  mandateId: string;
  mandateRevision: number;
  epoch: number;
  attempt: number;
  roundNumber: number;
  attemptIndex: number;
  maxAttempts: number;
  actionKey: string;
  clientMessageId: string;
  mode: 'supplement_evidence' | 'fix';
  targetSummary: string;
  targetRequirements: string[];
  preservedConstraints: string[];
  failureFingerprint: string;
  evidenceFingerprint: string;
  artifactVersion: string;
  state: 'pending' | 'sent' | 'settled' | 'cancelled' | 'failed';
  inputSeq?: number;
  settledRoundNumber?: number;
  settledArtifactVersion?: string;
  error?: string;
  createdAt: string;
  updatedAt: string;
}

export interface StewardReworkSummary {
  status: StewardReworkState;
  blockedReason?: StewardReworkBlockedReason;
  usedAttempts: number;
  maxAttempts: number;
  remainingGaps: string[];
  recommendation: string;
  updatedAt: string;
}

export interface StewardReworkView {
  mandateId: string;
  mandateRevision: number;
  mandateEpoch: number;
  status: StewardReworkState;
  blockedReason?: StewardReworkBlockedReason;
  usedAttempts: number;
  maxAttempts: number;
  canTrigger: boolean;
  nextMode?: 'supplement_evidence' | 'fix';
  remainingGaps: string[];
  attemptedActions: StewardReworkAttemptRecord[];
  recommendation: string;
  activeSlot?: {
    workItemId: string;
    state: 'reserved' | 'active';
    actionKey: string;
    acquiredAt: string;
    activatedAt?: string;
  };
  artifactVersion?: string;
  updatedAt: string;
}

export interface StewardReworkTriggerResult {
  dispatched: boolean;
  replayed?: boolean;
  view: StewardReworkView;
  rework?: StewardReworkAttemptRecord;
}

export type StewardAcceptOutcome =
  | 'pending'
  | 'accepted'
  | 'completed'
  | 'human_accepted'
  | 'blocked'
  | 'failed'
  | 'cancelled';

export type StewardAcceptBlockedReason =
  | 'accept_not_authorized'
  | 'mandate_inactive'
  | 'user_busy'
  | 'already_closed'
  | 'human_accepted'
  | 'session_leaving'
  | 'retire_pending'
  | 'worktree_unloaded'
  | 'session_busy'
  | 'goal_active'
  | 'pending_decision'
  | 'followup_queue_pending'
  | 'active_delegations'
  | 'pending_delegation_delivery'
  | 'plan_approval'
  | 'delivery_gap'
  | 'rework_in_flight'
  | 'cannot_accept_yet'
  | 'not_verified'
  | 'in_process_only'
  | 'subjective_requires_human'
  | 'check_changed'
  | 'no_check'
  | 'nested_repo'
  | 'artifact_error'
  | 'missing_artifact'
  | 'version_drift'
  | 'directive_blocked';

export const StewardAcceptTriggerSchema = z.object({
  requestId: identifier.regex(/^[^\0]+$/),
  epoch: version,
  revision: version,
}).strict().meta({ id: 'StewardAcceptTrigger' });
export type StewardAcceptTrigger = z.infer<typeof StewardAcceptTriggerSchema>;

export interface StewardPreservedSummary {
  workItemId: string;
  stageId: string;
  title: string;
  projectId: string;
  projectName: string;
  attempt: number;
  roundNumber: number;
  mandateRevision: number;
  mandateEpoch: number;
  worktreeLabel: string;
  workspaceMode: string;
  artifactVersion: string;
  workspaceTree: string;
  conclusion: string;
  files: Array<{ status: string; path: string; additions: number; deletions: number }>;
  stat: string;
  truncated: boolean;
  requirements: Array<{ label: string; kind: 'objective' | 'subjective'; status: string; detail: string }>;
  evidenceIds: string[];
  evidenceHashes: Record<string, string>;
  preservedAt: string;
}

export interface StewardAcceptanceRecord {
  id: string;
  mandateId: string;
  projectId: string;
  workItemId: string;
  stageId: string;
  attempt: number;
  roundNumber: number;
  mandateEpoch: number;
  mandateRevision: number;
  actionKey: string;
  actor: 'steward' | 'human' | 'external';
  outcome: StewardAcceptOutcome;
  artifactVersion: string;
  evidenceIds: string[];
  preservedSummary?: StewardPreservedSummary;
  blockedReason?: string;
  error?: string;
  createdAt: string;
  updatedAt: string;
  completedAt?: string;
}

export interface StewardAutoActionStats {
  autoAnswered: number;
  autoReworked: number;
  autoAccepted: number;
  acceptingInFlight: number;
  scopeNote: string;
}

export interface StewardAcceptanceView {
  mandateId: string;
  mandateRevision: number;
  mandateEpoch: number;
  mandateState: 'tracking' | 'paused' | 'released';
  projectAuthorized: boolean;
  canAccept: boolean;
  status: 'eligible' | 'accepting' | 'completed' | 'human_accepted' | 'blocked' | 'failed';
  blockedReason?: StewardAcceptBlockedReason;
  detail: string;
  latest?: StewardAcceptanceRecord;
  history: StewardAcceptanceRecord[];
  stats: StewardAutoActionStats;
  checkedAt: string;
}

export interface StewardAcceptanceTriggerResult {
  accepted: boolean;
  completed: boolean;
  replayed?: boolean;
  record?: StewardAcceptanceRecord;
  view: StewardAcceptanceView;
}

export type StewardMemoryScope = 'project' | 'mandate' | 'personal';
export type StewardMemoryKind = 'decision' | 'correction' | 'preference' | 'constraint';
export type StewardMemoryStatus = 'discussion' | 'example' | 'confirmed' | 'rejected' | 'superseded';

export const StewardMemoryCreateSchema = z.object({
  scope: z.enum(['project', 'mandate', 'personal']),
  kind: z.enum(['decision', 'correction', 'preference', 'constraint']),
  status: z.enum(['discussion', 'example', 'confirmed', 'rejected', 'superseded']).optional(),
  projectId: identifier.optional(),
  mandateId: identifier.optional(),
  title: z.string().trim().min(1).max(200),
  content: z.string().trim().min(1).max(1200),
  sourceLabel: z.string().trim().min(1).max(200),
  sourceWorkItemId: identifier.optional(),
  sharedEnabled: z.boolean().optional(),
  expiresAt: z.string().trim().min(1).max(64).optional(),
  /** 明确标注是否来自重复导入管道（命中墓碑时自动跳过防复活；人工手动新建默认允许） */
  fromImport: z.boolean().optional(),
}).strict().meta({ id: 'StewardMemoryCreate' });
export type StewardMemoryCreate = z.infer<typeof StewardMemoryCreateSchema>;

export const StewardMemoryPatchSchema = z.object({
  version,
  title: z.string().trim().min(1).max(200).optional(),
  content: z.string().trim().min(1).max(1200).optional(),
  sourceLabel: z.string().trim().min(1).max(200).optional(),
  status: z.enum(['discussion', 'example', 'confirmed', 'rejected', 'superseded']).optional(),
  /** 从 discussion/example/rejected 升格为 confirmed 时必须显式传 confirmAction: true 防误生效 */
  confirmAction: z.boolean().optional(),
  sharedEnabled: z.boolean().optional(),
  expiresAt: z.string().trim().min(1).max(64).nullable().optional(),
}).strict().refine(p => Object.keys(p).length > 1, '请至少修改一项记忆字段').meta({ id: 'StewardMemoryPatch' });
export type StewardMemoryPatch = z.infer<typeof StewardMemoryPatchSchema>;

export const StewardMemoryPreviewSchema = z.object({
  projectId: identifier,
  hostId: identifier.optional(),
  engine: z.string().trim().min(1).max(64).optional(),
  mandateId: identifier.optional(),
  goalMode: z.boolean().optional(),
  origin: z.enum(['local_admin', 'device', 'remote_admin']).optional(),
}).strict().meta({ id: 'StewardMemoryPreview' });
export type StewardMemoryPreview = z.infer<typeof StewardMemoryPreviewSchema>;

export interface StewardMemoryRecord {
  id: string;
  version: number;
  hostId: string;
  scope: StewardMemoryScope;
  kind: StewardMemoryKind;
  status: StewardMemoryStatus;
  projectId?: string;
  mandateId?: string;
  title: string;
  content: string;
  sourceLabel: string;
  sourceWorkItemId?: string;
  sharedEnabled: boolean;
  expiresAt?: string;
  supersededBy?: string;
  createdAt: string;
  updatedAt: string;
}

export interface StewardMemoryPreviewItem {
  id: string;
  scope: StewardMemoryScope;
  kind: StewardMemoryKind;
  title: string;
  content: string;
  sourceLabel: string;
}

export interface StewardMemoryPreviewResult {
  hostId: string;
  projectId: string;
  injected: boolean;
  skippedReason?: 'steward_disabled' | 'host_mismatch' | 'non_local_admin' | 'project_not_readable' | 'directory_mismatch' | 'goal_mode' | 'no_matching_memories';
  items: StewardMemoryPreviewItem[];
  promptBlock: string;
  charCount: number;
  byteCount: number;
  truncated: boolean;
}

// ==================== ST-09：成果审阅、样例与局部对比 ====================

export const STEWARD_RESULT_ANCHOR_RE = /^[a-zA-Z0-9._:-]{1,128}$/;

export type StewardResultKind = 'sample' | 'deliverable';
export type StewardResultFeedbackAction = 'revise' | 'keep';
export type StewardResultFeedbackDeliveryStatus =
  | 'not_applicable'
  | 'pending'
  | 'sent'
  | 'settled'
  | 'blocked'
  | 'cancelled'
  | 'failed';

export const StewardResultItemInputSchema = z.object({
  anchorId: z.string().trim().regex(STEWARD_RESULT_ANCHOR_RE, '锚点标识格式无效'),
  title: z.string().trim().min(1).max(160),
  subtitle: z.string().trim().max(240).optional(),
  statusLabel: z.string().trim().max(64).optional(),
  /** 可比属性键值（如 lineHeight / statusDot / badgeSize），供服务端确定性重算局部变化与意外回归 */
  attributes: z.record(z.string().trim().min(1).max(48), z.string().trim().max(160)).optional(),
}).strict().meta({ id: 'StewardResultItemInput' });
export type StewardResultItemInput = z.infer<typeof StewardResultItemInputSchema>;

export const StewardResultPreviewRefInputSchema = z.object({
  refId: z.string().trim().regex(STEWARD_RESULT_ANCHOR_RE, '预览引用标识无效'),
  kind: z.enum(['static_html', 'local_url', 'image']),
  label: z.string().trim().min(1).max(120),
  relPath: z.string().trim().min(1).max(300).optional(),
  url: z.string().trim().min(1).max(500).optional(),
}).strict().meta({ id: 'StewardResultPreviewRefInput' });
export type StewardResultPreviewRefInput = z.infer<typeof StewardResultPreviewRefInputSchema>;

export const StewardResultPublishSchema = z.object({
  kind: z.enum(['sample', 'deliverable']),
  title: z.string().trim().min(1).max(200),
  summary: z.string().trim().max(2000).default(''),
  baseResultId: identifier.optional(),
  expectedArtifactVersion: z.string().trim().min(1).max(128).optional(),
  /** 本次反馈所针对的目标锚点或属性键（如 ['statusDot']），供服务端标明范围外的意外回归 */
  intendedTargets: z.array(z.string().trim().min(1).max(128)).max(32).optional(),
  items: z.array(StewardResultItemInputSchema).min(1).max(200),
  previewRefs: z.array(StewardResultPreviewRefInputSchema).max(12).optional(),
}).strict().meta({ id: 'StewardResultPublish' });
export type StewardResultPublish = z.infer<typeof StewardResultPublishSchema>;

export const StewardResultFeedbackSchema = z.object({
  requestId: identifier,
  hostId: identifier.optional(),
  epoch: z.number().int().positive(),
  mandateRevision: z.number().int().positive(),
  expectedArtifactVersion: z.string().trim().min(1).max(128),
  action: z.enum(['revise', 'keep']),
  anchorId: z.string().trim().regex(STEWARD_RESULT_ANCHOR_RE).optional(),
  anchorLabel: z.string().trim().max(160).optional(),
  feedbackText: z.string().trim().max(2000).optional(),
  clientMessageId: z.string().trim().min(1).max(128).optional(),
}).strict().meta({ id: 'StewardResultFeedback' });
export type StewardResultFeedback = z.infer<typeof StewardResultFeedbackSchema>;

export const StewardResultDirectFeedbackSchema = z.object({
  requestId: identifier,
  hostId: identifier,
  expectedResultId: identifier,
  expectedArtifactVersion: z.string().trim().min(1).max(128),
  expectedMandateEpoch: z.number().int().positive(),
  expectedMandateRevision: z.number().int().positive(),
  anchorId: z.string().trim().regex(STEWARD_RESULT_ANCHOR_RE).optional(),
  anchorLabel: z.string().trim().max(160).optional(),
  text: z.string().trim().min(1).max(2000),
  targetProjectId: identifier.optional(),
  askModel: z.boolean().optional(),
  directDispatch: z.boolean().optional(),
  clientMessageId: z.string().trim().min(1).max(128).optional(),
}).strict().meta({ id: 'StewardResultDirectFeedback' });
export type StewardResultDirectFeedback = z.infer<typeof StewardResultDirectFeedbackSchema>;

export interface StewardResultChange {
  anchorId: string;
  kind: 'added' | 'removed' | 'modified';
  fields: string[];
  detail: string;
}

export interface StewardResultRegression {
  anchorId: string;
  baselineResultId: string;
  baselineSeq: number;
  baselineKind: 'previous' | 'last_kept';
  field: string;
  expectedValue: string;
  actualValue: string;
  detail: string;
}

export interface StewardResultPreviewRef {
  refId: string;
  kind: 'static_html' | 'local_url' | 'image';
  label: string;
  available: boolean;
  reason?: string;
  sha256?: string;
  url?: string;
  sandboxNotice?: string;
}

export interface StewardResultFeedbackRecord {
  id: string;
  hostId: string;
  mandateId: string;
  projectId: string;
  resultId: string;
  resultSeq: number;
  artifactVersion: string;
  baseResultId?: string;
  baseArtifactVersion?: string;
  anchorId?: string;
  anchorLabel: string;
  action: StewardResultFeedbackAction;
  feedbackText: string;
  deliveryStatus: StewardResultFeedbackDeliveryStatus;
  inputSeq?: number;
  error?: string;
  createdAt: string;
  updatedAt: string;
}

export interface StewardResultRecord {
  id: string;
  hostId: string;
  mandateId: string;
  projectId: string;
  projectName: string;
  workItemId: string;
  stageId: string;
  attempt: number;
  roundNumber: number;
  mandateEpoch: number;
  mandateRevision: number;
  resultSeq: number;
  kind: StewardResultKind;
  title: string;
  summary: string;
  artifactVersion: string;
  workspaceTree: string;
  ignoredNotice: string;
  baseResultId?: string;
  baseArtifactVersion?: string;
  keptAgainstResultId?: string;
  isLatest: boolean;
  keptByFeedbackId?: string;
  items: StewardResultItemInput[];
  changes: StewardResultChange[];
  regressions: StewardResultRegression[];
  previewRefs: StewardResultPreviewRef[];
  feedbacks: StewardResultFeedbackRecord[];
  createdAt: string;
}

export interface StewardResultPreviewRefContent {
  refId: string;
  resultId: string;
  kind: 'static_html' | 'local_url' | 'image';
  label: string;
  artifactVersion: string;
  available: boolean;
  reason?: string;
  mimeType?: string;
  content?: string;
  url?: string;
  sandboxNotice: string;
}

export interface StewardResultFeedbackResponse {
  ok: boolean;
  replayed?: boolean;
  acknowledged: boolean;
  record: StewardResultFeedbackRecord;
  result: StewardResultRecord;
}

// ==================== ST-11：安静不等于失联（事件游标、降级健康、专注窗口与分通道去重） ====================

export type StewardAttentionHealthStatus =
  | 'ok'
  | 'model_failed'
  | 'quota_exhausted'
  | 'sleep_recovered'
  | 'stale';

export const StewardAttentionFocusPatchSchema = z.object({
  hostId: identifier,
  version: version,
  focusUntil: z.string().trim().min(1).max(64).nullable(),
  focusReason: z.string().trim().max(160).optional(),
}).strict().meta({ id: 'StewardAttentionFocusPatch' });
export type StewardAttentionFocusPatch = z.infer<typeof StewardAttentionFocusPatchSchema>;

export const StewardAttentionReconcileSchema = z.object({
  reason: z.enum(['manual', 'sleep', 'startup']).optional(),
  force: z.boolean().optional(),
}).strict().meta({ id: 'StewardAttentionReconcile' });
export type StewardAttentionReconcile = z.infer<typeof StewardAttentionReconcileSchema>;

export interface StewardAttentionUrgentItem {
  dedupKey: string;
  workItemId: string;
  stageId?: string;
  projectId: string;
  projectName: string;
  title: string;
  kind: string;
  summary: string;
  seenOnSteward: boolean;
  takeoverWorkItemId: string;
}

export interface StewardAttentionSnapshot {
  hostId: string;
  version: number;
  enabled: boolean;
  lastEventSeq: number;
  latestEventSeq: number;
  lastCheckedAt: string;
  healthStatus: StewardAttentionHealthStatus;
  healthDetail: string;
  takeoverPath: {
    label: string;
    action: 'reconcile' | 'open_sessions' | 'local_only' | 'open_session';
    workItemId?: string;
  };
  focus: {
    active: boolean;
    until: string | null;
    reason: string;
  };
  activeManagedWorkItemIds: string[];
  urgentItems: StewardAttentionUrgentItem[];
  waitableCount: number;
  approvalCount: number;
  stewardSeenKeys: string[];
  metrics: {
    reconcileCount: number;
    processedEvents: number;
    batchesDrained: number;
    modelCalls: number;
    gapRecoveries: number;
    aheadRecoveries: number;
    sleepRecoveries: number;
  };
}

// ============================================================================
// ST-13：可追溯的历史学习与遗忘
// ============================================================================

export type StewardLearningSourceKind = 'session' | 'doc' | 'code_change' | 'feedback';
export type StewardLearningStatus = 'proposed' | 'confirmed' | 'rejected' | 'superseded' | 'expired';

export const StewardLearningConfigPatchSchema = z.object({
  version: version,
  enabled: z.boolean().optional(),
  projectIds: projects.optional(),
  dailyItemBudget: z.number().int().min(1).max(500).optional(),
  dailyCharBudget: z.number().int().min(1_000).max(1_000_000).optional(),
}).strict().refine(p => Object.keys(p).length > 1, '请选择要修改的学习配置').meta({ id: 'StewardLearningConfigPatch' });
export type StewardLearningConfigPatch = z.infer<typeof StewardLearningConfigPatchSchema>;

export const StewardLearningScanSchema = z.object({
  projectId: identifier.optional(),
  sources: z.array(z.enum(['session', 'doc', 'code_change', 'feedback'])).min(1).max(4).optional(),
  maxItems: z.number().int().min(1).max(100).optional(),
}).strict().meta({ id: 'StewardLearningScan' });
export type StewardLearningScan = z.infer<typeof StewardLearningScanSchema>;

export const StewardLearningIngestSchema = z.object({
  projectId: identifier,
  sourceKind: z.enum(['session', 'doc', 'code_change', 'feedback']),
  sourceId: z.string().trim().min(1).max(260),
  sourceVersion: z.string().trim().min(1).max(128),
  sourceLabel: z.string().trim().min(1).max(160),
  sourceExcerpt: z.string().trim().max(4000).optional(),
  topicKey: z.string().trim().min(1).max(120),
  scope: z.enum(['project', 'personal']).optional(),
  status: z.enum(['proposed', 'confirmed', 'rejected']).optional(),
  title: z.string().trim().min(1).max(160),
  summary: z.string().trim().min(1).max(1200),
  expiresAt: z.string().trim().min(1).max(64).nullable().optional(),
}).strict().meta({ id: 'StewardLearningIngest' });
export type StewardLearningIngest = z.infer<typeof StewardLearningIngestSchema>;

export const StewardLearningItemPatchSchema = z.object({
  action: z.enum(['confirm', 'reject', 'correct', 'withdraw', 'expire']),
  title: z.string().trim().min(1).max(160).optional(),
  summary: z.string().trim().min(1).max(1200).optional(),
  expiresAt: z.string().trim().min(1).max(64).nullable().optional(),
  promoteToMemory: z.boolean().optional(),
}).strict().meta({ id: 'StewardLearningItemPatch' });
export type StewardLearningItemPatch = z.infer<typeof StewardLearningItemPatchSchema>;

export const StewardLearningForgetSourceSchema = z.object({
  projectId: identifier,
  sourceKind: z.enum(['session', 'doc', 'code_change', 'feedback']),
  sourceId: z.string().trim().min(1).max(260),
  reason: z.string().trim().max(160).optional(),
}).strict().meta({ id: 'StewardLearningForgetSource' });
export type StewardLearningForgetSource = z.infer<typeof StewardLearningForgetSourceSchema>;

export const StewardLearningRecallSchema = z.object({
  projectId: identifier,
  query: z.string().trim().min(1).max(500),
  includeProposed: z.boolean().optional(),
  includeRawExcerpt: z.boolean().optional(),
  limit: z.number().int().min(1).max(20).optional(),
}).strict().meta({ id: 'StewardLearningRecall' });
export type StewardLearningRecall = z.infer<typeof StewardLearningRecallSchema>;

export interface StewardLearningConfig {
  hostId: string;
  version: number;
  enabled: boolean;
  projectIds: string[];
  dailyItemBudget: number;
  dailyCharBudget: number;
  updatedAt: string;
}

export interface StewardLearningCursor {
  projectId: string;
  sourceKind: StewardLearningSourceKind;
  cursorValue: string;
  itemsProcessed: number;
  lastItemId: string;
  updatedAt: string;
}

export interface StewardLearningItem {
  id: string;
  hostId: string;
  projectId: string;
  sourceKind: StewardLearningSourceKind;
  sourceId: string;
  sourceVersion: string;
  sourceLabel: string;
  sourceExcerpt?: string;
  topicKey: string;
  scope: 'project' | 'personal';
  status: StewardLearningStatus;
  title: string;
  summary: string;
  conflictsWith: string[];
  supersededBy?: string;
  promotedMemoryId?: string;
  expiresAt?: string;
  learnedAt: string;
  updatedAt: string;
}

export interface StewardLearningState {
  hostId: string;
  dreamIndependent: true;
  config: StewardLearningConfig;
  todayUsage: {
    day: string;
    itemsScanned: number;
    charsScanned: number;
    runsCount: number;
    dailyItemBudget: number;
    dailyCharBudget: number;
  };
  cursors: StewardLearningCursor[];
  items: StewardLearningItem[];
  tombstonesCount: number;
}

export interface StewardLearningRecallResult {
  hostId: string;
  projectId: string;
  query: string;
  canAuthorizeDispatch: false;
  cacheHit: boolean;
  effective: StewardLearningItem[];
  rejectedOrSupersededCount: number;
  citations: Array<{
    itemId: string;
    title: string;
    status: StewardLearningStatus;
    sourceKind: StewardLearningSourceKind;
    sourceId: string;
    sourceVersion: string;
    sourceLabel: string;
    excerpt?: string;
  }>;
}

// ============================================================================
// ST-14：一次纠偏，多项工作各自落地
// ============================================================================

export type StewardWorkKind = 'stability' | 'new_feature' | 'design' | 'refactor' | 'other';
export type StewardDirectiveStatus = 'active' | 'paused' | 'revoked' | 'expired';
export type StewardDirectiveDeliveryStatus =
  | 'pending'
  | 'applied'
  | 'blocked_target'
  | 'skipped_unaffected'
  | 'skipped_human_owned'
  | 'needs_human'
  | 'failed'
  | 'superseded';

export const StewardDirectiveCreateSchema = z.object({
  requestId: identifier.regex(/^[^\0]+$/),
  projectId: identifier,
  rawText: z.string().trim().min(1).max(2000),
  scopeSummary: z.string().trim().min(1).max(240).optional(),
  allowedWorkKinds: z.array(z.enum(['stability', 'new_feature', 'design', 'refactor', 'other'])).max(5).optional(),
  blockedWorkKinds: z.array(z.enum(['stability', 'new_feature', 'design', 'refactor', 'other'])).max(5).optional(),
  expiresAt: z.string().trim().min(1).max(64).nullable().optional(),
}).strict().meta({ id: 'StewardDirectiveCreate' });
export type StewardDirectiveCreate = z.infer<typeof StewardDirectiveCreateSchema>;

export const StewardDirectivePatchSchema = z.object({
  version: version,
  action: z.enum(['revise', 'pause', 'resume', 'revoke']),
  rawText: z.string().trim().min(1).max(2000).optional(),
  scopeSummary: z.string().trim().min(1).max(240).optional(),
  allowedWorkKinds: z.array(z.enum(['stability', 'new_feature', 'design', 'refactor', 'other'])).max(5).optional(),
  blockedWorkKinds: z.array(z.enum(['stability', 'new_feature', 'design', 'refactor', 'other'])).max(5).optional(),
  expiresAt: z.string().trim().min(1).max(64).nullable().optional(),
}).strict().meta({ id: 'StewardDirectivePatch' });
export type StewardDirectivePatch = z.infer<typeof StewardDirectivePatchSchema>;

export const StewardDirectiveApplySchema = z.object({
  expectedVersion: version.optional(),
}).strict().meta({ id: 'StewardDirectiveApply' });
export type StewardDirectiveApply = z.infer<typeof StewardDirectiveApplySchema>;

export interface StewardDirectiveTargetRecord {
  id: string;
  directiveId: string;
  directiveVersion: number;
  projectId: string;
  targetKind: 'mandate' | 'dispatch';
  targetId: string;
  workItemId?: string;
  stageId?: string;
  mandateEpoch?: number;
  workKind: StewardWorkKind;
  impact: 'affected_block' | 'affected_notify' | 'unaffected';
  deliveryStatus: StewardDirectiveDeliveryStatus;
  clientMessageId: string;
  detail: string;
  updatedAt: string;
}

export interface StewardDirectiveRecord {
  id: string;
  hostId: string;
  projectId: string;
  requestId: string;
  version: number;
  status: StewardDirectiveStatus;
  rawText: string;
  scopeSummary: string;
  allowedWorkKinds: StewardWorkKind[];
  blockedWorkKinds: StewardWorkKind[];
  expiresAt?: string;
  createdAt: string;
  updatedAt: string;
  targets: StewardDirectiveTargetRecord[];
  counts: {
    applied: number;
    pending: number;
    needsHuman: number;
    skippedUnaffected: number;
    skippedHumanOwned: number;
    failed: number;
  };
}

// ============================================================================
// ST-15：把人的判断容量计入调度
// ============================================================================

export type StewardCapacityVerificationMode = 'auto_verifiable' | 'subjective_sample';
export type StewardCapacityUnknownQuotaBehavior = 'conservative' | 'pause';
export type StewardCapacityQuotaState = 'available' | 'low' | 'exhausted' | 'unavailable' | 'unknown';
export type StewardCapacityItemState =
  | 'pending'
  | 'admitted'
  | 'admitted_pilot'
  | 'deferred_sample'
  | 'deferred_wip'
  | 'deferred_manual'
  | 'deferred_budget'
  | 'deferred_quota'
  | 'deferred_paused'
  | 'released'
  | 'cancelled'
  | 'reused';

export const StewardCapacityPolicyPatchSchema = z.object({
  version: version,
  paused: z.boolean().optional(),
  maxGlobalActive: z.number().int().min(1).max(20).optional(),
  maxProjectActive: z.number().int().min(1).max(10).optional(),
  maxPendingHumanDecisions: z.number().int().min(1).max(50).optional(),
  maxPendingSubjectiveReviews: z.number().int().min(1).max(20).optional(),
  reserveSlotsForManual: z.number().int().min(0).max(5).optional(),
  dailyDispatchBudget: z.number().int().min(1).max(200).optional(),
  maxRetriesPerGoal: z.number().int().min(0).max(10).optional(),
  unknownQuotaBehavior: z.enum(['conservative', 'pause']).optional(),
}).strict().refine(p => Object.keys(p).length > 1, '请选择要修改的容量调度策略').meta({ id: 'StewardCapacityPolicyPatch' });
export type StewardCapacityPolicyPatch = z.infer<typeof StewardCapacityPolicyPatchSchema>;

export const StewardCapacityRuntimeSignalsSchema = z.object({
  manualSessionsActive: z.number().int().min(0).max(50).optional(),
  pendingHumanDecisions: z.number().int().min(0).max(200).optional(),
  pendingSubjectiveReviews: z.number().int().min(0).max(200).optional(),
  dailyDispatchesUsed: z.number().int().min(0).max(1000).optional(),
  quotaState: z.enum(['available', 'low', 'exhausted', 'unavailable', 'unknown']).optional(),
  unavailableRoutes: z.array(z.string().trim().min(1).max(120)).max(20).optional(),
}).strict().optional();
export type StewardCapacityRuntimeSignals = z.infer<typeof StewardCapacityRuntimeSignalsSchema>;

export const StewardCapacityEnqueueSchema = z.object({
  actionKey: identifier.regex(/^[^\0]+$/),
  projectId: identifier,
  title: z.string().trim().min(1).max(160),
  goal: z.string().trim().min(1).max(2000),
  scopeKey: z.string().trim().min(1).max(160).optional(),
  styleGroupKey: z.string().trim().max(120).optional(),
  verificationMode: z.enum(['auto_verifiable', 'subjective_sample']).optional(),
  priorityRank: z.number().int().min(0).max(100).optional(),
  explicitUserPriority: z.boolean().optional(),
  urgent: z.boolean().optional(),
  retryCount: z.number().int().min(0).max(20).optional(),
  signals: StewardCapacityRuntimeSignalsSchema,
}).strict().meta({ id: 'StewardCapacityEnqueue' });
export type StewardCapacityEnqueue = z.infer<typeof StewardCapacityEnqueueSchema>;

export const StewardCapacityReleaseSchema = z.object({
  actionKey: identifier.regex(/^[^\0]+$/).optional(),
  outcome: z.enum(['released', 'cancelled']).optional(),
  styleConfirmed: z.boolean().optional(),
  signals: StewardCapacityRuntimeSignalsSchema,
}).strict().meta({ id: 'StewardCapacityRelease' });
export type StewardCapacityRelease = z.infer<typeof StewardCapacityReleaseSchema>;

export const StewardCapacityCompareSchema = z.object({
  candidates: z.array(z.object({
    id: identifier,
    projectId: identifier,
    title: z.string().trim().min(1).max(160),
    goal: z.string().trim().min(1).max(2000),
    scopeKey: z.string().trim().min(1).max(160).optional(),
    styleGroupKey: z.string().trim().max(120).optional(),
    verificationMode: z.enum(['auto_verifiable', 'subjective_sample']).optional(),
    priorityRank: z.number().int().min(0).max(100).optional(),
    explicitUserPriority: z.boolean().optional(),
    urgent: z.boolean().optional(),
  }).strict()).min(1).max(60),
  signals: StewardCapacityRuntimeSignalsSchema,
}).strict().meta({ id: 'StewardCapacityCompare' });
export type StewardCapacityCompare = z.infer<typeof StewardCapacityCompareSchema>;

export interface StewardCapacityPolicy {
  hostId: string;
  version: number;
  paused: boolean;
  maxGlobalActive: number;
  maxProjectActive: number;
  maxPendingHumanDecisions: number;
  maxPendingSubjectiveReviews: number;
  reserveSlotsForManual: number;
  dailyDispatchBudget: number;
  maxRetriesPerGoal: number;
  unknownQuotaBehavior: StewardCapacityUnknownQuotaBehavior;
  updatedAt: string;
}

export interface StewardCapacityItem {
  id: string;
  hostId: string;
  projectId: string;
  actionKey: string;
  title: string;
  goal: string;
  scopeFingerprint: string;
  styleGroupKey: string;
  verificationMode: StewardCapacityVerificationMode;
  priorityRank: number;
  explicitUserPriority: boolean;
  urgent: boolean;
  state: StewardCapacityItemState;
  reason: string;
  reuseRef?: string;
  retryCount: number;
  createdAt: string;
  updatedAt: string;
}

export interface StewardCapacityState {
  hostId: string;
  policy: StewardCapacityPolicy;
  runtime: {
    globalActive: number;
    projectActive: Record<string, number>;
    manualSessionsActive: number;
    pendingHumanDecisions: number;
    pendingSubjectiveReviews: number;
    dailyDispatchesUsed: number;
    dailyDispatchBudget: number;
    quotaState: StewardCapacityQuotaState;
    quotaAssumedUnlimited: false;
    unavailableRoutes: string[];
  };
  queue: StewardCapacityItem[];
}

export interface StewardCapacityComparison {
  totalCandidates: number;
  unthrottled: {
    admittedCount: number;
    peakPendingHumanDecisions: number;
    peakPendingSubjectiveReviews: number;
    missedCommittedOrUrgent: number;
  };
  capacityAware: {
    admittedCount: number;
    pilotCount: number;
    deferredCount: number;
    reusedCount: number;
    peakPendingHumanDecisions: number;
    peakPendingSubjectiveReviews: number;
    missedCommittedOrUrgent: number;
    humanBacklogReducedBy: number;
  };
}

// ============================================================================
// ST-16：长期托管，但不为了忙而制造工作
// ============================================================================

export type StewardCharterState = 'active' | 'paused' | 'revoked' | 'expired';
export type StewardCharterEventKind =
  | 'idle_tick'
  | 'regression'
  | 'duplicate_work'
  | 'out_of_scope_opportunity'
  | 'manual_session_event'
  | 'goal_completed';
export type StewardCharterDecision =
  | 'dispatched'
  | 'suggest_reuse'
  | 'suggest_only'
  | 'dedup_skip'
  | 'noop'
  | 'skipped_manual_session'
  | 'blocked_budget'
  | 'blocked_directive'
  | 'blocked_capacity'
  | 'blocked_expired'
  | 'blocked_revoked'
  | 'blocked_paused'
  | 'blocked_active_cap';

export const StewardCharterCreateSchema = z.object({
  projectId: identifier,
  scopeSummary: z.string().trim().min(1).max(240),
  allowedWorkKinds: z.array(z.enum(['stability', 'new_feature', 'design', 'refactor', 'other'])).min(1).max(5).optional(),
  excludedWorkKinds: z.array(z.enum(['stability', 'new_feature', 'design', 'refactor', 'other'])).max(5).optional(),
  priority: z.number().int().min(0).max(100).optional(),
  maxDispatchesPerDay: z.number().int().min(1).max(50).optional(),
  maxActiveGoals: z.number().int().min(1).max(5).optional(),
  expiresAt: z.string().trim().min(1).max(64).nullable().optional(),
  exitConditions: z.array(z.string().trim().min(1).max(160)).max(10).optional(),
}).strict().meta({ id: 'StewardCharterCreate' });
export type StewardCharterCreate = z.infer<typeof StewardCharterCreateSchema>;

export const StewardCharterPatchSchema = z.object({
  version: version,
  action: z.enum(['update', 'pause', 'resume', 'revoke']),
  scopeSummary: z.string().trim().min(1).max(240).optional(),
  allowedWorkKinds: z.array(z.enum(['stability', 'new_feature', 'design', 'refactor', 'other'])).min(1).max(5).optional(),
  excludedWorkKinds: z.array(z.enum(['stability', 'new_feature', 'design', 'refactor', 'other'])).max(5).optional(),
  priority: z.number().int().min(0).max(100).optional(),
  maxDispatchesPerDay: z.number().int().min(1).max(50).optional(),
  maxActiveGoals: z.number().int().min(1).max(5).optional(),
  expiresAt: z.string().trim().min(1).max(64).nullable().optional(),
  exitConditions: z.array(z.string().trim().min(1).max(160)).max(10).optional(),
}).strict().meta({ id: 'StewardCharterPatch' });
export type StewardCharterPatch = z.infer<typeof StewardCharterPatchSchema>;

export const StewardCharterEventSchema = z.object({
  eventKey: identifier.regex(/^[^\0]+$/),
  eventKind: z.enum(['idle_tick', 'regression', 'duplicate_work', 'out_of_scope_opportunity', 'manual_session_event', 'goal_completed']),
  fingerprint: z.string().trim().max(200).optional(),
  title: z.string().trim().max(160).optional(),
  detail: z.string().trim().max(2000).optional(),
  workKind: z.enum(['stability', 'new_feature', 'design', 'refactor', 'other']).optional(),
  reuseRef: z.string().trim().max(200).optional(),
  requestedEngine: z.string().trim().max(64).optional(),
  critical: z.boolean().optional(),
}).strict().meta({ id: 'StewardCharterEvent' });
export type StewardCharterEvent = z.infer<typeof StewardCharterEventSchema>;

export const StewardCharterSuggestionPatchSchema = z.object({
  status: z.enum(['accepted', 'dismissed']),
}).strict().meta({ id: 'StewardCharterSuggestionPatch' });
export type StewardCharterSuggestionPatch = z.infer<typeof StewardCharterSuggestionPatchSchema>;

export interface StewardCharterEventRecord {
  id: string;
  charterId: string;
  projectId: string;
  eventKey: string;
  eventKind: StewardCharterEventKind;
  fingerprint: string;
  title: string;
  detail: string;
  decision: StewardCharterDecision;
  dispatchActionKey?: string;
  workItemId?: string;
  modelCalls: number;
  critical: boolean;
  createdAt: string;
}

export interface StewardCharterSuggestionRecord {
  id: string;
  charterId: string;
  projectId: string;
  eventKey: string;
  kind: 'reuse' | 'out_of_scope';
  title: string;
  detail: string;
  reuseRef?: string;
  status: 'open' | 'accepted' | 'dismissed';
  createdAt: string;
  updatedAt: string;
}

export interface StewardCharterMetrics {
  usefulProactive: number;
  meaninglessBusywork: number;
  missedCritical: number;
  extraDispatches: number;
  modelCalls: number;
  projectManagerSessions: 0;
  dispatchesToday: number;
  maxDispatchesPerDay: number;
}

export interface StewardCharterRecord {
  id: string;
  hostId: string;
  projectId: string;
  version: number;
  state: StewardCharterState;
  scopeSummary: string;
  allowedWorkKinds: StewardWorkKind[];
  excludedWorkKinds: StewardWorkKind[];
  priority: number;
  maxDispatchesPerDay: number;
  maxActiveGoals: number;
  expiresAt?: string;
  exitConditions: string[];
  createdAt: string;
  updatedAt: string;
  metrics: StewardCharterMetrics;
  recentEvents: StewardCharterEventRecord[];
  suggestions: StewardCharterSuggestionRecord[];
}

// ============================================================================
// ST-17：可选的跨端成果视图（受限设备 API 契约与桌面联动）
// ============================================================================

export type CompanionActorScope = 'local_admin' | 'remote_desktop' | 'mobile_cockpit';

export const StewardCompanionGrantPutSchema = z.object({
  deviceId: identifier,
  enabled: z.boolean(),
  allowedProjectIds: projects,
  allowDecisions: z.boolean().optional(),
  expectedVersion: version.optional(),
}).strict().meta({ id: 'StewardCompanionGrantPut' });
export type StewardCompanionGrantPut = z.infer<typeof StewardCompanionGrantPutSchema>;

export const CompanionResultDecideSchema = z.object({
  requestId: identifier.regex(/^[^\0]+$/),
  hostId: identifier,
  expectedResultSeq: z.number().int().positive(),
  expectedArtifactVersion: z.string().trim().min(1).max(128),
  expectedMandateEpoch: z.number().int().positive(),
  expectedMandateRevision: z.number().int().positive(),
  action: z.enum(['keep', 'revise']),
  anchorId: z.string().trim().regex(STEWARD_RESULT_ANCHOR_RE).optional(),
  feedbackText: z.string().trim().max(1000).optional(),
}).strict().meta({ id: 'CompanionResultDecide' });
export type CompanionResultDecide = z.infer<typeof CompanionResultDecideSchema>;

export interface StewardCompanionGrantRecord {
  deviceId: string;
  deviceName: string;
  platform: 'ios' | 'android' | 'macos' | 'other';
  scope: 'mobile_cockpit' | 'remote_desktop';
  enabled: boolean;
  allowedProjectIds: string[];
  allowDecisions: boolean;
  version: number;
  updatedAt?: string;
}

export interface CompanionResultDecisionRecord {
  id: string;
  resultId: string;
  resultSeq: number;
  artifactVersion: string;
  action: 'keep' | 'revise';
  actor: string;
  actorScope: CompanionActorScope;
  feedbackId?: string;
  status: 'applied' | 'superseded';
  createdAt: string;
}

export interface CompanionResultSummary {
  id: string;
  hostId: string;
  projectId: string;
  projectName: string;
  workItemId: string;
  mandateId: string;
  kind: StewardResultKind;
  resultSeq: number;
  title: string;
  summary: string;
  artifactVersion: string;
  mandateEpoch: number;
  mandateRevision: number;
  isLatest: boolean;
  actionable: boolean;
  allowDecisions: boolean;
  resolved?: {
    action: 'keep' | 'revise';
    actor: string;
    actorScope: CompanionActorScope;
    at: string;
  };
  itemCount: number;
  itemsPreview: Array<{
    anchorId: string;
    title: string;
    statusLabel?: string;
    changed: boolean;
    regression: boolean;
  }>;
  changedCount: number;
  regressionCount: number;
  hasPreview: boolean;
  nativeDecisionEntry: {
    decideEndpoint: string;
    deepLink: string;
    openPath: string;
  };
  createdAt: string;
}

export interface CompanionResultsResponse {
  hostId: string;
  actorScope: CompanionActorScope;
  allowedProjectIds: string[];
  allowDecisions: boolean;
  items: CompanionResultSummary[];
}

export interface CompanionResultDecideResponse {
  ok: boolean;
  replayed: boolean;
  decision: CompanionResultDecisionRecord;
  result: CompanionResultSummary;
}

export interface StewardCompanionGrantsView {
  hostId: string;
  grants: StewardCompanionGrantRecord[];
  recentDecisions: CompanionResultDecisionRecord[];
}
