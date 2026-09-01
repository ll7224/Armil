/**
 * Claude Code CLI 适配器模块 (Claude Adapter)
 *
 * 功能定位：
 * 1. 负责 Claude Code CLI 启动参数的组装（-p prompt, --output-format stream-json, --resume sessionId）；
 * 2. 逐行解析 Claude Code 在 Headless 模式下输出的 JSON 事件流；
 * 3. 提取模型思考文本、工具调用（Bash, Read, Edit, Glob 等）、Token 上下文用量、执行耗时与费用；
 * 4. 将 Claude 原生事件统一转换为跨引擎通用的 CliEvent。
 */

import type { CliAdapter, CliEvent, CliRunStats } from "./types.js";

/**
 * Claude Code 输出的底层 JSON 事件格式定义
 */
interface ClaudeEvent {
  /** 事件类型：'system' | 'assistant' | 'user' | 'result' 等 */
  type?: unknown;
  /** 子事件类型（例如 system 下的 'init'） */
  subtype?: unknown;
  /** 标识当前事件或结果是否为错误状态 */
  is_error?: unknown;
  /** 任务最终回答文本或报错描述 */
  result?: unknown;
  /** 会话全局唯一 ID（用于后续 --resume 追问恢复） */
  session_id?: unknown;
  /** 单次执行耗时（毫秒） */
  duration_ms?: unknown;
  /** 对话总轮次 */
  num_turns?: unknown;
  /** Token 消耗明细 */
  usage?: unknown;
  /** 各模型的用量与上下文窗口数据 */
  modelUsage?: unknown;
  /** assistant / user 消息体 */
  message?: unknown;
}

/**
 * Claude 消息内嵌的内容块（Content Block）
 */
interface ClaudeContentBlock {
  /** 块类型：'text' | 'tool_use' | 'tool_result' */
  type?: unknown;
  /** 内容块 ID */
  id?: unknown;
  /** 工具调用名称（如 'Bash', 'Read'） */
  name?: unknown;
  /** 工具调用入参 JSON */
  input?: unknown;
  /** 关联的 tool_use_id（用于 tool_result 对应匹配） */
  tool_use_id?: unknown;
  /** 结果是否出错 */
  is_error?: unknown;
}

/**
 * 工具名称映射到中文显示文案字典
 */
const TOOL_LABELS: Record<string, string> = {
  Agent: "启动子任务",
  Bash: "运行命令",
  Edit: "修改文件",
  Glob: "查找文件",
  Grep: "搜索代码",
  Read: "读取文件",
  Task: "启动子任务",
  TaskOutput: "等待子任务完成",
  WebFetch: "读取网页",
  WebSearch: "搜索资料",
  Write: "写入文件",
};

/**
 * 类型守卫：判断是否为非空对象
 */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

/**
 * 安全转换为有效数字
 */
function asNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value)
    ? value
    : undefined;
}

/**
 * 将绝对路径安全简化为末尾 2~3 层相对路径，便于卡片整洁显示
 * 例如：`/Users/Apple/code/cheese-agent-os/src/index.ts` -> `src/index.ts`
 */
function shortPath(value: unknown): string | undefined {
  if (typeof value !== "string" || !value) return undefined;
  const normalized = value.replaceAll("\\", "/");
  const parts = normalized.split("/").filter(Boolean);
  return parts.slice(normalized.startsWith("/") ? -2 : -3).join("/");
}

/**
 * 压缩单行文本并在超出长度时添加省略号
 */
function shortText(value: unknown, maxLength = 72): string | undefined {
  if (typeof value !== "string") return undefined;
  const text = value.replace(/\s+/g, " ").trim();
  if (!text) return undefined;
  return text.length > maxLength ? `${text.slice(0, maxLength - 1)}…` : text;
}

/**
 * 提取工具调用中最关键的展示信息（如文件名、查询语句、执行命令）
 *
 * @param name 工具名
 * @param input 工具入参对象
 * @returns 格式化后的简短描述
 */
function toolDetail(name: string, input: unknown): string | undefined {
  if (!isRecord(input)) return undefined;
  if (["Read", "Edit", "Write"].includes(name)) {
    return shortPath(input.file_path);
  }
  if (name === "Glob") return shortText(input.pattern);
  if (name === "Grep") return shortText(input.pattern);
  if (name === "Bash") return shortText(input.description);
  if (name === "Agent" || name === "Task") return shortText(input.description);
  if (name === "WebSearch") return shortText(input.query);
  return undefined;
}

/**
 * 从 Claude message 字段中安全提取 content 块列表
 */
function messageBlocks(message: unknown): ClaudeContentBlock[] {
  if (!isRecord(message) || !Array.isArray(message.content)) return [];
  return message.content.filter(isRecord);
}

/**
 * 累加计算当前事件消耗的总 Token 数
 */
function usageTokens(usage: unknown): number | undefined {
  if (!isRecord(usage)) return undefined;
  const values = [
    asNumber(usage.input_tokens),
    asNumber(usage.output_tokens),
    asNumber(usage.cache_read_input_tokens),
    asNumber(usage.cache_creation_input_tokens),
  ].filter((value): value is number => value !== undefined);
  return values.length
    ? values.reduce((sum, value) => sum + value, 0)
    : undefined;
}

