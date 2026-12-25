/**
 * Codex 的运行中输入与接管（PC-07 / #148）：核心经 `codex app-server`（JSON-RPC over stdio）作为唯一的协议客户端。
 *
 * 与 Claude Code 走同一条通道（容器内 agent-os-relay + 控制目录，见 live-input.ts），区别在于协议：
 * - 启动时握手：initialize → initialized → thread/start（核心决定工作目录、沙箱与审批策略），线程 id 由回复给出；
 *   拿到线程 id 后才能 turn/start 发任务提示词，所以由跟随日志的 CodexDriver 接着发；
 * - 执行中补充消息：有正在进行的一轮时 turn/steer（并入这一轮），空闲时（只在接管期间）turn/start 开新一轮；
 * - 打断：turn/interrupt，这一轮以 interrupted 结束，进程不退出；
 * - 审批：审批策略按轮生效。无人值守的轮用 never（沙箱挡住的操作直接失败、不会来问）；接管的人开的轮用 on-request，
 *   需要越过沙箱时以服务端请求（item/commandExecution/requestApproval 等）交给核心，由接管的人决定；
 * - 关闭 stdin 时 Codex 立即退出，正在进行的一轮会丢（2026-11-15 在 Worker 镜像里核实，Codex 0.166.0），
 *   所以只在空闲时关闭输入：交还时还有一轮在跑，就等它结束再关。
 *
 * JSON-RPC 请求 id 取输入序号，核心重启前后不撞号；回复按 id 对回 inbox 里的那一条。
 * 状态都能从日志与控制目录得出：核心重启后重放日志，结论相同。核实见 docs/superpowers/specs/2026-11-11-pc07-cli-takeover-verification.md。
 */
import { existsSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { basename, join, sep } from 'node:path';
import { CODEX_USER_INPUT_METHOD, type ApprovalAnswers, type ApprovalQuestion, type ApprovalRequest, type AttemptInbox, type InboxEntry, type TurnSignal } from './live-input.js';
import type { CockpitPermissionMode } from './permission.js';
import { publicAttachment, type DeliveredAttachment } from './attachments.js';
import { classifySessionFault } from './session-model.js';
import {
  classifyProviderFault,
  cloneSessionGoalState,
  goalCapabilitiesForEngine,
  redactSessionSecrets,
  rpcErrorText,
  type SessionGoalState,
  type SessionGoalStatus,
} from './session.js';

/** Codex 的会话目录在容器里的位置：按工作项挂数据目录 sessions/<工作项>/codex，新容器里也能 thread/resume */
export const CODEX_HOME_MOUNT = '/home/node/.codex';

/** 核心在握手里报的客户端信息 */
const CLIENT_INFO = { name: 'agent-os-core', title: 'Agent OS', version: '1' };

/** JSON-RPC 请求：id 取这条输入的序号 */
export function codexRequestLine(seq: number, method: string, params: Record<string, unknown>): string {
  return JSON.stringify({ id: seq, method, params });
}

export interface CodexSkillInput {
  name: string;
  path: string;
  displayName?: string;
  scope?: string;
}

/** 用户消息的输入项 */
/** turn/start、turn/steer 的输入：文字在前，图片以 localImage 交本机路径，已命中的 Skill 以原生 { type: "skill", name, path } 送达 */
function textInput(
  text: string,
  attachments: readonly DeliveredAttachment[] = [],
  skills: readonly CodexSkillInput[] = [],
): Array<{ type: 'text'; text: string } | { type: 'localImage'; path: string } | { type: 'skill'; name: string; path: string }> {
  return [
    { type: 'text', text },
    ...attachments.filter(item => item.kind === 'image').map(item => ({ type: 'localImage' as const, path: item.path })),
    ...skills.filter(s => s.name && s.path).map(s => ({ type: 'skill' as const, name: s.name, path: s.path })),
  ];
}

function publicSkills(skills: readonly CodexSkillInput[] = []): Array<{ name: string; displayName?: string; scope?: string }> {
  return skills.map(s => ({ name: s.name, ...(s.displayName ? { displayName: s.displayName } : {}), ...(s.scope ? { scope: s.scope } : {}) }));
}

/**
 * 会话记录是否还在：Codex 存在 sessions/<日期>/rollout-…-<线程 id>.jsonl。
 * 接上后在新的工作目录里也能 thread/resume（2026-11-11 原型核实），续接后仍写回同一个线程。
 */
export function codexSessionFiles(codexHome: string, threadId: string): string[] {
  const walk = (dir: string): string[] => {
    if (!existsSync(dir)) return [];
    return readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) return walk(path);
      return isRolloutName(entry.name, threadId) ? [path] : [];
    });
  };
  return walk(join(codexHome, 'sessions')).sort();
}

/** 文件名是不是这个线程的 rollout：rollout-…-<线程 id>.jsonl，或带 _<十六进制> 后缀的同线程文件 */
function isRolloutName(name: string, threadId: string): boolean {
  const marker = `-${threadId}`;
  const offset = name.lastIndexOf(marker);
  const suffix = offset < 0 ? '' : name.slice(offset + marker.length);
  return name.startsWith('rollout-') && (suffix === '.jsonl' || /^_[0-9a-f-]+\.jsonl$/i.test(suffix));
}

/**
 * 一个已知路径（codex.json 记下的 sessionPath、交出时记下的路径）是不是这个线程现存的 rollout：
 * 在 <CODEX_HOME>/sessions 下、文件名对得上、文件还在。与 codexSessionFiles 的结果一致，但不用遍历整个 sessions 目录。
 */
export function isCodexRolloutFile(codexHome: string, threadId: string, path: string): boolean {
  return path.startsWith(`${join(codexHome, 'sessions')}${sep}`) && isRolloutName(basename(path), threadId) && existsSync(path);
}

export function codexSessionExists(codexHome: string, threadId: string): boolean {
  return codexSessionFiles(codexHome, threadId).length > 0;
}

/** Codex app-server 审批策略与沙箱模式；统一由驾驶舱三档映射，同时保留 Docker Worker 契约。 */
export type CodexApprovalPolicy = 'never' | 'on-request' | 'untrusted';
export type CodexSandboxMode = 'read-only' | 'workspace-write' | 'danger-full-access';
export type CodexSandboxPolicy =
  | { type: 'dangerFullAccess' }
  | { type: 'readOnly' }
  | { type: 'workspaceWrite'; writableRoots: string[]; networkAccess: boolean; excludeTmpdirEnvVar: boolean; excludeSlashTmp: boolean };

const WORKSPACE_WRITE_POLICY: Extract<CodexSandboxPolicy, { type: 'workspaceWrite' }> = {
  type: 'workspaceWrite', writableRoots: [], networkAccess: false, excludeTmpdirEnvVar: false, excludeSlashTmp: false,
};

const READ_ONLY_POLICY: CodexSandboxPolicy = { type: 'readOnly' };

export interface CodexTurnPolicyOptions {
  readonly?: boolean;
  extraWritableRoots?: readonly string[];
  /** CD2-04：协作子会话启用安全硬门禁时，禁止下发 approvalPolicy: 'never'，改由核心代理放行非红线请求并强制拦截四大红线 */
  forceApprovalOnRequest?: boolean;
}

