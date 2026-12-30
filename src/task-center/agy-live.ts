/** agy ACP 的 JSON-RPC 控制与驾驶舱轮次归一化。 */
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setImmediate as nextTurn } from 'node:timers/promises';
import type { ApprovalRequest, AttemptInbox, InboxEntry, InlineImage, TurnSignal } from './live-input.js';
import { inlineImages, publicAttachment, type DeliveredAttachment } from './attachments.js';
import { buildRoundError, classifySessionFault, cloneSessionGoalState, cloneSessionRound, entryDelivered, goalCapabilitiesForEngine, inputActor, inputAttachments, inputClientId, inputSkills, mergeSessionContextUsage, nonNegativeInt, positiveInt, promptCacheFields, publicSessionError, recordModelReport, redactSessionSecrets, rpcErrorText, selectSingleRequestMetric, sessionConclusion, syncRoundInputDelivery, type IncrementalReplayParser, type SessionContextUsage, type SessionGoalState, type SessionRound, type SessionState, type SessionStep, type SessionStepKind, type SingleRequestMetric } from './session.js';
import type { AgyPermissionMode, CockpitPermissionMode } from './permission.js';
import { coerceStoredPermissionMode, type UnifiedCockpitPermissionMode } from './permission.js';
import { parseAgyConfigOptions, parseAgyThoughtOptions } from './session-model.js';
import { setStepOutput } from './session-replay-cache.js';
import { acpSetModelLine, mapPermissionToAcpMode, type AcpMcpStdioServerSpec } from './engines/drivers/acp-driver.js';
import type { AgentLaunchQuirks } from './engines/types.js';

interface RpcMessage {
  id?: string | number;
  method?: string;
  params?: Record<string, unknown>;
  result?: Record<string, unknown>;
  error?: { code?: number; message?: unknown };
}

export interface AgyState {
  /** 引擎 ID（缺省视为 'agy' 以兼容历史 agy.json） */
  engine?: string;
  /** ACP 协议版本协商策略（agy 默认 v1；通用 ACP 默认 auto，即 v2→v1 自动回退） */
  protocolVersion?: 'auto' | 'v1' | 'v2';
  negotiatedProtocolVersion?: number;
  v1FallbackSent?: boolean;
  /** 模型切换方式：优先 configOptions（set_config_option），兼容 ACP models（session/set_model） */
  modelSwitchMethod?: 'config_option' | 'set_model';
  permissionModeMap?: AgentLaunchQuirks['permissionModeMap'];
  mcpServers?: AcpMcpStdioServerSpec[];
  /** 是否为协作子会话（非 agy 通用 ACP 子会话在 bypassPermissions 下不向子进程下发原生 bypass，保留宿主 L2 红线门禁） */
  isDelegationChild?: boolean;
  cwd: string;
  permissionMode: AgyPermissionMode;
  requestedModel?: string;
  initialModel?: string;
  resetModelToDefault?: boolean;
  defaultModelHint?: string;
  model?: string;
  modelConfigId?: string;
  modelOptions?: Array<{ value: string; name?: string }>;
  modelError?: string;
  modelErrorSeq?: number;
  modelSettledSeq?: number;
  requestedEffort?: string;
  initialEffort?: string;
  resetEffortToDefault?: boolean;
  defaultEffortHint?: string;
  defaultEffortModel?: string;
  effort?: string;
  effortConfigId?: string;
  effortOptions?: string[];
  /** 最近一次 ACP configOptions 报告 effortOptions 时对应的模型 ID（切模型在途时不拿旧模型档位串台） */
  effortOptionsModel?: string;
  effortError?: string;
  effortErrorSeq?: number;
  effortSettledSeq?: number;
  authMethod?: string;
  resumeSessionId?: string;
  sessionId?: string;
  promptText?: string;
  promptLabel?: string;
  /** 开会话/透明重启时携带的不可变输入 ID 与客户端幂等 ID */
  promptInputId?: string;
  promptClientMessageId?: string;
  /** 开会话时带的附件（工作项目录里的路径）；图片在发首条提示词时才读成 base64，不存进状态文件 */
  promptAttachments?: DeliveredAttachment[];
  /** 开会话时显式引用的 Skill（用于回放行内徽标） */
  promptSkills?: Array<{ name: string; displayName?: string; scope?: string }>;
  /** 休眠唤醒后待自动补发的用户消息或原生命令（session/load 握手完成后自动写入 inbox） */
  wakeupPromptText?: string;
  wakeupPromptLabel?: string;
  wakeupPromptInputId?: string;
  wakeupPromptClientMessageId?: string;
  wakeupPromptAttachments?: DeliveredAttachment[];
  wakeupPromptSkills?: Array<{ name: string; displayName?: string; scope?: string }>;
  wakeupPromptActor?: string;
  wakeupPromptKind?: 'prompt' | 'command';
  wakeupPromptCommandName?: string;
  /** ACP available_commands_update 上报的可用斜杠命令列表 */
  availableCommands?: Array<{ name: string; description?: string; argumentHint?: string }>;
  /** ACP usage_update 上报的最近一次上下文窗口占用 */
  contextUsage?: SessionContextUsage;
  /** 最近一次已知的目标模式状态（供休眠恢复后延续展示与解除判定） */
  goal?: SessionGoalState;
  ready?: boolean;
  failure?: string;
}

export const AGY_GOAL_COMPLETE_MARKER = '<!-- GOAL_COMPLETE -->';
export const AGY_GOAL_CANCELLED_MARKER = '<!-- GOAL_CANCELLED -->';
export const AGY_GOAL_CANCEL_PROMPT = '用户已取消当前目标，请不要再继续执行任何工具或任务，请立即只输出 <!-- GOAL_CANCELLED --> 来解除目标模式。';

const AGY_GOAL_MARKER_TOKEN_RE = /<!--\s*GOAL_(COMPLETE|CANCELLED)\s*-->/g;
const AGY_GOAL_MARKER_TEST = /<!--\s*GOAL_(?:COMPLETE|CANCELLED)\s*-->/;
const AGY_GOAL_SUBCOMMANDS = new Set(['clear', 'stop', 'cancel', 'off', 'pause', 'resume']);

/** follow 只保留跨文本块的短尾以调度刷新；标记是否有效仍由回放器结合 Markdown 围栏判定。 */
export function createAgyGoalBoundaryDetector() {
  let tail = '';
  return (event: { method?: string; params?: { update?: { sessionUpdate?: string; content?: { text?: string } } } }) => {
    const update = event?.params?.update;
    if (event?.method !== 'session/update' || update?.sessionUpdate !== 'agent_message_chunk' || typeof update.content?.text !== 'string') return false;
    const window = tail + update.content.text;
    const matched = AGY_GOAL_MARKER_TEST.test(window);
    tail = matched ? '' : Buffer.from(window.slice(-48)).toString();
    return matched;
  };
}

/** 返回不在 Markdown 围栏代码块或行内反引号中的目标控制标记区间。 */
function findAgyGoalMarkerSpans(text: string): Array<{ start: number; end: number; kind: 'complete' | 'cancelled' }> {
  if (!text || !AGY_GOAL_MARKER_TEST.test(text)) return [];
  const masked = text.split('');
  let i = 0;
  let inFence = false;
  let fenceLen = 0;
  let lineStart = true;
  while (i < text.length) {
    const ch = text[i];
    if (lineStart) {
      let j = i;
      while (j < text.length && (text[j] === ' ' || text[j] === '\t')) j++;
      if (j - i <= 3 && text[j] === '`') {
        let k = j;
        while (k < text.length && text[k] === '`') k++;
        const ticks = k - j;
        if (ticks >= 3) {
          let lineEnd = text.indexOf('\n', k);
          if (lineEnd < 0) lineEnd = text.length;
          if (!inFence) {
            inFence = true;
            fenceLen = ticks;
            for (let p = i; p < lineEnd; p++) masked[p] = ' ';
          } else if (ticks >= fenceLen && text.slice(k, lineEnd).trim() === '') {
            inFence = false;
            fenceLen = 0;
            for (let p = i; p < lineEnd; p++) masked[p] = ' ';
          } else {
            for (let p = i; p < lineEnd; p++) masked[p] = ' ';
          }
          i = lineEnd < text.length ? lineEnd + 1 : text.length;
          lineStart = true;
          continue;
        }
      }
    }
    if (inFence) {
      if (ch !== '\n') masked[i] = ' ';
      lineStart = ch === '\n';
      i++;
      continue;
    }
    if (ch === '`') {
      let k = i;
      while (k < text.length && text[k] === '`') k++;
      const ticks = k - i;
      const delim = '`'.repeat(ticks);
      const close = text.indexOf(delim, k);
      if (close >= 0) {
        const end = close + ticks;
        for (let p = i; p < end; p++) if (masked[p] !== '\n') masked[p] = ' ';
        i = end;
        lineStart = false;
        continue;
      }
      i = k;
      lineStart = false;
      continue;
    }
    lineStart = ch === '\n';
    i++;
  }
  const cleanText = masked.join('');
  const spans: Array<{ start: number; end: number; kind: 'complete' | 'cancelled' }> = [];
  for (const m of cleanText.matchAll(AGY_GOAL_MARKER_TOKEN_RE)) {
    if (typeof m.index !== 'number') continue;
    spans.push({
      start: m.index,
      end: m.index + m[0].length,
      kind: m[1] === 'CANCELLED' ? 'cancelled' : 'complete',
    });
  }
  return spans;
}

/** 剥离 agy 目标模式控制注释标记（跳过 Markdown 代码块与行内反引号），避免直接暴露给用户或干扰状态行解析。 */
export function stripAgyGoalMarkers(text: string): string {
  const spans = findAgyGoalMarkerSpans(text);
  if (!spans.length) return text;
  let out = '';
  let cursor = 0;
  for (const span of spans) {
    out += text.slice(cursor, span.start);
    cursor = span.end;
  }
  out += text.slice(cursor);
  return out
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/** 检测文本中最后出现的非代码包裹 agy 目标结束/取消标记。 */
export function detectAgyGoalMarker(text: string): 'complete' | 'cancelled' | undefined {
  return findAgyGoalMarkerSpans(text).at(-1)?.kind;
}

/** 解析发送给 agy 的行首 `/goal <描述>` 提示词，提取目标正文。 */
export function parseAgyGoalPrompt(text: string): string | undefined {
  const match = /^\s*\/goal[ \t]+([\s\S]+)$/i.exec(text);
  if (!match) return undefined;
  const description = match[1].trim();
  if (!description || AGY_GOAL_SUBCOMMANDS.has(description.toLowerCase())) return undefined;
  return description;
}

function parseAgyUsagePayload(raw: unknown): SessionContextUsage | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const obj = raw as Record<string, unknown>;
  const size = positiveInt(obj.size ?? obj.contextWindow ?? obj.contextWindowTokens);
  const input = nonNegativeInt(obj.inputTokens ?? obj.input_tokens);
  const cacheRead = nonNegativeInt(obj.cachedReadTokens ?? obj.cached_read_tokens ?? obj.cacheReadTokens ?? obj.cache_read_tokens);
  const cacheWrite = nonNegativeInt(obj.cachedWriteTokens ?? obj.cached_write_tokens ?? obj.cacheWriteTokens ?? obj.cache_write_tokens);
  const output = nonNegativeInt(obj.outputTokens ?? obj.output_tokens);
  // agy 与用量合计同口径：输入不含缓存
  const cache = promptCacheFields('exclusive', { input, cacheRead, cacheWrite, output });
  const directUsed = nonNegativeInt(obj.used ?? obj.usedTokens);
  if (directUsed !== undefined) {
    return { usedTokens: directUsed, ...(size ? { contextWindowTokens: size } : {}), source: 'acp', ...cache };
  }
  const total = nonNegativeInt(obj.totalTokens ?? obj.total_tokens);
  if (total !== undefined && total > 0) {
    return { usedTokens: total, ...(size ? { contextWindowTokens: size } : {}), source: 'acp', ...cache };
  }
  const parts = [input, cacheRead, cacheWrite, output].filter((v): v is number => v !== undefined);
  if (parts.length) {
    const sum = parts.reduce((acc, v) => acc + v, 0);
    if (sum > 0) return { usedTokens: sum, ...(size ? { contextWindowTokens: size } : {}), source: 'acp', ...cache };
  }
  return undefined;
}

function extractAgyInputTokens(raw: unknown): number | undefined {
  return positiveInt(parseAgyUsagePayload(raw)?.inputTokens);
}

function extractAgyOutputTokens(raw: unknown): number | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const obj = raw as Record<string, unknown>;
  return positiveInt(obj.outputTokens ?? obj.output_tokens);
}

function parseRpc(line: string): RpcMessage | undefined {
  if (!line.startsWith('{')) return undefined;
  try { return JSON.parse(line) as RpcMessage; } catch { return undefined; }
}

export function agyRequestLine(seq: number, method: string, params: Record<string, unknown>): string {
  return JSON.stringify({ jsonrpc: '2.0', id: seq, method, params });
}

export function agyNotificationLine(method: string, params: Record<string, unknown>): string {
  return JSON.stringify({ jsonrpc: '2.0', method, params });
}

/**
 * session/prompt：文字在前，图片按 ACP 的 image 内容块（base64）跟在后面。
 * agy 1.5.12 的 initialize 报告 promptCapabilities.image = true（2026-11-23 核实）。
 */
export function agyPromptLine(seq: number, sessionId: string, text: string, images: readonly InlineImage[] = []): string {
  return agyRequestLine(seq, 'session/prompt', { sessionId, prompt: [{ type: 'text', text }, ...images.map(image => ({ type: 'image', mimeType: image.mediaType, data: image.data }))] });
}

export function agyCancelLine(sessionId: string): string {
  return agyNotificationLine('session/cancel', { sessionId });
}

export type AgyAcpMode = 'default' | 'auto' | 'accept-edits' | 'plan';

/** 将驾驶舱三档统一权限映射到 agy ACP 原生模式 ID。 */
export function agyAcpModeForPermission(mode: CockpitPermissionMode): AgyAcpMode {
  if (mode === 'default' || mode === 'untrusted') return 'default';
  if (mode === 'accept-edits') return 'accept-edits';
  if (mode === 'plan') return 'plan';
  return 'auto';
}

