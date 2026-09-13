/**
 * OpenAI Codex CLI 适配器模块 (Codex Adapter)
 *
 * 功能定位：
 * 1. 负责 OpenAI Codex CLI 启动参数的组装（exec --json, resume threadId, 跨平台权限/沙箱绕过参数）；
 * 2. 逐行解析 Codex CLI 在 JSON 输出流中发射的事件（thread.started, item.completed, turn.completed 等）；
 * 3. 提取命令执行 (Bash)、文件修改 (Edit)、网络搜索 (WebSearch)、MCP 工具调用以及 Token 统计；
 * 4. 将 Codex 原生事件标准化转换为平台统一的 CliEvent。
 */

import type { CliAdapter, CliPromptInput, CliEvent, CliRunStats } from './types.js';

/**
 * Codex 输出的底层 JSON 事件格式定义
 */
interface CodexEvent {
  /** 事件类型：'thread.started' | 'item.started' | 'item.completed' | 'turn.completed' | 'error' 等 */
  type?: unknown;
  /** Codex 线程/会话唯一 ID */
  thread_id?: unknown;
  /** 单个工作项详情（工具调用、思考消息等） */
  item?: unknown;
  /** 单轮对话 Token 消耗统计 */
  usage?: unknown;
  /** 错误信息对象 */
  error?: unknown;
  /** 错误文本描述 */
  message?: unknown;
}

/**
 * 类型守卫：判断是否为非空对象
 */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

/**
 * 安全转换为有效数字
 */
function asNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

/**
 * 压缩单行文本并在超出长度时添加省略号
 */
function shortText(value: unknown, maxLength = 72): string | undefined {
  if (typeof value !== 'string') return undefined;
  const text = value.replace(/\s+/g, ' ').trim();
  if (!text) return undefined;
  return text.length > maxLength ? `${text.slice(0, maxLength - 1)}…` : text;
}

/**
 * 从文件变更项中提取首个被修改的文件路径
 */
function firstChangedPath(item: Record<string, unknown>): string | undefined {
  if (typeof item.path === 'string') return shortText(item.path);
  if (!Array.isArray(item.changes)) return undefined;
  const change = item.changes.find(isRecord);
  return change ? shortText(change.path) : undefined;
}

/**
 * 从 Codex 工作项中解析工具调用信息（工具名、中文描述、详情）
 *
 * @param item 工作项对象
 * @returns 统一的工具调用展示信息
 */
function toolInfo(item: Record<string, unknown>): {
  toolName: string;
  label: string;
  detail?: string;
} | undefined {
  if (item.type === 'command_execution') {
    const detail = shortText(item.command);
    return { toolName: 'Bash', label: '运行命令', ...(detail ? { detail } : {}) };
  }
  if (item.type === 'file_change') {
    const detail = firstChangedPath(item);
    return { toolName: 'Edit', label: '修改文件', ...(detail ? { detail } : {}) };
  }
  if (item.type === 'web_search') {
    const detail = shortText(item.query);
    return { toolName: 'WebSearch', label: '搜索资料', ...(detail ? { detail } : {}) };
  }
  if (item.type === 'mcp_tool_call') {
    const server = typeof item.server === 'string' ? item.server : '';
    const tool = typeof item.tool === 'string' ? item.tool : '';
    const detail = shortText([server, tool].filter(Boolean).join('.'));
    return { toolName: 'MCP', label: '调用外部工具', ...(detail ? { detail } : {}) };
  }
  return undefined;
}

/**
 * 解析 Codex usage 字段中的 Token 消耗指标
 */
function parseStats(usage: unknown): CliRunStats | undefined {
  if (!isRecord(usage)) return undefined;
  const inputTokens = asNumber(usage.input_tokens);
  const outputTokens = asNumber(usage.output_tokens);
  const cacheReadTokens = asNumber(usage.cached_input_tokens);
  const totalTokens = inputTokens === undefined && outputTokens === undefined
    ? undefined
    : (inputTokens ?? 0) + (outputTokens ?? 0);
  const stats: CliRunStats = {
    totalTokens,
    inputTokens,
    outputTokens,
    cacheReadTokens,
  };
  return Object.values(stats).some((value) => value !== undefined)
    ? stats
    : undefined;
}

