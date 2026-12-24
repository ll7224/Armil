/**
 * 轻量文件编辑器与 Diff 宿主懒加载入口：
 * - 首屏不静态引入 `@codemirror/*` 与 `@lezer/*`，将 ~400KB 编辑器引擎拆分为独立异步 chunk；
 * - JSDOM 环境保持同步静态宿主契约；真实浏览器中先即时渲染轻量静态预览，再异步无缝升级为 CodeMirror 6 宿主。
 */
import { resolveEditorLanguage, type ParsedUnifiedPatch, type PatchDiffViewMode, type WorkbenchDiffViewMode } from '../workbench.js';

export interface FileEditorMountOptions {
  doc: string;
  path: string;
  readOnly: boolean;
  lineWrap?: boolean;
  targetLine?: number;
  targetColumn?: number;
  targetEndLine?: number;
  flashLines?: number[];
  originalDoc?: string;
  diffMode?: WorkbenchDiffViewMode;
  dark?: boolean;
  onChange?: (doc: string, meta: { canUndo: boolean; canRedo: boolean }) => void;
  onSave?: () => void;
  onSelectLines?: (range: { start: number; end: number } | null) => void;
}

export interface FileEditorHostInstance {
  update(patch: Partial<FileEditorMountOptions>): void;
  getDoc(): string;
  /** 修改侧的真实光标；静态预览和懒加载占位阶段没有光标。 */
  getCaret?(): { line: number; column?: number } | null;
  openSearch(): void;
  undo(): boolean;
  redo(): boolean;
  canUndo(): boolean;
  canRedo(): boolean;
  scrollToLine(line: number, endLine?: number, column?: number): void;
  destroy(): void;
}

export interface FileEditorHostFactory {
  create(container: HTMLElement, options: FileEditorMountOptions): FileEditorHostInstance;
}

export interface PatchDiffMountOptions {
  path: string;
  parsed: ParsedUnifiedPatch;
  viewMode: PatchDiffViewMode;
  dark?: boolean;
}

export interface PatchDiffHostInstance {
  update(patch: Partial<PatchDiffMountOptions>): void;
  destroy(): void;
}

interface LineRange { start: number; end: number }

/** 识别 JSDOM 无布局测量环境：CodeMirror 6 依赖 DOM layout rect，JSDOM 中自动退回静态宿主 */
export function isJsdomEnvironment(): boolean {
  if (typeof navigator !== 'undefined' && /\bjsdom\b/i.test(navigator.userAgent)) return true;
  if (typeof document === 'undefined' || typeof Range === 'undefined') return true;
  return typeof Range.prototype.getClientRects !== 'function';
}

