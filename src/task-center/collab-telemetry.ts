/** v5 快循环：输入均为已采集的事实；不读取会话、数据库或系统时钟。 */
import type { CollabRouteStat, CollabTaskKind, CollabTier } from './collab-router.js';
import { redactSessionSecrets, type SessionStep } from './session.js';

export type SoftAuthBlockDetection =
  | { matched: false }
  | { matched: true; code: 'auth_verification_required'; reason: string };

/** 只认独立的上游拦截短消息。允许纯 text/reasoning 步骤；真实工具步骤或显式完成状态行不误报。 */
export function detectSoftAuthVerificationBlock(text?: string, opts: {
  durationMs?: number;
  hasToolSteps?: boolean;
  toolStepCount?: number;
  steps?: readonly Pick<SessionStep, 'kind'>[];
  explicitDoneState?: boolean;
} = {}): SoftAuthBlockDetection {
  const raw = text?.trim();
  if (!raw || raw.length > 260 || (opts.durationMs !== undefined && opts.durationMs > 60_000)
    || opts.explicitDoneState
    || opts.hasToolSteps || (opts.toolStepCount ?? 0) > 0
    || opts.steps?.some(s => s.kind !== 'text' && s.kind !== 'reasoning')) return { matched: false };
  // 去掉可选引导链接（如 Verification Required: https://...）再匹配独立拦截短句
  const message = raw
    .replace(/https?:\/\/\S+/gi, '')
    .replace(/^(?:⚠️?|❗|❌|#+|\*\*|error[:：]|错误[:：])\s*/gi, '')
    .replace(/\*\*/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  const blocked = /^(?:(?:account |human )?verification required|sign[ -]?in required|login required|you need to sign[ -]?in|(?:please )?verify (?:that )?you are (?:a )?human|captcha(?: required)?|account suspended|请(?:先)?(?:完成)?(?:账号|账户|身份|安全|人机)验证|需要(?:完成)?(?:账号|账户|身份|安全|人机)验证|请先登录)(?:[.!。！:：]?\s*(?:to continue|please (?:sign in|verify your account|complete verification)(?: to continue)?|后重试|后继续))?[.!。！:：]?$/i.test(message);
  return blocked
    ? { matched: true, code: 'auth_verification_required', reason: '上游要求登录或完成账号验证，当前路由暂不可用' }
    : { matched: false };
}

export interface CorrectionSignal {
  kind: 'less_collab' | 'more_collab' | 'route_preference';
  excerpt: string;
}

const LESS = /(?:别|不要|无需|不用|不必|不需要|少|停止|取消).{0,12}(?:协作|委派|派单|派发|子任务|找人|找其他人|复核|(?:找|拉|叫|其他|别的|子)\s*agent)|太慢了?[，,\s]*(?:直接|自己)做|\b(?:do not|don't|stop|no need to|avoid)\s+(?:delegat\w*|collaborat\w*|asking other agents|using other agents)\b/i;
const MORE = /(?:记得|应该|需要|必须|多|再|请|务必|下次|以后)(?:多|再|独立|交叉|主动|帮我)?(?:协作|委派|派单|复核|交叉检查|独立审查|(?:叫|让|找)(?:一?个)?\s*agent)(?!功能|设置|策略|模块)|(?:记得|下次|以后).{0,16}(?:叫|让|找)\s*(?:codex|claude|agy|antigravity|gemini|其他\s*agent|别的\s*agent|另一个\s*agent).{0,16}(?:查|看|审|验证|复核)|补派|漏了复核|\b(?:always|please|next time)\s+(?:delegate|collaborate|ask (?:codex|claude|gemini|another agent) to review|get a second opinion)\b/i;
const PREFERENCE = /(?:优先(?:用|选|使用)?|偏好|换成|改用|避开|(?:别|不要)再?(?:用|使用|让)|以后用|下次用|\b(?:prefer|avoid|switch to|use|don't use)\s+)\s*(?:codex|claude|antigravity|agy|gemini|copilot|pi\b|[\w.-]+\s*(?:引擎|模型|agent))/i;

export function detectNaturalLanguageCorrection(text: string): CorrectionSignal | undefined {
  // 只保存命中纠偏的那一句，避免带上同轮粘贴的无关代码、路径和日志。
  const sentences = text.split(/[。！？!?\n]/);
  const sentence = sentences.find(s => PREFERENCE.test(s) || LESS.test(s)
    || (!/是否|是不是|要不要/.test(s) && MORE.test(s)));
  if (!sentence) return undefined;
  const kind = PREFERENCE.test(sentence) ? 'route_preference' : LESS.test(sentence) ? 'less_collab' : 'more_collab';
  const safe = redactSessionSecrets(sentence)
    .replace(/(?:https?:\/\/|file:\/\/|(?:~|[A-Z]:)?[\\/](?:Users|home|private|tmp)[\\/])[^\s，。；]+/gi, '***')
    .replace(/[^\s，。；@]{1,128}@[^\s，。；@]+/g, '***')
    .replace(/(?:密钥|令牌|密码|账号)\s*[:：=]\s*[^\s，。；]+/g, '***')
    .replace(/\s+/g, ' ').trim();
  const at = safe.search(kind === 'route_preference' ? PREFERENCE : kind === 'less_collab' ? LESS : MORE);
  const excerpt = safe.slice(Math.max(0, at - 60)).slice(0, 180).replace(/[\uD800-\uDBFF]$/, '');
  return { kind, excerpt };
}

export type EpisodeOutcomeLabel = 'tp' | 'tn' | 'fp' | 'fn' | 'mixed' | 'neutral';

export interface EpisodeAttributionInput {
  routedTier: CollabTier;
  taskKind?: CollabTaskKind;
  delegationsCount?: number;
  adoptedFindingsCount?: number;
  rejectedFindingsCount?: number;
  cancelledOrWaivedCount?: number;
  manualDispatchCount?: number;
  reworkRounds?: number;
  totalDelegationMs?: number;
  totalDelegationTokens?: number;
  readonlyReview?: boolean;
  correction?: CorrectionSignal | CorrectionSignal['kind'];
}

export interface EpisodeAttributionResult {
  label: EpisodeOutcomeLabel;
  reward: number;
  reasons: string[];
}

export function attributeCollaborationEpisode(input: EpisodeAttributionInput): EpisodeAttributionResult {
  const correction = typeof input.correction === 'string' ? input.correction : input.correction?.kind;
  // 总数可能已包含用户事后补派的任务，不能反过来把漏协记成多余委派。
  const delegated = (input.delegationsCount ?? 0) > (input.manualDispatchCount ?? 0);
  const simple = input.routedTier === 'L0' || input.taskKind === 'ops_git_deploy' || input.taskKind === 'qa'
    || (input.routedTier === 'L1' && input.taskKind === 'micro_edit');
  const high = !simple && (input.routedTier === 'L2' || input.routedTier === 'L3');
  const adopted = (input.adoptedFindingsCount ?? 0) > 0;
  const noise: string[] = [];
  if ((input.cancelledOrWaivedCount ?? 0) > 0) noise.push('用户取消或放弃');
  if (correction === 'less_collab') noise.push('用户要求减少协作');
  if (delegated && !adopted && !high) {
    if (simple) noise.push('简单任务多余委派');
    else if ((input.totalDelegationMs ?? 0) >= 90_000 || (input.totalDelegationTokens ?? 0) >= 30_000) {
      noise.push('轻协成本高且无有效发现');
    }
  }
  if (adopted) {
    const reasons = ['复核发现已采纳', ...noise];
    return noise.length ? { label: 'mixed', reward: 0, reasons } : { label: 'tp', reward: 1.2, reasons };
  }
  if (noise.length) return { label: 'fp', reward: correction === 'less_collab' ? -1.5 : -1, reasons: noise };
  if (!delegated) {
    const missed: string[] = [];
    if ((input.manualDispatchCount ?? 0) > 0) missed.push('用户手动补派');
    if ((input.reworkRounds ?? 0) >= 2) missed.push('连续返工');
    if (correction === 'more_collab') missed.push('用户要求增加协作');
    if (missed.length) return { label: 'fn', reward: correction === 'more_collab' ? -1.3 : -1.1, reasons: missed };
  }
  // 高风险只读兜底须全部正常完成且无故障，才能记为干净的 TN（认证失败/异常中断不是 TN）
  if (high && delegated && input.readonlyReview !== false && !correction && !(input.rejectedFindingsCount ?? 0)) {
    return { label: 'tn', reward: 0.2, reasons: ['高风险只读复核无新发现'] };
  }
  return { label: 'neutral', reward: 0, reasons: [] };
}

export function buildRouteStatKey(
  scope: CollabRouteStat['scope'], projectId: string | undefined, taskKind: CollabRouteStat['taskKind'] | undefined,
  engine: string, model: string, accountId?: string,
): string {
  return [scope, scope === 'project' ? projectId ?? '' : '', taskKind ?? '*', engine, model, accountId ?? '']
    .map(encodeURIComponent).join('|');
}

export interface RouteStatUpdateInput {
  previous?: CollabRouteStat;
  scope: CollabRouteStat['scope'];
  projectId?: string;
  taskKind?: CollabRouteStat['taskKind'];
  engine: string;
  model: string;
  accountId?: string;
  hit?: boolean;
  success?: boolean;
  latencyMs?: number;
  authBlocked?: boolean;
  quotaBlocked?: boolean;
  userCancelled?: boolean;
  nowMs: number;
}

function ewma(previous: number, sample: number): number {
  return previous + 0.25 * (sample - previous);
}

export function updateRouteStatEwma(input: RouteStatUpdateInput): CollabRouteStat {
  const { scope, engine, model, accountId = '', taskKind = '*', nowMs } = input;
  const projectId = scope === 'project' ? input.projectId ?? '' : '';
  const statKey = buildRouteStatKey(scope, projectId, taskKind, engine, model, accountId);
  const previous = input.previous?.statKey === statKey ? input.previous : undefined;
  const next: CollabRouteStat = previous ? { ...previous } : {
    statKey, scope, projectId, taskKind, engine, model, accountId, sampleCount: 0,
    ewmaHitRate: 0.5, ewmaReliability: 1, ewmaLatencyMs: 0, authBlockStreak: 0,
    updatedAt: new Date(nowMs).toISOString(),
  };
  if (input.userCancelled) return next;
  next.sampleCount++;
  next.updatedAt = new Date(nowMs).toISOString();
  const blocked = input.authBlocked || input.quotaBlocked;
  if (input.hit !== undefined) next.ewmaHitRate = ewma(next.ewmaHitRate, Number(input.hit));
  if (blocked || input.success !== undefined) {
    next.ewmaReliability = ewma(next.ewmaReliability, blocked ? 0 : Number(input.success));
  }
  if (input.latencyMs !== undefined && input.latencyMs >= 0 && Number.isFinite(input.latencyMs)) {
    next.ewmaLatencyMs = next.ewmaLatencyMs ? ewma(next.ewmaLatencyMs, input.latencyMs) : input.latencyMs;
  }
  if (blocked) {
    if (input.authBlocked) next.authBlockStreak++;
    const minutes = input.authBlocked ? [15, 45, 120][Math.min(next.authBlockStreak, 3) - 1] : 10;
    const current = next.cooldownUntil ? Date.parse(next.cooldownUntil) : 0;
    next.cooldownUntil = new Date(Math.max(current, nowMs + minutes * 60_000)).toISOString();
  } else if (input.success) {
    next.authBlockStreak = 0;
    delete next.cooldownUntil;
  }
  return next;
}
