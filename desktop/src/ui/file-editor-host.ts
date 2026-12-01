/**
 * 文件编辑器与 Diff 对比宿主抽象层（NX-07 / NX-08）。
 *
 * - 真实浏览器 / Tauri WebView 中挂载 CodeMirror 6 + `@codemirror/merge`，
 *   语言包按扩展名动态 `import()` 懒加载，主题严格遵循 `desktop/DESIGN.md`（亮/暗双套，
 *   90/10 中性灰 + 单一强调色，Geist Mono 字体与低饱和 diff 底色）。
 * - JSDOM 单测环境或显式注入测试桩时自动/按需退回语义静态视图（保留 `.session-file-text` /
 *   `.session-file-line` / `.is-target` 结构），让既有 DOM 测试与新工作台状态机均可确定性验证。
 */
import { Compartment, EditorState, RangeSetBuilder, StateEffect, StateField, type Extension, type Range as CmRange } from '@codemirror/state';
import { Decoration, EditorView, GutterMarker, WidgetType, drawSelection, gutter, highlightActiveLine, highlightActiveLineGutter, keymap, lineNumbers, type DecorationSet } from '@codemirror/view';
import { defaultKeymap, history, historyKeymap, redo, redoDepth, undo, undoDepth } from '@codemirror/commands';
import { HighlightStyle, bracketMatching, foldGutter, foldKeymap, syntaxHighlighting } from '@codemirror/language';
import { highlightSelectionMatches, openSearchPanel, search, searchKeymap } from '@codemirror/search';
import { MergeView, unifiedMergeView } from '@codemirror/merge';
import { tags as t } from '@lezer/highlight';
import { resolveEditorLanguage, type EditorLanguageKind, type ParsedUnifiedPatch, type PatchDiffViewMode, type WorkbenchDiffViewMode } from '../workbench.js';

export interface FileEditorMountOptions {
  doc: string;
  path: string;
  readOnly: boolean;
  lineWrap?: boolean;
  targetLine?: number;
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
  openSearch(): void;
  undo(): boolean;
  redo(): boolean;
  canUndo(): boolean;
  canRedo(): boolean;
  scrollToLine(line: number, endLine?: number): void;
  destroy(): void;
}

export interface FileEditorHostFactory {
  create(container: HTMLElement, options: FileEditorMountOptions): FileEditorHostInstance;
}

/** 识别 JSDOM 无布局测量环境：CodeMirror 6 依赖 DOM layout rect，JSDOM 中自动退回静态宿主 */
export function isJsdomEnvironment(): boolean {
  if (typeof navigator !== 'undefined' && /\bjsdom\b/i.test(navigator.userAgent)) return true;
  if (typeof document === 'undefined' || typeof Range === 'undefined') return true;
  return typeof Range.prototype.getClientRects !== 'function';
}

/** 动态按需加载语言包，避免影响桌面首屏启动体积 */
export async function loadEditorLanguageExtension(kind: EditorLanguageKind): Promise<Extension> {
  switch (kind) {
    case 'typescript': {
      const { javascript } = await import('@codemirror/lang-javascript');
      return javascript({ typescript: true });
    }
    case 'tsx': {
      const { javascript } = await import('@codemirror/lang-javascript');
      return javascript({ typescript: true, jsx: true });
    }
    case 'javascript': {
      const { javascript } = await import('@codemirror/lang-javascript');
      return javascript();
    }
    case 'jsx': {
      const { javascript } = await import('@codemirror/lang-javascript');
      return javascript({ jsx: true });
    }
    case 'json': {
      const { json } = await import('@codemirror/lang-json');
      return json();
    }
    case 'markdown': {
      const { markdown } = await import('@codemirror/lang-markdown');
      return markdown();
    }
    case 'css': {
      const { css } = await import('@codemirror/lang-css');
      return css();
    }
    case 'html': {
      const { html } = await import('@codemirror/lang-html');
      return html();
    }
    case 'rust': {
      const { rust } = await import('@codemirror/lang-rust');
      return rust();
    }
    case 'python': {
      const { python } = await import('@codemirror/lang-python');
      return python();
    }
    case 'yaml': {
      const { yaml } = await import('@codemirror/lang-yaml');
      return yaml();
    }
    case 'sql': {
      const { sql } = await import('@codemirror/lang-sql');
      return sql();
    }
    default:
      return [];
  }
}

