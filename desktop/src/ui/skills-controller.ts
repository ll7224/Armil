/**
 * 驾驶舱「技能管理」控制器：隔离状态机、请求竞态保护、renderKey 记忆化与安全链接/Finder 打开。
 */
import type { CoreClient } from '../api.js';
import type { SkillEngine } from '../cockpit.js';
import type { NativeOpener } from '../native-open.js';
import {
  renderSkillsWorkspaceHtml,
  type SkillsStatusFilter,
  type SkillsViewState,
  type SkillsViewTab,
} from './skills.js';

export interface SkillsControllerHost {
  readonly root: HTMLElement;
  readonly client: CoreClient;
  readonly opener: NativeOpener;
  readonly signal: AbortSignal;
  readonly refreshIcon: string;
  isOnline(): boolean;
  isActiveView(): boolean;
  defaultProjectId(): string | undefined;
  renderMarkdown(md: string): string;
  onInvalidateSlash(): void;
  onStateChanged(): void;
}

function parentDirOf(filePath: string): string {
  const normalized = filePath.replace(/\/+$/, '');
  const idx = normalized.lastIndexOf('/');
  return idx > 0 ? normalized.slice(0, idx) : '/';
}

export class SkillsController {
  readonly state: SkillsViewState = {
    tab: 'all',
    query: '',
    filter: 'all',
    loading: false,
    refreshing: false,
    error: '',
    notice: '',
    contentLoading: false,
    contentError: '',
  };
  private requestSeq = 0;
  private contentRequestSeq = 0;
  private renderKey = '';

  constructor(private readonly host: SkillsControllerHost) {}

  diagnosticCount(): number {
    return this.state.snapshot?.diagnostics.length ?? 0;
  }

  open(tab?: SkillsViewTab, focusSkillName?: string, focusSkillId?: string): void {
    if (tab) this.state.tab = tab;
    if (!this.state.projectId && this.host.defaultProjectId()) {
      this.state.projectId = this.host.defaultProjectId();
    }
    this.state.notice = '';
    this.renderKey = '';
    this.render();
    if (!this.state.snapshot) {
      void this.loadSnapshot(false, focusSkillName, focusSkillId);
    } else {
      const targetId = this.resolveTargetSkillId(focusSkillId, focusSkillName, tab ?? this.state.tab);
      if (targetId) {
        void this.selectSkill(targetId);
      } else if (!this.state.selectedSkillId && this.state.snapshot.skills.length) {
        void this.selectSkill(this.state.snapshot.skills[0].id);
      }
    }
  }

  setTab(tab: SkillsViewTab): void {
    this.state.tab = tab;
    this.state.notice = '';
    this.render();
  }

  setQuery(query: string): void {
    this.state.query = query;
    this.render();
  }

  setFilter(filter: SkillsStatusFilter): void {
    this.state.filter = filter;
    this.render();
  }

  setProject(projectId: string): void {
    this.state.projectId = projectId;
    this.state.selectedSkillId = undefined;
    this.state.selectedFile = undefined;
    this.state.content = undefined;
    void this.loadSnapshot(false);
  }

  private resolveTargetSkillId(focusSkillId?: string, focusSkillName?: string, preferredTab?: SkillsViewTab): string | undefined {
    const skills = this.state.snapshot?.skills ?? [];
    if (focusSkillId && skills.some(s => s.id === focusSkillId)) return focusSkillId;
    if (focusSkillName) return this.findSkillByName(focusSkillName, preferredTab)?.id;
    return undefined;
  }

  findSkillByName(name: string, preferredTab?: SkillsViewTab): { id: string } | undefined {
    const skills = this.state.snapshot?.skills ?? [];
    const lower = name.toLowerCase();
    const candidates = skills.filter(skill => skill.name.toLowerCase() === lower);
    if (!candidates.length) return undefined;
    if (preferredTab && preferredTab !== 'all') {
      const exactEngine = candidates.find(s => s.engine === preferredTab && !s.shadowedBy)
        ?? candidates.find(s => s.engine === preferredTab);
      if (exactEngine) return exactEngine;
    }
    return candidates.find(s => !s.shadowedBy) ?? candidates[0];
  }

  private currentRenderKey(): string {
    const snap = this.state.snapshot;
    return JSON.stringify([
      this.host.isOnline(),
      this.host.opener.canOpenPaths,
      this.state.tab,
      this.state.projectId,
      this.state.query,
      this.state.filter,
      this.state.selectedSkillId,
      this.state.selectedFile,
      this.state.loading,
      this.state.refreshing,
      this.state.error,
      this.state.notice,
      this.state.togglingKey,
      this.state.contentLoading,
      this.state.contentError,
      this.state.content?.skillId,
      this.state.content?.file,
      this.state.content?.size,
      this.state.content?.truncated,
      snap?.selectedProjectId,
      snap?.diagnostics.length,
      snap?.skills.map(s => [s.id, s.enabled, s.hiddenInMenu, s.shadowedBy?.id, s.loadError]),
    ]);
  }