/** 驾驶舱三档统一权限映射到 Codex app-server 的 approvalPolicy 与 sandbox / sandboxPolicy。 */
export function codexTurnSettings(mode: CockpitPermissionMode, options?: CodexTurnPolicyOptions): {
  approvalPolicy: CodexApprovalPolicy;
  sandbox: CodexSandboxMode;
  sandboxPolicy: CodexSandboxPolicy;
} {
  const rawApprovalPolicy: CodexApprovalPolicy =
    mode === 'default' || mode === 'untrusted' ? 'untrusted'
      : mode === 'bypassPermissions' || mode === 'never' ? 'never'
        : 'on-request';
  const approvalPolicy: CodexApprovalPolicy = options?.forceApprovalOnRequest && rawApprovalPolicy === 'never'
    ? 'on-request'
    : rawApprovalPolicy;
  if (options?.readonly) {
    return { approvalPolicy, sandbox: 'read-only', sandboxPolicy: READ_ONLY_POLICY };
  }
  if ((mode === 'bypassPermissions' || mode === 'never') && !options?.forceApprovalOnRequest) {
    return { approvalPolicy: 'never', sandbox: 'danger-full-access', sandboxPolicy: { type: 'dangerFullAccess' } };
  }
  const writableRoots = options?.extraWritableRoots?.length ? [...new Set(options.extraWritableRoots)] : [];
  return {
    approvalPolicy,
    sandbox: 'workspace-write',
    sandboxPolicy: writableRoots.length
      ? { ...WORKSPACE_WRITE_POLICY, writableRoots }
      : WORKSPACE_WRITE_POLICY,
  };
}

/**
 * 启动时的握手，写在 inbox 开头：initialize、initialized，然后开新线程或接上已有线程（第五片）。
 * @param thread.resume 接上的线程 id；没有时开新线程
 * @param thread.developerInstructions 只随 thread/start 发出：Codex 只在开线程时接受它（resume 时带也不生效），之后持久在线程里
 */
export function codexHandshake(inbox: AttemptInbox, thread: { cwd: string; sandbox: string; approvalPolicy: CodexApprovalPolicy; model?: string; serviceTier?: string; resume?: string; developerInstructions?: string }): void {
  inbox.send(seq => codexRequestLine(seq, 'initialize', { clientInfo: CLIENT_INFO }), { actor: 'core', kind: 'protocol', method: 'initialize' });
  inbox.send(JSON.stringify({ method: 'initialized' }), { actor: 'core', kind: 'protocol', method: 'initialized' });
  const normalizedTier = thread.serviceTier?.trim().toLowerCase();
  const explicitTier = normalizedTier && normalizedTier !== 'default' && normalizedTier !== 'standard' ? normalizedTier : undefined;
  const resetOnResume = Boolean(thread.resume) && (!explicitTier && thread.serviceTier !== undefined);
  const params = {
    cwd: thread.cwd, approvalPolicy: thread.approvalPolicy, sandbox: thread.sandbox,
    ...(thread.model && thread.model !== 'default' ? { model: thread.model } : {}),
    ...(explicitTier ? { serviceTier: explicitTier } : resetOnResume ? { serviceTier: null } : {}),
  };
  if (thread.resume) inbox.send(seq => codexRequestLine(seq, 'thread/resume', { ...params, threadId: thread.resume }), { actor: 'core', kind: 'protocol', method: 'thread/resume' });
  else inbox.send(seq => codexRequestLine(seq, 'thread/start', { ...params, ...(thread.developerInstructions ? { developerInstructions: thread.developerInstructions } : {}) }), { actor: 'core', kind: 'protocol', method: 'thread/start' });
}

/** 一行 app-server 输出里的 JSON-RPC 消息；不是 JSON 时 undefined */
interface RpcMessage {
  id?: string | number;
  method?: string;
  params?: Record<string, unknown> & { turn?: { id?: unknown; status?: unknown; error?: unknown }; item?: Record<string, unknown> };
  result?: Record<string, unknown> & { thread?: { id?: unknown }; turn?: { id?: unknown } };
  error?: { message?: unknown };
}

function parseRpc(line: string): RpcMessage | undefined {
  if (!line.startsWith('{')) return undefined;
  try { return JSON.parse(line) as RpcMessage; } catch { return undefined; }
}

/**
 * 一行 app-server 输出对「轮」的意义（与 live-input.ts 的 TurnTracker 配合）：
 * turn/started 是一轮开始；turn/completed 按 status 分成功、被打断、出错。Codex 直接给出 interrupted，不需要像 Claude Code 那样认打断的回应。
 */
export function codexTurnSignal(line: string): TurnSignal | undefined {
  const message = parseRpc(line);
  if (message?.method === 'turn/started') return 'turn-start';
  if (message?.method !== 'turn/completed') return undefined;
  if (message.params?.turn?.error) return 'turn-error';
  const status = message.params?.turn?.status;
  return status === 'completed' ? 'turn-ok' : status === 'interrupted' ? 'turn-interrupted' : 'turn-error';
}

/** 交给人审批的服务端请求，以及审批时给人看的工具名 */
const APPROVAL_METHODS: Record<string, string> = {
  'item/commandExecution/requestApproval': '运行命令',
  'item/fileChange/requestApproval': '修改文件',
  'item/permissions/requestApproval': '额外权限',
};

/** Codex 向人提问的服务端请求（0.172 起 EXPERIMENTAL）：按题给出选项，回答为 { answers: { <题 id>: { answers: string[] } } }；常量定义在 live-input.ts */
export { CODEX_USER_INPUT_METHOD };

/** 提问卡片标题里给人看的工具名 */
const USER_INPUT_TOOL = '向你提问';

/** 只保留协议里定义的字段，丢掉格式不对的题与选项 */
function userInputQuestions(raw: unknown): ApprovalQuestion[] {
  if (!Array.isArray(raw)) return [];
  return raw.flatMap(item => {
    const q = item as Record<string, unknown>;
    if (!q || typeof q.id !== 'string' || !q.id || typeof q.question !== 'string') return [];
    const options = Array.isArray(q.options)
      ? q.options.flatMap(option => {
          const o = option as Record<string, unknown>;
          return o && typeof o.label === 'string' && o.label ? [{ label: o.label, description: typeof o.description === 'string' ? o.description : '' }] : [];
        })
      : [];
    return [{
      id: q.id, header: typeof q.header === 'string' ? q.header : '', question: q.question,
      ...(options.length ? { options } : {}),
      ...(q.isOther === true ? { isOther: true } : {}),
      ...(q.isSecret === true ? { isSecret: true } : {}),
    }];
  });
}

/** Codex 交来的服务端请求：rpcId 是原样的 JSON-RPC id（回答时类型要一致），unsupported 的一律由核心拒绝 */
export type CodexServerRequest = Omit<ApprovalRequest, 'at'> & { rpcId: string | number; method: string; unsupported?: boolean };

/**
 * 从一行输出里读出服务端请求；不是时 undefined。
 * 审批类与向人提问（requestUserInput）交给接管的人；其他服务端请求（MCP 询问、动态工具、账号令牌等）Worker 用不到，不能让这一轮卡住等，核心直接以错误回答。
 * @param fileChanges 修改文件的审批请求不带改了哪些文件，取之前 item/started 里记下的路径
 */
export function codexServerRequest(line: string, fileChanges: ReadonlyMap<string, string[]> = new Map()): CodexServerRequest | undefined {
  const message = parseRpc(line);
  if (!message?.method || message.id === undefined || message.result || message.error) return undefined;
  // 审批请求的 id 会成为文件名：Codex 给的是从 0 起的整数
  const id = String(message.id);
  if (!/^[A-Za-z0-9-]{1,80}$/.test(id)) return undefined;
  const params = message.params ?? {};
  // 请求所属的一轮：这一轮结束（含被打断）时还没回答的请求随之作废，见 codexEndedRequests
  const turn = typeof params.turnId === 'string' && params.turnId ? { turnId: params.turnId } : {};
  if (message.method === CODEX_USER_INPUT_METHOD) {
    const questions = userInputQuestions(params.questions);
    // 没有一道能展示的题：让这一轮别卡着等，按不支持回答
    if (!questions.length) return { id, rpcId: message.id, method: message.method, tool: USER_INPUT_TOOL, input: {}, unsupported: true, ...turn };
    return { id, rpcId: message.id, method: message.method, tool: USER_INPUT_TOOL, input: { questions }, ...turn };
  }
  const tool = APPROVAL_METHODS[message.method];
  if (!tool) return { id, rpcId: message.id, method: message.method, tool: message.method, input: {}, unsupported: true, ...turn };
  const reason = typeof params.reason === 'string' ? { reason: params.reason } : {};
  if (message.method === 'item/fileChange/requestApproval') {
    // file_path 仅供卡片展示，授权使用未拼接的原始路径（文件名本身也可能包含顿号）。
    const filePaths = fileChanges.get(String(params.itemId)) ?? [];
    const file_path = filePaths.join('、') || String(params.grantRoot ?? '（未给出文件）');
    return { id, rpcId: message.id, method: message.method, tool, input: { file_path, filePaths, ...reason }, ...turn };
  }
  const input = message.method === 'item/commandExecution/requestApproval'
    ? { command: typeof params.command === 'string' ? params.command : '', ...(typeof params.cwd === 'string' ? { cwd: params.cwd } : {}), ...reason }
    : { permissions: params.permissions ?? {}, ...reason };
  return { id, rpcId: message.id, method: message.method, tool, input, ...turn };
}

