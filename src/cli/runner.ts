/**
 * CLI 通用执行引擎模块 (CLI Runner)
 *
 * 功能定位：
 * 1. 负责具体拉起 CLI 子进程，并管理其完整的生命周期（启动、传参、流式读取、超时、终止、退出判定）；
 * 2. 统一处理跨平台 Prompt 输入模式（stdin 写入 vs 命令行参数传递）；
 * 3. 逐行监听 stdout 并交由适配器（Adapter）解析，实时分发 CliEvent 事件；
 * 4. 聚合最终回答与统计指标，并捕获 stderr 报错。
 */

import { killCli, spawnCli } from './spawn-cli.js';
import { promptInputForPlatform } from './types.js';
import { createInterface } from 'node:readline';
import type { CliAdapter, CliEvent, CliRunResult } from './types.js';

/** 单次任务默认超时时间（10 分钟） */
const DEFAULT_TIMEOUT_MS = 10 * 60 * 1000;

/**
 * 运行 CLI 的配置参数
 */
export interface RunCliOptions {
  /** 使用的 CLI 适配器实例 */
  adapter: CliAdapter;
  /** 任务提示词 */
  prompt: string;
  /** 执行工作目录路径 */
  cwd: string;
  /** 可选的已有底层会话 ID（存在时使用恢复模式） */
  sessionId?: string;
  /** 任务取消信号（用于用户手动终止任务） */
  signal?: AbortSignal;
  /** 自定义超时毫秒数 */
  timeoutMs?: number;
  /** 实时事件流回调（用于飞书卡片动态刷新） */
  onEvent?: (event: CliEvent) => void;
}

/**
 * 启动并运行 AI CLI 进程
 *
 * 核心执行流程：
 * 1. 判断平台选择 prompt 传参模式（Windows 走 stdin，POSIX 走 argument）；
 * 2. 通过 adapter.buildArgs 或 buildResumeArgs 构造命令行参数；
 * 3. 调用 spawnCli 启动子进程；
 * 4. 监听 stdout 行事件并调用 adapter.parseEvents 解析分发；
 * 5. 绑定 AbortSignal 与超时定时器，异常时调用 killCli 强杀进程树；
 * 6. 进程退出时校验状态码与错误信息，返回最终结果。
 *
 * @param options 执行配置
 * @returns 异步返回任务执行结果
 */
export function runCli(options: RunCliOptions): Promise<CliRunResult> {
  const {
    adapter,
    prompt,
    cwd,
    sessionId,
    signal,
    timeoutMs = DEFAULT_TIMEOUT_MS,
    onEvent,
  } = options;

  // Windows 下 prompt 走 stdin（规避 cmd 转义/乱码），其他平台直接作为命令行参数。
  const promptInput = promptInputForPlatform(process.platform);
  const useStdin = promptInput === 'stdin';
  const args = sessionId
    ? adapter.buildResumeArgs(prompt, sessionId, promptInput)
    : adapter.buildArgs(prompt, promptInput);

  return new Promise((resolve, reject) => {
    // 固定用 `['pipe','pipe','pipe']`，让 stdin 始终可写（spawnCli 返回类型按字面量收窄）。
    const child = spawnCli(adapter.command, args, {
      cwd,
      signal,
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    // stdin 模式下把 prompt 写入子进程；否则 prompt 已在命令行参数里，stdin 直接收口。
    if (child.stdin) {
      if (useStdin) child.stdin.end(prompt, 'utf8');
      else child.stdin.end();
    }

    // spawn 的 signal 选项只杀直接子进程（cmd 外壳），Windows 下 claude.exe/codex.exe 会变孤儿；
    // 额外监听 abort 用 killCli 连进程树一起清。
    signal?.addEventListener('abort', () => killCli(child), { once: true });

    const lines = createInterface({ input: child.stdout });
    let observedSessionId = sessionId;
    let observedAnswer: string | undefined;
    let observedStats: CliRunResult['stats'];
    let finalResult: CliRunResult | undefined;
    let resultError: Error | undefined;
    let stderr = '';
    let settled = false;
    let timedOut = false;

    // 启动超时定时器
    const timer = setTimeout(() => {
      timedOut = true;
      killCli(child);
    }, timeoutMs);

    // 清理定时器
    const finish = () => clearTimeout(timer);

    // 统一失败结算处理（确保只 reject 一次）
    const fail = (error: Error) => {
      if (settled) return;
      settled = true;
      finish();
      reject(error);
    };

    // 逐行解析 stdout
    lines.on('line', (line) => {
      for (const event of adapter.parseEvents(line)) {
        onEvent?.(event);
        if ('sessionId' in event && event.sessionId) {
          observedSessionId = event.sessionId;
        }
        if (event.type === 'error') {
          resultError = new Error(event.message);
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

    // 收集 stderr 日志
    child.stderr.on('data', (chunk: Buffer | string) => {
      stderr += chunk.toString();
    });

    // 监听子进程异常事件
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

    // 监听子进程退出事件
    child.once('close', (code) => {
      if (settled) return;
      if (timedOut) {
        return fail(new Error(`${adapter.displayName} 执行超时`));
      }
      if (signal?.aborted) {
        return fail(new Error(`${adapter.displayName} 执行已取消`));
      }
      if (resultError) return fail(resultError);
      if (code !== 0) {
        return fail(new Error(
          stderr.trim() || `${adapter.displayName} 退出，状态码 ${code}`,
        ));
      }
      if (!finalResult) {
        return fail(new Error(`${adapter.displayName} 没有返回最终结果`));
      }
      settled = true;
      finish();
      resolve(finalResult);
    });
  });
}
