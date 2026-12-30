/**
 * 驾驶舱统一 `/` 补全浮层、二级子菜单与输入框内联 Skill 高亮控制器。
 * 复用在新建会话与进行中会话两个输入框，保持 CockpitApp 职责聚焦。
 */
import type { CoreClient } from '../api.js';
import type { CockpitSlashCatalog, SessionModelOption, SkillEngine, SlashSkillItem } from '../cockpit.js';
import {
  detectSlashTrigger,
  engineSkillDisplayName,
  loadRecentModels,
  loadRecentSlashKeys,
  recordRecentModel,
  recordRecentSlashKey,
  type SlashSubmenuKind,
  type SlashTriggerMatch,
} from '../slash.js';
import type { UnifiedPermissionMode } from '../types.js';
import {
  getComposerSelection,
  isComposerDisabled,
  readComposerValue,
  reconcileComposerTokens,
  recordComposerUndo,
  setComposerSelection,
  setComposerValue,
} from './composer-editor.js';
import { buildSlashPopoverView, type SlashFlatRow } from './slash-popover.js';
import { applyFixedViewportCoords } from './popover-position.js';

export interface SlashCapabilities {
  agentId: string;
  engine: SkillEngine;
  stageId?: string;
  attempt?: number;
  workItemId?: string;
  projectId?: string;
  running: boolean;
  canEditModel: boolean;
  canEditEffort: boolean;
  canEditPermission: boolean;
  allowCustomModel: boolean;
  modelDisabledReason?: string;
  effortDisabledReason?: string;
  selectedModel: string;
  modelOptions: readonly SessionModelOption[];
  effortLevels: readonly string[];
  activeEffort: string;
  defaultEffort?: string;
  selectedPermissionMode: UnifiedPermissionMode;
  appliesNextTurn?: boolean;
}

export interface SlashControllerHost {
  readonly root: HTMLElement;
  readonly client: CoreClient;
  readonly signal: AbortSignal;
  isOnline(): boolean;
  isComposing?(): boolean;
  capabilities(scope: 'new' | 'session'): SlashCapabilities;
  readDraft(scope: 'new' | 'session'): string;
  writeDraft(scope: 'new' | 'session', value: string): void;
  closeCompetingPopovers(): void;
  selectModelFromSlash(scope: 'new' | 'session', value: string): Promise<boolean>;
  openCustomModel(scope: 'new' | 'session'): void;
  selectEffortFromSlash(scope: 'new' | 'session', level: string): void;
  selectPermissionModeFromSlash(scope: 'new' | 'session', mode: UnifiedPermissionMode): void;
  runMaintenanceCommand(commandName: string): void;
}

interface ActiveSlashPopover {
  scope: 'new' | 'session';
  workItemId?: string;
  agentId: string;
  engine: SkillEngine;
  trigger: SlashTriggerMatch;
  submenu: SlashSubmenuKind | null;
  submenuFilter: string;
  activeIndex: number;
  rows: SlashFlatRow[];
  pendingModelForEffort?: string;
}

export class SlashController {
  private readonly catalogs = new Map<string, CockpitSlashCatalog>();
  private readonly loading = new Map<string, Promise<CockpitSlashCatalog | undefined>>();
  /** 技能目录版本变化后标记为过期的目录：仍给输入框和浮层使用，下次预取时在后台换成新目录 */
  private readonly stale = new Set<string>();
  /** 清空或标记过期时递增；在途请求返回时代际对不上就丢弃，避免旧目录写回 */
  private generation = 0;
  private popover: ActiveSlashPopover | null = null;

  constructor(private readonly host: SlashControllerHost) {}

  get isOpen(): boolean {
    return this.popover !== null;
  }

  clearCache(): void {
    this.generation++;
    this.catalogs.clear();
    this.stale.clear();
    this.loading.clear();
  }

  /**
   * 核心报告技能目录有变化：不清空（输入框里已插入的技能标记要靠目录识别，清空会被降级成纯文本），
   * 只标记过期，下次预取或解析时重拉，取回后再替换。
   */
  markStale(): void {
    this.generation++;
    for (const key of this.catalogs.keys()) this.stale.add(key);
    this.loading.clear();
  }

