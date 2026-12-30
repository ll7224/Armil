/** 会话回放只缓存解析结果，不持有整份原始日志，也不写磁盘。 */
import type { InboxEntry } from './live-input.js';
import type { SessionContextUsage, SessionInput, SessionRound, SessionStep } from './session.js';
import type { StageTask } from './store.js';

export const DEFAULT_MAX_STEP_OUTPUT_BYTES = 128 * 1024;
export const ATTEMPT_REPLAY_CACHE_DEFAULT_MAX_BYTES = 32 * 1024 * 1024;
const TAIL_BYTES = 32 * 1024;
const HEAD_BYTES = DEFAULT_MAX_STEP_OUTPUT_BYTES - TAIL_BYTES;
const RUNNING_SUFFIX = '\n…[输出过长已截断，完整日志保存在磁盘]';
export const AGY_CREATED_RECEIPT_RE = /^(?:Created At:[^\n]*\n(?:Completed At:[^\n]*\n)?)?Created the following subagent:\s*\{/;
export const AGY_INVOKE_SUBAGENT_RE = /^(?:default_api:)?invoke_subagent\b/i;

// 只编码边界附近的有界窗口。多取一个码元，让窗口外沿的半个代理对始终落在舍弃区；
// 从 Buffer 解码得到独立字符串，避免 V8 sliced string 长期挂住整条工具输出。
function utf8Head(value: string, limit: number): string {
  if (limit <= 0) return '';
  const buf = Buffer.from(value.slice(0, limit + 1));
  if (buf.length <= limit) return buf.toString('utf8');
  let end = limit;
  while (end > 0 && (buf[end] & 0xc0) === 0x80) end--;
  return buf.toString('utf8', 0, end);
}

function utf8Tail(value: string, limit: number): string {
  if (limit <= 0) return '';
  const buf = Buffer.from(value.slice(-limit - 1));
  if (buf.length <= limit) return buf.toString('utf8');
  let start = buf.length - limit;
  while (start < buf.length && (buf[start] & 0xc0) === 0x80) start++;
  return buf.toString('utf8', start);
}

function finishedOutput(value: string, bytes: number, tail: string): string {
  return `${utf8Head(value, HEAD_BYTES)}\n…[输出过长已截断，原始 ${bytes} 字节，完整日志保存在磁盘]…\n${tail}`;
}

// ACP / Pi 可能只补发状态而不重发完整结果；封顶时只额外维护有界 UTF-8 滚动尾部和精确累计字节。
const runningOutputs = new WeakMap<SessionStep, { bytes: number; tail?: string; tailBytes?: number; pendingHigh?: string }>();

function trailingHighSurrogate(value: string): string | undefined {
  if (!value.length) return undefined;
  const code = value.charCodeAt(value.length - 1);
  return code >= 0xd800 && code <= 0xdbff ? value.charAt(value.length - 1) : undefined;
}

export function cloneReplayStep(step: SessionStep): SessionStep {
  const copy = { ...step };
  const saved = runningOutputs.get(step);
  if (saved) runningOutputs.set(copy, { ...saved });
  return copy;
}

/** 小块流式输出只计算新增字节；封顶后保持 step.output 冻结不重发，同时按 UTF-8 字节预算维护精确字节数与 32 KiB 滚动尾部。 */
export function appendStepOutputDelta(step: SessionStep, delta: string): boolean {
  const prior = runningOutputs.get(step);
  if (prior?.tail !== undefined) {
    if (!delta) return true;
    let chunk = prior.pendingHigh ? prior.pendingHigh + delta : delta;
    const pendingHigh = trailingHighSurrogate(chunk);
    if (pendingHigh) chunk = chunk.slice(0, -1);
    if (chunk) {
      const chunkBytes = Buffer.byteLength(chunk);
      prior.bytes += chunkBytes;
      let nextTail = prior.tail + chunk;
      let nextTailBytes = (prior.tailBytes ?? Buffer.byteLength(prior.tail)) + chunkBytes;
      if (nextTailBytes > TAIL_BYTES) {
        nextTail = utf8Tail(nextTail, TAIL_BYTES);
        nextTailBytes = Buffer.byteLength(nextTail);
      }
      prior.tail = nextTail;
      prior.tailBytes = nextTailBytes;
    }
    prior.pendingHigh = pendingHigh;
    return true;
  }
  // JSON 可把代理对拆成两个 delta。不能先发送高位，否则下一个 delta 越界时要回退前缀并重发 128 KiB。
  if (prior?.pendingHigh) delta = prior.pendingHigh + delta;
  const pendingHigh = trailingHighSurrogate(delta);
  if (pendingHigh) delta = delta.slice(0, -1);
  const previous = step.output ?? '';
  const bytes = (prior?.bytes ?? Buffer.byteLength(previous)) + Buffer.byteLength(delta);
  if (bytes > DEFAULT_MAX_STEP_OUTPUT_BYTES) {
    const capped = setStepOutput(step, previous + delta);
    if (capped && pendingHigh) {
      const saved = runningOutputs.get(step);
      if (saved) saved.pendingHigh = pendingHigh;
    }
    return capped;
  }
  if (delta) step.output = previous + delta;
  runningOutputs.set(step, { bytes, pendingHigh });
  return false;
}

/** 在 parser 写入时即裁剪；返回 true 表示运行中的前缀已封顶。 */
export function setStepOutput(step: SessionStep, output?: string): boolean {
  if (output === undefined) {
    const saved = runningOutputs.get(step);
    if (!saved) return false;
    if (step.status === 'running') return saved.tail !== undefined;
    if (saved.tail !== undefined) {
      const finalTail = (saved.tailBytes ?? Buffer.byteLength(saved.tail)) > TAIL_BYTES ? utf8Tail(saved.tail, TAIL_BYTES) : saved.tail;
      step.output = finishedOutput(step.output!, saved.bytes, finalTail);
      step.outputTruncated = true;
    }
    runningOutputs.delete(step);
    return false;
  }
  runningOutputs.delete(step);
  const pendingHigh = step.status === 'running' ? trailingHighSurrogate(output) : undefined;
  if (pendingHigh) output = output.slice(0, -1);
  const bytes = Buffer.byteLength(output);
  if (bytes <= DEFAULT_MAX_STEP_OUTPUT_BYTES || step.kind === 'reasoning'
    || AGY_INVOKE_SUBAGENT_RE.test(step.name.trim()) || AGY_CREATED_RECEIPT_RE.test(output.trimStart())) {
    step.output = output;
    delete step.outputTruncated;
    if (pendingHigh) runningOutputs.set(step, { bytes, pendingHigh });
    return false;
  }
  const tail = utf8Tail(output, TAIL_BYTES);
  step.outputTruncated = true;
  if (step.status === 'running') {
    step.output = utf8Head(output, DEFAULT_MAX_STEP_OUTPUT_BYTES) + RUNNING_SUFFIX;
    runningOutputs.set(step, { bytes, tail, tailBytes: Buffer.byteLength(tail), ...(pendingHigh ? { pendingHigh } : {}) });
    return true;
  }
  step.output = finishedOutput(output, bytes, tail);
  return false;
}

/** fileChange 的原始 diff 同时出现在 output 和 input.changes。只压缩后者的正文，保留文件清单与操作元数据。 */
export function summarizeFileChanges(changes: unknown, rendered?: string): unknown {
  if (!rendered || Buffer.byteLength(rendered) <= DEFAULT_MAX_STEP_OUTPUT_BYTES) return changes;
  let remaining = TAIL_BYTES;
  const summarize = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(summarize);
    if (!value || typeof value !== 'object') return value;
    return Object.fromEntries(Object.entries(value).map(([key, field]) => {
      if (typeof field !== 'string' || !/^(?:diff|content)$/i.test(key)) return [key, summarize(field)];
      const bytes = Buffer.byteLength(field);
      if (bytes > remaining) return [key, `…[已省略 ${bytes} 字节，完整内容保存在磁盘]`];
      remaining -= bytes;
      return [key, field];
    }));
  };
  return summarize(changes);
}