  render(force = false): void {
    const host = this.host.root.querySelector<HTMLElement>('[data-cockpit-skills-host]');
    if (!host) return;
    if (!this.host.isActiveView()) {
      host.hidden = true;
      return;
    }
    host.hidden = false;
    const nextKey = this.currentRenderKey();
    if (!force && this.renderKey === nextKey && host.children.length > 0) return;
    this.renderKey = nextKey;

    const activeSearch = host.querySelector<HTMLInputElement>('[data-skills-search]');
    const restoreSearchFocus = activeSearch === document.activeElement;
    const selectionStart = activeSearch?.selectionStart ?? this.state.query.length;
    const selectionEnd = activeSearch?.selectionEnd ?? selectionStart;
    const listScroll = host.querySelector<HTMLElement>('.skills-list-pane')?.scrollTop ?? 0;
    const detailBodyScroll = host.querySelector<HTMLElement>('.skills-detail-body')?.scrollTop ?? 0;

    host.innerHTML = renderSkillsWorkspaceHtml({
      state: this.state,
      renderMarkdown: md => this.host.renderMarkdown(md),
      canRevealInFinder: this.host.opener.canOpenPaths,
      online: this.host.isOnline(),
      refreshIcon: this.host.refreshIcon,
    });

    const nextList = host.querySelector<HTMLElement>('.skills-list-pane');
    if (nextList) nextList.scrollTop = listScroll;
    const nextDetailBody = host.querySelector<HTMLElement>('.skills-detail-body');
    if (nextDetailBody) nextDetailBody.scrollTop = detailBodyScroll;
    if (restoreSearchFocus) {
      const nextSearch = host.querySelector<HTMLInputElement>('[data-skills-search]');
      nextSearch?.focus({ preventScroll: true });
      nextSearch?.setSelectionRange(selectionStart, selectionEnd);
    }
  }

  async loadSnapshot(forceRefresh: boolean, focusSkillName?: string, focusSkillId?: string): Promise<void> {
    if (typeof this.host.client.cockpitSkills !== 'function') return;
    const reqSeq = ++this.requestSeq;
    this.state.loading = !forceRefresh;
    this.state.refreshing = forceRefresh;
    this.state.error = '';
    if (forceRefresh) this.state.notice = '';
    this.render();
    try {
      const snap = forceRefresh && typeof this.host.client.refreshCockpitSkills === 'function'
        ? await this.host.client.refreshCockpitSkills(undefined, this.state.projectId)
        : await this.host.client.cockpitSkills(this.state.projectId);
      if (reqSeq !== this.requestSeq || this.host.signal.aborted) return;
      this.state.snapshot = snap;
      if (!this.state.projectId && snap.selectedProjectId) {
        this.state.projectId = snap.selectedProjectId;
      }
      if (forceRefresh) {
        this.host.onInvalidateSlash();
        this.state.notice = '已重新扫描本机三引擎技能目录。';
      }
      const nextSkillId = this.resolveTargetSkillId(focusSkillId, focusSkillName, this.state.tab)
        ?? (this.state.selectedSkillId && snap.skills.some(s => s.id === this.state.selectedSkillId)
          ? this.state.selectedSkillId
          : snap.skills[0]?.id);
      if (nextSkillId && (nextSkillId !== this.state.selectedSkillId || !this.state.content)) {
        this.state.loading = false;
        this.state.refreshing = false;
        this.host.onStateChanged();
        this.render();
        void this.selectSkill(nextSkillId);
        return;
      }
    } catch (error) {
      if (reqSeq !== this.requestSeq || this.host.signal.aborted) return;
      this.state.error = `加载技能目录失败：${(error as Error).message}`;
    } finally {
      if (reqSeq === this.requestSeq && !this.host.signal.aborted) {
        this.state.loading = false;
        this.state.refreshing = false;
        this.host.onStateChanged();
        this.render();
      }
    }
  }

  async selectSkill(skillId: string): Promise<void> {
    this.state.selectedSkillId = skillId;
    this.state.selectedFile = undefined;
    await this.loadContent(skillId, undefined);
  }

  async selectFile(file: string): Promise<void> {
    const skillId = this.state.selectedSkillId;
    if (!skillId) return;
    this.state.selectedFile = file || undefined;
    await this.loadContent(skillId, file || undefined);
  }