/**
 * 提取错误事件中的详细报错信息
 */
function errorMessage(event: CodexEvent): string {
  if (typeof event.message === 'string') return event.message;
  if (isRecord(event.error) && typeof event.error.message === 'string') {
    return event.error.message;
  }
  return 'Codex 执行失败';
}

/**
 * OpenAI Codex CLI 适配器实现类
 */
export class CodexAdapter implements CliAdapter {
  readonly id = 'codex' as const;
  readonly command = 'codex';
  readonly displayName = 'Codex';

  /**
   * 构造启动 Codex CLI 的命令行参数列表
   *
   * @param prompt 任务提示词
   * @param promptInput 传参模式 ('argument' | 'stdin')
   */
  buildArgs(prompt: string, promptInput: CliPromptInput): string[] {
    const args = [
      'exec',
      '--json',
      '--skip-git-repo-check',
    ];
    // Windows 上沙箱功能不支持，必须完全禁用；approvals 也一并绕过。
    if (process.platform === 'win32') {
      args.push('--dangerously-bypass-approvals-and-sandbox');
    } else {
      args.push('--yolo');
    }
    // 从 stdin 读取 prompt，规避 Windows 下 shell 参数转义问题。
    args.push(promptInput === 'stdin' ? '-' : prompt);
    return args;
  }

  /**
   * 构造恢复 Codex 已有会话的命令行参数列表
   *
   * @param prompt 任务提示词
   * @param sessionId 底层会话 ID（即 thread_id）
   * @param promptInput 传参模式 ('argument' | 'stdin')
   */
  buildResumeArgs(prompt: string, sessionId: string, promptInput: CliPromptInput): string[] {
    const args = [
      'exec',
      'resume',
      '--json',
      '--skip-git-repo-check',
      sessionId,
    ];
    // Windows 上沙箱功能不支持，必须完全禁用。
    if (process.platform === 'win32') {
      args.push('--dangerously-bypass-approvals-and-sandbox');
    } else {
      args.push('--yolo');
    }
    // 从 stdin 读取 prompt，规避 Windows 下 shell 参数转义问题。
    args.push(promptInput === 'stdin' ? '-' : prompt);
    return args;
  }

  buildCompactPlan(sessionId: string) {
    return {
      protocol: 'codex-app-server' as const,
      command: this.command,
      args: ['app-server', '--stdio'],
      sessionId,
    };
  }

  /**
   * 将 Codex CLI 的原始 JSON 行输出解析为标准化 CliEvent 列表
   *
   * @param line 单行 JSON 文本
   * @returns 标准化 CliEvent 数组
   */
  parseEvents(line: string): CliEvent[] {
    let event: CodexEvent;
    try {
      event = JSON.parse(line) as CodexEvent;
    } catch {
      return [];
    }

    // 1. 会话建立（Codex 线程启动）
    if (event.type === 'thread.started' && typeof event.thread_id === 'string') {
      return [{ type: 'session', sessionId: event.thread_id }];
    }
    // 2. 发生错误
    if (event.type === 'error' || event.type === 'turn.failed') {
      return [{ type: 'error', message: errorMessage(event) }];
    }
    // 3. 单轮对话完成（返回用量统计）
    if (event.type === 'turn.completed') {
      const stats = parseStats(event.usage);
      if (!stats) return [];
      return [{ type: 'result', answer: '', stats }];
    }
    if (!isRecord(event.item)) return [];
    const item = event.item;
    // 4. Agent 输出回答文本
    if (
      event.type === 'item.completed'
      && item.type === 'agent_message'
      && typeof item.text === 'string'
    ) {
      return [{ type: 'result', answer: item.text }];
    }
    if (typeof item.id !== 'string') return [];
    const tool = toolInfo(item);
    if (!tool) return [];
    // 5. 工具调用开始
    if (event.type === 'item.started') {
      return [{
        type: 'tool_start',
        toolUseId: item.id,
        ...tool,
      }];
    }
    // 6. 工具调用结束
    if (event.type === 'item.completed') {
      const exitCode = asNumber(item.exit_code);
      return [{
        type: 'tool_end',
        toolUseId: item.id,
        failed: item.status === 'failed' || (exitCode !== undefined && exitCode !== 0),
      }];
    }
    return [];
  }
}