const IDENTITY_PATH_KEY_RE = /^(?:path|file_path|filePath|filepath|file|files|paths|cwd|dir|directory|worktree|id|call_id|threadId|receiverThreadIds|agentsStates|type|tool|name|status|_codexCollab|savedPath|generationId|revisedPrompt|model|role|nickname|server|action)$/i;
const SEMANTIC_PREVIEW_KEY_RE = /^(?:command|cmd|prompt|message|script|query|title|description)$/i;
const STEP_INPUT_MAX_DEPTH = 16;
const MAX_KEY_BYTES = 4 * 1024;
const IDENTITY_STRING_MAX_BYTES = 4 * 1024;

function keyPriority(key: string): number {
  if (IDENTITY_PATH_KEY_RE.test(key)) return 0;
  if (SEMANTIC_PREVIEW_KEY_RE.test(key)) return 1;
  return 2;
}

/**
 * 泛型工具（如 imageGeneration）与 rollout / 合并后的工具调用可能携带超大 base64、宽数组、长键名或超深嵌套：
 * - 整条 item 回退时去掉已在 step.output 中的重复 result/output；
 * - 按键语义优先级（路径/子代理身份 > 命令/提示词 > 常规载荷）分配预算，绝不把文件路径或子代理 ID 改写成省略标记；
 * - 按真实 UTF-8 JSON 序列化字节计费（含键名、数字/布尔、括号逗号、省略标记），超预算立即收束并严守 16 层深控，
 *   确保结果严格收敛在 `maxTotalBytes`（默认 128 KiB）内且绝不因裁剪而膨胀。
 */