function escapeHtml(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

/** 轻量语义宿主：供 JSDOM 单测与无 layout 环境使用，保留 `.session-file-text` / `.session-file-line` 契约并支持编辑/撤销/选行 */
export function createStaticEditorHost(container: HTMLElement, initial: FileEditorMountOptions): FileEditorHostInstance {
  let opts: FileEditorMountOptions = { ...initial };
  let searchOpen = false;
  let destroyed = false;
  let historyStack: string[] = [initial.doc];
  let historyIdx = 0;
  let selectedRange: LineRange | null = null;
  let anchorLine: number | null = null;
  const ac = new AbortController();

  const renderLinesHtml = (text: string, markTarget: boolean) => {
    const from = markTarget ? (opts.targetLine ?? 0) : 0;
    const to = markTarget ? (opts.targetEndLine ?? from) : 0;
    const flashSet = markTarget && opts.flashLines?.length ? new Set(opts.flashLines) : null;
    const rows = text.replace(/\n$/, '').split('\n');
    return rows.map((row, index) => {
      const lineNo = index + 1;
      const cls = [
        'session-file-line',
        markTarget && lineNo >= from && lineNo <= to ? 'is-target' : '',
        markTarget && selectedRange && lineNo >= selectedRange.start && lineNo <= selectedRange.end ? 'is-selected' : '',
        flashSet?.has(lineNo) ? 'is-flash' : '',
      ].filter(Boolean).join(' ');
      return `<span class="${cls}" data-line="${lineNo}">${escapeHtml(row) || ' '}</span>`;
    }).join('');
  };

  const render = () => {
    if (destroyed) return;
    const searchHtml = searchOpen
      ? '<div class="wb-static-search" data-wb-search-panel><input type="search" placeholder="在文件中查找…" aria-label="在文件中查找"></div>'
      : '';
    const editorInputHtml = !opts.readOnly
      ? `<textarea class="wb-static-editor" data-wb-static-editor aria-label="编辑文件内容">${escapeHtml(opts.doc)}</textarea>`
      : '';
    const diffMode = opts.diffMode && opts.diffMode !== 'none' && opts.originalDoc !== undefined ? opts.diffMode : 'none';
    if (diffMode !== 'none') {
      container.innerHTML = `${searchHtml}${editorInputHtml}<div class="wb-static-merge" data-wb-merge-mode="${diffMode}" data-language="${resolveEditorLanguage(opts.path)}"><pre class="session-file-text wb-merge-orig" aria-label="修改前"><code>${renderLinesHtml(opts.originalDoc ?? '', false)}</code></pre><pre class="session-file-text wb-merge-next" tabindex="0" aria-label="文件内容"><code>${renderLinesHtml(opts.doc, true)}</code></pre></div>`;
      return;
    }
    container.innerHTML = `${searchHtml}${editorInputHtml}<pre class="session-file-text" tabindex="0" aria-label="文件内容" data-language="${resolveEditorLanguage(opts.path)}"><code>${renderLinesHtml(opts.doc, true)}</code></pre>`;
  };

  container.addEventListener('input', event => {
    if (destroyed || opts.readOnly) return;
    const textarea = (event.target as Element | null)?.closest?.<HTMLTextAreaElement>('[data-wb-static-editor]');
    if (!textarea) return;
    const nextDoc = textarea.value;
    if (nextDoc === opts.doc) return;
    opts = { ...opts, doc: nextDoc };
    historyStack = historyStack.slice(0, historyIdx + 1);
    historyStack.push(nextDoc);
    historyIdx = historyStack.length - 1;
    const code = container.querySelector<HTMLElement>('.session-file-text:not(.wb-merge-orig) code');
    if (code) code.innerHTML = renderLinesHtml(opts.doc, true);
    opts.onChange?.(nextDoc, { canUndo: historyIdx > 0, canRedo: historyIdx < historyStack.length - 1 });
  }, { signal: ac.signal });

  container.addEventListener('keydown', event => {
    if (destroyed) return;
    if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 's') {
      event.preventDefault();
      opts.onSave?.();
    }
  }, { signal: ac.signal });

  container.addEventListener('click', event => {
    if (destroyed) return;
    const lineEl = (event.target as Element | null)?.closest?.<HTMLElement>('.session-file-text:not(.wb-merge-orig) .session-file-line');
    if (!lineEl) return;
    const lineNo = Number(lineEl.dataset.line);
    if (!Number.isFinite(lineNo) || lineNo < 1) return;
    const mouse = event as MouseEvent;
    const start = mouse.shiftKey && anchorLine !== null ? Math.min(anchorLine, lineNo) : lineNo;
    const end = mouse.shiftKey && anchorLine !== null ? Math.max(anchorLine, lineNo) : lineNo;
    if (!mouse.shiftKey) anchorLine = lineNo;
    selectedRange = { start, end };
    for (const el of container.querySelectorAll<HTMLElement>('.session-file-text:not(.wb-merge-orig) .session-file-line')) {
      const n = Number(el.dataset.line);
      el.classList.toggle('is-selected', n >= start && n <= end);
    }
    opts.onSelectLines?.({ start, end });
  }, { signal: ac.signal });

  render();

  return {
    update(patch) {
      if (destroyed) return;
      const docExternal = patch.doc !== undefined && patch.doc !== opts.doc;
      opts = { ...opts, ...patch };
      if (docExternal) {
        historyStack = [opts.doc];
        historyIdx = 0;
      }
      render();
    },
    getDoc() {
      return opts.doc;
    },
    getCaret: () => null,
    openSearch() {
      if (destroyed) return;
      searchOpen = true;
      render();
      container.querySelector<HTMLInputElement>('[data-wb-search-panel] input')?.focus();
    },
    undo() {
      if (destroyed || opts.readOnly || historyIdx <= 0) return false;
      historyIdx--;
      opts = { ...opts, doc: historyStack[historyIdx] };
      render();
      opts.onChange?.(opts.doc, { canUndo: historyIdx > 0, canRedo: historyIdx < historyStack.length - 1 });
      return true;
    },
    redo() {
      if (destroyed || opts.readOnly || historyIdx >= historyStack.length - 1) return false;
      historyIdx++;
      opts = { ...opts, doc: historyStack[historyIdx] };
      render();
      opts.onChange?.(opts.doc, { canUndo: historyIdx > 0, canRedo: historyIdx < historyStack.length - 1 });
      return true;
    },
    canUndo: () => historyIdx > 0,
    canRedo: () => historyIdx < historyStack.length - 1,
    scrollToLine(line, endLine) {
      opts = { ...opts, targetLine: line, targetEndLine: endLine };
      render();
      container.querySelector<HTMLElement>('.is-target')?.scrollIntoView?.({ block: 'center' });
    },
    destroy() {
      if (destroyed) return;
      destroyed = true;
      ac.abort();
      container.innerHTML = '';
    },
  };
}

