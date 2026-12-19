/**
 * 桌面端核心版本自动感知、一键平滑重启状态机与旧核心兼容降级助手（CR-02 / CR-03）。
 *
 * 保持纯函数与可注入依赖，同时供驾驶舱（CockpitApp）与工厂大厅设置页（App）复用。
 */
import { invoke } from '@tauri-apps/api/core';
import type { HealthCapabilitiesResponse } from './api.js';
import type { StageCollaborationPatch } from './cockpit.js';
import { isLoopbackCoreUrl } from './hosts.js';
import type {
  CoreManagedBy,
  CoreRestartResponse,
  CoreRestartRunningSession,
} from './types.js';

export { isLoopbackCoreUrl };

export interface ExpectedCoreVersion {
  desktopVersion: string;
  schemaVersion: number;
  buildCommit: string;
}

export const FALLBACK_EXPECTED_SCHEMA_VERSION = 65;

export function readExpectedCoreVersion(): ExpectedCoreVersion {
  const desktopVersion = typeof __ARMIL_DESKTOP_VERSION__ === 'string' && __ARMIL_DESKTOP_VERSION__
    ? __ARMIL_DESKTOP_VERSION__
    : '1.0.0';
  const schemaVersion = typeof __ARMIL_EXPECTED_SCHEMA_VERSION__ === 'number' && Number.isFinite(__ARMIL_EXPECTED_SCHEMA_VERSION__)
    ? __ARMIL_EXPECTED_SCHEMA_VERSION__
    : FALLBACK_EXPECTED_SCHEMA_VERSION;
  const buildCommit = typeof __ARMIL_BUILD_COMMIT__ === 'string' ? __ARMIL_BUILD_COMMIT__ : '';
  return { desktopVersion, schemaVersion, buildCommit };
}

export const DESKTOP_EXPECTED_CORE: ExpectedCoreVersion = readExpectedCoreVersion();

export type CoreSyncReason = 'ok' | 'core_outdated' | 'code_updated' | 'config_changed' | 'desktop_outdated';

export interface CoreSyncState {
  reason: CoreSyncReason;
  message: string;
  showBanner: boolean;
  showRestartAction: boolean;
  dismissKey: string;
  metaLabel: string;
}

const MANAGED_BY_LABEL: Record<CoreManagedBy, string> = {
  launchd: 'launchd 托管',
  systemd: 'systemd 托管',
  sidecar: '内置托管',
  docker: 'Docker 托管',
  manual: '终端手动运行',
};

export function formatManagedBy(managedBy?: CoreManagedBy): string {
  return managedBy ? MANAGED_BY_LABEL[managedBy] : '未知托管方式';
}

export function evaluateCoreSyncState(
  health: HealthCapabilitiesResponse | null | undefined,
  expected: ExpectedCoreVersion = DESKTOP_EXPECTED_CORE,
  opts: { setupRestartRequired?: boolean; legacyCollabFallbackHit?: boolean } = {},
): CoreSyncState {
  const rt = health?.runtime;
  const metaLabel = rt
    ? `v${rt.coreVersion} · schema ${rt.schemaVersion}${rt.buildCommit ? ` · ${rt.buildCommit}` : ''} · ${formatManagedBy(rt.managedBy)}`
    : health
      ? '旧版核心（缺少自省元信息）'
      : '';

  if (!health && !opts.legacyCollabFallbackHit && !opts.setupRestartRequired) {
    return {
      reason: 'ok',
      message: '',
      showBanner: false,
      showRestartAction: false,
      dismissKey: '',
      metaLabel,
    };
  }

  const isLegacyMissingRuntime = Boolean(health && !rt);
  const isSchemaBehind = Boolean(rt && rt.schemaVersion < expected.schemaVersion);
  const isCapabilityBehind = Boolean(
    health && (health.capabilities?.collaborationV2 === false || health.capabilities?.coreRestart === false),
  );
  if (opts.legacyCollabFallbackHit || isLegacyMissingRuntime || isSchemaBehind || isCapabilityBehind) {
    return {
      reason: 'core_outdated',
      message: '桌面端已更新，当前核心仍在运行旧版本，部分新功能需重启核心生效',
      showBanner: true,
      showRestartAction: true,
      dismissKey: `core_outdated:${rt?.pid ?? 'legacy'}:${rt?.schemaVersion ?? 0}`,
      metaLabel,
    };
  }

  if (rt?.codeUpdatePending) {
    const commitRange = rt.buildCommit && rt.diskCommit ? `（${rt.buildCommit} → ${rt.diskCommit}）` : '';
    return {
      reason: 'code_updated',
      message: `检测到核心代码已更新${commitRange}，重启核心即可生效`,
      showBanner: true,
      showRestartAction: true,
      dismissKey: `code_updated:${rt.pid}:${rt.diskCommit ?? 'pending'}`,
      metaLabel,
    };
  }

  if (rt?.configRestartRequired || opts.setupRestartRequired) {
    return {
      reason: 'config_changed',
      message: '核心接入配置已变更，重启核心后生效',
      showBanner: true,
      showRestartAction: true,
      dismissKey: `config_changed:${rt?.pid ?? 'setup'}`,
      metaLabel,
    };
  }

  if (rt && rt.schemaVersion > expected.schemaVersion) {
    return {
      reason: 'desktop_outdated',
      message: '核心版本较新，建议更新桌面端',
      showBanner: false,
      showRestartAction: false,
      dismissKey: '',
      metaLabel,
    };
  }

  return {
    reason: 'ok',
    message: '',
    showBanner: false,
    showRestartAction: false,
    dismissKey: '',
    metaLabel,
  };
}