export function summarizeStepInput(
  input: Record<string, unknown>,
  options?: { dropResultFields?: boolean; maxFieldBytes?: number; maxTotalBytes?: number },
): Record<string, unknown> {
  const dropResultFields = options?.dropResultFields === true;
  const maxFieldBytes = options?.maxFieldBytes ?? TAIL_BYTES;
  const maxTotalBytes = options?.maxTotalBytes ?? DEFAULT_MAX_STEP_OUTPUT_BYTES;
  // 为语义收尾标记预留 1 KiB 缓冲，保证最终 JSON 字节严格 <= maxTotalBytes
  const hardBudget = Math.max(4 * 1024, maxTotalBytes - 1024);
  let usedBytes = 2; // root `{}`
  let changed = false;

  const jsonStringCost = (s: string): number => Buffer.byteLength(JSON.stringify(s));

  const truncateString = (value: string, keyName: string | undefined, insideIdentity: boolean): string | undefined => {
    const rawBytes = Buffer.byteLength(value);
    const isIdentity = insideIdentity || Boolean(keyName && IDENTITY_PATH_KEY_RE.test(keyName));
    const isSemanticPreview = Boolean(keyName && SEMANTIC_PREVIEW_KEY_RE.test(keyName));

    // 路径与子代理身份短字符串绝不替换为省略标记，避免被下游误当文件路径或子代理 ID
    if (isIdentity && rawBytes <= IDENTITY_STRING_MAX_BYTES) {
      const encodedCost = jsonStringCost(value);
      if (encodedCost <= IDENTITY_STRING_MAX_BYTES + 256 && usedBytes + encodedCost <= maxTotalBytes - 128) {
        usedBytes += encodedCost;
        return value;
      }
      changed = true;
      return undefined;
    }

    const remaining = Math.max(0, hardBudget - usedBytes);
    const effectiveLimit = Math.min(maxFieldBytes, remaining);
    if (rawBytes <= effectiveLimit) {
      const encodedCost = jsonStringCost(value);
      if (encodedCost <= effectiveLimit + 2) {
        usedBytes += encodedCost;
        return value;
      }
    }
    changed = true;
    if (isIdentity) {
      // 超长异常身份字符串只保留干净前缀，不塞省略标记避免污染 ID/路径提取
      const head = utf8Head(value, Math.min(IDENTITY_STRING_MAX_BYTES, remaining));
      if (!head) return undefined;
      usedBytes += jsonStringCost(head);
      return head;
    }
    const preferredPreview = isSemanticPreview
      ? Math.min(maxFieldBytes, 16 * 1024)
      : Math.min(maxFieldBytes, 1024);
    const suffixProbe = `\n…[已省略 ${rawBytes} 字节，完整内容保存在磁盘]`;
    const suffixBytes = Buffer.byteLength(suffixProbe);
    const previewBudget = Math.min(preferredPreview, Math.max(0, remaining - suffixBytes - 2));
    if (previewBudget >= 128) {
      const head = utf8Head(value, previewBudget);
      const headBytes = Buffer.byteLength(head);
      const omitted = Math.max(0, rawBytes - headBytes);
      const rendered = `${head}\n…[已省略 ${omitted} 字节，完整内容保存在磁盘]`;
      usedBytes += jsonStringCost(rendered);
      return rendered;
    }
    const compact = `…[已省略 ${rawBytes} 字节，完整内容保存在磁盘]`;
    if (usedBytes + jsonStringCost(compact) <= maxTotalBytes - 128) {
      usedBytes += jsonStringCost(compact);
      return compact;
    }
    return undefined;
  };

  const walk = (value: unknown, depth: number, isRoot: boolean, keyName: string | undefined, insideIdentity: boolean): unknown => {
    if (typeof value === 'string') {
      return truncateString(value, keyName, insideIdentity);
    }
    if (value === null || typeof value !== 'object') {
      const cost = value === undefined ? 0 : String(value).length + 1;
      if (usedBytes + cost > hardBudget) {
        changed = true;
        return undefined;
      }
      usedBytes += cost;
      return value;
    }
    if (depth >= STEP_INPUT_MAX_DEPTH) {
      changed = true;
      const summary = Array.isArray(value) ? `…[嵌套过深，已省略数组(${value.length} 项)]` : '…[嵌套过深，已省略对象]';
      if (usedBytes + jsonStringCost(summary) <= maxTotalBytes - 128) {
        usedBytes += jsonStringCost(summary);
        return summary;
      }
      return undefined;
    }
    if (Array.isArray(value)) {
      usedBytes += 2;
      let arrChanged = false;
      const next: unknown[] = [];
      for (let i = 0; i < value.length; i++) {
        if (usedBytes >= hardBudget) {
          arrChanged = true;
          changed = true;
          const rest = value.length - i;
          if (!insideIdentity) {
            const marker = `…[已省略其余 ${rest} 项]`;
            if (usedBytes + jsonStringCost(marker) + 1 <= maxTotalBytes - 128) {
              usedBytes += jsonStringCost(marker) + 1;
              next.push(marker);
            }
          }
          break;
        }
        const entry = value[i];
        const before = usedBytes;
        const mapped = walk(entry, depth + 1, false, undefined, insideIdentity);
        if (mapped === undefined && entry !== undefined) {
          arrChanged = true;
          changed = true;
          const rest = value.length - i;
          if (!insideIdentity) {
            const marker = `…[已省略其余 ${rest} 项]`;
            if (usedBytes + jsonStringCost(marker) + 1 <= maxTotalBytes - 128) {
              usedBytes += jsonStringCost(marker) + 1;
              next.push(marker);
            }
          }
          break;
        }
        if (i > 0) usedBytes += 1;
        if (mapped !== entry) arrChanged = true;
        if (usedBytes === before) usedBytes += 1;
        next.push(mapped);
      }
      return arrChanged ? next : value;
    }

    const obj = value as Record<string, unknown>;
    if (!isRoot) usedBytes += 2;
    const rawEntries = Object.entries(obj);
    const hasHighPriority = rawEntries.some(([k]) => keyPriority(k) < 2);
    const ordered = hasHighPriority
      ? [...rawEntries].sort(([a], [b]) => keyPriority(a) - keyPriority(b))
      : rawEntries;
    let objChanged = false;
    let droppedKeys = 0;
    const out: Record<string, unknown> = {};
    let written = 0;
    for (const [key, field] of ordered) {
      if (isRoot && dropResultFields && (key === 'result' || key === 'output')) {
        objChanged = true;
        changed = true;
        continue;
      }
      const keyBytes = Buffer.byteLength(key) + 4; // `"key":,`
      if (keyBytes > MAX_KEY_BYTES) {
        objChanged = true;
        changed = true;
        droppedKeys += 1;
        continue;
      }
      const prio = keyPriority(key);
      const allowOverSoft = prio === 0 && usedBytes + keyBytes < maxTotalBytes - 512;
      if (usedBytes + keyBytes >= hardBudget && !allowOverSoft) {
        objChanged = true;
        changed = true;
        droppedKeys += 1;
        continue;
      }
      usedBytes += keyBytes;
      const mapped = walk(field, depth + 1, false, key, insideIdentity || prio === 0);
      if (mapped === undefined && field !== undefined) {
        objChanged = true;
        changed = true;
        droppedKeys += 1;
        continue;
      }
      if (mapped !== field) objChanged = true;
      out[key] = mapped;
      written += 1;
    }
    if (droppedKeys > 0) {
      const note = `已省略其余 ${droppedKeys} 个超预算字段`;
      if (usedBytes + Buffer.byteLength(note) + 24 <= maxTotalBytes) {
        out._truncatedFields = note;
      }
      objChanged = true;
      changed = true;
    }
    if (!objChanged && written === rawEntries.length) return obj;
    return out;
  };
  const summarized = walk(input, 0, true, undefined, false);
  return changed ? summarized as Record<string, unknown> : input;
}

