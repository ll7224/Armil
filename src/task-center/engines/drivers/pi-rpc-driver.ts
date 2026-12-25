/**
 * Pi / OMP 原生 JSONL `--mode rpc` 协议驱动、增量回放解析器与握手探针（MA-02）。
 *
 * 直接对接 `@mariozechner/pi-coding-agent` (`pi --mode rpc`) 与 `@oh-my-pi/omp` (`omp --mode rpc`)，
 * 零外部 ACP 桥接，完整复用 Armil 的 `AttemptInbox` + `agent-os-relay` 崩溃可恢复控制目录。
 */
import { spawn } from 'node:child_process';
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ApprovalAnswers, ApprovalQuestion, ApprovalRequest, AttemptInbox, InboxEntry, InlineImage, TurnSignal } from '../../live-input.js';
import { inlineImages, publicAttachment, type DeliveredAttachment } from '../../attachments.js';
import {
  buildRoundError,
  cloneSessionRound,
  entryDelivered,
  inputActor,
  inputAttachments,
  inputClientId,
  inputSkills,
  mergeSessionContextUsage,
  nonNegativeInt,
  positiveInt,
  promptCacheFields,
  publicSessionError,
  recordModelReport,
  rpcErrorText,
  redactSessionSecrets,
  sessionConclusion,
  syncRoundInputDelivery,
  type IncrementalReplayParser,
  type SessionContextUsage,
  type SessionRound,
  type SessionStep,
  type SessionStepKind,
} from '../../session.js';
import type { UnifiedCockpitPermissionMode } from '../../permission.js';
import { coerceStoredPermissionMode } from '../../permission.js';
import type { DriverHandshakeResult } from '../types.js';

export const PI_RPC_STATE_FILE = 'pi-rpc.json';
export const PI_THINKING_LEVELS = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh'] as const;

export interface PiModelOption {
  value: string;
  name?: string;
  provider?: string;
  reasoning?: boolean;
  contextWindow?: number;
}

export interface PiRpcState {
  engine: string;
  isDelegationChild?: boolean;
  cwd: string;
  permissionMode: UnifiedCockpitPermissionMode;
  requestedModel?: string;
  initialModel?: string;
  resetModelToDefault?: boolean;
  defaultModelHint?: string;
  model?: string;
  modelProvider?: string;
  modelOptions?: PiModelOption[];
  modelError?: string;
  modelErrorSeq?: number;
  modelSettledSeq?: number;
  requestedEffort?: string;
  initialEffort?: string;
  resetEffortToDefault?: boolean;
  defaultEffortHint?: string;
  effort?: string;
  effortOptions?: string[];
  effortError?: string;
  effortErrorSeq?: number;
  effortSettledSeq?: number;
  sessionId?: string;
  sessionFile?: string;
  resumeSessionFile?: string;
  promptText?: string;
  promptLabel?: string;
  promptInputId?: string;
  promptClientMessageId?: string;
  promptAttachments?: DeliveredAttachment[];
  promptSkills?: Array<{ name: string; displayName?: string; scope?: string }>;
  wakeupPromptText?: string;
  wakeupPromptLabel?: string;
  wakeupPromptInputId?: string;
  wakeupPromptClientMessageId?: string;
  wakeupPromptAttachments?: DeliveredAttachment[];
  wakeupPromptSkills?: Array<{ name: string; displayName?: string; scope?: string }>;
  wakeupPromptActor?: string;
  wakeupPromptKind?: 'prompt' | 'command';
  wakeupPromptCommandName?: string;
  availableCommands?: Array<{ name: string; description?: string; argumentHint?: string }>;
  contextUsage?: SessionContextUsage;
  contextWindowTokens?: number;
  ready?: boolean;
  failure?: string;
}

interface PiEvent {
  type?: string;
  id?: string | number;
  command?: string;
  success?: boolean;
  error?: string;
  data?: Record<string, unknown>;
  message?: string | Record<string, unknown>;
  messages?: unknown[];
  assistantMessageEvent?: Record<string, unknown>;
  toolCallId?: string;
  toolName?: string;
  args?: Record<string, unknown>;
  partialResult?: unknown;
  result?: unknown;
  isError?: boolean;
  method?: string;
  title?: string;
  options?: unknown;
  placeholder?: string;
  prefill?: string;
  toolCall?: Record<string, unknown>;
  params?: Record<string, unknown>;
}

function parsePiLine(line: string): PiEvent | undefined {
  if (!line.startsWith('{')) return undefined;
  try {
    const parsed = JSON.parse(line);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as PiEvent : undefined;
  } catch {
    return undefined;
  }
}

export function piCommandId(seq: number): string {
  return `pi-${seq}`;
}

export function parsePiCommandSeq(id: unknown): number | undefined {
  if (typeof id === 'number' && Number.isSafeInteger(id)) return id;
  if (typeof id !== 'string') return undefined;
  const trimmed = id.trim();
  const m = /^(?:pi-)?(\d+)$/.exec(trimmed);
  if (!m) return undefined;
  const seq = Number(m[1]);
  return Number.isSafeInteger(seq) ? seq : undefined;
}

export function piRequestLine(seq: number, type: string, params: Record<string, unknown> = {}): string {
  return JSON.stringify({ id: piCommandId(seq), type, ...params });
}

export function piPromptLine(
  seq: number,
  message: string,
  images: readonly InlineImage[] = [],
  streamingBehavior?: 'steer' | 'followUp',
): string {
  return piRequestLine(seq, 'prompt', {
    message,
    ...(images.length
      ? { images: images.map(img => ({ type: 'image', data: img.data, mimeType: img.mediaType })) }
      : {}),
    ...(streamingBehavior ? { streamingBehavior } : {}),
  });
}

export function piAbortLine(seq: number): string {
  return piRequestLine(seq, 'abort');
}

export function splitPiModelSpec(
  rawModel: string,
  knownOptions?: readonly PiModelOption[],
): { provider?: string; modelId: string } {
  const clean = rawModel.trim();
  const exact = knownOptions?.find(opt => opt.value === clean);
  if (exact) {
    if (exact.provider) {
      const prefix = `${exact.provider}/`;
      return {
        provider: exact.provider,
        modelId: clean.startsWith(prefix) ? clean.slice(prefix.length) : clean,
      };
    }
    return { modelId: clean };
  }
  const slash = clean.indexOf('/');
  if (slash > 0 && slash < clean.length - 1) {
    return { provider: clean.slice(0, slash), modelId: clean.slice(slash + 1) };
  }
  const bySuffix = knownOptions?.find(opt => {
    const idx = opt.value.indexOf('/');
    return idx >= 0 && opt.value.slice(idx + 1) === clean;
  });
  if (bySuffix?.provider) {
    return { provider: bySuffix.provider, modelId: clean };
  }
  return { modelId: clean };
}

