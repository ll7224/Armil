/** agy ACP 的 JSON-RPC 控制与驾驶舱轮次归一化。 */
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ApprovalRequest, AttemptInbox, InboxEntry, InlineImage, TurnSignal } from './live-input.js';
import { inlineImages, publicAttachment, type DeliveredAttachment } from './attachments.js';
import { cloneSessionRound, entryDelivered, inputAttachments, sessionConclusion, syncRoundInputDelivery, type IncrementalReplayParser, type SessionRound, type SessionStep, type SessionStepKind } from './session.js';
import type { AgyPermissionMode, CockpitPermissionMode } from './permission.js';
import { coerceStoredPermissionMode } from './permission.js';
import { parseAgyConfigOptions } from './session-model.js';

interface RpcMessage {
  id?: string | number;
  method?: string;
  params?: Record<string, unknown>;
  result?: Record<string, unknown>;
  error?: { code?: number; message?: unknown };
}

interface AgyState {
  cwd: string;
  permissionMode: AgyPermissionMode;
  requestedModel?: string;
  initialModel?: string;
  model?: string;
  modelConfigId?: string;
  modelOptions?: Array<{ value: string; name?: string }>;
  modelError?: string;
  modelErrorSeq?: number;
  modelSettledSeq?: number;
  authMethod?: string;
  resumeSessionId?: string;
  sessionId?: string;
  promptText?: string;
  promptLabel?: string;
  /** 开会话时带的附件（工作项目录里的路径）；图片在发首条提示词时才读成 base64，不存进状态文件 */
  promptAttachments?: DeliveredAttachment[];
  ready?: boolean;
  failure?: string;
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

/**
 * Drives the ACP startup handshake from responses already persisted in the inbox/log.
 * Replaying the log after a core restart only queues protocol requests that are still missing.
 */
export class AgyDriver {
  private state: AgyState;
  private readonly file: string;

  constructor(private readonly inbox: AttemptInbox, controlDir: string, initial: AgyState) {
    this.file = join(controlDir, CONTROL_DIR_STATE);
    const stored = readState(this.file);
    this.state = stored ? { ...stored, permissionMode: coerceStoredPermissionMode(stored.permissionMode as CockpitPermissionMode) } : initial;
    if (!existsSync(this.file)) this.save(this.state);
  }

  snapshot(): AgyState { return { ...this.state }; }

  start(): void {
    this.queueOnce('initialize', { protocolVersion: 1, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: true } });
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
    if (entry.method === 'session/set_config_option') {
      if (message.error) {
        this.state.modelError = String(message.error.message ?? 'agy ACP 拒绝切换该模型');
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
      }
      if (!this.state.ready) this.setModeOrReady();
      this.save(this.state);
      return;
    }
    if (message.error) {
      this.fail(`${entry.method} 失败：${String(message.error.message ?? 'ACP 请求失败')}`);
      return;
    }
    switch (entry.method) {
      case 'initialize': this.onInitialized(message.result ?? {}); break;
      case 'authenticate': this.openSession(); break;
      case 'session/new': {
        const sessionId = message.result?.sessionId;
        if (typeof sessionId !== 'string' || !sessionId) { this.fail('agy ACP 新建会话没有返回 sessionId'); break; }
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
    if (this.state.resumeSessionId) {
      this.queueOnce('session/load', { sessionId: this.state.resumeSessionId, cwd: this.state.cwd, mcpServers: [] });
      return;
    }
    this.queueOnce('session/new', { cwd: this.state.cwd, mcpServers: [] });
  }

  private setModeOrPrompt(): void {
    const modeId = agyAcpModeForPermission(this.state.permissionMode);
    if (modeId !== 'default') {
      this.queueOnce('session/set_mode', { sessionId: this.state.sessionId, modeId }, this.state.permissionMode);
      return;
    }
    this.setConfigModelOrReady();
  }

  private setConfigModelOrReady(): void {
    const requested = this.state.requestedModel?.trim();
    if (!requested || requested === 'default' || requested === this.state.model) {
      this.setModeOrReady();
      return;
    }
    const known = this.state.modelOptions ?? [];
    if (this.state.modelConfigId && (!known.length || known.some(option => option.value === requested))) {
      this.queueOnce('session/set_config_option', { sessionId: this.state.sessionId, configId: this.state.modelConfigId, value: requested }, requested);
      return;
    }
    this.state.modelError = `agy ACP 当前不支持模型 ${requested}，已使用默认模型${this.state.model ? ` ${this.state.model}` : ''}`;
    this.state.modelErrorSeq = 0;
    this.state.requestedModel = this.state.model ?? this.state.initialModel ?? 'default';
    this.setModeOrReady();
  }

  private setModeOrReady(): void {
    this.state.ready = true;
    this.queueInitialPrompt();
  }

  private queueInitialPrompt(): void {
    if (!this.state.promptText || !this.state.sessionId || this.state.resumeSessionId) return;
    if (this.inbox.entries().some(entry => entry.kind === 'prompt' && entry.method === 'session/prompt')) return;
    const attachments = this.state.promptAttachments ?? [];
    this.inbox.send(seq => agyPromptLine(seq, this.state.sessionId!, this.state.promptText!, inlineImages(attachments)), {
      actor: 'admin', kind: 'prompt', method: 'session/prompt', text: this.state.promptLabel ?? this.state.promptText,
      ...(attachments.length ? { attachments: attachments.map(publicAttachment) } : {}),
    });
  }

  private onUpdate(update?: Record<string, unknown>): void {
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
      if (configId !== this.state.modelConfigId && configId?.toLowerCase() !== 'model' && update.category !== 'model') return;
      const value = update.value ?? update.currentValue;
      if (typeof value === 'string' && value.trim()) {
        this.state.model = value.trim();
        if (!this.state.initialModel) this.state.initialModel = value.trim();
      } else delete this.state.model;
      if (configId) this.state.modelConfigId = configId;
      this.save(this.state);
    }
  }

