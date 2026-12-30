/** 驾驶舱的按轮会话：同一份原始 CLI 日志同时支持重放与实时阅读。 */
import { TurnTracker, type InboxEntry } from './live-input.js';
import type { AttachmentMeta } from './attachments.js';
import { cloneReplayStep, setStepOutput } from './session-replay-cache.js';

export const SESSION_STATUS_PROMPT = '停下来时最后一行写 `状态：完成` 或 `状态：等你回答`。';
/** Codex 线程级 developerInstructions 使用的状态约定：允许目标模式下持续自主续跑，不在单轮结束时过早放弃目标。 */
export const CODEX_THREAD_STATUS_PROMPT = `${SESSION_STATUS_PROMPT} 若当前线程处于活跃目标模式（Goal Mode），仅在目标完成、暂停或受阻停下时输出状态行，不要因单轮结束而提前放弃目标。`;
export type SessionState = 'running' | 'question' | 'review' | 'waiting' | 'interrupted' | 'elsewhere' | 'accepted';

/**
 * 会话是否停下来等人：这一轮已结束，没有待送达输入、待审批或会自动续跑的目标。
 * 只用于判断是否占并发名额；用过后台 Bash 的会话也算空闲（能否休眠另看 parkBlockReason）。
 */
export function isSessionIdle(view: {
  state: SessionState;
  pendingInputs: readonly unknown[];
  approvals: ReadonlyArray<{ status: string }>;
  goal?: Pick<SessionGoalState, 'status'>;
}): boolean {
  return ['review', 'question', 'waiting', 'interrupted'].includes(view.state)
    && view.pendingInputs.length === 0
    && !view.approvals.some(approval => approval.status === 'pending')
    && view.goal?.status !== 'active'
    && view.goal?.status !== 'cancelling';
}

export type SessionStepKind = 'text' | 'reasoning' | 'read' | 'search' | 'edit' | 'command' | 'compact' | 'goal_check' | 'other';
export type SessionFaultKind = 'network' | 'auth' | 'quota' | 'client_not_allowed' | 'forbidden' | 'model_unavailable' | 'user_cancelled' | 'process_fatal';

export interface SessionRoundRetrySource {
  attempt: number;
  seq: number;
  kind: 'inbox' | 'wakeup' | 'initial';
  /** 不可变输入标识（用于唤醒/重启输入跨归档与跨 attempt 稳定追踪） */
  inputId?: string;
}

export interface SessionRoundError {
  kind: SessionFaultKind;
  summary: string;
  detail?: string;
  /** 未产生文件/命令副作用时可直接原地重发原消息；有副作用时为 false，提示用户「继续执行」 */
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
  /** 为 true 时会话仍视为正常可对话：不弹「这次会话已中断 / 接回会话」，输入框保持开放 */
  recoverable: boolean;
  /** 底层恢复路径：live（进程存活直接发送）/ resume（原生会话透明续接）/ restart（首轮无 sessionId 透明重启） */
  recoveryMode: 'live' | 'resume' | 'restart' | 'none';
  accountId?: string;
  accountLabel?: string;
  accountKind?: string;
}

export type NativeSubagentStatus = 'running' | 'completed' | 'failed' | 'cancelled';

export interface NativeSubagentStep {
  kind: SessionStepKind;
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
  /** agy 专属：当前目标因 session/cancel 中断但尚未经 <!-- GOAL_CANCELLED --> 清理轨迹 */
  needsCancelMarker?: boolean;
  error?: string;
  capabilities: SessionGoalCapabilities;
}

export function goalCapabilitiesForEngine(engine: string): SessionGoalCapabilities {
  if (engine === 'codex') {
    return {
      supported: true,
      canPauseResume: true,
      canEdit: true,
      supportsTokenBudget: true,
      stateSync: 'native',
    };
  }
  if (engine === 'claude-code') {
    return {
      supported: true,
      canPauseResume: false,
      canEdit: true,
      supportsTokenBudget: false,
      stateSync: 'partial',
    };
  }
  if (engine === 'agy') {
    return {
      supported: true,
      canPauseResume: false,
      canEdit: false,
      supportsTokenBudget: false,
      stateSync: 'inferred',
    };
  }
  return {
    supported: false,
    canPauseResume: false,
    canEdit: false,
    supportsTokenBudget: false,
    stateSync: 'inferred',
    unsupportedReason: `引擎 ${engine} 暂不支持原生目标模式`,
  };
}

export function cloneSessionGoalState(goal: SessionGoalState | undefined): SessionGoalState | undefined {
  if (!goal) return undefined;
  return {
    ...goal,
    capabilities: { ...goal.capabilities },
  };
}

export interface ParsedClaudeStopHookFeedback {
  condition: string;
  reason: string;
}

/** 解析 Claude Code Stop prompt hook 未满足时注入的 feedback 事件，不将其误判为新的用户输入。 */
export function parseClaudeStopHookFeedback(text: string): ParsedClaudeStopHookFeedback | undefined {
  const match = /^Stop hook feedback:\r?\n\[([\s\S]+?)\]:(?:\s+([\s\S]*)|\s*)$/i.exec(text.trim());
  if (!match) return undefined;
  const condition = match[1].trim();
  const reason = (match[2] ?? '').trim();
  if (!condition) return undefined;
  return { condition, reason: reason || '目标条件尚未满足，继续推进。' };
}

export type ParsedClaudeGoalStdout =
  | { kind: 'set'; condition: string }
  | { kind: 'active'; condition: string; detail?: string }
  | { kind: 'cleared'; condition?: string }
  | { kind: 'none' };

/** 解析 Claude Code `<local-command-stdout>` 中的原生 `/goal` 状态回执。 */
export function parseClaudeGoalStdout(raw: string): ParsedClaudeGoalStdout | undefined {
  const match = /<local-command-stdout>([\s\S]*?)<\/local-command-stdout>/i.exec(raw);
  const body = (match ? match[1] : raw).trim();
  if (!body) return undefined;
  const setMatch = /^Goal set:\s*([\s\S]+)$/i.exec(body);
  if (setMatch) return { kind: 'set', condition: setMatch[1].trim() };
  const activeMatch = /^Goal active:\s*([\s\S]+?)(?:\s*\(([^()\n]+)\))?$/i.exec(body);
  if (activeMatch) {
    return {
      kind: 'active',
      condition: activeMatch[1].trim(),
      ...(activeMatch[2]?.trim() ? { detail: activeMatch[2].trim() } : {}),
    };
  }
  const clearedMatch = /^Goal cleared(?::\s*([\s\S]+))?$/i.exec(body);
  if (clearedMatch) {
    return {
      kind: 'cleared',
      ...(clearedMatch[1]?.trim() ? { condition: clearedMatch[1].trim() } : {}),
    };
  }
  if (/^No goal set\b/i.test(body)) return { kind: 'none' };
  return undefined;
}

/** 解析 Claude Code `system/notification` 中的 `Goal paused` 原因（区分限额暂停与其他暂停）。 */
export function parseClaudeGoalPausedNotification(text: string): { status: 'usageLimited' | 'paused'; detail: string } | undefined {
  const clean = text.replace(/\s+/g, ' ').trim();
  if (!/^Goal paused\b/i.test(clean)) return undefined;
  const status = /usage[\s_-]?limit|rate[\s_-]?limit|quota|\b429\b/i.test(clean) ? 'usageLimited' : 'paused';
  return { status, detail: clean };
}
export interface SessionDiffFile {
  status: string;
  path: string;
  additions: number;
  deletions: number;
  binary?: boolean;
}
export interface SessionStep {
  kind: SessionStepKind;
  id: string;
  name: string;
  text?: string;
  input?: Record<string, unknown>;
  output?: string;
  /** 为 true 表示服务端回放层已截断超长输出，完整内容仅保存在本地磁盘日志 */
  outputTruncated?: boolean;
  status?: 'running' | 'ok' | 'failed';
}
export interface SessionInputSkill {
  name: string;
  displayName?: string;
  scope?: string;
}
export interface SessionInput {
  seq: number;
  text: string;
  at: string;
  delivered: boolean;
  attempt?: number;
  attachments?: AttachmentMeta[];
  skills?: SessionInputSkill[];
  /** 仅移动端输入携带（`mobile:<deviceId>`），桌面端默认省略以保持既有快照兼容 */
  actor?: string;
  clientMessageId?: string;
  /** MF-01/02：本条输入是否作为轮内引导插入到正在进行的轮次中 */
  injectedMidTurn?: boolean;
  /** MF-02：轮内注入时，紧邻其前的步骤 ID；渲染时原地插在该步骤下方而非轮次最顶端 */
  insertedAfterStepId?: string;
  /** MF-01/02：触发该输入的引导方式（供时间线微标展示） */
  injectionKind?: 'native-steer' | 'interrupt-redirect';
}
export type SessionQueueItemStatus = 'queued' | 'steering';
export type SessionQueuePausedReason = 'approval' | 'error' | 'interrupted' | 'switch_pending' | 'manual';
export interface SessionQueuedInput {
  id: string;
  sortOrder: number;
  text: string;
  at: string;
  actor?: string;
  attachments?: AttachmentMeta[];
  skills?: SessionInputSkill[];
  clientMessageId?: string;
  status: SessionQueueItemStatus;
  dispatchMode: 'queue' | 'steer' | 'interrupt_redirect';
  lastError?: string;
}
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
export interface SessionContextUsage {
  /** 当前上下文已用 token 数（最新一次请求的上下文占用，而非整段会话累计计费） */
  usedTokens: number;
  /** 模型上下文窗口上限（token 数）；暂未上报上限时省略 */
  contextWindowTokens?: number;
  source?: 'claude' | 'codex' | 'acp' | 'pi-rpc';
  updatedAt?: string;
  /** 最近一次请求的提示 token（已归一：含缓存读写）；厂商没给细分时省略以下缓存字段 */
  inputTokens?: number;
  outputTokens?: number;
  /** 命中提示缓存、按缓存价读取的 token */
  cacheReadTokens?: number;
  /** 写入提示缓存的 token（Anthropic cache_creation、Codex cacheWriteInputTokens、agy cachedWriteTokens） */
  cacheWriteTokens?: number;
  /** cacheReadTokens ÷ inputTokens，0～1，保留 4 位小数 */
  cacheHitRate?: number;
}

/** 提示缓存细分的字段名 */
const CACHE_FIELDS = ['inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens', 'cacheHitRate'] as const;
type PromptCacheFields = Pick<SessionContextUsage, typeof CACHE_FIELDS[number]>;

/**
 * 把一次请求的用量归一成提示缓存口径（NX-04）。
 * @param scheme exclusive：输入不含缓存（Anthropic、agy / Gemini ACP），提示 = 输入 + 缓存读 + 缓存写；
 *   inclusive：输入已含缓存（OpenAI / Codex），提示 = 输入
 * @returns 没有输入也没有缓存读时为空对象（厂商没报细分，不猜）
 */
export function promptCacheFields(
  scheme: 'exclusive' | 'inclusive',
  parts: { input?: number; cacheRead?: number; cacheWrite?: number; output?: number },
): PromptCacheFields {
  if (parts.input === undefined && parts.cacheRead === undefined) return {};
  const read = parts.cacheRead ?? 0;
  const write = parts.cacheWrite ?? 0;
  const inputTokens = scheme === 'exclusive' ? (parts.input ?? 0) + read + write : Math.max(parts.input ?? 0, read + write);
  return {
    inputTokens,
    ...(parts.output !== undefined ? { outputTokens: parts.output } : {}),
    cacheReadTokens: read,
    ...(parts.cacheWrite !== undefined ? { cacheWriteTokens: write } : {}),
    ...(inputTokens > 0 ? { cacheHitRate: Math.round((read / inputTokens) * 10_000) / 10_000 } : {}),
  };
}

export function nonNegativeInt(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.round(value) : undefined;
}

export function positiveInt(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.round(value) : undefined;
}

/**
 * 合并前后两次上下文占用快照：新快照未上报窗口上限时沿用此前已知的上限；
 * 新快照没有缓存细分（如 agy 只报 used / size 的 usage_update）时沿用此前那次请求的细分。
 */
export function mergeSessionContextUsage(
  previous: SessionContextUsage | undefined,
  next: SessionContextUsage | undefined,
): SessionContextUsage | undefined {
  if (!next) return previous;
  const contextWindowTokens = next.contextWindowTokens ?? previous?.contextWindowTokens;
  const cacheSource = next.inputTokens !== undefined ? next : previous;
  const cache = Object.fromEntries(CACHE_FIELDS.flatMap(key => cacheSource?.[key] !== undefined ? [[key, cacheSource[key]]] : [])) as PromptCacheFields;
  return {
    usedTokens: next.usedTokens,
    ...(contextWindowTokens !== undefined ? { contextWindowTokens } : {}),
    ...(next.source ?? previous?.source ? { source: next.source ?? previous?.source } : {}),
    ...(next.updatedAt ? { updatedAt: next.updatedAt } : {}),
    ...cache,
  };
}

/** Claude 一次请求的上下文占用与缓存细分（Anthropic 口径：input_tokens 不含缓存） */
function claudeUsage(usage: unknown): { used: number; cache: PromptCacheFields } | undefined {
  if (!usage || typeof usage !== 'object' || Array.isArray(usage)) return undefined;
  const u = usage as Record<string, unknown>;
  const input = nonNegativeInt(u.input_tokens);
  const cacheWrite = nonNegativeInt(u.cache_creation_input_tokens);
  const cacheRead = nonNegativeInt(u.cache_read_input_tokens);
  const output = nonNegativeInt(u.output_tokens);
  const parts = [input, cacheWrite, cacheRead, output].filter((v): v is number => v !== undefined);
  if (!parts.length) return undefined;
  return { used: parts.reduce((sum, v) => sum + v, 0), cache: promptCacheFields('exclusive', { input, cacheRead, cacheWrite, output }) };
}

