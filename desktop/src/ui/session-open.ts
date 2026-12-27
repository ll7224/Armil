import type { ComposerAttachments } from '../attachments.js';
import { isWorktreeUnloaded, type CockpitItem, type LocalDiffFile, type LocalRoundDiff } from '../cockpit.js';
import {
  APP_GROUPS, ExternalApps, copyAbsolutePath, copyPathWithLine, copyRelativePath, diffTarget,
  openTarget, preferredApp, rememberApp, tabTarget, writeClipboardText, type OpenTarget,
} from '../external-apps.js';
import { fileLinkRef, filePosition, type FileRef } from '../links.js';
import type { ExternalAppDescriptor, ExternalAppId, NativeOpener } from '../native-open.js';
import { PreviewBridge } from '../preview-bridge.js';
import {
  PreviewPorts, mergePreviewPorts, previewExcludedPorts, previewScopeKey, scopedPreview,
  type LocalPort, type PreviewGroups, type PreviewPort, type PreviewScope, type PreviewService,
} from '../preview-ports.js';
import type { WorkbenchFileTab } from '../workbench.js';
import { isImeKeyEvent } from './composer-editor.js';
import { ContextMenu, menuIcon, menuItemsHtml, type MenuItem } from './context-menu.js';
import { esc } from './dom.js';
import { PreviewHost } from './preview-host.js';

interface SessionOpenDeps {
  root: HTMLElement;
  attachments: Pick<ComposerAttachments, 'list' | 'add'>;
  opener: NativeOpener;
  isLocal: () => boolean;
  online: () => boolean;
  openPreviewTab: () => void;
  connection: () => Pick<PreviewScope, 'hostId' | 'connectionGeneration' | 'coreUrl'>;
  current: () => CockpitItem | undefined;
  file: (id?: string) => WorkbenchFileTab | undefined;
  caret: () => { line: number; column?: number } | null;
  view: (ref: FileRef, trigger: HTMLElement) => void;
}

const revealId = (id: ExternalAppId) => id === 'finder' || id === 'finder-reveal';

function copyItems(target: OpenTarget): MenuItem[] {
  const items: MenuItem[] = [];
  if (target.source !== 'root' && copyRelativePath(target)) items.push({ id: 'relative', label: '复制相对路径', icon: 'copy' });
  if (copyAbsolutePath(target)) items.push({ id: 'absolute', label: '复制绝对路径', icon: 'copy' });
  if (target.source !== 'root' && copyPathWithLine(target)) items.push({ id: 'line', label: '复制路径与行号', hint: 'path:line', icon: 'copy' });
  return items;
}

function groupedApps(apps: readonly ExternalAppDescriptor[], target: OpenTarget, copies: MenuItem[]): MenuItem[] {
  const items: MenuItem[] = [];
  const directory = target.source === 'root' ? preferredApp('directory') : undefined;
  for (const category of Object.keys(APP_GROUPS) as (keyof typeof APP_GROUPS)[]) {
    const preferred = target.source === 'root' ? directory
      : category === 'editor' || category === 'terminal' ? preferredApp(category) : undefined;
    const group = apps.filter(app => app.category === category).map((app): MenuItem => {
      const reveal = revealId(app.id);
      const data: Record<string, string> = target.source === 'tab' ? { 'wb-open-app': app.id } : { 'open-app': app.id };
      if (target.source === 'tab' && (reveal || app.id === 'default')) data['file-native'] = reveal ? 'reveal' : 'open';
      return {
        id: 'app:' + app.id, data, label: app.id === 'default' ? '用默认应用打开' : app.label,
        icon: category === 'filesystem' ? (app.id === 'default' ? 'external' : 'folder') : category,
        hint: preferred === app.id ? '首选' : undefined,
        title: category === 'terminal' && !target.directory ? '在文件所在目录打开 ' + app.label : undefined,
      };
    });
    if (category === 'filesystem') group.push(...copies);
    if (group.length) {
      group[0].group = APP_GROUPS[category];
      items.push(...group);
    }
  }
  return items;
}

