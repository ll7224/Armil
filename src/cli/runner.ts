/**
 * 通用 CLI 进程执行与生命周期管理引擎 (CLI Runner)
 *
 * 核心职责：
 * 1. 启动 AI CLI（Claude Code / Codex）子进程，处理跨平台 stdio 与命令行/stdin 参数传递；
 * 2. 逐行监听子进程 stdout，调用对应适配器解析为标准 CliEvent 流；
 * 3. 拦截特定工具调用（如 request_approval 高危审批），挂起进程或优雅交接控制权；
 * 4. 统计 Token 消耗、执行耗时、工具执行状态等指标；
 * 5. 跨平台超时管理与进程树清理（Kill 机制）。
 */
import { killCli, spawnCli } from './spawn-cli.js';
import { promptInputForPlatform } from './types.js';
import { createInterface } from 'node:readline';
import type { CliAdapter, CliEvent, CliRunResult } from './types.js';
import { getToolInterceptor, type ToolInterceptor } from './tool-interceptor.js';

/** 默认最大超时时间：2小时 */
const DEFAULT_TIMEOUT_MS = 2 * 60 * 60 * 1000;

/**
 * 从环境变量读取针对特定适配器或全局的超时配置
 */
function envTimeoutMs(adapter: CliAdapter): number | undefined {
  const raw = process.env[`${adapter.id.toUpperCase()}_TIMEOUT_MS`]
    ?? process.env.CLI_TIMEOUT_MS;
  if (!raw) return undefined;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
}

/** CLI 运行参数选项 */
export interface RunCliOptions {
  /** 使用的 CLI 适配器实例 */
  adapter: CliAdapter;
  /** 任务提示词 */
  prompt: string;
  /** 工作目录 */
  cwd: string;
  /** 可选：复用历史会话的底层 ID */
  sessionId?: string;
  /** 可选：用于中止任务的 AbortSignal */
  signal?: AbortSignal;
  /** 可选：执行超时时间（毫秒） */
  timeoutMs?: number;
  /** 可选：一旦模型调用这些工具立即停止进程并返回工具调用信息 */
  stopToolNames?: string[];
  /** 可选：允许注入的 MCP 工具白名单列表（为空数组时完全不注入 MCP 工具） */
  allowedTools?: string[];
  /** 可选：注入子进程的环境变量 */
  env?: Record<string, string>;
  /** 可选：实时事件监听回调 */
  onEvent?: (event: CliEvent) => void;
  /** 可选：自定义工具生命周期拦截策略 */
  toolInterceptors?: ToolInterceptor[];
}

/**
 * 核心执行函数：启动 CLI 子进程并管理其完整生命周期
 *
 * @param options 执行参数配置
 * @returns 包含最终回答、会话ID与用量统计的 CliRunResult
 */