/**
 * 一行输出说明哪些还在等人的服务端请求已经作废：Codex 撤回某个请求时发 serverRequest/resolved（按请求 id），
 * 一轮结束（完成、出错或被打断）时这一轮里没回答的请求也不会再被等待（按 turnId）。不是这两种时 undefined。
 */
export function codexEndedRequests(line: string): { requestId?: string; turnId?: string; reason: string } | undefined {
  // 每一行输出都会经过这里：先按文本筛掉绝大多数行，免得再解析一遍大段输出
  if (!line.includes('serverRequest/resolved') && !line.includes('turn/completed')) return undefined;
  const message = parseRpc(line);
  if (message?.method === 'serverRequest/resolved') {
    const requestId = message.params?.requestId;
    return requestId === undefined || requestId === null ? undefined : { requestId: String(requestId), reason: 'Codex 已撤回这个请求' };
  }
  if (message?.method === 'turn/completed') {
    const turnId = message.params?.turn?.id;
    return typeof turnId === 'string' && turnId ? { turnId, reason: '这一轮已结束，请求随之作废' } : undefined;
  }
  return undefined;
}

/**
 * 回答一次服务端请求。允许只放行这一次（accept，不用 acceptForSession 或修改执行策略）；额外权限只给这一轮。
 * Codex 的拒绝没有说明字段，message 只用于不支持的请求的错误回答。
 * 结构化提问：允许即提交 answers（只取问到的题）；拒绝（跳过）交回空回答，这一轮照常继续。
 */
export function codexApprovalLine(request: Pick<ApprovalRequest, 'id' | 'rpcId' | 'method' | 'input' | 'unsupported'>, allow: boolean, message: string, answers?: ApprovalAnswers): string {
  // id 的类型要与请求一致：Codex 给的是整数
  const id = request.rpcId ?? request.id;
  if (request.unsupported) return JSON.stringify({ id, error: { code: -32601, message } });
  if (request.method === CODEX_USER_INPUT_METHOD) {
    const asked = new Set(userInputQuestions(request.input.questions).map(question => question.id));
    const picked = allow && answers ? Object.entries(answers).filter(([key]) => asked.has(key)) : [];
    return JSON.stringify({ id, result: { answers: Object.fromEntries(picked.map(([key, values]) => [key, { answers: values }])) } });
  }
  if (request.method === 'item/permissions/requestApproval') {
    return JSON.stringify({ id, result: allow ? { permissions: request.input.permissions ?? {}, scope: 'turn' } : { permissions: {} } });
  }
  return JSON.stringify({ id, result: { decision: allow ? 'accept' : 'decline' } });
}

/** 控制目录里的 Codex 会话状态，由 CodexDriver 按日志写出，给补充消息、打断、目标控制与交还用 */
export interface CodexState {
  threadId?: string;
  sessionPath?: string;
  /** 本次尝试真正取得线程的时间；重放日志时保留，失败的 resume 不产生此边界。 */
  acquiredAt?: string;
  /** thread/start 或 thread/resume 首次回报的默认模型，供运行中切回 default 时使用 */
  initialModel?: string;
  /** 当前线程最近一次已确认的模型 */
  model?: string;
  /** 当前线程最近一次已确认的思考强度（未传或 default 时为 undefined） */
  effort?: string;
  /** thread/start 或 thread/resume 首次回报的默认速度档位 */
  initialServiceTier?: string | null;
  /** 当前线程最近一次已确认的速度档位（null 或 undefined 表示标准/默认） */
  serviceTier?: string | null;
  /** 正在进行的一轮；空闲时没有 */
  turnId?: string;
  /** 已经结束（或被拒绝）的 turn/start 里最大的输入序号：比它新的 turn/start 还在路上 */
  settledStartSeq: number;
  /** 已被 Codex 拒绝（返回 RPC error）的 turn/start 序号集合，持久化供 codexBusy / parkSession 判定空闲 */
  rejectedStartSeqs?: number[];
  /** Codex 线程级目标状态快照（来自 thread/goal/set|get|updated） */
  goal?: SessionGoalState;
  /** 最近一次目标控制 RPC 报错 */
  goalError?: string;
  /** 最近一次已落定目标控制请求的 inbox 序号 */
  goalSettledSeq?: number;
}

const VALID_CODEX_GOAL_STATUSES = new Set<SessionGoalStatus>([
  'active', 'paused', 'blocked', 'usageLimited', 'budgetLimited', 'complete',
]);

function unixOrIsoTimestamp(raw: unknown, fallback: string): string {
  if (typeof raw === 'string' && raw.trim()) return raw.trim();
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
    const ms = raw < 1e12 ? raw * 1000 : raw;
    return new Date(ms).toISOString();
  }
  return fallback;
}

/** 将 Codex ThreadGoal 对象归一化为统一的 SessionGoalState。 */
export function parseCodexGoalPayload(
  raw: unknown,
  previous?: SessionGoalState,
  sourceHint: 'user' | 'engine' = 'engine',
): SessionGoalState | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const obj = raw as Record<string, unknown>;
  const objective = typeof obj.objective === 'string' ? obj.objective.trim() : '';
  const rawStatus = typeof obj.status === 'string' ? obj.status : '';
  if (!objective || !VALID_CODEX_GOAL_STATUSES.has(rawStatus as SessionGoalStatus)) return undefined;
  const nowIso = new Date().toISOString();
  const status = rawStatus as SessionGoalStatus;
  const tokenBudget = obj.tokenBudget === null
    ? null
    : typeof obj.tokenBudget === 'number' && Number.isFinite(obj.tokenBudget) && obj.tokenBudget > 0
      ? Math.round(obj.tokenBudget)
      : previous?.tokenBudget;
  const tokensUsed = typeof obj.tokensUsed === 'number' && Number.isFinite(obj.tokensUsed) && obj.tokensUsed >= 0
    ? Math.round(obj.tokensUsed)
    : previous?.tokensUsed;
  const timeUsedSeconds = typeof obj.timeUsedSeconds === 'number' && Number.isFinite(obj.timeUsedSeconds) && obj.timeUsedSeconds >= 0
    ? Math.round(obj.timeUsedSeconds)
    : previous?.timeUsedSeconds;
  const startedAt = unixOrIsoTimestamp(obj.createdAt, previous?.startedAt ?? nowIso);
  const updatedAt = unixOrIsoTimestamp(obj.updatedAt, nowIso);
  return {
    objective,
    status,
    ...(tokenBudget !== undefined ? { tokenBudget } : {}),
    ...(tokensUsed !== undefined ? { tokensUsed } : {}),
    ...(timeUsedSeconds !== undefined ? { timeUsedSeconds } : {}),
    ...(previous?.iterations !== undefined ? { iterations: previous.iterations } : {}),
    ...(previous?.longRunRemindedAt ? { longRunRemindedAt: previous.longRunRemindedAt } : {}),
    startedAt,
    updatedAt,
    source: previous?.source ?? sourceHint,
    capabilities: goalCapabilitiesForEngine('codex'),
  };
}

