/**
 * CLI 原生上下文压缩/整理模块 (Native Context Compaction)
 *
 * 功能定位：
 * 1. 针对长会话上下文膨胀（Token 占用过高）的场景，调用底层 AI CLI 引擎的原生上下文整理/压缩能力（/compact）；
 * 2. 针对不同 CLI 引擎适配其特有的整理协议：
 *    - Claude Code: 采用 `claude-stream-json` 协议，通过 `-p - --output-format stream-json --resume <sessionId>` 写入 `/compact` 指令，
 *      并监听 `system.compact_boundary` 事件作为完成标志；
 *    - OpenAI Codex: 采用 `codex-app-server` 协议（基于 JSON-RPC 2.0 双向通信机制），启动 app-server 并在 stdin/stdout 上按序执行
 *      `initialize` -> `thread/resume` -> `thread/compact/start`，监听 `contextCompaction` 完成事件；
 * 3. 提供统一的超时控制、取消监听（AbortSignal）、跨平台子进程管理与进程树清理。
 */

import { createInterface } from "node:readline";
import type { CliAdapter, CliCompactPlan } from "./types.js";
import { killCli, spawnCli } from "./spawn-cli.js";

/** 默认压缩操作超时时间（10 分钟） */
const DEFAULT_TIMEOUT_MS = 10 * 60 * 1000;

/**
 * 触发会话上下文整理的配置参数
 */
export interface CompactCliSessionOptions {
  /** 使用的 CLI 适配器实例（如 ClaudeAdapter / CodexAdapter） */
  adapter: CliAdapter;
  /** 底层 CLI 历史会话 ID（Claude 的 sessionId 或 Codex 的 threadId） */
  sessionId: string;
  /** 执行的工作目录 */
  cwd: string;
  /** 可选的自定义整理/压缩指令（例如指定重点保留哪些上下文） */
  instructions?: string;
  /** 用于手动取消任务的信号 */
  signal?: AbortSignal;
  /** 自定义超时毫秒数 */
  timeoutMs?: number;
}

/**
 * 上下文整理执行结果
 */
export interface CompactCliSessionResult {
  /** 整理完成后的底层会话 ID */
  sessionId: string;
  /** 是否真正触发了上下文压缩（若消息过少无需整理则为 false） */
  compacted: boolean;
  /** 附加的提示或状态消息 */
  message?: string;
}

/**
 * 通用 JSON 事件/消息体定义
 */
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

/**
 * 类型守卫：判断是否为合法对象
 */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

/**
 * 安全解析单行 JSON 字符串
 */
