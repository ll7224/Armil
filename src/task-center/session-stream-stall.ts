/**
 * 运行中会话的上游流静默/断连看门狗纯规则与只读安全判定。
 *
 * 独立于 local-executor.ts 保持巨型 Hub 精简，同时方便单测直接验证各类边界：
 * - 区分“上游流长期无响应”与“本机工具/命令正在执行”或“等待人类审批”；
 * - 过滤 turn/steer 回执、噪声通知等非进展行，防止催促输入误重置静默计时；
 * - 诚实判定 L1 只读沙箱（Codex read-only + networkAccess:false）在零改动时的无副作用可重放条件。
 */
import type { InboxEntry } from './live-input.js';
import { roundHasSideEffects, type SessionRound, type SessionState } from './session.js';

/** 默认上游流静默断连判定阈值（6 分钟，高于 Codex 原生 5 分钟空闲超时）；0 表示关闭 */
export const DEFAULT_STREAM_STALL_TIMEOUT_MS = 6 * 60_000;
/** 主会话零副作用流静默自动重连重试上限（每个原始输入最多自动重连 1 次，防止死循环） */
export const DEFAULT_MAIN_STREAM_STALL_AUTO_RETRIES = 1;
/** 配置允许的最大流静默超时（2 小时） */
export const MAX_STREAM_STALL_TIMEOUT_MS = 2 * 60 * 60_000;

export interface StreamStallEvaluationInput {
  state: SessionState;
  lastRound?: Pick<SessionRound, 'state' | 'steps'>;
  hasPendingApproval: boolean;
  lastProgressAtMs: number;
  nowMs: number;
  timeoutMs: number;
}

export interface StreamStallEvaluation {
  stalled: boolean;
  silenceMs: number;
  reason?: 'not_running' | 'disabled' | 'pending_approval' | 'active_tool' | 'within_timeout' | 'stalled';
}

/** 从环境变量或配置解析生效的流静默超时（毫秒）；0 表示关闭。 */
export function resolveStreamStallTimeoutMs(configuredMs?: number, envValue = process.env.AGENT_OS_STREAM_STALL_TIMEOUT_MS): number {
  if (envValue !== undefined && envValue.trim() !== '') {
    const parsed = Number(envValue.trim());
    if (Number.isFinite(parsed) && parsed >= 0) {
      return Math.min(MAX_STREAM_STALL_TIMEOUT_MS, Math.round(parsed));
    }
  }
  if (typeof configuredMs === 'number' && Number.isFinite(configuredMs) && configuredMs >= 0) {
    return Math.min(MAX_STREAM_STALL_TIMEOUT_MS, Math.round(configuredMs));
  }
  return DEFAULT_STREAM_STALL_TIMEOUT_MS;
}

/**
 * 判断本轮是否存在正在执行的本机工具/命令步骤。
 * - `reasoning` 与 `text` 属于上游模型流输出，不算本机工具执行；
 * - `command` / `read` / `search` / `edit` / `compact` / `goal_check` / `other` 处于 running 时，
 *   可能是长耗时编译/测试/压缩，看门狗必须豁免。
 */
export function hasActiveToolExecution(round?: Pick<SessionRound, 'steps'>): boolean {
  if (!round?.steps?.length) return false;
  return round.steps.some(step => step.status === 'running' && step.kind !== 'reasoning' && step.kind !== 'text');
}

/**
 * 判断 CLI 输出的某一行 JSON 是否属于实质性的模型/工具进展事件。
 * 专门排除不会推进卡死流的回执/背景噪声（如 Codex `turn/steer` RPC ack、限额推送、配置告警等），
 * 防止用户在卡死流上发催促消息时误把静默时钟清零。
 */
export function isMeaningfulStreamEvent(
  engine: string,
  protocol: string,
  event: Record<string, unknown>,
  options: { isForeignCodexEvent?: boolean; entries?: readonly InboxEntry[] } = {},
): boolean {
  if (!event || typeof event !== 'object') return false;
  if (protocol === 'codex-rpc' || engine === 'codex') {
    if (options.isForeignCodexEvent) return false;
    const method = typeof event.method === 'string' ? event.method : undefined;
    if (method) {
      if (
        method === 'configWarning'
        || method === 'warning'
        || method === 'remoteControl/status/changed'
        || method === 'account/rateLimits/updated'
        || method === 'mcpServer/startupStatus/updated'
      ) {
        return false;
      }
      return true;
    }
    if (event.id !== undefined) {
      if (event.error) return true;
      const entry = options.entries?.find(e => e.seq === Number(event.id));
      if (entry?.method === 'turn/steer') return false;
      // initialize / thread/start / turn/start 响应算启动进展；未知普通空回执保守不重置
      if (entry && (entry.method === 'turn/start' || entry.method === 'review/start' || entry.method === 'thread/start' || entry.method === 'thread/resume')) {
        return true;
      }
      return false;
    }
    return false;
  }

  if (protocol === 'acp' || engine === 'agy') {
    const method = typeof event.method === 'string' ? event.method : undefined;
    if (method) {
      return method === 'session/update' || method === 'session/request_permission';
    }
    if (event.id !== undefined) {
      if (event.error) return true;
      const res = event.result;
      if (res && typeof res === 'object' && Object.hasOwn(res, 'stopReason')) return true;
      return false;
    }
    return false;
  }

  if (protocol === 'pi-rpc') {
    const type = typeof event.type === 'string' ? event.type : '';
    if (!type) return false;
    if (type === 'response') {
      if (event.success === false) return true;
      const cmd = typeof event.command === 'string' ? event.command : '';
      return cmd !== 'steer' && cmd !== 'follow_up' && cmd !== 'get_state' && cmd !== 'get_available_models';
    }
    return true;
  }

  // claude-stream 及其他 JSON 行协议
  const type = typeof event.type === 'string' ? event.type : '';
  if (type === 'keep_alive' || type === 'ping') return false;
  if (type === 'control_response') return false;
  return true;
}