export interface CodexGoalSetInput {
  objective?: string;
  status?: 'active' | 'paused';
  tokenBudget?: number | null;
}

/** Codex 目标设置 / 暂停 / 恢复请求（显式携带 origin: "user"，避免无用户授权被拒或卡死）。 */
export function codexGoalSetLine(seq: number, threadId: string, params: CodexGoalSetInput): string {
  return codexRequestLine(seq, 'thread/goal/set', {
    threadId,
    origin: 'user',
    ...(params.objective !== undefined ? { objective: params.objective } : {}),
    ...(params.status !== undefined ? { status: params.status } : {}),
    ...(params.tokenBudget !== undefined ? { tokenBudget: params.tokenBudget } : {}),
  });
}

export function codexGoalGetLine(seq: number, threadId: string): string {
  return codexRequestLine(seq, 'thread/goal/get', { threadId });
}

export function codexGoalClearLine(seq: number, threadId: string): string {
  return codexRequestLine(seq, 'thread/goal/clear', { threadId, origin: 'user' });
}

export function codexSetGoal(
  inbox: AttemptInbox,
  controlDir: string,
  actor: string,
  params: CodexGoalSetInput & { label?: string; clientMessageId?: string; kind?: 'prompt' | 'protocol' },
): number {
  const state = readCodexState(controlDir);
  if (!state.threadId) throw new Error('Codex 的会话还没建立好，请稍后再试');
  return inbox.send(seq => codexGoalSetLine(seq, state.threadId!, params), {
    actor,
    kind: params.kind ?? 'protocol',
    method: 'thread/goal/set',
    ...(params.label ? { text: params.label } : params.objective ? { text: params.objective } : {}),
    ...(params.clientMessageId ? { clientMessageId: params.clientMessageId } : {}),
  });
}

export function codexPauseGoal(inbox: AttemptInbox, controlDir: string, actor: string): number {
  return codexSetGoal(inbox, controlDir, actor, { status: 'paused', label: '/goal pause' });
}

export function codexResumeGoal(
  inbox: AttemptInbox,
  controlDir: string,
  actor: string,
  tokenBudget?: number | null,
): number {
  return codexSetGoal(inbox, controlDir, actor, {
    status: 'active',
    ...(tokenBudget !== undefined ? { tokenBudget } : {}),
    label: '/goal resume',
  });
}

export function codexClearGoal(inbox: AttemptInbox, controlDir: string, actor: string): number {
  const state = readCodexState(controlDir);
  if (!state.threadId) throw new Error('Codex 的会话还没建立好，请稍后再试');
  return inbox.send(seq => codexGoalClearLine(seq, state.threadId!), {
    actor,
    kind: 'protocol',
    method: 'thread/goal/clear',
    text: '/goal clear',
  });
}

export function codexGetGoal(inbox: AttemptInbox, controlDir: string, actor = 'core'): number {
  const state = readCodexState(controlDir);
  if (!state.threadId) throw new Error('Codex 的会话还没建立好，请稍后再试');
  return inbox.send(seq => codexGoalGetLine(seq, state.threadId!), {
    actor,
    kind: 'protocol',
    method: 'thread/goal/get',
  });
}

function resolveTurnModel(requested: string | undefined, state: Pick<CodexState, 'initialModel' | 'model'>, defaultModel?: string): string | undefined {
  if (!requested) return undefined;
  if (requested === 'default') {
    const target = defaultModel?.trim() || state.initialModel;
    return target && state.model !== target ? target : undefined;
  }
  return requested;
}

function resolveTurnEffort(requested: string | undefined, defaultEffort?: string): string | undefined {
  const clean = requested?.trim().toLowerCase();
  if (!clean || clean === 'default') {
    const fallback = defaultEffort?.trim().toLowerCase();
    return fallback && fallback !== 'default' ? fallback : undefined;
  }
  return clean;
}

function normalizeCodexServiceTierValue(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const clean = raw.trim().toLowerCase();
  if (!clean || clean === 'default' || clean === 'standard') return null;
  return clean;
}

function resolveTurnServiceTier(
  requested: string | undefined,
  state: Pick<CodexState, 'initialServiceTier' | 'serviceTier'>,
): { include: boolean; value: string | null } {
  if (requested === undefined) return { include: false, value: null };
  const clean = requested.trim().toLowerCase();
  if (!clean || clean === 'default' || clean === 'standard') {
    const active = normalizeCodexServiceTierValue(state.serviceTier);
    if (active !== null) {
      return { include: true, value: null };
    }
    return { include: false, value: null };
  }
  return { include: true, value: clean };
}

/** 当前请求的速度档位与 Codex 线程实际生效档位是否不一致（需要通过 turn/start 同步）。 */
export function codexNeedsServiceTierSync(
  requested: string | undefined,
  state: Pick<CodexState, 'initialServiceTier' | 'serviceTier'>,
): boolean {
  const active = normalizeCodexServiceTierValue(state.serviceTier);
  const resolved = resolveTurnServiceTier(requested, state);
  if (!resolved.include) return false;
  return resolved.value !== active;
}

const STATE_FILE = 'codex.json';
/** 任务提示词：拿到线程 id 后由 CodexDriver 以 turn/start 发出；核心重启后从这里取 */
const PROMPT_FILE = 'prompt.json';

export function readCodexState(controlDir: string): CodexState {
  try { return JSON.parse(readFileSync(join(controlDir, STATE_FILE), 'utf8')) as CodexState; } catch { return { settledStartSeq: 0 }; }
}

export interface CodexWakeupCommand {
  name: 'compact' | 'review';
  args?: string;
}

export interface CodexWakeupGoalAction {
  kind: 'set' | 'resume' | 'clear';
  objective?: string;
  tokenBudget?: number | null;
  /** 新建带附件/Skill 的目标会话：先发首轮 turn/start 交付上下文，随后紧跟 thread/goal/set */
  withInitialPrompt?: boolean;
}

/**
 * 记下拿到线程后第一条要发的输入（只给当前用户）：开会话时是任务提示词，休眠唤醒时是用户在休眠期间发的那条消息或原生命令。
 * @param actor 这条输入记在谁名下；缺省 core（任务提示词）
 */
export function saveCodexPrompt(
  controlDir: string,
  text: string,
  label?: string,
  attachments: readonly DeliveredAttachment[] = [],
  skills: readonly CodexSkillInput[] = [],
  actor?: string,
  command?: CodexWakeupCommand,
  goalAction?: CodexWakeupGoalAction,
  clientMessageId?: string,
  inputId?: string,
): void {
  writeFileSync(join(controlDir, PROMPT_FILE), JSON.stringify({
    text,
    ...(label ? { label } : {}),
    ...(actor ? { actor } : {}),
    ...(attachments.length ? { attachments } : {}),
    ...(skills.length ? { skills } : {}),
    ...(command ? { command } : {}),
    ...(goalAction ? { goalAction } : {}),
    ...(clientMessageId ? { clientMessageId } : {}),
    ...(inputId ? { inputId } : {}),
  }), { mode: 0o600 });
}

