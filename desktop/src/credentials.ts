/**
 * 连接信息保存 (Credentials)
 *
 * - 管理员令牌：只存 macOS 钥匙串（经 Tauri 命令调用 Rust 的 keyring），绝不写入 localStorage 或文件；
 * - 核心地址：不是机密，存 localStorage，下次打开自动填好；
 * - 明暗偏好与「上次在场」时刻：同样不是机密，也存 localStorage；通知去重键由 notifications.ts 单独保存。
 * 在普通浏览器里调试时（没有 Tauri），令牌只留在内存，关掉页面即丢失。
 */
import { invoke } from '@tauri-apps/api/core';

const URL_KEY = 'agent-os.coreUrl';
const THEME_KEY = 'agent-os.theme';
const SEEN_KEY = 'agent-os.lastSeen';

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

/** 明暗偏好：跟随系统、白天或夜间；读不到时跟随系统 */
export function savedTheme(): 'system' | 'light' | 'dark' {
  try {
    const value = localStorage.getItem(THEME_KEY);
    return value === 'light' || value === 'dark' ? value : 'system';
  } catch {
    return 'system';
  }
}

export function rememberTheme(theme: 'system' | 'light' | 'dark'): void {
  try {
    if (theme === 'system') localStorage.removeItem(THEME_KEY);
    else localStorage.setItem(THEME_KEY, theme);
  } catch {
    // 存不下时只是下次打开回到跟随系统
  }
}

/** 上次在场（偃师在前台）的时刻，「你离开期间」从这里算起；按核心地址区分，读不到时为空 */
export function savedLastSeen(coreUrl: string): string | undefined {
  try {
    const value = localStorage.getItem(`${SEEN_KEY}:${coreUrl}`);
    return value && !Number.isNaN(Date.parse(value)) ? value : undefined;
  } catch {
    return undefined;
  }
}

export function rememberLastSeen(coreUrl: string, at: string): void {
  try {
    localStorage.setItem(`${SEEN_KEY}:${coreUrl}`, at);
  } catch {
    // 存不下时只是下次不显示「你离开期间」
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
