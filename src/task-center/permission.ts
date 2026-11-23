/** Claude Code 的本机会话权限模式。`default` 是协议值，UI 仍展示为普通审批模式。 */
export const CLAUDE_PERMISSION_MODES = ['auto', 'default', 'dontAsk'] as const;
export type ClaudePermissionMode = (typeof CLAUDE_PERMISSION_MODES)[number];

/** agy ACP 的会话模式；它们与 Claude 的权限模式不是同一套协议值。 */
export const AGY_PERMISSION_MODES = ['default', 'accept-edits', 'plan'] as const;
export type AgyPermissionMode = (typeof AGY_PERMISSION_MODES)[number];

/** Codex workspace-write 下的审批策略；变化从下一轮 turn/start 生效。 */
export const CODEX_PERMISSION_MODES = ['on-request', 'never'] as const;
export type CodexPermissionMode = (typeof CODEX_PERMISSION_MODES)[number];

/** 驾驶舱存储和 API 使用的引擎无关模式集合。具体引擎仍由适配器校验可用值。 */
export const COCKPIT_PERMISSION_MODES = ['auto', 'default', 'dontAsk', 'accept-edits', 'plan', 'on-request', 'never'] as const;
export type CockpitPermissionMode = (typeof COCKPIT_PERMISSION_MODES)[number];

export function permissionModesForEngine(engine: string): readonly CockpitPermissionMode[] {
  return engine === 'agy' ? AGY_PERMISSION_MODES : engine === 'codex' ? CODEX_PERMISSION_MODES : CLAUDE_PERMISSION_MODES;
}

export function defaultPermissionModeForEngine(engine: string): CockpitPermissionMode {
  return engine === 'agy' ? 'default' : engine === 'codex' ? 'on-request' : 'auto';
}

/** Older configs use `auto` as their default; ACP exposes its equivalent safe default as `default`. */
export function normalizePermissionMode(engine: string, mode: CockpitPermissionMode): CockpitPermissionMode {
  if (engine === 'agy' && mode === 'auto') return 'default';
  if (engine === 'codex' && mode === 'auto') return 'on-request';
  if (permissionModesForEngine(engine).includes(mode)) return mode;
  throw new Error(`权限模式 ${mode} 不适用于 ${engine} 引擎`);
}
