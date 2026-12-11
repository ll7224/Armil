/**
 * Antigravity (agy) 专属扩展插件入口（MA-01）。
 *
 * 复用通用 ACP 协议底座，将 agy 专属的独立 HOME 凭据隔离、Magpie 包装识别与 Goal 标记能力
 * 收敛到单一扩展模块，避免污染通用 ACP 驱动。
 */
export {
  activeAgyProbeHomeNames,
  AGY_ISOLATED_HOME_OWNER_FILE,
  agyOAuthTokenPath,
  cleanupAgyIsolatedHome,
  cleanupOrphanAgyProbeHomes,
  createDefaultAgyAuthAdapter,
  detectAgyUsesApiKey,
  prepareAgyIsolatedHome,
  withAgyIsolatedEnv,
  type AgyAccountChangeEvent,
  type AgyAuthAdapter,
  type AgyAuthSnapshot,
  type AgyAuthSource,
} from '../../agy-auth.js';

export {
  AGY_GOAL_CANCEL_PROMPT,
  AGY_GOAL_CANCELLED_MARKER,
  AGY_GOAL_COMPLETE_MARKER,
  detectAgyGoalMarker,
  parseAgyGoalPrompt,
  stripAgyGoalMarkers,
} from '../../agy-live.js';

export function isMagpieWrappedAgyPath(binaryPath: string): boolean {
  return /magpie/i.test(binaryPath);
}
