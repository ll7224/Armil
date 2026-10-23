/**
 * 连接信息保存 (Credentials)
 *
 * - 管理员令牌：只存 macOS 钥匙串（经 Tauri 命令调用 Rust 的 keyring），绝不写入 localStorage 或文件；
 * - 核心地址：不是机密，存 localStorage，下次打开自动填好。
 * 在普通浏览器里调试时（没有 Tauri），令牌只留在内存，关掉页面即丢失。
 */
import { invoke } from '@tauri-apps/api/core';

const URL_KEY = 'agent-os.coreUrl';

/** 是否运行在 Tauri 应用里 */
export function inTauri(): boolean {
  return typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;
}

/** 浏览器调试时的内存令牌 */
const memory = new Map<string, string>();

export function savedCoreUrl(): string {
  try {
    return localStorage.getItem(URL_KEY) ?? 'http://127.0.0.1:7420';
  } catch {
    return 'http://127.0.0.1:7420';
  }
}

export function rememberCoreUrl(url: string): void {
  try {
    localStorage.setItem(URL_KEY, url);
  } catch {
    // 无法使用 localStorage 时只是下次需要重新填写地址
  }
}

/** 钥匙串条目按核心地址区分，连不同的核心各存各的令牌 */
export async function saveToken(coreUrl: string, token: string): Promise<void> {
  if (inTauri()) await invoke('save_token', { account: coreUrl, token });
  else memory.set(coreUrl, token);
}

export async function loadToken(coreUrl: string): Promise<string | undefined> {
  if (inTauri()) return (await invoke<string | null>('load_token', { account: coreUrl })) ?? undefined;
  return memory.get(coreUrl);
}

export async function deleteToken(coreUrl: string): Promise<void> {
  if (inTauri()) await invoke('delete_token', { account: coreUrl });
  else memory.delete(coreUrl);
}
