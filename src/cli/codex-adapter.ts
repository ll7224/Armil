/**
 * OpenAI Codex 适配器实现 (Codex CLI Adapter)
 *
 * 核心功能：
 * 1. 组装 Codex CLI 命令行启动参数（exec --json 流式格式、-c 动态挂载 agent_os MCP 服务与环境白名单）；
 * 2. 处理跨平台沙箱配置差异（Windows 上强制禁用沙箱并绕过确认）；
 * 3. 构造 Codex 基于 app-server 的 JSON-RPC 原生上下文压缩计划；
 * 4. 逐行解析 Codex 输出的 JSON 事件（thread.started, item.started/completed, turn.completed 等），转换为统一 CliEvent；
 *    任务中心运行中输入的 Worker 跑 app-server（PC-07），它的 JSON-RPC 通知（thread/started、item/started 等）同样解析。
 */
import type { CliAdapter, CliPromptInput, CliEvent, CliRunStats } from './types.js';
import {
  CLARIFICATION_TOOL_NAME,
  PRODUCT_SPEC_TOOL_NAME,
  DISPATCH_TASK_TOOL_NAME,
  codexAppToolArgs,
  REQUEST_APPROVAL_TOOL_NAME,
  SCHEDULE_MANAGE_TOOL_NAME,
} from './app-tools.js';

/** Codex CLI 输出的原始事件数据结构 */
interface CodexEvent {
  type?: unknown;
  thread_id?: unknown;
  item?: unknown;
  usage?: unknown;
  error?: unknown;
  message?: unknown;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function asNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function shortText(value: unknown, maxLength = 72): string | undefined {
  if (typeof value !== 'string') return undefined;
  const text = value.replace(/\s+/g, ' ').trim();
  if (!text) return undefined;
  return text.length > maxLength ? `${text.slice(0, maxLength - 1)}…` : text;
}

function firstChangedPath(item: Record<string, unknown>): string | undefined {
  if (typeof item.path === 'string') return shortText(item.path);
  if (!Array.isArray(item.changes)) return undefined;
  const change = item.changes.find(isRecord);
  return change ? shortText(change.path) : undefined;
}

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

/** app-server 的条目类型（驼峰）对应到 exec --json 的类型（下划线），共用 toolInfo */
const APP_SERVER_ITEM_TYPES: Record<string, string> = {
  commandExecution: 'command_execution',
  fileChange: 'file_change',
  webSearch: 'web_search',
  mcpToolCall: 'mcp_tool_call',
  agentMessage: 'agent_message',
};

/**
 * app-server（JSON-RPC）的一条消息转成 CliEvent。只认通知：回复与服务端请求（审批）由任务中心的协议驱动处理。
 * 用量不从这里取：任务中心的模型代理按请求计量。
 */
function appServerEvents(message: { method: string; id?: unknown; params?: unknown }): CliEvent[] {
  if (message.id !== undefined || !isRecord(message.params)) return [];
  const params = message.params;
  if (message.method === 'thread/started' && isRecord(params.thread) && typeof params.thread.id === 'string') {
    return [{ type: 'session', sessionId: params.thread.id }];
  }
  // 会自动重试的错误不算失败
  if (message.method === 'error') {
    if (params.willRetry === true) return [];
    return [{ type: 'error', message: isRecord(params.error) && typeof params.error.message === 'string' ? params.error.message : 'Codex 执行失败' }];
  }
  if (message.method === 'turn/completed' && isRecord(params.turn) && params.turn.status === 'failed') {
    const error = params.turn.error;
    return [{ type: 'error', message: isRecord(error) && typeof error.message === 'string' ? error.message : 'Codex 这一轮执行失败' }];
  }
  if ((message.method !== 'item/started' && message.method !== 'item/completed') || !isRecord(params.item)) return [];
  const raw = params.item;
  const type = typeof raw.type === 'string' ? APP_SERVER_ITEM_TYPES[raw.type] : undefined;
  if (!type) return [];
  const item: Record<string, unknown> = { ...raw, type, ...(raw.exitCode !== undefined ? { exit_code: raw.exitCode } : {}) };
  if (type === 'agent_message') {
    return message.method === 'item/completed' && typeof item.text === 'string' ? [{ type: 'result', answer: item.text }] : [];
  }
  if (typeof item.id !== 'string') return [];
  const tool = toolInfo(item);
  if (!tool) return [];
  if (message.method === 'item/started') return [{ type: 'tool_start', toolUseId: item.id, ...tool }];
  const exitCode = asNumber(item.exit_code);
  return [{
    type: 'tool_end',
    toolUseId: item.id,
    // 被拒绝（declined）的命令没有执行，也算没成功
    failed: item.status === 'failed' || item.status === 'declined' || (exitCode !== undefined && exitCode !== 0),
  }];
}

function errorMessage(event: CodexEvent): string {
  if (typeof event.message === 'string') return event.message;
  if (isRecord(event.error) && typeof event.error.message === 'string') {
    return event.error.message;
  }
  return 'Codex 执行失败';
}

export class CodexAdapter implements CliAdapter {
  readonly id = 'codex' as const;
  readonly command = 'codex';
  readonly displayName = 'Codex';