  private readModelOption(result: Record<string, unknown>): void {
    this.applyConfigOptions(result.configOptions);
  }

  private applyConfigOptions(rawOptions: unknown): void {
    const parsed = parseAgyConfigOptions(rawOptions);
    if (parsed.configId) this.state.modelConfigId = parsed.configId;
    else if (Array.isArray(rawOptions)) delete this.state.modelConfigId;
    if (parsed.options.length) this.state.modelOptions = parsed.options;
    if (parsed.currentValue) {
      this.state.model = parsed.currentValue;
      if (!this.state.initialModel) this.state.initialModel = parsed.currentValue;
    } else if (Array.isArray(rawOptions) && !parsed.configId) {
      delete this.state.model;
    }
  }

  private queueOnce(method: string, params: Record<string, unknown>, text?: string): void {
    if (this.inbox.entries().some(entry => entry.kind === 'protocol' && entry.method === method)) return;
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
  return { id, rpcId: message.id, method: message.method, tool: String(toolCall.title ?? toolCall.kind ?? '工具调用'), input, options };
}

/** ACP has no free-form denial message field; the option itself remains one-shot. */
export function agyApprovalLine(request: Pick<ApprovalRequest, 'id' | 'rpcId' | 'options'>, allow: boolean, _message: string): string {
  const options = Array.isArray(request.options) ? request.options as Array<Record<string, unknown>> : [];
  const preferredKinds = allow ? ['allow_once', 'allow_always'] : ['reject_once'];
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

function displayValue(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) return value.map(displayValue).filter(Boolean).join('\n');
  if (typeof value === 'object') {
    const item = value as Record<string, unknown>;
    if (item.type === 'content' && item.content) return displayValue(item.content);
    if (item.type === 'text' && typeof item.text === 'string') return item.text;
    return JSON.stringify(value, null, 2);
  }
  return String(value);
}

function statusOf(value: unknown): SessionStep['status'] {
  if (value === 'completed' || value === 'complete' || value === 'success' || value === 'succeeded') return 'ok';
  if (value === 'failed' || value === 'error' || value === 'cancelled') return 'failed';
  return 'running';
}

function promptEntries(entries: InboxEntry[]): Array<{ entry: InboxEntry; text: string }> {
  return entries.flatMap(entry => {
    if (entry.method !== 'session/prompt' || typeof entry.line !== 'string') return [];
    const message = parseRpc(entry.line);
    if (message?.method !== 'session/prompt') return [];
    const params = message.params ?? {};
    const blocks = Array.isArray(params.prompt) ? params.prompt as Array<Record<string, unknown>> : [];
    const text = blocks.filter(block => block.type === 'text' && typeof block.text === 'string').map(block => String(block.text)).join('\n');
    return [{ entry, text }];
  }).sort((a, b) => a.entry.seq - b.entry.seq);
}

class AgyReplayParser implements IncrementalReplayParser {
  private _stableOffset = 0;
  private _consumedBytes = 0;
  private _stableRounds: SessionRound[] = [];
  private openRounds = new Map<number, SessionRound>();
  private completed = new Set<number>();
  private used = new Set<number>();
  private tools = new Map<string, SessionStep>();
  private hadUnmatchedUpdate = false;
  private ignoredResponseIds = new Set<number>();
  private forceReparse = false;