export function agyModeLine(seq: number, sessionId: string, mode: CockpitPermissionMode): string {
  return agyRequestLine(seq, 'session/set_mode', { sessionId, modeId: agyAcpModeForPermission(mode) });
}

export function agyConfigOptionLine(seq: number, sessionId: string, configId: string, value: string): string {
  return agyRequestLine(seq, 'session/set_config_option', { sessionId, configId, value });
}

const CONTROL_DIR_STATE = 'agy.json';
export const GENERIC_ACP_STATE_FILE = 'acp.json';

export function acpStateFileForEngine(engine?: string): string {
  return !engine || engine === 'agy' ? CONTROL_DIR_STATE : GENERIC_ACP_STATE_FILE;
}

export function readAcpState(controlDir: string, engine?: string): AgyState | undefined {
  const primary = readState(join(controlDir, acpStateFileForEngine(engine)));
  if (primary) return primary;
  if (engine && engine !== 'agy') return readState(join(controlDir, CONTROL_DIR_STATE));
  return undefined;
}

/**
 * Drives the ACP startup handshake from responses already persisted in the inbox/log.
 * Replaying the log after a core restart only queues protocol requests that are still missing.
 */
export class AgyDriver {
  private state: AgyState;
  private readonly file: string;
  private modelChangedDuringInit = false;

  constructor(private readonly inbox: AttemptInbox, controlDir: string, initial: AgyState) {
    this.file = join(controlDir, acpStateFileForEngine(initial.engine));
    const stored = readState(this.file);
    this.state = stored
      ? {
          ...stored,
          ...(initial.isDelegationChild ? { isDelegationChild: true } : {}),
          permissionMode: coerceStoredPermissionMode(stored.permissionMode as CockpitPermissionMode),
        }
      : initial;
    if (this.state.defaultModelHint && !this.state.initialModel) this.state.initialModel = this.state.defaultModelHint;
    if (
      this.state.defaultEffortHint
      && !this.state.initialEffort
      && (!this.state.defaultEffortModel || this.state.defaultEffortModel === this.state.initialModel)
    ) {
      this.state.initialEffort = this.state.defaultEffortHint;
    }
    if (!existsSync(this.file)) this.save(this.state);
  }

  private isAgy(): boolean {
    return !this.state.engine || this.state.engine === 'agy';
  }

  private engineLabel(): string {
    return this.isAgy() ? 'agy ACP' : `${this.state.engine} ACP`;
  }

  snapshot(): AgyState { return { ...this.state }; }

  start(): void {
    if (this.isAgy()) {
      this.queueOnce('initialize', { protocolVersion: 1, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: true } });
      return;
    }
    const preferred = this.state.protocolVersion ?? 'auto';
    const version = preferred === 'v1' ? 1 : 2;
    this.queueOnce('initialize', {
      protocolVersion: version,
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
      clientInfo: { name: 'armil', version: '1.0.0' },
    });
  }

  line(text: string): void {
    const message = parseRpc(text);
    if (!message) return;
    if (message.method === 'session/update') {
      this.onUpdate(message.params?.update as Record<string, unknown> | undefined);
      return;
    }
    if (message.id === undefined || message.method) return;
    const seq = Number(message.id);
    if (!Number.isSafeInteger(seq)) return;
    const entry = this.inbox.entries().find(candidate => candidate.seq === seq);
    if (!entry?.method) return;
    if (entry.method === 'session/set_model') {
      if (message.error) {
        this.state.modelError = redactSessionSecrets(String(message.error.message ?? `${this.engineLabel()} 拒绝切换该模型`));
        this.state.modelErrorSeq = entry.seq;
        this.state.modelSettledSeq = entry.seq;
        this.state.requestedModel = this.state.model ?? this.state.initialModel ?? 'default';
      } else {
        if (typeof entry.text === 'string' && entry.text.trim()) {
          this.state.model = entry.text.trim();
        }
        delete this.state.modelError;
        delete this.state.modelErrorSeq;
        this.state.modelSettledSeq = entry.seq;
        if (!this.state.ready) this.modelChangedDuringInit = true;
      }
      if (!this.state.ready) this.setConfigEffortOrReady();
      this.save(this.state);
      return;
    }
    if (entry.method === 'session/set_config_option') {
      const sentConfigId = parseRpc(entry.line ?? '{}')?.params?.configId;
      const isEffort = entry.kind === 'effort'
        || (typeof sentConfigId === 'string' && (sentConfigId === this.state.effortConfigId || sentConfigId.toLowerCase() === 'thought_level'));
      if (isEffort) {
        if (message.error) {
          this.state.effortError = redactSessionSecrets(String(message.error.message ?? `${this.engineLabel()} 拒绝切换思考强度`));
          this.state.effortErrorSeq = entry.seq;
          this.state.effortSettledSeq = entry.seq;
          this.state.requestedEffort = this.state.effort ?? this.state.initialEffort ?? 'default';
        } else {
          if (Array.isArray(message.result?.configOptions)) {
            this.applyConfigOptions(message.result.configOptions);
          } else if (typeof entry.text === 'string' && entry.text.trim()) {
            this.state.effort = entry.text.trim().toLowerCase();
          }
          delete this.state.effortError;
          delete this.state.effortErrorSeq;
          this.state.effortSettledSeq = entry.seq;
        }
        if (!this.state.ready) this.setModeOrReady();
        this.save(this.state);
        return;
      }
      if (message.error) {
        this.state.modelError = redactSessionSecrets(String(message.error.message ?? `${this.engineLabel()} 拒绝切换该模型`));
        this.state.modelErrorSeq = entry.seq;
        this.state.modelSettledSeq = entry.seq;
        this.state.requestedModel = this.state.model ?? this.state.initialModel ?? 'default';
      } else {
        if (Array.isArray(message.result?.configOptions)) {
          this.applyConfigOptions(message.result.configOptions);
        } else if (typeof entry.text === 'string' && entry.text.trim()) {
          this.state.model = entry.text.trim();
        }
        delete this.state.modelError;
        delete this.state.modelErrorSeq;
        this.state.modelSettledSeq = entry.seq;
        if (!this.state.ready) this.modelChangedDuringInit = true;
      }
      if (!this.state.ready) this.setConfigEffortOrReady();
      this.save(this.state);
      return;
    }
    if (message.error) {
      // 单轮 session/prompt 出错（断网、401/403、429 等）只收尾该轮，不关停存活的 ACP 进程，
      // 保留 sessionId 与会话上下文，允许用户在会话内直接重试或继续发消息。
      if (entry.method === 'session/prompt') {
        return;
      }
      // 通用 ACP v2→v1 自动回退：若 v2 initialize 被拒且尚未回退过，自动改用 v1 重试一次
      if (entry.method === 'initialize' && !this.isAgy() && (this.state.protocolVersion ?? 'auto') === 'auto' && !this.state.v1FallbackSent) {
        this.state.v1FallbackSent = true;
        this.inbox.send(
          nextSeq => agyRequestLine(nextSeq, 'initialize', {
            protocolVersion: 1,
            clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
            clientInfo: { name: 'armil', version: '1.0.0' },
          }),
          { actor: 'core', kind: 'protocol', method: 'initialize', text: 'v1-fallback' },
        );
        this.save(this.state);
        return;
      }
      // 通用 ACP 服务端可能未实现 session/set_mode 或不识别某模式名：温和降级不终止会话
      if (entry.method === 'session/set_mode' && !this.isAgy()) {
        if (!this.state.ready) this.setConfigModelOrReady();
        this.save(this.state);
        return;
      }
      const rawMsg = rpcErrorText(message.error, 'ACP 请求失败');
      const crossAccountHint = this.isAgy()
        && entry.method === 'session/load'
        && /not found|permission|unauthorized|forbidden|unauthenticated|invalid|access/i.test(rawMsg)
        ? '（若刚切换过 agy 账号，原会话可能无法跨账号直接续接，可用「交给…」携带对话与代码快照开启新会话）'
        : '';
      this.fail(`${entry.method} 失败：${rawMsg}${crossAccountHint}`);
      return;
    }
    switch (entry.method) {
      case 'initialize': this.onInitialized(message.result ?? {}); break;
      case 'authenticate': this.openSession(); break;
      case 'session/new': {
        const sessionId = message.result?.sessionId;
        if (typeof sessionId !== 'string' || !sessionId) { this.fail(`${this.engineLabel()} 新建会话没有返回 sessionId`); break; }
        this.state.sessionId = sessionId;
        this.readModelOption(message.result ?? {});
        this.setModeOrPrompt();
        break;
      }
      case 'session/load':
        this.state.sessionId = typeof message.result?.sessionId === 'string' ? message.result.sessionId : this.state.resumeSessionId;
        this.readModelOption(message.result ?? {});
        this.setModeOrPrompt();
        break;
      case 'session/set_mode':
        this.state.permissionMode = (entry.text as AgyPermissionMode | undefined) ?? this.state.permissionMode;
        this.setConfigModelOrReady();
        break;
    }
    this.save(this.state);
  }

  fatal(): string | undefined { return this.state.failure; }

  private onInitialized(result: Record<string, unknown>): void {
    if (typeof result.protocolVersion === 'number' && Number.isFinite(result.protocolVersion)) {
      this.state.negotiatedProtocolVersion = result.protocolVersion;
    }
    const methods = Array.isArray(result.authMethods) ? result.authMethods as Array<Record<string, unknown>> : [];
    const preferred = methods.find(method => method.id === this.state.authMethod);
    const selected = preferred ?? methods.find(method => typeof method.id === 'string');
    if (selected && typeof selected.id === 'string') {
      this.queueOnce('authenticate', { methodId: selected.id });
      return;
    }
    this.openSession();
  }

  private openSession(): void {
    const mcpServers = this.state.mcpServers?.length ? [...this.state.mcpServers] : [];
    if (this.state.resumeSessionId) {
      this.queueOnce('session/load', { sessionId: this.state.resumeSessionId, cwd: this.state.cwd, mcpServers });
      return;
    }
    this.queueOnce('session/new', { cwd: this.state.cwd, mcpServers });
  }

  private setModeOrPrompt(): void {
    // 协作子会话不得向非 agy 通用 ACP 适配器下发原生 bypassPermissions，否则适配器可能跳过 session/request_permission 令宿主 L2 红线失效；
    // 统一降为 default，由宿主门禁检查 evaluateChildSafetyRedlines() 后自动放行安全调用。
    const effectiveWirePermission = !this.isAgy() && this.state.isDelegationChild && this.state.permissionMode === 'bypassPermissions'
      ? 'default'
      : this.state.permissionMode;
    const modeId = this.isAgy()
      ? agyAcpModeForPermission(effectiveWirePermission)
      : mapPermissionToAcpMode(
        effectiveWirePermission as UnifiedCockpitPermissionMode,
        this.state.permissionModeMap ? { permissionModeMap: this.state.permissionModeMap } : undefined,
      );
    if (modeId !== 'default') {
      this.queueOnce('session/set_mode', { sessionId: this.state.sessionId, modeId }, this.state.permissionMode);
      return;
    }
    this.setConfigModelOrReady();
  }

  private setConfigModelOrReady(): void {
    const known = this.state.modelOptions ?? [];
    const requested = this.state.requestedModel?.trim();
    const isExplicit = Boolean(requested && requested !== 'default');
    let target: string | undefined;
    if (isExplicit) {
      target = requested;
    } else if (this.state.resetModelToDefault) {
      const hint = this.state.defaultModelHint?.trim();
      target = hint && (!known.length || known.some(option => option.value === hint))
        ? hint
        : known[0]?.value;
    }
    if (!target || target === this.state.model) {
      this.setConfigEffortOrReady();
      return;
    }
    if (this.state.modelConfigId && (!known.length || known.some(option => option.value === target))) {
      this.queueOnce('session/set_config_option', { sessionId: this.state.sessionId, configId: this.state.modelConfigId, value: target }, target);
      return;
    }
    if (this.state.modelSwitchMethod === 'set_model' && (!known.length || known.some(option => option.value === target))) {
      this.queueOnce('session/set_model', { sessionId: this.state.sessionId, modelId: target }, target);
      return;
    }
    if (isExplicit) {
      this.state.modelError = `${this.engineLabel()} 当前不支持模型 ${target}，已使用默认模型${this.state.model ? ` ${this.state.model}` : ''}`;
      this.state.modelErrorSeq = 0;
      this.state.requestedModel = this.state.model ?? this.state.initialModel ?? 'default';
    }
    this.setConfigEffortOrReady();
  }

  private setConfigEffortOrReady(): void {
    const known = this.state.effortOptions ?? [];
    const requested = this.state.requestedEffort?.trim().toLowerCase();
    const isExplicit = Boolean(requested && requested !== 'default');
    let target: string | undefined;
    if (isExplicit) {
      target = requested;
    } else if (this.state.resetEffortToDefault) {
      const hint = this.state.defaultEffortHint?.trim().toLowerCase();
      if (hint && (!known.length || known.includes(hint))) {
        target = hint;
      } else if (!this.modelChangedDuringInit) {
        target = known.includes('high')
          ? 'high'
          : known.includes('medium')
            ? 'medium'
            : known[0];
      }
    }
    if (!target || target === this.state.effort) {
      this.setModeOrReady();
      return;
    }
    if (this.state.effortConfigId && (!known.length || known.includes(target))) {
      this.queueOnce('session/set_config_option', { sessionId: this.state.sessionId, configId: this.state.effortConfigId, value: target }, target);
      return;
    }
    if (isExplicit) {
      this.state.effortError = `${this.engineLabel()} 当前不支持思考强度 ${target}，已使用默认档${this.state.effort ? ` ${this.state.effort}` : ''}`;
      this.state.effortErrorSeq = 0;
      this.state.requestedEffort = this.state.effort ?? this.state.initialEffort ?? 'default';
    }
    this.setModeOrReady();
  }

  private setModeOrReady(): void {
    this.state.ready = true;
    this.queueInitialPrompt();
  }

  private queueInitialPrompt(): void {
    if (!this.state.sessionId) return;
    const request = this.state.isDelegationChild ? {
      requestedModel: this.state.requestedModel ?? 'default', requestedEffort: this.state.requestedEffort,
    } : {};
    if (this.state.resumeSessionId) {
      if (!this.state.wakeupPromptText) return;
      if (this.inbox.entries().some(entry => entry.method === 'session/prompt')) return;
      const actor = this.state.wakeupPromptActor ?? 'admin';
      if (this.state.wakeupPromptKind === 'command') {
        this.inbox.send(seq => agyPromptLine(seq, this.state.sessionId!, this.state.wakeupPromptText!), {
          actor,
          kind: 'command',
          ...(this.state.wakeupPromptCommandName ? { commandName: this.state.wakeupPromptCommandName } : {}),
          method: 'session/prompt',
          text: this.state.wakeupPromptLabel ?? this.state.wakeupPromptText,
        });
        return;
      }
      const attachments = this.state.wakeupPromptAttachments ?? [];
      const skills = this.state.wakeupPromptSkills ?? [];
      this.inbox.send(seq => agyPromptLine(seq, this.state.sessionId!, this.state.wakeupPromptText!, inlineImages(attachments)), {
        actor,
        kind: 'prompt',
        method: 'session/prompt',
        ...request,
        text: this.state.wakeupPromptLabel ?? this.state.wakeupPromptText,
        ...(attachments.length ? { attachments: attachments.map(publicAttachment) } : {}),
        ...(skills.length ? { skills } : {}),
        ...(this.state.wakeupPromptClientMessageId ? { clientMessageId: this.state.wakeupPromptClientMessageId } : {}),
      });
      return;
    }
    if (!this.state.promptText) return;
    if (this.inbox.entries().some(entry => entry.kind === 'prompt' && entry.method === 'session/prompt')) return;
    const attachments = this.state.promptAttachments ?? [];
    const skills = this.state.promptSkills ?? [];
    this.inbox.send(seq => agyPromptLine(seq, this.state.sessionId!, this.state.promptText!, inlineImages(attachments)), {
      actor: 'admin', kind: 'prompt', method: 'session/prompt', text: this.state.promptLabel ?? this.state.promptText,
      ...request,
      ...(attachments.length ? { attachments: attachments.map(publicAttachment) } : {}),
      ...(skills.length ? { skills } : {}),
      ...(this.state.promptClientMessageId ? { clientMessageId: this.state.promptClientMessageId } : {}),
    });
  }

  private onUpdate(update?: Record<string, unknown>): void {
    if (update?.sessionUpdate === 'usage_update') {
      const parsed = parseAgyUsagePayload(update);
      if (parsed) {
        this.state.contextUsage = mergeSessionContextUsage(this.state.contextUsage, { ...parsed, updatedAt: new Date().toISOString() });
        this.save(this.state);
      }
      return;
    }
    if (update?.sessionUpdate === 'available_commands_update') {
      const raw = update.availableCommands;
      if (Array.isArray(raw)) {
        const commands: Array<{ name: string; description?: string; argumentHint?: string }> = [];
        for (const item of raw) {
          if (!item || typeof item !== 'object') continue;
          const obj = item as { name?: unknown; description?: unknown; input?: { hint?: unknown } };
          if (typeof obj.name !== 'string' || !obj.name.trim()) continue;
          const hint = typeof obj.input?.hint === 'string' && obj.input.hint.trim() ? obj.input.hint.trim() : undefined;
          commands.push({
            name: obj.name.trim().replace(/^\//, ''),
            ...(typeof obj.description === 'string' && obj.description.trim() ? { description: obj.description.trim() } : {}),
            ...(hint ? { argumentHint: hint } : {}),
          });
        }
        this.state.availableCommands = commands;
        this.save(this.state);
      }
      return;
    }
    if (update?.sessionUpdate === 'current_mode_update') {
      const modeId = update.currentModeId;
      if (modeId === 'default') {
        this.state.permissionMode = 'default';
        this.save(this.state);
      } else if (modeId === 'auto' && this.state.permissionMode !== 'bypassPermissions') {
        this.state.permissionMode = 'auto';
        this.save(this.state);
      }
      return;
    }
    if (update?.sessionUpdate === 'config_option_update') {
      if (Array.isArray(update.configOptions)) {
        this.applyConfigOptions(update.configOptions);
        this.save(this.state);
        return;
      }
      const configId = typeof update.configId === 'string' ? update.configId : undefined;
      const isThought = configId === this.state.effortConfigId || configId?.toLowerCase() === 'thought_level' || update.category === 'thought_level';
      if (isThought) {
        const value = update.value ?? update.currentValue;
        if (typeof value === 'string' && value.trim()) {
          const clean = value.trim().toLowerCase();
          this.state.effort = clean;
          if (!this.state.initialEffort && !this.state.resumeSessionId && !this.state.defaultEffortHint) {
            this.state.initialEffort = clean;
          }
        } else delete this.state.effort;
        if (configId) this.state.effortConfigId = configId;
        this.save(this.state);
        return;
      }
      if (configId !== this.state.modelConfigId && configId?.toLowerCase() !== 'model' && update.category !== 'model') return;
      const value = update.value ?? update.currentValue;
      if (typeof value === 'string' && value.trim()) {
        this.state.model = value.trim();
        if (!this.state.initialModel && !this.state.resumeSessionId && !this.state.defaultModelHint) {
          this.state.initialModel = value.trim();
        }
      } else delete this.state.model;
      if (configId) this.state.modelConfigId = configId;
      this.save(this.state);
    }
  }

  private readModelOption(result: Record<string, unknown>): void {
    this.applyConfigOptions(result.configOptions);
    // 兼容 ACP `models: { currentModelId, availableModels }` 标准结构（如 OpenCode / Gemini CLI / DSH 等）
    if (!this.state.modelConfigId && result.models && typeof result.models === 'object' && !Array.isArray(result.models)) {
      const modelsObj = result.models as Record<string, unknown>;
      const rawAvailable = Array.isArray(modelsObj.availableModels) ? modelsObj.availableModels : [];
      const parsedOptions: Array<{ value: string; name?: string }> = [];
      for (const item of rawAvailable) {
        if (!item || typeof item !== 'object') continue;
        const obj = item as Record<string, unknown>;
        const id = typeof obj.modelId === 'string' ? obj.modelId.trim() : typeof obj.id === 'string' ? obj.id.trim() : '';
        if (!id) continue;
        const name = typeof obj.name === 'string' && obj.name.trim() ? obj.name.trim() : undefined;
        parsedOptions.push({ value: id, ...(name ? { name } : {}) });
      }
      if (parsedOptions.length) {
        this.state.modelOptions = parsedOptions;
        this.state.modelSwitchMethod = 'set_model';
      }
      const current = typeof modelsObj.currentModelId === 'string' && modelsObj.currentModelId.trim()
        ? modelsObj.currentModelId.trim()
        : undefined;
      if (current) {
        this.state.model = current;
        this.state.modelSwitchMethod = 'set_model';
        if (!this.state.initialModel && !this.state.resumeSessionId && !this.state.defaultModelHint) {
          this.state.initialModel = current;
        }
      }
    }
  }

  private applyConfigOptions(rawOptions: unknown): void {
    const parsed = parseAgyConfigOptions(rawOptions);
    if (parsed.configId) {
      this.state.modelConfigId = parsed.configId;
      this.state.modelSwitchMethod = 'config_option';
    } else if (Array.isArray(rawOptions)) {
      delete this.state.modelConfigId;
    }
    if (parsed.options.length) this.state.modelOptions = parsed.options;
    if (parsed.currentValue) {
      this.state.model = parsed.currentValue;
      // session/load 返回的是旧会话最后停留的模型，不应用它污染新建会话时的默认模型基准
      if (!this.state.initialModel && !this.state.resumeSessionId && !this.state.defaultModelHint) {
        this.state.initialModel = parsed.currentValue;
      }
    } else if (Array.isArray(rawOptions) && !parsed.configId) {
      delete this.state.model;
    }

    const thought = parseAgyThoughtOptions(rawOptions);
    if (thought.configId) this.state.effortConfigId = thought.configId;
    else if (Array.isArray(rawOptions)) delete this.state.effortConfigId;
    if (thought.options.length) {
      this.state.effortOptions = thought.options;
    } else if (Array.isArray(rawOptions)) {
      delete this.state.effortOptions;
    }
    if (Array.isArray(rawOptions) && this.state.model) {
      this.state.effortOptionsModel = this.state.model;
    }
    if (thought.currentValue) {
      this.state.effort = thought.currentValue;
      if (!this.state.initialEffort && !this.state.resumeSessionId && !this.state.defaultEffortHint) {
        this.state.initialEffort = thought.currentValue;
      }
    } else if (Array.isArray(rawOptions)) {
      delete this.state.effort;
    }
  }

  private queueOnce(method: string, params: Record<string, unknown>, text?: string): void {
    const targetConfigId = typeof params.configId === 'string' ? params.configId : undefined;
    const already = this.inbox.entries().some(entry => {
      if (entry.kind !== 'protocol' || entry.method !== method) return false;
      if (!targetConfigId) return true;
      const sentConfigId = parseRpc(entry.line ?? '{}')?.params?.configId;
      return sentConfigId === targetConfigId;
    });
    if (already) return;
    this.inbox.send(seq => agyRequestLine(seq, method, params), { actor: 'core', kind: 'protocol', method, ...(text ? { text } : {}) });
  }

  private fail(message: string): void {
    this.state.failure = message;
    this.inbox.close();
    this.save(this.state);
  }

  private save(state: AgyState): void {
    writeFileSync(`${this.file}.tmp`, JSON.stringify(state), { mode: 0o600 });
    renameSync(`${this.file}.tmp`, this.file);
    this.state = state;
  }
}

