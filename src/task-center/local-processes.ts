/**
 * 本机驾驶舱 CLI 进程生命周期治理策略（三引擎统一：Codex / Claude Code / agy）。
 *
 * - 全局默认：空闲 30 分钟自动优雅休眠、最多保留 3 个空闲热进程（LRU 淘汰）、Codex 升级后自动回收旧版常驻进程；
 * - 运行时策略覆写原子持久化在 `<dataDir>/cockpit-process-prefs.json`（0600），桌面端修改即时生效、无需重启核心；
 * - 策略只作用于可安全休眠的空闲会话（运行中、待审批、待送达输入、存在未结束后台命令的会话严格豁免）。
 */
import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export const PROCESS_PREFS_FILENAME = 'cockpit-process-prefs.json';

/** 默认空闲自动休眠时长（30 分钟）；0 表示关闭空闲定时休眠 */
export const DEFAULT_PROCESS_IDLE_TIMEOUT_MS = 30 * 60_000;
/** 默认全局空闲热进程保留上限（三引擎合并计数）；0 表示不限 */
export const DEFAULT_MAX_IDLE_HOT_PROCESSES = 3;
/** 默认启用 Codex 二进制版本升级后自动回收旧版常驻 app-server 进程 */
export const DEFAULT_AUTO_RETIRE_OUTDATED_CODEX = true;
/** 目标模式长时运行软提醒阈值（分钟，仅对 Claude / agy 等无原生预算上限的引擎温和提醒一次，不强制中止）；0 表示关闭 */
export const DEFAULT_GOAL_LONG_RUN_REMIND_MINUTES = 60;
/** 协作子任务长时运行软提醒阈值（分钟，只发温和提醒不硬杀）；0 表示关闭 */
export const DEFAULT_DELEGATION_LONG_RUN_REMIND_MINUTES = 30;

export const MAX_PROCESS_IDLE_TIMEOUT_MS = 86_400_000;
export const MAX_IDLE_HOT_PROCESSES_LIMIT = 50;
export const MAX_GOAL_LONG_RUN_REMIND_MINUTES = 1440;

export interface ProcessPolicySettings {
  idleTimeoutMs: number;
  maxIdleHotProcesses: number;
  autoRetireOutdatedCodex: boolean;
  goalLongRunRemindMinutes: number;
  delegationLongRunRemindMinutes?: number;
}

export interface ProcessPrefsOverride {
  idleTimeoutMs?: number;
  maxIdleHotProcesses?: number;
  autoRetireOutdatedCodex?: boolean;
  goalLongRunRemindMinutes?: number;
  delegationLongRunRemindMinutes?: number;
  updatedAt?: string;
}

export function processPrefsPath(dataDir: string): string {
  return join(dataDir, PROCESS_PREFS_FILENAME);
}