export function piSetModelLine(
  seq: number,
  model: string,
  knownOptions?: readonly PiModelOption[],
): string {
  const { provider, modelId } = splitPiModelSpec(model, knownOptions);
  return piRequestLine(seq, 'set_model', {
    ...(provider ? { provider } : {}),
    modelId,
  });
}

export function piSetThinkingLevelLine(seq: number, level: string): string {
  return piRequestLine(seq, 'set_thinking_level', { level });
}

export function piSwitchSessionLine(seq: number, sessionPath: string): string {
  return piRequestLine(seq, 'switch_session', { sessionPath });
}

const PI_UI_ID_RE = /^[A-Za-z0-9_.:-]{1,120}$/;

/** 从 Pi / OMP `extension_ui_request` 提取需要宿主确认的权限/交互请求。 */
export function piPermissionRequest(line: string): Omit<ApprovalRequest, 'at'> | undefined {
  const evt = parsePiLine(line);
  if (evt?.type !== 'extension_ui_request' || evt.id === undefined) return undefined;
  const method = typeof evt.method === 'string' ? evt.method : 'confirm';
  // notify / setStatus / setWidget / setTitle / set_editor_text 属于纯展示事件，不需要阻塞审批
  if (!['confirm', 'select', 'input', 'editor'].includes(method)) return undefined;
  const id = String(evt.id);
  if (!PI_UI_ID_RE.test(id)) return undefined;
  const toolCall = (evt.toolCall && typeof evt.toolCall === 'object' ? evt.toolCall : {}) as Record<string, unknown>;
  const rawInput = toolCall.rawInput ?? toolCall.input ?? evt.params;
  const input: Record<string, unknown> = rawInput && typeof rawInput === 'object' && !Array.isArray(rawInput)
    ? { ...(rawInput as Record<string, unknown>) }
    : {};
  if (typeof evt.message === 'string' && evt.message.trim() && !input.message) {
    input.message = evt.message.trim();
  }
  if (typeof evt.title === 'string' && evt.title.trim() && !input.title) {
    input.title = evt.title.trim();
  }
  const options = Array.isArray(evt.options) ? evt.options : [];
  const toolName = typeof toolCall.title === 'string' && toolCall.title.trim()
    ? toolCall.title.trim()
    : typeof toolCall.name === 'string' && toolCall.name.trim()
      ? toolCall.name.trim()
      : typeof evt.title === 'string' && evt.title.trim()
        ? evt.title.trim()
        : 'Pi 工具确认';
  if (method === 'select' || method === 'input' || method === 'editor') {
    const header = typeof evt.title === 'string' && evt.title.trim() ? evt.title.trim() : toolName;
    const questionText = typeof evt.message === 'string' && evt.message.trim()
      ? evt.message.trim()
      : (typeof evt.placeholder === 'string' && evt.placeholder.trim() ? evt.placeholder.trim() : header);
    const normalizedOptions = method === 'select'
      ? options
          .map(opt => {
            if (typeof opt === 'string') return { label: opt, description: '' };
            if (opt && typeof opt === 'object') {
              const obj = opt as Record<string, unknown>;
              const label = typeof obj.label === 'string' && obj.label.trim()
                ? obj.label.trim()
                : typeof obj.value === 'string' && obj.value.trim()
                  ? obj.value.trim()
                  : '';
              const description = typeof obj.description === 'string' ? obj.description : '';
              return label ? { label, description } : undefined;
            }
            return undefined;
          })
          .filter((item): item is { label: string; description: string } => Boolean(item))
      : undefined;
    const question: ApprovalQuestion = {
      id: 'value',
      header,
      question: questionText,
      ...(normalizedOptions?.length ? { options: normalizedOptions } : {}),
      ...(method !== 'select' ? { isOther: true } : {}),
    };
    input.questions = [question];
  }
  return {
    id,
    rpcId: evt.id,
    method: `pi:${method}`,
    tool: toolName,
    ...(typeof toolCall.name === 'string' ? { toolKind: toolCall.name } : {}),
    input,
    options,
  };
}

/** 生成写回 Pi / OMP stdin 的 `extension_ui_response` 行。 */
export function piApprovalLine(
  request: Pick<ApprovalRequest, 'id' | 'rpcId' | 'method' | 'options'>,
  allow: boolean,
  message: string,
  answers?: ApprovalAnswers,
): string {
  const id = String(request.rpcId ?? request.id);
  const method = (request.method ?? 'pi:confirm').replace(/^pi:/, '');
  const answeredValue = answers?.value?.[0] ?? Object.values(answers ?? {}).flat()[0];
  if (method === 'select') {
    const options = Array.isArray(request.options) ? request.options : [];
    const resolveSelectValue = (preferred?: string): string | undefined => {
      if (preferred !== undefined) {
        for (const opt of options) {
          if (typeof opt === 'string' && opt === preferred) return opt;
          if (opt && typeof opt === 'object') {
            const obj = opt as Record<string, unknown>;
            if (obj.value === preferred || obj.label === preferred) {
              return typeof obj.value === 'string' ? obj.value : typeof obj.label === 'string' ? obj.label : preferred;
            }
          }
        }
        return preferred;
      }
      const first = options[0];
      return typeof first === 'string'
        ? first
        : (first && typeof first === 'object' && typeof (first as Record<string, unknown>).value === 'string'
          ? String((first as Record<string, unknown>).value)
          : (first && typeof first === 'object' && typeof (first as Record<string, unknown>).label === 'string'
            ? String((first as Record<string, unknown>).label)
            : undefined));
    };
    const selectedValue = resolveSelectValue(answeredValue ?? (message.trim() ? message.trim() : undefined));
    return JSON.stringify({
      type: 'extension_ui_response',
      id,
      ...(allow && selectedValue !== undefined ? { value: selectedValue } : { cancelled: true }),
    });
  }
  if (method === 'input' || method === 'editor') {
    return JSON.stringify({
      type: 'extension_ui_response',
      id,
      ...(allow ? { value: answeredValue ?? message ?? '' } : { cancelled: true }),
    });
  }
  return JSON.stringify({
    type: 'extension_ui_response',
    id,
    confirmed: allow,
    ...(allow ? {} : { cancelled: true }),
  });
}

