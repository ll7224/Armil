/**
 * CLI 原生会话上下文压缩模块 (Native CLI Context Compaction)
 *
 * 核心原理：
 * 针对多轮会话累积大量 Token 的场景，触发底层 AI CLI 的原生整理策略：
 * 1. Claude Code：复用 session 执行 `/compact [instructions]` 命令，监听 `compact_boundary` 事件；
 * 2. OpenAI Codex：启动 `codex app-server --stdio`，通过 JSON-RPC 协议调用 `thread/compact/start` 并在收到 `contextCompaction` 项后完成。
 * 整理后 CLI 会话 ID 保持不变，后续任务可继续使用精简后的高质量上下文。
 */
import { killCli, spawnCli } from './spawn-cli.js';
import { createInterface } from 'node:readline';
import type { CliAdapter, CliCompactPlan } from './types.js';

const DEFAULT_TIMEOUT_MS = 2 * 60 * 60 * 1000;

function envTimeoutMs(adapter: CliAdapter): number | undefined {
  const raw = process.env[`${adapter.id.toUpperCase()}_TIMEOUT_MS`]
    ?? process.env.CLI_TIMEOUT_MS;
  if (!raw) return undefined;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
}

/** 上下文整理参数选项 */
export interface CompactCliSessionOptions {
  adapter: CliAdapter;
  sessionId: string;
  cwd: string;
  instructions?: string;
  signal?: AbortSignal;
  timeoutMs?: number;
}

/** 上下文整理执行结果 */
export interface CompactCliSessionResult {
  sessionId: string;
  compacted: boolean;
  message?: string;
}

