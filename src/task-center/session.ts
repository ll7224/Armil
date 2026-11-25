/** 驾驶舱的按轮会话：同一份原始 CLI 日志同时支持重放与实时阅读。 */
import { TurnTracker, type InboxEntry } from './live-input.js';
import type { AttachmentMeta } from './attachments.js';

export const SESSION_STATUS_PROMPT = '停下来时最后一行写 `状态：完成` 或 `状态：等你回答`。';
export type SessionState = 'running' | 'question' | 'review' | 'waiting' | 'interrupted' | 'elsewhere' | 'accepted';
export type SessionStepKind = 'text' | 'read' | 'search' | 'edit' | 'command' | 'other';
export interface SessionStep {
  kind: SessionStepKind;
  id: string;
  name: string;
  text?: string;
  input?: Record<string, unknown>;
  output?: string;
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
  attachments?: AttachmentMeta[];
  skills?: SessionInputSkill[];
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
  source?: 'claude' | 'codex' | 'acp';
  updatedAt?: string;
}

export function nonNegativeInt(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.round(value) : undefined;
}

export function positiveInt(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.round(value) : undefined;
}

/** 合并前后两次上下文占用快照：新快照未上报窗口上限时沿用此前已知的上限 */
export function mergeSessionContextUsage(
  previous: SessionContextUsage | undefined,
  next: SessionContextUsage | undefined,
): SessionContextUsage | undefined {
  if (!next) return previous;
  const contextWindowTokens = next.contextWindowTokens ?? previous?.contextWindowTokens;
  return {
    usedTokens: next.usedTokens,
    ...(contextWindowTokens !== undefined ? { contextWindowTokens } : {}),
    ...(next.source ?? previous?.source ? { source: next.source ?? previous?.source } : {}),
    ...(next.updatedAt ? { updatedAt: next.updatedAt } : {}),
  };
}