export function piTurnSignal(line: string): TurnSignal | undefined {
  const evt = parsePiLine(line);
  if (!evt) return undefined;
  if (evt.type === 'agent_start' || evt.type === 'turn_start') return 'turn-start';
  if (evt.type === 'agent_end') {
    const msgs = Array.isArray(evt.messages) ? evt.messages : [];
    const lastAssistant = [...msgs].reverse().find(
      m => m && typeof m === 'object' && (m as Record<string, unknown>).role === 'assistant',
    ) as Record<string, unknown> | undefined;
    const stopReason = typeof lastAssistant?.stopReason === 'string' ? lastAssistant.stopReason : '';
    if (stopReason === 'aborted' || stopReason === 'cancelled') return 'turn-interrupted';
    if (stopReason === 'error') return 'turn-error';
    return 'turn-ok';
  }
  if (evt.type === 'response' && evt.command === 'prompt' && evt.success === false) {
    return 'turn-error';
  }
  return undefined;
}

function normalizePiModelOption(raw: unknown): PiModelOption | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const obj = raw as Record<string, unknown>;
  const id = typeof obj.id === 'string' ? obj.id.trim() : typeof obj.modelId === 'string' ? obj.modelId.trim() : '';
  if (!id) return undefined;
  const provider = typeof obj.provider === 'string' && obj.provider.trim() ? obj.provider.trim() : undefined;
  const value = provider && !id.startsWith(`${provider}/`) ? `${provider}/${id}` : id;
  const name = typeof obj.name === 'string' && obj.name.trim() ? obj.name.trim() : undefined;
  const reasoning = typeof obj.reasoning === 'boolean' ? obj.reasoning : undefined;
  const contextWindow = positiveInt(obj.contextWindow ?? obj.context_window);
  return {
    value,
    ...(name ? { name } : {}),
    ...(provider ? { provider } : {}),
    ...(reasoning !== undefined ? { reasoning } : {}),
    ...(contextWindow ? { contextWindow } : {}),
  };
}

function parsePiUsage(raw: unknown, contextWindowFallback?: number): SessionContextUsage | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const obj = raw as Record<string, unknown>;
  const input = nonNegativeInt(obj.input ?? obj.inputTokens ?? obj.input_tokens);
  const output = nonNegativeInt(obj.output ?? obj.outputTokens ?? obj.output_tokens);
  const cacheRead = nonNegativeInt(obj.cacheRead ?? obj.cache_read ?? obj.cachedReadTokens);
  const cacheWrite = nonNegativeInt(obj.cacheWrite ?? obj.cache_write ?? obj.cachedWriteTokens);
  const size = positiveInt(obj.contextWindow ?? obj.contextWindowTokens ?? obj.size ?? contextWindowFallback);
  const total = nonNegativeInt(obj.totalTokens ?? obj.total_tokens);
  const cache = promptCacheFields('exclusive', { input, cacheRead, cacheWrite, output });
  const used = total ?? (
    [input, cacheRead, cacheWrite, output].some(v => v !== undefined)
      ? (input ?? 0) + (cacheRead ?? 0) + (cacheWrite ?? 0) + (output ?? 0)
      : undefined
  );
  if (used === undefined || used <= 0) return undefined;
  return {
    usedTokens: used,
    ...(size ? { contextWindowTokens: size } : {}),
    source: 'pi-rpc',
    ...cache,
  };
}

function piStepKind(toolName: string): SessionStepKind {
  const lower = toolName.toLowerCase();
  if (lower.includes('read') || lower === 'ls' || lower === 'cat') return 'read';
  if (lower.includes('grep') || lower.includes('find') || lower.includes('search') || lower.includes('glob')) return 'search';
  if (lower.includes('edit') || lower.includes('write') || lower.includes('patch') || lower.includes('delete')) return 'edit';
  if (lower.includes('bash') || lower.includes('exec') || lower.includes('shell') || lower.includes('run') || lower.includes('command')) return 'command';
  return 'other';
}

function extractPiContentText(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value === 'string') return value.trim() ? value : undefined;
  if (Array.isArray(value)) {
    const parts = value.map(extractPiContentText).filter((v): v is string => Boolean(v));
    const joined = parts.join('\n').trim();
    return joined || undefined;
  }
  if (typeof value === 'object') {
    const obj = value as Record<string, unknown>;
    if (obj.type === 'text' && typeof obj.text === 'string') return obj.text.trim() ? obj.text : undefined;
    if (Array.isArray(obj.content)) return extractPiContentText(obj.content);
    if (typeof obj.output === 'string') return obj.output.trim() ? obj.output : undefined;
    if (typeof obj.text === 'string') return obj.text.trim() ? obj.text : undefined;
    const serialized = JSON.stringify(value, null, 2);
    return serialized.trim() ? serialized : undefined;
  }
  return String(value).trim() || undefined;
}

export function readPiRpcState(controlDir: string): PiRpcState | undefined {
  try {
    return JSON.parse(readFileSync(join(controlDir, PI_RPC_STATE_FILE), 'utf8')) as PiRpcState;
  } catch {
    return undefined;
  }
}

/**
 * 驱动 Pi / OMP `--mode rpc` 启动握手与运行时配置同步。
 * 与 `AgyDriver` 一样基于控制目录 inbox + 原子状态文件，核心重启后重放日志零重复发包。
 */
export class PiRpcDriver {
  private state: PiRpcState;
  private readonly file: string;

  constructor(private readonly inbox: AttemptInbox, controlDir: string, initial: PiRpcState) {
    this.file = join(controlDir, PI_RPC_STATE_FILE);
    const stored = readPiRpcState(controlDir);
    this.state = stored
      ? { ...stored, permissionMode: coerceStoredPermissionMode(stored.permissionMode) }
      : { ...initial, permissionMode: coerceStoredPermissionMode(initial.permissionMode) };
    if (this.state.defaultModelHint && !this.state.initialModel) {
      this.state.initialModel = this.state.defaultModelHint;
    }
    if (!existsSync(this.file)) this.save(this.state);
  }

  snapshot(): PiRpcState {
    return { ...this.state };
  }

  fatal(): string | undefined {
    return this.state.failure;
  }

  start(): void {
    this.queueOnce('get_state');
  }

