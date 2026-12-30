/** 自主协作 v5：只决定本轮的协作强度，不授予路由、写入或外部操作权限。 */
import type { Route } from './collaboration-v3.js';
import type { CollaborationLifecycleState } from './collaboration-v4.js';
import type { SessionCollaborationPolicy } from './delegation.js';

const TIERS = ['L0', 'L1', 'L2', 'L3'] as const;
export type CollabTier = typeof TIERS[number];
export type CollabTaskKind = 'ops_git_deploy' | 'qa' | 'micro_edit' | 'feature' | 'refactor' | 'debug' | 'unknown';
export type CollabRuleActionKind = 'tier_floor' | 'tier_cap' | 'prefer_route' | 'avoid_route' | 'prompt_hint';
type Scope = 'global' | 'project';
type ChangedFiles = readonly (string | { path: string })[];
type RouteTarget = string | Partial<Pick<Route, 'agentId' | 'engine' | 'model' | 'accountId'>>;

export interface CollabBrainRule {
  id: string;
  scope: Scope;
  projectId?: string;
  source: 'seed' | 'dream' | 'user' | 'imported';
  status: 'active' | 'pinned' | 'deprecated' | 'deleted';
  taskKinds: readonly (CollabTaskKind | '*')[];
  pathPatterns?: readonly string[];
  actionKind: CollabRuleActionKind;
  actionPayload: Record<string, unknown>;
  summary: string;
  confidence: number;
  evidenceEpisodeIds?: readonly string[];
  hitCount?: number;
  positiveHits?: number;
  negativeHits?: number;
  lastHitAt?: string;
  createdAt?: string;
  updatedAt?: string;
}

export interface CollabRouteStat {
  statKey: string;
  scope: Scope;
  projectId?: string;
  taskKind: CollabTaskKind | '*';
  engine: string;
  model: string;
  accountId?: string;
  sampleCount: number;
  ewmaHitRate: number;
  ewmaReliability: number;
  ewmaLatencyMs: number;
  authBlockStreak: number;
  cooldownUntil?: string;
  updatedAt: string;
}

export interface RouterWeights {
  l2FileThreshold: number;
  l3FileThreshold: number;
  l2ModuleThreshold: number;
  l3ModuleThreshold: number;
  reworkThreshold: number;
  highRiskPathPatterns: readonly string[];
  ruleConfidenceFloor: number;
  maxRules: number;
  maxRuleChars: number;
}

export const DEFAULT_ROUTER_WEIGHTS: Readonly<RouterWeights> = Object.freeze({
  l2FileThreshold: 5, l3FileThreshold: 16, l2ModuleThreshold: 2, l3ModuleThreshold: 5,
  reworkThreshold: 2, highRiskPathPatterns: Object.freeze([]),
  ruleConfidenceFloor: 0.55, maxRules: 5, maxRuleChars: 1200,
});

const seed = { scope: 'global', source: 'seed', status: 'active', confidence: 1 } as const;
const priors: CollabBrainRule[] = [
  {
    ...seed, id: 'seed-direct', taskKinds: ['ops_git_deploy', 'qa'],
    actionKind: 'tier_cap', actionPayload: { tier: 'L0' },
    summary: '明确的 Git、PR、发布、部署命令和纯问答直接处理；外部操作仍按权限确认。',
  },
  {
    ...seed, id: 'seed-risk-review', taskKinds: ['feature', 'debug', 'refactor', 'unknown', 'micro_edit'],
    pathPatterns: ['**/db.ts', '**/migrations/**', '**/migration*', '**/auth.*', '**/auth/**',
      '**/permission*', '**/*safety*', '**/lock.*', '**/concurrency.*', '**/mutex.*', '**/executor.*', '**/*-executor.*'],
    actionKind: 'tier_floor', actionPayload: { tier: 'L2' },
    summary: '数据迁移、鉴权、安全与并发核心路径改动应做独立只读复核。',
  },
  {
    ...seed, id: 'seed-micro', taskKinds: ['micro_edit'],
    actionKind: 'tier_cap', actionPayload: { tier: 'L1' },
    summary: '单点文案、注释或样式微调优先独立完成。',
  },
];

