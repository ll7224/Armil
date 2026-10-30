/**
 * Gemini CLI 事件解析器 (Gemini CLI Stream Parser)
 *
 * 把 `gemini -p ... --output-format stream-json` 逐行输出的 JSON 事件转换为统一的 CliEvent，供任务中心 Worker 使用：
 * - init → session；tool_use / tool_result → tool_start / tool_end；
 * - message（assistant，delta 片段）累积为文本，result 时把最后一次工具调用之后的文本作为总结；
 * - result 的 stats → stats；result.status 为 error、或 severity 为 error 的 error 事件 → error（warning 只是提示，忽略）。
 *
 * 回复是增量片段，解析器有状态：每次执行（每个容器日志流）新建一个实例。
 */
import type { CliEvent, CliRunStats } from './types.js';

/** Gemini CLI 内置工具 → 与 Claude Code 一致的展示名与中文标签，看板上各引擎的工具调用看起来一样 */
const TOOLS: Record<string, { toolName: string; label: string }> = {
  read_file: { toolName: 'Read', label: '读取文件' },
  read_many_files: { toolName: 'Read', label: '读取文件' },
  list_directory: { toolName: 'Glob', label: '查找文件' },
  glob: { toolName: 'Glob', label: '查找文件' },
  grep_search: { toolName: 'Grep', label: '搜索代码' },
  write_file: { toolName: 'Write', label: '写入文件' },
  replace: { toolName: 'Edit', label: '修改文件' },
  run_shell_command: { toolName: 'Bash', label: '运行命令' },
  web_fetch: { toolName: 'WebFetch', label: '读取网页' },
  google_web_search: { toolName: 'WebSearch', label: '搜索资料' },
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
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

/** 工具调用的一行说明：命令、文件路径或搜索内容 */
function toolDetail(parameters: unknown): string | undefined {
  if (!isRecord(parameters)) return undefined;
  for (const key of ['command', 'file_path', 'dir_path', 'path', 'pattern', 'query', 'prompt']) {
    const detail = shortText(parameters[key]);
    if (detail) return detail;
  }
  return undefined;
}

/**
 * result 事件的 stats：input_tokens 含缓存命中，input 是未命中缓存的部分，cached 是缓存命中。
 * 与其他引擎一致，inputTokens 只算未命中缓存的输入。
 */
function parseStats(stats: unknown): CliRunStats | undefined {
  if (!isRecord(stats)) return undefined;
  const cached = asNumber(stats.cached);
  const total = asNumber(stats.input_tokens);
  const result: CliRunStats = {
    durationMs: asNumber(stats.duration_ms),
    totalTokens: asNumber(stats.total_tokens),
    inputTokens: asNumber(stats.input) ?? (total !== undefined ? total - (cached ?? 0) : undefined),
    outputTokens: asNumber(stats.output_tokens),
    cacheReadTokens: cached,
  };
  return Object.values(result).some(value => value !== undefined) ? result : undefined;
}

function errorMessage(value: unknown, fallback: string): string {
  if (typeof value === 'string' && value.trim()) return value.trim();
  if (isRecord(value) && typeof value.message === 'string' && value.message.trim()) return value.message.trim();
  return fallback;
}

export class GeminiEventParser {
  /** 最后一次工具调用之后累积的助手文本 */
  private text = '';
  /** 最近一段非空的助手文本：最后一轮只调用了工具、没有文字时用它作为总结 */
  private lastText = '';
  private sessionId: string | undefined;

  parseEvents(line: string): CliEvent[] {
    let event: Record<string, unknown>;
    try {
      const parsed: unknown = JSON.parse(line);
      if (!isRecord(parsed)) return [];
      event = parsed;
    } catch {
      return [];
    }

    if (event.type === 'init' && typeof event.session_id === 'string') {
      this.sessionId = event.session_id;
      return [{ type: 'session', sessionId: event.session_id }];
    }
    if (event.type === 'message' && event.role === 'assistant' && typeof event.content === 'string') {
      // delta 为 true 是增量片段，否则是完整消息
      this.text = event.delta === true ? this.text + event.content : event.content;
      if (this.text.trim()) this.lastText = this.text;
      return [];
    }
    if (event.type === 'tool_use' && typeof event.tool_id === 'string' && typeof event.tool_name === 'string') {
      this.text = '';
      const tool = TOOLS[event.tool_name] ?? { toolName: event.tool_name, label: `调用 ${event.tool_name}` };
      const detail = toolDetail(event.parameters);
      return [{ type: 'tool_start', toolUseId: event.tool_id, ...tool, ...(detail ? { detail } : {}) }];
    }
    if (event.type === 'tool_result' && typeof event.tool_id === 'string') {
      return [{ type: 'tool_end', toolUseId: event.tool_id, failed: event.status !== 'success' }];
    }
    if (event.type === 'error') {
      // warning（如部分工具被拦截、限流后重试）不中止执行，只有 error 才算失败
      return event.severity === 'error' ? [{ type: 'error', message: errorMessage(event.message, 'Gemini CLI 执行失败') }] : [];
    }
    if (event.type === 'result') {
      const stats = parseStats(event.stats);
      const events: CliEvent[] = stats ? [{ type: 'stats', stats }] : [];
      if (event.status === 'success') {
        const answer = (this.text.trim() ? this.text : this.lastText).trim();
        events.push({ type: 'result', answer, ...(this.sessionId ? { sessionId: this.sessionId } : {}), ...(stats ? { stats } : {}) });
      } else {
        events.push({ type: 'error', message: errorMessage(event.error, 'Gemini CLI 执行失败'), ...(this.sessionId ? { sessionId: this.sessionId } : {}) });
      }
      return events;
    }
    return [];
  }
}