/** 列表和文件头只使用该文件实际展示的新侧行，不借用别的文件或旧快照的行号。 */
export function diffPathData(file: Pick<LocalDiffFile, 'path' | 'status' | 'binary'>, diff?: LocalRoundDiff, newLine?: number): string {
  const line = diff?.selectedFile === file.path && diff.scope === 'total' && !diff.fromArchive && !file.binary
    ? filePosition(newLine).line : undefined;
  return `data-diff-path="${esc(file.path)}" data-diff-status="${esc(file.status)}"${file.binary ? ' data-diff-binary' : ''}${diff?.fromArchive ? ' data-diff-archive' : ''}${line ? ` data-diff-new-line="${line}"` : ''}`;
}

/** 会话打开入口共用一个菜单。端口来自已合并的会话对象；路径只在触发时解析一次。 */
export class SessionOpenController {
  readonly apps: ExternalApps;
  readonly preview: ReturnType<typeof scopedPreview>;
  readonly previewHost: PreviewHost;
  private readonly menu: ContextMenu;
  private readonly index = new PreviewPorts();
  private ports: readonly PreviewPort[] = [];
  private groups: PreviewGroups = { session: [], other: [] };
  private listeners: readonly LocalPort[] = [];
  private excluded?: number[];
  private pendingPreview?: { shortcut: boolean; ports: readonly PreviewPort[] };
  private bridge?: PreviewBridge;
  private scanning?: Promise<void>;
  private lastScan = 0;
  private connectionKey = '';
  private sessionKey = '';
  private epoch = 0;
  private notice?: HTMLElement;
  private noticeTimer?: number;

  constructor(private readonly deps: SessionOpenDeps) {
    this.apps = new ExternalApps(deps.opener);
    this.preview = scopedPreview(deps.isLocal);
    this.menu = new ContextMenu(deps.root);
    this.previewHost = new PreviewHost({
      policy: this.preview, current: () => this.current(this.epoch), openTab: deps.openPreviewTab,
      attachments: deps.attachments, notice: text => { if (deps.online()) this.message(text); },
      browser: url => deps.opener.url(url), copy: url => this.copy(url, '已复制地址'),
      refresh: force => { void this.scan(force); },
    });
  }

  get local(): boolean { return this.deps.isLocal(); }

  reset(disconnect = false): void {
    this.epoch++;
    this.menu.close(false);
    this.index.clear();
    this.deps.root.ownerDocument.removeEventListener('visibilitychange', this.visibilityChanged);
    this.previewHost.reset();
    this.bridge = undefined;
    this.scanning = undefined;
    this.lastScan = 0;
    this.listeners = [];
    this.excluded = undefined;
    this.pendingPreview = undefined;
    this.groups = { session: [], other: [] };
    this.ports = [];
    this.sessionKey = '';
    this.clearNotice();
    if (disconnect) this.apps.clear();
  }

  private clearNotice(): void {
    this.notice?.ownerDocument.defaultView?.clearTimeout(this.noticeTimer);
    this.notice?.remove();
    this.notice = undefined;
    this.noticeTimer = undefined;
  }

  private message(text: string): void {
    const doc = this.deps.root.ownerDocument;
    this.clearNotice();
    const notice = doc.createElement('div');
    notice.className = 'desktop-open-status';
    notice.setAttribute('role', 'status');
    notice.textContent = text;
    this.deps.root.append(notice);
    this.notice = notice;
    this.noticeTimer = doc.defaultView?.setTimeout(() => this.clearNotice(), 3200);
  }

  private run(fn: () => Promise<void>): void {
    const epoch = this.epoch;
    void fn().catch(error => {
      if (epoch === this.epoch) this.message(String(error?.message ?? error));
    });
  }

  copy(text: string, message = '已复制路径'): void {
    const epoch = this.epoch;
    this.run(async () => {
      await writeClipboardText(text);
      if (epoch === this.epoch) this.message(message);
    });
  }