  line(text: string): void {
    const evt = parsePiLine(text);
    if (!evt) return;

    if (evt.type === 'message_end' && evt.message && typeof evt.message === 'object') {
      const msg = evt.message as Record<string, unknown>;
      if (msg.role === 'assistant') {
        const usage = parsePiUsage(msg.usage, this.state.contextWindowTokens);
        if (usage) {
          this.state.contextUsage = mergeSessionContextUsage(this.state.contextUsage, {
            ...usage,
            updatedAt: new Date().toISOString(),
          });
          this.save(this.state);
        }
      }
      return;
    }

    if (evt.type !== 'response') return;
    const seq = parsePiCommandSeq(evt.id);
    const entry = seq !== undefined ? this.inbox.entries().find(candidate => candidate.seq === seq) : undefined;
    const command = evt.command ?? entry?.method;
    if (!command) return;

    if (command === 'set_model') {
      const entrySeq = entry?.seq ?? seq ?? 0;
      if (!evt.success) {
        this.state.modelError = redactSessionSecrets(String(evt.error ?? `${this.state.engine} 拒绝切换该模型`));
        this.state.modelErrorSeq = entrySeq;
        this.state.modelSettledSeq = entrySeq;
        this.state.requestedModel = this.state.model ?? this.state.initialModel ?? 'default';
      } else {
        const resolved = this.extractModelFromData(evt.data) ?? (typeof entry?.text === 'string' && entry.text.trim() ? entry.text.trim() : undefined);
        if (resolved) this.state.model = resolved;
        if (typeof evt.data?.provider === 'string' && evt.data.provider.trim()) {
          this.state.modelProvider = evt.data.provider.trim();
        }
        const cw = positiveInt(evt.data?.contextWindow ?? (evt.data?.model as Record<string, unknown> | undefined)?.contextWindow);
        if (cw) this.state.contextWindowTokens = cw;
        delete this.state.modelError;
        delete this.state.modelErrorSeq;
        this.state.modelSettledSeq = entrySeq;
      }
      if (!this.state.ready) this.applyInitialEffortOrReady();
      this.save(this.state);
      return;
    }

    if (command === 'set_thinking_level') {
      const entrySeq = entry?.seq ?? seq ?? 0;
      if (!evt.success) {
        this.state.effortError = redactSessionSecrets(String(evt.error ?? `${this.state.engine} 拒绝切换思考强度`));
        this.state.effortErrorSeq = entrySeq;
        this.state.effortSettledSeq = entrySeq;
        this.state.requestedEffort = this.state.effort ?? this.state.initialEffort ?? 'default';
      } else {
        const level = typeof evt.data?.thinkingLevel === 'string'
          ? evt.data.thinkingLevel.trim().toLowerCase()
          : typeof entry?.text === 'string' && entry.text.trim()
            ? entry.text.trim().toLowerCase()
            : undefined;
        if (level) this.state.effort = level;
        delete this.state.effortError;
        delete this.state.effortErrorSeq;
        this.state.effortSettledSeq = entrySeq;
      }
      if (!this.state.ready) this.markReady();
      this.save(this.state);
      return;
    }

    if (command === 'prompt') {
      // 单轮 prompt 错误只收尾该轮，不关停存活的 RPC 进程
      return;
    }

    if (command === 'get_state') {
      if (!evt.success) {
        this.fail(`get_state 失败：${evt.error ?? '未知错误'}`);
        return;
      }
      const data = evt.data ?? {};
      const sid = typeof data.sessionId === 'string' && data.sessionId.trim()
        ? data.sessionId.trim()
        : typeof data.sessionFile === 'string' && data.sessionFile.trim()
          ? data.sessionFile.trim()
          : `pi-${Date.now().toString(36)}`;
      this.state.sessionId = sid;
      if (typeof data.sessionFile === 'string' && data.sessionFile.trim()) {
        this.state.sessionFile = data.sessionFile.trim();
      }
      const currentModel = this.extractModelFromData(data);
      if (currentModel) {
        this.state.model = currentModel;
        if (!this.state.initialModel && !this.state.resumeSessionFile && !this.state.defaultModelHint) {
          this.state.initialModel = currentModel;
        }
      }
      const modelObj = data.model && typeof data.model === 'object' ? data.model as Record<string, unknown> : undefined;
      if (typeof modelObj?.provider === 'string' && modelObj.provider.trim()) {
        this.state.modelProvider = modelObj.provider.trim();
      }
      const cw = positiveInt(modelObj?.contextWindow ?? data.contextWindow);
      if (cw) this.state.contextWindowTokens = cw;
      if (typeof data.thinkingLevel === 'string' && data.thinkingLevel.trim()) {
        const cleanEffort = data.thinkingLevel.trim().toLowerCase();
        this.state.effort = cleanEffort;
        if (!this.state.initialEffort && !this.state.resumeSessionFile && !this.state.defaultEffortHint) {
          this.state.initialEffort = cleanEffort;
        }
        if (!this.state.effortOptions?.length) {
          this.state.effortOptions = [...PI_THINKING_LEVELS];
        }
      }
      this.queueOnce('get_available_models');
      this.save(this.state);
      return;
    }

    if (command === 'get_available_models') {
      if (evt.success && Array.isArray(evt.data?.models)) {
        const parsed = evt.data.models
          .map(normalizePiModelOption)
          .filter((item): item is PiModelOption => Boolean(item));
        if (parsed.length) {
          this.state.modelOptions = parsed;
          const activeOpt = parsed.find(m => m.value === this.state.model);
          if (activeOpt?.contextWindow && !this.state.contextWindowTokens) {
            this.state.contextWindowTokens = activeOpt.contextWindow;
          }
          if (parsed.some(m => m.reasoning !== false) && !this.state.effortOptions?.length) {
            this.state.effortOptions = [...PI_THINKING_LEVELS];
          }
        }
      }
      if (this.state.resumeSessionFile && this.state.resumeSessionFile !== this.state.sessionFile) {
        this.queueOnce('switch_session', { sessionPath: this.state.resumeSessionFile });
      } else {
        this.applyInitialModelOrEffort();
      }
      this.save(this.state);
      return;
    }

    if (command === 'switch_session') {
      if (!evt.success) {
        this.fail(`switch_session 失败：${evt.error ?? '无法加载原 Pi 会话文件'}`);
        return;
      }
      if (typeof evt.data?.sessionId === 'string' && evt.data.sessionId.trim()) {
        this.state.sessionId = evt.data.sessionId.trim();
      }
      if (typeof evt.data?.sessionFile === 'string' && evt.data.sessionFile.trim()) {
        this.state.sessionFile = evt.data.sessionFile.trim();
      } else if (this.state.resumeSessionFile) {
        this.state.sessionFile = this.state.resumeSessionFile;
      }
      this.applyInitialModelOrEffort();
      this.save(this.state);
    }
  }