  private catalogKey(scope: 'new' | 'session', agentId: string, projectId?: string, stageId?: string, attempt?: number): string {
    return scope === 'new'
      ? `new:${agentId}:${projectId ?? ''}`
      : `session:${agentId}:${stageId ?? ''}:${attempt ?? 0}`;
  }

  cachedCatalog(scope: 'new' | 'session', agentId: string, projectId?: string, stageId?: string, attempt?: number): CockpitSlashCatalog | undefined {
    return this.catalogs.get(this.catalogKey(scope, agentId, projectId, stageId, attempt));
  }

  skillsForScope(scope: 'new' | 'session'): readonly SlashSkillItem[] {
    const caps = this.host.capabilities(scope);
    if (!caps.agentId) return [];
    return this.cachedCatalog(scope, caps.agentId, caps.projectId, caps.stageId, caps.attempt)?.skills ?? [];
  }

  async resolveCatalog(scope: 'new' | 'session', agentId: string, projectId?: string, stageId?: string, attempt?: number): Promise<CockpitSlashCatalog | undefined> {
    const key = this.catalogKey(scope, agentId, projectId, stageId, attempt);
    const cached = this.catalogs.get(key);
    if (cached && !this.stale.has(key)) return cached;
    if (!this.host.isOnline() || !agentId || typeof this.host.client.cockpitSlashCatalog !== 'function') return cached;
    const active = this.loading.get(key);
    if (active) return active;
    const generation = this.generation;
    const request = (async () => {
      try {
        const catalog = await this.host.client.cockpitSlashCatalog({ agentId, scope, ...(stageId ? { stageId } : {}), ...(projectId ? { projectId } : {}) });
        if (this.host.signal.aborted) return undefined;
        if (generation !== this.generation) return this.catalogs.get(key);
        this.catalogs.set(key, catalog);
        this.stale.delete(key);
        return catalog;
      } catch {
        // 重拉失败时仍由核心发送时按最新目录校验所选技能。
        return this.catalogs.get(key);
      }
    })();
    this.loading.set(key, request);
    try { return await request; }
    finally { if (this.loading.get(key) === request) this.loading.delete(key); }
  }

  prefetch(scope: 'new' | 'session'): void {
    if (!this.host.isOnline() || typeof this.host.client.cockpitSlashCatalog !== 'function') return;
    const caps = this.host.capabilities(scope);
    if (!caps.agentId) return;
    const key = this.catalogKey(scope, caps.agentId, caps.projectId, caps.stageId, caps.attempt);
    if ((this.catalogs.has(key) && !this.stale.has(key)) || this.loading.has(key)) return;
    const generation = this.generation;
    void this.resolveCatalog(scope, caps.agentId, caps.projectId, caps.stageId, caps.attempt).then(catalog => {
      if (!catalog || this.host.signal.aborted || generation !== this.generation) return;
      const now = this.host.capabilities(scope);
      if (this.catalogKey(scope, now.agentId, now.projectId, now.stageId, now.attempt) !== key) return;
      this.syncComposerTokens(scope, { forceAll: !this.isOpen });
      if (this.popover?.scope === scope && this.popover.agentId === caps.agentId) this.renderPopover();
    });
  }

  activeEditor(scope: 'new' | 'session'): HTMLElement | null {
    return scope === 'new'
      ? this.host.root.querySelector<HTMLElement>('[data-session-new] [data-composer-editor="new"]')
      : this.host.root.querySelector<HTMLElement>('[data-session-compose] [data-composer-editor="session"]');
  }

  activeTextarea(scope: 'new' | 'session'): HTMLTextAreaElement | null {
    return scope === 'new'
      ? this.host.root.querySelector<HTMLTextAreaElement>('[data-session-new] textarea[name="goal"]')
      : this.host.root.querySelector<HTMLTextAreaElement>('[data-session-compose] textarea[name="input"]');
  }