function claudeUsageTokens(usage: unknown): number | undefined {
  if (!usage || typeof usage !== 'object' || Array.isArray(usage)) return undefined;
  const u = usage as Record<string, unknown>;
  const parts = [
    nonNegativeInt(u.input_tokens),
    nonNegativeInt(u.cache_creation_input_tokens),
    nonNegativeInt(u.cache_read_input_tokens),
    nonNegativeInt(u.output_tokens),
  ].filter((v): v is number => v !== undefined);
  return parts.length ? parts.reduce((sum, v) => sum + v, 0) : undefined;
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
export interface SessionRound {
  number: number;
  inputs: SessionInput[];
  steps: SessionStep[];
  state: SessionState;
  conclusion?: string;
  durationMs?: number;
  source?: 'terminal';
  diff?: { attempt: number; index: number; files: number; additions: number; deletions: number; error?: string };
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
  if (['Glob', 'Grep', 'Search', 'WebSearch', 'WebFetch'].includes(name)) return 'search';
  if (['Edit', 'Write', 'NotebookEdit', 'apply_patch'].includes(name)) return 'edit';
  if (['Bash', 'PowerShell', 'exec_command', 'shell_command'].includes(name)) return 'command';
  return 'other';
}

export interface IncrementalReplayParser {
  feedLines(lines: string[], entries: InboxEntry[], acked: number): void;
  /** Byte offset immediately after the last settled (completed) round. */
  readonly stableOffset: number;
  readonly stableRounds: SessionRound[];
  /** Latest context window usage observed from the log stream, if any. */
  readonly contextUsage?: SessionContextUsage;
  /** Isolated snapshots of currently open (unsettled) rounds. */
  tailRounds(entries: InboxEntry[], acked: number): SessionRound[];
  /** Input keys already matched to log events. */
  usedKeys(): ReadonlySet<string>;
  /** Whether this parser must reparse from byte 0 (either on its own or after new entries append). */
  needsFullReparse(newEntries?: InboxEntry[]): boolean;
  clone(): IncrementalReplayParser;
}

export function cloneSessionRound(round: SessionRound): SessionRound {
  return {
    ...round,
    inputs: round.inputs.map(input => ({ ...input })),
    steps: round.steps.map(step => ({ ...step })),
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

function candidateText(entry: InboxEntry): string | undefined {
  try { return JSON.parse(candidateLine(entry)).message?.content?.[0]?.text; } catch { return undefined; }
}

class ClaudeReplayParser implements IncrementalReplayParser {
  private _stableOffset = 0;
  private _consumedBytes = 0;
  private _stableRounds: SessionRound[] = [];
  private _contextUsage?: SessionContextUsage;
  private lastModel?: string;
  private contextWindow?: number;
  private modelWindows = new Map<string, number>();
  private turnSawAssistantUsage = false;
  private activeCommandName?: string;
  private current: SessionRound | undefined;
  private used = new Set<string>();
  private tools = new Map<string, SessionStep>();
  private retiredToolIds = new Set<string>();
  private unmatchedUserTexts = new Set<string>();
  private forceReparse = false;
  private inCommandTurn = false;
  private tracker: TurnTracker;

  constructor(tracker = new TurnTracker()) {
    this.tracker = tracker;
  }

  get stableOffset(): number { return this._stableOffset; }
  get stableRounds(): SessionRound[] { return this._stableRounds; }
  get contextUsage(): SessionContextUsage | undefined { return this._contextUsage ? { ...this._contextUsage } : undefined; }
  usedKeys(): ReadonlySet<string> { return this.used; }

  needsFullReparse(newEntries?: InboxEntry[]): boolean {
    if (this.forceReparse) return true;
    if (!newEntries || !this.unmatchedUserTexts.size) return false;
    return newEntries.some(entry => {
      if ((entry.kind !== 'prompt' && entry.kind !== 'command' && entry.kind) || this.used.has(inputKey(entry))) return false;
      const text = candidateText(entry);
      return typeof text === 'string' && this.unmatchedUserTexts.has(text);
    });
  }

  clone(): IncrementalReplayParser {
    const copy = new ClaudeReplayParser(this.tracker.clone());
    copy._stableOffset = this._stableOffset;
    copy._consumedBytes = this._consumedBytes;
    copy._stableRounds = this._stableRounds.slice();
    copy._contextUsage = this._contextUsage ? { ...this._contextUsage } : undefined;
    copy.lastModel = this.lastModel;
    copy.contextWindow = this.contextWindow;
    copy.modelWindows = new Map(this.modelWindows);
    copy.turnSawAssistantUsage = this.turnSawAssistantUsage;
    copy.activeCommandName = this.activeCommandName;
    copy.used = new Set(this.used);
    copy.retiredToolIds = new Set(this.retiredToolIds);
    copy.unmatchedUserTexts = new Set(this.unmatchedUserTexts);
    copy.forceReparse = this.forceReparse;
    copy.inCommandTurn = this.inCommandTurn;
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
    for (const line of lines) {
      this._consumedBytes += Buffer.byteLength(line) + 1;
      let event;
      try { event = JSON.parse(line); } catch { continue; }
      // 子代理的消息不是顶层轮次；仍由 CLI 自己的工具调用表示。
      if (event.parent_tool_use_id) continue;
      const ended = this.tracker.line(line);
      if (event.type === 'system') {
        if (event.subtype === 'init' && typeof event.model === 'string' && event.model.trim()) {
          this.lastModel = event.model.trim();
        } else if (event.subtype === 'compact_boundary') {
          const meta = event.compact_metadata as { post_tokens?: unknown } | undefined;
          const postTokens = nonNegativeInt(meta?.post_tokens);
          const cw = resolvedWindow();
          if (postTokens !== undefined) {
            this._contextUsage = { usedTokens: postTokens, ...(cw ? { contextWindowTokens: cw } : {}), source: 'claude' };
          } else {
            this._contextUsage = undefined;
          }
          this.turnSawAssistantUsage = false;
        }
        continue;
      }
      if (event.type === 'user' && (Array.isArray(event.message?.content) || typeof event.message?.content === 'string')) {
        const text = typeof event.message.content === 'string'
          ? event.message.content
          : event.message.content.filter((block: { type: string }) => block.type === 'text').map((block: { text: string }) => block.text).join('\n');
        if (text) {
          const cmdEntry = commandInputs.find(candidate => !this.used.has(inputKey(candidate)) && (candidateText(candidate) ?? candidate.text) === text);
          if (cmdEntry) {
            this.used.add(inputKey(cmdEntry));
            this.inCommandTurn = true;
            this.activeCommandName = (cmdEntry.commandName || cmdEntry.text?.replace(/^\//, '').split(/\s+/)[0] || '').toLowerCase();
            continue;
          }
          const entry = inputs.find(candidate => !this.used.has(inputKey(candidate)) && (candidateText(candidate) ?? candidate.text) === text);
          if (entry) {
            this.inCommandTurn = false;
            this.activeCommandName = undefined;
            this.used.add(inputKey(entry));
            const delivered = entryDelivered(entry, acked);
            ensure().inputs.push({ seq: entry.seq, text: entry.text ?? text, at: entry.at, delivered, ...inputAttachments(entry), ...inputSkills(entry) });
          } else {
            this.unmatchedUserTexts.add(text);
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
          step.output = typeof block.content === 'string' ? block.content : JSON.stringify(block.content ?? '');
          step.status = block.is_error ? 'failed' : 'ok';
        }
      } else if (event.type === 'assistant' && Array.isArray(event.message?.content)) {
        if (this.inCommandTurn) continue;
        if (typeof event.message?.model === 'string' && event.message.model.trim()) {
          this.lastModel = event.message.model.trim();
        }
        const assistantUsed = claudeUsageTokens(event.message?.usage);
        if (assistantUsed !== undefined && assistantUsed > 0) {
          const cw = resolvedWindow();
          this._contextUsage = { usedTokens: assistantUsed, ...(cw ? { contextWindowTokens: cw } : {}), source: 'claude' };
          this.turnSawAssistantUsage = true;
        }
        const round = ensure();
        for (const [index, block] of event.message.content.entries()) {
          if (block.type === 'text' && block.text) round.steps.push({ kind: 'text', id: `${event.message.id ?? round.steps.length}-${index}`, name: '说明', text: block.text });
          if (block.type === 'tool_use') {
            const step: SessionStep = { kind: sessionStepKind(block.name), id: block.id, name: block.name, input: block.input, status: 'running' };
            this.tools.set(block.id, step); round.steps.push(step);
          }
        }
      } else if (event.type === 'result') {
        absorbModelUsage(event.modelUsage);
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
          this._stableOffset = this._consumedBytes;
          continue;
        }
        const cw = resolvedWindow();
        if (!this.turnSawAssistantUsage) {
          const fallbackUsed = claudeUsageTokens(event.usage);
          if (fallbackUsed !== undefined && fallbackUsed > 0) {
            this._contextUsage = { usedTokens: fallbackUsed, ...(cw ? { contextWindowTokens: cw } : {}), source: 'claude' };
          }
        } else if (this._contextUsage && cw) {
          this._contextUsage = { ...this._contextUsage, contextWindowTokens: cw };
        }
        this.turnSawAssistantUsage = false;
        const round = ensure();
        const answer = typeof event.result === 'string' ? event.result : (event.errors ?? []).join('\n');
        const conclusion = sessionConclusion(answer);
        round.state = ended?.interrupted || event.is_error ? 'interrupted' : conclusion.state;
        round.conclusion = conclusion.text;
        round.durationMs = event.duration_ms;
        // CLI 的最后一条 assistant 文字就是结论，不在折叠过程里重复一遍。
        if (round.steps.at(-1)?.kind === 'text' && round.steps.at(-1)?.text === answer) round.steps.pop();
        for (const step of round.steps) if (step.status === 'running') step.status = 'failed';
        for (const id of this.tools.keys()) this.retiredToolIds.add(id);
        this.tools.clear();
        this._stableRounds.push(round);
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
export function parseSessionRounds(log: string, entries: InboxEntry[], acked: number): { rounds: SessionRound[]; pendingInputs: SessionInput[]; contextUsage?: SessionContextUsage } {
  const parser = createClaudeReplayParser();
  parser.feedLines(log.split('\n'), entries, acked);
  const rounds = [...parser.stableRounds, ...parser.tailRounds(entries, acked)];
  const used = parser.usedKeys();
  const inputs = entries.filter(entry => entry.kind === 'prompt' || !entry.kind);
  // 不展开整个条目：line 是写给 CLI 的协议行，带附件时含 base64 图片
  return { rounds, pendingInputs: inputs.filter(entry => !used.has(inputKey(entry))).map(entry => ({ seq: entry.seq,
    text: entry.text ?? '', at: entry.at, delivered: entryDelivered(entry, acked), ...inputAttachments(entry), ...inputSkills(entry) })),
    ...(parser.contextUsage ? { contextUsage: parser.contextUsage } : {}) };
}

const COMMAND_SUMMARIES: Record<string, { running: string; ok: string; failed: string }> = {
  compact: { running: '正在压缩上下文…', ok: '已压缩上下文', failed: '压缩上下文失败' },
  clear: { running: '正在清空上下文…', ok: '已清空上下文', failed: '清空上下文失败' },
  context: { running: '正在读取上下文占用…', ok: '已获取上下文占用', failed: '获取上下文占用失败' },
  cost: { running: '正在读取费用统计…', ok: '已获取费用统计', failed: '获取费用统计失败' },
};

/** 从控制命令 inbox 条目与日志回执构建紧凑的系统事件条（不参与按轮状态行与介入统计） */
export function buildSessionSystemEvents(
  engine: string,
  log: string,
  entries: readonly InboxEntry[],
  _acked: number,
  rounds: readonly SessionRound[],
): SessionSystemEvent[] {
  const cmdEntries = entries.filter(entry => entry.kind === 'command').sort((a, b) => a.seq - b.seq);
  if (!cmdEntries.length) return [];
  const promptEntriesList = entries.filter(entry => entry.kind === 'prompt' || !entry.kind);
  const rpcResults = new Map<number, { ok: boolean; detail?: string }>();
  const agyCmdTexts = new Map<number, string>();
  let codexCompactedCount = 0;

  // Claude 维护命令精确状态机：把每条 command 的 user 回显与紧随其后的 compact_boundary / result 精确绑定到对应 seq
  const claudeCmdResults = new Map<number, { ok: boolean; detail?: string }>();
  const claudeCmdCompacted = new Set<number>();
  const claudeUsedCmdSeqs = new Set<number>();
  let claudeActiveCmdSeq: number | undefined;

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
      if (msg.type === 'user') {
        const content = (msg.message as { content?: unknown } | undefined)?.content;
        const text = typeof content === 'string'
          ? content
          : Array.isArray(content)
            ? content.filter((b): b is { type?: unknown; text?: unknown } => Boolean(b && typeof b === 'object' && (b as { type?: unknown }).type === 'text' && typeof (b as { text?: unknown }).text === 'string')).map(b => b.text as string).join('\n')
            : '';
        if (text) {
          const matchedCmd = cmdEntries.find(candidate => !claudeUsedCmdSeqs.has(candidate.seq) && (candidateText(candidate) ?? candidate.text) === text);
          if (matchedCmd) {
            claudeUsedCmdSeqs.add(matchedCmd.seq);
            claudeActiveCmdSeq = matchedCmd.seq;
          } else if (promptEntriesList.some(candidate => (candidateText(candidate) ?? candidate.text) === text)) {
            claudeActiveCmdSeq = undefined;
          }
        }
      } else if (msg.type === 'system' && msg.subtype === 'compact_boundary') {
        if (claudeActiveCmdSeq !== undefined) {
          claudeCmdCompacted.add(claudeActiveCmdSeq);
        } else {
          const fallback = cmdEntries.find(candidate =>
            (candidate.commandName || candidate.text?.replace(/^\//, '').split(/\s+/)[0] || '').toLowerCase() === 'compact'
            && !claudeCmdCompacted.has(candidate.seq),
          );
          if (fallback) claudeCmdCompacted.add(fallback.seq);
        }
      } else if (msg.type === 'result' && claudeActiveCmdSeq !== undefined) {
        const detail = typeof msg.result === 'string'
          ? msg.result.trim()
          : Array.isArray(msg.errors) ? msg.errors.map(String).join('\n').trim() : '';
        claudeCmdResults.set(claudeActiveCmdSeq, { ok: !msg.is_error, ...(detail ? { detail } : {}) });
        claudeActiveCmdSeq = undefined;
      }
    }
  }

  let compactSeen = 0;
  return cmdEntries.map(entry => {
    const command = (entry.commandName || entry.text?.replace(/^\//, '').split(/\s+/)[0] || 'command').toLowerCase();
    const copy = COMMAND_SUMMARIES[command] ?? { running: `正在执行 /${command}…`, ok: `已执行 /${command}`, failed: `/${command} 执行失败` };
    const afterRound = rounds.reduce((acc, round) => {
      const maxSeq = round.inputs.reduce((m, i) => Math.max(m, i.seq), 0);
      return maxSeq > 0 && maxSeq < entry.seq ? Math.max(acc, round.number) : acc;
    }, 0);

    let status: SessionSystemEvent['status'] = 'running';
    let detail: string | undefined;

    if (engine === 'codex') {
      const rpc = rpcResults.get(entry.seq);
      if (rpc && !rpc.ok) {
        status = 'failed';
        detail = rpc.detail;
      } else if (command === 'compact') {
        compactSeen++;
        if (codexCompactedCount >= compactSeen || rpc?.ok) status = 'ok';
      } else if (rpc?.ok) {
        status = 'ok';
      }
    } else if (engine === 'agy') {
      const rpc = rpcResults.get(entry.seq);
      if (rpc) {
        status = rpc.ok ? 'ok' : 'failed';
        detail = rpc.detail ?? (agyCmdTexts.get(entry.seq)?.trim() || undefined);
      }
    } else {
      const res = claudeCmdResults.get(entry.seq);
      if (res) {
        status = res.ok ? 'ok' : 'failed';
        detail = res.detail;
      } else if (claudeCmdCompacted.has(entry.seq)) {
        status = 'ok';
      }
    }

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
}

interface ClaudeProjectEvent {
  type?: unknown;
  sessionId?: unknown;
  session_id?: unknown;
  timestamp?: unknown;
  message?: unknown;
  parentUuid?: unknown;
  isSidechain?: unknown;
}

function eventTimestamp(event: ClaudeProjectEvent, fallback: string): string {
  return typeof event.timestamp === 'string' && !Number.isNaN(Date.parse(event.timestamp)) ? event.timestamp : fallback;
}

function eventText(message: unknown): string {
  if (typeof message === 'string') return message;
  if (!message || typeof message !== 'object') return '';
  const content = (message as { content?: unknown }).content;
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.filter((block): block is { type?: unknown; text?: unknown } => Boolean(block && typeof block === 'object'))
    .filter(block => block.type === 'text' && typeof block.text === 'string')
    .map(block => block.text as string).join('\n');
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
  const afterMs = after ? Date.parse(after) : Number.NEGATIVE_INFINITY;
  const beforeMs = before ? Date.parse(before) : Number.POSITIVE_INFINITY;
  const finish = () => { if (current) finishProjectRound(current); current = undefined; };
  for (const line of log.split('\n')) {
    let event: ClaudeProjectEvent;
    try { event = JSON.parse(line) as ClaudeProjectEvent; } catch { continue; }
    const id = event.sessionId ?? event.session_id;
    if (id !== sessionId || event.isSidechain === true || event.parentUuid && event.type === 'assistant' && (event as { isSidechain?: unknown }).isSidechain) continue;
    const timestamp = eventTimestamp(event, after ?? new Date().toISOString());
    if (Date.parse(timestamp) < afterMs || Date.parse(timestamp) >= beforeMs) continue;
    if (event.type === 'user') {
      const blocks = eventBlocks(event.message);
      const text = blocks.filter(block => block.type === 'text' && typeof block.text === 'string').map(block => block.text as string).join('\n') || eventText(event.message);
      if (!text) {
        for (const block of blocks) {
          if (block.type !== 'tool_result' || typeof block.tool_use_id !== 'string') continue;
          const step = tools.get(block.tool_use_id); if (!step) continue;
          step.output = typeof block.content === 'string' ? block.content : JSON.stringify(block.content ?? '');
          step.status = block.is_error ? 'failed' : 'ok';
        }
        continue;
      }
      finish();
      current = { number: rounds.length + 1, inputs: [{ seq: 1_000_000 + rounds.length, text, at: timestamp, delivered: true }], steps: [], state: 'running', source: 'terminal' };
      rounds.push(current);
      continue;
    }
    if (event.type !== 'assistant' || !current) continue;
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
      const used = claudeUsageTokens(msg.usage);
      if (used !== undefined && used > 0) {
        const explicit = inferClaudeExplicitWindow(typeof msg.model === 'string' ? msg.model : undefined);
        usage = { usedTokens: used, ...(explicit ? { contextWindowTokens: explicit } : {}), source: 'claude', updatedAt: timestamp };
      }
    }
  }
  return usage;
}

// InboxEntry 的公开视图不含 line；读取原始条目时 line 是文件协议的一部分。
function candidateLine(entry: InboxEntry): string {
  return (entry as InboxEntry & { line?: string }).line ?? '{}';
}