let hostModulePromise: Promise<typeof import('./file-editor-host.js')> | undefined;
function loadEditorHostModule(): Promise<typeof import('./file-editor-host.js')> {
  if (!hostModulePromise) {
    hostModulePromise = import('./file-editor-host.js');
  }
  return hostModulePromise;
}

/** 真实浏览器下按需懒加载 CodeMirror 6，加载完成前先以轻量静态视图占位并缓冲增量操作 */
function createLazyCodeMirrorEditorHost(container: HTMLElement, initial: FileEditorMountOptions): FileEditorHostInstance {
  let opts: FileEditorMountOptions = { ...initial };
  let destroyed = false;
  let pendingSearch = false;
  let pendingScroll: { line: number; endLine?: number; column?: number } | null = null;
  let realHost: FileEditorHostInstance | null = null;
  let fallbackHost: FileEditorHostInstance | null = createStaticEditorHost(container, { ...initial, readOnly: true });

  void loadEditorHostModule().then(mod => {
    if (destroyed) return;
    fallbackHost?.destroy();
    fallbackHost = null;
    const host = mod.createCodeMirrorEditorHost(container, opts);
    realHost = host;
    if (pendingScroll) {
      host.scrollToLine(pendingScroll.line, pendingScroll.endLine, pendingScroll.column);
      pendingScroll = null;
    }
    if (pendingSearch) {
      host.openSearch();
      pendingSearch = false;
    }
  }).catch(() => {
    // 动态加载失败时升级静态宿主为可编辑模式兜底
    if (destroyed || realHost) return;
    fallbackHost?.update({ ...opts });
  });

  return {
    update(patch) {
      if (destroyed) return;
      opts = { ...opts, ...patch };
      if (realHost) realHost.update(patch);
      else fallbackHost?.update({ ...patch, readOnly: true });
    },
    getDoc() {
      return realHost ? realHost.getDoc() : opts.doc;
    },
    getCaret: () => realHost?.getCaret?.() ?? null,
    openSearch() {
      if (destroyed) return;
      if (realHost) realHost.openSearch();
      else pendingSearch = true;
    },
    undo() {
      return realHost ? realHost.undo() : false;
    },
    redo() {
      return realHost ? realHost.redo() : false;
    },
    canUndo() {
      return realHost ? realHost.canUndo() : false;
    },
    canRedo() {
      return realHost ? realHost.canRedo() : false;
    },
    scrollToLine(line, endLine, column) {
      if (destroyed) return;
      opts = { ...opts, targetLine: line, targetEndLine: endLine, targetColumn: column };
      if (realHost) realHost.scrollToLine(line, endLine, column);
      else {
        pendingScroll = { line, endLine, column };
        fallbackHost?.scrollToLine(line, endLine);
      }
    },
    destroy() {
      if (destroyed) return;
      destroyed = true;
      realHost?.destroy();
      realHost = null;
      fallbackHost?.destroy();
      fallbackHost = null;
      container.innerHTML = '';
    },
  };
}

export function defaultFileEditorHostFactory(): FileEditorHostFactory {
  return {
    create(container, options) {
      return isJsdomEnvironment()
        ? createStaticEditorHost(container, options)
        : createLazyCodeMirrorEditorHost(container, options);
    },
  };
}

/** 懒加载版 CodeMirror Diff 对比宿主：与同步调用点完全兼容 */
export function createLazyCodeMirrorPatchDiffHost(container: HTMLElement, initial: PatchDiffMountOptions): PatchDiffHostInstance {
  let opts: PatchDiffMountOptions = { ...initial };
  let destroyed = false;
  let realHost: PatchDiffHostInstance | null = null;
  container.innerHTML = '<p class="setup-note wb-meta-line">正在加载代码对比视图…</p>';

  void loadEditorHostModule().then(mod => {
    if (destroyed) return;
    container.innerHTML = '';
    realHost = mod.createCodeMirrorPatchDiffHost(container, opts);
  }).catch(() => {
    if (!destroyed && !realHost) {
      container.innerHTML = '<p class="setup-note wb-meta-line">代码对比组件加载失败，请重试。</p>';
    }
  });

  return {
    update(patch) {
      if (destroyed) return;
      opts = { ...opts, ...patch };
      realHost?.update(patch);
    },
    destroy() {
      if (destroyed) return;
      destroyed = true;
      realHost?.destroy();
      realHost = null;
      container.innerHTML = '';
    },
  };
}