export function isLegacyCollabPatchError(
  error: unknown,
  patch: { strategyScope?: unknown; returnAfterTurn?: unknown } | undefined,
): boolean {
  if (!patch || (patch.strategyScope === undefined && patch.returnAfterTurn === undefined)) return false;
  if (!error || typeof error !== 'object') return false;
  const status = (error as { status?: unknown }).status;
  if (status !== 400) return false;
  const message = error instanceof Error ? error.message : String((error as { message?: unknown }).message ?? '');
  return /unrecognized key|strategyScope|returnAfterTurn|未知字段|参数无效/i.test(message);
}

export function stripLegacyCollabV2Fields<T extends { strategyScope?: unknown; returnAfterTurn?: unknown }>(patch: T): Omit<T, 'strategyScope' | 'returnAfterTurn'> {
  const { strategyScope: _dropScope, returnAfterTurn: _dropReturn, ...legacyPatch } = patch;
  return legacyPatch;
}

export function hasCoreProcessChanged(
  previous: { pid?: number; startedAt?: string } | undefined,
  next: HealthCapabilitiesResponse | null | undefined,
): boolean {
  if (!next?.ok) return false;
  const nextRt = next.runtime;
  if (!previous?.pid && !previous?.startedAt) {
    // 升级自无 runtime 的旧核心：一旦新核心返回 runtime.pid，说明已切换到新版核心
    return Boolean(nextRt?.pid);
  }
  if (!nextRt) return false;
  if (previous.pid !== undefined && nextRt.pid !== previous.pid) return true;
  if (previous.startedAt && nextRt.startedAt !== previous.startedAt) return true;
  return false;
}

export function isTauriRuntime(): boolean {
  return typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;
}

export async function defaultInvokeLaunchdCoreRestart(): Promise<string> {
  return invoke<string>('restart_local_launchd_core');
}

export interface CoreRestartClientLike {
  readonly baseUrl: string;
  healthInfo(): Promise<HealthCapabilitiesResponse | null>;
  restartCore(input?: { force?: boolean; reason?: string }): Promise<CoreRestartResponse>;
}

export type CoreRestartOutcome =
  | { outcome: 'restarted'; health: HealthCapabilitiesResponse; usedLaunchdFallback: boolean }
  | { outcome: 'rebound'; baseUrl: string }
  | { outcome: 'active_sessions'; runningSessions: CoreRestartRunningSession[]; message: string }
  | { outcome: 'manual_managed'; message: string; command: string }
  | { outcome: 'remote_legacy'; message: string }
  | { outcome: 'timeout'; message: string }
  | { outcome: 'aborted' }
  | { outcome: 'error'; message: string };

export interface RestartAndWaitOptions {
  client: CoreRestartClientLike;
  force?: boolean;
  reason?: string;
  previousHealth?: HealthCapabilitiesResponse | null;
  signal?: AbortSignal;
  pollIntervalMs?: number;
  timeoutMs?: number;
  now?: () => number;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  /** 覆盖 Tauri 探测，方便单测 */
  isTauri?: () => boolean;
  /** 是否确认为本机同机核心（默认仅当 isLoopbackCoreUrl 为真；端口转发或显式远端应传 false） */
  isLocalCore?: () => boolean;
  /** CR-03 macOS launchd 窄兜底命令（仅同机回环 404 时触发） */
  invokeLaunchdFallback?: () => Promise<string>;
  /** 托管 Sidecar 重启轮询：须先经可信 Rust Supervisor 核验新实例归属与端口，不单独信任公开 /health（P0-01/P0-02） */
  verifySidecarOwner?: () => Promise<{ running: boolean; baseUrl?: string; pid?: number } | null>;
  onPhase?: (phase: 'requesting' | 'fallback_launchd' | 'polling', meta?: { previousPid?: number }) => void;
}