/** 拿到线程后要发的第一条输入（saveCodexPrompt 记下的）；没有或读不出时 undefined */
export function readCodexPrompt(controlDir: string): {
  text: string;
  label?: string;
  actor?: string;
  attachments?: DeliveredAttachment[];
  skills?: CodexSkillInput[];
  command?: CodexWakeupCommand;
  goalAction?: CodexWakeupGoalAction;
  clientMessageId?: string;
  inputId?: string;
} | undefined {
  try {
    const prompt = JSON.parse(readFileSync(join(controlDir, PROMPT_FILE), 'utf8')) as {
      text?: unknown;
      label?: unknown;
      actor?: unknown;
      attachments?: DeliveredAttachment[];
      skills?: CodexSkillInput[];
      command?: CodexWakeupCommand;
      goalAction?: CodexWakeupGoalAction;
      clientMessageId?: unknown;
      inputId?: unknown;
    };
    const command = prompt.command && (prompt.command.name === 'compact' || prompt.command.name === 'review')
      ? { name: prompt.command.name, ...(typeof prompt.command.args === 'string' ? { args: prompt.command.args } : {}) }
      : undefined;
    const rawGoal = prompt.goalAction;
    const goalAction = rawGoal && typeof rawGoal === 'object'
      && (rawGoal.kind === 'set' || rawGoal.kind === 'resume' || rawGoal.kind === 'clear')
      ? {
          kind: rawGoal.kind,
          ...(typeof rawGoal.objective === 'string' ? { objective: rawGoal.objective } : {}),
          ...(rawGoal.tokenBudget === null || (typeof rawGoal.tokenBudget === 'number' && Number.isFinite(rawGoal.tokenBudget))
            ? { tokenBudget: rawGoal.tokenBudget }
            : {}),
          ...(rawGoal.withInitialPrompt ? { withInitialPrompt: true } : {}),
        }
      : undefined;
    return typeof prompt.text === 'string'
      ? {
          text: prompt.text,
          ...(typeof prompt.label === 'string' ? { label: prompt.label } : {}),
          ...(typeof prompt.actor === 'string' ? { actor: prompt.actor } : {}),
          ...(Array.isArray(prompt.attachments) ? { attachments: prompt.attachments } : {}),
          ...(Array.isArray(prompt.skills) ? { skills: prompt.skills } : {}),
          ...(command ? { command } : {}),
          ...(goalAction ? { goalAction } : {}),
          ...(typeof prompt.clientMessageId === 'string' && prompt.clientMessageId ? { clientMessageId: prompt.clientMessageId } : {}),
          ...(typeof prompt.inputId === 'string' && prompt.inputId ? { inputId: prompt.inputId } : {}),
        }
      : undefined;
  } catch { return undefined; }
}

/** inbox 里还在路上的 turn/start：比已结束的都新、没有被拒绝 */
function startsInFlight(entries: InboxEntry[], state: CodexState, rejected: ReadonlySet<number>): boolean {
  return entries.some(entry => entry.method === 'turn/start' && entry.seq > state.settledStartSeq && !rejected.has(entry.seq));
}

/** 是否有一轮在跑或马上要开始：这时关闭 stdin 会让 Codex 立即退出、丢掉这一轮 */
export function codexBusy(inbox: AttemptInbox, state: CodexState): boolean {
  return Boolean(state.turnId) || startsInFlight(inbox.entries(), state, new Set(state.rejectedStartSeqs ?? []));
}

/** 新开一轮的审批策略：有人接管时 on-request（越过沙箱时问人），否则 never */
function policyFor(inbox: AttemptInbox): CodexApprovalPolicy {
  return inbox.takenOver() ? 'on-request' : 'never';
}

/**
 * 补充一条消息：有正在进行的一轮时并入（turn/steer），空闲时开新一轮（turn/start，只在接管期间）。
 * 两者之间刚好切换（这一轮刚结束 / 刚开始）时 Codex 会拒绝，CodexDriver 换另一种再发一次。
 * @throws 线程还没建立、或空闲且没人接管（输入马上就要关闭）
 */
export function codexSendText(
  inbox: AttemptInbox,
  controlDir: string,
  text: string,
  actor: string,
  approvalPolicy?: CodexApprovalPolicy,
  label = text,
  sandboxPolicy?: CodexSandboxPolicy,
  model?: string,
  attachments: readonly DeliveredAttachment[] = [],
  effort?: string,
  skills: readonly CodexSkillInput[] = [],
  clientMessageId?: string,
  deliveryKey?: string,
  serviceTier?: string,
  forceNewTurn = false,
  defaults?: { defaultModel?: string; defaultEffort?: string },
): number {
  const state = readCodexState(controlDir);
  if (!state.threadId) throw new Error('Codex 的会话还没建立好，请稍后再发');
  const meta = {
    actor,
    text: label,
    ...(attachments.length ? { attachments: attachments.map(publicAttachment) } : {}),
    ...(skills.length ? { skills: publicSkills(skills) } : {}),
    ...(clientMessageId ? { clientMessageId } : {}),
    ...(deliveryKey ? { deliveryKey } : {}),
  };
  const input = textInput(text, attachments, skills);
  if (!forceNewTurn && state.turnId) return inbox.send(seq => codexRequestLine(seq, 'turn/steer', { threadId: state.threadId, expectedTurnId: state.turnId, input }), { ...meta, method: 'turn/steer' });
  if (!inbox.takenOver() && !codexBusy(inbox, state)) throw new Error('这次执行已经给出结论或已结束，补充的消息不会再送达');
  const turnModel = resolveTurnModel(model, state, defaults?.defaultModel);
  const turnEffort = resolveTurnEffort(effort, defaults?.defaultEffort);
  const turnServiceTier = resolveTurnServiceTier(serviceTier, state);
  return inbox.send(seq => codexRequestLine(seq, 'turn/start', {
    threadId: state.threadId, input, approvalPolicy: approvalPolicy ?? policyFor(inbox),
    ...(sandboxPolicy ? { sandboxPolicy } : {}),
    ...(turnModel ? { model: turnModel } : {}),
    ...(turnEffort ? { effort: turnEffort } : {}),
    ...(turnServiceTier.include ? { serviceTier: turnServiceTier.value } : {}),
  }), { ...meta, method: 'turn/start' });
}

export type CodexReviewTarget =
  | { type: 'uncommittedChanges' }
  | { type: 'baseBranch'; branch: string }
  | { type: 'commit'; sha: string }
  | { type: 'custom'; instructions: string };

/** 解析 /review 参数为 Codex review/start 的原生 ReviewTarget */
export function parseCodexReviewTarget(rawArgs?: string): CodexReviewTarget {
  const args = rawArgs?.trim() ?? '';
  if (!args) return { type: 'uncommittedChanges' };
  const branchMatch = /^(?:@?branch|base):(\S+)$/i.exec(args);
  if (branchMatch?.[1]) return { type: 'baseBranch', branch: branchMatch[1] };
  const commitMatch = /^commit:([0-9a-f]{4,40})$/i.exec(args);
  if (commitMatch?.[1]) return { type: 'commit', sha: commitMatch[1] };
  return { type: 'custom', instructions: args };
}

/** 触发 Codex 原生上下文压缩（thread/compact/start） */
export function codexCompact(inbox: AttemptInbox, controlDir: string, actor: string): number {
  const state = readCodexState(controlDir);
  if (!state.threadId) throw new Error('Codex 的会话还没建立好，请稍后再试');
  if (state.turnId || codexBusy(inbox, state)) throw new Error('当前轮次仍在运行，请等待当前轮结束后再压缩上下文');
  return inbox.send(seq => codexRequestLine(seq, 'thread/compact/start', { threadId: state.threadId }), {
    actor,
    kind: 'command',
    commandName: 'compact',
    text: '/compact',
    method: 'thread/compact/start',
  });
}

/** 触发 Codex 原生评审（review/start，内联到当前线程作为正常业务轮次） */
export function codexStartReview(inbox: AttemptInbox, controlDir: string, actor: string, args?: string): number {
  const state = readCodexState(controlDir);
  if (!state.threadId) throw new Error('Codex 的会话还没建立好，请稍后再试');
  if (state.turnId || codexBusy(inbox, state)) throw new Error('当前轮次仍在运行，请等待当前轮结束后再发起评审');
  const target = parseCodexReviewTarget(args);
  const label = args?.trim() ? `/review ${args.trim()}` : '/review';
  return inbox.send(seq => codexRequestLine(seq, 'review/start', {
    threadId: state.threadId,
    target,
    delivery: 'inline',
  }), { actor, text: label, method: 'review/start' });
}

