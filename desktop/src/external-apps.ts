import { isWorktreeUnloaded, type CockpitItem, type CockpitSnapshot, type LocalDiffFile } from './cockpit.js';
import { loadPreference, savePreference } from './credentials.js';
import { filePosition, type FileRef } from './links.js';
import type { ExternalAppDescriptor, ExternalAppId, NativeOpener, OpenResult, TerminalAppId } from './native-open.js';
import type { TerminalSession } from './session-terminal.js';
import type { WorkbenchFileTab } from './workbench.js';

type Category = ExternalAppDescriptor['category'];
export const APP_GROUPS = {
  filesystem: '访达与路径', editor: '编辑器', terminal: '终端', git: 'Git',
} as const;

// 这张表只给旧桥补齐显示信息，不替代原生安装/Bundle 校验和实际能力。
const APP_NAMES = {
  filesystem: { finder: '在访达中显示', 'finder-reveal': '在访达中显示', 'finder-open': '在访达中打开', default: '默认应用' },
  editor: {
    vscode: 'VS Code', cursor: 'Cursor', 'vscode-insiders': 'VS Code Insiders', zed: 'Zed', windsurf: 'Windsurf',
    antigravity: 'Antigravity', xcode: 'Xcode', sublime: 'Sublime Text', webstorm: 'WebStorm', intellij: 'IntelliJ IDEA',
    pycharm: 'PyCharm', goland: 'GoLand', rustrover: 'RustRover',
  },
  terminal: { terminal: '终端', ghostty: 'Ghostty', iterm: 'iTerm2', warp: 'Warp', wezterm: 'WezTerm', kitty: 'kitty', alacritty: 'Alacritty' },
  git: { fork: 'Fork', tower: 'Tower', 'github-desktop': 'GitHub Desktop', sourcetree: 'Sourcetree' },
} as const;

const catalog = new Map<ExternalAppId, ExternalAppDescriptor>();
for (const category of Object.keys(APP_NAMES) as Category[]) {
  for (const [id, label] of Object.entries(APP_NAMES[category]) as [ExternalAppId, string][]) {
    catalog.set(id, {
      id, label, category, openDirectory: true,
      openFile: category === 'editor' || (category === 'filesystem' && id !== 'finder-open'),
      gotoLine: false, gotoColumn: false, nativeResume: false, copyOnly: false, gitRootOnly: category === 'git',
    });
  }
}

const PREFERENCES = {
  editor: 'preferredEditorApp', terminal: 'preferredTerminalApp', directory: 'preferredDirectoryApp',
} as const;
type Preference = keyof typeof PREFERENCES;
function matchesPreference(kind: Preference, app: ExternalAppDescriptor): boolean {
  if (kind === 'directory') return app.openDirectory && (app.id === 'finder-open' || app.category === 'editor' || app.category === 'terminal');
  return app.category === kind;
}

export function preferredApp(kind: Preference): ExternalAppId | undefined {
  const id = loadPreference<ExternalAppId | undefined>(PREFERENCES[kind], undefined);
  const app = id && catalog.get(id);
  return app && matchesPreference(kind, app) ? app.id : undefined;
}

export function rememberApp(kind: Preference, id: ExternalAppId): void {
  const app = catalog.get(id);
  if (app && matchesPreference(kind, app)) savePreference(PREFERENCES[kind], id);
}

export type OpenTarget = Readonly<FileRef & {
  source: 'root' | 'tree' | 'diff' | 'tab' | 'link';
  worktree?: string;
  directory: boolean;
  gitRoot: boolean;
  copyOnly: boolean;
}>;

/** 路径来自结构化字段，保留首尾空格与冒号。只从会话取根，绝不猜项目目录。 */
export function openTarget(item: CockpitItem, source: OpenTarget['source'], ref: FileRef = { path: '.' },
  options: { directory?: boolean; copyOnly?: boolean; binary?: boolean } = {}): OpenTarget {
  const { worktree, workspace } = item.session;
  const directory = source === 'root' || options.directory === true;
  const copyOnly = !worktree || !ref.path || isWorktreeUnloaded(item) || Boolean(options.copyOnly);
  const gitRoot = !copyOnly && directory && ref.path === '.' && workspace?.isGitRepo === true;
  return Object.freeze({
    source, worktree, path: ref.path, directory, copyOnly, gitRoot,
    ...(!directory && !options.binary ? filePosition(ref.line, ref.column, ref.endLine) : {}),
  });
}

