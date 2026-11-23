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
export interface SessionInput { seq: number; text: string; at: string; delivered: boolean; attachments?: AttachmentMeta[] }

/** inbox 条目带的附件（公开信息），展开进 SessionInput；没有附件时不加这个字段 */
export function inputAttachments(entry: Pick<InboxEntry, 'attachments'>): { attachments?: AttachmentMeta[] } {
  return entry.attachments?.length ? { attachments: entry.attachments } : {};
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
  private current: SessionRound | undefined;
  private used = new Set<string>();
  private tools = new Map<string, SessionStep>();
  private retiredToolIds = new Set<string>();
  private unmatchedUserTexts = new Set<string>();
  private forceReparse = false;
  private tracker: TurnTracker;

  constructor(tracker = new TurnTracker()) {
    this.tracker = tracker;
  }

  get stableOffset(): number { return this._stableOffset; }
  get stableRounds(): SessionRound[] { return this._stableRounds; }
  usedKeys(): ReadonlySet<string> { return this.used; }

  needsFullReparse(newEntries?: InboxEntry[]): boolean {
    if (this.forceReparse) return true;
    if (!newEntries || !this.unmatchedUserTexts.size) return false;
    return newEntries.some(entry => {
      if ((entry.kind !== 'prompt' && entry.kind) || this.used.has(inputKey(entry))) return false;
      const text = candidateText(entry);
      return typeof text === 'string' && this.unmatchedUserTexts.has(text);
    });
  }

  clone(): IncrementalReplayParser {
    const copy = new ClaudeReplayParser(this.tracker.clone());
    copy._stableOffset = this._stableOffset;
    copy._consumedBytes = this._consumedBytes;
    copy._stableRounds = this._stableRounds.slice();
    copy.used = new Set(this.used);
    copy.retiredToolIds = new Set(this.retiredToolIds);
    copy.unmatchedUserTexts = new Set(this.unmatchedUserTexts);
    copy.forceReparse = this.forceReparse;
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
    const ensure = () => {
      if (!this.current || this.current.state !== 'running') {
        this.current = { number: this._stableRounds.length + 1, inputs: [], steps: [], state: 'running' };
      }
      return this.current;
    };
    for (const line of lines) {
      this._consumedBytes += Buffer.byteLength(line) + 1;
      let event;
      try { event = JSON.parse(line); } catch { continue; }
      // 子代理的消息不是顶层轮次；仍由 CLI 自己的工具调用表示。
      if (event.parent_tool_use_id) continue;
      const ended = this.tracker.line(line);
      if (event.type === 'user' && Array.isArray(event.message?.content)) {
        const text = event.message.content.filter((block: { type: string }) => block.type === 'text').map((block: { text: string }) => block.text).join('\n');
        if (text) {
          const entry = inputs.find(candidate => !this.used.has(inputKey(candidate)) && candidateText(candidate) === text);
          if (entry) {
            this.used.add(inputKey(entry));
            const delivered = entryDelivered(entry, acked);
            ensure().inputs.push({ seq: entry.seq, text: entry.text ?? text, at: entry.at, delivered, ...inputAttachments(entry) });
          } else {
            this.unmatchedUserTexts.add(text);
          }
        }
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
        const round = ensure();
        for (const [index, block] of event.message.content.entries()) {
          if (block.type === 'text' && block.text) round.steps.push({ kind: 'text', id: `${event.message.id ?? round.steps.length}-${index}`, name: '说明', text: block.text });
          if (block.type === 'tool_use') {
            const step: SessionStep = { kind: sessionStepKind(block.name), id: block.id, name: block.name, input: block.input, status: 'running' };
            this.tools.set(block.id, step); round.steps.push(step);
          }
        }
      } else if (event.type === 'result') {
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
export function parseSessionRounds(log: string, entries: InboxEntry[], acked: number): { rounds: SessionRound[]; pendingInputs: SessionInput[] } {
  const parser = createClaudeReplayParser();
  parser.feedLines(log.split('\n'), entries, acked);
  const rounds = [...parser.stableRounds, ...parser.tailRounds(entries, acked)];
  const used = parser.usedKeys();
  const inputs = entries.filter(entry => entry.kind === 'prompt' || !entry.kind);
  // 不展开整个条目：line 是写给 CLI 的协议行，带附件时含 base64 图片
  return { rounds, pendingInputs: inputs.filter(entry => !used.has(inputKey(entry))).map(entry => ({ seq: entry.seq,
    text: entry.text ?? '', at: entry.at, delivered: entryDelivered(entry, acked), ...inputAttachments(entry) })) };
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

// InboxEntry 的公开视图不含 line；读取原始条目时 line 是文件协议的一部分。
function candidateLine(entry: InboxEntry): string {
  return (entry as InboxEntry & { line?: string }).line ?? '{}';
}
