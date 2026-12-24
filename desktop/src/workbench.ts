/**
 * 右侧分屏文件与改动工作台纯状态模型与辅助函数（NX-07 / NX-08）。
 *
 * 保持纯函数与零 DOM 依赖，便于独立单测：
 * - 多 Tab 管理（打开/激活/去重/关闭/切会话隔离）
 * - 分屏宽度比例校验与界面偏好读写（经 credentials.ts 具名偏好存取）
 * - 从 unified diff patch 反向重建文件基线内容（供 @codemirror/merge 展示 ± 显示更改）
 * - 按文件扩展名映射 CodeMirror 懒加载语言标识
 */
import type {
  CockpitItem,
  DelegationMode,
  DelegationDetailResponse,
  DelegationRecord,
  LocalDiffResponse,
  WorktreeFile,
  WorktreeFileReadOnlyReason,
  WorktreeFileWriteConflict,
  WorktreeTreeEntry,
  WorktreeTreeGitStatus,
} from './cockpit.js';
import { loadPreference, savePreference } from './credentials.js';
import type { FileRef } from './links.js';

export const WORKBENCH_AUTOSAVE_DEBOUNCE_MS = 800;
export const WORKBENCH_DEFAULT_WIDTH_PCT = 46;
export const WORKBENCH_MIN_WIDTH_PCT = 28;
export const WORKBENCH_MAX_WIDTH_PCT = 70;
/** 小于该视口宽度时自动临时折叠左侧会话导航，避免挤压对话区 */
export const WORKBENCH_AUTO_COLLAPSE_NAV_PX = 1280;
/** 小于该视口宽度时工作台回退全宽覆盖层（仅极窄窗口兜底） */
export const WORKBENCH_OVERLAY_MAX_PX = 820;

export type WorkbenchDiffViewMode = 'none' | 'unified' | 'split';
export type PatchDiffViewMode = 'unified' | 'split';

export interface WorkbenchDiffTab {
  kind: 'diff';
  id: string;
  round?: number;
  /** 可选：查看指定协作子任务 beforeTree..afterTree 的精确增量 Diff */
  delegationId?: string;
  delegationTitle?: string;
  response?: LocalDiffResponse;
  expanded: boolean;
  loading: boolean;
  /** Diff Tab 视图模式：unified=行内（默认）、split=分栏 */
  viewMode?: PatchDiffViewMode;
  /** 是否收起左侧改动文件栏（分栏对比或窄屏时腾出阅读宽度） */
  filesCollapsed?: boolean;
}

export interface WorkbenchLineRange {
  start: number;
  end: number;
}

export interface WorkbenchFileTab {
  kind: 'file';
  id: string;
  workItemId: string;
  stageId: string;
  attempt: number;
  ref: FileRef;
  result?: WorktreeFile;
  error?: string;
  note?: string;
  rendered: boolean;
  loading: boolean;
  /** `± 显示更改` 模式：none=正常查看、unified=内联对比、split=左右分栏对比 */
  diffMode: WorkbenchDiffViewMode;
  /** 针对当前文件的改动基线内容（由 diff patch 反向还原） */
  originalContent?: string;
  diffPatch?: string;
  diffLoading?: boolean;
  diffNote?: string;
  /** NX-08 轻编辑缓冲与保存状态 */
  draftContent?: string;
  dirty?: boolean;
  saving?: boolean;
  saveError?: string;
  canUndo?: boolean;
  canRedo?: boolean;
  /** 409 乐观锁并发冲突信息 */
  conflict?: WorktreeFileWriteConflict;
  conflictViewingDiff?: boolean;
  /** Agent 在用户存在未保存草稿时修改了磁盘文件 */
  externalUpdatePending?: boolean;
  /** Agent 更新后自动刷新时短暂高亮的 1-based 行号 */
  flashChangedLines?: number[];
  /** 行号选区（用于按意图浮出「引用到对话」） */
  selectedLines?: WorkbenchLineRange | null;
}