  private identity(item: CockpitItem) {
    const connection = this.deps.connection();
    const host = JSON.stringify([connection.hostId, connection.connectionGeneration, connection.coreUrl, this.deps.isLocal()]);
    const scope = { ...connection, workItemId: item.workItem.id, stageId: item.stage.id, attempt: item.stage.attempts };
    const key = JSON.stringify([previewScopeKey(scope), item.session.worktree, isWorktreeUnloaded(item), item.session.workspace?.isGitRepo, this.deps.online()]);
    return { host, scope, key };
  }

  /** 原生派发前重读连接；新数据到达和下一次渲染之间也不能使用过期目标。 */
  private current(epoch: number): boolean {
    const item = this.deps.current();
    if (epoch !== this.epoch || !item) return false;
    const { host, key } = this.identity(item);
    return this.connectionKey === host && this.sessionKey === key;
  }

  /** 即使 SSE 快路径跳过整壳刷新，也从同一个 renderSession 入口收敛。 */
  sync(item: CockpitItem, tailOnly = false): string {
    const { host, scope, key } = this.identity(item);
    if (this.connectionKey && host !== this.connectionKey) this.reset(true);
    else if (this.sessionKey && key !== this.sessionKey) this.reset();
    this.connectionKey = host;
    this.sessionKey = key;
    if (!this.bridge) {
      const epoch = this.epoch;
      this.bridge = new PreviewBridge(scope, this.preview, () => this.current(epoch) && this.deps.online());
      this.previewHost.connect(this.bridge);
      if (this.bridge.available && !isWorktreeUnloaded(item)) {
        this.deps.root.ownerDocument.addEventListener('visibilitychange', this.visibilityChanged);
        void this.scan(false);
      } else this.excluded = previewExcludedPorts(scope.coreUrl);
    }
    const ports = this.index.update(scope, item.session.rounds, tailOnly);
    if (ports !== this.ports) {
      if (this.menu.name === 'preview') this.menu.close();
      this.ports = ports;
      this.mergeServices(tailOnly);
    }
    return [this.groups.session[0]?.port, this.preview.canOpen, this.previewHost.native, this.deps.opener.canOpenPaths].join(':');
  }

  private readonly visibilityChanged = () => {
    if (this.deps.root.ownerDocument.visibilityState === 'hidden') this.pendingPreview = undefined;
    else void this.scan(false);
  };

  private mergeServices(updateHeader = false): void {
    if (!this.excluded) return; // 本机首次等待 Sidecar 端口，不能短暂显示可点击的核心地址。
    const previous = this.groups.session[0]?.port;
    this.groups = mergePreviewPorts(this.ports, this.listeners, this.excluded);
    this.previewHost.setServices(this.groups, this.excluded);
    if (!updateHeader || previous === this.groups.session[0]?.port) return;
    const entry = this.deps.root.querySelector<HTMLElement>('[data-preview-entry]');
    if (!entry) return;
    const focused = entry.contains(entry.ownerDocument.activeElement);
    entry.innerHTML = this.previewHeader();
    delete entry.closest<HTMLElement>('[data-session-head]')?.dataset.headerKey;
    if (focused) entry.querySelector('button')?.focus({ preventScroll: true });
  }

  private async scan(force: boolean): Promise<void> {
    const bridge = this.bridge;
    const doc = this.deps.root.ownerDocument;
    const item = this.deps.current();
    if (!bridge?.available || !item || isWorktreeUnloaded(item) || doc.visibilityState === 'hidden') return;
    if (this.scanning) return this.scanning;
    if (!force && Date.now() - this.lastScan < 12_000) return;
    this.previewHost.setScanning(true);
    this.scanning = bridge.scan(item.session.worktree, force, doc, excluded => {
      if (this.excluded?.length === excluded.length && excluded.every((port, i) => this.excluded![i] === port)) return;
      this.excluded = excluded;
      this.mergeServices(true);
      const pending = this.pendingPreview;
      this.pendingPreview = undefined;
      if (pending?.ports === this.ports) this.previewHost.activate(this.groups.session[0], pending.shortcut);
    }).then(result => {
      if (!result || bridge !== this.bridge || !bridge.available || doc.visibilityState === 'hidden') return;
      this.lastScan = Date.now();
      this.listeners = result;
      this.mergeServices(true);
    }).catch(() => {
      if (bridge === this.bridge && bridge.available) this.previewHost.note('未能读取本机端口，可重新扫描');
    }).finally(() => {
      if (bridge !== this.bridge) return;
      this.pendingPreview = undefined;
      this.scanning = undefined;
      this.previewHost.setScanning(false);
    });
    return this.scanning;
  }