/** 评估运行中会话是否已进入上游流静默断连状态。 */
export function evaluateStreamStall(input: StreamStallEvaluationInput): StreamStallEvaluation {
  const silenceMs = Number.isFinite(input.lastProgressAtMs) && input.lastProgressAtMs > 0
    ? Math.max(0, input.nowMs - input.lastProgressAtMs)
    : 0;
  if (input.timeoutMs <= 0) {
    return { stalled: false, silenceMs, reason: 'disabled' };
  }
  if (input.state !== 'running') {
    return { stalled: false, silenceMs, reason: 'not_running' };
  }
  if (input.hasPendingApproval) {
    return { stalled: false, silenceMs, reason: 'pending_approval' };
  }
  if (hasActiveToolExecution(input.lastRound)) {
    return { stalled: false, silenceMs, reason: 'active_tool' };
  }
  if (silenceMs >= input.timeoutMs) {
    return { stalled: true, silenceMs, reason: 'stalled' };
  }
  return { stalled: false, silenceMs, reason: 'within_timeout' };
}

/**
 * 判定协作子会话本轮是否满足“无副作用、可安全重试/接力”条件。
 *
 * 原则：
 * - 普通会话与可写子任务仍严格走 `roundHasSideEffects(round) === false`；
 * - 对 Codex L1 只读子任务（操作系统级 `sandbox: read-only` + `networkAccess: false`），
 *   其文件读取/git 核验全部经 `commandExecution` 完成：只要没有 `edit` 步骤、没有文件改动 diff，
 *   则本轮副作用清白（最终仍须通过 DelegationCoordinator 的 `beforeTree === afterTree` 严苛树对比）。
 */
export function isDelegationRoundEffectsClear(
  record: { isDelegationChild?: boolean; delegationMode?: 'readonly' | 'write'; engine: string } | undefined,
  round: Pick<SessionRound, 'steps' | 'diff'> | undefined,
  pendingInputsCount: number,
): boolean {
  if (!round || pendingInputsCount > 0) return false;
  if (!roundHasSideEffects(round)) return true;
  if (record?.isDelegationChild && record.delegationMode === 'readonly' && record.engine === 'codex') {
    if (round.diff?.files && round.diff.files > 0) return false;
    if (round.diff?.error) return false;
    return round.steps.every(step =>
      ['text', 'reasoning', 'read', 'search', 'compact', 'goal_check', 'command'].includes(step.kind)
      || (step.kind === 'other' && step.name === '接口重试'),
    );
  }
  return false;
}

export function formatSilenceMinutesLabel(silenceMs: number): string {
  const secs = Math.max(1, Math.round(silenceMs / 1000));
  if (secs < 60) return `${secs} 秒`;
  const mins = Math.floor(secs / 60);
  const rem = secs % 60;
  if (rem === 0 || mins >= 5) return `${mins} 分钟`;
  return `${mins} 分 ${rem} 秒`;
}

export function formatStreamStallError(silenceMs: number, opts: { isDelegationChild?: boolean; willAutoReconnect?: boolean } = {}): string {
  const label = formatSilenceMinutesLabel(silenceMs);
  if (opts.isDelegationChild) {
    return `上游响应流连续 ${label} 无输出（疑似网关/上游连接僵死），已自动断开连接并触发重连重试`;
  }
  if (opts.willAutoReconnect) {
    return `上游响应流连续 ${label} 无输出（疑似连接僵死），正在自动断开并重新连接重试`;
  }
  return `上游响应流连续 ${label} 无输出（疑似连接僵死），已自动断开连接；请核对进度后重试或发送「继续执行」重新连接`;
}

/** 从已送达的 inbox 协议行安全提取原始提示词与 Codex Skill，用于零副作用断连自动重连。 */
export function extractReconnectPrompt(entry: Pick<InboxEntry, 'line' | 'text'>): {
  text: string;
  codexSkills?: Array<{ name: string; path: string }>;
} | undefined {
  if (!entry.line) {
    return entry.text?.trim() ? { text: entry.text } : undefined;
  }
  try {
    const wire = JSON.parse(entry.line) as {
      message?: string | { content?: unknown };
      params?: { input?: unknown; prompt?: unknown };
    };
    if (typeof wire.message === 'string' && wire.message.trim()) {
      return { text: wire.message };
    }
    const blocks = (typeof wire.message === 'object' && wire.message ? wire.message.content : undefined)
      ?? wire.params?.input
      ?? wire.params?.prompt;
    if (Array.isArray(blocks)) {
      const text = blocks
        .filter((b): b is { type?: string; text?: string } => Boolean(b && typeof b === 'object' && (b as { type?: unknown }).type === 'text' && typeof (b as { text?: unknown }).text === 'string'))
        .map(b => b.text!)
        .join('\n');
      const codexSkills = blocks
        .filter((b): b is { type: string; name: string; path: string } => Boolean(
          b && typeof b === 'object'
          && (b as { type?: unknown }).type === 'skill'
          && typeof (b as { name?: unknown }).name === 'string'
          && typeof (b as { path?: unknown }).path === 'string',
        ))
        .map(b => ({ name: b.name, path: b.path }));
      if (text) return { text, ...(codexSkills.length ? { codexSkills } : {}) };
    }
  } catch {
    // 非 JSON 行回退 entry.text
  }
  return entry.text?.trim() ? { text: entry.text } : undefined;
}