function parseJson(line: string): JsonMessage | undefined {
  try {
    const value = JSON.parse(line) as unknown;
    return isRecord(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

/**
 * 提取协议级错误消息
 */
function protocolError(message: JsonMessage): string | undefined {
  if (!isRecord(message.error)) return undefined;
  return typeof message.error.message === "string"
    ? message.error.message
    : "原生上下文整理失败";
}

/**
 * 执行 Claude Code 原生上下文整理
 *
 * 协议说明 (claude-stream-json)：
 * 1. 使用 `spawnCli` 启动 Claude 进程（配置 `-p -` 从 stdin 读取 prompt，并附带 `--resume <sessionId>`）；
 * 2. 将 `/compact [instructions]` 指令写入 stdin 并立即关闭（end），防止 Claude 空等输入；
 * 3. 逐行读取 stdout JSON 流：
 *    - 匹配 `type: "system", subtype: "compact_boundary"` 表明上下文整理成功落地；
 *    - 匹配 `result: "Not enough messages to compact."` 识别"上下文消息不足无需整理"的正常跳过场景；
 * 4. 退出时清理超时定时器与监听器，返回最终结果。
 */
function runClaudeCompact(
  plan: Extract<CliCompactPlan, { protocol: "claude-stream-json" }>,
  options: CompactCliSessionOptions,
): Promise<CompactCliSessionResult> {
  return new Promise((resolve, reject) => {
    // 前置取消检查
    if (options.signal?.aborted) {
      reject(new Error(`${options.adapter.displayName} 上下文整理已取消`));
      return;
    }

    // 启动子进程
    const child = spawnCli(plan.command, plan.args, {
      cwd: options.cwd,
      stdio: ["pipe", "pipe", "pipe"],
    });

    // `-p -` 走 stdin，把 /compact 指令写入子进程后收口，否则 Claude 会空等 stdin。
    if (child.stdin) {
      child.stdin.write(`${plan.prompt}\n`, "utf8");
      child.stdin.end();
    }

    const lines = createInterface({ input: child.stdout });
    let stderr = "";
    let completed = false;
    let resultMessage: string | undefined;
    let settled = false;

    // 清理定时器与 abort 事件监听
    const cleanup = () => {
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", abort);
    };

    // 统一失败结算函数（避免重复 reject）
    const fail = (error: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      killCli(child);
      reject(error);
    };

    const abort = () =>
      fail(new Error(`${options.adapter.displayName} 上下文整理已取消`));

    // 设置超时定时器
    const timer = setTimeout(
      () => fail(new Error(`${options.adapter.displayName} 上下文整理超时`)),
      options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    );
    options.signal?.addEventListener("abort", abort, { once: true });

    // 逐行解析 Claude 事件流
    lines.on("line", (line) => {
      const message = parseJson(line);
      if (!message) return;

      // 捕获整理完成的系统边界标志
      if (message.type === "system" && message.subtype === "compact_boundary") {
        completed = true;
      }

      // 捕获明确的错误结果
      if (message.type === "result" && message.is_error === true) {
        const result =
          typeof message.result === "string"
            ? message.result
            : "Claude Code 原生上下文整理失败";
        fail(new Error(result));
        return;
      }

      // 记录普通结果消息（用于判断是否为无需整理提示）
      if (message.type === "result" && typeof message.result === "string") {
        resultMessage = message.result.trim() || undefined;
      }
    });

    // 收集 stderr 错误输出
    child.stderr.on("data", (chunk: Buffer | string) => {
      stderr += chunk.toString();
    });

    // 监听子进程异常
    child.once("error", (error) => fail(error));

    // 监听子进程退出事件
    child.once("close", (code) => {
      if (settled) return;
      if (code !== 0) {
        fail(new Error(stderr.trim() || `Claude Code 退出，状态码 ${code}`));
        return;
      }

      // 若未触发 compact_boundary，检查是否因为消息数量过少无需整理
      if (!completed) {
        if (resultMessage === "Not enough messages to compact.") {
          settled = true;
          cleanup();
          resolve({
            sessionId: options.sessionId,
            compacted: false,
            message: "当前上下文还不需要整理。继续使用一段时间后再试。",
          });
          return;
        }
        fail(new Error("Claude Code 没有返回上下文整理完成事件"));
        return;
      }

      settled = true;
      cleanup();
      resolve({ sessionId: options.sessionId, compacted: true });
    });
  });
}

/**
 * 执行 OpenAI Codex 原生上下文整理
 *
 * 协议说明 (codex-app-server / JSON-RPC 2.0)：
 * 1. 使用 `spawnCli` 启动 `codex app-server` 子进程；
 * 2. 通过 stdin/stdout 进行标准 JSON-RPC 握手与方法调用：
 *    - 步骤 1: 发送 `initialize` 请求 -> 收到响应 (id: 1)；
 *    - 步骤 2: 发送 `initialized` 通知与 `thread/resume` (id: 2) 恢复已有线程；
 *    - 步骤 3: 发送 `thread/compact/start` (id: 3) 启动上下文压缩；
 *    - 步骤 4: 监听服务端推送的 `item/completed` 通知，当 item 类型为 `contextCompaction` 时判定整理成功；
 * 3. 整理成功后主动调用 `killCli` 终止驻留的 app-server 进程并返回。
 */
function runCodexCompact(
  plan: Extract<CliCompactPlan, { protocol: "codex-app-server" }>,
  options: CompactCliSessionOptions,
): Promise<CompactCliSessionResult> {
  return new Promise((resolve, reject) => {
    // 前置取消检查
    if (options.signal?.aborted) {
      reject(new Error(`${options.adapter.displayName} 上下文整理已取消`));
      return;
    }

    // 启动 Codex app-server 子进程
    const child = spawnCli(plan.command, plan.args, {
      cwd: options.cwd,
      stdio: ["pipe", "pipe", "pipe"],
    });

    const lines = createInterface({ input: child.stdout });
    let stderr = "";
    let settled = false;

    // 向 Codex app-server 的 stdin 发送单行 JSON-RPC 消息
    const send = (message: Record<string, unknown>) => {
      child.stdin.write(`${JSON.stringify(message)}\n`);
    };

    // 清理定时器与监听器
    const cleanup = () => {
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", abort);
    };

    // 失败结算
    const fail = (error: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      killCli(child);
      reject(error);
    };

    // 成功结算（主动杀死 app-server 进程）
    const succeed = () => {
      if (settled) return;
      settled = true;
      cleanup();
      killCli(child);
      resolve({ sessionId: options.sessionId, compacted: true });
    };

    const abort = () =>
      fail(new Error(`${options.adapter.displayName} 上下文整理已取消`));

    // 设置超时定时器
    const timer = setTimeout(
      () => fail(new Error(`${options.adapter.displayName} 上下文整理超时`)),
      options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    );
    options.signal?.addEventListener("abort", abort, { once: true });

    // 逐行解析 Codex app-server 的 JSON-RPC 响应与事件流
    lines.on("line", (line) => {
      const message = parseJson(line);
      if (!message) return;

      // 检查 RPC 错误
      const error = protocolError(message);
      if (error) {
        fail(new Error(error));
        return;
      }

      // 收到 initialize 响应 (id=1)，发送 initialized 并恢复 thread
      if (message.id === 1) {
        send({ method: "initialized", params: {} });
        send({
          id: 2,
          method: "thread/resume",
          params: { threadId: plan.sessionId },
        });
        return;
      }

      // 收到 thread/resume 响应 (id=2)，启动上下文压缩
      if (message.id === 2) {
        send({
          id: 3,
          method: "thread/compact/start",
          params: { threadId: plan.sessionId },
        });
        return;
      }

      // 监听任务项完成事件：判断是否为 contextCompaction
      if (message.method !== "item/completed" || !isRecord(message.params)) {
        return;
      }
      const item = message.params.item;
      if (isRecord(item) && item.type === "contextCompaction") succeed();
    });

    // 收集 stderr 错误输出
    child.stderr.on("data", (chunk: Buffer | string) => {
      stderr += chunk.toString();
    });

    child.once("error", (error) => fail(error));

    // 如果 app-server 在未成功前异常退出
    child.once("close", (code) => {
      if (settled) return;
      fail(
        new Error(stderr.trim() || `Codex app-server 提前退出，状态码 ${code}`),
      );
    });

    // 第一步：发送 RPC 初始化请求
    send({
      id: 1,
      method: "initialize",
      params: {
        clientInfo: {
          name: "agent_os",
          title: "Agent OS",
          version: "0.1.0",
        },
      },
    });
  });
}

/**
 * 统一执行 CLI 会话原生上下文整理/压缩
 *
 * @param options 压缩配置参数
 * @returns 异步返回整理结果
 */
export function compactCliSession(
  options: CompactCliSessionOptions,
): Promise<CompactCliSessionResult> {
  // 由适配器根据引擎特性构建对应的压缩执行计划
  const plan = options.adapter.buildCompactPlan(
    options.sessionId,
    options.instructions,
  );

  // 根据协议类型分发至对应的实现函数
  return plan.protocol === "claude-stream-json"
    ? runClaudeCompact(plan, options)
    : runCodexCompact(plan, options);
}

