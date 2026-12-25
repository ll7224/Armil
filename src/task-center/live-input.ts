/**
 * 运行中输入（PC-07 / #148 第一片）：核心一侧的控制目录写入方，与容器内的 agent-os-relay 配对。
 *
 * 核心保留控制目录，仅给隔离的转发进程挂入 inbox（只读）与 receipts（回写）：
 * - 核心把每条输入写成 inbox/<序号>.json（先写临时文件再改名，原子出现），内容 {seq, line, at, actor?}；
 * - 转发进程按序号写进 CLI 的 stdin，写完把已送达的最大序号写进 receipts/ack.json；
 * - inbox/close 表示送完已有输入后关闭 stdin（CLI 正常结束）；receipts/state.json 记录进程与退出码。
 * - takeover.json（PC-07 第二片）表示有人直接接管：每一轮结束时不关闭输入，等人说话，交还时删掉并关闭输入。
 * - approvals/<请求 id>.json（PC-07 第三片）：CLI 交给核心审批的工具调用，从日志里读出后记下；回答是 inbox 里 kind 为 approval 的输入。
 * 每个目录只有一个写入方。CLI 不挂入审批、接管记录，也不能读取或写入转发通道。
 * 本文件的协议消息是 Claude Code 的 stream-json；Codex 走 app-server 的 JSON-RPC，见 codex-live.ts。
 * 原型与核实见 docs/superpowers/specs/2026-11-11-pc07-cli-takeover-verification.md。
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ClaudePermissionMode } from './permission.js';
import { parseClaudeModelsPayload } from './session-model.js';
import type { AttachmentMeta } from './attachments.js';
import type { SafetyRedlineHit } from './delegation-safety.js';

/** 容器内控制目录的挂载点 */
export const CONTROL_MOUNT = '/agent-os/control';

/**
 * Claude Code 的会话目录在容器里的位置（PC-07 第五片）：Worker 镜像以 node 用户运行、家目录 /home/node，
 * 镜像里原本没有 .claude，挂载不会盖掉任何配置。按工作项挂数据目录 sessions/<工作项>/claude，新容器、新工作目录里也能 --resume。
 */
export const CLAUDE_HOME_MOUNT = '/home/node/.claude';

/** 会话记录是否还在：Claude Code 存在 projects/<工作目录编码>/<会话 id>.jsonl，续接后仍写回原文件 */
export function claudeSessionExists(claudeHome: string, sessionId: string): boolean {
  return Boolean(claudeSessionPath(claudeHome, sessionId));
}

/** Return the persistent JSONL path for a Claude session, if it still exists. */
export function claudeSessionPath(claudeHome: string, sessionId: string): string | undefined {
  const projects = join(claudeHome, 'projects');
  if (!existsSync(projects)) return undefined;
  return readdirSync(projects).map(dir => join(projects, dir, `${sessionId}.jsonl`)).find(existsSync);
}

/** Inspect Claude's per-process registry so a terminal `--resume` cannot race a cockpit resume. */
export function claudeSessionProcesses(claudeHome: string, sessionId: string, worktree: string): Array<{ pid: number; procStart?: string }> {
  const sessions = join(claudeHome, 'sessions');
  if (!existsSync(sessions)) return [];
  let expectedCwd: string;
  try { expectedCwd = realpathSync(worktree); } catch { return []; }
  const matches: Array<{ pid: number; procStart?: string }> = [];
  for (const name of readdirSync(sessions)) {
    if (!name.endsWith('.json')) continue;
    try {
      const entry = JSON.parse(readFileSync(join(sessions, name), 'utf8')) as { pid?: unknown; sessionId?: unknown; cwd?: unknown; procStart?: unknown };
      if (entry.sessionId !== sessionId || typeof entry.pid !== 'number' || entry.pid <= 0 || typeof entry.cwd !== 'string') continue;
      let cwd = entry.cwd;
      try { cwd = realpathSync(cwd); } catch { continue; }
      if (cwd !== expectedCwd) continue;
      matches.push({ pid: entry.pid, ...(typeof entry.procStart === 'string' ? { procStart: entry.procStart } : {}) });
    } catch { /* stale or partially-written registry entries are ignored */ }
  }
  return matches;
}

/** 随消息原生送达的图片：类型 + base64 内容 */
export interface InlineImage { mediaType: string; data: string }

/**
 * Claude Code stream-json 输入的一条用户消息。
 * 文字块必须在第一个：回放按 content[0].text 把日志里的用户消息对回 inbox 条目；图片块跟在后面。
 */
export function claudeUserLine(text: string, images: readonly InlineImage[] = []): string {
  const content = [{ type: 'text', text }, ...images.map(image => ({ type: 'image', source: { type: 'base64', media_type: image.mediaType, data: image.data } }))];
  return JSON.stringify({ type: 'user', message: { role: 'user', content }, parent_tool_use_id: null, session_id: '' });
}

/**
 * 运行中切换 Claude Code 的权限模式（PC-07 第三片）。无人值守用 dontAsk：白名单外的工具直接拒绝、不会来问；
 * 接管期间切到 default：白名单内照常执行，白名单外的交给核心（--permission-prompt-tool stdio），由接管的人决定。
 * 2026-11-14 在 Worker 镜像里用假模型核实（Claude Code 2.1.314）：切换立即生效，切回 dontAsk 后又直接拒绝，不需要先发 initialize。
 */
export function claudeModeLine(seq: number, mode: ClaudePermissionMode | 'dontAsk'): string {
  return JSON.stringify({ type: 'control_request', request_id: `mode-${seq}`, request: { subtype: 'set_permission_mode', mode } });
}

export const CLAUDE_MODEL_ID_PREFIX = 'model-';
export const CLAUDE_EFFORT_ID_PREFIX = 'effort-';
export const CLAUDE_SERVICE_TIER_ID_PREFIX = 'service-tier-';

