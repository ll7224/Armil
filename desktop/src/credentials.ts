/**
 * 连接信息保存 (Credentials)
 *
 * - 管理员令牌：只存 macOS 钥匙串（经 Tauri 命令调用 Rust 的 keyring），绝不写入 localStorage 或文件；
 * - 核心地址：不是机密，存 localStorage，下次打开自动填好；
 * - 明暗偏好与「上次在场」时刻：同样不是机密，也存 localStorage；通知去重键由 notifications.ts 单独保存；
 * - 其他非机密的界面偏好（最近用过的斜杠命令与模型等）经 loadPreference / savePreference 存取。
 * 浏览器存储只经本模块（与 notifications.ts）访问，便于核对令牌从不落到这里。
 * 在普通浏览器里调试时（没有 Tauri），令牌只留在内存，关掉页面即丢失。
 */
import { invoke } from '@tauri-apps/api/core';

const URL_KEY = 'agent-os.coreUrl';
const THEME_KEY = 'agent-os.theme';
const SEEN_KEY = 'agent-os.lastSeen';
/** 多主机注册表仅保存非机密主机元信息（hostId / baseUrl / alias / keychainAccount 引用），绝不保存令牌 */
const HOST_METADATA_KEYS = new Set(['agent-os.savedHosts.v1', 'agent-os.activeHostId.v1']);

export interface ScopedMetadataStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

/** 仅供 hosts.ts 读写白名单内的非机密主机清单键；禁止任意键落盘以保证令牌绝不进入浏览器存储 */
export function hostMetadataStorage(): ScopedMetadataStorage | null {
  try {
    if (typeof localStorage === 'undefined') return null;
    return {
      getItem: key => (HOST_METADATA_KEYS.has(key) ? localStorage.getItem(key) : null),
      setItem: (key, value) => { if (HOST_METADATA_KEYS.has(key)) localStorage.setItem(key, value); },
      removeItem: key => { if (HOST_METADATA_KEYS.has(key)) localStorage.removeItem(key); },
    };
  } catch {
    return null;
  }
}

/**
 * 非机密的界面偏好（最近用过的斜杠命令、最近用过的模型、驾驶舱里手动忽略的系统事件）：只能读写这些具名的键，调用方不能传任意键，
 * 令牌因此不可能经这里落进浏览器存储。键名沿用原来 slash.ts 与 ui/cockpit.ts 的，已有记录照常保留。
 */
const PREFERENCE_KEYS = {
  collaborationDefaults: 'yanshi.cockpit.collaborationDefaults.v3',
  recentSlash: 'yanshi.cockpit.recentSlash.v1',
  recentModels: 'yanshi.cockpit.recentModels.v1',
  dismissedSystemEvents: 'yanshi:dismissed-system-events',
  workspaceModes: 'yanshi.cockpit.workspaceModes.v1',
  newSessionProject: 'yanshi.cockpit.newSessionProject.v1',
  collapsedProjects: 'yanshi.cockpit.collapsedProjects.v1',
  cockpitNavWidthPx: 'yanshi.cockpit.navWidthPx.v1',
  cockpitNavCollapsed: 'yanshi.cockpit.navCollapsed.v1',
  workbenchWidthPct: 'yanshi.cockpit.workbenchWidthPct.v1',
  workbenchAutoSave: 'yanshi.cockpit.workbenchAutoSave.v1',
  workbenchTreeOpen: 'yanshi.cockpit.workbenchTreeOpen.v1',
  preview: 'yanshi.cockpit.preview.v1',
  preferredEditorApp: 'yanshi.cockpit.preferredEditorApp.v1',
  preferredTerminalApp: 'yanshi.cockpit.preferredTerminalApp.v1',
  preferredDirectoryApp: 'yanshi.cockpit.preferredDirectoryApp.v1',
} as const;
export type PreferenceName = keyof typeof PREFERENCE_KEYS;