/**
 * 打断正在进行的一轮（只在接管期间）：这一轮以 interrupted 结束，进程不退出。
 * @throws 没有正在进行的一轮
 */
export function codexInterrupt(inbox: AttemptInbox, controlDir: string, actor: string): number {
  const state = readCodexState(controlDir);
  if (!state.threadId || !state.turnId) throw new Error('现在没有正在进行的一轮，不需要打断');
  return inbox.send(seq => codexRequestLine(seq, 'turn/interrupt', { threadId: state.threadId, turnId: state.turnId }), { actor, kind: 'interrupt', method: 'turn/interrupt' });
}

/**
 * 跟随日志时的 Codex 协议驱动：按 id 对回复、按通知记下线程与轮次，写进控制目录的 codex.json。
 * - thread/start 回复给出线程 id 后，以 turn/start 发出任务提示词（核心重启后重放日志时，已发过的不再发）；
 * - 线程没能开始 / 接上时给出致命错误，关闭输入；
 * - 人补充的消息被拒绝（这一轮刚结束 / 刚开始）时，换另一种方式再发一次；
 * - 一轮结束时，只有没人接管、也没有别的轮在跑或在路上，才算可以关闭输入（重放日志时，旧的一轮结束不会误关）。
 */
export class CodexDriver {
  private state: CodexState;
  private readonly previousState: CodexState;
  /** turn/start 的回复给出的轮次 id → 那条 turn/start 的输入序号 */
  private readonly startOf = new Map<string, number>();
  /** 被 Codex 拒绝的 turn/start（回复是错误）：不算在路上 */
  private readonly rejected = new Set<number>();
  /** 修改文件的条目 id → 改动的文件，供审批卡片展示 */
  readonly fileChanges = new Map<string, string[]>();
  /** 目标更新中见过的 turnId 集合（用于统计 Codex 目标迭代次数） */
  private readonly goalTurnIds = new Set<string>();
  /** 首个带附件/Skill 的 turn/start 成功后需追加发送的 thread/goal/set */
  private pendingAfterInitialPromptGoal?: CodexWakeupGoalAction;
  private failure: string | undefined;

  constructor(private readonly inbox: AttemptInbox, private readonly controlDir: string,
    private readonly options: {
      approvalPolicy?: () => CodexApprovalPolicy;
      sandboxPolicy?: () => CodexSandboxPolicy;
      model?: () => string | undefined;
      effort?: () => string | undefined;
      serviceTier?: () => string | undefined;
      defaultModel?: () => string | undefined;
      defaultEffort?: () => string | undefined;
      onSkillsChanged?: () => void;
      /** 驾驶舱本机会话恢复线程时主动发一次 thread/goal/get 同步原生目标状态（Docker 工厂不启用） */
      syncGoalOnResume?: boolean;
    } = {}) {
    this.previousState = readCodexState(controlDir);
    this.state = {
      settledStartSeq: 0,
      ...(this.previousState.rejectedStartSeqs?.length ? { rejectedStartSeqs: [...this.previousState.rejectedStartSeqs] } : {}),
    };
    for (const seq of this.previousState.rejectedStartSeqs ?? []) this.rejected.add(seq);
  }

  /** 线程没能开始或接上时的原因 */
  fatal(): string | undefined {
    return this.failure;
  }

  /** 当前主线程 id（收到 thread/start 或 thread/resume 回包后就绪） */
  threadId(): string | undefined {
    return this.state.threadId;
  }

  /** 判断通知是否属于非主线程（如 multi_agent_v1 子智能体线程），防止覆盖主线程轮次/目标状态 */
  private isForeignThread(message: RpcMessage): boolean {
    if (!this.state.threadId || !message.params) return false;
    const rawThreadId = typeof message.params.threadId === 'string' && message.params.threadId
      ? message.params.threadId
      : typeof (message.params.thread as { id?: unknown } | undefined)?.id === 'string' && (message.params.thread as { id?: unknown }).id
        ? String((message.params.thread as { id?: unknown }).id)
        : undefined;
    return Boolean(rawThreadId && rawThreadId !== this.state.threadId);
  }

  /**
   * 处理一行输出。
   * @returns 这一行结束了一轮、且现在可以关闭输入时为 true
   */
  line(text: string): boolean {
    const message = parseRpc(text);
    if (!message) return false;
    if (message.id !== undefined && !message.method) { this.response(message); return false; }
    if (message.method === 'item/started' && message.params?.item?.type === 'fileChange') {
      const { id, changes } = message.params.item as { id?: unknown; changes?: Array<{ path?: unknown }> };
      if (typeof id === 'string' && Array.isArray(changes)) this.fileChanges.set(id, changes.flatMap(change => (typeof change.path === 'string' ? [change.path] : [])));
      return false;
    }
    if (this.isForeignThread(message)) return false;
    if (message.method === 'skills/changed') {
      this.options.onSkillsChanged?.();
      return false;
    }
    if (message.method === 'thread/settings/updated') {
      const settings = message.params?.threadSettings as { serviceTier?: unknown } | undefined;
      if (settings && Object.hasOwn(settings, 'serviceTier')) {
        const nextTier = normalizeCodexServiceTierValue(settings.serviceTier);
        if (this.state.serviceTier !== nextTier) {
          this.save({ ...this.state, serviceTier: nextTier });
        }
      }
      return false;
    }
    if (message.method === 'thread/goal/updated') {
      const turnId = typeof message.params?.turnId === 'string' && message.params.turnId ? message.params.turnId : undefined;
      let nextPrev = this.state.goal;
      if (turnId && !this.goalTurnIds.has(turnId)) {
        this.goalTurnIds.add(turnId);
        if (nextPrev) nextPrev = { ...nextPrev, iterations: this.goalTurnIds.size };
      }
      const parsed = parseCodexGoalPayload(message.params?.goal, nextPrev, 'engine');
      if (parsed) {
        if (this.goalTurnIds.size > 0) parsed.iterations = Math.max(parsed.iterations ?? 0, this.goalTurnIds.size);
        const next: CodexState = { ...this.state, goal: parsed };
        delete next.goalError;
        this.save(next);
      }
      return false;
    }
    if (message.method === 'thread/goal/cleared') {
      this.goalTurnIds.clear();
      const next: CodexState = { ...this.state };
      delete next.goal;
      delete next.goalError;
      this.save(next);
      return false;
    }
    if (message.method === 'turn/started') {
      this.save({ ...this.state, turnId: String(message.params?.turn?.id ?? '') || undefined });
    } else if (message.method === 'turn/completed') {
      const turnId = String(message.params?.turn?.id ?? '');
      const started = this.startOf.get(turnId) ?? 0;
      const nextSettled = Math.max(this.state.settledStartSeq, started);
      for (const seq of this.rejected) {
        if (seq <= nextSettled) this.rejected.delete(seq);
      }
      const remainingRejected = [...this.rejected].sort((a, b) => a - b);
      const next: CodexState = { ...this.state, turnId: undefined, settledStartSeq: nextSettled };
      if (remainingRejected.length) next.rejectedStartSeqs = remainingRejected;
      else delete next.rejectedStartSeqs;
      this.save(next);
      if (this.state.goal?.status === 'active') return false;
      return !this.inbox.takenOver() && !startsInFlight(this.inbox.entries(), this.state, this.rejected);
    }
    return false;
  }