function inferClaudeExplicitWindow(model?: string): number | undefined {
  if (!model) return undefined;
  return /\[1m\]/i.test(model) ? 1_000_000 : undefined;
}

/** inbox 条目带的附件（公开信息），展开进 SessionInput；没有附件时不加这个字段 */
export function inputAttachments(entry: Pick<InboxEntry, 'attachments'>): { attachments?: AttachmentMeta[] } {
  return entry.attachments?.length ? { attachments: entry.attachments } : {};
}
export function inputSkills(entry: Pick<InboxEntry, 'skills'>): { skills?: SessionInputSkill[] } {
  return entry.skills?.length ? { skills: entry.skills } : {};
}
/** 已配对设备输入透出操作者标识（`mobile:<deviceId>` / `desktop:<deviceId>`），本机管理员默认不附加字段 */
export function inputActor(entry: Pick<InboxEntry, 'actor'>): { actor?: string } {
  return entry.actor?.startsWith('mobile:') || entry.actor?.startsWith('desktop:') ? { actor: entry.actor } : {};
}
export function inputClientId(entry: Pick<InboxEntry, 'clientMessageId'>): { clientMessageId?: string } {
  return typeof entry.clientMessageId === 'string' && entry.clientMessageId ? { clientMessageId: entry.clientMessageId } : {};
}
export interface SingleRequestMetric {
  outputTokens: number;
  durationMs: number;
}

/** 单次请求速度采样默认过滤极短工具调用（不足 50 tokens 或耗时不足 300ms）以避免读数剧烈波动 */
export const MIN_SINGLE_REQUEST_TOKENS = 50;
export const MIN_SINGLE_REQUEST_DURATION_MS = 300;

/**
 * 从同一轮内的单次 LLM 请求列表中选出最具代表性的测速样本：
 * 优先取最近一次达到最小样本门槛（>= 50 tokens 且 >= 300ms）的已完成请求；
 * 若本轮全为极短请求，再兜底取最近一次有效请求。
 */
export function selectSingleRequestMetric(samples: readonly SingleRequestMetric[]): SingleRequestMetric | undefined {
  let fallback: SingleRequestMetric | undefined;
  for (let i = samples.length - 1; i >= 0; i--) {
    const sample = samples[i];
    if (!Number.isFinite(sample.outputTokens) || !Number.isFinite(sample.durationMs)) continue;
    const outputTokens = Math.round(sample.outputTokens);
    const durationMs = Math.round(sample.durationMs);
    if (outputTokens <= 0 || durationMs <= 0) continue;
    if (!fallback) fallback = { outputTokens, durationMs };
    if (outputTokens >= MIN_SINGLE_REQUEST_TOKENS && durationMs >= MIN_SINGLE_REQUEST_DURATION_MS) {
      return { outputTokens, durationMs };
    }
  }
  return fallback;
}

export interface SessionRound {
  number: number;
  /** 仅由结束尝试的未送达输入合成；没有执行过这一轮，快照仍属于上一个真实轮次。 */
  undeliveredOnly?: boolean;
  /** 只取本轮引擎事件里的回执；不从请求、线程默认值或上一轮推断。 */
  reportedModel?: string;
  reportedEffort?: string;
  /** CLI 明确说明由用户终止；仅 interrupted 不足以推断取消。 */
  cancelledByUser?: boolean;
  inputs: SessionInput[];
  steps: SessionStep[];
  state: SessionState;
  conclusion?: string;
  durationMs?: number;
  /** 本轮模型累计输入 token 数（含缓存读写，按各引擎上报口径） */
  inputTokens?: number;
  /** 本轮模型累计输出 token 数（按各引擎上报口径） */
  outputTokens?: number;
  /** 本轮模型输出/生成有效耗时（毫秒，优先取模型 API 耗时；缺省时前端回退 durationMs） */
  outputDurationMs?: number;
  /** 最近一次已完成的有效单次 LLM 请求的输出 token 数（tok/s 主口径） */
  lastRequestOutputTokens?: number;
  /** 最近一次已完成的有效单次 LLM 请求耗时（毫秒，已剔除工具执行与审批等待） */
  lastRequestDurationMs?: number;
  /** 仅运行中轮次在模型思考阶段携带的实时思考 token 估计值；出现正文/工具调用或轮次结束后清除 */
  thinkingTokens?: number;
  source?: 'terminal';
  diff?: { attempt: number; index: number; files: number; additions: number; deletions: number; fileList?: SessionDiffFile[]; error?: string };
  /** 这一轮实际说话的 Agent（本会话交接后同一会话里会有多个；旧记录没有登记时缺省） */
  agent?: { id: string; engine: string };
  /** 本会话交接后目标 Agent 的第一轮：桌面端在它上方画交接分隔 */
  handoff?: SessionRoundHandoff;
  /** Codex 目标模式自主发起的续跑轮（非用户新发消息） */
  goalContinuation?: boolean;
  /** 本次目标模式下第几次自主续跑（从 1 开始） */
  goalContinuationIndex?: number;
  /** 本轮结构化错误（断网 / 账号认证 / 限额 / 用户打断 / 进程异常） */
  error?: SessionRoundError;
}

/** 判断一轮是否已经产生可能不可幂等重放的工具副作用（写入、执行命令、其他非只读工具或工作区改动） */
export function roundHasSideEffects(round: Pick<SessionRound, 'steps' | 'diff'>): boolean {
  if (round.diff?.files && round.diff.files > 0) return true;
  if (round.diff?.error) return true;
  return round.steps.some(step => {
    if (['text', 'reasoning', 'read', 'search', 'compact', 'goal_check'].includes(step.kind)) return false;
    if (step.kind === 'other' && step.name === '接口重试') return false;
    return true;
  });
}

export interface ClassifiedSessionFault {
  kind: SessionFaultKind;
  summary: string;
  detail: string;
  recoverable: boolean;
}

const EXPLICIT_AUTH_RE = /api[_ -]?key[_ -]?(?:has )?expired|invalid[_ -]?api[_ -]?key|authentication[_ -]?error|token[_ -]?expired|oauth.*expired|invalid[_ -]?credentials|凭据已失效|密钥无效|api\s*key\s*(?:无效|错误|缺失)/i;
const SESSION_ALERT_AUTH_RE = /\b401\b|\bunauthorized\b|\bunauthenticated\b|authenticate\s*失败|no browser is available|agy\s+acp\s+--login|sign-in redirect|account.*expired|未登录|凭据或额度曾报错|没有处于就绪状态的账号|暂无可用账号|已停用|认证失败|鉴权失败|登录失效/i;
const EXPLICIT_QUOTA_RE = /\b429\b|rate[_ -]?limit|too many requests|insufficient[_ -]?quota|quota[_ -]?exceeded|quota\s+reached|billing[_ -]?(?:hard[_ -]?limit|limit[_ -]?reached)|credit\s+balance\s+(?:is\s+)?(?:too low|insufficient)|spend[_ -]?limit|usage[_ -]?limit|余额不足|额度不足|额度已用尽|欠费/i;
const SESSION_STRUCTURED_STATUS_RE = /\b[A-Z][A-Z_]+\s*\(\s*code\s*(\d{3})\s*\)|transport error\s*\(\s*[A-Za-z]+\s*,\s*HTTP\s*(\d{3})\s*\)/i;
const SESSION_ALERT_NETWORK_RE = /\b(?:econnreset|etimedout|enotfound|eai_again|econnrefused|enetunreach|ehostunreach|epipe|esockettimedout|err_network|err_connection_\w+|err_socket_\w+|und_err_\w+|abort_err)\b|\b(?:502|503|504|529)\b|unexpected\s+eof|fetch failed|network\s*(?:error|is unreachable|unreachable|lost|down|timeout|disconnected)|socket\s*(?:hang up|closed|ended|disconnected|timeout)|websocket\s*(?:closed|disconnected|error|reset|timeout|terminated|dropped)|stream\s*(?:disconnected|interrupted|closed|error|ended unexpectedly|timed?\s*out|stalled|hung)|connection\s*(?:reset|refused|closed|lost|error|timed?\s*out|terminated|dropped|failed)|timed?\s*out|request timeout|bad gateway|service unavailable|gateway timeout|overloaded|upstream\s*(?:connect|error|timeout|reset|closed)|broken pipe|tls\s*handshake|ssl\s*error|unable to verify|proxy\s*(?:error|connection)|disconnected from|lost connection|网络(?:中断|异常|错误|不可用|超时|断开)|连接(?:断开|超时|失败|重置|中断|被拒绝|僵死)|无法连接|上游响应(?:超时|流连续[^\n]*(?:无输出|无响应|超时|断开))/i;

/** 提取结构化上游 HTTP 状态码（如 `NOT_FOUND (code 404)`、`UNIMPLEMENTED (code 501)`、`transport error (NotFound, HTTP 404)`）。 */
export function extractStructuredUpstreamHttpCode(rawText?: string | null): number | undefined {
  if (typeof rawText !== 'string' || !rawText.trim()) return undefined;
  const match = SESSION_STRUCTURED_STATUS_RE.exec(rawText);
  if (!match) return undefined;
  const code = Number(match[1] ?? match[2]);
  return Number.isInteger(code) ? code : undefined;
}

/** 脱敏错误正文中的 Digest/Bearer/Basic/Token、Authorization 头、常见 API 密钥及键值对/JSON 敏感字段（支持转义引号，不截断以保留错误码分类） */
export function redactSessionSecrets(raw: string): string {
  return raw
    .replace(/\b(Digest)\s+(?:[A-Za-z0-9_.-]+\s*=\s*(?:"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|[^,\s;}\]\r\n]+)(?:\s*,\s*)?)+/gi, '$1 ***')
    .replace(/\b((?:Proxy-)?Authorization\s*:\s*)(?:"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|(?:Bearer|Basic|Digest|Token)\s+[^\r\n"',;}\]]+|[^\r\n"',;}\]]+)/gi, '$1***')
    .replace(/\b(Bearer|Basic|Token)\s+[A-Za-z0-9._~+/=-]+/gi, '$1 ***')
    .replace(/\b(?:sk|rk|pk|ak|ghp|gho|glpat|AIza)[A-Za-z0-9_-]{8,}\b/g, '***')
    .replace(
      /((?:["']?)(?:[A-Za-z0-9_.-]*(?:api[_-]?key|token|secret|password|passwd|credential|authorization))(?:["']?)\s*[:=]\s*)(?:"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|[^\s"',;}{]+)/gi,
      '$1***',
    );
}

export function redactSessionErrorDetail(raw: string): string {
  const cleaned = redactErrorPayload(raw)
    .replace(/\s+/g, ' ')
    .trim();
  return cleaned.length > 160 ? `${cleaned.slice(0, 159)}…` : cleaned;
}

function redactErrorPayload(raw: string): string {
  return redactSessionSecrets(raw).replace(/https?:\/\/[^\s，。)]+/gi, '[地址已隐藏]');
}

/** 回执是外部输入，不能把端点、凭据、合成消息或默认占位符作为模型 ID 下发。 */
export function publicModelField(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const text = value.trim();
  if (!text || text.length > 160 || /^(default|<synthetic>|unknown)$/i.test(text)
    || /[\x00-\x1f\x7f@]|:\/\/|\b(?:localhost|(?:\d{1,3}\.){3}\d{1,3})\b/i.test(text)) return undefined;
  return redactSessionSecrets(text) === text ? text : undefined;
}

export function recordModelReport(round: SessionRound, model: unknown, effort?: unknown): void {
  const id = publicModelField(model);
  const level = publicModelField(effort);
  if (id) {
    if (round.reportedModel && round.reportedModel !== id) delete round.reportedEffort;
    round.reportedModel = id;
  }
  if (level) round.reportedEffort = level;
}

/** RPC 的 message 可能只有 Forbidden，真正的拒绝原因在 code 或 data.error.code。只取错误字段。 */
export function rpcErrorText(error: unknown, fallback = '请求被拒绝'): string {
  if (typeof error === 'string') return error || fallback;
  if (!error || typeof error !== 'object') return fallback;
  const obj = error as Record<string, unknown>;
  const data = obj.data as Record<string, unknown> | undefined;
  const nested = (data?.error ?? obj.error) as Record<string, unknown> | undefined;
  const fields = [nested, data, obj];
  const code = fields.map(v => v?.code).find(v => typeof v === 'string' && /^[a-z][a-z0-9_]{1,80}$/i.test(v));
  const status = fields.flatMap(v => [v?.httpStatusCode, v?.status, v?.code]).find(v => /^[45]\d\d$/.test(String(v)));
  const message = [obj.message, nested?.message, data?.message].find(v => typeof v === 'string' && v.trim());
  return [status ? `HTTP ${status}` : '', code, message].filter(Boolean).join(' ') || fallback;
}

function upstreamStatus(text: string): number | undefined {
  const match = /\b(?:unexpected status|HTTP(?: error)?|API error:)\s*(\d{3})\b/i.exec(text);
  return extractStructuredUpstreamHttpCode(text) ?? (match ? Number(match[1]) : undefined);
}