/** 按主机分桶存储的业务状态（不同 Mac 的项目/会话上下文互不污染）；其余为跨机全局 UI 偏好 */
const HOST_SCOPED_PREFERENCES = new Set<PreferenceName>([
  'newSessionProject',
  'collapsedProjects',
  'workspaceModes',
  'preview',
  'dismissedSystemEvents',
]);

let activePreferenceHostScope: string | undefined;

/** 设置当前激活主机的偏好分桶命名空间（切机时由 main.ts 切换；undefined 表示默认主桶） */
export function setActiveHostPreferenceScope(hostScope: string | undefined): void {
  activePreferenceHostScope = hostScope?.trim() || undefined;
}

export function getActiveHostPreferenceScope(): string | undefined {
  return activePreferenceHostScope;
}

/**
 * 将按主机分桶的非机密偏好（折叠项目/新建默认项目/工作区模式/忽略系统事件）从旧作用域平滑迁移至新作用域
 *（例如 `legacy-primary` 首次经 `/auth/whoami` 取得真实 `hostId` 时，同时兜底搬迁旧无后缀键）。
 * 仅在目标键尚未存在时写入，绝不覆盖新桶已有配置。
 */
export function migrateHostPreferenceScope(fromScope: string, toScope: string): void {
  const from = fromScope.trim();
  const to = toScope.trim();
  if (!from || !to || from === to) return;
  try {
    if (typeof localStorage === 'undefined') return;
    for (const name of HOST_SCOPED_PREFERENCES) {
      const baseKey = PREFERENCE_KEYS[name];
      const destKey = `${baseKey}@${to}`;
      if (localStorage.getItem(destKey) !== null) continue;
      const fromVal = localStorage.getItem(`${baseKey}@${from}`)
        ?? (from === 'legacy-primary' ? localStorage.getItem(baseKey) : null);
      if (fromVal !== null) {
        localStorage.setItem(destKey, fromVal);
      }
    }
  } catch { /* best effort */ }
}

/** 读一项界面偏好（JSON）；没有、解析失败或浏览器存储不可用时返回 fallback */
export function loadPreference<T>(name: PreferenceName, fallback: T, hostScope?: string): T {
  try {
    if (typeof localStorage === 'undefined') return fallback;
    const baseKey = PREFERENCE_KEYS[name];
    const scope = hostScope ?? activePreferenceHostScope;
    if (scope && HOST_SCOPED_PREFERENCES.has(name)) {
      const scopedRaw = localStorage.getItem(`${baseKey}@${scope}`);
      if (scopedRaw !== null) return JSON.parse(scopedRaw) as T;
      // 首次从旧单机升级到多主机：仅 legacy-primary 主桶兼容回退旧无后缀键，新远端主机不串读旧本机数据
      if (scope !== 'legacy-primary') return fallback;
    }
    const raw = localStorage.getItem(baseKey);
    return raw ? JSON.parse(raw) as T : fallback;
  } catch { return fallback; }
}

/** 写一项界面偏好（JSON）；存储不可用或超出配额时放弃，只影响下次的便利 */
export function savePreference(name: PreferenceName, value: unknown, hostScope?: string): void {
  try {
    if (typeof localStorage === 'undefined') return;
    const baseKey = PREFERENCE_KEYS[name];
    const scope = hostScope ?? activePreferenceHostScope;
    const key = scope && HOST_SCOPED_PREFERENCES.has(name) ? `${baseKey}@${scope}` : baseKey;
    localStorage.setItem(key, JSON.stringify(value));
  } catch { /* ignore storage quota errors */ }
}

/** 是否运行在 Tauri 应用里 */
export function inTauri(): boolean {
  return typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;
}

/** 浏览器调试时的内存令牌 */
const memory = new Map<string, string>();

export function hasPersistedSavedHosts(): boolean {
  try {
    return localStorage.getItem('agent-os.savedHosts.v1') !== null;
  } catch {
    return false;
  }
}

export function hasPersistedCoreUrl(): boolean {
  try {
    const raw = localStorage.getItem(URL_KEY);
    return typeof raw === 'string' && raw.trim().length > 0;
  } catch {
    return false;
  }
}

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
