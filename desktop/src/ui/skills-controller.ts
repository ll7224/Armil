/**
 * 驾驶舱「技能管理」控制器：隔离状态机、请求竞态保护、renderKey 记忆化与安全链接/Finder 打开。
 */
import type { CoreClient } from '../api.js';
import { skillsSnapshotVersionKey, type CockpitSkillsSnapshot, type SkillEngine } from '../cockpit.js';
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
  /** 驾驶舱轮询报告的最新技能目录版本键（旧核心不报告时为 undefined，此时不自动重拉） */
  private latestVersionKey?: string;
  /** 当前快照对应的技能目录版本键 */
  private snapshotVersionKey?: string;
  /** 是否有快照请求在途：静默重拉不与在途请求抢跑，在途请求结束后再按需补拉 */
  private snapshotInFlight = false;

  constructor(private readonly host: SkillsControllerHost) {}

  diagnosticCount(): number {
    return this.state.snapshot?.diagnostics.length ?? 0;
  }

  /** 驾驶舱轮询报告技能目录版本：版本变了，技能页开着就静默重拉，没开着等下次打开时再拉 */
  syncCatalogVersion(key: string | undefined): void {
    if (key === this.latestVersionKey) return;
    this.latestVersionKey = key;
    if (!this.snapshotInFlight && this.isSnapshotStale() && this.host.isActiveView()) {
      void this.loadSnapshot(false, undefined, undefined, { silent: true });
    }
  }

  /** 当前快照是否落后于核心报告的目录版本；旧核心不报告版本时一律视为未过期，保持原有行为 */
  private isSnapshotStale(): boolean {
    return Boolean(this.state.snapshot) && this.latestVersionKey !== undefined && this.snapshotVersionKey !== this.latestVersionKey;
  }

  /** 快照对应的目录版本键：看的是驾驶舱项目时直接取快照自带的版本（与轮询同口径），否则取发起请求时已知的最新版本 */
  private snapshotKeyOf(snap: CockpitSkillsSnapshot, fallback: string | undefined): string | undefined {
    const own = snap.selectedProjectId && snap.selectedProjectId === this.host.defaultProjectId() ? skillsSnapshotVersionKey(snap) : undefined;
    return own ?? fallback;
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
      // 离开期间目录版本变了：先显示旧列表，后台静默重拉；要聚焦的技能旧列表里没有时交给重拉后再选
      if (!this.snapshotInFlight && this.isSnapshotStale()) {
        void this.loadSnapshot(false, targetId ? undefined : focusSkillName, targetId ? undefined : focusSkillId, { silent: true });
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
      snap ? skillsSnapshotVersionKey(snap) : undefined,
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

  /**
   * 拉取技能页快照。silent 用于目录版本变化后的后台重拉：不显示「加载中」、失败不提示（保留旧列表）、
   * 只在选中的技能消失时改选；内容没变时 renderKey 相同，不重建 DOM。
   */
  async loadSnapshot(forceRefresh: boolean, focusSkillName?: string, focusSkillId?: string, options: { silent?: boolean } = {}): Promise<void> {
    if (typeof this.host.client.cockpitSkills !== 'function') return;
    const reqSeq = ++this.requestSeq;
    const silent = Boolean(options.silent) && !forceRefresh;
    // 发起请求时已知的最新目录版本：返回的快照至少与它一样新
    const versionKey = this.latestVersionKey;
    let loaded = false;
    this.snapshotInFlight = true;
    if (!silent) {
      this.state.loading = !forceRefresh;
      this.state.refreshing = forceRefresh;
      this.state.error = '';
      if (forceRefresh) this.state.notice = '';
      this.render();
    }
    try {
      const snap = forceRefresh && typeof this.host.client.refreshCockpitSkills === 'function'
        ? await this.host.client.refreshCockpitSkills(undefined, this.state.projectId)
        : await this.host.client.cockpitSkills(this.state.projectId);
      if (reqSeq !== this.requestSeq || this.host.signal.aborted) return;
      this.state.snapshot = snap;
      this.snapshotVersionKey = this.snapshotKeyOf(snap, versionKey);
      loaded = true;
      if (silent) this.state.error = '';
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
      // 静默重拉只在选中项变化时改选，不重复加载正在看的文件
      if (nextSkillId && (nextSkillId !== this.state.selectedSkillId || (!silent && !this.state.content))) {
        this.state.loading = false;
        this.state.refreshing = false;
        this.host.onStateChanged();
        this.render();
        void this.selectSkill(nextSkillId);
        return;
      }
    } catch (error) {
      if (reqSeq !== this.requestSeq || this.host.signal.aborted) return;
      if (!silent) this.state.error = `加载技能目录失败：${(error as Error).message}`;
    } finally {
      if (reqSeq === this.requestSeq && !this.host.signal.aborted) {
        this.snapshotInFlight = false;
        this.state.loading = false;
        this.state.refreshing = false;
        this.host.onStateChanged();
        this.render();
        // 请求期间目录版本又变了：技能页还开着就再静默拉一次（只在成功后补拉、失败不重试，补拉次数不超过版本变化次数）
        if (loaded && this.latestVersionKey !== versionKey && this.isSnapshotStale() && this.host.isActiveView()) {
          void this.loadSnapshot(false, undefined, undefined, { silent: true });
        }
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
        if (!this.host.signal.aborted) {
          this.state.snapshot = snap;
          this.snapshotVersionKey = this.snapshotKeyOf(snap, this.snapshotVersionKey);
        }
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
    if (!this.host.opener.canOpenPaths || !this.host.opener.revealSkillPath) {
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
