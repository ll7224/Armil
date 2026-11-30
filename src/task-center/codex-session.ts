/** Codex app-server and persistent rollout → the cockpit's common round shape. */
import type { InboxEntry } from './live-input.js';
import { inputAttachments, inputSkills, mergeSessionContextUsage, nonNegativeInt, positiveInt, sessionConclusion, sessionStepKind, type SessionContextUsage, type SessionInput, type SessionRound, type SessionStep } from './session.js';

type Value = Record<string, any>;
const object = (value: unknown): value is Value => Boolean(value && typeof value === 'object' && !Array.isArray(value));
const objects = (value: unknown): Value[] => Array.isArray(value) ? value.filter(object) : [];
function records(log: string): Value[] {
  return log.split('\n').flatMap(line => { try { const value: unknown = JSON.parse(line); return object(value) ? [value] : []; } catch { return []; } });
}
function textOf(content: unknown): string {
  if (typeof content === 'string') return content;
  return objects(content).filter(block => ['text', 'Text', 'input_text', 'output_text'].includes(block.type) && typeof block.text === 'string').map(block => block.text).join('\n');
}
function display(value: unknown): string | undefined {
  return value === undefined || value === null ? undefined : typeof value === 'string' ? value : JSON.stringify(value, null, 2);
}
function statusOf(item: Value): SessionStep['status'] {
  if (item.error || typeof item.exitCode === 'number' && item.exitCode !== 0 || typeof item.exit_code === 'number' && item.exit_code !== 0) return 'failed';
  const status = String(item.status ?? '').toLowerCase();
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

/** Full values stay here; the UI alone applies previews/truncation. */
function updateItem(round: SessionRound, item: Value): void {
  const id = String(item.id ?? item.call_id ?? '');
  if (!id) return;
  const type = String(item.type ?? '');
  if (['userMessage', 'UserMessage'].includes(type)) return;
  let step = round.steps.find(candidate => candidate.id === id);
  if (['agentMessage', 'AgentMessage'].includes(type)) {
    const text = typeof item.text === 'string' ? item.text : textOf(item.content);
    if (!step) { step = { kind: 'text', id, name: '说明' }; round.steps.push(step); }
    step.text = text;
    return;
  }
  if (type === 'reasoning' || type === 'Reasoning') return;
  if (type === 'contextCompaction' || type === 'ContextCompaction') {
    const status = statusOf(item);
    const label = status === 'running' ? '正在自动压缩上下文…' : '上下文已自动压缩';
    if (!step) {
      step = { kind: 'compact', id, name: label, status };
      round.steps.push(step);
    } else {
      step.kind = 'compact';
      step.name = label;
      step.status = status;
    }
    return;
  }
  if (!step) { step = { kind: 'other', id, name: type || '工具调用' }; round.steps.push(step); }
  step.status = statusOf(item);
  if (type === 'commandExecution' || type === 'CommandExecution') {
    const command = Array.isArray(item.command) ? item.command.join(' ') : String(item.command ?? '');
    step.kind = commandKind(item); step.name = command.replace(/\s+/g, ' ').slice(0, 120) || '运行命令';
    step.input = { command: item.command ?? command, ...(item.cwd ? { cwd: item.cwd } : {}) };
    step.output = display(item.aggregatedOutput ?? item.aggregated_output) ?? step.output;
  } else if (type === 'fileChange' || type === 'FileChange') {
    step.kind = 'edit'; step.name = '修改文件'; step.input = { changes: item.changes ?? [] };
    step.output = display(item.changes) ?? step.output;
  } else if (type === 'mcpToolCall' || type === 'McpToolCall') {
    step.name = `${item.server ?? 'MCP'}.${item.tool ?? '工具'}`;
    step.input = { server: item.server, tool: item.tool, arguments: item.arguments ?? {} };
    step.output = display(item.result ?? item.error) ?? step.output;
  } else if (type === 'webSearch' || type === 'WebSearch') {
    step.kind = 'search'; step.name = '搜索'; step.input = { query: item.query, action: item.action };
    step.output = display(item.results ?? item.result) ?? step.output;
  } else {
    step.input = argumentsOf(item.arguments ?? item.input ?? item);
    step.output = display(item.output ?? item.result ?? item.error) ?? step.output;
  }
}

function finish(round: SessionRound, status?: string, error?: unknown, finalText?: string): void {
  const last = round.steps.at(-1);
  const conclusionStep = last?.kind === 'text' && last.name === '说明' ? last : undefined;
  const conclusion = sessionConclusion(finalText ?? conclusionStep?.text ?? '');
  round.state = status === 'interrupted' || status === 'failed' ? 'interrupted' : conclusion.state;
  round.conclusion = conclusion.text || (error ? display(error) : undefined);
  if (conclusionStep) round.steps.pop();
  for (const step of round.steps) if (step.status === 'running') step.status = 'failed';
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
  return {
    usedTokens: used,
    ...(window ? { contextWindowTokens: window } : {}),
    source: 'codex',
    ...(updatedAt ? { updatedAt } : {}),
  };
}

/** RPC response ids join accepted start/steer requests to their exact turn; retries retain one input. */
export function parseCodexSessionRounds(log: string, entries: InboxEntry[], acked: number, rolloutLog?: string): { rounds: SessionRound[]; snapshotKeys: Array<string | undefined>; pendingInputs: SessionInput[]; contextUsage?: SessionContextUsage } {
  const messages = records(log);
  let contextUsage: SessionContextUsage | undefined;
  const requests = new Map(entries.filter(entry => entry.method === 'turn/start' || entry.method === 'turn/steer' || entry.method === 'review/start').map(entry => [entry.seq, entry]));
  const origins = [...requests.values()].filter(entry => entry.kind !== 'retry');
  const rejected = new Set<number>();
  const rejectedErrors = new Map<number, string>();
  const turnInputs = new Map<string, InboxEntry[]>();
  const assigned = new Set<number>();
  const rounds = new Map<string, SessionRound>();
  const used = new Set<number>();
  const retriesByOrigin = new Map<number, InboxEntry[]>();
  for (const entry of requests.values()) {
    if (entry.kind === 'retry' && entry.retryOf !== undefined) {
      const list = retriesByOrigin.get(entry.retryOf) ?? [];
      list.push(entry);
      retriesByOrigin.set(entry.retryOf, list);
    }
  }
  const originOf = (entry: InboxEntry) => requests.get(entry.retryOf ?? entry.seq) ?? entry;
  const assign = (turnId: string, entry: InboxEntry) => {
    const origin = originOf(entry);
    const inputs = turnInputs.get(turnId) ?? [];
    if (!inputs.some(input => input.seq === origin.seq)) inputs.push(origin);
    turnInputs.set(turnId, inputs); assigned.add(origin.seq);
  };
  for (const message of messages) {
    if (message.method || message.id === undefined) continue;
    const entry = requests.get(Number(message.id));
    if (!entry) continue;
    if (message.error) {
      rejected.add(entry.seq);
      const errMsg = typeof message.error?.message === 'string' && message.error.message.trim()
        ? message.error.message.trim()
        : display(message.error) ?? '请求被 Codex 拒绝';
      rejectedErrors.set(entry.seq, errMsg);
      continue;
    }
    const request = records(entry.line ?? '')[0];
    const turnId = message.result?.turn?.id ?? message.result?.turnId ?? (entry.method === 'turn/steer' ? request?.params?.expectedTurnId : undefined);
    if (typeof turnId === 'string') assign(turnId, entry);
  }
  const inputOf = (entry: InboxEntry): SessionInput => ({ seq: entry.seq, text: entry.text ?? '', at: entry.at,
    delivered: (entry as InboxEntry & { delivered?: boolean }).delivered ?? entry.seq <= acked, ...inputAttachments(entry), ...inputSkills(entry) });
  const ensure = (turnId: string): SessionRound | undefined => {
    if (!turnId) return undefined;
    const inputs = turnInputs.get(turnId);
    if (!inputs?.length) return undefined;
    let round = rounds.get(turnId);
    if (!round) { round = { number: rounds.size + 1, inputs: [], steps: [], state: 'running' }; rounds.set(turnId, round); }
    for (const entry of inputs) if (!used.has(entry.seq)) { round.inputs.push(inputOf(entry)); used.add(entry.seq); }
    return round;
  };
  let lastSeenTotalOutput: number | undefined;
  const turnOutputBase = new Map<string, number>();
  const turnOutputFallback = new Map<string, number>();
  for (const message of messages) {
    const params = message.params ?? {};
    if (message.method === 'thread/tokenUsage/updated') {
      const parsed = parseCodexTokenUsageObject(params.tokenUsage);
      if (parsed) contextUsage = mergeSessionContextUsage(contextUsage, parsed);
      const tokenUsage = object(params.tokenUsage) ? params.tokenUsage : undefined;
      const totalOut = parseCodexOutputTokens(tokenUsage?.total ?? tokenUsage?.total_token_usage);
      const lastOut = parseCodexOutputTokens(tokenUsage?.last ?? tokenUsage?.last_token_usage);
      const usageTurnId = String(params.turnId ?? params.turn?.id ?? '')
        || [...rounds.entries()].reverse().find(([, candidate]) => candidate.state === 'running')?.[0]
        || '';
      const targetRound = usageTurnId ? (rounds.get(usageTurnId) ?? ensure(usageTurnId)) : undefined;
      if (targetRound && usageTurnId) {
        if (totalOut !== undefined) {
          if (!turnOutputBase.has(usageTurnId)) {
            const baseline = lastSeenTotalOutput !== undefined && totalOut >= lastSeenTotalOutput
              ? lastSeenTotalOutput
              : (lastOut !== undefined && totalOut >= lastOut ? totalOut - lastOut : 0);
            turnOutputBase.set(usageTurnId, baseline);
          }
          const delta = Math.max(0, totalOut - turnOutputBase.get(usageTurnId)!);
          if (delta > 0) targetRound.outputTokens = delta;
          lastSeenTotalOutput = totalOut;
        } else if (lastOut !== undefined && lastOut > 0) {
          const nextOut = (turnOutputFallback.get(usageTurnId) ?? 0) + lastOut;
          turnOutputFallback.set(usageTurnId, nextOut);
          targetRound.outputTokens = nextOut;
        }
      } else if (totalOut !== undefined) {
        lastSeenTotalOutput = totalOut;
      }
      continue;
    }
    if (message.method === 'thread/compacted' || message.method === 'contextCompacted') {
      const targetTurnId = String(params.turnId ?? params.turn?.id ?? '');
      const activeRound = (targetTurnId ? rounds.get(targetTurnId) : undefined)
        ?? [...rounds.values()].reverse().find(candidate => candidate.state === 'running');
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
      continue;
    }
    const turnId = String(params.turnId ?? params.turn?.id ?? '');
    if (message.method === 'turn/started' && !turnInputs.has(turnId)) {
      const entry = [...requests.values()].find(entry => (entry.method === 'turn/start' || entry.method === 'review/start') && !rejected.has(entry.seq) && !assigned.has(originOf(entry).seq));
      if (entry) assign(turnId, entry);
    }
    if (!message.method || !turnId) continue;
    const round = ensure(turnId);
    if (!round) continue; // Resume's old thread/history is not a newly submitted cockpit turn.
    if (message.method === 'item/started' || message.method === 'item/completed') {
      if (object(params.item)) updateItem(round, params.item);
    } else if (message.method === 'item/agentMessage/delta') {
      const id = String(params.itemId ?? '');
      let step = round.steps.find(candidate => candidate.id === id);
      if (!step) { step = { kind: 'text', id, name: '说明', text: '' }; round.steps.push(step); }
      step.text = (step.text ?? '') + String(params.delta ?? '');
    } else if (message.method === 'item/commandExecution/outputDelta') {
      const step = round.steps.find(candidate => candidate.id === params.itemId);
      if (step) step.output = (step.output ?? '') + String(params.delta ?? '');
    } else if (message.method === 'turn/completed') {
      finish(round, params.turn?.status, params.turn?.error?.message);
      const duration = params.turn?.durationMs;
      if (typeof duration === 'number') round.durationMs = duration;
    }
  }
  // Router-level refusals can be persisted as response_item tool results without
  // an app-server item notification. Join only this attempt's known turn ids.
  if (rolloutLog) {
    for (const saved of parseRollout(rolloutLog)) {
      const round = rounds.get(saved.codexTurnId);
      if (!round) continue;
      if (round.outputTokens === undefined && saved.outputTokens !== undefined) round.outputTokens = saved.outputTokens;
      if (round.durationMs === undefined && saved.durationMs !== undefined && round.state !== 'running') round.durationMs = saved.durationMs;
      if (round.state === 'running' || !saved.settled) continue;
      const live = new Map(round.steps.map(step => [step.id, step]));
      const merged = saved.steps.map(step => {
        const streamed = live.get(step.id);
        if (!streamed) return step;
        live.delete(step.id);
        const status = step.status ?? streamed.status;
        return { ...streamed, ...(step.input || streamed.input ? { input: { ...step.input, ...streamed.input } } : {}), output: step.output ?? streamed.output,
          ...(status ? { status } : {}) };
      });
      const mergedHasCompact = merged.some(step => step.kind === 'compact');
      round.steps = [...merged, ...[...live.values()].filter(step => step.kind !== 'text' && !(step.kind === 'compact' && mergedHasCompact))];
    }
    if (!contextUsage) {
      contextUsage = parseCodexRolloutContextUsage(rolloutLog);
    }
  }
  const rejectedRounds: SessionRound[] = [];
  for (const origin of origins) {
    if (used.has(origin.seq) || !rejected.has(origin.seq)) continue;
    const retries = retriesByOrigin.get(origin.seq) ?? [];
    const permanentlyRejected = origin.method === 'review/start'
      || origin.kind === 'prompt'
      || (retries.length > 0 && retries.every(retry => rejected.has(retry.seq)));
    if (!permanentlyRejected) continue;
    used.add(origin.seq);
    const lastAttemptSeq = retries.at(-1)?.seq ?? origin.seq;
    const reason = rejectedErrors.get(lastAttemptSeq) ?? rejectedErrors.get(origin.seq) ?? '请求被 Codex 拒绝';
    rejectedRounds.push({
      number: 0,
      inputs: [inputOf(origin)],
      steps: [],
      state: 'interrupted',
      conclusion: `Codex 拒绝执行：${reason}`,
    });
  }
  const combined: Array<{ round: SessionRound; snapshotKey?: string }> = [
    ...[...rounds.entries()].map(([turnId, round]) => ({
      round: { ...round, inputs: round.inputs.sort((a, b) => a.seq - b.seq) },
      snapshotKey: `codex:${turnId}`,
    })),
    ...rejectedRounds.map(round => ({ round, snapshotKey: undefined })),
  ].sort((a, b) => (a.round.inputs[0]?.seq ?? 0) - (b.round.inputs[0]?.seq ?? 0));
  return {
    rounds: combined.map((entry, number) => ({ ...entry.round, number: number + 1 })),
    snapshotKeys: combined.map(entry => entry.snapshotKey),
    pendingInputs: origins.filter(entry => !used.has(entry.seq)).map(inputOf),
    ...(contextUsage ? { contextUsage } : {}),
  };
}

/** Read only user/assistant/tool data inside an escape window; skip model/developer context and duplicate event items. */
interface RolloutRound extends SessionRound { codexTurnId: string; settled: boolean }
function parseRollout(log: string, after?: string, before?: string): RolloutRound[] {
  const rows = records(log);
  const rounds: RolloutRound[] = [];
  const tools = new Map<string, SessionStep>();
  const afterMs = after ? Date.parse(after) : Number.NEGATIVE_INFINITY;
  const beforeMs = before ? Date.parse(before) : Number.POSITIVE_INFINITY;
  let current: RolloutRound | undefined;
  let activeTurn = '';
  let activeTurnStartMs: number | undefined;
  let lastTotalOut: number | undefined;
  let turnBaseOut: number | undefined;
  let turnFallbackOut = 0;
  const modernUserEvents = rows.some(row => row.type === 'event_msg' && row.payload?.type === 'item_completed' && row.payload.item?.type === 'UserMessage');
  const hasUserEvents = modernUserEvents || rows.some(row => row.type === 'event_msg' && row.payload?.type === 'user_message');
  const complete = (status?: string, error?: unknown, text?: string, settled = false, endTimeMs?: number) => {
    if (current) {
      if (current.durationMs === undefined && activeTurnStartMs !== undefined && endTimeMs !== undefined && Number.isFinite(endTimeMs) && endTimeMs > activeTurnStartMs) {
        current.durationMs = endTimeMs - activeTurnStartMs;
      }
      finish(current, status, error, text);
      current.settled = settled;
    }
    current = undefined;
    activeTurnStartMs = undefined;
    turnBaseOut = undefined;
    turnFallbackOut = 0;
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
      continue;
    }
    if (event === 'token_count' && object(payload.info)) {
      const totalOut = parseCodexOutputTokens(payload.info.total ?? payload.info.total_token_usage);
      const lastOut = parseCodexOutputTokens(payload.info.last ?? payload.info.last_token_usage);
      if (inside && current) {
        if (totalOut !== undefined) {
          if (turnBaseOut === undefined) {
            turnBaseOut = lastTotalOut !== undefined && totalOut >= lastTotalOut
              ? lastTotalOut
              : (lastOut !== undefined && totalOut >= lastOut ? totalOut - lastOut : 0);
          }
          const delta = Math.max(0, totalOut - turnBaseOut);
          if (delta > 0) current.outputTokens = delta;
          lastTotalOut = totalOut;
        } else if (lastOut !== undefined && lastOut > 0) {
          turnFallbackOut += lastOut;
          current.outputTokens = turnFallbackOut;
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
      if (!current) {
        current = { codexTurnId: activeTurn, settled: false, number: rounds.length + 1, inputs: [], steps: [], state: 'running', source: 'terminal' };
        if (activeTurnStartMs === undefined && Number.isFinite(time)) activeTurnStartMs = time;
        rounds.push(current);
      }
      current.inputs.push({ seq: 1_000_000 + index, text: user, at, delivered: true });
      continue;
    }
    if (!inside || !current) continue;
    if (row.type === 'response_item') {
      if (payload.type === 'message' && payload.role === 'assistant') {
        const text = textOf(payload.content);
        if (text) current.steps.push({ kind: 'text', id: String(payload.id ?? `codex-text-${index}`), name: '说明', text });
      } else if (payload.type === 'function_call' || payload.type === 'custom_tool_call') {
        const id = String(payload.call_id ?? payload.id ?? `codex-tool-${index}`);
        const name = String(payload.name ?? '工具调用');
        const step: SessionStep = { kind: sessionStepKind(name), id, name, input: argumentsOf(payload.arguments ?? payload.input), status: 'running' };
        tools.set(id, step); current.steps.push(step);
      } else if (payload.type === 'function_call_output' || payload.type === 'custom_tool_call_output') {
        const step = tools.get(String(payload.call_id ?? ''));
        if (step) {
          step.output = display(payload.output);
          // A text tool result alone does not establish success (policy errors
          // use this shape too). Keep explicit execution status when available.
          if (step.status === 'running') delete step.status;
        }
      }
    } else if (event === 'context_compacted' || (event === 'item_completed' && (payload.item?.type === 'ContextCompaction' || payload.item?.type === 'contextCompaction'))) {
      if (current.steps.at(-1)?.kind !== 'compact') {
        current.steps.push({ kind: 'compact', id: `codex-rollout-compact-${index}`, name: '上下文已自动压缩', status: 'ok' });
      }
    } else if (event === 'item_completed' && payload.item?.type !== 'AgentMessage') {
      const item = payload.item;
      const step = object(item) ? tools.get(String(item.id ?? '')) : undefined;
      if (step) {
        step.status = statusOf(item);
        if (!step.output) step.output = display(item.aggregated_output ?? item.result ?? item.error);
      }
    } else if (event === 'task_complete' || event === 'turn_complete') {
      complete(payload.status, payload.error, typeof payload.last_agent_message === 'string' ? payload.last_agent_message : undefined, true, Number.isFinite(time) ? time : undefined);
    } else if (event === 'turn_aborted') { complete('interrupted', undefined, undefined, true, Number.isFinite(time) ? time : undefined); }
  }
  complete();
  return rounds;
}

export function parseCodexRolloutRounds(log: string, after?: string, before?: string): SessionRound[] {
  return parseRollout(log, after, before).map(({ codexTurnId: _id, settled: _settled, ...round }) => round);
}

/** 从 Codex rollout-*.jsonl 读取指定时间窗口内最近一次 token_count 的上下文占用。 */
export function parseCodexRolloutContextUsage(log: string, after?: string, before?: string): SessionContextUsage | undefined {
  const afterMs = after ? Date.parse(after) : Number.NEGATIVE_INFINITY;
  const beforeMs = before ? Date.parse(before) : Number.POSITIVE_INFINITY;
  let usage: SessionContextUsage | undefined;
  for (const row of records(log)) {
    if (row.type !== 'event_msg' || !object(row.payload) || row.payload.type !== 'token_count') continue;
    const at = typeof row.timestamp === 'string' ? row.timestamp : '';
    const time = Date.parse(at);
    if ((after !== undefined || before !== undefined) && (!Number.isFinite(time) || time < afterMs || time >= beforeMs)) continue;
    const parsed = parseCodexTokenUsageObject(row.payload.info, at || undefined);
    if (parsed) usage = mergeSessionContextUsage(usage, parsed);
  }
  return usage;
}