/**
 * 提取模型的上下文窗口上限大小
 */
function contextWindowTokens(modelUsage: unknown): number | undefined {
  if (!isRecord(modelUsage)) return undefined;
  const windows = Object.values(modelUsage)
    .filter(isRecord)
    .map((usage) => asNumber(usage.contextWindow))
    .filter((value): value is number => value !== undefined && value > 0);
  return windows.length ? Math.max(...windows) : undefined;
}

/**
 * 解析 Claude result 事件中的完整运行统计指标
 */
function parseStats(event: ClaudeEvent): CliRunStats | undefined {
  const usage = isRecord(event.usage) ? event.usage : {};
  const totalTokens = usageTokens(usage);
  const windowTokens = contextWindowTokens(event.modelUsage);
  const stats: CliRunStats = {
    durationMs: asNumber(event.duration_ms),
    turns: asNumber(event.num_turns),
    totalTokens,
    inputTokens: asNumber(usage.input_tokens),
    outputTokens: asNumber(usage.output_tokens),
    cacheReadTokens: asNumber(usage.cache_read_input_tokens),
    cacheCreationTokens: asNumber(usage.cache_creation_input_tokens),
    contextWindowTokens: windowTokens,
  };
  return Object.values(stats).some((value) => value !== undefined)
    ? stats
    : undefined;
}

/**
 * 组装基础输出控制参数
 */
function outputArgs(prompt: string): string[] {
  return ['--dangerously-skip-permissions',"-p", prompt, "--output-format", "stream-json", "--verbose"];
}

/**
 * Claude Code 适配器实现类
 */
export class ClaudeAdapter implements CliAdapter {
  readonly id = "claude" as const;
  readonly command = "claude";
  readonly displayName = "Claude Code";

  /**
   * 构造启动 Claude Code 的参数列表
   */
  buildArgs(prompt: string): string[] {
    return outputArgs(prompt);
  }

  /**
   * 构造恢复 Claude Code 已有会话的参数列表（通过 --resume）
   */
  buildResumeArgs(prompt: string, sessionId: string): string[] {
    return ["--resume", sessionId, ...outputArgs(prompt)];
  }

  buildCompactPlan(sessionId: string, instructions?: string) {
    const command = instructions?.trim()
      ? `/compact ${instructions.trim()}`
      : '/compact';
    return {
      protocol: 'claude-stream-json' as const,
      command: this.command,
      // prompt 走 stdin（`-p -`），runClaudeCompact 需要这份文本写入子进程。
      prompt: command,
      args: this.buildResumeArgs(command, sessionId),
    };
  }

  /**
   * 单行解析的快捷方法
   */
  parseEvent(line: string): CliEvent | undefined {
    return this.parseEvents(line)[0];
  }

  /**
   * 将 Claude CLI 的原始 JSON 行解析翻译为通用 CliEvent 列表
   *
   * @param line 单行 JSON 文本
   * @returns 标准化 CliEvent 数组
   */
  parseEvents(line: string): CliEvent[] {
    let event: ClaudeEvent;
    try {
      event = JSON.parse(line) as ClaudeEvent;
    } catch {
      return [];
    }

    const sessionId =
      typeof event.session_id === "string" ? event.session_id : undefined;

    // 1. 会话初始化事件
    if (event.type === "system" && event.subtype === "init" && sessionId) {
      return [{ type: "session", sessionId }];
    }

    // 2. Assistant 产生内容（Token 用量与工具调用）
    if (event.type === "assistant") {
      const message = isRecord(event.message) ? event.message : {};
      const usedTokens = usageTokens(message.usage);
      const contextEvent: CliEvent[] =
        usedTokens === undefined ? [] : [{ type: "context", usedTokens }];
      const toolEvents = messageBlocks(event.message).flatMap(
        (block): CliEvent[] => {
          if (
            block.type !== "tool_use" ||
            typeof block.id !== "string" ||
            typeof block.name !== "string"
          )
            return [];
          const detail = toolDetail(block.name, block.input);
          return [
            {
              type: "tool_start",
              toolUseId: block.id,
              toolName: block.name,
              label: TOOL_LABELS[block.name] ?? `调用 ${block.name}`,
              ...(detail ? { detail } : {}),
            },
          ];
        },
      );
      return [...contextEvent, ...toolEvents];
    }

    // 3. User 消息（工具执行完毕返回结果）
    if (event.type === "user") {
      return messageBlocks(event.message).flatMap((block): CliEvent[] => {
        if (
          block.type !== "tool_result" ||
          typeof block.tool_use_id !== "string"
        ) {
          return [];
        }
        return [
          {
            type: "tool_end",
            toolUseId: block.tool_use_id,
            failed: block.is_error === true,
          },
        ];
      });
    }

    // 4. 任务最终完成或失败结算
    if (event.type !== "result") return [];
    if (event.is_error) {
      return [
        {
          type: "error",
          message:
            typeof event.result === "string"
              ? event.result
              : "Claude Code 执行失败",
          ...(sessionId ? { sessionId } : {}),
        },
      ];
    }
    if (typeof event.result !== "string") return [];
    const stats = parseStats(event);
    return [
      {
        type: "result",
        answer: event.result,
        ...(sessionId ? { sessionId } : {}),
        ...(stats ? { stats } : {}),
      },
    ];
  }
}