function readState(file: string): AgyState | undefined {
  try { return JSON.parse(readFileSync(file, 'utf8')) as AgyState; }
  catch { return undefined; }
}

const RPC_ID = /^[A-Za-z0-9_-]{1,80}$/;

/** Extract an ACP server permission request while retaining its exact JSON-RPC id and choices. */
export function agyPermissionRequest(line: string): Omit<ApprovalRequest, 'at'> | undefined {
  const message = parseRpc(line);
  if (message?.method !== 'session/request_permission' || message.id === undefined || message.result || message.error) return undefined;
  const id = String(message.id);
  if (!RPC_ID.test(id)) return undefined;
  const params = message.params ?? {};
  const toolCall = (params.toolCall && typeof params.toolCall === 'object' ? params.toolCall : {}) as Record<string, unknown>;
  const rawInput = toolCall.rawInput ?? toolCall.input;
  const input = rawInput && typeof rawInput === 'object' && !Array.isArray(rawInput) ? rawInput as Record<string, unknown> : {};
  const options = Array.isArray(params.options) ? params.options : [];
  return { id, rpcId: message.id, method: message.method, tool: String(toolCall.title ?? toolCall.kind ?? '工具调用'),
    ...(typeof toolCall.kind === 'string' ? { toolKind: toolCall.kind } : {}), input, options };
}

export function hasAgyAllowOnceOption(rawOptions: unknown): boolean {
  const options = Array.isArray(rawOptions) ? rawOptions as Array<Record<string, unknown>> : [];
  return options.some(candidate => candidate?.kind === 'allow_once' && typeof candidate.optionId === 'string' && candidate.optionId.length > 0);
}

/** ACP has no free-form denial message field; the option itself remains one-shot. */
export function agyApprovalLine(
  request: Pick<ApprovalRequest, 'id' | 'rpcId' | 'options'>,
  allow: boolean,
  _message: string,
  _answers?: unknown,
  opts?: { allowOnceOnly?: boolean },
): string {
  const options = Array.isArray(request.options) ? request.options as Array<Record<string, unknown>> : [];
  if (allow && opts?.allowOnceOnly && !hasAgyAllowOnceOption(options)) {
    throw new Error('ACP 协议未提供单次允许选项，不能在管家里放宽为始终允许');
  }
  const preferredKinds = allow ? (opts?.allowOnceOnly ? ['allow_once'] : ['allow_once', 'allow_always']) : ['reject_once'];
  const option = preferredKinds
    .map(kind => options.find(candidate => candidate.kind === kind && typeof candidate.optionId === 'string'))
    .find(Boolean);
  return JSON.stringify({ jsonrpc: '2.0', id: request.rpcId ?? request.id,
    result: { outcome: option ? { outcome: 'selected', optionId: option.optionId } : { outcome: 'cancelled' } } });
}

function updateFrom(message: RpcMessage): Record<string, unknown> | undefined {
  if (message.method !== 'session/update' || !message.params?.update || typeof message.params.update !== 'object') return undefined;
  return message.params.update as Record<string, unknown>;
}

export function agyTurnSignal(line: string): TurnSignal | undefined {
  const message = parseRpc(line);
  const update = updateFrom(message ?? {});
  const kind = update?.sessionUpdate;
  if (kind === 'agent_message_chunk' || kind === 'tool_call' || kind === 'tool_call_update') return 'turn-start';
  if (kind === 'turn_cancelled') return 'turn-interrupted';
  if (message?.method || message?.id === undefined) return undefined;
  const entryMethod = message.id === undefined ? undefined : Number.isSafeInteger(Number(message.id)) ? Number(message.id) : undefined;
  if (entryMethod === undefined) return undefined;
  // Handshake and mode responses do not carry a stopReason; only prompt responses settle a turn.
  if (!Object.hasOwn(message.result ?? {}, 'stopReason') && !message.error) return undefined;
  if (message.error) return 'turn-error';
  return message.result?.stopReason === 'cancelled' ? 'turn-interrupted'
    : message.result?.stopReason === 'end_turn' ? 'turn-ok' : 'turn-error';
}

function stepKind(update: Record<string, unknown>): SessionStepKind {
  const kind = String(update.kind ?? update.title ?? '').toLowerCase();
  if (kind.includes('read')) return 'read';
  if (kind.includes('search') || kind.includes('grep') || kind.includes('find')) return 'search';
  if (kind.includes('edit') || kind.includes('write') || kind.includes('delete') || kind.includes('move')) return 'edit';
  if (kind.includes('execute') || kind.includes('command') || kind.includes('terminal') || kind.includes('run')) return 'command';
  return 'other';
}

/**
 * 提取工具输出：把 agy ACP 常见的空壳 `{ "output": "" }` 视为无输出，避免覆盖已有输出或阻断向 `content` 回退。
 */