  syncComposerTokens(scope: 'new' | 'session', options?: { forceAll?: boolean; allowTokenSpacing?: boolean }): void {
    if (this.host.isComposing?.()) return;
    const editor = this.activeEditor(scope);
    if (!editor) return;
    const skills = this.skillsForScope(scope);
    const focused = editor.ownerDocument.activeElement === editor;
    reconcileComposerTokens(editor, skills, {
      forceAll: options?.forceAll ?? !focused,
      allowTokenSpacing: options?.allowTokenSpacing,
    });
  }

  close(): void {
    if (!this.popover) return;
    const prevScope = this.popover.scope;
    this.popover = null;
    const el = this.host.root.querySelector<HTMLElement>('[data-slash-popover]');
    if (el) { el.hidden = true; el.innerHTML = ''; }
    const editor = this.activeEditor(prevScope);
    if (editor && editor.ownerDocument.activeElement !== editor) {
      this.syncComposerTokens(prevScope, { forceAll: true });
    }
  }

  updateFromEditor(
    editor: HTMLElement,
    scope: 'new' | 'session',
    options?: { forceAll?: boolean; allowTokenSpacing?: boolean; skills?: readonly SlashSkillItem[] },
  ): { value: string; selection?: { start: number; end: number } } {
    const skills = options?.skills ?? this.skillsForScope(scope);
    reconcileComposerTokens(editor, skills, {
      forceAll: options?.forceAll ?? false,
      allowTokenSpacing: options?.allowTokenSpacing,
    });
    const value = readComposerValue(editor);
    this.host.writeDraft(scope, value);

    if (isComposerDisabled(editor) || !this.host.isOnline()) {
      this.close();
      return { value };
    }
    // 普通输入不含合法触发前缀（行首或空白后的 `/`）且浮层未开时跳过 Selection/Range DOM 遍历
    if (!this.popover && (!value.includes('/') || !/(?:^|\s)\//.test(value))) {
      return { value };
    }
    const sel = getComposerSelection(editor);
    const trigger = detectSlashTrigger(value, sel.end);
    if (!trigger) {
      this.close();
      return { value, selection: sel };
    }
    const caps = this.host.capabilities(scope);
    if (!caps.agentId) {
      this.close();
      return { value, selection: sel };
    }
    this.host.closeCompetingPopovers();
    this.prefetch(scope);

    let submenu: SlashSubmenuKind | null = null;
    let submenuFilter = '';
    if (trigger.directSubmenu) {
      const kind = trigger.directSubmenu.kind;
      const allowed = (kind === 'model' && caps.canEditModel)
        || (kind === 'effort' && caps.canEditEffort)
        || (kind === 'mode' && caps.canEditPermission);
      if (allowed) {
        submenu = kind;
        submenuFilter = trigger.directSubmenu.filter;
      }
    } else if (
      this.popover
      && this.popover.scope === scope
      && this.popover.trigger.start === trigger.start
      && this.popover.trigger.rawQuery === trigger.rawQuery
    ) {
      submenu = this.popover.submenu;
      submenuFilter = this.popover.submenuFilter;
    }

    const sameQuery = this.popover
      && this.popover.scope === scope
      && this.popover.submenu === submenu
      && this.popover.submenuFilter === submenuFilter
      && this.popover.trigger.rawQuery === trigger.rawQuery;

    this.popover = {
      scope,
      workItemId: caps.workItemId,
      agentId: caps.agentId,
      engine: caps.engine,
      trigger,
      submenu,
      submenuFilter,
      activeIndex: sameQuery ? this.popover!.activeIndex : 0,
      rows: [],
      pendingModelForEffort: sameQuery ? this.popover!.pendingModelForEffort : undefined,
    };
    this.renderPopover(editor);
    return { value, selection: sel };
  }

  /** 兼容从隐藏镜像 <textarea> 直接派发 input 事件（如附件测试或外部表单写入） */
  syncFromMirrorTextarea(textarea: HTMLTextAreaElement, scope: 'new' | 'session'): void {
    const editor = this.activeEditor(scope);
    if (!editor) return;
    const cursor = textarea.selectionStart ?? textarea.value.length;
    setComposerValue(editor, textarea.value, this.skillsForScope(scope), { cursor, forceAll: false });
    this.updateFromEditor(editor, scope, { forceAll: false });
  }

  renderPopover(field?: HTMLElement | null): void {
    const popoverEl = this.host.root.querySelector<HTMLElement>('[data-slash-popover]');
    const state = this.popover;
    if (!popoverEl || !state) return;
    const caps = this.host.capabilities(state.scope);
    const catalog = this.cachedCatalog(state.scope, caps.agentId, caps.projectId, caps.stageId, caps.attempt);
    const view = buildSlashPopoverView({
      scope: state.scope,
      engineName: engineSkillDisplayName(caps.engine),
      catalog,
      query: state.trigger.rawQuery,
      atLineStart: state.trigger.atLineStart,
      submenu: state.submenu,
      submenuFilter: state.submenuFilter,
      activeIndex: state.activeIndex,
      running: caps.running,
      canEditModel: caps.canEditModel,
      canEditEffort: caps.canEditEffort,
      canEditPermission: caps.canEditPermission,
      allowCustomModel: caps.allowCustomModel,
      modelDisabledReason: caps.modelDisabledReason,
      effortDisabledReason: caps.effortDisabledReason,
      selectedModel: caps.selectedModel,
      modelOptions: caps.modelOptions,
      recentModels: loadRecentModels(caps.engine),
      effortLevels: caps.effortLevels,
      activeEffort: caps.activeEffort,
      defaultEffort: caps.defaultEffort,
      selectedPermissionMode: caps.selectedPermissionMode,
      recentSlashKeys: loadRecentSlashKeys(caps.engine),
      appliesNextTurn: caps.appliesNextTurn,
    });
    state.rows = view.rows;
    state.activeIndex = view.activeIndex;
    popoverEl.innerHTML = view.html;
    popoverEl.hidden = false;
    this.positionPopover(field ?? this.activeEditor(state.scope));
    popoverEl.querySelector<HTMLElement>('.slash-row.is-active')?.scrollIntoView?.({ block: 'nearest' });
  }

  positionPopover(field?: HTMLElement | null): void {
    const popoverEl = this.host.root.querySelector<HTMLElement>('[data-slash-popover]');
    if (!popoverEl || popoverEl.hidden || !this.popover) return;
    const target = field ?? this.activeEditor(this.popover.scope) ?? this.activeTextarea(this.popover.scope);
    if (!target) return;
    const anchor = target.closest<HTMLElement>('.cockpit-composer') ?? target;
    const rect = anchor.getBoundingClientRect();
    const viewW = typeof window !== 'undefined' && window.innerWidth ? window.innerWidth : 960;
    const viewH = typeof window !== 'undefined' && window.innerHeight ? window.innerHeight : 720;
    const width = Math.min(Math.max(rect.width || 480, 320), Math.max(320, viewW - 24));
    popoverEl.style.width = `${width}px`;
    const left = Math.max(12, Math.min(rect.left || 64, viewW - width - 12));
    const popHeight = popoverEl.offsetHeight || 260;
    const baseTop = rect.top > 0 ? rect.top : viewH - 140;
    const top = Math.max(12, Math.min(baseTop - popHeight - 8, viewH - popHeight - 12));
    applyFixedViewportCoords(popoverEl, { left, top }, { width: viewW, height: viewH });
  }

  private moveActive(delta: number): void {
    if (!this.popover || !this.popover.rows.length) return;
    const total = this.popover.rows.length;
    const prevIdx = this.popover.activeIndex;
    const nextIdx = (prevIdx + delta + total) % total;
    this.popover.activeIndex = nextIdx;
    const popoverEl = this.host.root.querySelector<HTMLElement>('[data-slash-popover]');
    if (popoverEl && !popoverEl.hidden) {
      const prevRow = popoverEl.querySelector<HTMLElement>(`.slash-row[data-slash-idx="${prevIdx}"]`)
        ?? popoverEl.querySelector<HTMLElement>('.slash-row.is-active');
      const nextRow = popoverEl.querySelector<HTMLElement>(`.slash-row[data-slash-idx="${nextIdx}"]`);
      if (nextRow) {
        if (prevRow && prevRow !== nextRow) {
          prevRow.classList.remove('is-active');
          prevRow.setAttribute('aria-selected', 'false');
        }
        nextRow.classList.add('is-active');
        nextRow.setAttribute('aria-selected', 'true');
        nextRow.scrollIntoView?.({ block: 'nearest' });
        return;
      }
    }
    this.renderPopover();
  }

  backSubmenu(): void {
    if (!this.popover) return;
    if (this.popover.submenu === 'effort' && this.popover.pendingModelForEffort) {
      this.popover.submenu = 'model';
      this.popover.submenuFilter = '';
      this.popover.activeIndex = 0;
      this.popover.pendingModelForEffort = undefined;
      this.renderPopover();
      return;
    }
    this.popover.submenu = null;
    this.popover.submenuFilter = '';
    this.popover.activeIndex = 0;
    this.popover.pendingModelForEffort = undefined;
    this.renderPopover();
  }

  handleEscape(): boolean {
    const state = this.popover;
    if (!state) return false;
    if (state.submenu === 'effort' && state.pendingModelForEffort) {
      this.replaceTrigger(state.scope, state.trigger, '');
      this.close();
    } else if (state.submenu && !state.trigger.directSubmenu) {
      this.backSubmenu();
    } else {
      this.close();
    }
    return true;
  }

  handleKeydown(event: KeyboardEvent): boolean {
    const state = this.popover;
    if (!state) return false;
    if (event.key === 'ArrowDown') {
      event.preventDefault(); event.stopPropagation();
      this.moveActive(1);
      return true;
    }
    if (event.key === 'ArrowUp') {
      event.preventDefault(); event.stopPropagation();
      this.moveActive(-1);
      return true;
    }
    if (event.key === 'Enter' && !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey) {
      if (state.rows.length) {
        event.preventDefault(); event.stopPropagation();
        this.executeRow(state.activeIndex, 'enter');
        return true;
      }
      // 目录仍在首次加载中时消费 Enter 并保留浮层，避免把未完成的 `/model` / `/grill` 直接当普通消息发出
      const caps = this.host.capabilities(state.scope);
      const key = this.catalogKey(state.scope, caps.agentId, caps.projectId, caps.stageId, caps.attempt);
      if (this.loading.has(key) && !this.catalogs.has(key)) {
        event.preventDefault(); event.stopPropagation();
        return true;
      }
      this.close();
      return false;
    }
    if (event.key === 'Tab') {
      if (state.rows.length) {
        event.preventDefault(); event.stopPropagation();
        this.executeRow(state.activeIndex, 'tab');
        return true;
      }
      return false;
    }
    if (event.key === 'ArrowRight' && !state.submenu) {
      const row = state.rows[state.activeIndex];
      const editor = this.activeEditor(state.scope);
      const atEnd = editor ? getComposerSelection(editor).end === state.trigger.end : false;
      if (atEnd && row?.type === 'main' && row.candidate.kind === 'command' && row.candidate.command.category === 'ui_submenu' && !row.candidate.disabled) {
        event.preventDefault(); event.stopPropagation();
        this.executeRow(state.activeIndex, 'enter');
        return true;
      }
    }
    if (event.key === 'ArrowLeft' && state.submenu && !state.submenuFilter && !state.trigger.directSubmenu) {
      event.preventDefault(); event.stopPropagation();
      this.backSubmenu();
      return true;
    }
    if (event.key === 'Escape') {
      event.preventDefault(); event.stopPropagation();
      return this.handleEscape();
    }
    if (state.submenu === 'model' && !state.submenuFilter && !event.metaKey && !event.ctrlKey && !event.altKey && /^[1-5]$/.test(event.key)) {
      const pickNum = Number(event.key);
      const idx = state.rows.findIndex(row => row.type === 'recent-model' && row.index === pickNum);
      if (idx >= 0) {
        event.preventDefault(); event.stopPropagation();
        this.executeRow(idx, 'enter');
        return true;
      }
    }
    return false;
  }

  private replaceTrigger(scope: 'new' | 'session', trigger: SlashTriggerMatch, replacement: string): HTMLElement | null {
    const editor = this.activeEditor(scope);
    if (!editor) return null;
    const current = readComposerValue(editor);
    const sel = getComposerSelection(editor);
    recordComposerUndo(editor, current, sel.start, sel.end, false);
    const before = current.slice(0, trigger.start);
    const after = current.slice(trigger.end);
    const next = `${before}${replacement}${after}`;
    const nextPos = before.length + replacement.length;
    setComposerValue(editor, next, this.skillsForScope(scope), { cursor: nextPos, forceAll: false });
    recordComposerUndo(editor, next, nextPos, nextPos, false);
    this.host.writeDraft(scope, next);
    editor.focus();
    setComposerSelection(editor, nextPos, nextPos);
    return editor;
  }

  executeRow(index: number, triggerKey: 'enter' | 'tab' = 'enter'): void {
    const state = this.popover;
    if (!state) return;
    const row = state.rows[index];
    if (!row) return;
    const { scope, engine, trigger } = state;

    if (row.type === 'main') {
      const { candidate } = row;
      if (candidate.kind === 'command') {
        if (candidate.disabled) return;
        recordRecentSlashKey(engine, candidate.key);
        if (candidate.command.category === 'ui_submenu' && candidate.command.submenuKind) {
          state.submenu = candidate.command.submenuKind;
          state.submenuFilter = '';
          state.activeIndex = 0;
          state.pendingModelForEffort = undefined;
          this.renderPopover();
          return;
        }
        if (triggerKey === 'enter' && candidate.command.isMaintenanceCommand && scope === 'session') {
          this.replaceTrigger(scope, trigger, '');
          this.close();
          this.host.runMaintenanceCommand(candidate.command.name);
          return;
        }
        this.replaceTrigger(scope, trigger, `/${candidate.command.name} `);
        this.close();
        return;
      }
      recordRecentSlashKey(engine, candidate.key);
      this.replaceTrigger(scope, trigger, `/${candidate.name} `);
      this.close();
      return;
    }

    if (row.type === 'recent-model') {
      const preset = row.preset;
      recordRecentModel(engine, preset);
      this.replaceTrigger(scope, trigger, '');
      this.close();
      // 串行应用模型与思考强度，避免活跃会话并发写 local.json 与旧模型档位误校验
      void this.host.selectModelFromSlash(scope, preset.model).then(ok => {
        if (ok && !this.host.signal.aborted && preset.effort) {
          this.host.selectEffortFromSlash(scope, preset.effort);
        }
      });
      return;
    }

    if (row.type === 'model') {
      void this.host.selectModelFromSlash(scope, row.option.value);
      const caps = this.host.capabilities(scope);
      if (caps.canEditEffort && caps.effortLevels.length > 1) {
        state.submenu = 'effort';
        state.submenuFilter = '';
        state.pendingModelForEffort = row.option.value;
        const activeIdx = caps.effortLevels.indexOf(caps.activeEffort);
        state.activeIndex = activeIdx >= 0 ? activeIdx : 0;
        this.renderPopover();
        return;
      }
      this.replaceTrigger(scope, trigger, '');
      this.close();
      return;
    }

    if (row.type === 'custom-model') {
      this.replaceTrigger(scope, trigger, '');
      this.close();
      this.host.openCustomModel(scope);
      return;
    }

    if (row.type === 'effort') {
      this.host.selectEffortFromSlash(scope, row.level);
      this.replaceTrigger(scope, trigger, '');
      this.close();
      return;
    }

    if (row.type === 'mode') {
      this.host.selectPermissionModeFromSlash(scope, row.mode);
      this.replaceTrigger(scope, trigger, '');
      this.close();
    }
  }
}