interface JsonMessage {
  id?: unknown;
  method?: unknown;
  result?: unknown;
  error?: unknown;
  params?: unknown;
  type?: unknown;
  subtype?: unknown;
  is_error?: unknown;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function parseJson(line: string): JsonMessage | undefined {
  try {
    const value = JSON.parse(line) as unknown;
    return isRecord(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

function protocolError(message: JsonMessage): string | undefined {
  if (!isRecord(message.error)) return undefined;
  return typeof message.error.message === 'string'
    ? message.error.message
    : '原生上下文整理失败';
}

function runClaudeCompact(
  plan: Extract<CliCompactPlan, { protocol: 'claude-stream-json' }>,
  options: CompactCliSessionOptions,
): Promise<CompactCliSessionResult> {
  return new Promise((resolve, reject) => {
    if (options.signal?.aborted) {
      reject(new Error(`${options.adapter.displayName} 上下文整理已取消`));
      return;
    }
    const child = spawnCli(plan.command, plan.args, {
      cwd: options.cwd,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    // stdin 模式时把 /compact 指令写入子进程后收口，否则 Claude 会空等 stdin。
    if (child.stdin) {
      child.stdin.write(`${plan.prompt}\n`, 'utf8');
      child.stdin.end();
    }
    const lines = createInterface({ input: child.stdout });
    let stderr = '';
    let completed = false;
    let resultMessage: string | undefined;
    let settled = false;

    const cleanup = () => {
      clearTimeout(timer);
      options.signal?.removeEventListener('abort', abort);
    };
    const fail = (error: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      killCli(child);
      reject(error);
    };
    const abort = () => fail(
      new Error(`${options.adapter.displayName} 上下文整理已取消`),
    );
    const timer = setTimeout(
      () => fail(new Error(`${options.adapter.displayName} 上下文整理超时`)),
      options.timeoutMs ?? envTimeoutMs(options.adapter) ?? DEFAULT_TIMEOUT_MS,
    );
    options.signal?.addEventListener('abort', abort, { once: true });

    lines.on('line', (line) => {
      const message = parseJson(line);
      if (!message) return;
      if (message.type === 'system' && message.subtype === 'compact_boundary') {
        completed = true;
      }
      if (message.type === 'result' && message.is_error === true) {
        const result = typeof message.result === 'string'
          ? message.result
          : 'Claude Code 原生上下文整理失败';
        fail(new Error(result));
        return;
      }
      if (message.type === 'result' && typeof message.result === 'string') {
        resultMessage = message.result.trim() || undefined;
      }
    });
    child.stderr.on('data', (chunk: Buffer | string) => {
      stderr += chunk.toString();
    });
    child.once('error', (error) => fail(error));
    child.once('close', (code) => {
      if (settled) return;
      if (code !== 0) {
        fail(new Error(
          stderr.trim() || `Claude Code 退出，状态码 ${code}`,
        ));
        return;
      }
      if (!completed) {
        if (resultMessage === 'Not enough messages to compact.') {
          settled = true;
          cleanup();
          resolve({
            sessionId: options.sessionId,
            compacted: false,
            message: '当前上下文还不需要整理。继续使用一段时间后再试。',
          });
          return;
        }
        fail(new Error('Claude Code 没有返回上下文整理完成事件'));
        return;
      }
      settled = true;
      cleanup();
      resolve({ sessionId: options.sessionId, compacted: true });
    });
  });
}

function runCodexCompact(
  plan: Extract<CliCompactPlan, { protocol: 'codex-app-server' }>,
  options: CompactCliSessionOptions,
): Promise<CompactCliSessionResult> {
  return new Promise((resolve, reject) => {
    if (options.signal?.aborted) {
      reject(new Error(`${options.adapter.displayName} 上下文整理已取消`));
      return;
    }
    const child = spawnCli(plan.command, plan.args, {
      cwd: options.cwd,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const lines = createInterface({ input: child.stdout });
    let stderr = '';
    let settled = false;

    const send = (message: Record<string, unknown>) => {
      child.stdin.write(`${JSON.stringify(message)}\n`);
    };
    const cleanup = () => {
      clearTimeout(timer);
      options.signal?.removeEventListener('abort', abort);
    };
    const fail = (error: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      killCli(child);
      reject(error);
    };
    const succeed = () => {
      if (settled) return;
      settled = true;
      cleanup();
      killCli(child);
      resolve({ sessionId: options.sessionId, compacted: true });
    };
    const abort = () => fail(
      new Error(`${options.adapter.displayName} 上下文整理已取消`),
    );
    const timer = setTimeout(
      () => fail(new Error(`${options.adapter.displayName} 上下文整理超时`)),
      options.timeoutMs ?? envTimeoutMs(options.adapter) ?? DEFAULT_TIMEOUT_MS,
    );
    options.signal?.addEventListener('abort', abort, { once: true });

    lines.on('line', (line) => {
      const message = parseJson(line);
      if (!message) return;
      const error = protocolError(message);
      if (error) {
        fail(new Error(error));
        return;
      }
      if (message.id === 1) {
        send({ method: 'initialized', params: {} });
        send({
          id: 2,
          method: 'thread/resume',
          params: { threadId: plan.sessionId },
        });
        return;
      }
      if (message.id === 2) {
        send({
          id: 3,
          method: 'thread/compact/start',
          params: { threadId: plan.sessionId },
        });
        return;
      }
      if (message.method !== 'item/completed' || !isRecord(message.params)) {
        return;
      }
      const item = message.params.item;
      if (isRecord(item) && item.type === 'contextCompaction') succeed();
    });
    child.stderr.on('data', (chunk: Buffer | string) => {
      stderr += chunk.toString();
    });
    child.once('error', (error) => fail(error));
    child.once('close', (code) => {
      if (settled) return;
      fail(new Error(
        stderr.trim() || `Codex app-server 提前退出，状态码 ${code}`,
      ));
    });

    send({
      id: 1,
      method: 'initialize',
      params: {
        clientInfo: {
          name: 'agent_os',
          title: 'Agent OS',
          version: '0.1.0',
        },
      },
    });
  });
}

export function compactCliSession(
  options: CompactCliSessionOptions,
): Promise<CompactCliSessionResult> {
  const plan = options.adapter.buildCompactPlan(
    options.sessionId,
    options.instructions,
  );
  return plan.protocol === 'claude-stream-json'
    ? runClaudeCompact(plan, options)
    : runCodexCompact(plan, options);
}