/** 严格遵循 desktop/DESIGN.md：克制的苹果极简亮/暗语法配色（无荧光色） */
const LIGHT_HIGHLIGHT = HighlightStyle.define([
  { tag: [t.keyword, t.modifier, t.operatorKeyword], color: '#8f2d72', fontWeight: '500' },
  { tag: [t.string, t.special(t.string), t.regexp], color: '#1b6b3a' },
  { tag: [t.number, t.bool, t.null, t.atom], color: '#1f5fae' },
  { tag: [t.comment, t.lineComment, t.blockComment, t.docComment], color: '#7a7a82', fontStyle: 'italic' },
  { tag: [t.typeName, t.className, t.namespace], color: '#1d4f91' },
  { tag: [t.function(t.variableName), t.function(t.propertyName)], color: '#3b4a9a' },
  { tag: [t.propertyName, t.attributeName], color: '#475569' },
  { tag: [t.tagName], color: '#1f5fae' },
  { tag: [t.heading], color: '#181818', fontWeight: '600' },
  { tag: [t.invalid], color: '#b42318' },
]);

const DARK_HIGHLIGHT = HighlightStyle.define([
  { tag: [t.keyword, t.modifier, t.operatorKeyword], color: '#e592cb', fontWeight: '500' },
  { tag: [t.string, t.special(t.string), t.regexp], color: '#7dd3a0' },
  { tag: [t.number, t.bool, t.null, t.atom], color: '#6eb2ff' },
  { tag: [t.comment, t.lineComment, t.blockComment, t.docComment], color: '#84848c', fontStyle: 'italic' },
  { tag: [t.typeName, t.className, t.namespace], color: '#93c5fd' },
  { tag: [t.function(t.variableName), t.function(t.propertyName)], color: '#a5b4fc' },
  { tag: [t.propertyName, t.attributeName], color: '#cbd5e1' },
  { tag: [t.tagName], color: '#6eb2ff' },
  { tag: [t.heading], color: '#f5f5f7', fontWeight: '600' },
  { tag: [t.invalid], color: '#f87171' },
]);