function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise(resolve => {
    if (signal?.aborted) { resolve(); return; }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export async function restartAndWaitForCore(options: RestartAndWaitOptions): Promise<CoreRestartOutcome> {
  const {
    client,
    force = false,
    reason = 'DESKTOP_USER_RESTART',
    previousHealth,
    signal,
    pollIntervalMs = 500,
    timeoutMs = 25_000,
    now = Date.now,
    sleep = defaultSleep,
    isTauri = isTauriRuntime,
    isLocalCore,
    invokeLaunchdFallback = defaultInvokeLaunchdCoreRestart,
    verifySidecarOwner,
    onPhase,
  } = options;

  let prevMeta: { pid?: number; startedAt?: string } = {
    pid: previousHealth?.runtime?.pid,
    startedAt: previousHealth?.runtime?.startedAt,
  };
  let usedLaunchdFallback = false;

  onPhase?.('requesting');
  try {
    const res = await client.restartCore({ force, reason });
    prevMeta = {
      pid: res.previousPid ?? prevMeta.pid,
      startedAt: res.previousStartedAt ?? prevMeta.startedAt,
    };
  } catch (error) {
    if (signal?.aborted) return { outcome: 'aborted' };
    const err = error as Error & {
      status?: number;
      code?: string;
      runningSessions?: CoreRestartRunningSession[];
      managedBy?: CoreManagedBy;
    };
    if (err.status === 409 && err.code === 'ACTIVE_SESSIONS_RUNNING') {
      return {
        outcome: 'active_sessions',
        runningSessions: Array.isArray(err.runningSessions) ? err.runningSessions : [],
        message: err.message || '当前有会话正在执行中，确认要立即重启核心吗？',
      };
    }
    if (err.status === 409 && err.code === 'CORE_MANUAL_MANAGED') {
      return {
        outcome: 'manual_managed',
        message: err.message || '当前核心由终端手动启动，无法自动拉起，请在原终端重新运行启动命令。',
        command: 'pnpm start:center',
      };
    }
    if (err.status === 404) {
      // 托管 Sidecar 绝不误触发外部 LaunchAgent（launchctl kickstart）兜底重启
      if (verifySidecarOwner) {
        return {
          outcome: 'error',
          message: '内置核心当前不支持该重启接口，请重新启动 Armil 应用或通过主机菜单重新启用内置核心。',
        };
      }
      const localCore = isLocalCore ? isLocalCore() : isLoopbackCoreUrl(client.baseUrl);
      if (localCore && isTauri()) {
        onPhase?.('fallback_launchd');
        try {
          await invokeLaunchdFallback();
          usedLaunchdFallback = true;
        } catch (fallbackErr) {
          const msg = fallbackErr instanceof Error ? fallbackErr.message : String(fallbackErr);
          if (/LAUNCHD_PLIST_NOT_FOUND|UNSUPPORTED_PLATFORM/i.test(msg)) {
            return {
              outcome: 'manual_managed',
              message: '未检测到本机 LaunchAgent（local.agent-os.core），请在启动核心的终端手动重启服务。',
              command: 'pnpm start:center',
            };
          }
          return { outcome: 'error', message: `触发本机核心重启失败：${msg}` };
        }
      } else {
        return {
          outcome: 'remote_legacy',
          message: localCore
            ? '当前核心版本较旧尚未提供重启接口，请在桌面端 App 中操作或在终端执行 launchctl kickstart -k gui/$(id -u)/local.agent-os.core'
            : '远端核心版本较旧，尚未支持接口重启，请先在远端主机重启核心服务并更新至最新版。',
        };
      }
    } else {
      return { outcome: 'error', message: err.message || '重启核心请求失败' };
    }
  }

  if (signal?.aborted) return { outcome: 'aborted' };
  onPhase?.('polling', { previousPid: prevMeta.pid });

  const startedWaitAt = now();
  let sawDisconnect = false;
  await sleep(Math.min(pollIntervalMs, 250), signal);

  while (!signal?.aborted) {
    if (verifySidecarOwner) {
      const st = await verifySidecarOwner().catch(() => null);
      if (signal?.aborted) return { outcome: 'aborted' };
      if (!st?.running || !st.pid) {
        sawDisconnect = true;
      } else if (prevMeta.pid === undefined || st.pid !== prevMeta.pid) {
        if (st.baseUrl && st.baseUrl !== client.baseUrl) {
          return { outcome: 'rebound', baseUrl: st.baseUrl };
        }
        const next = await client.healthInfo();
        if (signal?.aborted) return { outcome: 'aborted' };
        if (next?.ok && next.runtime?.pid === st.pid) {
          return { outcome: 'restarted', health: next, usedLaunchdFallback };
        }
      }
    } else {
      const next = await client.healthInfo();
      if (signal?.aborted) return { outcome: 'aborted' };
      if (!next || !next.ok) {
        sawDisconnect = true;
      } else if (hasCoreProcessChanged(prevMeta, next) || (!prevMeta.pid && !prevMeta.startedAt && sawDisconnect)) {
        return { outcome: 'restarted', health: next, usedLaunchdFallback };
      }
    }
    if (now() - startedWaitAt >= timeoutMs) {
      return {
        outcome: 'timeout',
        message: '等待核心重启超时（25 秒），请点击重试或检查核心服务状态。',
      };
    }
    await sleep(pollIntervalMs, signal);
  }
  return { outcome: 'aborted' };
}