export function tabTarget(item: CockpitItem, tab: WorkbenchFileTab, caret?: { line: number; column?: number } | null): OpenTarget {
  const { result, ref } = tab;
  return openTarget(item, 'tab', { path: result?.path ?? ref.path, ...(caret ?? filePosition(ref.line, ref.column)) }, {
    directory: result?.kind === 'directory',
    binary: result?.kind === 'image' || result?.kind === 'binary',
    copyOnly: !result || tab.workItemId !== item.workItem.id || tab.stageId !== item.stage.id || tab.attempt !== item.stage.attempts
      || (result.kind === 'text' && result.readOnlyReason === 'unloaded'),
  });
}

export function diffTarget(item: CockpitItem, file: Pick<LocalDiffFile, 'path' | 'status' | 'binary'>,
  newLine?: number, fromArchive = false): OpenTarget {
  const copyOnly = fromArchive || isWorktreeUnloaded(item) || /^(D|deleted)$/i.test(file.status);
  return openTarget(item, 'diff', { path: file.path, line: copyOnly || file.binary ? undefined : newLine }, { copyOnly });
}

export function copyAbsolutePath({ worktree, path }: Pick<OpenTarget, 'path' | 'worktree'>): string | undefined {
  if (path.startsWith('/')) return path;
  if (!worktree?.startsWith('/')) return undefined;
  if (path === '.') return worktree;
  return worktree.replace(/\/+$/, '') + '/' + path.replace(/^\.\//, '');
}

export function copyRelativePath({ worktree, path }: Pick<OpenTarget, 'path' | 'worktree'>): string | undefined {
  if (!path.startsWith('/')) return path;
  if (!worktree) return undefined;
  const root = worktree.replace(/\/+$/, '');
  if (path === root || path === root + '/') return '.';
  return path.startsWith(root + '/') ? path.slice(root.length + 1) : undefined;
}

export function copyPathWithLine(target: Pick<OpenTarget, 'worktree' | 'path' | 'line'>): string | undefined {
  const line = filePosition(target.line).line;
  return line ? (copyRelativePath(target) ?? target.path) + ':' + line : undefined;
}

export async function writeClipboardText(text: string): Promise<void> {
  const clipboard = globalThis.navigator?.clipboard ?? globalThis.window?.navigator.clipboard;
  if (!clipboard?.writeText) throw new Error('剪贴板不可用');
  await clipboard.writeText(text);
}

function terminalDirectory(target: OpenTarget): string | undefined {
  const relative = copyRelativePath(target);
  if (!relative || relative.split('/').includes('..')) return undefined;
  if (target.directory) return relative;
  const slash = relative.lastIndexOf('/');
  return slash < 0 ? '.' : relative.slice(0, slash) || '.';
}

function supportsTarget(app: ExternalAppDescriptor, target: OpenTarget): boolean {
  if (target.copyOnly) return false;
  if ((app.gitRootOnly || app.category === 'git') && !target.gitRoot) return false;
  if (app.category === 'terminal') return app.openDirectory && !!terminalDirectory(target);
  return target.directory ? app.openDirectory : app.openFile;
}

/** 旧核心没有 capabilities；只保留三种原生续接协议，open-cwd 绝不能当作交出。 */
export function terminalEngine(data: CockpitSnapshot | undefined, item: CockpitItem): TerminalSession['engine'] | undefined {
  const agent = data?.agents.find(a => a.id === (item.stage.agentId ?? item.workItem.requestedAgents?.develop));
  const engine = agent?.engine;
  if (engine !== 'claude-code' && engine !== 'codex' && engine !== 'agy') return undefined;
  const capability = agent?.capabilities?.terminalHandoff ?? data?.engines?.find(e => e.engine === engine)?.capabilities?.terminalHandoff;
  return capability === undefined || capability === 'native-resume' ? engine : undefined;
}

/** 每条连接独立、单飞的安装目录。失败不提交缓存；切机后迟到的成功也不能提交。 */
export class ExternalApps {
  private loaded?: ExternalAppDescriptor[];
  private pending?: Promise<void>;
  private generation = 0;
  constructor(private readonly opener: NativeOpener) {}

  get apps(): readonly ExternalAppDescriptor[] {
    if (!this.opener.canOpenPaths) return [];
    return this.loaded ?? (this.opener.listExternalApps ? [] : [catalog.get('finder')!, catalog.get('default')!]);
  }

  get ready(): boolean { return !!this.loaded; }

  clear(): void {
    this.generation++;
    this.loaded = undefined;
    this.pending = undefined;
  }

  load(): Promise<void> {
    if (!this.opener.canOpenPaths || this.loaded) return Promise.resolve();
    if (this.pending) return this.pending;
    const generation = this.generation;
    this.pending = this.discover().then(apps => {
      if (generation !== this.generation || !this.opener.canOpenPaths) return;
      if (!apps.length) throw new Error('未能读取本机应用，请重新打开菜单');
      this.loaded = apps;
    }).finally(() => { if (generation === this.generation) this.pending = undefined; });
    return this.pending;
  }

  private async discover(): Promise<ExternalAppDescriptor[]> {
    if (!this.opener.listExternalApps) {
      const ids = await this.opener.availableApps?.() ?? ['finder', 'default'];
      return ids.flatMap(id => catalog.get(id) ?? []);
    }
    const installed = new Map<ExternalAppId, ExternalAppDescriptor>();
    for (const app of await this.opener.listExternalApps()) {
      const spec = catalog.get(app.id);
      if (!spec || spec.category !== app.category) continue;
      installed.set(app.id, { ...spec, ...app, label: app.category === 'filesystem' ? spec.label : app.label || spec.label });
    }
    if (installed.has('finder-reveal')) installed.delete('finder');
    return [...installed.values()];
  }

  forTarget(target: OpenTarget): ExternalAppDescriptor[] {
    return this.apps.filter(app => supportsTarget(app, target));
  }

  preferred(kind: Preference, target?: OpenTarget): ExternalAppDescriptor | undefined {
    const apps = (target ? this.forTarget(target) : this.apps).filter(app => matchesPreference(kind, app));
    const find = (id?: ExternalAppId) => apps.find(app => app.id === id);
    const chosen = find(preferredApp(kind));
    if (chosen) return chosen;
    if (kind === 'directory') return find(preferredApp('editor')) ?? find(preferredApp('terminal')) ?? find('finder-open') ?? apps[0];
    return find(kind === 'editor' ? 'vscode' : 'terminal') ?? apps[0];
  }

  async resumeApp(requested?: TerminalAppId): Promise<TerminalAppId> {
    await this.load();
    const id = requested ?? preferredApp('terminal') ?? this.preferred('terminal')?.id;
    const app = this.apps.find(candidate => candidate.category === 'terminal' && candidate.id === id);
    if (!app?.openDirectory || (!app.nativeResume && !app.copyOnly)) {
      throw new Error('所选终端不支持续接，请在「打开方式」中选择可用的终端。');
    }
    return app.id as TerminalAppId;
  }

  projectChoices() {
    const { opener } = this;
    const legacy = !opener.listExternalApps;
    const editor = opener.openProjectWithApp && this.preferred('editor');
    const terminal = opener.openProjectInTerminal && this.preferred('terminal');
    return {
      reveal: this.apps.some(app => app.id === 'finder-reveal' || app.id === 'finder') && !!(opener.openProjectWithApp || opener.openProjectInFinder),
      editor: editor?.openDirectory ? editor : undefined,
      terminal: terminal?.openDirectory ? terminal : undefined,
      legacyTerminal: legacy && !!opener.openProjectInTerminal,
    };
  }

  async openProject(dir: string, action: 'terminal' | 'editor' | 'reveal'): Promise<void> {
    const { opener } = this;
    if (!opener.canOpenPaths) throw new Error('远端主机只能复制项目路径');
    const { editor, terminal, legacyTerminal } = this.projectChoices();
    if (action === 'editor' && editor && opener.openProjectWithApp) {
      await opener.openProjectWithApp(dir, editor.id);
    } else if (action === 'terminal' && terminal && opener.openProjectInTerminal) {
      await opener.openProjectInTerminal(dir, terminal.id as TerminalAppId);
    } else if (action === 'terminal' && legacyTerminal) {
      await opener.openProjectInTerminal!(dir);
    } else if (action === 'reveal' && opener.openProjectWithApp) {
      await opener.openProjectWithApp(dir, 'finder-reveal');
    } else if (action === 'reveal' && opener.openProjectInFinder) {
      await opener.openProjectInFinder(dir);
    } else throw new Error('当前环境不支持此打开方式');
  }

  async open(target: OpenTarget, id: ExternalAppId): Promise<OpenResult> {
    const { worktree, path } = target;
    const app = this.forTarget(target).find(a => a.id === id);
    if (!app || !worktree) throw new Error('当前目标不支持此打开方式');
    const opener = this.opener;
    if (app.category === 'terminal' && opener.openWorktreeInTerminal) {
      await opener.openWorktreeInTerminal(worktree, terminalDirectory(target), id as TerminalAppId);
      return 'opened';
    }
    if (opener.openWorktreeTarget) {
      const line = app.gotoLine ? target.line : undefined;
      return opener.openWorktreeTarget(worktree, app.category === 'terminal' ? terminalDirectory(target)! : path,
        id, line, line && app.gotoColumn ? target.column : undefined);
    }
    if (id === 'finder' || id === 'finder-reveal' || id === 'default') return opener.path(worktree, path, id !== 'default');
    if ((id === 'vscode' || id === 'cursor') && opener.openWithApp) return opener.openWithApp(worktree, path, id);
    throw new Error('当前版本不支持用此应用打开');
  }
}