  private response(message: RpcMessage): void {
    const entry = this.inbox.entries().find(candidate => candidate.seq === Number(message.id));
    if (!entry?.method) return;
    if (entry.method === 'thread/start' || entry.method === 'thread/resume') {
      const threadId = message.result?.thread?.id;
      if (message.error || typeof threadId !== 'string') {
        this.failure = `Codex 没能${entry.method === 'thread/start' ? '开始' : '接上'}会话：${rpcErrorText(message.error, '回复里没有线程 id')}`;
        this.inbox.close();
        return;
      }
      const sessionPath = (message.result?.thread as { path?: unknown }).path;
      const resultModel = typeof message.result?.model === 'string' && message.result.model.trim()
        ? message.result.model.trim()
        : typeof (message.result?.thread as { model?: unknown } | undefined)?.model === 'string'
          ? String((message.result?.thread as { model?: unknown }).model).trim() || undefined
          : undefined;
      const model = resultModel ?? this.state.model ?? this.previousState.model;
      const initialModel = this.state.initialModel ?? this.previousState.initialModel ?? this.options.defaultModel?.() ?? resultModel;
      const hasResultServiceTier = Boolean(message.result && Object.hasOwn(message.result, 'serviceTier'));
      const resultServiceTier = hasResultServiceTier
        ? normalizeCodexServiceTierValue(message.result?.serviceTier)
        : undefined;
      const sentServiceTier = parseRpc(entry.line ?? '{}')?.params?.serviceTier;
      const sentExplicitTier = typeof sentServiceTier === 'string' && sentServiceTier.trim().length > 0;
      const serviceTier = resultServiceTier !== undefined ? resultServiceTier : (this.state.serviceTier ?? this.previousState.serviceTier);
      const initialServiceTier = this.state.initialServiceTier !== undefined
        ? this.state.initialServiceTier
        : this.previousState.initialServiceTier !== undefined
          ? this.previousState.initialServiceTier
          : (entry.method === 'thread/resume' || sentExplicitTier)
            ? null
            : (resultServiceTier ?? null);
      const acquiredAt = (this.state.threadId === threadId ? this.state.acquiredAt : undefined)
        ?? (this.previousState.threadId === threadId ? this.previousState.acquiredAt ?? entry.at : new Date().toISOString());
      this.save({
        ...this.state, threadId, acquiredAt,
        ...(typeof sessionPath === 'string' ? { sessionPath } : {}),
        ...(initialModel ? { initialModel } : {}),
        ...(model ? { model } : {}),
        ...(initialServiceTier !== undefined ? { initialServiceTier } : {}),
        ...(serviceTier !== undefined ? { serviceTier } : {}),
        ...(this.state.goal ? { goal: cloneSessionGoalState(this.state.goal) } : this.previousState.goal ? { goal: cloneSessionGoalState(this.previousState.goal) } : {}),
      });
      // thread/resume 回包不含 goal 字段（2026-12-03 探针实测），驾驶舱本机会话恢复线程后主动补发一次 thread/goal/get 同步状态；
      // 若 prompt.json 已携带待执行的 goalAction（set/resume/clear），直接由 sendPrompt 写目标状态，避免与 thread/goal/get 竞态
      const pendingWakeupGoal = readCodexPrompt(this.controlDir)?.goalAction;
      if (this.options.syncGoalOnResume && entry.method === 'thread/resume' && !pendingWakeupGoal && !this.inbox.closed() && !this.inbox.entries().some(item => item.method === 'thread/goal/get')) {
        this.inbox.send(seq => codexGoalGetLine(seq, threadId), { actor: 'core', kind: 'protocol', method: 'thread/goal/get' });
      }
      this.sendPrompt(threadId);
      return;
    }
    if (entry.method === 'thread/goal/set' || entry.method === 'thread/goal/get') {
      if (entry.method === 'thread/goal/get' && (this.state.goalSettledSeq ?? 0) > entry.seq) {
        return;
      }
      const nextSettledSeq = Math.max(this.state.goalSettledSeq ?? 0, entry.seq);
      if (message.error) {
        this.save({
          ...this.state,
          goalError: redactSessionSecrets(String(message.error.message ?? `${entry.method} 失败`)),
          goalSettledSeq: nextSettledSeq,
        });
        return;
      }
      const parsed = parseCodexGoalPayload(message.result?.goal, this.state.goal, entry.method === 'thread/goal/set' ? 'user' : 'engine');
      const next: CodexState = { ...this.state, goalSettledSeq: nextSettledSeq };
      delete next.goalError;
      if (parsed) next.goal = parsed;
      else delete next.goal;
      this.save(next);
      return;
    }
    if (entry.method === 'thread/goal/clear') {
      const nextSettledSeq = Math.max(this.state.goalSettledSeq ?? 0, entry.seq);
      if (message.error) {
        this.save({
          ...this.state,
          goalError: redactSessionSecrets(String(message.error.message ?? 'thread/goal/clear 失败')),
          goalSettledSeq: nextSettledSeq,
        });
        return;
      }
      this.goalTurnIds.clear();
      const next: CodexState = { ...this.state, goalSettledSeq: nextSettledSeq };
      delete next.goal;
      delete next.goalError;
      this.save(next);
      return;
    }
    if (entry.method === 'turn/start') {
      if (message.error) {
        if (entry.seq > this.state.settledStartSeq) this.rejected.add(entry.seq);
        for (const seq of this.rejected) {
          if (seq <= this.state.settledStartSeq) this.rejected.delete(seq);
        }
        // 仅按 settledStartSeq 水位淘汰旧记录（内存与磁盘同步清理），确保长期会话无泄漏且连续 65+ 次拒绝后 codexBusy 准确
        const mergedRejected = [...this.rejected].sort((a, b) => a - b);
        const nextRejectedState: CodexState = { ...this.state };
        if (mergedRejected.length) nextRejectedState.rejectedStartSeqs = mergedRejected;
        else delete nextRejectedState.rejectedStartSeqs;
        this.save(nextRejectedState);
        const rawErr = rpcErrorText(message.error, 'turn/start 失败');
        if (entry.kind === 'prompt') {
          const fault = classifySessionFault(rawErr);
          // 线程已建立且属于断网 / 账号 / 限额类可恢复报错：不关闭进程，留给用户在原会话直接重试或切号继续
          if (this.state.threadId && fault?.recoverable) {
            return;
          }
          this.failure = `Codex 拒绝开始任务：${rawErr}`;
          this.inbox.close();
        } else if (!classifyProviderFault(rawErr)) this.retry(entry);
        return;
      }
      const turnId = message.result?.turn?.id;
      if (typeof turnId === 'string') this.startOf.set(turnId, entry.seq);
      const sentParams = parseRpc(entry.line ?? '{}')?.params;
      const sentModel = sentParams?.model;
      const sentEffort = typeof sentParams?.effort === 'string' && sentParams.effort.trim() ? sentParams.effort.trim().toLowerCase() : undefined;
      const hasSentServiceTier = Boolean(sentParams && Object.hasOwn(sentParams, 'serviceTier'));
      const sentServiceTier = hasSentServiceTier
        ? normalizeCodexServiceTierValue(sentParams?.serviceTier)
        : undefined;
      const modelChanged = typeof sentModel === 'string' && sentModel.trim() && this.state.model !== sentModel.trim();
      const effortChanged = this.state.effort !== sentEffort;
      const serviceTierChanged = hasSentServiceTier && this.state.serviceTier !== sentServiceTier;
      const dismissCompletedGoal = this.state.goal?.status === 'complete' && !this.pendingAfterInitialPromptGoal;
      if (modelChanged || effortChanged || serviceTierChanged || dismissCompletedGoal) {
        const next: CodexState = { ...this.state, ...(modelChanged ? { model: (sentModel as string).trim() } : {}) };
        if (sentEffort) next.effort = sentEffort;
        else delete next.effort;
        if (hasSentServiceTier) next.serviceTier = sentServiceTier ?? null;
        if (dismissCompletedGoal) delete next.goal;
        this.save(next);
      }
      if (entry.kind === 'prompt' && this.pendingAfterInitialPromptGoal && this.state.threadId && !this.inbox.closed()) {
        const deferred = this.pendingAfterInitialPromptGoal;
        this.pendingAfterInitialPromptGoal = undefined;
        if (!this.inbox.entries().some(item => item.method === 'thread/goal/set')) {
          this.inbox.send(seq => codexGoalSetLine(seq, this.state.threadId!, {
            ...(deferred.objective ? { objective: deferred.objective } : {}),
            status: 'active',
            ...(deferred.tokenBudget !== undefined ? { tokenBudget: deferred.tokenBudget } : {}),
          }), {
            actor: entry.actor ?? 'admin',
            kind: 'protocol',
            method: 'thread/goal/set',
            ...(deferred.objective ? { text: deferred.objective } : {}),
          });
        }
      }
      return;
    }
    if (entry.method === 'review/start') {
      if (message.error) { this.rejected.add(entry.seq); return; }
      const turnId = message.result?.turn?.id;
      if (typeof turnId === 'string') this.startOf.set(turnId, entry.seq);
      return;
    }
    if (entry.method === 'turn/steer' && message.error) this.retry(entry);
  }