export function createDesignTheme(dark: boolean): Extension {
  return [
    EditorView.theme({
      '&': {
        backgroundColor: 'var(--canvas)',
        color: 'var(--text-primary)',
        fontFamily: 'var(--mono)',
        fontSize: '13px',
        lineHeight: '1.6',
        height: '100%',
      },
      '.cm-scroller': {
        fontFamily: 'var(--mono)',
        lineHeight: '1.6',
        overflow: 'auto',
      },
      '.cm-content': {
        padding: '12px 0 32px',
        caretColor: 'var(--accent)',
      },
      '.cm-line': {
        padding: '0 16px',
        overflowWrap: 'break-word',
        wordBreak: 'normal',
      },
      '.cm-gutters': {
        backgroundColor: 'var(--canvas)',
        color: 'var(--text-secondary)',
        borderRight: '1px solid var(--border)',
        userSelect: 'none',
      },
      '.cm-lineNumbers .cm-gutterElement': {
        padding: '0 10px 0 12px',
        minWidth: '40px',
        fontVariantNumeric: 'tabular-nums',
        fontSize: '12px',
        cursor: 'pointer',
      },
      '.cm-lineNumbers .cm-gutterElement:hover': {
        color: 'var(--accent)',
      },
      '.cm-activeLine': {
        backgroundColor: dark ? 'rgba(255, 255, 255, 0.03)' : 'rgba(24, 24, 24, 0.025)',
      },
      '.cm-activeLineGutter': {
        backgroundColor: 'transparent',
        color: 'var(--text-primary)',
      },
      '&.cm-focused': {
        outline: 'none',
      },
      '.cm-selectionBackground, ::selection': {
        backgroundColor: 'var(--accent-soft)',
      },
      '.cm-wb-target-line': {
        backgroundColor: 'var(--accent-soft)',
        boxShadow: 'inset 2px 0 0 var(--accent)',
      },
      '.cm-wb-selected-line': {
        backgroundColor: 'var(--accent-soft)',
      },
      '.cm-wb-flash-line': {
        backgroundColor: dark ? 'rgba(110, 178, 255, 0.18)' : 'rgba(31, 95, 174, 0.14)',
        boxShadow: 'inset 2px 0 0 var(--accent)',
        transition: 'background-color 600ms ease',
      },
      '.cm-panels': {
        backgroundColor: 'var(--surface)',
        color: 'var(--text-primary)',
        borderBottom: '1px solid var(--border)',
      },
      '.cm-search': {
        fontFamily: 'var(--ui)',
        fontSize: '13px',
        padding: '8px 12px',
        display: 'flex',
        flexWrap: 'wrap',
        alignItems: 'center',
        gap: '6px',
      },
      '.cm-search input, .cm-search button': {
        fontFamily: 'var(--ui)',
        fontSize: '12.5px',
        borderRadius: '8px',
        border: '1px solid var(--border)',
        backgroundColor: 'var(--canvas)',
        color: 'var(--text-primary)',
        padding: '4px 8px',
      },
      '.cm-search button:hover': {
        backgroundColor: 'var(--surface-hover)',
      },
      '.cm-searchMatch': {
        backgroundColor: 'var(--accent-soft)',
        outline: '1px solid var(--accent)',
        borderRadius: '2px',
      },
      '.cm-changedLine': {
        backgroundColor: dark ? 'rgba(74, 222, 128, 0.11)' : 'rgba(21, 128, 61, 0.08)',
      },
      '.cm-changedText': {
        backgroundColor: dark ? 'rgba(74, 222, 128, 0.22)' : 'rgba(21, 128, 61, 0.16)',
        borderRadius: '2px',
      },
      '.cm-merge-a .cm-changedLine': {
        backgroundColor: dark ? 'rgba(248, 113, 113, 0.11)' : 'rgba(200, 50, 43, 0.075)',
      },
      '.cm-merge-a .cm-changedText': {
        backgroundColor: dark ? 'rgba(248, 113, 113, 0.22)' : 'rgba(200, 50, 43, 0.16)',
        borderRadius: '2px',
      },
      '.cm-deletedChunk': {
        backgroundColor: dark ? 'rgba(248, 113, 113, 0.11)' : 'rgba(200, 50, 43, 0.07)',
      },
      '.cm-deletedChunk del': {
        textDecoration: 'none',
        backgroundColor: dark ? 'rgba(248, 113, 113, 0.22)' : 'rgba(200, 50, 43, 0.15)',
      },
      '.cm-wb-diff-add': {
        backgroundColor: dark ? 'rgba(74, 222, 128, 0.11)' : 'rgba(21, 128, 61, 0.085)',
      },
      '.cm-wb-diff-del': {
        backgroundColor: dark ? 'rgba(248, 113, 113, 0.11)' : 'rgba(200, 50, 43, 0.075)',
      },
      '.cm-wb-diff-add-em': {
        backgroundColor: dark ? 'rgba(74, 222, 128, 0.24)' : 'rgba(21, 128, 61, 0.18)',
        borderRadius: '3px',
      },
      '.cm-wb-diff-del-em': {
        backgroundColor: dark ? 'rgba(248, 113, 113, 0.24)' : 'rgba(200, 50, 43, 0.17)',
        borderRadius: '3px',
      },
      '.cm-wb-diff-hunk': {
        padding: '4px 12px',
        margin: '0',
        backgroundColor: 'var(--surface)',
        borderTop: '1px solid var(--border)',
        borderBottom: '1px solid var(--border)',
        color: 'var(--text-secondary)',
        fontFamily: 'var(--mono)',
        fontSize: '11.5px',
        lineHeight: '1.5',
        userSelect: 'none',
      },
      '.cm-wb-diff-gutter-old .cm-gutterElement, .cm-wb-diff-gutter-new .cm-gutterElement': {
        minWidth: '28px',
        padding: '0 4px 0 4px',
        textAlign: 'right',
        fontSize: '11px',
        fontVariantNumeric: 'tabular-nums',
        color: 'var(--text-secondary)',
        opacity: '0.72',
      },
      '.cm-wb-diff-gutter-sign .cm-gutterElement': {
        minWidth: '16px',
        padding: '0 4px 0 2px',
        textAlign: 'center',
        fontSize: '11.5px',
        fontWeight: '600',
      },
      '.cm-wb-diff-sign-add': {
        color: 'var(--diff-add)',
      },
      '.cm-wb-diff-sign-del': {
        color: 'var(--diff-del)',
      },
      '.cm-collapsedLines': {
        backgroundColor: 'var(--surface)',
        color: 'var(--text-secondary)',
        fontFamily: 'var(--ui)',
        fontSize: '12px',
        padding: '4px 12px',
        borderTop: '1px solid var(--border)',
        borderBottom: '1px solid var(--border)',
      },
    }, { dark }),
    syntaxHighlighting(dark ? DARK_HIGHLIGHT : LIGHT_HIGHLIGHT),
  ];
}

