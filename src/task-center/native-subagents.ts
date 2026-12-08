/**
 * 三引擎原生子智能体（Native Subagents）解析与活跃度汇总：
 * - agy：解析父 transcript 中的 invoke_subagent 调用、回执中的 conversationId/logAbsoluteUri 与 SYSTEM_MESSAGE 回传，
 *   并按 mtime/size 缓存安全读取子代理自己的 transcript.jsonl 尾段以获取实时步骤、进展与最新活动时间（消除子代理运行期误报长时无输出）。
 * - Claude Code：从 stream-json 中提取顶层 Agent/Task tool_use 及对应 parent_tool_use_id 子事件。
 * - Codex：从轮次步骤中提取 collabAgentToolCall / spawn_agent / wait / close_agent 子智能体状态。
 */
import { existsSync, openSync, readSync, realpathSync, closeSync, statSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  sessionStepKind,
  type NativeSubagentRecord,
  type NativeSubagentStatus,
  type NativeSubagentStep,
  type SessionRound,
  type SessionStepKind,
} from './session.js';

const MAX_RECENT_STEPS = 24;
const SUBAGENT_TAIL_BYTES = 48 * 1024;
const MAX_SUMMARY_CHARS = 1200;

interface SubagentTailCacheEntry {
  version: string;
  mtimeMs: number;
  text: string;
}

const subagentTailCache = new Map<string, SubagentTailCacheEntry>();

function unquoteArg(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    try {
      const parsed = JSON.parse(trimmed);
      if (typeof parsed === 'string') return parsed.trim();
    } catch { /* fall through */ }
  }
  return trimmed;
}

