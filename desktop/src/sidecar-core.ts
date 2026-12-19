/**
 * 桌面端内置托管核心桥接（CR-05 · Managed Sidecar Core）。
 *
 * - 仅在 Tauri 打包环境中可用；开发预览或浏览器调试模式自动返回 `{ available: false, running: false }`；
 * - 固定使用独立钥匙串槽 `sidecar:default`（由 Rust 唯一读写），绝不与外部核心 `admin:<url>` 冲突。
 */
import { invoke } from '@tauri-apps/api/core';
import { inTauri } from './credentials.js';

export const BUILTIN_SIDECAR_PROFILE_ID = 'builtin-sidecar';
export const SIDECAR_KEYCHAIN_ACCOUNT = 'sidecar:default';

export interface SidecarCoreStatus {
  available: boolean;
  running: boolean;
  baseUrl?: string;
  port?: number;
  pid?: number;
  coreVersion?: string;
  dataDir?: string;
  logPath?: string;
  lastError?: string;
}

export interface SidecarCoreReady {
  baseUrl: string;
  token: string;
  keychainAccount: string;
  hostId?: string;
  hostName?: string;
  port: number;
  pid: number;
  coreVersion?: string;
  dataDir: string;
  recoveredToken: boolean;
  keychainSaved: boolean;
}

export async function getSidecarCoreStatus(): Promise<SidecarCoreStatus> {
  if (!inTauri()) {
    return { available: false, running: false };
  }
  try {
    return await invoke<SidecarCoreStatus>('sidecar_core_status');
  } catch {
    return { available: false, running: false };
  }
}

export async function ensureSidecarCore(): Promise<SidecarCoreReady> {
  if (!inTauri()) {
    throw new Error('当前非桌面端环境，无法启动内置核心');
  }
  return invoke<SidecarCoreReady>('ensure_sidecar_core');
}

export async function stopSidecarCore(): Promise<void> {
  if (!inTauri()) return;
  try {
    await invoke<void>('stop_sidecar_core');
  } catch {
    // best-effort shutdown
  }
}

export async function retrySaveSidecarToken(): Promise<void> {
  if (!inTauri()) {
    throw new Error('当前非桌面端环境，无法保存内置核心凭据');
  }
  await invoke<void>('retry_save_sidecar_token');
}

export async function clearSidecarKeychainToken(): Promise<void> {
  if (!inTauri()) return;
  try {
    await invoke<void>('clear_sidecar_keychain_token');
  } catch {
    // best-effort cleanup
  }
}
