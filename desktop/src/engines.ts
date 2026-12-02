/** 执行引擎与模型厂商的对应关系（纯数据），与核心 config.ts 的 NATIVE_ENGINE_PROVIDER / DIRECT_PROVIDERS 保持一致。 */
import type { ModelProvider, SetupAgent } from './types.js';

/** 在 Worker 中运行的 CLI 引擎 */
export type CliEngine = Exclude<SetupAgent['engine'], 'direct'>;

/** CLI 引擎只能搭配自己厂商的原生模型 */
export const ENGINE_PROVIDER: Record<CliEngine, ModelProvider> = { 'claude-code': 'anthropic', codex: 'openai', 'gemini-cli': 'google', agy: 'google' };

/** 选定厂商后默认的 CLI 引擎 */
export const PROVIDER_ENGINE: Record<ModelProvider, CliEngine> = { anthropic: 'claude-code', openai: 'codex', google: 'gemini-cli' };

export const ENGINE_NAMES: Record<CliEngine, string> = { 'claude-code': 'Claude Code', codex: 'Codex', 'gemini-cli': 'Gemini CLI', agy: 'Antigravity (ACP)' };

export const PROVIDER_NAMES: Record<ModelProvider, string> = { anthropic: 'Anthropic', openai: 'OpenAI', google: 'Gemini' };

/** 核心直连（分类、评分、讨论）目前只集成了 Anthropic 与 OpenAI */
export const DIRECT_PROVIDERS: ReadonlySet<ModelProvider> = new Set(['anthropic', 'openai']);

/** 支持固定小模型的引擎 */
export const SMALL_MODEL_ENGINES: ReadonlySet<SetupAgent['engine']> = new Set(['claude-code', 'gemini-cli']);

/** 引擎能否使用该厂商的模型 */
export function engineAccepts(engine: SetupAgent['engine'], provider: ModelProvider): boolean {
  return engine === 'direct' ? DIRECT_PROVIDERS.has(provider) : ENGINE_PROVIDER[engine] === provider;
}