export interface WorkbenchDelegationTab extends Pick<DelegationDetailResponse, 'attempts' | 'controls' | 'chainSummary'> {
  detailRevision?: number;
  fetchingRevision?: number;
  page?: 'history' | 'basis' | 'conversation';
  kind: 'delegation';
  id: string;
  delegationId: string;
  childWorkItemId: string;
  childStageId: string;
  parentWorkItemId: string;
  title: string;
  targetAgentId: string;
  targetAgentName?: string;
  targetEngine: string;
  targetModel?: string;
  mode: DelegationMode;
  delegation?: DelegationRecord;
  item?: CockpitItem;
  loading: boolean;
  error?: string;
}

export interface WorkbenchCollabTimelineTab {
  settings?: boolean;
  kind: 'collab_timeline';
  id: string;
  parentWorkItemId: string;
}

export interface WorkbenchNativeSubagentTab {
  kind: 'native_subagent';
  id: string;
  subagentId: string;
  parentWorkItemId: string;
  engine: 'agy' | 'claude-code' | 'codex';
  role: string;
  title: string;
}

/** 只占工作台槽位。地址与原生窗口句柄不随 Tab、会话缓存或草稿存储。 */
export interface WorkbenchPreviewTab {
  kind: 'preview';
  id: string;
}

export type WorkbenchTab = WorkbenchDiffTab | WorkbenchFileTab | WorkbenchDelegationTab | WorkbenchCollabTimelineTab | WorkbenchNativeSubagentTab | WorkbenchPreviewTab;

export interface WorkbenchState {
  open: boolean;
  maximized: boolean;
  tabs: WorkbenchTab[];
  activeTabId: string | null;
}

export function createWorkbenchState(): WorkbenchState {
  return { open: false, maximized: false, tabs: [], activeTabId: null };
}

export function diffTabId(round?: number): string {
  return round === undefined ? 'diff:total' : `diff:round:${round}`;
}

export function delegationDiffTabId(delegationId: string): string {
  return `diff:delegation:${delegationId}`;
}

export function delegationTabId(delegationId: string): string {
  return `delegation:${delegationId}`;
}

export function collabTimelineTabId(): string {
  return 'collab:timeline';
}

export function previewTabId(): string {
  return 'preview';
}

export function nativeSubagentTabId(subagentId: string): string {
  return `native-subagent:${subagentId}`;
}

export function fileTabId(path: string): string {
  return `file:${path.trim() || '.'}`;
}

export function workbenchTabLabel(tab: WorkbenchTab): string {
  if (tab.kind === 'preview') return '预览';
  if (tab.kind === 'diff') {
    if (tab.delegationId) return tab.delegationTitle ? `改动 · ${tab.delegationTitle.slice(0, 14)}` : '子任务改动';
    return tab.round === undefined ? '改动' : `第 ${tab.round} 轮改动`;
  }
  if (tab.kind === 'delegation') {
    const shortTitle = tab.title.length > 16 ? `${tab.title.slice(0, 15)}…` : tab.title;
    const labelAgent = tab.targetAgentName?.trim() || tab.targetAgentId;
    return `${labelAgent} · ${shortTitle}`;
  }
  if (tab.kind === 'collab_timeline') {
    return tab.settings ? '全部设置' : '协作链路';
  }
  if (tab.kind === 'native_subagent') {
    const shortRole = tab.role.length > 18 ? `${tab.role.slice(0, 17)}…` : tab.role;
    return `子智能体 · ${shortRole}`;
  }
  const path = tab.result?.path ?? tab.ref.path;
  if (!path || path === '.') return 'worktree';
  const clean = path.replace(/\/+$/, '');
  const idx = clean.lastIndexOf('/');
  return idx >= 0 ? clean.slice(idx + 1) || clean : clean;
}

