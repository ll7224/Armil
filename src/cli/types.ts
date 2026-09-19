/**
 * CLI 统一事件与适配器接口规范模块 (CLI Types & Protocol)
 *
 * 功能定位：
 * 1. 定义平台支持的 AI 编程 CLI 标识（如 Claude Code, Codex）；
 * 2. 统一不同 CLI 工具在 Headless 输出流中的事件协议（CliEvent）；
 * 3. 规范 CLI 适配器（CliAdapter）所需实现的通用接口；
 * 4. 提供跨平台的 Prompt 传递策略判断（Windows 走 stdin 避免转义，POSIX 走命令行参数）。
 */

/** 支持的 CLI 引擎标识 */
export type CliId = 'claude' | 'codex';

/** Prompt 传递模式：'argument' 命令行参数传参 | 'stdin' 标准输入流写入 */
export type CliPromptInput = 'argument' | 'stdin';

/**
 * 跨平台判断 Prompt 传递方式
 * Windows 上 cmd.exe / PowerShell 会对换行、引号等特殊字符产生转义或乱码，因此强制走 stdin；
 * macOS / Linux 等 POSIX 平台直接作为命令行参数传递。
 *
 * @param platform 当前运行平台（如 process.platform）
 * @returns 'stdin' 或 'argument'
 */
export function promptInputForPlatform(platform: NodeJS.Platform): CliPromptInput {
  return platform === 'win32' ? 'stdin' : 'argument';
}

/**
 * CLI 单次运行的统计数据（耗时、轮次、Token 消耗等）
 */
export interface CliRunStats {
  /** 任务总耗时（毫秒） */
  durationMs?: number;
  /** 对话轮次总数 */
  turns?: number;
  /** 累计消耗的 Token 总量 */
  totalTokens?: number;
  /** 输入 Token 数 */
  inputTokens?: number;
  /** 输出 Token 数 */
  outputTokens?: number;
  /** 命中的缓存读取 Token 数 */
  cacheReadTokens?: number;
  /** 缓存写入/创建 Token 数 */
  cacheCreationTokens?: number;
  /** 当前上下文已使用的 Token 数 */
  contextUsedTokens?: number;
  /** 模型的上下文窗口大小上限（Token 数） */
  contextWindowTokens?: number;
}

export interface CliSessionSummary {
  id: string;
  title: string;
  updatedAt: string;
}

/**
 * 统一抽象的 CLI 流式事件类型定义
 */
export type CliEvent =
  /** 会话建立通知（携带底层 Session ID） */
  | { type: 'session'; sessionId: string }
  /** 工具调用开始（如 Bash 运行、Read 读取文件） */
  | {
      type: 'tool_start';
      toolUseId: string;
      toolName: string;
      label: string;
      detail?: string;
    }
  /** 工具调用结束（标记成功或失败） */
  | { type: 'tool_end'; toolUseId: string; failed: boolean }
  /** 模型上下文 Token 使用量更新 */
  | { type: 'context'; usedTokens: number }
  | { type: 'stats'; stats: CliRunStats }
  | {
    type: 'tool_call';
    toolUseId: string;
    toolName: string;
    input: unknown;
  }
  /** 任务执行完毕事件（包含最终答案与运行统计） */
  | { type: 'result'; answer: string; sessionId?: string; stats?: CliRunStats }
  /** 执行出错通知 */
  | { type: 'error'; message: string; sessionId?: string };

  export type CliCompactPlan =
  | {
      protocol: 'claude-stream-json';
      command: string;
      args: string[];
      prompt: string;
    }
  | {
      protocol: 'codex-app-server';
      command: string;
      args: string[];
      sessionId: string;
    };

/**
 * CLI 适配器接口规范
 * 任何新的 AI CLI 引擎（如 Aider, OpenCode 等）只要实现该接口即可无缝接入系统
 */
export interface CliAdapter {
  /** 引擎唯一 ID */
  readonly id: CliId;
  /** 启动命令名称（如 'claude', 'codex'） */
  readonly command: string;
  /** 用于前端与卡片展示的友好名称（如 'Claude Code', 'Codex'） */
  readonly displayName: string;

  /**
   * 构造首次执行新任务时的命令行参数列表
   * @param prompt 任务提示词
   * @param promptInput 传参模式 ('argument' | 'stdin')
   * @param options 可选参数（包含允许注入的 MCP 工具白名单）
   */
  buildArgs(
    prompt: string,
    promptInput: CliPromptInput,
    options?: { allowedTools?: string[] },
  ): string[];

  /**
   * 构造恢复已有会话时的命令行参数列表（用于多轮上下文追问）
   * @param prompt 任务提示词
   * @param sessionId 底层会话 ID
   * @param promptInput 传参模式 ('argument' | 'stdin')
   * @param options 可选参数（包含允许注入的 MCP 工具白名单）
   */
  buildResumeArgs(
    prompt: string,
    sessionId: string,
    promptInput: CliPromptInput,
    options?: { allowedTools?: string[] },
  ): string[];

  buildCompactPlan(sessionId: string, instructions?: string): CliCompactPlan;

  /**
   * 解析 CLI 标准输出的单行文本，翻译为标准 CliEvent 事件列表
   * @param line CLI 输出的单行字符串
   */
  parseEvents(line: string): CliEvent[];
}

/**
 * CLI 执行完成后的最终结果结构
 */
export interface CliRunResult {
  /** 模型最终输出的回答正文 */
  answer: string;
  /** 底层会话 ID（用于后续轮次追问复用） */
  sessionId?: string;
  /** 运行指标统计 */
  stats?: CliRunStats;
  toolCalls?: Array<{
    toolUseId: string;
    toolName: string;
    input: unknown;
  }>;
}