  /** 在 SKILL.md 内点击相对文件链接时，仅在当前 Skill 附属文件内切换，绝不跨视图泄漏到其他会话 worktree */
  openRelativeSkillFile(rawPath: string): boolean {
    const skill = this.state.snapshot?.skills.find(candidate => candidate.id === this.state.selectedSkillId);
    if (!skill) return false;
    const normalizeRel = (input: string): string | null => {
      const parts: string[] = [];
      for (const seg of input.replace(/\\/g, '/').split('/')) {
        if (!seg || seg === '.') continue;
        if (seg === '..') {
          if (!parts.length) return null;
          parts.pop();
        } else {
          parts.push(seg);
        }
      }
      return parts.join('/');
    };
    const candidates: string[] = [];
    const direct = normalizeRel(rawPath);
    if (direct) candidates.push(direct);
    if (this.state.selectedFile && this.state.selectedFile.includes('/')) {
      const baseDir = this.state.selectedFile.slice(0, this.state.selectedFile.lastIndexOf('/'));
      const fromSelected = normalizeRel(`${baseDir}/${rawPath}`);
      if (fromSelected && !candidates.includes(fromSelected)) candidates.push(fromSelected);
    }
    for (const candidate of candidates) {
      if (candidate.toLowerCase() === 'skill.md') {
        void this.selectFile('');
        return true;
      }
      const matched = skill.extraFiles?.find(f => f.relativePath === candidate || f.relativePath.toLowerCase() === candidate.toLowerCase());
      if (matched) {
        void this.selectFile(matched.relativePath);
        return true;
      }
    }
    return false;
  }

  private async loadContent(skillId: string, file?: string): Promise<void> {
    if (typeof this.host.client.cockpitSkillContent !== 'function') return;
    const reqSeq = ++this.contentRequestSeq;
    this.state.contentLoading = true;
    this.state.contentError = '';
    this.render();
    try {
      const result = await this.host.client.cockpitSkillContent(skillId, file, this.state.projectId);
      if (reqSeq !== this.contentRequestSeq || this.host.signal.aborted) return;
      this.state.content = result;
    } catch (error) {
      if (reqSeq !== this.contentRequestSeq || this.host.signal.aborted) return;
      this.state.content = undefined;
      this.state.contentError = `读取技能文件失败：${(error as Error).message}`;
    } finally {
      if (reqSeq === this.contentRequestSeq && !this.host.signal.aborted) {
        this.state.contentLoading = false;
        this.render();
      }
    }
  }

  async toggle(skillId: string, engine: SkillEngine, enabled: boolean): Promise<void> {
    if (!this.host.isOnline() || this.state.togglingKey || typeof this.host.client.toggleCockpitSkill !== 'function') return;
    this.state.togglingKey = skillId;
    this.state.error = '';
    this.state.notice = '';
    this.render();
    try {
      const res = await this.host.client.toggleCockpitSkill({
        engine,
        skillId,
        enabled,
        ...(this.state.projectId ? { projectId: this.state.projectId } : {}),
      });
      if (this.host.signal.aborted) return;
      this.state.notice = res.notice ?? '';
      this.host.onInvalidateSlash();
      if (typeof this.host.client.cockpitSkills === 'function') {
        const snap = await this.host.client.cockpitSkills(this.state.projectId);
        if (!this.host.signal.aborted) this.state.snapshot = snap;
      }
    } catch (error) {
      if (!this.host.signal.aborted) {
        this.state.error = `切换技能状态失败：${(error as Error).message}`;
      }
    } finally {
      if (!this.host.signal.aborted) {
        this.state.togglingKey = undefined;
        this.host.onStateChanged();
        this.render();
      }
    }
  }

  async reveal(skillId: string): Promise<void> {
    const skill = this.state.snapshot?.skills.find(candidate => candidate.id === skillId);
    if (!skill) return;
    const isSingleFile = skill.resolvedPath === skill.entryFilePath;
    const fallbackRoot = isSingleFile ? parentDirOf(skill.resolvedPath) : skill.resolvedPath;
    const rootPath = this.state.content?.skillId === skillId ? this.state.content.rootPath : fallbackRoot;
    const targetPath = this.state.content?.skillId === skillId ? this.state.content.resolvedPath : skill.entryFilePath;
    if (!this.host.opener.revealSkillPath) {
      await this.copyPath(targetPath);
      return;
    }
    try {
      await this.host.opener.revealSkillPath(rootPath, targetPath);
    } catch (error) {
      this.state.error = `在 Finder 中显示失败：${(error as Error).message}`;
      this.render();
    }
  }

  async copyPath(pathValue: string): Promise<void> {
    try {
      await navigator.clipboard?.writeText(pathValue);
      this.state.notice = `已复制路径：${pathValue}`;
      this.render();
    } catch {
      this.state.notice = pathValue;
      this.render();
    }
  }
}
