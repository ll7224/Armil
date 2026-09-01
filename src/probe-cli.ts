/**
 * CLI 事件流探针 / 解析器 (Probe CLI)
 *
 * 功能定位：
 * 作为 AI 编程 CLI（如 Claude Code、OpenAI Codex 等）在 headless 模式下输出的 JSON 事件流解析器。
 * 通过标准输入 (stdin) 逐行读取事件 JSON，并输出格式化、带耗时时间戳的时间线日志。
 *
 * 使用方式：
 * claude -p "xxx" --output-format=stream-json | pnpm probe:cli
 */

import { createInterface } from "node:readline";

// 记录进程启动时间基准点
const t0 = Date.now();

/**
 * 格式化相对时间戳，格式如：[1.5s]
 */
const stamp = () => `[${((Date.now() - t0) / 1000).toFixed(1)}s]`;

// 通过 readline 逐行读取标准输入流 (stdin)
const rl = createInterface({ input: process.stdin });

rl.on("line", (line) => {
  let ev: any;
  try {
    ev = JSON.parse(line);
  } catch {
    // 忽略非 JSON 行（例如 CLI 的普通控制台输出或日志噪音）
    return;
  }

  switch (ev.type) {
    // ──────────────────────────────────────────────
    // 1. Claude Code CLI 事件解析
    // ──────────────────────────────────────────────
    case "system":
      // 会话初始化事件
      if (ev.subtype === "init") {
        console.log(
          `${stamp()} 会话开始 session_id=${ev.session_id} model=${ev.model}`,
        );
      }
      break;

    case "assistant":
      // 模型生成的内容块（包含文本流与工具调用）
      for (const block of ev.message?.content ?? []) {
        // 模型输出思考/文本
        if (block.type === "text" && block.text) {
          console.log(`${stamp()} 模型说: ${block.text}`);
        }
        // 模型调用外部工具（如 Bash, Read, Edit 等）
        if (block.type === "tool_use") {
          console.log(`${stamp()} 调用工具: ${block.name}`);
        }
      }
      break;

    case "result":
      // 任务最终完成事件
      console.log(
        `${stamp()} 完成 turns=${ev.num_turns} 耗时=${ev.duration_ms}ms 成本=$${ev.total_cost_usd}`,
      );
      console.log(`${stamp()} 最终回答: ${ev.result}`);
      break;

    // ──────────────────────────────────────────────
    // 2. Codex CLI 事件解析
    // ──────────────────────────────────────────────
    case "thread.started":
      // Codex 线程启动
      console.log(`${stamp()} 会话开始 thread_id=${ev.thread_id}`);
      break;

    case "item.completed":
      // 单项任务/动作完成
      if (ev.item?.type === "agent_message") {
        console.log(`${stamp()} 模型说: ${ev.item.text}`);
      }
      if (ev.item?.type === "command_execution") {
        console.log(`${stamp()} 执行命令: ${ev.item.command}`);
      }
      break;

    case "turn.completed":
      // 单轮对话完成并统计 token
      console.log(`${stamp()} 完成 tokens=${JSON.stringify(ev.usage)}`);
      break;
  }
});

