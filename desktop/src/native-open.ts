import { invoke } from '@tauri-apps/api/core';
import { inTauri } from './credentials.js';
import { isLoopbackCoreUrl } from './hosts.js';
import { classifyHref } from './links.js';

export { isLoopbackCoreUrl };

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
export type TerminalAppId = 'terminal' | 'ghostty' | 'iterm' | 'warp' | 'wezterm' | 'kitty' | 'alacritty';
export type ExternalAppId = ExternalFileApp | 'finder-reveal' | 'finder-open'
  | 'vscode-insiders' | 'zed' | 'windsurf' | 'antigravity' | 'xcode' | 'sublime'
  | 'webstorm' | 'intellij' | 'pycharm' | 'goland' | 'rustrover'
  | TerminalAppId | 'fork' | 'tower' | 'github-desktop' | 'sourcetree';

export interface ExternalAppDescriptor {
  id: ExternalAppId;
  label: string;
  category: 'filesystem' | 'editor' | 'terminal' | 'git';
  openFile: boolean;
  openDirectory: boolean;
  gotoLine: boolean;
  gotoColumn: boolean;
  nativeResume: boolean;
  copyOnly: boolean;
  gitRootOnly: boolean;
}

export type OpenResult = 'opened' | 'revealed';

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
  listExternalApps?(): Promise<ExternalAppDescriptor[]>;
  openWorktreeTarget?(worktree: string, path: string, app: ExternalAppId, line?: number, column?: number): Promise<OpenResult>;
  openProjectWithApp?(workspaceDir: string, app: ExternalAppId): Promise<OpenResult>;
  /** 仅在 Finder 中显示 Skill 根目录内的文件（始终 `-R`） */
  revealSkillPath?(root: string, path: string): Promise<'revealed'>;
  /** 打开系统原生文件夹选择器（支持多选；取消时返回空数组） */
  pickFolders?(options?: PickFoldersOptions): Promise<string[]>;
  /** 在 Finder 中打开本地项目目录 */
  openProjectInFinder?(workspaceDir: string): Promise<void>;
  /** 在系统终端中打开并切换到本地项目目录 */
  openProjectInTerminal?(workspaceDir: string, terminalApp?: TerminalAppId): Promise<void>;
  /** 只打开目录；会话交出后的续接由 SessionTerminal 独立处理。 */
  openWorktreeInTerminal?(worktree: string, relativePath?: string, terminalApp?: TerminalAppId): Promise<void>;
}

/**
 * 按当前连接是否为本机同机核心动态收口本地文件系统与外部应用能力：
 * 远端 Mac、非默认回环端口隧道（未确认）或浏览器模式下，绝不调用 Finder / Terminal / IDE / 文件夹选择器，
 * 但保留 `url()` 用于在本机默认浏览器打开网页链接。
 */
export function scopedOpener(base: NativeOpener, isLocal: () => boolean): NativeOpener {
  const remoteErr = (action: string) => new Error(`远端主机不支持${action}`);
  return {
    get canOpenPaths(): boolean {
      return Boolean(base.canOpenPaths && isLocal());
    },
    url: url => base.url(url),
    async path(worktree, path, reveal) {
      if (!isLocal()) throw remoteErr('打开本机文件');
      return base.path(worktree, path, reveal);
    },
    async openWithApp(worktree, path, app) {
      if (!isLocal()) throw remoteErr('用外部应用打开本机文件');
      if (!base.openWithApp) throw new Error('当前环境不支持用外部应用打开本机文件');
      return base.openWithApp(worktree, path, app);
    },
    availableApps: base.availableApps && (async () => {
      if (!isLocal()) return [];
      const apps = await base.availableApps!();
      return isLocal() ? apps : [];
    }),
    // 保留旧桥的能力形状，让调用方能区分「没有新命令」与「探测失败」。
    listExternalApps: base.listExternalApps && (async () => {
      if (!isLocal() || !base.canOpenPaths) return [];
      const apps = await base.listExternalApps!();
      return isLocal() ? apps : [];
    }),
    openWorktreeTarget: base.openWorktreeTarget && (async (worktree, path, app, line, column) => {
      if (!isLocal()) throw remoteErr('用外部应用打开本机文件');
      return base.openWorktreeTarget!(worktree, path, app, line, column);
    }),
    openProjectWithApp: base.openProjectWithApp && (async (workspaceDir, app) => {
      if (!isLocal()) throw remoteErr('用外部应用打开项目');
      return base.openProjectWithApp!(workspaceDir, app);
    }),
    async revealSkillPath(root, path) {
      if (!isLocal()) throw remoteErr('在 Finder 中显示技能路径');
      if (!base.revealSkillPath) throw new Error('当前环境不支持在 Finder 中显示');
      return base.revealSkillPath(root, path);
    },
    async pickFolders(options) {
      if (!isLocal()) throw remoteErr('调用系统文件夹选择器');
      if (!base.pickFolders) throw new Error('当前环境不支持调用系统文件夹选择器');
      return base.pickFolders(options);
    },
    async openProjectInFinder(workspaceDir) {
      if (!isLocal()) throw remoteErr('在 Finder 中打开项目');
      if (!base.openProjectInFinder) throw new Error('当前环境不支持在 Finder 中打开项目');
      return base.openProjectInFinder(workspaceDir);
    },
    async openProjectInTerminal(workspaceDir, terminalApp) {
      if (!isLocal()) throw remoteErr('在终端中打开项目');
      if (!base.openProjectInTerminal) throw new Error('当前环境不支持在终端中打开项目');
      return terminalApp === undefined
        ? base.openProjectInTerminal(workspaceDir)
        : base.openProjectInTerminal(workspaceDir, terminalApp);
    },
    openWorktreeInTerminal: base.openWorktreeInTerminal && (async (worktree, relativePath, terminalApp) => {
      if (!isLocal()) throw remoteErr('在终端中打开会话目录');
      return base.openWorktreeInTerminal!(worktree, relativePath, terminalApp);
    }),
  };
}