function firstMeaningfulLine(text: string, maxLen = 84): string {
  const line = text
    .split('\n')
    .map(l => l.trim().replace(/^#+\s*/, ''))
    .find(Boolean) ?? '';
  if (!line) return '';
  return line.length > maxLen ? `${line.slice(0, maxLen - 1)}…` : line;
}

function clipText(text: string, maxLen: number): string {
  const cleaned = text.trim();
  if (!cleaned) return '';
  return cleaned.length > maxLen ? `${cleaned.slice(0, maxLen - 1)}…` : cleaned;
}

function friendlyToolDetail(name: string, rawArgs: unknown): { kind: SessionStepKind; label: string; detail?: string } {
  const kind = sessionStepKind(name);
  const args = rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs)
    ? rawArgs as Record<string, unknown>
    : {};
  const str = (k: string) => unquoteArg(args[k]);
  const pathVal = str('Path') || str('file_path') || str('path') || str('AbsolutePath') || str('TargetFile');
  const shortPath = pathVal ? pathVal.split(/[\\/]/).filter(Boolean).slice(-2).join('/') : '';
  const cmdVal = str('toolSummary') || str('description') || str('CommandLine') || str('command');
  const queryVal = str('Query') || str('pattern') || str('query');
  if (kind === 'read' && shortPath) return { kind, label: `读取 ${shortPath}`, detail: pathVal };
  if (kind === 'edit' && shortPath) return { kind, label: `编辑 ${shortPath}`, detail: pathVal };
  if (kind === 'search' && (queryVal || shortPath)) {
    const q = firstMeaningfulLine(queryVal || shortPath, 48);
    return { kind, label: `搜索 ${q}`, detail: queryVal || pathVal };
  }
  if (kind === 'command' && cmdVal) {
    const c = firstMeaningfulLine(cmdVal, 56);
    return { kind, label: c, detail: str('CommandLine') || str('command') || cmdVal };
  }
  const fallbackDetail = shortPath || firstMeaningfulLine(cmdVal || queryVal, 56);
  return {
    kind,
    label: fallbackDetail ? `${name}: ${fallbackDetail}` : name,
    ...(fallbackDetail ? { detail: fallbackDetail } : {}),
  };
}

function readSubagentTranscriptTail(filePath: string): SubagentTailCacheEntry | undefined {
  try {
    const stat = statSync(filePath);
    if (!stat.isFile()) return undefined;
    const version = `${stat.mtimeMs}:${stat.size}`;
    const cached = subagentTailCache.get(filePath);
    if (cached && cached.version === version) return cached;
    const size = stat.size;
    const startOffset = Math.max(0, size - SUBAGENT_TAIL_BYTES);
    const len = size - startOffset;
    let text = '';
    if (len > 0) {
      const fd = openSync(filePath, 'r');
      try {
        const buf = Buffer.alloc(len);
        const bytesRead = readSync(fd, buf, 0, len, startOffset);
        text = buf.subarray(0, bytesRead).toString('utf8');
      } finally {
        closeSync(fd);
      }
      if (startOffset > 0) {
        const nl = text.indexOf('\n');
        text = nl >= 0 ? text.slice(nl + 1) : '';
      }
    }
    const entry: SubagentTailCacheEntry = { version, mtimeMs: stat.mtimeMs, text };
    subagentTailCache.set(filePath, entry);
    if (subagentTailCache.size > 120) {
      subagentTailCache.delete(subagentTailCache.keys().next().value!);
    }
    return entry;
  } catch {
    return undefined;
  }
}

const SAFE_SUBAGENT_ID_RE = /^[A-Za-z0-9._-]{2,128}$/;

/**
 * 严格校验 agy 子代理日志路径：
 * 1. 先 realpathSync 解析符号链接，再校验最终文件名必须为 transcript.jsonl / transcript_full.jsonl；
 * 2. 所在目录必须严格等于允许的某个 brain 根目录下的 `<convId>/.system_generated/logs`（防止跨会话越权读取）。
 */
export function resolveSafeAgySubagentLogPath(
  rawUri: string,
  convId: string,
  allowedBrainRoots: readonly string[],
): string | undefined {
  if (!convId || !SAFE_SUBAGENT_ID_RE.test(convId) || convId === '.' || convId === '..') return undefined;
  if (!allowedBrainRoots.length) return undefined;
  let filePath = rawUri.trim();
  if (!filePath) return undefined;
  if (filePath.startsWith('file://')) {
    try {
      filePath = fileURLToPath(filePath);
    } catch {
      return undefined;
    }
  }
  if (!isAbsolute(filePath)) return undefined;
  const normalized = resolve(filePath);
  const validateExisting = (candidate: string): string | undefined => {
    if (!existsSync(candidate)) return undefined;
    let realFile: string;
    try {
      realFile = realpathSync(candidate);
    } catch {
      return undefined;
    }
    const fileBase = basename(realFile);
    if (fileBase !== 'transcript.jsonl' && fileBase !== 'transcript_full.jsonl') return undefined;
    const realDir = dirname(realFile);
    for (const root of allowedBrainRoots) {
      if (!root) continue;
      try {
        const realRoot = existsSync(root) ? realpathSync(root) : resolve(root);
        const expectedDir = join(realRoot, convId, '.system_generated', 'logs');
        if (realDir === expectedDir) return realFile;
      } catch { /* ignore unreadable root candidate */ }
    }
    return undefined;
  };
  const direct = validateExisting(normalized);
  if (direct) return direct;
  // 跨 attempt 续接或历史隔离 agy-home 目录已清理时：仅当原 URI 路径严格形如 .../<convId>/.system_generated/logs/transcript[_full].jsonl 时，
  // 才在当前 allowedBrainRoots 下按同一 convId + 文件名重新定位并执行完全相同的 realpath 校验
  const rawBase = basename(normalized);
  if (rawBase !== 'transcript.jsonl' && rawBase !== 'transcript_full.jsonl') return undefined;
  const logsDir = dirname(normalized);
  const sysDir = dirname(logsDir);
  const convDir = dirname(sysDir);
  if (basename(logsDir) !== 'logs' || basename(sysDir) !== '.system_generated' || basename(convDir) !== convId) {
    return undefined;
  }
  for (const root of allowedBrainRoots) {
    if (!root) continue;
    const fallback = validateExisting(join(root, convId, '.system_generated', 'logs', rawBase));
    if (fallback) return fallback;
  }
  return undefined;
}

function parseAgySubagentTail(text: string): {
  recentSteps: NativeSubagentStep[];
  toolCallCount: number;
  liveActivity?: string;
  lastTimestamp?: string;
  lastResponseText?: string;
} {
  const steps: NativeSubagentStep[] = [];
  let toolCallCount = 0;
  let liveActivity: string | undefined;
  let lastTimestamp: string | undefined;
  let lastResponseText: string | undefined;

  for (const rawLine of text.split('\n')) {
    const trimmed = rawLine.trim();
    if (!trimmed.startsWith('{')) continue;
    let rec: Record<string, unknown>;
    try { rec = JSON.parse(trimmed) as Record<string, unknown>; } catch { continue; }
    const ts = typeof rec.created_at === 'string' ? rec.created_at : undefined;
    if (ts) lastTimestamp = ts;
    if (rec.type === 'PLANNER_RESPONSE') {
      const calls = Array.isArray(rec.tool_calls) ? rec.tool_calls : [];
      if (calls.length > 0) {
        for (const rawCall of calls) {
          if (!rawCall || typeof rawCall !== 'object' || Array.isArray(rawCall)) continue;
          const call = rawCall as Record<string, unknown>;
          const name = String(call.name ?? call.tool_name ?? 'tool');
          const info = friendlyToolDetail(name, call.args ?? call.arguments ?? call.input);
          toolCallCount++;
          steps.push({
            kind: info.kind,
            name: info.label,
            ...(info.detail ? { detail: info.detail } : {}),
            status: 'running',
            ...(ts ? { at: ts } : {}),
          });
          liveActivity = info.label;
        }
      } else if (typeof rec.content === 'string' && rec.content.trim()) {
        lastResponseText = rec.content.trim();
        liveActivity = firstMeaningfulLine(lastResponseText, 76);
      } else if (typeof rec.thinking === 'string' && rec.thinking.trim()) {
        liveActivity = firstMeaningfulLine(rec.thinking, 76) || '思考分析中…';
      }
    } else if (rec.type === 'GENERIC') {
      const status = rec.status === 'ERROR' || rec.status === 'FAILED' ? 'failed' : rec.status === 'RUNNING' ? 'running' : 'ok';
      for (let i = steps.length - 1; i >= 0; i--) {
        if (steps[i].status === 'running') {
          steps[i].status = status;
          break;
        }
      }
    }
  }
  return {
    recentSteps: steps.slice(-MAX_RECENT_STEPS),
    toolCallCount,
    liveActivity,
    lastTimestamp,
    lastResponseText,
  };
}

function extractJsonObjectFromText(text: string): Record<string, unknown> | undefined {
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start < 0 || end <= start) return undefined;
  try {
    const parsed = JSON.parse(text.slice(start, end + 1));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : undefined;
  } catch {
    return undefined;
  }
}