export function createDesignEditorState(doc: string, dark: boolean, extra: Extension[] = []): EditorState {
  return EditorState.create({ doc, extensions: [createDesignTheme(dark), ...extra] });
}

interface LineRange { start: number; end: number }
const setTargetRangeEffect = StateEffect.define<LineRange | null>();
const setSelectedRangeEffect = StateEffect.define<LineRange | null>();
const setFlashLinesEffect = StateEffect.define<number[]>();

function buildLineRangeDecorations(doc: EditorState['doc'], range: LineRange | null, className: string): DecorationSet {
  if (!range || doc.lines < 1) return Decoration.none;
  const builder = new RangeSetBuilder<Decoration>();
  const start = Math.max(1, Math.min(range.start, doc.lines));
  const end = Math.max(start, Math.min(range.end, doc.lines));
  for (let lineNo = start; lineNo <= end; lineNo++) {
    const line = doc.line(lineNo);
    builder.add(line.from, line.from, Decoration.line({ class: className }));
  }
  return builder.finish();
}

const targetLineField = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update(decorations, tr) {
    for (const effect of tr.effects) {
      if (effect.is(setTargetRangeEffect)) {
        return buildLineRangeDecorations(tr.state.doc, effect.value, 'cm-wb-target-line');
      }
    }
    return decorations.map(tr.changes);
  },
  provide: field => EditorView.decorations.from(field),
});

const selectedLinesField = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update(decorations, tr) {
    for (const effect of tr.effects) {
      if (effect.is(setSelectedRangeEffect)) {
        return buildLineRangeDecorations(tr.state.doc, effect.value, 'cm-wb-selected-line');
      }
    }
    return decorations.map(tr.changes);
  },
  provide: field => EditorView.decorations.from(field),
});

const flashLinesField = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update(decorations, tr) {
    for (const effect of tr.effects) {
      if (effect.is(setFlashLinesEffect)) {
        const unique = [...new Set(effect.value)].filter(n => n >= 1 && n <= tr.state.doc.lines).sort((a, b) => a - b);
        if (!unique.length) return Decoration.none;
        const builder = new RangeSetBuilder<Decoration>();
        for (const lineNo of unique) {
          const line = tr.state.doc.line(lineNo);
          builder.add(line.from, line.from, Decoration.line({ class: 'cm-wb-flash-line' }));
        }
        return builder.finish();
      }
    }
    return decorations.map(tr.changes);
  },
  provide: field => EditorView.decorations.from(field),
});

function detectDarkTheme(): boolean {
  if (typeof document === 'undefined') return false;
  const attr = document.documentElement.dataset.theme;
  if (attr === 'dark') return true;
  if (attr === 'light') return false;
  return typeof window !== 'undefined' && typeof window.matchMedia === 'function'
    && window.matchMedia('(prefers-color-scheme: dark)').matches;
}

