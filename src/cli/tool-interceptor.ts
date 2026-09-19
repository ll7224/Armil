/**
 * CLI 工具调用生命周期拦截器规范与注册表 (Tool Lifecycle Interceptor)
 *
 * 遵循依赖倒置原则 (DIP)，允许上层业务模块注册特定工具的生命周期处理策略，
 * 彻底解除底层 runner.ts 对特定业务工具（如 request_approval）的硬编码依赖。
 */

export interface ToolInterceptor {
  /** 目标工具名称 */
  toolName: string;
  /** 是否需要等待 tool_end 发生后才触发 stopTool 行为（允许 MCP 验证失败时让模型重试） */
  deferUntilEnd?: boolean;
  /** 在 tool_end 成功时对 input 进行校验与规范化；若校验失败抛出异常，则记录错误并允许模型纠正 */
  validateInput?: (input: unknown) => unknown;
  /** 当 tool_end 标记为 failed 时的提示文案 */
  onToolEndFailedMessage?: string;
  /** 当进程正常退出但该工具仍处于 pending 状态未收到提交结果时的提示文案 */
  onMissingResultMessage?: string;
}

const interceptorRegistry = new Map<string, ToolInterceptor>();

/**
 * 注册工具拦截器策略
 */
export function registerToolInterceptor(interceptor: ToolInterceptor): void {
  interceptorRegistry.set(interceptor.toolName, interceptor);
}

/**
 * 获取已注册的工具拦截器
 */
export function getToolInterceptor(toolName: string): ToolInterceptor | undefined {
  return interceptorRegistry.get(toolName);
}