// 召回结果包含规则引用；避免上层在记录命中次数时意外改写下一轮的出厂先验。
export const BUILTIN_SEED_RULES: readonly CollabBrainRule[] = Object.freeze(priors.map(rule => {
  Object.freeze(rule.taskKinds);
  Object.freeze(rule.pathPatterns);
  Object.freeze(rule.actionPayload);
  return Object.freeze(rule);
}));

export interface TurnRoutingFeatures {
  taskKind: CollabTaskKind;
  isExplicitOpsCommand: boolean;
  isPureQuestion: boolean;
  isMicroEdit: boolean;
  textLength: number;
  changedFilesCount: number;
  moduleCount: number;
  touchedHighRiskAreas: string[];
  crossModule: boolean;
  largeScope: boolean;
  reworkCount: number;
  explicitNamedAgent: boolean;
  hasActiveUnfinishedLifecycle: boolean;
}

export interface TurnRoutingDecision {
  tier: CollabTier;
  features: TurnRoutingFeatures;
  manualOverride: boolean;
  fastPathExempt: boolean;
  exposeLifecycleTools: boolean;
  exposeDelegateTools: boolean;
  matchedRules: CollabBrainRule[];
  appliedRuleIds: string[];
  preferredRoutes: RouteTarget[];
  avoidedRoutes: RouteTarget[];
  promptHints: string[];
  reasons: string[];
}