export function workbenchTabTitle(tab: WorkbenchTab): string {
  if (tab.kind === 'preview') return '预览控制';
  if (tab.kind === 'diff') {
    if (tab.delegationId) return `子任务「${tab.delegationTitle ?? tab.delegationId}」工作区增量改动`;
    return tab.round === undefined ? '起点至当前的改动' : `第 ${tab.round} 轮的改动`;
  }
  if (tab.kind === 'delegation') {
    const labelAgent = tab.targetAgentName?.trim() || tab.targetAgentId;
    return `${labelAgent}（${tab.mode === 'write' ? '可写' : '只读'}）· ${tab.title}`;
  }
  if (tab.kind === 'collab_timeline') {
    return tab.settings ? '自主协作 · 全部设置' : '当前会话协作链路与复盘';
  }
  if (tab.kind === 'native_subagent') {
    return `${tab.role} · ${tab.title}`;
  }
  return tab.result?.path ?? tab.ref.path;
}

export function activeWorkbenchTab(state: WorkbenchState): WorkbenchTab | undefined {
  if (!state.open || !state.activeTabId) return undefined;
  return state.tabs.find(tab => tab.id === state.activeTabId);
}

/** 打开或更新一个 Tab 并设为激活（保持已有 Tab 顺序，最多保留 12 个防止无限堆积） */
export function upsertWorkbenchTab(state: WorkbenchState, tab: WorkbenchTab, maxTabs = 12): WorkbenchState {
  const existingIdx = state.tabs.findIndex(candidate => candidate.id === tab.id);
  let tabs: WorkbenchTab[];
  if (existingIdx >= 0) {
    tabs = state.tabs.map((candidate, idx) => idx === existingIdx ? tab : candidate);
  } else {
    tabs = [...state.tabs, tab];
    if (tabs.length > maxTabs) {
      let overflow = tabs.length - maxTabs;
      const kept: WorkbenchTab[] = [];
      for (const candidate of tabs) {
        if (overflow > 0 && candidate.id !== tab.id && !isFileTabDirty(candidate)) {
          overflow--;
          continue;
        }
        kept.push(candidate);
      }
      tabs = kept;
    }
  }
  return {
    ...state,
    open: true,
    tabs,
    activeTabId: tab.id,
  };
}

/** 关闭指定 Tab；若关闭的是当前激活 Tab，则自动切到相邻 Tab，无剩余 Tab 时关闭工作台 */
export function closeWorkbenchTab(state: WorkbenchState, tabId: string): WorkbenchState {
  const idx = state.tabs.findIndex(tab => tab.id === tabId);
  if (idx < 0) return state;
  const tabs = state.tabs.filter(tab => tab.id !== tabId);
  if (!tabs.length) {
    return { open: false, maximized: false, tabs: [], activeTabId: null };
  }
  const activeTabId = state.activeTabId === tabId
    ? tabs[Math.min(idx, tabs.length - 1)].id
    : state.activeTabId;
  return { ...state, tabs, activeTabId };
}

export function clampWorkbenchWidthPct(raw: number): number {
  if (!Number.isFinite(raw)) return WORKBENCH_DEFAULT_WIDTH_PCT;
  return Math.max(WORKBENCH_MIN_WIDTH_PCT, Math.min(WORKBENCH_MAX_WIDTH_PCT, Math.round(raw * 10) / 10));
}

export function loadWorkbenchWidthPct(): number {
  const raw = loadPreference<number>('workbenchWidthPct', WORKBENCH_DEFAULT_WIDTH_PCT);
  return clampWorkbenchWidthPct(Number(raw));
}

export function saveWorkbenchWidthPct(pct: number): number {
  const clamped = clampWorkbenchWidthPct(pct);
  savePreference('workbenchWidthPct', clamped);
  return clamped;
}

export function loadWorkbenchAutoSave(): boolean {
  return loadPreference<boolean>('workbenchAutoSave', false) === true;
}

export function saveWorkbenchAutoSave(enabled: boolean): boolean {
  savePreference('workbenchAutoSave', enabled);
  return enabled;
}

export function loadWorkbenchTreeOpen(): boolean {
  return loadPreference<boolean>('workbenchTreeOpen', false) === true;
}