export function claudeModelLine(seq: number, model: string): string {
  return JSON.stringify({
    type: 'control_request',
    request_id: `${CLAUDE_MODEL_ID_PREFIX}${seq}`,
    request: { subtype: 'set_model', model },
  });
}

export function claudeEffortLine(seq: number, effort: string | null): string {
  return JSON.stringify({
    type: 'control_request',
    request_id: `${CLAUDE_EFFORT_ID_PREFIX}${seq}`,
    request: { subtype: 'apply_flag_settings', settings: { effortLevel: effort } },
  });
}

export function claudeServiceTierLine(seq: number, fastMode: boolean): string {
  return JSON.stringify({
    type: 'control_request',
    request_id: `${CLAUDE_SERVICE_TIER_ID_PREFIX}${seq}`,
    request: { subtype: 'apply_flag_settings', settings: { fastMode } },
  });
}

export function claudeInitModel(line: string): string | undefined {
  if (!line.startsWith('{')) return undefined;
  let event: { type?: unknown; subtype?: unknown; model?: unknown };
  try { event = JSON.parse(line); } catch { return undefined; }
  if (event.type !== 'system' || event.subtype !== 'init') return undefined;
  return typeof event.model === 'string' && event.model.trim() ? event.model.trim() : undefined;
}

export function claudeInitSkillsAndCommands(line: string): { slashCommands: string[]; skills: string[] } | undefined {
  if (!line.startsWith('{')) return undefined;
  let event: { type?: unknown; subtype?: unknown; slash_commands?: unknown; skills?: unknown };
  try { event = JSON.parse(line); } catch { return undefined; }
  if (event.type !== 'system' || event.subtype !== 'init') return undefined;
  const slashCommands = Array.isArray(event.slash_commands)
    ? event.slash_commands.filter((v): v is string => typeof v === 'string' && Boolean(v.trim())).map(v => v.trim().replace(/^\//, ''))
    : [];
  const skills = Array.isArray(event.skills)
    ? event.skills.filter((v): v is string => typeof v === 'string' && Boolean(v.trim())).map(v => v.trim().replace(/^\//, ''))
    : [];
  return slashCommands.length || skills.length ? { slashCommands, skills } : undefined;
}

export function claudeInitializeCommands(line: string): Array<{ name: string; description?: string; argumentHint?: string }> | undefined {
  if (!line.startsWith('{')) return undefined;
  let event: { type?: unknown; response?: { request_id?: unknown; subtype?: unknown; response?: { commands?: unknown } } };
  try { event = JSON.parse(line); } catch { return undefined; }
  if (event.type !== 'control_response' || event.response?.request_id !== 'cockpit-snapshot-initialize' || event.response?.subtype !== 'success') return undefined;
  const raw = event.response.response?.commands;
  if (!Array.isArray(raw)) return undefined;
  const out: Array<{ name: string; description?: string; argumentHint?: string }> = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const obj = item as { name?: unknown; description?: unknown; argumentHint?: unknown };
    if (typeof obj.name !== 'string' || !obj.name.trim()) continue;
    out.push({
      name: obj.name.trim().replace(/^\//, ''),
      ...(typeof obj.description === 'string' && obj.description.trim() ? { description: obj.description.trim() } : {}),
      ...(typeof obj.argumentHint === 'string' && obj.argumentHint.trim() ? { argumentHint: obj.argumentHint.trim() } : {}),
    });
  }
  return out.length ? out : undefined;
}

export function claudeInitializeModels(line: string): ReturnType<typeof parseClaudeModelsPayload> | undefined {
  if (!line.startsWith('{')) return undefined;
  let event: { type?: unknown; response?: { request_id?: unknown; subtype?: unknown; response?: { models?: unknown } } };
  try { event = JSON.parse(line); } catch { return undefined; }
  if (event.type !== 'control_response' || event.response?.request_id !== 'cockpit-snapshot-initialize' || event.response?.subtype !== 'success') return undefined;
  const parsed = parseClaudeModelsPayload(event.response.response?.models);
  return parsed.options.length || parsed.detectedDefault ? parsed : undefined;
}

export function claudeModelResponse(line: string): { requestId: string; ok: boolean; model?: string; error?: string } | undefined {
  if (!line.startsWith('{')) return undefined;
  let event: { type?: unknown; response?: { request_id?: unknown; subtype?: unknown; error?: unknown; response?: { model?: unknown } } };
  try { event = JSON.parse(line); } catch { return undefined; }
  if (event.type !== 'control_response') return undefined;
  const requestId = event.response?.request_id;
  if (typeof requestId !== 'string' || !requestId.startsWith(CLAUDE_MODEL_ID_PREFIX)) return undefined;
  if (event.response?.subtype === 'success') {
    const model = event.response.response?.model;
    return { requestId, ok: true, ...(typeof model === 'string' && model.trim() ? { model: model.trim() } : {}) };
  }
  const error = typeof event.response?.error === 'string' && event.response.error.trim() ? event.response.error.trim() : 'Claude 拒绝切换该模型';
  return { requestId, ok: false, error };
}

export function claudeEffortResponse(line: string): { requestId: string; ok: boolean; error?: string } | undefined {
  if (!line.startsWith('{')) return undefined;
  let event: { type?: unknown; response?: { request_id?: unknown; subtype?: unknown; error?: unknown } };
  try { event = JSON.parse(line); } catch { return undefined; }
  if (event.type !== 'control_response') return undefined;
  const requestId = event.response?.request_id;
  if (typeof requestId !== 'string' || !requestId.startsWith(CLAUDE_EFFORT_ID_PREFIX)) return undefined;
  if (event.response?.subtype === 'success') return { requestId, ok: true };
  const error = typeof event.response?.error === 'string' && event.response.error.trim() ? event.response.error.trim() : 'Claude 拒绝切换思考强度';
  return { requestId, ok: false, error };
}

export function claudeServiceTierResponse(line: string): { requestId: string; ok: boolean; error?: string } | undefined {
  if (!line.startsWith('{')) return undefined;
  let event: { type?: unknown; response?: { request_id?: unknown; subtype?: unknown; error?: unknown } };
  try { event = JSON.parse(line); } catch { return undefined; }
  if (event.type !== 'control_response') return undefined;
  const requestId = event.response?.request_id;
  if (typeof requestId !== 'string' || !requestId.startsWith(CLAUDE_SERVICE_TIER_ID_PREFIX)) return undefined;
  if (event.response?.subtype === 'success') return { requestId, ok: true };
  const error = typeof event.response?.error === 'string' && event.response.error.trim() ? event.response.error.trim() : 'Claude 拒绝切换加速模式';
  return { requestId, ok: false, error };
}

/** 解析 Claude Code system/init 与 result 事件里上报的 fast_mode_state 与 fast_mode_disabled_reason */
export function claudeFastModeStatus(line: string): { state?: 'on' | 'off' | 'cooldown'; disabledReason?: string } | undefined {
  if (!line.startsWith('{') || (!line.includes('fast_mode_state') && !line.includes('fast_mode_disabled_reason'))) return undefined;
  let event: { type?: unknown; subtype?: unknown; fast_mode_state?: unknown; fast_mode_disabled_reason?: unknown };
  try { event = JSON.parse(line); } catch { return undefined; }
  const isInit = event.type === 'system' && event.subtype === 'init';
  const isResult = event.type === 'result';
  if (!isInit && !isResult) return undefined;
  const rawState = typeof event.fast_mode_state === 'string' ? event.fast_mode_state.trim().toLowerCase() : '';
  const state = rawState === 'on' || rawState === 'off' || rawState === 'cooldown' ? rawState : undefined;
  const disabledReason = typeof event.fast_mode_disabled_reason === 'string' && event.fast_mode_disabled_reason.trim()
    ? event.fast_mode_disabled_reason.trim()
    : undefined;
  if (!state && !disabledReason) return undefined;
  return { ...(state ? { state } : {}), ...(disabledReason ? { disabledReason } : {}) };
}

/** CLI 交给核心审批的一次工具调用 */
export interface ApprovalRequest {
  id: string;
  tool: string;
  input: Record<string, unknown>;
  /** 读日志时的时刻（请求本身不带时间） */
  at: string;
  /** Codex（JSON-RPC）：原样的请求 id 与方法，回答时要用；unsupported 的由核心直接拒绝（见 codex-live.ts） */
  rpcId?: string | number;
  method?: string;
  unsupported?: boolean;
  /** 协议提供的工具类型独立于展示标题，供协作红线判断。 */
  toolKind?: string;
  /** ACP permission choices; kept opaque so the adapter can answer with the original option id. */
  options?: unknown;
  /** Codex：请求所属的那一轮；这一轮结束时还没回答的请求随之作废 */
  turnId?: string;
  /** 请求已作废（Codex 发来 serverRequest/resolved，或所属的一轮已结束）的时刻与原因；作废后不能再回答 */
  cancelledAt?: string;
  cancelReason?: string;
  /** CD2-04：命中的协作子任务安全红线（存在时强制禁止自动放行并冒泡高亮） */
  safetyHits?: SafetyRedlineHit[];
}

/** Codex app-server 向人提问的服务端请求（0.172 起 EXPERIMENTAL）；只有这种请求按结构化提问处理 */
export const CODEX_USER_INPUT_METHOD = 'item/tool/requestUserInput';

/** Agent 向人提出的一道结构化问题（Codex `item/tool/requestUserInput`）：有选项时单选，isOther 允许自己填写，isSecret 按密码输入 */
export interface ApprovalQuestion {
  id: string;
  header: string;
  question: string;
  options?: Array<{ label: string; description: string }>;
  isOther?: boolean;
  isSecret?: boolean;
}

/** 问题的回答：按问题 id 给出一个或多个字符串 */
export type ApprovalAnswers = Record<string, string[]>;

/**
 * 按协议回答一次审批：Claude Code 为 claudeApprovalLine，Codex 为 codex-live.ts 的 codexApprovalLine。
 * @param answers 只用于结构化提问：允许即提交这些回答
 */
export type ApprovalResponder = (request: ApprovalRequest, allow: boolean, message: string, answers?: ApprovalAnswers) => string;

/** inbox 里的一条输入（不含协议消息本身） */
export interface InboxEntry {
  seq: number;
  at: string;
  /** Protocol line persisted in the control directory; omitted from the public input view. */
  line?: string;
  actor?: string;
  text?: string;
  /** 没有 kind 的是人补充的消息；prompt 是任务提示词，protocol 是握手，retry 是被拒绝后重发的人补充的消息 */
  kind?: string;
  /** Codex：这条 JSON-RPC 请求的方法，按 id 对回复时用 */
  method?: string;
  /** 没有逐轮模型参数的 CLI：在不可变的输入记录上冻结当时的请求设置，绝不当成模型回执。 */
  requestedModel?: string;
  requestedEffort?: string;
  /** retry：重发的是哪一条 */
  retryOf?: number;
  requestId?: string;
  allow?: boolean;
  /** 这条消息带的附件（只有公开信息，不含路径与内容），供回放显示 */
  attachments?: AttachmentMeta[];
  /** 这条消息显式调用的 Skill（公开摘要，供回放行内徽标显示） */
  skills?: Array<{ name: string; displayName?: string; scope?: string }>;
  /** 客户端生成的幂等消息 ID，用于回包丢失重试去重与 SSE 对账 */
  clientMessageId?: string;
  /** 维护类控制命令名（kind === 'command' 时记录，供系统事件条渲染） */
  commandName?: string;
  /** 结构化提问的回答（公开摘要：isSecret 的问题已打码），供卡片与回放显示 */
  answers?: ApprovalAnswers;
  /** 幂等投递去重键（如协作回传批次键）：同键重复写入时返回既有条目序号，不产生重复消息 */
  deliveryKey?: string;
  /** relay 将该 prompt 写入 CLI stdin 时 stdout 日志已落盘的字节偏移；用于重放时区分更早的后台唤醒输出。agy 的 session/cancel 记的是核心发出时日志的大小 */
  logOffset?: number;
  /** MF-01：是否作为运行中轮内引导（mid-turn steer）直通下发 */
  midTurnSteer?: boolean;
  /** MF-01：该输入的引导插入方式（供回放时间线渲染轻量微标） */
  injectionKind?: 'native-steer' | 'interrupt-redirect';
}

/** 审批请求的状态：等人决定、允许、拒绝、已作废 */
export type ApprovalStatus = 'pending' | 'allowed' | 'denied' | 'cancelled';

/** 给接口与界面看的审批请求：参数只给一行摘要；status 为 pending 时等接管的人决定 */
export interface ApprovalView {
  scope?: 'turn';
  id: string;
  tool: string;
  detail: string;
  at: string;
  /** cancelled：Agent 那边已不再等这个请求（这一轮已结束或请求被撤回），不能再回答 */
  status: ApprovalStatus;
  /** 谁回答的：接管的人，或 core（无人接管、交还时按白名单拒绝） */
  by?: string;
  decidedAt?: string;
  /** 结构化提问（Codex requestUserInput）的问题；有它时卡片按表单作答而不是允许 / 拒绝 */
  questions?: ApprovalQuestion[];
  /** 已提交的回答（isSecret 的问题已打码） */
  answers?: ApprovalAnswers;
  /** CD2-04：命中的协作子任务安全红线列表 */
  safetyHits?: SafetyRedlineHit[];
}

/** 审批请求的 id 会成为文件名：只接受 CLI 实际给出的 UUID 一类字符 */
const REQUEST_ID = /^[A-Za-z0-9-]{1,80}$/;

/** 从一行 Claude Code 输出里读出审批请求（control_request / can_use_tool）；不是时 undefined */
export function claudeApprovalRequest(line: string): Omit<ApprovalRequest, 'at'> | undefined {
  if (!line.startsWith('{')) return undefined;
  let event: { type?: unknown; request_id?: unknown; request?: { subtype?: unknown; tool_name?: unknown; input?: unknown } };
  try { event = JSON.parse(line); } catch { return undefined; }
  if (event.type !== 'control_request' || event.request?.subtype !== 'can_use_tool') return undefined;
  if (typeof event.request_id !== 'string' || !REQUEST_ID.test(event.request_id)) return undefined;
  const input = event.request.input && typeof event.request.input === 'object' ? event.request.input as Record<string, unknown> : {};
  return { id: event.request_id, tool: String(event.request.tool_name ?? '未知工具'), input };
}

/**
 * 回答一次审批。允许只放行这一次（原样交回参数，不带「以后都允许」的规则）；拒绝时说明交给 Agent。
 */
export function claudeApprovalLine(request: Pick<ApprovalRequest, 'id' | 'input'>, allow: boolean, message: string): string {
  return JSON.stringify({ type: 'control_response', response: { subtype: 'success', request_id: request.id,
    response: allow ? { behavior: 'allow', updatedInput: request.input } : { behavior: 'deny', message } } });
}

/** Pi / OMP 扩展向人提问的交互方法集合（不得在 bypassPermissions 下被自动空值/首项作答） */
export const PI_USER_INPUT_METHODS = new Set(['pi:input', 'pi:editor', 'pi:select']);

/**
 * 请求里带的结构化问题；没有时空数组。
 * 识别 Codex 的 requestUserInput 与 Pi / OMP 的 input / editor / select 向人提问：
 * Claude Code 的 AskUserQuestion 权限请求同样带 input.questions，但题目没有 id、回答格式也不同，仍按普通工具审批处理。
 */
export function questionsOf(request: Pick<ApprovalRequest, 'input' | 'method'>): ApprovalQuestion[] {
  const isStructured = request.method === CODEX_USER_INPUT_METHOD
    || (typeof request.method === 'string' && PI_USER_INPUT_METHODS.has(request.method));
  return isStructured && Array.isArray(request.input.questions) ? request.input.questions as ApprovalQuestion[] : [];
}

/**
 * 核对结构化提问的回答：只收问到的题，每题至少要有一个非空回答；
 * 有选项且不允许自己填写（isOther）的题，回答须是其中一项。
 * @returns 去掉首尾空白与空项后的回答；isSecret 的题原样保留（口令首尾的空白也是口令的一部分），只去掉空串
 * @throws 回答与问题对不上时给出可展示的原因
 */
export function checkAnswers(questions: readonly ApprovalQuestion[], answers: ApprovalAnswers): ApprovalAnswers {
  const byId = new Map(questions.map(question => [question.id, question]));
  for (const id of Object.keys(answers)) if (!byId.has(id)) throw new Error(`没有这道题：${id}`);
  const normalized: ApprovalAnswers = {};
  for (const question of questions) {
    const values = (answers[question.id] ?? []).map(value => question.isSecret ? value : value.trim()).filter(Boolean);
    const name = question.header || question.question;
    if (!values.length) throw new Error(`请回答「${name}」`);
    if (question.options?.length && !question.isOther) {
      const labels = new Set(question.options.map(option => option.label));
      if (values.some(value => !labels.has(value))) throw new Error(`「${name}」只能从给出的选项中选择`);
    }
    normalized[question.id] = values;
  }
  return normalized;
}

/** 审批卡片上给人看的一行：命令、地址或文件，其余参数截断展示；结构化提问取各题的标题与问题 */
export function approvalDetail(request: Pick<ApprovalRequest, 'tool' | 'input' | 'method'>): string {
  const { input } = request;
  const questions = questionsOf(request);
  if (questions.length) {
    const text = questions.map(question => question.header ? `${question.header}：${question.question}` : question.question).join('；');
    return text.length > 500 ? `${text.slice(0, 500)}…` : text;
  }
  const pick = ['command', 'url', 'file_path', 'notebook_path', 'path', 'pattern', 'query'].find(key => typeof input[key] === 'string');
  const text = pick ? String(input[pick]) : JSON.stringify(input);
  return text.length > 500 ? `${text.slice(0, 500)}…` : text;
}

/** 打断控制请求的 request_id 前缀：CLI 的回应带着它出现在日志里，据此认出被打断的那一轮 */
const INTERRUPT_ID = 'interrupt-';

/**
 * Claude Code 控制协议的「打断当前一轮」：正在跑的工具被拒绝，这一轮以 error_during_execution 结束，进程不退出。
 * 不需要先发 initialize（2026-11-14 在 Worker 镜像里用假模型核实，Claude Code 2.1.314）。
 * @param seq 这条输入的序号，作为 request_id，重启前后不撞号
 */
export function claudeInterruptLine(seq: number): string {
  return JSON.stringify({ type: 'control_request', request_id: `${INTERRUPT_ID}${seq}`, request: { subtype: 'interrupt' } });
}

/**
 * 一行 Claude Code 输出对「轮」的意义：一轮开始（system/init）、打断请求得到回应、这一轮成功结束、这一轮以错误结束。
 * 只按字段判断，不按文本前缀：字段顺序随 CLI 版本变化（2.1.x 的 result 行以 duration_api_ms 开头）。
 */
export type TurnSignal = 'turn-start' | 'interrupt-ack' | 'turn-ok' | 'turn-error' | 'turn-interrupted';

export function claudeTurnSignal(line: string): TurnSignal | undefined {
  if (!line.startsWith('{')) return undefined;
  let event: { type?: unknown; subtype?: unknown; is_error?: unknown; response?: { request_id?: unknown } };
  try { event = JSON.parse(line); } catch { return undefined; }
  if (event.type === 'system' && event.subtype === 'init') return 'turn-start';
  if (event.type === 'control_response' && String(event.response?.request_id ?? '').startsWith(INTERRUPT_ID)) return 'interrupt-ack';
  if (event.type === 'result') return event.is_error ? 'turn-error' : 'turn-ok';
  return undefined;
}

/**
 * 按日志顺序跟踪多轮会话（运行中输入的 Claude Code）：一轮之中打断请求得到回应后，这一轮以错误结束是被人打断的，
 * 不算执行失败；之后成功的一轮清掉之前的错误。只靠日志就能得出，核心重启后重读日志结论相同。
 * 空闲时（两轮之间）打断，回应出现在下一轮的 system/init 之前，不算数：否则下一轮真的出错会被误认成被打断
 * （2026-11-14 真实验收里出现过空闲时打断）。
 */
export class TurnTracker {
  private pendingInterrupt = false;
  private lastInterrupted = false;

  /** @param signal 按引擎认一行的意义：缺省 Claude Code；Codex 直接给出 turn-interrupted（见 codex-live.ts 的 codexTurnSignal） */
  constructor(private readonly signal: (line: string) => TurnSignal | undefined = claudeTurnSignal) {}

  /**
   * @returns 这一行结束了一轮时，给出这一轮是否成功、是否被打断；否则 undefined
   */
  line(text: string): { ok: boolean; interrupted: boolean } | undefined {
    const signal = this.signal(text);
    if (signal === 'turn-start') { this.pendingInterrupt = false; return undefined; }
    if (signal === 'interrupt-ack') { this.pendingInterrupt = true; return undefined; }
    if (!signal) return undefined;
    const interrupted = signal === 'turn-interrupted' || (signal === 'turn-error' && this.pendingInterrupt);
    this.pendingInterrupt = false;
    this.lastInterrupted = interrupted;
    return { ok: signal === 'turn-ok', interrupted };
  }

  /** 最后一轮是否被打断（之后没有再完成一轮） */
  interrupted(): boolean {
    return this.lastInterrupted;
  }

  clone(): TurnTracker {
    const copy = new TurnTracker(this.signal);
    copy.pendingInterrupt = this.pendingInterrupt;
    copy.lastInterrupted = this.lastInterrupted;
    return copy;
  }
}

const INBOX_ENTRY_CACHE_MAX = 1000;
const INBOX_ENTRY_CACHE_MAX_BYTES = 32 * 1024 * 1024;
const INBOX_ENTRY_CACHE_MAX_SINGLE_BYTES = 8 * 1024 * 1024;
/** 已落盘的 inbox/<seq>.json 不可变；按路径与 (size:mtimeMs:ino) 有界缓存（条数 + 总字节双上限），避免带截图 base64 的条目被高频重读反序列化或撑爆内存 */
const inboxEntryFileCache = new Map<string, { sig: string; bytes: number; entry: InboxEntry }>();
let inboxEntryCacheBytes = 0;

function cloneInboxEntry(entry: InboxEntry): InboxEntry {
  return {
    ...entry,
    ...(entry.attachments ? { attachments: entry.attachments.map(att => ({ ...att })) } : {}),
    ...(entry.skills ? { skills: entry.skills.map(skill => ({ ...skill })) } : {}),
    ...(entry.answers ? { answers: Object.fromEntries(Object.entries(entry.answers).map(([k, v]) => [k, [...v]])) } : {}),
  };
}

function deleteCachedInboxEntry(filePath: string): void {
  const existing = inboxEntryFileCache.get(filePath);
  if (!existing) return;
  inboxEntryCacheBytes = Math.max(0, inboxEntryCacheBytes - existing.bytes);
  inboxEntryFileCache.delete(filePath);
}

function readCachedInboxEntry(filePath: string, seq: number): InboxEntry | undefined {
  try {
    const st = statSync(filePath);
    const sig = `${st.size}:${st.mtimeMs}:${st.ino}`;
    const hit = inboxEntryFileCache.get(filePath);
    if (hit && hit.sig === sig) {
      inboxEntryFileCache.delete(filePath);
      inboxEntryFileCache.set(filePath, hit);
      return cloneInboxEntry(hit.entry);
    }
    const parsed = { ...JSON.parse(readFileSync(filePath, 'utf8')), seq } as InboxEntry;
    deleteCachedInboxEntry(filePath);
    if (st.size <= INBOX_ENTRY_CACHE_MAX_SINGLE_BYTES) {
      inboxEntryFileCache.set(filePath, { sig, bytes: st.size, entry: parsed });
      inboxEntryCacheBytes += st.size;
      while (inboxEntryFileCache.size > INBOX_ENTRY_CACHE_MAX || inboxEntryCacheBytes > INBOX_ENTRY_CACHE_MAX_BYTES) {
        const oldest = inboxEntryFileCache.keys().next().value;
        if (oldest === undefined) break;
        deleteCachedInboxEntry(oldest);
      }
    }
    return cloneInboxEntry(parsed);
  } catch {
    deleteCachedInboxEntry(filePath);
    return undefined;
  }
}

const INBOX_DIR_LIST_CACHE_MAX = 512;
const inboxDirListCache = new Map<string, { dirSig: string; files: Array<{ seq: number; path: string }> }>();
const ackFileCache = new Map<string, { sig: string; seq: number; offsets: Record<number, number> }>();
const approvalsDirCache = new Map<string, { dirSig: string; fileSigs: string; requests: ApprovalRequest[] }>();

function readAckCached(ackPath: string): { seq: number; offsets: Record<number, number> } {
  let sig: string;
  try {
    const st = statSync(ackPath);
    sig = `${st.ino}:${st.size}:${st.mtimeMs}:${st.ctimeMs}`;
  } catch {
    ackFileCache.delete(ackPath);
    return { seq: 0, offsets: {} };
  }
  const hit = ackFileCache.get(ackPath);
  if (hit && hit.sig === sig) {
    return { seq: hit.seq, offsets: { ...hit.offsets } };
  }
  try {
    const parsed = JSON.parse(readFileSync(ackPath, 'utf8')) as { seq?: unknown; offsets?: Record<string, unknown> };
    const seq = typeof parsed.seq === 'number' && Number.isFinite(parsed.seq) ? parsed.seq : 0;
    const offsets: Record<number, number> = {};
    if (parsed.offsets && typeof parsed.offsets === 'object') {
      for (const [key, value] of Object.entries(parsed.offsets)) {
        const numSeq = Number(key);
        if (Number.isSafeInteger(numSeq) && typeof value === 'number' && Number.isFinite(value) && value >= 0) {
          offsets[numSeq] = value;
        }
      }
    }
    if (ackFileCache.size >= INBOX_DIR_LIST_CACHE_MAX) {
      const oldest = ackFileCache.keys().next().value;
      if (oldest !== undefined) ackFileCache.delete(oldest);
    }
    ackFileCache.set(ackPath, { sig, seq, offsets });
    return { seq, offsets: { ...offsets } };
  } catch {
    return { seq: 0, offsets: {} };
  }
}

export class AttemptInbox {
  private readonly inbox: string;
  private readonly receiptsDir: string;
  private dirsEnsured = false;
  /** @param dir 这次尝试的控制目录 */
  constructor(private readonly dir: string, options?: { readOnly?: boolean }) {
    this.inbox = join(dir, 'inbox');
    this.receiptsDir = join(dir, 'receipts');
    if (!options?.readOnly) {
      this.ensureDirs();
    }
  }

  private ensureDirs(): void {
    if (this.dirsEnsured) return;
    mkdirSync(this.receiptsDir, { recursive: true, mode: 0o700 });
    mkdirSync(this.inbox, { recursive: true, mode: 0o700 });
    this.dirsEnsured = true;
  }

  private sortedEntryFiles(): Array<{ seq: number; path: string }> {
    const dirSig = this.inboxDirSig();
    if (dirSig === '-') return [];
    const hit = inboxDirListCache.get(this.inbox);
    if (hit && hit.dirSig === dirSig) return hit.files;
    let names: string[];
    try { names = readdirSync(this.inbox); } catch { return []; }
    const files: Array<{ seq: number; path: string }> = [];
    for (const name of names) {
      const match = /^(\d+)\.json$/.exec(name);
      if (!match) continue;
      const seq = Number(match[1]);
      if (!seq) continue;
      files.push({ seq, path: join(this.inbox, name) });
    }
    files.sort((a, b) => a.seq - b.seq);
    if (inboxDirListCache.size >= INBOX_DIR_LIST_CACHE_MAX) {
      const oldest = inboxDirListCache.keys().next().value;
      if (oldest !== undefined) inboxDirListCache.delete(oldest);
    }
    inboxDirListCache.set(this.inbox, { dirSig, files });
    return files;
  }

  /** inbox 目录轻量元数据签名（单次 stat，不扫描目录项） */
  inboxDirSig(): string {
    try {
      const st = statSync(this.inbox);
      return `${st.mtimeMs}:${st.ctimeMs}`;
    } catch {
      return '-';
    }
  }

  /** receipts/ack.json 轻量元数据签名（单次 stat，不读文件内容） */
  ackFileSig(): string {
    try {
      const st = statSync(join(this.receiptsDir, 'ack.json'));
      return `${st.size}:${st.mtimeMs}`;
    } catch {
      return '-';
    }
  }

  /** 已写入的条目数（命中目录签名缓存时零 readdir） */
  countEntries(): number {
    return this.sortedEntryFiles().length;
  }

  /** 已写入的最大序号（含尚未送达的） */
  lastSeq(): number {
    const files = this.sortedEntryFiles();
    return files.length ? files[files.length - 1].seq : 0;
  }

  /** 单次读取 ack.json 的 seq 与 offsets（带 stat 缓存） */
  ackInfo(): { seq: number; offsets: Record<number, number> } {
    return readAckCached(join(this.receiptsDir, 'ack.json'));
  }

  /** 转发进程已写进 CLI stdin 的最大序号 */
  acked(): number {
    return readAckCached(join(this.receiptsDir, 'ack.json')).seq;
  }

  /** relay 送达每条 prompt 时 stdout 日志所处的字节偏移 */
  promptOffsets(): Record<number, number> {
    return readAckCached(join(this.receiptsDir, 'ack.json')).offsets;
  }

  /** 是否已请求关闭 stdin（之后的输入 CLI 不会再看到） */
  closed(): boolean {
    return existsSync(join(this.inbox, 'close'));
  }

  /** 转发进程记下的 CLI 是否已退出 */
  exited(): boolean {
    try { return Boolean((JSON.parse(readFileSync(join(this.dir, 'receipts', 'state.json'), 'utf8')) as { exitedAt?: string }).exitedAt); } catch { return false; }
  }

  /** 按幂等投递键查找既有条目，用于核心重启后防重复写入同一批回传 */
  findByDeliveryKey(deliveryKey: string): InboxEntry | undefined {
    if (!deliveryKey) return undefined;
    for (const entry of this.entries()) {
      if (entry.deliveryKey === deliveryKey) return entry;
    }
    return undefined;
  }

  /**
   * 追加一条输入（一行协议消息）；已关闭时拒绝。
   * @param line 协议消息，或按序号生成协议消息（打断、切换模式要用序号作 request_id）
   * @param meta.kind 控制请求与审批回答不算人补充的消息，不出现在 inputs() 里；审批回答带上请求 id 与决定
   * @returns 这条输入的序号
   */
  send(line: string | ((seq: number) => string), meta: Omit<InboxEntry, 'seq' | 'at'> = {}): number {
    this.ensureDirs();
    if (meta.deliveryKey) {
      const existing = this.findByDeliveryKey(meta.deliveryKey);
      if (existing) return existing.seq;
    }
    if (this.closed()) throw new Error('这次执行已经结束输入，不能再补充');
    const seq = this.lastSeq() + 1;
    const file = join(this.inbox, `${seq}.json`);
    writeFileSync(`${file}.tmp`, JSON.stringify({ seq, line: typeof line === 'string' ? line : line(seq), at: new Date().toISOString(), ...meta }), { mode: 0o600 });
    renameSync(`${file}.tmp`, file);
    inboxDirListCache.delete(this.inbox);
    return seq;
  }

  /** inbox 里的全部条目（按序号） */
  entries(): InboxEntry[] {
    const out: InboxEntry[] = [];
    for (const file of this.sortedEntryFiles()) {
      const entry = readCachedInboxEntry(file.path, file.seq);
      if (entry) out.push(entry);
    }
    return out;
  }

  /** 人补充过的消息（第 1 条是任务本身的提示词，打断、切换模式、审批回答、握手与重发也不算），带送达状态 */
  inputs(): Array<{ seq: number; text: string; at: string; actor?: string; delivered: boolean; attachments?: AttachmentMeta[] }> {
    const acked = this.acked();
    return this.entries().filter(entry => entry.seq >= 2 && !entry.kind)
      .map(entry => ({ seq: entry.seq, text: entry.text ?? '', at: entry.at, ...(entry.actor ? { actor: entry.actor } : {}), delivered: entry.seq <= acked,
        ...(entry.attachments?.length ? { attachments: entry.attachments } : {}) }));
  }

  /** 记下 CLI 交来的审批请求；同一请求重读日志时不覆盖（保留第一次看到的时刻） */
  recordRequest(request: Omit<ApprovalRequest, 'at'>): void {
    const dir = join(this.dir, 'approvals');
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const file = join(dir, `${request.id}.json`);
    if (existsSync(file)) return;
    writeFileSync(`${file}.tmp`, JSON.stringify({ ...request, at: new Date().toISOString() }), { mode: 0o600 });
    renameSync(`${file}.tmp`, file);
    approvalsDirCache.delete(dir);
  }

  /**
   * 审批请求与回答：还没回答的为 pending；回答记在 inbox 里，谁、何时、允许还是拒绝。
   * 全量放开时核心自动允许的回答（approval_auto）同样算已回答；同一请求有多次回答时以最早送出的为准。
   */
  approvals(preloadedEntries?: readonly InboxEntry[]): Array<ApprovalRequest & { status: ApprovalStatus; by?: string; decidedAt?: string; answers?: ApprovalAnswers }> {
    const dir = join(this.dir, 'approvals');
    let dirSig: string;
    try {
      const st = statSync(dir);
      dirSig = `${st.mtimeMs}:${st.ctimeMs}`;
    } catch {
      approvalsDirCache.delete(dir);
      return [];
    }
    let requests: ApprovalRequest[];
    const cached = approvalsDirCache.get(dir);
    if (cached && cached.dirSig === dirSig) {
      // 校验已有审批文件是否原地更新（例如 cancelledAt 覆盖写）
      let sameFiles = true;
      const sigParts: string[] = [];
      for (const req of cached.requests) {
        try {
          const st = statSync(join(dir, `${req.id}.json`));
          sigParts.push(`${req.id}:${st.size}:${st.mtimeMs}`);
        } catch {
          sameFiles = false;
          break;
        }
      }
      if (sameFiles && sigParts.join('|') === cached.fileSigs) {
        requests = cached.requests;
      } else {
        requests = [];
      }
    } else {
      requests = [];
    }
    if (!cached || requests.length === 0 && (cached.dirSig !== dirSig || cached.requests.length > 0)) {
      let files: string[];
      try { files = readdirSync(dir).filter(name => name.endsWith('.json')); } catch { return []; }
      if (!files.length) {
        approvalsDirCache.set(dir, { dirSig, fileSigs: '', requests: [] });
        return [];
      }
      const loaded: ApprovalRequest[] = [];
      const sigParts: string[] = [];
      for (const name of files) {
        const full = join(dir, name);
        try {
          const st = statSync(full);
          const request = JSON.parse(readFileSync(full, 'utf8')) as ApprovalRequest;
          loaded.push(request);
          sigParts.push(`${request.id}:${st.size}:${st.mtimeMs}`);
        } catch { /* ignore */ }
      }
      loaded.sort((a, b) => a.at.localeCompare(b.at));
      if (approvalsDirCache.size >= INBOX_DIR_LIST_CACHE_MAX) {
        const oldest = approvalsDirCache.keys().next().value;
        if (oldest !== undefined) approvalsDirCache.delete(oldest);
      }
      approvalsDirCache.set(dir, { dirSig, fileSigs: sigParts.join('|'), requests: loaded });
      requests = loaded;
    }
    if (!requests.length) return [];
    const answers = new Map<string, InboxEntry>();
    for (const entry of preloadedEntries ?? this.entries()) {
      if ((entry.kind === 'approval' || entry.kind === 'approval_auto') && entry.requestId && !answers.has(entry.requestId)) answers.set(entry.requestId, entry);
    }
    return requests.map(request => {
      const answer = answers.get(request.id);
      const status: ApprovalStatus = answer ? (answer.allow ? 'allowed' : 'denied') : request.cancelledAt ? 'cancelled' : 'pending';
      return { ...request, status,
        ...(answer?.actor ? { by: answer.actor } : {}), ...(answer ? { decidedAt: answer.at } : {}), ...(answer?.answers ? { answers: answer.answers } : {}) };
    });
  }

  /**
   * 回答一次审批（每个请求只回答一次）。
   * @param respond 按协议生成回答，缺省 Claude Code
   * @param answers 结构化提问的回答：协议行里是原文，inbox 公开摘要里 isSecret 的问题打码
   * @throws 请求不存在或已经回答过
   */
  answer(requestId: string, allow: boolean, actor: string, message: string, respond: ApprovalResponder = claudeApprovalLine, answers?: ApprovalAnswers): number {
    const request = this.approvals().find(candidate => candidate.id === requestId);
    if (!request) throw new Error('没有这个审批请求');
    if (request.status === 'cancelled') throw new Error('这个请求已经作废：Agent 那边已不再等它（这一轮已结束或请求已撤回）');
    if (request.status !== 'pending') throw new Error(`这个请求已经${request.status === 'allowed' ? '允许' : '拒绝'}过了`);
    const secret = new Set(questionsOf(request).filter(question => question.isSecret).map(question => question.id));
    const shown = allow && answers
      ? Object.fromEntries(Object.entries(answers).map(([id, values]) => [id, secret.has(id) ? values.map(() => '••••') : values]))
      : undefined;
    return this.send(respond(request, allow, message, allow ? answers : undefined),
      { actor, kind: 'approval', requestId, allow, ...(!allow ? { text: message } : {}), ...(shown ? { answers: shown } : {}) });
  }

  /**
   * 把还没回答的请求标为作废：Codex 发来 serverRequest/resolved（按请求 id），或请求所属的一轮已结束（按 turnId）。
   * 只改控制目录里的请求记录，不写 inbox（inbox 的每一条都会送进 CLI）；重放日志时重复调用无副作用。
   * @returns 这次新作废的请求数
   */
  cancelRequests(match: { requestId?: string; turnId?: string }, reason: string): number {
    const dir = join(this.dir, 'approvals');
    if (!existsSync(dir) || (!match.requestId && !match.turnId)) return 0;
    // 先只读请求记录按 id / 轮次筛一遍：大多数一轮结束时根本没有请求，不必读 inbox 找回答
    const candidates = readdirSync(dir).filter(name => name.endsWith('.json')).flatMap(name => {
      try {
        const request = JSON.parse(readFileSync(join(dir, name), 'utf8')) as ApprovalRequest;
        const hit = (match.requestId !== undefined && request.id === match.requestId) || (match.turnId !== undefined && request.turnId === match.turnId);
        return hit && !request.cancelledAt ? [{ name, request }] : [];
      } catch { return []; }
    });
    if (!candidates.length) return 0;
    const answered = new Set(this.entries().filter(entry => (entry.kind === 'approval' || entry.kind === 'approval_auto') && entry.requestId).map(entry => entry.requestId!));
    let cancelled = 0;
    for (const { name, request } of candidates) {
      if (answered.has(request.id)) continue;
      const file = join(dir, name);
      writeFileSync(`${file}.tmp`, JSON.stringify({ ...request, cancelledAt: new Date().toISOString(), cancelReason: reason }), { mode: 0o600 });
      renameSync(`${file}.tmp`, file);
      cancelled++;
    }
    if (cancelled > 0) approvalsDirCache.delete(dir);
    return cancelled;
  }

  /** 请求关闭 CLI 的 stdin：转发进程送完已有输入后才关闭；重复调用无副作用 */
  close(): void {
    this.ensureDirs();
    if (!this.closed()) writeFileSync(join(this.inbox, 'close'), '');
  }

  /** 是否有人直接接管（PC-07）：接管期间每一轮结束都不关闭输入 */
  takenOver(): boolean {
    return existsSync(join(this.dir, 'takeover.json'));
  }

  /**
   * 标记有人接管。输入已经关闭（这次执行刚好给出结论）时撤回标记并拒绝：CLI 已在退出，接管没有意义。
   * 先写标记再查是否关闭：与「每一轮结束时没有标记才关闭」配合，两者谁先谁后都不会漏掉。
   */
  markTakenOver(actor: string): void {
    this.ensureDirs();
    writeFileSync(join(this.dir, 'takeover.json'), JSON.stringify({ actor, at: new Date().toISOString() }), { mode: 0o600 });
    if (this.closed() || this.exited()) {
      this.releaseTakeover();
      throw new Error('这次执行刚好给出结论、已经结束输入，接管没有生效');
    }
  }

  /** 撤掉接管标记；之后由调用方决定是否关闭输入 */
  releaseTakeover(): void {
    rmSync(join(this.dir, 'takeover.json'), { force: true });
  }
}
