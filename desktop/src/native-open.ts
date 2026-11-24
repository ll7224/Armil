import { invoke } from '@tauri-apps/api/core';
import { inTauri } from './credentials.js';
import { classifyHref } from './links.js';

/**
 * 把链接与文件交给系统：网页用默认浏览器打开，worktree 里的文件在 Finder 中显示或用默认应用打开。
 * WKWebView 不处理 `target="_blank"`，普通链接又会把整个偃师导航走，所以链接一律经这里打开。
 * 网址与路径都由 Rust 再校验一次（`open_external.rs`），WebView 不能借此执行任意程序。
 */
export interface NativeOpener {
  /** 能否打开本机文件（只有偃师 App 里可以；浏览器调试时只能看预览） */
  canOpenPaths: boolean;
  url(url: string): Promise<void>;
  /** `revealed` 表示改成了在 Finder 中显示（可能会被执行的文件不直接打开） */
  path(worktree: string, path: string, reveal: boolean): Promise<'opened' | 'revealed'>;
  /** 仅在 Finder 中显示 Skill 根目录内的文件（始终 `-R`） */
  revealSkillPath?(root: string, path: string): Promise<'revealed'>;
}

export function desktopOpener(): NativeOpener {
  if (inTauri()) {
    return {
      canOpenPaths: true,
      url: url => invoke<void>('open_external_url', { url }),
      path: (worktree, path, reveal) => invoke<'opened' | 'revealed'>('open_worktree_path', { worktree, path, reveal }),
      revealSkillPath: (root, path) => invoke<'revealed'>('reveal_skill_path', { root, path }),
    };
  }
  return {
    canOpenPaths: false,
    url: async url => { window.open(url, '_blank', 'noopener,noreferrer'); },
    path: async () => { throw new Error('只有偃师 App 里才能打开本机文件'); },
    revealSkillPath: async () => { throw new Error('只有偃师 App 里才能在 Finder 中显示'); },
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