// settled 快照会被重新编号；steps 与 input 按只读替换，分别缓存以跨轮次包装对象复用估值。
const settledStepsBytes = new WeakMap<SessionStep[], number>();
const stepInputBytes = new WeakMap<Record<string, unknown>, number>();
const bytesOf = (text?: string) => text ? Buffer.byteLength(text) : 0;

function estimateSteps(round: SessionRound): number {
  const cached = settledStepsBytes.get(round.steps);
  if (cached !== undefined && round.state !== 'running') return cached;
  let bytes = 0;
  for (const step of round.steps) {
    bytes += 128 + bytesOf(step.id) + bytesOf(step.name) + bytesOf(step.text) + bytesOf(step.output);
    bytes += bytesOf(runningOutputs.get(step)?.tail);
    if (step.input && typeof step.input === 'object') {
      let inputBytes = stepInputBytes.get(step.input);
      if (inputBytes === undefined) {
        inputBytes = Buffer.byteLength(JSON.stringify(step.input));
        stepInputBytes.set(step.input, inputBytes);
      }
      bytes += inputBytes;
    }
  }
  if (round.state !== 'running') settledStepsBytes.set(round.steps, bytes);
  return bytes;
}

function estimateRounds(rounds: readonly SessionRound[]): number {
  let bytes = 0;
  for (const round of rounds) {
    bytes += 256 + bytesOf(round.conclusion) + estimateSteps(round);
    for (const input of round.inputs) bytes += 64 + bytesOf(input.text);
  }
  return bytes;
}

