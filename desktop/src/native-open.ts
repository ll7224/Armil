import { invoke } from '@tauri-apps/api/core';
import { inTauri } from './credentials.js';
import { classifyHref } from './links.js';

/**
 * 把链接与文件交给系统：网页用默认浏览器打开，worktree 里的文件在 Finder 中显示或用默认应用打开，
 * 本地项目支持调用系统原生文件夹选择器以及在 Finder / 终端中打开。
 * WKWebView 不处理 `target="_blank"`，普通链接又会把整个偃师导航走，所以链接一律经这里打开。
 * 网址与路径都由 Rust 再校验一次（`open_external.rs` / `session_terminal.rs`），WebView 不能借此执行任意程序。
 */
export interface PickFoldersOptions {
  defaultPath?: string;
  multiple?: boolean;
}

export type ExternalFileApp = 'finder' | 'default' | 'vscode' | 'cursor';

export interface NativeOpener {
  /** 能否打开本机文件（只有偃师 App 里可以；浏览器调试时只能看预览） */
  canOpenPaths: boolean;
  url(url: string): Promise<void>;
  /** `revealed` 表示改成了在 Finder 中显示（可能会被执行的文件不直接打开） */
  path(worktree: string, path: string, reveal: boolean): Promise<'opened' | 'revealed'>;
  /** 按白名单外部应用（finder / default / vscode / cursor）打开 worktree 中的文件或目录 */
  openWithApp?(worktree: string, path: string, app: ExternalFileApp): Promise<'opened' | 'revealed'>;
  /** 探测本机可用的外部应用白名单列表 */
  availableApps?(): Promise<ExternalFileApp[]>;
  /** 仅在 Finder 中显示 Skill 根目录内的文件（始终 `-R`） */
  revealSkillPath?(root: string, path: string): Promise<'revealed'>;
  /** 打开系统原生文件夹选择器（支持多选；取消时返回空数组） */
  pickFolders?(options?: PickFoldersOptions): Promise<string[]>;
  /** 在 Finder 中打开本地项目目录 */
  openProjectInFinder?(workspaceDir: string): Promise<void>;
  /** 在系统终端中打开并切换到本地项目目录 */
  openProjectInTerminal?(workspaceDir: string): Promise<void>;
}

/**
 * 判断核心地址是否指向本机回环地址（`127.0.0.0/8`、`localhost`、`::1`）。
 * 桌面端用它区分「同机 Tauri 核心」与「远端核心 / 浏览器模式」，决定是否调用原生目录选择、Finder 与终端。
 */
export function isLoopbackCoreUrl(baseUrl: string): boolean {
  const trimmed = baseUrl.trim();
  if (!trimmed) return false;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
  const host = parsed.hostname.toLowerCase();
  if (host === 'localhost' || host === '::1' || host === '[::1]') return true;
  if (/^127\.(?:\d{1,3}\.){2}\d{1,3}$/.test(host)) {
    return host.split('.').every(part => {
      const value = Number(part);
      return Number.isInteger(value) && value >= 0 && value <= 255;
    });
  }
  return false;
}

export function desktopOpener(): NativeOpener {
  if (inTauri()) {
    return {
      canOpenPaths: true,
      url: url => invoke<void>('open_external_url', { url }),
      path: (worktree, path, reveal) => invoke<'opened' | 'revealed'>('open_worktree_path', { worktree, path, reveal }),
      openWithApp: (worktree, path, app) => invoke<'opened' | 'revealed'>('open_worktree_path_with_app', { worktree, path, app }),
      availableApps: () => invoke<ExternalFileApp[]>('available_external_apps'),
      revealSkillPath: (root, path) => invoke<'revealed'>('reveal_skill_path', { root, path }),
      pickFolders: (options = {}) => invoke<string[]>('pick_local_folders', {
        defaultPath: options.defaultPath ?? null,
        multiple: options.multiple ?? true,
      }),
      openProjectInFinder: workspaceDir => invoke<void>('open_project_in_finder', { workspaceDir }),
      openProjectInTerminal: workspaceDir => invoke<void>('open_project_in_terminal', { workspaceDir }),
    };
  }
  return {
    canOpenPaths: false,
    url: async url => { window.open(url, '_blank', 'noopener,noreferrer'); },
    path: async () => { throw new Error('只有 Armil App 里才能打开本机文件'); },
    openWithApp: async () => { throw new Error('只有 Armil App 里才能用外部应用打开本机文件'); },
    availableApps: async () => [],
    revealSkillPath: async () => { throw new Error('只有 Armil App 里才能在 Finder 中显示'); },
    pickFolders: async () => { throw new Error('只有 Armil App 里才能调用系统文件夹选择器'); },
    openProjectInFinder: async () => { throw new Error('只有 Armil App 里才能在 Finder 中打开项目'); },
    openProjectInTerminal: async () => { throw new Error('只有 Armil App 里才能在终端中打开项目'); },
  };
}

/**
 * 整个偃师的兜底：工厂页、设置页等处的 http(s) 链接点了交给系统浏览器，不在 WebView 里导航。
 * 驾驶舱会自己处理链接并 preventDefault，这里看到已处理的就跳过。
 */
export function installExternalLinks(doc: Document, opener: NativeOpener = desktopOpener()): () => void {
  const onClick = (event: MouseEvent) => {
    if (event.defaultPrevented || event.button !== 0) return;
    const link = (event.target as Element | null)?.closest?.<HTMLAnchorElement>('a[href]');
    if (!link || link.hasAttribute('download')) return;
    const target = classifyHref(link.getAttribute('href') ?? '');
    if (target.kind !== 'web') return;
    event.preventDefault();
    void opener.url(target.url).catch(() => undefined);
  };
  doc.addEventListener('click', onClick);
  return () => doc.removeEventListener('click', onClick);
}