export function saveWorkbenchTreeOpen(open: boolean): boolean {
  savePreference('workbenchTreeOpen', open);
  return open;
}

export function isFileTabDirty(tab: WorkbenchTab): boolean {
  return tab.kind === 'file' && Boolean(tab.dirty);
}

export function dirtyFileTabs(state: WorkbenchState): WorkbenchFileTab[] {
  return state.tabs.filter((tab): tab is WorkbenchFileTab => tab.kind === 'file' && Boolean(tab.dirty));
}

export function readOnlyReasonMessage(reason?: WorktreeFileReadOnlyReason, sessionRunning = false): string | undefined {
  if (sessionRunning || reason === 'running') return 'Agent 正在运行当前轮次，暂时只读（结束后自动恢复编辑）';
  switch (reason) {
    case 'unloaded': return '工作区已释放磁盘，当前为只读快照';
    case 'archived': return '会话已归档，文件只读';
    case 'accepted': return '会话已验收，文件只读';
    case 'elsewhere': return '会话正在别处继续，文件只读';
    case 'truncated': return '文件超过 1 MB，仅支持只读预览';
    case 'git_internal': return '.git 内部元数据受保护，只读';
    case 'binary': return '二进制文件不可在线编辑';
    default: return undefined;
  }
}

export interface WorkbenchTreeNode {
  path: string;
  name: string;
  type: 'file' | 'directory';
  size?: number;
  gitStatus?: WorktreeTreeGitStatus;
  depth: number;
  children: WorkbenchTreeNode[];
  changedInside: boolean;
}

/** 将后端扁平路径条目整理为嵌套目录树（目录优先、字典序，向上传播变更标记） */
export function buildWorkbenchTree(entries: readonly WorktreeTreeEntry[]): WorkbenchTreeNode[] {
  const roots: WorkbenchTreeNode[] = [];
  const dirMap = new Map<string, WorkbenchTreeNode>();

  const ensureDir = (dirPath: string): WorkbenchTreeNode => {
    const existing = dirMap.get(dirPath);
    if (existing) return existing;
    const parts = dirPath.split('/');
    const name = parts[parts.length - 1] || dirPath;
    const depth = parts.length - 1;
    const node: WorkbenchTreeNode = {
      path: dirPath,
      name,
      type: 'directory',
      depth,
      children: [],
      changedInside: false,
    };
    dirMap.set(dirPath, node);
    if (parts.length === 1) {
      roots.push(node);
    } else {
      const parent = ensureDir(parts.slice(0, -1).join('/'));
      parent.children.push(node);
    }
    return node;
  };

  for (const entry of entries) {
    const cleanPath = entry.path.replace(/^\/+|\/+$/g, '');
    if (!cleanPath || cleanPath === '.') continue;
    if (entry.type === 'directory') {
      const dir = ensureDir(cleanPath);
      if (entry.gitStatus) {
        dir.gitStatus = entry.gitStatus;
        dir.changedInside = true;
      }
      continue;
    }
    const parts = cleanPath.split('/');
    const node: WorkbenchTreeNode = {
      path: cleanPath,
      name: entry.name || parts[parts.length - 1],
      type: 'file',
      ...(entry.size !== undefined ? { size: entry.size } : {}),
      ...(entry.gitStatus ? { gitStatus: entry.gitStatus } : {}),
      depth: parts.length - 1,
      children: [],
      changedInside: Boolean(entry.gitStatus),
    };
    if (parts.length === 1) {
      roots.push(node);
    } else {
      const parent = ensureDir(parts.slice(0, -1).join('/'));
      parent.children.push(node);
    }
  }

  const finalize = (list: WorkbenchTreeNode[]): boolean => {
    list.sort((a, b) => {
      if (a.type !== b.type) return a.type === 'directory' ? -1 : 1;
      return a.name.localeCompare(b.name);
    });
    let anyChanged = false;
    for (const node of list) {
      if (node.type === 'directory') {
        const childChanged = finalize(node.children);
        node.changedInside = node.changedInside || childChanged;
      }
      if (node.changedInside || node.gitStatus) anyChanged = true;
    }
    return anyChanged;
  };
  finalize(roots);
  return roots;
}