/** 渠道/模型拒绝不表示账号失效。错误码可能在很长的客户端名单之后，先判别，再生成安全摘要。 */
export function classifyProviderFault(text: string, status = upstreamStatus(text)): ClassifiedSessionFault | undefined {
  const denied = status === 403 || (status === undefined && /\b403\b/.test(text));
  if ((status === undefined || denied) && /\bclient_not_allowed\b/i.test(text)) {
    const detail = denied ? 'HTTP 403 · client_not_allowed' : 'client_not_allowed';
    return { kind: 'client_not_allowed', summary: '当前渠道不接受此客户端的请求', detail, recoverable: true };
  }
  if (denied || (status === undefined && /\bforbidden\b/i.test(text))) {
    if (EXPLICIT_AUTH_RE.test(text) || EXPLICIT_QUOTA_RE.test(text)) return undefined;
    return { kind: 'forbidden', summary: '服务拒绝了请求，请检查访问权限', detail: denied ? 'HTTP 403 · Forbidden' : 'Forbidden', recoverable: true };
  }
  if ((status === undefined || status === 404 || status === 400) && /\bmodel_(?:not_found|unavailable|not_served)\b|is switched off\b[^\n]+\bis not served|当前服务未提供所选模型/i.test(text)) {
    const code = /\bmodel_(?:not_found|unavailable|not_served)\b/i.exec(text)?.[0] ?? '模型不可用';
    return { kind: 'model_unavailable', summary: '当前服务未提供所选模型', detail: status ? `HTTP ${status} · ${code}` : code, recoverable: true };
  }
  return undefined;
}

/** 仅用于错误载荷，不扫描正常对话里的示例或用户引用。 */
export function publicSessionError(raw: string): string {
  const provider = classifyProviderFault(raw);
  return provider ? `${provider.summary}（${provider.detail}）` : redactErrorPayload(raw);
}

/** 可恢复指会话可以继续交互，不等于可以自动重放同一请求。 */
export function classifySessionFault(rawText?: string | null): ClassifiedSessionFault | undefined {
  if (typeof rawText !== 'string' || !rawText.trim()) return undefined;
  const structuredCode = upstreamStatus(rawText);
  const provider = classifyProviderFault(rawText, structuredCode);
  if (provider) return provider;
  const detail = redactSessionErrorDetail(rawText);
  // 优先按结构化上游状态码分类（如 `NOT_FOUND (code 404)`、`UNIMPLEMENTED (code 501)`、`transport error (..., HTTP 404)`），
  // 避免报错正文里的普通词语（如 billing/token）反客为主覆盖真实状态码。
  if (structuredCode !== undefined) {
    if (structuredCode === 401 || ((structuredCode === 403 || structuredCode === 400) && EXPLICIT_AUTH_RE.test(rawText))) {
      return { kind: 'auth', summary: '账号认证失败或凭据已失效', detail, recoverable: true };
    }
    if (structuredCode === 429 || ((structuredCode === 403 || structuredCode === 400) && EXPLICIT_QUOTA_RE.test(rawText))) {
      return { kind: 'quota', summary: '触发模型限额或频率限制', detail, recoverable: true };
    }
    if (structuredCode === 404 && extractStructuredUpstreamHttpCode(rawText) === 404) {
      return { kind: 'network', summary: '上游接口返回 404（实体未找到）', detail, recoverable: true };
    }
    if (structuredCode >= 500 && structuredCode <= 599) {
      const summary = structuredCode === 502 || structuredCode === 503 || structuredCode === 504 || structuredCode === 529
        ? '网络连接中断'
        : '上游服务内部异常';
      return { kind: 'network', summary, detail, recoverable: true };
    }
    return undefined;
  }
  if (EXPLICIT_AUTH_RE.test(rawText) || SESSION_ALERT_AUTH_RE.test(rawText)) {
    return { kind: 'auth', summary: '账号认证失败或凭据已失效', detail, recoverable: true };
  }
  if (EXPLICIT_QUOTA_RE.test(rawText) || /billing|credit\s+balance|限额冷却/i.test(rawText)) {
    return { kind: 'quota', summary: '触发模型限额或频率限制', detail, recoverable: true };
  }
  if (SESSION_ALERT_NETWORK_RE.test(rawText)) {
    return { kind: 'network', summary: '网络连接中断', detail, recoverable: true };
  }
  return undefined;
}

export function buildRoundError(
  round: Pick<SessionRound, 'steps' | 'diff'>,
  rawText: string | undefined,
  opts: { userCancelled?: boolean; fallbackKind?: SessionFaultKind; fallbackSummary?: string } = {},
): SessionRoundError {
  const hadSideEffects = roundHasSideEffects(round);
  if (opts.userCancelled) {
    return {
      kind: 'user_cancelled',
      summary: '这一轮已手动打断',
      retryable: !hadSideEffects,
      hadSideEffects,
    };
  }
  const classified = classifySessionFault(rawText);
  if (classified) {
    return {
      kind: classified.kind,
      summary: classified.summary,
      detail: classified.detail,
      retryable: !hadSideEffects,
      hadSideEffects,
    };
  }
  const detail = rawText?.trim() ? redactSessionErrorDetail(rawText) : undefined;
  return {
    kind: opts.fallbackKind ?? 'process_fatal',
    summary: opts.fallbackSummary ?? (detail || '本轮执行失败'),
    ...(detail ? { detail } : {}),
    retryable: !hadSideEffects,
    hadSideEffects,
  };
}

/** 交接分隔的内容：谁交给谁、从第几次尝试接过来、补充说明 */
export interface SessionRoundHandoff {
  fromAgentId?: string;
  toAgentId: string;
  fromAttempt: number;
  /** 本次交接显式指定的目标模型 */
  model?: string;
  /** 本次交接显式指定的目标推理强度 */
  effort?: string;
  note?: string;
  at: string;
  /** 目标 Agent 接回了它自己以前的原生会话（2A），而不是开新会话 */
  resumedNative?: boolean;
  /** 带摘要新开会话：同一个 Agent 换了一个干净的上下文接着做 */
  fresh?: boolean;
}

/** 只认最后一行的精确声明；不猜正文里的完成措辞。 */
export function sessionConclusion(text: string): { state: 'question' | 'review' | 'waiting'; text: string } {
  const lines = text.trimEnd().split('\n');
  const last = lines.at(-1)?.trim();
  const state = last === '状态：完成' ? 'review' : last === '状态：等你回答' ? 'question' : 'waiting';
  if (state !== 'waiting') lines.pop();
  return { state, text: lines.join('\n').trimEnd() };
}

export function sessionStepKind(name: string): SessionStepKind {
  if (['Read', 'ReadFile', 'read_file'].includes(name)) return 'read';
  if (['Glob', 'Grep', 'Search', 'WebSearch', 'WebFetch', 'search_web'].includes(name)) return 'search';
  if (['Edit', 'Write', 'NotebookEdit', 'apply_patch', 'edit_file', 'write_file'].includes(name)) return 'edit';
  if (['Bash', 'PowerShell', 'exec_command', 'shell_command', 'run_command'].includes(name)) return 'command';
  return 'other';
}

export interface IncrementalReplayParser {
  feedLines(lines: string[], entries: InboxEntry[], acked: number): void;
  /** Byte offset immediately after the last settled (completed) round. */
  readonly stableOffset: number;
  readonly stableRounds: SessionRound[];
  /** Optional snapshot key per settled round (undefined skips consuming a diff snapshot, e.g. boundary-less early error). */
  readonly stableSnapshotKeys?: ReadonlyArray<string | undefined>;
  /** Latest context window usage observed from the log stream, if any. */
  readonly contextUsage?: SessionContextUsage;
  /** Latest native or inferred Goal Mode state observed from the log stream, if any. */
  readonly goalState?: SessionGoalState;
  /** Whether an explicit goal clear was observed in this attempt's log stream. */
  readonly goalCleared?: boolean;
  /** Whether an already-settled round was reopened by a post-end_turn wakeup (e.g. agy background task). */
  readonly hasOpenWakeup?: boolean;
  /** Isolated snapshots of currently open (unsettled) rounds. */
  tailRounds(entries: InboxEntry[], acked: number): SessionRound[];
  /** Input keys already matched to log events. */
  usedKeys(): ReadonlySet<string>;
  /** Whether this parser must reparse from byte 0 (either on its own or after new entries append). */
  needsFullReparse(newEntries?: InboxEntry[]): boolean;
  /** 没有新日志行时按 inbox 里新送达的控制条目更新解析状态（agy：空闲的唤醒轮被打断）；没有要处理的条目时什么都不做 */
  applyEntries?(entries: InboxEntry[], acked: number): void;
  clone(): IncrementalReplayParser;
}

export function cloneSessionRound(round: SessionRound): SessionRound {
  return {
    ...round,
    inputs: round.inputs.map(input => ({ ...input })),
    steps: round.steps.map(cloneReplayStep),
    ...(round.error ? { error: { ...round.error, ...(round.error.retrySource ? { retrySource: { ...round.error.retrySource } } : {}) } } : {}),
  };
}

export function entryDelivered(entry: InboxEntry, acked: number): boolean {
  return (entry as InboxEntry & { delivered?: boolean }).delivered ?? entry.seq <= acked;
}

export function syncRoundInputDelivery(rounds: SessionRound[], entries: InboxEntry[], acked: number): SessionRound[] {
  if (!rounds.length || !entries.length) return rounds;
  const deliveredBySeq = new Map<number, boolean>();
  for (const entry of entries) deliveredBySeq.set(entry.seq, entryDelivered(entry, acked));
  let changed = false;
  const next = rounds.map(round => {
    let roundChanged = false;
    const inputs = round.inputs.map(input => {
      const target = deliveredBySeq.get(input.seq);
      if (target === undefined || target === input.delivered) return input;
      roundChanged = true;
      return { ...input, delivered: target };
    });
    if (!roundChanged) return round;
    changed = true;
    return { ...round, inputs };
  });
  return changed ? next : rounds;
}

const inputKey = (entry: InboxEntry) => `${(entry as InboxEntry & { attempt?: number }).attempt ?? 1}:${entry.seq}`;

const candidateTextCache = new WeakMap<InboxEntry, string | null>();
function candidateText(entry: InboxEntry): string | undefined {
  const hit = candidateTextCache.get(entry);
  if (hit !== undefined) return hit === null ? undefined : hit;
  let parsed: string | undefined;
  try { parsed = JSON.parse(candidateLine(entry)).message?.content?.[0]?.text; } catch { parsed = undefined; }
  candidateTextCache.set(entry, parsed ?? null);
  return parsed;
}

export interface ParsedClaudeCommand {
  /** 不含前导 `/` 的小写命令/技能名，供匹配比较 */
  name: string;
  /** 保留原始大小写且带前导 `/` 的命令名，供终端回放展示 */
  displayName: string;
  /** 统一换行并去除首尾空白后的参数正文 */
  args: string;
}

/**
 * 解析 Claude Code 在 `--replay-user-messages` 与项目 JSONL 中对斜杠命令/技能的 XML 改写：
 * `<command-message>grill-me</command-message>\n<command-name>/grill-me</command-name>\n<command-args>...</command-args>`
 * 以及内置命令 `<command-name>/compact</command-name>\n<command-message>compact</command-message>\n<command-args></command-args>`。
 * 仅当整条消息完全由这些标签及空白组成时才解析，避免误伤正文中讨论 XML 标签的普通用户消息。
 */
export function parseClaudeCommandEnvelope(raw: string): ParsedClaudeCommand | undefined {
  const trimmed = raw.trim();
  if (!trimmed.startsWith('<command-')) return undefined;
  let pos = 0;
  let seenMessage = false;
  let seenName = false;
  let seenArgs = false;
  let rawName = '';
  let rawArgs = '';
  while (pos < trimmed.length) {
    while (pos < trimmed.length && /\s/.test(trimmed[pos])) pos++;
    if (pos >= trimmed.length) break;
    if (trimmed.startsWith('<command-message>', pos)) {
      if (seenMessage) return undefined;
      const start = pos + '<command-message>'.length;
      const end = trimmed.indexOf('</command-message>', start);
      if (end === -1) return undefined;
      seenMessage = true;
      pos = end + '</command-message>'.length;
    } else if (trimmed.startsWith('<command-name>', pos)) {
      if (seenName) return undefined;
      const start = pos + '<command-name>'.length;
      const end = trimmed.indexOf('</command-name>', start);
      if (end === -1) return undefined;
      rawName = trimmed.slice(start, end).trim();
      seenName = true;
      pos = end + '</command-name>'.length;
    } else if (trimmed.startsWith('<command-args', pos)) {
      if (seenArgs) return undefined;
      const afterTag = pos + '<command-args'.length;
      if (trimmed[afterTag] === '>') {
        const start = afterTag + 1;
        const end = trimmed.lastIndexOf('</command-args>');
        if (end < start) return undefined;
        rawArgs = trimmed.slice(start, end);
        seenArgs = true;
        pos = end + '</command-args>'.length;
      } else {
        let closePos = afterTag;
        while (closePos < trimmed.length && /\s/.test(trimmed[closePos])) closePos++;
        if (!trimmed.startsWith('/>', closePos)) return undefined;
        rawArgs = '';
        seenArgs = true;
        pos = closePos + 2;
      }
    } else {
      return undefined;
    }
  }
  if (!seenName || !rawName || /\s/.test(rawName)) return undefined;
  const normalizedName = rawName.replace(/^\/+/, '');
  if (!normalizedName) return undefined;
  return {
    name: normalizedName.toLowerCase(),
    displayName: `/${normalizedName}`,
    args: rawArgs.replace(/\r\n/g, '\n').trim(),
  };
}

function formatClaudeCommandEnvelope(raw: string): string {
  const parsed = parseClaudeCommandEnvelope(raw);
  if (!parsed) return raw;
  return parsed.args ? `${parsed.displayName} ${parsed.args}` : parsed.displayName;
}