function pathsOf(files: ChangedFiles = []): string[] {
  return [...new Set(files.map(f => (typeof f === 'string' ? f : f.path)
    .trim().replaceAll('\\', '/').replace(/^\.\//, '')).filter(Boolean))];
}

const OPS_CLAUSES = [
  /^git\s+(?:add|commit|push|pull|fetch|rebase|merge|checkout|switch|status|diff|tag|log)(?:\s+[-./:@\w#]+)*$/i,
  /^gh\s+pr\s+(?:create|merge|close|checkout|view)(?:\s+[-./:\w#]+)*$/i,
  /^(?:commit|push|pull|fetch|rebase|merge|ship(?:\s+it)?)(?:\s+(?:the\s+)?(?:changes|code|branch|to\s+(?:origin|main|master|github|gitlab)))?$/i,
  /^(?:create|open|submit|merge|close|push)\s+(?:(?:the|a)\s+)?(?:pr|mr|pull request|merge request)(?:\s*#?\d+)?$/i,
  /^(?:(?:pnpm|npm|yarn)\s+(?:run\s+)?)?(?:install|i|app:deploy|desktop:build|build|test|release|publish|deploy|redeploy|restart|rebuild)(?:\s+(?:to|the|app|core|service|server|staging|production|prod|dev|patch|minor|major|--push|--frozen-lockfile|v?\d+(?:\.\d+)*))*$/i,
  /^(?:提交|推送|拉取|合并)(?:一下)?(?:全部|当前|本次|这些|所有|本地|远端|远程)?的?(?:改动|变更|代码|分支|提交|修改)?(?:推送)?\s*(?:(?:到|至|入)\s*(?:远端|远程|[-./\w]+)(?:分支)?)?$/i,
  /^(?:提交推送|提交|推送|合并|创建|新建|发起|推|开|提|合|发)(?:一下|个)?\s*(?:pr|mr|pull request|合并请求|版|新版本)\s*#?\d*$/i,
  /^(?:把|将)(?:当前|已有|现有|本次|全部|所有)?(?:改动|修改|变更|代码)(?:提交|推送)(?:一下)?$/,
  /^(?:重新|再次)?(?:构建|编译|打包|部署|发版|发布|上线|重启|回滚|跑测试|跑一下测试|运行测试|打包发版|打包部署|构建部署)(?:一下|个)?\s*(?:核心服务|控制核心|核心|服务|应用|桌面端|客户端|项目|新版本|版本|到?生产环境|到?测试环境|到?线上|到?预发环境|v?\d+(?:\.\d+)*|patch|minor|major)?$/i,
  /^(?:(?:检查|验证)(?:核心|服务)?健康状态|pnpm center:health)$/i,
];

// 每个动作都必须完整命中。先剥离纯礼貌尾巴与语气词，但绝不吞掉研发/修复子句。
function explicitOps(text: string): boolean {
  const cleaned = text.replace(/\x60/g, '')
    .replace(/(?:-m|--message)\s+(?:"[^"\n]*"|'[^'\n]*')/g, '-m message')
    .replace(/(?:[，,。！!\s]+(?:谢谢|感谢|辛苦了?|拜托了?|thanks?(?:\s+you)?|thx|please)[！!。.\s]*)+$/gi, '')
    .trim();
  const clauses = cleaned
    .split(/[,，、;；。\n]|&&|然后|接着|后(?=再|重新|提交|推送|部署|合并)|(?<!合)并且?|\band\b|\bthen\b/i)
    .map(s => s.trim()).filter(Boolean);
  return clauses.length > 0 && clauses.every(clause => {
    const s = clause
      .replace(/^(?:(?:请|帮我|帮忙|麻烦|直接|现在|顺手|先|再|执行|运行|please\b|run\b)\s*)+/i, '')
      .replace(/(?:一下|吧|呀|啊|咯)+$/g, '')
      .trim();
    if (!s) return false;
    // branch 名可以包含 feature/xxx、fix/xxx，但 git push 后的自然语言条件不是参数。
    if (/^(?:git|gh)\s/i.test(s) && /\s(?:after|before|while|followed|also|fix(?:ing)?|implement(?:ing)?|refactor(?:ing)?|debug|fails?|failed|error)(?:\s|$)/i.test(s)) return false;
    return OPS_CLAUSES.some(pattern => pattern.test(s));
  });
}

const REFACTOR = /重构|重写|改造|解耦|拆分|迁移逻辑|\b(?:refactor(?:ing)?|rewrite|restructure|redesign)\b/i;
const DEBUG = /修复|修正|修一下|修好|解决|报错|排查|定位|崩溃|调试|故障|排障|失败|异常|丢数据|损坏|\b(?:fix(?:ing)?|debug|bug|investigate|troubleshoot|crash(?:es|ing)?|corrupt(?:s|ed|ing)?|broken|fails?|failed)\b/i;
const FEATURE = /实现|开发|新增|增加|添加|扩展|优化|设计|适配|支持|补充|改进|修改|调整|改成|改为|更新|完善|接入|编写|删除|删掉|\b(?:implement(?:ing)?|feature|develop|add|improve|design|support|write|change|modify|update|remove|delete|optimize)\b/i;
const LARGE = /大型(?:需求|架构|重构|项目)|(?:整体|系统|全局|底层|重新设计|重构)架构|架构(?:设计|重构|改造|迁移)|(?:跨|多|多个)子系统|(?:拆解|拆分).{0,12}(?:子任务|子系统)|\b(?:multi[- ]system|(?:cross|multi|multiple)[- ]subsystems?|large[- ]scale|system[- ]wide|architecture redesign)\b/i;
const CROSS = /跨模块|多(?:个)?模块|跨服务|跨端|前后端|前端[和与及、]后端|跨层|\b(?:cross|multi|multiple)[- ](?:module|service|layer)s?\b/i;
const ACTION_INTENT = /改成|改为|修一下|修好|改一下|帮忙改|赶紧修|顺便修|同时修|并且修|请修|请改|删除|删掉|去掉|绕过|跳过校验|\b(?:change\s+to|make\s+it|please\s+(?:fix|change|update|remove|delete)|corrupt(?:s|ed|ing)?|crashes)\b/i;

function pureQuestion(s: string): boolean {
  // 任何包含显式修改/修复/破坏症状或并行动作子句的输入，都绝不是纯问答。
  if (ACTION_INTENT.test(s)) return false;
  if (/(?:[，,。?!？！;；\n]|并且?|然后|同时)\s*(?:请|给我|帮我|再|顺便|赶紧|同时|实现|修改|修复|修正|改成|改为|重构|提交|部署|删除|fix\b|implement\b|change\b|update\b|deploy\b|push\b)|\b(?:and|then)\s+(?:fix|implement|change|update|deploy|push|remove)\b/i.test(s)) return false;
  if (/^(?:请问[，,\s]*)?(?:为什么|为何|如何|怎么|什么是|解释|说明一下|介绍一下|能否解释|(?:please )?(?:what|why|how|where|when|explain|can you explain)\b)/i.test(s)) {
    // 问句前缀后若带有明确代码改动动作（非「如何修复/为什么失败」类纯咨询），不能判问答
    if (/(?:[，,。?!？！;；\n]).*(?:修|改|删|重构|实现|部署|提交|fix\b|change\b|refactor\b|implement\b)/i.test(s)) return false;
    if (/^(?:when|where)\b/i.test(s) && !/[?？]$/.test(s)) return false;
    return true;
  }
  if (/(?:是怎么|是如何).{0,32}的[?？]?$|(?:修复|实现|完成|发布|部署|成功|失败|结束)了[吗么][?？]?$/.test(s)) return true;
  if (REFACTOR.test(s) || DEBUG.test(s) || FEATURE.test(s) || LARGE.test(s)) return false;
  return /[?？]$|(?:了吗|了么|怎么样|是什么|干什么的|进度如何|什么情况|什么进度|哪些风险)$|^(?:请问|(?:当前|现在的?)?(?:进度|状态|进展|做到哪了))|^(?:status|any updates?)$/i.test(s);
}

const MICRO_FORBIDDEN = /逻辑|功能|接口|并发|鉴权|认证|权限|校验|签名|事务|支付|安全|数据库|迁移|实现|删除|删掉|去掉|绕过|跳过|admin|webhook|\b(?:implement|feature|logic|auth|permission|security|signature|verify|validation|transaction|payment|token|secret|password|admin|bypass|skip|delete|remove)\b/i;

function microEdit(s: string, files?: ChangedFiles): boolean {
  if (s.length > 160 || CROSS.test(s) || LARGE.test(s)) return false;
  if (MICRO_FORBIDDEN.test(s)) return false;
  const srcFiles = pathsOf(files).filter(f => !isNonSourcePath(f));
  if (srcFiles.length > 1) return false;
  if (!/文案|错别字|拼写|标点|注释|样式|字号|字体|颜色|间距|边距|\b(?:typos?|wording|copy text|comments?|spacing|padding|colou?r|font size|css)\b/i.test(s)) return false;
  if (/(?:顺便|同时|然后|并且?|[，,；;]|\band\b)\s*(?:新增|添加|增加|优化|开发|add\b|develop\b)/i.test(s)) return false;
  const remainder = s.replace(/(?:修复|修正|fix)\s*(?:一个|按钮|the|a)?\s*(?:错别字|拼写|样式|文案|typos?|spelling|css)/gi, '');
  return !DEBUG.test(remainder);
}

function isNonSourcePath(path: string): boolean {
  return /(?:^|\/)(?:tests?|__tests__|docs|spec|specs)\/|\.(?:test|spec)\.[a-z0-9]+$|\.md$|pnpm-lock\.yaml$|package-lock\.json$|yarn\.lock$/i.test(path);
}

export function classifyTaskKind(text: string, changedFiles?: ChangedFiles) {
  const s = text.trim().replace(/[。！!.]+$/, '');
  let taskKind: CollabTaskKind = 'unknown';
  if (pureQuestion(s)) {
    taskKind = 'qa';
  } else if (explicitOps(s)) {
    taskKind = 'ops_git_deploy';
  } else if (REFACTOR.test(s)) {
    taskKind = 'refactor';
  } else if (microEdit(s, changedFiles)) {
    taskKind = 'micro_edit';
  } else if (DEBUG.test(s)) {
    taskKind = 'debug';
  } else if (FEATURE.test(s) || LARGE.test(s) || CROSS.test(s)) {
    taskKind = 'feature';
  }
  return { taskKind, isExplicitOpsCommand: taskKind === 'ops_git_deploy',
    isPureQuestion: taskKind === 'qa', isMicroEdit: taskKind === 'micro_edit' };
}

const RISK_AREAS: [string, RegExp][] = [
  ['db_migration', /数据库迁移|表结构|(?:^|[^a-z0-9])(?:db\.ts|migrations?|schema\.sql)\b/i],
  ['auth_security', /鉴权|认证|权限|安全边界|(?:^|[^a-z0-9])(?:auth(?:entication|orization|z)?|permissions?|safety|security)(?![a-z0-9])/i],
  ['concurrency', /并发|互斥锁|死锁|竞态|(?:^|[^a-z0-9])(?:locks?|locking|mutex|concurrency|race condition)(?![a-z0-9])/i],
  ['executor', /执行器|(?:^|[^a-z0-9])executor(?![a-z0-9])/i],
  ['state_machine', /状态机|state[-_ ]machine/i],
];

interface FeatureInput {
  text: string;
  changedFiles?: ChangedFiles;
  reworkCount?: number;
  explicitNamedAgent?: boolean;
  hasActiveUnfinishedLifecycle?: boolean;
}

export function extractTurnRoutingFeatures(input: FeatureInput): TurnRoutingFeatures {
  const files = pathsOf(input.changedFiles);
  const srcFiles = files.filter(f => !isNonSourcePath(f));
  const modules = new Set(srcFiles.map(path => path.slice(0, Math.max(0, path.lastIndexOf('/')))));
  const riskSources = [input.text, ...srcFiles];
  return {
    ...classifyTaskKind(input.text, srcFiles), textLength: input.text.trim().length,
    changedFilesCount: srcFiles.length, moduleCount: modules.size,
    touchedHighRiskAreas: RISK_AREAS.filter(([, re]) => riskSources.some(s => re.test(s))).map(([area]) => area),
    crossModule: CROSS.test(input.text), largeScope: LARGE.test(input.text),
    reworkCount: Math.max(0, input.reworkCount ?? 0), explicitNamedAgent: !!input.explicitNamedAgent,
    hasActiveUnfinishedLifecycle: !!input.hasActiveUnfinishedLifecycle,
  };
}

// 仅支持路径前缀、段内 * 和跨目录 **；不把导入的项目规则编译成正则表达式。
function matchSegment(segment: string, pattern: string): boolean {
  const parts = pattern.split('*');
  if (parts.length === 1) return segment === pattern;
  const first = parts[0], last = parts.at(-1)!;
  if (!segment.startsWith(first) || !segment.endsWith(last)) return false;
  let offset = first.length;
  for (const part of parts.slice(1, -1)) {
    const start = segment.indexOf(part, offset);
    if (start < 0) return false;
    offset = start + part.length;
  }
  return offset <= segment.length - last.length;
}

function matchesPath(path: string, raw: string): boolean {
  const pattern = raw.trim().replaceAll('\\', '/').replace(/^\.\//, '').replace(/\/$/, '');
  if (!pattern) return false;
  if (!pattern.includes('*')) return path === pattern || path.startsWith(pattern + '/');
  const segments = path.split('/');
  const parts = pattern.split('/');
  let i = 0, j = 0, star = -1, retry = 0;
  while (i < segments.length) {
    if (parts[j] === '**') { star = j++; retry = i; }
    else if (j < parts.length && matchSegment(segments[i], parts[j])) { i++; j++; }
    else if (star >= 0) { j = star + 1; i = ++retry; }
    else return false;
  }
  return parts.slice(j).every(p => p === '**');
}

function rulePriority(rule: CollabBrainRule): number {
  return (rule.status === 'pinned' ? 3 : 0) + (rule.scope === 'project' ? 2 : rule.source === 'seed' ? 0 : 1);
}

export function matchBrainRules(rules: readonly CollabBrainRule[], input: {
  projectId?: string; taskKind: CollabTaskKind; changedFiles?: ChangedFiles; weights?: Partial<RouterWeights>;
}): CollabBrainRule[] {
  const weights = { ...DEFAULT_ROUTER_WEIGHTS, ...input.weights };
  const files = pathsOf(input.changedFiles);
  // 用户 pinned 规则独立于可学习的 ruleConfidenceFloor，防止导入/变异阈值令锁定规则失效
  const matches = rules.filter(rule =>
    (rule.status === 'pinned' || (rule.status === 'active' && rule.confidence >= weights.ruleConfidenceFloor))
    && (rule.scope === 'global' || (!!input.projectId && rule.projectId === input.projectId))
    && (!rule.taskKinds.length || rule.taskKinds.includes('*') || rule.taskKinds.includes(input.taskKind))
    && (!rule.pathPatterns?.length || rule.pathPatterns.some(p => files.some(path => matchesPath(path, p))))
  ).sort((a, b) => rulePriority(b) - rulePriority(a) || b.confidence - a.confidence);
  const result: CollabBrainRule[] = [];
  let remaining = Math.min(1200, weights.maxRuleChars);
  for (const rule of matches) {
    if (result.length >= Math.min(5, weights.maxRules)) break;
    if (rule.summary.length > remaining || result.some(r => r.id === rule.id)) continue;
    result.push(rule);
    remaining -= rule.summary.length;
  }
  return result;
}

type RoutingInput = Omit<FeatureInput, 'text' | 'hasActiveUnfinishedLifecycle'> & {
  policy: Partial<SessionCollaborationPolicy>;
  projectId?: string;
  lifecycle?: CollaborationLifecycleState | null;
  rules?: readonly CollabBrainRule[];
  routeStats?: readonly CollabRouteStat[];
  adaptiveRoutingEnabled?: boolean;
  weights?: Partial<RouterWeights>;
  nowMs?: number;
} & ({ text: string } | { features: TurnRoutingFeatures });

function unfinished(lifecycle: RoutingInput['lifecycle'], isOps = false): boolean {
  if (!lifecycle || lifecycle.phase === 'delivered') return false;
  if (lifecycle.phase !== 'analyze') return true;
  if (!lifecycle.plan) return !isOps;
  return lifecycle.plan.approvalStatus === 'pending_user'
    || lifecycle.plan.approvalStatus === 'changes_requested'
    || lifecycle.plan.approvalStatus === 'rejected_by_user'
    || Boolean(lifecycle.plan.subtasks?.some(t => t.status !== 'done'));
}

function routeTarget(payload: Record<string, unknown>): RouteTarget | undefined {
  if (typeof payload.routeId === 'string' && payload.routeId) return payload.routeId;
  const target: Exclude<RouteTarget, string> = {};
  for (const key of ['agentId', 'engine', 'model', 'accountId'] as const) {
    const value = payload[key];
    if (typeof value === 'string' && value) target[key] = value;
  }
  return Object.keys(target).length ? target : undefined;
}

function ruleHint(rule: CollabBrainRule): string {
  const hint = rule.actionKind === 'prompt_hint' ? rule.actionPayload.hint : undefined;
  return (typeof hint === 'string' ? hint : rule.summary).replace(/\s+/g, ' ').trim().slice(0, 160);
}

function inScope(stat: CollabRouteStat, projectId?: string): boolean {
  return stat.scope === 'global' || (!!projectId && stat.projectId === projectId);
}

// 在线调用者注入时钟；未指定时按最近一份快照回放，绝不读取墙钟。
function snapshotTime(stats: readonly CollabRouteStat[], nowMs?: number): number {
  return nowMs ?? stats.reduce((time, s) => Math.max(time, Date.parse(s.updatedAt) || 0), 0);
}

function adaptiveTier(f: TurnRoutingFeatures, w: RouterWeights, input: RoutingInput): CollabTier {
  if (f.isExplicitOpsCommand || f.isPureQuestion) return 'L0';
  if (f.largeScope || f.moduleCount >= w.l3ModuleThreshold || f.changedFilesCount >= w.l3FileThreshold) return 'L3';
  if (f.touchedHighRiskAreas.length || f.crossModule || f.moduleCount >= w.l2ModuleThreshold
    || f.changedFilesCount >= w.l2FileThreshold || f.reworkCount >= w.reworkThreshold) return 'L2';
  if (f.isMicroEdit) return 'L0';
  const stats = (input.routeStats ?? []).filter(s => inScope(s, input.projectId));
  const now = snapshotTime(stats, input.nowMs);
  const productive = stats.some(s => s.taskKind === f.taskKind
    && s.sampleCount >= 5 && s.ewmaHitRate >= 0.7 && s.ewmaReliability >= 0.8
    && !(s.cooldownUntil && Date.parse(s.cooldownUntil) > now));
  return productive ? 'L2' : 'L1';
}

export function routeCollaborationTurn(input: RoutingInput): TurnRoutingDecision {
  const { policy, projectId, changedFiles } = input;
  const w = { ...DEFAULT_ROUTER_WEIGHTS, ...input.weights };
  // features_json 不保留用户原文；回放时沿用当时的意图特征，不能仿造一条指令重新分类。
  const preClassifiedOps = 'text' in input ? classifyTaskKind(input.text).isExplicitOpsCommand : false;
  const features = 'text' in input
    ? extractTurnRoutingFeatures({ ...input, hasActiveUnfinishedLifecycle: unfinished(input.lifecycle, preClassifiedOps) })
    : { ...input.features };
  if (changedFiles) {
    const areas = features.touchedHighRiskAreas.filter(area => area !== 'project_risk');
    if (w.highRiskPathPatterns.length && pathsOf(changedFiles).some(path => w.highRiskPathPatterns.some(p => matchesPath(path, p)))) {
      areas.push('project_risk');
    }
    features.touchedHighRiskAreas = areas;
  }
  const adaptive = input.adaptiveRoutingEnabled !== false && policy.enabled !== false;
  const full = policy.lifecycleMode === 'full_cycle';
  const review = policy.strategy === 'verify' || policy.strategy === 'dual_review';
  const named = features.explicitNamedAgent;
  const locked = named || (review && policy.strategyScope === 'turn') || (full && policy.lifecycleScope === 'turn');
  // 确定性运维命令（无在途方案时）可走 L0 Fast-Path；纯问答无未交付闭环且非单轮锁定全流程时走 L0（但不设 fastPathExempt）
  const direct = adaptive && !named && !review && !features.hasActiveUnfinishedLifecycle
    && (features.isExplicitOpsCommand || (features.isPureQuestion && !(full && policy.lifecycleScope === 'turn')));
  const base = adaptive ? adaptiveTier(features, w, input) : policy.enabled === false ? 'L0' : 'L1';
  const reasons = [features.taskKind + ': ' + base];
  // 支持用 deleted/deprecated 影子规则覆盖同 ID 的出厂先验规则
  const suppliedIds = new Set((input.rules ?? []).map(r => r.id));
  const mergedRules = [
    ...(input.rules ?? []),
    ...BUILTIN_SEED_RULES.filter(seedRule => !suppliedIds.has(seedRule.id)),
  ];
  const matchedRules = adaptive ? matchBrainRules(mergedRules, {
    projectId, changedFiles, taskKind: features.taskKind, weights: w,
  }) : [];
  const preferredRoutes: RouteTarget[] = [], avoidedRoutes: RouteTarget[] = [];
  const promptHints: string[] = [], appliedRuleIds: string[] = [];
  const seenTargets = new Set<string>();
  const highRisk = features.touchedHighRiskAreas.length > 0;
  // 先固定手工下限和在途生命周期；命中高危路径时非用户锁定上限不得压低到 L2 以下。
  let floor = features.hasActiveUnfinishedLifecycle || (full && !direct) ? 3 : review ? 2 : named ? 1 : 0;
  let cap = 3;
  if (floor) reasons.push('显式要求或未交付链：至少 ' + TIERS[floor]);
  for (const rule of matchedRules) {
    const { actionKind, actionPayload } = rule;
    if (actionKind === 'tier_floor' || actionKind === 'tier_cap') {
      const value = TIERS.indexOf(actionPayload.tier as CollabTier);
      if (value < 0) continue;
      if (actionKind === 'tier_floor') {
        if (value > cap) continue;
        floor = Math.max(floor, value);
      } else {
        const minAllowedByRisk = highRisk && !direct && rule.status !== 'pinned' ? 2 : 0;
        if (value < floor || value < minAllowedByRisk || ((locked || rule.source === 'seed') && value < TIERS.indexOf(base))) continue;
        cap = Math.min(cap, value);
      }
    } else if (actionKind === 'prompt_hint') {
      promptHints.push(ruleHint(rule));
    } else if (actionKind === 'prefer_route' || actionKind === 'avoid_route') {
      const target = routeTarget(actionPayload);
      if (!target) continue;
      const key = JSON.stringify(target);
      if (seenTargets.has(key)) continue;
      seenTargets.add(key);
      (actionKind === 'prefer_route' ? preferredRoutes : avoidedRoutes).push(target);
    } else continue;
    appliedRuleIds.push(rule.id);
  }
  const tier = TIERS[Math.min(cap, Math.max(floor, TIERS.indexOf(base)))];
  const fastPathExempt = direct && features.isExplicitOpsCommand && tier === 'L0';
  if (fastPathExempt) reasons.push('明确运维指令，无在途方案阻塞');
  return {
    tier, features, manualOverride: named || review || full, fastPathExempt,
    exposeLifecycleTools: tier === 'L3', exposeDelegateTools: tier !== 'L0' || named,
    matchedRules, appliedRuleIds, preferredRoutes, avoidedRoutes, promptHints, reasons,
  };
}

const STAMPS: Record<CollabTier, string> = {
  L0: '直通】覆盖历史协作流程：本轮禁止委派其他 Agent，禁止提交审批方案或发起跨引擎方案质疑。直接处理，必要时向用户确认。',
  L1: '轻量自主】由主 Agent 自主判断：简单改动优先直接独立闭环，遇到卡点、跨端风险或用户点名时再按需委派；关键判断可用 collab_decide / yanshi-collab decide 记录依据。',
  L2: '协作把关】涉及多文件、跨模块或高风险路径：主 Agent 自主决定分工与复核节奏（先查 collab_agents 结合本地 Agent 能力与历史表现选人，并留下决策依据），验证闭环后收口。',
  L3: '深度自主闭环】高复杂度或跨子系统任务：主 Agent 先研判难易与拆解思路，按本地 Agent 擅长能力自主安排分工与独立验证，并用 collab_decide 记录关键决策链路。',
};

export function buildTurnRoutingStamp(decision: TurnRoutingDecision): string {
  const lines = ['【本轮协作档位：' + decision.tier + ' ' + STAMPS[decision.tier],
    '安全红线、授权和确认要求不变；不得自动推送。'];
  for (const rule of decision.matchedRules) {
    if (!decision.appliedRuleIds.includes(rule.id)) continue;
    lines.push('- 经验参考：' + ruleHint(rule));
  }
  return lines.join('\n');
}

export function filterCollabToolsForTier<T extends { name: string } | string>(
  tools: readonly T[], tier: CollabTier, opts: { explicitNamedAgent?: boolean } = {},
): T[] {
  return tools.filter(tool => {
    const name = typeof tool === 'string' ? tool : tool.name;
    if (tier !== 'L3' && ['collab_plan', 'collab_plan_step', 'collab_deliver'].includes(name)) return false;
    return tier !== 'L0' || opts.explicitNamedAgent || !['collab_delegate', 'collab_continue', 'collab_receipt'].includes(name);
  });
}

type Candidate = Pick<Route, 'id' | 'agentId' | 'engine' | 'model' | 'accountId'>;
function targetsRoute(target: RouteTarget, route: Candidate): boolean {
  if (typeof target === 'string') return [route.id, route.agentId, route.engine].includes(target);
  return Object.entries(target).every(([key, value]) => route[key as keyof Candidate] === value);
}

/** 只重排上游已经授权、求交过点名约束的候选；保留用户首选排序，达到最小样本才按画像调序，冷却账号沉底。 */
export function rankRoutesWithBrainStats<T extends Candidate>(
  routes: readonly T[], stats: readonly CollabRouteStat[], opts: {
    projectId?: string; taskKind?: CollabTaskKind; preferredRoutes?: readonly RouteTarget[];
    avoidedRoutes?: readonly RouteTarget[]; nowMs?: number; minSamplesForReorder?: number;
  } = {},
): T[] {
  const scoped = stats.filter(s => inScope(s, opts.projectId)).sort((a, b) =>
    Number(b.scope === 'project') - Number(a.scope === 'project') || Number(a.taskKind === '*') - Number(b.taskKind === '*'));
  const now = snapshotTime(scoped, opts.nowMs);
  const minSamples = opts.minSamplesForReorder ?? 3;
  const ranked = routes.map((route, originalIndex) => {
    const account = scoped.filter(s => s.engine === route.engine && (s.accountId ?? '') === (route.accountId ?? ''));
    const cooling = account.some(s => s.cooldownUntil && Date.parse(s.cooldownUntil) > now);
    const stat = account.find(s => s.model === route.model && (s.taskKind === '*' || s.taskKind === opts.taskKind));
    const preferred = opts.preferredRoutes?.some(target => targetsRoute(target, route));
    const avoided = opts.avoidedRoutes?.some(target => targetsRoute(target, route));
    const hasEnoughSamples = Boolean(stat && stat.sampleCount >= minSamples);
    // 样本不足时保持上游首选（originalIndex）顺序，不被偶发 1 次无发现复核轻易换走用户首选模型
    const statScore = hasEnoughSamples ? (0.6 * stat!.ewmaHitRate + 0.4 * stat!.ewmaReliability) : 0.7;
    const score = (avoided ? -2 : preferred ? 2 : 0) + statScore;
    return { route, cooling, score, originalIndex, hasBias: Boolean(preferred || avoided || hasEnoughSamples) };
  });
  return ranked.sort((a, b) => {
    if (a.cooling !== b.cooling) return Number(a.cooling) - Number(b.cooling);
    if (!a.hasBias && !b.hasBias) return a.originalIndex - b.originalIndex;
    if (Math.abs(b.score - a.score) > 1e-6) return b.score - a.score;
    return a.originalIndex - b.originalIndex;
  }).map(r => r.route);
}