  private extractModelFromData(data?: Record<string, unknown>): string | undefined {
    if (!data) return undefined;
    const rawModel = data.model;
    if (typeof rawModel === 'string' && rawModel.trim()) return rawModel.trim();
    if (rawModel && typeof rawModel === 'object') {
      const opt = normalizePiModelOption(rawModel);
      if (opt) return opt.value;
    }
    if (typeof data.modelId === 'string' && data.modelId.trim()) {
      const provider = typeof data.provider === 'string' && data.provider.trim() ? data.provider.trim() : undefined;
      return provider && !data.modelId.startsWith(`${provider}/`) ? `${provider}/${data.modelId.trim()}` : data.modelId.trim();
    }
    return undefined;
  }

  private applyInitialModelOrEffort(): void {
    const requested = this.state.requestedModel?.trim();
    const isExplicit = Boolean(requested && requested !== 'default');
    let target: string | undefined;
    if (isExplicit) {
      target = requested;
    } else if (this.state.resetModelToDefault) {
      target = this.state.defaultModelHint?.trim() || this.state.modelOptions?.[0]?.value;
    }
    if (!target || target === this.state.model) {
      this.applyInitialEffortOrReady();
      return;
    }
    const { provider, modelId } = splitPiModelSpec(target, this.state.modelOptions);
    this.queueOnce('set_model', { ...(provider ? { provider } : {}), modelId }, target);
  }

  private applyInitialEffortOrReady(): void {
    const requested = this.state.requestedEffort?.trim().toLowerCase();
    const isExplicit = Boolean(requested && requested !== 'default');
    let target: string | undefined;
    if (isExplicit) {
      target = requested;
    } else if (this.state.resetEffortToDefault) {
      target = this.state.defaultEffortHint?.trim().toLowerCase() || this.state.initialEffort;
    }
    if (!target || target === this.state.effort) {
      this.markReady();
      return;
    }
    this.queueOnce('set_thinking_level', { level: target }, target);
  }

  private markReady(): void {
    this.state.ready = true;
    this.queueInitialPrompt();
  }

  private queueInitialPrompt(): void {
    if (!this.state.sessionId) return;
    const request = this.state.isDelegationChild ? { requestedModel: this.state.requestedModel ?? 'default', requestedEffort: this.state.requestedEffort } : {};
    if (this.state.resumeSessionFile) {
      if (!this.state.wakeupPromptText) return;
      if (this.inbox.entries().some(entry => entry.method === 'prompt')) return;
      const actor = this.state.wakeupPromptActor ?? 'admin';
      const attachments = this.state.wakeupPromptAttachments ?? [];
      const skills = this.state.wakeupPromptSkills ?? [];
      this.inbox.send(
        seq => piPromptLine(seq, this.state.wakeupPromptText!, inlineImages(attachments)),
        {
          actor,
          kind: this.state.wakeupPromptKind === 'command' ? 'command' : 'prompt',
          ...(this.state.wakeupPromptCommandName ? { commandName: this.state.wakeupPromptCommandName } : {}),
          method: 'prompt',
          ...request,
          text: this.state.wakeupPromptLabel ?? this.state.wakeupPromptText,
          ...(attachments.length ? { attachments: attachments.map(publicAttachment) } : {}),
          ...(skills.length ? { skills } : {}),
          ...(this.state.wakeupPromptClientMessageId ? { clientMessageId: this.state.wakeupPromptClientMessageId } : {}),
        },
      );
      return;
    }
    if (!this.state.promptText) return;
    if (this.inbox.entries().some(entry => entry.kind === 'prompt' && entry.method === 'prompt')) return;
    const attachments = this.state.promptAttachments ?? [];
    const skills = this.state.promptSkills ?? [];
    this.inbox.send(
      seq => piPromptLine(seq, this.state.promptText!, inlineImages(attachments)),
      {
        actor: 'admin',
        kind: 'prompt',
        method: 'prompt',
        ...request,
        text: this.state.promptLabel ?? this.state.promptText,
        ...(attachments.length ? { attachments: attachments.map(publicAttachment) } : {}),
        ...(skills.length ? { skills } : {}),
        ...(this.state.promptClientMessageId ? { clientMessageId: this.state.promptClientMessageId } : {}),
      },
    );
  }

  private queueOnce(method: string, params: Record<string, unknown> = {}, text?: string): void {
    const already = this.inbox.entries().some(entry => entry.kind === 'protocol' && entry.method === method);
    if (already) return;
    this.inbox.send(seq => piRequestLine(seq, method, params), {
      actor: 'core',
      kind: 'protocol',
      method,
      ...(text ? { text } : {}),
    });
  }

  private fail(message: string): void {
    this.state.failure = message;
    this.inbox.close();
    this.save(this.state);
  }

  private save(state: PiRpcState): void {
    writeFileSync(`${this.file}.tmp`, JSON.stringify(state), { mode: 0o600 });
    renameSync(`${this.file}.tmp`, this.file);
    this.state = state;
  }
}

function piPromptEntries(entries: InboxEntry[]): Array<{ entry: InboxEntry; text: string; isSteer: boolean }> {
  return entries.flatMap(entry => {
    if (entry.kind === 'command') return [];
    if (entry.method !== 'prompt' || typeof entry.line !== 'string') return [];
    const parsed = parsePiLine(entry.line);
    if (parsed?.type !== 'prompt') return [];
    const text = typeof parsed.message === 'string' ? parsed.message : '';
    const isSteer = Boolean(entry.midTurnSteer || (parsed as Record<string, unknown>).streamingBehavior === 'steer');
    return [{ entry, text, isSteer }];
  }).sort((a, b) => a.entry.seq - b.entry.seq);
}

class PiRpcReplayParser implements IncrementalReplayParser {
  private _stableOffset = 0;
  private _consumedBytes = 0;
  private _stableRounds: SessionRound[] = [];
  private _stableSnapshotKeys: Array<string | undefined> = [];
  private _contextUsage?: SessionContextUsage;
  private activeSeq?: number;
  private activeRound?: SessionRound;
  private activeStopReason?: string;
  private activeErrorMessage?: string;
  private activeTools = new Map<string, SessionStep>();
  private completed = new Set<number>();
  private used = new Set<number>();
  private hadUnmatchedEvent = false;
  private forceReparse = false;

  get stableOffset(): number { return this._stableOffset; }
  get stableRounds(): SessionRound[] { return this._stableRounds; }
  get stableSnapshotKeys(): readonly (string | undefined)[] { return this._stableSnapshotKeys; }
  get contextUsage(): SessionContextUsage | undefined { return this._contextUsage ? { ...this._contextUsage } : undefined; }
  usedKeys(): ReadonlySet<string> { return new Set([...this.used].map(seq => String(seq))); }

  needsFullReparse(newEntries?: InboxEntry[]): boolean {
    if (this.forceReparse) return true;
    if (!newEntries) return false;
    return this.hadUnmatchedEvent && piPromptEntries(newEntries).length > 0;
  }