/** 结合目录折叠状态生成当前可见扁平节点列表（筛选或仅看改动时自动展开全部目录） */
export function flattenVisibleTreeNodes(
  nodes: readonly WorkbenchTreeNode[],
  collapsedDirs: ReadonlySet<string>,
  forceExpandAll = false,
): WorkbenchTreeNode[] {
  const out: WorkbenchTreeNode[] = [];
  const walk = (list: readonly WorkbenchTreeNode[]) => {
    for (const node of list) {
      out.push(node);
      if (node.type === 'directory' && (forceExpandAll || !collapsedDirs.has(node.path))) {
        walk(node.children);
      }
    }
  };
  walk(nodes);
  return out;
}

/** 格式化为标准文件行号引用胶囊：`@src/a.ts:L12` 或 `@src/a.ts:L12-L28` */
export function formatFileLineQuote(filePath: string, start: number, end?: number): string {
  const clean = filePath.trim().replace(/^\.\//, '');
  const s = Math.max(1, Math.floor(start));
  const e = end !== undefined ? Math.max(s, Math.floor(end)) : s;
  return e > s ? `@${clean}:L${s}-L${e}` : `@${clean}:L${s}`;
}

/** 将引用胶囊插入对话草稿的光标/末尾位置，自动处理前后空格避免与正文粘连 */
export function insertQuoteIntoText(
  current: string,
  quote: string,
  selection?: { start: number; end: number },
): { text: string; cursor: number } {
  const start = selection ? Math.max(0, Math.min(selection.start, current.length)) : current.length;
  const end = selection ? Math.max(start, Math.min(selection.end, current.length)) : current.length;
  const before = current.slice(0, start);
  const after = current.slice(end);
  const needLeadingSpace = before.length > 0 && !/\s$/.test(before);
  const needTrailingSpace = after.length === 0 || !/^\s/.test(after);
  const inserted = `${needLeadingSpace ? ' ' : ''}${quote}${needTrailingSpace ? ' ' : ''}`;
  return {
    text: `${before}${inserted}${after}`,
    cursor: before.length + inserted.length,
  };
}

/** 计算新文件内容相对旧内容发生变化的 1-based 行号（供 Agent 热刷新短暂高亮，最多返回 200 行） */
export function computeChangedLines(previous: string, next: string, maxLines = 200): number[] {
  if (previous === next) return [];
  const prevLines = previous.replace(/\r\n/g, '\n').split('\n');
  const nextLines = next.replace(/\r\n/g, '\n').split('\n');
  let prefix = 0;
  while (prefix < prevLines.length && prefix < nextLines.length && prevLines[prefix] === nextLines[prefix]) {
    prefix++;
  }
  let suffix = 0;
  while (
    suffix < prevLines.length - prefix
    && suffix < nextLines.length - prefix
    && prevLines[prevLines.length - 1 - suffix] === nextLines[nextLines.length - 1 - suffix]
  ) {
    suffix++;
  }
  const changedStart = prefix;
  const changedEnd = Math.max(changedStart, nextLines.length - suffix);
  const lines: number[] = [];
  if (changedStart === changedEnd && nextLines.length > 0) {
    // 纯删除：高亮删除点附近的下一行或最后一行
    lines.push(Math.min(changedStart + 1, nextLines.length));
    return lines;
  }
  for (let i = changedStart; i < changedEnd && lines.length < maxLines; i++) {
    lines.push(i + 1);
  }
  return lines;
}

export type EditorLanguageKind =
  | 'typescript'
  | 'tsx'
  | 'javascript'
  | 'jsx'
  | 'json'
  | 'markdown'
  | 'css'
  | 'html'
  | 'rust'
  | 'python'
  | 'yaml'
  | 'sql'
  | 'plain';

export function resolveEditorLanguage(filePath: string): EditorLanguageKind {
  const lower = filePath.trim().toLowerCase();
  const base = lower.includes('/') ? lower.slice(lower.lastIndexOf('/') + 1) : lower;
  const dot = base.lastIndexOf('.');
  const ext = dot >= 0 ? base.slice(dot + 1) : '';
  switch (ext) {
    case 'ts':
    case 'mts':
    case 'cts':
      return 'typescript';
    case 'tsx':
      return 'tsx';
    case 'js':
    case 'mjs':
    case 'cjs':
      return 'javascript';
    case 'jsx':
      return 'jsx';
    case 'json':
    case 'jsonc':
      return 'json';
    case 'md':
    case 'markdown':
    case 'mdx':
      return 'markdown';
    case 'css':
    case 'scss':
    case 'less':
      return 'css';
    case 'html':
    case 'htm':
    case 'xml':
    case 'svg':
      return 'html';
    case 'rs':
      return 'rust';
    case 'py':
    case 'pyi':
      return 'python';
    case 'yml':
    case 'yaml':
      return 'yaml';
    case 'sql':
      return 'sql';
    default:
      return 'plain';
  }
}

/**
 * 从当前文件内容与 unified diff patch 反向重建修改前的基线内容（供 @codemirror/merge 展示内联/分栏对比）。
 * 无法安全还原（如 patch 截断、二进制或 hunk 错位）时返回 undefined，调用方优雅回退到 patch 视图。
 */
export function reconstructOriginalFromPatch(currentContent: string, unifiedPatch: string): string | undefined {
  if (!unifiedPatch.trim()) return currentContent;
  const patchLines = unifiedPatch.replace(/\r\n/g, '\n').split('\n');
  if (patchLines.some(line => line.startsWith('Binary files ') || line.startsWith('GIT binary patch'))) {
    return undefined;
  }

  interface ParsedHunk {
    oldStart: number;
    oldCount: number;
    newStart: number;
    newCount: number;
    lines: string[];
  }
  const hunks: ParsedHunk[] = [];
  let current: ParsedHunk | null = null;
  let isNewFile = false;

  for (const line of patchLines) {
    if (line.startsWith('--- /dev/null')) isNewFile = true;
    const header = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line);
    if (header) {
      current = {
        oldStart: Number(header[1]),
        oldCount: header[2] !== undefined ? Number(header[2]) : 1,
        newStart: Number(header[3]),
        newCount: header[4] !== undefined ? Number(header[4]) : 1,
        lines: [],
      };
      hunks.push(current);
      continue;
    }
    if (!current) continue;
    if (line.startsWith('diff --git ') || line.startsWith('--- ') || line.startsWith('+++ ')) {
      current = null;
      continue;
    }
    if (line.startsWith('+') || line.startsWith('-') || line.startsWith(' ') || line.startsWith('\\')) {
      current.lines.push(line);
    }
  }

  if (isNewFile) return '';
  if (!hunks.length) return undefined;

  const hadTrailingNewline = currentContent.endsWith('\n');
  const normalizedCurrent = currentContent.replace(/\r\n/g, '\n');
  const newLines = normalizedCurrent === ''
    ? []
    : (hadTrailingNewline ? normalizedCurrent.slice(0, -1) : normalizedCurrent).split('\n');

  const oldLines: string[] = [];
  let newCursor = 0; // 0-based index into newLines

  for (const hunk of hunks) {
    const targetNewIdx = hunk.newCount === 0 ? hunk.newStart : Math.max(0, hunk.newStart - 1);
    if (targetNewIdx < newCursor || targetNewIdx > newLines.length) return undefined;
    // Copy unchanged lines before this hunk
    while (newCursor < targetNewIdx) {
      oldLines.push(newLines[newCursor++]);
    }
    for (const raw of hunk.lines) {
      if (raw.startsWith('\\')) continue; // "\ No newline at end of file"
      const prefix = raw[0];
      const text = raw.slice(1);
      if (prefix === ' ') {
        if (newCursor >= newLines.length || newLines[newCursor] !== text) return undefined;
        oldLines.push(text);
        newCursor++;
      } else if (prefix === '+') {
        if (newCursor >= newLines.length || newLines[newCursor] !== text) return undefined;
        newCursor++;
      } else if (prefix === '-') {
        oldLines.push(text);
      }
    }
  }
  while (newCursor < newLines.length) {
    oldLines.push(newLines[newCursor++]);
  }
  if (!oldLines.length) return '';
  return oldLines.join('\n') + (hadTrailingNewline ? '\n' : '');
}