/** 真实浏览器 / Tauri WebView 的 CodeMirror 6 + @codemirror/merge 宿主 */
export function createCodeMirrorEditorHost(container: HTMLElement, initial: FileEditorMountOptions): FileEditorHostInstance {
  let opts: FileEditorMountOptions = { ...initial };
  let destroyed = false;
  let loadToken = 0;
  let suppressExternalChange = false;
  let gutterAnchorLine: number | null = null;
  let gutterSelecting = false;
  let lastReportedSelectionKey = '';

  let singleView: EditorView | null = null;
  let mergeView: MergeView | null = null;
  let languageComp = new Compartment();
  let themeComp = new Compartment();
  let readOnlyComp = new Compartment();
  let wrapComp = new Compartment();
  let unifiedComp = new Compartment();

  const activeView = (): EditorView | null => mergeView ? mergeView.b : singleView;

  const reportSelection = (range: LineRange | null) => {
    const key = range ? `${range.start}:${range.end}` : '';
    if (key === lastReportedSelectionKey) return;
    lastReportedSelectionKey = key;
    opts.onSelectLines?.(range);
  };

  const applyTargetHighlight = (view: EditorView, start?: number, end?: number, scroll = false) => {
    if (!start || start < 1 || view.state.doc.lines < 1) {
      view.dispatch({ effects: setTargetRangeEffect.of(null) });
      return;
    }
    const clampedStart = Math.max(1, Math.min(start, view.state.doc.lines));
    const clampedEnd = Math.max(clampedStart, Math.min(end ?? clampedStart, view.state.doc.lines));
    const lineObj = view.state.doc.line(clampedStart);
    view.dispatch({
      effects: [
        setTargetRangeEffect.of({ start: clampedStart, end: clampedEnd }),
        ...(scroll ? [EditorView.scrollIntoView(lineObj.from, { y: 'center' })] : []),
      ],
    });
  };

  const applyFlashLines = (view: EditorView, lines?: number[]) => {
    view.dispatch({ effects: setFlashLinesEffect.of(lines?.length ? lines : []) });
  };

  const loadLanguageInto = (path: string, views: EditorView[]) => {
    const token = ++loadToken;
    const kind = resolveEditorLanguage(path);
    if (kind === 'plain') {
      for (const view of views) {
        view.dispatch({ effects: languageComp.reconfigure([]) });
      }
      return;
    }
    void loadEditorLanguageExtension(kind).then(ext => {
      if (destroyed || token !== loadToken) return;
      for (const view of views) {
        if (view.dom.isConnected) {
          view.dispatch({ effects: languageComp.reconfigure(ext) });
        }
      }
    }).catch(() => undefined);
  };

  const buildSharedExtensions = (readOnly: boolean, forModifiedPane: boolean): Extension[] => [
    lineNumbers(forModifiedPane ? {
      domEventHandlers: {
        mousedown(view, line, event) {
          const mouse = event as MouseEvent;
          if (mouse.button !== 0) return false;
          mouse.preventDefault();
          const lineNo = view.state.doc.lineAt(line.from).number;
          const start = mouse.shiftKey && gutterAnchorLine !== null ? Math.min(gutterAnchorLine, lineNo) : lineNo;
          const end = mouse.shiftKey && gutterAnchorLine !== null ? Math.max(gutterAnchorLine, lineNo) : lineNo;
          if (!mouse.shiftKey) gutterAnchorLine = lineNo;
          const startLine = view.state.doc.line(start);
          const endLine = view.state.doc.line(end);
          gutterSelecting = true;
          try {
            view.dispatch({
              selection: { anchor: startLine.from, head: endLine.to },
              effects: setSelectedRangeEffect.of({ start, end }),
            });
          } finally {
            gutterSelecting = false;
          }
          reportSelection({ start, end });
          return true;
        },
      },
    } : undefined),
    foldGutter(),
    bracketMatching(),
    drawSelection(),
    highlightActiveLine(),
    highlightActiveLineGutter(),
    highlightSelectionMatches(),
    search({ top: true }),
    history(),
    targetLineField,
    selectedLinesField,
    flashLinesField,
    languageComp.of([]),
    themeComp.of(createDesignTheme(opts.dark ?? detectDarkTheme())),
    wrapComp.of(opts.lineWrap !== false ? EditorView.lineWrapping : []),
    readOnlyComp.of([EditorState.readOnly.of(readOnly), EditorView.editable.of(!readOnly)]),
    keymap.of([
      {
        key: 'Mod-s',
        run: () => {
          opts.onSave?.();
          return true;
        },
      },
      ...searchKeymap,
      ...historyKeymap,
      ...foldKeymap,
      ...defaultKeymap,
    ]),
    ...(forModifiedPane ? [
      EditorView.updateListener.of(update => {
        if (update.docChanged && !suppressExternalChange) {
          opts.onChange?.(update.state.doc.toString(), {
            canUndo: undoDepth(update.state) > 0,
            canRedo: redoDepth(update.state) > 0,
          });
        }
        if (update.selectionSet && !gutterSelecting && !suppressExternalChange) {
          const main = update.state.selection.main;
          if (main.empty) {
            if (lastReportedSelectionKey) {
              update.view.dispatch({ effects: setSelectedRangeEffect.of(null) });
              reportSelection(null);
            }
          } else {
            const start = update.state.doc.lineAt(main.from).number;
            const end = update.state.doc.lineAt(Math.max(main.from, main.to - 1)).number;
            reportSelection({ start, end });
          }
        }
      }),
    ] : []),
  ];

  const teardownViews = () => {
    singleView?.destroy();
    singleView = null;
    mergeView?.destroy();
    mergeView = null;
    container.innerHTML = '';
  };

  const mount = () => {
    teardownViews();
    gutterAnchorLine = null;
    lastReportedSelectionKey = '';
    languageComp = new Compartment();
    themeComp = new Compartment();
    readOnlyComp = new Compartment();
    wrapComp = new Compartment();
    unifiedComp = new Compartment();

    const wantSplit = opts.diffMode === 'split' && opts.originalDoc !== undefined;
    const wantUnified = opts.diffMode === 'unified' && opts.originalDoc !== undefined;

    if (wantSplit) {
      mergeView = new MergeView({
        a: {
          doc: opts.originalDoc!,
          extensions: buildSharedExtensions(true, false),
        },
        b: {
          doc: opts.doc,
          extensions: buildSharedExtensions(opts.readOnly, true),
        },
        parent: container,
        highlightChanges: true,
        gutter: true,
        collapseUnchanged: { margin: 3, minSize: 4 },
      });
      loadLanguageInto(opts.path, [mergeView.a, mergeView.b]);
      if (opts.targetLine) applyTargetHighlight(mergeView.b, opts.targetLine, opts.targetEndLine, true);
      if (opts.flashLines?.length) applyFlashLines(mergeView.b, opts.flashLines);
    } else {
      singleView = new EditorView({
        state: EditorState.create({
          doc: opts.doc,
          extensions: [
            ...buildSharedExtensions(opts.readOnly, true),
            unifiedComp.of(wantUnified ? unifiedMergeView({
              original: opts.originalDoc!,
              highlightChanges: true,
              gutter: true,
              mergeControls: false,
              collapseUnchanged: { margin: 3, minSize: 4 },
            }) : []),
          ],
        }),
        parent: container,
      });
      loadLanguageInto(opts.path, [singleView]);
      if (opts.targetLine) applyTargetHighlight(singleView, opts.targetLine, opts.targetEndLine, true);
      if (opts.flashLines?.length) applyFlashLines(singleView, opts.flashLines);
    }
  };

  mount();

  return {
    update(patch) {
      if (destroyed) return;
      const prev = opts;
      opts = { ...opts, ...patch };
      const wasSplit = prev.diffMode === 'split' && prev.originalDoc !== undefined;
      const isSplit = opts.diffMode === 'split' && opts.originalDoc !== undefined;
      const unifiedChanged = prev.diffMode !== opts.diffMode || prev.originalDoc !== opts.originalDoc;

      // Split <-> Single 模式切换或 MergeView 原文变化时重建实例
      if (wasSplit !== isSplit || (isSplit && prev.originalDoc !== opts.originalDoc)) {
        mount();
        return;
      }

      const view = activeView();
      if (!view) { mount(); return; }

      const effects: StateEffect<unknown>[] = [];
      if (patch.readOnly !== undefined && patch.readOnly !== prev.readOnly) {
        effects.push(readOnlyComp.reconfigure([EditorState.readOnly.of(opts.readOnly), EditorView.editable.of(!opts.readOnly)]));
      }
      if (patch.lineWrap !== undefined && patch.lineWrap !== prev.lineWrap) {
        effects.push(wrapComp.reconfigure(opts.lineWrap !== false ? EditorView.lineWrapping : []));
      }
      if (patch.dark !== undefined && patch.dark !== prev.dark) {
        const theme = createDesignTheme(opts.dark ?? detectDarkTheme());
        effects.push(themeComp.reconfigure(theme));
        if (mergeView) mergeView.a.dispatch({ effects: themeComp.reconfigure(theme) });
      }
      if (!isSplit && unifiedChanged) {
        const wantUnified = opts.diffMode === 'unified' && opts.originalDoc !== undefined;
        effects.push(unifiedComp.reconfigure(wantUnified ? unifiedMergeView({
          original: opts.originalDoc!,
          highlightChanges: true,
          gutter: true,
          mergeControls: false,
          collapseUnchanged: { margin: 3, minSize: 4 },
        }) : []));
      }
      if (patch.flashLines !== undefined) {
        effects.push(setFlashLinesEffect.of(opts.flashLines?.length ? opts.flashLines : []));
      }
      const docChangedExternally = patch.doc !== undefined && patch.doc !== view.state.doc.toString();
      if (docChangedExternally || effects.length) {
        suppressExternalChange = true;
        try {
          view.dispatch({
            ...(docChangedExternally ? { changes: { from: 0, to: view.state.doc.length, insert: opts.doc } } : {}),
            ...(effects.length ? { effects } : {}),
          });
        } finally {
          suppressExternalChange = false;
        }
      }
      if (patch.path !== undefined && patch.path !== prev.path) {
        loadLanguageInto(opts.path, mergeView ? [mergeView.a, mergeView.b] : [view]);
      }
      if (patch.targetLine !== undefined || patch.targetEndLine !== undefined) {
        applyTargetHighlight(view, opts.targetLine, opts.targetEndLine, true);
      }
    },
    getDoc() {
      return activeView()?.state.doc.toString() ?? opts.doc;
    },
    openSearch() {
      const view = activeView();
      if (view) openSearchPanel(view);
    },
    undo() {
      const view = activeView();
      return view ? undo(view) : false;
    },
    redo() {
      const view = activeView();
      return view ? redo(view) : false;
    },
    canUndo() {
      const view = activeView();
      return view ? undoDepth(view.state) > 0 : false;
    },
    canRedo() {
      const view = activeView();
      return view ? redoDepth(view.state) > 0 : false;
    },
    scrollToLine(line, endLine) {
      const view = activeView();
      if (view) applyTargetHighlight(view, line, endLine, true);
    },
    destroy() {
      if (destroyed) return;
      destroyed = true;
      loadToken++;
      teardownViews();
    },
  };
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

export function defaultFileEditorHostFactory(): FileEditorHostFactory {
  return {
    create(container, options) {
      return isJsdomEnvironment()
        ? createStaticEditorHost(container, options)
        : createCodeMirrorEditorHost(container, options);
    },
  };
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

class DiffHunkWidget extends WidgetType {
  constructor(private readonly header: string) { super(); }
  eq(other: DiffHunkWidget): boolean { return other.header === this.header; }
  toDOM(): HTMLElement {
    const div = document.createElement('div');
    div.className = 'cm-wb-diff-hunk';
    div.textContent = this.header;
    return div;
  }
}

class DiffTextMarker extends GutterMarker {
  constructor(private readonly label: string, private readonly className = '') { super(); }
  eq(other: DiffTextMarker): boolean { return other.label === this.label && other.className === this.className; }
  toDOM(): Node {
    const span = document.createElement('span');
    if (this.className) span.className = this.className;
    span.textContent = this.label;
    return span;
  }
}

const SIGN_ADD_MARKER = new DiffTextMarker('+', 'cm-wb-diff-sign-add');
const SIGN_DEL_MARKER = new DiffTextMarker('−', 'cm-wb-diff-sign-del');

function buildPatchDecorationExtension(parsed: ParsedUnifiedPatch): Extension {
  return StateField.define<DecorationSet>({
    create(state) {
      const ranges: CmRange<Decoration>[] = [];
      for (let idx = 0; idx < parsed.lines.length && idx < state.doc.lines; idx++) {
        const item = parsed.lines[idx];
        const lineObj = state.doc.line(idx + 1);
        if (item.hunkHeader) {
          ranges.push(Decoration.widget({
            widget: new DiffHunkWidget(item.hunkHeader),
            block: true,
            side: -1,
          }).range(lineObj.from));
        }
        if (item.kind === 'add' || item.kind === 'del') {
          ranges.push(Decoration.line({
            class: item.kind === 'add' ? 'cm-wb-diff-add' : 'cm-wb-diff-del',
          }).range(lineObj.from));
          if (item.emphasis) {
            const from = Math.max(0, Math.min(item.emphasis.from, lineObj.length));
            const to = Math.max(from, Math.min(item.emphasis.to, lineObj.length));
            if (to > from) {
              ranges.push(Decoration.mark({
                class: item.kind === 'add' ? 'cm-wb-diff-add-em' : 'cm-wb-diff-del-em',
              }).range(lineObj.from + from, lineObj.from + to));
            }
          }
        }
      }
      return Decoration.set(ranges, true);
    },
    update(decorations) { return decorations; },
    provide: field => EditorView.decorations.from(field),
  });
}

/** Diff Tab 专用的 CodeMirror 6 补丁对比宿主：行内（真实语言高亮 + 双列行号 + 行内词级强调）与分栏（MergeView） */
export function createCodeMirrorPatchDiffHost(container: HTMLElement, initial: PatchDiffMountOptions): PatchDiffHostInstance {
  let opts: PatchDiffMountOptions = { ...initial };
  let destroyed = false;
  let loadToken = 0;

  let singleView: EditorView | null = null;
  let mergeView: MergeView | null = null;
  let languageComp = new Compartment();
  let themeComp = new Compartment();

  const tearDownViews = () => {
    singleView?.destroy();
    singleView = null;
    mergeView?.destroy();
    mergeView = null;
    container.innerHTML = '';
  };

  const loadLanguageInto = (path: string, views: EditorView[]) => {
    const token = ++loadToken;
    const kind = resolveEditorLanguage(path);
    if (kind === 'plain') {
      for (const view of views) {
        view.dispatch({ effects: languageComp.reconfigure([]) });
      }
      return;
    }
    void loadEditorLanguageExtension(kind).then(ext => {
      if (destroyed || token !== loadToken) return;
      for (const view of views) {
        if (view.dom.isConnected) {
          view.dispatch({ effects: languageComp.reconfigure(ext) });
        }
      }
    }).catch(() => undefined);
  };

  const mount = () => {
    tearDownViews();
    if (destroyed) return;
    languageComp = new Compartment();
    themeComp = new Compartment();
    const dark = opts.dark ?? detectDarkTheme();
    const sharedBase: Extension[] = [
      drawSelection(),
      EditorView.lineWrapping,
      EditorState.readOnly.of(true),
      EditorView.editable.of(false),
      languageComp.of([]),
      themeComp.of(createDesignTheme(dark)),
      keymap.of([...searchKeymap, ...defaultKeymap]),
      search({ top: true }),
    ];

    if (opts.viewMode === 'split') {
      const oldNums = opts.parsed.oldLineNumbers;
      const newNums = opts.parsed.newLineNumbers;
      mergeView = new MergeView({
        parent: container,
        a: {
          doc: opts.parsed.oldDoc,
          extensions: [
            lineNumbers({ formatNumber: n => oldNums[n - 1] !== undefined ? String(oldNums[n - 1]) : '' }),
            ...sharedBase,
          ],
        },
        b: {
          doc: opts.parsed.newDoc,
          extensions: [
            lineNumbers({ formatNumber: n => newNums[n - 1] !== undefined ? String(newNums[n - 1]) : '' }),
            ...sharedBase,
          ],
        },
        highlightChanges: true,
        gutter: true,
        collapseUnchanged: { margin: 3, minSize: 6 },
      });
      loadLanguageInto(opts.path, [mergeView.a, mergeView.b]);
      return;
    }

    const lines = opts.parsed.lines;
    singleView = new EditorView({
      parent: container,
      state: EditorState.create({
        doc: opts.parsed.codeDoc,
        extensions: [
          gutter({
            class: 'cm-wb-diff-gutter-old',
            lineMarker(view, line) {
              const idx = view.state.doc.lineAt(line.from).number - 1;
              const num = lines[idx]?.oldLine;
              return num !== undefined ? new DiffTextMarker(String(num)) : null;
            },
          }),
          gutter({
            class: 'cm-wb-diff-gutter-new',
            lineMarker(view, line) {
              const idx = view.state.doc.lineAt(line.from).number - 1;
              const num = lines[idx]?.newLine;
              return num !== undefined ? new DiffTextMarker(String(num)) : null;
            },
          }),
          gutter({
            class: 'cm-wb-diff-gutter-sign',
            lineMarker(view, line) {
              const idx = view.state.doc.lineAt(line.from).number - 1;
              const kind = lines[idx]?.kind;
              if (kind === 'add') return SIGN_ADD_MARKER;
              if (kind === 'del') return SIGN_DEL_MARKER;
              return null;
            },
          }),
          buildPatchDecorationExtension(opts.parsed),
          ...sharedBase,
        ],
      }),
    });
    loadLanguageInto(opts.path, [singleView]);
  };

  mount();

  return {
    update(patch) {
      if (destroyed) return;
      const prev = opts;
      opts = { ...opts, ...patch };
      const structuralChange = patch.parsed !== undefined && patch.parsed !== prev.parsed
        || patch.viewMode !== undefined && patch.viewMode !== prev.viewMode
        || patch.path !== undefined && patch.path !== prev.path;
      if (structuralChange) {
        mount();
        return;
      }
      if (patch.dark !== undefined && patch.dark !== prev.dark) {
        const ext = createDesignTheme(patch.dark);
        const views = mergeView ? [mergeView.a, mergeView.b] : singleView ? [singleView] : [];
        for (const view of views) {
          view.dispatch({ effects: themeComp.reconfigure(ext) });
        }
      }
    },
    destroy() {
      if (destroyed) return;
      destroyed = true;
      loadToken++;
      tearDownViews();
    },
  };
}
