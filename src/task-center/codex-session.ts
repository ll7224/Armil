/** Codex app-server and persistent rollout → the cockpit's common round shape. */
import type { InboxEntry } from './live-input.js';
import {
  buildRoundError,
  classifyProviderFault,
  cloneSessionGoalState,
  cloneSessionRound,
  entryDelivered,
  inputActor,
  inputAttachments,
  inputClientId,
  inputSkills,
  mergeSessionContextUsage,
  promptCacheFields,
  nonNegativeInt,
  positiveInt,
  publicSessionError,
  recordModelReport,
  rpcErrorText,
  selectSingleRequestMetric,
  sessionConclusion,
  sessionStepKind,
  type IncrementalReplayParser,
  type SessionContextUsage,
  type SessionGoalState,
  type SessionInput,
  type SessionRound,
  type SessionStep,
  type SingleRequestMetric,
} from './session.js';
import { parseCodexGoalPayload } from './codex-live.js';
import { appendStepOutputDelta, cloneReplayStep, setStepOutput, summarizeFileChanges, summarizeStepInput, type ParsedCodexRollout } from './session-replay-cache.js';

const CODEX_INTERNAL_GOAL_CONTEXT_RE = /^\s*<codex_internal_context\b[^>]*source=["'](?:goal|user_goal)["'][^>]*>[\s\S]*<\/codex_internal_context>\s*$/i;

/** 识别 Codex 目标模式自动注入的内部上下文消息（绝不展示为普通用户气泡）。 */
export function isCodexInternalGoalContext(text: string): boolean {
  return CODEX_INTERNAL_GOAL_CONTEXT_RE.test(text);
}

type Value = Record<string, any>;
const object = (value: unknown): value is Value => Boolean(value && typeof value === 'object' && !Array.isArray(value));
const objects = (value: unknown): Value[] => Array.isArray(value) ? value.filter(object) : [];
function parseRecord(line: string): Value | undefined {
  if (!line || !line.trimStart().startsWith('{')) return undefined;
  try {
    const value: unknown = JSON.parse(line);
    return object(value) ? value : undefined;
  } catch {
    return undefined;
  }
}
function records(log: string): Value[] {
  return log.split('\n').flatMap(line => {
    const value = parseRecord(line);
    return value ? [value] : [];
  });
}
function textOf(content: unknown): string {
  if (typeof content === 'string') return content;
  return objects(content).filter(block => ['text', 'Text', 'input_text', 'output_text'].includes(block.type) && typeof block.text === 'string').map(block => block.text).join('\n');
}
function reasoningTextOf(item: Value): string {
  const parts: string[] = [];
  const push = (value: unknown) => {
    if (typeof value === 'string') {
      if (value) parts.push(value);
    } else if (Array.isArray(value)) {
      for (const el of value) {
        if (typeof el === 'string') {
          if (el) parts.push(el);
        } else if (object(el) && typeof el.text === 'string' && el.text) {
          parts.push(el.text);
        }
      }
    }
  };
  push(item.summary);
  if (!parts.length && typeof item.text === 'string' && item.text) parts.push(item.text);
  if (!parts.length && item.content !== undefined) {
    const contentText = textOf(item.content);
    if (contentText) parts.push(contentText);
  }
  return parts.join('\n');
}
function display(value: unknown): string | undefined {
  return value === undefined || value === null ? undefined : typeof value === 'string' ? value : JSON.stringify(value, null, 2);
}
function statusOf(item: Value, defaultCompleted = false): SessionStep['status'] {
  if (item.error || typeof item.exitCode === 'number' && item.exitCode !== 0 || typeof item.exit_code === 'number' && item.exit_code !== 0) return 'failed';
  const status = String(item.status ?? '').toLowerCase();
  if (!status && defaultCompleted) return 'ok';
  return ['failed', 'declined', 'interrupted', 'cancelled', 'error'].includes(status) ? 'failed'
    : ['completed', 'complete', 'success', 'succeeded', 'done'].includes(status) ? 'ok' : 'running';
}
function argumentsOf(value: unknown): Record<string, unknown> {
  if (object(value)) return value;
  if (typeof value === 'string') { try { const parsed: unknown = JSON.parse(value); if (object(parsed)) return parsed; } catch {} return { input: value }; }
  return {};
}
function commandKind(item: Value): SessionStep['kind'] {
  const actions = objects(item.commandActions ?? item.parsed_cmd);
  if (actions.length && actions.every(action => action.type === 'read')) return 'read';
  if (actions.length && actions.every(action => ['read', 'search', 'list_files'].includes(action.type))) return 'search';
  return 'command';
}

/** O(1) 步骤索引：避免长轮次流式 delta 每次线性 round.steps.find 扫描 */
const roundStepMapCache = new WeakMap<SessionRound, Map<string, SessionStep>>();

function stepMapForRound(round: SessionRound): Map<string, SessionStep> {
  let map = roundStepMapCache.get(round);
  if (!map || map.size !== round.steps.length) {
    map = new Map();
    for (const step of round.steps) map.set(step.id, step);
    roundStepMapCache.set(round, map);
  }
  return map;
}

function addStepToRound(round: SessionRound, step: SessionStep): void {
  round.steps.push(step);
  const map = roundStepMapCache.get(round);
  if (map) map.set(step.id, step);
}

function updateItem(round: SessionRound, item: Value, completed: boolean): boolean | undefined {
  const id = String(item.id ?? item.call_id ?? '');
  if (!id) return;
  const type = String(item.type ?? '');
  if (['userMessage', 'UserMessage'].includes(type)) return;
  const stepMap = stepMapForRound(round);
  let step = stepMap.get(id);
  if (['agentMessage', 'AgentMessage'].includes(type)) {
    const text = typeof item.text === 'string' ? item.text : textOf(item.content);
    if (!step) { step = { kind: 'text', id, name: '说明' }; addStepToRound(round, step); }
    step.text = text;
    return;
  }
  if (type === 'reasoning' || type === 'Reasoning') {
    const text = reasoningTextOf(item);
    const status = statusOf(item, completed);
    if (!text.trim()) {
      if (step && step.kind === 'reasoning') {
        if (step.text?.trim()) {
          step.status = status;
        } else if (completed) {
          const idx = round.steps.indexOf(step);
          if (idx >= 0) round.steps.splice(idx, 1);
          stepMap.delete(id);
        }
      }
      return;
    }
    if (!step) {
      step = { kind: 'reasoning', id, name: '思考', text, status };
      addStepToRound(round, step);
    } else {
      step.kind = 'reasoning';
      step.name = '思考';
      step.text = text;
      step.status = status;
    }
    return;
  }
  if (type === 'contextCompaction' || type === 'ContextCompaction') {
    const status = statusOf(item, completed);
    const label = status === 'running' ? '正在自动压缩上下文…' : '上下文已自动压缩';
    if (!step) {
      step = { kind: 'compact', id, name: label, status };
      addStepToRound(round, step);
    } else {
      step.kind = 'compact';
      step.name = label;
      step.status = status;
    }
    return;
  }
  if (!step) { step = { kind: 'other', id, name: type || '工具调用' }; addStepToRound(round, step); }
  step.status = statusOf(item, completed);
  let output: string | undefined;
  if (type === 'commandExecution' || type === 'CommandExecution') {
    const command = Array.isArray(item.command) ? item.command.join(' ') : String(item.command ?? '');
    step.kind = commandKind(item); step.name = command.replace(/\s+/g, ' ').slice(0, 120) || '运行命令';
    step.input = summarizeStepInput({ command: item.command ?? command, ...(item.cwd ? { cwd: item.cwd } : {}) });
    output = display(item.aggregatedOutput ?? item.aggregated_output);
  } else if (type === 'fileChange' || type === 'FileChange') {
    output = display(item.changes);
    step.kind = 'edit'; step.name = '修改文件';
    if (item.changes !== undefined || !step.input) step.input = { changes: summarizeFileChanges(item.changes ?? [], output) };
  } else if (type === 'mcpToolCall' || type === 'McpToolCall') {
    step.name = `${item.server ?? 'MCP'}.${item.tool ?? '工具'}`;
    step.input = { server: item.server, tool: item.tool, arguments: item.arguments ?? {} };
    output = display(item.result ?? item.error);
  } else if (type === 'webSearch' || type === 'WebSearch') {
    step.kind = 'search'; step.name = '搜索'; step.input = { query: item.query, action: item.action };
    output = display(item.results ?? item.result);
  } else if (type === 'collabAgentToolCall' || type === 'CollabAgentToolCall') {
    const toolName = String(item.tool ?? 'collab');
    step.kind = 'other';
    step.name = toolName === 'spawnAgent' ? '派生子智能体' : toolName === 'wait' ? '等待子智能体' : toolName === 'closeAgent' ? '关闭子智能体' : '子智能体协作';
    step.input = {
      _codexCollab: true,
      tool: toolName,
      ...(item.prompt ? { prompt: item.prompt } : {}),
      ...(item.receiverThreadIds ? { receiverThreadIds: item.receiverThreadIds } : {}),
      ...(item.agentsStates ? { agentsStates: item.agentsStates } : {}),
    };
    output = display(item.agentsStates ?? item.output ?? item.result ?? item.error);
  } else {
    const fromWholeItem = item.arguments == null && item.input == null;
    step.input = summarizeStepInput(argumentsOf(fromWholeItem ? item : (item.arguments ?? item.input)), { dropResultFields: fromWholeItem });
    output = display(item.output ?? item.result ?? item.error);
  }
  return setStepOutput(step, output);
}

function finish(round: SessionRound, status?: string, error?: unknown, finalText?: string): void {
  const last = round.steps.at(-1);
  const conclusionStep = last?.kind === 'text' && last.name === '说明' ? last : undefined;
  const conclusion = sessionConclusion(finalText ?? conclusionStep?.text ?? '');
  const interruptedOrFailed = status === 'interrupted' || status === 'failed' || Boolean(error);
  round.state = interruptedOrFailed ? 'interrupted' : conclusion.state;
  const errorText = error ? display(error) : undefined;
  round.conclusion = conclusion.text || (errorText ? publicSessionError(errorText) : undefined);
  if (conclusionStep) round.steps.pop();
  for (let i = round.steps.length - 1; i >= 0; i--) {
    const step = round.steps[i];
    if (step.kind === 'reasoning' && !step.text?.trim()) {
      round.steps.splice(i, 1);
      continue;
    }
    if (step.status === 'running') {
      step.status = step.kind === 'reasoning' && !interruptedOrFailed ? 'ok' : 'failed';
      setStepOutput(step);
    }
  }
  if (interruptedOrFailed && (errorText || status === 'failed')) {
    round.error = buildRoundError(round, errorText);
  }
}

function parseCodexBreakdownUsed(raw: unknown): number | undefined {
  if (!object(raw)) return undefined;
  const total = nonNegativeInt(raw.totalTokens ?? raw.total_tokens);
  if (total !== undefined && total > 0) return total;
  const input = nonNegativeInt(raw.inputTokens ?? raw.input_tokens);
  const output = nonNegativeInt(raw.outputTokens ?? raw.output_tokens);
  if (input !== undefined || output !== undefined) {
    const sum = (input ?? 0) + (output ?? 0);
    if (sum > 0) return sum;
  }
  return total;
}

function parseCodexInputTokens(raw: unknown): number | undefined {
  if (!object(raw)) return undefined;
  return nonNegativeInt(raw.inputTokens ?? raw.input_tokens);
}

function parseCodexOutputTokens(raw: unknown): number | undefined {
  if (!object(raw)) return undefined;
  return nonNegativeInt(raw.outputTokens ?? raw.output_tokens);
}

function parseCodexTokenUsageObject(raw: unknown, updatedAt?: string): SessionContextUsage | undefined {
  if (!object(raw)) return undefined;
  const last = raw.last ?? raw.last_token_usage;
  const used = parseCodexBreakdownUsed(last);
  if (used === undefined) return undefined;
  const window = positiveInt(raw.modelContextWindow ?? raw.model_context_window);
  const breakdown = object(last) ? last : {};
  // OpenAI 口径：inputTokens 已含缓存读写
  const cache = promptCacheFields('inclusive', {
    input: nonNegativeInt(breakdown.inputTokens ?? breakdown.input_tokens),
    cacheRead: nonNegativeInt(breakdown.cachedInputTokens ?? breakdown.cached_input_tokens),
    cacheWrite: nonNegativeInt(breakdown.cacheWriteInputTokens ?? breakdown.cache_write_input_tokens),
    output: nonNegativeInt(breakdown.outputTokens ?? breakdown.output_tokens),
  });
  return {
    usedTokens: used,
    ...(window ? { contextWindowTokens: window } : {}),
    source: 'codex',
    ...(updatedAt ? { updatedAt } : {}),
    ...cache,
  };
}

function isCodexRequestEntry(entry: InboxEntry): boolean {
  return entry.method === 'turn/start'
    || entry.method === 'turn/steer'
    || entry.method === 'review/start'
    || (entry.method === 'thread/goal/set' && entry.kind === 'prompt');
}

function buildEntryBySeq(entries: InboxEntry[]): Map<number, InboxEntry> {
  return new Map(entries.map(entry => [entry.seq, entry]));
}

function buildRequestMaps(entries: InboxEntry[]): {
  requests: Map<number, InboxEntry>;
  origins: InboxEntry[];
  retriesByOrigin: Map<number, InboxEntry[]>;
  originOf: (entry: InboxEntry) => InboxEntry;
} {
  const requests = new Map<number, InboxEntry>();
  const origins: InboxEntry[] = [];
  const retriesByOrigin = new Map<number, InboxEntry[]>();
  for (const entry of entries) {
    if (!isCodexRequestEntry(entry)) continue;
    requests.set(entry.seq, entry);
    if (entry.kind !== 'retry') origins.push(entry);
    else if (entry.retryOf !== undefined) {
      const list = retriesByOrigin.get(entry.retryOf) ?? [];
      list.push(entry);
      retriesByOrigin.set(entry.retryOf, list);
    }
  }
  const originOf = (entry: InboxEntry) => requests.get(entry.retryOf ?? entry.seq) ?? entry;
  return { requests, origins, retriesByOrigin, originOf };
}

function toSessionInput(
  entry: InboxEntry,
  acked: number,
  options?: { injectedMidTurn?: boolean; insertedAfterStepId?: string },
): SessionInput {
  return {
    seq: entry.seq,
    text: entry.text ?? '',
    at: entry.at,
    delivered: entryDelivered(entry, acked),
    ...inputAttachments(entry),
    ...inputSkills(entry),
    ...inputActor(entry),
    ...inputClientId(entry),
    ...(options?.injectedMidTurn ? { injectedMidTurn: true, injectionKind: entry.injectionKind ?? 'native-steer' as const } : entry.injectionKind ? { injectionKind: entry.injectionKind } : {}),
    ...(options?.insertedAfterStepId ? { insertedAfterStepId: options.insertedAfterStepId } : {}),
  };
}

function mergeRoundWithRollout(liveRound: SessionRound, saved: RolloutRound): SessionStep[] {
  const live = new Map(liveRound.steps.map(step => [step.id, step]));
  const merged = saved.steps.map(step => {
    const streamed = live.get(step.id);
    if (!streamed) return { ...step };
    live.delete(step.id);
    const status = step.status ?? streamed.status;
    const useRolloutOutput = step.output !== undefined;
    const mergedOutput = useRolloutOutput ? step.output : streamed.output;
    const mergedOutputTruncated = useRolloutOutput ? step.outputTruncated : streamed.outputTruncated;
    const next: SessionStep = {
      ...streamed,
      ...(step.input || streamed.input ? { input: summarizeStepInput({ ...step.input, ...streamed.input }) } : {}),
      ...(mergedOutput !== undefined ? { output: mergedOutput } : {}),
      ...(status ? { status } : {}),
    };
    if (mergedOutputTruncated) next.outputTruncated = true;
    else delete next.outputTruncated;
    return next;
  });
  const mergedHasCompact = merged.some(step => step.kind === 'compact');
  const mergedHasReasoning = merged.some(step => step.kind === 'reasoning');
  return [
    ...merged,
    ...[...live.values()]
      .filter(step => step.kind !== 'text'
        && !(step.kind === 'compact' && mergedHasCompact)
        && !(step.kind === 'reasoning' && mergedHasReasoning))
      .map(step => ({ ...step })),
  ];
}

export interface CodexReplaySnapshot {
  rounds: SessionRound[];
  snapshotKeys: Array<string | undefined>;
  pendingInputs: SessionInput[];
  contextUsage?: SessionContextUsage;
  goal?: SessionGoalState;
}

export interface CodexReplayParser extends IncrementalReplayParser {
  /** Feed full log lines using two-pass response pre-indexing (for full rebuilds / parseCodexSessionRounds). */
  feedFullLines(lines: string[], entries: InboxEntry[], acked: number): void;
  /** Snapshot rounds, snapshot keys, pending inputs, and context usage with isolated clones. */
  snapshot(entries: InboxEntry[], acked: number): CodexReplaySnapshot;
  /** Whether any active turn is currently running. */
  hasRunningTurn(): boolean;
  /** Number of turns that have received turn/completed. */
  settledTurnCount(): number;
  /** Idempotently reconcile settled turns against persistent rollout-*.jsonl. */
  reconcileRollout(rollout: string | ParsedCodexRollout, rolloutVersion?: string): boolean;
  readonly reconciledRolloutVersion?: string;
  readonly reconciledSettledCount: number;
  readonly allSettledMatched: boolean;
  /** 本次尝试已退出且全部落定轮次均已对账，后续尝试写入同一线程时不再重读。 */
  readonly finalReconciled: boolean;
  markFinalReconciled(): void;
  /** 本次尝试在 app-server 日志中已知的全部 turnId（含目标续跑子轮），供外部 rollout 补读去重。 */
  knownTurnIds(): ReadonlySet<string>;
  /**
   * 开始了、还没收到 item/completed 的命令进程（Codex 报告的 processId）。命令跑得比让出时间长时，Codex 把它留在后台、
   * 这一轮照常结束；app-server 退出后进程仍在，但新的会话拿不回它的句柄（探针 scripts/probes/cockpit/codex-background.mjs，0.172.0）。
   */
  openProcessIds(): number[];
  clone(): CodexReplayParser;
}

function mergeGoalRounds(
  group: Array<{ turnId: string; round: SessionRound; snapshotKey?: string; seqKey?: number }>,
): { round: SessionRound; snapshotKey?: string; seqKey?: number } {
  if (group.length === 1) {
    const only = group[0];
    const round = only.round.goalContinuation
      ? { ...only.round, goalContinuationIndex: undefined }
      : only.round;
    if (round.goalContinuationIndex === undefined && 'goalContinuationIndex' in round) {
      delete (round as SessionRound).goalContinuationIndex;
    }
    return {
      round,
      snapshotKey: only.snapshotKey,
      ...(only.seqKey !== undefined ? { seqKey: only.seqKey } : {}),
    };
  }
  const first = group[0];
  const last = group[group.length - 1];
  const mergedSteps: SessionStep[] = [];
  const seenStepIds = new Set<string>();
  const pushUniqueStep = (step: SessionStep, subIdx: number) => {
    let id = step.id;
    if (seenStepIds.has(id)) {
      let n = subIdx + 1;
      while (seenStepIds.has(`${step.id}#${n}`)) n++;
      id = `${step.id}#${n}`;
    }
    seenStepIds.add(id);
    const copy = cloneReplayStep(step);
    copy.id = id;
    mergedSteps.push(copy);
  };

  let totalDurationMs = 0;
  let hasDuration = false;
  let totalOutputTokens = 0;
  let hasOutputTokens = false;
  let lastReqOut: number | undefined;
  let lastReqMs: number | undefined;
  let latestSnapshotKey: string | undefined;

  for (let i = 0; i < group.length; i++) {
    const item = group[i];
    const r = item.round;
    for (const step of r.steps) pushUniqueStep(step, i);
    if (i < group.length - 1) {
      if (r.conclusion?.trim()) {
        pushUniqueStep({ kind: 'text', id: `codex-goal-conclusion-${item.turnId}`, name: '说明', text: r.conclusion }, i);
      }
      pushUniqueStep({ kind: 'goal_check', id: `codex-goal-cont-${group[i + 1].turnId}`, name: '目标继续推进', status: 'ok' }, i);
    }
    if (r.durationMs !== undefined) {
      totalDurationMs += r.durationMs;
      hasDuration = true;
    }
    if (r.outputTokens !== undefined) {
      totalOutputTokens += r.outputTokens;
      hasOutputTokens = true;
    }
    if (r.lastRequestOutputTokens !== undefined && r.lastRequestDurationMs !== undefined) {
      lastReqOut = r.lastRequestOutputTokens;
      lastReqMs = r.lastRequestDurationMs;
    }
    if (r.state !== 'running' && item.snapshotKey) {
      latestSnapshotKey = item.snapshotKey;
    }
  }
  if (!latestSnapshotKey) latestSnapshotKey = last.snapshotKey ?? first.snapshotKey;

  const mergedRound: SessionRound = {
    number: first.round.number,
    inputs: first.round.inputs.map(inp => ({ ...inp })),
    steps: mergedSteps,
    state: last.round.state,
    ...(last.round.conclusion !== undefined ? { conclusion: last.round.conclusion } : {}),
    ...(hasDuration ? { durationMs: totalDurationMs } : {}),
    ...(hasOutputTokens ? { outputTokens: totalOutputTokens } : {}),
    ...(lastReqOut !== undefined ? { lastRequestOutputTokens: lastReqOut } : {}),
    ...(lastReqMs !== undefined ? { lastRequestDurationMs: lastReqMs } : {}),
    ...(last.round.thinkingTokens !== undefined ? { thinkingTokens: last.round.thinkingTokens } : {}),
    ...(first.round.source ? { source: first.round.source } : {}),
    // 已有用户输入锚定（如首轮/斜杠 /goal）时呈现为正常单轮执行流；仅无用户输入兜底时保留无编号目标头
    ...(first.round.inputs.length === 0 && first.round.goalContinuation ? { goalContinuation: true } : {}),
    ...(last.round.error ? { error: { ...last.round.error } } : {}),
  };
  return {
    round: mergedRound,
    snapshotKey: latestSnapshotKey,
    ...(first.seqKey !== undefined ? { seqKey: first.seqKey } : {}),
  };
}

class CodexAppServerReplayParser implements CodexReplayParser {
  private _stableOffset = 0;
  private _consumedBytes = 0;
  private primaryThreadId?: string;
  private _liveContextUsage?: SessionContextUsage;
  private _rolloutContextUsage?: SessionContextUsage;
  private _goalState?: SessionGoalState;
  private _goalCleared = false;
  private goalTurnIds = new Set<string>();
  private goalContinuationCount = 0;
  private settledGoalResponseSeqs = new Set<number>();
  private maxSettledGoalSeq = 0;
  private nextGoalGroupId = 0;
  private currentGoalGroupId?: number;
  private goalGroupNeedsNew = false;
  private turnGoalGroup = new Map<string, number>();
  private roundOrder = new Map<string, number>();
  private nextRoundOrder = 0;
  private _reconciledRolloutVersion?: string;
  private _reconciledSettledCount = 0;
  private _allSettledMatched = false;
  private _finalReconciled = false;
  /** 命令 item id → 进程号：item/started 带 processId 时记下，item/completed 时去掉 */
  private openProcesses = new Map<string, number>();
  /** 每轮输入/输出 token（#251 tok/s 与协作尝试用量）：上一次看到的累计值、每轮起点、没有累计值时按 last 累加的结果 */
  private lastSeenTotalInput?: number;
  private turnInputBase = new Map<string, number>();
  private turnInputFallback = new Map<string, number>();
  private lastSeenTotalOutput?: number;
  private turnOutputBase = new Map<string, number>();
  private turnOutputFallback = new Map<string, number>();

  private rejected = new Set<number>();
  private rejectedErrors = new Map<number, string>();
  private turnInputs = new Map<string, InboxEntry[]>();
  private assigned = new Set<number>();
  private fallbackAssigned = new Map<number, string>();
  private rounds = new Map<string, SessionRound>();
  private settledTurnIds = new Set<string>();
  private settledSnapshotCache = new Map<string, SessionRound>();
  private reconciledRolloutSteps = new Map<string, SessionStep[]>();
  private used = new Set<number>();
  private unmatchedResponseIds = new Set<number>();
  private unassignedTurnIds = new Set<string>();
  private forceReparse = false;

  get stableOffset(): number { return this._stableOffset; }
  get stableRounds(): SessionRound[] { return []; }
  get contextUsage(): SessionContextUsage | undefined {
    const usage = this._liveContextUsage ?? this._rolloutContextUsage;
    return usage ? { ...usage } : undefined;
  }
  get goalState(): SessionGoalState | undefined {
    return cloneSessionGoalState(this._goalState);
  }
  get goalCleared(): boolean {
    return this._goalCleared;
  }
  get reconciledRolloutVersion(): string | undefined { return this._reconciledRolloutVersion; }
  get reconciledSettledCount(): number { return this._reconciledSettledCount; }
  get allSettledMatched(): boolean { return this._allSettledMatched; }
  get finalReconciled(): boolean { return this._finalReconciled; }
  markFinalReconciled(): void { this._finalReconciled = true; }
  knownTurnIds(): ReadonlySet<string> { return new Set(this.rounds.keys()); }
  openProcessIds(): number[] { return [...this.openProcesses.values()]; }

  usedKeys(): ReadonlySet<string> {
    return new Set([...this.used].map(seq => `1:${seq}`));
  }

  hasRunningTurn(): boolean {
    for (const round of this.rounds.values()) {
      if (round.state === 'running') return true;
    }
    return false;
  }

  settledTurnCount(): number {
    return this.settledTurnIds.size;
  }

  needsFullReparse(newEntries?: InboxEntry[]): boolean {
    if (this.forceReparse) return true;
    if (!newEntries?.length || !this.unmatchedResponseIds.size) return false;
    return newEntries.some(entry =>
      (isCodexRequestEntry(entry)
        || entry.method === 'thread/goal/set'
        || entry.method === 'thread/goal/get'
        || entry.method === 'thread/goal/clear')
      && this.unmatchedResponseIds.has(entry.seq),
    );
  }

  clone(): CodexReplayParser {
    const copy = new CodexAppServerReplayParser();
    copy._stableOffset = this._stableOffset;
    copy._consumedBytes = this._consumedBytes;
    copy.primaryThreadId = this.primaryThreadId;
    copy._liveContextUsage = this._liveContextUsage ? { ...this._liveContextUsage } : undefined;
    copy._rolloutContextUsage = this._rolloutContextUsage ? { ...this._rolloutContextUsage } : undefined;
    copy._goalState = cloneSessionGoalState(this._goalState);
    copy._goalCleared = this._goalCleared;
    copy.goalTurnIds = new Set(this.goalTurnIds);
    copy.goalContinuationCount = this.goalContinuationCount;
    copy.settledGoalResponseSeqs = new Set(this.settledGoalResponseSeqs);
    copy.maxSettledGoalSeq = this.maxSettledGoalSeq;
    copy.nextGoalGroupId = this.nextGoalGroupId;
    copy.currentGoalGroupId = this.currentGoalGroupId;
    copy.goalGroupNeedsNew = this.goalGroupNeedsNew;
    copy.turnGoalGroup = new Map(this.turnGoalGroup);
    copy.roundOrder = new Map(this.roundOrder);
    copy.nextRoundOrder = this.nextRoundOrder;
    copy._reconciledRolloutVersion = this._reconciledRolloutVersion;
    copy._reconciledSettledCount = this._reconciledSettledCount;
    copy._allSettledMatched = this._allSettledMatched;
    copy._finalReconciled = this._finalReconciled;
    copy.openProcesses = new Map(this.openProcesses);
    copy.lastSeenTotalInput = this.lastSeenTotalInput;
    copy.turnInputBase = new Map(this.turnInputBase);
    copy.turnInputFallback = new Map(this.turnInputFallback);
    copy.lastSeenTotalOutput = this.lastSeenTotalOutput;
    copy.turnOutputBase = new Map(this.turnOutputBase);
    copy.turnOutputFallback = new Map(this.turnOutputFallback);
    copy.rejected = new Set(this.rejected);
    copy.rejectedErrors = new Map(this.rejectedErrors);
    copy.turnInputs = new Map([...this.turnInputs.entries()].map(([k, list]) => [k, list.slice()]));
    copy.assigned = new Set(this.assigned);
    copy.fallbackAssigned = new Map(this.fallbackAssigned);
    copy.rounds = new Map([...this.rounds.entries()].map(([k, r]) => [k, r.state === 'running' ? cloneSessionRound(r) : r]));
    copy.settledTurnIds = new Set(this.settledTurnIds);
    copy.settledSnapshotCache = new Map(this.settledSnapshotCache);
    copy.reconciledRolloutSteps = new Map(this.reconciledRolloutSteps);
    copy.used = new Set(this.used);
    copy.unmatchedResponseIds = new Set(this.unmatchedResponseIds);
    copy.unassignedTurnIds = new Set(this.unassignedTurnIds);
    copy.forceReparse = this.forceReparse;
    return copy;
  }

  private seedPrimaryThreadId(allEntries: Map<number, InboxEntry>): void {
    if (this.primaryThreadId) return;
    for (const entry of allEntries.values()) {
      const req = parseRecord(entry.line ?? '');
      const tid = req?.params?.threadId;
      if (typeof tid === 'string' && tid) {
        this.primaryThreadId = tid;
        return;
      }
    }
  }

  private runningTurnId(): string | undefined {
    let latestTurnId: string | undefined;
    let latestOrder = -1;
    for (const [turnId, round] of this.rounds.entries()) {
      if (round.state !== 'running') continue;
      const ord = this.roundOrder.get(turnId) ?? 0;
      if (ord >= latestOrder) {
        latestOrder = ord;
        latestTurnId = turnId;
      }
    }
    return latestTurnId;
  }

  private assignTurnInput(turnId: string, entry: InboxEntry, originOf: (e: InboxEntry) => InboxEntry, acked: number, fromResponse: boolean): void {
    const origin = originOf(entry);
    if (fromResponse) {
      const prevFallback = this.fallbackAssigned.get(origin.seq);
      if (prevFallback !== undefined && prevFallback !== turnId) {
        this.forceReparse = true;
      }
      if (this.unassignedTurnIds.has(turnId) && !this.rounds.has(turnId)) {
        this.forceReparse = true;
      }
      if (this.rounds.get(turnId)?.goalContinuation) {
        this.forceReparse = true;
      }
    }
    const inputs = this.turnInputs.get(turnId) ?? [];
    if (!inputs.some(input => input.seq === origin.seq)) inputs.push(origin);
    this.turnInputs.set(turnId, inputs);
    this.assigned.add(origin.seq);
    const existing = this.rounds.get(turnId);
    if (existing && !this.used.has(origin.seq)) {
      const isMidTurn = existing.inputs.length > 0;
      const afterStepId = isMidTurn ? existing.steps.at(-1)?.id : undefined;
      const nextInput = toSessionInput(origin, acked, {
        ...(isMidTurn ? { injectedMidTurn: true } : {}),
        ...(afterStepId ? { insertedAfterStepId: afterStepId } : {}),
      });
      if (existing.state !== 'running') {
        const mutable = cloneSessionRound(existing);
        this.rounds.set(turnId, mutable);
        this.settledSnapshotCache.delete(turnId);
        mutable.inputs.push(nextInput);
        mutable.inputs.sort((a, b) => a.seq - b.seq);
      } else {
        existing.inputs.push(nextInput);
        existing.inputs.sort((a, b) => a.seq - b.seq);
      }
      this.used.add(origin.seq);
    }
  }

  private hasPendingActiveGoalSet(allEntries: Map<number, InboxEntry>, currentByteOffset?: number): boolean {
    for (const entry of allEntries.values()) {
      if (
        entry.method !== 'thread/goal/set'
        || entry.seq <= this.maxSettledGoalSeq
        || this.settledGoalResponseSeqs.has(entry.seq)
        || this.rejected.has(entry.seq)
      ) {
        continue;
      }
      if (currentByteOffset !== undefined && entry.logOffset !== undefined && entry.logOffset > currentByteOffset) {
        continue;
      }
      const req = parseRecord(entry.line ?? '');
      if (req?.params?.status === 'active') return true;
    }
    return false;
  }

  private handleResponse(
    message: Value,
    requests: Map<number, InboxEntry>,
    allEntries: Map<number, InboxEntry>,
    originOf: (e: InboxEntry) => InboxEntry,
    acked: number,
    mode: 'turn_binding' | 'goal_state' | 'all' = 'all',
  ): void {
    const id = Number(message.id);
    if (!Number.isSafeInteger(id)) return;
    const rawEntry = allEntries.get(id);
    if (rawEntry?.method === 'thread/start' || rawEntry?.method === 'thread/resume') {
      if (!message.error && typeof message.result?.thread?.id === 'string' && message.result.thread.id) {
        this.primaryThreadId = message.result.thread.id;
      }
      return;
    }
    if (!rawEntry && !message.error && typeof message.result?.thread?.id === 'string' && message.result.thread.id && !this.primaryThreadId) {
      this.primaryThreadId = message.result.thread.id;
    }
    if (rawEntry?.method === 'thread/goal/set' || rawEntry?.method === 'thread/goal/get') {
      if (mode === 'turn_binding') {
        if (message.error && requests.has(id)) {
          this.rejected.add(rawEntry.seq);
          const errMsg = typeof message.error?.message === 'string' && message.error.message.trim()
            ? message.error.message.trim()
            : display(message.error) ?? '请求被 Codex 拒绝';
          this.rejectedErrors.set(rawEntry.seq, errMsg);
        }
        return;
      }
      this.settledGoalResponseSeqs.add(id);
      this.maxSettledGoalSeq = Math.max(this.maxSettledGoalSeq, id);
      if (!message.error) {
        const prevObjective = this._goalState?.objective;
        const prevStatus = this._goalState?.status;
        const parsed = parseCodexGoalPayload(
          message.result?.goal,
          this._goalState,
          rawEntry.method === 'thread/goal/set' ? 'user' : 'engine',
        );
        this._goalState = parsed;
        this._goalCleared = !parsed;
        if (parsed?.status === 'active') {
          const req = parseRecord(rawEntry.line ?? '');
          const hasExplicitObjective = typeof req?.params?.objective === 'string' && req.params.objective.trim().length > 0;
          const startedFreshGoal = rawEntry.method === 'thread/goal/set'
            && hasExplicitObjective
            && (prevStatus === undefined || prevStatus === 'complete' || (prevObjective !== undefined && prevObjective !== parsed.objective));
          const runningTurn = this.runningTurnId();
          if (runningTurn && rawEntry.kind !== 'prompt' && !this.turnGoalGroup.has(runningTurn)) {
            // withInitialPrompt：首轮 turn/start 已在跑，随后紧跟 protocol 型 thread/goal/set -> 归入同一目标轮
            const gid = ++this.nextGoalGroupId;
            this.currentGoalGroupId = gid;
            this.goalGroupNeedsNew = false;
            this.turnGoalGroup.set(runningTurn, gid);
          } else if (startedFreshGoal || !this.currentGoalGroupId) {
            this.goalGroupNeedsNew = true;
          }
          if (this.unassignedTurnIds.size > 0) {
            this.forceReparse = true;
          }
        } else if (!parsed || parsed.status === 'complete') {
          this.goalGroupNeedsNew = true;
        }
      } else if (requests.has(id)) {
        this.rejected.add(rawEntry.seq);
        const errMsg = typeof message.error?.message === 'string' && message.error.message.trim()
          ? message.error.message.trim()
          : display(message.error) ?? '请求被 Codex 拒绝';
        this.rejectedErrors.set(rawEntry.seq, errMsg);
      }
      return;
    }
    if (rawEntry?.method === 'thread/goal/clear') {
      if (mode === 'turn_binding') return;
      this.settledGoalResponseSeqs.add(id);
      this.maxSettledGoalSeq = Math.max(this.maxSettledGoalSeq, id);
      if (!message.error) {
        this._goalState = undefined;
        this._goalCleared = true;
        this.goalTurnIds.clear();
        this.currentGoalGroupId = undefined;
        this.goalGroupNeedsNew = true;
      }
      return;
    }
    if (mode === 'goal_state') {
      // 全量两阶段回放（feedFullLines）的第二阶段按真实时间顺序走过 turn/steer 回包行：
      // 在此处回填轮内引导的锚点步骤 ID，确保重启重放与增量流式解析 100% 一致。
      const entry = requests.get(id);
      if (entry && !message.error && entry.method === 'turn/steer') {
        const origin = originOf(entry);
        const req = parseRecord(entry.line ?? '');
        const turnId = message.result?.turn?.id ?? message.result?.turnId ?? req?.params?.expectedTurnId;
        const round = typeof turnId === 'string' && turnId ? this.rounds.get(turnId) : undefined;
        if (round) {
          const targetInput = round.inputs.find(inp => inp.seq === origin.seq);
          if (targetInput && round.inputs[0]?.seq !== origin.seq) {
            targetInput.injectedMidTurn = true;
            targetInput.injectionKind = origin.injectionKind ?? 'native-steer';
            const afterStepId = round.steps.at(-1)?.id;
            if (afterStepId) targetInput.insertedAfterStepId = afterStepId;
            this.settledSnapshotCache.delete(turnId as string);
          }
        }
      }
      return;
    }
    const entry = requests.get(id);
    if (!entry) {
      this.unmatchedResponseIds.add(id);
      return;
    }
    if (message.error) {
      const origin = originOf(entry);
      if (this.fallbackAssigned.has(origin.seq)) {
        this.forceReparse = true;
      }
      this.rejected.add(entry.seq);
      const errMsg = rpcErrorText(message.error, '请求被 Codex 拒绝');
      this.rejectedErrors.set(entry.seq, errMsg);
      return;
    }
    const request = parseRecord(entry.line ?? '');
    const turnId = message.result?.turn?.id
      ?? message.result?.turnId
      ?? (entry.method === 'turn/steer' ? request?.params?.expectedTurnId : undefined);
    if (typeof turnId === 'string' && turnId) {
      this.assignTurnInput(turnId, entry, originOf, acked, true);
    }
  }

  private ensureRound(turnId: string, acked: number, allowGoalContinuation = false): SessionRound | undefined {
    if (!turnId) return undefined;
    const existing = this.rounds.get(turnId);
    const inputs = this.turnInputs.get(turnId);
    if (existing) {
      if (inputs?.length) {
        for (const entry of inputs) {
          if (!this.used.has(entry.seq)) {
            existing.inputs.push(toSessionInput(entry, acked));
            this.used.add(entry.seq);
          }
        }
      }
      return existing;
    }
    if (inputs?.length) {
      const round: SessionRound = { number: this.rounds.size + 1, inputs: [], steps: [], state: 'running' };
      this.rounds.set(turnId, round);
      this.roundOrder.set(turnId, ++this.nextRoundOrder);
      for (const entry of inputs) {
        if (!this.used.has(entry.seq)) {
          round.inputs.push(toSessionInput(entry, acked));
          this.used.add(entry.seq);
        }
      }
      return round;
    }
    if (!allowGoalContinuation) return undefined;
    const continuationIndex = ++this.goalContinuationCount;
    if (!this.currentGoalGroupId || this.goalGroupNeedsNew) {
      this.currentGoalGroupId = ++this.nextGoalGroupId;
      this.goalGroupNeedsNew = false;
    }
    this.turnGoalGroup.set(turnId, this.currentGoalGroupId);
    const round: SessionRound = {
      number: this.rounds.size + 1,
      inputs: [],
      steps: [],
      state: 'running',
      goalContinuation: true,
      goalContinuationIndex: continuationIndex,
    };
    this.rounds.set(turnId, round);
    this.roundOrder.set(turnId, ++this.nextRoundOrder);
    return round;
  }

  private handleNotification(
    message: Value,
    requests: Map<number, InboxEntry>,
    allEntries: Map<number, InboxEntry>,
    originOf: (e: InboxEntry) => InboxEntry,
    acked: number,
    currentByteOffset?: number,
  ): void {
    const params = object(message.params) ? message.params : {};
    const notifThreadId = typeof params.threadId === 'string' && params.threadId
      ? params.threadId
      : typeof params.thread?.id === 'string' && params.thread.id
        ? params.thread.id
        : undefined;
    if (message.method === 'thread/started') {
      if (!this.primaryThreadId && notifThreadId) this.primaryThreadId = notifThreadId;
      return;
    }
    // 严格隔离非主线程通知（如 Codex multi_agent_v1 子智能体线程），防止子智能体对话误入主会话或被标成目标续跑
    if (this.primaryThreadId && notifThreadId && notifThreadId !== this.primaryThreadId) {
      return;
    }
    if (message.method === 'thread/goal/updated') {
      const goalTurnId = typeof params.turnId === 'string' && params.turnId ? params.turnId : undefined;
      if (goalTurnId) this.goalTurnIds.add(goalTurnId);
      const parsed = parseCodexGoalPayload(params.goal, this._goalState, 'engine');
      if (parsed) {
        if (this.goalTurnIds.size > 0) parsed.iterations = Math.max(parsed.iterations ?? 0, this.goalTurnIds.size);
        this._goalState = parsed;
        this._goalCleared = false;
        if (parsed.status === 'complete') {
          this.goalGroupNeedsNew = true;
        }
        if (parsed.status === 'active' && ((goalTurnId && this.unassignedTurnIds.has(goalTurnId)) || this.unassignedTurnIds.size > 0)) {
          this.forceReparse = true;
        }
      }
      return;
    }
    if (message.method === 'thread/goal/cleared') {
      this._goalState = undefined;
      this._goalCleared = true;
      this.goalTurnIds.clear();
      this.currentGoalGroupId = undefined;
      this.goalGroupNeedsNew = true;
      for (const entry of allEntries.values()) {
        if (
          entry.method === 'thread/goal/set'
          && (currentByteOffset === undefined || entry.logOffset === undefined || entry.logOffset <= currentByteOffset)
        ) {
          this.maxSettledGoalSeq = Math.max(this.maxSettledGoalSeq, entry.seq);
        }
      }
      return;
    }
    if (message.method === 'thread/tokenUsage/updated') {
      const parsed = parseCodexTokenUsageObject(params.tokenUsage);
      if (parsed) this._liveContextUsage = mergeSessionContextUsage(this._liveContextUsage, parsed);
      this.trackOutputTokens(params, acked);
      return;
    }
    if (message.method === 'thread/compacted' || message.method === 'contextCompacted') {
      const targetTurnId = String(params.turnId ?? params.turn?.id ?? '');
      const activeRound = (targetTurnId ? this.rounds.get(targetTurnId) : undefined)
        ?? [...this.rounds.values()].reverse().find(candidate => candidate.state === 'running');
      if (activeRound) {
        const lastStep = activeRound.steps.at(-1);
        if (lastStep?.kind === 'compact') {
          lastStep.status = 'ok';
          lastStep.name = '上下文已自动压缩';
        } else {
          activeRound.steps.push({
            kind: 'compact',
            id: `codex-compact-${activeRound.number}-${activeRound.steps.length}`,
            name: '上下文已自动压缩',
            status: 'ok',
          });
        }
      }
      return;
    }
    const turnId = String(params.turnId ?? params.turn?.id ?? '');
    const pendingActiveGoal = !this.hasRunningTurn() && this.hasPendingActiveGoalSet(allEntries, currentByteOffset);
    if (message.method === 'turn/started' && turnId) {
      if (this.turnInputs.has(turnId)) {
        const bound = this.turnInputs.get(turnId) ?? [];
        const isNormalTurn = bound.some(candidate => candidate.method === 'turn/start' || candidate.method === 'review/start');
        if (isNormalTurn) {
          this.currentGoalGroupId = undefined;
          this.goalGroupNeedsNew = true;
          if (this._goalState?.status === 'complete') {
            this._goalState = undefined;
            this._goalCleared = true;
          }
        }
      } else {
        const goalActiveNow = this._goalState?.status === 'active' || this.goalTurnIds.has(turnId) || pendingActiveGoal;
        const candidates = [...requests.values()]
          .filter(candidate =>
            !this.rejected.has(candidate.seq)
            && !this.assigned.has(originOf(candidate).seq)
            && (currentByteOffset === undefined || candidate.logOffset === undefined || candidate.logOffset <= currentByteOffset),
          )
          .sort((a, b) => a.seq - b.seq);
        // 活跃目标期间仅绑定对应 prompt 型 thread/goal/set，防止自主续跑轮抢占后续排队的普通 turn/start
        const entry = goalActiveNow
          ? candidates.find(candidate => candidate.method === 'thread/goal/set' && candidate.kind === 'prompt')
          : candidates.find(candidate =>
              candidate.method === 'turn/start'
              || candidate.method === 'review/start'
              || (candidate.method === 'thread/goal/set' && candidate.kind === 'prompt'),
            );
        if (entry) {
          this.fallbackAssigned.set(originOf(entry).seq, turnId);
          this.assignTurnInput(turnId, entry, originOf, acked, false);
          if (entry.method === 'thread/goal/set') {
            this.goalTurnIds.add(turnId);
            const gid = ++this.nextGoalGroupId;
            this.currentGoalGroupId = gid;
            this.goalGroupNeedsNew = false;
            this.turnGoalGroup.set(turnId, gid);
          } else {
            this.currentGoalGroupId = undefined;
            this.goalGroupNeedsNew = true;
            if (this._goalState?.status === 'complete') {
              this._goalState = undefined;
              this._goalCleared = true;
            }
          }
        } else if (goalActiveNow) {
          this.goalTurnIds.add(turnId);
          this.ensureRound(turnId, acked, true);
        }
      }
    }
    if (!message.method || !turnId) return;
    const allowContinuation = this.goalTurnIds.has(turnId) || this._goalState?.status === 'active' || pendingActiveGoal;
    let round = this.ensureRound(turnId, acked, allowContinuation);
    if (!round) {
      this.unassignedTurnIds.add(turnId);
      return; // Resume's old thread/history is not a newly submitted cockpit turn.
    }
    if (round.state !== 'running') {
      round = cloneSessionRound(round);
      this.rounds.set(turnId, round);
      this.settledSnapshotCache.delete(turnId);
    }
    // thread/start 的默认模型和 turn/start 的请求回显都不是这一次执行的回执。
    if (message.method === 'turn/started' || message.method === 'turn/completed' || message.method === 'model/rerouted') {
      const model = message.method === 'model/rerouted' ? params.toModel : params.turn?.model;
      const effort = params.turn?.reasoningEffort ?? params.turn?.effort;
      recordModelReport(round, model, effort);
    }
    if (message.method === 'item/started' || message.method === 'item/completed') {
      if (object(params.item)) {
        updateItem(round, params.item, message.method === 'item/completed');
        this.trackProcess(params.item, message.method === 'item/completed');
      }
    } else if (message.method === 'item/agentMessage/delta') {
      const id = String(params.itemId ?? '');
      if (!id) return;
      const stepMap = stepMapForRound(round);
      let step = stepMap.get(id);
      if (!step) { step = { kind: 'text', id, name: '说明', text: '' }; addStepToRound(round, step); }
      step.text = (step.text ?? '') + String(params.delta ?? '');
    } else if (message.method === 'item/commandExecution/outputDelta') {
      const id = String(params.itemId ?? '');
      const step = stepMapForRound(round).get(id);
      if (step?.status === 'running') {
        appendStepOutputDelta(step, String(params.delta ?? ''));
      }
    } else if (message.method === 'item/reasoning/summaryPartAdded') {
      const id = String(params.itemId ?? '');
      const summaryIndex = Number(params.summaryIndex ?? 0);
      if (!id || !(summaryIndex > 0)) return;
      const candidate = stepMapForRound(round).get(id);
      const step = candidate?.kind === 'reasoning' ? candidate : undefined;
      if (step && step.text && !step.text.endsWith('\n')) {
        step.text += '\n';
      }
    } else if (message.method === 'item/reasoning/summaryTextDelta' || message.method === 'item/reasoning/textDelta') {
      const id = String(params.itemId ?? '');
      const delta = typeof params.delta === 'string' ? params.delta : '';
      if (!id || !delta) return;
      const stepMap = stepMapForRound(round);
      let step = stepMap.get(id);
      if (!step) {
        step = { kind: 'reasoning', id, name: '思考', text: '', status: 'running' };
        addStepToRound(round, step);
      }
      step.text = (step.text ?? '') + delta;
    } else if (message.method === 'turn/completed') {
      finish(round, params.turn?.status, params.turn?.error ? rpcErrorText(params.turn.error) : undefined);
      this._finalReconciled = false;
      this._allSettledMatched = false;
      const duration = params.turn?.durationMs;
      if (typeof duration === 'number') round.durationMs = duration;
      this.settledTurnIds.add(turnId);
      this.settledSnapshotCache.delete(turnId);
      if (!this.hasRunningTurn()) {
        this._stableOffset = this._consumedBytes;
      }
    }
  }

  /**
   * 每轮输出 token（#251 tok/s）：thread/tokenUsage/updated 的 total 按这一轮开始时的累计值取增量；
   * 没有 total 时把 last 累加。通知没带 turnId 时记到正在运行的那一轮。
   */
  private trackOutputTokens(params: Value, acked: number): void {
    const tokenUsage = object(params.tokenUsage) ? params.tokenUsage : undefined;
    const totalRaw = tokenUsage?.total ?? tokenUsage?.total_token_usage;
    const lastRaw = tokenUsage?.last ?? tokenUsage?.last_token_usage;
    const totalIn = parseCodexInputTokens(totalRaw);
    const lastIn = parseCodexInputTokens(lastRaw);
    const totalOut = parseCodexOutputTokens(totalRaw);
    const lastOut = parseCodexOutputTokens(lastRaw);
    const usageTurnId = String(params.turnId ?? params.turn?.id ?? '')
      || [...this.rounds.entries()].reverse().find(([, candidate]) => candidate.state === 'running')?.[0]
      || '';
    const targetRound = usageTurnId ? (this.rounds.get(usageTurnId) ?? this.ensureRound(usageTurnId, acked)) : undefined;
    if (targetRound && usageTurnId) {
      if (totalIn !== undefined) {
        if (!this.turnInputBase.has(usageTurnId)) {
          const baseline = this.lastSeenTotalInput !== undefined && totalIn >= this.lastSeenTotalInput
            ? this.lastSeenTotalInput
            : (lastIn !== undefined && totalIn >= lastIn ? totalIn - lastIn : 0);
          this.turnInputBase.set(usageTurnId, baseline);
        }
        const delta = Math.max(0, totalIn - this.turnInputBase.get(usageTurnId)!);
        if (delta > 0) targetRound.inputTokens = delta;
        this.lastSeenTotalInput = totalIn;
      } else if (lastIn !== undefined && lastIn > 0) {
        const nextIn = (this.turnInputFallback.get(usageTurnId) ?? 0) + lastIn;
        this.turnInputFallback.set(usageTurnId, nextIn);
        targetRound.inputTokens = nextIn;
      }
      if (totalOut !== undefined) {
        if (!this.turnOutputBase.has(usageTurnId)) {
          const baseline = this.lastSeenTotalOutput !== undefined && totalOut >= this.lastSeenTotalOutput
            ? this.lastSeenTotalOutput
            : (lastOut !== undefined && totalOut >= lastOut ? totalOut - lastOut : 0);
          this.turnOutputBase.set(usageTurnId, baseline);
        }
        const delta = Math.max(0, totalOut - this.turnOutputBase.get(usageTurnId)!);
        if (delta > 0) targetRound.outputTokens = delta;
        this.lastSeenTotalOutput = totalOut;
      } else if (lastOut !== undefined && lastOut > 0) {
        const nextOut = (this.turnOutputFallback.get(usageTurnId) ?? 0) + lastOut;
        this.turnOutputFallback.set(usageTurnId, nextOut);
        targetRound.outputTokens = nextOut;
      }
    } else {
      if (totalIn !== undefined) this.lastSeenTotalInput = totalIn;
      if (totalOut !== undefined) this.lastSeenTotalOutput = totalOut;
    }
  }

  /** 记下 / 去掉命令进程：只认 commandExecution，processId 是 Codex 报告的进程号（字符串） */
  private trackProcess(item: Value, completed: boolean): void {
    if (item.type !== 'commandExecution' && item.type !== 'CommandExecution') return;
    const id = String(item.id ?? '');
    const pid = Number(item.processId);
    if (completed || !Number.isSafeInteger(pid) || pid <= 0) this.openProcesses.delete(id);
    else this.openProcesses.set(id, pid);
  }

  feedFullLines(lines: string[], entries: InboxEntry[], acked: number): void {
    const { requests, originOf } = buildRequestMaps(entries);
    const allEntries = buildEntryBySeq(entries);
    this.seedPrimaryThreadId(allEntries);
    const parsed: Array<{ message: Value; bytes: number }> = [];
    for (const line of lines) {
      const bytes = Buffer.byteLength(`${line}\n`);
      const message = parseRecord(line);
      if (message) parsed.push({ message, bytes });
      else this._consumedBytes += bytes;
    }
    // Pass 1: resolve turn-binding JSON-RPC responses and primaryThreadId first (never mutate chronological goal state here).
    for (const { message } of parsed) {
      if (!message.method && message.id !== undefined) {
        this.handleResponse(message, requests, allEntries, originOf, acked, 'turn_binding');
      }
    }
    // Pass 2: replay goal responses and notifications in strict chronological stream order.
    for (const { message, bytes } of parsed) {
      this._consumedBytes += bytes;
      if (!message.method && message.id !== undefined) {
        this.handleResponse(message, requests, allEntries, originOf, acked, 'goal_state');
      } else if (message.method) {
        this.handleNotification(message, requests, allEntries, originOf, acked, this._consumedBytes);
      }
    }
    // Full two-pass already resolved any out-of-order responses cleanly.
    this.forceReparse = false;
  }

  feedLines(lines: string[], entries: InboxEntry[], acked: number): void {
    const { requests, originOf } = buildRequestMaps(entries);
    const allEntries = buildEntryBySeq(entries);
    this.seedPrimaryThreadId(allEntries);
    for (const line of lines) {
      this._consumedBytes += Buffer.byteLength(`${line}\n`);
      const message = parseRecord(line);
      if (!message) continue;
      if (!message.method && message.id !== undefined) {
        this.handleResponse(message, requests, allEntries, originOf, acked, 'all');
      } else if (message.method) {
        this.handleNotification(message, requests, allEntries, originOf, acked, this._consumedBytes);
      }
    }
  }

  reconcileRollout(rollout: string | ParsedCodexRollout, rolloutVersion?: string): boolean {
    const parsed = typeof rollout === 'string' ? parseCodexRollout(rollout) : rollout;
    this._reconciledRolloutVersion = rolloutVersion;
    this._reconciledSettledCount = this.settledTurnIds.size;
    const unmatched = new Set(this.settledTurnIds);
    let hasSettledMatchingTurn = false;
    // Router-level refusals can be persisted as response_item tool results without
    // an app-server item notification. Join only this attempt's known settled turn ids.
    for (const saved of parsed.rounds) {
      let round = this.rounds.get(saved.codexTurnId);
      if (!round) continue;
      if (round.state !== 'running') {
        round = cloneSessionRound(round);
        this.rounds.set(saved.codexTurnId, round);
        this.settledSnapshotCache.delete(saved.codexTurnId);
      }
      // rollout 里的每轮输出 token、单次请求速度与耗时（#251 tok/s）补给实时日志里没有的轮次
      if (round.outputTokens === undefined && saved.outputTokens !== undefined) round.outputTokens = saved.outputTokens;
      if (round.lastRequestOutputTokens === undefined && saved.lastRequestOutputTokens !== undefined) round.lastRequestOutputTokens = saved.lastRequestOutputTokens;
      if (round.lastRequestDurationMs === undefined && saved.lastRequestDurationMs !== undefined) round.lastRequestDurationMs = saved.lastRequestDurationMs;
      if (round.durationMs === undefined && saved.durationMs !== undefined && round.state !== 'running') round.durationMs = saved.durationMs;
      if (saved.settled) hasSettledMatchingTurn = true;
      if (round.state === 'running' || !saved.settled) continue;
      unmatched.delete(saved.codexTurnId);
      this.reconciledRolloutSteps.set(saved.codexTurnId, mergeRoundWithRollout(round, saved));
      this.settledSnapshotCache.delete(saved.codexTurnId);
    }
    if (parsed.settledTurnIds?.size) {
      for (const turnId of [...unmatched]) {
        if (parsed.settledTurnIds.has(turnId)) unmatched.delete(turnId);
      }
      if (!hasSettledMatchingTurn) {
        for (const turnId of this.rounds.keys()) {
          if (parsed.settledTurnIds.has(turnId)) {
            hasSettledMatchingTurn = true;
            break;
          }
        }
      }
    }
    if (!this._liveContextUsage) this._rolloutContextUsage = parsed.contextUsage;
    this._allSettledMatched = this.settledTurnIds.size > 0
      ? unmatched.size === 0
      : hasSettledMatchingTurn;
    return this._allSettledMatched;
  }

  snapshot(entries: InboxEntry[], acked: number): CodexReplaySnapshot {
    const { origins, retriesByOrigin } = buildRequestMaps(entries);
    const deliveredBySeq = new Map<number, boolean>();
    for (const entry of entries) deliveredBySeq.set(entry.seq, entryDelivered(entry, acked));

    const activeEntries: Array<{ turnId: string; round: SessionRound; snapshotKey?: string; orderKey: number; seqKey?: number; goalGroupId?: number }> = [];
    for (const [turnId, round] of this.rounds.entries()) {
      let snapRound: SessionRound;
      if (round.state !== 'running') {
        const cached = this.settledSnapshotCache.get(turnId);
        if (cached && cached.inputs.every(inp => {
          const target = deliveredBySeq.get(inp.seq);
          return target === undefined || target === inp.delivered;
        })) {
          snapRound = cached;
        } else {
          const cloned = cloneSessionRound(round);
          const reconciledSteps = this.reconciledRolloutSteps.get(turnId);
          if (reconciledSteps) {
            cloned.steps = reconciledSteps.map(step => ({ ...step }));
          }
          cloned.inputs.sort((a, b) => a.seq - b.seq);
          for (const input of cloned.inputs) {
            const target = deliveredBySeq.get(input.seq);
            if (target !== undefined) input.delivered = target;
          }
          this.settledSnapshotCache.set(turnId, cloned);
          snapRound = cloned;
        }
      } else {
        const cloned = cloneSessionRound(round);
        cloned.inputs.sort((a, b) => a.seq - b.seq);
        for (const input of cloned.inputs) {
          const target = deliveredBySeq.get(input.seq);
          if (target !== undefined) input.delivered = target;
        }
        snapRound = cloned;
      }
      const goalGroupId = this.turnGoalGroup.get(turnId);
      activeEntries.push({
        turnId,
        round: snapRound,
        snapshotKey: `codex:${turnId}`,
        orderKey: this.roundOrder.get(turnId) ?? Number.MAX_SAFE_INTEGER,
        ...(snapRound.inputs[0]?.seq !== undefined ? { seqKey: snapRound.inputs[0].seq } : {}),
        ...(goalGroupId !== undefined ? { goalGroupId } : {}),
      });
    }

    const rejectedOriginSeqs = new Set<number>();
    const rejectedRounds: SessionRound[] = [];
    for (const origin of origins) {
      if (this.used.has(origin.seq) || !this.rejected.has(origin.seq)) continue;
      const retries = retriesByOrigin.get(origin.seq) ?? [];
      const permanentlyRejected = origin.method === 'review/start'
        || origin.kind === 'prompt'
        || (!retries.length && origin.method === 'turn/start' && classifyProviderFault(this.rejectedErrors.get(origin.seq) ?? ''))
        || (retries.length > 0 && retries.every(retry => this.rejected.has(retry.seq)));
      if (!permanentlyRejected) continue;
      rejectedOriginSeqs.add(origin.seq);
      const lastAttemptSeq = retries.at(-1)?.seq ?? origin.seq;
      const reason = this.rejectedErrors.get(lastAttemptSeq) ?? this.rejectedErrors.get(origin.seq) ?? '请求被 Codex 拒绝';
      const rejectedRound: SessionRound = {
        number: 0,
        inputs: [toSessionInput(origin, acked)],
        steps: [],
        state: 'interrupted',
        conclusion: `Codex 拒绝执行：${publicSessionError(reason)}`,
      };
      rejectedRound.error = buildRoundError(rejectedRound, reason);
      rejectedRounds.push(rejectedRound);
    }

    // 按实际创建顺序保序，并将同一次目标的连续自主续跑合并进同一条单目标轮次（与 Claude / agy 统一）；拒绝轮按输入 seq 精准插回对应位置
    activeEntries.sort((a, b) => a.orderKey - b.orderKey);
    const combined: Array<{ round: SessionRound; snapshotKey?: string; seqKey?: number }> = [];
    let i = 0;
    while (i < activeEntries.length) {
      const current = activeEntries[i];
      if (current.goalGroupId !== undefined) {
        const group = [current];
        let j = i + 1;
        while (j < activeEntries.length && activeEntries[j].goalGroupId === current.goalGroupId) {
          group.push(activeEntries[j]);
          j++;
        }
        combined.push(mergeGoalRounds(group));
        i = j;
      } else {
        combined.push({
          round: current.round,
          snapshotKey: current.snapshotKey,
          ...(current.seqKey !== undefined ? { seqKey: current.seqKey } : {}),
        });
        i++;
      }
    }
    const sortedRejected = [...rejectedRounds].sort((a, b) => (a.inputs[0]?.seq ?? 0) - (b.inputs[0]?.seq ?? 0));
    for (const rejectedRound of sortedRejected) {
      const rejSeq = rejectedRound.inputs[0]?.seq ?? Number.MAX_SAFE_INTEGER;
      const insertAt = combined.findIndex(entry => entry.seqKey !== undefined && entry.seqKey > rejSeq);
      const item = { round: rejectedRound, snapshotKey: undefined, seqKey: rejSeq };
      if (insertAt >= 0) combined.splice(insertAt, 0, item);
      else combined.push(item);
    }

    const usage = this.contextUsage;
    const goal = this.goalState;
    return {
      rounds: combined.map((entry, number) => ({ ...entry.round, number: number + 1 })),
      snapshotKeys: combined.map(entry => entry.snapshotKey),
      pendingInputs: origins
        .filter(entry => !this.used.has(entry.seq) && !rejectedOriginSeqs.has(entry.seq))
        .map(entry => toSessionInput(entry, acked)),
      ...(usage ? { contextUsage: usage } : {}),
      ...(goal ? { goal } : {}),
    };
  }

  tailRounds(entries: InboxEntry[], acked: number): SessionRound[] {
    return this.snapshot(entries, acked).rounds;
  }
}

export function createCodexReplayParser(): CodexReplayParser {
  return new CodexAppServerReplayParser();
}

/** RPC response ids join accepted start/steer requests to their exact turn; retries retain one input. */
export function parseCodexSessionRounds(log: string, entries: InboxEntry[], acked: number, rolloutLog?: string): { rounds: SessionRound[]; snapshotKeys: Array<string | undefined>; pendingInputs: SessionInput[]; contextUsage?: SessionContextUsage; goal?: SessionGoalState } {
  const parser = createCodexReplayParser();
  if (log) parser.feedFullLines(log.split('\n'), entries, acked);
  if (rolloutLog) parser.reconcileRollout(rolloutLog);
  return parser.snapshot(entries, acked);
}

/** Read only user/assistant/tool data inside an escape window; skip model/developer context and duplicate event items. */
type RolloutRound = ParsedCodexRollout['rounds'][number];
function parseRollout(rows: Value[], after?: string, before?: string, settledTurnIds?: Set<string>): RolloutRound[] {
  const rounds: RolloutRound[] = [];
  const tools = new Map<string, SessionStep>();
  const afterMs = after ? Date.parse(after) : Number.NEGATIVE_INFINITY;
  const beforeMs = before ? Date.parse(before) : Number.POSITIVE_INFINITY;
  let current: RolloutRound | undefined;
  let activeTurn = '';
  let goalContinuationIndex = 0;
  let activeTurnStartMs: number | undefined;
  let lastTotalOut: number | undefined;
  let turnBaseOut: number | undefined;
  let turnFallbackOut = 0;
  let activeReqStartMs: number | undefined;
  let turnRequests: SingleRequestMetric[] = [];
  const modernUserEvents = rows.some(row => row.type === 'event_msg' && row.payload?.type === 'item_completed' && row.payload.item?.type === 'UserMessage');
  const hasUserEvents = modernUserEvents || rows.some(row => row.type === 'event_msg' && row.payload?.type === 'user_message');
  const complete = (status?: string, error?: unknown, text?: string, settled = false, endTimeMs?: number) => {
    if (current) {
      if (current.durationMs === undefined && activeTurnStartMs !== undefined && endTimeMs !== undefined && Number.isFinite(endTimeMs) && endTimeMs > activeTurnStartMs) {
        current.durationMs = endTimeMs - activeTurnStartMs;
      }
      const bestReq = selectSingleRequestMetric(turnRequests);
      if (bestReq) {
        current.lastRequestOutputTokens = bestReq.outputTokens;
        current.lastRequestDurationMs = bestReq.durationMs;
      }
      finish(current, status, error, text);
      current.settled = settled;
    }
    current = undefined;
    activeTurnStartMs = undefined;
    activeReqStartMs = undefined;
    turnBaseOut = undefined;
    turnFallbackOut = 0;
    turnRequests = [];
    tools.clear();
  };
  for (const [index, row] of rows.entries()) {
    const payload = object(row.payload) ? row.payload : {};
    const at = typeof row.timestamp === 'string' ? row.timestamp : '';
    const time = Date.parse(at);
    const inside = Number.isFinite(time) && time >= afterMs && time < beforeMs;
    const event = row.type === 'event_msg' ? payload.type : '';
    if (event === 'task_started' || event === 'turn_started') {
      complete();
      activeTurn = String(payload.turn_id ?? '');
      activeTurnStartMs = Number.isFinite(time) ? time : undefined;
      activeReqStartMs = activeTurnStartMs;
      continue;
    }
    if (event === 'token_count' && object(payload.info)) {
      const totalOut = parseCodexOutputTokens(payload.info.total ?? payload.info.total_token_usage);
      const lastOut = parseCodexOutputTokens(payload.info.last ?? payload.info.last_token_usage);
      const prevTotalOut = lastTotalOut;
      if (inside && current) {
        let reqOut: number | undefined;
        if (totalOut !== undefined) {
          if (turnBaseOut === undefined) {
            turnBaseOut = prevTotalOut !== undefined && totalOut >= prevTotalOut
              ? prevTotalOut
              : (lastOut !== undefined && totalOut >= lastOut ? totalOut - lastOut : 0);
          }
          const delta = Math.max(0, totalOut - turnBaseOut);
          if (delta > 0) current.outputTokens = delta;
          const stepDelta = prevTotalOut !== undefined ? totalOut - prevTotalOut : lastOut;
          if (stepDelta !== undefined && stepDelta > 0) reqOut = lastOut !== undefined && lastOut > 0 ? lastOut : stepDelta;
          lastTotalOut = totalOut;
        } else if (lastOut !== undefined && lastOut > 0) {
          turnFallbackOut += lastOut;
          current.outputTokens = turnFallbackOut;
          reqOut = lastOut;
        }
        if (reqOut !== undefined && reqOut > 0 && activeReqStartMs !== undefined && Number.isFinite(time) && time > activeReqStartMs) {
          turnRequests.push({ outputTokens: reqOut, durationMs: time - activeReqStartMs });
          activeReqStartMs = time;
        }
      } else if (totalOut !== undefined) {
        lastTotalOut = totalOut;
      }
      continue;
    }
    const userItem = event === 'item_completed' && payload.item?.type === 'UserMessage' ? payload.item : undefined;
    const user = userItem ? textOf(userItem.content) : !modernUserEvents && event === 'user_message' ? String(payload.message ?? '')
      : !hasUserEvents && row.type === 'response_item' && payload.type === 'message' && payload.role === 'user' ? textOf(payload.content) : undefined;
    if (user !== undefined) {
      if (!inside || !user.trim()) { complete(); continue; }
      if (isCodexInternalGoalContext(user)) {
        if (current && current.steps.length > 0) complete();
        if (!current) {
          current = {
            codexTurnId: activeTurn,
            settled: false,
            ...(at ? { startedAt: at } : {}),
            number: rounds.length + 1,
            inputs: [],
            steps: [],
            state: 'running',
            source: 'terminal',
            goalContinuation: true,
            goalContinuationIndex: ++goalContinuationIndex,
          };
          if (activeTurnStartMs === undefined && Number.isFinite(time)) activeTurnStartMs = time;
          if (activeReqStartMs === undefined && Number.isFinite(time)) activeReqStartMs = time;
          rounds.push(current);
        }
        continue;
      }
      if (!current) {
        current = {
          codexTurnId: activeTurn,
          settled: false,
          ...(at ? { startedAt: at } : {}),
          number: rounds.length + 1,
          inputs: [],
          steps: [],
          state: 'running',
          source: 'terminal',
        };
        if (activeTurnStartMs === undefined && Number.isFinite(time)) activeTurnStartMs = time;
        if (activeReqStartMs === undefined && Number.isFinite(time)) activeReqStartMs = time;
        rounds.push(current);
      }
      current.inputs.push({ seq: 1_000_000 + index, text: user, at, delivered: true });
      continue;
    }
    if (event === 'task_complete' || event === 'turn_complete') {
      const eventTurnId = typeof payload.turn_id === 'string' && payload.turn_id ? payload.turn_id : '';
      const completedTurnId = eventTurnId || activeTurn;
      if (completedTurnId) settledTurnIds?.add(completedTurnId);
      if (inside && current && (!eventTurnId || !current.codexTurnId || current.codexTurnId === eventTurnId)) {
        complete(payload.status, payload.error, typeof payload.last_agent_message === 'string' ? payload.last_agent_message : undefined, true, Number.isFinite(time) ? time : undefined);
      }
      continue;
    }
    if (event === 'turn_aborted') {
      const eventTurnId = typeof payload.turn_id === 'string' && payload.turn_id ? payload.turn_id : '';
      const abortedTurnId = eventTurnId || activeTurn;
      if (abortedTurnId) settledTurnIds?.add(abortedTurnId);
      if (inside && current && (!eventTurnId || !current.codexTurnId || current.codexTurnId === eventTurnId)) {
        complete('interrupted', undefined, undefined, true, Number.isFinite(time) ? time : undefined);
      }
      continue;
    }
    if (!inside || !current) continue;
    if (row.type === 'response_item') {
      if (payload.type === 'message' && payload.role === 'assistant') {
        const text = textOf(payload.content);
        if (text) current.steps.push({ kind: 'text', id: String(payload.id ?? `codex-text-${index}`), name: '说明', text });
      } else if (payload.type === 'reasoning') {
        const text = reasoningTextOf(payload);
        if (text.trim()) current.steps.push({ kind: 'reasoning', id: String(payload.id ?? `codex-reasoning-${index}`), name: '思考', text, status: 'ok' });
      } else if (payload.type === 'function_call' || payload.type === 'custom_tool_call') {
        const id = String(payload.call_id ?? payload.id ?? `codex-tool-${index}`);
        const name = String(payload.name ?? '工具调用');
        const step: SessionStep = { kind: sessionStepKind(name), id, name, input: summarizeStepInput(argumentsOf(payload.arguments ?? payload.input)), status: 'running' };
        tools.set(id, step); current.steps.push(step);
      } else if (payload.type === 'function_call_output' || payload.type === 'custom_tool_call_output') {
        const step = tools.get(String(payload.call_id ?? ''));
        if (step) {
          // A text tool result alone does not establish success (policy errors
          // use this shape too). Keep explicit execution status when available.
          if (step.status === 'running') delete step.status;
          setStepOutput(step, display(payload.output));
        }
        if (Number.isFinite(time)) activeReqStartMs = time;
      }
    } else if (event === 'context_compacted' || (event === 'item_completed' && (payload.item?.type === 'ContextCompaction' || payload.item?.type === 'contextCompaction'))) {
      if (current.steps.at(-1)?.kind !== 'compact') {
        current.steps.push({ kind: 'compact', id: `codex-rollout-compact-${index}`, name: '上下文已自动压缩', status: 'ok' });
      }
    } else if (event === 'item_completed' && payload.item?.type !== 'AgentMessage') {
      const item = payload.item;
      const step = object(item) ? tools.get(String(item.id ?? '')) : undefined;
      if (step) {
        step.status = statusOf(item, true);
        setStepOutput(step, step.output ? undefined : display(item.aggregated_output ?? item.result ?? item.error));
      }
      if (item?.type !== 'Reasoning' && Number.isFinite(time)) activeReqStartMs = time;
    }
  }
  complete();
  return rounds;
}

/** 全文件对账共用一次 JSONL 解码；终端交出的时间窗补读仍单独解析。 */
export function parseCodexRollout(log: string): ParsedCodexRollout {
  const rows = records(log);
  const settledTurnIds = new Set<string>();
  return { rounds: parseRollout(rows, undefined, undefined, settledTurnIds), settledTurnIds, contextUsage: rolloutContextUsage(rows) };
}

function stripRolloutRoundMeta(raw: RolloutRound): SessionRound {
  const { codexTurnId: _id, settled: _settled, startedAt: _startedAt, ...round } = raw;
  return cloneSessionRound(round);
}

/** 从已解析的 `ParsedCodexRollout` 中按时间窗与 `excludeTurnIds` 筛选外部轮次（复用 rollout 缓存，零重复解码）。 */
export function selectCodexRolloutRounds(
  parsed: ParsedCodexRollout,
  options?: { after?: string; before?: string; excludeTurnIds?: ReadonlySet<string>; activeExternalWriter?: boolean },
): SessionRound[] {
  const afterMs = options?.after ? Date.parse(options.after) : Number.NEGATIVE_INFINITY;
  const beforeMs = options?.before ? Date.parse(options.before) : Number.POSITIVE_INFINITY;
  const hasWindow = options?.after !== undefined || options?.before !== undefined;
  const exclude = options?.excludeTurnIds;
  const filtered: RolloutRound[] = [];
  for (const round of parsed.rounds) {
    if (exclude?.size && round.codexTurnId && exclude.has(round.codexTurnId)) continue;
    if (hasWindow) {
      const ts = round.inputs[0]?.at ?? round.startedAt;
      const time = ts ? Date.parse(ts) : NaN;
      if (!Number.isFinite(time) || time < afterMs || time >= beforeMs) continue;
    }
    filtered.push(round);
  }
  const merged: Array<{ round: SessionRound; settled: boolean }> = [];
  let i = 0;
  while (i < filtered.length) {
    const start = filtered[i];
    const group: Array<{ turnId: string; round: SessionRound }> = [{
      turnId: start.codexTurnId || `rollout-${i}`,
      round: stripRolloutRoundMeta(start),
    }];
    let lastSettled = start.settled;
    let j = i + 1;
    while (j < filtered.length && filtered[j].goalContinuation) {
      group.push({
        turnId: filtered[j].codexTurnId || `rollout-${j}`,
        round: stripRolloutRoundMeta(filtered[j]),
      });
      lastSettled = filtered[j].settled;
      j++;
    }
    merged.push({ round: mergeGoalRounds(group).round, settled: lastSettled });
    i = j;
  }
  return merged.map((entry, idx) => {
    const round: SessionRound = { ...entry.round, number: idx + 1 };
    if (options?.activeExternalWriter && idx === merged.length - 1 && !entry.settled) {
      round.state = 'running';
    }
    return round;
  });
}

export function parseCodexRolloutRounds(log: string, after?: string, before?: string): SessionRound[] {
  const raw = parseRollout(records(log), after, before);
  const merged: SessionRound[] = [];
  let i = 0;
  while (i < raw.length) {
    const start = raw[i];
    const group: Array<{ turnId: string; round: SessionRound }> = [{
      turnId: start.codexTurnId || `rollout-${i}`,
      round: stripRolloutRoundMeta(start),
    }];
    let j = i + 1;
    while (j < raw.length && raw[j].goalContinuation) {
      group.push({
        turnId: raw[j].codexTurnId || `rollout-${j}`,
        round: stripRolloutRoundMeta(raw[j]),
      });
      j++;
    }
    merged.push(mergeGoalRounds(group).round);
    i = j;
  }
  return merged.map((round, idx) => ({ ...round, number: idx + 1 }));
}

/** 从 Codex rollout-*.jsonl 读取指定时间窗口内最近一次 token_count 的上下文占用。 */
export function parseCodexRolloutContextUsage(log: string, after?: string, before?: string): SessionContextUsage | undefined {
  return rolloutContextUsage(records(log), after, before);
}

function rolloutContextUsage(rows: Value[], after?: string, before?: string): SessionContextUsage | undefined {
  const afterMs = after ? Date.parse(after) : Number.NEGATIVE_INFINITY;
  const beforeMs = before ? Date.parse(before) : Number.POSITIVE_INFINITY;
  let usage: SessionContextUsage | undefined;
  for (const row of rows) {
    if (row.type !== 'event_msg' || !object(row.payload) || row.payload.type !== 'token_count') continue;
    const at = typeof row.timestamp === 'string' ? row.timestamp : '';
    const time = Date.parse(at);
    if ((after !== undefined || before !== undefined) && (!Number.isFinite(time) || time < afterMs || time >= beforeMs)) continue;
    const parsed = parseCodexTokenUsageObject(row.payload.info, at || undefined);
    if (parsed) usage = mergeSessionContextUsage(usage, parsed);
  }
  return usage;
}