/** 读取数据目录下的运行时进程策略覆写；文件不存在时返回 undefined，格式无效时抛出 */
export function readProcessPrefs(dataDir: string): ProcessPrefsOverride | undefined {
  let raw: string;
  try {
    raw = readFileSync(processPrefsPath(dataDir), 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error(`进程策略覆写文件格式无效：${PROCESS_PREFS_FILENAME}`);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`进程策略覆写文件格式无效：${PROCESS_PREFS_FILENAME}`);
  }
  const obj = parsed as Record<string, unknown>;
  const result: ProcessPrefsOverride = {};
  if (obj.idleTimeoutMs !== undefined) {
    if (
      typeof obj.idleTimeoutMs !== 'number'
      || !Number.isInteger(obj.idleTimeoutMs)
      || obj.idleTimeoutMs < 0
      || obj.idleTimeoutMs > MAX_PROCESS_IDLE_TIMEOUT_MS
    ) {
      throw new Error(`processPrefs.idleTimeoutMs 须为 0-${MAX_PROCESS_IDLE_TIMEOUT_MS} 的整数`);
    }
    result.idleTimeoutMs = obj.idleTimeoutMs;
  }
  if (obj.maxIdleHotProcesses !== undefined) {
    if (
      typeof obj.maxIdleHotProcesses !== 'number'
      || !Number.isInteger(obj.maxIdleHotProcesses)
      || obj.maxIdleHotProcesses < 0
      || obj.maxIdleHotProcesses > MAX_IDLE_HOT_PROCESSES_LIMIT
    ) {
      throw new Error(`processPrefs.maxIdleHotProcesses 须为 0-${MAX_IDLE_HOT_PROCESSES_LIMIT} 的整数`);
    }
    result.maxIdleHotProcesses = obj.maxIdleHotProcesses;
  }
  if (obj.autoRetireOutdatedCodex !== undefined) {
    if (typeof obj.autoRetireOutdatedCodex !== 'boolean') {
      throw new Error('processPrefs.autoRetireOutdatedCodex 须为布尔值');
    }
    result.autoRetireOutdatedCodex = obj.autoRetireOutdatedCodex;
  }
  if (obj.goalLongRunRemindMinutes !== undefined) {
    if (
      typeof obj.goalLongRunRemindMinutes !== 'number'
      || !Number.isInteger(obj.goalLongRunRemindMinutes)
      || obj.goalLongRunRemindMinutes < 0
      || obj.goalLongRunRemindMinutes > MAX_GOAL_LONG_RUN_REMIND_MINUTES
    ) {
      throw new Error(`processPrefs.goalLongRunRemindMinutes 须为 0-${MAX_GOAL_LONG_RUN_REMIND_MINUTES} 的整数`);
    }
    result.goalLongRunRemindMinutes = obj.goalLongRunRemindMinutes;
  }
  if (obj.delegationLongRunRemindMinutes !== undefined) {
    if (
      typeof obj.delegationLongRunRemindMinutes !== 'number'
      || !Number.isInteger(obj.delegationLongRunRemindMinutes)
      || obj.delegationLongRunRemindMinutes < 0
      || obj.delegationLongRunRemindMinutes > MAX_GOAL_LONG_RUN_REMIND_MINUTES
    ) {
      throw new Error(`processPrefs.delegationLongRunRemindMinutes 须为 0-${MAX_GOAL_LONG_RUN_REMIND_MINUTES} 的整数`);
    }
    result.delegationLongRunRemindMinutes = obj.delegationLongRunRemindMinutes;
  }
  if (typeof obj.updatedAt === 'string') result.updatedAt = obj.updatedAt;
  return result;
}

/** 解析当前生效的全局进程治理策略（运行时覆写优先于配置文件默认值） */
export function resolveProcessSettings(
  dataDir: string,
  defaults?: Partial<ProcessPolicySettings>,
): ProcessPolicySettings {
  const baseIdle = defaults?.idleTimeoutMs ?? DEFAULT_PROCESS_IDLE_TIMEOUT_MS;
  const baseMaxHot = defaults?.maxIdleHotProcesses ?? DEFAULT_MAX_IDLE_HOT_PROCESSES;
  const baseRetireCodex = defaults?.autoRetireOutdatedCodex ?? DEFAULT_AUTO_RETIRE_OUTDATED_CODEX;
  const baseGoalRemind = defaults?.goalLongRunRemindMinutes ?? DEFAULT_GOAL_LONG_RUN_REMIND_MINUTES;
  const baseDelegationRemind = defaults?.delegationLongRunRemindMinutes ?? DEFAULT_DELEGATION_LONG_RUN_REMIND_MINUTES;
  let override: ProcessPrefsOverride | undefined;
  try {
    override = readProcessPrefs(dataDir);
  } catch {
    override = undefined;
  }
  return {
    idleTimeoutMs: override?.idleTimeoutMs ?? baseIdle,
    maxIdleHotProcesses: override?.maxIdleHotProcesses ?? baseMaxHot,
    autoRetireOutdatedCodex: override?.autoRetireOutdatedCodex ?? baseRetireCodex,
    goalLongRunRemindMinutes: override?.goalLongRunRemindMinutes ?? baseGoalRemind,
    delegationLongRunRemindMinutes: override?.delegationLongRunRemindMinutes ?? baseDelegationRemind,
  };
}

