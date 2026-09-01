/**
 * CLI 适配器注册表与工厂模块 (CLI Registry)
 *
 * 功能定位：
 * 1. 集中管理和注册所有支持的 AI CLI 适配器实例（单例模式）；
 * 2. 提供根据引擎 ID 获取适配器对象的统一查询方法；
 * 3. 校验并解析环境变量中的默认执行引擎设置。
 */

import { ClaudeAdapter } from './claude-adapter.js';
import { CodexAdapter } from './codex-adapter.js';
import type { CliAdapter, CliId } from './types.js';

/**
 * 适配器实例全局单例表
 */
const adapters: Record<CliId, CliAdapter> = {
  claude: new ClaudeAdapter(),
  codex: new CodexAdapter(),
};

/**
 * 根据引擎 ID 获取对应的适配器实例
 *
 * @param id CLI 引擎标识 ('claude' | 'codex')
 * @returns 对应的 CliAdapter 实例
 */
export function getCliAdapter(id: CliId): CliAdapter {
  return adapters[id];
}

/**
 * 获取系统中已注册的所有适配器列表
 *
 * @returns CliAdapter 实例数组
 */
export function listCliAdapters(): CliAdapter[] {
  return Object.values(adapters);
}

/**
 * 解析并校验 DEFAULT_CLI 环境变量值
 *
 * @param value 环境变量中的 CLI 标识字符串
 * @returns 合法的 CliId（默认为 'claude'）
 * @throws 当提供了不支持的 CLI 标识时抛出异常
 */
export function parseCliId(value: string | undefined): CliId {
  if (!value) return 'claude';
  if (value === 'claude' || value === 'codex') return value;
  throw new Error(`不支持的 DEFAULT_CLI: ${value}，请填写 claude 或 codex`);
}
