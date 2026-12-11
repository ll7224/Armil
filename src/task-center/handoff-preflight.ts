/**
 * 异构跨 Agent 交接能力落差预检与安全降级决策（MA-03 / D5 & D6）。
 *
 * 基于来源与目标引擎的声明式 `EngineCapabilities` 自动比对，仅在存在真实能力落差时产出诚实提示，
 * 并决定 `inplace` 接力是否需要无缝降级为 16K 分层 `handoff-briefing`（保持单条时间线不断裂）。
 */
import { DEFAULT_AGENT_CATALOG, type AgentCatalog, type EngineCapabilities, type EngineId } from './engines/index.js';

export type HandoffMode = 'inplace' | 'fork';

export type HandoffDegradationCode =
  | 'native_resume_unavailable'
  | 'images_path_fallback'
  | 'goal_mode_not_continued'
  | 'safety_tier_snapshot_only';

export interface HandoffDegradationItem {
  code: HandoffDegradationCode;
  message: string;
}

export interface HandoffPreflightInput {
  sourceEngine: EngineId;
  targetEngine: EngineId;
  mode: HandoffMode;
  hasImages?: boolean;
  hasActiveGoal?: boolean;
  hasNativeTargetSession?: boolean;
  catalog?: AgentCatalog;
}

export interface HandoffPreflightResult {
  mode: HandoffMode;
  sourceEngine: EngineId;
  targetEngine: EngineId;
  targetCapabilities: EngineCapabilities;
  /** 目标在本次交接中是否可直接原生续接旧会话 */
  nativeResumeAvailable: boolean;
  /** 目标不支持原生续接时，自动降级为 16K 分层摘要原地开启新会话 */
  forceFreshBriefing: boolean;
  degradations: HandoffDegradationItem[];
  /** 面向 UI 单行展示的合并摘要（无落差时为 undefined，不占位） */
  noticeText?: string;
}

export function computeHandoffPreflight(input: HandoffPreflightInput): HandoffPreflightResult {
  const catalog = input.catalog ?? DEFAULT_AGENT_CATALOG;
  const targetCaps = catalog.capabilitiesFor(input.targetEngine);
  const targetSpec = catalog.get(input.targetEngine);
  const targetLabel = targetSpec?.meta.shortName ?? input.targetEngine;
  const degradations: HandoffDegradationItem[] = [];

  const supportsNativeResume = targetCaps.nativeResume === 'native';
  const nativeResumeAvailable = input.mode === 'inplace' && supportsNativeResume && Boolean(input.hasNativeTargetSession);
  const forceFreshBriefing = input.mode === 'inplace' && !supportsNativeResume;

  if (input.mode === 'inplace' && !supportsNativeResume) {
    degradations.push({
      code: 'native_resume_unavailable',
      message: `${targetLabel} 不支持原生会话续接，将自动带 16K 分层摘要原地接力`,
    });
  }

  if (input.hasImages && targetCaps.images === 'path-fallback') {
    degradations.push({
      code: 'images_path_fallback',
      message: `历史图片将转为本地路径引用交给 ${targetLabel}`,
    });
  }

  if (input.hasActiveGoal && (targetCaps.goalMode === 'none' || input.sourceEngine !== input.targetEngine)) {
    degradations.push({
      code: 'goal_mode_not_continued',
      message: `当前目标模式不会延续至 ${targetLabel}`,
    });
  }

  if (targetCaps.collaboration.safetyTier === 'L3-snapshot') {
    degradations.push({
      code: 'safety_tier_snapshot_only',
      message: `${targetLabel} 仅提供 L3 Git 快照审计（无宿主工具审批）`,
    });
  }

  const noticeText = degradations.length
    ? degradations.map(item => item.message).join('；')
    : undefined;

  return {
    mode: input.mode,
    sourceEngine: input.sourceEngine,
    targetEngine: input.targetEngine,
    targetCapabilities: targetCaps,
    nativeResumeAvailable,
    forceFreshBriefing,
    degradations,
    ...(noticeText ? { noticeText } : {}),
  };
}