/** 原子写入全局进程治理策略覆写（权限 0600），返回合并后的当前生效策略 */
export function writeProcessPrefs(
  dataDir: string,
  patch: Partial<ProcessPolicySettings>,
  defaults?: Partial<ProcessPolicySettings>,
): ProcessPolicySettings {
  if (
    patch.idleTimeoutMs !== undefined
    && (!Number.isInteger(patch.idleTimeoutMs) || patch.idleTimeoutMs < 0 || patch.idleTimeoutMs > MAX_PROCESS_IDLE_TIMEOUT_MS)
  ) {
    throw new Error(`idleTimeoutMs 须为 0-${MAX_PROCESS_IDLE_TIMEOUT_MS} 的整数`);
  }
  if (
    patch.maxIdleHotProcesses !== undefined
    && (!Number.isInteger(patch.maxIdleHotProcesses) || patch.maxIdleHotProcesses < 0 || patch.maxIdleHotProcesses > MAX_IDLE_HOT_PROCESSES_LIMIT)
  ) {
    throw new Error(`maxIdleHotProcesses 须为 0-${MAX_IDLE_HOT_PROCESSES_LIMIT} 的整数`);
  }
  if (patch.autoRetireOutdatedCodex !== undefined && typeof patch.autoRetireOutdatedCodex !== 'boolean') {
    throw new Error('autoRetireOutdatedCodex 须为布尔值');
  }
  if (
    patch.goalLongRunRemindMinutes !== undefined
    && (!Number.isInteger(patch.goalLongRunRemindMinutes) || patch.goalLongRunRemindMinutes < 0 || patch.goalLongRunRemindMinutes > MAX_GOAL_LONG_RUN_REMIND_MINUTES)
  ) {
    throw new Error(`goalLongRunRemindMinutes 须为 0-${MAX_GOAL_LONG_RUN_REMIND_MINUTES} 的整数`);
  }
  if (
    patch.delegationLongRunRemindMinutes !== undefined
    && (!Number.isInteger(patch.delegationLongRunRemindMinutes) || patch.delegationLongRunRemindMinutes < 0 || patch.delegationLongRunRemindMinutes > MAX_GOAL_LONG_RUN_REMIND_MINUTES)
  ) {
    throw new Error(`delegationLongRunRemindMinutes 须为 0-${MAX_GOAL_LONG_RUN_REMIND_MINUTES} 的整数`);
  }
  const current = resolveProcessSettings(dataDir, defaults);
  const next: ProcessPolicySettings = {
    idleTimeoutMs: patch.idleTimeoutMs ?? current.idleTimeoutMs,
    maxIdleHotProcesses: patch.maxIdleHotProcesses ?? current.maxIdleHotProcesses,
    autoRetireOutdatedCodex: patch.autoRetireOutdatedCodex ?? current.autoRetireOutdatedCodex,
    goalLongRunRemindMinutes: patch.goalLongRunRemindMinutes ?? current.goalLongRunRemindMinutes,
    delegationLongRunRemindMinutes: patch.delegationLongRunRemindMinutes ?? current.delegationLongRunRemindMinutes ?? DEFAULT_DELEGATION_LONG_RUN_REMIND_MINUTES,
  };
  const payload: ProcessPrefsOverride = {
    idleTimeoutMs: next.idleTimeoutMs,
    maxIdleHotProcesses: next.maxIdleHotProcesses,
    autoRetireOutdatedCodex: next.autoRetireOutdatedCodex,
    goalLongRunRemindMinutes: next.goalLongRunRemindMinutes,
    delegationLongRunRemindMinutes: next.delegationLongRunRemindMinutes,
    updatedAt: new Date().toISOString(),
  };
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const target = processPrefsPath(dataDir);
  const tmp = `${target}.${randomUUID()}.tmp`;
  try {
    writeFileSync(tmp, `${JSON.stringify(payload, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
    renameSync(tmp, target);
  } catch (error) {
    try { unlinkSync(tmp); } catch { /* ignore */ }
    throw error;
  }
  return next;
}