export interface AgyNativeSubagentsResult {
  subagents: NativeSubagentRecord[];
  activeLogPaths: string[];
  latestActiveMtimeMs?: number;
}

const AGY_SENDER_RE = /\bsender=([^\s]+)/;
const AGY_CONTENT_RE = /\bcontent=([\s\S]+)$/;
const AGY_STILL_RUNNING_RE = /\b(?:still running|running for longer|heartbeat|in progress|progress update)\b/i;
const AGY_PROGRESS_PREFIX_RE = /^(?:progress|status|update)\s*[:：]/i;
const AGY_FAILED_LINE_RE = /^(?:(?:subagent|worker|agent|task)\b.*\b(?:failed|crashed|errored)|failed\b|error\s*[:：]|fatal\s*[:：])|\b(?:failed with error|terminated with error|exited with code [1-9])\b/i;
const AGY_CANCELLED_RE = /\b(?:canceled|cancelled|aborted|stopped)\b/i;
const AGY_CREATED_RECEIPT_RE = /^(?:Created At:[^\n]*\n(?:Completed At:[^\n]*\n)?)?Created the following subagent:\s*\{/;

function extractRecordCallId(obj: Record<string, unknown>): string | undefined {
  for (const key of ['tool_call_id', 'toolCallId', 'call_id', 'callId', 'id']) {
    const val = obj[key];
    if (typeof val === 'string' && val.trim()) return val.trim();
  }
  return undefined;
}

interface PendingAgyToolSlot {
  isSubagent: boolean;
  callId?: string;
  expectedStepIndex?: number;
  launch?: {
    role: string;
    typeName?: string;
    title: string;
    model?: string;
    roundNumber: number;
    startedAt?: string;
  };
}

interface TrackedAgySubagent {
  record: NativeSubagentRecord;
  logUri?: string;
  verifiedOwnership: boolean;
}

/**
 * agy 父会话 transcript 增量追踪器：
 * 按字节游标增量扫过完整 transcript_full.jsonl，既避免大文件每轮重读、又不因 512KB 尾部窗口截断而丢失早期轮次的原生子智能体。
 */
export class AgyNativeSubagentTracker {
  private readonly byId = new Map<string, TrackedAgySubagent>();
  private readonly order: string[] = [];
  private pendingBatch: PendingAgyToolSlot[] = [];
  private batchHadMultipleSubagents = false;
  private roundCounter = 0;

  feedLines(lines: readonly string[]): void {
    for (const rawLine of lines) {
      const trimmed = rawLine.trim();
      if (!trimmed.startsWith('{')) continue;
      if (
        this.pendingBatch.length === 0
        && !trimmed.includes('"USER_INPUT"')
        && !trimmed.includes('invoke_subagent')
        && !trimmed.includes('"SYSTEM_MESSAGE"')
      ) {
        continue;
      }
      let rec: Record<string, unknown>;
      try { rec = JSON.parse(trimmed) as Record<string, unknown>; } catch { continue; }
      const ts = typeof rec.created_at === 'string' ? rec.created_at : undefined;
      if (rec.type === 'USER_INPUT') {
        this.pendingBatch = [];
        this.batchHadMultipleSubagents = false;
        this.roundCounter++;
        continue;
      }
      if (rec.type === 'PLANNER_RESPONSE') {
        // 新一轮模型规划到来即清空上一批未完成槽位，杜绝失败/未回执调用被后续无关 GENERIC 误领
        this.pendingBatch = [];
        this.batchHadMultipleSubagents = false;
        if (Array.isArray(rec.tool_calls)) {
          const baseStepIndex = typeof rec.step_index === 'number' && Number.isInteger(rec.step_index) ? rec.step_index : undefined;
          let subagentCount = 0;
          rec.tool_calls.forEach((rawCall, idx) => {
            if (!rawCall || typeof rawCall !== 'object' || Array.isArray(rawCall)) return;
            const call = rawCall as Record<string, unknown>;
            const name = String(call.name ?? call.tool_name ?? '').trim();
            const isSubagent = /^(?:default_api:)?invoke_subagent$/i.test(name);
            const callId = extractRecordCallId(call);
            const expectedStepIndex = baseStepIndex !== undefined ? baseStepIndex + 1 + idx : undefined;
            if (!isSubagent) {
              this.pendingBatch.push({ isSubagent: false, ...(callId ? { callId } : {}), ...(expectedStepIndex !== undefined ? { expectedStepIndex } : {}) });
              return;
            }
            subagentCount++;
            const args = call.args && typeof call.args === 'object' && !Array.isArray(call.args)
              ? call.args as Record<string, unknown>
              : {};
            const role = unquoteArg(args.Role) || unquoteArg(args.TypeName) || '子智能体';
            const typeName = unquoteArg(args.TypeName) || undefined;
            const prompt = unquoteArg(args.Prompt);
            const model = unquoteArg(args.Model);
            this.pendingBatch.push({
              isSubagent: true,
              ...(callId ? { callId } : {}),
              ...(expectedStepIndex !== undefined ? { expectedStepIndex } : {}),
              launch: {
                role,
                typeName,
                title: firstMeaningfulLine(prompt, 90) || role,
                ...(model && model !== 'inherit' ? { model } : {}),
                roundNumber: Math.max(1, this.roundCounter),
                ...(ts ? { startedAt: ts } : {}),
              },
            });
          });
          this.batchHadMultipleSubagents = subagentCount > 1;
        }
        continue;
      }
      if (rec.type === 'GENERIC' && typeof rec.content === 'string') {
        if (!this.pendingBatch.length) continue;
        const recCallId = extractRecordCallId(rec);
        const recStepIndex = typeof rec.step_index === 'number' && Number.isInteger(rec.step_index) ? rec.step_index : undefined;
        let matchedIdx = -1;
        let verifiedOwnership = false;
        if (recCallId) {
          matchedIdx = this.pendingBatch.findIndex(slot => slot.callId === recCallId);
          if (matchedIdx >= 0) verifiedOwnership = true;
        }
        if (matchedIdx < 0 && recStepIndex !== undefined) {
          matchedIdx = this.pendingBatch.findIndex(slot => slot.expectedStepIndex === recStepIndex);
          if (matchedIdx >= 0) verifiedOwnership = true;
        }
        if (matchedIdx < 0) {
          // 既无 callId 匹配、又与批次 expectedStepIndex 不符时绝不冒领槽位；仅当双方均无索引且非多子代理并行时按位置消费
          const hasAnyIndex = recCallId !== undefined || recStepIndex !== undefined || this.pendingBatch.some(slot => slot.callId !== undefined || slot.expectedStepIndex !== undefined);
          if (hasAnyIndex) continue;
          matchedIdx = 0;
          verifiedOwnership = false;
        }
        const [slot] = this.pendingBatch.splice(matchedIdx, 1);
        if (!slot?.isSubagent || !slot.launch) continue;
        const recStatus = typeof rec.status === 'string' ? rec.status.toUpperCase() : '';
        if (recStatus === 'ERROR' || recStatus === 'FAILED') continue;
        const content = rec.content.trimStart();
        if (!AGY_CREATED_RECEIPT_RE.test(content)) continue;
        const payload = extractJsonObjectFromText(content);
        const convId = typeof payload?.conversationId === 'string' ? payload.conversationId.trim() : '';
        if (!convId) continue;
        // 未通过 callId / 精确 step_index 证明父子归属时（尤其并行多子代理无索引乱序），
        // 禁止盲读磁盘日志，仅在单子代理无歧义时保留展示记录
        if (!verifiedOwnership && this.batchHadMultipleSubagents && !this.byId.has(convId)) continue;
        const logUri = typeof payload?.logAbsoluteUri === 'string' ? payload.logAbsoluteUri : undefined;
        const existing = this.byId.get(convId);
        if (!existing) {
          this.byId.set(convId, {
            record: {
              id: convId,
              engine: 'agy',
              role: slot.launch.role,
              ...(slot.launch.typeName ? { typeName: slot.launch.typeName } : {}),
              title: slot.launch.title,
              ...(slot.launch.model ? { model: slot.launch.model } : {}),
              roundNumber: slot.launch.roundNumber,
              status: 'running',
              ...(slot.launch.startedAt ?? ts ? { startedAt: slot.launch.startedAt ?? ts } : {}),
              ...(ts ? { lastActivityAt: ts } : {}),
            },
            ...(logUri ? { logUri } : {}),
            verifiedOwnership,
          });
          this.order.push(convId);
        } else {
          if (verifiedOwnership) existing.verifiedOwnership = true;
          if (logUri && !existing.logUri) existing.logUri = logUri;
        }
        continue;
      }
      if (rec.type === 'SYSTEM_MESSAGE' && typeof rec.content === 'string') {
        const content = rec.content;
        const sender = AGY_SENDER_RE.exec(content)?.[1];
        if (sender && this.byId.has(sender)) {
          const sub = this.byId.get(sender)!.record;
          if (ts) sub.lastActivityAt = ts;
          const msgBody = AGY_CONTENT_RE.exec(content)?.[1]?.trim();
          const firstLine = firstMeaningfulLine(msgBody ?? content, 120);
          // 优先判定明确终态（取消 / 失败），再判定运行中进度通知，防止正文普通词组覆盖失败终态
          if (AGY_CANCELLED_RE.test(firstLine) && !/\bfinished\b/i.test(firstLine)) {
            sub.status = 'cancelled';
          } else if (AGY_FAILED_LINE_RE.test(firstLine)) {
            sub.status = 'failed';
          } else if (AGY_STILL_RUNNING_RE.test(firstLine) || AGY_PROGRESS_PREFIX_RE.test(firstLine)) {
            if (msgBody) sub.liveActivity = firstMeaningfulLine(msgBody, 76);
            continue;
          } else {
            sub.status = 'completed';
          }
          if (ts) sub.completedAt = ts;
          if (msgBody) {
            sub.resultSummary = clipText(msgBody, MAX_SUMMARY_CHARS);
            sub.liveActivity = firstMeaningfulLine(msgBody, 76);
          }
          continue;
        }
        if (/All your subagents and background tasks have been stopped/i.test(content)) {
          for (const tracked of this.byId.values()) {
            if (tracked.record.status === 'running') {
              tracked.record.status = 'cancelled';
              if (ts) tracked.record.completedAt = ts;
            }
          }
        }
      }
    }
  }

  snapshot(params: {
    rounds: readonly SessionRound[];
    agyHome?: string;
    allowedBrainRoots?: readonly string[];
    sessionRunning: boolean;
  }): AgyNativeSubagentsResult {
    const { rounds, agyHome, sessionRunning } = params;
    const brainRoots = params.allowedBrainRoots?.length
      ? [...params.allowedBrainRoots]
      : agyHome
        ? [join(agyHome, '.gemini', 'antigravity-cli', 'brain')]
        : [];
    const byId = new Map<string, NativeSubagentRecord & { _logPath?: string }>();
    const order: string[] = [];

    // 1. 优先采信 ACP 结构化工具回执（每条 step 已由 agy 运行时按 toolCallId 精确绑定父子归属）
    for (const round of rounds) {
      for (const step of round.steps) {
        if (step.status === 'failed') continue;
        const rawOut = typeof step.output === 'string' ? step.output.trimStart() : '';
        const nameMatches = /^(?:default_api:)?invoke_subagent\b/i.test(step.name.trim());
        const input = step.input ?? {};
        const receiptMatches = !nameMatches && AGY_CREATED_RECEIPT_RE.test(rawOut)
          && (typeof input.Role === 'string' || typeof input.TypeName === 'string' || typeof input.Prompt === 'string');
        if (!nameMatches && !receiptMatches) continue;
        const payload = rawOut ? extractJsonObjectFromText(rawOut) : undefined;
        const convId = typeof payload?.conversationId === 'string' ? payload.conversationId.trim() : '';
        const recordId = convId || step.id;
        if (!recordId || byId.has(recordId)) continue;
        const role = unquoteArg(input.Role) || unquoteArg(input.TypeName) || '子智能体';
        const typeName = unquoteArg(input.TypeName) || undefined;
        const prompt = unquoteArg(input.Prompt);
        const model = unquoteArg(input.Model);
        const logUri = convId && typeof payload?.logAbsoluteUri === 'string' ? payload.logAbsoluteUri : '';
        const logPath = convId && logUri ? resolveSafeAgySubagentLogPath(logUri, convId, brainRoots) : undefined;
        byId.set(recordId, {
          id: recordId,
          engine: 'agy',
          role,
          ...(typeName ? { typeName } : {}),
          title: firstMeaningfulLine(prompt, 90) || role,
          ...(model && model !== 'inherit' ? { model } : {}),
          roundNumber: round.number,
          status: round.state === 'running' ? 'running' : round.state === 'interrupted' ? 'cancelled' : 'completed',
          ...(round.inputs[0]?.at ? { startedAt: round.inputs[0].at } : {}),
          ...(logPath ? { _logPath: logPath } : {}),
        });
        order.push(recordId);
      }
    }

    // 2. 合并增量追踪器中的父会话 transcript 记录（克隆副本，不污染持久化增量状态）
    for (const id of this.order) {
      const tracked = this.byId.get(id)!;
      const logPath = tracked.verifiedOwnership && tracked.logUri
        ? resolveSafeAgySubagentLogPath(tracked.logUri, id, brainRoots)
        : undefined;
      const existing = byId.get(id);
      if (!existing) {
        byId.set(id, {
          ...tracked.record,
          ...(logPath ? { _logPath: logPath } : {}),
        });
        order.push(id);
      } else {
        if (logPath && !existing._logPath) existing._logPath = logPath;
        // 增量追踪器若有来自 SYSTEM_MESSAGE 的明确终态、摘要或活动时间，优先补齐到 ACP 记录上
        if (tracked.record.status !== 'running') existing.status = tracked.record.status;
        if (tracked.record.completedAt && !existing.completedAt) existing.completedAt = tracked.record.completedAt;
        if (tracked.record.lastActivityAt && !existing.lastActivityAt) existing.lastActivityAt = tracked.record.lastActivityAt;
        if (tracked.record.resultSummary && !existing.resultSummary) existing.resultSummary = tracked.record.resultSummary;
        if (tracked.record.liveActivity && !existing.liveActivity) existing.liveActivity = tracked.record.liveActivity;
      }
    }

    const activeLogPaths: string[] = [];
    let latestActiveMtimeMs: number | undefined;

    for (const id of order) {
      const sub = byId.get(id)!;
      // 若父会话不再运行且该子代理未收到明确完成信号，根据所属轮次收敛终态
      const ownerRound = rounds.find(r => r.number === sub.roundNumber);
      if (sub.status === 'running' && (!sessionRunning || (ownerRound && ownerRound.state !== 'running'))) {
        sub.status = ownerRound?.state === 'interrupted' ? 'cancelled' : 'completed';
      }
      if (sub._logPath) {
        if (sub.status === 'running') activeLogPaths.push(sub._logPath);
        const tail = readSubagentTranscriptTail(sub._logPath);
        if (tail) {
          if (sub.status === 'running' && (latestActiveMtimeMs === undefined || tail.mtimeMs > latestActiveMtimeMs)) {
            latestActiveMtimeMs = tail.mtimeMs;
          }
          const parsed = parseAgySubagentTail(tail.text);
          if (parsed.recentSteps.length) {
            sub.recentSteps = parsed.recentSteps.map(s => (sub.status !== 'running' && s.status === 'running' ? { ...s, status: sub.status === 'cancelled' ? 'failed' : 'ok' } : s));
          }
          if (parsed.toolCallCount > 0) sub.toolCallCount = parsed.toolCallCount;
          if (parsed.lastTimestamp && (!sub.lastActivityAt || Date.parse(parsed.lastTimestamp) > Date.parse(sub.lastActivityAt))) {
            sub.lastActivityAt = parsed.lastTimestamp;
          }
          if (tail.mtimeMs > 0) {
            const mtimeIso = new Date(Math.min(Date.now(), tail.mtimeMs)).toISOString();
            if (!sub.lastActivityAt || Date.parse(mtimeIso) > Date.parse(sub.lastActivityAt)) {
              sub.lastActivityAt = mtimeIso;
            }
          }
          if (sub.status === 'running' && parsed.liveActivity) {
            sub.liveActivity = parsed.liveActivity;
          } else if (!sub.resultSummary && parsed.lastResponseText) {
            sub.resultSummary = clipText(parsed.lastResponseText, MAX_SUMMARY_CHARS);
            if (!sub.liveActivity) sub.liveActivity = firstMeaningfulLine(parsed.lastResponseText, 76);
          }
        }
      }
    }

    return {
      subagents: order.map(id => {
        const { _logPath: _ignored, ...pub } = byId.get(id)!;
        return pub;
      }),
      activeLogPaths,
      latestActiveMtimeMs,
    };
  }
}

/** 从 agy 父会话 transcript 与轮次中提取所有原生 invoke_subagent 子智能体及其实时状态 */
export function extractAgyNativeSubagents(params: {
  transcriptText?: string;
  rounds: readonly SessionRound[];
  agyHome?: string;
  allowedBrainRoots?: readonly string[];
  sessionRunning: boolean;
}): AgyNativeSubagentsResult {
  const tracker = new AgyNativeSubagentTracker();
  if (params.transcriptText) {
    tracker.feedLines(params.transcriptText.split('\n'));
  }
  return tracker.snapshot(params);
}

interface TrackedClaudeStep {
  toolId?: string;
  step: NativeSubagentStep;
}

interface TrackedClaudeSubagent {
  record: NativeSubagentRecord;
  roundOffset: number;
  steps: TrackedClaudeStep[];
  stepByToolId: Map<string, NativeSubagentStep>;
}

/** Claude Code 原生子代理增量追踪器：接入日志增量游标，避免每次更新重读整条日志/解压 .gz，并按 tool_use_id 精确配对并行工具回执 */
export class ClaudeNativeSubagentTracker {
  private readonly byId = new Map<string, TrackedClaudeSubagent>();
  private readonly order: string[] = [];
  private roundOffset = 1;

  feedLines(lines: readonly string[]): void {
    for (const rawLine of lines) {
      const trimmed = rawLine.trim();
      if (!trimmed.startsWith('{')) continue;
      if (!trimmed.includes('"Agent"') && !trimmed.includes('"Task"') && !trimmed.includes('"parent_tool_use_id"') && !trimmed.includes('"tool_result"') && !trimmed.includes('"result"')) {
        continue;
      }
      let event: Record<string, unknown>;
      try { event = JSON.parse(trimmed) as Record<string, unknown>; } catch { continue; }
      const ts = typeof event.timestamp === 'string' ? event.timestamp : undefined;
      const parentToolUseId = typeof event.parent_tool_use_id === 'string' && event.parent_tool_use_id ? event.parent_tool_use_id : undefined;

      if (parentToolUseId) {
        const tracked = this.byId.get(parentToolUseId);
        if (!tracked) continue;
        const sub = tracked.record;
        if (ts) sub.lastActivityAt = ts;
        const msg = event.message as { content?: unknown } | undefined;
        const blocks = Array.isArray(msg?.content) ? msg.content : [];
        if (event.type === 'assistant') {
          for (const rawBlock of blocks) {
            if (!rawBlock || typeof rawBlock !== 'object') continue;
            const block = rawBlock as Record<string, unknown>;
            if (block.type === 'tool_use' && typeof block.name === 'string') {
              const info = friendlyToolDetail(block.name, block.input);
              const toolId = typeof block.id === 'string' && block.id ? block.id : undefined;
              sub.toolCallCount = (sub.toolCallCount ?? 0) + 1;
              const step: NativeSubagentStep = {
                kind: info.kind,
                name: info.label,
                ...(info.detail ? { detail: info.detail } : {}),
                status: 'running',
                ...(ts ? { at: ts } : {}),
              };
              tracked.steps.push({ toolId, step });
              if (toolId) tracked.stepByToolId.set(toolId, step);
              if (tracked.steps.length > MAX_RECENT_STEPS) {
                const evicted = tracked.steps.shift();
                if (evicted?.toolId && tracked.stepByToolId.get(evicted.toolId) === evicted.step) {
                  tracked.stepByToolId.delete(evicted.toolId);
                }
              }
              sub.liveActivity = info.label;
            } else if (block.type === 'text' && typeof block.text === 'string' && block.text.trim()) {
              sub.liveActivity = firstMeaningfulLine(block.text, 76);
            }
          }
        } else if (event.type === 'user') {
          for (const rawBlock of blocks) {
            if (!rawBlock || typeof rawBlock !== 'object') continue;
            const block = rawBlock as Record<string, unknown>;
            if (block.type !== 'tool_result') continue;
            const toolUseId = typeof block.tool_use_id === 'string' && block.tool_use_id ? block.tool_use_id : undefined;
            const nextStatus: NativeSubagentStep['status'] = block.is_error ? 'failed' : 'ok';
            if (toolUseId) {
              const exact = tracked.stepByToolId.get(toolUseId);
              if (exact) exact.status = nextStatus;
              // 明确携带 tool_use_id 但已被 24 条窗口淘汰时直接忽略，绝不误标其他并行运行中的工具
            } else {
              for (let i = tracked.steps.length - 1; i >= 0; i--) {
                if (tracked.steps[i].step.status === 'running') {
                  tracked.steps[i].step.status = nextStatus;
                  break;
                }
              }
            }
          }
        }
        continue;
      }

      if (event.type === 'result') {
        this.roundOffset++;
        continue;
      }
      if (event.type === 'assistant') {
        const msg = event.message as { content?: unknown } | undefined;
        const blocks = Array.isArray(msg?.content) ? msg.content : [];
        for (const rawBlock of blocks) {
          if (!rawBlock || typeof rawBlock !== 'object') continue;
          const block = rawBlock as Record<string, unknown>;
          if (block.type !== 'tool_use' || (block.name !== 'Agent' && block.name !== 'Task') || typeof block.id !== 'string') continue;
          if (this.byId.has(block.id)) continue;
          const input = block.input && typeof block.input === 'object' && !Array.isArray(block.input)
            ? block.input as Record<string, unknown>
            : {};
          const role = unquoteArg(input.subagent_type) || unquoteArg(input.name) || 'Subagent';
          const desc = unquoteArg(input.description) || firstMeaningfulLine(unquoteArg(input.prompt), 90) || role;
          const model = unquoteArg(input.model) || undefined;
          this.byId.set(block.id, {
            record: {
              id: block.id,
              engine: 'claude-code',
              role,
              ...(unquoteArg(input.subagent_type) ? { typeName: unquoteArg(input.subagent_type) } : {}),
              title: desc,
              ...(model ? { model } : {}),
              roundNumber: this.roundOffset,
              status: 'running',
              ...(ts ? { startedAt: ts, lastActivityAt: ts } : {}),
            },
            roundOffset: this.roundOffset,
            steps: [],
            stepByToolId: new Map(),
          });
          this.order.push(block.id);
        }
      } else if (event.type === 'user') {
        const msg = event.message as { content?: unknown } | undefined;
        const blocks = Array.isArray(msg?.content) ? msg.content : [];
        for (const rawBlock of blocks) {
          if (!rawBlock || typeof rawBlock !== 'object') continue;
          const block = rawBlock as Record<string, unknown>;
          if (block.type !== 'tool_result' || typeof block.tool_use_id !== 'string') continue;
          const tracked = this.byId.get(block.tool_use_id);
          if (!tracked) continue;
          const sub = tracked.record;
          sub.status = block.is_error ? 'failed' : 'completed';
          if (ts) {
            sub.completedAt = ts;
            sub.lastActivityAt = ts;
          }
          const outText = typeof block.content === 'string'
            ? block.content
            : Array.isArray(block.content)
              ? block.content.filter((c): c is { text: string } => Boolean(c && typeof c === 'object' && typeof (c as { text?: unknown }).text === 'string')).map(c => c.text).join('\n')
              : '';
          if (outText.trim()) {
            sub.resultSummary = clipText(outText, MAX_SUMMARY_CHARS);
            sub.liveActivity = firstMeaningfulLine(outText, 76);
          }
          for (const item of tracked.steps) {
            if (item.step.status === 'running') item.step.status = block.is_error ? 'failed' : 'ok';
          }
        }
      }
    }
  }

  snapshot(roundBase: number, attemptEnded: boolean): NativeSubagentRecord[] {
    if (!this.order.length) return [];
    return this.order.map(id => {
      const tracked = this.byId.get(id)!;
      const status: NativeSubagentStatus = attemptEnded && tracked.record.status === 'running'
        ? 'cancelled'
        : tracked.record.status;
      const recentSteps = tracked.steps.length
        ? tracked.steps.map(item => ({
            ...item.step,
            ...(status !== 'running' && item.step.status === 'running'
              ? { status: status === 'cancelled' || status === 'failed' ? 'failed' as const : 'ok' as const }
              : {}),
          }))
        : undefined;
      return {
        ...tracked.record,
        roundNumber: roundBase + tracked.roundOffset,
        status,
        ...(recentSteps ? { recentSteps } : {}),
      };
    });
  }
}

/** 从 Claude Code stream-json 原始日志中提取顶层 Agent/Task 子代理及 parent_tool_use_id 实时步骤 */
export function extractClaudeNativeSubagents(
  logText: string,
  roundBase: number,
  attemptEnded: boolean,
): NativeSubagentRecord[] {
  if (!logText || (!logText.includes('"Agent"') && !logText.includes('"Task"') && !logText.includes('"parent_tool_use_id"'))) {
    return [];
  }
  const tracker = new ClaudeNativeSubagentTracker();
  tracker.feedLines(logText.split('\n'));
  return tracker.snapshot(roundBase, attemptEnded);
}

function mapCodexSubagentStatus(rawStatus: unknown, fallback: NativeSubagentStatus): NativeSubagentStatus {
  const s = String(rawStatus ?? '').toLowerCase();
  if (!s) return fallback;
  if (['running', 'pendinginit', 'pending_init', 'inprogress', 'in_progress'].includes(s)) return 'running';
  if (['completed', 'complete', 'done', 'succeeded', 'success'].includes(s)) return 'completed';
  if (['errored', 'failed', 'error'].includes(s)) return 'failed';
  if (['shutdown', 'cancelled', 'canceled', 'closed', 'interrupted'].includes(s)) return 'cancelled';
  return fallback;
}

/** 从 Codex 轮次步骤中提取 collabAgentToolCall / spawn_agent 原生子智能体记录 */
export function extractCodexNativeSubagents(rounds: readonly SessionRound[], sessionRunning: boolean): NativeSubagentRecord[] {
  const byId = new Map<string, NativeSubagentRecord>();
  const order: string[] = [];

  for (const round of rounds) {
    const roundAt = round.inputs[0]?.at;
    for (const step of round.steps) {
      const input = step.input && typeof step.input === 'object' ? step.input : undefined;
      const isCollab = input && (
        input._codexCollab === true
        || typeof input.receiverThreadIds !== 'undefined'
        || typeof input.agentsStates !== 'undefined'
        || /^(?:collabAgentToolCall|CollabAgentToolCall|spawn_agent|spawnAgent)$/i.test(step.name)
      );
      if (!isCollab || !input) continue;
      const agentsStates = input.agentsStates && typeof input.agentsStates === 'object' && !Array.isArray(input.agentsStates)
        ? input.agentsStates as Record<string, { status?: unknown; message?: unknown; role?: unknown; nickname?: unknown; model?: unknown }>
        : undefined;
      const receiverIds = Array.isArray(input.receiverThreadIds)
        ? input.receiverThreadIds.filter((id): id is string => typeof id === 'string' && id.length > 0)
        : [];
      const ids = receiverIds.length ? receiverIds : agentsStates ? Object.keys(agentsStates) : [step.id];
      const prompt = typeof input.prompt === 'string' ? input.prompt : typeof input.message === 'string' ? input.message : '';

      for (const agentId of ids) {
        const stObj = agentsStates?.[agentId];
        const fallbackStatus: NativeSubagentStatus = step.status === 'failed'
          ? 'failed'
          : step.status === 'running' && sessionRunning && round.state === 'running'
            ? 'running'
            : 'completed';
        const status = mapCodexSubagentStatus(stObj?.status, fallbackStatus);
        const msg = typeof stObj?.message === 'string' ? stObj.message.trim() : '';
        const existing = byId.get(agentId);
        if (!existing) {
          const role = (typeof stObj?.nickname === 'string' && stObj.nickname.trim())
            || (typeof stObj?.role === 'string' && stObj.role.trim())
            || (typeof input.agent_type === 'string' && input.agent_type.trim())
            || 'Codex 子智能体';
          const model = typeof stObj?.model === 'string' && stObj.model.trim() ? stObj.model.trim() : undefined;
          byId.set(agentId, {
            id: agentId,
            engine: 'codex',
            role,
            title: firstMeaningfulLine(prompt, 90) || role,
            ...(model ? { model } : {}),
            roundNumber: round.number,
            status,
            ...(roundAt ? { startedAt: roundAt } : {}),
            ...(msg ? { liveActivity: firstMeaningfulLine(msg, 76), ...(status !== 'running' ? { resultSummary: clipText(msg, MAX_SUMMARY_CHARS) } : {}) } : {}),
          });
          order.push(agentId);
        } else {
          existing.status = status;
          if (msg) {
            existing.liveActivity = firstMeaningfulLine(msg, 76);
            if (status !== 'running') existing.resultSummary = clipText(msg, MAX_SUMMARY_CHARS);
          }
        }
      }
    }
  }

  return order.map(id => {
    const sub = byId.get(id)!;
    if (!sessionRunning && sub.status === 'running') sub.status = 'cancelled';
    return sub;
  });
}