  /** 任务提示词或休眠唤醒命令/目标操作作为第一条请求；已经发过（重放日志）或没有提示词（普通接着会话）时不发 */
  private sendPrompt(threadId: string): void {
    const existing = this.inbox.entries();
    if (
      existing.some(entry =>
        entry.kind === 'prompt'
        || entry.method === 'thread/compact/start'
        || entry.method === 'review/start'
        || entry.method === 'thread/goal/set'
        || entry.method === 'thread/goal/clear')
      || this.inbox.closed()
    ) return;
    let prompt: {
      text: string;
      label?: string;
      actor?: string;
      attachments?: DeliveredAttachment[];
      skills?: CodexSkillInput[];
      command?: CodexWakeupCommand;
      goalAction?: CodexWakeupGoalAction;
      clientMessageId?: string;
    };
    try { prompt = JSON.parse(readFileSync(join(this.controlDir, PROMPT_FILE), 'utf8')) as typeof prompt; } catch { return; }
    if (prompt.goalAction) {
      const action = prompt.goalAction;
      if (action.kind === 'clear') {
        this.inbox.send(seq => codexGoalClearLine(seq, threadId), {
          actor: prompt.actor ?? 'admin',
          kind: 'protocol',
          method: 'thread/goal/clear',
          text: '/goal clear',
        });
        return;
      }
      if (action.kind === 'resume') {
        this.inbox.send(seq => codexGoalSetLine(seq, threadId, {
          status: 'active',
          ...(action.tokenBudget !== undefined ? { tokenBudget: action.tokenBudget } : {}),
        }), {
          actor: prompt.actor ?? 'admin',
          kind: 'protocol',
          method: 'thread/goal/set',
          text: '/goal resume',
        });
        return;
      }
      if (action.kind === 'set' && !action.withInitialPrompt) {
        // 探针实锤：thread/goal/set(status: "active") 自身会立即启动第 1 轮并自主续跑，绝不再重复发 turn/start
        const objective = action.objective?.trim() || prompt.text.trim();
        this.inbox.send(seq => codexGoalSetLine(seq, threadId, {
          objective,
          status: 'active',
          ...(action.tokenBudget !== undefined ? { tokenBudget: action.tokenBudget } : {}),
        }), {
          actor: prompt.actor ?? 'admin',
          kind: 'prompt',
          method: 'thread/goal/set',
          text: prompt.label ?? objective,
          ...(prompt.clientMessageId ? { clientMessageId: prompt.clientMessageId } : {}),
        });
        return;
      }
      if (action.kind === 'set' && action.withInitialPrompt) {
        this.pendingAfterInitialPromptGoal = action;
      }
    }
    if (prompt.command?.name === 'compact') {
      this.inbox.send(seq => codexRequestLine(seq, 'thread/compact/start', { threadId }), {
        actor: prompt.actor ?? 'admin',
        kind: 'command',
        commandName: 'compact',
        text: '/compact',
        method: 'thread/compact/start',
      });
      return;
    }
    if (prompt.command?.name === 'review') {
      const target = parseCodexReviewTarget(prompt.command.args);
      const label = prompt.command.args?.trim() ? `/review ${prompt.command.args.trim()}` : '/review';
      this.inbox.send(seq => codexRequestLine(seq, 'review/start', {
        threadId,
        target,
        delivery: 'inline',
      }), {
        actor: prompt.actor ?? 'admin',
        text: label,
        method: 'review/start',
      });
      return;
    }
    const sandboxPolicy = this.options.sandboxPolicy?.();
    const turnModel = resolveTurnModel(this.options.model?.(), this.state, this.options.defaultModel?.());
    const turnEffort = resolveTurnEffort(this.options.effort?.(), this.options.defaultEffort?.());
    const turnServiceTier = resolveTurnServiceTier(this.options.serviceTier?.(), this.state);
    const attachments = prompt.attachments ?? [];
    const skills = prompt.skills ?? [];
    this.inbox.send(seq => codexRequestLine(seq, 'turn/start', {
      threadId, input: textInput(prompt.text, attachments, skills), approvalPolicy: this.options.approvalPolicy?.() ?? 'never',
      ...(sandboxPolicy ? { sandboxPolicy } : {}),
      ...(turnModel ? { model: turnModel } : {}),
      ...(turnEffort ? { effort: turnEffort } : {}),
      ...(turnServiceTier.include ? { serviceTier: turnServiceTier.value } : {}),
    }), {
      actor: prompt.actor ?? 'core', kind: 'prompt', text: prompt.label ?? '（任务提示词）', method: 'turn/start',
      ...(attachments.length ? { attachments: attachments.map(publicAttachment) } : {}),
      ...(skills.length ? { skills: publicSkills(skills) } : {}),
      ...(prompt.clientMessageId ? { clientMessageId: prompt.clientMessageId } : {}),
    });
  }

  /**
   * 人补充的消息被拒绝：steer 时这一轮刚结束、start 时已有一轮在跑。按现在的状态换另一种再发一次（只重发一次）；
   * 重放日志时已经重发过的不再发。
   */
  private retry(entry: InboxEntry): void {
    if (entry.kind || this.inbox.closed() || !this.state.threadId) return;
    if (this.inbox.entries().some(candidate => candidate.kind === 'retry' && candidate.retryOf === entry.seq)) return;
    const { threadId, turnId } = this.state;
    const blocks = parseRpc(entry.line ?? '{}')?.params?.input;
    // 原样重发被拒绝的输入（含 localImage），只换方法
    const input = Array.isArray(blocks) ? blocks : textInput(entry.text ?? '');
    const meta = { actor: entry.actor ?? 'core', text: entry.text ?? '', kind: 'retry' as const, retryOf: entry.seq, ...(entry.attachments?.length ? { attachments: entry.attachments } : {}) };
    const sandboxPolicy = this.options.sandboxPolicy?.();
    const turnModel = resolveTurnModel(this.options.model?.(), this.state, this.options.defaultModel?.());
    const turnEffort = resolveTurnEffort(this.options.effort?.(), this.options.defaultEffort?.());
    const turnServiceTier = resolveTurnServiceTier(this.options.serviceTier?.(), this.state);
    if (turnId) this.inbox.send(seq => codexRequestLine(seq, 'turn/steer', { threadId, expectedTurnId: turnId, input }), { ...meta, method: 'turn/steer' });
    else if (this.inbox.takenOver()) this.inbox.send(seq => codexRequestLine(seq, 'turn/start', {
      threadId, input, approvalPolicy: this.options.approvalPolicy?.() ?? policyFor(this.inbox),
      ...(sandboxPolicy ? { sandboxPolicy } : {}),
      ...(turnModel ? { model: turnModel } : {}),
      ...(turnEffort ? { effort: turnEffort } : {}),
      ...(turnServiceTier.include ? { serviceTier: turnServiceTier.value } : {}),
    }), { ...meta, method: 'turn/start' });
  }

  private save(state: CodexState): void {
    this.state = state;
    const file = join(this.controlDir, STATE_FILE);
    writeFileSync(`${file}.tmp`, JSON.stringify(state), { mode: 0o600 });
    renameSync(`${file}.tmp`, file);
  }
}