export interface InlineDiffSpan {
  from: number;
  to: number;
}

/** 计算一对删/增行的行内差异字符区间（公共前后缀法，O(n) 且零外部依赖） */
export function computeInlineDiffRanges(
  oldText: string,
  newText: string,
): { oldSpan?: InlineDiffSpan; newSpan?: InlineDiffSpan } {
  if (oldText === newText) return {};
  let prefix = 0;
  const maxPrefix = Math.min(oldText.length, newText.length);
  while (prefix < maxPrefix && oldText.charCodeAt(prefix) === newText.charCodeAt(prefix)) {
    prefix++;
  }
  let suffix = 0;
  const maxSuffix = Math.min(oldText.length - prefix, newText.length - prefix);
  while (
    suffix < maxSuffix
    && oldText.charCodeAt(oldText.length - 1 - suffix) === newText.charCodeAt(newText.length - 1 - suffix)
  ) {
    suffix++;
  }
  const oldEnd = oldText.length - suffix;
  const newEnd = newText.length - suffix;
  // 若几乎整行变化（无公共前后缀或超过 88% 变化），行级底色已足够清晰，不加刺眼块状强调
  const shared = prefix + suffix;
  if (shared === 0 && (oldText.length > 0 && newText.length > 0)) return {};
  const oldSpan = oldEnd > prefix && (oldEnd - prefix) < oldText.length * 0.9 ? { from: prefix, to: oldEnd } : undefined;
  const newSpan = newEnd > prefix && (newEnd - prefix) < newText.length * 0.9 ? { from: prefix, to: newEnd } : undefined;
  return { ...(oldSpan ? { oldSpan } : {}), ...(newSpan ? { newSpan } : {}) };
}