/** UTF-8 有效载荷 + 结构估值。parser 的索引和快照副本另计，字符串共享部分不重复收费。 */
export function estimateAttemptReplayCacheBytes(cache: {
  stableRounds: readonly SessionRound[];
  tailRounds: readonly SessionRound[];
  pendingInputs?: readonly SessionInput[];
  seenEntries?: readonly InboxEntry[];
  parser?: object;
  codexParser?: object;
  claudeSubagents?: object;
}): number {
  let bytes = 4096 + estimateRounds(cache.stableRounds) + estimateRounds(cache.tailRounds);
  for (const input of cache.pendingInputs ?? []) bytes += 64 + bytesOf(input.text);
  for (const entry of cache.seenEntries ?? []) bytes += 96 + bytesOf(entry.text) + bytesOf(entry.line);
  if (cache.parser || cache.codexParser) {
    bytes += cache.codexParser ? 4096 : 2048;
    bytes += (cache.seenEntries?.length ?? 0) * 64;
    for (const round of cache.tailRounds) bytes += 256 + 96 * round.steps.length;
  }
  if (cache.claudeSubagents) bytes += 1024;
  return bytes;
}

export interface ParsedCodexRollout {
  rounds: readonly (SessionRound & { codexTurnId: string; settled: boolean; startedAt?: string })[];
  /** rollout 中所有已出现 task_complete / turn_complete / turn_aborted 的 turn_id（含无独立用户消息事件的续轮） */
  settledTurnIds?: ReadonlySet<string>;
  contextUsage?: SessionContextUsage;
}

/** 同一路径只有一代。先移除旧版本，再读新文件；超预算结果只供当次使用。 */
export class CodexRolloutParseCache {
  private readonly entries = new Map<string, { version: string; bytes: number; value: ParsedCodexRollout }>();
  private bytes = 0;

  constructor(private readonly load: (path: string) => ParsedCodexRollout,
    private readonly maxPaths = 4, private readonly maxBytes = 16 * 1024 * 1024) {}

  get(path: string, version: string): ParsedCodexRollout {
    const previous = this.entries.get(path);
    if (previous) {
      this.entries.delete(path);
      if (previous.version === version) {
        this.entries.set(path, previous);
        return previous.value;
      }
      this.bytes -= previous.bytes;
    }
    const value = this.load(path);
    let bytes = 512 + estimateRounds(value.rounds);
    if (value.settledTurnIds?.size) {
      bytes += 64;
      for (const turnId of value.settledTurnIds) bytes += 32 + bytesOf(turnId);
    }
    if (bytes > this.maxBytes || this.maxPaths <= 0) return value;
    while (this.entries.size >= this.maxPaths || this.bytes + bytes > this.maxBytes) {
      const oldest = this.entries.keys().next().value!;
      this.bytes -= this.entries.get(oldest)!.bytes;
      this.entries.delete(oldest);
    }
    this.entries.set(path, { version, bytes, value });
    this.bytes += bytes;
    return value;
  }
}