function extractOutputValue(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value === 'string') return value.trim() ? value : undefined;
  if (Array.isArray(value)) {
    const joined = value.map(extractOutputValue).filter((part): part is string => Boolean(part)).join('\n');
    return joined.trim() ? joined : undefined;
  }
  if (typeof value === 'object') {
    const item = value as Record<string, unknown>;
    if (item.type === 'content' && item.content !== undefined) return extractOutputValue(item.content);
    if (item.type === 'text' && typeof item.text === 'string') return item.text.trim() ? item.text : undefined;
    if (Object.hasOwn(item, 'output') && typeof item.output === 'string') {
      const otherMeaningful = Object.entries(item).some(([key, val]) => {
        if (key === 'output') return false;
        if (val === undefined || val === null) return false;
        if (typeof val === 'string') return val.trim().length > 0;
        return true;
      });
      if (!otherMeaningful) return item.output.trim() ? item.output : undefined;
    }
    const serialized = JSON.stringify(value, null, 2);
    return serialized.trim() ? serialized : undefined;
  }
  const text = String(value);
  return text.trim() ? text : undefined;
}

function extractToolOutput(update: Record<string, unknown>): string | undefined {
  return extractOutputValue(update.rawOutput) ?? extractOutputValue(update.content);
}

function isAsyncCapableAgyStep(step: SessionStep): boolean {
  if (step.kind === 'command') return true;
  if (step.input?.WaitMsBeforeAsync !== undefined || step.input?.IsDaemon === true) return true;
  return /subagent|workflow|schedule|agent/i.test(step.name);
}

function clearStaleRunningSteps(steps: SessionStep[], options: { keepAsync?: boolean; asFailed?: boolean } = {}): void {
  for (const item of steps) {
    if (item.status !== 'running') continue;
    if (item.input?.IsDaemon === true) continue;
    if (options.keepAsync && isAsyncCapableAgyStep(item)) continue;
    if (options.asFailed) item.status = 'failed';
    else delete item.status;
    setStepOutput(item);
  }
}

function statusOf(value: unknown): SessionStep['status'] {
  if (value === 'completed' || value === 'complete' || value === 'success' || value === 'succeeded') return 'ok';
  if (value === 'failed' || value === 'error' || value === 'cancelled') return 'failed';
  return 'running';
}

function promptEntries(entries: InboxEntry[]): Array<{ entry: InboxEntry; text: string }> {
  return entries.flatMap(entry => {
    if (entry.kind === 'command') return [];
    if (entry.method !== 'session/prompt' || typeof entry.line !== 'string') return [];
    const message = parseRpc(entry.line);
    if (message?.method !== 'session/prompt') return [];
    const params = message.params ?? {};
    const blocks = Array.isArray(params.prompt) ? params.prompt as Array<Record<string, unknown>> : [];
    const text = blocks.filter(block => block.type === 'text' && typeof block.text === 'string').map(block => String(block.text)).join('\n');
    return [{ entry, text }];
  }).sort((a, b) => a.entry.seq - b.entry.seq);
}

function commandPromptEntries(entries: InboxEntry[]): InboxEntry[] {
  return entries
    .filter(entry => entry.kind === 'command' && entry.method === 'session/prompt')
    .sort((a, b) => a.seq - b.seq);
}

const API_RETRY_WARNING_LINE = /^⚠\s*API error(?:\s*\(attempt \d+\))?:/;
const API_RETRY_WARNING_TEST = /⚠\s*API error(?:\s*\(attempt \d+\))?:/;

function isRetryWarningOnlyText(text: string): boolean {
  return API_RETRY_WARNING_TEST.test(text)
    && text.split('\n').every(line => !line.trim() || API_RETRY_WARNING_LINE.test(line.trim()));
}

/**
 * agy 在一次模型调用因额度用尽或鉴权失败而终止时写进正文的提示，如
 * 「⚠ Individual quota reached. … Resets in 2h47m37s.」「⚠ UNAUTHENTICATED (code 401): …」。
 * 写完这一行这次调用就结束了：prompt 里紧跟 end_turn，轮次结束后的唤醒里则什么都不再发。
 * 「⚠ API error (attempt N)」是会自动重试的告警，「⚠ The stream was interrupted」之后模型会接着输出，都不算。
 */
const AGY_TERMINAL_WARNING_LINE = /^⚠\s*(?:Individual quota reached\b|[A-Z][A-Z_]+ \(code \d{3}\))/;

/**
 * 仅提取位于正文最末尾（跳过尾部空行与 `⚠ API error` 重试行）且不在 Markdown 代码围栏或引用块中的 agy 终态告警行。
 * 这样既支持告警被拆在多个流式 chunk 中的拼接识别，也避免模型在代码块/正文里引用 404 告警并正常答复结束时被误判为失败。
 */
function extractTrailingAgyTerminalWarning(text: string): string | undefined {
  if (!text) return undefined;
  const lines = text.split('\n');
  let inFence = false;
  let fenceChar = '';
  let fenceLen = 0;
  let lastLine: string | undefined;
  let lastInFence = false;
  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    const fenceMatch = /^[ \t]{0,3}(`{3,}|~{3,})(.*)$/.exec(rawLine);
    if (fenceMatch) {
      const marker = fenceMatch[1];
      const rest = fenceMatch[2];
      if (!inFence) {
        inFence = true;
        fenceChar = marker[0];
        fenceLen = marker.length;
        lastLine = trimmed;
        lastInFence = true;
        continue;
      }
      if (marker[0] === fenceChar && marker.length >= fenceLen && rest.trim() === '') {
        inFence = false;
        fenceChar = '';
        fenceLen = 0;
        lastLine = trimmed;
        lastInFence = true;
        continue;
      }
    }
    if (!trimmed) continue;
    if (!inFence && API_RETRY_WARNING_LINE.test(trimmed)) continue;
    lastLine = trimmed;
    lastInFence = inFence;
  }
  if (!lastLine || lastInFence || lastLine.startsWith('>')) return undefined;
  return AGY_TERMINAL_WARNING_LINE.test(lastLine) ? lastLine : undefined;
}

function agyTerminalWarningGoalTransition(warningText: string): { status: 'usageLimited' | 'paused'; statusDetail: string } {
  const fault = classifySessionFault(warningText);
  if (fault?.kind === 'quota' || fault?.kind === 'auth') {
    return { status: 'usageLimited', statusDetail: '模型额度受限或鉴权异常，本轮已停止' };
  }
  return {
    status: 'paused',
    statusDetail: fault ? `${fault.summary}，本轮已停止` : '上游接口返回异常，本轮已停止',
  };
}

/** 核心记下了发出时日志位置、且已送达 agy 的 session/cancel，按序号排列 */
function deliveredCancels(entries: InboxEntry[], acked: number): Array<InboxEntry & { logOffset: number }> {
  return entries
    .filter((entry): entry is InboxEntry & { logOffset: number } => entry.kind === 'interrupt' && entry.method === 'session/cancel'
      && typeof entry.logOffset === 'number' && entryDelivered(entry, acked))
    .sort((a, b) => a.seq - b.seq);
}

function retryWarningStep(id: string, output: string): SessionStep {
  const step: SessionStep = { kind: 'other', id, name: '接口重试', status: 'failed' };
  setStepOutput(step, output);
  return step;
}

/**
 * 把 agy ACP 在 agent_message_chunk 里混入的重试提示拆成「接口重试」步骤，
 * 避免上游 503/限流重试提示污染正式结论或遮挡末尾的状态行。
 */
function separateAgyRetryWarnings(round: SessionRound): void {
  const next: SessionStep[] = [];
  let warnIndex = 0;
  for (const step of round.steps) {
    if (step.kind !== 'text' || !step.text || !API_RETRY_WARNING_TEST.test(step.text)) {
      next.push(step);
      continue;
    }
    const kept: string[] = [];
    let inFence = false;
    let fenceChar = '';
    let fenceLen = 0;
    const flushText = () => {
      const text = kept.join('\n').trim();
      kept.length = 0;
      if (text) next.push({ ...step, id: `${step.id}-p${next.length}`, text });
    };
    for (const line of step.text.split('\n')) {
      const trimmed = line.trim();
      const fenceMatch = /^[ \t]{0,3}(`{3,}|~{3,})(.*)$/.exec(line);
      if (fenceMatch) {
        const marker = fenceMatch[1];
        const rest = fenceMatch[2];
        if (!inFence) {
          inFence = true;
          fenceChar = marker[0];
          fenceLen = marker.length;
        } else if (marker[0] === fenceChar && marker.length >= fenceLen && rest.trim() === '') {
          inFence = false;
          fenceChar = '';
          fenceLen = 0;
        }
        kept.push(line);
        continue;
      }
      if (!inFence && API_RETRY_WARNING_LINE.test(trimmed)) {
        flushText();
        next.push(retryWarningStep(`${step.id}-retry-${warnIndex++}`, trimmed));
      } else {
        kept.push(line);
      }
    }
    flushText();
  }
  round.steps = next;
}

/** 对轮次当前未拆分的末尾正文判定是否存在真实 agy 终态告警（供目标模式与轮次落定共用同一份判定结果）。 */
function detectRoundTrailingTerminalWarning(round: Pick<SessionRound, 'steps'>, options: { ignorePreWakeup?: boolean } = {}): string | undefined {
  const trailingIndex = findTrailingConclusionIndex(round.steps);
  if (trailingIndex < 0) return undefined;
  const trailingStep = round.steps[trailingIndex];
  if (options.ignorePreWakeup && trailingStep.id.startsWith('agy-pre-wakeup-')) return undefined;
  const rawText = trailingStep.text ?? '';
  if (!rawText) return undefined;
  const cleaned = AGY_GOAL_MARKER_TEST.test(rawText) ? stripAgyGoalMarkers(rawText) : rawText;
  if (sessionConclusion(cleaned).state !== 'waiting') return undefined;
  return extractTrailingAgyTerminalWarning(cleaned);
}

function findTrailingConclusionIndex(steps: readonly SessionStep[]): number {
  for (let i = steps.length - 1; i >= 0; i--) {
    if (steps[i].kind === 'other' && steps[i].name === '接口重试') continue;
    return steps[i].kind === 'text' ? i : -1;
  }
  return -1;
}

function stripRoundAgyGoalMarkers(round: SessionRound): void {
  const next: SessionStep[] = [];
  for (const step of round.steps) {
    if (step.kind === 'text' && step.text && AGY_GOAL_MARKER_TEST.test(step.text)) {
      const cleaned = stripAgyGoalMarkers(step.text);
      if (cleaned) next.push({ ...step, text: cleaned });
    } else {
      next.push(step);
    }
  }
  round.steps = next;
  if (round.conclusion && AGY_GOAL_MARKER_TEST.test(round.conclusion)) {
    const cleaned = stripAgyGoalMarkers(round.conclusion);
    round.conclusion = cleaned || undefined;
  }
}

function settleRoundConclusion(
  round: SessionRound,
  stopReason?: unknown,
  errorMessage?: string,
  options: { clearAllNonDaemon?: boolean; terminalWarning?: string } = {},
): void {
  // 在拆分重试步骤之前先基于完整原文判定终态告警，保证围栏上下文与目标模式判定完全一致
  const preSplitTerminalWarning = options.terminalWarning ?? detectRoundTrailingTerminalWarning(round);
  separateAgyRetryWarnings(round);
  stripRoundAgyGoalMarkers(round);
  const conclusionIndex = findTrailingConclusionIndex(round.steps);
  const lastText = conclusionIndex >= 0 ? round.steps[conclusionIndex] : undefined;
  const conclusion = sessionConclusion(lastText?.text ?? '');
  if (errorMessage || stopReason === 'cancelled') round.state = 'interrupted';
  else if (stopReason === 'end_turn') round.state = conclusion.state;
  else round.state = 'waiting';
  round.conclusion = conclusion.text || (errorMessage ? publicSessionError(errorMessage) : undefined);
  if (lastText) round.steps.splice(conclusionIndex, 1);
  if (errorMessage || stopReason === 'cancelled') {
    for (const item of round.steps) if (item.status === 'running') {
      item.status = 'failed';
      setStepOutput(item);
    }
    if (errorMessage) {
      round.error = buildRoundError(round, errorMessage);
    } else {
      delete round.error;
    }
  } else {
    clearStaleRunningSteps(round.steps, { keepAsync: !options.clearAllNonDaemon });
    const terminalWarning = conclusion.state === 'waiting' ? preSplitTerminalWarning : undefined;
    if (terminalWarning) {
      const fault = classifySessionFault(terminalWarning);
      round.error = fault
        ? buildRoundError(round, terminalWarning)
        : buildRoundError(round, terminalWarning, {
            fallbackKind: 'process_fatal',
            fallbackSummary: '上游接口返回异常，本轮已停止',
          });
      round.conclusion = redactSessionSecrets((round.conclusion ?? terminalWarning).replace(terminalWarning, () => publicSessionError(terminalWarning)));
    } else {
      delete round.error;
    }
  }
}

class AgyReplayParser implements IncrementalReplayParser {
  private _stableOffset = 0;
  private _consumedBytes = 0;
  private _stableRounds: SessionRound[] = [];
  private _contextUsage?: SessionContextUsage;
  private _goalState?: SessionGoalState;
  private _goalCleared = false;
  private openRounds = new Map<number, SessionRound>();
  private completed = new Set<number>();
  private completedCommands = new Set<number>();
  private activeCommandText = new Map<number, string>();
  private roundGoalMarker = new Map<number, 'complete' | 'cancelled'>();
  private used = new Set<number>();
  private tools = new Map<string, SessionStep>();
  private lastSettledSeq?: number;
  private wakeupSeqs = new Set<number>();
  /** 被重新打开的唤醒轮从日志哪个字节开始；打断只收在它开始之后才发出的 */
  private wakeupStarts = new Map<number, number>();
  /** 已按日志位置处理过的 session/cancel（inbox 序号） */
  private appliedCancels = new Set<number>();
  private retryOnlyReopened = new Map<number, { state: SessionState; conclusion?: string }>();
  // 只对可能改变归属的新证据重放。首轮投递前的欢迎信息不应让每次追问重读整份日志。
  private unmatched?: { through: number; known: ReadonlySet<number> };
  private ignoredResponseIds = new Set<number>();
  private forceReparse = false;