  clone(): IncrementalReplayParser {
    const copy = new PiRpcReplayParser();
    copy._stableOffset = this._stableOffset;
    copy._consumedBytes = this._consumedBytes;
    copy._stableRounds = this._stableRounds.slice();
    copy._stableSnapshotKeys = this._stableSnapshotKeys.slice();
    copy._contextUsage = this._contextUsage ? { ...this._contextUsage } : undefined;
    copy.activeSeq = this.activeSeq;
    copy.activeStopReason = this.activeStopReason;
    copy.activeErrorMessage = this.activeErrorMessage;
    copy.completed = new Set(this.completed);
    copy.used = new Set(this.used);
    copy.hadUnmatchedEvent = this.hadUnmatchedEvent;
    copy.forceReparse = this.forceReparse;
    if (this.activeRound) {
      const cloned = cloneSessionRound(this.activeRound);
      copy.activeRound = cloned;
      const stepMap = new Map<SessionStep, SessionStep>();
      for (let i = 0; i < this.activeRound.steps.length; i += 1) {
        stepMap.set(this.activeRound.steps[i], cloned.steps[i]);
      }
      for (const [id, step] of this.activeTools) {
        const mapped = stepMap.get(step);
        if (mapped) copy.activeTools.set(id, mapped);
      }
    }
    return copy;
  }

  tailRounds(entries: InboxEntry[], acked: number): SessionRound[] {
    if (!this.activeRound) return [];
    const cloned = cloneSessionRound(this.activeRound);
    cloned.number = this._stableRounds.length + 1;
    return syncRoundInputDelivery([cloned], entries, acked);
  }

  private appendSteerToActive(entry: InboxEntry, rawText: string, delivered: boolean): void {
    if (!this.activeRound || this.used.has(entry.seq)) return;
    const afterStepId = this.activeRound.steps.at(-1)?.id;
    this.activeRound.inputs.push({
      seq: entry.seq,
      text: entry.text ?? rawText,
      at: entry.at,
      delivered,
      ...inputAttachments(entry),
      ...inputSkills(entry),
      ...inputActor(entry),
      ...inputClientId(entry),
      injectedMidTurn: true,
      injectionKind: entry.injectionKind ?? 'native-steer',
      ...(afterStepId ? { insertedAfterStepId: afterStepId } : {}),
    });
    this.used.add(entry.seq);
    this.completed.add(entry.seq);
  }

  applyEntries(entries: InboxEntry[], acked: number): void {
    const prompts = piPromptEntries(entries);
    if (this.activeRound) {
      for (const { entry, text, isSteer } of prompts) {
        if (!isSteer || this.completed.has(entry.seq) || this.used.has(entry.seq)) continue;
        if (!entryDelivered(entry, acked)) continue;
        if (typeof entry.logOffset === 'number' && this._consumedBytes < entry.logOffset) continue;
        this.appendSteerToActive(entry, text, true);
      }
      return;
    }
    for (const { entry, text } of prompts) {
      if (this.completed.has(entry.seq)) continue;
      if (!entryDelivered(entry, acked)) return;
      if (typeof entry.logOffset === 'number' && this._consumedBytes < entry.logOffset) return;
      this.openRound(entry, text, true);
      return;
    }
  }

  private openRound(entry: InboxEntry, rawText: string, delivered: boolean): SessionRound {
    const round: SessionRound = {
      number: this._stableRounds.length + 1,
      inputs: [{
        seq: entry.seq,
        text: entry.text ?? rawText,
        at: entry.at,
        delivered,
        ...inputAttachments(entry),
        ...inputSkills(entry),
        ...inputActor(entry),
        ...inputClientId(entry),
      }],
      steps: [],
      state: 'running',
    };
    this.activeSeq = entry.seq;
    this.activeRound = round;
    this.activeStopReason = undefined;
    this.activeErrorMessage = undefined;
    this.activeTools.clear();
    this.used.add(entry.seq);
    return round;
  }

  private settleActive(stopReason?: string, errorMessage?: string): void {
    if (!this.activeRound || this.activeSeq === undefined) return;
    const round = this.activeRound;
    const seq = this.activeSeq;
    const finalStop = stopReason ?? this.activeStopReason;
    const finalErr = errorMessage ?? this.activeErrorMessage;

    const lastTextIndex = (() => {
      for (let i = round.steps.length - 1; i >= 0; i--) {
        if (round.steps[i].kind === 'text') return i;
      }
      return -1;
    })();
    const lastText = lastTextIndex >= 0 ? round.steps[lastTextIndex] : undefined;
    const conclusion = sessionConclusion(lastText?.text ?? '');

    if (finalErr || finalStop === 'aborted' || finalStop === 'cancelled' || finalStop === 'error') {
      round.state = 'interrupted';
      round.conclusion = conclusion.text || (finalErr ? publicSessionError(finalErr) : undefined);
      for (const s of round.steps) if (s.status === 'running') s.status = 'failed';
      if (finalErr) {
        round.error = buildRoundError(round, finalErr);
      }
    } else {
      round.state = conclusion.state;
      round.conclusion = conclusion.text || undefined;
      for (const s of round.steps) if (s.status === 'running') s.status = 'ok';
    }
    if (lastText) round.steps.splice(lastTextIndex, 1);

    this._stableRounds.push({ ...round, number: this._stableRounds.length + 1 });
    this._stableSnapshotKeys.push(`pi:${seq}`);
    this.completed.add(seq);
    this.activeSeq = undefined;
    this.activeRound = undefined;
    this.activeStopReason = undefined;
    this.activeErrorMessage = undefined;
    this.activeTools.clear();
    this._stableOffset = this._consumedBytes;
  }

