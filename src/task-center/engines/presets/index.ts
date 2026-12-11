/**
 * 内置 33 个国内外主流 Coding Agent 声明档案汇总。
 * 后续新增主流 Agent 只需在对应分类文件追加一份声明对象即可零核心代码接入。
 */
import type { AgentLaunchSpec, EngineId } from '../types.js';
import { NATIVE_AGENT_SPECS } from './native.js';
import { CN_AGENT_SPECS } from './cn.js';
import { GLOBAL_AGENT_SPECS } from './global.js';
import { OSS_AGENT_SPECS } from './oss.js';

export { NATIVE_AGENT_SPECS, CN_AGENT_SPECS, GLOBAL_AGENT_SPECS, OSS_AGENT_SPECS };

/** 老三家深度原生/默认预置引擎 ID（冷启动默认入库，保持存量 100% 兼容） */
export const NATIVE_COCKPIT_ENGINE_IDS: readonly EngineId[] = ['claude-code', 'codex', 'agy'] as const;

export const ALL_BUILTIN_AGENT_SPECS: readonly AgentLaunchSpec[] = [
  ...NATIVE_AGENT_SPECS,
  ...CN_AGENT_SPECS,
  ...GLOBAL_AGENT_SPECS,
  ...OSS_AGENT_SPECS,
];

export const BUILTIN_AGENT_SPEC_MAP: ReadonlyMap<EngineId, AgentLaunchSpec> = new Map(
  ALL_BUILTIN_AGENT_SPECS.map(spec => [spec.id, spec]),
);

export function getBuiltinAgentSpec(engine: string): AgentLaunchSpec | undefined {
  return BUILTIN_AGENT_SPEC_MAP.get(engine);
}

export function isNativeCockpitEngine(engine: string): engine is 'claude-code' | 'codex' | 'agy' {
  return engine === 'claude-code' || engine === 'codex' || engine === 'agy';
}