  buildArgs(
    prompt: string,
    promptInput: CliPromptInput,
    options?: { allowedTools?: string[] },
  ): string[] {
    const args = [
      ...codexAppToolArgs(options?.allowedTools),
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

  buildResumeArgs(
    prompt: string,
    sessionId: string,
    promptInput: CliPromptInput,
    options?: { allowedTools?: string[] },
  ): string[] {
    const args = [
      ...codexAppToolArgs(options?.allowedTools),
      'exec',
      'resume',
      '--json',
      '--skip-git-repo-check',
      sessionId,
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

  buildCompactPlan(sessionId: string) {
    return {
      protocol: 'codex-app-server' as const,
      command: this.command,
      args: ['app-server', '--stdio'],
      sessionId,
    };
  }

  parseEvents(line: string): CliEvent[] {
    let event: CodexEvent;
    try {
      event = JSON.parse(line) as CodexEvent;
    } catch {
      return [];
    }
    if (isRecord(event) && typeof (event as { method?: unknown }).method === 'string') {
      return appServerEvents(event as { method: string; id?: unknown; params?: unknown });
    }

    if (event.type === 'thread.started' && typeof event.thread_id === 'string') {
      return [{ type: 'session', sessionId: event.thread_id }];
    }
    if (event.type === 'error' || event.type === 'turn.failed') {
      return [{ type: 'error', message: errorMessage(event) }];
    }
    if (event.type === 'turn.completed') {
      const stats = parseStats(event.usage);
      return stats ? [{ type: 'stats', stats }] : [];
    }
    if (!isRecord(event.item)) return [];
    const item = event.item;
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
    if (event.type === 'item.started') {
      const events: CliEvent[] = [{
        type: 'tool_start',
        toolUseId: item.id,
        ...tool,
      }];
      if (
        item.type === 'mcp_tool_call'
        && item.server === 'agent_os'
        && (
          item.tool === CLARIFICATION_TOOL_NAME
          || item.tool === PRODUCT_SPEC_TOOL_NAME
          || item.tool === DISPATCH_TASK_TOOL_NAME
          || item.tool === SCHEDULE_MANAGE_TOOL_NAME
          || item.tool === REQUEST_APPROVAL_TOOL_NAME
        )
      ) {
        events.push({
          type: 'tool_call',
          toolUseId: item.id,
          toolName: item.tool,
          input: item.arguments ?? item.input,
        });
      }
      return events;
    }
    if (event.type === 'item.completed') {
      const exitCode = asNumber(item.exit_code);
      return [{
        type: 'tool_end',
        toolUseId: item.id,
        failed: item.status === 'failed'
          || (isRecord(item.result) && item.result.isError === true)
          || (exitCode !== undefined && exitCode !== 0),
      }];
    }
    return [];
  }
}