export interface ParsedPatchLine {
  kind: 'context' | 'add' | 'del';
  oldLine?: number;
  newLine?: number;
  text: string;
  /** 若该行是某个 hunk 的首行，记录 @@ 标题供块级装饰展示 */
  hunkHeader?: string;
  /** 配对删/增行的行内差异强调区间 */
  emphasis?: InlineDiffSpan;
}

export interface ParsedUnifiedPatch {
  hasHunks: boolean;
  lines: ParsedPatchLine[];
  /** 去掉 diff 前缀后的纯代码文本，直接送入 CodeMirror 6 做语言语法高亮 */
  codeDoc: string;
  /** 分栏（MergeView）旧侧纯文本与对应旧行号表（1-based index） */
  oldDoc: string;
  oldLineNumbers: Array<number | undefined>;
  /** 分栏（MergeView）新侧纯文本与对应新行号表（1-based index） */
  newDoc: string;
  newLineNumbers: Array<number | undefined>;
}

/**
 * 解析 git unified diff patch 为结构化行与双侧文档：
 * - 供 CodeMirror 6 行内 Diff（真实语言语法高亮 + 双列行号 + 行内词级强调）与分栏 MergeView 共用；
 * - 无 @@ hunk（如空文件、仅改权限或二进制摘要）时返回 `hasHunks: false`，由调用方优雅回退。
 */