  header(item: CockpitItem): string {
    const target = openTarget(item, 'root');
    const native = this.local && this.deps.opener.canOpenPaths && !target.copyOnly;
    const canCopy = Boolean(copyAbsolutePath(target));
    const hint = native ? '打开工作区' : canCopy ? '复制工作区路径' : '工作区路径不可用';
    const open = !canCopy && !isWorktreeUnloaded(item) ? '' : `<span class="session-open-split${native ? '' : ' is-copy-only'}" data-session-open-split>
      ${native ? '<button type="button" data-session-open class="session-open-main" title="用首选应用打开工作区">打开</button>' : ''}
      <button type="button" data-session-open-menu-toggle aria-haspopup="menu" aria-expanded="${this.menu.name === 'root'}" aria-label="${hint}" title="${hint}"${native || canCopy ? '' : ' disabled'}>${menuIcon(native ? 'external' : 'copy')}${native ? menuIcon('down') : ''}</button></span>`;
    return open + `<span class="session-preview-entry" data-preview-entry>${this.previewHeader()}</span>`;
  }

  private previewHeader(): string {
    const first = this.groups.session[0];
    const native = this.previewHost.native;
    const previewLabel = this.preview.canOpen ? '预览会话服务' : '远端服务地址 · 仅复制';
    const menuAttrs = `aria-haspopup="menu" aria-expanded="${this.menu.name === 'preview'}"`;
    const content = first ? `<span class="n">:${first.port}</span>${native ? '' : menuIcon('down')}` : menuIcon('preview');
    const arrow = native && first ? `<button type="button" class="session-preview-btn" data-session-preview-menu ${menuAttrs} aria-label="选择预览服务" title="选择预览服务">${menuIcon('down')}</button>` : '';
    return `<button type="button" class="session-preview-btn" data-session-preview ${native ? '' : menuAttrs} aria-keyshortcuts="Meta+Alt+B"
      aria-label="${previewLabel}${first ? ' :' + first.port : ''}" title="${previewLabel}（⌘⌥B）">${content}</button>${arrow}`;
  }

  private previewEntry(trigger: HTMLElement, shortcut = false): void {
    if (!this.current(this.epoch)) return;
    if (this.previewHost.native) {
      this.menu.close(false);
      // 快捷键可能早于首个 sidecar_core_status 回执。仅延迟已有输出的这次点击，
      // 不等 lsof、不自动访问稍后新增的端口；切作用域或输出快照替换时一并作废。
      if (this.scanning && !this.excluded && this.ports.length) {
        this.pendingPreview = { shortcut, ports: this.ports };
        return;
      }
      this.previewHost.activate(this.groups.session[0], shortcut);
    } else this.showPreview(trigger);
  }

