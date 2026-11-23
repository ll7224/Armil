/**
 * 本机驾驶舱三档统一权限模型：只对外暴露「逐项询问 / 自动判断 / 全量放开」。
 * - default：逐项询问
 * - auto：自动判断（默认）
 * - bypassPermissions：全量放开（仅用于 executor: local 的本机可信仓库）
 */
export const COCKPIT_SELECTABLE_PERMISSION_MODES = ['default', 'auto', 'bypassPermissions'] as const;
export type UnifiedCockpitPermissionMode = (typeof COCKPIT_SELECTABLE_PERMISSION_MODES)[number];

export const CLAUDE_PERMISSION_MODES = COCKPIT_SELECTABLE_PERMISSION_MODES;
export type ClaudePermissionMode = UnifiedCockpitPermissionMode;

export const AGY_PERMISSION_MODES = COCKPIT_SELECTABLE_PERMISSION_MODES;
export type AgyPermissionMode = UnifiedCockpitPermissionMode;

export const CODEX_PERMISSION_MODES = COCKPIT_SELECTABLE_PERMISSION_MODES;
export type CodexPermissionMode = UnifiedCockpitPermissionMode;

/** 存储与 API 历史兼容保留的完整枚举（含旧版各引擎私有名称）。 */
export const COCKPIT_PERMISSION_MODES = [
  'default', 'auto', 'bypassPermissions',
  'dontAsk', 'accept-edits', 'plan', 'on-request', 'never', 'untrusted',
] as const;
export type CockpitPermissionMode = (typeof COCKPIT_PERMISSION_MODES)[number];

export function permissionModesForEngine(_engine: string): readonly UnifiedCockpitPermissionMode[] {
  return COCKPIT_SELECTABLE_PERMISSION_MODES;
}

export function defaultPermissionModeForEngine(_engine: string): UnifiedCockpitPermissionMode {
  return 'auto';
}

/** 校验配置 / 新建 / 模式切换输入，并将旧版 on-request / untrusted 温和升级到三档。 */
export function normalizePermissionMode(engine: string, mode: CockpitPermissionMode): UnifiedCockpitPermissionMode {
  if (mode === 'default' || mode === 'untrusted') return 'default';
  if (mode === 'auto' || mode === 'on-request') return 'auto';
  if (mode === 'bypassPermissions') return 'bypassPermissions';
  throw new Error(`权限模式 ${mode} 不适用于 ${engine} 引擎（驾驶舱只支持 default / auto / bypassPermissions）`);
}

/** 从历史数据库或旧控制记录读取时兜底归并到三档，不因旧字段失败。 */
export function coerceStoredPermissionMode(mode?: CockpitPermissionMode): UnifiedCockpitPermissionMode {
  if (mode === 'default' || mode === 'untrusted') return 'default';
  if (mode === 'bypassPermissions' || mode === 'never') return 'bypassPermissions';
  return 'auto';
}