  constructor(private readonly options: { engine?: string } = {}) {}

  private isAgy(): boolean {
    return !this.options.engine || this.options.engine === 'agy';
  }

  get stableOffset(): number { return this._stableOffset; }
  get stableRounds(): SessionRound[] { return this._stableRounds; }
  get contextUsage(): SessionContextUsage | undefined { return this._contextUsage ? { ...this._contextUsage } : undefined; }
  get goalState(): SessionGoalState | undefined {
    const base = cloneSessionGoalState(this._goalState);
    if (base?.status === 'active') {
      for (const seq of this.wakeupSeqs) {
        const openRound = this.openRounds.get(seq);
        if (!openRound || this.retryOnlyReopened.has(seq)) continue;
        const warning = detectRoundTrailingTerminalWarning(openRound, { ignorePreWakeup: true });
        if (warning) {
          const transition = agyTerminalWarningGoalTransition(warning);
          return {
            ...base,
            status: transition.status,
            needsCancelMarker: true,
            statusDetail: transition.statusDetail,
          };
        }
      }
    }
    return base;
  }
  get goalCleared(): boolean { return this._goalCleared; }
  get hasOpenWakeup(): boolean {
    for (const seq of this.wakeupSeqs) {
      const openRound = this.openRounds.get(seq);
      if (!openRound) continue;
      if (this.retryOnlyReopened.has(seq)) return true;
      if (!detectRoundTrailingTerminalWarning(openRound, { ignorePreWakeup: true })) return true;
    }
    return false;
  }
  usedKeys(): ReadonlySet<string> { return new Set([...this.used].map(seq => String(seq))); }

  private trackPromptGoal(entry: InboxEntry, rawText: string): void {
    if (!this.isAgy()) return;
    const objective = parseAgyGoalPrompt(rawText) ?? (typeof entry.text === 'string' ? parseAgyGoalPrompt(entry.text) : undefined);
    if (!objective) {
      if (this._goalState?.status === 'complete') {
        this._goalState = undefined;
        this._goalCleared = true;
      }
      return;
    }
    const at = entry.at || new Date().toISOString();
    this._goalState = {
      objective,
      status: 'active',
      capabilities: goalCapabilitiesForEngine('agy'),
      startedAt: at,
      updatedAt: at,
      source: 'user',
    };
    this._goalCleared = false;
  }

  private applyDetectedGoalMarker(marker: 'complete' | 'cancelled' | undefined): void {
    if (!marker) return;
    const now = new Date().toISOString();
    if (marker === 'cancelled') {
      this._goalState = undefined;
      this._goalCleared = true;
      return;
    }
    if (this._goalState) {
      const next: SessionGoalState = {
        ...this._goalState,
        status: 'complete',
        updatedAt: now,
      };
      delete next.needsCancelMarker;
      delete next.statusDetail;
      this._goalState = next;
    }
  }

  needsFullReparse(newEntries?: InboxEntry[]): boolean {
    if (this.forceReparse) return true;
    if (!newEntries) return false;
    const prompts = promptEntries(newEntries);
    let lowerBound = 0;
    for (const { entry } of prompts) {
      if (this.ignoredResponseIds.has(entry.seq)) return true;
      // relay 按 seq 写入；未填偏移的下一条不可能早于已知的前一条。
      lowerBound = entry.logOffset ?? lowerBound;
      if (this.unmatched && lowerBound <= this.unmatched.through && !this.unmatched.known.has(entry.seq)) return true;
    }
    return false;
  }

  clone(): IncrementalReplayParser {
    const copy = new AgyReplayParser(this.options);
    copy._stableOffset = this._stableOffset;
    copy._consumedBytes = this._consumedBytes;
    copy._stableRounds = this._stableRounds.slice();
    copy._contextUsage = this._contextUsage ? { ...this._contextUsage } : undefined;
    copy._goalState = cloneSessionGoalState(this._goalState);
    copy._goalCleared = this._goalCleared;
    copy.completed = new Set(this.completed);
    copy.completedCommands = new Set(this.completedCommands);
    copy.activeCommandText = new Map(this.activeCommandText);
    copy.roundGoalMarker = new Map(this.roundGoalMarker);
    copy.used = new Set(this.used);
    copy.lastSettledSeq = this.lastSettledSeq;
    copy.wakeupSeqs = new Set(this.wakeupSeqs);
    copy.wakeupStarts = new Map(this.wakeupStarts);
    copy.appliedCancels = new Set(this.appliedCancels);
    copy.retryOnlyReopened = new Map([...this.retryOnlyReopened.entries()].map(([seq, meta]) => [seq, { ...meta }]));
    copy.unmatched = this.unmatched;
    copy.ignoredResponseIds = new Set(this.ignoredResponseIds);
    copy.forceReparse = this.forceReparse;
    const stepMap = new Map<SessionStep, SessionStep>();
    for (const [seq, round] of this.openRounds) {
      const cloned = cloneSessionRound(round);
      copy.openRounds.set(seq, cloned);
      for (let i = 0; i < round.steps.length; i += 1) stepMap.set(round.steps[i], cloned.steps[i]);
    }
    for (const [id, step] of this.tools) {
      const mapped = stepMap.get(step);
      if (mapped) copy.tools.set(id, mapped);
    }
    return copy;
  }

  tailRounds(entries: InboxEntry[], acked: number): SessionRound[] {
    if (!this.openRounds.size) return [];
    const base = this._stableRounds.length;
    const open = [...this.openRounds.entries()]
      .sort(([a], [b]) => a - b)
      .map(([seq, round], index) => {
        const cloned = cloneSessionRound(round);
        cloned.number = base + index + 1;
        const retryMeta = this.retryOnlyReopened.get(seq);
        if (retryMeta) {
          cloned.state = retryMeta.state;
          cloned.conclusion = retryMeta.conclusion;
          return cloned;
        }
        const preSplitWakeupWarning = this.wakeupSeqs.has(seq) && cloned.state !== 'interrupted'
          ? detectRoundTrailingTerminalWarning(cloned, { ignorePreWakeup: true })
          : undefined;
        if (preSplitWakeupWarning) {
          settleRoundConclusion(cloned, 'end_turn', undefined, { clearAllNonDaemon: true, terminalWarning: preSplitWakeupWarning });
          return cloned;
        }
        separateAgyRetryWarnings(cloned);
        stripRoundAgyGoalMarkers(cloned);
        if (cloned.state === 'interrupted') {
          clearStaleRunningSteps(cloned.steps, { asFailed: true });
        } else if (this.wakeupSeqs.has(seq)) {
          const conclusionIndex = findTrailingConclusionIndex(cloned.steps);
          const lastText = conclusionIndex >= 0 ? cloned.steps[conclusionIndex] : undefined;
          const conclusion = sessionConclusion(lastText?.text ?? '');
          if (lastText && conclusion.state !== 'waiting') {
            cloned.state = conclusion.state;
            cloned.conclusion = conclusion.text;
            cloned.steps.splice(conclusionIndex, 1);
            clearStaleRunningSteps(cloned.steps);
          }
        }
        return cloned;
      });
    return syncRoundInputDelivery(open, entries, acked);
  }

  /**
   * 没有新日志行时也处理新送达的打断与新送达的 prompt：
   * - agy 空闲时对 session/cancel 不作任何回应，按核心记下的发出位置收尾；
   * - agy 在收到 session/prompt 后可能静默思考 10–30s 才发首条 session/update，relay 送达并写下 logOffset 后即已开跑，
   *   提前开启 running 轮次，避免用户消息长时间停留在「等待这一轮读取」。
   */
  applyEntries(entries: InboxEntry[], acked: number): void {
    this.applyCancels(deliveredCancels(entries, acked), this._consumedBytes);
    this.openDeliveredPrompt(entries, acked);
  }

  /** 把一个轮次结束后才开始的唤醒收尾，放回已结束的轮次 */
  private settleWakeup(seq: number, round: SessionRound, stopReason: 'end_turn' | 'cancelled'): void {
    settleRoundConclusion(round, stopReason, undefined, { clearAllNonDaemon: true });
    this.openRounds.delete(seq);
    this.wakeupSeqs.delete(seq);
    this.wakeupStarts.delete(seq);
    this.retryOnlyReopened.delete(seq);
    this._stableRounds.push({ ...round, number: this._stableRounds.length + 1 });
    this.lastSettledSeq = seq;
    this.tools.clear();
    if (this.openRounds.size === 0) this._stableOffset = this._consumedBytes;
  }

  private finalizeCompletedBefore(limitSeq: number): void {
    for (const [openSeq, openRound] of [...this.openRounds.entries()].sort(([a], [b]) => a - b)) {
      if (openSeq >= limitSeq || !this.completed.has(openSeq)) continue;
      const retryMeta = this.retryOnlyReopened.get(openSeq);
      if (retryMeta) {
        openRound.state = retryMeta.state;
        openRound.conclusion = retryMeta.conclusion;
        this.retryOnlyReopened.delete(openSeq);
      } else {
        if (openRound.state !== 'interrupted') settleRoundConclusion(openRound, 'end_turn', undefined, { clearAllNonDaemon: true });
        else clearStaleRunningSteps(openRound.steps, { asFailed: true });
        this.wakeupSeqs.delete(openSeq);
        this.wakeupStarts.delete(openSeq);
      }
      this.openRounds.delete(openSeq);
      this._stableRounds.push({ ...openRound, number: this._stableRounds.length + 1 });
      this.lastSettledSeq = openSeq;
      this.tools.clear();
    }
  }

  private openDeliveredPrompt(entries: InboxEntry[], acked: number): void {
    for (const openSeq of this.openRounds.keys()) {
      if (!this.completed.has(openSeq)) return;
    }
    const prompts = promptEntries(entries);
    const commands = commandPromptEntries(entries);
    for (const { entry, text } of prompts) {
      if (this.completed.has(entry.seq)) continue;
      if (this.openRounds.has(entry.seq)) return;
      if (!entryDelivered(entry, acked)) return;
      if (typeof entry.logOffset !== 'number' || this._consumedBytes < entry.logOffset) return;
      if (commands.some(cmd => cmd.seq < entry.seq && !this.completedCommands.has(cmd.seq))) return;
      this.finalizeCompletedBefore(entry.seq);
      const totalCreated = this._stableRounds.length + this.openRounds.size;
      const round: SessionRound = {
        number: totalCreated + 1,
        inputs: [{ seq: entry.seq, text: entry.text ?? text, at: entry.at, delivered: true, ...inputAttachments(entry), ...inputSkills(entry), ...inputActor(entry), ...inputClientId(entry), ...(entry.injectionKind ? { injectionKind: entry.injectionKind } : {}) }],
        steps: [],
        state: 'running',
      };
      this.openRounds.set(entry.seq, round);
      this.used.add(entry.seq);
      this.trackPromptGoal(entry, text);
      return;
    }
  }

  /**
   * 日志读到 upTo 时，处理在这之前发出的打断：没有在跑的 prompt、只剩唤醒时 agy 不会回 cancelled，
   * 在打断之前就已开始、还没写状态行的唤醒轮收为已打断；打断之后才开始的唤醒不受影响。
   */
  private applyCancels(cancels: Array<InboxEntry & { logOffset: number }>, upTo: number): void {
    for (const cancel of cancels) {
      if (cancel.logOffset > upTo || this.appliedCancels.has(cancel.seq)) continue;
      this.appliedCancels.add(cancel.seq);
      for (const [seq, round] of [...this.openRounds.entries()].sort(([a], [b]) => a - b)) {
        const start = this.wakeupStarts.get(seq);
        if (!this.completed.has(seq) || !this.wakeupSeqs.has(seq) || start === undefined || start > cancel.logOffset) continue;
        const conclusionIndex = findTrailingConclusionIndex(round.steps);
        if (conclusionIndex >= 0 && sessionConclusion(round.steps[conclusionIndex].text ?? '').state !== 'waiting') continue;
        this.settleWakeup(seq, round, 'cancelled');
      }
    }
  }

  feedLines(lines: Iterable<string>, entries: InboxEntry[], acked: number): void {
    // 同步入口没有让出点。分片入口复用同一轮游标，不能把每个块尾部当作本轮结束。
    this.feedSlices(lines, entries, acked).next();
  }