  private previewItems(ports: PreviewService[]): MenuItem[] {
    const local = this.preview.canOpen;
    const native = this.previewHost.native;
    const rows = ports.map((port, index): MenuItem => {
      const copy: MenuItem = { id: 'copy:' + index, label: '复制地址', icon: 'copy', data: { 'preview-copy': String(index) } };
      const external: MenuItem = { id: 'external:' + index, label: '在系统浏览器打开', icon: 'external', data: { 'preview-external': String(index) } };
      const entry: MenuItem = local ? {
        id: 'open:' + index, icon: native ? 'preview' : 'external', label: port.url,
        title: (native ? '预览 ' : '在系统浏览器新标签页打开 ') + port.url,
        accessory: native ? [external, copy] : copy, data: { 'preview-open': String(index) },
      } : { ...copy, label: port.url, title: '复制远端地址 ' + port.url };
      if (index === 0 && this.groups.session.length) entry.group = local ? '会话服务' : '来自远端 · 仅可复制';
      entry.hint = port.source === '本机其他端口' ? port.processName
        : port.source === '会话输出' && port.listening ? '会话输出 · 监听地址' : port.source;
      return entry;
    });
    const items = rows.slice(0, this.groups.session.length);
    if (!items.length) items.push({ id: 'empty', label: local ? '尚未发现服务地址' : '尚未发现远端服务地址', disabled: true });
    if (this.groups.other.length) items.push({
      id: 'other', label: '本机其他端口', hint: String(this.groups.other.length), children: rows.slice(this.groups.session.length),
    });
    items.push({ id: 'panel', label: '打开预览面板', icon: 'preview', data: { 'preview-panel': '' } });
    return items;
  }

  private showPreview(trigger: HTMLElement): void {
    if (this.menu.name === 'preview') { this.menu.close(); return; }
    const epoch = this.epoch;
    if (!this.current(epoch)) return;
    const groups = this.groups;
    let ports = [...groups.session, ...groups.other];
    const update = this.menu.open({
      name: 'preview', label: '会话服务地址', trigger, items: this.previewItems(ports), target: { epoch },
      findTrigger: () => this.deps.root.querySelector<HTMLElement>('[data-session-preview-menu]') ?? this.deps.root.querySelector<HTMLElement>('[data-session-preview]'),
      select: (action, frozen) => {
        if (!this.current(frozen.epoch)) return;
        if (action === 'panel') { this.previewHost.activate(); return; }
        const [kind, index] = action.split(':');
        const port = ports[Number(index)];
        if (!port || !this.excluded || this.excluded.includes(port.port)) return;
        if (kind === 'copy') this.copy(port.url, '已复制地址');
        else if (kind === 'open' && this.previewHost.native) this.previewHost.activate(port);
        else this.run(() => this.preview.open(port.url, url => this.deps.opener.url(url), this.deps.connection().coreUrl));
      },
    });
    void this.scan(false).then(() => {
      if (this.menu.name !== 'preview' || !this.current(epoch) || this.groups === groups) return;
      ports = [...this.groups.session, ...this.groups.other];
      update(this.previewItems(ports));
    });
  }

  private fileTarget(item: CockpitItem, id?: string): OpenTarget | undefined {
    const tab = this.deps.file(id);
    if (tab) return tabTarget(item, tab, tab === this.deps.file() ? this.deps.caret() : null);
  }

  context(event: MouseEvent): boolean {
    const item = this.deps.current();
    const el = event.target as HTMLElement;
    const link = el.closest<HTMLAnchorElement>('a[data-link-kind="web"]');
    const point = { x: event.clientX, y: event.clientY };
    if (link && this.preview.copyOnly(link.href)) {
      event.preventDefault();
      this.menu.open({
        name: 'remote-url', label: '远端服务地址', trigger: link, point, target: { url: link.href },
        items: [{ id: 'copy', label: '复制远端地址', icon: 'copy' }],
        select: (_, frozen) => this.copy(frozen.url, '已复制地址'),
      });
      return true;
    }
    // 协作子会话与当前主会话共享工作区，透视面板里的回复也使用同一份冻结目标。
    if (!item) return false;
    const trigger = el.closest<HTMLElement>('[data-wb-tree-file], [data-wb-tree-dir], [data-diff-path], [data-wb-file-chrome] .wb-file-toolbar, [data-wb-tab], a.session-file-link[data-file-path]');
    if (!trigger) return false;
    const data = trigger.dataset;
    let target: OpenTarget | undefined;
    if (data.wbTreeDir !== undefined || data.wbTreeFile !== undefined) {
      target = openTarget(item, 'tree', { path: data.wbTreeDir ?? data.wbTreeFile! }, {
        directory: data.wbTreeDir !== undefined, copyOnly: trigger.hasAttribute('data-path-copy-only'),
      });
    } else if (data.diffPath !== undefined) {
      target = diffTarget(item, { path: data.diffPath, status: data.diffStatus ?? '', binary: data.diffBinary !== undefined },
        Number(data.diffNewLine), data.diffArchive !== undefined);
    } else if (trigger.matches('a.session-file-link')) {
      const ref = fileLinkRef(trigger as HTMLAnchorElement);
      if (ref) target = openTarget(item, 'link', ref, { directory: ref.path.endsWith('/') });
    } else {
      target = this.fileTarget(item, data.wbTab);
    }
    if (!target) return false;
    event.preventDefault();
    this.showPathMenu('path', trigger, target, point);
    return true;
  }