  get stableOffset(): number { return this._stableOffset; }
  get stableRounds(): SessionRound[] { return this._stableRounds; }
  usedKeys(): ReadonlySet<string> { return new Set([...this.used].map(seq => String(seq))); }

  needsFullReparse(newEntries?: InboxEntry[]): boolean {
    if (this.forceReparse) return true;
    if (!newEntries) return false;
    const prompts = promptEntries(newEntries);
    if (this.hadUnmatchedUpdate && prompts.length > 0) return true;
    return prompts.some(prompt => this.ignoredResponseIds.has(prompt.entry.seq));
  }

  clone(): IncrementalReplayParser {
    const copy = new AgyReplayParser();
    copy._stableOffset = this._stableOffset;
    copy._consumedBytes = this._consumedBytes;
    copy._stableRounds = this._stableRounds.slice();
    copy.completed = new Set(this.completed);
    copy.used = new Set(this.used);
    copy.hadUnmatchedUpdate = this.hadUnmatchedUpdate;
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
      .map(([, round], index) => {
        const cloned = cloneSessionRound(round);
        cloned.number = base + index + 1;
        return cloned;
      });
    return syncRoundInputDelivery(open, entries, acked);
  }

  feedLines(lines: string[], entries: InboxEntry[], acked: number): void {
    const prompts = promptEntries(entries);
    const promptBySeq = new Map(prompts.map(prompt => [prompt.entry.seq, prompt]));
    const ordered = () => prompts.map(prompt => prompt.entry.seq);
    const currentSeq = () => ordered().find(seq => !this.completed.has(seq));
    const ensure = (seq = currentSeq()): SessionRound | undefined => {
      if (seq === undefined) return undefined;
      let round = this.openRounds.get(seq);
      if (!round && !this.completed.has(seq)) {
        const { entry } = promptBySeq.get(seq)!;
        const delivered = entryDelivered(entry, acked);
        const totalCreated = this._stableRounds.length + this.openRounds.size;
        round = { number: totalCreated + 1, inputs: [{ seq, text: entry.text ?? promptBySeq.get(seq)!.text, at: entry.at, delivered, ...inputAttachments(entry) }], steps: [], state: 'running' };
        this.openRounds.set(seq, round); this.used.add(seq);
      }
      return round;
    };
    const step = (round: SessionRound, update: Record<string, unknown>): SessionStep | undefined => {
      const id = String(update.toolCallId ?? update.id ?? '');
      if (!id) return undefined;
      let current = this.tools.get(id);
      if (!current) {
        current = { kind: stepKind(update), id, name: String(update.title ?? update.kind ?? '工具调用'),
          ...(update.rawInput && typeof update.rawInput === 'object' ? { input: update.rawInput as Record<string, unknown> } : {}), status: statusOf(update.status) };
        this.tools.set(id, current); round.steps.push(current);
      } else {
        if (update.rawInput && typeof update.rawInput === 'object') current.input = update.rawInput as Record<string, unknown>;
        if (update.status !== undefined) current.status = statusOf(update.status);
      }
      const output = displayValue(update.rawOutput ?? update.content);
      if (output) current.output = output;
      return current;
    };
    const addText = (round: SessionRound, text: string) => {
      if (!text) return;
      const last = round.steps.at(-1);
      if (last?.kind === 'text') last.text = (last.text ?? '') + text;
      else round.steps.push({ kind: 'text', id: `agy-text-${round.number}-${round.steps.length}`, name: '说明', text });
    };

    for (const line of lines) {
      this._consumedBytes += Buffer.byteLength(line) + 1;
      const message = parseRpc(line);
      if (!message) continue;
      const update = updateFrom(message);
      if (update) {
        const kind = update.sessionUpdate;
        if (kind === 'current_mode_update' || kind === 'config_option_update' || kind === 'available_commands_update' || kind === 'usage_update' || kind === 'session_info_update') continue;
        const round = ensure();
        if (!round) { this.hadUnmatchedUpdate = true; continue; }
        if (kind === 'agent_message_chunk') {
          const content = update.content as Record<string, unknown> | undefined;
          if (content?.type === 'text' && typeof content.text === 'string') addText(round, content.text);
        } else if (kind === 'tool_call' || kind === 'tool_call_update') {
          step(round, update);
        } else if (kind === 'turn_cancelled') {
          round.state = 'interrupted';
        }
        continue;
      }
      if (message.id === undefined || message.method) continue;
      const seq = Number(message.id);
      if (!Number.isSafeInteger(seq) || !promptBySeq.has(seq)) {
        if (Number.isSafeInteger(seq)) this.ignoredResponseIds.add(seq);
        continue;
      }
      const round = ensure(seq);
      if (!round) { this.forceReparse = true; continue; }
      this.completed.add(seq);
      const lastText = round.steps.at(-1)?.kind === 'text' ? round.steps.at(-1) : undefined;
      const answer = lastText?.text ?? '';
      const conclusion = sessionConclusion(answer);
      if (message.error || message.result?.stopReason === 'cancelled') round.state = 'interrupted';
      else if (message.result?.stopReason === 'end_turn') round.state = conclusion.state;
      else round.state = 'waiting';
      round.conclusion = conclusion.text || (message.error ? String(message.error.message ?? '') : undefined);
      if (lastText) round.steps.pop();
      for (const item of round.steps) if (item.status === 'running') item.status = 'failed';
      this.tools.clear();
      for (const prompt of prompts) {
        const candidateSeq = prompt.entry.seq;
        if (this.used.has(candidateSeq) && !this.openRounds.has(candidateSeq)) continue;
        if (!this.completed.has(candidateSeq)) break;
        const settled = this.openRounds.get(candidateSeq);
        if (!settled) break;
        this.openRounds.delete(candidateSeq);
        this._stableRounds.push({ ...settled, number: this._stableRounds.length + 1 });
      }
      if (this.openRounds.size === 0) this._stableOffset = this._consumedBytes;
    }
  }
}

export function createAgyReplayParser(): IncrementalReplayParser {
  return new AgyReplayParser();
}

/** Replay ACP updates and prompt responses into the common cockpit round shape. */
export function parseAgySessionRounds(log: string, entries: InboxEntry[], acked: number): { rounds: SessionRound[]; pendingInputs: Array<{ seq: number; text: string; at: string; delivered: boolean }> } {
  const parser = createAgyReplayParser();
  parser.feedLines(log.split('\n'), entries, acked);
  const rounds = [...parser.stableRounds, ...parser.tailRounds(entries, acked)];
  const used = parser.usedKeys();
  const prompts = promptEntries(entries);
  return { rounds, pendingInputs: prompts.filter(prompt => !used.has(String(prompt.entry.seq))).map(({ entry, text }) => ({
    seq: entry.seq, text: entry.text ?? text, at: entry.at,
    delivered: entryDelivered(entry, acked), ...inputAttachments(entry),
  })) };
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
  const finish = () => {
    if (!current) return;
    const conclusion = sessionConclusion(conclusionStep?.text ?? '');
    current.state = conclusion.state;
    current.conclusion = conclusion.text || undefined;
    if (conclusionStep) current.steps.splice(current.steps.indexOf(conclusionStep), 1);
    for (const step of current.steps) if (step.status === 'running') step.status = 'failed';
    current = undefined;
    conclusionStep = undefined;
    pendingTools = [];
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
      rounds.push(current);
      continue;
    }
    if (!current || !inWindow) continue;
    if (type === 'PLANNER_RESPONSE') {
      const calls = Array.isArray(record.tool_calls) ? record.tool_calls.filter((call): call is Record<string, unknown> => Boolean(call && typeof call === 'object' && !Array.isArray(call))) : [];
      conclusionStep = undefined;
      if (typeof record.content === 'string' && record.content.trim()) {
        const step: SessionStep = { kind: 'text', id: `agy-terminal-text-${current.number}-${current.steps.length}`, name: '说明', text: record.content.trim() };
        current.steps.push(step);
        if (!calls.length) conclusionStep = step;
      }
      for (const call of calls) {
        const id = String(call.id ?? `agy-terminal-tool-${current.number}-${toolIndex++}`);
        const name = String(call.name ?? call.tool_name ?? '工具调用');
        const args = call.args ?? call.arguments ?? call.input;
        const step: SessionStep = { kind: stepKind({ kind: name }), id, name,
          ...(args && typeof args === 'object' && !Array.isArray(args) ? { input: args as Record<string, unknown> } : {}), status: 'running' };
        pendingTools.push(step); current.steps.push(step);
      }
    } else if (type === 'GENERIC' && typeof record.content === 'string') {
      const status = record.status === 'ERROR' || record.status === 'FAILED' || record.status === 'CANCELLED' ? 'failed' : 'ok';
      // The observed format has no call id. One outstanding call is unambiguous;
      // preserve a separate output step when several calls cannot be correlated.
      if (pendingTools.length === 1) {
        const tool = pendingTools.shift()!;
        tool.output = record.content; tool.status = status;
      } else {
        current.steps.push({ kind: 'other', id: `agy-terminal-result-${current.number}-${current.steps.length}`, name: '工具结果', output: record.content, status });
      }
    }
  }
  finish();
  return rounds;
}