  *feedSlices(lines: Iterable<string>, entries: InboxEntry[], acked: number, streaming = false):
    Generator<void, void, Iterable<string> | undefined> {
    const prompts = promptEntries(entries);
    const cancels = deliveredCancels(entries, acked);
    /** 正在处理的这一行在日志里的起始字节 */
    let lineStartOffset = this._consumedBytes;
    const commandPrompts = commandPromptEntries(entries);
    const commandBySeq = new Map(commandPrompts.map(entry => [entry.seq, entry]));
    const commandSeqs = new Set(commandPrompts.map(entry => entry.seq));
    const promptBySeq = new Map(prompts.map(prompt => [prompt.entry.seq, prompt]));
    let unmatchedPrompts: ReadonlySet<number> | undefined;
    let promptCursor = 0;
    let commandCursor = 0;
    const nextUnstartedSeq = (offset: number) => {
      while (promptCursor < prompts.length && this.completed.has(prompts[promptCursor].entry.seq)) {
        promptCursor++;
      }
      let lowerBound = 0;
      for (let i = promptCursor; i < prompts.length; i++) {
        const entry = prompts[i].entry;
        lowerBound = entry.logOffset ?? lowerBound;
        if (this.completed.has(entry.seq)) continue;
        if (offset >= lowerBound) return entry.seq;
      }
      return undefined;
    };
    const activeCommandSeq = (offset: number) => {
      while (commandCursor < commandPrompts.length && this.completedCommands.has(commandPrompts[commandCursor].seq)) {
        commandCursor++;
      }
      let nextCmd: InboxEntry | undefined;
      for (let i = commandCursor; i < commandPrompts.length; i++) {
        const entry = commandPrompts[i];
        if (this.completedCommands.has(entry.seq)) continue;
        if (entry.logOffset === undefined || offset >= entry.logOffset) {
          nextCmd = entry;
          break;
        }
      }
      if (!nextCmd) return undefined;
      const nextPrompt = nextUnstartedSeq(offset);
      return nextPrompt === undefined || nextCmd.seq < nextPrompt ? nextCmd.seq : undefined;
    };
    const finalizeCompletedBefore = (limitSeq: number) => this.finalizeCompletedBefore(limitSeq);
    const restoreTools = (round: SessionRound) => {
      this.tools.clear();
      for (const item of round.steps) {
        if (item.kind !== 'text' && item.id && item.name !== '接口重试') this.tools.set(item.id, item);
      }
    };
    const promoteWakeup = (seq: number, round: SessionRound) => {
      this.retryOnlyReopened.delete(seq);
      if (round.conclusion) {
        round.steps.push({ kind: 'text', id: `agy-pre-wakeup-${round.number}-${round.steps.length}`, name: '说明', text: round.conclusion });
        delete round.conclusion;
      }
      round.state = 'running';
      delete round.error;
      this.wakeupSeqs.add(seq);
      if (!this.wakeupStarts.has(seq)) this.wakeupStarts.set(seq, lineStartOffset);
    };
    const reopenLastSettled = (asWakeup: boolean): { seq: number; round: SessionRound } | undefined => {
      const seq = this.lastSettledSeq;
      if (seq === undefined || !this._stableRounds.length) return undefined;
      const round = cloneSessionRound(this._stableRounds.pop()!);
      this.openRounds.set(seq, round);
      restoreTools(round);
      if (asWakeup) promoteWakeup(seq, round);
      else this.retryOnlyReopened.set(seq, { state: round.state, ...(round.conclusion !== undefined ? { conclusion: round.conclusion } : {}) });
      return { seq, round };
    };
    const ensure = (seq: number | undefined): SessionRound | undefined => {
      if (seq === undefined) return undefined;
      let round = this.openRounds.get(seq);
      if (!round && !this.completed.has(seq)) {
        finalizeCompletedBefore(seq);
        const { entry } = promptBySeq.get(seq)!;
        const delivered = entryDelivered(entry, acked);
        const totalCreated = this._stableRounds.length + this.openRounds.size;
        round = { number: totalCreated + 1, inputs: [{ seq, text: entry.text ?? promptBySeq.get(seq)!.text, at: entry.at, delivered, ...inputAttachments(entry), ...inputSkills(entry), ...inputActor(entry), ...inputClientId(entry), ...(entry.injectionKind ? { injectionKind: entry.injectionKind } : {}) }], steps: [], state: 'running' };
        this.openRounds.set(seq, round); this.used.add(seq);
        this.trackPromptGoal(entry, promptBySeq.get(seq)!.text);
      }
      return round;
    };
    const applyStepUpdate = (target: SessionStep, update: Record<string, unknown>) => {
      if (update.rawInput && typeof update.rawInput === 'object') target.input = update.rawInput as Record<string, unknown>;
      if (update.status !== undefined) target.status = statusOf(update.status);
      setStepOutput(target, extractToolOutput(update));
    };
    const step = (round: SessionRound, update: Record<string, unknown>): SessionStep | undefined => {
      const id = String(update.toolCallId ?? update.id ?? '');
      if (!id) return undefined;
      let current = this.tools.get(id);
      if (!current) {
        current = { kind: stepKind(update), id, name: String(update.title ?? update.kind ?? '工具调用'), status: 'running' };
        this.tools.set(id, current); round.steps.push(current);
      }
      applyStepUpdate(current, update);
      return current;
    };
    const updateSettledTool = (update: Record<string, unknown>): boolean => {
      const id = String(update.toolCallId ?? update.id ?? '');
      if (!id || this.tools.has(id)) return false;
      for (let i = this._stableRounds.length - 1; i >= 0; i--) {
        const candidate = this._stableRounds[i];
        const stepIndex = candidate.steps.findIndex(item => item.id === id);
        if (stepIndex < 0) continue;
        // Never steal a late background tool completion into a newer round; reopen the
        // latest settled round if no newer round is active, otherwise update in place safely.
        // 被打断的一轮：agy 停掉后台任务后补发的工具结束通知只更新步骤，不当成唤醒重新打开
        if (i === this._stableRounds.length - 1 && !this.openRounds.size && this.lastSettledSeq !== undefined && candidate.state !== 'interrupted') {
          const reopened = reopenLastSettled(true);
          if (reopened) {
            step(reopened.round, update);
            return true;
          }
        }
        const cloned = cloneSessionRound(candidate);
        applyStepUpdate(cloned.steps[stepIndex], update);
        this._stableRounds[i] = cloned;
        return true;
      }
      return false;
    };
    const addText = (round: SessionRound, text: string, isWakeup = false) => {
      if (!text) return;
      const last = round.steps.at(-1);
      if (last?.kind === 'text' && !last.id.startsWith('agy-pre-wakeup-')) {
        const prev = last.text ?? '';
        // 同一轮内若此前唤醒已输出完整状态行，二次唤醒的新正文（非纯重试告警）单独起段并剥掉旧状态行，避免粘连到最终结论中间
        if (isWakeup && text.trim() && !isRetryWarningOnlyText(text) && sessionConclusion(prev).state !== 'waiting') {
          const stripped = sessionConclusion(prev).text;
          if (stripped) last.text = stripped;
          else round.steps.pop();
          const cleaned = text.replace(/^\n+/, '');
          if (cleaned) round.steps.push({ kind: 'text', id: `agy-text-${round.number}-${round.steps.length}`, name: '说明', text: cleaned });
          return;
        }
        last.text = prev + text;
      } else {
        const cleaned = text.replace(/^\n+/, '');
        if (cleaned) round.steps.push({ kind: 'text', id: `agy-text-${round.number}-${round.steps.length}`, name: '说明', text: cleaned });
      }
    };
    const addRetryWarnings = (round: SessionRound, text: string) => {
      let index = round.steps.length;
      for (const part of text.split('\n')) {
        const trimmed = part.trim();
        if (API_RETRY_WARNING_LINE.test(trimmed)) {
          round.steps.push(retryWarningStep(`agy-retry-${round.number}-${index++}`, trimmed));
        }
      }
    };

    let cursor = lines[Symbol.iterator]();
    for (;;) {
      const next = cursor.next();
      if (next.done) {
        if (!streaming) break;
        const batch = yield;
        if (!batch) break;
        cursor = batch[Symbol.iterator]();
        continue;
      }
      const line = next.value;
      lineStartOffset = this._consumedBytes;
      this.applyCancels(cancels, lineStartOffset);
      this._consumedBytes += Buffer.byteLength(line) + 1;
      const message = parseRpc(line);
      if (!message) continue;
      const update = updateFrom(message);
      if (update) {
        const kind = update.sessionUpdate;
        if (kind === 'usage_update') {
          const parsed = parseAgyUsagePayload(update);
          if (parsed) this._contextUsage = mergeSessionContextUsage(this._contextUsage, parsed);
          const inTokens = positiveInt(parsed?.inputTokens);
          const outTokens = extractAgyOutputTokens(update);
          if (inTokens !== undefined || outTokens !== undefined) {
            const activeRound = [...this.openRounds.values()].at(-1);
            if (activeRound) {
              if (inTokens !== undefined) activeRound.inputTokens = inTokens;
              if (outTokens !== undefined) activeRound.outputTokens = outTokens;
            }
          }
          continue;
        }
        if (kind === 'current_mode_update' || kind === 'config_option_update' || kind === 'available_commands_update' || kind === 'session_info_update') continue;
        // 维护类命令窗口（例如 agy /compact、目标解除指令）内的流式输出由系统事件条消费，绝不新建轮次或重开上一轮
        const currentCmdSeq = activeCommandSeq(lineStartOffset);
        if (currentCmdSeq !== undefined) {
          const cmdEntry = commandBySeq.get(currentCmdSeq);
          if (cmdEntry?.commandName === 'goal-cancel' && kind === 'agent_message_chunk') {
            const content = update.content as Record<string, unknown> | undefined;
            if (content?.type === 'text' && typeof content.text === 'string') {
              const acc = (this.activeCommandText.get(currentCmdSeq) ?? '') + content.text;
              this.activeCommandText.set(currentCmdSeq, acc);
              const marker = detectAgyGoalMarker(acc);
              if (marker) this.applyDetectedGoalMarker(marker);
            }
          }
          continue;
        }
        if (kind === 'tool_call_update') {
          const id = String(update.toolCallId ?? update.id ?? '');
          const openWakeupEntry = id && this.tools.has(id)
            ? [...this.openRounds.entries()].find(([openSeq, openRound]) => this.completed.has(openSeq) && openRound.steps.some(item => item.id === id))
            : undefined;
          if (openWakeupEntry) {
            if (this.retryOnlyReopened.has(openWakeupEntry[0])) promoteWakeup(openWakeupEntry[0], openWakeupEntry[1]);
            step(openWakeupEntry[1], update);
            continue;
          }
          if (updateSettledTool(update)) continue;
        }
        const targetSeq = nextUnstartedSeq(lineStartOffset);
        let round = ensure(targetSeq);
        let activeSeq = targetSeq;
        if (!round) {
          // Post-end_turn wakeup from a background tool or reactive notification arrives
          // on stdout without a new session/prompt; continue the latest settled round.
          const chunkText = kind === 'agent_message_chunk'
            && typeof (update.content as Record<string, unknown> | undefined)?.text === 'string'
            ? String((update.content as Record<string, unknown>).text)
            : undefined;
          const isPureRetry = chunkText !== undefined && isRetryWarningOnlyText(chunkText);
          const existingReopenedSeq = this.lastSettledSeq !== undefined && this.openRounds.has(this.lastSettledSeq)
            ? this.lastSettledSeq : undefined;
          if (existingReopenedSeq !== undefined) {
            activeSeq = existingReopenedSeq;
            round = this.openRounds.get(existingReopenedSeq);
            if (round && this.retryOnlyReopened.has(existingReopenedSeq) && !isPureRetry) promoteWakeup(existingReopenedSeq, round);
          } else if (chunkText !== undefined && !chunkText.trim()) {
            // 纯空白续块（如已落定告警后的尾随 \n）不得重开已收尾的轮次，避免覆盖刚落定的 round.error
            continue;
          } else {
            const reopened = reopenLastSettled(!isPureRetry);
            if (reopened) { activeSeq = reopened.seq; round = reopened.round; }
          }
        }
        if (!round) {
          unmatchedPrompts ??= new Set(promptBySeq.keys());
          this.unmatched = { through: lineStartOffset, known: unmatchedPrompts };
          continue;
        }
        if (kind === 'agent_message_chunk') {
          const content = update.content as Record<string, unknown> | undefined;
          if (content?.type === 'text' && typeof content.text === 'string') {
            if (activeSeq !== undefined && this.retryOnlyReopened.has(activeSeq)) addRetryWarnings(round, content.text);
            else {
              addText(round, content.text, activeSeq !== undefined && this.wakeupSeqs.has(activeSeq));
              const latestStepText = round.steps.at(-1)?.kind === 'text' ? (round.steps.at(-1)?.text ?? '') : content.text;
              // 快速跳过常规流式文本块：仅当 agy 且新增片段或跨块尾窗包含 GOAL_ 标记闭合符时才运行全量围栏扫描
              if (this.isAgy()) {
                const boundaryStart = Math.max(0, latestStepText.length - content.text.length - 48);
                const markerWindow = boundaryStart === 0 ? latestStepText : latestStepText.slice(boundaryStart);
                if (markerWindow.includes('GOAL_') && markerWindow.includes('-->')) {
                  const marker = detectAgyGoalMarker(latestStepText);
                  if (marker) {
                    if (activeSeq !== undefined) this.roundGoalMarker.set(activeSeq, marker);
                    this.applyDetectedGoalMarker(marker);
                  }
                }
              }
            }
            // 唤醒里的模型调用因额度用尽、鉴权或上游终态报错而终止：没有 prompt 可回 end_turn，agy 之后也不再发任何东西，就此收尾。
            // 仅当告警行已以 LF (`\n`) 结束时立即落盘（避免在 `)` 或 `\r` 后拆块提前收尾）；无末尾换行时由 tailRounds / hasOpenWakeup / goalState 保持一致投影。
            if (activeSeq !== undefined && this.completed.has(activeSeq) && this.wakeupSeqs.has(activeSeq)) {
              const latestStep = round.steps.at(-1);
              const latestStepText = latestStep?.kind === 'text' && !latestStep.id.startsWith('agy-pre-wakeup-')
                ? (latestStep.text ?? '')
                : '';
              const wakeupTerminalWarning = latestStepText.endsWith('\n')
                ? extractTrailingAgyTerminalWarning(latestStepText)
                : undefined;
              if (wakeupTerminalWarning) {
                if (this._goalState?.status === 'active') {
                  const transition = agyTerminalWarningGoalTransition(wakeupTerminalWarning);
                  this._goalState = {
                    ...this._goalState,
                    status: transition.status,
                    needsCancelMarker: true,
                    updatedAt: new Date().toISOString(),
                    statusDetail: transition.statusDetail,
                  };
                }
                this.settleWakeup(activeSeq, round, 'end_turn');
              }
            }
          }
        } else if (kind === 'agent_thought_chunk') {
          const content = update.content as Record<string, unknown> | undefined;
          if (content?.type === 'text' && typeof content.text === 'string' && content.text) {
            const last = round.steps.at(-1);
            if (last?.kind === 'reasoning') last.text = (last.text ?? '') + content.text;
            else round.steps.push({ kind: 'reasoning', id: `acp-thought-${round.number}-${round.steps.length}`, name: '思考', text: content.text });
          }
        } else if (kind === 'tool_call' || kind === 'tool_call_update') {
          step(round, update);
        } else if (kind === 'turn_cancelled') {
          round.state = 'interrupted';
          clearStaleRunningSteps(round.steps, { asFailed: true });
          if (this._goalState?.status === 'active') {
            this._goalState = {
              ...this._goalState,
              status: 'paused',
              needsCancelMarker: true,
              updatedAt: new Date().toISOString(),
              statusDetail: '已打断当前轮次，需确认解除以清空 agy 内部目标状态',
            };
          }
        }
        continue;
      }
      if (message.id === undefined || message.method) continue;
      const seq = Number(message.id);
      if (Number.isSafeInteger(seq) && commandSeqs.has(seq)) {
        this.completedCommands.add(seq);
        const cmdEntry = commandBySeq.get(seq);
        if (cmdEntry?.commandName === 'goal-cancel') {
          const acc = this.activeCommandText.get(seq) ?? '';
          const marker = detectAgyGoalMarker(acc);
          if (marker) {
            this.applyDetectedGoalMarker(marker);
          } else if (message.error || message.result?.stopReason === 'cancelled') {
            if (this._goalState) {
              this._goalState = {
                ...this._goalState,
                status: 'paused',
                needsCancelMarker: true,
                updatedAt: new Date().toISOString(),
                statusDetail: '目标取消指令未完成，请重试解除目标',
              };
            }
          } else if (message.result?.stopReason === 'end_turn') {
            this._goalState = undefined;
            this._goalCleared = true;
          }
          this.activeCommandText.delete(seq);
        }
        if (this.openRounds.size === 0) this._stableOffset = this._consumedBytes;
        continue;
      }
      if (!Number.isSafeInteger(seq) || !promptBySeq.has(seq)) {
        if (Number.isSafeInteger(seq)) this.ignoredResponseIds.add(seq);
        continue;
      }
      const round = ensure(seq);
      if (!round) { this.forceReparse = true; continue; }
      const resultUsage = parseAgyUsagePayload(message.result?.usage);
      if (resultUsage && (resultUsage.contextWindowTokens || !this._contextUsage)) {
        this._contextUsage = mergeSessionContextUsage(this._contextUsage, resultUsage);
      }
      const resultInTokens = extractAgyInputTokens(message.result?.usage);
      if (resultInTokens !== undefined) round.inputTokens = resultInTokens;
      const resultOutTokens = extractAgyOutputTokens(message.result?.usage);
      if (resultOutTokens !== undefined) round.outputTokens = resultOutTokens;
      const resultDurationMs = positiveInt(message.result?.durationMs ?? message.result?.duration_ms);
      if (resultDurationMs !== undefined) round.durationMs = resultDurationMs;
      this.completed.add(seq);
      const marker = this.roundGoalMarker.get(seq);
      const terminalWarning = detectRoundTrailingTerminalWarning(round);
      const stopReason = message.result?.stopReason;
      const errMsg = message.error ? rpcErrorText(message.error, 'ACP 请求失败') : undefined;
      recordModelReport(round, message.result?.modelId);
      if (this._goalState?.status === 'active') {
        const now = new Date().toISOString();
        if (marker === 'cancelled') {
          this._goalState = undefined;
          this._goalCleared = true;
        } else if (marker === 'complete') {
          const next: SessionGoalState = { ...this._goalState, status: 'complete', updatedAt: now };
          delete next.needsCancelMarker;
          delete next.statusDetail;
          this._goalState = next;
        } else if (terminalWarning) {
          const transition = agyTerminalWarningGoalTransition(terminalWarning);
          this._goalState = { ...this._goalState, status: transition.status, needsCancelMarker: true, updatedAt: now, statusDetail: transition.statusDetail };
        } else if (errMsg || stopReason === 'cancelled') {
          this._goalState = {
            ...this._goalState,
            status: 'paused',
            needsCancelMarker: true,
            updatedAt: now,
            statusDetail: errMsg ? `目标执行出错：${publicSessionError(errMsg)}` : '已打断当前轮次，需确认解除以清空 agy 内部目标状态',
          };
        } else if (stopReason === 'end_turn') {
          const next: SessionGoalState = { ...this._goalState, status: 'complete', updatedAt: now };
          delete next.needsCancelMarker;
          delete next.statusDetail;
          this._goalState = next;
        }
      }
      this.roundGoalMarker.delete(seq);
      settleRoundConclusion(round, stopReason, errMsg, { terminalWarning });
      this.tools.clear();
      for (const prompt of prompts) {
        const candidateSeq = prompt.entry.seq;
        if (this.used.has(candidateSeq) && !this.openRounds.has(candidateSeq)) continue;
        if (!this.completed.has(candidateSeq)) break;
        const settled = this.openRounds.get(candidateSeq);
        if (!settled) break;
        this.openRounds.delete(candidateSeq);
        this.wakeupSeqs.delete(candidateSeq);
        this.wakeupStarts.delete(candidateSeq);
        this.retryOnlyReopened.delete(candidateSeq);
        this._stableRounds.push({ ...settled, number: this._stableRounds.length + 1 });
        this.lastSettledSeq = candidateSeq;
      }
      if (this.openRounds.size === 0) this._stableOffset = this._consumedBytes;
    }
    this.applyCancels(cancels, this._consumedBytes);
    this.openDeliveredPrompt(entries, acked);
  }
}