function parseSlashCommandText(raw: string): ParsedClaudeCommand | undefined {
  const trimmed = raw.replace(/\r\n/g, '\n').trim();
  if (!trimmed.startsWith('/')) return undefined;
  const wsIdx = trimmed.search(/\s/);
  const head = wsIdx === -1 ? trimmed : trimmed.slice(0, wsIdx);
  const normalizedName = head.replace(/^\/+/, '');
  if (!normalizedName) return undefined;
  const args = wsIdx === -1 ? '' : trimmed.slice(wsIdx + 1).trim();
  return { name: normalizedName.toLowerCase(), displayName: `/${normalizedName}`, args };
}

function extractSingleXmlTag(raw: string, tag: string): string | undefined {
  const trimmed = raw.trim();
  const open = `<${tag}>`;
  const close = `</${tag}>`;
  if (!trimmed.startsWith(open) || !trimmed.endsWith(close)) return undefined;
  return trimmed.slice(open.length, trimmed.length - close.length);
}

function isClaudeLocalCommandMetaText(raw: string): boolean {
  return extractSingleXmlTag(raw, 'local-command-stdout') !== undefined
    || extractSingleXmlTag(raw, 'local-command-stderr') !== undefined
    || extractSingleXmlTag(raw, 'local-command-caveat') !== undefined;
}

const CLAUDE_MAINTENANCE_COMMANDS = new Set(['compact', 'clear', 'context', 'cost']);

function extractClaudeUserText(message: unknown): string {
  if (typeof message === 'string') return message;
  if (!message || typeof message !== 'object') return '';
  const content = (message as { content?: unknown }).content;
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter((block): block is { type?: unknown; text?: unknown } => Boolean(block && typeof block === 'object' && (block as { type?: unknown }).type === 'text' && typeof (block as { text?: unknown }).text === 'string'))
    .map(block => block.text as string)
    .join('\n');
}

/** 只识别原生目标回执；工具返回和普通 assistant 文本不触发即时推送。 */
export function isClaudeGoalBoundary(event: Record<string, unknown>): boolean {
  if (event?.type === 'system' && (event.subtype === 'notification' || event.subtype === 'informational')) {
    const notice = typeof event.message === 'string' ? event.message : event.content;
    return typeof notice === 'string' && Boolean(parseClaudeGoalPausedNotification(notice));
  }
  if (event?.type === 'user') {
    const text = extractClaudeUserText(event.message);
    return Boolean(text && (parseClaudeStopHookFeedback(text) || parseClaudeGoalStdout(text)));
  }
  if (event?.type !== 'assistant') return false;
  if (typeof event.local_command_source === 'string') return Boolean(parseClaudeGoalStdout(event.local_command_source));
  return (event.message as { model?: string } | undefined)?.model === '<synthetic>'
    && Boolean(parseClaudeGoalStdout(extractClaudeUserText(event.message)));
}

function isSyntheticClaudeUserEvent(event: { isMeta?: unknown; isCompactSummary?: unknown; isVisibleInTranscriptOnly?: unknown; isSynthetic?: unknown }): boolean {
  return event.isMeta === true || event.isCompactSummary === true || event.isVisibleInTranscriptOnly === true || event.isSynthetic === true;
}

/** 任何 UserPromptSubmit 回调（不论是否带 prompt）：普通输入一定触发，本地命令不会。 */
function isUserPromptSubmitHook(event: Record<string, unknown>): boolean {
  const req = event.type === 'control_request' ? event.request as { subtype?: unknown; input?: { hook_event_name?: unknown } } | undefined : undefined;
  return req?.subtype === 'hook_callback' && req.input?.hook_event_name === 'UserPromptSubmit';
}

/**
 * 本地命令（/compact、/clear、/context、/cost）在 stream-json 里不回显输入，只有 model 为 <synthetic>、
 * 带 local_command_source 的输出（/context）或 compact_boundary（/compact）。命令按 inbox 顺序串行执行，
 * 归给最早一条尚未消费的命令。
 */
function nextClaudeCommand(commands: readonly InboxEntry[], isUsed: (entry: InboxEntry) => boolean, prefer?: string): InboxEntry | undefined {
  const pending = commands.filter(entry => !isUsed(entry)).sort((a, b) => a.seq - b.seq);
  return (prefer ? pending.find(entry => claudeCommandName(entry) === prefer) : undefined) ?? pending[0];
}