export function desktopOpener(): NativeOpener {
  if (inTauri()) {
    return {
      canOpenPaths: true,
      url: url => invoke<void>('open_external_url', { url }),
      path: (worktree, path, reveal) => invoke<'opened' | 'revealed'>('open_worktree_path', { worktree, path, reveal }),
      openWithApp: (worktree, path, app) => invoke<'opened' | 'revealed'>('open_worktree_path_with_app', { worktree, path, app }),
      availableApps: () => invoke<ExternalFileApp[]>('available_external_apps'),
      listExternalApps: () => invoke<ExternalAppDescriptor[]>('list_external_apps'),
      openWorktreeTarget: (worktree, path, app, line, column) =>
        invoke<OpenResult>('open_worktree_target', { worktree, path, app, line, column }),
      openProjectWithApp: (workspaceDir, app) => invoke<OpenResult>('open_project_with_app', { workspaceDir, app }),
      revealSkillPath: (root, path) => invoke<'revealed'>('reveal_skill_path', { root, path }),
      pickFolders: (options = {}) => invoke<string[]>('pick_local_folders', {
        defaultPath: options.defaultPath ?? null,
        multiple: options.multiple ?? true,
      }),
      openProjectInFinder: workspaceDir => invoke<void>('open_project_in_finder', { workspaceDir }),
      openProjectInTerminal: (workspaceDir, terminalApp) =>
        invoke<void>('open_project_in_terminal', terminalApp === undefined ? { workspaceDir } : { workspaceDir, terminalApp }),
      openWorktreeInTerminal: (worktree, relativePath, terminalApp) =>
        invoke<void>('open_worktree_in_terminal', { worktree, relativePath, terminalApp }),
    };
  }
  return {
    canOpenPaths: false,
    url: async url => { window.open(url, '_blank', 'noopener,noreferrer'); },
    path: async () => { throw new Error('只有 Armil App 里才能打开本机文件'); },
    openWithApp: async () => { throw new Error('只有 Armil App 里才能用外部应用打开本机文件'); },
    availableApps: async () => [],
    listExternalApps: async () => [],
    openWorktreeTarget: async () => { throw new Error('只有 Armil App 里才能用外部应用打开本机文件'); },
    openProjectWithApp: async () => { throw new Error('只有 Armil App 里才能用外部应用打开项目'); },
    revealSkillPath: async () => { throw new Error('只有 Armil App 里才能在 Finder 中显示'); },
    pickFolders: async () => { throw new Error('只有 Armil App 里才能调用系统文件夹选择器'); },
    openProjectInFinder: async () => { throw new Error('只有 Armil App 里才能在 Finder 中打开项目'); },
    openProjectInTerminal: async () => { throw new Error('只有 Armil App 里才能在终端中打开项目'); },
    openWorktreeInTerminal: async () => { throw new Error('只有 Armil App 里才能在终端中打开会话目录'); },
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