  feedLines(lines: string[], entries: InboxEntry[], acked: number): void {
    const prompts = piPromptEntries(entries);
    const promptBySeq = new Map(prompts.map(p => [p.entry.seq, p]));
    const nextUnstartedPrompt = (offset: number) => {
      for (const item of prompts) {
        if (this.completed.has(item.entry.seq)) continue;
        if (item.entry.logOffset === undefined || offset >= item.entry.logOffset) return item;
      }
      return undefined;
    };
    const ensureRound = (offset: number): SessionRound | undefined => {
      if (this.activeRound) return this.activeRound;
      const next = nextUnstartedPrompt(offset);
      if (!next) return undefined;
      return this.openRound(next.entry, next.text, entryDelivered(next.entry, acked));
    };
    const appendTextStep = (round: SessionRound, delta: string, kind: 'text' | 'reasoning') => {
      if (!delta) return;
      const last = round.steps.at(-1);
      if (last?.kind === kind) {
        last.text = (last.text ?? '') + delta;
        return;
      }
      const cleaned = kind === 'text' ? delta.replace(/^\n+/, '') : delta;
      if (!cleaned) return;
      round.steps.push({
        kind,
        id: `pi-${kind}-${round.number}-${round.steps.length}`,
        name: kind === 'reasoning' ? '思考' : '说明',
        text: cleaned,
      });
    };

    for (const line of lines) {
      const lineStartOffset = this._consumedBytes;
      this._consumedBytes += Buffer.byteLength(line) + 1;
      const evt = parsePiLine(line);
      if (!evt?.type) continue;

      if (evt.type === 'response') {
        if (evt.command === 'prompt') {
          const reqSeq = parsePiCommandSeq(evt.id);
          const matched = reqSeq !== undefined ? promptBySeq.get(reqSeq) : undefined;
          if (evt.success === true && matched?.isSteer && this.activeRound && !this.used.has(matched.entry.seq)) {
            this.appendSteerToActive(matched.entry, matched.text, entryDelivered(matched.entry, acked));
            continue;
          }
          if (evt.success === false && reqSeq !== undefined && matched && !this.completed.has(reqSeq)) {
            if (matched.isSteer && this.activeRound && this.activeSeq !== reqSeq) {
              // 轮内 steer 单独被拒时不误把主轮标成失败，记为已消耗或留待重试
              this.completed.add(reqSeq);
              continue;
            }
            if (!this.activeRound) {
              this.openRound(matched.entry, matched.text, entryDelivered(matched.entry, acked));
            }
            this.settleActive('error', rpcErrorText(evt.error, 'Pi RPC 执行失败'));
          }
        }
        continue;
      }

      if (evt.type === 'agent_start' || evt.type === 'turn_start') {
        if (!ensureRound(lineStartOffset)) this.hadUnmatchedEvent = true;
        continue;
      }

      if (evt.type === 'message_update') {
        const round = ensureRound(lineStartOffset);
        if (!round) { this.hadUnmatchedEvent = true; continue; }
        const sub = evt.assistantMessageEvent;
        if (!sub || typeof sub !== 'object') continue;
        if (sub.type === 'text_delta' && typeof sub.delta === 'string') {
          appendTextStep(round, sub.delta, 'text');
        } else if (sub.type === 'thinking_delta' && typeof sub.delta === 'string') {
          appendTextStep(round, sub.delta, 'reasoning');
        }
        continue;
      }

      if (evt.type === 'tool_execution_start') {
        const round = ensureRound(lineStartOffset);
        if (!round) { this.hadUnmatchedEvent = true; continue; }
        const id = String(evt.toolCallId ?? `pi-tool-${round.steps.length}`);
        const name = String(evt.toolName ?? '工具调用');
        let step = this.activeTools.get(id);
        if (!step) {
          step = {
            kind: piStepKind(name),
            id,
            name,
            ...(evt.args && typeof evt.args === 'object' ? { input: evt.args } : {}),
            status: 'running',
          };
          this.activeTools.set(id, step);
          round.steps.push(step);
        }
        continue;
      }

      if (evt.type === 'tool_execution_update') {
        const round = ensureRound(lineStartOffset);
        if (!round) continue;
        const id = String(evt.toolCallId ?? '');
        const step = id ? this.activeTools.get(id) : undefined;
        if (step) {
          const out = extractPiContentText(evt.partialResult);
          if (out !== undefined) step.output = out;
        }
        continue;
      }

      if (evt.type === 'tool_execution_end') {
        const round = ensureRound(lineStartOffset);
        if (!round) continue;
        const id = String(evt.toolCallId ?? '');
        const name = String(evt.toolName ?? '工具调用');
        let step = id ? this.activeTools.get(id) : undefined;
        if (!step) {
          step = { kind: piStepKind(name), id: id || `pi-tool-${round.steps.length}`, name, status: 'running' };
          if (id) this.activeTools.set(id, step);
          round.steps.push(step);
        }
        step.status = evt.isError ? 'failed' : 'ok';
        const out = extractPiContentText(evt.result);
        if (out !== undefined) step.output = out;
        continue;
      }

      if (evt.type === 'message_end' && evt.message && typeof evt.message === 'object') {
        const msg = evt.message as Record<string, unknown>;
        if (msg.role !== 'assistant') continue;
        const round = ensureRound(lineStartOffset);
        if (!round) { this.hadUnmatchedEvent = true; continue; }
        if (!msg.errorMessage && msg.stopReason !== 'error') recordModelReport(round, msg.model);
        const usage = parsePiUsage(msg.usage);
        if (usage) {
          this._contextUsage = mergeSessionContextUsage(this._contextUsage, usage);
        }
        const rawUsage = msg.usage as Record<string, unknown> | undefined;
        const inTokens = positiveInt(usage?.inputTokens);
        const outTokens = positiveInt(rawUsage?.output ?? rawUsage?.outputTokens ?? rawUsage?.output_tokens);
        if (inTokens !== undefined) round.inputTokens = (round.inputTokens ?? 0) + inTokens;
        if (outTokens !== undefined) round.outputTokens = (round.outputTokens ?? 0) + outTokens;
        if (typeof msg.stopReason === 'string') this.activeStopReason = msg.stopReason;
        if (typeof msg.errorMessage === 'string' && msg.errorMessage.trim()) {
          this.activeErrorMessage = msg.errorMessage.trim();
        }
        // 若远端未逐 chunk 发 text_delta，仅在 message_end 给出完整 content，则补录文本步
        const hasTextStep = round.steps.some(s => s.kind === 'text' && s.text?.trim());
        if (!hasTextStep && Array.isArray(msg.content)) {
          const text = msg.content
            .filter((b): b is { type: string; text: string } => Boolean(b && typeof b === 'object' && (b as Record<string, unknown>).type === 'text' && typeof (b as Record<string, unknown>).text === 'string'))
            .map(b => b.text)
            .join('');
          if (text.trim()) appendTextStep(round, text, 'text');
        }
        continue;
      }

      if (evt.type === 'agent_end') {
        const round = ensureRound(lineStartOffset);
        if (!round) continue;
        if (Array.isArray(evt.messages)) {
          const lastAssistant = [...evt.messages].reverse().find(
            m => m && typeof m === 'object' && (m as Record<string, unknown>).role === 'assistant',
          ) as Record<string, unknown> | undefined;
          if (lastAssistant) {
            if (!lastAssistant.errorMessage && lastAssistant.stopReason !== 'error') recordModelReport(round, lastAssistant.model);
            if (typeof lastAssistant.stopReason === 'string') this.activeStopReason = lastAssistant.stopReason;
            if (typeof lastAssistant.errorMessage === 'string' && lastAssistant.errorMessage.trim()) {
              this.activeErrorMessage = lastAssistant.errorMessage.trim();
            }
          }
        }
        this.settleActive();
      }
    }
  }
}