function claudeCommandName(entry: InboxEntry): string {
  return (entry.commandName || entry.text?.replace(/^\//, '').split(/\s+/)[0] || '').toLowerCase();
}

function matchesParsedCommandText(raw: string | undefined, target: ParsedClaudeCommand): boolean {
  if (raw === undefined) return false;
  const parsed = parseSlashCommandText(raw);
  return Boolean(parsed && parsed.name === target.name && parsed.args === target.args);
}

function canFallbackToEntryText(entry: InboxEntry, rawCandidate: string | undefined): boolean {
  return entry.kind !== 'prompt'
    && Boolean(entry.attachments?.length)
    && Boolean(entry.text)
    && entry.text !== rawCandidate;
}

function matchesClaudeCommandEntry(entry: InboxEntry, parsedReplay: ParsedClaudeCommand, rawCandidate = candidateText(entry) ?? entry.text): boolean {
  if (matchesParsedCommandText(rawCandidate, parsedReplay)) return true;
  return canFallbackToEntryText(entry, rawCandidate) && matchesParsedCommandText(entry.text, parsedReplay);
}

function hookPromptCompatibleWithReplay(hookPrompt: string, parsedReplay?: ParsedClaudeCommand): boolean {
  if (!parsedReplay) return true;
  const parsedHook = parseSlashCommandText(hookPrompt);
  if (!parsedHook || parsedHook.args !== parsedReplay.args) return false;
  return parsedReplay.name === parsedHook.name
    || parsedReplay.name.endsWith(`:${parsedHook.name}`)
    || parsedHook.name.endsWith(`:${parsedReplay.name}`);
}

function findMatchingClaudeByCommand(
  candidates: readonly InboxEntry[],
  isUsed: (entry: InboxEntry) => boolean,
  target: ParsedClaudeCommand,
): InboxEntry | undefined {
  const byRaw = candidates.find(candidate => !isUsed(candidate) && matchesParsedCommandText(candidateText(candidate) ?? candidate.text, target));
  if (byRaw) return byRaw;
  return candidates.find(candidate => {
    if (isUsed(candidate)) return false;
    const rawCandidate = candidateText(candidate) ?? candidate.text;
    return canFallbackToEntryText(candidate, rawCandidate) && matchesParsedCommandText(candidate.text, target);
  });
}

/** Claude Code 在结果的 errors 里夹带的内部诊断行（如 `[ede_diagnostic] result_type=user …`），不是给人看的错误 */
const CLAUDE_INTERNAL_DIAGNOSTIC = /^\[\w+_diagnostic\]/;

/**
 * 一条 result 给人看的文字：有 result 文本就用它；否则取 errors，去掉 CLI 内部诊断行。
 * 被打断的一轮不是出错，errors 一律不当结论。
 */
export function claudeResultText(event: { result?: unknown; errors?: unknown }, interrupted = false): string {
  if (typeof event.result === 'string') return event.result;
  if (interrupted || !Array.isArray(event.errors)) return '';
  return event.errors.map(String).filter(line => !CLAUDE_INTERNAL_DIAGNOSTIC.test(line.trim())).join('\n').trim();
}

/**
 * 回显格式认不出时的兜底：`--replay-user-messages` 的回显（isReplay）只来自 inbox，CLI 又按序消费 stdin，
 * 所以它就是最早一条还没对上的输入。只认写入时刻不晚于回显的输入，避免把以后才发的消息算进旧轮次；
 * 只兜底追加的消息：首轮任务提示词（kind: 'prompt'）有自己的包裹文本匹配，最早的一条是它或命令时都不兜底；
 * 认得出的斜杠命令回显（`<command-name>`）对不上时按原规则留着，不走这里。
 */
function earliestUnusedClaudeInput(inputs: InboxEntry[], commandInputs: InboxEntry[], isUsed: (entry: InboxEntry) => boolean, echoedAt: unknown): InboxEntry | undefined {
  const echoMs = typeof echoedAt === 'string' ? Date.parse(echoedAt) : NaN;
  const earliest = [...inputs, ...commandInputs].filter(entry => !isUsed(entry)).sort((a, b) => a.seq - b.seq)[0];
  if (!earliest || earliest.kind || !inputs.includes(earliest)) return undefined;
  const entryMs = Date.parse(earliest.at);
  return Number.isFinite(echoMs) && Number.isFinite(entryMs) && entryMs > echoMs ? undefined : earliest;
}

function findMatchingClaudeEntry(
  candidates: readonly InboxEntry[],
  isUsed: (entry: InboxEntry) => boolean,
  replayedText: string,
  parsedReplay?: ParsedClaudeCommand,
  hookPrompt?: string,
): InboxEntry | undefined {
  const exact = candidates.find(candidate => !isUsed(candidate) && (candidateText(candidate) ?? candidate.text) === replayedText);
  if (exact) return exact;
  const parsed = parsedReplay ?? parseClaudeCommandEnvelope(replayedText);
  if (parsed) {
    const byEnvelope = findMatchingClaudeByCommand(candidates, isUsed, parsed);
    if (byEnvelope) return byEnvelope;
  }
  if (hookPrompt && hookPrompt !== replayedText && hookPromptCompatibleWithReplay(hookPrompt, parsed)) {
    const byHookExact = candidates.find(candidate => !isUsed(candidate) && (candidateText(candidate) ?? candidate.text) === hookPrompt);
    if (byHookExact) return byHookExact;
    const parsedHook = parseSlashCommandText(hookPrompt);
    if (parsedHook) {
      return findMatchingClaudeByCommand(candidates, isUsed, parsedHook);
    }
  }
  return undefined;
}

function extractUserPromptSubmitHookPrompt(event: Record<string, unknown>): string | undefined {
  if (event.type !== 'control_request') return undefined;
  const req = event.request as { subtype?: unknown; input?: { hook_event_name?: unknown; prompt?: unknown } } | undefined;
  if (req?.subtype !== 'hook_callback' || req.input?.hook_event_name !== 'UserPromptSubmit') return undefined;
  return typeof req.input.prompt === 'string' && req.input.prompt ? req.input.prompt : undefined;
}

interface ClaudeHookMatch {
  kind: 'prompt' | 'command';
  entry: InboxEntry;
  entryKey: string;
  hookPrompt: string;
  openedRound: boolean;
  hadStepsBefore: boolean;
}

function replayMatchesHookMatch(
  match: Pick<ClaudeHookMatch, 'entry' | 'hookPrompt'>,
  replayedText: string,
  parsedReplay?: ParsedClaudeCommand,
): boolean {
  const rawCandidate = candidateText(match.entry) ?? match.entry.text;
  if (replayedText === match.hookPrompt || replayedText === rawCandidate) return true;
  const parsed = parsedReplay ?? parseClaudeCommandEnvelope(replayedText);
  if (!parsed) return false;
  if (matchesClaudeCommandEntry(match.entry, parsed, rawCandidate)) return true;
  return hookPromptCompatibleWithReplay(match.hookPrompt, parsed);
}

class ClaudeReplayParser implements IncrementalReplayParser {
  private _stableOffset = 0;
  private _consumedBytes = 0;
  private _stableRounds: SessionRound[] = [];
  private _stableSnapshotKeys: Array<string | undefined> = [];
  private snapshotSeq = 0;
  private turnSawBoundaryOrOutput = false;
  private _contextUsage?: SessionContextUsage;
  private _goalState?: SessionGoalState;
  private _goalCleared = false;
  private turnGoalPaused = false;
  private lastModel?: string;
  private contextWindow?: number;
  private modelWindows = new Map<string, number>();
  private turnSawAssistantUsage = false;
  private turnInputByMsgId = new Map<string, number>();
  private turnOutputByMsgId = new Map<string, number>();
  private turnAnonymousOutputSeq = 0;
  private activeCommandName?: string;
  private lastHookPrompt?: string;
  private pendingHookMatches: ClaudeHookMatch[] = [];
  private current: SessionRound | undefined;
  private used = new Set<string>();
  private tools = new Map<string, SessionStep>();
  private retiredToolIds = new Set<string>();
  private unmatchedUserTexts = new Set<string>();
  private unmatchedCommands: ParsedClaudeCommand[] = [];
  /** 没对上任何输入的回显（isReplay）的时刻：读日志时对应的 inbox 条目还没读到，之后到了要整段重放 */
  private unmatchedReplayAts: number[] = [];
  private forceReparse = false;
  private inCommandTurn = false;
  /** 上一个 result 之后是否收到过 UserPromptSubmit 回调或普通输入的回显；都没有时这一轮是本地命令（与 relay 的快照判定同口径） */
  private turnHasPrompt = false;
  private tracker: TurnTracker;

  constructor(tracker = new TurnTracker()) {
    this.tracker = tracker;
  }

  get stableOffset(): number { return this._stableOffset; }
  get stableRounds(): SessionRound[] { return this._stableRounds; }
  get stableSnapshotKeys(): ReadonlyArray<string | undefined> { return this._stableSnapshotKeys; }
  get contextUsage(): SessionContextUsage | undefined { return this._contextUsage ? { ...this._contextUsage } : undefined; }
  get goalState(): SessionGoalState | undefined { return cloneSessionGoalState(this._goalState); }
  get goalCleared(): boolean { return this._goalCleared; }
  usedKeys(): ReadonlySet<string> { return this.used; }

  private applyClaudeGoalStdout(parsedGoal: ParsedClaudeGoalStdout, at: string): void {
    if (parsedGoal.kind === 'set') {
      this.turnGoalPaused = false;
      this._goalCleared = false;
      this._goalState = {
        objective: parsedGoal.condition,
        status: 'active',
        iterations: 0,
        startedAt: at,
        updatedAt: at,
        source: 'user',
        capabilities: goalCapabilitiesForEngine('claude-code'),
      };
    } else if (parsedGoal.kind === 'active') {
      this._goalCleared = false;
      this._goalState = {
        ...(this._goalState ?? {
          startedAt: at,
          source: 'user' as const,
          capabilities: goalCapabilitiesForEngine('claude-code'),
        }),
        objective: parsedGoal.condition,
        status: this._goalState?.status === 'usageLimited' || this._goalState?.status === 'paused' ? this._goalState.status : 'active',
        ...(parsedGoal.detail ? { statusDetail: parsedGoal.detail } : {}),
        updatedAt: at,
      };
    } else {
      this._goalState = undefined;
      this._goalCleared = true;
      this.turnGoalPaused = false;
    }
  }

  needsFullReparse(newEntries?: InboxEntry[]): boolean {
    if (this.forceReparse) return true;
    if (!newEntries || !this.unmatchedUserTexts.size) return false;
    return newEntries.some(entry => {
      if ((entry.kind !== 'prompt' && entry.kind !== 'command' && entry.kind) || this.used.has(inputKey(entry))) return false;
      const rawCandidate = candidateText(entry) ?? entry.text;
      if (rawCandidate === undefined) return false;
      if (this.unmatchedUserTexts.has(rawCandidate)) return true;
      if (!entry.kind && this.unmatchedReplayAts.some(at => !(Date.parse(entry.at) > at))) return true;
      return this.unmatchedCommands.some(cmd => matchesClaudeCommandEntry(entry, cmd, rawCandidate));
    });
  }

  clone(): IncrementalReplayParser {
    const copy = new ClaudeReplayParser(this.tracker.clone());
    copy._stableOffset = this._stableOffset;
    copy._consumedBytes = this._consumedBytes;
    copy._stableRounds = this._stableRounds.slice();
    copy._stableSnapshotKeys = this._stableSnapshotKeys.slice();
    copy.snapshotSeq = this.snapshotSeq;
    copy.turnSawBoundaryOrOutput = this.turnSawBoundaryOrOutput;
    copy._contextUsage = this._contextUsage ? { ...this._contextUsage } : undefined;
    copy._goalState = cloneSessionGoalState(this._goalState);
    copy._goalCleared = this._goalCleared;
    copy.turnGoalPaused = this.turnGoalPaused;
    copy.lastModel = this.lastModel;
    copy.contextWindow = this.contextWindow;
    copy.modelWindows = new Map(this.modelWindows);
    copy.turnSawAssistantUsage = this.turnSawAssistantUsage;
    copy.turnInputByMsgId = new Map(this.turnInputByMsgId);
    copy.turnOutputByMsgId = new Map(this.turnOutputByMsgId);
    copy.turnAnonymousOutputSeq = this.turnAnonymousOutputSeq;
    copy.activeCommandName = this.activeCommandName;
    copy.lastHookPrompt = this.lastHookPrompt;
    copy.pendingHookMatches = this.pendingHookMatches.map(item => ({ ...item }));
    copy.used = new Set(this.used);
    copy.retiredToolIds = new Set(this.retiredToolIds);
    copy.unmatchedUserTexts = new Set(this.unmatchedUserTexts);
    copy.unmatchedCommands = this.unmatchedCommands.slice();
    copy.unmatchedReplayAts = this.unmatchedReplayAts.slice();
    copy.forceReparse = this.forceReparse;
    copy.inCommandTurn = this.inCommandTurn;
    copy.turnHasPrompt = this.turnHasPrompt;
    if (this.current) {
      copy.current = cloneSessionRound(this.current);
      for (const step of copy.current.steps) {
        if (this.tools.has(step.id)) copy.tools.set(step.id, step);
      }
    }
    return copy;
  }

  tailRounds(entries: InboxEntry[], acked: number): SessionRound[] {
    if (!this.current) return [];
    return syncRoundInputDelivery([cloneSessionRound(this.current)], entries, acked);
  }

  feedLines(lines: string[], entries: InboxEntry[], acked: number): void {
    const inputs = entries.filter(entry => entry.kind === 'prompt' || !entry.kind);
    const commandInputs = entries.filter(entry => entry.kind === 'command');
    const ensure = () => {
      if (!this.current || this.current.state !== 'running') {
        this.current = { number: this._stableRounds.length + 1, inputs: [], steps: [], state: 'running' };
      }
      return this.current;
    };
    const rollbackHookMatch = (match: ClaudeHookMatch) => {
      this.used.delete(match.entryKey);
      if (match.kind === 'command') {
        this.inCommandTurn = false;
        this.activeCommandName = undefined;
        return;
      }
      if (this.current) {
        let idx = -1;
        for (let i = this.current.inputs.length - 1; i >= 0; i--) {
          if (this.current.inputs[i].seq === match.entry.seq) { idx = i; break; }
        }
        if (idx >= 0) this.current.inputs.splice(idx, 1);
        if (match.openedRound && this.current.inputs.length === 0 && this.current.steps.length === 0) {
          this.current = undefined;
        }
      }
    };
    const resolvedWindow = (): number | undefined => {
      if (this.lastModel) {
        const known = this.modelWindows.get(this.lastModel);
        if (known) return known;
        const explicit = inferClaudeExplicitWindow(this.lastModel);
        if (explicit) return explicit;
      }
      return this.contextWindow;
    };
    const absorbModelUsage = (modelUsage: unknown) => {
      if (!modelUsage || typeof modelUsage !== 'object' || Array.isArray(modelUsage)) return;
      for (const [modelName, raw] of Object.entries(modelUsage as Record<string, unknown>)) {
        const cw = positiveInt((raw as { contextWindow?: unknown } | undefined)?.contextWindow);
        if (cw) this.modelWindows.set(modelName, cw);
      }
      const matched = (this.lastModel ? this.modelWindows.get(this.lastModel) : undefined)
        ?? [...this.modelWindows.values()].reduce<number | undefined>((max, v) => (max === undefined || v > max ? v : max), undefined);
      if (matched) this.contextWindow = matched;
    };
    const pendingCommand = (prefer?: string) => nextClaudeCommand(commandInputs, candidate => this.used.has(inputKey(candidate)), prefer);
    const beginImplicitCommand = (prefer?: string) => {
      const entry = pendingCommand(prefer)!;
      this.used.add(inputKey(entry));
      this.inCommandTurn = true;
      this.activeCommandName = claudeCommandName(entry);
    };
    // 有待执行的命令、且这一轮既没有回显也没有 UserPromptSubmit：只可能是本地命令。
    // 不开新轮次，否则与 relay 的快照账本错位；没有待执行命令时保持原样。
    const implicitCommandTurn = () => !this.inCommandTurn && !this.current && !this.turnHasPrompt && Boolean(pendingCommand());
    for (const line of lines) {
      this._consumedBytes += Buffer.byteLength(line) + 1;
      let event;
      try { event = JSON.parse(line); } catch { continue; }
      // 子代理的消息不是顶层轮次；仍由 CLI 自己的工具调用表示。
      if (event.parent_tool_use_id) continue;
      const ended = this.tracker.line(line);
      if (isUserPromptSubmitHook(event)) {
        this.turnHasPrompt = true;
        this.turnSawBoundaryOrOutput = true;
      }
      const hookPrompt = extractUserPromptSubmitHookPrompt(event);
      if (hookPrompt) {
        // Claude Code 2.1.x 在首轮思考完成后才延迟输出 user isReplay=true；
        // 收到 UserPromptSubmit hook 即说明 CLI 已受理该输入，提前绑定以立即进入 running 轮次，
        // 后续 isReplay 到达时去重确认（若紧随不相干回显且尚未产出任何步骤则自动回滚）。
        const parsedHook = parseSlashCommandText(hookPrompt);
        const cmdEntry = findMatchingClaudeEntry(commandInputs, candidate => this.used.has(inputKey(candidate)), hookPrompt, parsedHook);
        if (cmdEntry) {
          const entryKey = inputKey(cmdEntry);
          this.used.add(entryKey);
          this.inCommandTurn = true;
          this.activeCommandName = (cmdEntry.commandName || cmdEntry.text?.replace(/^\//, '').split(/\s+/)[0] || '').toLowerCase();
          this.pendingHookMatches.push({ kind: 'command', entry: cmdEntry, entryKey, hookPrompt, openedRound: false, hadStepsBefore: false });
          this.lastHookPrompt = undefined;
          continue;
        }
        const entry = findMatchingClaudeEntry(inputs, candidate => this.used.has(inputKey(candidate)), hookPrompt, parsedHook);
        if (entry) {
          const entryKey = inputKey(entry);
          const openedRound = !this.current || this.current.state !== 'running';
          const hadStepsBefore = Boolean(!openedRound && this.current?.steps.length);
          this.inCommandTurn = false;
          this.activeCommandName = undefined;
          this.used.add(entryKey);
          const delivered = entryDelivered(entry, acked);
          ensure().inputs.push({ seq: entry.seq, text: entry.text ?? formatClaudeCommandEnvelope(hookPrompt), at: entry.at, delivered, ...inputAttachments(entry), ...inputSkills(entry), ...inputActor(entry), ...inputClientId(entry) });
          this.pendingHookMatches.push({ kind: 'prompt', entry, entryKey, hookPrompt, openedRound, hadStepsBefore });
          this.lastHookPrompt = undefined;
          continue;
        }
        this.lastHookPrompt = hookPrompt;
        this.unmatchedUserTexts.add(hookPrompt);
        if (parsedHook) this.unmatchedCommands.push(parsedHook);
        continue;
      }
      if (event.type === 'system') {
        if (event.subtype === 'init' && typeof event.model === 'string' && event.model.trim()) {
          this.lastModel = event.model.trim();
        } else if (event.subtype === 'thinking_tokens') {
          if (!this.inCommandTurn && this.current && this.current.state === 'running') {
            const est = positiveInt(event.estimated_tokens);
            if (est !== undefined) this.current.thinkingTokens = est;
          }
        } else if (event.subtype === 'compact_boundary') {
          if (implicitCommandTurn()) beginImplicitCommand('compact');
          if (!this.inCommandTurn && this.current) {
            this.current.steps.push({
              kind: 'compact',
              id: `compact-${this.current.number}-${this.current.steps.length}`,
              name: '上下文已自动压缩',
              status: 'ok',
            });
          }
          const meta = event.compact_metadata as { post_tokens?: unknown } | undefined;
          const postTokens = nonNegativeInt(meta?.post_tokens);
          const cw = resolvedWindow();
          if (postTokens !== undefined) {
            this._contextUsage = { usedTokens: postTokens, ...(cw ? { contextWindowTokens: cw } : {}), source: 'claude' };
          } else {
            this._contextUsage = undefined;
          }
          this.turnSawAssistantUsage = false;
        } else if (event.subtype === 'notification' || event.subtype === 'informational') {
          const rawNotice = typeof event.message === 'string'
            ? event.message
            : typeof event.content === 'string'
              ? event.content
              : '';
          const paused = rawNotice ? parseClaudeGoalPausedNotification(rawNotice) : undefined;
          if (paused) {
            const at = typeof event.timestamp === 'string' ? event.timestamp : new Date().toISOString();
            this.turnGoalPaused = true;
            this._goalCleared = false;
            this._goalState = this._goalState
              ? { ...this._goalState, status: paused.status, statusDetail: paused.detail, updatedAt: at }
              : {
                  objective: '当前目标',
                  status: paused.status,
                  statusDetail: paused.detail,
                  startedAt: at,
                  updatedAt: at,
                  source: 'engine',
                  capabilities: goalCapabilitiesForEngine('claude-code'),
                };
          }
        }
        continue;
      }
      if (event.type === 'user' && (Array.isArray(event.message?.content) || typeof event.message?.content === 'string')) {
        const text = extractClaudeUserText(event.message);
        const stopFeedback = text ? parseClaudeStopHookFeedback(text) : undefined;
        if (stopFeedback) {
          const at = typeof event.timestamp === 'string' ? event.timestamp : new Date().toISOString();
          const round = ensure();
          const nextIter = (this._goalState?.iterations ?? 0) + 1;
          round.steps.push({
            kind: 'goal_check',
            id: `claude-goal-check-${round.number}-${nextIter}-${round.steps.length}`,
            name: `目标校验 #${nextIter} 未通过`,
            text: stopFeedback.reason,
            status: 'ok',
          });
          this._goalCleared = false;
          this._goalState = this._goalState
            ? {
                ...this._goalState,
                objective: this._goalState.objective || stopFeedback.condition,
                status: 'active',
                statusDetail: undefined,
                iterations: nextIter,
                updatedAt: at,
              }
            : {
                objective: stopFeedback.condition,
                status: 'active',
                iterations: nextIter,
                startedAt: at,
                updatedAt: at,
                source: 'user',
                capabilities: goalCapabilitiesForEngine('claude-code'),
              };
          continue;
        }
        if (text && extractSingleXmlTag(text, 'local-command-stdout') !== undefined) {
          const parsedGoal = parseClaudeGoalStdout(text);
          if (parsedGoal) {
            const at = typeof event.timestamp === 'string' ? event.timestamp : new Date().toISOString();
            this.applyClaudeGoalStdout(parsedGoal, at);
            continue;
          }
        }
        if (text && !isSyntheticClaudeUserEvent(event) && !isClaudeLocalCommandMetaText(text)) {
          const parsedReplay = parseClaudeCommandEnvelope(text);
          let confirmedByHook = false;
          if (this.pendingHookMatches.length) {
            const first = this.pendingHookMatches[0];
            if (replayMatchesHookMatch(first, text, parsedReplay)) {
              this.pendingHookMatches.shift();
              confirmedByHook = true;
            } else if (
              this.pendingHookMatches.length === 1
              && (event.isReplay === true
                || Boolean(findMatchingClaudeEntry(commandInputs, candidate => this.used.has(inputKey(candidate)), text, parsedReplay))
                || Boolean(findMatchingClaudeEntry(inputs, candidate => this.used.has(inputKey(candidate)), text, parsedReplay)))
              && (first.kind === 'command' || (!first.hadStepsBefore && (!this.current || (this.current.steps.length === 0 && this.current.thinkingTokens === undefined))))
            ) {
              this.pendingHookMatches.pop();
              rollbackHookMatch(first);
            }
          }
          if (!confirmedByHook) {
            const hookFallback = parsedReplay || event.isReplay === true ? this.lastHookPrompt : undefined;
            if (hookFallback !== undefined) this.lastHookPrompt = undefined;
            const cmdEntry = findMatchingClaudeEntry(commandInputs, candidate => this.used.has(inputKey(candidate)), text, parsedReplay, hookFallback);
            if (cmdEntry) {
              this.used.add(inputKey(cmdEntry));
              this.inCommandTurn = true;
              this.activeCommandName = (cmdEntry.commandName || cmdEntry.text?.replace(/^\//, '').split(/\s+/)[0] || '').toLowerCase();
              continue;
            }
            // 回调与文字都认不出的回显（#232）：按顺序认领最早一条还没用上的普通输入，避免后续追加一直挂在待送达里
            const entry = findMatchingClaudeEntry(inputs, candidate => this.used.has(inputKey(candidate)), text, parsedReplay, hookFallback)
              ?? (event.isReplay === true && !parsedReplay ? earliestUnusedClaudeInput(inputs, commandInputs, candidate => this.used.has(inputKey(candidate)), event.timestamp) : undefined);
            if (entry) {
              this.inCommandTurn = false;
              this.activeCommandName = undefined;
              this.used.add(inputKey(entry));
              if (this._goalState?.status === 'complete' && !/^\s*\/goal(?=$|\s)/i.test(entry.text ?? text)) {
                this._goalState = undefined;
                this._goalCleared = true;
              }
              const delivered = entryDelivered(entry, acked);
              const targetRound = ensure();
              const isMidTurn = targetRound.inputs.length > 0;
              const afterStepId = isMidTurn ? targetRound.steps.at(-1)?.id : undefined;
              targetRound.inputs.push({
                seq: entry.seq,
                text: entry.text ?? formatClaudeCommandEnvelope(text),
                at: entry.at,
                delivered,
                ...inputAttachments(entry),
                ...inputSkills(entry),
                ...inputActor(entry),
                ...inputClientId(entry),
                ...(isMidTurn ? { injectedMidTurn: true, injectionKind: entry.injectionKind ?? 'native-steer' as const } : entry.injectionKind ? { injectionKind: entry.injectionKind } : {}),
                ...(afterStepId ? { insertedAfterStepId: afterStepId } : {}),
              });
            } else {
              this.turnHasPrompt = true;
              this.unmatchedUserTexts.add(text);
              const echoedAt = event.isReplay === true && !parsedReplay && typeof event.timestamp === 'string' ? Date.parse(event.timestamp) : NaN;
              if (Number.isFinite(echoedAt)) this.unmatchedReplayAts.push(echoedAt);
              if (parsedReplay) this.unmatchedCommands.push(parsedReplay);
              if (hookFallback && hookPromptCompatibleWithReplay(hookFallback, parsedReplay)) {
                this.unmatchedUserTexts.add(hookFallback);
                const parsedHook = parseSlashCommandText(hookFallback);
                if (parsedHook) this.unmatchedCommands.push(parsedHook);
              }
            }
          }
        }
        if (this.inCommandTurn || !Array.isArray(event.message.content)) continue;
        for (const block of event.message.content) {
          if (block.type !== 'tool_result') continue;
          const step = this.tools.get(block.tool_use_id);
          if (!step) {
            if (this.retiredToolIds.has(block.tool_use_id)) this.forceReparse = true;
            continue;
          }
          step.status = block.is_error ? 'failed' : 'ok';
          setStepOutput(step, typeof block.content === 'string' ? block.content : JSON.stringify(block.content ?? ''));
        }
      } else if (event.type === 'assistant' && Array.isArray(event.message?.content)) {
        const isSynthetic = typeof event.local_command_source === 'string' || event.message?.model === '<synthetic>';
        if (isSynthetic) {
          const syntheticText = typeof event.local_command_source === 'string'
            ? event.local_command_source
            : event.message.content
                .filter((block: { type?: unknown; text?: unknown }) => block.type === 'text' && typeof block.text === 'string')
                .map((block: { text: string }) => block.text)
                .join('\n');
          const parsedGoal = syntheticText ? parseClaudeGoalStdout(syntheticText) : undefined;
          if (parsedGoal) {
            const at = typeof event.timestamp === 'string' ? event.timestamp : new Date().toISOString();
            this.applyClaudeGoalStdout(parsedGoal, at);
          }
          if (parsedGoal?.kind === 'set') continue;
          // 与 relay 同口径：没有回调的一轮里，<synthetic> 回复（命令输出或命令报错）都不是模型输出
          if (implicitCommandTurn()) beginImplicitCommand();
          if (this.inCommandTurn || parsedGoal) continue;
        }
        if (this.inCommandTurn) continue;
        // 与 agent-os-relay:227 严格同口径：<synthetic> 合成助手消息不算真实模型输出，不触发快照边界
        if (!isSynthetic) this.turnSawBoundaryOrOutput = true;
        if (typeof event.message?.model === 'string' && event.message.model.trim()) {
          this.lastModel = event.message.model.trim();
        }
        const assistantUsage = claudeUsage(event.message?.usage);
        if (assistantUsage && assistantUsage.used > 0) {
          const cw = resolvedWindow();
          this._contextUsage = { usedTokens: assistantUsage.used, ...(cw ? { contextWindowTokens: cw } : {}), source: 'claude', ...assistantUsage.cache };
          this.turnSawAssistantUsage = true;
        }
        const round = ensure();
        if (!isSynthetic && !event.error) recordModelReport(round, event.message.model);
        const assistantIn = positiveInt(assistantUsage?.cache.inputTokens);
        const assistantOut = positiveInt((event.message?.usage as { output_tokens?: unknown } | undefined)?.output_tokens);
        if (assistantIn !== undefined || assistantOut !== undefined) {
          const msgKey = typeof event.message?.id === 'string' && event.message.id
            ? event.message.id
            : `__anon_${++this.turnAnonymousOutputSeq}`;
          if (assistantIn !== undefined) {
            const prevIn = this.turnInputByMsgId.get(msgKey) ?? 0;
            if (assistantIn > prevIn) this.turnInputByMsgId.set(msgKey, assistantIn);
            let trackedIn = 0;
            for (const v of this.turnInputByMsgId.values()) trackedIn += v;
            if (trackedIn > 0) round.inputTokens = trackedIn;
          }
          if (assistantOut !== undefined) {
            const prevOut = this.turnOutputByMsgId.get(msgKey) ?? 0;
            if (assistantOut > prevOut) this.turnOutputByMsgId.set(msgKey, assistantOut);
            let trackedOut = 0;
            for (const v of this.turnOutputByMsgId.values()) trackedOut += v;
            if (trackedOut > 0) round.outputTokens = trackedOut;
          }
        }
        let sawVisibleBlock = false;
        for (const [index, block] of event.message.content.entries()) {
          if (block.type === 'text' && block.text) {
            sawVisibleBlock = true;
            const safeText = isSynthetic ? publicSessionError(block.text) : block.text;
            round.steps.push({ kind: 'text', id: `${event.message.id ?? round.steps.length}-${index}`, name: '说明', text: safeText });
          }
          if (block.type === 'tool_use') {
            sawVisibleBlock = true;
            const step: SessionStep = { kind: sessionStepKind(block.name), id: block.id, name: block.name, input: block.input, status: 'running' };
            this.tools.set(block.id, step); round.steps.push(step);
          }
        }
        if (sawVisibleBlock) delete round.thinkingTokens;
      } else if (event.type === 'result') {
        this.lastHookPrompt = undefined;
        this.pendingHookMatches = [];
        absorbModelUsage(event.modelUsage);
        if (implicitCommandTurn()) beginImplicitCommand();
        this.turnHasPrompt = false;
        if (this.inCommandTurn) {
          const cmd = this.activeCommandName;
          this.inCommandTurn = false;
          this.activeCommandName = undefined;
          if (cmd === 'clear' && !event.is_error) {
            const cw = resolvedWindow();
            this._contextUsage = { usedTokens: 0, ...(cw ? { contextWindowTokens: cw } : {}), source: 'claude' };
          } else if (this._contextUsage && this.contextWindow && !this._contextUsage.contextWindowTokens) {
            this._contextUsage = { ...this._contextUsage, contextWindowTokens: this.contextWindow };
          }
          this.turnSawAssistantUsage = false;
          this.turnInputByMsgId.clear();
          this.turnOutputByMsgId.clear();
          this.turnAnonymousOutputSeq = 0;
          this.turnSawBoundaryOrOutput = false;
          this._stableOffset = this._consumedBytes;
          continue;
        }
        const cw = resolvedWindow();
        if (!this.turnSawAssistantUsage) {
          const fallback = claudeUsage(event.usage);
          if (fallback && fallback.used > 0) {
            this._contextUsage = { usedTokens: fallback.used, ...(cw ? { contextWindowTokens: cw } : {}), source: 'claude', ...fallback.cache };
          }
        } else if (this._contextUsage && cw) {
          this._contextUsage = { ...this._contextUsage, contextWindowTokens: cw };
        }
        this.turnSawAssistantUsage = false;
        const round = ensure();
        delete round.thinkingTokens;
        const isUserInterrupted = Boolean(ended?.interrupted) || /^aborted/.test(String(event.terminal_reason ?? ''));
        if (event.terminal_reason === 'aborted_by_user') round.cancelledByUser = true;
        // 首轮前置错误（无 UserPromptSubmit 与 user 回显）：把最早一条已送达（或唯一未消费）的输入挂回该失败轮，
        // 避免原输入滞留 pendingInputs 导致会话停在 running 且缺失重试来源
        if (event.is_error && !isUserInterrupted && round.inputs.length === 0) {
          const unusedInputs = inputs.filter(entry => !this.used.has(inputKey(entry)));
          const candidate = unusedInputs.find(entry => entryDelivered(entry, acked))
            ?? (unusedInputs.length === 1 ? unusedInputs[0] : undefined);
          if (candidate) {
            this.used.add(inputKey(candidate));
            round.inputs.push({
              seq: candidate.seq,
              text: candidate.text ?? candidateText(candidate) ?? '',
              at: candidate.at,
              delivered: entryDelivered(candidate, acked),
              ...inputAttachments(candidate),
              ...inputSkills(candidate),
              ...inputClientId(candidate),
            });
          }
        }
        const answer = claudeResultText(event, isUserInterrupted);
        const safeAnswer = event.is_error && !isUserInterrupted ? publicSessionError(answer) : answer;
        const conclusion = sessionConclusion(safeAnswer);
        round.state = isUserInterrupted || event.is_error ? 'interrupted' : conclusion.state;
        round.conclusion = conclusion.text;
        round.durationMs = event.duration_ms;
        const resultIn = positiveInt(claudeUsage(event.usage)?.cache.inputTokens);
        let trackedIn = 0;
        for (const v of this.turnInputByMsgId.values()) trackedIn += v;
        const finalIn = resultIn ?? (trackedIn > 0 ? trackedIn : undefined);
        if (finalIn !== undefined) round.inputTokens = finalIn;
        const resultOut = positiveInt((event.usage as { output_tokens?: unknown } | undefined)?.output_tokens);
        let trackedOut = 0;
        for (const v of this.turnOutputByMsgId.values()) trackedOut += v;
        const finalOut = resultOut ?? (trackedOut > 0 ? trackedOut : undefined);
        if (finalOut !== undefined) round.outputTokens = finalOut;
        const apiDurationMs = positiveInt(event.duration_api_ms);
        if (apiDurationMs !== undefined) round.outputDurationMs = apiDurationMs;
        if (this.turnOutputByMsgId.size <= 1 && finalOut !== undefined && apiDurationMs !== undefined) {
          round.lastRequestOutputTokens = finalOut;
          round.lastRequestDurationMs = apiDurationMs;
        }
        this.turnInputByMsgId.clear();
        this.turnOutputByMsgId.clear();
        this.turnAnonymousOutputSeq = 0;
        // CLI 的最后一条 assistant 文字就是结论，不在折叠过程里重复一遍。
        if (round.steps.at(-1)?.kind === 'text' && round.steps.at(-1)?.text === safeAnswer) round.steps.pop();
        for (const step of round.steps) if (step.status === 'running') step.status = 'failed';
        if (event.is_error && !isUserInterrupted) {
          const rawErr = answer || (event.error ? rpcErrorText(event.error) : undefined);
          round.error = buildRoundError(round, rawErr);
        }
        // 与 agent-os-relay 同口径：既无 UserPromptSubmit 边界又无模型输出的早退 is_error 不写快照，不能占用后续轮次的 diff 槽位
        const hasSnapshot = this.turnSawBoundaryOrOutput || !event.is_error;
        this._stableSnapshotKeys.push(hasSnapshot ? `claude:${++this.snapshotSeq}` : undefined);
        this.turnSawBoundaryOrOutput = false;
        for (const id of this.tools.keys()) this.retiredToolIds.add(id);
        this.tools.clear();
        this._stableRounds.push(round);
        if (this._goalState?.status === 'active') {
          const at = typeof event.timestamp === 'string' ? event.timestamp : new Date().toISOString();
          if (ended?.interrupted) {
            this._goalState = {
              ...this._goalState,
              status: 'paused',
              statusDetail: '当前轮已打断，发送消息继续或清除目标',
              updatedAt: at,
            };
          } else if (!this.turnGoalPaused && !event.is_error) {
            this._goalState = {
              ...this._goalState,
              status: 'complete',
              statusDetail: undefined,
              updatedAt: at,
            };
          }
        }
        this.turnGoalPaused = false;
        this.current = undefined;
        this._stableOffset = this._consumedBytes;
      }
    }
  }
}

export function createClaudeReplayParser(): IncrementalReplayParser {
  return new ClaudeReplayParser();
}

/**
 * --replay-user-messages 把 stdin 的消息按实际消费顺序写回 stdout。
 * inbox 提供人的原文、时刻与送达回执，CLI 回显决定它属于哪一轮；排队但尚未消费的输入不塞进旧轮次。
 */
export function parseSessionRounds(log: string, entries: InboxEntry[], acked: number): { rounds: SessionRound[]; pendingInputs: SessionInput[]; contextUsage?: SessionContextUsage; goal?: SessionGoalState } {
  const parser = createClaudeReplayParser();
  parser.feedLines(log.split('\n'), entries, acked);
  const rounds = [...parser.stableRounds, ...parser.tailRounds(entries, acked)];
  const used = parser.usedKeys();
  const inputs = entries.filter(entry => entry.kind === 'prompt' || !entry.kind);
  // 不展开整个条目：line 是写给 CLI 的协议行，带附件时含 base64 图片
  return { rounds, pendingInputs: inputs.filter(entry => !used.has(inputKey(entry))).map(entry => ({ seq: entry.seq,
    text: entry.text ?? '', at: entry.at, delivered: entryDelivered(entry, acked), ...inputAttachments(entry), ...inputSkills(entry), ...inputActor(entry), ...inputClientId(entry) })),
    ...(parser.contextUsage ? { contextUsage: parser.contextUsage } : {}),
    ...(parser.goalState ? { goal: parser.goalState } : {}) };
}

const COMMAND_SUMMARIES: Record<string, { running: string; ok: string; failed: string }> = {
  compact: { running: '正在压缩上下文…', ok: '已压缩上下文', failed: '压缩上下文失败' },
  clear: { running: '正在清空上下文…', ok: '已清空上下文', failed: '清空上下文失败' },
  context: { running: '正在读取上下文占用…', ok: '已获取上下文占用', failed: '获取上下文占用失败' },
  cost: { running: '正在读取费用统计…', ok: '已获取费用统计', failed: '获取费用统计失败' },
  goal: { running: '正在处理目标命令…', ok: '已更新目标状态', failed: '目标命令失败' },
};

/** 从控制命令 inbox 条目与日志回执构建紧凑的系统事件条（不参与按轮状态行与介入统计） */
export function buildSessionSystemEventsState(
  engine: string,
  log: string,
  entries: readonly InboxEntry[],
  _acked: number,
  rounds: readonly SessionRound[],
  /** 这次尝试已结束：仍未得到结果的命令不会再完成，标为失败而不是一直「正在…」 */
  ended = false,
): { events: SessionSystemEvent[]; settled: boolean } {
  const cmdEntries = entries.filter(entry => entry.kind === 'command').sort((a, b) => a.seq - b.seq);
  if (!cmdEntries.length) return { events: [], settled: true };
  const promptEntriesList = entries.filter(entry => entry.kind === 'prompt' || !entry.kind);
  const rpcResults = new Map<number, { ok: boolean; detail?: string }>();
  const agyCmdTexts = new Map<number, string>();
  let codexCompactedCount = 0;

  // Claude 维护命令精确状态机：把每条 command 的 user 回显与紧随其后的 compact_boundary / result 精确绑定到对应 seq
  const claudeCmdResults = new Map<number, { ok: boolean; detail?: string }>();
  const claudeCmdOutputs = new Map<number, string>();
  /** 带 local_command_source 的合成回复：/context、/cost 的输出；/compact 后重放的旧消息也是这种形式，只作兜底 */
  const claudeCmdSyntheticOutputs = new Map<number, string>();
  const claudeCmdCompacted = new Set<number>();
  const claudeUsedCmdSeqs = new Set<number>();
  const claudeUsedPromptSeqs = new Set<number>();
  let claudeActiveCmdSeq: number | undefined;
  let claudeLastHookPrompt: string | undefined;
  let claudePendingHookMatch: { kind: 'command' | 'prompt'; entry: InboxEntry; hookPrompt: string; hadOutput: boolean } | undefined;
  /** 上一个 result 之后是否有普通输入（回调 / 回显 / 真实模型输出）；没有时这一轮是没有回显的本地命令 */
  let claudeTurnStarted = false;
  const bindImplicitClaudeCommand = (prefer?: string) => {
    if (claudeActiveCmdSeq !== undefined || claudeTurnStarted) return;
    const entry = nextClaudeCommand(cmdEntries, candidate => claudeUsedCmdSeqs.has(candidate.seq), prefer);
    if (!entry) return;
    claudeUsedCmdSeqs.add(entry.seq);
    claudeActiveCmdSeq = entry.seq;
  };

  // agy 命令窗口输出收集（按 logOffset / seq 顺序隔离）
  const agyCmdCompleted = new Set<number>();
  const agyPrompts = entries
    .filter(entry => entry.kind !== 'command' && entry.method === 'session/prompt')
    .sort((a, b) => a.seq - b.seq);
  const agyPromptCompleted = new Set<number>();
  let consumedBytes = 0;

  for (const rawLine of log.split('\n')) {
    const lineStartOffset = consumedBytes;
    consumedBytes += Buffer.byteLength(rawLine) + 1;
    const line = rawLine.trim();
    if (!line.startsWith('{')) continue;
    let msg: Record<string, unknown>;
    try { msg = JSON.parse(line) as Record<string, unknown>; } catch { continue; }
    if (engine === 'codex') {
      if (msg.method === 'thread/compacted' || msg.method === 'contextCompacted' || (msg.method === 'item/completed' && (msg.params as { item?: { type?: string } } | undefined)?.item?.type === 'contextCompaction')) {
        codexCompactedCount++;
      }
      if (msg.id !== undefined && !msg.method) {
        const id = Number(msg.id);
        if (Number.isSafeInteger(id)) {
          const err = msg.error as { message?: unknown } | undefined;
          rpcResults.set(id, err ? { ok: false, detail: String(err.message ?? '命令执行失败') } : { ok: true });
        }
      }
    } else if (engine === 'agy') {
      const update = msg.method === 'session/update' ? (msg.params as { update?: Record<string, unknown> } | undefined)?.update : undefined;
      if (update?.sessionUpdate === 'agent_message_chunk') {
        const nextCmd = cmdEntries.find(e => !agyCmdCompleted.has(e.seq) && (e.logOffset === undefined || lineStartOffset >= e.logOffset));
        const nextPrompt = agyPrompts.find(e => !agyPromptCompleted.has(e.seq) && (e.logOffset === undefined || lineStartOffset >= e.logOffset));
        if (nextCmd && (!nextPrompt || nextCmd.seq < nextPrompt.seq)) {
          const content = update.content as { type?: unknown; text?: unknown } | undefined;
          if (content?.type === 'text' && typeof content.text === 'string' && content.text) {
            agyCmdTexts.set(nextCmd.seq, (agyCmdTexts.get(nextCmd.seq) ?? '') + content.text);
          }
        }
      }
      if (msg.id !== undefined && !msg.method) {
        const id = Number(msg.id);
        if (Number.isSafeInteger(id)) {
          if (cmdEntries.some(e => e.seq === id)) agyCmdCompleted.add(id);
          if (agyPrompts.some(e => e.seq === id)) agyPromptCompleted.add(id);
          const err = msg.error as { message?: unknown } | undefined;
          const res = msg.result as { stopReason?: unknown } | undefined;
          if (err) rpcResults.set(id, { ok: false, detail: String(err.message ?? '命令执行失败') });
          else if (res && Object.hasOwn(res, 'stopReason')) rpcResults.set(id, { ok: true });
        }
      }
    } else {
      if (msg.parent_tool_use_id) continue;
      if (isUserPromptSubmitHook(msg)) claudeTurnStarted = true;
      const hookPrompt = extractUserPromptSubmitHookPrompt(msg);
      if (hookPrompt) {
        const parsedHook = parseSlashCommandText(hookPrompt);
        const matchedCmd = findMatchingClaudeEntry(cmdEntries, candidate => claudeUsedCmdSeqs.has(candidate.seq), hookPrompt, parsedHook);
        if (matchedCmd) {
          claudeUsedCmdSeqs.add(matchedCmd.seq);
          claudeActiveCmdSeq = matchedCmd.seq;
          claudePendingHookMatch = { kind: 'command', entry: matchedCmd, hookPrompt, hadOutput: false };
          claudeLastHookPrompt = undefined;
          continue;
        }
        const matchedPrompt = findMatchingClaudeEntry(promptEntriesList, candidate => claudeUsedPromptSeqs.has(candidate.seq), hookPrompt, parsedHook);
        if (matchedPrompt) {
          claudeUsedPromptSeqs.add(matchedPrompt.seq);
          claudeActiveCmdSeq = undefined;
          claudePendingHookMatch = { kind: 'prompt', entry: matchedPrompt, hookPrompt, hadOutput: false };
          claudeLastHookPrompt = undefined;
          continue;
        }
        claudeLastHookPrompt = hookPrompt;
        continue;
      }
      if (msg.type === 'user') {
        if (isSyntheticClaudeUserEvent(msg)) continue;
        const text = extractClaudeUserText(msg.message);
        if (text) {
          const localOut = extractSingleXmlTag(text, 'local-command-stdout') ?? extractSingleXmlTag(text, 'local-command-stderr');
          if (localOut !== undefined) {
            const cleaned = localOut.trim();
            if (cleaned && claudeActiveCmdSeq !== undefined) {
              const prev = claudeCmdOutputs.get(claudeActiveCmdSeq);
              claudeCmdOutputs.set(claudeActiveCmdSeq, prev ? `${prev}\n${cleaned}` : cleaned);
              if (claudePendingHookMatch) claudePendingHookMatch.hadOutput = true;
            }
            continue;
          }
          if (extractSingleXmlTag(text, 'local-command-caveat') !== undefined) continue;
          const parsedReplay = parseClaudeCommandEnvelope(text);
          if (claudePendingHookMatch) {
            if (replayMatchesHookMatch(claudePendingHookMatch, text, parsedReplay)) {
              claudePendingHookMatch = undefined;
              continue;
            }
            if (
              !claudePendingHookMatch.hadOutput
              && (msg.isReplay === true
                || Boolean(findMatchingClaudeEntry(cmdEntries, candidate => claudeUsedCmdSeqs.has(candidate.seq), text, parsedReplay))
                || Boolean(findMatchingClaudeEntry(promptEntriesList, candidate => claudeUsedPromptSeqs.has(candidate.seq), text, parsedReplay)))
            ) {
              if (claudePendingHookMatch.kind === 'command') {
                claudeUsedCmdSeqs.delete(claudePendingHookMatch.entry.seq);
                if (claudeActiveCmdSeq === claudePendingHookMatch.entry.seq) claudeActiveCmdSeq = undefined;
              } else {
                claudeUsedPromptSeqs.delete(claudePendingHookMatch.entry.seq);
              }
              claudePendingHookMatch = undefined;
            }
          }
          const hookFallback = parsedReplay || msg.isReplay === true ? claudeLastHookPrompt : undefined;
          if (hookFallback !== undefined) claudeLastHookPrompt = undefined;
          const matchedCmd = findMatchingClaudeEntry(cmdEntries, candidate => claudeUsedCmdSeqs.has(candidate.seq), text, parsedReplay, hookFallback);
          if (matchedCmd) {
            claudeUsedCmdSeqs.add(matchedCmd.seq);
            claudeActiveCmdSeq = matchedCmd.seq;
          } else {
            const matchedPrompt = findMatchingClaudeEntry(promptEntriesList, candidate => claudeUsedPromptSeqs.has(candidate.seq), text, parsedReplay, hookFallback);
            claudeTurnStarted = true;
            if (matchedPrompt) {
              claudeUsedPromptSeqs.add(matchedPrompt.seq);
              claudeActiveCmdSeq = undefined;
            }
          }
        }
      } else if (msg.type === 'assistant') {
        const message = msg.message as { model?: unknown; content?: unknown } | undefined;
        if (typeof msg.local_command_source === 'string' || message?.model === '<synthetic>') {
          bindImplicitClaudeCommand();
          const text = extractClaudeUserText(message).trim();
          if (text && claudeActiveCmdSeq !== undefined && !claudeCmdSyntheticOutputs.has(claudeActiveCmdSeq)) claudeCmdSyntheticOutputs.set(claudeActiveCmdSeq, text);
        } else if (message?.model !== '<synthetic>') {
          claudeTurnStarted = true;
        }
      } else if (msg.type === 'system' && msg.subtype === 'compact_boundary') {
        if (claudePendingHookMatch) claudePendingHookMatch.hadOutput = true;
        bindImplicitClaudeCommand('compact');
        if (claudeActiveCmdSeq !== undefined) {
          claudeCmdCompacted.add(claudeActiveCmdSeq);
        } else {
          const fallback = cmdEntries.find(candidate =>
            (candidate.commandName || candidate.text?.replace(/^\//, '').split(/\s+/)[0] || '').toLowerCase() === 'compact'
            && !claudeCmdCompacted.has(candidate.seq),
          );
          if (fallback) claudeCmdCompacted.add(fallback.seq);
        }
      } else if (msg.type === 'result') {
        claudeLastHookPrompt = undefined;
        claudePendingHookMatch = undefined;
        bindImplicitClaudeCommand();
        claudeTurnStarted = false;
        if (claudeActiveCmdSeq !== undefined) {
          const resultDetail = claudeResultText(msg).trim();
          const detail = resultDetail || claudeCmdOutputs.get(claudeActiveCmdSeq) || claudeCmdSyntheticOutputs.get(claudeActiveCmdSeq) || '';
          claudeCmdResults.set(claudeActiveCmdSeq, { ok: !msg.is_error, ...(detail ? { detail } : {}) });
          claudeActiveCmdSeq = undefined;
        }
      }
    }
  }

  let compactSeen = 0;
  let allSettled = ended;
  let eachSettled = true;
  const maxRoundInputSeq = rounds.reduce((max, round) => round.inputs.reduce((m, i) => Math.max(m, i.seq), max), 0);
  const events = cmdEntries.map(entry => {
    const command = (entry.commandName || entry.text?.replace(/^\//, '').split(/\s+/)[0] || 'command').toLowerCase();
    const copy = COMMAND_SUMMARIES[command] ?? { running: `正在执行 /${command}…`, ok: `已执行 /${command}`, failed: `/${command} 执行失败` };
    const afterRound = rounds.reduce((acc, round) => {
      const maxSeq = round.inputs.reduce((m, i) => Math.max(m, i.seq), 0);
      return maxSeq > 0 && maxSeq < entry.seq ? Math.max(acc, round.number) : acc;
    }, 0);

    let status: SessionSystemEvent['status'] = 'running';
    let detail: string | undefined;
    let entrySettled = ended;

    if (engine === 'codex') {
      const rpc = rpcResults.get(entry.seq);
      if (rpc && !rpc.ok) {
        status = 'failed';
        detail = rpc.detail;
        entrySettled = true;
      } else if (command === 'compact') {
        compactSeen++;
        if (codexCompactedCount >= compactSeen || rpc?.ok) status = 'ok';
        if (rpc?.ok || (codexCompactedCount >= compactSeen && maxRoundInputSeq > entry.seq)) entrySettled = true;
      } else if (rpc?.ok) {
        status = 'ok';
        entrySettled = true;
      }
    } else if (engine === 'agy') {
      const rpc = rpcResults.get(entry.seq);
      if (rpc) {
        status = rpc.ok ? 'ok' : 'failed';
        detail = rpc.detail ?? (agyCmdTexts.get(entry.seq)?.trim() || undefined);
        entrySettled = true;
      }
    } else {
      const res = claudeCmdResults.get(entry.seq);
      if (res) {
        status = res.ok ? 'ok' : 'failed';
        detail = res.detail;
        entrySettled = true;
      } else if (claudeCmdCompacted.has(entry.seq)) {
        status = 'ok';
        // compact_boundary 到达时 result 可能还在路上：只有后续轮次已经开始时才视为最终落定
        if (maxRoundInputSeq > entry.seq) entrySettled = true;
      }
    }

    if (ended && status === 'running') {
      status = 'failed';
      detail = '会话在命令完成前已结束';
      entrySettled = true;
    }
    if (!entrySettled) eachSettled = false;

    return {
      id: `cmd-${entry.seq}`,
      seq: entry.seq,
      at: entry.at,
      afterRound,
      command,
      status,
      summary: status === 'ok' ? copy.ok : status === 'failed' ? copy.failed : copy.running,
      ...(detail ? { detail: detail.slice(0, 2000) } : {}),
    };
  });
  allSettled = ended || eachSettled;
  return { events, settled: allSettled };
}

export function buildSessionSystemEvents(
  engine: string,
  log: string,
  entries: readonly InboxEntry[],
  acked: number,
  rounds: readonly SessionRound[],
  ended = false,
): SessionSystemEvent[] {
  return buildSessionSystemEventsState(engine, log, entries, acked, rounds, ended).events;
}

interface ClaudeProjectEvent {
  type?: unknown;
  sessionId?: unknown;
  session_id?: unknown;
  timestamp?: unknown;
  message?: unknown;
  parentUuid?: unknown;
  isSidechain?: unknown;
  isMeta?: unknown;
  isCompactSummary?: unknown;
  isVisibleInTranscriptOnly?: unknown;
}

function eventTimestamp(event: ClaudeProjectEvent, fallback: string): string {
  return typeof event.timestamp === 'string' && !Number.isNaN(Date.parse(event.timestamp)) ? event.timestamp : fallback;
}

function eventBlocks(message: unknown): Array<Record<string, unknown>> {
  if (!message || typeof message !== 'object') return [];
  const content = (message as { content?: unknown }).content;
  return Array.isArray(content) ? content.filter((block): block is Record<string, unknown> => Boolean(block && typeof block === 'object')) : [];
}

function finishProjectRound(round: SessionRound): void {
  const conclusionStep = [...round.steps].reverse().find(step => step.kind === 'text' && step.text);
  if (conclusionStep?.text) {
    const conclusion = sessionConclusion(conclusionStep.text);
    round.state = conclusion.state;
    round.conclusion = conclusion.text;
    const index = round.steps.lastIndexOf(conclusionStep);
    if (index >= 0) round.steps.splice(index, 1);
  } else {
    round.state = 'waiting';
  }
  for (const step of round.steps) if (step.status === 'running') step.status = 'failed';
}

/** Read rounds appended by a terminal `claude --resume` from Claude's persistent JSONL. */
export function parseClaudeProjectRounds(log: string, sessionId: string, after?: string, before?: string): SessionRound[] {
  const rounds: SessionRound[] = [];
  const tools = new Map<string, SessionStep>();
  let current: SessionRound | undefined;
  let currentStartMs: number | undefined;
  let currentEndMs: number | undefined;
  let currentOutByMsgId = new Map<string, number>();
  let currentReqStartMs: number | undefined;
  let currentReqByMsgId = new Map<string, { startMs: number; endMs: number; outputTokens: number }>();
  let currentAnonOut = 0;
  const afterMs = after ? Date.parse(after) : Number.NEGATIVE_INFINITY;
  const beforeMs = before ? Date.parse(before) : Number.POSITIVE_INFINITY;
  const finish = () => {
    if (current) {
      let totalOut = 0;
      for (const v of currentOutByMsgId.values()) totalOut += v;
      if (totalOut > 0) current.outputTokens = totalOut;
      if (currentStartMs !== undefined && currentEndMs !== undefined && currentEndMs > currentStartMs) {
        current.durationMs = currentEndMs - currentStartMs;
      }
      const reqSamples: SingleRequestMetric[] = [];
      for (const req of currentReqByMsgId.values()) {
        if (req.outputTokens > 0 && req.endMs > req.startMs) {
          reqSamples.push({ outputTokens: req.outputTokens, durationMs: req.endMs - req.startMs });
        }
      }
      const bestReq = selectSingleRequestMetric(reqSamples);
      if (bestReq) {
        current.lastRequestOutputTokens = bestReq.outputTokens;
        current.lastRequestDurationMs = bestReq.durationMs;
      }
      finishProjectRound(current);
    }
    current = undefined;
    currentStartMs = undefined;
    currentEndMs = undefined;
    currentOutByMsgId = new Map();
    currentReqStartMs = undefined;
    currentReqByMsgId = new Map();
    currentAnonOut = 0;
  };
  for (const line of log.split('\n')) {
    let event: ClaudeProjectEvent;
    try { event = JSON.parse(line) as ClaudeProjectEvent; } catch { continue; }
    const id = event.sessionId ?? event.session_id;
    if (id !== sessionId || event.isSidechain === true || event.parentUuid && event.type === 'assistant' && (event as { isSidechain?: unknown }).isSidechain) continue;
    const timestamp = eventTimestamp(event, after ?? new Date().toISOString());
    const tsMs = Date.parse(timestamp);
    if (tsMs < afterMs || tsMs >= beforeMs) continue;
    if (event.type === 'user') {
      const blocks = eventBlocks(event.message);
      const text = extractClaudeUserText(event.message);
      if (!text) {
        let sawToolResult = false;
        for (const block of blocks) {
          if (block.type !== 'tool_result' || typeof block.tool_use_id !== 'string') continue;
          sawToolResult = true;
          const step = tools.get(block.tool_use_id); if (!step) continue;
          step.status = block.is_error ? 'failed' : 'ok';
          setStepOutput(step, typeof block.content === 'string' ? block.content : JSON.stringify(block.content ?? ''));
        }
        if (sawToolResult && Number.isFinite(tsMs)) currentReqStartMs = tsMs;
        continue;
      }
      if (isSyntheticClaudeUserEvent(event) || isClaudeLocalCommandMetaText(text)) continue;
      const parsedCommand = parseClaudeCommandEnvelope(text);
      if (parsedCommand && CLAUDE_MAINTENANCE_COMMANDS.has(parsedCommand.name)) continue;
      const displayText = parsedCommand
        ? (parsedCommand.args ? `${parsedCommand.displayName} ${parsedCommand.args}` : parsedCommand.displayName)
        : text;
      finish();
      current = { number: rounds.length + 1, inputs: [{ seq: 1_000_000 + rounds.length, text: displayText, at: timestamp, delivered: true }], steps: [], state: 'running', source: 'terminal' };
      currentStartMs = Number.isFinite(tsMs) ? tsMs : undefined;
      currentReqStartMs = currentStartMs;
      rounds.push(current);
      continue;
    }
    if (event.type === 'system' && (event as { subtype?: unknown }).subtype === 'compact_boundary' && current) {
      if (current.steps.at(-1)?.kind !== 'compact') {
        current.steps.push({ kind: 'compact', id: `terminal-compact-${current.number}-${current.steps.length}`, name: '上下文已自动压缩', status: 'ok' });
      }
      continue;
    }
    if (event.type !== 'assistant' || !current) continue;
    if (Number.isFinite(tsMs)) currentEndMs = currentEndMs === undefined ? tsMs : Math.max(currentEndMs, tsMs);
    const msg = event.message && typeof event.message === 'object' ? event.message as { id?: unknown; usage?: { output_tokens?: unknown } } : undefined;
    const msgOut = positiveInt(msg?.usage?.output_tokens);
    if (msgOut !== undefined) {
      const key = typeof msg?.id === 'string' && msg.id ? msg.id : `__anon_${++currentAnonOut}`;
      const prev = currentOutByMsgId.get(key) ?? 0;
      if (msgOut > prev) currentOutByMsgId.set(key, msgOut);
      if (Number.isFinite(tsMs)) {
        const existingReq = currentReqByMsgId.get(key);
        if (existingReq) {
          existingReq.endMs = Math.max(existingReq.endMs, tsMs);
          if (msgOut > existingReq.outputTokens) existingReq.outputTokens = msgOut;
        } else if (currentReqStartMs !== undefined) {
          currentReqByMsgId.set(key, { startMs: currentReqStartMs, endMs: tsMs, outputTokens: msgOut });
        }
      }
    }
    for (const [index, block] of eventBlocks(event.message).entries()) {
      if (block.type === 'text' && typeof block.text === 'string' && block.text) current.steps.push({ kind: 'text', id: `terminal-${current.number}-${index}-${current.steps.length}`, name: '说明', text: block.text as string });
      if (block.type === 'tool_use' && typeof block.id === 'string') {
        const step: SessionStep = { kind: sessionStepKind(String(block.name ?? '')), id: block.id, name: String(block.name ?? '未知工具'), input: (block.input && typeof block.input === 'object' ? block.input : {}) as Record<string, unknown>, status: 'running' };
        tools.set(block.id, step); current.steps.push(step);
      }
    }
  }
  finish();
  return rounds;
}

/** 从 Claude 持久化项目 JSONL 读取指定时间窗口内最近一次顶层 assistant 用量（用于终端交出期间的上下文同步）。 */
export function parseClaudeProjectContextUsage(log: string, sessionId: string, after?: string, before?: string): SessionContextUsage | undefined {
  const afterMs = after ? Date.parse(after) : Number.NEGATIVE_INFINITY;
  const beforeMs = before ? Date.parse(before) : Number.POSITIVE_INFINITY;
  let usage: SessionContextUsage | undefined;
  for (const line of log.split('\n')) {
    let event: ClaudeProjectEvent;
    try { event = JSON.parse(line) as ClaudeProjectEvent; } catch { continue; }
    const id = event.sessionId ?? event.session_id;
    if (id !== sessionId || event.isSidechain === true) continue;
    const timestamp = eventTimestamp(event, after ?? new Date().toISOString());
    if (Date.parse(timestamp) < afterMs || Date.parse(timestamp) >= beforeMs) continue;
    if (event.type === 'assistant' && event.message && typeof event.message === 'object') {
      const msg = event.message as { usage?: unknown; model?: unknown };
      const parsed = claudeUsage(msg.usage);
      if (parsed && parsed.used > 0) {
        const explicit = inferClaudeExplicitWindow(typeof msg.model === 'string' ? msg.model : undefined);
        usage = { usedTokens: parsed.used, ...(explicit ? { contextWindowTokens: explicit } : {}), source: 'claude', updatedAt: timestamp, ...parsed.cache };
      }
    }
  }
  return usage;
}

// InboxEntry 的公开视图不含 line；读取原始条目时 line 是文件协议的一部分。
function candidateLine(entry: InboxEntry): string {
  return (entry as InboxEntry & { line?: string }).line ?? '{}';
}