export { AgyDriver as UniversalAcpDriver, acpSetModelLine };
export type { AgyState as AcpState };

export function createAgyReplayParser(options?: { engine?: string }): IncrementalReplayParser {
  return new AgyReplayParser(options);
}

export function createAcpReplayParser(engine?: string): IncrementalReplayParser {
  return new AgyReplayParser({ engine });
}

/** 一次 feed 保持命令与投递的边界；仅逐行解码，避免一处中文让整个大日志成为双字节字符串。 */
function acpByteLines(bytes: Buffer, archived: boolean) {
  const committed = archived ? bytes.length : bytes.lastIndexOf(10) + 1;
  function* lines() {
    let start = 0;
    while (start < committed) {
      const next = bytes.indexOf(10, start);
      const end = next < 0 ? committed : next;
      yield bytes.toString('utf8', start, end);
      start = end + 1;
    }
    if (archived && bytes[bytes.length - 1] === 10) yield '';
  }
  return { lines: committed ? lines() : undefined, parsedOffset: archived ? 0 : committed, trailing: bytes.toString('utf8', committed) };
}

export function replayAcpBytes(engine: string, bytes: Buffer, archived: boolean, entries: InboxEntry[], acked: number) {
  const parser = new AgyReplayParser({ engine });
  const { lines, ...tail } = acpByteLines(bytes, archived);
  if (lines) parser.feedLines(lines, entries, acked);
  return { parser, ...tail };
}

/** 在任意两条完整协议行间可暂停；尾行、取消偏移、正在执行的工具及其截断输出仍属于同一个解析器。 */
export async function preloadAcpBytes(engine: string, source: AsyncIterable<Buffer>, entries: InboxEntry[], acked: number, archived = false) {
  const parser = new AgyReplayParser({ engine });
  const carry: Buffer[] = [];
  let offset = 0, parsedOffset = 0, resumeAt = 0;
  function* lines(chunk: Buffer) {
    let start = resumeAt, count = 0;
    resumeAt = 0;
    for (let end; (end = chunk.indexOf(10, start)) !== -1;) {
      if (carry.length) {
        carry.push(chunk.subarray(start, end));
        yield Buffer.concat(carry).toString('utf8');
        carry.length = 0;
      } else yield chunk.toString('utf8', start, end);
      start = end + 1;
      parsedOffset = offset + start;
      // 单个读取块可能含数十万条短行。只在完整行后暂停，不能重置投递/取消游标。
      if (++count === 16_384 && start < chunk.length) { resumeAt = start; return; }
    }
    // 下一次 read 会复用 chunk，半个 UTF-8 字符也必须逐字节保留到行结束。
    if (start < chunk.length) carry.push(Buffer.from(chunk.subarray(start)));
    offset += chunk.length;
  }
  const reader = parser.feedSlices([], entries, acked, true);
  reader.next();
  for await (const bytes of source) {
    do {
      reader.next(lines(bytes));
      if (resumeAt) await nextTurn();
    } while (resumeAt);
  }
  if (archived && offset) {
    // 封存没有下一批增量；末尾即使没有换行也要提交，有换行则和 split('\n') 一样保留空行。
    reader.next([Buffer.concat(carry).toString('utf8')]);
    reader.next();
    return { parser, parsedOffset: 0, trailing: '' };
  }
  if (parsedOffset) reader.next();
  else reader.return();
  return { parser, parsedOffset, trailing: Buffer.concat(carry).toString('utf8') };
}

/** Replay ACP updates and prompt responses into the common cockpit round shape. */
export function parseAgySessionRounds(log: string, entries: InboxEntry[], acked: number): { rounds: SessionRound[]; pendingInputs: Array<{ seq: number; text: string; at: string; delivered: boolean }>; contextUsage?: SessionContextUsage; goal?: SessionGoalState } {
  const parser = createAgyReplayParser();
  if (log) parser.feedLines(log.split('\n'), entries, acked);
  else parser.applyEntries?.(entries, acked);
  const rounds = [...parser.stableRounds, ...parser.tailRounds(entries, acked)];
  const used = parser.usedKeys();
  const prompts = promptEntries(entries);
  return { rounds, pendingInputs: prompts.filter(prompt => !used.has(String(prompt.entry.seq))).map(({ entry, text }) => ({
    seq: entry.seq, text: entry.text ?? text, at: entry.at,
    delivered: entryDelivered(entry, acked), ...inputAttachments(entry), ...inputSkills(entry), ...inputActor(entry), ...inputClientId(entry),
  })), ...(parser.contextUsage ? { contextUsage: parser.contextUsage } : {}), ...(parser.goalState ? { goal: parser.goalState } : {}) };
}

/** Default top-level agy transcript locations used by `agy --conversation`. */
export function agyTranscriptPath(home: string, sessionId: string): string {
  return join(home, '.gemini', 'antigravity-cli', 'brain', sessionId, '.system_generated', 'logs', 'transcript_full.jsonl');
}

interface AgyTranscriptRecord {
  type?: unknown;
  created_at?: unknown;
  content?: unknown;
  tool_calls?: unknown;
  step_index?: unknown;
  status?: unknown;
  input_tokens?: unknown;
  cache_read_tokens?: unknown;
  output_tokens?: unknown;
}

function transcriptRecords(log: string): AgyTranscriptRecord[] {
  return log.split('\n').flatMap(line => {
    try {
      const record: unknown = JSON.parse(line);
      return record && typeof record === 'object' && !Array.isArray(record) ? [record as AgyTranscriptRecord] : [];
    } catch { return []; }
  });
}

function transcriptStep(record: AgyTranscriptRecord): number | undefined {
  return typeof record.step_index === 'number' && Number.isSafeInteger(record.step_index) && record.step_index >= 0 ? record.step_index : undefined;
}

/** agy timestamps have second precision; persisted step indices keep handoff boundaries exact. */
export function agyTranscriptLastStep(log: string): number {
  return transcriptRecords(log).reduce((last, record) => Math.max(last, transcriptStep(record) ?? -1), -1);
}

function transcriptUserText(content: unknown): string {
  if (typeof content !== 'string') return '';
  const match = /<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/.exec(content);
  return (match?.[1] ?? content).trim();
}

export interface AgyTranscriptRange {
  after?: string;
  before?: string;
  afterStep?: number;
  throughStep?: number;
}

/** Read the JSONL transcript written by top-level `agy --conversation`. */
export function parseAgyTranscriptRounds(log: string, range: AgyTranscriptRange = {}): SessionRound[] {
  const rounds: SessionRound[] = [];
  const afterMs = range.after ? Date.parse(range.after) : Number.NEGATIVE_INFINITY;
  const beforeMs = range.before ? Date.parse(range.before) : Number.POSITIVE_INFINITY;
  let current: SessionRound | undefined;
  let conclusionStep: SessionStep | undefined;
  let pendingTools: SessionStep[] = [];
  let toolIndex = 0;
  let currentOutTokens = 0;
  let currentPlannerMs = 0;
  let openPlannerStartMs: number | undefined;
  let openPlannerOutTokens = 0;
  let currentRequests: SingleRequestMetric[] = [];
  let turnStartMs: number | undefined;
  let turnEndMs: number | undefined;
  const finish = () => {
    if (!current) return;
    if (currentOutTokens > 0) current.outputTokens = currentOutTokens;
    if (turnStartMs !== undefined && turnEndMs !== undefined && turnEndMs > turnStartMs) {
      current.durationMs = turnEndMs - turnStartMs;
    }
    if (currentPlannerMs > 0) current.outputDurationMs = currentPlannerMs;
    const bestReq = selectSingleRequestMetric(currentRequests);
    if (bestReq) {
      current.lastRequestOutputTokens = bestReq.outputTokens;
      current.lastRequestDurationMs = bestReq.durationMs;
    }
    const conclusion = sessionConclusion(conclusionStep?.text ?? '');
    current.state = conclusion.state;
    current.conclusion = conclusion.text || undefined;
    if (conclusionStep) current.steps.splice(current.steps.indexOf(conclusionStep), 1);
    for (const step of current.steps) if (step.status === 'running') step.status = 'failed';
    current = undefined;
    conclusionStep = undefined;
    pendingTools = [];
    currentOutTokens = 0;
    currentPlannerMs = 0;
    openPlannerStartMs = undefined;
    openPlannerOutTokens = 0;
    currentRequests = [];
    turnStartMs = undefined;
    turnEndMs = undefined;
  };
  for (const record of transcriptRecords(log)) {
    const at = typeof record.created_at === 'string' ? record.created_at : '';
    const timestamp = Date.parse(at);
    const index = transcriptStep(record);
    const inWindow = Number.isFinite(timestamp)
      && (range.afterStep === undefined ? timestamp >= afterMs : index !== undefined && index > range.afterStep)
      && (range.throughStep === undefined ? timestamp < beforeMs : index !== undefined && index <= range.throughStep);
    const type = record.type;
    if (type === 'USER_INPUT') {
      // An excluded/untimed user record also ends the prior round. Its replies must
      // never be attached to an earlier terminal input that happened to be in range.
      finish();
      if (!inWindow) continue;
      const text = transcriptUserText(record.content);
      if (!text) continue;
      current = { number: rounds.length + 1, inputs: [{ seq: 1_000_000 + (index ?? rounds.length), text, at, delivered: true }], steps: [], state: 'running', source: 'terminal' };
      turnStartMs = timestamp;
      turnEndMs = timestamp;
      rounds.push(current);
      continue;
    }
    if (!current || !inWindow) continue;
    if (Number.isFinite(timestamp)) turnEndMs = Math.max(turnEndMs ?? timestamp, timestamp);
    if (type === 'PLANNER_RESPONSE') {
      const out = nonNegativeInt(record.output_tokens);
      if (out !== undefined) currentOutTokens += out;
      if (openPlannerStartMs !== undefined && Number.isFinite(timestamp) && timestamp > openPlannerStartMs) {
        const dur = timestamp - openPlannerStartMs;
        currentPlannerMs += dur;
        if (openPlannerOutTokens > 0) currentRequests.push({ outputTokens: openPlannerOutTokens, durationMs: dur });
      }
      openPlannerStartMs = Number.isFinite(timestamp) ? timestamp : undefined;
      openPlannerOutTokens = out ?? 0;
      const calls = Array.isArray(record.tool_calls) ? record.tool_calls.filter((call): call is Record<string, unknown> => Boolean(call && typeof call === 'object' && !Array.isArray(call))) : [];
      conclusionStep = undefined;
      if (typeof record.content === 'string' && record.content.trim()) {
        const cleaned = stripAgyGoalMarkers(record.content.trim());
        if (cleaned) {
          const step: SessionStep = { kind: 'text', id: `agy-terminal-text-${current.number}-${current.steps.length}`, name: '说明', text: cleaned };
          current.steps.push(step);
          if (!calls.length) conclusionStep = step;
        }
      }
      for (const call of calls) {
        const id = String(call.id ?? `agy-terminal-tool-${current.number}-${toolIndex++}`);
        const name = String(call.name ?? call.tool_name ?? '工具调用');
        const args = call.args ?? call.arguments ?? call.input;
        const step: SessionStep = { kind: stepKind({ kind: name }), id, name,
          ...(args && typeof args === 'object' && !Array.isArray(args) ? { input: args as Record<string, unknown> } : {}), status: 'running' };
        pendingTools.push(step); current.steps.push(step);
      }
    } else {
      if (openPlannerStartMs !== undefined && Number.isFinite(timestamp)) {
        if (timestamp > openPlannerStartMs) {
          const dur = timestamp - openPlannerStartMs;
          currentPlannerMs += dur;
          if (openPlannerOutTokens > 0) currentRequests.push({ outputTokens: openPlannerOutTokens, durationMs: dur });
        }
        openPlannerStartMs = undefined;
        openPlannerOutTokens = 0;
      }
      if (type === 'GENERIC' && typeof record.content === 'string') {
        const status = record.status === 'ERROR' || record.status === 'FAILED' || record.status === 'CANCELLED' ? 'failed' : 'ok';
        // The observed format has no call id. One outstanding call is unambiguous;
        // preserve a separate output step when several calls cannot be correlated.
        if (pendingTools.length === 1) {
          const tool = pendingTools.shift()!;
          tool.status = status;
          setStepOutput(tool, record.content);
        } else {
          const result: SessionStep = { kind: 'other', id: `agy-terminal-result-${current.number}-${current.steps.length}`, name: '工具结果', status };
          setStepOutput(result, record.content);
          current.steps.push(result);
        }
      }
    }
  }
  finish();
  return rounds;
}