export function createPiRpcReplayParser(): IncrementalReplayParser {
  return new PiRpcReplayParser();
}

/**
 * 轻量验活 Pi / OMP `--mode rpc` 进程：仅发 `get_state` 与可选 `get_available_models`，不创建真实对话、不消耗 token。
 */
export async function probePiRpcHandshake(options: {
  command: readonly string[];
  env?: NodeJS.ProcessEnv;
  cwd?: string;
  timeoutMs?: number;
}): Promise<DriverHandshakeResult> {
  const startedAt = Date.now();
  const [bin, ...args] = options.command;
  if (!bin) {
    return { ok: false, protocol: 'pi-rpc', latencyMs: 0, message: '命令不能为空' };
  }
  const timeoutMs = Math.max(500, Math.min(options.timeoutMs ?? 4_000, 15_000));

  return new Promise(resolve => {
    let settled = false;
    let buffer = '';
    let stderrTail = '';
    let child: ReturnType<typeof spawn> | undefined;
    let stateOk = false;
    let agentName = 'Pi RPC';
    let detectedModels: Array<{ value: string; label?: string }> | undefined;
    let modelsTimer: ReturnType<typeof setTimeout> | undefined;

    const killProbeTree = () => {
      if (!child) return;
      const pid = child.pid;
      const useGroup = process.platform !== 'win32' && typeof pid === 'number' && pid > 0;
      try {
        if (useGroup) process.kill(-pid, 'SIGTERM');
        else child.kill('SIGTERM');
      } catch {
        try { child.kill('SIGTERM'); } catch { /* ignore */ }
      }
      if (useGroup) {
        const killer = setTimeout(() => {
          try { process.kill(-pid, 'SIGKILL'); } catch { /* ignore */ }
        }, 500);
        killer.unref();
      }
    };

    const finish = (result: DriverHandshakeResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (modelsTimer) clearTimeout(modelsTimer);
      killProbeTree();
      resolve(result);
    };

    const buildSuccess = (): DriverHandshakeResult => {
      const latencyMs = Date.now() - startedAt;
      const modelCount = detectedModels?.length;
      return {
        ok: true,
        protocol: 'pi-rpc',
        protocolVersion: 'rpc-v1',
        agentName,
        binaryPath: bin,
        ...(detectedModels?.length ? { models: detectedModels } : {}),
        ...(modelCount !== undefined ? { modelCount } : {}),
        supportsHostApproval: false,
        supportsMcp: false,
        supportsImages: true,
        latencyMs,
        message: `Pi RPC 握手成功${modelCount !== undefined ? ` · ${modelCount} 个模型` : ''}（${latencyMs}ms）`,
      };
    };

    const timer = setTimeout(() => {
      if (stateOk) {
        finish(buildSuccess());
        return;
      }
      finish({
        ok: false,
        protocol: 'pi-rpc',
        binaryPath: bin,
        latencyMs: Date.now() - startedAt,
        message: `Pi RPC 握手超时（${timeoutMs}ms）`,
      });
    }, timeoutMs);

    try {
      child = spawn(bin, args, {
        cwd: options.cwd ?? process.cwd(),
        env: options.env ?? process.env,
        stdio: ['pipe', 'pipe', 'pipe'],
        detached: process.platform !== 'win32',
      });
    } catch (error) {
      finish({
        ok: false,
        protocol: 'pi-rpc',
        binaryPath: bin,
        latencyMs: Date.now() - startedAt,
        message: `无法启动进程：${(error as Error).message}`,
      });
      return;
    }

    child.on('error', err => finish({
      ok: false,
      protocol: 'pi-rpc',
      binaryPath: bin,
      latencyMs: Date.now() - startedAt,
      message: `启动失败：${err.message}`,
    }));

    child.on('exit', code => {
      if (settled) return;
      if (stateOk) {
        finish(buildSuccess());
        return;
      }
      const detail = stderrTail.trim().slice(-200);
      finish({
        ok: false,
        protocol: 'pi-rpc',
        binaryPath: bin,
        latencyMs: Date.now() - startedAt,
        message: detail ? `进程异常退出（code ${code ?? '?'}）：${detail}` : `进程提前退出（code ${code ?? '?'}）`,
      });
    });

    child.stderr?.on('data', chunk => {
      stderrTail = (stderrTail + String(chunk)).slice(-1024);
    });

    child.stdout?.on('data', chunk => {
      buffer += String(chunk);
      const lines = buffer.split(/\r?\n/);
      buffer = lines.pop() ?? '';
      for (const raw of lines) {
        const evt = parsePiLine(raw.trim());
        if (!evt || evt.type !== 'response') continue;
        if (evt.id === 'probe-1' || evt.command === 'get_state') {
          if (!evt.success) {
            finish({
              ok: false,
              protocol: 'pi-rpc',
              binaryPath: bin,
              latencyMs: Date.now() - startedAt,
              message: evt.error ?? 'Pi RPC get_state 返回失败',
            });
            return;
          }
          stateOk = true;
          if (typeof evt.data?.agentName === 'string' && evt.data.agentName.trim()) {
            agentName = evt.data.agentName.trim();
          }
          try {
            child?.stdin?.write(`${JSON.stringify({ id: 'probe-2', type: 'get_available_models' })}\n`);
            modelsTimer = setTimeout(() => finish(buildSuccess()), 1_200);
          } catch {
            finish(buildSuccess());
          }
        } else if (evt.id === 'probe-2' || evt.command === 'get_available_models') {
          if (evt.success && Array.isArray(evt.data?.models)) {
            const parsed = evt.data.models
              .map(normalizePiModelOption)
              .filter((item): item is PiModelOption => Boolean(item));
            detectedModels = parsed.map(m => ({ value: m.value, ...(m.name ? { label: m.name } : {}) }));
          }
          finish(buildSuccess());
        }
      }
    });

    try {
      child.stdin?.write(`${JSON.stringify({ id: 'probe-1', type: 'get_state' })}\n`);
    } catch (error) {
      finish({
        ok: false,
        protocol: 'pi-rpc',
        binaryPath: bin,
        latencyMs: Date.now() - startedAt,
        message: `写入握手请求失败：${(error as Error).message}`,
      });
    }
  });
}