/** 续租只改变 updatedAt，不能使回放或侧栏摘要失效。 */
export function replayStageKey(stage: StageTask): string {
  return JSON.stringify([stage.id, stage.attempts, stage.status, stage.error, stage.attentionReason,
    stage.resumedFrom, Boolean(stage.resumeRequest), stage.agentId]);
}

/** 每个阶段一个重放底座，调用参数的只读投影互不驱逐底座。 */
export class SessionReplayCache<Base, View> {
  private readonly baseCache = new Map<string, SessionReplayEntry<Base, View>>();

  resolve(stage: StageTask, signature: string, replay: () => Base, retain = true): SessionReplayEntry<Base, View> {
    let entry = this.baseCache.get(stage.id);
    if (entry?.signature !== signature) {
      entry = new SessionReplayEntry(replayStageKey(stage), signature, replay());
    }
    // 跨项目只读扫描可借用热条目，但不改变用户的 LRU 次序或挤出正在读的会话。
    if (!retain) return entry;
    this.baseCache.delete(stage.id);
    this.baseCache.set(stage.id, entry);
    if (this.baseCache.size > 100) this.baseCache.delete(this.baseCache.keys().next().value!);
    return entry;
  }

  /** 侧栏只验阶段元数据，不遍历尝试链和日志。 */
  peek(stage: StageTask): SessionReplayEntry<Base, View> | undefined {
    const entry = this.baseCache.get(stage.id);
    return entry?.stageKey === replayStageKey(stage) ? entry : undefined;
  }

  delete(stageId: string): void { this.baseCache.delete(stageId); }
  clear(): void { this.baseCache.clear(); }
}

export class SessionReplayEntry<Base, View> {
  private readonly projections = new Map<string, View>();
  latest?: View;

  constructor(readonly stageKey: string, readonly signature: string, readonly base: Base) {}

  project(key: string, build: () => View): View {
    const view = this.projections.get(key) ?? build();
    this.projections.delete(key);
    this.projections.set(key, view);
    if (this.projections.size > 4) this.projections.delete(this.projections.keys().next().value!);
    this.latest = view;
    return view;
  }
}

export interface StageChangeOptions { immediate?: boolean }

/** 按阶段尾触发；独立的最长等待定时器避免连续流量饿死推送。 */
export class StageChangeCoalescer {
  private readonly pending = new Map<string, { tail: NodeJS.Timeout; deadline: NodeJS.Timeout }>();
  private disposed = false;

  constructor(
    private readonly callback: (stageId: string) => void | Promise<void>,
    private readonly options: { delayMs?: number; maxWaitMs?: number; onError?: (error: unknown, stageId: string) => void } = {},
  ) {}

  notify(stageId: string, options?: StageChangeOptions): void {
    if (this.disposed) return;
    if (options?.immediate) return this.flush(stageId);
    const prior = this.pending.get(stageId);
    if (prior) clearTimeout(prior.tail);
    const fire = () => this.flush(stageId);
    this.pending.set(stageId, {
      tail: setTimeout(fire, this.options.delayMs ?? 200).unref(),
      deadline: prior?.deadline ?? setTimeout(fire, this.options.maxWaitMs ?? 500).unref(),
    });
  }

  private clear(stageId: string): void {
    const timers = this.pending.get(stageId);
    if (!timers) return;
    clearTimeout(timers.tail);
    clearTimeout(timers.deadline);
    this.pending.delete(stageId);
  }

  private flush(stageId: string): void {
    this.clear(stageId);
    if (this.disposed) return;
    const report = async (error: unknown) => {
      try { await this.options.onError?.(error, stageId); } catch { /* 日志异常也不能击穿定时器 */ }
    };
    try {
      const result = this.callback(stageId);
      if (result) void Promise.resolve(result).catch(report);
    } catch (error) { void report(error); }
  }

  dispose(): void {
    this.disposed = true;
    for (const stageId of this.pending.keys()) this.clear(stageId);
  }
}