export function runCli(options: RunCliOptions): Promise<CliRunResult> {
  const {
    adapter,
    prompt,
    cwd,
    sessionId,
    signal,
    timeoutMs = envTimeoutMs(adapter) ?? DEFAULT_TIMEOUT_MS,
    stopToolNames = [],
    allowedTools,
    env,
    onEvent,
  } = options;
  // Windows 下 prompt 走 stdin（规避 cmd 转义/乱码），其他平台直接作为命令行参数。
  const promptInput = promptInputForPlatform(process.platform);
  const useStdin = promptInput === 'stdin';
  const args = sessionId
    ? adapter.buildResumeArgs(prompt, sessionId, promptInput, { allowedTools })
    : adapter.buildArgs(prompt, promptInput, { allowedTools });

  const mergedEnv: Record<string, string> = {
    ...env,
    ...(allowedTools ? { AGENT_OS_ALLOWED_TOOLS: allowedTools.join(',') } : {}),
  };

  return new Promise((resolve, reject) => {
    // 固定用 `['pipe','pipe','pipe']`，让 stdin 始终可写（spawnCli 返回类型按字面量收窄）。
    const child = spawnCli(adapter.command, args, {
      cwd,
      signal,
      env: Object.keys(mergedEnv).length > 0 ? { ...process.env, ...mergedEnv } : undefined,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    // stdin 模式下把 prompt 写入子进程；否则 prompt 已在命令行参数里，stdin 直接收口。
    if (child.stdin) {
      child.stdin.on('error', () => {});
      if (useStdin) child.stdin.end(prompt, 'utf8');
      else child.stdin.end();
    }
    let forceKillTimer: ReturnType<typeof setTimeout> | undefined;
    const stopChild = () => {
      killCli(child, 'SIGTERM');
      if (!forceKillTimer && child.exitCode === null && child.signalCode === null) {
        forceKillTimer = setTimeout(() => {
          if (child.exitCode === null && child.signalCode === null) killCli(child, 'SIGKILL');
        }, 5_000);
        forceKillTimer.unref?.();
      }
    };
    // spawn 的 signal 选项只杀直接子进程（cmd 外壳），Windows 下 claude.exe/codex.exe 会变孤儿；
    // 额外监听 abort 用 stopChild 连进程树一起清，超时未退出时升级 SIGKILL。
    signal?.addEventListener('abort', stopChild, { once: true });
    const lines = createInterface({ input: child.stdout });
    let observedSessionId = sessionId;
    let observedAnswer: string | undefined;
    let observedStats: CliRunResult['stats'];
    const observedToolCalls = new Map<
      string,
      NonNullable<CliRunResult['toolCalls']>[number]
    >();
    let finalResult: CliRunResult | undefined;
    let stoppedByToolCall:
      | NonNullable<CliRunResult['toolCalls']>[number]
      | undefined;
    let resultError: Error | undefined;
    let interceptorError: Error | undefined;
    const pendingDeferredTools = new Map<string, ToolInterceptor>();
    let stderr = '';
    let settled = false;
    let timedOut = false;

    const timer = setTimeout(() => {
      timedOut = true;
      stopChild();
    }, timeoutMs);

    const finish = () => {
      clearTimeout(timer);
      if (forceKillTimer) { clearTimeout(forceKillTimer); forceKillTimer = undefined; }
    };
    const fail = (error: Error) => {
      if (settled) return;
      settled = true;
      finish();
      reject(error);
    };

    lines.on('line', (line) => {
      if (stoppedByToolCall) return;
      for (const event of adapter.parseEvents(line)) {
        onEvent?.(event);
        if ('sessionId' in event && event.sessionId) {
          observedSessionId = event.sessionId;
        }
        if (event.type === 'error') {
          resultError = new Error(event.message);
          continue;
        }
        if (event.type === 'tool_call') {
          observedToolCalls.set(event.toolUseId, event);
          const interceptor = options.toolInterceptors?.find((i) => i.toolName === event.toolName)
            ?? getToolInterceptor(event.toolName);
          if (interceptor?.deferUntilEnd) {
            // Keep the CLI alive to receive MCP validation errors and retry.
            // A deferred tool is ready to hand off only after successful tool_end.
            pendingDeferredTools.set(event.toolUseId, interceptor);
            continue;
          }
          if (
            !stoppedByToolCall
            && stopToolNames.includes(event.toolName)
          ) {
            stoppedByToolCall = {
              toolUseId: event.toolUseId,
              toolName: event.toolName,
              input: event.input,
            };
            killCli(child);
          }
          continue;
        }
        if (event.type === 'tool_end') {
          const call = observedToolCalls.get(event.toolUseId);
          const interceptor = call
            ? (options.toolInterceptors?.find((i) => i.toolName === call.toolName) ?? getToolInterceptor(call.toolName))
            : undefined;
          if (interceptor?.deferUntilEnd && call) {
            pendingDeferredTools.delete(event.toolUseId);
            try {
              const input = interceptor.validateInput
                ? interceptor.validateInput(call.input)
                : call.input;
              if (event.failed) {
                throw new Error(interceptor.onToolEndFailedMessage ?? `${call.toolName} 工具执行失败，请重新提交。`);
              }
              const accepted = { ...call, input };
              observedToolCalls.set(event.toolUseId, accepted);
              interceptorError = undefined;
              if (stopToolNames.includes(call.toolName)) {
                stoppedByToolCall = accepted;
                killCli(child);
                break;
              }
            } catch (error) {
              interceptorError = error as Error;
              observedToolCalls.delete(event.toolUseId);
            }
          } else if (event.failed) {
            observedToolCalls.delete(event.toolUseId);
          }
          continue;
        }
        if (event.type === 'stats') {
          observedStats = event.stats;
          if (finalResult && !finalResult.stats) {
            finalResult.stats = event.stats;
          }
          continue;
        }
        if (event.type === 'result') {
          if (event.answer) observedAnswer = event.answer;
          if (event.stats) observedStats = event.stats;
          if (!observedAnswer) continue;
          finalResult = {
            answer: observedAnswer,
            sessionId: event.sessionId ?? observedSessionId,
            ...(observedStats ? { stats: observedStats } : {}),
          };
        }
      }
    });

    child.stderr.on('data', (chunk: Buffer | string) => {
      stderr += chunk.toString();
    });
    child.once('error', (error) => {
      if (timedOut) {
        fail(new Error(`${adapter.displayName} 执行超时`));
        return;
      }
      if (signal?.aborted) {
        fail(new Error(`${adapter.displayName} 执行已取消`));
        return;
      }
      fail(error);
    });
    child.once('close', (code) => {
      if (settled) return;
      if (stoppedByToolCall) {
        settled = true;
        finish();
        resolve({
          answer: observedAnswer ?? '',
          sessionId: observedSessionId,
          toolCalls: [stoppedByToolCall],
        });
        return;
      }
      if (timedOut) {
        return fail(new Error(`${adapter.displayName} 执行超时`));
      }
      if (signal?.aborted) {
        return fail(new Error(`${adapter.displayName} 执行已取消`));
      }
      if (resultError) return fail(resultError);
      if (interceptorError) return fail(interceptorError);
      if (pendingDeferredTools.size > 0) {
        const firstUnfinished = pendingDeferredTools.values().next().value;
        const msg = firstUnfinished?.onMissingResultMessage
          ?? '工具调用未收到提交结果，不能标记为完成。';
        return fail(new Error(msg));
      }
      if (code !== 0) {
        return fail(new Error(
          stderr.trim() || `${adapter.displayName} 退出，状态码 ${code}`,
        ));
      }
      if (!finalResult) {
        return fail(new Error(`${adapter.displayName} 没有返回最终结果`));
      }
      if (observedStats && !finalResult.stats) {
        finalResult.stats = observedStats;
      }
      if (observedToolCalls.size > 0) {
        finalResult.toolCalls = [...observedToolCalls.values()].map((call) => ({
          toolUseId: call.toolUseId,
          toolName: call.toolName,
          input: call.input,
        }));
      }
      settled = true;
      finish();
      resolve(finalResult);
    });
  });
}