export function parseUnifiedPatch(patch: string): ParsedUnifiedPatch {
  const empty: ParsedUnifiedPatch = {
    hasHunks: false,
    lines: [],
    codeDoc: '',
    oldDoc: '',
    oldLineNumbers: [],
    newDoc: '',
    newLineNumbers: [],
  };
  if (!patch) return empty;
  const rawLines = patch.replace(/\r\n/g, '\n').split('\n');
  // 去掉末尾 split 产生的最后一个空串
  if (rawLines.length > 0 && rawLines[rawLines.length - 1] === '') rawLines.pop();

  const parsed: ParsedPatchLine[] = [];
  const oldLines: string[] = [];
  const oldLineNumbers: Array<number | undefined> = [];
  const newLines: string[] = [];
  const newLineNumbers: Array<number | undefined> = [];

  let inHunk = false;
  let hasHunks = false;
  let oldCursor = 0;
  let newCursor = 0;
  let pendingHunkHeader: string | undefined;

  for (const raw of rawLines) {
    const hunkMatch = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@(.*)$/.exec(raw);
    if (hunkMatch) {
      hasHunks = true;
      inHunk = true;
      oldCursor = Number(hunkMatch[1]);
      newCursor = Number(hunkMatch[2]);
      pendingHunkHeader = raw.trimEnd();
      continue;
    }
    if (!inHunk) continue;
    if (raw.startsWith('diff --git ') || raw.startsWith('--- ') || raw.startsWith('+++ ')) {
      inHunk = false;
      pendingHunkHeader = undefined;
      continue;
    }
    if (raw.startsWith('\\')) continue; // "\ No newline at end of file"

    const prefix = raw[0];
    const text = raw.slice(1);
    if (prefix === ' ' || raw === '') {
      const content = prefix === ' ' ? text : '';
      parsed.push({
        kind: 'context',
        oldLine: oldCursor,
        newLine: newCursor,
        text: content,
        ...(pendingHunkHeader ? { hunkHeader: pendingHunkHeader } : {}),
      });
      oldLines.push(content);
      oldLineNumbers.push(oldCursor);
      newLines.push(content);
      newLineNumbers.push(newCursor);
      oldCursor++;
      newCursor++;
      pendingHunkHeader = undefined;
    } else if (prefix === '-') {
      parsed.push({
        kind: 'del',
        oldLine: oldCursor,
        text,
        ...(pendingHunkHeader ? { hunkHeader: pendingHunkHeader } : {}),
      });
      oldLines.push(text);
      oldLineNumbers.push(oldCursor);
      oldCursor++;
      pendingHunkHeader = undefined;
    } else if (prefix === '+') {
      parsed.push({
        kind: 'add',
        newLine: newCursor,
        text,
        ...(pendingHunkHeader ? { hunkHeader: pendingHunkHeader } : {}),
      });
      newLines.push(text);
      newLineNumbers.push(newCursor);
      newCursor++;
      pendingHunkHeader = undefined;
    }
  }

  if (!hasHunks || !parsed.length) return empty;

  // 为紧邻的连续删除块与新增块计算行内字符级强调
  let idx = 0;
  while (idx < parsed.length) {
    if (parsed[idx].kind !== 'del') { idx++; continue; }
    const delStart = idx;
    while (idx < parsed.length && parsed[idx].kind === 'del' && (idx === delStart || !parsed[idx].hunkHeader)) idx++;
    const delEnd = idx;
    const addStart = idx;
    while (idx < parsed.length && parsed[idx].kind === 'add' && !parsed[idx].hunkHeader) idx++;
    const addEnd = idx;
    const pairCount = Math.min(delEnd - delStart, addEnd - addStart);
    for (let k = 0; k < pairCount; k++) {
      const delItem = parsed[delStart + k];
      const addItem = parsed[addStart + k];
      const { oldSpan, newSpan } = computeInlineDiffRanges(delItem.text, addItem.text);
      if (oldSpan) delItem.emphasis = oldSpan;
      if (newSpan) addItem.emphasis = newSpan;
    }
  }

  return {
    hasHunks: true,
    lines: parsed,
    codeDoc: parsed.map(item => item.text).join('\n'),
    oldDoc: oldLines.join('\n'),
    oldLineNumbers,
    newDoc: newLines.join('\n'),
    newLineNumbers,
  };
}