/** 从 agy 原生 transcript_full.jsonl 读取指定范围内最近一次 PLANNER_RESPONSE 的上下文 token 占用。 */
export function parseAgyTranscriptContextUsage(log: string, range: AgyTranscriptRange = {}): SessionContextUsage | undefined {
  const afterMs = range.after ? Date.parse(range.after) : Number.NEGATIVE_INFINITY;
  const beforeMs = range.before ? Date.parse(range.before) : Number.POSITIVE_INFINITY;
  let usage: SessionContextUsage | undefined;
  for (const record of transcriptRecords(log)) {
    if (record.type !== 'PLANNER_RESPONSE') continue;
    const at = typeof record.created_at === 'string' ? record.created_at : '';
    const timestamp = Date.parse(at);
    const index = transcriptStep(record);
    const inWindow = Number.isFinite(timestamp)
      && (range.afterStep === undefined ? timestamp >= afterMs : index !== undefined && index > range.afterStep)
      && (range.throughStep === undefined ? timestamp < beforeMs : index !== undefined && index <= range.throughStep);
    if (!inWindow) continue;
    const input = nonNegativeInt(record.input_tokens);
    const cacheRead = nonNegativeInt(record.cache_read_tokens);
    const output = nonNegativeInt(record.output_tokens);
    const parts = [input, cacheRead, output].filter((v): v is number => v !== undefined);
    if (!parts.length) continue;
    const usedTokens = parts.reduce((sum, v) => sum + v, 0);
    if (usedTokens > 0) {
      usage = { usedTokens, source: 'acp', ...(at ? { updatedAt: at } : {}), ...promptCacheFields('exclusive', { input, cacheRead, output }) };
    }
  }
  return usage;
}

export interface AgyTranscriptRequestMetric {
  startMs: number;
  endMs?: number;
  outputTokens: number;
}

export interface AgyTranscriptTurnMetrics {
  inputAtMs: number;
  outputTokens: number;
  /** 本轮内已完成工具交接的各次 PLANNER_RESPONSE 模型生成耗时累计（毫秒，已剔除工具执行时长） */
  completedPlannerMs: number;
  /** 末次尚无后续工具事件的 PLANNER_RESPONSE 开始时间（毫秒），结合轮末 snapshot.at 可算出最后一步生成耗时 */
  lastOpenPlannerStartMs?: number;
  plannerCount: number;
  /** 本轮内每一次独立的 PLANNER_RESPONSE 请求明细（用于按单次请求测速） */
  requests: AgyTranscriptRequestMetric[];
}

/**
 * 从 agy 原生 transcript_full.jsonl 按 USER_INPUT 轮次聚合各轮的模型输出 token 与生成耗时。
 * agy 实测记录中 PLANNER_RESPONSE.created_at 为模型调用开始时间，紧随其后的非 PLANNER_RESPONSE（如 GENERIC）
 * created_at 为模型输出结束、开始执行工具的时间，因此两者差值可剔除工具耗时得到真实模型输出速度。
 */
export function parseAgyTranscriptTurnMetrics(log: string): AgyTranscriptTurnMetrics[] {
  const turns: AgyTranscriptTurnMetrics[] = [];
  let current: AgyTranscriptTurnMetrics | undefined;
  let openReq: AgyTranscriptRequestMetric | undefined;
  for (const record of transcriptRecords(log)) {
    const at = typeof record.created_at === 'string' ? record.created_at : '';
    const timestamp = Date.parse(at);
    if (!Number.isFinite(timestamp)) continue;
    if (record.type === 'USER_INPUT') {
      current = { inputAtMs: timestamp, outputTokens: 0, completedPlannerMs: 0, plannerCount: 0, requests: [] };
      openReq = undefined;
      turns.push(current);
      continue;
    }
    if (!current) continue;
    if (record.type === 'PLANNER_RESPONSE') {
      const out = nonNegativeInt(record.output_tokens);
      if (out !== undefined) current.outputTokens += out;
      if (current.lastOpenPlannerStartMs !== undefined && timestamp > current.lastOpenPlannerStartMs) {
        current.completedPlannerMs += timestamp - current.lastOpenPlannerStartMs;
        if (openReq) openReq.endMs = timestamp;
      }
      current.lastOpenPlannerStartMs = timestamp;
      current.plannerCount += 1;
      openReq = { startMs: timestamp, outputTokens: out ?? 0 };
      current.requests.push(openReq);
    } else if (current.lastOpenPlannerStartMs !== undefined) {
      if (timestamp > current.lastOpenPlannerStartMs) {
        current.completedPlannerMs += timestamp - current.lastOpenPlannerStartMs;
        if (openReq) openReq.endMs = timestamp;
      }
      current.lastOpenPlannerStartMs = undefined;
      openReq = undefined;
    }
  }
  return turns;
}

const AGY_BG_TASK_ID_RE = /Tool is running as a background task with task id:\s*(\S+)/;
const AGY_SYSTEM_SENDER_RE = /\bsender=([^\s]+)/;
const AGY_SYSTEM_TASK_ID_RE = /Task id "([^"]+)"/;
const AGY_TASK_DONE_RE = /finished with result:|was canceled|was cancelled|terminated|exited|failed|completed/i;
const AGY_BG_TASK_SENDER_RE = /\/task-\d+$/;
const AGY_ASYNC_TOOL_NAMES = new Set(['invoke_subagent', 'schedule', 'run_workflow']);

function isDaemonToolCall(call: Record<string, unknown>): boolean {
  const rawArgs = call.args ?? call.arguments ?? call.input;
  if (!rawArgs || typeof rawArgs !== 'object' || Array.isArray(rawArgs)) return false;
  const val = (rawArgs as Record<string, unknown>).IsDaemon;
  return val === true || val === 'true';
}

function normalizeTranscriptCompare(text: string): string {
  return text
    .split('\n')
    .filter(line => !API_RETRY_WARNING_LINE.test(line.trim()))
    .join('\n')
    .replace(/\r\n/g, '\n')
    .trim();
}

/**
 * 判断 agy 原生 transcript_full.jsonl 的最新一轮是否已经彻底空闲（无未完成工具、无在跑后台任务，且末条记录为已落定的无工具回复）。
 * 用于在 post-end_turn 后台唤醒结束后，即使模型忘记写 `状态：完成` / `状态：等你回答` 也能收敛到 `waiting`，避免会话永远空转。
 */
export function isAgyTranscriptTurnIdle(log: string, expectedTrailingText?: string): boolean {
  const records = transcriptRecords(log);
  if (!records.length) return false;
  const last = records.at(-1)!;
  if (last.type !== 'PLANNER_RESPONSE' || last.status !== 'DONE') return false;
  const lastCalls = Array.isArray(last.tool_calls) ? last.tool_calls : [];
  if (lastCalls.length > 0) return false;
  const lastContent = typeof last.content === 'string' ? normalizeTranscriptCompare(last.content) : '';
  if (!lastContent) return false;
  if (expectedTrailingText !== undefined) {
    const expected = normalizeTranscriptCompare(expectedTrailingText);
    if (!expected || (lastContent !== expected && !expected.endsWith(lastContent) && !lastContent.endsWith(expected))) {
      return false;
    }
  }
  let startIdx = 0;
  for (let i = records.length - 1; i >= 0; i--) {
    if (records[i].type === 'USER_INPUT') { startIdx = i + 1; break; }
  }
  const activeBgTasks = new Set<string>();
  const daemonBgTasks = new Set<string>();
  const pendingDaemonFlags: boolean[] = [];
  let unnamedRunning = 0;
  let pendingAsyncCalls = 0;
  for (let i = startIdx; i < records.length; i++) {
    const rec = records[i];
    const content = typeof rec.content === 'string' ? rec.content : '';
    if (rec.type === 'PLANNER_RESPONSE' && Array.isArray(rec.tool_calls)) {
      pendingDaemonFlags.length = 0;
      for (const call of rec.tool_calls) {
        if (!call || typeof call !== 'object' || Array.isArray(call)) continue;
        const callObj = call as Record<string, unknown>;
        const name = String(callObj.name ?? callObj.tool_name ?? '');
        const daemon = isDaemonToolCall(callObj);
        pendingDaemonFlags.push(daemon);
        if (AGY_ASYNC_TOOL_NAMES.has(name) && !daemon) pendingAsyncCalls++;
      }
    } else if (rec.type === 'GENERIC') {
      const isDaemon = pendingDaemonFlags.length ? pendingDaemonFlags.shift()! : false;
      if (rec.status === 'RUNNING') {
        const match = AGY_BG_TASK_ID_RE.exec(content);
        if (isDaemon) {
          if (match?.[1]) daemonBgTasks.add(match[1]);
        } else if (match?.[1]) {
          activeBgTasks.add(match[1]);
        } else {
          unnamedRunning++;
        }
      } else if (rec.status === 'DONE') {
        if (/No background tasks are currently running/i.test(content)) {
          activeBgTasks.clear();
          unnamedRunning = 0;
        } else if (activeBgTasks.size && /killed|canceled|cancelled|stopped|terminated/i.test(content)) {
          for (const id of [...activeBgTasks]) {
            if (content.includes(id) || content.includes(id.split('/').pop() ?? id)) activeBgTasks.delete(id);
          }
        }
      }
    } else if (rec.type === 'SYSTEM_MESSAGE') {
      const sender = AGY_SYSTEM_SENDER_RE.exec(content)?.[1];
      const taskId = AGY_SYSTEM_TASK_ID_RE.exec(content)?.[1];
      const done = AGY_TASK_DONE_RE.test(content);
      const isBgTaskMessage = Boolean(
        taskId
        || (sender && (activeBgTasks.has(sender) || daemonBgTasks.has(sender) || AGY_BG_TASK_SENDER_RE.test(sender))),
      );
      let matchedBg = false;
      if (done) {
        for (const candidate of [taskId, sender]) {
          if (candidate && activeBgTasks.delete(candidate)) matchedBg = true;
          if (candidate) daemonBgTasks.delete(candidate);
        }
        if (!matchedBg && unnamedRunning > 0 && isBgTaskMessage) {
          unnamedRunning--;
          matchedBg = true;
        }
      }
      if (!matchedBg && !isBgTaskMessage && pendingAsyncCalls > 0 && (sender || /subagent|timer|schedule|workflow/i.test(content))) {
        pendingAsyncCalls--;
      }
    }
  }
  return activeBgTasks.size === 0 && unnamedRunning === 0 && pendingAsyncCalls <= 0;
}

/**
 * 若一个已重开的 agy post-end_turn 唤醒轮次已输出尾段正文且原生 transcript 证明所有后台任务都已结束，
 * 返回收敛后的轮次副本（不修改入参）；否则返回 undefined。
 */
export function settleAgyIdleWakeupRound(round: SessionRound, transcriptLog: string): SessionRound | undefined {
  if (round.state !== 'running') return undefined;
  const cloned = cloneSessionRound(round);
  separateAgyRetryWarnings(cloned);
  const conclusionIndex = findTrailingConclusionIndex(cloned.steps);
  if (conclusionIndex < 0) return undefined;
  const lastText = cloned.steps[conclusionIndex];
  if (!isAgyTranscriptTurnIdle(transcriptLog, lastText.text ?? '')) return undefined;
  const conclusion = sessionConclusion(lastText.text ?? '');
  cloned.state = conclusion.state;
  cloned.conclusion = conclusion.text || undefined;
  cloned.steps.splice(conclusionIndex, 1);
  clearStaleRunningSteps(cloned.steps);
  return cloned;
}