  private contextItems(target: OpenTarget): MenuItem[] {
    const copies = copyItems(target);
    if (target.copyOnly) return copies;
    const apps = this.apps.forTarget(target);
    const items: MenuItem[] = [];
    if (target.source === 'diff') items.push({ id: 'view', label: '在工作台查看', icon: 'editor' });
    const finder = apps.find(app => revealId(app.id));
    const editor = this.apps.preferred('editor', target);
    const terminal = this.apps.preferred('terminal', target);
    const reveal: MenuItem = { id: 'app:' + finder?.id, label: '在访达中显示', icon: 'folder', hint: '⌘⇧R' };
    if (finder && target.source === 'tree') items.push(reveal);
    if (editor && !target.directory) items.push({
      id: 'app:' + editor.id, label: '用 ' + editor.label + ' 打开', icon: 'editor', data: { 'open-preferred-editor': editor.id },
    });
    const children = groupedApps(apps.filter(app => !revealId(app.id)), target, []);
    if (children.length) items.push({ id: 'with', label: '打开方式', icon: 'external', children });
    if (finder && target.source !== 'tree') items.push(reveal);
    if (terminal && target.source === 'tree') items.push({
      id: 'app:' + terminal.id, label: '在此目录打开终端', icon: 'terminal', title: terminal.label, data: { 'open-terminal': terminal.id },
    });
    return [...items, ...copies];
  }

  private grouped(target: OpenTarget): MenuItem[] {
    const apps = this.apps.forTarget(target);
    const copies = copyItems(target);
    return apps.length ? groupedApps(apps, target, copies) : copies;
  }

  /** 保留原工具栏的可查询隐藏菜单；实际动作绑定打开瞬间的光标和文件。 */
  prepareToolbar(panel: HTMLElement, item: CockpitItem, tab: WorkbenchFileTab): void {
    if (panel.hidden) panel.innerHTML = menuItemsHtml(this.grouped(tabTarget(item, tab)));
  }

  private showPathMenu(name: 'root' | 'path' | 'toolbar', trigger: HTMLElement, target: OpenTarget, point?: { x: number; y: number }): void {
    if (!point && this.menu.name === name) { this.menu.close(); return; }
    const panel = name === 'toolbar' ? this.deps.root.querySelector<HTMLElement>('[data-wb-open-menu]') ?? undefined : undefined;
    const epoch = this.epoch;
    const rows = () => !this.local ? copyItems(target) : name === 'path' ? this.contextItems(target) : this.grouped(target);
    const update = this.menu.open({
      name, label: target.path, trigger, panel, point, target, items: rows(),
      findTrigger: point ? undefined : () => this.deps.root.querySelector<HTMLElement>(
        name === 'root' ? '[data-session-open-menu-toggle]' : '[data-wb-open-menu-toggle]'),
      select: (action, frozen) => {
        if (!this.current(epoch)) return;
        if (action === 'view') this.deps.view({ path: frozen.path, ...filePosition(frozen.line, frozen.column) }, trigger);
        else if (action.startsWith('app:')) this.launch(frozen, action.slice(4) as ExternalAppId);
        else {
          const text = action === 'relative' ? copyRelativePath(frozen) : action === 'absolute' ? copyAbsolutePath(frozen) : copyPathWithLine(frozen);
          if (text) this.copy(text);
        }
      },
    });
    if (!target.copyOnly && this.local && this.deps.opener.canOpenPaths && !this.apps.ready) {
      void this.apps.load().then(() => update(rows()), () => update([
        { id: 'failed', label: '未能读取应用，请重新打开菜单', disabled: true }, ...rows(),
      ]));
    }
  }

  private launch(target: OpenTarget, id: ExternalAppId, explicit = true): void {
    const epoch = this.epoch;
    if (!this.current(epoch)) return;
    this.run(async () => {
      const outcome = await this.apps.open(target, id);
      if (!this.current(epoch)) return;
      if (outcome === 'revealed' && !revealId(id)) {
        this.message('此目标可能会执行程序，已改为在访达中显示。');
        return;
      }
      if (!explicit) return;
      const category = this.apps.apps.find(app => app.id === id)?.category;
      if (target.source === 'root') rememberApp('directory', id);
      else if (category === 'editor' || category === 'terminal') rememberApp(category, id);
    });
  }

  private openDefault(target: OpenTarget, trigger: HTMLElement, reveal = false): void {
    if (target.copyOnly || !this.local || !this.deps.opener.canOpenPaths) return;
    const epoch = this.epoch;
    this.run(async () => {
      await this.apps.load();
      if (!this.current(epoch)) return;
      const app = reveal ? this.apps.forTarget(target).find(a => revealId(a.id)) : this.apps.preferred('directory', target);
      if (app) this.launch(target, app.id, false);
      else if (!reveal) this.showPathMenu('root', trigger, target);
      else throw new Error('当前环境不支持在访达中显示');
    });
  }

  click(trigger: HTMLElement): boolean {
    const item = this.deps.current();
    if (!item) return false;
    if (trigger.hasAttribute('data-session-preview')) this.previewEntry(trigger);
    else if (trigger.hasAttribute('data-wb-static-preview')) {
      this.pendingPreview = undefined; // 首次端口核验的迟到结果不能覆盖刚选择的文档。
      this.previewHost.openStaticHtml(this.deps.file());
    } else if (trigger.hasAttribute('data-session-preview-menu')) this.showPreview(trigger);
    else if (trigger.hasAttribute('data-session-open')) this.openDefault(openTarget(item, 'root'), trigger);
    else if (trigger.hasAttribute('data-session-open-menu-toggle')) this.showPathMenu('root', trigger, openTarget(item, 'root'));
    else if (trigger.hasAttribute('data-wb-open-menu-toggle') || trigger.dataset.wbOpenApp) {
      const target = this.fileTarget(item);
      if (target && trigger.dataset.wbOpenApp) this.launch(target, trigger.dataset.wbOpenApp as ExternalAppId);
      else if (target) this.showPathMenu('toolbar', trigger, target);
    } else return false;
    return true;
  }

  shortcut(event: KeyboardEvent): boolean {
    const item = this.deps.current();
    if (!item || !event.metaKey || event.ctrlKey || event.repeat || event.defaultPrevented || isImeKeyEvent(event)
      || this.deps.root.ownerDocument.querySelector('dialog[open], [aria-modal="true"]:not([hidden]):not(dialog)')) return false;
    if (event.altKey && !event.shiftKey && event.code === 'KeyB') {
      const trigger = this.deps.root.querySelector<HTMLElement>('[data-session-preview]');
      if (!trigger) return false;
      event.preventDefault();
      this.previewEntry(trigger, true);
      return true;
    }
    if (!event.altKey && event.shiftKey && (event.code === 'KeyR' || event.key.toLowerCase() === 'r')
      && this.deps.isLocal() && this.deps.opener.canOpenPaths) {
      const target = this.fileTarget(item) ?? openTarget(item, 'root');
      if (target.copyOnly) return false;
      event.preventDefault();
      this.menu.close();
      this.openDefault(target, this.deps.root, true);
      return true;
    }
    return false;
  }
}
